import assert from "node:assert/strict";
import { connect } from "node:net";
import test from "node:test";
import { getCachedProfile, setCachedProfile } from "../lib/nostrProfile";
import {
  keepLastProfile,
  newestProfiles,
  storeSoldierProfiles,
} from "../lib/nostrProfileCache";
import {
  computeRanking,
  withKnownPubkeys,
  withNostrProfile,
} from "../lib/soldiers";
import { UPSTASH_KEYS } from "../lib/upstashCache";

// node --import tsx --test tests/soldierProfiles.test.ts

const roster = computeRanking([]);

test("a pubkey known only from the alias table reaches the soldier", () => {
  const s = roster.find((x) => x.github === "soyezequiel");
  assert.equal(
    s?.pubkey,
    "7c45dcfb2e93594ce43bc2b16fd29b3c38ba0daf42ae8561fe6f0353892b7df4",
  );
  assert.match(s!.slug, /^npub1/);
});

test("Nostr profile wins, roster fills the gaps", () => {
  const base = { ...roster[0]!, name: "Viejo", picture: "old.png", nip05: "a@b" };
  const s = withNostrProfile(base, {
    pubkey: "x",
    name: "nuevo",
    display_name: "Nuevo",
    picture: "new.png",
    eventCreatedAt: 1,
  });
  assert.deepEqual([s.name, s.picture, s.nip05], ["Nuevo", "new.png", "a@b"]);
  assert.equal(s.score, base.score);
  assert.equal(withNostrProfile(base, undefined), base);
});

test("a published snapshot from before the alias entry gets the pubkey", () => {
  const current = roster.find((x) => x.github === "soyezequiel")!;
  const old = {
    ...current,
    pubkey: undefined,
    id: "gh:soyezequiel",
    slug: "gh-soyezequiel",
    score: 99,
  };
  const [s] = withKnownPubkeys([old]);
  assert.deepEqual([s!.pubkey, s!.slug, s!.score], [current.pubkey, current.slug, 99]);
  // Never hand one pubkey to two soldiers.
  assert.equal(withKnownPubkeys([current, old])[1], old);
});

test("an older profile never replaces a newer one outside Redis either", () => {
  const p = (pubkey: string, eventCreatedAt: number) => ({ pubkey, eventCreatedAt });
  assert.deepEqual(
    newestProfiles(
      { a: p("a", 30), b: p("b", 10), c: p("c", 10) },
      { a: p("a", 20), b: p("b", 20), d: p("d", 1) },
    ),
    { a: p("a", 30), b: p("b", 20), c: p("c", 10), d: p("d", 1) },
  );
  assert.deepEqual(newestProfiles(undefined, {}), {});

  const items = new Map<string, string>();
  const g = globalThis as { window?: unknown };
  g.window = {
    localStorage: {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => items.set(k, v),
    },
    dispatchEvent: () => true,
  };
  try {
    const entry = (name: string, eventCreatedAt: number, fetchedAt: number) => ({
      pubkey: "a",
      profile: { name },
      eventCreatedAt,
      fetchedAt,
      relaysUsed: [],
    });
    setCachedProfile(entry("recién publicado", 30, 1));
    const shown = setCachedProfile(entry("copia vieja", 20, 2));
    assert.deepEqual(shown, entry("recién publicado", 30, 2));
    assert.deepEqual(getCachedProfile("a"), shown);
    setCachedProfile(entry("más nuevo", 40, 3));
    assert.equal(getCachedProfile("a")?.profile.name, "más nuevo");
  } finally {
    delete g.window;
  }
});

/** One command against a real Redis. Only the reply types used here. */
function redisCommand(port: number, args: string[]): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    const done = (value: string | null) => {
      socket.destroy();
      resolve(value);
    };
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const eol = buf.indexOf("\r\n");
      if (eol < 0) return;
      const head = buf.toString("utf8", 1, eol);
      if (buf[0] === 45 /* - */) {
        socket.destroy();
        reject(new Error(head));
      } else if (buf[0] !== 36 /* $ */) done(head);
      else if (head === "-1") done(null);
      else if (buf.length >= eol + 4 + Number(head))
        done(buf.toString("utf8", eol + 2, eol + 2 + Number(head)));
    });
    socket.write(
      `*${args.length}\r\n` +
        args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join(""),
    );
  });
}

