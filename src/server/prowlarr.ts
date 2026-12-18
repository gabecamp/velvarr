// Prowlarr client: release search only (GET /api/v1/search) plus the status
// probe behind the admin connection check. Nothing here writes to Prowlarr.
//
// The Prowlarr downloadUrl carries the Prowlarr API key, so a full release
// never leaves the server: the browser gets ReleaseView (an opaque key, no
// URL to download from) and the server re-resolves that key when the release
// is grabbed. Prowlarr's guid is not unique across indexers and some
// indexers omit hashes, so the key is a hash of indexerId + guid.

import { createHash } from "node:crypto";

import { AppError, requestJson } from "./http.ts";
import { redactSecret } from "../lib/redact.ts";
import {
  RELEASE_QUERY_MAX,
  RELEASE_QUERY_MIN,
  type ReleaseView,
} from "../lib/releases.ts";
import type { IntegrationConfig } from "../lib/contracts.ts";

/** Results a search returns to the browser. ponytail: Prowlarr ignores the
 * `limit` parameter on some builds (50 came back for 100), so the cap is
 * enforced here after dedupe. */
export const RELEASE_CAP = 50;
let searchTimeoutMs = 30_000;
/** Test seam: a suite shortens the search deadline; undefined restores it. */
export function setSearchTimeoutForTest(ms: number | undefined): void {
  searchTimeoutMs = ms ?? 30_000;
}
const SEARCH_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 30 * 60_000;
const CACHE_MAX = 2000;

export interface ProwlarrStatus {
  configured: boolean;
  appName?: string;
  version?: string;
  indexerCount?: number;
}

/** A full release, server side only. */
export interface ProwlarrRelease extends ReleaseView {
  guid: string;
  downloadUrl: string | null;
  magnetUrl: string | null;
  infoHash: string | null;
}

function requireProwlarr(config: IntegrationConfig | null | undefined): {
  url: string;
  apiKey: string;
} {
  const p = config?.prowlarr;
  if (!p?.url || !p.apiKey) {
    throw new AppError(409, "not_configured", "Prowlarr is not configured.");
  }
  return p;
}

export function prowlarrConfigured(
  config: IntegrationConfig | null | undefined,
): boolean {
  return Boolean(config?.prowlarr?.url && config.prowlarr.apiKey);
}

const text = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null;

export async function getProwlarrStatus(
  config: IntegrationConfig,
): Promise<ProwlarrStatus> {
  const p = config?.prowlarr;
  if (!p?.url || !p.apiKey) return { configured: false };
  const [status, indexers] = await Promise.all([
    requestJson<{ appName?: unknown; version?: unknown }>(
      p.url,
      "/api/v1/system/status",
      p.apiKey,
      { service: "prowlarr" },
    ),
    requestJson<unknown>(p.url, "/api/v1/indexer", p.apiKey, {
      service: "prowlarr",
    }),
  ]);
  const appName = text(status?.appName, 64);
  // A Radarr-family server answers /api/v1 with 404, but a proxy can answer
  // anything: only a server that names itself something else is refused.
  if (appName !== null && appName.toLowerCase() !== "prowlarr") {
    throw new AppError(
      502,
      "upstream_bad_response",
      "That server is not Prowlarr.",
    );
  }
  return {
    configured: true,
    appName: appName ?? undefined,
    version: text(status?.version, 64) ?? undefined,
    indexerCount: Array.isArray(indexers)
      ? indexers.filter((i) => (i as { enable?: unknown })?.enable === true)
          .length
      : undefined,
  };
}

export function releaseKey(indexerId: number, guid: string): string {
  return createHash("sha256")
    .update(`${indexerId}\n${guid}`)
    .digest("hex")
    .slice(0, 32);
}

const RELEASE_KEY_RE = /^[0-9a-f]{32}$/;
export function isReleaseKey(value: unknown): value is string {
  return typeof value === "string" && RELEASE_KEY_RE.test(value);
}

