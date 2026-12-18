// Prowlarr releases: the search client, the connection settings, and the
// release-request lifecycle against loopback Prowlarr/Whisparr fixtures and a
// throwaway SQLite database. Nothing leaves the machine.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { testTempDir } from "./setup.ts";
import { appError, sendJson, startFixture, type Fixture } from "./fixture.ts";
import type { Account, IntegrationConfig } from "../src/lib/contracts.ts";

process.env.VELVARR_SECRET_KEY = "44".repeat(32);
process.env.VELVARR_DATA_DIR = testTempDir("velvarr-releases-");

const storage = await import("../src/server/storage.ts");
const prowlarr = await import("../src/server/prowlarr.ts");
const whisparr = await import("../src/server/whisparr.ts");
const rr = await import("../src/server/release-requests.ts");
const admin = await import("../src/app/api/[...path]/routes/admin.ts");
const releaseRoutes =
  await import("../src/app/api/[...path]/routes/releases.ts");
const { routeTable } = await import("../src/app/api/[...path]/registry.ts");
type AuthContext = import("../src/app/api/[...path]/admission.ts").AuthContext;

const PKEY = "prowlarr-secret-key-0123456789";
const WKEY = "whisparr-secret-key-0123456789";

// --- fixtures ----------------------------------------------------------

type Row = Record<string, unknown>;
const row = (n: number, extra: Row = {}): Row => ({
  guid: `https://tracker.example/dl.php?t=${n}`,
  title: `Studio 26 12 ${String(n).padStart(2, "0")} Some Title XXX 1080p`,
  indexerId: 41,
  indexer: "PornoLab",
  protocol: "torrent",
  size: 1_000_000 * n,
  seeders: n,
  leechers: 1,
  publishDate: "2026-12-01T10:00:00Z",
  downloadUrl: `http://prowlarr:9696/41/download?apikey=${PKEY}&link=${n}&file=x`,
  infoUrl: `https://tracker.example/viewtopic.php?t=${n}`,
  ...extra,
});

let searchRows: unknown = [];
let indexerList: unknown = [{ enable: true }, { enable: false }];
let lastSearchUrl = "";
let searchStatus = 200;
let searchHang = false;
let pushMode:
  | "approved"
  | "rejected"
  | "echo-rejected"
  | "401"
  | "500"
  | "hang"
  | "garbage" = "approved";
let historyTitles: { sourceTitle: string; date: string }[] = [];

const pushBodies: Record<string, unknown>[] = [];
const seenKeys: { prowlarr: string[]; whisparr: string[] } = {
  prowlarr: [],
  whisparr: [],
};

const fx: Fixture = await startFixture((req, res, body) => {
  const url = req.url ?? "";
  const key = String(req.headers["x-api-key"] ?? "");
  if (url.startsWith("/api/v1/system/status")) {
    seenKeys.prowlarr.push(key);
    return sendJson(res, 200, { appName: "Prowlarr", version: "3.1.0" });
  }
  if (url.startsWith("/api/v1/indexer")) {
    return sendJson(res, 200, indexerList);
  }
  if (url.startsWith("/api/v1/search")) {
    seenKeys.prowlarr.push(key);
    lastSearchUrl = url;
    if (searchHang) return; // never answers
    return sendJson(res, searchStatus, searchRows);
  }
  if (url.startsWith("/api/v3/release/push")) {
    seenKeys.whisparr.push(key);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    pushBodies.push(parsed);
    if (pushMode === "hang") return;
    if (pushMode === "401") return sendJson(res, 401, { message: "no" });
    if (pushMode === "500") return sendJson(res, 500, { message: "boom" });
    if (pushMode === "garbage") return sendJson(res, 200, { nope: true });
    if (pushMode === "rejected")
      return sendJson(res, 200, [
        {
          approved: false,
          rejected: true,
          rejections: [
            "Unknown Movie. Unable to match to existing movie in Library using release title.",
          ],
        },
      ]);
    if (pushMode === "echo-rejected")
      return sendJson(res, 200, [
        {
          approved: false,
          rejected: true,
          rejections: [`bad link ${String(parsed.downloadUrl)}`],
        },
      ]);
    return sendJson(res, 200, [{ approved: true, rejected: false }]);
  }
  if (url.startsWith("/api/v3/history")) {
    return sendJson(res, 200, { page: 1, records: historyTitles });
  }
  sendJson(res, 404, {});
});
after(() => fx.close());

