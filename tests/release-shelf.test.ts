// The PornoLab Discover shelf: title parsing, the conservative TPDB/StashDB
// match, the bounded cache, and the shelf wire (presence, order, hiding, no
// key or download link). Prowlarr is a loopback fixture; the provider search
// is replaced through the matcher's test seam, so nothing leaves the machine.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { testTempDir } from "./setup.ts";
import { appError, sendJson, startFixture, type Fixture } from "./fixture.ts";
import type {
  Account,
  CatalogDetail,
  IntegrationConfig,
  ReleaseTile,
} from "../src/lib/contracts.ts";

process.env.VELVARR_SECRET_KEY = "55".repeat(32);
process.env.VELVARR_DATA_DIR = testTempDir("velvarr-release-shelf-");
process.env.TPDB_API_TOKEN = "tpdb-fixture-token-0001";
process.env.STASHDB_API_KEY = "stashdb-fixture-key-0001";

const storage = await import("../src/server/storage.ts");
const prowlarr = await import("../src/server/prowlarr.ts");
const rm = await import("../src/server/release-match.ts");
const discover = await import("../src/app/api/[...path]/routes/discover.ts");
type AuthContext = import("../src/app/api/[...path]/admission.ts").AuthContext;

const PKEY = "prowlarr-secret-key-0123456789";
const SAMPLE =
  "[La Casa / SexLikeReal.com] Luziboobs - Enjoy Watching These Massive Tits Bouncing [Luziboobs] (98905) [2026-09-19, BBW / Fat, Big Ass, Big Tits, Blow Job, Brunette, Cum In Mouth, Deep Throat, Doggy Style, Eye-rolling, Face Pierced, F/M, Hand Job, Hardcore, Long Hair, Missionary, Nails, Natural Tits, Passthrough, Shaved Pussy, Straight, VR, SideBySide, 3072p, SiteRip] [Oculus Rift / Vive]";

// --- title parsing -------------------------------------------------------

test("the sample release parses to studio, title, performer and date", () => {
  const p = rm.parseReleaseTitle(SAMPLE)!;
  assert.deepEqual(p.studios, ["La Casa", "SexLikeReal"]);
  assert.equal(
    p.title,
    "Luziboobs - Enjoy Watching These Massive Tits Bouncing",
  );
  assert.equal(p.tail, "Enjoy Watching These Massive Tits Bouncing");
  assert.deepEqual([...new Set(p.performers)], ["Luziboobs"]);
  assert.equal(p.date, "2026-09-19");
  assert.equal(p.year, 2026);
});

test("a title with the studio in parentheses and only a year", () => {
  const p = rm.parseReleaseTitle(
    "My Girlfriend's Busty Friend 43 (Naughty America) [2026., Big Tits, Blonde, 1080p]",
  )!;
  assert.deepEqual(p.studios, ["Naughty America"]);
  assert.equal(p.title, "My Girlfriend's Busty Friend 43");
  assert.equal(p.tail, null);
  assert.equal(p.date, null);
  assert.equal(p.year, 2026);
});

test("Russian alternative titles: only the Latin title is kept", () => {
  const a = rm.parseReleaseTitle(
    "Моя подруга / My Friend's Hot Mom 12 (Brazzers) [2025, Milf, 1080p]",
  )!;
  assert.equal(a.title, "My Friend's Hot Mom 12");
  assert.deepEqual(a.studios, ["Brazzers"]);
  const b = rm.parseReleaseTitle(
    "[Blacked] Горячая ночь / Hot Night - Jane Doe [2024-05-01, Interracial, 2160p]",
  )!;
  assert.equal(b.title, "Hot Night - Jane Doe");
  assert.equal(b.tail, "Jane Doe");
  assert.deepEqual(b.studios, ["Blacked"]);
  assert.equal(b.date, "2024-05-01");
  // Nothing Latin to search for: no parse, no search.
  assert.equal(
    rm.parseReleaseTitle("Только русское название (Студия) [2024, 1080p]"),
    null,
  );
  assert.equal(rm.parseReleaseTitle("[Studio] [2024, 1080p]"), null);
  assert.equal(rm.parseReleaseTitle(""), null);
});

// --- the match threshold -------------------------------------------------

const detail = (
  title: string,
  extra: Partial<CatalogDetail> = {},
): CatalogDetail => ({
  reference: { provider: "tpdb", kind: "movie", id: title },
  title,
  credits: [],
  tags: [],
  related: [],
  links: [],
  aliases: [],
  ...extra,
});

