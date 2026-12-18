// Transmission client: JSON-RPC at {url}/transmission/rpc with optional Basic
// auth and the X-Transmission-Session-Id handshake (a 409 hands out the id;
// the call is repeated once with it). Used to send a Prowlarr release straight
// to a download folder, skipping Whisparr.
//
// Velvarr fetches the .torrent itself from the Prowlarr download URL (which
// carries the Prowlarr key, so Transmission never sees that URL) and hands
// Transmission the bytes. The info hash is computed here, before the add, so a
// lost answer can be settled by asking Transmission about that hash.

import { createHash } from "node:crypto";

import { AppError, readBounded, validateBaseUrl } from "./http.ts";
import type { IntegrationConfig } from "../lib/contracts.ts";

type TransmissionConfig = NonNullable<IntegrationConfig["transmission"]>;

/** Largest .torrent Velvarr will fetch. Real ones are well under 1 MB. */
export const TORRENT_BYTES_MAX = 5 * 1024 * 1024;
const RPC_BYTES_MAX = 2 * 1024 * 1024;
let timeoutMs = 20_000;
/** Test seam: a suite shortens every Transmission deadline. */
export function setTransmissionTimeoutForTest(ms: number | undefined): void {
  timeoutMs = ms ?? 20_000;
}

export function transmissionConfigured(
  config: IntegrationConfig | null | undefined,
): boolean {
  return Boolean(config?.transmission?.url && config.transmission.downloadDir);
}

export interface TransmissionStatus {
  configured: boolean;
  appName?: string;
  version?: string;
}

export type TransferState =
  "queued" | "checking" | "downloading" | "seeding" | "stopped" | "error";
export interface TransferProgress {
  state: TransferState;
  /** 0 to 100. */
  percent: number;
  error?: string;
}

// --- RPC ---------------------------------------------------------------

// One session id per server+account, held in memory; a 409 refreshes it.
const sessions = new Map<string, string>();
const sessionKey = (c: TransmissionConfig) => `${c.url}\n${c.username ?? ""}`;

function authHeader(c: TransmissionConfig): Record<string, string> {
  if (!c.username) return {};
  const raw = `${c.username}:${c.password ?? ""}`;
  return { Authorization: `Basic ${Buffer.from(raw).toString("base64")}` };
}