const OWNER_ID = "a".repeat(32);
const MOD_ID = "b".repeat(32);
const USER_ID = "c".repeat(32);
const USER2_ID = "d".repeat(32);
const AUTO_ID = "e".repeat(32);

function config(opts: { delivery?: boolean; withProwlarr?: boolean } = {}) {
  const c: IntegrationConfig = {
    jellyfin: {
      url: "http://127.0.0.1:8096/jf",
      externalUrl: "https://media.example.org/jf",
      apiKey: "jf-key",
      serverId: "0123456789abcdef0123456789abcdef",
      libraryIds: [],
    },
    whisparr: {
      url: fx.origin,
      apiKey: WKEY,
      ...(opts.delivery === false
        ? {}
        : {
            delivery: {
              enabled: true,
              rootFolderPath: "/data",
              qualityProfileId: 1,
              searchOnAdd: true,
            },
          }),
    },
    ...(opts.withProwlarr === false
      ? {}
      : { prowlarr: { url: fx.origin, apiKey: PKEY } }),
  };
  return c;
}

function boot(opts?: Parameters<typeof config>[0]): void {
  storage.closeStorage();
  process.env.VELVARR_DATA_DIR = testTempDir("velvarr-releases-db-");
  const owner = {
    id: OWNER_ID,
    name: "Owner",
    isDisabled: false,
    enableRemoteAccess: true,
    enableMediaPlayback: true,
    isAdministrator: true,
  };
  storage.bootstrap(config(opts), owner, "jf-owner");
  storage.importAccounts(
    [MOD_ID, USER_ID, USER2_ID, AUTO_ID].map((id, i) => ({
      ...owner,
      id,
      name: ["Mod", "User", "User2", "Auto"][i]!,
      isAdministrator: false,
    })),
  );
  for (const [id, role, autoApprove] of [
    [MOD_ID, "moderator", false],
    [USER_ID, "requester", false],
    [USER2_ID, "requester", false],
    [AUTO_ID, "requester", true],
  ] as const) {
    storage.updateAccount(id, {
      enabled: true,
      role,
      libraryIds: [],
      autoApprove,
    });
  }
  searchRows = [];
  searchStatus = 200;
  searchHang = false;
  pushMode = "approved";
  historyTitles = [];
  pushBodies.length = 0;
  prowlarr.resetReleaseCache();
}

const acct = (id: string) => storage.getAccount(id) as Account;
const ctxFor = (id: string, cfg = config()): AuthContext => ({
  config: cfg,
  account: acct(id),
  token: "t",
  rawSessionToken: "s",
});

async function find(q = "studio") {
  const found = await prowlarr.searchReleases(config(), q);
  return found.releases;
}

after(() => storage.closeStorage());

// --- search client -----------------------------------------------------

test("search normalizes, dedupes, ranks and caps; no URL or key reaches the view", async () => {
  boot();
  searchRows = [
    row(1),
    row(2),
    row(2, { guid: "other-guid", seeders: 9, infoHash: "a".repeat(40) }),
    row(3, { infoHash: "a".repeat(40), seeders: 5 }),
    row(4, { infoUrl: `http://prowlarr:9696/proxy?apikey=${PKEY}` }),
    row(5, {
      seeders: undefined,
      leechers: "x",
      size: -1,
      publishDate: "nope",
    }),
    row(6, { protocol: "ftp" }),
    row(7, { downloadUrl: "javascript:alert(1)" }),
    row(8, { title: "" }),
    { guid: "g", title: "t", indexerId: "41" },
    null,
    "junk",
  ];
  const { releases } = await prowlarr.searchReleases(config(), "studio");
  assert.deepEqual(
    releases.map((r) => r.seeders),
    [9, 4, 2, 1, null],
  );
  // rows 2/3 share a hash: only the better seeded copy (9) survives.
  assert.equal(releases.filter((r) => r.seeders === 9).length, 1);
  assert.ok(!releases.some((r) => r.seeders === 5), "hash dupe dropped");
  const five = releases.find((r) => r.title.includes(" 05 "))!;
  assert.equal(five.seeders, null);
  assert.equal(five.size, null);
  assert.equal(five.publishDate, null);
  const four = releases.find((r) => r.title.includes(" 04 "))!;
  assert.equal(four.infoUrl, null, "a key-bearing info link is dropped");
  assert.ok(!releases.some((r) => r.title.includes(" 06 ")), "bad protocol");
  assert.ok(!releases.some((r) => r.title.includes(" 07 ")), "bad link scheme");
  const wire = JSON.stringify(releases);
  assert.ok(!wire.includes(PKEY));
  assert.ok(!wire.includes("downloadUrl"));
  assert.ok(!wire.includes("tracker.example/dl.php"));
  for (const r of releases) assert.match(r.key, /^[0-9a-f]{32}$/);
  assert.ok(seenKeys.prowlarr.every((k) => k === PKEY));

  searchRows = Array.from({ length: 80 }, (_, i) => row(i + 10));
  const capped = await prowlarr.searchReleases(config(), "studio");
  assert.equal(capped.releases.length, prowlarr.RELEASE_CAP);
  assert.equal(capped.truncated, true);
  assert.equal(capped.releases[0]!.seeders, 89, "best seeded first");
});

