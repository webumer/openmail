/**
 * Crawl files for search engines: /robots.txt and /sitemap.xml.
 *
 * The marketing pages are served by this app; the blog lives on a separate
 * host path (https://openmail.tools/blog/) that is not served here, so the
 * blog is referenced by absolute URL and through its own sitemap.
 */

/** Canonical origin of the marketing pages (matches the <link rel="canonical"> tags). */
export const SITE_ORIGIN = "https://mcp.openmail.tools";

/** Public blog, hosted on the root domain. */
export const BLOG_URL = "https://openmail.tools/blog/";
export const BLOG_SITEMAP_URL = "https://openmail.tools/blog/sitemap.xml";
export const ROOT_SITEMAP_URL = "https://openmail.tools/sitemap.xml";

/** Public, indexable pages served by this app. */
export const PUBLIC_PAGES: readonly string[] = ["/", "/privacy", "/terms", "/support", "/reviewers"];

/** Private, auth and API paths that crawlers do not need. */
const DISALLOWED_PATHS: readonly string[] = [
  "/dashboard",
  "/accounts",
  "/keys",
  "/apps/",
  "/logout",
  "/forgot",
  "/reset",
  "/oauth/",
  "/mcp",
  "/healthz",
  "/.well-known/",
];

export function robotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    ...DISALLOWED_PATHS.map((path) => `Disallow: ${path}`),
    "",
    `Sitemap: ${ROOT_SITEMAP_URL}`,
    `Sitemap: ${BLOG_SITEMAP_URL}`,
    "",
  ].join("\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Sitemap of the public app pages. The blog posts are listed in the separate
 * blog sitemap, which robots.txt references alongside this one.
 */
export function sitemapXml(): string {
  const urls = PUBLIC_PAGES.map(
    (path) => `  <url><loc>${escapeXml(`${SITE_ORIGIN}${path}`)}</loc></url>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n");
}
