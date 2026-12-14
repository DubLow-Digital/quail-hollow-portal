import { NextResponse } from 'next/server';
import { PRIVACY_URL } from '@/components/client/brand';

/**
 * The firm's Privacy Policy lives on its website and covers the client portal (one
 * policy for the website, intake, texts and the portal). This short portal address goes there.
 */
export function GET() {
  return NextResponse.redirect(PRIVACY_URL, 308);
}
