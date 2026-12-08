// "Fill frontmatter from folder profile": the note's folder profile says which
// fields it should carry; the direct parser fills the empty ones from the
// note's page and, for social links, from the site's homepage; data recipes
// (Firecrawl, Fireround, recipe files) fill what it couldn't; a model fills
// what's left.

import { Notice, normalizePath, TFile, TFolder } from 'obsidian';
import type { App } from 'obsidian';
import { fetchPageHtml, htmlToText, isJunkTitle, parseDirectFetchHtml, parseOrReject } from '../services/directFetchService';
import { callData, callModel, parseRecipe, ModelCallError, type ModelRecipe, type ProviderSettings } from '../services/modelRecipes';
import { providerSettings } from '../services/modelProviderSettings';
import { chooseSocialLinks } from '../services/socialLinks';
import { discoverFeeds } from '../services/feedDiscovery';
import {
  needsSocials,
  needsFeed,
  parseProfile,
  planFill,
  resolveProfiles,
  fieldIsSet,
  modelSchema,
  modelPrompt,
  acceptModelValue,
  recipeOutput,
  formatRecipeValue,
  type FillReport,
  type FrontmatterProfile,
} from '../services/frontmatterProfiles';
import type { OpenGraphData } from '../types/open-graph-service';
import { extractFrontmatter } from '../utils/yamlFrontmatter';
import { TOOLING_SOCIALS_FILENAME, TOOLING_SOCIALS_PROFILE } from '../profiles/toolingSocials';
import { EXAMPLE_RECIPE, EXAMPLE_RECIPE_FILENAME } from '../profiles/exampleRecipe';
import { BOOKS_PROFILE, BOOKS_PROFILE_FILENAME } from '../profiles/books';

export type ProfilePicker = (profiles: FrontmatterProfile[]) => Promise<FrontmatterProfile | null>;

export interface FillOptions {
  profilesRoot: string;
  /** Bundled and vault recipes, model and data. */
  recipes: ModelRecipe[];
  providers: Record<string, ProviderSettings>;
  defaultModelProvider: string;
  /** Reads a secret by name: app.secretStorage.getSecret in the app. */
  getSecret: (name: string) => string | null;
}

/** Every recipe under the recipes folder, plus problems per file. */
export async function listVaultRecipes(app: App, root: string): Promise<{ recipes: ModelRecipe[]; problems: string[] }> {
  const prefix = normalizePath(root).replace(/\/$/, '') + '/';
  const recipes: ModelRecipe[] = [];
  const problems: string[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (!file.path.startsWith(prefix)) continue;
    const parsed = parseRecipe(await app.vault.cachedRead(file), file.path);
    if (!parsed) continue;
    if (parsed.recipe && !recipes.some(r => r.id === parsed.recipe?.id)) recipes.push(parsed.recipe);
    for (const p of parsed.problems) problems.push(`${file.path}: ${p}`);
  }
  return { recipes, problems };
}

/** Every profile under the profiles folder. Files without a metafetch-profile block are ignored. */
export async function listProfiles(app: App, root: string): Promise<FrontmatterProfile[]> {
  const prefix = normalizePath(root).replace(/\/$/, '') + '/';
  const out: FrontmatterProfile[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (!file.path.startsWith(prefix)) continue;
    const profile = parseProfile(await app.vault.cachedRead(file), file.path);
    if (profile) out.push(profile);
  }
  return out;
}

/** The site's homepage, where social links live even when the note's URL is a deeper page. */
export function siteRoot(url: string): string | null {
  try {
    return new URL(url).origin + '/';
  } catch {
    return null;
  }
}

