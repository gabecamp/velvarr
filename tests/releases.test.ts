// Prowlarr releases: the search client, the Prowlarr and Transmission
// connection settings, the Transmission client, and the release-request
// lifecycle against loopback Prowlarr/Transmission fixtures and a throwaway
// SQLite database. Nothing leaves the machine.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { testTempDir } from "./setup.ts";
import { appError, sendJson, startFixture, type Fixture } from "./fixture.ts";
import type { Account, IntegrationConfig } from "../src/lib/contracts.ts";

process.env.VELVARR_SECRET_KEY = "44".repeat(32);
process.env.VELVARR_DATA_DIR = testTempDir("velvarr-releases-");

const storage = await import("../src/server/storage.ts");
const prowlarr = await import("../src/server/prowlarr.ts");
const tm = await import("../src/server/transmission.ts");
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
let dlMode:
  | "torrent"
  | "html"
  | "404"
  | "big"
  | "big-chunked"
  | "redirect-http"
  | "redirect-magnet"
  | "bad-bencode" = "torrent";
let whisparrHits = 0;
const dlUrls: string[] = [];

/** A tiny but well-formed .torrent: the info dictionary is what hashes. */
const infoOf = (n: number) =>
  `d6:lengthi${n}e4:name3:abc12:piece lengthi16384e6:pieces20:${"a".repeat(20)}e`;
const torrent = (n: number) =>
  Buffer.from(`d8:announce3:x:y4:info${infoOf(n)}e`);
const hashOf = (n: number) =>
  createHash("sha1").update(infoOf(n)).digest("hex");

const seenKeys: { prowlarr: string[] } = { prowlarr: [] };

const fx: Fixture = await startFixture((req, res) => {
  const url = req.url ?? "";
  const key = String(req.headers["x-api-key"] ?? "");
  if (url.startsWith("/api/v3/")) {
    whisparrHits++;
    return sendJson(res, 200, []);
  }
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
  if (url.startsWith("/41/download")) {
    dlUrls.push(url);
    const n = Number(/link=(\d+)/.exec(url)?.[1]);
    switch (dlMode) {
      case "html":
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<html>login</html>");
      case "404":
        res.writeHead(404);
        return res.end();
      case "big":
        res.writeHead(200, { "content-length": String(6 * 1024 * 1024) });
        return res.end(Buffer.alloc(6 * 1024 * 1024, 0x64));
      case "big-chunked":
        res.writeHead(200);
        return res.end(Buffer.alloc(6 * 1024 * 1024, 0x64));
      case "redirect-http":
        res.writeHead(302, { location: "http://169.254.169.254/x" });
        return res.end();
      case "redirect-magnet":
        res.writeHead(302, {
          location: `magnet:?xt=urn:btih:${"cd".repeat(20)}`,
        });
        return res.end();
      case "bad-bencode":
        res.writeHead(200);
        return res.end("d4:infod6:lengthi1e");
      default:
        res.writeHead(200, { "content-type": "application/x-bittorrent" });
        return res.end(torrent(n));
    }
  }
  sendJson(res, 404, {});
});
after(() => fx.close());

// --- Transmission fixture ----------------------------------------------

const TPASS = "transmission-secret-pass-123";
const DOWNLOAD_DIR = "/data/Pron/PornoLab";
let sessionId = "sess-1";
let handshakes = 0;
let txMode: "ok" | "refuse" | "401" | "500" | "hang" | "garbage" | "ok-lost" =
  "ok";
let getMode: "ok" | "error" | "500" = "ok";
const held = new Set<string>();
const addBodies: Record<string, unknown>[] = [];

