import { store } from './store';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildRobotsTxt(publicOrigin: string): string {
  const origin = publicOrigin.replace(/\/+$/, '');
  return [
    'User-agent: *',
    'Allow: /',
    'Allow: /welcome',
    'Allow: /privacy',
    'Allow: /terms',
    'Allow: /u/',
    'Disallow: /api/',
    'Disallow: /admin',
    'Disallow: /review/',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
}

export function buildSitemapXml(publicOrigin: string): string {
  const origin = publicOrigin.replace(/\/+$/, '');
  const todayIso = new Date().toISOString().slice(0, 10);

  const staticEntries: Array<{
    loc: string;
    priority: string;
    changefreq: string;
    lastmod: string;
  }> = [
    {
      loc: `${origin}/`,
      priority: '1.0',
      changefreq: 'daily',
      lastmod: todayIso,
    },
    {
      loc: `${origin}/welcome`,
      priority: '0.9',
      changefreq: 'weekly',
      lastmod: todayIso,
    },
    {
      loc: `${origin}/privacy`,
      priority: '0.5',
      changefreq: 'monthly',
      lastmod: todayIso,
    },
    {
      loc: `${origin}/terms`,
      priority: '0.5',
      changefreq: 'monthly',
      lastmod: todayIso,
    },
  ];

  const bioEntries = store.listPublicBioSlugs().map((b) => ({
    loc: `${origin}/u/${encodeURIComponent(b.slug)}`,
    priority: '0.7',
    changefreq: 'daily',
    lastmod: b.updatedAt.slice(0, 10) || todayIso,
  }));

  const urlsXml = [...staticEntries, ...bioEntries]
    .map(
      (u) => `  <url>
    <loc>${escapeHtml(u.loc)}</loc>
    <lastmod>${escapeHtml(u.lastmod)}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urlsXml}
</urlset>
`;
}

export function resolveRouteSeoMeta(params: {
  reqPath: string;
  publicOrigin: string;
}): {
  title: string;
  description: string;
  canonicalUrl: string;
  ogImageUrl: string;
  robots: string;
  includeSoftwareJsonLd: boolean;
} {
  const origin = params.publicOrigin.replace(/\/+$/, '');
  const cleanPath = params.reqPath.split('?')[0] || '/';
  const ogImageUrl = `${origin}/og-card.png`;

  // 1. Dynamic Link-in-Bio (/u/:slug)
  const bioMatch = cleanPath.match(/^\/u\/([^/]+)\/?$/i);
  if (bioMatch) {
    const slug = decodeURIComponent(bioMatch[1]);
    const bioPage = store.getPublicBioPageBySlug(slug, false);
    if (bioPage) {
      const headline = bioPage.config.headline || bioPage.workspaceName;
      const desc =
        bioPage.config.bio?.trim() ||
        `Featured links and recent posts from ${headline} on OmniPost Studio.`;
      return {
        title: `${headline} (@${bioPage.config.slug}) — OmniPost Studio`,
        description: desc.slice(0, 200),
        canonicalUrl: `${origin}/u/${encodeURIComponent(bioPage.config.slug)}`,
        ogImageUrl,
        robots: 'index, follow',
        includeSoftwareJsonLd: false,
      };
    }
  }

  // 2. Dynamic Shareable Client Review (/review/:token) — rich Slack/iMessage preview, noindex for search
  const reviewMatch = cleanPath.match(/^\/review\/([^/]+)\/?$/i);
  if (reviewMatch) {
    const token = decodeURIComponent(reviewMatch[1]);
    const review = store.getPublicReviewByToken(token);
    if (review) {
      const postHeadline =
        review.job.master.title.trim() ||
        review.job.master.caption.split('\n')[0]?.trim().slice(0, 80) ||
        'Prepared cross-platform post';
      return {
        title: `Client Review · ${review.workspaceName} — OmniPost Studio`,
        description: `Review & approve "${postHeadline}" before scheduled publishing.`,
        canonicalUrl: `${origin}/review/${encodeURIComponent(token)}`,
        ogImageUrl,
        robots: 'noindex, nofollow',
        includeSoftwareJsonLd: false,
      };
    }
  }

  // 3. Private Admin route
  if (cleanPath.startsWith('/admin')) {
    return {
      title: 'Founder Console — OmniPost Studio',
      description: 'OmniPost Studio founder administration and API keys.',
      canonicalUrl: `${origin}/admin`,
      ogImageUrl,
      robots: 'noindex, nofollow',
      includeSoftwareJsonLd: false,
    };
  }

  // 4. Default Product / Landing / Studio SEO
  return {
    title:
      'OmniPost Studio — Upload Once, Publish Everywhere Without Tab Chaos',
    description:
      'Cross-platform publishing studio for creators & brands: smart 9:16 + 16:9 video reframing, -14 LUFS vocal audio leveling, multi-post threads, and 1st-comment reach protection across YouTube Shorts, TikTok, Instagram Reels, Facebook, X, Threads & Bluesky.',
    canonicalUrl: `${origin}${cleanPath === '/' ? '' : cleanPath}` || origin,
    ogImageUrl,
    robots: 'index, follow',
    includeSoftwareJsonLd: cleanPath === '/' || cleanPath === '/welcome',
  };
}

export function injectDynamicSeoHead(
  rawHtml: string,
  params: {
    reqPath: string;
    publicOrigin: string;
    googleVerificationToken?: string;
  }
): string {
  const meta = resolveRouteSeoMeta({
    reqPath: params.reqPath,
    publicOrigin: params.publicOrigin,
  });

  const tags: string[] = [
    `<title>${escapeHtml(meta.title)}</title>`,
    `<link rel="icon" type="image/png" sizes="64x64" href="/favicon.png?v=4" />`,
    `<link rel="shortcut icon" href="/favicon.ico?v=4" />`,
    `<link rel="apple-touch-icon" sizes="192x192" href="/app-icon.png?v=4" />`,
    `<meta name="description" content="${escapeHtml(meta.description)}" />`,
    `<meta name="robots" content="${escapeHtml(meta.robots)}" />`,
    `<link rel="canonical" href="${escapeHtml(meta.canonicalUrl)}" />`,
    `<meta property="og:site_name" content="OmniPost Studio" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${escapeHtml(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(meta.description)}" />`,
    `<meta property="og:url" content="${escapeHtml(meta.canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeHtml(meta.ogImageUrl)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeHtml(meta.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(meta.description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(meta.ogImageUrl)}" />`,
  ];

  if (params.googleVerificationToken) {
    tags.push(
      `<meta name="google-site-verification" content="${escapeHtml(
        params.googleVerificationToken
      )}" />`
    );
  }

  if (meta.includeSoftwareJsonLd) {
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: 'OmniPost Studio',
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web, iOS, Android',
      url: params.publicOrigin.replace(/\/+$/, ''),
      description: meta.description,
      offers: [
        {
          '@type': 'Offer',
          name: 'Starter',
          price: '0',
          priceCurrency: 'USD',
        },
        {
          '@type': 'Offer',
          name: 'Creator',
          price: '12',
          priceCurrency: 'USD',
        },
        {
          '@type': 'Offer',
          name: 'Studio',
          price: '29',
          priceCurrency: 'USD',
        },
      ],
    };
    tags.push(
      `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`
    );
  }

  const stripped = rawHtml
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<link[^>]+rel=["'](?:shortcut\s+)?icon["'][^>]*>/gi, '');
  return stripped.replace('<head>', `<head>\n    ${tags.join('\n    ')}`);
}
