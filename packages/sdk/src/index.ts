/**
 * Switchboard SDK — zero runtime dependencies (eval-core is bundled in at build time).
 *
 * The rules this file exists to keep:
 *  1. `variation()` never does I/O and never throws: it evaluates the cached config locally.
 *  2. `ready()` always resolves, even with the backend down and no cache.
 *  3. A bad or stale config never replaces a good one.
 */
import { evaluateInConfig, type ConfigPayload, type EvalContext, type EvalResult } from '@switchboard/eval-core';

export type { EvalContext, ConfigPayload } from '@switchboard/eval-core';

export interface ConfigCache {
  load(): Promise<string | null> | string | null;
  save(raw: string): Promise<void> | void;
}

export interface ClientOptions {
  sdkKey: string;
  baseUrl: string;
  /** Keep a server-sent-events stream open for instant updates (default true). */
  streaming?: boolean;
  /** Poll interval when streaming is off or the stream is down (default 30 s). */
  pollIntervalMs?: number;
  /** `ready()` resolves after this long even if nothing answered (default 3 s). */
  initTimeoutMs?: number;
  /** Where the last good config is kept between restarts: `fileCache()` or `localStorageCache()`. */
  cache?: ConfigCache;
  fetch?: typeof fetch;
  onUpdate?: (version: number) => void;
}

export type ConfigSource = 'none' | 'cache' | 'network';

export interface ClientStatus {
  source: ConfigSource;
  version: number | null;
  /** Milliseconds since this config was received from the network (null if never). */
  ageMs: number | null;
  streaming: boolean;
}

