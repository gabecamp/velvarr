// Release requests: a user asks for one Prowlarr release to be sent to
// Whisparr, staff approve it (or the auto-approve grant / admin role does),
// and the grab goes out as POST /api/v3/release/push. Own table, own
// lifecycle; the TPDB/StashDB request and acquisition flow is untouched.
//
// Crash safety: the intent row exists before any call, the claim to
// 'grabbing' is one atomic UPDATE (so two approvers cannot both send), and
// the outcome of a call that may have been processed is 'unknown'. An unknown
// row blocks a second send of the same release until it is settled against
// Whisparr's grab history, so nothing is ever sent blindly twice.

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
  pushReleaseToWhisparr,
  releasePushReady,
  whisparrGrabbedSince,
} from "./whisparr.ts";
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

/** Pending requests one account may hold. ponytail: fixed cap. */
export const RELEASE_OPEN_CAP = 100;
/** A 'grabbing' row older than this has no live process behind it. */
const STALE_GRAB_MS = 5 * 60_000;
/** A push may still be running at Whisparr for a while after our timeout. */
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
};

const isStaff = (a: Pick<Account, "role">) =>
  a.role === "admin" || a.role === "moderator";

function toView(row: Row, withRequester: boolean): ReleaseRequestView {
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

/** Sends one approved release. Never throws for an upstream failure: every
 * outcome lands on the row. */
async function grab(config: IntegrationConfig, id: string): Promise<void> {
  const row = claimGrab(id);
  if (!row) return;
  // From here on the row says 'grabbing'; anything unexpected is 'unknown'.
  try {
    let release: ProwlarrRelease;
    try {
      release = await resolveRelease(config, row.release_key, row.title);
    } catch (e) {
      // Nothing has been sent to Whisparr: a plain failure, safe to repeat.
      finish(
        id,
        "failed",
        scrubKey(
          e instanceof Error ? e.message : "Release lookup failed.",
          config,
        ),
      );
      return;
    }
    const result = await pushReleaseToWhisparr(config, release);
    switch (result.outcome) {
      case "grabbed":
        finish(id, "grabbed", "Sent to Whisparr.");
        return;
      case "rejected":
        finish(id, "rejected", scrubKey(result.reasons.join(" "), config));
        return;
      case "failed":
        finish(id, "failed", scrubKey(result.reason, config));
        return;
      case "unknown":
        finish(
          id,
          "unknown",
          scrubKey(
            `${result.reason} Whether Whisparr took it is not known; check status.`,
            config,
          ),
        );
        return;
    }
  } catch (e) {
    finish(
      id,
      "unknown",
      scrubKey(
        `${errorReason(e)} Check status before requesting again.`,
        config,
      ),
    );
  }
}

function requirePushReady(config: IntegrationConfig): void {
  if (!releasePushReady(config)) {
    throw new AppError(
      409,
      "delivery_disabled",
      "Whisparr is not configured or delivery is paused, so releases cannot be sent.",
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
  requirePushReady(config);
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
  if (decision === "approved") requirePushReady(config);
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

/** Settles an 'unknown' send against Whisparr's grab history. A matching
 * grab since the attempt means it landed; a clean read without one proves it
 * did not, and the release can be requested again. */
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
  const attempt = row.attempt_at ?? row.created_at;
  if (Date.now() - attempt < SETTLE_AFTER_MS) {
    throw new AppError(
      409,
      "check_too_soon",
      "Whisparr may still be handling this release. Check again in a couple of minutes.",
    );
  }
  if (!config.whisparr?.url || !config.whisparr.apiKey) {
    throw new AppError(409, "not_configured", "Whisparr is not configured.");
  }
  const found = await whisparrGrabbedSince(config, row.title, attempt - 60_000);
  database()
    .prepare(
      `UPDATE release_requests SET status = ?, detail = ?, updated_at = ?
        WHERE id = ? AND status = 'unknown'`,
    )
    .run(
      found ? "grabbed" : "failed",
      found
        ? "Whisparr's history shows this release was grabbed."
        : "Whisparr's history shows no grab of this release, so it is safe to request again.",
      Date.now(),
      id,
    );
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

export function listReleaseRequests(
  viewer: Account,
  scope: "mine" | "all" | "pending",
): ReleaseRequestList {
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
      `SELECT r.*, a.name AS requester FROM release_requests r
         JOIN accounts a ON a.id = r.account_id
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
  return {
    requests: rows.map((r) => toView(r, scope !== "mine")),
    pendingApprovals: pending,
  };
}
