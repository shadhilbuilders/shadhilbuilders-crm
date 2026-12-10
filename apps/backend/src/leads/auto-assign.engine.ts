// AutoAssign engine - least-loaded telecaller selection for NEW leads.
//
// T-AUTOASSIGN (2026-09-17): complements the ManagerAssignmentRule engine.
// A team with `autoAssignLeads=true` routes each NEW lead to the single most
// available telecaller across the routing scope (see below), instead of the
// deterministic rule chain.
//
// This module is PURE - no DB / no Nest / no Prisma. The service feeds in the
// candidate pool with their current load; the engine returns the pick (or null
// when nobody is eligible). The service persists + audits.
//
// ## Who is eligible (fixed 2026-09-28)
//
// TELECALLERS ONLY. A NEW lead is first-touch work: plan §3 owns
// NEW..VISIT_SCHEDULED by a telecaller, and a sales exec only takes over from
// VISITED onwards (Model C handoff) or via a deliberate manual reassign.
// Sales execs used to share this pool and be scored by the same
// openLeads/weight ratio, so an idle sales exec (score 0.0) beat every working
// telecaller and took first touch - the reported bug.
//
// Eligibility is the CALLER's job (leads.service#resolveAutoAssign), not this
// module's: the engine stays pure and simply ranks the pool it is handed. The
// caller also owns the "no eligible telecaller" outcome - it hands the lead to
// the creating team's MANAGER as a pending handoff (never to a sales exec) and
// only falls back to the rule chain when that team has no manager.
//
// ## Routing scope
//
// The flag is per-TEAM but the routing universe is per-PROJECT:
//   - `autoAssignLeads=true`  → route across ALL teams linked to the lead's
//     PROJECT (ProjectTeam join), NOT just the team the lead was created into.
//     Rationale (owner directive): "assign leads across multiple teams within
//     the project" so one telecaller is never drowned while a sibling team's
//     telecallers sit light.
//   - `autoAssignLeads=false` → leads land owned by the creating team's MANAGER
//     (pending state); the manager hands off manually. (Handled in the service,
//     not here - this engine only ever returns a telecaller.)
//
// ## Weight & availability
//
//   order: received / weight ASC
//          -> weight DESC (cold start only)
//          -> lastAssignedAt ASC (never-assigned first)
//          -> openLeads ASC
//          -> userId ASC
//
// T-WEIGHTED-CURSOR (2026-12-10, owner): share is proportional to weight, and
// the rotation is by who is furthest behind that share. Both inputs are derived,
// never stored: `received` is a windowed count of the leads that owner took in
// that project, `lastAssignedAt` is MAX(Lead.createdAt) for them there.
//
// Two rules this replaced, and why neither survived on its own:
//   - lowest openLeads/weight starved anyone whose backlog grew: never the
//     least-loaded, never picked, backlog never cleared.
//   - longest-wait-first alone spread leads equally but ignored weight entirely,
//     so a configured weight was inert.
// Deficit alone would starve a newcomer's colleagues forever if it counted a
// lifetime, hence the window: memory is bounded, and nobody waits longer than
// one window of history.
//
// ## Hard cap (T-MAXOPENLEADS, 2026-09-28)
//
// `weight` is a SHARE; `maxOpenLeads` is a CEILING. They answer different
// questions, which is why they are separate:
//
//   weight        - among members who CAN take this lead, who should?
//                   (a divisor: higher weight absorbs more of the same flow)
//   maxOpenLeads  - can this member take it at all?
//                   (an eligibility gate, checked BEFORE scoring)
//
// A member at or over their ceiling is filtered out of the pool entirely, so
// they neither receive the lead nor distort the ratio for everyone else. The
// boundary is `openLeads < maxOpenLeads`: at exactly the ceiling they are full.
// `null`/`undefined` = uncapped, which is every pre-existing row.
//
// When EVERY candidate is capped the pool is empty and the engine returns
// `no-eligible`. The caller's response is to hand the lead to the creating
// team's MANAGER as a pending handoff - never a sales exec, and never silently
// exceeding a configured ceiling.
//
// `openLeads` counts non-terminal leads (NOT IN WON/LOST/RNR), computed by the
// SERVICE in the same query that fetches the pool - the engine receives the
// number, not the rows.

