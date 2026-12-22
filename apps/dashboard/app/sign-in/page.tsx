'use client';

import { useState } from 'react';
import { api } from '@/lib/api';

export default function SignIn() {
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api(mode === 'in' ? '/auth/login' : '/auth/register', {
        method: 'POST',
        body: { email: f.get('email'), password: f.get('password'), ...(mode === 'up' ? { name: f.get('name') } : {}) },
      });
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.href = next?.startsWith('/') ? next : '/';
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 420 }}>
      <h1>Switchboard</h1>
      <p className="sentence">Feature flags evaluated inside your app, changed from here.</p>
      <form onSubmit={submit} style={{ display: 'grid', gap: 14, marginTop: 24 }}>
        {mode === 'up' && (
          <label>
            <span className="label">Name</span>
            <input name="name" required maxLength={80} autoComplete="name" />
          </label>
        )}
        <label>
          <span className="label">Email</span>
          <input name="email" type="email" required autoComplete="email" />
        </label>
        <label>
          <span className="label">Password</span>
          <input name="password" type="password" required minLength={8} autoComplete={mode === 'in' ? 'current-password' : 'new-password'} />
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <button className="primary" disabled={busy} type="submit">{busy ? 'Working…' : mode === 'in' ? 'Sign in' : 'Create account'}</button>
      </form>
      <p className="meta" style={{ marginTop: 16 }}>
        {mode === 'in' ? 'No account? ' : 'Have an account? '}
        <button type="button" onClick={() => setMode(mode === 'in' ? 'up' : 'in')} style={{ border: 'none', padding: 0, minHeight: 0, textDecoration: 'underline' }}>
          {mode === 'in' ? 'Create one' : 'Sign in'}
        </button>
      </p>
    </main>
  );
}