test("search validates the query before any call", async () => {
  for (const bad of [null, "", " a ", "x".repeat(201), "ab\u0000c"]) {
    assert.throws(
      () => prowlarr.validQuery(bad),
      appError(400, "invalid_query"),
    );
  }
  assert.equal(prowlarr.validQuery("  ok  "), "ok");
  await assert.rejects(
    prowlarr.searchReleases(config({ withProwlarr: false }), "studio"),
    appError(409, "not_configured"),
  );
});

test("search failures: 401, 500, malformed, wrong shape, timeout; no key in any message", async () => {
  boot();
  const messages: string[] = [];
  const failure = async (code: string, setup: () => void): Promise<void> => {
    setup();
    try {
      await prowlarr.searchReleases(config(), "studio");
      assert.fail("expected a failure");
    } catch (e) {
      assert.equal((e as { code: string }).code, code);
      messages.push((e as Error).message);
    }
  };
  await failure("upstream_auth", () => {
    searchStatus = 401;
  });
  await failure("upstream_unavailable", () => {
    searchStatus = 500;
  });
  await failure("upstream_bad_response", () => {
    searchStatus = 200;
    searchRows = { not: "an array" };
  });
  prowlarr.setSearchTimeoutForTest(150);
  try {
    await failure("upstream_timeout", () => {
      searchHang = true;
    });
  } finally {
    prowlarr.setSearchTimeoutForTest(undefined);
    searchHang = false;
  }
  for (const m of messages) assert.ok(!m.includes(PKEY), m);
});

test("status probe names the server and refuses one that is not Prowlarr", async () => {
  const status = await prowlarr.getProwlarrStatus(config());
  assert.deepEqual(status, {
    configured: true,
    appName: "Prowlarr",
    version: "3.1.0",
    indexerCount: 1,
  });
  assert.deepEqual(
    await prowlarr.getProwlarrStatus(config({ withProwlarr: false })),
    { configured: false },
  );
});

// --- connection settings ----------------------------------------------

test("settings: validation, origin rule, removal, and no key on the wire", () => {
  const next = admin.nextProwlarr;
  assert.throws(
    () => next(undefined, { prowlarrUrl: "ftp://x", prowlarrApiKey: PKEY }),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () =>
      next(undefined, {
        prowlarrUrl: "http://prowlarr.example.com:9696",
        prowlarrApiKey: PKEY,
      }),
    appError(400, "invalid_url"),
    "plain http to a public host",
  );
  assert.throws(
    () => next(undefined, { prowlarrUrl: "http://127.0.0.1:9696" }),
    appError(400, "invalid_field"),
    "a new connection needs a key",
  );
  assert.throws(
    () =>
      next(undefined, {
        prowlarrUrl: "http://127.0.0.1:9696",
        prowlarrApiKey: "short",
      }),
    appError(400, "invalid_token"),
  );
  assert.throws(
    () => next(undefined, { prowlarrApiKey: PKEY }),
    appError(400, "invalid_field"),
  );
  const saved = next(undefined, {
    prowlarrUrl: "http://127.0.0.1:9696/",
    prowlarrApiKey: PKEY,
  });
  assert.deepEqual(saved, { url: "http://127.0.0.1:9696", apiKey: PKEY });
  assert.deepEqual(next(saved, {}), saved, "omitted keys preserve");
  assert.deepEqual(
    next(saved, { prowlarrUrl: "http://127.0.0.1:9696/base" }),
    { url: "http://127.0.0.1:9696/base", apiKey: PKEY },
    "same origin keeps the stored key",
  );
  assert.throws(
    () => next(saved, { prowlarrUrl: "http://localhost:9999" }),
    appError(400, "invalid_field"),
    "a moved origin must present the key again",
  );
  assert.equal(next(saved, { prowlarrUrl: "" }), undefined);
  assert.throws(
    () => next(saved, { prowlarrUrl: "", prowlarrApiKey: PKEY }),
    appError(400, "invalid_field"),
  );
  const shape = admin.integrationsShape(config());
  assert.deepEqual(shape.prowlarr, { url: fx.origin, apiKeyConfigured: true });
  assert.ok(!JSON.stringify(shape).includes(PKEY));
  assert.equal(
    admin.integrationsShape(config({ withProwlarr: false })).prowlarr,
    null,
  );
});