function urlOf(v: unknown, schemes: readonly string[]): string | null {
  const s = text(v, 4096);
  if (s === null || /[\u0000-\u001f\u007f\s]/.test(s)) return null;
  try {
    const u = new URL(s);
    return schemes.includes(u.protocol) ? s : null;
  } catch {
    return null;
  }
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.trunc(v)
    : null;
}

/** One Prowlarr result to a release, or null when it cannot be grabbed or
 * identified. Metadata is not uniform across indexers, so every field but
 * the identity and the link is optional. */
export function normalizeRelease(
  raw: unknown,
  apiKey: string,
): ProwlarrRelease | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const guid = text(r.guid, 2048);
  const title = text(r.title, 500);
  const indexerId = r.indexerId;
  if (
    guid === null ||
    title === null ||
    typeof indexerId !== "number" ||
    !Number.isInteger(indexerId)
  )
    return null;
  const protocol = r.protocol === "usenet" ? "usenet" : "torrent";
  if (r.protocol !== "torrent" && r.protocol !== "usenet") return null;
  const downloadUrl = urlOf(r.downloadUrl, ["http:", "https:"]);
  const magnetUrl = urlOf(r.magnetUrl, ["magnet:"]);
  if (downloadUrl === null && magnetUrl === null) return null;
  let infoUrl = urlOf(r.infoUrl, ["http:", "https:"]);
  // A proxy link or anything carrying the key must never reach a browser.
  if (
    infoUrl !== null &&
    (/apikey=/i.test(infoUrl) || infoUrl.includes(apiKey))
  )
    infoUrl = null;
  const stamp =
    typeof r.publishDate === "string" ? Date.parse(r.publishDate) : NaN;
  const hash = text(r.infoHash, 64)?.toLowerCase() ?? null;
  return {
    key: releaseKey(indexerId, guid),
    guid,
    title,
    indexer: text(r.indexer, 120) ?? "Unknown indexer",
    indexerId,
    protocol,
    size: count(r.size),
    seeders: count(r.seeders),
    leechers: count(r.leechers),
    publishDate: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null,
    infoUrl,
    downloadUrl,
    magnetUrl,
    infoHash:
      hash !== null && /^[0-9a-f]{40}$|^[a-z2-7]{32}$/.test(hash) ? hash : null,
  };
}

/** Keeps the better-seeded copy of each release; identity is the hash when
 * the indexer gives one, else indexer + guid. */
export function dedupeReleases(list: ProwlarrRelease[]): ProwlarrRelease[] {
  const best = new Map<string, ProwlarrRelease>();
  for (const rel of list) {
    const id = rel.infoHash ?? rel.key;
    const held = best.get(id);
    if (!held || (rel.seeders ?? -1) > (held.seeders ?? -1)) best.set(id, rel);
  }
  return [...best.values()];
}

function byRank(a: ProwlarrRelease, b: ProwlarrRelease): number {
  return (
    (b.seeders ?? -1) - (a.seeders ?? -1) ||
    (Date.parse(b.publishDate ?? "") || 0) -
      (Date.parse(a.publishDate ?? "") || 0)
  );
}

function byNewest(a: ProwlarrRelease, b: ProwlarrRelease): number {
  return (
    (Date.parse(b.publishDate ?? "") || 0) -
    (Date.parse(a.publishDate ?? "") || 0)
  );
}

// In-memory: a restart or the TTL forgets a key, and the caller then searches
// again. Only releases this server itself returned are ever grabbable.
const cache = new Map<string, { at: number; release: ProwlarrRelease }>();

export function resetReleaseCache(): void {
  cache.clear();
  merged.clear();
  mergeInflight.clear();
}

function remember(list: ProwlarrRelease[]): void {
  const now = Date.now();
  for (const release of list) {
    cache.delete(release.key);
    cache.set(release.key, { at: now, release });
  }
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

export function cachedRelease(key: string): ProwlarrRelease | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.release;
}