// ## One pool per project (T-POOL-EQUAL, 2026-12-10)
//
// Sharing is per PERSON, not per team. Every telecaller on every auto-assign
// team of the project competes in a single pool (poolAcrossTeams), scored by the
// same openLeads/weight rule, so equal weights mean an equal share each whatever
// the team sizes are. This replaced a strict per-team round-robin
// (T-TEAM-ROUND-ROBIN, 2026-10-08), under which a team of one took half of every
// lead and a team of five shared the other half.
//
//   ON team  -> its telecallers join the project pool
//   OFF team -> contributes nobody; its manager is the FALLBACK when the pool
//               cannot serve the lead (no telecallers, or all at their ceiling)
//
// `orderTeamsForRotation` still exists for that fallback path and for picking the
// creating team of a teamless admin/owner lead, where "whose turn is it" is
// still the question being asked.

/** A project-linked team and where it sits in the rotation. */
export interface RotationTeam {
  teamId: string;
  /** When this team last received a routed lead; null = never. */
  lastAssignedAt: Date | null;
}

/**
 * Order teams longest-waiting first: never-routed (null) first, then oldest
 * `lastAssignedAt`; ties break by teamId so the same input always yields the
 * same order. Returns a NEW array - the input is never mutated.
 *
 * Used for the manager FALLBACK path and for choosing the creating team of a
 * teamless admin/owner lead. It no longer decides which team gets a telecaller
 * lead: that is the project pool (poolAcrossTeams).
 */
export function orderTeamsForRotation<T extends RotationTeam>(teams: readonly T[]): T[] {
  return [...teams].sort((a, b) => {
    const at = a.lastAssignedAt === null ? Number.NEGATIVE_INFINITY : a.lastAssignedAt.getTime();
    const bt = b.lastAssignedAt === null ? Number.NEGATIVE_INFINITY : b.lastAssignedAt.getTime();
    if (at !== bt) return at < bt ? -1 : 1;
    return a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0;
  });
}

/** A candidate telecaller with their current open-lead load. */
export interface AutoAssignCandidate {
  /** TeamMember.userId (the assignable user). */
  userId: string;
  /** Active open-lead count for this user (non-terminal states only). */
  openLeads: number;
  /** Relative routing weight (>0; default 1). */
  weight: number;
  /**
   * T-MAXOPENLEADS (2026-09-28): hard ceiling on open leads. A member at or
   * over their ceiling is INELIGIBLE, not merely lower-scored - the cap is an
   * availability gate, while `weight` only decides the share among those still
   * available. `null`/`undefined` = no cap.
   */
  maxOpenLeads?: number | null;
  /**
   * T-WEIGHTED-CURSOR (2026-12-10, owner): how many leads this person received in
   * this project inside the fairness window. The share they are owed is
   * proportional to `weight`, so what gets compared is `received / weight`, not
   * `received`: a weight-3 telecaller is "behind" until they have three times
   * what a weight-1 has taken.
   *
   * Windowed on purpose. A lifetime count never forgets, so a long-tenured
   * telecaller stays permanently "behind" a recent joiner and the whole team
   * waits while they catch up. A window bounds both the memory and the worst
   * case: nobody waits longer than one window's worth of history.
   */
  received?: number;
  /**
   * T-PERSON-CURSOR (2026-12-10, owner): when this person last received a lead
   * in this project, epoch ms. `null`/`undefined` = never received one, which
   * sorts FIRST - a newcomer is the most overdue, not the least.
   *
   * This is the primary order. The openLeads/weight score becomes the tie-break,
   * so rotation is starvation-proof: someone sitting on forty old leads still
   * gets their turn, where the score alone would have starved them until they
   * cleared the backlog.
   */
  lastAssignedAt?: number | null;
}

