'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface Project { key: string; name: string; role: string }

export default function Projects() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ key: string; sdkKeys: Record<string, { server: string; client: string }> } | null>(null);

  const load = () => api<{ projects: Project[] }>('/projects').then((r) => setProjects(r.projects)).catch((e) => setError(e.message));
  useEffect(() => void load(), []);

  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget; // React clears currentTarget once the handler awaits
    const f = new FormData(form);
    setError(null);
    try {
      const r = await api<{ project: { key: string }; sdkKeys: Record<string, { server: string; client: string }> }>('/projects', {
        method: 'POST',
        body: { key: f.get('key'), name: f.get('name') },
      });
      setCreated({ key: r.project.key, sdkKeys: r.sdkKeys });
      form.reset();
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <header className="topbar"><span className="brand">Switchboard</span></header>
      <main>
        <h1>Projects</h1>
        {projects === null && !error && <><div className="skeleton" /><div className="skeleton" /></>}
        {projects?.length === 0 && <p className="sentence">No projects yet. Create one below: it comes with development, staging and production.</p>}
        <ul className="rows">
          {projects?.map((p) => (
            <li key={p.key}>
              <Link href={`/p/${p.key}?env=production`} className="key">{p.key}</Link>
              <span>{p.name}</span>
              <span className="meta">{p.role}</span>
            </li>
          ))}
        </ul>

        <section className="section">
          <h2>New project</h2>
          <form className="form" onSubmit={create}>
            <label><span className="label">Key</span><input name="key" className="mono" required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" title="lowercase letters, digits and dashes" /></label>
            <label><span className="label">Name</span><input name="name" required maxLength={80} /></label>
            <button className="primary" type="submit">Create project</button>
          </form>
          {error && <p role="alert" className="error">{error}</p>}
          {created && (
            <div className="notice" role="status">
              <p><strong>Copy these SDK keys now — they are shown only once.</strong> Server keys go in backend code; client keys only see flags marked client-visible.</p>
              <table>
                <thead><tr><th>Environment</th><th>Server key</th><th>Client key</th></tr></thead>
                <tbody>
                  {Object.entries(created.sdkKeys).map(([env, k]) => (
                    <tr key={env}><td>{env}</td><td><code>{k.server}</code></td><td><code>{k.client}</code></td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </>
  );
}
