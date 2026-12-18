# How Velvarr works

Velvarr is a discovery and request app for adult media. Household members
browse movies, scenes, performers, and studios from two metadata providers
(TPDB and StashDB), request titles into Whisparr, and watch approved titles in
Jellyfin through a credential-free link. It is a single Next.js (Node 24)
process backed by one SQLite file: the UI, the JSON API, and two background
loops (acquisition and discovery) run in that one server. Administrators
approve requests; an acquisition worker records every delivery attempt in
SQLite before it touches the network, so a crash never loses or duplicates an
add.

With Prowlarr configured, Search also lists indexer releases and can send a
chosen one with Transmission, bypassing Whisparr; see [Release requests](#release-requests). Search keeps a
link to PornoLab's own tracker search in a new tab; that site needs its own
account.

## Architecture

```mermaid
flowchart LR
  browser["Velvarr app shell"]
  api["API dispatch"]
  admission["Session + rate gate"]
  routes["Domain routes"]
  metadata["Metadata adapters"]
  store["Store (SQLite)"]
  worker["Acquisition worker"]
  whisparrApi["Whisparr adapter"]
  jellyfinApi["Jellyfin adapter"]
  discovery["Discovery cache loop"]
  boot["Server boot hook"]
  tpdb["TPDB"]
  stashdb["StashDB"]
  whisparr["Whisparr (Eros)"]
  jellyfin["Jellyfin"]

  browser -->|"HTTP /api/*"| api
  api -->|"session + rate check"| admission
  api -->|"dispatch matched route"| routes
  admission -->|"config + sessions"| store
  routes -->|"catalog reads"| metadata
  routes -->|"requests + follows"| store
  routes -->|"playback"| jellyfinApi
  routes -->|"request state"| store
  metadata -->|"REST"| tpdb
  metadata -->|"GraphQL"| stashdb
  boot -->|"initializeStorage"| store
  boot -->|"startAcquisitionLoop"| worker
  boot -->|"startDiscoveryLoop"| discovery
  worker -->|"due list + claims"| store
  worker -->|"deliver + observe"| whisparrApi
  whisparrApi -->|"REST /api/v3"| whisparr
  jellyfinApi -->|"REST"| jellyfin
  discovery -->|"refresh shelves"| metadata
```

- **Velvarr app shell** — `src/components/VelvarrApp.tsx` (views:
  discover, facets, titles, following, search, requests, library, admin,
  settings); the URL is the state (`?view=…`). Cards and hooks live in
  `src/components/shared.tsx`.
- **API dispatch** — `src/app/api/[...path]/route.ts`; exact matching over the
  folded route table (`routeTable()` in `registry.ts`, where a new domain
  module joins). Every mutation passes the origin/CSRF gate
  (`guardMutation` in `src/server/security.ts`) before route matching.
- **Session + rate gate** — `src/app/api/[...path]/admission.ts`; the
  session cookie resolved to the `AuthContext` every handler receives,
  plus the request rate budget.
- **Security helpers** — `src/server/security.ts`; the origin/CSRF gate,
  the sign-in attempt limits, and the session cookie write and read.
- **Domain routes** — `src/app/api/[...path]/routes/` (`auth.ts`,
  `requests.ts`, `follows.ts`, `catalog.ts`, `browse.ts`, `library.ts`,
  `admin.ts`, `discover.ts`); each exports `RouteDef[]`.
- **Metadata adapters** — `src/server/providers.ts` (TPDB REST, StashDB
  GraphQL) and `src/server/browse.ts` (grid filters); read-only provider
  access, with metadata in memory and resized artwork on disk.
- **Store (SQLite)** — `src/server/storage.ts`; migrations and prepared
  statements. Tables: `config`, `accounts`, `sessions`,
  `catalog_identities`, `requests`, `acquisitions`,
  `performer_follows`, `discover_cache`. Credentials are encrypted with
  `VELVARR_SECRET_KEY`; `loadKey`, `encryptString`, and `decryptString`
  live here, and `getConfig`, `saveConfig`, and `getSession` call them.
- **Acquisition worker** — `src/server/acquisition.ts`; 60 s cadence,
  20-item batches, claim tokens, and Discord notifications via
  `src/server/notify.ts`.
- **Whisparr adapter** — `src/server/whisparr.ts` (add, find by exact
  identity, observe).
- **Jellyfin adapter** — `src/server/jellyfin.ts` (auth, libraries,
  playback resolution).
- **Discovery cache loop** — `src/server/discovery.ts`; warms the
  `discover_cache` table so shelves render without waiting on providers.
- **Server boot hook** — `src/instrumentation.ts`; opens storage once,
  recovers abandoned work, starts both loops, handles SIGTERM/SIGINT.
- **TPDB** — theporndb.net (movies, scenes, performers, studios).
- **StashDB** — stashdb.org (scenes, performers, studios), GraphQL.
- **Whisparr (Eros)** — the acquisition manager at the operator's host.
- **Jellyfin** — the media server; also the identity provider (sign-in
  validates each user against Jellyfin).

Artwork originals stay in memory, while resized variants persist under the
data directory. After URL validation, the source cache, in-flight requests,
and disk index share the canonical `origin + pathname` identity. The disk
budget counts allocated space, with a 4096-byte minimum per non-empty file,
including each URL index entry.

A fresh index entry with the same source hash causes no rewrite or sweep.
This leaves its expiry time unchanged. Each actual write runs a synchronous
full-tree sweep for expiry and budget eviction. The newest file stays
protected, so it can exceed the budget alone. Large cache trees can delay a
request during this sweep.

Cache reads use one open file descriptor for metadata and bytes.
Recency updates use file descriptors too.
A missing, empty, expired, or unreadable file is a cache miss.
Malformed index entries are also cache misses.
Reads never delete a file. Each actual write sweeps empty and expired entries.

## Metadata provider request rules

Velvarr sends its name, version, and project URL in `User-Agent` for TPDB and
StashDB API and artwork requests.

Each Velvarr process sends at most 60 requests to `stashdb.org` and at most
60 requests to `api.theporndb.net` in any 60-second window. For
`api.theporndb.net`, the process also sends at most 20 requests in any
10-second window. Each budget has its own window state, and the requests
to one budget share it across API keys. TPDB artwork comes from
`cdn.theporndb.net` and `thumb.theporndb.net`. The two artwork hosts share
one artwork budget with the same window sizes as the API budget. That
artwork budget is separate from the `api.theporndb.net` budget, so a
poster burst on a Browse page cannot spend the budget that metadata
requests need (VELV-365). Artwork requests honor the TPDB pause. Velvarr
checks the budgets immediately before each dispatch. Failed dispatch attempts also count. A FlareSolverr
solve for TPDB and the replay after it count as TPDB dispatches. When a
budget is full, Velvarr returns `503 upstream_rate_limited` before the
request leaves the server. A blocked request uses no budget. Velvarr does
not queue or retry blocked requests.

When TPDB answers HTTP 429, Velvarr returns `503 upstream_rate_limited`
with the upstream status 429. This also applies when FlareSolverr reports
a 429 from TPDB. Then Velvarr does not replay the request. A 429 is never
a Cloudflare challenge, so Velvarr never sends it to FlareSolverr. When the
429 has a valid `Retry-After` header, Velvarr sends no TPDB request until
that time, on any TPDB host and for any API key. A valid header has a number of seconds or an
HTTP date in one of the three forms of RFC 9110, in UTC. A missing,
malformed, impossible, or past `Retry-After` value starts no pause.

Private Stash-Box hosts and custom TPDB base URLs do not share these
budgets or the TPDB pause.

The budgets are local to one Velvarr process. Other apps and other
Velvarr processes that use the same TPDB account or IP address also use
the upstream quotas. TPDB can then answer 429 before Velvarr's own budget
is full.

The [StashDB API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336)
warn that violations cause immediate loss of access. TPDB announced on
6 December 2026 a limit of 120 requests per minute per user and a
Cloudflare limit of 20 requests per 10 seconds. The announcement does not
state the scope of the Cloudflare limit. Velvarr keeps its smaller budget
of 60 requests per minute.

## From request to playback

The main use case: a user requests a title, an approver lets it through, the
worker delivers it to Whisparr, and Jellyfin makes it watchable.

```mermaid
sequenceDiagram
  actor user as User
  participant shell as VelvarrApp
  participant api as API dispatch
  participant store as Store (SQLite)
  participant worker as Acquisition worker
  participant whisparr as Whisparr
  participant jellyfin as Jellyfin
  actor staff as Admin or moderator

  user->>shell: Request a title
  shell->>api: POST /api/requests
  api->>store: createRequest
  alt auto-approve grant or an admin self-request
    api->>store: decideRequest (approved) inside the POST
    api-->>shell: 201 request, autoApproved true
  else admin or moderator decides a pending request
    api-->>shell: 201 request (pending)
    staff->>api: PATCH /api/requests/:id
    api->>store: decideRequest (approved)
  end
  loop every 60 seconds
    worker->>store: claim due acquisition
    worker->>whisparr: Add + monitor title
    whisparr-->>worker: accepted (monitoring)
    worker->>store: record state + item facts
  end
  whisparr-->>worker: downloading, then imported
  worker->>store: record imported
  user->>shell: Open the title
  shell->>api: GET /api/catalog/:provider/:kind/:id
  api->>store: detail + acquisition + request facts
  api-->>shell: catalog detail
  shell->>api: GET /api/availability/:provider/:kind/:id
  api->>jellyfin: resolvePlaybackAccess (caller's Jellyfin token)
  jellyfin-->>api: available + watchUrl
  api-->>shell: availability
  shell-->>user: Watch link
```

- **User** — a household member; admin and moderator accounts approve,
  any account can hold an `autoApprove` grant
  (`src/lib/approvals.ts`).
- **VelvarrApp** — `src/components/VelvarrApp.tsx`; request cards in
  `src/components/requests.tsx`.
- **API dispatch** — `src/app/api/[...path]/route.ts`; the request
  handlers live in `src/app/api/[...path]/routes/requests.ts`
  (`POST /api/requests`, `PATCH /api/requests/:id`). The POST approves
  at once when the account holds the auto-approve grant or when an admin
  requests their own title (201, `autoApproved: true`). A pending
  request waits for the PATCH decision of an admin or moderator. An
  account can hold at most 500 pending requests (`OPEN_REQUEST_CAP`).
  A single-title POST then returns 429 `request_limit`. The bulk POST stops
  at its first `request_limit` and returns 200 with `error: { code, message }`.
  It omits `capped`, and the UI shows the cap message instead of the repeat
  hint. `GET /api/requests` returns
  one keyset page (50 rows by default) with the server-side filters,
  sort and the pending-approvals count.
- **Store (SQLite)** — `src/server/storage.ts` (`createRequest`,
  `decideRequest`, `listRequestPage`); an active-intent unique index makes
  a request idempotent per account and title.
- **Acquisition worker** — `src/server/acquisition.ts`
  (`startAcquisitionLoop`); claims rows with compare-and-set tokens,
  records each attempt before the network call
  (`src/server/storage.ts`).
- **Whisparr** — `src/server/whisparr.ts` (`deliverToWhisparr`,
  `findWhisparrItem`, `observeWhisparrItem`).
- **Jellyfin** — `src/server/jellyfin.ts` (`resolvePlaybackAccess`),
  called from `GET /api/availability/:provider/:kind/:id`
  (`src/app/api/[...path]/routes/browse.ts`), never from the catalog
  route; the verdict is per user: an exact match plus that user's
  authorization.

## Release requests

A release is one Prowlarr search result (`GET /api/v1/search`, torrent or
usenet). It has no TPDB or StashDB identity, so release requests have their own
table, `release_requests`, and never touch the catalog request flow or the
acquisition worker.

- **Search.** The server normalizes the results (indexers do not return uniform
  metadata), drops duplicates by info hash or indexer and guid, ranks by seeders,
  and returns at most 50. The browser gets an opaque `key`, never the download
  URL: Prowlarr's link carries its API key. The server keeps the full results in
  memory for 30 minutes and only grabs releases it returned itself.
- **Request.** `POST /api/releases/requests` stores a snapshot (title, indexer,
  size, guid) as `pending`. An administrator, or an account with the auto-approve
  grant, is approved at once; others wait for a moderator or administrator, using
  the same permission rules as title requests. One active request per account and
  release is enforced by a unique index.
- **Grab.** Approval claims the row (`approved` to `grabbing`, one atomic update,
  so two approvers send once). The server looks the release up again by its key, or
  by the recorded title after a restart, fetches the `.torrent` itself through the
  configured Prowlarr address (the link carries the Prowlarr key; the fetch is capped
  at 5 MB, has a timeout, follows no redirect and must be a bencoded torrent), and
  computes its info hash. A release that only has a magnet link, or whose file cannot
  be fetched but has a magnet, is added by link instead. The hash is stored **before**
  the call. Velvarr then calls Transmission's `torrent-add` (`metainfo` or
  `filename`, `download-dir` set to the configured folder, `paused: false`). An
  add of a torrent Transmission already holds (`torrent-duplicate`) counts as grabbed.
  Whisparr is never called, so its library-title matching does not apply.
