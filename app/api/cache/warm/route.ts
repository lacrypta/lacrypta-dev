import { type NextRequest, NextResponse } from "next/server";
import { getFreshNostrSubmissionsSnapshot } from "@/lib/nostrCache";
import { refreshSoldierProfiles } from "@/lib/nostrProfileCache";
import { getSoldierRoster, soldierPubkeys } from "@/lib/soldiers";
import {
  isUpstashEnabled,
  UPSTASH_KEYS,
  UPSTASH_TTL,
  upstashSet,
} from "@/lib/upstashCache";
import {
  getProjectRegistryState,
  refreshProjectRedirectMap,
  registryEntryForProject,
  syncProjectRegistry,
} from "@/lib/projectRegistry";

/**
 * Cache warming endpoint. Rescans the relays and writes the snapshot through to
 * Upstash so the ~6s scan happens here, on a schedule, instead of inside the
 * first user or crawler request that finds the cache cold.
 *
 * Deliberately does NOT expire any Next cache tag: pages stay on their own
 * stale-while-revalidate cycle, and when one does regenerate it reads a warm
 * Upstash key. Expiring tags here would force a re-render every five minutes
 * for no freshness gain.
 *
 * It DOES run the registry sync: `/api/nostr/refresh`'s `after()` hook is the
 * only other trigger, and clients call that route only when they spot an event
 * NEWER than the server snapshot — which this cron keeps fresh, starving that
 * trigger. Without the sync here, new projects never get slugs (the registry
 * once sat unpublished for days). `syncProjectRegistry` is fully self-guarded
 * (env gates, 5-min throttle, write lock, append-only fresh-read checks) and
 * no-ops when there is nothing to register.
 *
 * Scheduled from `vercel.json`. Vercel Cron sends `Authorization: Bearer
 * $CRON_SECRET` automatically once CRON_SECRET is set on the project. Hobby
 * projects only get daily crons — on that plan, drive this from an Upstash
 * QStash schedule (same URL, same header) instead.
 */
export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET no configurado." },
      { status: 503 },
    );
  }
  if (req.headers.get("authorization") !== `Bearer ${expected}`) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401 },
    );
  }

  if (!isUpstashEnabled()) {
    // Without the shared cache there is nothing to warm — a scan here would
    // only heat this one instance's memory and be discarded.
    return NextResponse.json({
      ok: true,
      warmed: false,
      reason: "upstash-disabled",
    });
  }

  const startedAt = Date.now();
  const snapshot = await getFreshNostrSubmissionsSnapshot();

  // Refresh the durable per-project copies for REGISTERED projects straight from
  // the snapshot we just scanned (no extra relay calls) so a registered project
  // keeps a warm backend copy — the copy the resolver falls back to when a
  // thinly-propagated event misses the broad scan. Only registered projects get
  // one; unregistered ids resolve fine from the snapshot itself.
  const registry = await getProjectRegistryState();
  let durableWrites = 0;
  for (const project of snapshot.projects) {
    if (registryEntryForProject(registry, project)) {
      // Key on the lowercased id — the resolver reads durable copies lowercased.
      await upstashSet(
        UPSTASH_KEYS.projectDurable(project.id.toLowerCase()),
        project,
        UPSTASH_TTL.durable,
      );
      durableWrites++;
    }
  }

  // Keep soldiers' names/avatars in step with their Nostr profiles.
  const soldierProfiles = await refreshSoldierProfiles(
    soldierPubkeys(await getSoldierRoster()),
  );

  // Keep the edge redirect map (id/old-slug → canonical slug) fresh so
  // middleware 308s legacy `/projects/<id>` URLs even without a registration.
  await refreshProjectRedirectMap();

  // Register any new projects (assign slugs + republish the registry event).
  // Self-guarded and swallow-on-error — a failed attempt retries next tick.
  await syncProjectRegistry();

  return NextResponse.json({
    ok: true,
    warmed: snapshot.projects.length > 0,
    projects: snapshot.projects.length,
    durableWrites,
    soldierProfiles: Object.keys(soldierProfiles).length,
    registrySyncAttempted: true,
    generatedAt: snapshot.generatedAt,
    elapsedMs: Date.now() - startedAt,
  });
}
