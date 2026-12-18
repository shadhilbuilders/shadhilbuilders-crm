// Friendly lead-state labels - single source shared by the web UI
// (`labelFor('lead', ...)`) and the backend (Activity timeline sentences).
// Pure + framework-free.

import type { LeadState } from './enums';

export const LEAD_STATE_LABELS: Readonly<Record<LeadState, string>> = {
  NEW: 'New',
  CONTACTED: 'Talked',
  VISIT_REQUESTED: 'Visit requested',
  VISIT_SCHEDULED: 'Visit booked',
  VISITED: 'Visited',
  NEGOTIATION: 'Negotiating',
  BOOKING_INITIATED: 'Booking in progress',
  WON: 'Won 🎉',
  LOST: 'Lost',
  // Owner, 2026-12-18: "i want both Unresponsive and RNR status". They are two
  // different facts and each keeps its own word - RNR is a call that rang out, and
  // it says so; "Unresponsive" was the label RNR used to wear, so it moves to the
  // state that actually means it.
  RNR: 'RNR',
  UNRESPONSIVE: 'Unresponsive',
  // The customer asked for a call at a particular time. The date they gave is
  // `Lead.followUpAt` and is required with this transition.
  CALL_BACK: 'Call back',
  RESCHEDULED: 'Postponed',
  NO_SHOW: "Didn't show up",
  SPAM: 'Spam',
};

/** Friendly label for a lead state; unknown keys fall back to a humanized form. */
export function leadStateLabel(state: string): string {
  const mapped = (LEAD_STATE_LABELS as Record<string, string>)[state];
  if (mapped !== undefined) return mapped;
  const lower = state.toLowerCase().replace(/_/g, ' ');
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}