- **The PornoLab rail.** `GET /api/discover/shelf?id=pornolab` shows up to 100 of the newest
  releases of the enabled PornoLab indexer. Prowlarr answers at most 50 rows per search,
  ignores `limit`, and does not page (`offset` returns nothing), so the list is the merge of
  several queries on that one indexer: the empty query (the newest 50) plus a few broad terms
  (`VR`, `1080p`, the current year, `WEB-DL`, `SiteRip`), two at a time with a 15-second limit
  each. The merge is deduplicated by info hash (else indexer and guid), sorted newest first,
  cached ten minutes with in-flight sharing, and one failed query only shortens it.
  Each release then gets the best poster the catalogs can honestly offer
  (`src/server/release-match.ts`). `parseReleaseTitle` strips the bracketed site, tag and
  date blocks (`(20.05.2025)`, `[2025 г., ...]`), a forum id, the Russian half of a
  "Русское / English" title, a "- Scene N" suffix and the resolution tags, leaving studio and
  site names, the title (and the part after " - "), performers (`A & B - Title`), the date and
  any English alternative title; a "Scene 1-4", "Collection" or "Pack" post is marked as a
  pack. The title (and the alternative) is searched in TPDB movies, then StashDB scenes, and
  the first match ends the search. The chain: (1) a candidate whose normalized title equals
  the parsed title AND whose studio, a performer or exact date agrees is a match; (2) failing
  that, a looser candidate (one title inside the other, no "part two" or other sequel word, and
  one agreeing fact; or the studio plus a date within three days plus shared title words; or
  the studio plus a performer plus shared words) is a "likely" match, shown with a "Likely
  match" label; sequel numbers must be equal and packs never get one; (3) failing that, the
  studio's own logo or poster from a TPDB/StashDB studio entity whose name is exactly the posted
  one, cached per studio for a day; (4) a text tile. Two equally good candidates from one
  provider are ambiguous and give none. Lookups are bounded: one process-wide gate runs three
  releases at a time (a load someone waits on goes before background work) inside the
  providers' own rate gates. A load awaits only the first 24 releases for at most four
  seconds; the rest, and anything the budget cut off, keep matching in the background, and the
  rail asks again (up to six times, six seconds apart) while the answer reports tiles
  `pending`. Results are cached in memory per release (6 hours for a match or studio art, 30
  minutes for nothing, 2 minutes after a failed lookup). A matched title the account hides by
  tag is shown as a plain tile. A provider that fails costs only its own matches.
  `GET /api/discover/pornolab?q=` is the rail's search: the query rules of the Releases search,
  Prowlarr restricted to the PornoLab indexer, newest first, up to 50, with the same tiles.
