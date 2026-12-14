'use client';

// The softphone dock: the chrome WE own, plus the vendor's iframe underneath.
//
// Design decisions this file implements (plan-design-review 2026-12-12):
//   - It docks along the bottom of the shell, so a call survives navigation and
//     the page underneath stays usable while someone is talking.
//   - We own ONE thin strip (state, lead, number, elapsed, collapse). Mute, hold
//     and hang-up live inside FreJun's iframe; a second set of our own would give
//     two ways to end a call.
//   - THE IFRAME IS ALWAYS MOUNTED, even when there is nothing to show. FreJun
//     delivers the agent leg to the softphone, so an iframe that only exists
//     during a call can never receive an inbound one. Idle means hidden, not
//     unmounted.
//   - Escape collapses the dock. It never hangs up: a keystroke must not end a
//     conversation.
//   - Presentational on purpose. It renders the phase it is given and calls back;
//     the provider above owns the FreJun postMessage state machine and the timer.
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { cn } from '@paalstack/react-ui/lib';

export type SoftphonePhase = 'idle' | 'connecting' | 'ringing' | 'in-call' | 'ended' | 'error';

export type SoftphoneParty = {
  name: string;
  /** Already formatted for display; the strip is not the place to parse E.164. */
  phone: string;
};

const PHASE_LABEL: Record<Exclude<SoftphonePhase, 'idle'>, string> = {
  connecting: 'Connecting',
  ringing: 'Calling',
  'in-call': 'In call',
  ended: 'Call ended',
  error: 'No audio path',
};

const DOT_TONE: Record<Exclude<SoftphonePhase, 'idle'>, string> = {
  connecting: 'bg-muted-foreground/50',
  ringing: 'bg-muted-foreground/50',
  'in-call': 'bg-emerald-500',
  ended: 'bg-muted-foreground/50',
  error: 'bg-destructive',
};

/**
 * `m:ss`, tabular. Seconds are capped so a stuck call cannot render 400:00 and
 * start pushing the strip wider than the dock.
 */
