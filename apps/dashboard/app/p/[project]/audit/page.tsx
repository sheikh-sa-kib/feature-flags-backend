'use client';

import Link from 'next/link';
import { use, useEffect, useState } from 'react';
import { Shell } from '@/components/Shell';
import { api, isEnv, type EnvKey } from '@/lib/api';

interface Entry { id: string; created_at: string; actor_label: string; action: string; reason: string | null; flag: string | null; environment: string | null; before: unknown; after: unknown }

export default function AuditLog({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<{ env?: string }> }) {
  const { project } = use(params);
  const q = use(searchParams);
  const env: EnvKey = isEnv(q.env ?? null) ? (q.env as EnvKey) : 'production';
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api<{ entries: Entry[] }>(`/projects/${project}/audit?limit=200`).then((r) => setEntries(r.entries)).catch((e) => setError(e.message));
  }, [project]);

  return (
    <Shell project={project} env={env}>
      <h1>Audit log</h1>
      <p className="meta">Append-only: the database refuses edits and deletes. Every change carries who, when, why, and the full before/after.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {entries === null && !error && <><div className="skeleton" /><div className="skeleton" /></>}
      {entries?.length === 0 && <p className="notice">Nothing has changed yet.</p>}
      {!!entries?.length && (
        <table>
          <thead><tr><th>When</th><th>Who</th><th>Flag</th><th>Environment</th><th>Action</th><th>Reason</th><th>Diff</th></tr></thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="num">{new Date(e.created_at).toLocaleString()}</td>
                <td>{e.actor_label}</td>
                <td>{e.flag ? <Link className="key" href={`/p/${project}/flags/${e.flag}?env=${e.environment ?? env}`}>{e.flag}</Link> : '—'}</td>
                <td>{e.environment ?? 'all'}</td>
                <td className="mono">{e.action}</td>
                <td>{e.reason}</td>
                <td>
                  {(e.before != null || e.after != null) && (
                    <button aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>{open === e.id ? 'Hide' : 'Show'}</button>
                  )}
                  {open === e.id && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8, minWidth: 320 }}>
                      <pre aria-label="Before">{JSON.stringify(e.before, null, 2)}</pre>
                      <pre aria-label="After">{JSON.stringify(e.after, null, 2)}</pre>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Shell>
  );
}
