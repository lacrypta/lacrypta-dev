import assert from "node:assert/strict";
import test from "node:test";
import { computeRanking, withNostrProfile } from "../lib/soldiers";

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
