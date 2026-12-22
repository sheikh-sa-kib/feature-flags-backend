'use client';

import Link from 'next/link';
import { use, useCallback, useEffect, useState } from 'react';
import { Shell } from '@/components/Shell';
import { api, isEnv, type EnvKey } from '@/lib/api';

interface FlagRow { key: string; name: string; on: boolean; summary: string; version: number; updatedAt: string; updatedBy: string | null; expiresAt: string | null }
interface Env { key: EnvKey; config_version: string }

export default function FlagList({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<{ env?: string }> }) {
  const { project } = use(params);
  const q = use(searchParams);
  const env: EnvKey = isEnv(q.env ?? null) ? (q.env as EnvKey) : 'production';
  const [flags, setFlags] = useState<FlagRow[] | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const [f, p] = await Promise.all([
        api<{ flags: FlagRow[] }>(`/projects/${project}/flags?env=${env}`),
        api<{ environments: Env[] }>(`/projects/${project}`),
      ]);
      setFlags(f.flags);
      setVersion(Number(p.environments.find((e) => e.key === env)?.config_version ?? 0));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [project, env]);
  useEffect(() => {
    setFlags(null);
    void load();
  }, [load]);

  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setError(null);
    try {
      await api(`/projects/${project}/flags`, {
        method: 'POST',
        body: { key: f.get('key'), name: f.get('name'), description: f.get('description') ?? '', clientVisible: f.get('clientVisible') === 'on' },
      });
      form.reset();
      setCreating(false);
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <Shell project={project} env={env} configVersion={version}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
        <div>
          <h1>Flags</h1>
          <p className="meta">What each flag serves in <strong>{env}</strong>, in plain words.</p>
        </div>
        <button className="primary" onClick={() => setCreating((c) => !c)} aria-expanded={creating}>New flag</button>
      </div>

      {creating && (
        <form className="form section" onSubmit={create} aria-label="New flag">
          <label><span className="label">Key (used in code, can&apos;t change later)</span><input name="key" className="mono" required pattern="[a-z0-9][a-z0-9._\-]{0,63}" /></label>
          <label><span className="label">Name</span><input name="name" required maxLength={100} /></label>
          <label style={{ flex: '1 1 240px' }}><span className="label">Description</span><input name="description" maxLength={500} /></label>
          <label style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><input type="checkbox" name="clientVisible" style={{ minHeight: 0 }} /> <span className="label">Visible to browser SDKs</span></label>
          <button type="submit" className="primary">Create (off in every environment)</button>
        </form>
      )}

      {error && <p role="alert" className="error">{error} <button onClick={() => { setError(null); void load(); }}>Retry</button></p>}
      {flags === null && !error && <><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></>}
      {flags?.length === 0 && <p className="notice">No flags yet. A new flag starts <strong>off</strong> everywhere, so creating one changes nothing until you turn it on.</p>}

      <ul className="rows" aria-label="Flags">
        {flags?.map((f) => (
          <li key={f.key}>
            <span className={`state ${f.on ? 'on' : 'off'}`}>{f.on ? 'On' : 'Off'}</span>
            <div>
              <Link href={`/p/${project}/flags/${f.key}?env=${env}`} className="key">{f.key}</Link>
              <div>{f.name}</div>
              <div className="sentence">{f.summary}</div>
            </div>
            <div className="meta" style={{ textAlign: 'right' }}>
              v{f.version} · {f.updatedBy ?? 'system'}<br />
              {new Date(f.updatedAt).toLocaleString()}
              {f.expiresAt && <><br />expires {new Date(f.expiresAt).toLocaleDateString()}</>}
            </div>
          </li>
        ))}
      </ul>
    </Shell>
  );
}
