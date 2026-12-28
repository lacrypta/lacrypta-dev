import assert from "node:assert/strict";
import test from "node:test";
import { keepLastProfile, storeSoldierProfiles } from "../lib/nostrProfileCache";
import {
  computeRanking,
  withKnownPubkeys,
  withNostrProfile,
} from "../lib/soldiers";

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

test("a stored profile survives failed reads and overlapping older scans", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  delete process.env.UPSTASH_CACHE_DISABLED;
  const db = new Map<string, string>();
  let failReads = false;
  let failLocks = false;
  const run = ([cmd, key, value, ...opts]: string[]) => {
    if (cmd!.toLowerCase() === "get") {
      if (failReads) return { error: "boom" };
      return { result: db.get(key!) ?? null };
    }
    if (cmd!.toLowerCase() === "del") return { result: Number(db.delete(key!)) };
    if (failLocks && key!.endsWith(":lock")) return { error: "boom" };
    if (opts.some((o) => String(o).toLowerCase() === "nx") && db.has(key!))
      return { result: null };
    db.set(key!, value!);
    return { result: "OK" };
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return Response.json(Array.isArray(body[0]) ? body.map(run) : run(body));
  };
  const at = (pubkey: string, eventCreatedAt: number) => ({
    [pubkey]: { pubkey, eventCreatedAt },
  });
  const stored = () =>
    JSON.parse([...db].find(([k]) => k.endsWith("soldier-profiles:v1"))![1])
      .profiles;
  try {
    await storeSoldierProfiles({ ...at("a", 10), ...at("b", 10) });

    await Promise.all([
      storeSoldierProfiles(at("a", 30)),
      storeSoldierProfiles(at("a", 20)),
    ]);
    assert.equal(stored().a.eventCreatedAt, 30);
    await storeSoldierProfiles(at("a", 20));
    assert.equal(stored().a.eventCreatedAt, 30);

    failReads = true;
    await storeSoldierProfiles(at("a", 40));
    failReads = false;
    assert.deepEqual(Object.keys(stored()).sort(), ["a", "b"]);

    // Lock request fails, profile reads and writes still work: don't write.
    failLocks = true;
    const merged = await storeSoldierProfiles(at("a", 50));
    failLocks = false;
    assert.equal(merged.a!.eventCreatedAt, 50);
    assert.equal(stored().a.eventCreatedAt, 30);
    assert.ok(![...db.keys()].some((k) => k.endsWith(":lock")));

    // A scan that finds nobody clears nothing.
    assert.deepEqual(Object.keys(await storeSoldierProfiles({})).sort(), ["a", "b"]);
    assert.deepEqual(Object.keys(stored()).sort(), ["a", "b"]);

    // Same for a single profile, and an older event doesn't replace it.
    const p = (eventCreatedAt: number) => ({ pubkey: "c", eventCreatedAt });
    assert.equal(await keepLastProfile("c", undefined), null);
    assert.deepEqual(await keepLastProfile("c", p(10)), p(10));
    assert.deepEqual(await keepLastProfile("c", undefined), p(10));
    assert.deepEqual(await keepLastProfile("c", p(5)), p(10));
    assert.deepEqual(await keepLastProfile("c", p(20)), p(20));
  } finally {
    globalThis.fetch = realFetch;
  }
});