- **Topic images.** A tile's cover and screenshots come from the release's own public
  topic page (`src/server/release-images.ts`); no PornoLab login or cookie is used and
  nothing from the account is sent. Only `https://pornolab.net/forum/viewtopic.php?t=<digits>`
  is ever fetched (host, path, scheme, port, userinfo and every other parameter are
  checked, and the URL is rebuilt from the id, so a release's `infoUrl` is never fetched
  as given). Pages are read in the background in rail order, two at a time and at least
  half a second apart, with a 10 second timeout, a 2 MB cap and no redirects, cached 24
  hours per topic (30 minutes for a topic with no images or a failed fetch) with shared
  in-flight requests. Only the first post is parsed: the `postImg` images, the aligned
  one (else the first) as the cover, then up to eight more with small forms
  (`/thumb/`, `/t1/`) first; gifs, duplicates and any URL that is not plain https to a named
  host (no IP literal, port or userinfo) are dropped. The browser receives only opaque refs
  (`<topic>-<n>`); `GET /api/releases/image/<ref>?w=200|400|600` fetches the image
  server-side (5 MB cap, 10 second timeout, no redirects, image content types only, no
  SVG, a connect-time DNS check that refuses private, loopback, link-local and other
  non-public addresses), resizes it to WebP through the artwork store, and serves it with
  a sandboxed content policy. The route charges the artwork budget on an upstream miss,
  and a ref is served only while the server still holds its topic. The cover sits in the
  poster chain after a match and a likely match and before studio art; a title the account
  hides by tag shows no images.
