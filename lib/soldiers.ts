/**
 * Server-only roster builder for the /soldados page.
 *
 * Merges curated team members from `lib/projects.ts` with community Nostr
 * submissions (`lib/nostrCache.ts`). No new relay round-trip — reuses the
 * cached `getAllNostrSubmissionsForSitemap()` so this page invalidates on
 * the same `nostr:hackathon-submissions` tag as everything else.
 */

import { cacheLife, cacheTag } from "next/cache";
import { decode } from "nostr-tools/nip19";
import { PROJECTS, type TeamMember } from "./projects";
import { allProjects } from "./hackathons";
import {
  getAllNostrSubmissionsForSitemap,
  type CachedNostrProject,
  type CachedNostrTeamMember,
} from "./nostrCache";
import {
  publicSoldierSlug,
  soldierProfileSlugAliases,
} from "./soldierProfileLinks";
import {
  NOSTR_LEGACY_SUBMISSIONS_TAG,
  NOSTR_PROJECTS_TAG,
} from "./nostrCacheTags";
import { getCachedSoldiersRankingSnapshot } from "./nostrSoldiersCache";
import {
  getCachedSoldierProfiles,
  type CachedNostrProfile,
} from "./nostrProfileCache";
import reportsData from "@/data/hackathons/reports.json";

type ReportEntry = {
  position?: number;
  finalScore?: number;
};
type ReportsByHackathon = Record<string, Record<string, ReportEntry>>;
const REPORTS = reportsData as unknown as ReportsByHackathon;

// Position → points (1° gives 10 down to 6° giving 1; 0 below).
const POSITION_POINTS: Record<number, number> = {
  1: 10,
  2: 7,
  3: 5,
  4: 3,
  5: 2,
  6: 1,
};
const POINTS_PER_PROJECT = 0;
const POINTS_PER_HACKATHON = 1;

const SOLDIER_ALIAS_GROUPS: string[][] = [
  [
    "gh:analiaacostaok",
    "pk:507fc20a0a9c6c661b4b3a600ef4f2545359fa0425689991f8edebae74c0dd02",
    "nip05:anix@hodl.ar",
    "name:anix",
  ],
  [
    "gh:burgos247",
    "pk:afc8a6df0841909c981c7c5a5536e562cbd5ff5bb22beb8357f3f2798465e4dc",
    "nip05:burgos@primal.net",
    "name:burgos",
  ],
  [
    "gh:fchurca",
    "pk:4330e5b786c7899c19f55316eaa579496f3907c09d6d048cb8c0ef3d3bd5b257",
    "nip05:fred@hodl.ar",
    "name:fred",
  ],
  [
    "gh:warrior-lai",
    "pk:a78a391888c6a7a2e114ad66dc0e473b9f561734c7f098c9552b2e5bb840d26c",
    "name:abstract-lai",
    "name:lai",
  ],
  [
    "gh:lalo1821",
    "pk:96709186f836c901525cac72773ece5e646efe72a26fbca2e73c49f9f5f91b7e",
    "name:lalo",
    "name:lalo1821",
  ],
  [
    "gh:pizza-wder",
    "nip05:wder@bitbybit.com.ar",
    "name:wander",
    "name:wder",
  ],
  [
    "gh:lo0ker-noma",
    "pk:51d31de55347780bb2aa36887142b46cb3e98eed2e5352adab5926168c307e90",
    "name:lo0ker-noma",
    "name:looker",
  ],
  [
    "gh:negr087",
    "pk:20d29810d6a5f92b045ade02ebbadc9036d741cc686b00415c42b4236fe4ad2f",
    "nip05:negr0@hodl.ar",
    "name:negr0",
  ],
  [
    "gh:landaverdend",
    "pk:f7672a4cc1bf23ebe9519f88e74b41aa4f648981bb1dbe918a2b00a9b1bc78de",
    "name:landaverdend",
    "name:nic-o",
  ],
  [
    "gh:soyezequiel",
    "pk:7c45dcfb2e93594ce43bc2b16fd29b3c38ba0daf42ae8561fe6f0353892b7df4",
    "nip05:naranja@coinos.io",
    "name:naranja",
  ],
  [
    "gh:fabricio333",
    "name:llopo",
    "name:fabricio",
  ],
];

