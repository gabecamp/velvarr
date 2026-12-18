// The PornoLab Discover shelf: the newest releases from that Prowlarr indexer,
// each given the best poster the catalogs can honestly offer.
//
// A release post is free text: "[Studio / Site] Title [Performer] (id) [date,
// tags, 3072p, ...]", "[Site.com] Performer - Title (dd.mm.yyyy) [2025 г., ...]"
// or "Русское название / English Title (Studio) [2026 г., tags]".
// parseReleaseTitle pulls out the studio, titles, performers and date. The
// poster comes down a chain, stopping at the first link that holds:
//   1. a TPDB/StashDB title that is the same title AND has an independent
//      agreement (studio, a performer, or the exact date): a match;
//   2. a looser candidate (the title contains the main phrase and one signal
//      agrees, or studio + a date within 3 days, or studio + performer, with a
//      shared title word): a "likely" match, labelled so, never silent;
//   3. the release's own cover image from its public PornoLab topic page
//      (release-images.ts);
//   4. the recognised studio's own artwork from TPDB/StashDB;
//   5. nothing: a text tile.
// Two equally good candidates from one provider are ambiguous and give none,
// and sequel numbers must be equal: a wrong poster is worse than no poster.
//
// Matching is bounded: three releases at a time across the whole process
// (the foreground load goes first, background batches fill the rest), a time
// budget per load (what is not matched by then keeps matching in the
// background and shows on the next load), and a cache with a TTL per release:
// long for a hit, shorter for "no match", short for a failed lookup. A provider
// that fails never fails the shelf, and the providers' own request gates keep
// TPDB's rate limit.

import { hiddenTitleMatcher } from "./catalog-visibility.ts";
import { latestPornolab, PORNOLAB_RAIL_MAX } from "./prowlarr.ts";
import {
  providerConfigured,
  searchCatalog,
  type CatalogSearchPage,
  type CatalogSearchQuery,
} from "./providers.ts";
import {
  imageRefs,
  peekTopic,
  scheduleTopicImages,
  topicId,
} from "./release-images.ts";
import { transmissionConfigured } from "./transmission.ts";
import { normalizeFacetName } from "../lib/contracts.ts";
import type {
  CatalogDetail,
  CatalogTagSelection,
  IntegrationConfig,
  ReleaseTile,
  Shelf,
} from "../lib/contracts.ts";
import type { ReleaseView } from "../lib/releases.ts";
import { normalizePerformerName } from "./performer-match.ts";

// --- title parsing -------------------------------------------------------

export type ParsedRelease = {
  /** Studio and site names, as posted ("La Casa", "SexLikeReal"). */
  studios: string[];
  /** The Latin-script title, with a leading performer or studio kept. */
  title: string;
  /** The part after the first " - " (scene suffix removed), when there is one. */
  tail: string | null;
  /** The text before that " - ": a performer, performers or a studio. It is
   * only ever compared with catalog data, never searched for. */
  lead: string | null;
  /** Other Latin titles of a "Русское / English Title" post. */
  alts: string[];
  performers: string[];
  /** ISO date when the post carries a full one. */
  date: string | null;
  year: number | null;
  /** A multi-scene pack or collection: never matched to one scene. */
  pack: boolean;
};

const CYRILLIC = /[\u0400-\u04FF]/;
const TECH =
  /\b(?:\d{3,4}p|\d+k|vr|sbs|sidebyside|siterip|webrip|web-dl|hdrip|bdrip|mp4|mkv|h\.?26[45]|uhd|oculus|vive|quest|rift)\b/i;
const FULL_DATE = /\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/;
const DMY = /\b(\d{2})\.(\d{2})\.((?:19|20)\d{2})\b/;
const YEAR = /\b((?:19|20)\d{2})\b/;
const SITE = /\.(?:com|net|org|xxx)\b/i;
const SCENE_SUFFIX =
  /\s+[-–—]\s*(?:scene|part|clip|сцена|часть)\s*(\d+)(\s*[-–]\s*\d+)?\s*$/i;