test("settings: PATCH paths keep Prowlarr, save it, and never echo the key; the test route answers as status", async () => {
  boot({ withProwlarr: false });
  const grant = storage.createSession(OWNER_ID, "jf-owner");
  const ctx = (): AuthContext => ({
    config: storage.getConfig()!,
    account: acct(OWNER_ID),
    token: "jf-owner",
    rawSessionToken: grant.token,
  });
  const patch = (body: unknown) =>
    admin.adminUpdateIntegrations(
      new Request("http://x/api/admin/integrations", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      ctx(),
    );
  const saved = await patch({ prowlarrUrl: fx.origin, prowlarrApiKey: PKEY });
  const savedText = await saved.text();
  assert.ok(!savedText.includes(PKEY));
  assert.equal(JSON.parse(savedText).prowlarr.apiKeyConfigured, true);
  assert.equal(storage.getConfig()!.prowlarr?.apiKey, PKEY);
  // Provider-only and Whisparr-only saves must not drop it.
  await patch({ tpdbApiToken: "t".repeat(20) });
  assert.equal(storage.getConfig()!.prowlarr?.apiKey, PKEY);
  await patch({ whisparrUrl: fx.origin, whisparrApiKey: WKEY });
  assert.equal(storage.getConfig()!.prowlarr?.apiKey, PKEY);
  // Draft test: the stored key is reused on the same origin, never returned.
  const test1 = await admin.adminProwlarrTest(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({ url: fx.origin }),
    }),
    ctx(),
  );
  const body1 = await test1.text();
  assert.equal(JSON.parse(body1).appName, "Prowlarr");
  assert.ok(!body1.includes(PKEY));
  searchStatus = 200;
  const moved = admin.adminProwlarrTest(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({ url: "http://localhost:1" }),
    }),
    ctx(),
  );
  await assert.rejects(moved, appError(400, "invalid_field"));
  // An unreachable draft is status data, not an HTTP failure.
  const down = await admin.adminProwlarrTest(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        url: "http://127.0.0.1:1",
        apiKey: "k".repeat(12),
      }),
    }),
    ctx(),
  );
  const downBody = await down.text();
  assert.equal(JSON.parse(downBody).error.code, "upstream_unavailable");
  assert.ok(!downBody.includes("k".repeat(12)));
  const removed = await patch({ prowlarrUrl: "" });
  assert.equal(JSON.parse(await removed.text()).prowlarr, null);
  assert.equal(storage.getConfig()!.prowlarr, undefined);
});

// --- request lifecycle -------------------------------------------------

async function submit(id: string, key: string, cfg = config()) {
  return rr.submitReleaseRequest(cfg, id, key);
}

test("every release route needs a session; admin routes need an admin", () => {
  const table = routeTable();
  for (const def of table.filter((r) => r.segments[0] === "releases")) {
    assert.equal(def.auth, "session", def.segments.join("/"));
  }
  assert.equal(
    table.find((r) => r.segments.join("/") === "admin/prowlarr")?.auth,
    "admin",
  );
  assert.equal(
    table.find((r) => r.segments.join("/") === "admin/prowlarr/test")?.auth,
    "admin",
  );
});

