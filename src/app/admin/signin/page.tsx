import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getAdmin } from '@/lib/auth/admin';
import { safeNextPath } from '@/lib/auth/routes';
import { Alert, Card } from '@/components/ui';
import {
  BrandFooterLinks,
  BrandLogo,
  OFFICE_PHONE,
  OFFICE_PHONE_HREF,
  WEBSITE_URL,
} from '@/components/client/brand';
import { adminEmailLoginEnabled } from '@/lib/env';
import { LoginForm } from '@/app/login/login-form';
import { MicrosoftSignInButton } from './microsoft-sign-in-button';

export const metadata: Metadata = {
  title: 'Staff sign in',
  description: 'Staff sign-in for the Quail Hollow Accounting client portal.',
  robots: { index: false, follow: false },
};

const ERRORS: Record<string, string> = {
  denied: 'That Microsoft account is not allowed to use the admin area.',
  failed: 'Sign-in did not complete. Please try again.',
  unavailable: 'Sign-in is temporarily unavailable. Please try again in a few minutes.',
};

export default async function AdminSignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; expired?: string; signedout?: string; next?: string }>;
}) {
  const params = await searchParams;
  const admin = await getAdmin().catch(() => null);
  if (admin) redirect('/admin');

  const next = safeNextPath(params.next ?? null);
  const codeLogin = adminEmailLoginEnabled();

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-4 py-10">
      <Card className="space-y-5">
        <div>
          <BrandLogo size="sm" />
          <h1 className="mt-5 font-serif text-2xl font-semibold text-brand-900">Admin sign in</h1>
          <p className="mt-2 text-sm text-neutral-600">
            Staff sign-in for the Quail Hollow Accounting client portal. Use your Quail Hollow
            Microsoft account; only approved staff can sign in.
          </p>
          <p className="mt-2 text-sm text-neutral-600">
            Are you a client?{' '}
            <a href="/login" className="font-medium text-brand-700 underline">
              Sign in to the client portal
            </a>{' '}
            or call{' '}
            <a href={OFFICE_PHONE_HREF} className="font-medium text-brand-700 underline">
              {OFFICE_PHONE}
            </a>
            . Firm website:{' '}
            <a href={WEBSITE_URL} className="font-medium text-brand-700 underline">
              quailhollowaccounting.com
            </a>
            .
          </p>
        </div>
        {params.error && ERRORS[params.error] ? (
          <Alert tone="error">{ERRORS[params.error]}</Alert>
        ) : null}
        {params.expired ? (
          <Alert tone="warning">Your session ended. Please sign in again.</Alert>
        ) : null}
        {params.signedout ? <Alert tone="success">You are signed out.</Alert> : null}
        <MicrosoftSignInButton next={next} />
        {codeLogin ? (
          <div className="space-y-4 border-t border-neutral-100 pt-5">
            <div>
              <h2 className="text-base font-semibold text-brand-900">Or get a code by email</h2>
              <p className="mt-1 text-sm text-neutral-600">
                Use this if Microsoft sign-in is unavailable. Approved staff only.
              </p>
            </div>
            <LoginForm
              next={next?.startsWith('/admin') ? next : '/admin'}
              requestPath="/api/auth/admin/code/request"
              verifyPath="/api/auth/admin/code/verify"
            />
          </div>
        ) : null}
      </Card>
      <footer className="pt-6">
        <BrandFooterLinks />
      </footer>
    </main>
  );
}
