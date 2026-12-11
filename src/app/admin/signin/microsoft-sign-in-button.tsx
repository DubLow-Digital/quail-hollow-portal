'use client';

import { useState } from 'react';
import { Alert } from '@/components/ui';
import { providerStartMessage, startProviderSignIn } from '@/lib/auth/provider-sign-in-browser';

/**
 * Admin "Sign in with Microsoft": a POST to the portal, which returns Microsoft's sign-in
 * URL for this page to open (never a plain link to the start endpoint).
 */
export function MicrosoftSignInButton({ next }: { next: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setError(null);
    setBusy(true);
    const started = await startProviderSignIn('/api/auth/signin/microsoft', next);
    if (!started.ok) {
      setError(providerStartMessage(started.error));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {error ? <Alert tone="error">{error}</Alert> : null}
      <button
        type="button"
        onClick={() => void start()}
        disabled={busy}
        className="flex min-h-12 w-full items-center justify-center gap-3 rounded-xl bg-brand-700 px-4 text-base font-medium text-white hover:bg-brand-800 disabled:cursor-not-allowed disabled:bg-brand-700/60"
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 21 21">
          <rect x="1" y="1" width="9" height="9" fill="#f25022" />
          <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
          <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
          <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
        </svg>
        Sign in with Microsoft
      </button>
      <p className="text-center text-xs text-neutral-600">
        You&apos;ll be sent to Microsoft to sign in securely, then brought back here.
      </p>
    </div>
  );
}
