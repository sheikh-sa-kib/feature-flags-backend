'use client';

import { use, useCallback, useEffect, useMemo, useState } from 'react';
import { evaluate, type FlagConfig, type Variation } from '@switchboard/eval-core';
import { Shell } from '@/components/Shell';
import { api, ApiError, isEnv, type EnvKey } from '@/lib/api';

interface EnvConfig {
  on: boolean;
  offVariation: number;
  individualTargets: { variation: number; keys: string[] }[];
  rules: { id: string; conditions: { attribute: string; op: string; values?: unknown[] }[]; variation?: number }[];
  fallthrough: { variation?: number; rollout?: { bucketBy: string; weights: { variation: number; weight: number }[] } };
}
interface FlagData {
  flag: { key: string; name: string; description: string; type: FlagConfig['type']; salt: string; variations: Variation[]; expiresAt: string | null };
  environments: { key: EnvKey; is_production: boolean; version: number; config: EnvConfig; summary: string; updated_at: string }[];
  role: 'owner' | 'editor' | 'viewer';
}
interface Audit { id: string; created_at: string; actor_label: string; action: string; reason: string | null; environment: string | null; before: EnvConfig | null; after: EnvConfig | null }
interface Schedule { id: string; environment: string; run_at: string; change: { on?: boolean; rolloutPercent?: number }; status: string; error: string | null }

const ORG_RULE = 'org-targeting';
const SAMPLE = Array.from({ length: 100 }, (_, i) => `sample-user-${i + 1}`);

/** % of contexts served variation 1 by the fallthrough (100 if it serves 1 outright). */
function rolloutPercent(c: EnvConfig): number {
  if (c.fallthrough.rollout) return (c.fallthrough.rollout.weights.find((w) => w.variation === 1)?.weight ?? 0) / 1000;
  return c.fallthrough.variation === 1 ? 100 : 0;
}

function describeChange(a: Audit): string {
  if (!a.before || !a.after) return '';
  const parts: string[] = [];
  if (a.before.on !== a.after.on) parts.push(`${a.before.on ? 'on' : 'off'} → ${a.after.on ? 'on' : 'off'}`);
  const pb = rolloutPercent(a.before), pa = rolloutPercent(a.after);
  if (pb !== pa) parts.push(`rollout ${pb}% → ${pa}%`);
  if (JSON.stringify(a.before.individualTargets) !== JSON.stringify(a.after.individualTargets)) parts.push('user targets changed');
  if (JSON.stringify(a.before.rules) !== JSON.stringify(a.after.rules)) parts.push('rules changed');
  return parts.join(' · ');
}