test("a match needs the same title and an independent agreement; near-misses are rejected", () => {
  const p = rm.parseReleaseTitle(
    "My Girlfriend's Busty Friend 43 (Naughty America) [2026., 1080p]",
  )!;
  const studio = { name: "Naughty America" };
  // Same title + studio: accepted.
  assert.ok(
    rm.pickMatch(p, [detail("My Girlfriend's Busty Friend 43", { studio })]),
  );
  // Same title, no corroboration: a coincidence, not a match.
  assert.equal(
    rm.pickMatch(p, [detail("My Girlfriend's Busty Friend 43")]),
    null,
  );
  // Same title, a different studio: rejected.
  assert.equal(
    rm.pickMatch(p, [
      detail("My Girlfriend's Busty Friend 43", {
        studio: { name: "Brazzers" },
      }),
    ]),
    null,
  );
  // Sequel numbers and similar titles are different titles.
  for (const t of [
    "My Girlfriend's Busty Friend 42",
    "My Girlfriend's Busty Friend",
    "My Girlfriend's Busty Friend 43 Part 2",
  ]) {
    assert.equal(rm.pickMatch(p, [detail(t, { studio })]), null, t);
  }
  // Two equally good candidates from one provider: ambiguous, so none.
  assert.equal(
    rm.pickMatch(p, [
      detail("My Girlfriend's Busty Friend 43", { studio }),
      detail("My Girlfriend's Busty Friend 43", {
        studio,
        reference: { provider: "tpdb", kind: "movie", id: "other" },
      }),
    ]),
    null,
  );
  // The same release listed by both providers is not ambiguous: TPDB wins.
  const both = rm.pickMatch(p, [
    detail("My Girlfriend's Busty Friend 43", {
      studio,
      reference: { provider: "stashdb", kind: "scene", id: "s" },
    }),
    detail("My Girlfriend's Busty Friend 43", { studio }),
  ]);
  assert.equal(both?.reference.provider, "tpdb");
  // A performer or the exact date also corroborate (the sample: tail title).
  const s = rm.parseReleaseTitle(SAMPLE)!;
  const title = "Enjoy Watching These Massive Tits Bouncing";
  assert.ok(
    rm.pickMatch(s, [
      detail(title, {
        credits: [
          {
            reference: { provider: "tpdb", kind: "performer", id: "p" },
            name: "Luziboobs",
          },
        ],
      }),
    ]),
  );
  assert.ok(rm.pickMatch(s, [detail(title, { releaseDate: "2026-09-19" })]));
  assert.equal(
    rm.pickMatch(s, [detail(title, { releaseDate: "2026-09-20" })]),
    null,
  );
});

// --- the matcher: bounds, cache, failures ---------------------------------

type Query = Parameters<
  Parameters<typeof rm.setCatalogSearchForTest>[0] & {}
>[0];
const page = (items: CatalogDetail[]) =>
  ({
    provider: "tpdb",
    kind: "movie",
    page: 1,
    perPage: 10,
    hasMore: false,
    totalCountKnown: false,
    items,
  }) as const;

const NA = { name: "Naughty America" };
const titleOf = (n: number) => `Busty Friend ${n}`;
const post = (n: number) => `${titleOf(n)} (Naughty America) [2026., 1080p]`;