// The merge is a Lua script, so it needs a real (disposable) Redis:
//   docker run --rm -d -p 127.0.0.1:6399:6379 redis:7-alpine
//   TEST_REDIS_PORT=6399 node --import tsx --test tests/soldierProfiles.test.ts
const redisPort = Number(process.env.TEST_REDIS_PORT);

test("stored profiles only ever move forward", { skip: !redisPort }, async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  delete process.env.UPSTASH_CACHE_DISABLED;
  let fail = false;
  let hold: ((release: () => void) => void) | null = null;
  const run = async (command: unknown[]) => {
    if (fail) return { error: "boom" };
    try {
      return { result: await redisCommand(redisPort, command.map(String)) };
    } catch (e) {
      return { error: String(e) };
    }
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    if (hold) {
      const inFlight = hold;
      hold = null;
      await new Promise<void>(inFlight);
    }
    const body = JSON.parse(String(init?.body));
    return Response.json(
      Array.isArray(body[0]) ? await Promise.all(body.map(run)) : await run(body),
    );
  };
  const at = (pubkey: string, eventCreatedAt: number, name = "Ñandú ⚡") => ({
    [pubkey]: { pubkey, name, picture: "https://x.test/a.png", eventCreatedAt },
  });
  const key = `lacrypta:prod:${UPSTASH_KEYS.soldierProfiles}`;
  const stored = async () =>
    JSON.parse((await redisCommand(redisPort, ["GET", key]))!);
  try {
    await redisCommand(redisPort, ["DEL", key]);
    await redisCommand(redisPort, [
      "DEL",
      `lacrypta:prod:${UPSTASH_KEYS.profileLast("c")}`,
    ]);

    // Nothing found and nothing stored: stores nothing.
    assert.deepEqual(await storeSoldierProfiles({}), {});
    assert.equal(await redisCommand(redisPort, ["GET", key]), null);

    // Values round-trip untouched, with a TTL.
    const first = { ...at("a", 10), ...at("b", 10) };
    assert.deepEqual(await storeSoldierProfiles(first), first);
    assert.deepEqual((await stored()).profiles, first);
    assert.ok(Math.abs(Date.now() - (await stored()).fetchedAt) < 60_000);
    assert.ok(Number(await redisCommand(redisPort, ["TTL", key])) > 31_000_000);

    // An older write that lands after a newer one doesn't undo it.
    // Wait until the first is in flight, or the client batches both together.
    let delayed!: Promise<Awaited<ReturnType<typeof storeSoldierProfiles>>>;
    const release = await new Promise<() => void>((inFlight) => {
      hold = inFlight;
      delayed = storeSoldierProfiles(at("a", 20));
    });
    await storeSoldierProfiles(at("a", 30));
    assert.equal((await stored()).profiles.a.eventCreatedAt, 30);
    release();
    assert.equal((await delayed).a!.eventCreatedAt, 30);
    assert.equal((await stored()).profiles.a.eventCreatedAt, 30);

    // Many at once, any order: the newest wins and nobody is dropped.
    await Promise.all(
      [35, 50, 41, 38, 47].map((t) => storeSoldierProfiles(at("a", t))),
    );
    assert.equal((await stored()).profiles.a.eventCreatedAt, 50);
    assert.deepEqual((await stored()).profiles.b, first.b);

    // A scan that finds nobody clears nothing; neither does a Redis failure.
    assert.deepEqual(Object.keys(await storeSoldierProfiles({})).sort(), ["a", "b"]);
    fail = true;
    assert.deepEqual(await storeSoldierProfiles(at("a", 60)), at("a", 60));
    fail = false;
    assert.equal((await stored()).profiles.a.eventCreatedAt, 50);
    assert.deepEqual((await stored()).profiles.b, first.b);

    // Same for a single profile.
    const p = (t: number) => at("c", t).c!;
    assert.equal(await keepLastProfile("c", undefined), null);
    assert.deepEqual(await keepLastProfile("c", p(10)), p(10));
    assert.deepEqual(await keepLastProfile("c", undefined), p(10));
    assert.deepEqual(await keepLastProfile("c", p(5)), p(10));
    assert.deepEqual(await keepLastProfile("c", p(20)), p(20));
  } finally {
    globalThis.fetch = realFetch;
  }
});
