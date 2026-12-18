// The PornoLab Discover shelf: the newest releases from that Prowlarr indexer,
// each matched to a TPDB/StashDB title when (and only when) the match is
// certain, so the tile can show the catalog poster and open its detail page.
//
// A release post is free text: "[Studio / Site] Title [Performer] (id) [date,
// tags, 3072p, ...]", or "Русское название / English Title (Studio) [2024, ...]".
// parseReleaseTitle pulls out the studio, title, performers and date; the
// matcher searches the providers for the title and accepts a candidate only
// when its title is the same title AND something independent agrees (studio,
// a performer, or the exact date). Two equally good candidates, or none,
// mean no match: a wrong poster is worse than no poster.
//
// Matching is bounded: three searches at a time, a time budget per shelf load
// (what is not matched by then keeps matching in the background and shows on
// the next load), and a per-release cache with a TTL, a shorter one for "no
// match" and a short one for a failed lookup. A provider that fails never
// fails the shelf. The providers' own request gates keep TPDB's rate limit.

import { hiddenTitleMatcher } from "./catalog-visibility.ts";
import { latestPornolab } from "./prowlarr.ts";
import {
  providerConfigured,
  searchCatalog,
  type CatalogSearchPage,
  type CatalogSearchQuery,
} from "./providers.ts";
import { transmissionConfigured } from "./transmission.ts";
import { normalizeFacetName } from "../lib/contracts.ts";
import type {
  CatalogDetail,
  CatalogTagSelection,
  IntegrationConfig,
  ReleaseTile,
  Shelf,
} from "../lib/contracts.ts";
import { normalizePerformerName } from "./performer-match.ts";

// --- title parsing -------------------------------------------------------

export type ParsedRelease = {
  /** Studio and site names, as posted ("La Casa", "SexLikeReal"). */
  studios: string[];
  /** The Latin-script title, with a leading performer or studio kept. */
  title: string;
  /** The part after the first " - ", when there is one. */
  tail: string | null;
  performers: string[];
  /** ISO date when the post carries a full one. */
  date: string | null;
  year: number | null;
};

const CYRILLIC = /[\u0400-\u04FF]/;
const TECH =
  /\b(?:\d{3,4}p|\d+k|vr|sbs|sidebyside|siterip|webrip|web-dl|hdrip|bdrip|mp4|mkv|h\.?26[45]|uhd|oculus|vive|quest|rift)\b/i;
const FULL_DATE = /\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/;
const YEAR = /\b((?:19|20)\d{2})\b/;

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
      else if (/[,;]/.test(body) || TECH.test(body) || FULL_DATE.test(body))
        dateOf(body);
      else
        for (const p of body.split(/[,&/]/))
          if (p.trim() && !CYRILLIC.test(p)) performers.push(p.trim());
    } else if (/^\d+$/.test(body)) {
      // A forum or catalog id: "(98905)".
    } else if (/^(?:19|20)\d{2}\.?$/.test(body)) {
      dateOf(body);
    } else if (body && !TECH.test(body) && !CYRILLIC.test(body)) {
      addStudios(body);
    }
  }
  text += raw.slice(last);

  const segments = text
    .split(/\s+\/\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => /\p{L}/u.test(s) && !CYRILLIC.test(s));
  const title = segments[0]?.replace(/[\s\-–—:,.]+$/, "");
  if (!title || title.length < 3) return null;

  let tail: string | null = null;
  const dash = /\s[-–—]\s/.exec(title);
  if (dash) {
    const head = title.slice(0, dash.index).trim();
    const rest = title.slice(dash.index + dash[0].length).trim();
    if (rest.length >= 3) tail = rest;
    // "Performer - Scene": a short head with no digits reads as a name.
    if (head && head.split(/\s+/).length <= 3 && !/\d/.test(head))
      performers.push(head);
  }
  return { studios, title, tail, performers, date, year };
}

// --- matching ------------------------------------------------------------

const norm = (s: string) => normalizePerformerName(s);

/** Same title, plus one independent agreement. */
export function matchScore(parsed: ParsedRelease, d: CatalogDetail): number {
  const cand = norm(d.title);
  if (!cand) return 0;
  const wanted = [parsed.title, parsed.tail].flatMap((t) =>
    t ? [norm(t)] : [],
  );
  if (!wanted.includes(cand)) return 0;
  let agree = 0;
  const studio = d.studio?.name ? normalizeFacetName(d.studio.name) : "";
  if (
    studio &&
    parsed.studios.some((s) => {
      const n = normalizeFacetName(s);
      return (
        n.length >= 4 &&
        studio.length >= 4 &&
        (n === studio || n.includes(studio) || studio.includes(n))
      );
    })
  )
    agree++;
  const names = new Set(d.credits.map((c) => norm(c.name)));
  if (parsed.performers.some((p) => names.has(norm(p)))) agree++;
  if (parsed.date && d.releaseDate === parsed.date) agree++;
  return agree;
}

