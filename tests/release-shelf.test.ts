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
const releaseRoutes =
  await import("../src/app/api/[...path]/routes/releases.ts");
const ri = await import("../src/server/release-images.ts");
const sharp = (await import("sharp")).default;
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
// A per-query answer for the merge tests; null serves `searchRows` to all.
let searchBy: ((query: string) => unknown[]) | null = null;
let failTerm: string | null = null;
let searchUrls: string[] = [];
const fx: Fixture = await startFixture((req, res) => {
  const url = req.url ?? "";
  if (url.startsWith("/api/v1/indexer")) return sendJson(res, 200, indexerList);
  if (url.startsWith("/api/v1/search")) {
    searchUrls.push(url);
    const q = new URL(url, "http://x").searchParams.get("query") ?? "";
    if (failTerm !== null && q === failTerm) return sendJson(res, 500, {});
    return sendJson(res, 200, searchBy ? searchBy(q) : searchRows);
  }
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
  searchBy = null;
  failTerm = null;
  searchUrls = [];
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
    assert.equal(shelf.items.length, 30);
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
    assert.equal(tiles.length, 30);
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

// --- the wider PornoLab title forms ----------------------------------------

test("parser: Site.com, 'Performer - Title (dd.mm.yyyy)', bilingual and multi-scene forms", () => {
  const a = rm.parseReleaseTitle(
    "[NewSensations.com] Alison Rey - My Hotwife Loves BBC (20.05.2025) [2025 г., Interracial, Big Cock, 1080p]",
  )!;
  assert.deepEqual(a.studios, ["NewSensations"]);
  assert.equal(a.tail, "My Hotwife Loves BBC");
  assert.deepEqual(a.performers, ["Alison Rey"]);
  assert.equal(a.date, "2025-05-20");
  assert.equal(a.year, 2025);

  const b = rm.parseReleaseTitle(
    "Risky Pleasures 7 / Рискованные удовольствия 7 (Brazzers) [2026 г., Big Tits, 1080p]",
  )!;
  assert.equal(b.title, "Risky Pleasures 7");
  assert.deepEqual(b.studios, ["Brazzers"]);
  assert.equal(b.year, 2026);
  assert.equal(b.date, null);

  // Two performers, a scene suffix, and a year bracket with no comma.
  const c = rm.parseReleaseTitle(
    "[GirlfriendsFilms.com] Nicole Luva & Imani Valor - Women Seeking Women 197 - Scene 1 [2024 ...]",
  )!;
  assert.deepEqual(c.studios, ["GirlfriendsFilms"]);
  assert.deepEqual(c.performers, ["Nicole Luva", "Imani Valor"]);
  assert.equal(c.tail, "Women Seeking Women 197");
  assert.equal(c.year, 2024);
  assert.equal(c.pack, false);

  // "Studio - Title (date)": the head is kept as a studio-or-performer hint.
  const d = rm.parseReleaseTitle(
    "Brazzers - Hot Night In (15.03.2026) [2026 г., 1080p]",
  )!;
  assert.equal(d.lead, "Brazzers");
  assert.equal(d.tail, "Hot Night In");
  assert.equal(d.date, "2026-03-15");

  // Both Latin titles of a bilingual post are kept.
  const e = rm.parseReleaseTitle(
    "Горячая ночь / Hot Night / Night Heat (Brazzers) [2024, 1080p]",
  )!;
  assert.equal(e.title, "Hot Night");
  assert.deepEqual(e.alts, ["Night Heat"]);

  // Packs are flagged, so they never get a single scene's poster.
  assert.equal(
    rm.parseReleaseTitle(
      "[GirlfriendsFilms.com] Nicole Luva - Women Seeking Women 197 - Scene 1-4 [2024, 1080p]",
    )!.pack,
    true,
  );
  assert.equal(
    rm.parseReleaseTitle("Best of 2025 Collection (Brazzers) [2025, 1080p]")!
      .pack,
    true,
  );
});

test("a likely match: the main phrase or studio + near date or performer + studio, never a sequel", () => {
  const post = rm.parseReleaseTitle(
    "[NewSensations.com] Alison Rey - My Hotwife Loves BBC (20.05.2025) [2025 г., 1080p]",
  )!;
  const studio = { name: "New Sensations" };
  const alison = {
    reference: { provider: "tpdb", kind: "performer", id: "p" } as const,
    name: "Alison Rey",
  };
  // Not the same title, so not a match, but it contains the phrase and the
  // studio agrees: likely.
  const phrase = detail("My Hotwife Loves BBC Uncut", { studio });
  assert.equal(rm.pickMatch(post, [phrase]), null);
  assert.equal(rm.pickLikely(post, [phrase]), phrase);
  // Studio + a date within three days + shared words.
  const near = detail("Hotwife Loves Big Black Cock", {
    studio,
    releaseDate: "2025-05-22",
  });
  assert.equal(rm.pickLikely(post, [near]), near);
  assert.equal(
    rm.pickLikely(post, [{ ...near, releaseDate: "2025-05-25" }]),
    null,
    "five days apart",
  );
  // Performer + studio + shared words.
  const perf = detail("Hotwife Loves Big Black Cock", {
    studio,
    credits: [alison],
  });
  assert.equal(rm.pickLikely(post, [perf]), perf);
  // Words alone, or a studio alone, are not enough.
  assert.equal(rm.pickLikely(post, [detail("My Hotwife Loves Pizza")]), null);
  assert.equal(
    rm.pickLikely(post, [detail("Something Else Entirely", { studio })]),
    null,
  );
  // A sequel number is a different title, even with studio and date agreeing.
  const seq = rm.parseReleaseTitle(
    "[GirlfriendsFilms.com] Nicole Luva & Imani Valor - Women Seeking Women 197 (20.05.2025) [2025, 1080p]",
  )!;
  const gf = { name: "Girlfriends Films" };
  assert.equal(
    rm.pickLikely(seq, [
      detail("Women Seeking Women 196", {
        studio: gf,
        releaseDate: "2025-05-20",
      }),
    ]),
    null,
  );
  assert.ok(
    rm.pickLikely(seq, [
      detail("Women Seeking Women 197 Extended", {
        studio: gf,
        releaseDate: "2025-05-20",
      }),
    ]),
    "an extra word on the same numbered title is likely",
  );
  assert.equal(
    rm.pickLikely(seq, [
      detail("Women Seeking Women 197 Part Two", { studio: gf }),
    ]),
    null,
    "a part two is another title",
  );
  // Two equally good likely candidates are ambiguous.
  assert.equal(
    rm.pickLikely(post, [
      phrase,
      detail("My Hotwife Loves BBC Uncut", {
        studio,
        reference: { provider: "tpdb", kind: "movie", id: "other" },
      }),
    ]),
    null,
  );
});

const view = (n: number, title: string) => ({
  key: `rel${n}`.padEnd(32, "0"),
  title,
  indexer: "PornoLab",
  indexerId: 41,
  protocol: "torrent" as const,
  size: 1,
  seeders: n,
  leechers: 0,
  publishDate: null,
  infoUrl: null,
});
const NS_POST =
  "[NewSensations.com] Alison Rey - My Hotwife Loves BBC (20.05.2025) [2025 г., 1080p]";

test("the poster chain: strict, then likely, then studio art, then text; packs never get a scene", async () => {
  rm.resetMatchCache();
  const studioCalls: string[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    const query = (q as { query?: string }).query ?? "";
    if (q.kind === "studio") {
      studioCalls.push(`${q.provider}:${query}`);
      return page(
        query === "NewSensations"
          ? [
              detail("New Sensations", {
                reference: { provider: "tpdb", kind: "studio", id: "s" },
                logoUrl: "/api/art/ns-logo.png",
              }),
            ]
          : [],
      );
    }
    if (query === "Exact Scene")
      return page([detail("Exact Scene", { studio: { name: "Brazzers" } })]);
    if (query === "My Hotwife Loves BBC")
      return page([
        detail("My Hotwife Loves BBC Uncut", {
          studio: { name: "New Sensations" },
        }),
      ]);
    if (query === "Women Seeking Women 197")
      return page([
        detail("Women Seeking Women 197 Extended Cut", {
          studio: { name: "Girlfriends Films" },
        }),
      ]);
    return page([]);
  });
  try {
    const { items } = await rm.releaseTiles(
      [
        view(1, "Exact Scene (Brazzers) [2026, 1080p]"),
        view(2, NS_POST),
        // Same studio, nothing in the catalog: the studio's own art.
        view(
          3,
          "[NewSensations.com] Nobody - Unknown Title (01.01.2025) [2025, 1080p]",
        ),
        // Unknown studio, nothing in the catalog: text.
        view(4, "Lonely Title (Nowhere Studios) [2025, 1080p]"),
        // A pack: no single scene's poster, even though a candidate is close.
        view(
          5,
          "[GirlfriendsFilms.com] Nicole Luva & Imani Valor - Women Seeking Women 197 - Scene 1-4 [2024, 1080p]",
        ),
      ],
      [],
    );
    const [strict, likely, studio, text, pack] = items;
    assert.equal(strict!.match?.title, "Exact Scene");
    assert.equal(strict!.likely, undefined);
    assert.equal(likely!.match?.title, "My Hotwife Loves BBC Uncut");
    assert.equal(likely!.likely, true);
    assert.equal(studio!.match, undefined);
    assert.deepEqual(studio!.studio, {
      name: "New Sensations",
      logoUrl: "/api/art/ns-logo.png",
    });
    assert.equal(text!.match, undefined);
    assert.equal(text!.studio, undefined);
    assert.equal(pack!.match, undefined);
    // One studio lookup served every release of that studio; an unmatched
    // title is searched for studio art once, then cached.
    assert.equal(
      studioCalls.filter((c) => c === "tpdb:NewSensations").length,
      1,
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("rail matching: only the first batch is awaited, the rest fills in behind it, three at a time", async () => {
  rm.resetMatchCache();
  let live = 0;
  let peak = 0;
  rm.setCatalogSearchForTest(async (q) => {
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 10));
    live--;
    const n = Number(/(\d+)$/.exec((q as { query?: string }).query ?? "")?.[1]);
    return page(
      q.kind !== "studio" && n >= 0 ? [detail(titleOf(n), { studio: NA })] : [],
    );
  });
  try {
    const list = Array.from({ length: 40 }, (_, i) => view(i, post(i)));
    const first = await rm.releaseTiles(list, []);
    assert.ok(first.pending > 0, "the tail was left to the background");
    assert.ok(
      first.items.slice(0, rm.PORNOLAB_EAGER).every((t) => t.match),
      "the first batch is matched",
    );
    for (let i = 0; i < 100 && (await rm.releaseTiles(list, [])).pending; i++)
      await new Promise((r) => setTimeout(r, 20));
    const again = await rm.releaseTiles(list, []);
    assert.equal(again.pending, 0);
    assert.ok(again.items.every((t) => t.match));
    assert.ok(peak <= 3, `peak ${peak}`);
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- merging, and searching inside, the PornoLab indexer -------------------

const stamped = (n: number) =>
  row(n, {
    guid: `https://tracker.example/dl.php?t=${n}`,
    publishDate: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
  });
const range = (a: number, b: number) =>
  Array.from({ length: b - a + 1 }, (_, i) => stamped(a + i));

test("the rail merges the empty query and the broad terms: deduped, newest first, capped, cached, one failure tolerated", async () => {
  boot();
  const year = String(new Date().getFullYear());
  // Prowlarr answers 50 rows a query: only a merge reaches past that.
  const byTerm: Record<string, unknown[]> = {
    "": range(1, 50),
    VR: range(31, 80),
    "1080p": range(61, 110),
    [year]: range(101, 150),
    "WEB-DL": range(1, 5),
    SiteRip: range(141, 190),
  };
  searchBy = (q) => byTerm[q] ?? [];
  failTerm = "WEB-DL";
  const { releases, truncated } = await prowlarr.latestPornolab(config());
  assert.equal(releases.length, 100);
  assert.equal(truncated, true);
  assert.equal(releases[0]!.seeders, 190, "newest first");
  assert.equal(releases[99]!.seeders, 91);
  assert.equal(new Set(releases.map((r) => r.key)).size, 100, "deduped");
  assert.ok(searchUrls.every((u) => u.includes("indexerIds=41")));
  assert.ok(searchUrls.some((u) => u.includes("query=&")));
  const text = JSON.stringify(releases);
  assert.ok(!text.includes(PKEY) && !text.includes("download"));
  // Cached ten minutes: no new searches.
  const count = searchUrls.length;
  await prowlarr.latestPornolab(config());
  assert.equal(searchUrls.length, count);
  // Two loads at once share one set of queries.
  prowlarr.resetReleaseCache();
  searchUrls = [];
  await prowlarr.latestPornolab(config());
  const single = searchUrls.length;
  prowlarr.resetReleaseCache();
  searchUrls = [];
  await Promise.all([
    prowlarr.latestPornolab(config()),
    prowlarr.latestPornolab(config()),
  ]);
  assert.equal(searchUrls.length, single);
  // A grab needs the full release back: the merged list is remembered.
  assert.ok(prowlarr.cachedRelease(releases[0]!.key));
  // Every query failing is an outage, not an empty rail.
  prowlarr.resetReleaseCache();
  searchBy = () => {
    throw new Error("unused");
  };
  const down: IntegrationConfig = {
    ...config(),
    prowlarr: { url: "http://127.0.0.1:1", apiKey: PKEY },
  };
  await assert.rejects(prowlarr.latestPornolab(down));
});

test("the rail search: that indexer only, newest first, posters and Grab, rules of the Releases search, no key or link", async () => {
  boot();
  searchBy = (q) => (q === "busty" ? [row(1), row(2), row(3)] : []);
  rm.setCatalogSearchForTest(async (q) =>
    page(
      q.kind !== "studio" && (q as { query?: string }).query === titleOf(2)
        ? [detail(titleOf(2), { studio: NA })]
        : [],
    ),
  );
  try {
    const res = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=busty"),
      ctx(config({ transmission: true })),
    );
    const text = await res.text();
    const body = JSON.parse(text) as {
      query: string;
      items: ReleaseTile[];
      grabEnabled: boolean;
      pending: number;
    };
    assert.equal(body.query, "busty");
    assert.equal(body.grabEnabled, true);
    assert.deepEqual(
      body.items.map((t) => t.release.seeders),
      [3, 2, 1],
    );
    assert.equal(body.items[1]!.match?.title, titleOf(2));
    assert.ok(!body.items[0]!.match);
    assert.equal(body.pending, 0);
    assert.equal(searchUrls.length, 1);
    assert.ok(searchUrls[0]!.includes("indexerIds=41"));
    assert.ok(searchUrls[0]!.includes("query=busty"));
    for (const bad of [PKEY, "apikey", "downloadUrl", "prowlarr:9696"])
      assert.ok(!text.includes(bad), bad);
    // The same query rules as the Releases search.
    for (const q of ["", "a", "x".repeat(201)])
      await assert.rejects(
        discover.pornolabSearch(
          new Request(`http://x/api/discover/pornolab?q=${q}`),
          ctx(),
        ),
        appError(400, "invalid_query"),
      );
    // Nothing found, and no PornoLab indexer: empty, not an error.
    const none = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=zzzz"),
      ctx(),
    );
    assert.deepEqual(JSON.parse(await none.text()).items, []);
    indexerList = [{ id: 7, name: "Other", enable: true }];
    const gone = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=busty"),
      ctx(),
    );
    assert.deepEqual(JSON.parse(await gone.text()).items, []);
    // Without Prowlarr there is nothing to search.
    await assert.rejects(
      discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q=busty"),
        ctx(config({ prowlarr: false })),
      ),
      appError(409, "not_configured"),
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- covers and screenshots from the topic page ------------------------------

const topicPage = (t: number, withImages: boolean) =>
  `<div class="post_body">${
    withImages
      ? `<var class="postImg postImgAligned" title="https://i129.fastpic.org/big/cover${t}.webp"></var>` +
        [1, 2, 3]
          .map(
            (i) =>
              `<var class="postImg" title="https://i129.fastpic.org/thumb/s${t}-${i}.jpeg"></var>`,
          )
          .join("")
      : "no images"
  }</div><!--/post_body-->`;
const withTopic = (n: number, title: string, t: number | null) => ({
  ...view(n, title),
  infoUrl: t ? `https://pornolab.net/forum/viewtopic.php?t=${t}` : null,
});

test("the poster chain with covers: match, likely, cover, studio art, text; a hidden title shows nothing of itself", async () => {
  boot();
  rm.resetMatchCache();
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  rm.setCatalogSearchForTest(async (q) => {
    const query = (q as { query?: string }).query ?? "";
    if (q.kind === "studio")
      return page(
        query === "NewSensations"
          ? [
              detail("New Sensations", {
                reference: { provider: "tpdb", kind: "studio", id: "s" },
                logoUrl: "/api/art/ns-logo.png",
              }),
            ]
          : [],
      );
    if (query === "Exact Scene")
      return page([detail("Exact Scene", { studio: { name: "Brazzers" } })]);
    if (query === "Exact Hidden")
      return page([
        detail("Exact Hidden", {
          studio: { name: "Brazzers" },
          tags: [{ id: "t1", name: "Hidden Thing" }],
        }),
      ]);
    if (query === "My Hotwife Loves BBC")
      return page([
        detail("My Hotwife Loves BBC Uncut", {
          studio: { name: "New Sensations" },
        }),
      ]);
    return page([]);
  });
  ri.setTransportForTest(async (url) => {
    const t = Number(/t=(\d+)/.exec(url)?.[1]);
    return {
      status: 200,
      contentType: "text/html",
      bytes: new TextEncoder().encode(topicPage(t, t !== 54)),
    };
  });
  const list = [
    withTopic(1, "Exact Scene (Brazzers) [2026, 1080p]", 51),
    withTopic(2, NS_POST, 52),
    withTopic(
      3,
      "[NewSensations.com] Nobody - Unknown Title (01.01.2025) [2025, 1080p]",
      53,
    ),
    withTopic(
      4,
      "[NewSensations.com] Nobody - Other Title (02.01.2025) [2025, 1080p]",
      54,
    ),
    withTopic(5, "Lonely Title (Nowhere Studios) [2025, 1080p]", null),
    withTopic(6, "Exact Hidden (Brazzers) [2026, 1080p]", 55),
  ];
  const hiddenTags = [{ name: "Hidden Thing" }];
  try {
    // The first load reads no topic page itself: tiles come without images
    // and the rail is told there is more to fetch.
    const first = await rm.releaseTiles(list, hiddenTags);
    assert.ok(first.pending > 0);
    assert.ok(first.items.every((t) => t.images === undefined));
    await Promise.all(list.map((r) => ri.loadTopicImages(r.infoUrl ?? "")));
    await new Promise((r) => setTimeout(r, 50));
    const { items, pending } = await rm.releaseTiles(list, hiddenTags);
    assert.equal(pending, 0);
    const [strict, likely, cover, studio, text, hidden] = items;
    assert.equal(strict!.match?.title, "Exact Scene");
    assert.ok(strict!.images?.cover, "screenshots stay on a matched tile");
    assert.equal(likely!.likely, true);
    // Cover before studio art, though the studio is recognised.
    assert.equal(cover!.match, undefined);
    assert.equal(cover!.images?.cover, "53-0");
    assert.deepEqual(cover!.images?.shots, ["53-1", "53-2", "53-3"]);
    assert.equal(cover!.studio, undefined);
    // A topic with no images falls to the studio's art.
    assert.equal(studio!.images, undefined);
    assert.equal(studio!.studio?.name, "New Sensations");
    assert.deepEqual(text, { release: list[4] });
    assert.deepEqual(hidden, { release: list[5] });
    // Opaque refs only: no image host, original URL or path on the wire.
    const wire = JSON.stringify(items);
    for (const bad of ["fastpic", "i129", "cover5", ".webp", ".jpeg"])
      assert.ok(!wire.includes(bad), bad);
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
    rm.setCatalogSearchForTest(undefined);
  }
});

test("GET /api/releases/image/:ref serves a resized image and never the original", async () => {
  boot();
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  const big = await sharp({
    create: { width: 900, height: 1300, channels: 3, background: "#224466" },
  })
    .png()
    .toBuffer();
  ri.setTransportForTest(async (url) =>
    url.startsWith("https://pornolab.net/")
      ? {
          status: 200,
          contentType: "text/html",
          bytes: new TextEncoder().encode(topicPage(61, true)),
        }
      : { status: 200, contentType: "image/png", bytes: big },
  );
  const route = releaseRoutes.routes.find(
    (r) => r.segments.join("/") === "releases/image/:ref",
  )!;
  assert.equal(route.auth, "session");
  const call = (ref: string, qs = "") =>
    route.run(ctx(), new Request(`http://x/api/releases/image/${ref}${qs}`), {
      ref,
    });
  try {
    await ri.loadTopicImages("https://pornolab.net/forum/viewtopic.php?t=61");
    const res = await call("61-0", "?w=400");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/webp");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok((await sharp(body).metadata()).width! < 900, "resized");
    const heads = JSON.stringify([...res.headers]);
    assert.ok(!heads.includes("fastpic") && !heads.includes(PKEY));
    // A repeat with the stored ETag is a 304.
    const again = await route.run(
      ctx(),
      new Request("http://x/api/releases/image/61-0?w=400", {
        headers: { "if-none-match": res.headers.get("etag")! },
      }),
      { ref: "61-0" },
    );
    assert.equal(again.status, 304);
    // Only ladder widths; only refs the server handed out.
    await assert.rejects(
      call("61-0", "?w=300"),
      appError(400, "invalid_query"),
    );
    await assert.rejects(
      call("61-0", "?w=abc"),
      appError(400, "invalid_query"),
    );
    await assert.rejects(call("62-0"), appError(404, "not_found"));
    await assert.rejects(call("61-9"), appError(404, "not_found"));
    await assert.rejects(call("61"), appError(404, "not_found"));
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
  }
});