const tx: Fixture = await startFixture((req, res, body) => {
  const want = `Basic ${Buffer.from(`tuser:${TPASS}`).toString("base64")}`;
  if (req.headers.authorization !== want || txMode === "401") {
    return sendJson(res, 401, {});
  }
  if (req.headers["x-transmission-session-id"] !== sessionId) {
    handshakes++;
    res.writeHead(409, { "x-transmission-session-id": sessionId });
    return res.end();
  }
  if (txMode === "500") return sendJson(res, 500, {});
  const call = JSON.parse(body) as { method: string; arguments: Row };
  if (call.method === "session-get") {
    if (txMode === "garbage") return sendJson(res, 200, { nope: true });
    return sendJson(res, 200, {
      result: "success",
      arguments: { version: "4.0.6 (test)" },
    });
  }
  if (call.method === "torrent-add") {
    addBodies.push(call.arguments);
    if (txMode === "hang") return;
    if (txMode === "garbage") return sendJson(res, 200, { nope: true });
    if (txMode === "refuse")
      return sendJson(res, 200, {
        result: "invalid or corrupt torrent file",
        arguments: {},
      });
    const a = call.arguments;
    const hash =
      typeof a.metainfo === "string"
        ? (tm.torrentInfoHash(Buffer.from(a.metainfo, "base64")) ?? "")
        : (tm.magnetInfoHash(String(a.filename)) ?? "");
    const dupe = held.has(hash);
    held.add(hash);
    if (txMode === "ok-lost") return; // processed, answer never sent
    return sendJson(res, 200, {
      result: "success",
      arguments: {
        [dupe ? "torrent-duplicate" : "torrent-added"]: { hashString: hash },
      },
    });
  }
  if (call.method === "torrent-get") {
    if (getMode === "500") return sendJson(res, 500, {});
    const ids = (call.arguments.ids as string[]) ?? [];
    return sendJson(res, 200, {
      result: "success",
      arguments: {
        torrents: ids
          .filter((h) => held.has(h))
          .map((h) => ({
            hashString: h,
            percentDone: 0.5,
            status: 4,
            error: getMode === "error" ? 2 : 0,
            errorString: getMode === "error" ? "Tracker said no" : "",
          })),
      },
    });
  }
  sendJson(res, 400, { result: "no such method" });
});
after(() => tx.close());

const OWNER_ID = "a".repeat(32);
const MOD_ID = "b".repeat(32);
const USER_ID = "c".repeat(32);
const USER2_ID = "d".repeat(32);
const AUTO_ID = "e".repeat(32);

function config(opts: { transmission?: boolean; withProwlarr?: boolean } = {}) {
  const c: IntegrationConfig = {
    jellyfin: {
      url: "http://127.0.0.1:8096/jf",
      externalUrl: "https://media.example.org/jf",
      apiKey: "jf-key",
      serverId: "0123456789abcdef0123456789abcdef",
      libraryIds: [],
    },
    whisparr: { url: fx.origin, apiKey: WKEY },
    ...(opts.transmission === false
      ? {}
      : {
          transmission: {
            url: tx.origin,
            username: "tuser",
            password: TPASS,
            downloadDir: DOWNLOAD_DIR,
          },
        }),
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
  txMode = "ok";
  getMode = "ok";
  dlMode = "torrent";
  sessionId = "sess-1";
  held.clear();
  addBodies.length = 0;
  dlUrls.length = 0;
  whisparrHits = 0;
  tm.setTransmissionTimeoutForTest(undefined);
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

const list = (id: string, scope: "mine" | "all" | "pending" = "mine") =>
  rr.listReleaseRequests(config(), acct(id), scope);

/** The last torrent-add the fixture saw, decoded. */
function lastAdd(): { bytes?: Buffer; filename?: string; args: Row } {
  const args = addBodies[addBodies.length - 1]!;
  return {
    args,
    ...(typeof args.metainfo === "string"
      ? { bytes: Buffer.from(args.metainfo, "base64") }
      : {}),
    ...(typeof args.filename === "string" ? { filename: args.filename } : {}),
  };
}

test("every release route needs a session; admin routes need an admin", () => {
  const table = routeTable();
  for (const def of table.filter((r) => r.segments[0] === "releases")) {
    assert.equal(def.auth, "session", def.segments.join("/"));
  }
  for (const path of [
    "admin/prowlarr",
    "admin/prowlarr/test",
    "admin/transmission",
    "admin/transmission/test",
  ]) {
    assert.equal(
      table.find((r) => r.segments.join("/") === path)?.auth,
      "admin",
      path,
    );
  }
});

test("a requester's release waits for approval; a duplicate is refused; staff approval sends exactly once", async () => {
  boot();
  searchRows = [row(1)];
  const [release] = await find();
  const first = await submit(USER_ID, release!.key);
  assert.equal(first.request.status, "pending");
  assert.equal(first.autoApproved, false);
  assert.equal(addBodies.length, 0, "nothing is sent before approval");
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "request_exists"),
  );
  assert.equal((await list(USER_ID)).requests.length, 1);

  // Authorization: strangers, the requester and an ungranted user cannot decide.
  for (const who of [USER2_ID, USER_ID, AUTO_ID]) {
    await assert.rejects(
      rr.decideReleaseRequest(
        config(),
        acct(who),
        first.request.id,
        "approved",
      ),
      appError(403, "forbidden"),
    );
  }
  assert.equal(addBodies.length, 0);

  const done = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    first.request.id,
    "approved",
  );
  assert.equal(done.status, "grabbed");
  assert.equal(addBodies.length, 1);
  const add = lastAdd();
  assert.deepEqual(add.bytes, torrent(1), "the fetched .torrent is added");
  assert.equal(add.filename, undefined);
  assert.equal(add.args["download-dir"], DOWNLOAD_DIR);
  assert.equal(add.args.paused, false);
  assert.equal("labels" in add.args, false);
  assert.ok(
    dlUrls.every((u) => u.includes(`apikey=${PKEY}`)),
    "Velvarr fetched the torrent with the key",
  );
  assert.ok(!JSON.stringify(addBodies).includes(PKEY));
  assert.equal(whisparrHits, 0, "Whisparr is never involved");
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
  assert.equal(addBodies.length, 1);
});

