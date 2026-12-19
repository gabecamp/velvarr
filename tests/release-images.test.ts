// PornoLab topic images: the URL guard, the first-post parser, the SSRF guards
// of the image transport, the caches and the politeness gate, and serving an
// image through the artwork store. The network is replaced through the
// module's transport seam, so nothing leaves the machine.

import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { testTempDir } from "./setup.ts";
import { appError } from "./fixture.ts";

process.env.VELVARR_DATA_DIR = testTempDir("velvarr-release-images-");

const ri = await import("../src/server/release-images.ts");

const TOPIC = "https://pornolab.net/forum/viewtopic.php?t=3332560";

// --- the topic URL guard ---------------------------------------------------

test("only https://pornolab.net/forum/viewtopic.php?t=<digits> is a topic", () => {
  assert.equal(ri.topicId(TOPIC), "3332560");
  // The id is rebuilt from digits, so a fragment adds nothing.
  assert.equal(ri.topicId(`${TOPIC}#post`), "3332560");
  for (const bad of [
    null,
    undefined,
    "",
    "not a url",
    "http://pornolab.net/forum/viewtopic.php?t=1",
    "https://www.pornolab.net/forum/viewtopic.php?t=1",
    "https://pornolab.net.evil.example/forum/viewtopic.php?t=1",
    "https://evil.example/forum/viewtopic.php?t=1",
    "https://user@pornolab.net/forum/viewtopic.php?t=1",
    "https://user:pw@pornolab.net/forum/viewtopic.php?t=1",
    "https://pornolab.net:8443/forum/viewtopic.php?t=1",
    "https://pornolab.net/forum/viewforum.php?t=1",
    "https://pornolab.net/forum/viewtopic.php",
    "https://pornolab.net/forum/viewtopic.php?t=",
    "https://pornolab.net/forum/viewtopic.php?t=0",
    "https://pornolab.net/forum/viewtopic.php?t=007",
    "https://pornolab.net/forum/viewtopic.php?t=-5",
    "https://pornolab.net/forum/viewtopic.php?t=1e3",
    "https://pornolab.net/forum/viewtopic.php?t=1234567890",
    "https://pornolab.net/forum/viewtopic.php?t=1&t=2",
    "https://pornolab.net/forum/viewtopic.php?t=1&view=newest",
    "https://pornolab.net/forum/viewtopic.php?p=1",
    "https://pornolab.net/forum/../viewtopic.php?t=1",
    "ftp://pornolab.net/forum/viewtopic.php?t=1",
  ])
    assert.equal(ri.topicId(bad as string | null), null, String(bad));
});

// --- the first-post parser -------------------------------------------------

const IMG = "https://i129.fastpic.org";
const v = (url: string, extra = "") =>
  `<var class="postImg${extra}" title="${url}"></var>`;

/** Modelled on a real topic page: a JS template var outside the post, the
 * first post with an aligned cover, a gif, thumbs and screenshots, then a
 * reply with an image of its own. */
function topicHtml(parts: {
  first: string;
  reply?: string;
  js?: string;
}): string {
  return `<html><head><script>
    var tpl = "<var class='postImg sp-pic-var' title='$1'></var>";
    ${parts.js ?? ""}
  </script></head><body>
  <tbody id="post_1" class="row1"><div class="post_wrap" id="p-1">
  <div class="post_body" id="p-20862-1">
    <div class="post-user-message">Title text ${parts.first}</div>
  </div><!--/post_body--></div></tbody>
  <tbody id="post_2" class="row2"><div class="post_wrap">
  <div class="post_body" id="p-2">${parts.reply ?? v("https://reply.example/not-mine.jpg")}</div><!--/post_body-->
  </div></tbody></body></html>`;
}