/** Shape check before trusting a payload: one malformed flag discards the whole payload. */
export function isConfigPayload(x: unknown): x is ConfigPayload {
  if (!x || typeof x !== 'object') return false;
  const p = x as ConfigPayload;
  if (typeof p.version !== 'number' || !p.flags || typeof p.flags !== 'object') return false;
  return Object.values(p.flags).every(
    (f) => f && typeof f.key === 'string' && typeof f.salt === 'string' && typeof f.on === 'boolean' && Array.isArray(f.variations) && !!f.fallthrough
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Full jitter: spreads reconnects so a restarted server isn't hit by every SDK at once. */
const backoff = (attempt: number) => Math.random() * Math.min(30_000, 1000 * 2 ** attempt);

export class SwitchboardClient {
  private config: ConfigPayload | null = null;
  private source: ConfigSource = 'none';
  private receivedAt: number | null = null;
  private etag: string | null = null;
  private streaming = false;
  private closed = false;
  private abort = new AbortController();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readyPromise: Promise<void>;
  private markReady!: () => void;
  private readonly f: typeof fetch;

  constructor(private readonly opts: ClientOptions) {
    this.f = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.readyPromise = new Promise((resolve) => {
      this.markReady = resolve;
      setTimeout(resolve, opts.initTimeoutMs ?? 3000);
    });
  }

  /** @internal called by createClient */
  async start(): Promise<void> {
    try {
      const raw = await this.opts.cache?.load();
      if (raw) this.apply(JSON.parse(raw), 'cache');
    } catch {
      /* unreadable cache: start empty */
    }
    if (this.opts.streaming === false) {
      await this.pollOnce();
      this.pollTimer = setInterval(() => void this.pollOnce(), this.opts.pollIntervalMs ?? 30_000);
    } else {
      void this.streamLoop();
    }
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** Local evaluation. Zero network calls; returns `fallback` if the flag or config is missing. */
  variation<T>(flagKey: string, context: EvalContext, fallback: T): T {
    return this.detail(flagKey, context, fallback).value as T;
  }

  detail<T>(flagKey: string, context: EvalContext, fallback: T): EvalResult {
    if (!this.config) return { value: fallback, variationId: null, reason: 'error' };
    try {
      return evaluateInConfig(this.config, flagKey, { now: new Date().toISOString(), ...context }, fallback);
    } catch {
      return { value: fallback, variationId: null, reason: 'error' };
    }
  }

  status(): ClientStatus {
    return {
      source: this.source,
      version: this.config?.version ?? null,
      ageMs: this.receivedAt === null ? null : Date.now() - this.receivedAt,
      streaming: this.streaming,
    };
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  private apply(payload: unknown, source: 'cache' | 'network'): void {
    if (!isConfigPayload(payload)) return; // keep what we have
    const cur = this.config;
    const sameEnv = !cur || cur.environment === payload.environment;
    if (cur && sameEnv && payload.version < cur.version) return; // out of order
    if (source === 'cache' && cur) return; // never let the disk overwrite live data
    this.config = payload;
    this.source = source;
    if (source === 'network') {
      this.receivedAt = Date.now();
      void Promise.resolve(this.opts.cache?.save(JSON.stringify(payload))).catch(() => {});
      this.markReady();
      this.opts.onUpdate?.(payload.version);
    }
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.opts.sdkKey}`, ...extra };
  }

  private async pollOnce(): Promise<void> {
    try {
      const res = await this.f(`${this.opts.baseUrl}/sdk/config`, {
        headers: this.headers(this.etag ? { 'if-none-match': this.etag } : {}),
        signal: this.abort.signal,
      });
      if (res.status === 304) {
        this.receivedAt = Date.now();
        this.markReady();
        return;
      }
      if (!res.ok) return;
      this.etag = res.headers.get('etag');
      this.apply(await res.json(), 'network');
    } catch {
      /* network down: keep serving what we have */
    }
  }

  private async streamLoop(): Promise<void> {
    let attempt = 0;
    while (!this.closed) {
      const conn = new AbortController();
      const onClose = () => conn.abort();
      this.abort.signal.addEventListener('abort', onClose);
      let liveness: ReturnType<typeof setTimeout> | undefined;
      const resetLiveness = () => {
        clearTimeout(liveness);
        liveness = setTimeout(() => conn.abort(), 60_000); // server pings every 25 s; silence = dead
      };
      try {
        const res = await this.f(`${this.opts.baseUrl}/sdk/stream`, { headers: this.headers({ accept: 'text/event-stream' }), signal: conn.signal });
        if (res.status === 401) return; // a wrong key won't fix itself; stop hammering
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        this.streaming = true;
        attempt = 0;
        resetLiveness();
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          resetLiveness();
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            this.onEvent(buf.slice(0, i));
            buf = buf.slice(i + 2);
          }
        }
      } catch {
        /* dropped: fall through to poll + reconnect */
      } finally {
        clearTimeout(liveness);
        this.abort.signal.removeEventListener('abort', onClose);
        this.streaming = false;
      }
      if (this.closed) return;
      await this.pollOnce(); // stay fresh while the stream is down
      await sleep(backoff(attempt++));
    }
  }

  private onEvent(block: string): void {
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trimStart();
    }
    if (event !== 'config' || !data) return;
    try {
      this.apply(JSON.parse(data), 'network');
    } catch {
      /* malformed JSON: ignore this event */
    }
  }
}

export function createClient(opts: ClientOptions): SwitchboardClient {
  const client = new SwitchboardClient(opts);
  void client.start();
  return client;
}

/** Browser cache in localStorage. */
export function localStorageCache(key = 'switchboard:config'): ConfigCache {
  return {
    load: () => {
      try {
        return globalThis.localStorage?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    save: (raw) => {
      try {
        globalThis.localStorage?.setItem(key, raw);
      } catch {
        /* quota or private mode: caching is best-effort */
      }
    },
  };
}

/** Node cache in a file. Written atomically (temp file + rename) so a crash never leaves half a file. */
export function fileCache(path: string): ConfigCache {
  const fs = () => import('node:fs/promises');
  return {
    load: async () => (await fs()).readFile(path, 'utf8').catch(() => null),
    save: async (raw) => {
      const { writeFile, rename } = await fs();
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, raw);
      await rename(tmp, path);
    },
  };
}