test("admin and auto-approve grants send at once; a second account cannot send the same release again", async () => {
  boot();
  searchRows = [row(2)];
  const [release] = await find();
  const byAuto = await submit(AUTO_ID, release!.key);
  assert.equal(byAuto.request.status, "grabbed");
  assert.equal(byAuto.autoApproved, true);
  assert.equal(byAuto.request.autoApproved, true);
  assert.equal(addBodies.length, 1);

  const other = await submit(USER_ID, release!.key);
  const decided = await rr.decideReleaseRequest(
    config(),
    acct(MOD_ID),
    other.request.id,
    "approved",
  );
  assert.equal(decided.status, "failed");
  assert.match(decided.detail ?? "", /already sent/i);
  assert.equal(addBodies.length, 1, "no second add");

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
  assert.equal(addBodies.length, 0);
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
  assert.equal((await list(USER_ID)).requests.length, 0);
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
  assert.equal(addBodies.length, 1);

  // If the release is gone from Prowlarr nothing is sent and the row says so.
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
  assert.equal(addBodies.length, 1);
});

test("Transmission not configured: no request is filed and Grab is off", async () => {
  boot({ transmission: false });
  searchRows = [row(8)];
  const [release] = await find();
  await assert.rejects(
    submit(USER_ID, release!.key, config({ transmission: false })),
    appError(409, "delivery_disabled"),
  );
  assert.equal((await list(USER_ID)).requests.length, 0);
  assert.equal(addBodies.length, 0);
  assert.equal(
    tm.transmissionConfigured(config({ transmission: false })),
    false,
  );
  assert.equal(tm.transmissionConfigured(config()), true);
});

test("the .torrent fetch is bounded and checked: html, 404, oversize and a bad redirect fail without touching Transmission", async () => {
  boot();
  const details: string[] = [];
  for (const [n, mode] of [
    [20, "html"],
    [21, "404"],
    [22, "big"],
    [23, "big-chunked"],
    [24, "redirect-http"],
    [25, "bad-bencode"],
  ] as const) {
    searchRows = [row(n)];
    const [release] = await find();
    dlMode = mode;
    const res = await submit(OWNER_ID, release!.key);
    assert.equal(res.request.status, "failed", mode);
    details.push(res.request.detail ?? "");
  }
  assert.equal(addBodies.length, 0);
  assert.match(details[0]!, /valid torrent/);
  assert.match(details[2]!, /too large/);
  assert.match(details[3]!, /too large/);
  for (const d of details) {
    assert.ok(!d.includes(PKEY) && !d.includes("apikey"), d);
  }
  // A failed fetch is not a hold: the release can be requested again.
  dlMode = "torrent";
  searchRows = [row(20)];
  const [again] = await find();
  assert.equal((await submit(OWNER_ID, again!.key)).request.status, "grabbed");
});

