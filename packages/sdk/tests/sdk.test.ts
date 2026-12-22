import { describe, it, expect, vi } from 'vitest';
import type { ConfigPayload, FlagConfig } from '@switchboard/eval-core';
import { createClient, type ConfigCache } from '../src/index.js';

function flag(over: Partial<FlagConfig> = {}): FlagConfig {
  return {
    key: 'new-checkout',
    type: 'boolean',
    on: true,
    salt: 'salt-1',
    variations: [{ id: 0, value: false, name: 'off' }, { id: 1, value: true, name: 'on' }],
    offVariation: 0,
    fallthrough: { variation: 1 },
    ...over,
  };
}
const payload = (version: number, f: FlagConfig = flag()): ConfigPayload => ({
  version, environment: 'production', generatedAt: new Date().toISOString(), segments: {}, flags: { [f.key]: f },
});
const rollout = (pct: number) =>
  flag({ fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 100_000 - pct * 1000 }, { variation: 1, weight: pct * 1000 }] } } });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { etag: '"v"' } });
const memoryCache = (raw: string | null = null): ConfigCache & { saved: string | null } => {
  const c = { saved: raw, load: () => c.saved, save: (r: string) => void (c.saved = r) };
  return c;
};

describe('Switchboard SDK', () => {
  it('M3: 1,000 evaluations make zero network calls', async () => {
    const fetchSpy = vi.fn(async () => json(payload(3)));
    const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', streaming: false, fetch: fetchSpy as never });
    await client.ready();
    const before = fetchSpy.mock.calls.length;
    for (let i = 0; i < 1000; i++) client.variation('new-checkout', { key: `user-${i}` }, false);
    expect(fetchSpy.mock.calls.length).toBe(before);
    expect(client.variation('new-checkout', { key: 'u' }, false)).toBe(true);
    client.close();
  });

  it('M4a: backend down, cache present → serves the cached config', async () => {
    const down = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const cache = memoryCache(JSON.stringify(payload(7)));
    const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', streaming: false, fetch: down as never, cache, initTimeoutMs: 50 });
    await client.ready();
    expect(client.variation('new-checkout', { key: 'u' }, false)).toBe(true);
    expect(client.status()).toMatchObject({ source: 'cache', version: 7 });
    client.close();
  });

  it('M4b: backend down, no cache → fallbacks, ready() still resolves, nothing throws', async () => {
    const down = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', streaming: false, fetch: down as never, initTimeoutMs: 50 });
    await expect(client.ready()).resolves.toBeUndefined();
    expect(client.variation('new-checkout', { key: 'u' }, 'fallback')).toBe('fallback');
    expect(client.detail('missing', { key: 'u' }, 1).reason).toBe('error');
    client.close();
  });

  it('discards a malformed payload and keeps the last good config; saves good ones to the cache', async () => {
    const responses = [payload(1), { version: 2, flags: { broken: { key: 'broken' } } }];
    const f = vi.fn(async () => json(responses.shift()));
    const cache = memoryCache();
    const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', streaming: false, pollIntervalMs: 10, fetch: f as never, cache });
    await client.ready();
    await new Promise((r) => setTimeout(r, 40));
    expect(client.status().version).toBe(1);
    expect(JSON.parse(cache.saved!).version).toBe(1);
    client.close();
  });

  it('streaming: applies new versions live and ignores an out-of-order older one', async () => {
    const enc = new TextEncoder();
    const events = [payload(1, flag({ on: false })), payload(3), payload(2, flag({ on: false }))]
      .map((p) => `id: ${p.version}\nevent: config\ndata: ${JSON.stringify(p)}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        for (const e of events) {
          ctrl.enqueue(enc.encode(e));
          await new Promise((r) => setTimeout(r, 5));
        }
      },
    });
    const f = vi.fn(async (url: string) => (url.endsWith('/sdk/stream') ? new Response(body, { status: 200 }) : json(payload(3))));
    const updates: number[] = [];
    const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', fetch: f as never, onUpdate: (v) => updates.push(v) });
    await new Promise((r) => setTimeout(r, 60));
    expect(updates.slice(0, 2)).toEqual([1, 3]);
    expect(client.status().version).toBe(3);
    expect(client.variation('new-checkout', { key: 'u' }, false)).toBe(true);
    client.close();
  });

  it('gradual rollout 0 → 100%: the enabled set only grows, and lands near the target', async () => {
    const users = Array.from({ length: 2000 }, (_, i) => ({ key: `user-${i}` }));
    let prev = new Set<string>();
    for (const pct of [0, 10, 25, 50, 100]) {
      const f = vi.fn(async () => json(payload(pct + 1, rollout(pct))));
      const client = createClient({ sdkKey: 'k', baseUrl: 'http://sb', streaming: false, fetch: f as never });
      await client.ready();
      const on = new Set(users.filter((u) => client.variation('new-checkout', u, false)).map((u) => u.key));
      client.close();
      for (const k of prev) expect(on.has(k)).toBe(true); // nobody who had it loses it
      expect(Math.abs(on.size / users.length - pct / 100)).toBeLessThan(0.04);
      prev = on;
    }
  });
});