export type SoldierProjectRef = {
  hackathonId: string | null;
  projectId: string;
  projectName: string;
  role: string;
  source: "curated" | "nostr";
  position?: number;
  positionPoints: number;
  /**
   * Carried for dedupe — Nostr re-submissions sometimes use a different
   * presentation name than the curated entry (e.g. "Scammer & Come
   * Empanadas Detector" vs "NOSTR identity hub") but the same repo URL.
   */
  repo?: string;
  /**
   * Nostr author pubkey (hex). Only set when source === "nostr"; used to
   * build the per-project page link `/projects/<author>/<projectId>` when
   * the project isn't tied to a hackathon.
   */
  authorPubkey?: string;
};

export type SoldierScoreBreakdown = {
  hackathons: number;
  projects: number;
  positions: number;
  total: number;
};

export type Soldier = {
  id: string;
  slug: string;
  name: string;
  github?: string;
  pubkey?: string;
  nip05?: string;
  picture?: string;
  /** From the live kind:0 profile; never part of the published ranking. */
  banner?: string;
  hasNostr: boolean;
  roles: string[];
  projects: SoldierProjectRef[];
  score: number;
  scoreBreakdown: SoldierScoreBreakdown;
};

function toSlug(id: string): string {
  // Pubkey-backed soldiers get bech32 npub slugs (`/soldados/npub1…`);
  // publicSoldierSlug leaves every other id form untouched.
  return publicSoldierSlug(id.replace(/:/g, "-").slice(0, 80));
}

function lookupPosition(
  hackathonId: string | null,
  projectId: string,
): number | undefined {
  if (!hackathonId) return undefined;
  const hReports = REPORTS[hackathonId];
  if (!hReports) return undefined;
  // Case-insensitive match against report project IDs (reports may use
  // different casing, e.g. "SatsParty" vs PROJECTS' "satsparty").
  const idLc = projectId.toLowerCase();
  for (const [rid, entry] of Object.entries(hReports)) {
    if (rid.toLowerCase() === idLc) return entry.position;
  }
  return undefined;
}

function pointsForPosition(position: number | undefined): number {
  if (!position) return 0;
  return POSITION_POINTS[position] ?? 0;
}

