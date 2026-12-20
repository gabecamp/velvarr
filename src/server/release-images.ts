// Cover and screenshot images for PornoLab releases, taken from the release's
// own public topic page. Nothing here logs in or sends a credential: a topic
// page is public, and the first post carries its images as
// <var class="postImg" title="IMAGE_URL"> (the first is the cover, the rest
// are screenshots).
//
// The trust boundary is narrow on purpose:
//   - the only page ever fetched is https://pornolab.net/forum/viewtopic.php?t=ID,
//     rebuilt from the digits of a release's infoUrl (topicId), never the
//     infoUrl itself;
//   - an image URL is upstream data: https only, a real hostname (no IP
//     literal, no userinfo, no port), and the connection itself refuses any
//     private, loopback or link-local address (guardedLookup runs at connect
//     time, so a DNS answer that changes cannot slip through), with no
//     redirects, a size cap and a content-type check;
//   - the browser never sees an original URL: a tile carries opaque refs
//     ("3332560-0"), and /api/releases/image/<ref> serves the bytes resized
//     and re-encoded through the artwork store.
//
// Politeness: two page fetches at a time at least half a second apart, a 24
// hour cache per topic (30 minutes for a topic with nothing or a failure),
// shared in-flight requests, and an image gate of its own.

import dns from "node:dns";
import { isIP, BlockList } from "node:net";
import https from "node:https";
import {
  artworkVariantFor,
  isArtworkWidth,
  lookupArtworkVariant,
  rememberArtworkVariant,
  type ArtworkWidth,
} from "./artwork-store.ts";
import { AppError, USER_AGENT } from "./http.ts";

// --- the topic URL guard --------------------------------------------------

/** The topic id of a PornoLab topic URL, or null. Only the exact
 * https://pornolab.net/forum/viewtopic.php?t=<digits> shape passes: no other
 * host, path, scheme, port, userinfo or extra parameter, and an id that is
 * not a plain positive integer is refused. */
export function topicId(url: string | null | undefined): string | null {
  if (typeof url !== "string" || url.length > 200) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (
    u.protocol !== "https:" ||
    u.hostname !== "pornolab.net" ||
    u.port !== "" ||
    u.username !== "" ||
    u.password !== "" ||
    u.pathname !== "/forum/viewtopic.php"
  )
    return null;
  const keys = [...u.searchParams.keys()];
  const id = u.searchParams.get("t");
  if (keys.length !== 1 || id === null || !/^[1-9]\d{0,8}$/.test(id))
    return null;
  return id;
}

const topicPageUrl = (id: string) =>
  `https://pornolab.net/forum/viewtopic.php?t=${id}`;

// --- parsing the first post -----------------------------------------------

export type TopicImages = { cover: string | null; shots: string[] };
const MAX_SHOTS = 8;

/** An image URL worth fetching: https, a real hostname, no credentials, no
 * port, not an IP literal. Null otherwise. */
export function imageUrlOk(raw: string): string | null {
  if (raw.length > 500) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (
    u.protocol !== "https:" ||
    u.username !== "" ||
    u.password !== "" ||
    u.port !== "" ||
    isIP(host) !== 0 ||
    !host.includes(".") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  )
    return null;
  return u.href;
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "is").exec(tag);
  return m ? m[2]! : null;
};
const THUMBISH = /\/(?:thumbs?|t\d*)\//i;

/** The first post's images. The cover is the aligned image, else the first
 * still one; screenshots follow, small forms first, animated gifs skipped,
 * duplicates dropped. Only the first post body is read: replies and the
 * page's scripts carry images that are not the release's. */
export function parseTopicImages(html: string): TopicImages | null {
  const open = /class\s*=\s*["']post_body["']/i.exec(html);
  if (!open) return null;
  const rest = html.slice(open.index + open[0].length);
  const close = /<!--\/post_body-->|class\s*=\s*["']post_body["']/i.exec(rest);
  const body = close ? rest.slice(0, close.index) : rest;

  const seen = new Set<string>();
  const found: { url: string; aligned: boolean }[] = [];
  for (const m of body.matchAll(/<var\b[^>]*>/gi)) {
    const tag = m[0];
    const classes = (attr(tag, "class") ?? "").split(/\s+/);
    if (!classes.includes("postImg")) continue;
    const raw = (attr(tag, "title") ?? "").replace(/&amp;/g, "&").trim();
    const url = imageUrlOk(raw);
    if (!url || /\.gif$/i.test(new URL(url).pathname) || seen.has(url))
      continue;
    seen.add(url);
    found.push({ url, aligned: classes.includes("postImgAligned") });
  }
  if (found.length === 0) return null;
  const cover = found.find((f) => f.aligned) ?? found[0]!;
  const others = found.filter((f) => f !== cover).map((f) => f.url);
  const shots = [
    ...others.filter((u) => THUMBISH.test(new URL(u).pathname)),
    ...others.filter((u) => !THUMBISH.test(new URL(u).pathname)),
  ].slice(0, MAX_SHOTS);
  return { cover: cover.url, shots };
}

// --- the transport: https only, public addresses only ---------------------

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
] as const)
  BLOCKED.addSubnet(net, bits, "ipv6");

