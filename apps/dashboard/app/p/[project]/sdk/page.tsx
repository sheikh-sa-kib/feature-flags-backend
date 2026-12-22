'use client';

import { use, useCallback, useEffect, useState } from 'react';
import { Shell } from '@/components/Shell';
import { api, isEnv, type EnvKey } from '@/lib/api';

interface Env { key: EnvKey; name: string; is_production: boolean; config_version: string; keys: { kind: string; prefix: string; createdAt: string }[] }

export default function Sdks({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<{ env?: string }> }) {
  const { project } = use(params);
  const q = use(searchParams);
  const env: EnvKey = isEnv(q.env ?? null) ? (q.env as EnvKey) : 'production';
  const [envs, setEnvs] = useState<Env[] | null>(null);
  const [role, setRole] = useState<string>('viewer');
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<{ env: string; kind: string; key: string } | null>(null);
  const origin = typeof window === 'undefined' ? 'https://YOUR_SWITCHBOARD_HOST' : window.location.origin;

  const load = useCallback(() => {
    api<{ project: { role: string }; environments: Env[] }>(`/projects/${project}`)
      .then((r) => {
        setEnvs(r.environments);
        setRole(r.project.role);
      })
      .catch((e) => setError(e.message));
  }, [project]);
  useEffect(load, [load]);

  async function rotate(e: string, kind: string) {
    if (!window.confirm(`Rotate the ${kind} key for ${e}? The old key stops working immediately.`)) return;
    try {
      const r = await api<{ key: string }>(`/projects/${project}/environments/${e}/keys`, { method: 'POST', body: { kind } });
      setFresh({ env: e, kind, key: r.key });
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const current = envs?.find((e) => e.key === env);

  return (
    <Shell project={project} env={env} configVersion={current ? Number(current.config_version) : null}>
      <h1>SDKs</h1>
      <p className="sentence">Your app downloads the whole config once, evaluates every flag locally (no network call per check), and keeps a stream open so changes arrive in seconds. If Switchboard is down, it keeps using the last config it saved.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {fresh && <p className="notice" role="status">New {fresh.kind} key for {fresh.env} — copy it now, it is shown once: <code>{fresh.key}</code></p>}

      <section className="section">
        <h2>Keys</h2>
        {!envs && !error && <div className="skeleton" />}
        <table>
          <thead><tr><th>Environment</th><th>Kind</th><th>Key starts with</th><th>Created</th><th /></tr></thead>
          <tbody>
            {envs?.flatMap((e) => e.keys.map((k) => (
              <tr key={`${e.key}-${k.kind}`}>
                <td>{e.name}{e.is_production && <strong> (production)</strong>}</td>
                <td>{k.kind}</td>
                <td><code>{k.prefix}…</code></td>
                <td className="num">{new Date(k.createdAt).toLocaleDateString()}</td>
                <td>{role === 'owner' && <button onClick={() => rotate(e.key, k.kind)}>Rotate</button>}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </section>

      <section className="section">
        <h2>Use it (Node 18+ or a browser)</h2>
        <pre>{`import { createClient, fileCache } from '@switchboard/sdk';

const flags = createClient({
  sdkKey: process.env.SWITCHBOARD_SDK_KEY,   // ${env} server key
  baseUrl: '${origin}',
  cache: fileCache('/tmp/switchboard.json'), // survives restarts and outages
});
await flags.ready();                         // never rejects; at most 3 s

if (flags.variation('new-checkout', { key: user.id, attributes: { orgId: user.orgId } }, false)) {
  // new code path
}`}</pre>
        <p className="meta">The third argument is the fallback: what your code gets if the flag doesn&apos;t exist or no config has ever loaded. Browser apps use a client key and <code>localStorageCache()</code>; they only see flags marked visible to browser SDKs.</p>
      </section>
    </Shell>
  );
}