test("matching is bounded to three searches at a time and cached, hits and misses", async () => {
  rm.resetMatchCache();
  let live = 0;
  let peak = 0;
  const calls: Query[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 15));
    live--;
    const query = (q as { query?: string }).query ?? "";
    // Even-numbered titles exist in the catalog; odd ones do not.
    const n = Number(/(\d+)$/.exec(query)?.[1]);
    return page(n % 2 === 0 ? [detail(titleOf(n), { studio: NA })] : []);
  });
  try {
    const items = Array.from({ length: 10 }, (_, i) => ({
      key: `k${i}`,
      title: post(i),
    }));
    const first = await rm.matchReleases(items);
    assert.ok(peak <= 3, `peak ${peak}`);
    assert.deepEqual([...first.keys()].sort(), ["k0", "k2", "k4", "k6", "k8"]);
    const searched = calls.length;
    assert.ok(searched >= 10, "both providers asked per release");
    // Second pass: every answer, including the misses, comes from the cache.
    const again = await rm.matchReleases(items);
    assert.equal(calls.length, searched);
    assert.equal(again.size, 5);
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a failing provider never breaks matching; the other still matches; a failed lookup retries soon", async () => {
  rm.resetMatchCache();
  rm.setCatalogSearchForTest(async (q) => {
    if (q.provider === "tpdb") throw new Error("TPDB down: secret-detail");
    return page([detail(titleOf(2), { studio: NA })]);
  });
  try {
    const got = await rm.matchReleases([{ key: "a", title: post(2) }]);
    assert.equal(got.size, 1, "StashDB alone matched");
    rm.setCatalogSearchForTest(async () => {
      throw new Error("everything down");
    });
    rm.resetMatchCache();
    assert.equal(
      (await rm.matchReleases([{ key: "b", title: post(2) }])).size,
      0,
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("the shelf does not wait past its budget; matching finishes in the background for the next load", async () => {
  rm.resetMatchCache();
  rm.setMatchBudgetForTest(30);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  rm.setCatalogSearchForTest(async () => {
    await gate;
    return page([detail(titleOf(2), { studio: NA })]);
  });
  try {
    const t0 = Date.now();
    const first = await rm.matchReleases([{ key: "slow", title: post(2) }]);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(first.size, 0, "nothing yet, but the page was not held");
    release();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      (await rm.matchReleases([{ key: "slow", title: post(2) }])).size,
      1,
      "the background match landed in the cache",
    );
  } finally {
    rm.setMatchBudgetForTest(undefined);
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- the shelf on the wire -------------------------------------------------

const OWNER_ID = "a".repeat(32);
let indexerList: unknown = [{ id: 41, name: "PornoLab", enable: true }];
let searchRows: unknown[] = [];
const row = (n: number, extra: Record<string, unknown> = {}) => ({
  guid: `https://tracker.example/dl.php?t=${n}`,
  title: post(n),
  indexerId: 41,
  indexer: "PornoLab",
  protocol: "torrent",
  size: 1_000_000 * n,
  seeders: n,
  leechers: 1,
  publishDate: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
  downloadUrl: `http://prowlarr:9696/41/download?apikey=${PKEY}&link=${n}&file=x`,
  infoUrl: `https://tracker.example/viewtopic.php?t=${n}`,
  ...extra,
});
const fx: Fixture = await startFixture((req, res) => {
  const url = req.url ?? "";
  if (url.startsWith("/api/v1/indexer")) return sendJson(res, 200, indexerList);
  if (url.startsWith("/api/v1/search")) return sendJson(res, 200, searchRows);
  sendJson(res, 404, {});
});
after(() => fx.close());
after(() => storage.closeStorage());

function config(opts: { prowlarr?: boolean; transmission?: boolean } = {}) {
  const c: IntegrationConfig = {
    jellyfin: {
      url: "http://127.0.0.1:8096/jf",
      externalUrl: "https://media.example.org/jf",
      apiKey: "jf-key",
      serverId: "0123456789abcdef0123456789abcdef",
      libraryIds: [],
    },
    ...(opts.prowlarr === false
      ? {}
      : { prowlarr: { url: fx.origin, apiKey: PKEY } }),
    ...(opts.transmission
      ? {
          transmission: {
            url: "http://127.0.0.1:9091",
            downloadDir: "/data/Pron/PornoLab",
          },
        }
      : {}),
  };
  return c;
}

function boot(): void {
  storage.closeStorage();
  process.env.VELVARR_DATA_DIR = testTempDir("velvarr-release-shelf-db-");
  storage.bootstrap(
    config(),
    {
      id: OWNER_ID,
      name: "Owner",
      isDisabled: false,
      enableRemoteAccess: true,
      enableMediaPlayback: true,
      isAdministrator: true,
    },
    "jf-owner",
  );
  prowlarr.resetReleaseCache();
  rm.resetMatchCache();
  indexerList = [{ id: 41, name: "PornoLab", enable: true }];
}

const ctx = (cfg = config()): AuthContext => ({
  config: cfg,
  account: storage.getAccount(OWNER_ID) as Account,
  token: "t",
  rawSessionToken: "s",
});
const prefs = () => storage.getContentPreferences(OWNER_ID);
const today = "2026-12-18";

test("the shelf is a stub only with Prowlarr; it honours the saved order", async () => {
  boot();
  const ids = async (cfg: IntegrationConfig) =>
    (await discover.shelfStubs(ctx(cfg))).map((s) => s.id);
  assert.ok((await ids(config())).includes("pornolab"));
  assert.ok(!(await ids(config({ prowlarr: false }))).includes("pornolab"));
  const stub = (await discover.shelfStubs(ctx())).find(
    (s) => s.id === "pornolab",
  )!;
  assert.deepEqual(
    { title: stub.title, source: stub.source, kind: stub.kind },
    { title: "PornoLab", source: "prowlarr", kind: "releases" },
  );
  // Default position: after the built-in shelves. Pinned first, it leads.
  const all = await ids(config());
  assert.equal(all[all.length - 1], "pornolab");
  storage.saveContentPreferences(OWNER_ID, { discoverOrder: ["pornolab"] });
  assert.equal((await ids(config()))[0], "pornolab");
  // An unknown shelf id is still refused by the shelf route.
  await assert.rejects(
    discover.discoverShelf(
      new Request("http://x/api/discover/shelf?id=pornolab"),
      ctx(config({ prowlarr: false })),
    ),
    appError(404, "unknown_shelf"),
  );
});

test("the shelf: newest first, capped, matched tiles carry the catalog title, unmatched are text only, no key or link anywhere", async () => {
  boot();
  searchRows = Array.from({ length: 30 }, (_, i) => row(i + 1));
  rm.setCatalogSearchForTest(async (q) => {
    const n = Number(/(\d+)$/.exec((q as { query?: string }).query ?? "")?.[1]);
    return page(
      n % 2 === 0
        ? [
            detail(titleOf(n), {
              studio: NA,
              imageUrl: "/api/art/x.jpg",
              tags: [{ id: "t1", name: "Hidden Thing" }],
            }),
          ]
        : [],
    );
  });
  try {
    const res = await discover.discoverShelf(
      new Request("http://x/api/discover/shelf?id=pornolab"),
      ctx(config({ transmission: true })),
    );
    const text = await res.text();
    const { shelf } = JSON.parse(text) as {
      shelf: { items: ReleaseTile[]; grabEnabled: boolean; kind: string };
    };
    assert.equal(shelf.kind, "releases");
    assert.equal(shelf.grabEnabled, true);
    assert.equal(shelf.items.length, rm.PORNOLAB_RAIL);
    // Newest first: the highest minute stamp leads.
    assert.equal(shelf.items[0]!.release.seeders, 30);
    for (const t of shelf.items) {
      const n = t.release.seeders!;
      assert.equal(t.match !== undefined, n % 2 === 0, `tile ${n}`);
    }
    assert.ok(!text.includes(PKEY));
    assert.ok(!text.includes("apikey"));
    assert.ok(!text.includes("downloadUrl"));
    assert.ok(!text.includes("prowlarr:9696"));
    // Grab is off without Transmission, on the same shelf.
    const noTx = JSON.parse(
      await (
        await discover.discoverShelf(
          new Request("http://x/api/discover/shelf?id=pornolab"),
          ctx(),
        )
      ).text(),
    );
    assert.equal(noTx.shelf.grabEnabled, false);
    // A title the account hides by tag loses its poster, not its place.
    storage.saveContentPreferences(OWNER_ID, {
      hiddenTags: [{ name: "Hidden Thing" }],
    });
    const hidden = await rm.pornolabShelf(config(), prefs().hiddenTags);
    const tiles = hidden!.items as ReleaseTile[];
    assert.equal(tiles.length, rm.PORNOLAB_RAIL);
    assert.ok(tiles.every((t) => t.match === undefined));
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("hidden when the PornoLab indexer is missing, disabled or empty; a Prowlarr failure names itself", async () => {
  boot();
  rm.setCatalogSearchForTest(async () => page([]));
  try {
    searchRows = [row(1)];
    for (const list of [
      [],
      [{ id: 41, name: "PornoLab", enable: false }],
      [{ id: 7, name: "Other", enable: true }],
    ]) {
      indexerList = list;
      assert.equal(await rm.pornolabShelf(config(), []), null);
      const res = await discover.buildShelf("pornolab", ctx(), prefs(), today);
      assert.equal(res, null);
    }
    indexerList = [{ id: 41, name: "PornoLab", enable: true }];
    searchRows = [];
    assert.equal(await rm.pornolabShelf(config(), []), null, "no releases");
    // Prowlarr unreachable: an errored shelf, never a throw.
    const down: IntegrationConfig = {
      ...config(),
      prowlarr: { url: "http://127.0.0.1:1", apiKey: PKEY },
    };
    const shelf = await discover.buildShelf(
      "pornolab",
      ctx(down),
      prefs(),
      today,
    );
    assert.equal(shelf?.error?.code, "upstream_unavailable");
    assert.equal(shelf?.items, undefined);
    assert.ok(!JSON.stringify(shelf).includes(PKEY));
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});
