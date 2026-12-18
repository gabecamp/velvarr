// Wire types shared by the release routes and the Releases section. A
// release is one Prowlarr search result. The browser only ever sees an
// opaque `key`: the download URL (it carries the Prowlarr API key) and the
// guid stay on the server, which re-resolves the key itself.

export const RELEASE_STATUSES = [
  "pending",
  "approved",
  "grabbing",
  "grabbed",
  "rejected",
  "failed",
  "unknown",
  "declined",
  "cancelled",
] as const;
export type ReleaseRequestStatus = (typeof RELEASE_STATUSES)[number];

/** Statuses that hold the release for the account (duplicate guard). */
export const RELEASE_ACTIVE_STATUSES: readonly ReleaseRequestStatus[] = [
  "pending",
  "approved",
  "grabbing",
  "grabbed",
  "unknown",
];

export const RELEASE_QUERY_MIN = 2;
export const RELEASE_QUERY_MAX = 200;

export type ReleaseView = {
  key: string;
  title: string;
  indexer: string;
  indexerId: number;
  protocol: "torrent" | "usenet";
  size: number | null;
  seeders: number | null;
  leechers: number | null;
  /** ISO 8601, or null when the indexer gave none that parses. */
  publishDate: string | null;
  /** The indexer's own page for the release (never a Prowlarr proxy URL). */
  infoUrl: string | null;
};

export type ReleaseSearchResponse = {
  /** False when no Prowlarr is configured: the section hides itself. */
  configured: boolean;
  /** False when Transmission is not configured: no grabs. */
  grabEnabled: boolean;
  query: string;
  releases: ReleaseView[];
  /** More results existed than the cap lets through. */
  truncated: boolean;
};

export type ReleaseTransfer = {
  state:
    "queued" | "checking" | "downloading" | "seeding" | "stopped" | "error";
  /** 0 to 100. */
  percent: number;
  error?: string;
};

export type ReleaseRequestView = {
  id: string;
  releaseKey: string;
  status: ReleaseRequestStatus;
  title: string;
  indexer: string;
  size: number | null;
  /** Why the release was rejected or failed, or a note on the outcome. */
  detail: string | null;
  autoApproved: boolean;
  createdAt: number;
  decidedAt: number | null;
  /** Live Transmission progress for a grabbed release, when it can be read. */
  transfer?: ReleaseTransfer;
  /** Staff listings only. */
  requestedBy?: string;
  requestedById?: string;
};

export type ReleaseRequestList = {
  requests: ReleaseRequestView[];
  /** Pending requests the viewer may decide (staff), else 0. */
  pendingApprovals: number;
};
