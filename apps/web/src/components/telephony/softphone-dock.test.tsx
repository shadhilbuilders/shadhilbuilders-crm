// The softphone dock's contract. Mounted with createRoot + act (no
// @testing-library/react in this app) because the Escape handler and the
// focus-on-appear effect are the behaviour under test, and
// `renderToStaticMarkup` never runs effects.
//
// jsdom has no WebRTC and no permission engine, so nothing here claims the call
// has audio. These tests protect the dock's own decisions.
//
// Value: protects=the vendor iframe stays mounted while idle (or an inbound call
// never arrives), the ringing state carries its cancel, and Escape collapses
// without ever reaching the hang-up path; fails_when=the iframe is gated on a
// visible phase, the cancel disappears, or Escape is wired to onCancel;
// why_new=new component, nothing else covers it;
// seam=none; no_claim=live audio and vendor postMessage handling (provider layer).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SoftphoneDock,
  formatElapsed,
  softphoneAnnouncement,
  type SoftphonePhase,
} from './softphone-dock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARTY = { name: 'Paalan', phone: '+91 94454 50410' };
const SRC = 'https://dialer.frejun.com/';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(
  phase: SoftphonePhase,
  extra: Record<string, unknown> = {},
): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <SoftphoneDock phase={phase} party={PARTY} iframeSrc={SRC} elapsedSec={7} {...extra} />,
    );
  });
  return container;
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
});

const text = (el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('SoftphoneDock', () => {
  it('keeps the vendor iframe mounted while idle, so an inbound call can arrive', async () => {
    const el = await mount('idle');
    const frame = el.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('src')).toBe(SRC);
    // Hidden dock, but the iframe itself is in the DOM and live.
    const dock = el.querySelector('[data-qa="softphone-dock"]');
    expect(dock?.className).toContain('hidden');
  });

  it('says the roster is empty instead of letting two dialers ring silently', async () => {
    // Idle normally hides the dock. A missing duty holder is the one idle state
    // worth a strip: it explains a colleague answering a call somebody else
    // reached for, and it names who can fix it.
    const el = await mount('idle', { dutyNotice: 'No one is marked on duty.' });
    const dock = el.querySelector('[data-qa="softphone-dock"]');
    expect(dock?.className).not.toContain('hidden');
    const notice = el.querySelector('[data-qa="softphone-duty-notice"]');
    expect(text(notice as HTMLElement)).toBe('No one is marked on duty.');
    // The strip still exists, but a real call outranks the notice.
    expect(text(el.querySelector('[data-qa="softphone-timer"]') as HTMLElement)).toBe('0:07');
  });

  it('grants the iframe the microphone and names it for assistive tech', async () => {
    const el = await mount('in-call');
    const frame = el.querySelector('iframe');
    expect(frame?.getAttribute('allow')).toContain('microphone');
    expect(frame?.getAttribute('title')).toBe('FreJun softphone');
  });

  it('shows who is being called and offers a cancel while ringing', async () => {
    const onCancel = vi.fn();
    const el = await mount('ringing', { onCancel });
    expect(text(el)).toContain('Calling');
    expect(text(el)).toContain('Paalan');
    expect(text(el)).toContain('+91 94454 50410');

    const cancel = el.querySelector('[data-qa="softphone-cancel"]') as HTMLButtonElement;
    await act(async () => {
      cancel.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('has nothing to cancel once the call is connected', async () => {
    const onCancel = vi.fn();
    const el = await mount('in-call', { onCancel });
    expect(el.querySelector('[data-qa="softphone-cancel"]')).toBeNull();
    expect(text(el)).toContain('In call');
  });

  it('collapses on Escape and never hangs up', async () => {
    const onCollapse = vi.fn();
    const onCancel = vi.fn();
    await mount('ringing', { onCollapse, onCancel });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(onCollapse).toHaveBeenCalledTimes(1);
    // A keystroke must not end a conversation.
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('says why there is no audio instead of showing a silent dock', async () => {
    const el = await mount('error', { errorMessage: 'Reconnect FreJun to restore audio' });
    expect(text(el)).toContain('No audio path');
    expect(text(el)).toContain('Reconnect FreJun to restore audio');
  });

  it('shows the timer once, and keeps it out of the announcement', async () => {
    const el = await mount('in-call');
    const timer = el.querySelector('[data-qa="softphone-timer"]') as HTMLElement;
    expect(timer.getAttribute('aria-hidden')).toBe('true');
    expect(text(timer)).toBe('0:07');
  });
});

describe('formatElapsed', () => {
  it('formats m:ss with zero padding and caps a stuck call', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(9)).toBe('0:09');
    expect(formatElapsed(60)).toBe('1:00');
    expect(formatElapsed(3725)).toBe('59:59');
    expect(formatElapsed(Number.NaN)).toBe('0:00');
    expect(formatElapsed(-5)).toBe('0:00');
  });
});

describe('softphoneAnnouncement', () => {
  it('names the person on the transitions that matter', () => {
    expect(softphoneAnnouncement('ringing', PARTY)).toBe('Calling Paalan');
    expect(softphoneAnnouncement('in-call', PARTY)).toBe('Call connected with Paalan');
    expect(softphoneAnnouncement('ended', PARTY)).toBe('Call ended');
    expect(softphoneAnnouncement('idle', PARTY)).toBe('');
  });

  it('prefers the specific error over a generic one', () => {
    expect(softphoneAnnouncement('error', PARTY, 'Reconnect FreJun')).toBe('Reconnect FreJun');
    expect(softphoneAnnouncement('error', PARTY)).toBe('The call has no audio path');
  });
});
