// Lead state machine - Model C (IMPLEMENTATION-PLAN §3).
//
// Allowed transitions are role-aware per DESIGN.md §3:
//   - NEW → CONTACTED, VISIT_REQUESTED, RNR, LOST
//   - CONTACTED → NEW, VISIT_REQUESTED, VISIT_SCHEDULED, RNR, LOST
//   - VISIT_REQUESTED → CONTACTED, VISIT_SCHEDULED, RNR, LOST
//   - VISIT_SCHEDULED → VISIT_REQUESTED, VISITED, NO_SHOW, RESCHEDULED, RNR, LOST
//   - VISITED → NEGOTIATION, VISIT_REQUESTED, RNR, LOST
//   - NEGOTIATION → VISITED, VISIT_REQUESTED, BOOKING_INITIATED, RNR, LOST
//   - BOOKING_INITIATED → NEGOTIATION, WON, LOST (back step is refused while a TOKEN booking is active)
//   - WON, LOST, RNR - terminal (Admin-only override, see assertCanOverrideTerminal)
//   - RESCHEDULED, NO_SHOW → VISIT_REQUESTED, VISIT_SCHEDULED, RNR, LOST (re-engagement path)
//   - CANCELLED is a VisitStatus (per-visit outcome), not a LeadState - it
//     does NOT appear in TRANSITIONS. The cancel-visits flow lives in the
//     visits module and does NOT touch Lead.state.
//
// This module is PURE - no DB, no Nest, no Prisma. Every code path is
// covered by leads.state-machine.test.ts. The service calls into it; the
// service handles persistence, RLS, audit, and notifications.
import type { LeadState, Role } from '@shadhil/database';

export type { LeadState, Role } from '@shadhil/database';

/**
 * Every LeadState value the Prisma enum declares. The test asserts this
 * tuple matches the schema enum - drift surfaces immediately, not when a
 * forgotten transition silently 400s in production.
 */
export const LEAD_STATES = [
  'NEW',
  'CONTACTED',
  'VISIT_REQUESTED',
  'VISIT_SCHEDULED',
  'VISITED',
  'NEGOTIATION',
  'BOOKING_INITIATED',
  'WON',
  'LOST',
  'RNR',
  // Call-attempt outcomes (owner, 2026-12-18) - see the enum note in schema.prisma.
  'UNRESPONSIVE',
  'CALL_BACK',
  'RESCHEDULED',
  'NO_SHOW',
  'SPAM',
] as const satisfies readonly LeadState[];

/**
 * States that are reachable FROM the given state. NO_SHOW and RESCHEDULED
 * route back to VISIT_SCHEDULED (the re-engagement loop in Model C); the
 * terminal trio (WON/LOST/SPAM) has no outgoing edges for non-Admin roles.
 *
 * THE CALL-ATTEMPT LOOP (2026-12-18). RNR, UNRESPONSIVE and CALL_BACK are outcomes
 * of a dial, not stages of a deal, so every live state can reach all three and all
 * three come straight back into the pipeline. Before this, RNR was terminal: a
 * telecaller who logged a ring-out needed an admin to reopen the lead they had just
 * tried to call. CALL_BACK additionally requires `followUpAt`.
 */