test("a redirect to a magnet link, or a release with only a magnet, goes to Transmission by filename", async () => {
  boot();
  const hash = "ab".repeat(20);
  searchRows = [row(30)];
  let [release] = await find();
  dlMode = "redirect-magnet";
  assert.equal(
    (await submit(OWNER_ID, release!.key)).request.status,
    "grabbed",
  );
  assert.match(lastAdd().filename ?? "", /^magnet:\?xt=urn:btih:/);
  assert.equal(lastAdd().bytes, undefined);

  // The torrent file cannot be had but the release carries a magnet: fall back.
  searchRows = [row(31, { magnetUrl: `magnet:?xt=urn:btih:${hash}&dn=x` })];
  [release] = await find();
  dlMode = "404";
  assert.equal(
    (await submit(OWNER_ID, release!.key)).request.status,
    "grabbed",
  );
  assert.equal(lastAdd().filename, `magnet:?xt=urn:btih:${hash}&dn=x`);
  assert.ok(held.has(hash), "the magnet hash is what Transmission holds");
});

test("an already-held torrent is a grab (idempotent), and a label rides along", async () => {
  boot();
  searchRows = [row(32)];
  const [release] = await find();
  held.add(hashOf(32));
  const cfg = config();
  cfg.transmission!.label = "pornolab";
  const res = await submit(OWNER_ID, release!.key, cfg);
  assert.equal(res.request.status, "grabbed");
  assert.match(res.request.detail ?? "", /already had/);
  assert.deepEqual(lastAdd().args.labels, ["pornolab"]);
});

test("Transmission's refusal and a 401 are failures with no password anywhere; a rotated session id is followed", async () => {
  boot();
  searchRows = [row(33), row(34)];
  const [a, b] = (await find()).sort(
    (x, y) => (x.seeders ?? 0) - (y.seeders ?? 0),
  );
  txMode = "refuse";
  const refused = await submit(OWNER_ID, a!.key);
  assert.equal(refused.request.status, "failed");
  assert.match(refused.request.detail ?? "", /invalid or corrupt/);
  txMode = "401";
  const denied = await submit(OWNER_ID, b!.key);
  assert.equal(denied.request.status, "failed");
  for (const r of (await list(OWNER_ID, "all")).requests) {
    assert.ok(!JSON.stringify(r).includes(TPASS));
    assert.ok(!JSON.stringify(r).includes(PKEY));
  }
  // Failed rows are not holds. A rotated session id (409) is followed once.
  txMode = "ok";
  sessionId = "sess-rotated";
  const hs = handshakes;
  assert.equal((await submit(OWNER_ID, a!.key)).request.status, "grabbed");
  assert.equal(handshakes, hs + 1);
});

test("an uncertain outcome (500, timeout, garbage, lost answer) is unknown and settles by the stored hash", async () => {
  boot();
  searchRows = [row(40), row(41), row(42), row(43)];
  const [a, b, c, d] = (await find()).sort(
    (x, y) => (x.seeders ?? 0) - (y.seeders ?? 0),
  );

  txMode = "500";
  const first = await submit(OWNER_ID, a!.key);
  assert.equal(first.request.status, "unknown");

  tm.setTransmissionTimeoutForTest(150);
  txMode = "hang";
  const timedOut = await submit(OWNER_ID, b!.key);
  assert.equal(timedOut.request.status, "unknown");

  txMode = "garbage";
  assert.equal((await submit(OWNER_ID, c!.key)).request.status, "unknown");

  // Added by Transmission, but the answer never arrived.
  txMode = "ok-lost";
  const lost = await submit(OWNER_ID, d!.key);
  tm.setTransmissionTimeoutForTest(undefined);
  assert.equal(lost.request.status, "unknown");

  // The hash was stored before the call.
  const stored = storage
    .database()
    .prepare("SELECT info_hash FROM release_transfers WHERE request_id = ?")
    .get(first.request.id) as { info_hash: string };
  assert.equal(stored.info_hash, hashOf(40));

  // No blind resend: the same release cannot be requested, approved or sent.
  txMode = "ok";
  const before = addBodies.length;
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
  assert.equal(addBodies.length, before, "nothing was added again");

  // Transmission holds the lost one: settled at once, no waiting.
  assert.equal(
    (await rr.checkUnknownRelease(config(), acct(OWNER_ID), lost.request.id))
      .status,
    "grabbed",
  );
  // Not held and too soon: Transmission may still be handling it.
  await assert.rejects(
    rr.checkUnknownRelease(config(), acct(OWNER_ID), first.request.id),
    appError(409, "check_too_soon"),
  );
  // After the window a clean read that lacks the hash proves it was not added.
  storage
    .database()
    .prepare("UPDATE release_requests SET attempt_at = ?")
    .run(Date.now() - 600_000);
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
    rr.checkUnknownRelease(config(), acct(OWNER_ID), lost.request.id),
    appError(409, "request_not_unknown"),
  );
});