test("the first post only: aligned cover, small forms first, gifs and duplicates dropped, at most eight", () => {
  const thumbs = Array.from(
    { length: 12 },
    (_, i) => `${IMG}/thumb/2026/1217/cb/_shot${i}.jpeg`,
  );
  const html = topicHtml({
    first: [
      v("https://s8d10.turboimg.net/t1/banner.gif"),
      v("https://s8d10.turboimg.net/big/full-size-first.jpg"),
      v(`${IMG}/big/2026/1217/ce/cover.webp`, " postImgAligned img-right"),
      v(thumbs[0]!),
      v(thumbs[0]!),
      v(`${IMG}/big/2026/1217/ce/cover.webp`),
      ...thumbs.slice(1).map((u) => v(u)),
      // Refused: http, an IP literal, a port, userinfo, a private name, junk.
      v("http://i129.fastpic.org/thumb/x.jpeg"),
      v("https://127.0.0.1/a.jpg"),
      v("https://[::1]/a.jpg"),
      v("https://i129.fastpic.org:8443/a.jpg"),
      v("https://user:pw@i129.fastpic.org/a.jpg"),
      v("https://intranet/a.jpg"),
      v("javascript:alert(1)"),
      v("$1"),
      // Not a postImg: an ordinary var.
      '<var class="other" title="https://x.example/other.jpg"></var>',
    ].join("\n"),
  });
  const got = ri.parseTopicImages(html)!;
  assert.equal(got.cover, `${IMG}/big/2026/1217/ce/cover.webp`);
  assert.equal(got.shots.length, 8);
  // Small forms (thumb/, t1/) lead; the full-size image only fills in.
  assert.deepEqual(got.shots.slice(0, 8), thumbs.slice(0, 8));
  const all = JSON.stringify(got);
  for (const bad of ["reply.example", "banner.gif", "127.0.0.1", "other.jpg"])
    assert.ok(!all.includes(bad), bad);
});

test("a topic with one image has a cover and no screenshots; a bare post has none; &amp; is decoded", () => {
  const one = ri.parseTopicImages(
    topicHtml({ first: v(`${IMG}/big/a.webp?x=1&amp;y=2`) }),
  )!;
  assert.equal(one.cover, `${IMG}/big/a.webp?x=1&y=2`);
  assert.deepEqual(one.shots, []);
  // The cover falls back to the first still image when none is aligned.
  const plain = ri.parseTopicImages(
    topicHtml({ first: v(`${IMG}/a.jpg`) + v(`${IMG}/thumb/b.jpg`) }),
  )!;
  assert.equal(plain.cover, `${IMG}/a.jpg`);
  assert.equal(ri.parseTopicImages(topicHtml({ first: "no images" })), null);
  assert.equal(ri.parseTopicImages("<html>no post at all</html>"), null);
  // Only a script's template carries a postImg: nothing in a post.
  assert.equal(
    ri.parseTopicImages(
      `<script>var t="${v("https://x.example/a.jpg")}"</script><div class="post_body">x</div>`,
    ),
    null,
  );
});

// --- the transport's guards ------------------------------------------------