/** True for any address a public image host must never resolve to. An
 * IPv4-mapped IPv6 address is judged as the IPv4 address it wraps. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

type Resolve = (
  host: string,
  opts: dns.LookupOptions,
  cb: (err: NodeJS.ErrnoException | null, a: dns.LookupAddress[]) => void,
) => void;

/** A `lookup` for https.request: resolves normally, then refuses the
 * connection when ANY answer is a blocked address. It runs at connect time,
 * so the checked address is the one connected to. */
export function guardedLookup(
  hostname: string,
  options: dns.LookupOptions,
  cb: (
    err: Error | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
  resolve: Resolve = (h, o, c) =>
    dns.lookup(h, { ...o, all: true }, c as never),
): void {
  resolve(hostname, { ...options, all: true }, (err, list) => {
    if (err) return cb(err, "");
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address)))
      return cb(new Error("address not allowed"), "");
    if (options.all) return cb(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
}

export type Fetched = {
  status: number;
  contentType: string;
  bytes: Uint8Array;
};
type Transport = (
  url: string,
  opts: { timeoutMs: number; maxBytes: number; accept: string },
) => Promise<Fetched>;

/** One GET with no cookies or credentials, no redirects, a deadline and a
 * byte cap. The URL must already have passed topicId or imageUrlOk. */
const safeGet: Transport = (url, { timeoutMs, maxBytes, accept }) =>
  new Promise((resolve, reject) => {
    if (!imageUrlOk(url)) return reject(new Error("url not allowed"));
    const req = https.request(
      url,
      {
        method: "GET",
        lookup: guardedLookup as never,
        // An image host answering a request that also accepts text/html sends
        // a browser to its viewer page (a 302), so an image asks for images only.
        headers: { "user-agent": USER_AGENT, accept },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // A redirect is never followed.
        if (status !== 200) {
          res.resume();
          return reject(new Error(`status ${status}`));
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          return reject(new Error("too large"));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            res.destroy();
            return reject(new Error("too large"));
          }
          chunks.push(c);
        });
        res.on("end", () =>
          resolve({
            status,
            contentType: String(res.headers["content-type"] ?? ""),
            bytes: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });

let transport: Transport = safeGet;
/** Test seam: replaces the network; undefined restores it. */
export function setTransportForTest(fn: Transport | undefined): void {
  transport = fn ?? safeGet;
}
/** The real transport, for tests of its up-front refusals. */
export const safeGetForTest = safeGet;

// --- politeness: concurrency and spacing ---------------------------------

function gate(limit: number, spacing: () => number) {
  let active = 0;
  let nextStart = 0;
  const waiters: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => waiters.push(r));
    else active++;
    try {
      const now = Date.now();
      const start = Math.max(now, nextStart);
      nextStart = start + spacing();
      if (start > now) await new Promise((r) => setTimeout(r, start - now));
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}

let pageSpacingMs = 500;
/** Test seam: the gap between page fetches; undefined restores it. */
export function setPageSpacingForTest(ms: number | undefined): void {
  pageSpacingMs = ms ?? 500;
}
const pageGate = gate(2, () => pageSpacingMs);
const imageGate = gate(4, () => 50);

// --- topic cache -----------------------------------------------------------

const TOPIC_HIT_MS = 24 * 3600_000;
const TOPIC_MISS_MS = 30 * 60_000;
const TOPIC_MAX = 1000;
const PAGE_BYTES = 2 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 10_000;

const topics = new Map<string, { at: number; v: TopicImages | null }>();
const topicJobs = new Map<string, Promise<void>>();
export function resetImageCaches(): void {
  topics.clear();
  topicJobs.clear();
  sources.clear();
  sourceJobs.clear();
  sourceBytes = 0;
}

const peekFresh = (id: string) => {
  const hit = topics.get(id);
  if (!hit) return undefined;
  const ttl = hit.v ? TOPIC_HIT_MS : TOPIC_MISS_MS;
  return Date.now() - hit.at < ttl ? hit : undefined;
};

/** Forget every topic that failed or has no screenshots, so the next rail load
 * reads those pages again. Returns how many were dropped. */
export function forgetMissedTopics(): number {
  let n = 0;
  for (const [id, hit] of topics) {
    if (hit.v && hit.v.shots.length > 0) continue;
    topics.delete(id);
    n++;
  }
  return n;
}

/** What is known about a topic: undefined when not looked up yet, null when
 * it has no images (or the lookup failed), else the images. */
export function peekTopic(id: string): TopicImages | null | undefined {
  return peekFresh(id)?.v;
}

async function loadTopic(id: string): Promise<void> {
  let v: TopicImages | null = null;
  try {
    const page = await pageGate(() =>
      transport(topicPageUrl(id), {
        timeoutMs: PAGE_TIMEOUT_MS,
        maxBytes: PAGE_BYTES,
        accept: "text/html",
      }),
    );
    // The page is windows-1251; only its ASCII markup and URLs are read.
    v = parseTopicImages(new TextDecoder("latin1").decode(page.bytes));
  } catch (e) {
    // Unreachable, blocked or malformed: no images for half an hour.
    console.error(
      `velvarr: release topic ${id} failed: ${(e as Error).message}`,
    );
  }
  if (topics.size >= TOPIC_MAX) topics.delete(topics.keys().next().value!);
  topics.set(id, { at: Date.now(), v });
}

/** Looks the given release pages up in the background (bounded by the page
 * gate, shared when already in flight). Never throws, never waits. */
export function scheduleTopicImages(
  infoUrls: (string | null | undefined)[],
): void {
  for (const url of infoUrls) {
    const id = topicId(url);
    if (!id || peekFresh(id) || topicJobs.has(id)) continue;
    topicJobs.set(
      id,
      loadTopic(id).finally(() => topicJobs.delete(id)),
    );
  }
}

/** Resolves when the topic is cached; for tests and callers that must wait. */
export async function loadTopicImages(
  url: string,
): Promise<TopicImages | null> {
  const id = topicId(url);
  if (!id) return null;
  scheduleTopicImages([url]);
  await topicJobs.get(id);
  return peekTopic(id) ?? null;
}

// --- opaque refs -----------------------------------------------------------

/** "<topic>-0" is the cover, "<topic>-1".."-8" the screenshots. */
export const imageRef = (id: string, index: number) => `${id}-${index}`;

/** The refs a tile carries for a topic's images. */
export function imageRefs(
  id: string,
  v: TopicImages,
): { cover?: string; shots: string[] } {
  return {
    ...(v.cover ? { cover: imageRef(id, 0) } : {}),
    shots: v.shots.map((_, i) => imageRef(id, i + 1)),
  };
}

function urlForRef(ref: string): string | null {
  const m = /^([1-9]\d{0,8})-([0-8])$/.exec(ref);
  if (!m) return null;
  const v = peekTopic(m[1]!);
  if (!v) return null;
  const i = Number(m[2]);
  return (i === 0 ? v.cover : v.shots[i - 1]) ?? null;
}

// --- serving an image ------------------------------------------------------

const IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;
const IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const SOURCE_TTL_MS = 24 * 3600_000;
const SOURCE_MAX_BYTES = 32 * 1024 * 1024;

const sources = new Map<
  string,
  { at: number; bytes: Uint8Array; contentType: string }
>();
const sourceJobs = new Map<
  string,
  Promise<{ bytes: Uint8Array; contentType: string }>
>();
let sourceBytes = 0;

async function fetchSource(url: string) {
  const hit = sources.get(url);
  if (hit && Date.now() - hit.at < SOURCE_TTL_MS) return hit;
  let job = sourceJobs.get(url);
  if (!job) {
    job = imageGate(() =>
      transport(url, {
        timeoutMs: IMAGE_TIMEOUT_MS,
        maxBytes: IMAGE_BYTES,
        accept: "image/*",
      }),
    )
      .then((res) => {
        const mime = res.contentType.split(";")[0]!.trim().toLowerCase();
        if (!IMAGE_TYPES.has(mime) || res.bytes.length === 0)
          throw new Error("not an image");
        const entry = { at: Date.now(), bytes: res.bytes, contentType: mime };
        sources.set(url, entry);
        sourceBytes += entry.bytes.length;
        // ponytail: FIFO eviction; originals live in memory only.
        while (sourceBytes > SOURCE_MAX_BYTES && sources.size > 1) {
          const oldest = sources.keys().next().value!;
          sourceBytes -= sources.get(oldest)!.bytes.length;
          sources.delete(oldest);
        }
        return entry;
      })
      .finally(() => sourceJobs.delete(url));
    sourceJobs.set(url, job);
  }
  return job;
}

export function isImageWidth(w: number): w is ArtworkWidth {
  return isArtworkWidth(w);
}

/** The image behind a tile's opaque ref, resized to the artwork ladder and
 * stored by the artwork store. A ref the server did not hand out (or whose
 * topic has expired from the cache) is a 404. `onMiss` runs once before an
 * upstream image fetch so the caller can charge a budget. */
export async function releaseImage(
  ref: string,
  width: ArtworkWidth,
  onMiss?: () => void,
): Promise<{
  bytes: Uint8Array;
  contentType: string;
  hash?: string;
  isVariant?: boolean;
}> {
  const url = urlForRef(ref);
  if (!url) {
    console.error(`velvarr: release image ${ref} unknown (topic not cached)`);
    throw new AppError(404, "not_found", "No such release image.");
  }
  const stored = lookupArtworkVariant(url, width);
  if (stored) return stored;
  if (!sources.has(url) && !sourceJobs.has(url)) onMiss?.();
  let source: { bytes: Uint8Array; contentType: string };
  try {
    source = await fetchSource(url);
  } catch (e) {
    console.error(
      `velvarr: release image ${ref} failed: ${(e as Error).message}`,
    );
    throw new AppError(
      502,
      "upstream_unavailable",
      "The release image could not be fetched.",
    );
  }
  const variant = await artworkVariantFor(source, width);
  rememberArtworkVariant(url, variant.hash);
  return variant;
}