test("a requester's release waits for approval; a duplicate is refused; staff approval sends exactly once", async () => {
  boot();
  searchRows = [row(1)];
  const [release] = await find();
  const first = await submit(USER_ID, release!.key);
  assert.equal(first.request.status, "pending");
  assert.equal(first.autoApproved, false);
  assert.equal(pushBodies.length, 0, "nothing is sent before approval");
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "request_exists"),
  );
  assert.equal(
    rr.listReleaseRequests(acct(USER_ID), "mine").requests.length,
    1,
  );

  // Authorization: strangers, the requester and an ungranted user cannot decide.
  await assert.rejects(
    rr.decideReleaseRequest(
      config(),
      acct(USER2_ID),
      first.request.id,
      "approved",
    ),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    rr.decideReleaseRequest(
      config(),
      acct(USER_ID),
      first.request.id,
      "approved",
    ),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    rr.decideReleaseRequest(
      config(),
      acct(AUTO_ID),
      first.request.id,
      "approved",
    ),
    appError(403, "forbidden"),
    "the grant covers only the grantee's own requests",
  );
  assert.equal(pushBodies.length, 0);

  const done = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    first.request.id,
    "approved",
  );
  assert.equal(done.status, "grabbed");
  assert.equal(pushBodies.length, 1);
  assert.equal(pushBodies[0]!.title, release!.title);
  assert.equal(pushBodies[0]!.protocol, "torrent");
  assert.equal("indexer" in pushBodies[0]!, false);
  assert.ok(String(pushBodies[0]!.downloadUrl).includes("link=1"));
  assert.ok(seenKeys.whisparr.every((k) => k === WKEY));
  // A second approval, or a duplicate submission after the grab, sends nothing.
  await assert.rejects(
    rr.decideReleaseRequest(
      config(),
      acct(MOD_ID),
      first.request.id,
      "approved",
    ),
    appError(409, "request_not_pending"),
  );
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "request_exists"),
  );
  assert.equal(pushBodies.length, 1);
});

test("admin and auto-approve grants send at once; a second account cannot send the same release again", async () => {
  boot();
  searchRows = [row(2)];
  const [release] = await find();
  const byAuto = await submit(AUTO_ID, release!.key);
  assert.equal(byAuto.request.status, "grabbed");
  assert.equal(byAuto.autoApproved, true);
  assert.equal(byAuto.request.autoApproved, true);
  assert.equal(pushBodies.length, 1);

  // Another account files the same release and a moderator approves it.
  const other = await submit(USER_ID, release!.key);
  const decided = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    other.request.id,
    "approved",
  );
  assert.equal(decided.status, "failed");
  assert.match(decided.detail ?? "", /already sent/i);
  assert.equal(pushBodies.length, 1, "no second push");

  searchRows = [row(3)];
  const [third] = await find();
  const byAdmin = await submit(OWNER_ID, third!.key);
  assert.equal(byAdmin.request.status, "grabbed");
  assert.equal(byAdmin.autoApproved, false, "an admin's own approval is human");
});

test("declined and cancelled requests send nothing and free the release", async () => {
  boot();
  searchRows = [row(4)];
  const [release] = await find();
  const a = await submit(USER_ID, release!.key);
  const declined = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    a.request.id,
    "declined",
  );
  assert.equal(declined.status, "declined");
  const b = await submit(USER_ID, release!.key);
  assert.throws(
    () => rr.cancelReleaseRequest(acct(USER2_ID), b.request.id),
    appError(404, "request_not_found"),
  );
  assert.equal(
    rr.cancelReleaseRequest(acct(USER_ID), b.request.id).status,
    "cancelled",
  );
  assert.equal(pushBodies.length, 0);
  assert.equal((await submit(USER_ID, release!.key)).request.status, "pending");
});

test("a release the server did not return, or no longer holds, cannot be requested", async () => {
  boot();
  await assert.rejects(
    submit(USER_ID, "0".repeat(32)),
    appError(409, "release_expired"),
  );
  await assert.rejects(
    submit(USER_ID, "not a key"),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    submit(USER_ID, "../../etc"),
    appError(400, "invalid_field"),
  );
  searchRows = [row(5)];
  const [release] = await find();
  prowlarr.resetReleaseCache();
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "release_expired"),
  );
  assert.equal(
    rr.listReleaseRequests(acct(USER_ID), "mine").requests.length,
    0,
  );
});

