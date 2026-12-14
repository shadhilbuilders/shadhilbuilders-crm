// Friendly names for notification types (2026-11-08).
//
// The notifications page used to print the raw type string ("· lead.created"),
// which is developer vocabulary on a staff surface. Every label here is a
// plain phrase; the fallback is the raw value, so a new notification type that
// nobody has labelled yet is still visible rather than rendered as nothing.
//
// Kept out of the page file because Next route files only export the reserved
// names (default, metadata, dynamic, ...) - a helper exported from a page is a
// build error waiting for typed routes to catch it.
export const NOTIFICATION_TYPE_LABELS: Record<string, string> = {
  'progress.photo': 'Site photo',
  'progress.assigned': 'Villa assigned',
  'progress.unassigned': 'Villa reassigned',
  'lead.created': 'New lead',
  'lead.transition': 'Lead update',
  // T-LEAD-AUDIENCE (2026-12-10): somebody edited the lead - notes, budget,
  // phone. Separate from 'lead.transition' so the inbox can show a status move
  // and a text edit as the different things they are.
  'lead.updated': 'Lead edited',
  'lead.reassigned': 'Lead handed over',
  'booking.created': 'Booking started',
  'booking.transition': 'Booking update',
  'visit.scheduled': 'Visit booked',
  'visit.outcome': 'Visit outcome',
  // Chat (2026-11-23): a customer wrote to a lead, or a teammate mentioned you
  // in an internal note. Both land in this inbox, so both need a plain phrase
  // instead of the raw type string.
  'chat.message': 'New message',
  'chat.mention': 'Mention',
  // 2026-12-14 (owner: "owner notify"): an internal note that nobody was
  // @mentioned in still reaches the lead's owner and co-owner.
  'chat.note': 'Note on your lead',
  // Org-level (2026-11-21): a public feedback submission, triaged from the
  // admin feedback inbox.
  'feedback.created': 'New feedback',
  // Org-level (2026-12-08): an inbound WhatsApp from a number that is not a lead
  // yet. Nothing to attach it to, so the phrase has to carry the meaning.
  'chat.unknown-contact': 'Unknown number enquiry',
};

export function notificationTypeLabel(type: string): string {
  return NOTIFICATION_TYPE_LABELS[type] ?? type;
}