const PACK =
  /\b(?:pack|collection|compilation|megapack|\d+\s*(?:scenes|videos|clips)|scenes?\s*\d+\s*[-–]\s*\d+)\b|сборник/i;

const cleanName = (s: string) =>
  s
    .trim()
    .replace(/\.(?:com|net|org|xxx)$/i, "")
    .trim();

/** Null when nothing Latin is left to search for. */
export function parseReleaseTitle(raw: string): ParsedRelease | null {
  const studios: string[] = [];
  const performers: string[] = [];
  let date: string | null = null;
  let year: number | null = null;
  const dateOf = (text: string) => {
    const full = FULL_DATE.exec(text);
    if (full) {
      date ??= `${full[1]}-${full[2]}-${full[3]}`;
      year ??= Number(full[1]);
      return true;
    }
    const dmy = DMY.exec(text);
    if (dmy && Number(dmy[2]) >= 1 && Number(dmy[2]) <= 12) {
      date ??= `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
      year ??= Number(dmy[3]);
      return true;
    }
    const y = YEAR.exec(text);
    if (y) {
      year ??= Number(y[1]);
      return true;
    }
    return false;
  };
  const addStudios = (text: string) => {
    for (const part of text.split("/")) {
      const name = cleanName(part);
      if (name && !CYRILLIC.test(name) && !TECH.test(name)) studios.push(name);
    }
  };

  const groups = /\[([^\]]*)\]|\(([^)]*)\)/g;
  let text = "";
  let last = 0;
  let first = true;
  for (let m = groups.exec(raw); m; m = groups.exec(raw)) {
    text += raw.slice(last, m.index);
    last = m.index + m[0].length;
    const square = m[1] !== undefined;
    const body = (m[1] ?? m[2] ?? "").trim();
    const leading = first && m.index === 0;
    first = false;
    if (square) {
      if (leading) addStudios(body);
      else if (SITE.test(body) && !/[,;]/.test(body)) addStudios(body);
      else if (
        /[,;]/.test(body) ||
        TECH.test(body) ||
        FULL_DATE.test(body) ||
        /^(?:19|20)\d{2}\b/.test(body)
      )
        dateOf(body);
      else
        for (const p of body.split(/[,&/]/))
          if (p.trim() && !CYRILLIC.test(p)) performers.push(p.trim());
    } else if (/^\d+$/.test(body)) {
      // A forum or catalog id: "(98905)".
    } else if (/^(?:19|20)\d{2}\.?$/.test(body)) {
      dateOf(body);
    } else if (/^\d{2}\.\d{2}\.(?:19|20)\d{2}$/.test(body)) {
      dateOf(body);
    } else if (FULL_DATE.test(body) && !/[A-Za-z]/.test(body)) {
      dateOf(body);
    } else if (body && !TECH.test(body) && !CYRILLIC.test(body)) {
      addStudios(body);
    }
  }
  text += raw.slice(last);

  const segments = text
    .split(/\s+\/\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => /\p{L}/u.test(s) && !CYRILLIC.test(s))
    .map((s) => s.replace(/[\s\-–—:,.]+$/, ""))
    .filter((s) => s.length >= 3);
  let title = segments[0];
  if (!title) return null;
  const alts = [...new Set(segments.slice(1))].filter((s) => s !== title);

  // "- Scene 1" names a scene of a longer title; "- Scene 1-4" is a pack.
  let pack = PACK.test(text);
  const scene = SCENE_SUFFIX.exec(title);
  if (scene) {
    if (scene[2]) pack = true;
    title = title.slice(0, scene.index).trim();
    if (title.length < 3) return null;
  }

  let tail: string | null = null;
  let lead: string | null = null;
  const dash = /\s[-–—]\s/.exec(title);
  if (dash) {
    const head = title.slice(0, dash.index).trim();
    const rest = title.slice(dash.index + dash[0].length).trim();
    if (rest.length >= 3) tail = rest;
    if (head) {
      lead = head;
      // "Performer - Scene", "A & B - Scene": short names with no digits.
      const names = head.split(/\s*(?:&|,|\+|\band\b)\s*/i).filter(Boolean);
      if (
        names.length <= 4 &&
        names.every((n) => n.split(/\s+/).length <= 3 && !/\d/.test(n))
      )
        performers.push(...names);
    }
  }
  return { studios, title, tail, lead, alts, performers, date, year, pack };
}

// --- matching ------------------------------------------------------------

const norm = (s: string) => normalizePerformerName(s);
const STOP = new Set([
  "the",
  "and",
  "with",
  "for",
  "her",
  "his",
  "from",
  "you",
  "your",
  "that",
  "this",
  "into",
  "are",
  "was",
]);
const SEQUEL = new Set([
  "part",
  "pt",
  "vol",
  "volume",
  "chapter",
  "episode",
  "ep",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "ii",
  "iii",
  "iv",
]);
const tokens = (s: string) =>
  norm(s)
    .split(" ")
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
const digitsOf = (s: string) => (norm(s).match(/\d+/g) ?? []).join(" ");

/** The titles a catalog entry may carry for this post. */
const wantedTitles = (p: ParsedRelease) =>
  [p.title, p.tail, ...p.alts].flatMap((t) => (t ? [norm(t)] : []));

function studioAgrees(p: ParsedRelease, d: CatalogDetail): boolean {
  const studio = d.studio?.name ? normalizeFacetName(d.studio.name) : "";
  if (studio.length < 4) return false;
  return [...p.studios, ...(p.lead ? [p.lead] : [])].some((s) => {
    const n = normalizeFacetName(s);
    return (
      n.length >= 4 &&
      (n === studio || n.includes(studio) || studio.includes(n))
    );
  });
}

function performerAgrees(p: ParsedRelease, d: CatalogDetail): boolean {
  const names = new Set(d.credits.map((c) => norm(c.name)));
  return p.performers.some((x) => names.has(norm(x)));
}

/** Days between the post's full date and the catalog's, or null. */
function dateGap(p: ParsedRelease, d: CatalogDetail): number | null {
  if (!p.date || !d.releaseDate) return null;
  const a = Date.parse(p.date);
  const b = Date.parse(d.releaseDate);
  return Number.isFinite(a) && Number.isFinite(b)
    ? Math.round(Math.abs(a - b) / 86_400_000)
    : null;
}

/** Same title, plus one independent agreement. */
export function matchScore(parsed: ParsedRelease, d: CatalogDetail): number {
  const cand = norm(d.title);
  if (!cand || !wantedTitles(parsed).includes(cand)) return 0;
  return (
    Number(studioAgrees(parsed, d)) +
    Number(performerAgrees(parsed, d)) +
    Number(dateGap(parsed, d) === 0)
  );
}

/** The looser test behind a "likely" tile. The titles must carry the same
 * numbers (a sequel is another title) and the pack posts never get here. */
export function looseScore(parsed: ParsedRelease, d: CatalogDetail): number {
  const cand = norm(d.title);
  if (cand.length < 4) return 0;
  const sameNumbers = wantedTitles(parsed).filter(
    (f) => digitsOf(f) === digitsOf(cand),
  );
  if (sameNumbers.length === 0) return 0;
  const studio = studioAgrees(parsed, d);
  const perf = performerAgrees(parsed, d);
  const gap = dateGap(parsed, d);
  const near = gap !== null && gap <= 3;
  const words = (s: string) => s.split(" ").length;
  // One title inside the other, the rest not saying "part two" or the like.
  const contained = (f: string) => {
    const [long, short] = f.length >= cand.length ? [f, cand] : [cand, f];
    return (
      long.includes(short) &&
      short.length >= 8 &&
      words(short) >= 2 &&
      !long
        .replace(short, " ")
        .split(" ")
        .some((t) => SEQUEL.has(t))
    );
  };
  const phrase = sameNumbers.some(contained);
  const candTokens = new Set(tokens(cand));
  const shared = sameNumbers.some((f) => {
    const t = tokens(f);
    const hit = t.filter((x) => candTokens.has(x)).length;
    return hit >= Math.min(2, t.length, candTokens.size) && hit > 0;
  });
  if (phrase && (studio || perf || near))
    return 3 + Number(studio) + Number(perf) + Number(near);
  if (studio && near && shared) return 2 + Number(perf);
  if (studio && perf && shared) return 2;
  return 0;
}

/** The one candidate that scores. Two equally good candidates from the same
 * provider are ambiguous and give none; the same release listed by both
 * providers is not ambiguous, and the first provider (TPDB) wins the tie. */
function pickBest(
  parsed: ParsedRelease,
  candidates: CatalogDetail[],
  score: (p: ParsedRelease, d: CatalogDetail) => number,
): CatalogDetail | null {
  let best: { d: CatalogDetail; score: number } | null = null;
  for (const provider of ["tpdb", "stashdb"] as const) {
    const seen = new Set<string>();
    const scored = candidates
      .filter((d) => d.reference.provider === provider)
      // The same record returned twice is one candidate, not a tie.
      .filter((d) => {
        const id = `${d.reference.kind}:${d.reference.id}`;
        return !seen.has(id) && !!seen.add(id);
      })
      .map((d) => ({ d, score: score(parsed, d) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length === 0) continue;
    if (scored.length > 1 && scored[1]!.score === scored[0]!.score) continue;
    if (!best || scored[0]!.score > best.score) best = scored[0]!;
  }
  return best?.d ?? null;
}

export const pickMatch = (parsed: ParsedRelease, c: CatalogDetail[]) =>
  pickBest(parsed, c, matchScore);
export const pickLikely = (parsed: ParsedRelease, c: CatalogDetail[]) =>
  pickBest(parsed, c, looseScore);

type Search = (query: CatalogSearchQuery) => Promise<CatalogSearchPage>;
let search: Search = searchCatalog;
/** Test seam: replaces the provider search. */
export function setCatalogSearchForTest(fn: Search | undefined): void {
  search = fn ?? searchCatalog;
}

const HIT_TTL_MS = 6 * 3600_000;
const MISS_TTL_MS = 30 * 60_000;
const ERROR_TTL_MS = 2 * 60_000;
const STUDIO_HIT_TTL_MS = 24 * 3600_000;
const STUDIO_MISS_TTL_MS = 6 * 3600_000;
const CACHE_MAX = 500;
const CONCURRENCY = 3;
let budgetMs = 4000;
export function setMatchBudgetForTest(ms: number | undefined): void {
  budgetMs = ms ?? 4000;
}

// One gate for the whole process: at most CONCURRENCY releases are being
// looked up at once however many loads and background batches are running,
// and a load someone is waiting on goes before background work.
const waiting: { high: (() => void)[]; low: (() => void)[] } = {
  high: [],
  low: [],
};
let active = 0;
async function slot<T>(high: boolean, fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY)
    await new Promise<void>((r) => (high ? waiting.high : waiting.low).push(r));
  else active++;
  try {
    return await fn();
  } finally {
    const next = waiting.high.shift() ?? waiting.low.shift();
    if (next) next();
    else active--;
  }
}

type StudioArt = { name: string; imageUrl?: string; logoUrl?: string };
type Verdict = {
  match: CatalogDetail | null;
  likely: boolean;
  studio: StudioArt | null;
};
const NONE: Verdict = { match: null, likely: false, studio: null };

// In memory: a restart only costs a re-match. ponytail: per process, move to
// discover_cache if matches should survive restarts.
const cache = new Map<string, { at: number; ttl: number; v: Verdict }>();
const studioCache = new Map<
  string,
  { at: number; ttl: number; art: StudioArt | null }
>();
const inflight = new Map<string, Promise<void>>();
export function resetMatchCache(): void {
  cache.clear();
  studioCache.clear();
  inflight.clear();
}

function remember(key: string, v: Verdict, ttl: number): void {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: Date.now(), ttl, v });
}

const fresh = (key: string) => {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < hit.ttl ? hit : undefined;
};

const asksFor = (query: string): CatalogSearchQuery[] => [
  ...(providerConfigured("tpdb")
    ? [{ provider: "tpdb", kind: "movie", query, perPage: 10 } as const]
    : []),
  ...(providerConfigured("stashdb")
    ? [{ provider: "stashdb", kind: "scene", query, perPage: 10 } as const]
    : []),
];

/** The studio's own artwork: a studio entity whose name is exactly the
 * posted one and that has a logo or poster. Cached per studio name, so a rail
 * of one site's releases costs one lookup. Null on none; `failed` when a
 * provider could not answer. */
async function studioArt(
  names: string[],
): Promise<{ art: StudioArt | null; failed: boolean }> {
  let failed = false;
  for (const name of names) {
    const key = normalizeFacetName(name);
    if (key.length < 4) continue;
    const hit = studioCache.get(key);
    let art: StudioArt | null;
    if (hit && Date.now() - hit.at < hit.ttl) art = hit.art;
    else {
      art = null;
      let broke = false;
      const asks: CatalogSearchQuery[] = [
        ...(providerConfigured("tpdb")
          ? [
              {
                provider: "tpdb",
                kind: "studio",
                query: name,
                perPage: 10,
              } as const,
            ]
          : []),
        ...(providerConfigured("stashdb")
          ? [{ provider: "stashdb", kind: "studio", query: name } as const]
          : []),
      ];
      for (const ask of asks) {
        try {
          const found = (await search(ask)).items.filter(
            (d) =>
              normalizeFacetName(d.title) === key && (d.logoUrl ?? d.imageUrl),
          );
          const best = found.find((d) => d.logoUrl) ?? found[0];
          if (best) {
            art = {
              name: best.title,
              ...(best.logoUrl ? { logoUrl: best.logoUrl } : {}),
              ...(best.imageUrl ? { imageUrl: best.imageUrl } : {}),
            };
            break;
          }
        } catch {
          broke = true;
        }
      }
      if (!art && broke) failed = true;
      else if (studioCache.size < CACHE_MAX)
        studioCache.set(key, {
          at: Date.now(),
          ttl: art ? STUDIO_HIT_TTL_MS : STUDIO_MISS_TTL_MS,
          art,
        });
    }
    if (art) return { art, failed: false };
  }
  return { art: null, failed };
}

async function matchOne(key: string, title: string): Promise<void> {
  const parsed = parseReleaseTitle(title);
  if (!parsed) return remember(key, NONE, MISS_TTL_MS);
  // The scene title, then an English alternative of a bilingual post. One
  // provider after the other, and the first strict match ends the search, so
  // a release costs as few requests as it can.
  const queries = [
    ...new Set([parsed.tail ?? parsed.title, ...parsed.alts.slice(0, 1)]),
  ];
  const found: CatalogDetail[] = [];
  let failed = false;
  let strict: CatalogDetail | null = null;
  lookup: for (const query of queries) {
    for (const ask of asksFor(query)) {
      try {
        found.push(...(await search(ask)).items);
      } catch {
        failed = true;
      }
      strict = pickMatch(parsed, found);
      if (strict) break lookup;
    }
  }
  const likely = strict || parsed.pack ? null : pickLikely(parsed, found);
  const match = strict ?? likely;
  let studio: StudioArt | null = null;
  if (!match) {
    const art = await studioArt(parsed.studios.slice(0, 2));
    studio = art.art;
    failed ||= art.failed;
  }
  // A failed side may have held the match: retry soon, not in half an hour.
  remember(
    key,
    { match, likely: !strict && !!likely, studio },
    match || studio ? HIT_TTL_MS : failed ? ERROR_TTL_MS : MISS_TTL_MS,
  );
}

function ensure(key: string, title: string, high: boolean): Promise<void> {
  if (fresh(key)) return Promise.resolve();
  let job = inflight.get(key);
  if (!job) {
    job = slot(high, () => matchOne(key, title))
      .catch(() => remember(key, NONE, ERROR_TTL_MS))
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

/** What the cache knows by release key. The first `eager` items are awaited
 * within the time budget; the rest, and anything the budget cut off, carry on
 * in the background and fill the cache for the next load. `pending` counts the
 * items with no answer yet. */
export async function releaseVerdicts(
  items: { key: string; title: string }[],
  eager = items.length,
): Promise<{ verdicts: Map<string, Verdict>; pending: number }> {
  const now = items.slice(0, eager).map((it) => ensure(it.key, it.title, true));
  for (const it of items.slice(eager)) void ensure(it.key, it.title, false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(now),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    }),
  ]);
  clearTimeout(timer);
  const verdicts = new Map<string, Verdict>();
  let pending = 0;
  for (const it of items) {
    const hit = fresh(it.key);
    if (hit) verdicts.set(it.key, hit.v);
    else pending++;
  }
  return { verdicts, pending };
}

/** The catalog title each release matched, by release key. */
export async function matchReleases(
  items: { key: string; title: string }[],
  eager = items.length,
): Promise<Map<string, CatalogDetail>> {
  const { verdicts } = await releaseVerdicts(items, eager);
  const out = new Map<string, CatalogDetail>();
  for (const [key, v] of verdicts) if (v.match) out.set(key, v.match);
  return out;
}

// --- the shelf -------------------------------------------------------------

/** Releases on the rail at most, and how many are matched before the answer. */
export const PORNOLAB_RAIL = PORNOLAB_RAIL_MAX;
export const PORNOLAB_EAGER = 24;

export const PORNOLAB_SHELF_BASE: Pick<
  Shelf,
  "id" | "title" | "source" | "kind" | "description"
> = {
  id: "pornolab",
  title: "PornoLab",
  description: "Newest PornoLab releases from Prowlarr",
  source: "prowlarr",
  kind: "releases",
};

/** Tiles for a list of releases: the poster chain of each, with the account's
 * hidden tags applied (a matched title it hides becomes a plain tile). */
export async function releaseTiles(
  releases: ReleaseView[],
  hiddenTags: CatalogTagSelection[],
): Promise<{ items: ReleaseTile[]; pending: number }> {
  const { verdicts, pending } = await releaseVerdicts(
    releases.map((r) => ({ key: r.key, title: r.title })),
    PORNOLAB_EAGER,
  );
  // The topic pages are read in the background, in rail order, a few at a
  // time; a tile gains its images on a later load (the rail asks again).
  scheduleTopicImages(releases.map((r) => r.infoUrl));
  let imagesPending = 0;
  const hidden = hiddenTitleMatcher(hiddenTags);
  const items = releases.map((release): ReleaseTile => {
    const v = verdicts.get(release.key);
    // A title the account hides leaves no trace of itself: no poster, no
    // studio art, no images.
    if (v?.match && hidden(v.match)) return { release };
    const id = topicId(release.infoUrl);
    const topic = id ? peekTopic(id) : null;
    if (id && topic === undefined) imagesPending++;
    const images =
      id && topic && (topic.cover || topic.shots.length > 0)
        ? imageRefs(id, topic)
        : undefined;
    const tile: ReleaseTile = { release };
    if (v?.match) {
      tile.match = v.match;
      if (v.likely) tile.likely = true;
    } else if (!images?.cover && v?.studio) tile.studio = v.studio;
    if (images) tile.images = images;
    return tile;
  });
  return { items, pending: pending + imagesPending };
}

/** Null when the PornoLab indexer is missing or disabled, or has nothing. A
 * Prowlarr failure throws for the caller to name. */
export async function pornolabShelf(
  config: IntegrationConfig,
  hiddenTags: CatalogTagSelection[],
): Promise<Shelf | null> {
  const { releases } = await latestPornolab(config);
  if (releases.length === 0) return null;
  const { items, pending } = await releaseTiles(
    releases.slice(0, PORNOLAB_RAIL),
    hiddenTags,
  );
  return {
    ...PORNOLAB_SHELF_BASE,
    items,
    pending,
    grabEnabled: transmissionConfigured(config),
  };
}
