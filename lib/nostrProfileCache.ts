/**
 * Server-only cached fetcher for kind:0 Nostr profile metadata.
 *
 * Mirrors `lib/nostrProfile.ts` (which is "use client") but runs in server
 * components and uses Next 16's `"use cache"` so each pubkey's metadata is
 * fetched once per cache window. Per-pubkey cacheTag means a future
 * revalidate endpoint can bust a single profile.
 */

import { cacheLife, cacheTag } from "next/cache";
import { DEFAULT_RELAYS } from "./nostrRelayConfig";
import { NOSTR_SOLDIERS_RANKING_TAG, nostrProfileTag } from "./nostrCacheTags";
import {
  UPSTASH_KEYS,
  UPSTASH_TTL,
  upstashEval,
  upstashGet,
  upstashReadThrough,
} from "./upstashCache";

export type CachedNostrProfile = {
  pubkey: string;
  name?: string;
  display_name?: string;
  picture?: string;
  banner?: string;
  about?: string;
  nip05?: string;
  lud16?: string;
  website?: string;
  eventCreatedAt: number;
};

export type CachedNostrProfiles = Record<string, CachedNostrProfile>;

type IncomingEvent = {
  pubkey: string;
  content: string;
  created_at: number;
};

function parseProfileEvent(ev: IncomingEvent): CachedNostrProfile | null {
  try {
    const parsed = JSON.parse(ev.content) as Record<string, unknown>;
    const str = (v: unknown) =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;
    return {
      pubkey: ev.pubkey,
      name: str(parsed.name),
      display_name:
        str(parsed.display_name) ?? str(parsed.displayName),
      picture: str(parsed.picture),
      banner: str(parsed.banner),
      about: str(parsed.about),
      nip05: str(parsed.nip05),
      lud16: str(parsed.lud16),
      website: str(parsed.website),
      eventCreatedAt: ev.created_at,
    };
  } catch {
    return null;
  }
}

/** Newest kind:0 per pubkey, in a single relay subscription. */
async function rawFetchProfiles(
  pubkeys: string[],
  timeoutMs = 3500,
): Promise<CachedNostrProfiles> {
  const { SimplePool } = await import("nostr-tools/pool");
  const pool = new SimplePool();
  const latest = new Map<string, IncomingEvent>();

  const closer = pool.subscribe(
    DEFAULT_RELAYS,
    { kinds: [0], authors: pubkeys },
    {
      onevent(ev: IncomingEvent) {
        const prev = latest.get(ev.pubkey);
        if (!prev || ev.created_at > prev.created_at) latest.set(ev.pubkey, ev);
      },
      oneose() {
        /* timeout-driven */
      },
    },
  );

  await new Promise((r) => setTimeout(r, timeoutMs));
  try {
    closer.close();
  } catch {
    /* noop */
  }
  try {
    pool.close(DEFAULT_RELAYS);
  } catch {
    /* noop */
  }

  const profiles: CachedNostrProfiles = {};
  for (const ev of latest.values()) {
    const profile = parseProfileEvent(ev);
    if (profile) profiles[ev.pubkey] = profile;
  }
  return profiles;
}

type StoredProfiles = { fetchedAt: number; profiles: CachedNostrProfiles };

/** ARGV: scanned profiles (JSON), now (ms), TTL (s). Returns the merged map. */
const MERGE_NEWEST_LUA = `
local stored = redis.call('GET', KEYS[1])
local profiles = stored and cjson.decode(stored).profiles or {}
for pubkey, profile in pairs(cjson.decode(ARGV[1])) do
  local prev = profiles[pubkey]
  if not prev or profile.eventCreatedAt >= prev.eventCreatedAt then
    profiles[pubkey] = profile
  end
end
if next(profiles) then
  local value = cjson.encode({ fetchedAt = tonumber(ARGV[2]), profiles = profiles })
  redis.call('SET', KEYS[1], value, 'EX', ARGV[3])
end
return cjson.encode(profiles)
`;

