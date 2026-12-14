// What to write in a stored inbound WhatsApp message (2026-12-14).
//
// Two leads on production carried an empty bubble: "1 message" in the header and
// nothing in the body. The rows were real (`Message` with an externalId, no media)
// and their raw payload said why - Meta had delivered
// `type: "unsupported"`, error 131051 "Message type unknown", because it could not
// classify what the customer sent. Nothing downstream could invent content for
// that, so the rep saw a blank message and no reason to look anywhere else.
//
// The rule this file encodes: every inbound message gets a body a person can read.
// Text and captions are the customer's own words. Everything else says what
// arrived, and the one case where the content genuinely cannot be recovered says
// where to go and look instead of leaving a gap.
//
// Media-bearing types return the caption (or nothing when there is none, because
// the bubble renders the attachment). The caller passes `mediaStored` so that a
// photo whose download failed does not become an empty bubble either.
export interface MetaInboundMessage {
  type?: string;
  text?: { body?: string };
  image?: { id?: string; mime_type?: string; caption?: string };
  video?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; caption?: string; filename?: string };
  sticker?: { id?: string; mime_type?: string; animated?: boolean };
  audio?: { id?: string; mime_type?: string; voice?: boolean };
  button?: { text?: string; payload?: string };
  interactive?: {
    type?: string;
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string }> }>;
  reaction?: { emoji?: string };
  order?: { catalog_id?: string };
  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
    error_data?: { details?: string };
  }>;
  [k: string]: unknown;
}

/** Types whose content lives in the attachment rather than in the text. */
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

function captionOf(message: MetaInboundMessage): string {
  const caption =
    message.image?.caption ?? message.video?.caption ?? message.document?.caption ?? '';
  return typeof caption === 'string' ? caption.trim() : '';
}

function contactCard(message: MetaInboundMessage): string {
  const card = message.contacts?.[0];
  const name = card?.name?.formatted_name?.trim() ?? '';
  const phone = card?.phones?.[0]?.phone?.trim() ?? '';
  const who = [name, phone].filter((part) => part.length > 0).join(', ');
  return who.length > 0 ? `Shared a contact card: ${who}` : 'Shared a contact card.';
}

function locationBody(message: MetaInboundMessage): string {
  const { latitude, longitude, name, address } = message.location ?? {};
  if (typeof latitude !== 'number' || typeof longitude !== 'number') {
    return 'Shared a location.';
  }
  const where = [name, address].filter((part) => typeof part === 'string' && part.length > 0);
  const label = where.length > 0 ? ` (${where.join(', ')})` : '';
  return `Shared a location: ${latitude}, ${longitude}${label}`;
}

/**
 * The body to store for one inbound message.
 *
 * `mediaStored` says whether the attachment actually landed in storage, because a
 * failed download turns a photo into the same empty bubble this function exists to
 * prevent.
 */
export function readInboundBody(message: MetaInboundMessage, mediaStored: boolean): string {
  const type = (message.type ?? '').trim();

  if (type === 'text') {
    const body = message.text?.body;
    return typeof body === 'string' ? body : '';
  }

  if (MEDIA_TYPES.has(type)) {
    const caption = captionOf(message);
    if (caption.length > 0) return caption;
    if (mediaStored) return '';
    // The attachment is the message. When it is missing, say so plainly rather
    // than leave the rep looking at nothing.
    const label = type === 'sticker' ? 'A sticker' : `A ${type}`;
    return `${label} arrived, but WhatsApp did not let the CRM download it. Open the WhatsApp app on the phone to see it.`;
  }

  // A quick-reply button or a list pick carries its label, not a text body.
  if (type === 'button') {
    const label = message.button?.text?.trim() ?? '';
    return label.length > 0 ? label : 'Tapped a button in the message we sent.';
  }
  if (type === 'interactive') {
    const label =
      message.interactive?.button_reply?.title?.trim() ??
      message.interactive?.list_reply?.title?.trim() ??
      '';
    return label.length > 0 ? label : 'Chose an option in the message we sent.';
  }

  if (type === 'location') return locationBody(message);
  if (type === 'contacts') return contactCard(message);
  if (type === 'reaction') {
    const emoji = message.reaction?.emoji?.trim() ?? '';
    return emoji.length > 0 ? `Reacted ${emoji} to a message.` : 'Reacted to a message.';
  }
  if (type === 'order') return 'Placed an order from our catalogue.';

  // `unsupported` is Meta's own word for "I cannot classify this". The error it
  // ships alongside is the only description that exists, so it is quoted.
  const code = message.errors?.[0]?.code;
  const detail = message.errors?.[0]?.title?.trim() ?? message.errors?.[0]?.message?.trim() ?? '';
  const suffix = [code === undefined ? '' : `Meta code ${code}`, detail]
    .filter((part) => part.length > 0)
    .join(', ');
  const named = type.length > 0 ? type : 'unclassifiable';
  return (
    `WhatsApp delivered this as "${named}", a type its API cannot hand over${suffix.length > 0 ? ` (${suffix})` : ''}. ` +
    'Open the WhatsApp app on the phone to read it, or ask the customer to resend it as text.'
  );
}
