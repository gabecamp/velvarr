// Release requests: a user asks for one Prowlarr release to be downloaded,
// staff approve it (or the auto-approve grant / admin role does), and the
// grab goes straight to Transmission, into the configured library folder.
// Whisparr is not involved: it only accepts titles that match a movie it
// already holds, which a release-group post never does. Own table, own
// lifecycle; the TPDB/StashDB request and acquisition flow is untouched.
//
// Crash safety: the intent row exists before any call, the claim to
// 'grabbing' is one atomic UPDATE (so two approvers cannot both send), and
// the torrent's info hash is stored BEFORE torrent-add. The outcome of a call
// that may have been processed is 'unknown', and it is settled by asking
// Transmission whether it holds that hash. torrent-add is idempotent by hash,
// so even a repeat cannot download twice.

import { randomUUID } from "node:crypto";

import { AppError, errorReason } from "./http.ts";
import {
  cachedRelease,
  isReleaseKey,
  resolveRelease,
  scrubKey,
  type ProwlarrRelease,
} from "./prowlarr.ts";
import {
  addTorrent,
  fetchTorrent,
  magnetInfoHash,
  torrentInfoHash,
  torrentProgress,
  transmissionConfigured,
  type AddResult,
} from "./transmission.ts";
import { redactSecret } from "../lib/redact.ts";
import {
  database,
  getAccount,
  isUniqueConflict,
  transaction,
} from "./storage.ts";
import type { Account, IntegrationConfig } from "../lib/contracts.ts";
import type {
  ReleaseRequestList,
  ReleaseRequestStatus,
  ReleaseRequestView,
} from "../lib/releases.ts";
import type { TransferProgress } from "./transmission.ts";

/** Pending requests one account may hold. ponytail: fixed cap. */
export const RELEASE_OPEN_CAP = 100;
/** A 'grabbing' row older than this has no live process behind it. */
const STALE_GRAB_MS = 5 * 60_000;
/** A torrent-add may still be running at Transmission after our timeout. */
const SETTLE_AFTER_MS = 2 * 60_000;
const DETAIL_MAX = 600;

type Row = {
  id: string;
  account_id: string;
  release_key: string;
  guid: string;
  indexer_id: number;
  indexer: string;
  title: string;
  size: number | null;
  status: ReleaseRequestStatus;
  detail: string | null;
  auto_approved: number;
  created_at: number;
  decided_at: number | null;
  attempt_at: number | null;
  requester?: string | null;
  info_hash?: string | null;
};

const isStaff = (a: Pick<Account, "role">) =>
  a.role === "admin" || a.role === "moderator";

function toView(
  row: Row,
  withRequester: boolean,
  transfer?: TransferProgress,
): ReleaseRequestView {
  return {
    id: row.id,
    releaseKey: row.release_key,
    status: row.status,
    title: row.title,
    indexer: row.indexer,
    size: row.size,
    detail: row.detail,
    autoApproved: row.auto_approved === 1,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    ...(transfer ? { transfer } : {}),
    ...(withRequester && row.requester
      ? { requestedBy: row.requester, requestedById: row.account_id }
      : {}),
  };
}

function rowOf(id: string): Row | undefined {
  return database()
    .prepare("SELECT * FROM release_requests WHERE id = ?")
    .get(id) as Row | undefined;
}

function viewOf(id: string): ReleaseRequestView {
  const row = rowOf(id);
  if (!row) throw new AppError(404, "request_not_found", "request not found");
  return toView(row, false);
}

function clip(text: string): string {
  return text.trim().slice(0, DETAIL_MAX);
}

