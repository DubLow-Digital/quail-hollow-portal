import { NextResponse } from 'next/server';
import { TERMS_URL } from '@/components/client/brand';

/**
 * The firm's Terms and Conditions lives on its website and covers the client portal (one
 * policy for the website, intake, texts and the portal). This short portal address goes there.
 */
export function GET() {
  return NextResponse.redirect(TERMS_URL, 308);
}