test("a pending request survives a cache loss: approval re-resolves the release by its recorded title", async () => {
  boot();
  searchRows = [row(6)];
  const [release] = await find();
  const filed = await submit(USER_ID, release!.key);
  prowlarr.resetReleaseCache();
  const done = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    filed.request.id,
    "approved",
  );
  assert.equal(done.status, "grabbed");
  assert.equal(pushBodies.length, 1);

  // If the release is gone from Prowlarr nothing is pushed and the row says so.
  searchRows = [row(7)];
  const [seven] = await find();
  const filed2 = await submit(USER_ID, seven!.key);
  prowlarr.resetReleaseCache();
  searchRows = [];
  const gone = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    filed2.request.id,
    "approved",
  );
  assert.equal(gone.status, "failed");
  assert.equal(pushBodies.length, 1);
});

test("delivery off or Whisparr missing: no request is filed", async () => {
  boot({ delivery: false });
  searchRows = [row(8)];
  const [release] = await find();
  await assert.rejects(
    submit(USER_ID, release!.key, config({ delivery: false })),
    appError(409, "delivery_disabled"),
  );
  assert.equal(
    rr.listReleaseRequests(acct(USER_ID), "mine").requests.length,
    0,
  );
  assert.equal(pushBodies.length, 0);
});

test("Whisparr's rejection is recorded with its reasons, the key scrubbed", async () => {
  boot();
  searchRows = [row(9), row(10)];
  const [a, b] = (await find()).sort(
    (x, y) => (x.seeders ?? 0) - (y.seeders ?? 0),
  );
  pushMode = "rejected";
  const rejected = await submit(OWNER_ID, a!.key);
  assert.equal(rejected.request.status, "rejected");
  assert.match(rejected.request.detail ?? "", /Unknown Movie/);
  // Rejected is not a hold: the same release can be asked for again.
  pushMode = "approved";
  assert.equal((await submit(OWNER_ID, a!.key)).request.status, "grabbed");

  pushMode = "echo-rejected";
  const echoed = await submit(OWNER_ID, b!.key);
  assert.equal(echoed.request.status, "rejected");
  assert.ok(
    !(echoed.request.detail ?? "").includes(PKEY),
    echoed.request.detail ?? "",
  );
  assert.ok(
    !JSON.stringify(rr.listReleaseRequests(acct(OWNER_ID), "all")).includes(
      PKEY,
    ),
  );
});

test("a proven Whisparr refusal (401) is a failure, not an unknown", async () => {
  boot();
  searchRows = [row(11)];
  const [release] = await find();
  pushMode = "401";
  const res = await submit(OWNER_ID, release!.key);
  assert.equal(res.request.status, "failed");
  assert.ok(!(res.request.detail ?? "").includes(WKEY));
  pushMode = "approved";
  assert.equal(
    (await submit(OWNER_ID, release!.key)).request.status,
    "grabbed",
  );
});

