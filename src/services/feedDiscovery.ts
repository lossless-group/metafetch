// A company's own RSS or Atom feed, for `page: feed` profile fields.
//
// Most sites declare their feed in a <link rel="alternate"> tag, but often
// only on the blog, not the homepage. So discovery tries, in order: the
// note's page, the site's homepage, then a short list of common feed paths.
// A guessed path counts only when it actually serves RSS or Atom XML, so a
// soft 404 that returns the homepage is never written as a feed.
//
// Lasso (ai-labs/lasso-agents) found feeds this way for 18 of 61 code-generator
// tools on 2026-12-07; the same order is used here.

import { attr, resolveAgainstBase } from './directFetchService';

const FEED_TYPES = /^application\/(rss|atom|feed)\+(xml|json)$|^application\/xml$|^text\/xml$/i;
// Comment feeds and per-tag or per-author feeds are not the company's feed.
const NOT_MAIN_FEED = /\/comments?\/|\/(tag|category|author)\//i;

/** Feed URLs a page declares in <link rel="alternate">, main feed first. */
export function extractFeeds(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const type = attr(tag, 'type') ?? '';
    const href = attr(tag, 'href');
    if (!href || !rel.includes('alternate') || !FEED_TYPES.test(type.trim())) continue;
    const url = resolveAgainstBase(href, baseUrl);
    if (!/^https?:\/\//i.test(url) || out.includes(url)) continue;
    out.push(url);
  }
  // Keep declaration order, but move comment and tag feeds to the back.
  return [...out.filter(u => !NOT_MAIN_FEED.test(u)), ...out.filter(u => NOT_MAIN_FEED.test(u))];
}

/** Paths tried, relative to the site root, when no page declares a feed. */
export const COMMON_FEED_PATHS = [
  '/feed', '/rss.xml', '/feed.xml', '/atom.xml', '/index.xml', '/rss',
  '/blog/feed', '/blog/rss.xml', '/blog/feed.xml', '/blog/atom.xml', '/blog/index.xml',
] as const;

/** Does this response body look like an RSS or Atom document (not an HTML page)? */
export function looksLikeFeed(body: string): boolean {
  const head = body.slice(0, 2000).trimStart();
  if (/^<!doctype html|^<html/i.test(head)) return false;
  return /<rss[\s>]|<feed[\s>][\s\S]*?xmlns=["']http:\/\/www\.w3\.org\/2005\/Atom|<rdf:RDF/i.test(head);
}

/** Fetches a URL's text, or null on any failure. Injected so discovery is testable. */
export type TextFetcher = (url: string) => Promise<string | null>;

export interface FeedDiscovery {
  /** The feed to write, or undefined when none was found. */
  url: string | undefined;
  /** Where it came from, for the report. */
  via: 'page' | 'homepage' | 'probe' | undefined;
}

/**
 * Finds the site's feed: declared on the note's page, then declared on the
 * homepage, then a verified common path. `pageHtml` and `homeHtml` are what
 * the fill command already fetched, so no page is read twice.
 */
export async function discoverFeed(opts: {
  pageUrl: string;
  pageHtml: string | null;
  homeUrl: string | null;
  homeHtml: string | null;
  fetchText: TextFetcher;
}): Promise<FeedDiscovery> {
  const { pageUrl, pageHtml, homeUrl, homeHtml, fetchText } = opts;
  const onPage = pageHtml ? extractFeeds(pageHtml, pageUrl)[0] : undefined;
  if (onPage) return { url: onPage, via: 'page' };

  let home = homeHtml;
  if (!home && homeUrl && homeUrl !== pageUrl) home = await fetchText(homeUrl);
  const onHome = home && homeUrl ? extractFeeds(home, homeUrl)[0] : undefined;
  if (onHome) return { url: onHome, via: 'homepage' };

  if (!homeUrl) return { url: undefined, via: undefined };
  for (const path of COMMON_FEED_PATHS) {
    const candidate = resolveAgainstBase(path, homeUrl);
    const body = await fetchText(candidate);
    if (body && looksLikeFeed(body)) return { url: candidate, via: 'probe' };
  }
  return { url: undefined, via: undefined };
}