test("a crash mid-send leaves 'grabbing'; recovery makes it unknown, never a retry; no stored hash means nothing was sent", async () => {
  boot();
  searchRows = [row(15)];
  const [release] = await find();
  const filed = await submit(USER_ID, release!.key);
  storage
    .database()
    .prepare(
      "UPDATE release_requests SET status = 'grabbing', attempt_at = ? WHERE id = ?",
    )
    .run(Date.now(), filed.request.id);
  assert.equal(
    rr.recoverReleaseGrabs(60_000),
    0,
    "a fresh attempt is left alone",
  );
  assert.equal(rr.recoverReleaseGrabs(), 1);
  const [row0] = (await list(USER_ID)).requests;
  assert.equal(row0!.status, "unknown");
  assert.equal(addBodies.length, 0);
  await assert.rejects(
    submit(USER_ID, release!.key),
    appError(409, "request_exists"),
  );
  const checked = await rr.checkUnknownRelease(
    config(),
    acct(USER_ID),
    filed.request.id,
  );
  assert.equal(checked.status, "failed");
  assert.match(checked.detail ?? "", /Nothing had been sent/);
  assert.equal(addBodies.length, 0);
});

test("listing: requesters see only their own; staff scopes are staff-only", async () => {
  boot();
  searchRows = [row(16), row(17)];
  const [a, b] = await find();
  await submit(USER_ID, a!.key);
  await submit(USER2_ID, b!.key);
  const mine = await list(USER_ID);
  assert.equal(mine.requests.length, 1);
  assert.equal(mine.requests[0]!.requestedBy, undefined);
  assert.equal(mine.pendingApprovals, 0);
  await assert.rejects(list(USER_ID, "all"), appError(403, "forbidden"));
  await assert.rejects(list(USER_ID, "pending"), appError(403, "forbidden"));
  const all = await list(MOD_ID, "all");
  assert.equal(all.requests.length, 2);
  assert.deepEqual(all.requests.map((r) => r.requestedBy).sort(), [
    "User",
    "User2",
  ]);
  assert.equal(all.pendingApprovals, 2);
  assert.equal((await list(MOD_ID, "pending")).requests.length, 2);
});

test("a grabbed request shows live Transmission progress; a failing Transmission only hides it", async () => {
  boot();
  searchRows = [row(50)];
  const [release] = await find();
  const res = await submit(OWNER_ID, release!.key);
  assert.equal(res.request.status, "grabbed");
  const [shown] = (await list(OWNER_ID)).requests;
  assert.deepEqual(shown!.transfer, { state: "downloading", percent: 50 });
  getMode = "error";
  const [errored] = (await list(OWNER_ID)).requests;
  assert.equal(errored!.transfer?.state, "error");
  assert.equal(errored!.transfer?.error, "Tracker said no");
  getMode = "500";
  const [quiet] = (await list(OWNER_ID)).requests;
  assert.equal(quiet!.status, "grabbed");
  assert.equal(quiet!.transfer, undefined);
  getMode = "ok";
  // Transmission removed from the config: still listed, no progress.
  const none = await rr.listReleaseRequests(
    config({ transmission: false }),
    acct(OWNER_ID),
    "mine",
  );
  assert.equal(none.requests[0]!.transfer, undefined);
});