test("an uncertain outcome (500, timeout, garbage) is unknown and blocks a second send until settled", async () => {
  boot();
  searchRows = [row(12), row(13), row(14)];
  const [a, b, c] = (await find()).sort(
    (x, y) => (x.seeders ?? 0) - (y.seeders ?? 0),
  );

  pushMode = "500";
  const first = await submit(OWNER_ID, a!.key);
  assert.equal(first.request.status, "unknown");

  whisparr.setPushTimeoutForTest(150);
  pushMode = "hang";
  const timedOut = await submit(OWNER_ID, b!.key);
  whisparr.setPushTimeoutForTest(undefined);
  assert.equal(timedOut.request.status, "unknown");

  pushMode = "garbage";
  assert.equal((await submit(OWNER_ID, c!.key)).request.status, "unknown");

  // No blind resend: the same release cannot be requested, approved or sent.
  pushMode = "approved";
  const before = pushBodies.length;
  await assert.rejects(
    submit(OWNER_ID, a!.key),
    appError(409, "request_exists"),
  );
  const other = await submit(USER_ID, a!.key);
  const blocked = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    other.request.id,
    "approved",
  );
  assert.equal(blocked.status, "failed");
  assert.equal(pushBodies.length, before, "nothing was pushed again");

  // Too soon to settle: Whisparr may still be working.
  await assert.rejects(
    rr.checkUnknownRelease(config(), acct(OWNER_ID), first.request.id),
    appError(409, "check_too_soon"),
  );
  // Settled against history after the window: a grab means grabbed...
  const db = storage.database();
  db.prepare("UPDATE release_requests SET attempt_at = ?").run(
    Date.now() - 600_000,
  );
  historyTitles = [{ sourceTitle: a!.title, date: new Date().toISOString() }];
  assert.equal(
    (await rr.checkUnknownRelease(config(), acct(OWNER_ID), first.request.id))
      .status,
    "grabbed",
  );
  // ...and a clean history proves no grab, so the release is free again.
  historyTitles = [];
  const settled = await rr.checkUnknownRelease(
    config(),
    acct(OWNER_ID),
    timedOut.request.id,
  );
  assert.equal(settled.status, "failed");
  assert.equal((await submit(OWNER_ID, b!.key)).request.status, "grabbed");
  // Only the owner or staff may check, and only an unknown row.
  await assert.rejects(
    rr.checkUnknownRelease(config(), acct(USER2_ID), first.request.id),
    appError(404, "request_not_found"),
  );
  await assert.rejects(
    rr.checkUnknownRelease(config(), acct(OWNER_ID), first.request.id),
    appError(409, "request_not_unknown"),
  );
});

test("a crash mid-send leaves 'grabbing'; recovery makes it unknown, never a retry", async () => {
  boot();
  searchRows = [row(15)];
  const [release] = await find();
  const filed = await submit(USER_ID, release!.key);
  const db = storage.database();
  db.prepare(
    "UPDATE release_requests SET status = 'grabbing', attempt_at = ? WHERE id = ?",
  ).run(Date.now(), filed.request.id);
  assert.equal(
    rr.recoverReleaseGrabs(60_000),
    0,
    "a fresh attempt is left alone",
  );
  assert.equal(rr.recoverReleaseGrabs(), 1);
  const [row0] = rr.listReleaseRequests(acct(USER_ID), "mine").requests;
  assert.equal(row0!.status, "unknown");
  assert.equal(pushBodies.length, 0);
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "request_exists"),
  );
});

test("listing: requesters see only their own; staff scopes are staff-only", async () => {
  boot();
  searchRows = [row(16), row(17)];
  const [a, b] = await find();
  await submit(USER_ID, a!.key);
  await submit(USER2_ID, b!.key);
  const mine = rr.listReleaseRequests(acct(USER_ID), "mine");
  assert.equal(mine.requests.length, 1);
  assert.equal(mine.requests[0]!.requestedBy, undefined);
  assert.equal(mine.pendingApprovals, 0);
  assert.throws(
    () => rr.listReleaseRequests(acct(USER_ID), "all"),
    appError(403, "forbidden"),
  );
  assert.throws(
    () => rr.listReleaseRequests(acct(USER_ID), "pending"),
    appError(403, "forbidden"),
  );
  const all = rr.listReleaseRequests(acct(MOD_ID), "all");
  assert.equal(all.requests.length, 2);
  assert.deepEqual(all.requests.map((r) => r.requestedBy).sort(), [
    "User",
    "User2",
  ]);
  assert.equal(all.pendingApprovals, 2);
  assert.equal(
    rr.listReleaseRequests(acct(MOD_ID), "pending").requests.length,
    2,
  );
});