const TRANSITIONS: Readonly<Record<LeadState, readonly LeadState[]>> = {
  NEW: ['CONTACTED', 'VISIT_REQUESTED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST', 'SPAM'],
  // Backward edges (2026-10-09): one step back on the pipeline, plus the
  // "request visit again" loop (VISITED/NEGOTIATION -> VISIT_REQUESTED).
  // VISITED -> VISIT_SCHEDULED is deliberately absent: Visit booked is only
  // reachable by scheduling a visit, never by a bare state flip.
  CONTACTED: [
    'NEW',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
    'SPAM',
  ],
  VISIT_REQUESTED: [
    'CONTACTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
    'SPAM',
  ],
  VISIT_SCHEDULED: [
    'VISIT_REQUESTED',
    'VISITED',
    'NO_SHOW',
    'RESCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
  ],
  VISITED: ['NEGOTIATION', 'VISIT_REQUESTED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  NEGOTIATION: [
    'VISITED',
    'VISIT_REQUESTED',
    'BOOKING_INITIATED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
  ],
  BOOKING_INITIATED: ['NEGOTIATION', 'WON', 'LOST'],
  WON: [], // terminal
  LOST: [], // terminal
  // The retry loop. "Nobody picked up" and "we reached them and lost the thread"
  // both end in another call: we got through (CONTACTED), they want a visit
  // (VISIT_REQUESTED), they named a time (CALL_BACK), the other attempt outcome, or
  // the deal is gone. No admin needed - that is the whole point of the change.
  RNR: ['CONTACTED', 'VISIT_REQUESTED', 'UNRESPONSIVE', 'CALL_BACK', 'LOST', 'SPAM'],
  UNRESPONSIVE: ['CONTACTED', 'VISIT_REQUESTED', 'RNR', 'CALL_BACK', 'LOST', 'SPAM'],
  // Keep the appointment, or log what actually happened instead.
  CALL_BACK: [
    'CONTACTED',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'LOST',
    'SPAM',
  ],
  RESCHEDULED: ['VISIT_REQUESTED', 'VISIT_SCHEDULED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  NO_SHOW: ['VISIT_REQUESTED', 'VISIT_SCHEDULED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  // SPAM's ONLY exit is the undo to NEW (D3, 2026-12-17). A spam lead never
  // resumes mid-pipeline: if the number turns out to be real, it starts over as
  // a fresh NEW rather than reappearing as a half-worked deal nobody called.
  SPAM: ['NEW'],
};

/**
 * Terminal = finished. RNR left this list on 2026-12-18 (owner: RNR and Unresponsive
 * are separate statuses, and a call-back carries a date): a ring-out is not a
 * finished deal, and leaving it here is what made it admin-only to reopen.
 *
 * Pinned against `TERMINAL_LEAD_STATES` in @shadhil/api-types by
 * leads.state-machine.test.ts - the dashboard's SQL reads the api-types copy.
 */
const TERMINAL_STATES: readonly LeadState[] = ['WON', 'LOST', 'SPAM'];

/**
 * Role-scoping per DESIGN.md §3 ownership rules:
 *   - TELECALLER owns NEW through VISIT_SCHEDULED
 *   - SALES_EXEC owns VISITED onwards (handoff at visit outcome)
 *   - MANAGER + ADMIN can move any non-terminal lead
 *   - Only ADMIN can reopen a terminal state (WON/LOST/RNR → anything)
 *
 * HANDOFF EXCEPTION (2026-09-16, owner ruling + dashboard design R3):
 * exactly one edge is reserved, because the visit handoff happens *while the
 * lead is still in VISIT_SCHEDULED*: VISIT_SCHEDULED → VISITED.
 *
 *   - SALES_EXEC may drive it. `VisitsService.updateOutcome` drives that
 *     transition when the assigned exec records the visit as COMPLETED
 *     ("Drive the parent lead state on COMPLETED"). Before this it threw
 *     ROLE_FORBIDDEN for a real exec, because VISIT_SCHEDULED is not in the
 *     exec lane; the only test coverage ran as ADMIN, which masked it.
 *   - The handoff edge is drivable by BOTH the exec and the telecaller
 *     (2026-12-04, owner: "a telecaller can do the work for a sales exec as
 *     well"). `VisitsService.updateOutcome` drives it when whoever CONDUCTED the
 *     visit records it as COMPLETED, and in a single-team project that is often
 *     the telecaller. Before the change the edge was exec-only and a
 *     telecaller-held visit left the lead stuck at Visit booked - which is why
 *     booking one used to be refused outright.
 *   - Everything else from VISIT_SCHEDULED stays in the telecaller lane:
 *     NO_SHOW / RESCHEDULED / RNR / LOST are theirs, and still are.
 *
 * Deliberately ONE edge, not "add VISIT_SCHEDULED to the exec lane": adding
 * the state would hand the exec the whole TRANSITIONS['VISIT_SCHEDULED'] list
 * (NO_SHOW / RESCHEDULED / RNR / LOST) and strip the telecaller's
 * re-engagement lane, contrary to Model C. Pinned by
 * leads.state-machine.test.ts.
 */
const HANDOFF_FROM: LeadState = 'VISIT_SCHEDULED';
const HANDOFF_TO: LeadState = 'VISITED';

/**
 * REPEAT-VISIT EXCEPTION (2026-10-09): after "Request visit again" the lead is
 * back in VISIT_REQUESTED but the exec who conducted the first visit still
 * holds it, and the exec schedules the new visit. Scheduling drives
 * VISIT_REQUESTED -> VISIT_SCHEDULED, which is in the telecaller lane, so it is
 * the exec's second reserved out-of-lane edge. Still exactly one edge: the exec
 * does not gain the rest of the VISIT_REQUESTED lane (CONTACTED, RNR, LOST).
 */
const REPEAT_FROM: LeadState = 'VISIT_REQUESTED';
const REPEAT_TO: LeadState = 'VISIT_SCHEDULED';

/**
 * SPAM UNDO (2026-12-17, owner decision). Marking spam is a triage reflex done
 * dozens of times a day, and one mis-click must not need an admin: SPAM -> NEW is
 * an exit from a terminal state that the telecaller holding the lead can take.
 *
 * Why NEW and nothing else: a spam verdict means "there was never a deal", so the
 * only honest undo is a fresh start. Resuming at CONTACTED or VISIT_REQUESTED
 * would fabricate a conversation history that never happened.
 */
const SPAM_UNDO_FROM: LeadState = 'SPAM';
const SPAM_UNDO_TO: LeadState = 'NEW';

/**
 * What an Admin/OWNER may re-open a terminal lead INTO, shared with
 * `allowedNextStates` so the server and the button list cannot disagree.
 */
const REOPEN_TARGETS: readonly LeadState[] = [
  'NEW',
  'CONTACTED',
  'VISIT_REQUESTED',
  'VISIT_SCHEDULED',
  'VISITED',
  'NEGOTIATION',
  'BOOKING_INITIATED',
];

function canRoleTransition(from: LeadState, to: LeadState, role: Role): boolean {
  // Self-transition is a no-op; allow it but the service treats it as a
  // write-free call (no audit row).
  if (from === to) return true;

  // ADMIN override on terminal states - re-open a WON/LOST/RNR lead.
  if (role === 'ADMIN' || role === 'OWNER') {
    return true;
  }

  // The one terminal exit a non-admin may take (see SPAM_UNDO_FROM). Scoped to
  // the two roles that mark spam: the telecaller who owns the lead and their
  // manager. ADMIN/OWNER never reach here, and an exec has no spam edge to undo.
  if (from === SPAM_UNDO_FROM && to === SPAM_UNDO_TO) {
    return role === 'TELECALLER' || role === 'MANAGER';
  }

  // Manager can move any non-terminal state forward.
  if (role === 'MANAGER') {
    if (TERMINAL_STATES.includes(from) && from !== SPAM_UNDO_FROM) return false;
    return TRANSITIONS[from].includes(to);
  }

  const isHandoffEdge = from === HANDOFF_FROM && to === HANDOFF_TO;

  // 2026-12-08 (owner): "make sure telecaller can do both telecaller and
  // sales_exec work". The telecaller now drives the EXEC lane as well
  // (VISITED -> NEGOTIATION -> BOOKING_INITIATED). The lane split was never a
  // RLS rule - the policies already treat TELECALLER and SALES_EXEC alike on
  // these rows - it was a seat design that assumed two people per project. In a
  // one-team project the telecaller carries the deal to the end, and a lead that
  // enters VISITED would otherwise become unadvanceable by the only person
  // holding it. Closing to WON stays with MANAGER/ADMIN/OWNER: that is an
  // approval, not exec work.
  const telecallerLane: readonly LeadState[] = [
    'NEW',
    'CONTACTED',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RESCHEDULED',
    'NO_SHOW',
    // 2026-12-18: the retry loop belongs to whoever is dialling. Without these
    // three a rep could mark a lead RNR and then be unable to mark it CONTACTED on
    // the next call - the exact dead end this change removes.
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
  ];
  const execLane: readonly LeadState[] = ['VISITED', 'NEGOTIATION', 'BOOKING_INITIATED'];
  if (role === 'TELECALLER') {
    if (!telecallerLane.includes(from) && !execLane.includes(from)) return false;
    // 2026-12-04 (owner): the visit handoff is NO LONGER reserved for the exec.
    // "A telecaller can do the work for a sales exec as well" - in a one-team
    // project they are the person who attends the site, so a completed visit
    // must be able to move the lead to VISITED. Without this the visit recorded
    // COMPLETED while the lead sat at Visit booked, which is why the old code
    // refused a telecaller-held visit at booking time. The restriction is gone,
    // so the refusal is gone too.
    return TRANSITIONS[from].includes(to);
  }

  if (role === 'SALES_EXEC') {
    if (execLane.includes(from)) {
      return TRANSITIONS[from].includes(to);
    }
    // The visit handoff and the repeat-visit scheduling are the exec's two
    // out-of-lane edges.
    if (isHandoffEdge) return true;
    if (from === REPEAT_FROM && to === REPEAT_TO) return true;
    return false;
  }

  return false;
}

export interface TransitionRequest {
  from: LeadState;
  to: LeadState;
  role: Role;
}

export type TransitionResult =
  | { ok: true; reason: 'SAME_STATE' }
  | { ok: true; reason: 'ALLOWED' }
  | { ok: false; code: 'INVALID_TRANSITION'; from: LeadState; to: LeadState }
  | {
      ok: false;
      code: 'ROLE_FORBIDDEN';
      from: LeadState;
      to: LeadState;
      role: Role;
    };

/**
 * Decide whether a state transition is legal. Pure function - no side
 * effects. The service catches the discriminated-union non-ok variants
 * and turns them into 400/403 responses.
 *
 * Order of checks matters:
 *   1. Same-state short-circuit (no-op).
 *   2. Admin/OWNER override - they can re-open terminal states, which
 *      sit OUTSIDE the canonical TRANSITIONS graph. If the role is
 *      ADMIN/OWNER and the `from` is terminal, treat the edge as
 *      legal. (Same-state and within-graph are obviously legal too.)
 *   3. Graph membership - the edge must exist in TRANSITIONS.
 *   4. Role lane - even if the edge exists, only certain roles traverse it.
 */
export function canTransition(req: TransitionRequest): TransitionResult {
  const { from, to, role } = req;

  if (from === to) {
    return { ok: true, reason: 'SAME_STATE' };
  }

  // Admin/OWNER override: drive any graph edge + re-open any terminal.
  if (role === 'ADMIN' || role === 'OWNER') {
    const edgeInGraph = TRANSITIONS[from].includes(to);
    const reopeningTerminal = TERMINAL_STATES.includes(from) && !TERMINAL_STATES.includes(to);
    if (edgeInGraph || reopeningTerminal) {
      return { ok: true, reason: 'ALLOWED' };
    }
    // Even admin can't drive a non-existent, non-reopen edge
    // (e.g. NEW → WON, NEW → RESCHEDULED). Graph says no.
    return { ok: false, code: 'INVALID_TRANSITION', from, to };
  }

  // Non-admin: graph must contain the edge.
  if (!TRANSITIONS[from].includes(to)) {
    return { ok: false, code: 'INVALID_TRANSITION', from, to };
  }

  if (!canRoleTransition(from, to, role)) {
    return { ok: false, code: 'ROLE_FORBIDDEN', from, to, role };
  }

  return { ok: true, reason: 'ALLOWED' };
}

/**
 * Returns the set of states reachable from `from` for `role`. Useful for
 * the UI: the dropdown of allowed next-states for a lead is exactly this
 * set, no round-trip to the server.
 */
export function allowedNextStates(from: LeadState, role: Role): readonly LeadState[] {
  if (role === 'ADMIN' || role === 'OWNER') {
    // Admin override on terminal states - re-open allowed. Derived from
    // TERMINAL_STATES, not a second hardcoded trio: the previous literal list is
    // how a new terminal state (SPAM) would have left admins with no undo button
    // while the server happily accepted the write.
    const reopened = TERMINAL_STATES.includes(from) ? REOPEN_TARGETS : [];
    return Array.from(new Set([...TRANSITIONS[from], ...reopened]));
  }
  return TRANSITIONS[from].filter((to) => canRoleTransition(from, to, role));
}

/**
 * Can a user with `role` OWN a lead currently in state `state`?
 *
 * Distinct from canRoleTransition: that function gates the
 * `from → to` edge; this one gates the *static* fact of whether
 * the role is allowed to be the lead's owner in that state. Used
 * by the manual-reassign flow (Plan §18 D2/D3) - when an admin
 * or manager moves a lead to a new owner, the target user's role
 * must permit owning the lead at its current state. (The
 * transition is "self → self" in the state graph, so the regular
 * canTransition check is trivially OK; the missing constraint is
 * whether the target role is even a valid owner of that state.)
 *
 *   - TELECALLER: NEW / CONTACTED / VISIT_REQUESTED / VISIT_SCHEDULED
 *     / RESCHEDULED / NO_SHOW (the lane Model C assigns to telecallers)
 *   - SALES_EXEC: VISITED / NEGOTIATION / BOOKING_INITIATED (the
 *     exec lane; the handoff at visit outcome is the boundary)
 *   - MANAGER / ADMIN / OWNER: any state, including terminal
 *     (managers run team pipelines end-to-end; admin + owner
 *     own everything by definition).
 */
/**
 * T-WORKLOAD (2026-12-10, owner): the states in which a telecaller still owes
 * the next action, and therefore the only ones that count against their capacity.
 *
 * The owner's rule, verbatim: "they stay on the lead after the visit happens, yes
 * but they can do negotiate not create a booking, booking will create by
 * manager/admin/owner".
 *
 * So the visit does NOT end their involvement - they negotiate - and the booking
 * gate is where it ends: `bookings.service` refuses a TELECALLER at creation, so
 * from BOOKING_INITIATED the ball is in a manager's, an exec's or the owner's
 * court. Terminal states are done.
 *
 * Why this set exists at all: capacity used to be "everything not WON/LOST/RNR",
 * which kept a telecaller looking permanently full while a lead sat waiting for
 * somebody else to write the booking, and made `maxOpenLeads` cap people out on
 * work that was not theirs. One definition, here, so the pool and the ceiling
 * cannot drift apart.
 */
export const TELECALLER_WORKLOAD_STATES: readonly LeadState[] = [
  'NEW',
  'CONTACTED',
  'VISIT_REQUESTED',
  'VISIT_SCHEDULED',
  'VISITED',
  'NEGOTIATION',
  'RESCHEDULED',
  'NO_SHOW',
  // 2026-12-18: an attempt outcome and an appointment are still work owed by the
  // rep who holds the lead - "call me back at 6" is the next action. Counting them
  // as nothing would let a telecaller park every lead and read as empty.
  'RNR',
  'UNRESPONSIVE',
  'CALL_BACK',
];

export function canRoleOwnState(state: LeadState, role: Role): boolean {
  if (role === 'ADMIN' || role === 'OWNER' || role === 'MANAGER') {
    return true;
  }
  if (role === 'TELECALLER') {
    // 2026-12-08 (owner): the telecaller works both lanes, so it may OWN a lead
    // anywhere in the exec lane too. Without this the reassign endpoint refused
    // a telecaller as the target of a VISITED lead - a state they can now drive.
    return (
      state === 'NEW' ||
      state === 'CONTACTED' ||
      state === 'VISIT_REQUESTED' ||
      state === 'VISIT_SCHEDULED' ||
      state === 'RESCHEDULED' ||
      state === 'NO_SHOW' ||
      state === 'VISITED' ||
      state === 'NEGOTIATION' ||
      state === 'BOOKING_INITIATED' ||
      // 2026-12-18: a reassign must be able to hand over a lead that is waiting on
      // a ring-back. Refusing these made a call-back lead unassignable by the one
      // person who could work it.
      state === 'RNR' ||
      state === 'UNRESPONSIVE' ||
      state === 'CALL_BACK'
    );
  }
  if (role === 'SALES_EXEC') {
    return (
      state === 'VISITED' ||
      state === 'NEGOTIATION' ||
      state === 'BOOKING_INITIATED' ||
      // An exec's lead can end a dial in any of the three outcomes too; the state
      // must not lock them out of owning it.
      state === 'RNR' ||
      state === 'UNRESPONSIVE' ||
      state === 'CALL_BACK'
    );
  }
  return false;
}
