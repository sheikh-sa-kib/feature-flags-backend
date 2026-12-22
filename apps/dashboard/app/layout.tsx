import type { Metadata } from 'next';
import { Chivo, Chivo_Mono } from 'next/font/google';
import './globals.css';

const chivo = Chivo({ subsets: ['latin'], weight: ['400', '600', '900'], variable: '--font-chivo', display: 'swap' });
const chivoMono = Chivo_Mono({ subsets: ['latin'], weight: ['400', '600'], variable: '--font-chivo-mono', display: 'swap' });

export const metadata: Metadata = { title: 'Switchboard', description: 'Feature flags with local evaluation and safe rollouts' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${chivo.variable} ${chivoMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