const sameUrl = (a: string, b: string) => a.replace(/[?#].*$/, '').replace(/\/+$/, '') === b.replace(/[?#].*$/, '').replace(/\/+$/, '');

function summarize(profile: FrontmatterProfile, report: FillReport): string {
  const parts = [`Metafetch (${profile.title}):`];
  parts.push(report.filled.length ? `filled ${report.filled.join(', ')}.` : 'nothing new to fill.');
  if (report.ambiguous.length) {
    parts.push(`Not written, the page links more than one: ${report.ambiguous.map(a => `${a.key} (${a.candidates.join(' or ')})`).join('; ')}.`);
  }
  if (report.notFound.length) parts.push(`Not found: ${report.notFound.join(', ')}.`);
  if (report.skipped.length) parts.push(`Skipped (needs a provider this version lacks): ${report.skipped.join(', ')}.`);
  if (report.forModel.length) parts.push(`Not filled by the model: ${report.forModel.join(', ')}.`);
  return parts.join(' ');
}

async function tryFetch(url: string): Promise<{ html: string } | { error: string }> {
  try {
    return { html: await fetchPageHtml(url) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'unknown error' };
  }
}

export async function fillFromProfile(app: App, options: FillOptions, pick: ProfilePicker): Promise<void> {
  const { profilesRoot } = options;
  const file = app.workspace.getActiveFile();
  if (!(file instanceof TFile)) {
    new Notice('Metafetch: no active file');
    return;
  }

  const profiles = await listProfiles(app, profilesRoot);
  const { matches, tie } = resolveProfiles(profiles, file.path);
  if (matches.length === 0) {
    new Notice(`Metafetch: no frontmatter profile in ${profilesRoot} applies to ${file.parent?.path ?? 'this folder'}. "Create example frontmatter profile" adds one for Tooling.`);
    return;
  }
  const profile = tie ? await pick(matches) : matches[0] ?? null;
  if (!profile) return;
  await fillNoteWithProfile(app, options, file, profile);
}

/**
 * The Books profile: the vault's `books.md` in the profiles folder when it
 * has one (so its fields can be edited), otherwise the one bundled with
 * Metafetch, which needs nothing in the vault.
 */
export async function booksProfile(app: App, profilesRoot: string): Promise<FrontmatterProfile> {
  const path = normalizePath(`${profilesRoot}/${BOOKS_PROFILE_FILENAME}`);
  const file = app.vault.getAbstractFileByPath(path);
  if (file instanceof TFile) {
    const vault = parseProfile(await app.vault.cachedRead(file), file.path);
    if (vault && vault.fields.length > 0) return vault;
  }
  const bundled = parseProfile(BOOKS_PROFILE, `(bundled) ${BOOKS_PROFILE_FILENAME}`);
  if (!bundled) throw new Error('Metafetch: the bundled Books profile failed to parse');
  return bundled;
}

/**
 * "Fetch book reference details for frontmatter": the Books profile on the
 * active note, wherever it lives. A book note needs a title and, for a
 * confident match, its first author in book_authors.
 */
export async function fetchBookDetails(app: App, options: FillOptions): Promise<void> {
  const file = app.workspace.getActiveFile();
  if (!(file instanceof TFile)) {
    new Notice('Metafetch: no active file');
    return;
  }
  await fillNoteWithProfile(app, options, file, await booksProfile(app, options.profilesRoot));
}

/** Fills one note's empty fields from one profile: page, socials, data recipes, then a model. */
export async function fillNoteWithProfile(app: App, options: FillOptions, file: TFile, profile: FrontmatterProfile): Promise<void> {
  const content = await app.vault.read(file);
  const fm = extractFrontmatter(content) ?? {};
  const url = typeof fm['url'] === 'string' ? fm['url'].trim() : '';

  if (profile.fields.every(f => fieldIsSet(f, fm))) {
    new Notice(`Metafetch (${profile.title}): every field is already set.`);
    return;
  }

  // The page is read only for fields that come from it (or a model reading
  // it). A profile of data recipes looked up by title, like Books, needs no url.
  const open = profile.fields.filter(f => !fieldIsSet(f, fm));
  const needsPage = open.some(f => f.runnable || f.model);
  if (!url && !open.some(f => f.recipes.length > 0)) {
    new Notice('Metafetch: this note has no web address in its frontmatter to read from.');
    return;
  }

  const pending = new Notice(`Metafetch (${profile.title}): ${url && needsPage ? `reading ${url}` : 'looking up'}…`, 0);
  const pageFetch: { html: string } | { error: string } = url && needsPage
    ? await tryFetch(url)
    : { error: url ? 'not needed' : 'the note has no url' };
  let page: OpenGraphData | null = null;
  let pageError: string | null = 'error' in pageFetch ? pageFetch.error : null;
  if ('html' in pageFetch) {
    try {
      page = parseOrReject(pageFetch.html, url);
    } catch (err) {
      pageError = err instanceof Error ? err.message : 'unknown error';
    }
  }

  let socials = null;
  const wantsSocials = needsSocials(profile, fm);
  // A feed is only looked for when the page itself was readable: a site that
  // blocks the page will block its feed paths too.
  const wantsFeed = !!page && needsFeed(profile, fm);
  if (wantsSocials || wantsFeed) {
    const root = siteRoot(url);
    // The note's own page, when it was readable and not a bot-check page.
    const pageHtml = page && 'html' in pageFetch ? pageFetch.html : null;
    // The homepage itself, only when it was really served.
    let homeHtml: string | null = null;
    if (root && sameUrl(root, url)) {
      homeHtml = pageHtml;
    } else if (root) {
      const rootFetch = await tryFetch(root);
      // A blocked homepage's links are the blocker's, not the company's.
      if ('html' in rootFetch && !isJunkTitle(parseDirectFetchHtml(rootFetch.html, root).title)) homeHtml = rootFetch.html;
    }
    // A deep page the site does serve beats nothing: footers repeat site-wide.
    const socialsHtml = homeHtml ?? pageHtml;
    if (wantsSocials && socialsHtml && root) socials = chooseSocialLinks(socialsHtml, root, page?.site_name || undefined);

    if (wantsFeed && page) {
      const found = await discoverFeeds({
        pageUrl: url,
        pageHtml,
        homeUrl: root,
        homeHtml,
        fetchText: async (u) => {
          const r = await tryFetch(u);
          return 'html' in r ? r.html : null;
        },
      });
      if (found.urls.length) page = { ...page, feeds: found.urls };
    }
  }
  pending.hide();

  const wantsRecipes = profile.fields.some(f => f.recipes.length > 0 && !fieldIsSet(f, fm));
  if (!page && !socials && !wantsRecipes) {
    new Notice(`Metafetch (${profile.title}) failed — ${pageError ?? 'nothing could be read'}`);
    return;
  }

  const { values, report } = planFill(profile, fm, page, socials);
  const title = typeof fm['title'] === 'string' ? fm['title'] : file.basename;

  // Data recipes: each called at most once per note, and only while a field
  // still needs it. A field tries its recipes in the order its from: lists.
  const recipeNotes: string[] = [];
  if (report.forRecipes.length > 0) {
    const results = new Map<string, Record<string, unknown> | null>();
    for (const key of report.forRecipes) {
      const field = profile.fields.find(f => f.key === key);
      if (!field) continue;
      const output = recipeOutput(field);
      let filled = false;
      for (const id of field.recipes) {
        if (!results.has(id)) {
          const recipe = options.recipes.find(r => r.id === id);
          if (!recipe) {
            recipeNotes.push(`no recipe named "${id}"`);
            results.set(id, null);
            continue;
          }
          const working = new Notice(`Metafetch (${profile.title}): asking ${recipe.title}…`, 0);
          try {
            results.set(id, await callData({
              recipe,
              recipes: options.recipes,
              providers: options.providers,
              getSecret: options.getSecret,
              // Values found earlier in this run count, so a later recipe can use them.
              note: { url, title, frontmatter: { ...fm, ...values } },
            }));
          } catch (err) {
            recipeNotes.push(err instanceof Error ? err.message : `${recipe.title} failed`);
            results.set(id, null);
          } finally {
            working.hide();
          }
        }
        const raw = output ? results.get(id)?.[output] : undefined;
        const v = raw === undefined ? undefined : formatRecipeValue(field, raw);
        if (v !== undefined) {
          values[key] = v;
          report.filled.push(key);
          filled = true;
          break;
        }
      }
      if (filled) continue;
      if (field.model) report.forModel.push(key);
      else report.notFound.push(key);
    }
    report.forRecipes = [];
  }

  // Fields left for a model: one call per note, reading the page's text. No
  // page text, no call: a model asked about a page it can't see will guess.
  let modelNote = '';
  if (report.forModel.length > 0) {
    const fields = profile.fields.filter(f => report.forModel.includes(f.key));
    const recipeId = profile.modelProvider || options.defaultModelProvider;
    const recipe = options.recipes.find(r => r.id === recipeId);
    const html = 'html' in pageFetch && page ? pageFetch.html : null;
    if (!recipe) {
      modelNote = ` Model step skipped: no recipe named "${recipeId}".`;
    } else if (!html) {
      modelNote = ' Model step skipped: the page could not be read.';
    } else {
      const thinking = new Notice(`Metafetch (${profile.title}): asking ${recipe.title}…`, 0);
      try {
        const { system, prompt } = modelPrompt(fields, { title, url, frontmatter: fm }, htmlToText(html));
        const reply = await callModel({
          recipe,
          provider: providerSettings(options.providers, recipe),
          getSecret: options.getSecret,
          system,
          prompt,
          schema: modelSchema(fields),
        });
        for (const field of fields) {
          const v = acceptModelValue(field, reply.values[field.key]);
          if (v === undefined) continue;
          values[field.key] = v;
          report.filled.push(field.key);
          report.forModel = report.forModel.filter(k => k !== field.key);
        }
        modelNote = ` (${recipe.title}, ${reply.model})`;
      } catch (err) {
        modelNote = ` Model step failed: ${err instanceof ModelCallError || err instanceof Error ? err.message : 'unknown error'}`;
      } finally {
        thinking.hide();
      }
    }
  }
  if (report.filled.length > 0) {
    // processFrontMatter adds the new keys and leaves every other line of the
    // note's frontmatter as it was; rewriting the whole block would re-quote
    // values this command never meant to touch.
    await app.fileManager.processFrontMatter(file, (live: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) {
        // Re-checked against the live frontmatter: the note may have changed
        // while the pages were fetched.
        const current = live[key];
        if (current === undefined || current === null || current === '') live[key] = value;
      }
    });
  }
  const recipeNote = recipeNotes.length ? ` ${[...new Set(recipeNotes.map(n => n.replace(/\.+$/, '')))].join('. ')}.` : '';
  new Notice(summarize(profile, report) + recipeNote + modelNote, 15000);
  for (const a of report.ambiguous) console.debug(`Metafetch: ${file.path} ${a.key} candidates:`, a.candidates);
}

/** Writes the Tooling socials example into the profiles folder, unless it's already there. */
export async function createExampleProfile(app: App, profilesRoot: string): Promise<void> {
  await writeExample(app, profilesRoot, TOOLING_SOCIALS_FILENAME, TOOLING_SOCIALS_PROFILE, 'Edit its fields block to change what Tooling notes get.');
  await writeExample(app, profilesRoot, BOOKS_PROFILE_FILENAME, BOOKS_PROFILE, 'Edit its fields block to change what book notes get.');
}

/** Writes the example model recipe into the recipes folder, unless it's already there. */
export async function createExampleRecipe(app: App, recipesRoot: string): Promise<void> {
  await writeExample(app, recipesRoot, EXAMPLE_RECIPE_FILENAME, EXAMPLE_RECIPE, 'Open it for the steps to turn it on.');
}

async function writeExample(app: App, folder: string, filename: string, content: string, next: string): Promise<void> {
  const root = normalizePath(folder);
  const path = normalizePath(`${root}/${filename}`);
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing instanceof TFile) {
    new Notice(`Metafetch: ${path} already exists; it was left as is.`);
    return;
  }
  if (!(app.vault.getAbstractFileByPath(root) instanceof TFolder)) {
    await app.vault.createFolder(root);
  }
  await app.vault.create(path, content);
  new Notice(`Metafetch: created ${path}. ${next}`);
}