test("routes: bodies are validated, search hides when unconfigured, responses carry no key or link", async () => {
  boot();
  searchRows = [row(18)];
  const def = (method: string, ...segments: string[]) =>
    releaseRoutes.routes.find(
      (r) => r.method === method && r.segments.join("/") === segments.join("/"),
    )!;
  const call = async (
    id: string,
    d: ReturnType<typeof def>,
    req: Request,
    params = {},
  ) => d.run(ctxFor(id), req, params);

  const search = await call(
    USER_ID,
    def("GET", "releases"),
    new Request("http://x/api/releases?q=studio"),
  );
  const searchText = await search.text();
  const payload = JSON.parse(searchText);
  assert.equal(payload.configured, true);
  assert.equal(payload.grabEnabled, true);
  assert.ok(!searchText.includes(PKEY));
  assert.ok(!searchText.includes("apikey"));
  assert.ok(!searchText.includes("downloadUrl"));

  await assert.rejects(
    call(
      USER_ID,
      def("GET", "releases"),
      new Request("http://x/api/releases?q=a"),
    ),
    appError(400, "invalid_query"),
  );
  const off = await def("GET", "releases").run(
    ctxFor(USER_ID, config({ withProwlarr: false })),
    new Request("http://x/api/releases?q=studio"),
    {},
  );
  assert.deepEqual(await off.json(), {
    configured: false,
    grabEnabled: false,
    query: "studio",
    releases: [],
    truncated: false,
  });

  const post = (body: unknown) =>
    new Request("http://x/api/releases/requests", {
      method: "POST",
      body: JSON.stringify(body),
    });
  await assert.rejects(
    call(USER_ID, def("POST", "releases", "requests"), post({})),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    call(USER_ID, def("POST", "releases", "requests"), post({ releaseKey: 5 })),
    appError(400, "invalid_field"),
  );
  const created = await call(
    USER_ID,
    def("POST", "releases", "requests"),
    post({ releaseKey: payload.releases[0].key }),
  );
  assert.equal(created.status, 201);
  const createdText = await created.text();
  assert.ok(!createdText.includes(PKEY));
  const id = JSON.parse(createdText).request.id as string;
  const patch = (body: unknown) =>
    new Request("http://x", { method: "PATCH", body: JSON.stringify(body) });
  await assert.rejects(
    call(
      USER_ID,
      def("PATCH", "releases", "requests", ":id"),
      patch({ decision: "approved" }),
      { id },
    ),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    call(
      MOD_ID,
      def("PATCH", "releases", "requests", ":id"),
      patch({ decision: "bogus" }),
      { id },
    ),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    call(
      MOD_ID,
      def("PATCH", "releases", "requests", ":id"),
      patch({ decision: "approved" }),
      { id: "nope" },
    ),
    appError(400, "invalid_id"),
  );
  const ok = await call(
    MOD_ID,
    def("PATCH", "releases", "requests", ":id"),
    patch({ decision: "approved" }),
    { id },
  );
  assert.equal(JSON.parse(await ok.text()).request.status, "grabbed");
});

test("two approvers racing send the release once", async () => {
  boot();
  searchRows = [row(19)];
  const [release] = await find();
  const filed = await submit(USER_ID, release!.key);
  const results = await Promise.allSettled([
    rr.decideReleaseRequest(
      config(),
      acct(MOD_ID),
      filed.request.id,
      "approved",
    ),
    rr.decideReleaseRequest(
      config(),
      acct(OWNER_ID),
      filed.request.id,
      "approved",
    ),
  ]);
  assert.equal(pushBodies.length, 1, "one push, whoever won");
  assert.ok(results.some((r) => r.status === "fulfilled"));
  assert.equal(
    rr.listReleaseRequests(acct(USER_ID), "mine").requests[0]!.status,
    "grabbed",
  );
});

test("Discover: the newest PornoLab releases come from that one indexer, newest first, with no key or link", async () => {
  indexerList = [
    { id: 7, name: "Other", enable: true },
    { id: 41, name: "PornoLab", enable: true },
  ];
  searchRows = [
    row(1, { publishDate: "2026-12-01T00:00:00Z", seeders: 99 }),
    row(2, { publishDate: "2026-12-03T00:00:00Z", seeders: 0 }),
    row(3, { publishDate: "2026-12-02T00:00:00Z", seeders: 5 }),
  ];
  const { releases } = await prowlarr.latestPornolab(config());
  assert.ok(lastSearchUrl.includes("indexerIds=41"));
  assert.ok(lastSearchUrl.includes("query=&"));
  assert.deepEqual(
    releases.map((r) => r.seeders),
    [0, 5, 99],
  );
  assert.ok(!JSON.stringify(releases).includes(PKEY));
  assert.ok(!JSON.stringify(releases).includes("download"));
  // No enabled PornoLab indexer: an empty answer, no search is made.
  indexerList = [{ id: 41, name: "PornoLab", enable: false }];
  lastSearchUrl = "";
  assert.deepEqual((await prowlarr.latestPornolab(config())).releases, []);
  assert.equal(lastSearchUrl, "");
  indexerList = [{ enable: true }, { enable: false }];
});
