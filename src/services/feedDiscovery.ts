// A company's own RSS and Atom feeds, for `page: feeds` profile fields.
//
// A company often has more than one stream: a blog, a changelog, release
// notes, a status page, a podcast. So discovery collects every feed it can
// vouch for, not just the first, in this order: feeds declared on the note's
// page, feeds declared on the site's homepage, then common feed paths. A
// guessed path counts only when it actually serves RSS or Atom XML, so a soft
// 404 that returns the homepage is never written as a feed. Common paths are
// probed only when neither page declares a feed.
//
// Lasso (ai-labs/lasso-agents) found feeds this way for 18 of 61 code-generator
// tools on 2026-12-07; the same order is used here.

import { attr, resolveAgainstBase } from './directFetchService';

const FEED_TYPES = /^application\/(rss|atom|feed)\+(xml|json)$|^application\/xml$|^text\/xml$/i;
// Comment feeds and per-tag, per-category or per-author feeds are slices of a
// stream, not one of the company's streams.
const NOT_A_STREAM = /\/comments?\/|\/comments?\/?$|\/(tag|tags|category|categories|author)\//i;

const strip = (u: string) => u.replace(/#.*$/, '').replace(/\/+$/, '');

/** Feed URLs a page declares in <link rel="alternate">, in page order. */
export function extractFeeds(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const type = attr(tag, 'type') ?? '';
    const href = attr(tag, 'href');
    if (!href || !rel.includes('alternate') || !FEED_TYPES.test(type.trim())) continue;
    const url = resolveAgainstBase(href, baseUrl);
    if (!/^https?:\/\//i.test(url) || NOT_A_STREAM.test(url)) continue;
    if (!out.some(u => strip(u) === strip(url))) out.push(url);
  }
  return out;
}

/** Paths tried, relative to the site root, when no page declares a feed. */
export const COMMON_FEED_PATHS = [
  '/feed', '/rss.xml', '/feed.xml', '/atom.xml', '/index.xml',
  '/blog/feed', '/blog/rss.xml', '/blog/feed.xml', '/blog/atom.xml', '/blog/index.xml',
  '/changelog/rss.xml', '/changelog/feed', '/changelog.xml', '/changelog/atom.xml',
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
  /** Every feed found, page first, then homepage, then probed paths. Empty when none. */
  urls: string[];
  /** Where they came from, for the report. */
  via: Array<'page' | 'homepage' | 'probe'>;
}

/**
 * Finds the site's feeds. `pageHtml` and `homeHtml` are what the fill command
 * already fetched, so no page is read twice.
 */
export async function discoverFeeds(opts: {
  pageUrl: string;
  pageHtml: string | null;
  homeUrl: string | null;
  homeHtml: string | null;
  fetchText: TextFetcher;
}): Promise<FeedDiscovery> {
  const { pageUrl, pageHtml, homeUrl, homeHtml, fetchText } = opts;
  const urls: string[] = [];
  const via: FeedDiscovery['via'] = [];
  const add = (list: string[], from: FeedDiscovery['via'][number]) => {
    let added = false;
    for (const u of list) {
      if (urls.some(x => strip(x) === strip(u))) continue;
      urls.push(u);
      added = true;
    }
    if (added && !via.includes(from)) via.push(from);
  };

  if (pageHtml) add(extractFeeds(pageHtml, pageUrl), 'page');

  let home = homeHtml;
  if (!home && homeUrl && strip(homeUrl) !== strip(pageUrl)) home = await fetchText(homeUrl);
  if (home && homeUrl) add(extractFeeds(home, homeUrl), 'homepage');

  // Declared feeds are the site's own word; guessing paths on top of them
  // would mostly find the same streams under other names.
  if (urls.length === 0 && homeUrl) {
    const found: string[] = [];
    for (const path of COMMON_FEED_PATHS) {
      const candidate = resolveAgainstBase(path, homeUrl);
      const body = await fetchText(candidate);
      if (body && looksLikeFeed(body)) found.push(candidate);
    }
    add(found, 'probe');
  }
  return { urls, via };
}