async function rpcOnce(
  c: TransmissionConfig,
  body: string,
  session: string | undefined,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${validateBaseUrl(c.url)}/transmission/rpc`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(session ? { "X-Transmission-Session-Id": session } : {}),
        ...authHeader(c),
      },
      body,
    });
  } finally {
    clearTimeout(timer);
  }
}

const fail = (
  status: number,
  code: string,
  message: string,
  upstream?: number,
) => new AppError(status, code, message, upstream);

/** One RPC call. Failures are AppErrors with the upstream_* codes the admin
 * probes understand; upstreamStatus is set only when Transmission answered,
 * so a caller can tell a proven refusal from an unknown outcome. */
export async function transmissionRpc(
  c: TransmissionConfig,
  method: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({ method, arguments: args });
  const key = sessionKey(c);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs * 2 + 1000);
  try {
    let res = await rpcOnce(c, body, sessions.get(key));
    if (res.status === 409) {
      const id = res.headers.get("x-transmission-session-id");
      await res.body?.cancel().catch(() => {});
      if (!id) {
        throw fail(
          502,
          "upstream_bad_response",
          "Transmission did not hand out a session id.",
        );
      }
      sessions.set(key, id);
      res = await rpcOnce(c, body, id);
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      throw fail(
        401,
        "upstream_auth",
        "Transmission rejected the stored credentials.",
        401,
      );
    }
    if (res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw fail(
        403,
        "upstream_forbidden",
        "Transmission denied access (check its RPC whitelist).",
        403,
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail(
        502,
        "upstream_unavailable",
        "Transmission reported an unexpected error.",
        res.status,
      );
    }
    const bytes = await readBounded(res, RPC_BYTES_MAX, "transmission");
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw fail(
        502,
        "upstream_bad_response",
        "Transmission returned malformed JSON.",
      );
    }
    if (parsed === null || typeof parsed !== "object") {
      throw fail(
        502,
        "upstream_bad_response",
        "Transmission returned an unexpected reply.",
      );
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppError) throw err;
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || name === "TimeoutError") {
      throw fail(
        504,
        "upstream_timeout",
        "Transmission did not respond in time.",
      );
    }
    throw fail(
      502,
      "upstream_unavailable",
      "Transmission could not be reached.",
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function getTransmissionStatus(
  config: IntegrationConfig,
): Promise<TransmissionStatus> {
  const c = config?.transmission;
  if (!c?.url) return { configured: false };
  const reply = await transmissionRpc(c, "session-get");
  const args = (reply.arguments ?? {}) as Record<string, unknown>;
  if (reply.result !== "success" || typeof args.version !== "string") {
    throw fail(
      502,
      "upstream_bad_response",
      "That server did not answer like Transmission.",
    );
  }
  return {
    configured: true,
    appName: "Transmission",
    version: args.version.slice(0, 64),
  };
}

// --- torrent files and hashes -----------------------------------------

/** End index of the bencode value that starts at `i`, or -1 when malformed. */
function skip(b: Uint8Array, i: number, depth = 0): number {
  if (depth > 64 || i >= b.length) return -1;
  const c = b[i]!;
  if (c === 0x69 /* i */) {
    const end = b.indexOf(0x65, i + 1);
    return end === -1 ? -1 : end + 1;
  }
  if (c === 0x6c /* l */ || c === 0x64 /* d */) {
    let at = i + 1;
    while (at < b.length && b[at] !== 0x65) {
      at = skip(b, at, depth + 1);
      if (at === -1) return -1;
    }
    return at < b.length ? at + 1 : -1;
  }
  if (c >= 0x30 && c <= 0x39) {
    let at = i;
    let len = 0;
    while (at < b.length && b[at]! >= 0x30 && b[at]! <= 0x39) {
      len = len * 10 + (b[at]! - 0x30);
      if (len > b.length) return -1;
      at += 1;
    }
    if (b[at] !== 0x3a) return -1;
    const end = at + 1 + len;
    return end <= b.length ? end : -1;
  }
  return -1;
}

/** SHA-1 of the bencoded `info` dictionary of a .torrent, lowercase hex, or
 * null when the bytes are not a torrent. */
export function torrentInfoHash(bytes: Uint8Array): string | null {
  if (bytes[0] !== 0x64) return null;
  let at = 1;
  while (at < bytes.length && bytes[at] !== 0x65) {
    const keyEnd = skip(bytes, at);
    if (keyEnd === -1) return null;
    const colon = bytes.indexOf(0x3a, at);
    const key = new TextDecoder().decode(bytes.subarray(colon + 1, keyEnd));
    const valueEnd = skip(bytes, keyEnd);
    if (valueEnd === -1) return null;
    if (key === "info") {
      if (bytes[keyEnd] !== 0x64) return null;
      return createHash("sha1")
        .update(bytes.subarray(keyEnd, valueEnd))
        .digest("hex");
    }
    at = valueEnd;
  }
  return null;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The btih of a magnet link as 40-char lowercase hex, or null. */
export function magnetInfoHash(magnet: string): string | null {
  const m = /[?&]xt=urn:btih:([^&]+)/i.exec(magnet);
  const v = m?.[1]?.toLowerCase();
  if (!v) return null;
  if (/^[0-9a-f]{40}$/.test(v)) return v;
  if (/^[a-z2-7]{32}$/.test(v)) {
    let bits = "";
    for (const ch of v) bits += B32.indexOf(ch).toString(2).padStart(5, "0");
    let hex = "";
    for (let i = 0; i + 4 <= bits.length; i += 4)
      hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex.slice(0, 40);
  }
  return null;
}

/** Fetches the .torrent behind a Prowlarr download URL: bounded in size and
 * time, no redirects followed, and the bytes must be a bencoded torrent.
 * A redirect to a magnet link comes back as {magnet}. */
export async function fetchTorrent(
  downloadUrl: string,
): Promise<{ bytes: Uint8Array } | { magnet: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(downloadUrl, {
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: "application/x-bittorrent, */*" },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") ?? "";
      await res.body?.cancel().catch(() => {});
      if (/^magnet:/i.test(location)) return { magnet: location };
      throw fail(
        502,
        "torrent_unavailable",
        "Prowlarr redirected the download instead of sending a torrent file.",
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail(
        502,
        "torrent_unavailable",
        `Prowlarr could not provide the torrent file (HTTP ${res.status}).`,
      );
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > TORRENT_BYTES_MAX) {
      await res.body?.cancel().catch(() => {});
      throw fail(502, "torrent_too_large", "The torrent file is too large.");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBounded(res, TORRENT_BYTES_MAX, "prowlarr");
    } catch (err) {
      if (err instanceof AppError && err.code === "upstream_bad_response") {
        throw fail(502, "torrent_too_large", "The torrent file is too large.");
      }
      throw err;
    }
    if (torrentInfoHash(bytes) === null) {
      throw fail(
        502,
        "torrent_invalid",
        "Prowlarr did not return a valid torrent file.",
      );
    }
    return { bytes };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || name === "TimeoutError") {
      throw fail(504, "torrent_unavailable", "Fetching the torrent timed out.");
    }
    throw fail(
      502,
      "torrent_unavailable",
      "The torrent file could not be fetched from Prowlarr.",
    );
  } finally {
    clearTimeout(timer);
  }
}

// --- add and track -----------------------------------------------------

export type AddResult =
  /** Added, or already present: either way the torrent is in Transmission. */
  | { outcome: "added" | "duplicate"; hash: string }
  /** Transmission answered and refused (its own words). */
  | { outcome: "failed"; reason: string }
  /** The call may have been processed. */
  | { outcome: "unknown"; reason: string };

/** torrent-add, idempotent by info hash: a repeat is torrent-duplicate. */
export async function addTorrent(
  config: IntegrationConfig,
  source: { bytes: Uint8Array } | { magnet: string },
  expectedHash: string,
): Promise<AddResult> {
  const c = config.transmission;
  if (!c?.url || !c.downloadDir) {
    throw fail(409, "not_configured", "Transmission is not configured.");
  }
  let reply: Record<string, unknown>;
  try {
    reply = await transmissionRpc(c, "torrent-add", {
      ...("bytes" in source
        ? { metainfo: Buffer.from(source.bytes).toString("base64") }
        : { filename: source.magnet }),
      "download-dir": c.downloadDir,
      paused: false,
      ...(c.label ? { labels: [c.label] } : {}),
    });
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return err.upstreamStatus !== undefined && err.upstreamStatus < 500
      ? { outcome: "failed", reason: err.message }
      : { outcome: "unknown", reason: err.message };
  }
  const args = (reply.arguments ?? {}) as Record<string, unknown>;
  const added = (args["torrent-added"] ?? args["torrent-duplicate"]) as
    { hashString?: unknown } | undefined;
  if (reply.result === "success" && added && typeof added === "object") {
    const hash =
      typeof added.hashString === "string" &&
      /^[0-9a-f]{40}$/i.test(added.hashString)
        ? added.hashString.toLowerCase()
        : expectedHash;
    return {
      outcome: "torrent-duplicate" in args ? "duplicate" : "added",
      hash,
    };
  }
  if (typeof reply.result === "string" && reply.result !== "success") {
    return {
      outcome: "failed",
      reason: `Transmission refused the torrent: ${reply.result.slice(0, 200)}`,
    };
  }
  return {
    outcome: "unknown",
    reason: "Transmission returned an unexpected reply to the add.",
  };
}

const STATE: Record<number, TransferState> = {
  0: "stopped",
  1: "checking",
  2: "checking",
  3: "queued",
  4: "downloading",
  5: "queued",
  6: "seeding",
};

/** Progress for each hash Transmission holds; a hash it does not hold is
 * absent from the map (a clean read, so proof it is not there). */
export async function torrentProgress(
  config: IntegrationConfig,
  hashes: string[],
): Promise<Map<string, TransferProgress>> {
  const c = config.transmission;
  if (!c?.url)
    throw fail(409, "not_configured", "Transmission is not configured.");
  const out = new Map<string, TransferProgress>();
  if (hashes.length === 0) return out;
  const reply = await transmissionRpc(c, "torrent-get", {
    ids: hashes,
    fields: ["hashString", "percentDone", "status", "error", "errorString"],
  });
  const list = (reply.arguments as { torrents?: unknown } | undefined)
    ?.torrents;
  if (reply.result !== "success" || !Array.isArray(list)) {
    throw fail(
      502,
      "upstream_bad_response",
      "Transmission returned an unexpected torrent listing.",
    );
  }
  for (const t of list as Record<string, unknown>[]) {
    if (typeof t?.hashString !== "string") continue;
    const percent =
      typeof t.percentDone === "number"
        ? Math.max(0, Math.min(100, Math.round(t.percentDone * 100)))
        : 0;
    const errored = typeof t.error === "number" && t.error !== 0;
    out.set(t.hashString.toLowerCase(), {
      state: errored ? "error" : (STATE[Number(t.status)] ?? "queued"),
      percent,
      ...(errored && typeof t.errorString === "string" && t.errorString
        ? { error: t.errorString.slice(0, 200) }
        : {}),
    });
  }
  return out;
}