test("routes: bodies are validated, search hides when unconfigured, responses carry no key, password or link", async () => {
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
  const noTx = await def("GET", "releases").run(
    ctxFor(USER_ID, config({ transmission: false })),
    new Request("http://x/api/releases?q=studio"),
    {},
  );
  assert.equal((await noTx.json()).grabEnabled, false);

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
  const okText = await ok.text();
  assert.equal(JSON.parse(okText).request.status, "grabbed");
  const listed = await call(
    USER_ID,
    def("GET", "releases", "requests"),
    new Request("http://x/api/releases/requests"),
  );
  const listedText = await listed.text();
  assert.equal(JSON.parse(listedText).requests[0].transfer.percent, 50);
  for (const t of [okText, listedText]) {
    assert.ok(!t.includes(PKEY) && !t.includes(TPASS));
  }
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
  assert.equal(addBodies.length, 1, "one add, whoever won");
  assert.ok(results.some((r) => r.status === "fulfilled"));
  assert.equal((await list(USER_ID)).requests[0]!.status, "grabbed");
});

// --- Transmission client and settings ----------------------------------

test("info hashes: the .torrent's info dictionary, and hex or base32 magnets", () => {
  assert.equal(tm.torrentInfoHash(torrent(7)), hashOf(7));
  assert.equal(tm.torrentInfoHash(Buffer.from("<html>")), null);
  assert.equal(tm.torrentInfoHash(Buffer.from("d4:spami1ee")), null, "no info");
  assert.equal(tm.torrentInfoHash(Buffer.from("d4:infod")), null, "truncated");
  const hex = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(
    tm.magnetInfoHash(`magnet:?dn=x&xt=urn:btih:${hex.toUpperCase()}`),
    hex,
  );
  // 32 base32 chars decode to 20 bytes: "aaaa..." is the zero hash.
  assert.equal(
    tm.magnetInfoHash(`magnet:?xt=urn:btih:${"a".repeat(32)}`),
    "0".repeat(40),
  );
  assert.equal(tm.magnetInfoHash("magnet:?xt=urn:btih:nope"), null);
});

test("Transmission status: handshake, version, and refusal of a server that is not Transmission", async () => {
  boot();
  const before = handshakes;
  sessionId = "sess-fresh";
  const status = await tm.getTransmissionStatus(config());
  assert.deepEqual(status, {
    configured: true,
    appName: "Transmission",
    version: "4.0.6 (test)",
  });
  assert.equal(handshakes, before + 1);
  assert.deepEqual(
    await tm.getTransmissionStatus(config({ transmission: false })),
    { configured: false },
  );
  txMode = "garbage";
  await assert.rejects(
    tm.getTransmissionStatus(config()),
    appError(502, "upstream_bad_response"),
  );
  txMode = "401";
  await assert.rejects(
    tm.getTransmissionStatus(config()),
    appError(401, "upstream_auth"),
  );
  txMode = "ok";
});

