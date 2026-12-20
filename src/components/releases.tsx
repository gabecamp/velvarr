"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  detailHref,
  ErrorPanel,
  ItemImage,
  messageOf,
  spaClick,
  useApiGet,
  useSession,
} from "./shared.tsx";
import { artSrcSet, imgSrc } from "../lib/contracts.ts";
import type { CatalogReference, ReleaseTile } from "../lib/contracts.ts";
import type {
  ReleaseRequestList,
  ReleaseRequestStatus,
  ReleaseTransfer,
  ReleaseRequestView,
  ReleaseSearchResponse,
  ReleaseView,
} from "../lib/releases.ts";
import "./views.css";

const NUM_FMT = new Intl.NumberFormat();
const DATE_FMT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function formatSize(bytes: number | null): string {
  if (bytes === null) return "Size unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

const STATUS_LABEL: Record<ReleaseRequestStatus, string> = {
  pending: "Awaiting approval",
  approved: "Approved",
  grabbing: "Sending",
  grabbed: "Sent to Transmission",
  rejected: "Rejected",
  failed: "Failed",
  unknown: "Outcome unknown",
  declined: "Declined",
  cancelled: "Cancelled",
};

// Reuses the request badge palette: one data-state vocabulary everywhere.
const STATUS_STATE: Record<ReleaseRequestStatus, string> = {
  pending: "requested",
  approved: "approved",
  grabbing: "processing",
  grabbed: "approved",
  rejected: "declined",
  failed: "declined",
  unknown: "paused",
  declined: "declined",
  cancelled: "cancelled",
};

/** A release can be asked for again once its last request ended without
 * holding it. */
const RETRYABLE: readonly ReleaseRequestStatus[] = [
  "rejected",
  "failed",
  "declined",
  "cancelled",
];

/** What Transmission says about a grabbed release, in words. */
function transferLabel(t: ReleaseTransfer): string {
  switch (t.state) {
    case "downloading":
      return `Downloading ${t.percent}%`;
    case "seeding":
      return "Downloaded, seeding";
    case "checking":
      return "Checking files";
    case "queued":
      return t.percent >= 100 ? "Downloaded" : "Queued in Transmission";
    case "stopped":
      return t.percent >= 100 ? "Downloaded" : `Stopped at ${t.percent}%`;
    case "error":
      return t.error ? `Transmission error: ${t.error}` : "Transmission error";
  }
}

function StatusBadge({
  status,
  transfer,
}: {
  status: ReleaseRequestStatus;
  transfer?: ReleaseTransfer;
}) {
  const live = status === "grabbed" ? transfer : undefined;
  return (
    <span
      className="state-badge"
      data-state={live?.state === "error" ? "declined" : STATUS_STATE[status]}
    >
      {live ? transferLabel(live) : STATUS_LABEL[status]}
    </span>
  );
}

/** The newest request per release key (the list is newest first). */
function latestByKey(
  requests: ReleaseRequestView[],
): Map<string, ReleaseRequestView> {
  const map = new Map<string, ReleaseRequestView>();
  for (const r of requests)
    if (!map.has(r.releaseKey)) map.set(r.releaseKey, r);
  return map;
}

/** Everything a surface needs to grab releases: the signed-in account's
 * requests by release key, the one confirm dialog, and the submit and
 * check-status calls. One hook per surface, so a rail of tiles shares one
 * dialog and one requests fetch. */
export function useReleaseGrab(dep: unknown) {
  const { account } = useSession();
  const mine = useApiGet<ReleaseRequestList>("/api/releases/requests", [dep], {
    fresh: true,
  });
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [target, setTarget] = useState<ReleaseView | null>(null);
  const [outcome, setOutcome] = useState<{
    key: string;
    ok: boolean;
    message: string;
  } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const dialogTitleId = useId();
  const own = useMemo(
    () =>
      latestByKey(
        // "rejected" is the retired Whisparr outcome; old rows stay in the
        // Requests panel but no longer mark the release here.
        (mine.data?.requests ?? []).filter((r) => r.status !== "rejected"),
      ),
    [mine.data],
  );
  const instant = account.role === "admin" || account.autoApprove;

  const submit = useCallback(
    async (release: ReleaseView) => {
      setPendingKey(release.key);
      setOutcome(null);
      try {
        const res = await api<{ request: ReleaseRequestView }>(
          "/api/releases/requests",
          {
            method: "POST",
            body: JSON.stringify({ releaseKey: release.key }),
          },
        );
        const s = res.request.status;
        setOutcome({
          key: release.key,
          ok: s === "pending" || s === "grabbed" || s === "approved",
          message:
            s === "grabbed"
              ? "Sent to Transmission."
              : s === "pending"
                ? "Requested. A moderator has to approve it before it is sent."
                : (res.request.detail ?? STATUS_LABEL[s]),
        });
      } catch (err) {
        setOutcome({ key: release.key, ok: false, message: messageOf(err) });
      } finally {
        setPendingKey(null);
        mine.reload();
      }
    },
    [mine],
  );

  const check = useCallback(
    async (request: ReleaseRequestView) => {
      setPendingKey(request.releaseKey);
      setOutcome(null);
      try {
        const res = await api<{ request: ReleaseRequestView }>(
          `/api/releases/requests/${request.id}/check`,
          { method: "POST" },
        );
        setOutcome({
          key: request.releaseKey,
          ok: res.request.status === "grabbed",
          message: res.request.detail ?? STATUS_LABEL[res.request.status],
        });
      } catch (err) {
        setOutcome({
          key: request.releaseKey,
          ok: false,
          message: messageOf(err),
        });
      } finally {
        setPendingKey(null);
        mine.reload();
      }
    },
    [mine],
  );

  const ask = useCallback((release: ReleaseView) => {
    setTarget(release);
    dialog.current?.showModal();
  }, []);
  const dialogEl = (
    <dialog
      ref={dialog}
      className="bulk-dialog"
      aria-labelledby={dialogTitleId}
    >
      <div className="p-5">
        <h3 id={dialogTitleId} className="font-semibold">
          Grab this release?
        </h3>
        <p className="mt-2 break-words text-sm">{target?.title}</p>
        <p className="mt-2 text-sm text-muted">
          {target ? `${target.indexer} · ${formatSize(target.size)}. ` : ""}
          {instant
            ? "It is downloaded with Transmission into the library folder now."
            : "A moderator has to approve it before it is downloaded."}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="btn"
            onClick={() => dialog.current?.close()}
          >
            Not now
          </button>
          <button
            type="button"
            className="btn btn-accent"
            onClick={() => {
              dialog.current?.close();
              if (target) void submit(target);
            }}
          >
            {instant ? "Grab release" : "Request release"}
          </button>
        </div>
      </div>
    </dialog>
  );
  return { own, pendingKey, outcome, ask, check, dialogEl };
}

/* ---------- Releases section (Search) ---------- */

export function ReleasesSection({ query }: { query: string }) {
  const search = useApiGet<ReleaseSearchResponse>(
    `/api/releases?q=${encodeURIComponent(query)}`,
    [query],
    { fresh: true },
  );
  const { own, pendingKey, outcome, ask, check, dialogEl } =
    useReleaseGrab(query);
  const headingId = useId();

  // Without Prowlarr the section does not exist.
  if (search.data && !search.data.configured) return null;

  return (
    <section
      aria-labelledby={headingId}
      className="search-section mt-12 border-t border-edge pt-8"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 id={headingId} className="text-lg font-semibold tracking-tight">
          Releases
        </h3>
        {search.data && (
          <span className="chip">
            {NUM_FMT.format(search.data.releases.length)}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-muted">
        Torrent and indexer results from Prowlarr, separate from the catalogs
        above. Grab downloads a release with Transmission into the library
        folder.
      </p>
      <div className="mt-3">
        {search.error ? (
          <ErrorPanel
            title="Releases unavailable"
            message={search.error}
            onRetry={search.reload}
          />
        ) : search.loading || !search.data ? (
          <div className="panel p-4 text-sm text-muted" role="status">
            Searching your indexers…
          </div>
        ) : search.data.releases.length === 0 ? (
          <div className="panel p-4 text-sm text-muted">
            No releases found for “{search.data.query}”.
          </div>
        ) : (
          <>
            {!search.data.grabEnabled && (
              <p className="mb-3 text-sm text-muted" role="note">
                Transmission is not set up, so Grab is off. An administrator can
                add it in Settings.
              </p>
            )}
            <ul className="grid gap-2">
              {search.data.releases.map((release) => {
                const request = own.get(release.key);
                const held = request && !RETRYABLE.includes(request.status);
                const busy = pendingKey === release.key;
                const note =
                  outcome?.key === release.key
                    ? outcome
                    : request?.detail && request.status !== "grabbed"
                      ? { ok: false, message: request.detail }
                      : null;
                return (
                  <li key={release.key} className="panel p-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="break-words text-sm font-medium">
                          {release.infoUrl ? (
                            <a
                              className="link"
                              href={release.infoUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {release.title}
                            </a>
                          ) : (
                            release.title
                          )}
                        </div>
                        <div className="mt-1 text-xs text-muted">
                          {release.indexer}
                          {" · "}
                          {formatSize(release.size)}
                          {release.seeders !== null && (
                            <>
                              {" · "}
                              {NUM_FMT.format(release.seeders)} seeders
                              {release.leechers !== null &&
                                `, ${NUM_FMT.format(release.leechers)} leechers`}
                            </>
                          )}
                          {release.publishDate &&
                            ` · ${DATE_FMT.format(new Date(release.publishDate))}`}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {request && (
                          <StatusBadge
                            status={request.status}
                            transfer={request.transfer}
                          />
                        )}
                        {request?.status === "unknown" && (
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() => void check(request)}
                          >
                            Check status
                          </button>
                        )}
                        {!held && (
                          <button
                            type="button"
                            className="btn"
                            disabled={busy || !search.data!.grabEnabled}
                            aria-busy={busy || undefined}
                            onClick={() => ask(release)}
                          >
                            {busy ? "Sending…" : "Grab"}
                          </button>
                        )}
                      </div>
                    </div>
                    {note && (
                      <p
                        className={
                          "mt-2 text-sm " +
                          (note.ok ? "text-muted" : "bulk-error")
                        }
                        role={note.ok ? "status" : "alert"}
                      >
                        {note.message}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
            {search.data.truncated && (
              <p className="mt-3 text-xs text-muted">
                Showing the {search.data.releases.length} best-seeded results.
                Narrow the search to see others.
              </p>
            )}
          </>
        )}
      </div>
      {dialogEl}
    </section>
  );
}

/* ---------- Releases rail (Discover) ---------- */

/** A tile's art frame: a link to the release's PornoLab topic when it has
 * one (new tab), else an inert frame. */
function TopicFrame({
  url,
  className,
  label,
  children,
}: {
  url: string | null;
  className: string;
  label: string;
  children: React.ReactNode;
}) {
  return url ? (
    <a
      className={className}
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${label}; open the PornoLab topic`}
    >
      {children}
    </a>
  ) : (
    <div className={className} role="img" aria-label={label}>
      {children}
    </div>
  );
}

/** A release image through the server: the browser only ever sees the
 * opaque ref, never the PornoLab or image-host URL. */
const releaseImg = (ref: string, w: 200 | 400 | 600) =>
  `/api/releases/image/${ref}?w=${w}`;
const releaseSrcSet = (ref: string) =>
  ([200, 400, 600] as const)
    .map((w) => `${releaseImg(ref, w)} ${w}w`)
    .join(", ");

/** A server-served release image, tried through `refs` in order: when one will
 * not load (the image host 404s a fresh upload's large cover, or the server is
 * busy on a cold rail) the next is tried, then the list is retried once more
 * after a pause, before a letter is shown. */
function ReleaseImg({ refs, name }: { refs: string[]; name: string }) {
  const [attempt, setAttempt] = useState(0);
  const first = refs[0];
  useEffect(() => {
    setAttempt(0);
  }, [first]);
  const ref = refs[attempt % refs.length];
  if (!ref || attempt >= refs.length * 2) {
    return (
      <div className="img-fallback discovery-release-poster" aria-hidden="true">
        {name.slice(0, 1).toUpperCase() || "\u00b7"}
      </div>
    );
  }
  return (
    <img
      key={attempt}
      src={
        releaseImg(ref, 400) + (attempt >= refs.length ? `&r=${attempt}` : "")
      }
      srcSet={attempt === 0 ? releaseSrcSet(ref) : undefined}
      sizes="160px"
      alt=""
      loading="lazy"
      decoding="async"
      onError={() =>
        setTimeout(
          () => setAttempt((n) => n + 1),
          attempt + 1 < refs.length ? 200 : 2500,
        )
      }
      className="discovery-release-poster"
    />
  );
}

/** A catalog poster; when it will not load, the release's own PornoLab image
 * (screenshot first) stands in for it. */
function MatchPoster({
  title,
  imageUrl,
  fallbackRefs,
}: {
  title: string;
  imageUrl: string;
  fallbackRefs: string[];
}) {
  const [failed, setFailed] = useState(false);
  if (failed && fallbackRefs.length > 0)
    return <ReleaseImg refs={fallbackRefs} name={title} />;
  return (
    <ItemImage
      name={title}
      src={imgSrc(imageUrl)}
      srcSet={artSrcSet(imageUrl)}
      sizes="160px"
      className="discovery-release-poster"
      onFail={() => setFailed(true)}
    />
  );
}

function ReleaseTileCard({
  tile,
  request,
  busy,
  note,
  grabEnabled,
  onOpen,
  onShots,
  ask,
  check,
}: {
  tile: ReleaseTile;
  request: ReleaseRequestView | undefined;
  busy: boolean;
  note: { ok: boolean; message: string } | null;
  grabEnabled: boolean;
  onOpen: (r: CatalogReference) => void;
  onShots: (tile: ReleaseTile) => void;
  ask: (release: ReleaseView) => void;
  check: (request: ReleaseRequestView) => Promise<void>;
}) {
  const { release, match, studio, likely, images } = tile;
  const hasImages = !!images && (!!images.cover || images.shots.length > 0);
  const held = request && !RETRYABLE.includes(request.status);
  const studioArt = studio?.logoUrl ?? studio?.imageUrl;
  return (
    <div className="discovery-tile discovery-tile-release">
      {match?.imageUrl ? (
        <a
          href={detailHref(match.reference)}
          className="discovery-release-art media-card"
          onClick={spaClick(() => onOpen(match.reference))}
          aria-label={`${match.title}; ${likely ? "likely match, " : ""}open catalog details`}
        >
          <MatchPoster
            title={match.title}
            imageUrl={match.imageUrl}
            fallbackRefs={[
              ...(images?.shots ?? []),
              ...(images?.cover ? [images.cover] : []),
            ]}
          />
          {likely && (
            <span className="discovery-release-likely">Likely match</span>
          )}
        </a>
      ) : images?.cover ? (
        <TopicFrame
          url={release.infoUrl}
          className="discovery-release-art"
          label="PornoLab cover; no catalog title found for this release"
        >
          <ReleaseImg
            refs={[images.cover, ...images.shots]}
            name={release.title}
          />
          <span className="discovery-release-likely">PornoLab cover</span>
        </TopicFrame>
      ) : images?.shots[0] ? (
        <TopicFrame
          url={release.infoUrl}
          className="discovery-release-art discovery-release-shot"
          label="PornoLab screenshot; no catalog title found for this release"
        >
          <ReleaseImg refs={images.shots} name={release.title} />
          <span className="discovery-release-likely">Screenshot</span>
        </TopicFrame>
      ) : studio && studioArt ? (
        <TopicFrame
          url={release.infoUrl}
          className="discovery-release-art discovery-release-studio"
          label={`${studio.name} artwork; no catalog title found for this release`}
        >
          <ItemImage
            name={studio.name}
            src={imgSrc(studioArt)}
            srcSet={artSrcSet(studioArt)}
            sizes="160px"
            className="discovery-release-studio-img"
          />
          <span className="discovery-release-likely">{studio.name}</span>
        </TopicFrame>
      ) : (
        <TopicFrame
          url={release.infoUrl}
          className="discovery-release-plain"
          label={release.title}
        >
          <span className="discovery-release-plain-title">{release.title}</span>
        </TopicFrame>
      )}
      <div className="discovery-release-info">
        {(match || studio || images?.cover || images?.shots[0]) && (
          <span className="discovery-release-name" title={release.title}>
            {release.title}
          </span>
        )}
        <span className="discovery-release-meta">
          {formatSize(release.size)}
          {release.seeders !== null &&
            ` · ${NUM_FMT.format(release.seeders)} seeders`}
          {release.publishDate &&
            ` · ${DATE_FMT.format(new Date(release.publishDate))}`}
        </span>
        {release.infoUrl && (
          <a
            className="link discovery-release-topic"
            href={release.infoUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            PornoLab topic
          </a>
        )}
      </div>
      <div className="discovery-release-actions">
        {request && (
          <StatusBadge status={request.status} transfer={request.transfer} />
        )}
        {hasImages && (
          <button
            type="button"
            className="btn"
            aria-haspopup="dialog"
            onClick={() => onShots(tile)}
          >
            Screenshots
          </button>
        )}
        {request?.status === "unknown" && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void check(request)}
          >
            Check status
          </button>
        )}
        {!held && (
          <button
            type="button"
            className="btn"
            disabled={busy || !grabEnabled}
            aria-busy={busy || undefined}
            onClick={() => ask(release)}
          >
            {busy ? "Sending…" : "Grab"}
          </button>
        )}
      </div>
      {note && (
        <p
          className={
            "discovery-release-note " + (note.ok ? "text-muted" : "bulk-error")
          }
          role={note.ok ? "status" : "alert"}
        >
          {note.message}
        </p>
      )}
    </div>
  );
}

/** The tiles of the PornoLab rail, to sit inside the rail element. One
 * requests fetch and one confirm dialog serve every tile. */
export function ReleaseTiles({
  items,
  grabEnabled,
  onOpen,
}: {
  items: ReleaseTile[];
  grabEnabled: boolean;
  onOpen: (r: CatalogReference) => void;
}) {
  const { own, pendingKey, outcome, ask, check, dialogEl } =
    useReleaseGrab("discover");
  const [shots, setShots] = useState<ReleaseTile | null>(null);
  const shotsDialog = useRef<HTMLDialogElement>(null);
  const shotsTitle = useId();
  const openShots = useCallback((tile: ReleaseTile) => {
    setShots(tile);
    shotsDialog.current?.showModal();
  }, []);
  const shotRefs = shots?.images
    ? [
        ...(shots.images.cover ? [shots.images.cover] : []),
        ...shots.images.shots,
      ]
    : [];
  const shotsRequest = shots ? own.get(shots.release.key) : undefined;
  const shotsHeld = shotsRequest && !RETRYABLE.includes(shotsRequest.status);
  return (
    <>
      {items.map((tile) => {
        const request = own.get(tile.release.key);
        const note =
          outcome?.key === tile.release.key
            ? outcome
            : request?.detail && request.status !== "grabbed"
              ? { ok: false, message: request.detail }
              : null;
        return (
          <ReleaseTileCard
            key={tile.release.key}
            tile={tile}
            request={request}
            busy={pendingKey === tile.release.key}
            note={note}
            grabEnabled={grabEnabled}
            onOpen={onOpen}
            onShots={openShots}
            ask={ask}
            check={check}
          />
        );
      })}
      <dialog
        ref={shotsDialog}
        className="bulk-dialog discovery-shots-dialog"
        aria-labelledby={shotsTitle}
        onClose={() => setShots(null)}
      >
        <div className="p-5">
          <h3 id={shotsTitle} className="font-semibold">
            Screenshots
          </h3>
          <p className="mt-1 break-words text-sm text-muted">
            {shots?.release.title}
          </p>
          <ul className="discovery-shots-grid">
            {shotRefs.map((ref, i) => (
              <li key={ref}>
                <a
                  href={releaseImg(ref, 600)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open ${i === 0 && shots?.images?.cover ? "the cover" : "screenshot"} ${i + 1} larger`}
                >
                  <img
                    src={releaseImg(ref, 200)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                  />
                </a>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            {shots?.release.infoUrl && (
              <a
                className="btn"
                href={shots.release.infoUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                PornoLab topic
              </a>
            )}
            {shots && !shotsHeld && (
              <button
                type="button"
                className="btn"
                disabled={!grabEnabled}
                onClick={() => {
                  shotsDialog.current?.close();
                  ask(shots.release);
                }}
              >
                Grab
              </button>
            )}
            <button
              type="button"
              className="btn btn-accent"
              onClick={() => shotsDialog.current?.close()}
            >
              Close
            </button>
          </div>
        </div>
      </dialog>
      {dialogEl}
    </>
  );
}

/* ---------- Release requests (Requests page) ---------- */

export function ReleaseRequestsPanel() {
  const { account } = useSession();
  const staff = account.role === "admin" || account.role === "moderator";
  const list = useApiGet<ReleaseRequestList>(
    `/api/releases/requests?scope=${staff ? "all" : "mine"}`,
    [staff],
    { fresh: true },
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const headingId = useId();

  async function act(
    r: ReleaseRequestView,
    call: () => Promise<unknown>,
  ): Promise<void> {
    setBusyId(r.id);
    setRowError(null);
    try {
      await call();
    } catch (err) {
      setRowError({ id: r.id, message: messageOf(err) });
    } finally {
      setBusyId(null);
      list.reload();
    }
  }
  const decide = (r: ReleaseRequestView, decision: string) =>
    act(r, () =>
      api(`/api/releases/requests/${r.id}`, {
        method: "PATCH",
        body: JSON.stringify({ decision }),
      }),
    );

  const requests = list.data?.requests ?? [];
  // Nothing to show and nothing wrong: the panel stays out of the way.
  if (!list.error && requests.length === 0) return null;

  return (
    <section aria-labelledby={headingId} className="mt-12">
      <h3 id={headingId} className="text-lg font-semibold tracking-tight">
        Release requests
      </h3>
      <p className="mt-1 text-xs text-muted">
        Prowlarr releases downloaded with Transmission. Separate from title
        requests above.
      </p>
      <div className="mt-3">
        {list.error ? (
          <ErrorPanel
            title="Release requests unavailable"
            message={list.error}
            onRetry={list.reload}
          />
        ) : (
          <ul className="grid gap-2">
            {requests.map((r) => {
              const busy = busyId === r.id;
              const own =
                r.requestedById === undefined || r.requestedById === account.id;
              return (
                <li key={r.id} className="panel p-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-sm font-medium">
                        {r.title}
                      </div>
                      <div className="mt-1 text-xs text-muted">
                        {r.indexer}
                        {" · "}
                        {formatSize(r.size)}
                        {r.requestedBy && ` · ${r.requestedBy}`}
                        {" · "}
                        {DATE_FMT.format(new Date(r.createdAt))}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={r.status} transfer={r.transfer} />
                      {staff && r.status === "pending" && (
                        <>
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() => void decide(r, "approved")}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() => void decide(r, "declined")}
                          >
                            Decline
                          </button>
                        </>
                      )}
                      {own && r.status === "pending" && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={busy}
                          onClick={() => void decide(r, "cancelled")}
                        >
                          Cancel request
                        </button>
                      )}
                      {r.status === "unknown" && (
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() =>
                            void act(r, () =>
                              api(`/api/releases/requests/${r.id}/check`, {
                                method: "POST",
                              }),
                            )
                          }
                        >
                          Check status
                        </button>
                      )}
                    </div>
                  </div>
                  {r.detail && r.status !== "grabbed" && (
                    <p className="mt-2 text-sm text-muted">{r.detail}</p>
                  )}
                  {rowError?.id === r.id && (
                    <p className="bulk-error mt-2 text-sm" role="alert">
                      {rowError.message}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