/** Intent row, written before anything leaves the building. */
function insertPending(
  accountId: string,
  release: ProwlarrRelease,
): ReleaseRequestView {
  return transaction(() => {
    const account = getAccount(accountId);
    if (!account?.enabled) {
      throw new AppError(
        403,
        "account_not_admitted",
        "only admitted accounts may request",
      );
    }
    const d = database();
    const open = d
      .prepare(
        "SELECT COUNT(*) AS n FROM release_requests WHERE account_id = ? AND status = 'pending'",
      )
      .get(accountId) as { n: number };
    if (open.n >= RELEASE_OPEN_CAP) {
      throw new AppError(
        429,
        "request_limit",
        `You have ${RELEASE_OPEN_CAP} release requests waiting for a decision.`,
      );
    }
    const id = randomUUID();
    const now = Date.now();
    try {
      d.prepare(
        `INSERT INTO release_requests
           (id, account_id, release_key, guid, indexer_id, indexer, title,
            size, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        id,
        accountId,
        release.key,
        release.guid,
        release.indexerId,
        release.indexer,
        release.title,
        release.size,
        now,
        now,
      );
    } catch (e) {
      if (isUniqueConflict(e, ["release_requests.account_id"])) {
        throw new AppError(
          409,
          "request_exists",
          "You already have an active request for this release.",
        );
      }
      throw e;
    }
    return viewOf(id);
  });
}

/** Atomic claim of an approved row for sending. Null when another caller
 * holds it or it is no longer approved. A release held by another request
 * (grabbing, grabbed or unknown) ends this row as failed instead. */
function claimGrab(id: string): Row | null {
  const d = database();
  const now = Date.now();
  try {
    const res = d
      .prepare(
        `UPDATE release_requests
            SET status = 'grabbing', attempt_at = ?, updated_at = ?
          WHERE id = ? AND status = 'approved'`,
      )
      .run(now, now, id);
    return res.changes === 1 ? (rowOf(id) ?? null) : null;
  } catch (e) {
    if (!isUniqueConflict(e, ["release_requests.release_key"])) throw e;
    d.prepare(
      `UPDATE release_requests
          SET status = 'failed', updated_at = ?,
              detail = 'Another request already sent this release, or its outcome is still being settled.'
        WHERE id = ? AND status = 'approved'`,
    ).run(now, id);
    return null;
  }
}

function finish(
  id: string,
  status: ReleaseRequestStatus,
  detail: string | null,
): void {
  database()
    .prepare(
      `UPDATE release_requests SET status = ?, detail = ?, updated_at = ?
        WHERE id = ? AND status = 'grabbing'`,
    )
    .run(status, detail === null ? null : clip(detail), Date.now(), id);
}

/** The secrets a message could carry, removed: the Prowlarr key (it rides in
 * the download URL) and the Transmission password. */
function scrub(text: string, config: IntegrationConfig): string {
  return redactSecret(scrubKey(text, config), config.transmission?.password);
}

/** The download URL on the configured Prowlarr origin. Prowlarr builds it from
 * its own idea of its address; only its path and query are used, so Velvarr
 * never fetches from a host Prowlarr named. */
function prowlarrDownloadUrl(
  config: IntegrationConfig,
  downloadUrl: string,
): string {
  const base = config.prowlarr?.url;
  if (!base)
    throw new AppError(409, "not_configured", "Prowlarr is not configured.");
  const u = new URL(downloadUrl);
  return new URL(u.pathname + u.search, base).toString();
}

/** What to hand Transmission and the info hash that identifies it. A torrent
 * file wins; the magnet link is the fallback when the file cannot be had. */
async function sourceOf(
  config: IntegrationConfig,
  release: ProwlarrRelease,
): Promise<{
  source: { bytes: Uint8Array } | { magnet: string };
  hash: string;
}> {
  let fetchError: unknown;
  if (release.downloadUrl) {
    try {
      const got = await fetchTorrent(
        prowlarrDownloadUrl(config, release.downloadUrl),
      );
      const hash =
        "bytes" in got
          ? torrentInfoHash(got.bytes)
          : magnetInfoHash(got.magnet);
      if (hash) return { source: got, hash };
    } catch (e) {
      fetchError = e;
    }
  }
  if (release.magnetUrl) {
    const hash = magnetInfoHash(release.magnetUrl);
    if (hash) return { source: { magnet: release.magnetUrl }, hash };
  }
  throw (
    fetchError ??
    new AppError(502, "torrent_invalid", "The release has no usable torrent.")
  );
}

function recordHash(id: string, hash: string): void {
  database()
    .prepare(
      "INSERT OR REPLACE INTO release_transfers (request_id, info_hash) VALUES (?, ?)",
    )
    .run(id, hash);
}

function hashOf(id: string): string | undefined {
  const row = database()
    .prepare("SELECT info_hash FROM release_transfers WHERE request_id = ?")
    .get(id) as { info_hash: string } | undefined;
  return row?.info_hash;
}

function settle(
  id: string,
  result: AddResult,
  config: IntegrationConfig,
): void {
  switch (result.outcome) {
    case "added":
      finish(id, "grabbed", "Sent to Transmission.");
      return;
    case "duplicate":
      finish(id, "grabbed", "Transmission already had this torrent.");
      return;
    case "failed":
      finish(id, "failed", scrub(result.reason, config));
      return;
    case "unknown":
      finish(
        id,
        "unknown",
        scrub(
          `${result.reason} Whether Transmission took it is not known; check status.`,
          config,
        ),
      );
      return;
  }
}

/** Sends one approved release to Transmission. Never throws for an upstream
 * failure: every outcome lands on the row. */
async function grab(config: IntegrationConfig, id: string): Promise<void> {
  const row = claimGrab(id);
  if (!row) return;
  // From here on the row says 'grabbing'; anything unexpected is 'unknown'.
  try {
    let found: Awaited<ReturnType<typeof sourceOf>>;
    try {
      const release = await resolveRelease(config, row.release_key, row.title);
      found = await sourceOf(config, release);
    } catch (e) {
      // Nothing has reached Transmission: a plain failure, safe to repeat.
      finish(
        id,
        "failed",
        scrub(
          e instanceof Error ? e.message : "Release lookup failed.",
          config,
        ),
      );
      return;
    }
    recordHash(id, found.hash);
    settle(id, await addTorrent(config, found.source, found.hash), config);
  } catch (e) {
    finish(
      id,
      "unknown",
      scrub(`${errorReason(e)} Check status before requesting again.`, config),
    );
  }
}

function requireTransmission(config: IntegrationConfig): void {
  if (!transmissionConfigured(config)) {
    throw new AppError(
      409,
      "delivery_disabled",
      "Transmission is not configured, so releases cannot be downloaded.",
    );
  }
}

/** Files the request and, for an admin or an account with the auto-approve
 * grant, approves and sends it at once. The release must be one this server
 * returned from a search: the key is looked up, never trusted. */
export async function submitReleaseRequest(
  config: IntegrationConfig,
  accountId: string,
  key: unknown,
): Promise<{ request: ReleaseRequestView; autoApproved: boolean }> {
  if (!isReleaseKey(key)) {
    throw new AppError(400, "invalid_field", "Invalid release.");
  }
  const release = cachedRelease(key);
  if (!release) {
    throw new AppError(
      409,
      "release_expired",
      "That release is no longer in the search results. Search again.",
    );
  }
  requireTransmission(config);
  const record = insertPending(accountId, release);
  // Read the stored account: the session snapshot can predate a revoked grant.
  const current = getAccount(accountId);
  const admin = current?.role === "admin";
  if (!current?.enabled || (!current.autoApprove && !admin)) {
    return { request: record, autoApproved: false };
  }
  const byPolicy = !admin;
  transaction(() => {
    database()
      .prepare(
        `UPDATE release_requests
            SET status = 'approved', decided_by = ?, decided_at = ?,
                auto_approved = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(current.id, Date.now(), byPolicy ? 1 : 0, Date.now(), record.id);
  });
  await grab(config, record.id);
  return { request: viewOf(record.id), autoApproved: byPolicy };
}

/** Approve (and send), decline or retry. Staff decide anyone's request; the
 * auto-approve grant covers one's own. Approving an already approved row
 * retries a send that was held back (delivery paused at the time). */
export async function decideReleaseRequest(
  config: IntegrationConfig,
  actor: Account,
  id: string,
  decision: "approved" | "declined",
): Promise<ReleaseRequestView> {
  if (decision === "approved") requireTransmission(config);
  transaction(() => {
    const current = getAccount(actor.id);
    if (!current?.enabled) {
      throw new AppError(
        403,
        "forbidden",
        "decisions require an enabled account",
      );
    }
    const elevated = isStaff(current);
    const selfApproving =
      decision === "approved" && current.autoApprove === true && !elevated;
    if (!elevated && !selfApproving) {
      throw new AppError(403, "forbidden", "decisions require elevated role");
    }
    const row = rowOf(id);
    if (!row) throw new AppError(404, "request_not_found", "request not found");
    if (selfApproving && row.account_id !== actor.id) {
      throw new AppError(
        403,
        "forbidden",
        "the auto-approve grant only covers your own requests",
      );
    }
    const retry = decision === "approved" && row.status === "approved";
    if (row.status !== "pending" && !retry) {
      throw new AppError(
        409,
        "request_not_pending",
        "only pending requests can be decided",
      );
    }
    if (!retry) {
      const now = Date.now();
      database()
        .prepare(
          `UPDATE release_requests
              SET status = ?, decided_by = ?, decided_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .run(decision, current.id, now, now, id);
    }
  });
  if (decision === "approved") await grab(config, id);
  return viewOf(id);
}

/** Withdraws the actor's own request before it is sent. */
export function cancelReleaseRequest(
  actor: Account,
  id: string,
): ReleaseRequestView {
  const res = database()
    .prepare(
      `UPDATE release_requests SET status = 'cancelled', updated_at = ?
        WHERE id = ? AND account_id = ? AND status IN ('pending', 'approved')`,
    )
    .run(Date.now(), id, actor.id);
  if (res.changes !== 1) {
    const row = rowOf(id);
    if (!row || row.account_id !== actor.id) {
      throw new AppError(404, "request_not_found", "request not found");
    }
    throw new AppError(
      409,
      "request_not_cancellable",
      "only pending requests can be cancelled",
    );
  }
  return viewOf(id);
}

/** Settles an 'unknown' send by asking Transmission about the torrent's
 * hash. Holding it means the send landed. A clean read that does not hold it,
 * once the add has had time to finish, proves it did not (or it was removed),
 * and the release can be requested again. No stored hash means the send never
 * began. */
export async function checkUnknownRelease(
  config: IntegrationConfig,
  actor: Account,
  id: string,
): Promise<ReleaseRequestView> {
  const current = getAccount(actor.id);
  const row = rowOf(id);
  if (
    !current?.enabled ||
    !row ||
    (row.account_id !== actor.id && !isStaff(current))
  ) {
    throw new AppError(404, "request_not_found", "request not found");
  }
  if (row.status !== "unknown") {
    throw new AppError(
      409,
      "request_not_unknown",
      "only a request with an unknown outcome needs checking",
    );
  }
  requireTransmission(config);
  const hash = hashOf(id);
  let status: "grabbed" | "failed";
  let detail: string;
  if (!hash) {
    status = "failed";
    detail =
      "Nothing had been sent to Transmission, so it is safe to request again.";
  } else {
    const held = (await torrentProgress(config, [hash])).has(hash);
    if (held) {
      status = "grabbed";
      detail = "Transmission has this torrent.";
    } else if (
      Date.now() - (row.attempt_at ?? row.created_at) <
      SETTLE_AFTER_MS
    ) {
      throw new AppError(
        409,
        "check_too_soon",
        "Transmission may still be handling this release. Check again in a couple of minutes.",
      );
    } else {
      status = "failed";
      detail =
        "Transmission does not have this torrent, so it is safe to request again.";
    }
  }
  database()
    .prepare(
      `UPDATE release_requests SET status = ?, detail = ?, updated_at = ?
        WHERE id = ? AND status = 'unknown'`,
    )
    .run(status, detail, Date.now(), id);
  return viewOf(id);
}

/** A process that died mid-send left 'grabbing' rows: nothing can say whether
 * the push happened, so they become 'unknown'. Boot calls it with 0; reads
 * call it with the stale window so a lost row never sits as 'grabbing'. */
export function recoverReleaseGrabs(olderThanMs = 0): number {
  const now = Date.now();
  return Number(
    database()
      .prepare(
        `UPDATE release_requests
            SET status = 'unknown', updated_at = ?,
                detail = 'Velvarr stopped before the outcome was recorded. Check status before requesting again.'
          WHERE status = 'grabbing' AND COALESCE(attempt_at, 0) <= ?`,
      )
      .run(now, now - olderThanMs).changes,
  );
}

/** Transmission is asked for progress on the way out of a listing; a slow or
 * failing Transmission only means no progress shown, never a failed list. */
const PROGRESS_WAIT_MS = 3000;
const PROGRESS_HASH_CAP = 50;

async function progressFor(
  config: IntegrationConfig,
  hashes: string[],
): Promise<Map<string, TransferProgress>> {
  if (hashes.length === 0 || !transmissionConfigured(config)) return new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      torrentProgress(config, hashes.slice(0, PROGRESS_HASH_CAP)),
      new Promise<Map<string, TransferProgress>>((resolve) => {
        timer = setTimeout(() => resolve(new Map()), PROGRESS_WAIT_MS);
      }),
    ]);
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

export async function listReleaseRequests(
  config: IntegrationConfig,
  viewer: Account,
  scope: "mine" | "all" | "pending",
): Promise<ReleaseRequestList> {
  recoverReleaseGrabs(STALE_GRAB_MS);
  const staff = isStaff(viewer);
  if (scope !== "mine" && !staff) {
    throw new AppError(403, "forbidden", "Staff access required.");
  }
  const d = database();
  const where =
    scope === "mine"
      ? "r.account_id = ?"
      : scope === "pending"
        ? "r.status = 'pending' AND ? IS NOT NULL"
        : "? IS NOT NULL";
  const rows = d
    .prepare(
      `SELECT r.*, a.name AS requester, t.info_hash FROM release_requests r
         JOIN accounts a ON a.id = r.account_id
         LEFT JOIN release_transfers t ON t.request_id = r.id
        WHERE ${where}
        ORDER BY r.created_at DESC LIMIT 200`,
    )
    .all(viewer.id) as Row[];
  const pending = staff
    ? (
        d
          .prepare(
            "SELECT COUNT(*) AS n FROM release_requests WHERE status = 'pending'",
          )
          .get() as { n: number }
      ).n
    : 0;
  const progress = await progressFor(
    config,
    rows.flatMap((r) =>
      r.status === "grabbed" && r.info_hash ? [r.info_hash] : [],
    ),
  );
  return {
    requests: rows.map((r) =>
      toView(
        r,
        scope !== "mine",
        r.status === "grabbed" && r.info_hash
          ? progress.get(r.info_hash)
          : undefined,
      ),
    ),
    pendingApprovals: pending,
  };
}
