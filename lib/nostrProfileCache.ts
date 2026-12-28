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
  upstashAcquireLock,
  upstashGet,
  upstashGetOrThrow,
  upstashReadThrough,
  upstashReleaseLock,
  upstashSet,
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

/**
 * Newest of the scanned profile and the last one stored. Finding nothing never
 * clears what we had: relays time out and prune old events.
 */
export async function keepLastProfile(
  pubkey: string,
  fresh: CachedNostrProfile | undefined,
): Promise<CachedNostrProfile | null> {
  const key = UPSTASH_KEYS.profileLast(pubkey);
  const last = await upstashGet<CachedNostrProfile>(key);
  if (!fresh || (last && last.eventCreatedAt > fresh.eventCreatedAt)) {
    return last;
  }
  await upstashSet(key, fresh, UPSTASH_TTL.profileLast);
  return fresh;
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

type StoredSoldierProfiles = { fetchedAt: number; profiles: CachedNostrProfiles };

/** Two warm-cron periods, so readers only scan when the cron isn't running. */
const SOLDIER_PROFILES_FRESH_MS = 10 * 60 * 1000;

/**
 * Merge a scan over the stored copy, newest event wins, and write it back: a
 * relay timeout must not drop a profile we already had and flip the soldier
 * back to old data. The lock covers read → write so an overlapping refresh
 * can't undo a newer profile; without it (or if the read fails) nothing is
 * written and the next refresh catches up.
 */
export async function storeSoldierProfiles(
  fresh: CachedNostrProfiles,
): Promise<CachedNostrProfiles> {
  const locked = await upstashAcquireLock(
    UPSTASH_KEYS.soldierProfilesLock,
    30,
    false,
  );
  try {
    const stored = await upstashGetOrThrow<StoredSoldierProfiles>(
      UPSTASH_KEYS.soldierProfiles,
    );
    const profiles: CachedNostrProfiles = { ...stored?.profiles };
    for (const [pubkey, profile] of Object.entries(fresh)) {
      const prev = profiles[pubkey];
      if (!prev || profile.eventCreatedAt >= prev.eventCreatedAt) {
        profiles[pubkey] = profile;
      }
    }
    if (locked && Object.keys(profiles).length > 0) {
      await upstashSet(
        UPSTASH_KEYS.soldierProfiles,
        { fetchedAt: Date.now(), profiles },
        UPSTASH_TTL.durable,
      );
    }
    return profiles;
  } catch {
    return fresh;
  } finally {
    if (locked) await upstashReleaseLock(UPSTASH_KEYS.soldierProfilesLock);
  }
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
  const stored = await upstashGet<StoredSoldierProfiles>(
    UPSTASH_KEYS.soldierProfiles,
  );
  if (stored && Date.now() - stored.fetchedAt < SOLDIER_PROFILES_FRESH_MS) {
    return stored.profiles;
  }
  // Spread over what we just read: if Redis fails mid-refresh the result is only
  // what this scan found.
  return { ...stored?.profiles, ...(await refreshSoldierProfiles(pubkeys)) };
}