test("blocked addresses: private, loopback, link-local, mapped and odd ranges", () => {
  for (const a of [
    "10.1.2.3",
    "127.0.0.1",
    "127.8.8.8",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "not an ip",
  ])
    assert.equal(ri.isBlockedAddress(a), true, a);
  for (const a of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"])
    assert.equal(ri.isBlockedAddress(a), false, a);
});

test("the connect-time lookup refuses a name that resolves to a blocked address, even among good ones", async () => {
  const run = (list: { address: string; family: number }[], all = false) =>
    new Promise<{ err: Error | null; out: unknown }>((resolve) =>
      ri.guardedLookup(
        "img.example",
        { all },
        (err, out) => resolve({ err, out }),
        (_h, _o, cb) => cb(null, list),
      ),
    );
  assert.equal(
    (await run([{ address: "10.0.0.5", family: 4 }])).err?.message,
    "address not allowed",
  );
  // Rebinding trick: one public and one private answer.
  assert.ok(
    (
      await run([
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ])
    ).err,
  );
  assert.ok((await run([])).err, "no answer");
  const ok = await run([{ address: "93.184.216.34", family: 4 }]);
  assert.equal(ok.err, null);
  assert.equal(ok.out, "93.184.216.34");
  const okAll = await run([{ address: "93.184.216.34", family: 4 }], true);
  assert.deepEqual(okAll.out, [{ address: "93.184.216.34", family: 4 }]);
  // The real resolver: localhost is loopback.
  const real = await new Promise<Error | null>((resolve) =>
    ri.guardedLookup("localhost", {}, (err) => resolve(err)),
  );
  assert.ok(real, "localhost refused");
});

test("the real transport refuses a bad URL before any connection", async () => {
  const opts = { timeoutMs: 500, maxBytes: 1000, accept: "image/*" };
  for (const bad of [
    "http://i129.fastpic.org/a.jpg",
    "https://127.0.0.1/a.jpg",
    "https://localhost/a.jpg",
    "https://localhost:8443/a.jpg",
    "https://user:pw@i129.fastpic.org/a.jpg",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/a.jpg",
  ])
    await assert.rejects(ri.safeGetForTest(bad, opts), /not allowed/, bad);
});

// --- caches, negative cache, in-flight sharing, the rate gate ---------------

const page = (ids: string[]) =>
  topicHtml({
    first:
      v(`${IMG}/big/${ids[0]}.webp`, " postImgAligned") +
      ids
        .slice(1)
        .map((i) => v(`${IMG}/thumb/${i}.jpeg`))
        .join(""),
  });
const bytesOf = (s: string) => new TextEncoder().encode(s);
const topicUrl = (n: number) =>
  `https://pornolab.net/forum/viewtopic.php?t=${n}`;

async function settle(urls: string[]) {
  await Promise.all(urls.map((u) => ri.loadTopicImages(u)));
}

test("a topic is fetched once, shared while in flight, cached 24 h, and a failure is cached 30 min", async (t) => {
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const asked: string[] = [];
  let fail = false;
  ri.setTransportForTest(async (url) => {
    asked.push(url);
    await new Promise((r) => setTimeout(r, 5));
    if (fail) throw new Error("down");
    return {
      status: 200,
      contentType: "text/html; charset=windows-1251",
      bytes: bytesOf(page(["c1", "s1", "s2"])),
    };
  });
  try {
    // Two loads at once: one request, and it is exactly the rebuilt URL.
    await Promise.all([
      ri.loadTopicImages(`${topicUrl(11)}#x`),
      ri.loadTopicImages(topicUrl(11)),
    ]);
    assert.deepEqual(asked, [topicUrl(11)]);
    assert.equal(ri.peekTopic("11")?.cover, `${IMG}/big/c1.webp`);
    // Cached: no second request; a refused URL is never requested.
    await settle([
      topicUrl(11),
      "https://evil.example/forum/viewtopic.php?t=11",
    ]);
    assert.equal(asked.length, 1);
    t.mock.timers.tick(23 * 3600_000);
    await settle([topicUrl(11)]);
    assert.equal(asked.length, 1, "still fresh at 23 h");
    t.mock.timers.tick(2 * 3600_000);
    await settle([topicUrl(11)]);
    assert.equal(asked.length, 2, "refetched after 24 h");
    // A failure is a negative entry for 30 minutes.
    fail = true;
    await settle([topicUrl(12)]);
    assert.equal(ri.peekTopic("12"), null);
    await settle([topicUrl(12)]);
    assert.equal(asked.length, 3, "no retry inside the negative window");
    fail = false;
    t.mock.timers.tick(31 * 60_000);
    await settle([topicUrl(12)]);
    assert.equal(asked.length, 4);
    assert.ok(ri.peekTopic("12"));
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
    t.mock.timers.reset();
  }
});

test("page fetches run two at a time and are spaced apart", async () => {
  ri.resetImageCaches();
  ri.setPageSpacingForTest(40);
  let live = 0;
  let peak = 0;
  const starts: number[] = [];
  ri.setTransportForTest(async () => {
    starts.push(Date.now());
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 60));
    live--;
    return {
      status: 200,
      contentType: "text/html",
      bytes: bytesOf(page(["a"])),
    };
  });
  try {
    await settle([21, 22, 23, 24, 25].map(topicUrl));
    assert.ok(peak <= 2, `peak ${peak}`);
    starts.sort((a, b) => a - b);
    assert.equal(starts.length, 5);
    for (let i = 1; i < starts.length; i++)
      assert.ok(
        starts[i]! - starts[i - 1]! >= 25,
        `gap ${i}: ${starts.join()}`,
      );
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
  }
});

// --- serving an image ------------------------------------------------------

const png = (w: number, h: number) =>
  sharp({
    create: { width: w, height: h, channels: 3, background: "#336699" },
  })
    .png()
    .toBuffer();