/**
 * Engine output - discriminated union so the service can audit how the pick
 * was made and why, without re-deriving it.
 *
 *   picked         - a candidate was selected (their id + the score used).
 *   no-eligible    - the pool was empty / every candidate had weight <= 0.
 *                    Caller takes the no-eligible-telecaller path (manager
 *                    handoff), or the rule chain when that is unavailable.
 */
export type AutoAssignResult =
  | { kind: 'picked'; userId: string; openLeads: number; weight: number; score: number }
  | { kind: 'no-eligible' };

/**
 * T-MAXOPENLEADS (2026-09-28): is this candidate still under their ceiling?
 *
 * The cap is a hard gate, and the boundary is `openLeads < maxOpenLeads`:
 * a member at EXACTLY the ceiling is full, because the ceiling is "how many
 * open leads they may hold" and this lead would become the (max+1)th. A
 * `null`/`undefined` ceiling means uncapped.
 */
function withinCap(c: AutoAssignCandidate): boolean {
  const cap = c.maxOpenLeads;
  if (cap === null || cap === undefined) return true;
  return c.openLeads < cap;
}

/** A person's seat on one team, as the routing pool sees it. */
export interface PoolMembership {
  userId: string;
  teamId: string;
  weight: number;
  maxOpenLeads?: number | null;
}

/** A pooled candidate, plus the team that seat belongs to (for the audit). */
export type PooledCandidate = AutoAssignCandidate & { teamId: string };

/** T-WEIGHTED-CURSOR: how far back the fairness count looks. */
export const FAIRNESS_WINDOW_DAYS = 30;