function normalizeRepo(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

// Two refs describe the same project when, scoped to the same hackathon,
// they share either:
//   1. a slugified project name — covers Nostr re-submissions that just
//      reformat the name ("Proof of Attendance (HDMP)" vs "Proof of
//      attendance HDMP"), or
//   2. a normalized repo URL — covers re-submissions that change the
//      presentation name entirely ("Scammer & Come Empanadas Detector"
//      vs "NOSTR identity hub", both → Lo0ker-Noma/nostr-identity-hub).
function projectDedupeKeys(ref: SoldierProjectRef): string[] {
  const h = ref.hackathonId ?? "-";
  const out: string[] = [`${h}::name:${slugify(ref.projectName)}`];
  const repo = normalizeRepo(ref.repo);
  if (repo) out.push(`${h}::repo:${repo}`);
  return out;
}

function mergeRefs(
  primary: SoldierProjectRef,
  secondary: SoldierProjectRef,
): SoldierProjectRef {
  // Prefer curated source — its projectId matches `lib/projects.ts` and
  // routes correctly to /hackathons/<id>/<projectId>. Inherit position
  // info and repo URL from whichever ref actually has them.
  const curatedFirst =
    primary.source === "curated"
      ? primary
      : secondary.source === "curated"
        ? secondary
        : primary;
  const other = curatedFirst === primary ? secondary : primary;
  const merged: SoldierProjectRef = { ...curatedFirst };
  if (!merged.position && other.position) {
    merged.position = other.position;
    merged.positionPoints = other.positionPoints;
  }
  if (!merged.repo && other.repo) merged.repo = other.repo;
  if (!merged.authorPubkey && other.authorPubkey)
    merged.authorPubkey = other.authorPubkey;
  return merged;
}

function dedupeProjects(refs: SoldierProjectRef[]): SoldierProjectRef[] {
  // A ref can match an existing group by name OR by repo. After merging,
  // re-register all keys of the merged ref so a later ref that matches
  // either key still collapses into the same group.
  const indexByKey = new Map<string, number>();
  const out: SoldierProjectRef[] = [];
  for (const r of refs) {
    const keys = projectDedupeKeys(r);
    let groupIdx: number | undefined;
    for (const k of keys) {
      const i = indexByKey.get(k);
      if (i !== undefined) {
        groupIdx = i;
        break;
      }
    }
    if (groupIdx === undefined) {
      const idx = out.length;
      out.push(r);
      for (const k of keys) indexByKey.set(k, idx);
    } else {
      const merged = mergeRefs(out[groupIdx]!, r);
      out[groupIdx] = merged;
      for (const k of projectDedupeKeys(merged)) indexByKey.set(k, groupIdx);
    }
  }
  return out;
}

function computeScore(
  refs: SoldierProjectRef[],
): { score: number; breakdown: SoldierScoreBreakdown } {
  const hackathons = new Set<string>();
  let positions = 0;
  for (const r of refs) {
    if (r.hackathonId) hackathons.add(r.hackathonId);
    positions += r.positionPoints;
  }
  const projects = refs.length * POINTS_PER_PROJECT;
  const hk = hackathons.size * POINTS_PER_HACKATHON;
  const total = projects + hk + positions;
  return {
    score: total,
    breakdown: { hackathons: hk, projects, positions, total },
  };
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function keyFor(opts: {
  github?: string;
  pubkey?: string;
  nip05?: string;
  name?: string;
}): string {
  if (opts.github) return `gh:${opts.github.toLowerCase()}`;
  if (opts.pubkey) return `pk:${opts.pubkey.toLowerCase()}`;
  if (opts.nip05) return `nip05:${opts.nip05.toLowerCase()}`;
  if (opts.name) return `name:${slugify(opts.name)}`;
  // Unreachable in practice — parseTeam (lib/nostrCache.ts) drops members
  // with no name/nip05/pubkey, and curated TeamMember requires `name`. Keep
  // a deterministic sentinel so any future regression collapses anon
  // entries into a single soldier instead of generating a new slug per
  // cache cycle (Math.random would 404 external links after revalidation).
  return "anon:_";
}

function pushUnique<T>(arr: T[], item: T) {
  if (!arr.includes(item)) arr.push(item);
}

// Register all known identity keys for `s` in `map` so later lookups by
// any of them (gh / pk / nip05) resolve to the same soldier object. Multiple
// keys may point to the same Soldier instance — the final list dedupes by
// reference.
function indexAliases(s: Soldier, map: Map<string, Soldier>) {
  if (s.github) map.set(`gh:${s.github.toLowerCase()}`, s);
  if (s.pubkey) map.set(`pk:${s.pubkey.toLowerCase()}`, s);
  if (s.nip05) map.set(`nip05:${s.nip05.toLowerCase()}`, s);
  map.set(`name:${slugify(s.name)}`, s);
}

function mergeSoldierIdentity(primary: Soldier, secondary: Soldier): Soldier {
  const nostrFirst = secondary.hasNostr && !primary.hasNostr;
  const target = nostrFirst ? secondary : primary;
  const source = nostrFirst ? primary : secondary;

  target.projects.push(...source.projects);
  for (const role of source.roles) pushUnique(target.roles, role);

  if (source.hasNostr) target.hasNostr = true;
  if (!target.pubkey && source.pubkey) target.pubkey = source.pubkey;
  if (!target.nip05 && source.nip05) target.nip05 = source.nip05;
  if (!target.picture && source.picture) target.picture = source.picture;
  if (!target.github && source.github) target.github = source.github;

  if (source.hasNostr && source.pubkey) {
    target.id = `pk:${source.pubkey}`;
    target.slug = toSlug(target.id);
    target.name = source.name;
    if (source.picture) target.picture = source.picture;
    if (source.nip05) target.nip05 = source.nip05;
  } else if (target.pubkey) {
    target.id = `pk:${target.pubkey}`;
    target.slug = toSlug(target.id);
  }

  return target;
}

function canonicalizeNostrSoldier(s: Soldier, name?: string) {
  if (!s.pubkey) return;
  s.id = `pk:${s.pubkey}`;
  s.slug = toSlug(s.id);
  if (name) s.name = name;
}

function mergeKnownAliases(map: Map<string, Soldier>) {
  for (const group of SOLDIER_ALIAS_GROUPS) {
    const members = [
      ...new Set(group.map((key) => map.get(key)).filter(Boolean)),
    ] as Soldier[];
    if (members.length <= 1) {
      const only = members[0];
      if (only?.hasNostr) canonicalizeNostrSoldier(only);
      if (only) {
        for (const key of group) map.set(key, only);
        indexAliases(only, map);
      }
      continue;
    }

    let primary =
      members.find((s) => s.hasNostr && s.pubkey) ??
      members.find((s) => s.pubkey) ??
      members[0]!;

    for (const member of members) {
      if (member === primary) continue;
      primary = mergeSoldierIdentity(primary, member);
    }

    for (const key of group) map.set(key, primary);
    indexAliases(primary, map);
  }
}

/**
 * The alias table already states who owns a pubkey — set it even when no
 * project carries it, or the soldier can't load their Nostr profile. Also run
 * over published snapshots, which may predate the table entry; scores are kept.
 */
export function withKnownPubkeys(soldiers: Soldier[]): Soldier[] {
  const taken = new Set(soldiers.map((s) => s.pubkey?.toLowerCase()));
  return soldiers.map((s) => {
    if (s.pubkey) return s;
    const keys = new Map<string, Soldier>();
    indexAliases(s, keys);
    const pubkey = SOLDIER_ALIAS_GROUPS.find((g) => g.some((k) => keys.has(k)))
      ?.find((k) => k.startsWith("pk:"))
      ?.slice(3);
    if (!pubkey || taken.has(pubkey)) return s;
    taken.add(pubkey);
    const id = `pk:${pubkey}`;
    return { ...s, pubkey, id, slug: toSlug(id) };
  });
}

function curatedHackathonId(p: (typeof PROJECTS)[number]): string | null {
  // `hackathon` is "foundations" | "identity" | null in lib/projects.ts.
  return p.hackathon ?? null;
}

/**
 * Pure roster builder: merges curated team members (`PROJECTS` + `reports.json`,
 * both static in-tree) with the supplied Nostr submissions, dedupes, scores and
 * sorts. The only dynamic input is `nostrProjects`, so this is deterministic for
 * a given relay snapshot — which is what makes the admin "recompute & publish"
 * flow reproducible (see `app/api/soldiers/ranking/route.ts`).
 */
export function computeRanking(
  nostrProjects: CachedNostrProject[],
): Soldier[] {
  const map = new Map<string, Soldier>();

  // ── Curated pass ──────────────────────────────────────────────────────
  for (const project of PROJECTS) {
    for (const m of project.team as TeamMember[]) {
      const githubLc = m.github?.trim().toLowerCase() || undefined;
      const k = keyFor({ github: githubLc, name: m.name });
      const existing = map.get(k);
      const hackathonId = curatedHackathonId(project);
      const position = lookupPosition(hackathonId, project.id);
      const ref: SoldierProjectRef = {
        hackathonId,
        projectId: project.id,
        projectName: project.name,
        role: m.role,
        source: "curated",
        position,
        positionPoints: pointsForPosition(position),
        repo: project.repo,
      };
      if (existing) {
        existing.projects.push(ref);
        pushUnique(existing.roles, m.role);
        if (!existing.github && githubLc) existing.github = githubLc;
        indexAliases(existing, map);
      } else {
        const created: Soldier = {
          id: k,
          slug: toSlug(k),
          name: m.name,
          github: githubLc,
          hasNostr: false,
          roles: [m.role],
          projects: [ref],
          score: 0,
          scoreBreakdown: { hackathons: 0, projects: 0, positions: 0, total: 0 },
        };
        map.set(k, created);
        indexAliases(created, map);
      }
    }
  }

  // Index curated team members by lowercased project id AND by slugified
  // project name. Nostr re-submissions of an existing project may use a
  // UUID for `id` (different from the curated slug) but a similar `name`,
  // so the name-slug fallback is what actually matches them. When found,
  // we positionally inherit the github handles from the curated team.
  const curatedTeamByProjectKey = new Map<string, TeamMember[]>();
  for (const p of PROJECTS) {
    curatedTeamByProjectKey.set(p.id.toLowerCase(), p.team);
    curatedTeamByProjectKey.set(slugify(p.name), p.team);
  }

  // ── Hackathon-projects pass ───────────────────────────────────────────
  // `lib/projects.ts` PROJECTS is a hand-maintained subset that drifts out of
  // sync with the authoritative per-hackathon files (`data/hackathons/
  // projects-<id>.json`). Those files are the source of truth for teams (incl.
  // testers) and jury positions, so ingest them here — otherwise whole
  // hackathons (e.g. commerce) and their winners go uncounted. Members are
  // matched by the same multi-identity heuristic as the Nostr pass; the final
  // dedupe collapses any project that also came through the PROJECTS pass.
  for (const project of allProjects()) {
    const hackathonId = project.hackathon ?? null;
    const position =
      (project.report?.position ?? lookupPosition(hackathonId, project.id)) ??
      undefined;
    const positionPoints = pointsForPosition(position);

    const curatedTeam =
      curatedTeamByProjectKey.get(project.id.toLowerCase()) ??
      (project.name
        ? curatedTeamByProjectKey.get(slugify(project.name))
        : undefined);
    const sameSizeTeam =
      curatedTeam && curatedTeam.length === project.team.length;

    for (let i = 0; i < project.team.length; i++) {
      const m = project.team[i]!;
      const githubLc = m.github?.trim().toLowerCase() || undefined;
      const pubkeyLc = m.pubkey?.trim().toLowerCase() || undefined;
      const nip05Lc = m.nip05?.trim().toLowerCase() || undefined;
      const nip05LocalLc = nip05Lc?.split("@")[0]?.replace(/[^a-z0-9-]/g, "");
      const nameSlug = m.name ? slugify(m.name) : undefined;
      const inheritedGhLc =
        sameSizeTeam && curatedTeam![i]?.github
          ? curatedTeam![i].github.trim().toLowerCase()
          : undefined;

      const candidates: string[] = [];
      if (githubLc) candidates.push(`gh:${githubLc}`);
      if (inheritedGhLc && inheritedGhLc !== githubLc)
        candidates.push(`gh:${inheritedGhLc}`);
      if (pubkeyLc) candidates.push(`pk:${pubkeyLc}`);
      if (nip05Lc) candidates.push(`nip05:${nip05Lc}`);
      if (
        nip05LocalLc &&
        nip05LocalLc !== githubLc &&
        nip05LocalLc !== inheritedGhLc
      )
        candidates.push(`gh:${nip05LocalLc}`);
      if (
        nameSlug &&
        nameSlug !== githubLc &&
        nameSlug !== inheritedGhLc &&
        nameSlug !== nip05LocalLc
      )
        candidates.push(`gh:${nameSlug}`);
      if (nameSlug) candidates.push(`name:${nameSlug}`);

      let resolvedKey: string | undefined;
      for (const c of candidates) {
        if (map.has(c)) {
          resolvedKey = c;
          break;
        }
      }

      const ref: SoldierProjectRef = {
        hackathonId,
        projectId: project.id,
        projectName: project.name,
        role: m.role,
        source: "curated",
        position,
        positionPoints,
        repo: project.repo,
      };

      if (resolvedKey) {
        const existing = map.get(resolvedKey)!;
        if (!existing.pubkey && pubkeyLc) existing.pubkey = pubkeyLc;
        if (!existing.nip05 && nip05Lc) existing.nip05 = nip05Lc;
        if (!existing.picture && m.picture) existing.picture = m.picture;
        if (!existing.github) {
          const gh = githubLc ?? inheritedGhLc;
          if (gh) existing.github = gh;
        }
        existing.projects.push(ref);
        pushUnique(existing.roles, m.role);
        indexAliases(existing, map);
      } else {
        const k = keyFor({
          github: githubLc ?? inheritedGhLc,
          pubkey: pubkeyLc,
          nip05: nip05Lc,
          name: m.name,
        });
        const created: Soldier = {
          id: k,
          slug: toSlug(k),
          name: m.name,
          github: githubLc ?? inheritedGhLc,
          pubkey: pubkeyLc,
          nip05: nip05Lc,
          picture: m.picture,
          hasNostr: false,
          roles: [m.role],
          projects: [ref],
          score: 0,
          scoreBreakdown: { hackathons: 0, projects: 0, positions: 0, total: 0 },
        };
        map.set(k, created);
        indexAliases(created, map);
      }
    }
  }

  // ── Nostr pass ────────────────────────────────────────────────────────
  for (const project of nostrProjects) {
    const curatedTeam =
      curatedTeamByProjectKey.get(project.id.toLowerCase()) ??
      (project.name
        ? curatedTeamByProjectKey.get(slugify(project.name))
        : undefined);
    const sameSizeTeam =
      curatedTeam && curatedTeam.length === project.team.length;

    for (let i = 0; i < project.team.length; i++) {
      const m = project.team[i] as CachedNostrTeamMember;
      const githubLc = m.github?.trim().toLowerCase() || undefined;
      const pubkeyLc = m.pubkey?.trim().toLowerCase() || undefined;
      const nip05Lc = m.nip05?.trim().toLowerCase() || undefined;
      // Heuristic: many builders reuse the same handle for github and the
      // local-part of their nip05 (e.g. github "Fierillo" + nip05
      // "fierillo@hodl.arx.com"). Use the nip05 local-part as a github-key
      // candidate so the Nostr submission can collapse into the curated
      // entry even when the team-member object didn't set `github`.
      const nip05LocalLc = nip05Lc?.split("@")[0]?.replace(/[^a-z0-9-]/g, "");
      const nameSlug = m.name ? slugify(m.name) : undefined;
      // Inherited github from the curated team of the same project, when
      // both teams are the same size — handles the case where a Nostr
      // re-submission of an existing project has different `name` /
      // missing `github` for the same person (e.g. "Looker" on Nostr ≡
      // curated "Lo0ker-Noma" on `proof-of-attendance-hdmp`).
      const inheritedGhLc =
        sameSizeTeam && curatedTeam![i]?.github
          ? curatedTeam![i].github.trim().toLowerCase()
          : undefined;

      // Match priority — strongest first:
      // 1. explicit github handle, 2. inherited github (same-size team on
      //    a re-submitted curated project), 3. pubkey, 4. nip05, 5. nip05
      //    local-part interpreted as a github handle, 6. name slug
      //    interpreted as a github handle, 7. raw name slug.
      let resolvedKey: string | undefined;
      const candidates: string[] = [];
      if (githubLc) candidates.push(`gh:${githubLc}`);
      if (inheritedGhLc && inheritedGhLc !== githubLc)
        candidates.push(`gh:${inheritedGhLc}`);
      if (pubkeyLc) candidates.push(`pk:${pubkeyLc}`);
      if (nip05Lc) candidates.push(`nip05:${nip05Lc}`);
      if (
        nip05LocalLc &&
        nip05LocalLc !== githubLc &&
        nip05LocalLc !== inheritedGhLc
      )
        candidates.push(`gh:${nip05LocalLc}`);
      if (
        nameSlug &&
        nameSlug !== githubLc &&
        nameSlug !== inheritedGhLc &&
        nameSlug !== nip05LocalLc
      )
        candidates.push(`gh:${nameSlug}`);
      if (nameSlug) candidates.push(`name:${nameSlug}`);
      for (const c of candidates) {
        if (map.has(c)) {
          resolvedKey = c;
          break;
        }
      }
      const hackathonId = project.hackathon ?? null;
      const position = lookupPosition(hackathonId, project.id);
      const ref: SoldierProjectRef = {
        hackathonId,
        projectId: project.id,
        projectName: project.name,
        role: m.role,
        source: "nostr",
        position,
        positionPoints: pointsForPosition(position),
        repo: project.repo,
        authorPubkey: project.author,
      };

      if (resolvedKey) {
        const existing = map.get(resolvedKey)!;
        existing.hasNostr = true;
        if (!existing.pubkey && pubkeyLc) existing.pubkey = pubkeyLc;
        if (!existing.nip05 && nip05Lc) existing.nip05 = nip05Lc;
        if (!existing.picture && m.picture) existing.picture = m.picture;
        if (!existing.github) {
          const newGh = githubLc ?? inheritedGhLc;
          if (newGh) existing.github = newGh;
        }
        if (pubkeyLc) canonicalizeNostrSoldier(existing, m.name);
        existing.projects.push(ref);
        pushUnique(existing.roles, m.role);
        // Re-index aliases: subsequent Nostr submissions for the same
        // person should resolve to this soldier via any of their known
        // identities (pubkey / nip05 / inherited github).
        indexAliases(existing, map);
      } else {
        const k = keyFor({
          github: githubLc,
          pubkey: pubkeyLc,
          nip05: nip05Lc,
          name: m.name,
        });
        const created: Soldier = {
          id: k,
          slug: toSlug(k),
          name: m.name || (m.nip05?.split("@")[0] ?? "Anónimo"),
          github: githubLc,
          pubkey: pubkeyLc,
          nip05: nip05Lc,
          picture: m.picture,
          hasNostr: true,
          roles: [m.role],
          projects: [ref],
          score: 0,
          scoreBreakdown: { hackathons: 0, projects: 0, positions: 0, total: 0 },
        };
        map.set(k, created);
        indexAliases(created, map);
      }
    }
  }

  mergeKnownAliases(map);

  // Deduplicate — alias indexing means the same Soldier instance can be
  // reachable from multiple keys (gh / pk / nip05).
  const unique = withKnownPubkeys([...new Set(map.values())]);

  // ── Dedupe & score ────────────────────────────────────────────────────
  // A soldier on a curated team whose project gets re-published on Nostr
  // ends up with two refs to the same project (one per pass). Collapse
  // them so projects.length / score / medals reflect reality.
  for (const s of unique) {
    s.projects = dedupeProjects(s.projects);
    const { score, breakdown } = computeScore(s.projects);
    s.score = score;
    s.scoreBreakdown = breakdown;
  }

  // ── Sort: alphabetical by name (case-insensitive); Nostr-linked first on ties.
  const list = unique.sort((a, b) => {
    const n = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    if (n !== 0) return n;
    return Number(b.hasNostr) - Number(a.hasNostr);
  });

  return list;
}

/** Live roster from the cached Nostr submissions snapshot (pre-publish fallback). */
async function buildSoldiers(): Promise<Soldier[]> {
  "use cache";
  cacheLife("days");
  cacheTag(NOSTR_PROJECTS_TAG);
  cacheTag(NOSTR_LEGACY_SUBMISSIONS_TAG);
  return computeRanking(await getAllNostrSubmissionsForSitemap());
}

/**
 * Roster the public pages render. Prefers the admin-published ranking snapshot
 * (server-cached Nostr event); if community submissions arrived *after* the
 * snapshot, recomputes live so newer projects are merged on top. Falls back to
 * a live build before the first snapshot is ever published.
 *
 * Names here come from project data, not from the soldier's own profile. Match
 * people by name/nip05 against THIS list (prize recipients, slug aliases): the
 * values `getSoldiers` overlays are self-declared, so anyone could rename
 * themselves into somebody else's match.
 */
export async function getSoldierRoster(): Promise<Soldier[]> {
  const snapshot = await getCachedSoldiersRankingSnapshot();
  if (!snapshot) return buildSoldiers();

  const liveNostr = await getAllNostrSubmissionsForSitemap();
  const hasNewer = liveNostr.some(
    (p) => p.eventCreatedAt > snapshot.nostrCutoff,
  );
  // No newer community activity → serve the authoritative published snapshot.
  // Normalize slugs on read: snapshots published before the npub migration
  // carry legacy `pk-<hex>` slugs that would leak into rendered links.
  if (!hasNewer) {
    return withKnownPubkeys(snapshot.soldiers).map((s) => ({
      ...s,
      slug: publicSoldierSlug(s.slug),
    }));
  }
  // Newer submissions exist → recompute (curated is static + live Nostr ⊇ the
  // snapshot's set), so this is exactly "snapshot + newer merged".
  return computeRanking(liveNostr);
}

/** Sorted, deduped pubkeys — the stable key for the batched profile cache. */
export function soldierPubkeys(soldiers: Soldier[]): string[] {
  return [
    ...new Set(
      soldiers
        .map((s) => s.pubkey?.toLowerCase())
        .filter((pk): pk is string => !!pk && /^[0-9a-f]{64}$/.test(pk)),
    ),
  ].sort();
}

/** The soldier's own Nostr profile wins; roster data only fills the gaps. */
export function withNostrProfile(
  s: Soldier,
  profile: CachedNostrProfile | undefined,
): Soldier {
  if (!profile) return s;
  return {
    ...s,
    name: profile.display_name ?? profile.name ?? s.name,
    picture: profile.picture ?? s.picture,
    banner: profile.banner,
    nip05: profile.nip05 ?? s.nip05,
  };
}

/** Roster for display: soldiers with a pubkey show their live Nostr profile. */
export async function getSoldiers(): Promise<Soldier[]> {
  const roster = await getSoldierRoster();
  const profiles = await getCachedSoldierProfiles(soldierPubkeys(roster));
  return roster
    .map((s) => withNostrProfile(s, profiles[s.pubkey?.toLowerCase() ?? ""]))
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
}

/** One soldier plus their full Nostr profile (bio, lud16, website…). */
export async function getSoldierBySlug(
  slug: string,
): Promise<{ soldier: Soldier; profile: CachedNostrProfile | null } | null> {
  const roster = await getSoldierRoster();
  const found = findSoldierBySlug(roster, slug);
  if (!found) return null;
  const profiles = await getCachedSoldierProfiles(soldierPubkeys(roster));
  const profile = profiles[found.pubkey?.toLowerCase() ?? ""];
  return { soldier: withNostrProfile(found, profile), profile: profile ?? null };
}

function findSoldierBySlug(all: Soldier[], slug: string): Soldier | null {
  const lc = safeDecodeSlug(slug).toLowerCase();

  // npub params resolve by decoded pubkey so any bech32 spelling works.
  if (lc.startsWith("npub1")) {
    try {
      const decoded = decode(lc);
      if (decoded.type === "npub") {
        const pubkey = decoded.data as string;
        const byPubkey = all.find(
          (s) => s.pubkey?.toLowerCase() === pubkey.toLowerCase(),
        );
        if (byPubkey) return byPubkey;
      }
    } catch {
      /* not a valid npub — fall through to alias matching */
    }
  }

  return (
    all.find(
      (s) =>
        s.slug.toLowerCase() === lc ||
        soldierProfileSlugAliases(s).some((alias) => alias.toLowerCase() === lc),
    ) ?? null
  );
}

function safeDecodeSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}
