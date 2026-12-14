import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import localFont from 'next/font/local';
import './globals.css';
import { PORTAL_DESCRIPTION, PORTAL_NAME, PORTAL_ORIGIN } from '@/components/client/brand';

// Self-hosted (CSP font-src 'self'). Cinzel echoes the logo's Trajan-style wordmark.
const cinzel = localFont({
  src: [
    { path: './fonts/cinzel-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: './fonts/cinzel-latin-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  variable: '--font-cinzel',
  display: 'swap',
});

export const metadata: Metadata = {
  metadataBase: new URL(PORTAL_ORIGIN),
  applicationName: PORTAL_NAME,
  title: {
    default: PORTAL_NAME,
    template: `%s | ${PORTAL_NAME}`,
  },
  description: PORTAL_DESCRIPTION,
  // A private portal: kept out of search results (robots.txt still lets crawlers see the
  // branded sign-in page, and keeps them away from /api).
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
  openGraph: {
    type: 'website',
    siteName: PORTAL_NAME,
    title: PORTAL_NAME,
    description: PORTAL_DESCRIPTION,
    url: '/',
    images: [{ url: '/brand/logo-square.png', alt: 'Quail Hollow Accounting Services LLC' }],
  },
  twitter: { card: 'summary', title: PORTAL_NAME, description: PORTAL_DESCRIPTION },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#5b4734',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading request headers opts every route into dynamic rendering, which the
  // per-request CSP nonce requires.
  await headers();
  return (
    <html lang="en" className={cinzel.variable}>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