export function formatElapsed(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const capped = Math.min(safe, 59 * 60 + 59);
  const minutes = Math.floor(capped / 60);
  const seconds = capped % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * What a screen reader hears. The timer is deliberately excluded: announcing
 * every second would be unusable, so the strip is aria-hidden and this sentence
 * carries the transition instead.
 */
export function softphoneAnnouncement(
  phase: SoftphonePhase,
  party: SoftphoneParty | null,
  errorMessage?: string,
): string {
  const who = party?.name ?? 'the contact';
  switch (phase) {
    case 'idle':
      return '';
    case 'connecting':
      return 'Connecting the call';
    case 'ringing':
      return `Calling ${who}`;
    case 'in-call':
      return `Call connected with ${who}`;
    case 'ended':
      return 'Call ended';
    case 'error':
      return errorMessage ?? 'The call has no audio path';
  }
}

export function SoftphoneDock({
  phase,
  party = null,
  elapsedSec = 0,
  iframeSrc,
  iframeTitle = 'FreJun softphone',
  iframeRef,
  errorMessage,
  dutyNotice,
  onCancel,
  onCollapse,
  onConnect,
  connectBusy = false,
}: {
  phase: SoftphonePhase;
  party?: SoftphoneParty | null;
  elapsedSec?: number;
  /** The vendor dialer origin. Rendered even when idle so inbound can arrive. */
  iframeSrc?: string;
  iframeTitle?: string;
  /** The provider needs the element to post into; the dock still owns it. */
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  errorMessage?: string;
  /**
   * Shown in the strip when the shared seat has no one marked on duty
   * (2026-12-14). It makes the dock visible at idle: a telecaller who is about
   * to wonder why two laptops ring deserves to see the reason before a customer
   * calls, not after.
   */
  dutyNotice?: string;
  /** Hangs up the outbound leg while it is still ringing. */
  onCancel?: () => void;
  /** Hides the dock without touching the call. */
  onCollapse?: () => void;
  /** Offers the fix inside the failure, instead of sending someone hunting. */
  onConnect?: () => void;
  connectBusy?: boolean;
}) {
  const idle = phase === 'idle';
  // Idle normally hides the dock, because there is nothing to say. A missing
  // duty holder IS something to say.
  const visible = !idle || dutyNotice !== undefined;
  const regionRef = useRef<HTMLElement | null>(null);

  // Escape collapses, never hangs up. Bound to the window because a telecaller
  // is usually looking at the lead, not at the dock.
  useEffect(() => {
    if (!visible || onCollapse === undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCollapse();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, onCollapse]);

  // Focus the dock when it appears so a keyboard user lands on the call rather
  // than having to tab back to the bottom of the page.
  useEffect(() => {
    if (visible) regionRef.current?.focus();
  }, [visible]);

  return (
    <div
      data-qa="softphone-dock"
      className={cn(
        'pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center',
        visible ? 'block' : 'hidden',
      )}
    >
      <section
        ref={regionRef}
        tabIndex={-1}
        aria-label="Softphone"
        aria-live="polite"
        style={{ boxShadow: 'var(--dock-elevation)' }}
        className={cn(
          'border-border bg-card pointer-events-auto w-full border-t',
          // Phone: full width, safe area for the home indicator. Desktop: a
          // column that does not sprawl across a 2560px monitor.
          'pb-[env(safe-area-inset-bottom)] sm:mx-auto sm:max-w-3xl sm:rounded-t-lg',
          'motion-safe:transition-transform motion-safe:duration-150',
        )}
      >
        <div
          className="flex items-center gap-3 px-3"
          style={{ height: 'var(--dock-strip-height)' }}
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-2 shrink-0 rounded-full',
              idle ? 'bg-amber-500' : DOT_TONE[phase as Exclude<SoftphonePhase, 'idle'>],
            )}
          />
          <div className="min-w-0 flex-1" aria-hidden="true">
            <div className="flex items-baseline gap-2">
              <span className="text-xs font-semibold tracking-wide uppercase">
                {idle ? 'Softphone' : PHASE_LABEL[phase as Exclude<SoftphonePhase, 'idle'>]}
              </span>
              {party !== null && <span className="truncate text-sm font-medium">{party.name}</span>}
              {party !== null && (
                <span className="text-muted-foreground truncate text-xs tabular-nums">
                  {party.phone}
                </span>
              )}
            </div>
            {phase === 'error' && errorMessage !== undefined && (
              <p className="text-destructive truncate text-xs">{errorMessage}</p>
            )}
            {dutyNotice !== undefined && phase !== 'error' && (
              <p className="text-muted-foreground truncate text-xs" data-qa="softphone-duty-notice">
                {dutyNotice}
              </p>
            )}
          </div>

          <span
            aria-hidden="true"
            data-qa="softphone-timer"
            className="text-muted-foreground shrink-0 text-sm tabular-nums"
          >
            {formatElapsed(elapsedSec)}
          </span>

          {phase === 'error' && onConnect !== undefined && (
            <button
              type="button"
              data-qa="softphone-connect"
              onClick={onConnect}
              disabled={connectBusy}
              className={cn(
                'bg-primary text-primary-foreground inline-flex h-11 min-w-11 items-center justify-center rounded-md px-3 text-sm font-medium',
                'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none disabled:opacity-60',
              )}
            >
              {connectBusy ? 'Opening...' : 'Connect FreJun'}
            </button>
          )}

          {phase === 'ringing' && onCancel !== undefined && (
            <button
              type="button"
              data-qa="softphone-cancel"
              onClick={onCancel}
              className={cn(
                'border-border hover:bg-muted inline-flex h-11 min-w-11 items-center justify-center rounded-md border px-3 text-sm font-medium',
                'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none',
              )}
            >
              Cancel
            </button>
          )}

          {onCollapse !== undefined && (
            <button
              type="button"
              data-qa="softphone-collapse"
              onClick={onCollapse}
              aria-label="Collapse softphone"
              className={cn(
                'text-muted-foreground hover:text-foreground inline-flex size-11 items-center justify-center rounded-md',
                'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none',
              )}
            >
              <span aria-hidden="true">×</span>
            </button>
          )}
        </div>

        {/* Announced once per transition, not per second. */}
        <p className="sr-only" role="status">
          {softphoneAnnouncement(phase, party, errorMessage)}
        </p>

        {iframeSrc !== undefined && (
          <iframe
            ref={iframeRef}
            src={iframeSrc}
            title={iframeTitle}
            // The parent Permissions-Policy must also name this origin
            // (src/lib/security-headers.ts). allow alone is not enough.
            allow="microphone"
            aria-hidden={!visible}
            tabIndex={visible ? 0 : -1}
            className={cn(
              'bg-card w-full border-0',
              // Hidden while idle, but mounted: this iframe is how an inbound
              // call reaches the telecaller at all.
              visible ? 'h-[60vh] sm:h-[420px]' : 'h-0',
            )}
          />
        )}
      </section>
    </div>
  );
}