export function validQuery(raw: string | null): string {
  const q = (raw ?? "").trim();
  if (
    q.length < RELEASE_QUERY_MIN ||
    q.length > RELEASE_QUERY_MAX ||
    /[\u0000-\u001f\u007f]/.test(q)
  ) {
    throw new AppError(
      400,
      "invalid_query",
      `The query must have ${RELEASE_QUERY_MIN} to ${RELEASE_QUERY_MAX} characters.`,
    );
  }
  return q;
}

async function fetchReleases(
  config: IntegrationConfig,
  query: string,
  only?: { indexerId: number },
  timeoutMs = searchTimeoutMs,
): Promise<{ releases: ProwlarrRelease[]; truncated: boolean }> {
  const p = requireProwlarr(config);
  const scope = only ? `&indexerIds=${only.indexerId}` : "";
  const rows = await requestJson<unknown>(
    p.url,
    `/api/v1/search?query=${encodeURIComponent(query)}&type=search&limit=100${scope}`,
    p.apiKey,
    {
      service: "prowlarr",
      timeoutMs,
      sizeLimit: SEARCH_BYTES,
    },
  );
  if (!Array.isArray(rows)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Prowlarr returned an unexpected search result.",
    );
  }
  const all = dedupeReleases(
    rows.flatMap((row) => {
      const rel = normalizeRelease(row, p.apiKey);
      return rel ? [rel] : [];
    }),
  ).sort(only ? byNewest : byRank);
  const releases = all.slice(0, RELEASE_CAP);
  remember(releases);
  return { releases, truncated: all.length > RELEASE_CAP };
}

/** The browser's view: no download URL, no guid, no hash. */
export function releaseView(r: ProwlarrRelease): ReleaseView {
  return {
    key: r.key,
    title: r.title,
    indexer: r.indexer,
    indexerId: r.indexerId,
    protocol: r.protocol,
    size: r.size,
    seeders: r.seeders,
    leechers: r.leechers,
    publishDate: r.publishDate,
    infoUrl: r.infoUrl,
  };
}

export async function searchReleases(
  config: IntegrationConfig,
  query: string,
): Promise<{ releases: ReleaseView[]; truncated: boolean }> {
  const found = await fetchReleases(config, validQuery(query));
  return {
    releases: found.releases.map(releaseView),
    truncated: found.truncated,
  };
}

/** The enabled PornoLab indexer's id, found by name so none is configured. */
async function pornolabIndexerId(
  config: IntegrationConfig,
): Promise<number | null> {
  const p = requireProwlarr(config);
  const list = await requestJson<unknown>(p.url, "/api/v1/indexer", p.apiKey, {
    service: "prowlarr",
    timeoutMs: searchTimeoutMs,
  });
  const hit = Array.isArray(list)
    ? list.find(
        (i) =>
          i &&
          typeof i === "object" &&
          i.enable !== false &&
          Number.isInteger(i.id) &&
          /pornolab/i.test(String(i.name ?? "")),
      )
    : undefined;
  return hit ? (hit.id as number) : null;
}

/** Releases the PornoLab rail shows at most. */
export const PORNOLAB_RAIL_MAX = 100;
const MERGE_TTL_MS = 10 * 60_000;
const MERGE_QUERY_TIMEOUT_MS = 15_000;
const MERGE_CONCURRENCY = 2;
/** The newest-50 empty query plus broad terms every PornoLab post carries a
 * few of. ponytail: Prowlarr answers at most 50 rows per query and does not
 * page (offset returns nothing), so a longer rail can only come from merging
 * different queries. Add terms here if the merged list stays short. */
function mergeTerms(): string[] {
  return (
    termsOverride ?? [
      "",
      "VR",
      "1080p",
      String(new Date().getFullYear()),
      "WEB-DL",
      "SiteRip",
    ]
  );
}
let termsOverride: string[] | undefined;
/** Test seam: the broad terms the rail merges; undefined restores them. */
export function setPornolabTermsForTest(terms: string[] | undefined): void {
  termsOverride = terms;
  merged.clear();
  mergeInflight.clear();
}
const merged = new Map<string, { at: number; releases: ProwlarrRelease[] }>();
const mergeInflight = new Map<string, Promise<ProwlarrRelease[]>>();

