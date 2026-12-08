// Feed discovery: declared feeds on the page, then the homepage, then a
// common path that really serves RSS or Atom.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFeeds, looksLikeFeed, discoverFeed } from '../src/services/feedDiscovery';

const RSS = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>';
const ATOM = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title></feed>';

describe('extractFeeds', () => {
    test('reads rel=alternate RSS and Atom links, resolved against the page', () => {
        const html = '<head><link rel="alternate" type="application/rss+xml" href="/blog/rss.xml"><link rel="alternate" type="application/atom+xml" href="https://acme.com/atom.xml"></head>';
        assert.deepEqual(extractFeeds(html, 'https://acme.com/'), ['https://acme.com/blog/rss.xml', 'https://acme.com/atom.xml']);
    });

    test('ignores stylesheets, hreflang alternates, and puts comment feeds last', () => {
        const html = '<link rel="stylesheet" href="/a.css"><link rel="alternate" hreflang="de" href="/de"><link rel="alternate" type="application/rss+xml" href="/comments/feed"><link rel="alternate" type="application/rss+xml" href="/feed">';
        assert.deepEqual(extractFeeds(html, 'https://acme.com/'), ['https://acme.com/feed', 'https://acme.com/comments/feed']);
    });
});

describe('looksLikeFeed', () => {
    test('RSS and Atom yes, an HTML soft 404 no', () => {
        assert.equal(looksLikeFeed(RSS), true);
        assert.equal(looksLikeFeed(ATOM), true);
        assert.equal(looksLikeFeed('<!DOCTYPE html><html><body>Not found</body></html>'), false);
    });
});

describe('discoverFeed', () => {
    test('a feed declared on the page wins, with no fetches', async () => {
        const r = await discoverFeed({
            pageUrl: 'https://acme.com/', pageHtml: '<link rel="alternate" type="application/rss+xml" href="/feed">',
            homeUrl: 'https://acme.com/', homeHtml: null,
            fetchText: async () => { throw new Error('should not fetch'); },
        });
        assert.deepEqual(r, { url: 'https://acme.com/feed', via: 'page' });
    });

    test('falls back to the homepage, then to a probed path that serves XML', async () => {
        const fetched: string[] = [];
        const r = await discoverFeed({
            pageUrl: 'https://acme.com/product', pageHtml: '<html></html>',
            homeUrl: 'https://acme.com/', homeHtml: '<html></html>',
            fetchText: async (u) => {
                fetched.push(u);
                if (u === 'https://acme.com/feed') return '<!doctype html><html>home</html>';
                if (u === 'https://acme.com/blog/feed') return ATOM;
                return null;
            },
        });
        assert.deepEqual(r, { url: 'https://acme.com/blog/feed', via: 'probe' });
        assert.equal(fetched[0], 'https://acme.com/feed', 'the soft 404 was tried and rejected');
    });

    test('nothing found means nothing written', async () => {
        const r = await discoverFeed({ pageUrl: 'https://acme.com/', pageHtml: '', homeUrl: 'https://acme.com/', homeHtml: '', fetchText: async () => null });
        assert.equal(r.url, undefined);
    });
});
