/**
 * Server-only cached Nostr fetchers. Backs the sitemap, dynamic OG images,
 * and the SSR-rendered hackathon project page.
 *
 * Intentionally self-contained — `lib/userProjects.ts` is a "use client"
 * module and cannot be imported from server code. The relay subscription
 * + parser duplicated here is deliberately minimal (SEO-relevant fields
 * only); the canonical client-side version still owns publish/sign/cache.
 */

import { cacheLife, cacheTag } from "next/cache";
import { DEFAULT_RELAYS } from "./nostrRelayConfig";
import type { ProjectStatus } from "./hackathons";
import { projectMatchesIdentifier } from "./projectIdentity";
import {
  NOSTR_LEGACY_SUBMISSIONS_TAG,
  NOSTR_PROJECTS_TAG,
  nostrProjectByIdTag,
} from "./nostrCacheTags";
import {
  UPSTASH_KEYS,
  UPSTASH_TTL,
  upstashGet,
  upstashReadThrough,
  upstashSet,
} from "./upstashCache";

const PROJECT_KIND = 30078;
const PROJECT_TAG = "lacrypta-dev-project";
const PROJECT_D_PREFIX = "lacrypta.dev:project:";
export const NOSTR_SUBMISSIONS_TAG = NOSTR_LEGACY_SUBMISSIONS_TAG;
export { NOSTR_PROJECTS_TAG };

const TOP10_RELAYS = DEFAULT_RELAYS;

type IncomingEvent = {
  id: string;
  pubkey: string;
  content: string;
  tags: string[][];
  created_at: number;
};

export type CachedNostrTeamMember = {
  name: string;
  role: string;
  pubkey?: string;
  nip05?: string;
  github?: string;
  picture?: string;
};

export type CachedNostrProject = {
  id: string;
  /** Canonical URL slug from the project registry, attached after fetch by
   *  `lib/projectResolver.ts:attachProjectSlugs` — never parsed from events. */
  slug?: string;
  name: string;
  description: string;
  hackathon: string | null;
  status: ProjectStatus;
  team: CachedNostrTeamMember[];
  logo?: string;
  cover?: string;
  images?: string[];
  thumbs?: string[];
  videos?: string[];
  repo?: string;
  demo?: string;
  tech?: string[];
  createdAt: number;
  updatedAt: number;
  author: string;
  eventId: string;
  eventCreatedAt: number;
  submittedAt?: string;
};

export type CachedNostrSubmissionsSnapshot = {
  projects: CachedNostrProject[];
  generatedAt: string;
  relays: string[];
};

function parseTeam(raw: unknown): CachedNostrTeamMember[] {
  if (!Array.isArray(raw)) return [];
  const out: CachedNostrTeamMember[] = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const rec = m as Record<string, unknown>;
    const str = (v: unknown) =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;
    const nip05 = str(rec.nip05);
    const pubkey = str(rec.pubkey);
    const name = str(rec.name) ?? (nip05 ? nip05.split("@")[0] : undefined);
    if (!name && !nip05 && !pubkey) continue;
    out.push({
      name: name ?? "",
      role: str(rec.role) ?? "Builder",
      nip05,
      pubkey,
      github: str(rec.github),
      picture: str(rec.picture),
    });
  }
  return out;
}