- **Progress.** Listing requests asks Transmission (`torrent-get`, one call, three
  seconds at most) for the grabbed torrents' state, so the page can show queued,
  downloading with a percentage, seeding, or an error. If Transmission is slow or down
  the progress is simply absent.

| Status                  | Meaning                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending`               | Waiting for approval                                                                                                                                                           |
| `approved`              | Approved, send not started or held back                                                                                                                                        |
| `grabbing`              | The torrent fetch or the call to Transmission is in flight                                                                                                                     |
| `grabbed`               | Transmission has the torrent                                                                                                                                                   |
| `rejected`              | Not produced by Transmission delivery; kept for rows made while releases went to Whisparr                                                                                      |
| `failed`                | Proven not sent: Prowlarr lost the release, the torrent file could not be fetched or was invalid, Transmission answered 4xx or refused it, or another request already holds it |
| `unknown`               | The call may have been processed: timeout, 5xx, bad reply, or a restart mid-call                                                                                               |
| `declined`, `cancelled` | Decided by staff, or withdrawn by the requester                                                                                                                                |

An `unknown` or crash-orphaned `grabbing` row holds its release, so it is never
sent blindly twice. **Check status** asks Transmission about the stored info hash:
if it holds the torrent the request is `grabbed` at once; if it does not, and two
minutes have passed since the attempt, it is `failed` and the release can be
requested again. A row with no stored hash never reached Transmission and is
`failed` immediately. Only one request per release
can be `grabbing`, `grabbed`, or `unknown` across all accounts.

## Acquisition life cycle

Every approved request creates one shared acquisition row per Whisparr
instance and title identity. These are its states, from
`AcquisitionState` in `src/lib/contracts.ts`.

```mermaid
stateDiagram-v2
  [*] --> unsent: request approved, delivery on
  [*] --> blocked: request approved, delivery off
  unsent --> submitting: worker claims
  blocked --> unsent: delivery enabled
  submitting --> monitoring: Whisparr accepted
  submitting --> uncertain: answer lost
  submitting --> failed: add failed
  submitting --> failed_permanent: invalid reference
  uncertain --> monitoring: identity reconciled
  uncertain --> imported: reconciled, file already present
  uncertain --> submitting: absent, one fresh attempt
  monitoring --> downloading: grab observed
  monitoring --> imported: file observed
  monitoring --> failed_permanent: proven absence upstream
  downloading --> imported: import observed
  downloading --> failed_permanent: proven absence upstream
  failed --> failed_permanent: proven absence upstream
  failed --> imported: file observed
  failed_permanent --> unsent: approved again
  imported --> [*]: playable in Jellyfin