test("Transmission settings: validation, origin rule, removal, and no password on the wire", () => {
  const next = (cur: IntegrationConfig["transmission"], body: Row) =>
    admin.resolveTransmission(cur, body);
  const local = "http://127.0.0.1:9091";
  assert.throws(
    () =>
      next(undefined, {
        transmissionUrl: "ftp://x",
        transmissionDownloadDir: "/d",
      }),
    appError(400, "invalid_url"),
  );
  for (const dir of [undefined, "relative/dir", "/a/../b", "/a\u0000b", ""]) {
    assert.throws(
      () =>
        next(undefined, {
          transmissionUrl: local,
          ...(dir === undefined ? {} : { transmissionDownloadDir: dir }),
        }),
      appError(400, "invalid_field"),
      String(dir),
    );
  }
  assert.throws(
    () => next(undefined, { transmissionDownloadDir: "/d" }),
    appError(400, "invalid_field"),
    "settings need a URL",
  );
  assert.throws(
    () =>
      next(undefined, {
        transmissionUrl: local,
        transmissionDownloadDir: "/d",
        transmissionUsername: "u",
      }),
    appError(400, "invalid_field"),
    "a username needs a password",
  );
  const saved = next(undefined, {
    transmissionUrl: `${local}/`,
    transmissionUsername: "u",
    transmissionPassword: TPASS,
    transmissionDownloadDir: DOWNLOAD_DIR,
    transmissionLabel: " pl ",
  })!;
  assert.deepEqual(saved, {
    url: local,
    username: "u",
    password: TPASS,
    downloadDir: DOWNLOAD_DIR,
    label: "pl",
  });
  assert.deepEqual(next(saved, {}), saved, "omitted fields preserve");
  assert.equal(
    next(saved, { transmissionDownloadDir: "/data/other" })!.password,
    TPASS,
    "same origin keeps the password",
  );
  assert.throws(
    () => next(saved, { transmissionUrl: "http://localhost:9999" }),
    appError(400, "invalid_field"),
    "a moved origin must present the password again",
  );
  assert.equal(
    next(saved, {
      transmissionUrl: "http://localhost:9999",
      transmissionUsername: "",
    })!.username,
    undefined,
    "a blank username drops the credentials",
  );
  assert.equal(next(saved, { transmissionUrl: "" }), undefined);
  assert.ok(
    next(undefined, {
      transmissionUrl: local,
      transmissionDownloadDir: "C:\\data",
    }),
  );
  const shape = admin.integrationsShape(config());
  assert.deepEqual(shape.transmission, {
    url: tx.origin,
    username: "tuser",
    passwordConfigured: true,
    downloadDir: DOWNLOAD_DIR,
    label: "",
  });
  assert.ok(!JSON.stringify(shape).includes(TPASS));
  assert.equal(
    admin.integrationsShape(config({ transmission: false })).transmission,
    null,
  );
});

test("settings: PATCH keeps and saves Transmission, never echoes the password; the test route answers as status", async () => {
  boot({ transmission: false });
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
  const post = (body: unknown) =>
    admin.adminTransmissionTest(
      new Request("http://x", { method: "POST", body: JSON.stringify(body) }),
      ctx(),
    );
  const saved = await patch({
    transmissionUrl: tx.origin,
    transmissionUsername: "tuser",
    transmissionPassword: TPASS,
    transmissionDownloadDir: DOWNLOAD_DIR,
  });
  const savedText = await saved.text();
  assert.ok(!savedText.includes(TPASS));
  assert.equal(JSON.parse(savedText).transmission.passwordConfigured, true);
  assert.equal(storage.getConfig()!.transmission?.password, TPASS);
  // Other cards' saves must not drop it.
  await patch({ tpdbApiToken: "t".repeat(20) });
  await patch({ whisparrUrl: fx.origin, whisparrApiKey: WKEY });
  await patch({ prowlarrUrl: fx.origin, prowlarrApiKey: PKEY });
  assert.equal(storage.getConfig()!.transmission?.password, TPASS);
  // The saved probe and the draft test: the stored password is reused on the
  // same origin and never returned.
  const probeText = await (await admin.adminTransmission(ctx())).text();
  assert.equal(JSON.parse(probeText).version, "4.0.6 (test)");
  const t1 = await (
    await post({ url: tx.origin, downloadDir: DOWNLOAD_DIR })
  ).text();
  assert.equal(JSON.parse(t1).appName, "Transmission");
  for (const t of [probeText, t1]) assert.ok(!t.includes(TPASS));
  await assert.rejects(
    post({ url: "http://localhost:1", downloadDir: DOWNLOAD_DIR }),
    appError(400, "invalid_field"),
  );
  // An unreachable draft is status data, not an HTTP failure.
  const down = await (
    await post({
      url: "http://127.0.0.1:1",
      username: "x",
      password: "p".repeat(12),
      downloadDir: DOWNLOAD_DIR,
    })
  ).text();
  assert.equal(JSON.parse(down).error.code, "upstream_unavailable");
  assert.ok(!down.includes("p".repeat(12)));
  const removed = await patch({ transmissionUrl: "" });
  assert.equal(JSON.parse(await removed.text()).transmission, null);
  assert.equal(storage.getConfig()!.transmission, undefined);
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
  // One query here; the broad-term merge is covered in release-shelf.test.ts.
  prowlarr.setPornolabTermsForTest([""]);
  const { releases } = await prowlarr.latestPornolab(config());
  prowlarr.setPornolabTermsForTest(undefined);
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