async function mergedPornolab(
  config: IntegrationConfig,
  indexerId: number,
): Promise<ProwlarrRelease[]> {
  const p = requireProwlarr(config);
  const id = `${p.url}#${indexerId}`;
  const hit = merged.get(id);
  if (hit && Date.now() - hit.at < MERGE_TTL_MS) {
    remember(hit.releases);
    return hit.releases;
  }
  let job = mergeInflight.get(id);
  if (!job) {
    job = (async () => {
      const terms = mergeTerms();
      const lists: ProwlarrRelease[][] = [];
      let failure: unknown;
      let next = 0;
      const worker = async () => {
        while (next < terms.length) {
          const term = terms[next++]!;
          try {
            lists.push(
              (
                await fetchReleases(
                  config,
                  term,
                  { indexerId },
                  Math.min(searchTimeoutMs, MERGE_QUERY_TIMEOUT_MS),
                )
              ).releases,
            );
          } catch (e) {
            failure ??= e;
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(MERGE_CONCURRENCY, terms.length) },
          worker,
        ),
      );
      // One failed query only shortens the rail; all of them failing is an
      // outage the shelf names.
      if (lists.length === 0 && failure) throw failure;
      const all = dedupeReleases(lists.flat())
        .sort(byNewest)
        .slice(0, PORNOLAB_RAIL_MAX);
      remember(all);
      merged.set(id, { at: Date.now(), releases: all });
      return all;
    })().finally(() => mergeInflight.delete(id));
    mergeInflight.set(id, job);
  }
  return job;
}

/** Newest PornoLab releases for Discover: the empty query plus a few broad
 * terms on that one indexer, merged and deduped, newest first, cached ten
 * minutes. */
export async function latestPornolab(
  config: IntegrationConfig,
): Promise<{ releases: ReleaseView[]; truncated: boolean }> {
  const indexerId = await pornolabIndexerId(config);
  if (indexerId === null) return { releases: [], truncated: false };
  const list = await mergedPornolab(config, indexerId);
  return {
    releases: list.map(releaseView),
    truncated: list.length >= PORNOLAB_RAIL_MAX,
  };
}

/** A search restricted to the PornoLab indexer, newest first. */
export async function searchPornolab(
  config: IntegrationConfig,
  query: string,
): Promise<{ releases: ReleaseView[]; truncated: boolean }> {
  const q = validQuery(query);
  const indexerId = await pornolabIndexerId(config);
  if (indexerId === null) return { releases: [], truncated: false };
  const found = await fetchReleases(config, q, { indexerId });
  return {
    releases: found.releases.map(releaseView),
    truncated: found.truncated,
  };
}

/** The server's own copy of a release a browser named by key. A forgotten key
 * (restart, TTL) is looked up again by the title the request recorded; a
 * release that no longer matches is gone. */
export async function resolveRelease(
  config: IntegrationConfig,
  key: string,
  titleHint?: string,
): Promise<ProwlarrRelease> {
  const hit = cachedRelease(key);
  if (hit) return hit;
  if (titleHint) {
    const q = titleHint.slice(0, RELEASE_QUERY_MAX);
    if (q.trim().length >= RELEASE_QUERY_MIN) {
      const found = await fetchReleases(config, q);
      const match = found.releases.find((r) => r.key === key);
      if (match) return match;
    }
  }
  throw new AppError(
    409,
    "release_expired",
    "That release is no longer in the search results. Search again.",
  );
}

/** Text from another system with this connection's key removed. */
export function scrubKey(message: string, config: IntegrationConfig): string {
  return redactSecret(message, config.prowlarr?.apiKey);
}