test("an image is fetched server-side, resized into the artwork store, and served from it", async () => {
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  const big = await png(900, 1400);
  const asked: string[] = [];
  const accepts: Record<string, string> = {};
  ri.setTransportForTest(async (url, o) => {
    asked.push(url);
    accepts[url.startsWith("https://pornolab.net/") ? "page" : "image"] =
      o.accept;
    if (url.startsWith("https://pornolab.net/"))
      return {
        status: 200,
        contentType: "text/html",
        bytes: bytesOf(page(["cov", "shot1", "shot2"])),
      };
    if (url.endsWith("/svg.webp"))
      return {
        status: 200,
        contentType: "image/svg+xml",
        bytes: bytesOf("<svg/>"),
      };
    if (url.endsWith("/html.webp"))
      return {
        status: 200,
        contentType: "text/html",
        bytes: bytesOf("<html>"),
      };
    return { status: 200, contentType: "image/png", bytes: big };
  });
  try {
    // A ref the server never handed out is not fetched.
    await assert.rejects(
      ri.releaseImage("999-0", 400),
      appError(404, "not_found"),
    );
    await assert.rejects(
      ri.releaseImage("../etc-0", 400),
      appError(404, "not_found"),
    );
    await ri.loadTopicImages(topicUrl(31));
    const refs = ri.imageRefs("31", ri.peekTopic("31")!);
    assert.deepEqual(refs, { cover: "31-0", shots: ["31-1", "31-2"] });
    // A ref past the list is a 404 too.
    await assert.rejects(
      ri.releaseImage("31-5", 400),
      appError(404, "not_found"),
    );

    let misses = 0;
    const a = await ri.releaseImage("31-0", 400, () => misses++);
    assert.equal(a.contentType, "image/webp");
    assert.equal(a.isVariant, true);
    const meta = await sharp(a.bytes).metadata();
    assert.ok((meta.width ?? 0) <= 400 && (meta.width ?? 0) > 0);
    assert.equal(misses, 1);
    // Another width of the same image: the source is cached, one fetch only.
    const imageAsks = () =>
      asked.filter((u) => !u.includes("pornolab.net")).length;
    assert.equal(imageAsks(), 1);
    await ri.releaseImage("31-0", 200);
    assert.equal(imageAsks(), 1);
    // Repeat: straight from the store, no upstream, no charge.
    await ri.releaseImage("31-0", 400, () => misses++);
    assert.equal(misses, 1);
    assert.equal(imageAsks(), 1);
    assert.ok(asked.every((u) => u.startsWith("https://")));
    // An image host that also hears "text/html" may bounce to a viewer page.
    assert.deepEqual(accepts, { page: "text/html", image: "image/*" });
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
  }
});

test("a non-image, a vector or an upstream failure is a clean 502, never served", async () => {
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  const html = (u: string) => topicHtml({ first: v(u, " postImgAligned") });
  ri.setTransportForTest(async (url) => {
    if (url.startsWith("https://pornolab.net/"))
      return {
        status: 200,
        contentType: "text/html",
        bytes: bytesOf(
          html(
            url.endsWith("t=41")
              ? "https://img.example/a.jpg"
              : url.endsWith("t=42")
                ? "https://img.example/b.jpg"
                : "https://img.example/c.jpg",
          ),
        ),
      };
    if (url.endsWith("/a.jpg"))
      return {
        status: 200,
        contentType: "text/html",
        bytes: bytesOf("<html>"),
      };
    if (url.endsWith("/b.jpg"))
      return {
        status: 200,
        contentType: "image/svg+xml",
        bytes: bytesOf("<svg/>"),
      };
    throw new Error("too large");
  });
  try {
    await settle([41, 42, 43].map(topicUrl));
    for (const ref of ["41-0", "42-0", "43-0"])
      await assert.rejects(
        ri.releaseImage(ref, 400),
        appError(502, "upstream_unavailable"),
        ref,
      );
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
  }
});

test("forgetMissedTopics drops failed and screenshot-less topics, keeps good ones", async () => {
  ri.resetImageCaches();
  ri.setPageSpacingForTest(0);
  let fail = false;
  ri.setTransportForTest(async () => {
    if (fail) throw new Error("down");
    return {
      status: 200,
      contentType: "text/html; charset=windows-1251",
      bytes: bytesOf(page(["c1", "s1"])),
    };
  });
  try {
    await settle([topicUrl(41)]);
    fail = true;
    await settle([topicUrl(42)]);
    assert.equal(ri.peekTopic("42"), null);
    assert.equal(ri.forgetMissedTopics(), 1);
    assert.equal(
      ri.peekTopic("42"),
      undefined,
      "failed topic is looked up again",
    );
    assert.ok(ri.peekTopic("41"), "topic with screenshots is kept");
  } finally {
    ri.setTransportForTest(undefined);
    ri.setPageSpacingForTest(undefined);
  }
});