export default function FlagDetail({ params, searchParams }: { params: Promise<{ project: string; flag: string }>; searchParams: Promise<{ env?: string }> }) {
  const { project, flag } = use(params);
  const q = use(searchParams);
  const env: EnvKey = isEnv(q.env ?? null) ? (q.env as EnvKey) : 'production';
  const base = `/projects/${project}/flags/${flag}`;

  const [data, setData] = useState<FlagData | null>(null);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState(0);
  const [users, setUsers] = useState('');
  const [orgs, setOrgs] = useState('');
  const [reason, setReason] = useState('');
  const [confirmKey, setConfirmKey] = useState('');
  const [guardOpen, setGuardOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const [d, a, s] = await Promise.all([
        api<FlagData>(base),
        api<{ entries: Audit[] }>(`/projects/${project}/audit?flag=${flag}&limit=30`),
        api<{ schedules: Schedule[] }>(`${base}/schedules`),
      ]);
      setData(d);
      setAudit(a.entries);
      setSchedules(s.schedules);
      const cur = d.environments.find((e) => e.key === env);
      if (cur) {
        setPct(rolloutPercent(cur.config));
        setUsers(cur.config.individualTargets.find((t) => t.variation === 1)?.keys.join('\n') ?? '');
        setOrgs((cur.config.rules.find((r) => r.id === ORG_RULE)?.conditions[0]?.values ?? []).join(', '));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [base, project, flag, env]);
  useEffect(() => void load(), [load]);

  const cur = data?.environments.find((e) => e.key === env);
  const editable = data?.role !== 'viewer';
  const isProd = env === 'production';

  // Preview with the real evaluator: which of 100 sample users would get variation 1 at `pct`
  const preview = useMemo(() => {
    if (!data || !cur) return [];
    const cfg: FlagConfig = {
      key: data.flag.key, type: data.flag.type, salt: data.flag.salt, variations: data.flag.variations,
      ...cur.config, on: true, individualTargets: [], rules: [],
      fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 100_000 - Math.round(pct * 1000) }, { variation: 1, weight: Math.round(pct * 1000) }] } },
    };
    return SAMPLE.map((key) => evaluate(cfg, { key }, {}, null).variationId === 1);
  }, [data, cur, pct]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await fn();
      setMsg(label);
      setReason('');
      setConfirmKey('');
      setGuardOpen(false);
      await load();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? `${e.message}` : (e as Error).message);
      if (e instanceof ApiError && e.status === 409) await load();
    } finally {
      setBusy(false);
    }
  }

  const toggle = (on: boolean) =>
    run(on ? `Turned on in ${env}. Connected SDKs update within seconds.` : `Turned off in ${env}. Connected SDKs update within seconds.`, () =>
      api(`${base}/envs/${env}/toggle`, { method: 'POST', body: { on, reason: reason || undefined, version: cur!.version } })
    );

  const saveTargeting = () => {
    if (!cur) return;
    const keys = users.split(/[\s,]+/).filter(Boolean);
    const orgList = orgs.split(/[\s,]+/).filter(Boolean);
    const rules = cur.config.rules.filter((r) => r.id !== ORG_RULE);
    if (orgList.length) rules.unshift({ id: ORG_RULE, conditions: [{ attribute: 'orgId', op: 'in', values: orgList }], variation: 1 });
    const config: EnvConfig = { ...cur.config, individualTargets: keys.length ? [{ variation: 1, keys }] : [], rules };
    return run('Targeting saved.', () => api(`${base}/envs/${env}`, { method: 'PUT', body: { version: cur.version, config, reason: reason || 'targeting updated' } }));
  };

  if (error && !data) return <Shell project={project} env={env}><p role="alert" className="error">{error}</p></Shell>;
  if (!data || !cur) return <Shell project={project} env={env}><div className="skeleton" /><div className="skeleton" /></Shell>;

  const v1 = data.flag.variations.find((v) => v.id === 1)?.name ?? 'on';
  const v0 = data.flag.variations.find((v) => v.id === 0)?.name ?? 'off';
  const shown = preview.filter(Boolean).length;
  const needsGuard = isProd && cur.config.on;

  return (
    <Shell project={project} env={env} configVersion={null}>
      <p className="key" style={{ margin: 0 }}>{data.flag.key}</p>
      <h1>{data.flag.name}</h1>
      {data.flag.description && <p className="sentence">{data.flag.description}</p>}
      <p className="meta">Config v{cur.version} in {env} · last change {new Date(cur.updated_at).toLocaleString()}{data.flag.expiresAt && ` · turns itself off ${new Date(data.flag.expiresAt).toLocaleString()}`}</p>

      {msg && <p role="status" className="notice">{msg}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {!editable && <p className="notice">You have the viewer role: you can see everything but change nothing.</p>}

      <section className="section" aria-labelledby="s1">
        <h2 id="s1">1. Serving in {env}</h2>
        <p><span className={`state ${cur.config.on ? 'on' : 'off'}`}>{cur.config.on ? 'On' : 'Off'}</span> — <span className="sentence">{cur.summary}</span></p>
        {editable && (
          <div className="form">
            <label style={{ flex: '1 1 260px' }}><span className="label">Reason (kept in the audit log)</span><input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder={isProd ? 'Why are you changing production?' : 'optional'} /></label>
            {cur.config.on ? (
              needsGuard && !guardOpen ? (
                <button className="danger" onClick={() => setGuardOpen(true)}>Turn off in production…</button>
              ) : (
                <button className="danger" disabled={busy || (needsGuard && confirmKey !== data.flag.key)} onClick={() => toggle(false)}>Turn off</button>
              )
            ) : (
              <button className="primary" disabled={busy} onClick={() => toggle(true)}>Turn on in {env}</button>
            )}
          </div>
        )}
        {guardOpen && (
          <div className="notice" role="group" aria-labelledby="guard">
            <p id="guard">This turns <span className="key">{data.flag.key}</span> off for <strong>every user in production</strong>, within seconds. Type the flag key to confirm.</p>
            <input className="mono" value={confirmKey} onChange={(e) => setConfirmKey(e.target.value)} aria-label="Type the flag key to confirm" autoFocus />{' '}
            <button onClick={() => { setGuardOpen(false); setConfirmKey(''); }}>Cancel</button>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="s2">
        <h2 id="s2">2. Percentage rollout <span className="num">for everyone not targeted below</span></h2>
        <div className="bucketbar" aria-hidden="true">
          {100 - pct > 0 && <span className="v0" style={{ width: `${100 - pct}%` }}>{v0} {100 - pct}%</span>}
          {pct > 0 && <span className="v1" style={{ width: `${pct}%` }}>{v1} {pct}%</span>}
        </div>
        <div className="form" style={{ marginTop: 12 }}>
          <label style={{ flex: '1 1 300px' }}>
            <span className="label">Share served “{v1}”: <span className="pct">{pct}%</span></span>
            <input type="range" min={0} max={100} step={1} value={pct} disabled={!editable} onChange={(e) => setPct(Number(e.target.value))} aria-valuetext={`${pct} percent`} />
          </label>
          {editable && (
            <button className="primary" disabled={busy || pct === rolloutPercent(cur.config)} onClick={() => run(`Rollout set to ${pct}% in ${env}.`, () => api(`${base}/envs/${env}/rollout`, { method: 'POST', body: { percent: pct, reason: reason || undefined, version: cur.version } }))}>
              Apply {pct}%
            </button>
          )}
        </div>
        <p className="meta">Preview with the real evaluator: {shown} of 100 sample users get “{v1}”. Raising the percentage only adds users; nobody who has it loses it.</p>
        <div className="grid100" role="img" aria-label={`${shown} of 100 sample users would get ${v1}`}>
          {preview.map((on, i) => <i key={i} className={on ? 'on' : ''} />)}
        </div>
      </section>

      <section className="section" aria-labelledby="s3">
        <h2 id="s3">3. Targeting <span className="num">checked before the rollout</span></h2>
        <div className="form">
          <label style={{ flex: '1 1 260px' }}><span className="label">Users who always get “{v1}” (context key, one per line)</span><textarea rows={4} value={users} disabled={!editable} onChange={(e) => setUsers(e.target.value)} className="mono" /></label>
          <label style={{ flex: '1 1 260px' }}><span className="label">Organisations that get “{v1}” (attribute <code>orgId</code>, comma separated)</span><textarea rows={4} value={orgs} disabled={!editable} onChange={(e) => setOrgs(e.target.value)} className="mono" /></label>
          {editable && <button disabled={busy} onClick={saveTargeting}>Save targeting</button>}
        </div>
      </section>

      <section className="section" aria-labelledby="s4">
        <h2 id="s4">Scheduled changes</h2>
        {editable && (
          <form className="form" onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const action = String(f.get('action'));
            const change = action === 'on' ? { on: true } : action === 'off' ? { on: false } : { rolloutPercent: Number(f.get('percent')) };
            void run('Change scheduled.', () => api(`${base}/schedules`, { method: 'POST', body: { environment: env, runAt: new Date(String(f.get('runAt'))).toISOString(), change } }));
          }}>
            <label><span className="label">When (your local time)</span><input type="datetime-local" name="runAt" required /></label>
            <label><span className="label">Do</span><select name="action"><option value="on">Turn on</option><option value="off">Turn off</option><option value="pct">Set rollout %</option></select></label>
            <label><span className="label">% (for rollout)</span><input type="number" name="percent" min={0} max={100} defaultValue={50} /></label>
            <button type="submit" disabled={busy}>Schedule in {env}</button>
          </form>
        )}
        {schedules.length === 0 ? <p className="meta">Nothing scheduled.</p> : (
          <table>
            <thead><tr><th>When</th><th>Environment</th><th>Change</th><th>Status</th><th /></tr></thead>
            <tbody>
              {schedules.map((s) => (
                <tr key={s.id}>
                  <td className="num">{new Date(s.run_at).toLocaleString()}</td>
                  <td>{s.environment}</td>
                  <td>{s.change.rolloutPercent !== undefined ? `rollout ${s.change.rolloutPercent}%` : s.change.on ? 'turn on' : 'turn off'}</td>
                  <td>{s.status}{s.error && <span className="error"> — {s.error}</span>}</td>
                  <td>{s.status === 'pending' && editable && <button onClick={() => run('Schedule cancelled.', () => api(`/projects/${project}/schedules/${s.id}`, { method: 'DELETE' }))}>Cancel</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {editable && (
          <form className="form" style={{ marginTop: 16 }} onSubmit={(e) => {
            e.preventDefault();
            const v = String(new FormData(e.currentTarget).get('expires') || '');
            void run(v ? 'Expiry set.' : 'Expiry removed.', () => api(base, { method: 'PATCH', body: { expiresAt: v ? new Date(v).toISOString() : null } }));
          }}>
            <label><span className="label">Expiry: turn off everywhere at</span><input type="datetime-local" name="expires" /></label>
            <button type="submit" disabled={busy}>Save expiry</button>
          </form>
        )}
      </section>

      <section className="section" aria-labelledby="s5">
        <h2 id="s5">History</h2>
        {audit.length === 0 ? <p className="meta">No changes yet.</p> : (
          <table>
            <thead><tr><th>When</th><th>Who</th><th>Where</th><th>What</th><th>Reason</th></tr></thead>
            <tbody>
              {audit.map((a) => (
                <tr key={a.id}>
                  <td className="num">{new Date(a.created_at).toLocaleString()}</td>
                  <td>{a.actor_label}</td>
                  <td>{a.environment ?? 'all'}</td>
                  <td><span className="mono">{a.action}</span> <span className="meta">{describeChange(a)}</span></td>
                  <td>{a.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Shell>
  );
}