/**
 * Merge a scan over the stored copy, newest event wins. Finding nothing never
 * clears what we had: relays time out and prune old events. Runs inside Redis so
 * overlapping or delayed refreshes can't undo a newer profile.
 */
async function mergeStoredProfiles(
  key: string,
  fresh: CachedNostrProfiles,
  ttlSeconds: number,
): Promise<CachedNostrProfiles> {
  const merged = await upstashEval<CachedNostrProfiles>(MERGE_NEWEST_LUA, key, [
    JSON.stringify(fresh),
    String(Date.now()),
    String(ttlSeconds),
  ]).catch(() => null);
  return merged ?? fresh;
}

/** Same rule as the script, for when Redis couldn't run it. */
export function newestProfiles(
  stored: CachedNostrProfiles | undefined,
  fresh: CachedNostrProfiles,
): CachedNostrProfiles {
  const out = { ...stored };
  for (const [pubkey, profile] of Object.entries(fresh)) {
    if (!(out[pubkey]?.eventCreatedAt > profile.eventCreatedAt)) {
      out[pubkey] = profile;
    }
  }
  return out;
}

/** The scanned profile, or the last one we ever saw if the scan missed it. */
export async function keepLastProfile(
  pubkey: string,
  fresh: CachedNostrProfile | undefined,
): Promise<CachedNostrProfile | null> {
  const key = UPSTASH_KEYS.profileLast(pubkey);
  // Plain read on a miss: only finding the profile renews its TTL.
  const profiles = fresh
    ? await mergeStoredProfiles(key, { [pubkey]: fresh }, UPSTASH_TTL.profileLast)
    : (await upstashGet<StoredProfiles>(key))?.profiles;
  return profiles?.[pubkey] ?? null;
}

export async function getCachedNostrProfile(
  pubkey: string,
): Promise<CachedNostrProfile | null> {
  "use cache";
  cacheLife("days");
  cacheTag(nostrProfileTag(pubkey));
  return upstashReadThrough(
    UPSTASH_KEYS.profile(pubkey),
    UPSTASH_TTL.profile,
    async () => {
      const found = await rawFetchProfiles([pubkey]).catch(
        (): CachedNostrProfiles => ({}),
      );
      return keepLastProfile(pubkey, found[pubkey]);
    },
  );
}

/** Two warm-cron periods, so readers only scan when the cron isn't running. */
const SOLDIER_PROFILES_FRESH_MS = 10 * 60 * 1000;

export function storeSoldierProfiles(
  fresh: CachedNostrProfiles,
): Promise<CachedNostrProfiles> {
  return mergeStoredProfiles(
    UPSTASH_KEYS.soldierProfiles,
    fresh,
    UPSTASH_TTL.durable,
  );
}

/** Rescan the soldiers' kind:0 profiles and write them through to Upstash. */
export async function refreshSoldierProfiles(
  pubkeys: string[],
): Promise<CachedNostrProfiles> {
  if (pubkeys.length === 0) return {};
  return storeSoldierProfiles(
    await rawFetchProfiles(pubkeys).catch((): CachedNostrProfiles => ({})),
  );
}

/** Profiles of every soldier with a pubkey. Pass `pubkeys` sorted (cache key). */
export async function getCachedSoldierProfiles(
  pubkeys: string[],
): Promise<CachedNostrProfiles> {
  "use cache";
  cacheLife("nostr");
  cacheTag(NOSTR_SOLDIERS_RANKING_TAG);
  const stored = await upstashGet<StoredProfiles>(
    UPSTASH_KEYS.soldierProfiles,
  );
  if (stored && Date.now() - stored.fetchedAt < SOLDIER_PROFILES_FRESH_MS) {
    return stored.profiles;
  }
  // Merged with what we just read: if Redis fails mid-refresh the result is only
  // what this scan found.
  return newestProfiles(stored?.profiles, await refreshSoldierProfiles(pubkeys));
}