/** The one candidate that scores. Two equally good candidates from the same
 * provider are ambiguous and give none; the same release listed by both
 * providers is not ambiguous, and the first provider (TPDB) wins the tie. */
export function pickMatch(
  parsed: ParsedRelease,
  candidates: CatalogDetail[],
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
      .map((d) => ({ d, score: matchScore(parsed, d) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length === 0) continue;
    if (scored.length > 1 && scored[1]!.score === scored[0]!.score) continue;
    if (!best || scored[0]!.score > best.score) best = scored[0]!;
  }
  return best?.d ?? null;
}

type Search = (query: CatalogSearchQuery) => Promise<CatalogSearchPage>;
let search: Search = searchCatalog;
/** Test seam: replaces the provider search. */
export function setCatalogSearchForTest(fn: Search | undefined): void {
  search = fn ?? searchCatalog;
}

const HIT_TTL_MS = 6 * 3600_000;
const MISS_TTL_MS = 30 * 60_000;
const ERROR_TTL_MS = 2 * 60_000;
const CACHE_MAX = 500;
const CONCURRENCY = 3;
let budgetMs = 4000;
export function setMatchBudgetForTest(ms: number | undefined): void {
  budgetMs = ms ?? 4000;
}

// In memory: a restart only costs a re-match. ponytail: per process, move to
// discover_cache if matches should survive restarts.
const cache = new Map<
  string,
  { at: number; ttl: number; match: CatalogDetail | null }
>();
const inflight = new Map<string, Promise<void>>();
export function resetMatchCache(): void {
  cache.clear();
  inflight.clear();
}

function remember(key: string, match: CatalogDetail | null, ttl: number): void {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: Date.now(), ttl, match });
}

const fresh = (key: string) => {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < hit.ttl ? hit : undefined;
};

async function matchOne(key: string, title: string): Promise<void> {
  const parsed = parseReleaseTitle(title);
  if (!parsed) return remember(key, null, MISS_TTL_MS);
  const query = parsed.tail ?? parsed.title;
  // One provider after the other: at most CONCURRENCY searches in flight, and
  // TPDB's request gate is never hit by a burst from one release.
  const found: CatalogDetail[] = [];
  let failed = false;
  const asks: CatalogSearchQuery[] = [
    ...(providerConfigured("tpdb")
      ? [{ provider: "tpdb", kind: "movie", query, perPage: 10 } as const]
      : []),
    ...(providerConfigured("stashdb")
      ? [{ provider: "stashdb", kind: "scene", query, perPage: 10 } as const]
      : []),
  ];
  for (const ask of asks) {
    try {
      found.push(...(await search(ask)).items);
    } catch {
      failed = true;
    }
  }
  const match = pickMatch(parsed, found);
  // A failed side may have held the match: retry soon, not in half an hour.
  remember(
    key,
    match,
    match ? HIT_TTL_MS : failed ? ERROR_TTL_MS : MISS_TTL_MS,
  );
}

/** What matched within the time budget, by release key. The rest carries on
 * in the background and fills the cache for the next load. */
export async function matchReleases(
  items: { key: string; title: string }[],
): Promise<Map<string, CatalogDetail>> {
  const todo = items.filter((it) => !fresh(it.key));
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const it = todo[next++]!;
      let job = inflight.get(it.key);
      if (!job) {
        job = matchOne(it.key, it.title)
          .catch(() => remember(it.key, null, ERROR_TTL_MS))
          .finally(() => inflight.delete(it.key));
        inflight.set(it.key, job);
      }
      await job;
    }
  };
  const all = Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    all,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    }),
  ]);
  clearTimeout(timer);
  const out = new Map<string, CatalogDetail>();
  for (const it of items) {
    const hit = fresh(it.key);
    if (hit?.match) out.set(it.key, hit.match);
  }
  return out;
}

// --- the shelf -------------------------------------------------------------

export const PORNOLAB_RAIL = 24;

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

/** Null when the PornoLab indexer is missing or disabled, or has nothing. A
 * Prowlarr failure throws for the caller to name. A matched title the account
 * hides by tag shows as a plain tile: its poster is not shown either. */
export async function pornolabShelf(
  config: IntegrationConfig,
  hiddenTags: CatalogTagSelection[],
): Promise<Shelf | null> {
  const { releases } = await latestPornolab(config);
  if (releases.length === 0) return null;
  const top = releases.slice(0, PORNOLAB_RAIL);
  const matches = await matchReleases(
    top.map((r) => ({ key: r.key, title: r.title })),
  );
  const hidden = hiddenTitleMatcher(hiddenTags);
  const items: ReleaseTile[] = top.map((release) => {
    const match = matches.get(release.key);
    return match && !hidden(match) ? { release, match } : { release };
  });
  return {
    ...PORNOLAB_SHELF_BASE,
    items,
    grabEnabled: transmissionConfigured(config),
  };
}