function parseEvent(ev: IncomingEvent): CachedNostrProject | null {
  const dTag = ev.tags.find((t) => t[0] === "d")?.[1];
  if (!dTag || !dTag.startsWith(PROJECT_D_PREFIX)) return null;
  const hasTag = ev.tags.some((t) => t[0] === "t" && t[1] === PROJECT_TAG);
  if (!hasTag) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(ev.content) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  const arr = (v: unknown) =>
    Array.isArray(v)
      ? v.map((x) => String(x)).filter(Boolean)
      : undefined;

  const name = str(parsed.name);
  if (!name) return null;

  const id =
    str(parsed.id) ??
    (dTag.startsWith(PROJECT_D_PREFIX)
      ? dTag.slice(PROJECT_D_PREFIX.length)
      : ev.id);

  const hackathon =
    str(parsed.hackathon) ??
    ev.tags.find((t) => t[0] === "h")?.[1] ??
    null;

  const allowedStatuses: ProjectStatus[] = [
    "idea",
    "building",
    "submitted",
    "finalist",
    "winner",
    "official",
    "archived",
  ];
  const rawStatus = str(parsed.status);
  const status: ProjectStatus = allowedStatuses.includes(
    rawStatus as ProjectStatus,
  )
    ? (rawStatus as ProjectStatus)
    : hackathon
      ? "submitted"
      : "building";

  return {
    id,
    name,
    description: str(parsed.description) ?? "",
    hackathon,
    status,
    team: parseTeam(parsed.team),
    logo: str(parsed.logo) ?? str(parsed.picture),
    cover: str(parsed.cover) ?? str(parsed.banner),
    images: arr(parsed.images) ?? arr(parsed.screenshots),
    thumbs: arr(parsed.thumbs) ?? arr(parsed.thumbnails),
    videos: arr(parsed.videos),
    repo: str(parsed.repo),
    demo: str(parsed.demo) ?? str(parsed.url),
    tech: arr(parsed.tech) ?? arr(parsed.tags),
    createdAt: Number(parsed.createdAt ?? ev.created_at),
    updatedAt: Number(parsed.updatedAt ?? ev.created_at),
    author: ev.pubkey,
    eventId: ev.id,
    eventCreatedAt: ev.created_at,
    submittedAt: str(parsed.submittedAt),
  };
}