```

- **unsent** — approved but not yet delivered; the add POST starts from
  here, and from `uncertain` after a proven absence. One insert creates
  the row: `decideRequest` in `src/server/storage.ts` picks this state,
  or `blocked`.
- **blocked** — delivery was disabled or unconfigured when the row was
  created; not schedulable. The worker's disabled-delivery gate records
  a reason but leaves the state alone. `requeueBlocked` in
  `src/server/storage.ts` revives these rows when delivery is switched
  on.
- **submitting** — a worker holds the claim and the POST is in flight
  (`beginSubmission`).
- **uncertain** — the network answer was lost. Before any second POST the
  worker reconciles by exact identity (`reconcileUncertain` in
  `src/server/acquisition.ts`), so a retry can never duplicate an add.
  The item may already hold its file; reconciliation then records
  `imported` directly.
- **monitoring** — Whisparr has the title and watches for a release; the
  steady state, never a failure.
- **downloading** — a grab is in flight, with Whisparr's own progress
  facts.
- **imported** — terminal; the file is in the library and per-user
  playback resolves against Jellyfin.
- **failed** — the add POST failed with a non-permanent fault. The
  worker never posts the add again: `beginSubmission` in
  `src/server/storage.ts` takes `unsent` and `uncertain` only, so a due
  pass only observes a `failed` row. A later observation moves it to the
  state Whisparr reports (for example `imported` when the file is
  there), and a proven absence ends it `failed_permanent`.
- **failed_permanent** — terminal for the worker: an invalid reference, an
  identity mismatch, or a proven upstream absence (`recordAbsence`). No pass
  revisits it; approving the title again is the recovery and reschedules the
  row as `unsent`.

The diagram shows the main path. Re-observation moves any sent row
(`monitoring`, `downloading`, `failed`) to the state Whisparr reports,
and `recordAbsence` ends any of them as `failed_permanent`.

The user-facing badge folds these states through one precedence ladder in
`src/lib/status.ts` (`acquisitionPhase`, `statusOf`): available beats
processing beats paused beats the request decision.
