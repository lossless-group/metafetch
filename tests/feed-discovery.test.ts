// Feed discovery: every feed the page and homepage declare (a blog and a
// changelog are often separate streams), else every common path that really
// serves RSS or Atom.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFeeds, looksLikeFeed, discoverFeeds } from '../src/services/feedDiscovery';

const RSS = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>';
const ATOM = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title></feed>';
const link = (href: string, type = 'application/rss+xml') => `<link rel="alternate" type="${type}" href="${href}">`;

describe('extractFeeds', () => {
    test('reads every RSS and Atom link, resolved against the page', () => {
        const html = `<head>${link('/blog/rss.xml')}${link('https://acme.com/changelog/atom.xml', 'application/atom+xml')}</head>`;
        assert.deepEqual(extractFeeds(html, 'https://acme.com/'), ['https://acme.com/blog/rss.xml', 'https://acme.com/changelog/atom.xml']);
    });

    test('leaves out stylesheets, hreflang alternates, comment and tag feeds, and duplicates', () => {
        const html = `<link rel="stylesheet" href="/a.css"><link rel="alternate" hreflang="de" href="/de">${link('/comments/feed')}${link('/tag/ai/feed')}${link('/feed')}${link('/feed/')}`;
        assert.deepEqual(extractFeeds(html, 'https://acme.com/'), ['https://acme.com/feed']);
    });
});

describe('looksLikeFeed', () => {
    test('RSS and Atom yes, an HTML soft 404 no', () => {
        assert.equal(looksLikeFeed(RSS), true);
        assert.equal(looksLikeFeed(ATOM), true);
        assert.equal(looksLikeFeed('<!DOCTYPE html><html><body>Not found</body></html>'), false);
    });
});

describe('discoverFeeds', () => {
    test('declared feeds from the page and the homepage are merged, with no probing', async () => {
        const r = await discoverFeeds({
            pageUrl: 'https://acme.com/blog', pageHtml: link('/blog/rss.xml'),
            homeUrl: 'https://acme.com/', homeHtml: link('/blog/rss.xml') + link('/changelog/rss.xml'),
            fetchText: async () => { throw new Error('should not fetch'); },
        });
        assert.deepEqual(r.urls, ['https://acme.com/blog/rss.xml', 'https://acme.com/changelog/rss.xml']);
        assert.deepEqual(r.via, ['page', 'homepage']);
    });

    test('with nothing declared, every probed path that serves XML is kept', async () => {
        const r = await discoverFeeds({
            pageUrl: 'https://acme.com/', pageHtml: '<html></html>',
            homeUrl: 'https://acme.com/', homeHtml: '<html></html>',
            fetchText: async (u) => {
                if (u === 'https://acme.com/feed') return '<!doctype html><html>home</html>';
                if (u === 'https://acme.com/blog/feed') return ATOM;
                if (u === 'https://acme.com/changelog/rss.xml') return RSS;
                return null;
            },
        });
        assert.deepEqual(r.urls, ['https://acme.com/blog/feed', 'https://acme.com/changelog/rss.xml']);
        assert.deepEqual(r.via, ['probe']);
    });

    test('nothing found means nothing written', async () => {
        const r = await discoverFeeds({ pageUrl: 'https://acme.com/', pageHtml: '', homeUrl: 'https://acme.com/', homeHtml: '', fetchText: async () => null });
        assert.deepEqual(r.urls, []);
    });
});
