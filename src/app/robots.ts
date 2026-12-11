import type { MetadataRoute } from 'next';

/**
 * Crawlers may see the branded sign-in page, but stay out of the API (sign-in start and
 * callback routes included) and every signed-in area. Pages also carry noindex, and the
 * API sends X-Robots-Tag: noindex (next.config.ts), so nothing here is listed in search.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: ['/api/', '/auth/', '/admin/', '/account/', '/request/', '/people', '/continue'],
    },
  };
}