/** The stricter of two ceilings; `null` means uncapped, so it loses to any cap. */
function strictestCap(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * T-POOL-EQUAL (2026-12-10, owner): one candidate per PERSON across every
 * auto-assign team of the project.
 *
 * Until this existed, teams took turns - one lead per team regardless of
 * headcount - and each team's turn went to its own least-loaded telecaller. With
 * one telecaller on team A and five on team B, A's single person took half of
 * every lead while five people shared the other half. The owner's instruction was
 * direct: "leads needs to spread across all team telecaller equally when
 * auto-assign is on". So the turn is gone from the pick and every telecaller
 * competes in one pool on the same score.
 *
 * A person who holds a seat on two teams enters the pool ONCE, with the HIGHEST
 * weight and the STRICTEST cap. A second membership is not a second pair of
 * hands: it must not raise their ceiling, and it must not buy them a bigger
 * share than the team they were configured for.
 */
export function poolAcrossTeams(
  memberships: readonly PoolMembership[],
  openLeadsByUser: ReadonlyMap<string, number>,
  lastAssignedByUser?: ReadonlyMap<string, number | null>,
  receivedByUser?: ReadonlyMap<string, number>,
): PooledCandidate[] {
  const byUser = new Map<string, PooledCandidate>();
  for (const m of memberships) {
    const cap = m.maxOpenLeads ?? null;
    const existing = byUser.get(m.userId);
    if (existing === undefined) {
      byUser.set(m.userId, {
        userId: m.userId,
        teamId: m.teamId,
        openLeads: openLeadsByUser.get(m.userId) ?? 0,
        weight: m.weight,
        maxOpenLeads: cap,
        lastAssignedAt: lastAssignedByUser?.get(m.userId) ?? null,
        received: receivedByUser?.get(m.userId) ?? 0,
      });
      continue;
    }
    existing.weight = Math.max(existing.weight, m.weight);
    existing.maxOpenLeads = strictestCap(existing.maxOpenLeads ?? null, cap);
  }
  return [...byUser.values()];
}

/**
 * Pick the least-loaded eligible member, weighted.
 *
 * @param candidates  The pooled candidates (deduped by userId) with load.
 *                    The service is responsible for:
 *                      - pooling across the routing scope (project vs team),
 *                      - restricting the pool to TELECALLERs (never sales execs),
 *                      - deduping a telecaller who sits in multiple teams,
 *                      - excluding ADMIN / MANAGER / roles that cannot own leads.
 * @returns the best candidate, or no-eligible when none qualify. `no-eligible`
 *          is also what an all-capped pool returns, and the caller treats it as
 *          "hand the lead to the team's manager" (T-MAXOPENLEADS).
 */
/**
 * Pick the next telecaller. Order, in full:
 *
 *   1. ELIGIBILITY - inside the cap, weight > 0. A cap hit is a skipped turn,
 *      the only thing that may skip one.
 *   2. DEFICIT - received / weight, lower wins. Whoever has taken the fewest
 *      leads per unit of weight is the most owed the next one, so the share
 *      settles at weight-proportional and a weight-3 telecaller takes three for
 *      every one a weight-1 takes. `received` is windowed (see below).
 *   3. WEIGHT - on an equal deficit with no history, the heavier member starts:
 *      they are owed more per round. This is the cold-start case, and without it
 *      the first lead of a 1:3 pair fell to whoever sorted first by userId.
 *   4. CURSOR - longest wait first, `null` (never received one) before all. This
 *      is what turns equal deficits into an exact rotation rather than a run of
 *      leads at one desk.
 *   5. openLeads - fewer wins, so an equal deficit still favours the clearer desk.
 *   6. userId - determinism, so the same input always yields the same pick.
 *
 * Steps 2-4 replaced "lowest score wins" as the whole rule (T-PERSON-CURSOR,
 * 2026-12-10, owner: "leads needs to spread across all team telecaller
 * equally"). Score-first rotation starved anyone whose backlog grew: they were
 * never the least-loaded, so they were never picked, so the backlog never
 * cleared. Waiting-time rotation cannot starve anybody, and with equal weights
 * it is an exact share each.
 *
 * The cost, stated plainly: because the cursor decides before the score does,
 * weight no longer stretches somebody's share over time - it only breaks an
 * instant-tie. A weight-3 telecaller gets the same number of turns as a
 * weight-1 one. If weights are meant to buy a bigger share, the fix is a
 * weighted deficit round-robin (credit = weight x rounds - leads received), not
 * a tweak to this comparator.
 */
export function pickAutoAssignCandidate(
  candidates: readonly AutoAssignCandidate[],
): AutoAssignResult {
  const eligible = candidates.filter((c) => c.weight > 0 && c.openLeads >= 0 && withinCap(c));
  if (eligible.length === 0) return { kind: 'no-eligible' };

  // null/undefined = never assigned -> -Infinity, so it sorts first.
  const cursor = (c: AutoAssignCandidate): number =>
    c.lastAssignedAt === null || c.lastAssignedAt === undefined
      ? Number.NEGATIVE_INFINITY
      : c.lastAssignedAt;

  const received = (c: AutoAssignCandidate): number => c.received ?? 0;
  // "Behind on your share": leads taken per unit of weight. Lower = more owed.
  const deficit = (c: AutoAssignCandidate): number => received(c) / c.weight;

  let best: AutoAssignCandidate = eligible[0]!;
  let bestDeficit = deficit(best);
  let bestCursor = cursor(best);

  for (const c of eligible.slice(1)) {
    const cDeficit = deficit(c);
    const cCursor = cursor(c);
    const better =
      cDeficit < bestDeficit ||
      // Equal deficit with no history at all is the cold-start case: both are
      // equally owed, so the person owed MORE per round starts (smooth
      // weighted round-robin does the same). Without this, the tie fell to a
      // userId comparison and a 1:3 pair opened with the light member.
      (cDeficit === bestDeficit && c.weight > best.weight) ||
      (cDeficit === bestDeficit && c.weight === best.weight && cCursor < bestCursor) ||
      (cDeficit === bestDeficit &&
        c.weight === best.weight &&
        cCursor === bestCursor &&
        c.openLeads < best.openLeads) ||
      (cDeficit === bestDeficit &&
        c.weight === best.weight &&
        cCursor === bestCursor &&
        c.openLeads === best.openLeads &&
        c.userId < best.userId);
    if (better) {
      best = c;
      bestDeficit = cDeficit;
      bestCursor = cCursor;
    }
  }

  return {
    kind: 'picked',
    userId: best.userId,
    openLeads: best.openLeads,
    weight: best.weight,
    score: best.openLeads / best.weight,
  };
}
