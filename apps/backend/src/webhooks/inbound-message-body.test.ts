// Every inbound message gets a body a person can read.
//
// Value: protects=the two blank bubbles production showed on 2026-12-14 (customer
// wrote, CRM displayed "1 message" and nothing else) and the rest of the same
// class: a photo's caption, a sticker, a shared location, a quick-reply label, and
// the one case where Meta refuses to hand over the content at all;
// fails_when=an unreadable type is stored as an empty string, a caption is dropped
// because the type is not "text", or the placeholder invents content it cannot
// know; why_new=nothing composed inbound bodies outside the controller, so the
// rule had no home and no test; seam=none for the pure function, the vendor read
// stays in the controller; no_claim=that the WhatsApp app on the phone can always
// show more than the API can.
import { describe, expect, it } from 'vitest';

import { readInboundBody, type MetaInboundMessage } from './inbound-message-body';

describe('readInboundBody', () => {
  it('keeps the customer’s own words for text', () => {
    expect(
      readInboundBody({ type: 'text', text: { body: 'Need a 3BHK in Medavakkam' } }, false),
    ).toBe('Need a 3BHK in Medavakkam');
  });

  it('keeps a photo’s caption, which is the only text the customer typed', () => {
    const message: MetaInboundMessage = {
      type: 'image',
      image: { id: '1234', mime_type: 'image/jpeg', caption: 'This is the plot' },
    };
    expect(readInboundBody(message, true)).toBe('This is the plot');
  });

  it('leaves the body empty when the attachment itself is the message', () => {
    // The bubble renders the image; a caption repeating "image" would be noise.
    expect(readInboundBody({ type: 'video', video: { id: '9' } }, true)).toBe('');
  });

  it('says the attachment is missing instead of showing nothing', () => {
    const body = readInboundBody({ type: 'image', image: { id: '9' } }, false);
    expect(body).toContain('did not let the CRM download');
    expect(body).toContain('WhatsApp app');
  });

  it('reads a quick-reply button label', () => {
    expect(readInboundBody({ type: 'button', button: { text: 'Yes, confirm' } }, false)).toBe(
      'Yes, confirm',
    );
  });

  it('reads an interactive list pick', () => {
    expect(
      readInboundBody(
        { type: 'interactive', interactive: { type: 'list_reply', list_reply: { title: '2BHK' } } },
        false,
      ),
    ).toBe('2BHK');
  });

  it('turns a shared location into coordinates a rep can read', () => {
    const body = readInboundBody(
      { type: 'location', location: { latitude: 12.9698, longitude: 80.22, name: 'Site office' } },
      false,
    );
    expect(body).toBe('Shared a location: 12.9698, 80.22 (Site office)');
  });

  it('names the contact on a shared card', () => {
    const body = readInboundBody(
      {
        type: 'contacts',
        contacts: [{ name: { formatted_name: 'Priya' }, phones: [{ phone: '+91 90000 00000' }] }],
      },
      false,
    );
    expect(body).toBe('Shared a contact card: Priya, +91 90000 00000');
  });

  it('does not call an emoji reaction a message from the customer', () => {
    expect(readInboundBody({ type: 'reaction', reaction: { emoji: '👍' } }, false)).toBe(
      'Reacted 👍 to a message.',
    );
  });

  describe('the production case: Meta delivers a type it cannot classify', () => {
    // Copied from WebhookEvent.payload on 2026-12-14 for lead
    // cmxknuj6609uj01qucc60buud. Both of those rows stored body = ''.
    const unsupported: MetaInboundMessage = {
      id: 'wamid.HBgLMTU1NTc2MDk1NzAVAgASGBIzMzFGRUU1NTBGM0I0MTlEOEMA',
      type: 'unsupported',
      errors: [
        {
          code: 131051,
          title: 'Message type unknown',
          message: 'Message type unknown',
          error_data: { details: 'Message type is currently not supported.' },
        },
      ],
      unsupported: { type: 'unknown', raw_type: 'unknown' },
    } as MetaInboundMessage;

    it('never stores an empty body for it', () => {
      expect(readInboundBody(unsupported, false).length).toBeGreaterThan(0);
    });

    it('names the Meta code, so the rep can tell an operator something exact', () => {
      const body = readInboundBody(unsupported, false);
      expect(body).toContain('131051');
      expect(body).toContain('Message type unknown');
    });

    it('sends the rep somewhere that can actually show the message', () => {
      expect(readInboundBody(unsupported, false)).toContain('WhatsApp app on the phone');
    });

    it('does not pretend to know what the customer wrote', () => {
      const body = readInboundBody(unsupported, false);
      expect(body).not.toMatch(/photo|video|location|text message:/i);
    });
  });

  it('names an unknown type rather than swallowing it', () => {
    const body = readInboundBody({ type: 'some_future_type' } as MetaInboundMessage, false);
    expect(body).toContain('some_future_type');
    expect(body).toContain('WhatsApp app on the phone');
  });
});