async function rawFetchAllProjects(
  timeoutMs = 6000,
): Promise<CachedNostrProject[]> {
  const { SimplePool } = await import("nostr-tools/pool");
  const pool = new SimplePool();
  const events = new Map<string, IncomingEvent>();

  const closer = pool.subscribe(
    TOP10_RELAYS,
    { kinds: [PROJECT_KIND], "#t": [PROJECT_TAG] },
    {
      onevent(ev: IncomingEvent) {
        const dTag = ev.tags.find((t) => t[0] === "d")?.[1];
        if (!dTag) return;
        const key = `${ev.pubkey}|${dTag}`;
        const prev = events.get(key);
        if (!prev || ev.created_at > prev.created_at) events.set(key, ev);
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
    pool.close(TOP10_RELAYS);
  } catch {
    /* noop */
  }

  return [...events.values()]
    .map(parseEvent)
    .filter(
      (p): p is CachedNostrProject => p !== null && p.status !== "archived",
    )
    .sort((a, b) => b.eventCreatedAt - a.eventCreatedAt);
}

// ponytail: fixed grace window; a relay slower than this can still lose its
// newer version. Wait for every EOSE instead if that ever matters more than SSR latency.
const LOOKUP_GRACE_MS = 1000;

/**
 * Targeted lookup of a single project by its NIP-78 `d` tag, straight from the
 * relays. The broad snapshot ({@link rawFetchAllProjects}) is one 6s scan for
 * *every* `lacrypta-dev-project` event across all relays; a thinly-propagated
 * event (published to only a couple of relays) can miss that window and leave
 * the shared snapshot without it. A `#d` filter is tiny and indexed, so relays
 * answer it near-instantly — this makes resolving a known project id
 * deterministic instead of dependent on the broad scan landing every event.
 *
 * Relays disagree: one may still hold an active version whose archive only
 * reached the others. So the first active event does not win — it opens a short
 * grace window ({@link LOOKUP_GRACE_MS}) for the other relays, and the newest version
 * *per author* decides, archives included. Per author because a `#d` is not
 * owner-exclusive: a stranger's archive must never hide someone else's project.
 */
export async function rawFetchProjectByDTag(
  projectId: string,
  timeoutMs = 4500,
  /**
   * When set, restrict the query to events signed by this pubkey. Ownership
   * checks pass it so a stranger who republishes a colliding `#d` under their
   * own key can't masquerade as the project (a `#d` is NOT owner-exclusive for
   * a NIP-33 replaceable event — one exists per (pubkey, d-tag)).
   */
  author?: string,
): Promise<CachedNostrProject | null> {
  const { SimplePool } = await import("nostr-tools/pool");
  const pool = new SimplePool();
  const dTag = `${PROJECT_D_PREFIX}${projectId}`;
  const filter = author
    ? {
        kinds: [PROJECT_KIND],
        "#d": [dTag],
        "#t": [PROJECT_TAG],
        authors: [author],
      }
    : { kinds: [PROJECT_KIND], "#d": [dTag], "#t": [PROJECT_TAG] };
  const newestByAuthor = new Map<string, CachedNostrProject>();

  await new Promise<void>((resolve) => {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let closer: { close: () => void } | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(graceTimer);
      try {
        closer?.close();
      } catch {
        /* noop */
      }
      resolve();
    };
    const hardTimer = setTimeout(finish, timeoutMs);

    closer = pool.subscribe(
      TOP10_RELAYS,
      filter,
      {
        onevent(ev: IncomingEvent) {
          const parsed = parseEvent(ev);
          // Skip unparseable events (never let a malformed first responder mask
          // a valid one). Defense in depth: also drop an event whose pubkey
          // doesn't match a requested author (relays should honor the filter).
          if (!parsed) return;
          if (author && parsed.author !== author) return;
          const prev = newestByAuthor.get(parsed.author);
          if (!prev || parsed.eventCreatedAt > prev.eventCreatedAt) {
            newestByAuthor.set(parsed.author, parsed);
          }
          // An archive alone keeps waiting: it may be a stranger's.
          if (parsed.status !== "archived") {
            graceTimer ??= setTimeout(finish, LOOKUP_GRACE_MS);
          }
        },
        // Fires once every relay answered or failed: nothing left to wait for.
        oneose: finish,
      },
    );
  });

  try {
    pool.close(TOP10_RELAYS);
  } catch {
    /* noop */
  }

  return (
    [...newestByAuthor.values()]
      .filter((p) => p.status !== "archived")
      .sort((a, b) => b.eventCreatedAt - a.eventCreatedAt)[0] ?? null
  );
}

/**
 * Cached direct lookup for `resolveProjectParam`'s miss path. Keyed per id (its
 * own `cacheTag`). Uses the short `nostrLookup` profile, not `nostr`: a hit is
 * stable, but a transient not-found must NOT be pinned for the 5-minute `nostr`
 * window — that would re-strand exactly the thinly-propagated project this path
 * exists to rescue. The short revalidate lets the next visit retry, and it also
 * bounds repeated relay fan-out for a hammered bogus id.
 *
 * The queried `#d` tag is the authoritative project id, so the result's `id` is
 * pinned to it: a malformed or poisoned `content.id` must never redirect the
 * canonical URL to a slug that then resolves to nothing.
 *
 * Upstash absorbs the miss path across instances. A not-found is never written
 * (see `upstashReadThrough`), so a project that propagates to the relays a
 * moment later is picked up on the next lookup rather than pinned absent.
 */
export async function getNostrProjectByIdDirect(
  projectId: string,
): Promise<CachedNostrProject | null> {
  "use cache";
  cacheLife("nostrLookup");
  cacheTag(NOSTR_PROJECTS_TAG);
  cacheTag(nostrProjectByIdTag(projectId));
  return upstashReadThrough(
    UPSTASH_KEYS.projectById(projectId),
    UPSTASH_TTL.lookup,
    async () => {
      try {
        const project = await rawFetchProjectByDTag(projectId);
        return project ? { ...project, id: projectId } : null;
      } catch {
        return null;
      }
    },
  );
}

/**
 * Resolve a project by id and NEVER return `null` for one we've cached durably.
 *
 * The guarantee the `/projects/<slug>` page needs: a registered project must
 * always render, even when the broad snapshot missed it and a live `#d` scan
 * times out (thin relay propagation — the original "Proyecto no encontrado"
 * class of bug). Order:
 *   1. `getNostrProjectByIdDirect` — cached read-through → live `#d` relay scan
 *      on a miss. This is the freshness path; relays only ever bring newer data.
 *   2. On a miss, fall back to the durable Upstash copy written at registration
 *      / targeted refetch / cache warm.
 *
 * The read path deliberately does NOT write the durable copy — that would add a
 * Redis write to every resolve. Durable copies are (re)written only where we
 * KNOW we hold an authoritative project (see the registry route, the targeted
 * refresh branch, and the warm cron), and the year-long TTL bridges the gaps.
 */
export async function getProjectWithDurableFallback(
  projectId: string,
  /**
   * When the caller knows who the project SHOULD belong to (a registered
   * project's registry-recorded author), pass it: any cached copy whose author
   * doesn't match is discarded. This stops a poisoned copy — e.g. a stranger's
   * colliding `#d` event that slipped into the short-lived lookup key or a
   * durable key — from being served at the victim's canonical URL.
   */
  expectedAuthor?: string,
): Promise<CachedNostrProject | null> {
  const authorOk = (p: CachedNostrProject | null): p is CachedNostrProject =>
    !!p && (!expectedAuthor || p.author === expectedAuthor);

  const direct = await getNostrProjectByIdDirect(projectId);
  if (authorOk(direct)) return direct;
  const durable = await upstashGet<CachedNostrProject>(
    UPSTASH_KEYS.projectDurable(projectId),
  );
  return authorOk(durable) ? durable : null;
}

async function buildSubmissionsSnapshot(): Promise<
  CachedNostrSubmissionsSnapshot
> {
  try {
    return {
      projects: await rawFetchAllProjects(),
      generatedAt: new Date().toISOString(),
      relays: TOP10_RELAYS,
    };
  } catch {
    return {
      projects: [],
      generatedAt: new Date().toISOString(),
      relays: TOP10_RELAYS,
    };
  }
}

/**
 * An empty snapshot is indistinguishable from "every relay timed out", so it is
 * never persisted: pinning "no projects" into the shared cache would blank the
 * project pages of every instance for the whole TTL.
 */
function snapshotIsCacheable(
  snapshot: CachedNostrSubmissionsSnapshot,
): boolean {
  return snapshot.projects.length > 0;
}

/**
 * Single source of truth — every consumer below filters this list.
 * Caching once here means N consumers share a single relay round-trip.
 *
 * Two tiers: `"use cache"` serves warm renders from the process/Data Cache,
 * and Upstash catches the cold ones (deploys, new instances, tag expiry) so the
 * 6s relay scan runs at most once per TTL across the whole fleet.
 */
async function getSubmissionsSnapshotCached(): Promise<
  CachedNostrSubmissionsSnapshot
> {
  "use cache";
  cacheLife("nostr");
  cacheTag(NOSTR_PROJECTS_TAG);
  cacheTag(NOSTR_SUBMISSIONS_TAG);
  return upstashReadThrough(
    UPSTASH_KEYS.submissionsSnapshot,
    UPSTASH_TTL.snapshot,
    buildSubmissionsSnapshot,
    { shouldCache: snapshotIsCacheable },
  );
}

export async function getNostrSubmissionsSnapshot(): Promise<
  CachedNostrSubmissionsSnapshot
> {
  return getSubmissionsSnapshotCached();
}

/**
 * Bypasses both cache tiers and scans the relays, then writes the result back
 * to Upstash. Callers are the read-your-writes paths (`/api/nostr/refresh`,
 * registry sync, ranking publish) — refreshing the shared cache here means the
 * `"use cache"` re-render they trigger lands on a warm key instead of paying
 * the scan a second time.
 *
 * Only ever called from route handlers / `after()`, never inside `"use cache"`.
 */
export async function getFreshNostrSubmissionsSnapshot(): Promise<
  CachedNostrSubmissionsSnapshot
> {
  const snapshot = await buildSubmissionsSnapshot();
  if (snapshotIsCacheable(snapshot)) {
    await upstashSet(
      UPSTASH_KEYS.submissionsSnapshot,
      snapshot,
      UPSTASH_TTL.snapshot,
    );
  }
  return snapshot;
}

async function getAllSubmissionsCached(): Promise<CachedNostrProject[]> {
  const snapshot = await getSubmissionsSnapshotCached();
  return snapshot.projects;
}

export async function getNostrHackathonSubmissions(
  hackathonId: string,
): Promise<CachedNostrProject[]> {
  const all = await getAllSubmissionsCached();
  return all.filter((p) => p.hackathon === hackathonId);
}

export async function getNostrProject(
  hackathonId: string,
  projectId: string,
): Promise<CachedNostrProject | null> {
  const all = await getAllSubmissionsCached();
  return (
    all.find(
      (p) => p.hackathon === hackathonId && projectMatchesIdentifier(p, projectId),
    ) ?? null
  );
}

/**
 * Look up a single project by its author pubkey + local id, regardless of
 * hackathon assignment. Backs the standalone `/projects/<pubkey>/<id>` page
 * so it renders from the same cached relay snapshot instead of relying on a
 * fragile browser-side relay fetch.
 */
export async function getNostrProjectByAuthor(
  pubkey: string,
  projectId: string,
): Promise<CachedNostrProject | null> {
  const all = await getAllSubmissionsCached();
  return (
    all.find(
      (p) => p.author === pubkey && projectMatchesIdentifier(p, projectId),
    ) ?? null
  );
}

export async function getAllNostrSubmissionsForSitemap(): Promise<
  CachedNostrProject[]
> {
  return getAllSubmissionsCached();
}
