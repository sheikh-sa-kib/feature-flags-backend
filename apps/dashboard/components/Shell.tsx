'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { api, ENVS, type EnvKey } from '@/lib/api';

interface Props {
  project: string;
  env: EnvKey;
  configVersion?: number | null;
  children: React.ReactNode;
}

/**
 * The environment band IS the structure: production turns it into a full ink block, so you can
 * never mistake which environment a change affects (Design.md §5.1).
 */
export function Shell({ project, env, configVersion, children }: Props) {
  const path = usePathname();
  const base = `/p/${project}`;
  const tabs = [
    { href: base, label: 'Flags' },
    { href: `${base}/audit`, label: 'Audit' },
    { href: `${base}/sdk`, label: 'SDKs' },
  ];
  return (
    <>
      <header className="topbar">
        <span>
          <Link href="/" className="brand">Switchboard</Link> <span className="key" style={{ marginLeft: 12 }}>{project}</span>
        </span>
        <button
          type="button"
          onClick={async () => {
            await api('/auth/logout', { method: 'POST' }).catch(() => {});
            window.location.href = '/sign-in';
          }}
        >
          Sign out
        </button>
      </header>
      <div className={`band band-${env}`} role="region" aria-label={`Environment: ${env}`}>
        <span className="env-name">{env}</span>
        <nav aria-label="Environment" style={{ display: 'flex', gap: 8 }}>
          {ENVS.map((e) => (
            <Link key={e} href={`${path}?env=${e}`} aria-current={e === env ? 'page' : undefined}>
              {e}
            </Link>
          ))}
        </nav>
        {configVersion != null && <span className="version num meta">config v{configVersion}</span>}
      </div>
      <nav className="nav" aria-label="Sections">
        {tabs.map((t) => (
          <Link key={t.href} href={`${t.href}?env=${env}`} aria-current={path === t.href ? 'page' : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>
      <main>{children}</main>
    </>
  );
}
