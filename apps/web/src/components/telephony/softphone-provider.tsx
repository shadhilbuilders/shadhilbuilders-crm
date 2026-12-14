'use client';

// Bridges the two halves of the softphone: the session route (which holds the
// grant) and the dock (which shows the state). It owns three things and no more:
//
//   1. the vendor iframe, mounted once for the whole session so an inbound call
//      has somewhere to arrive;
//   2. the postMessage handshake with https://dialer.frejun.com, origin-checked;
//   3. the elapsed timer, which ticks here so the dock stays presentational.
//
// Deliberately NOT owned here: dialing rules. Which number to call from, whether
// the org has telephony, whether this user may call this lead - the server
// decides all of it, and the browser only asks for a session.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import type { SoftphoneSessionState } from '@shadhil/api-types';

import { useSoftphoneSession, useTelephonyDuty } from '@/hooks/queries/telephony';
import {
  FREJUN_DIALER_ORIGIN,
  INITIAL_SOFTPHONE_STATE,
  applyVendorMessage,
  buildAuthorize,
  isVendorMessage,
  type SoftphoneState,
} from '@/lib/softphone';
import { SoftphoneDock } from './softphone-dock';
import { useFreJunConnect } from './use-frejun-connect';
import { useQueryClient } from '@tanstack/react-query';
import { telephonySeatKey } from '@/hooks/queries/telephony';

export type SoftphoneTarget = { number: string; name: string };

type SoftphoneApi = {
  /**
   * Tell the dock a call is being placed. It does NOT dial: POST
   * /telephony/calls is the only initiator, because that is where ownership,
   * LEAD_BUSY and the org's single number are enforced. A second path here would
   * be a second set of rules.
   */
  showOutgoing: (target: SoftphoneTarget) => void;
  /** True once a session exists, so a caller can disable a button instead of
   *  letting someone press it and read an error. */
  connected: boolean;
};

const SoftphoneContext = createContext<SoftphoneApi | null>(null);

export function useSoftphone(): SoftphoneApi {
  const api = useContext(SoftphoneContext);
  if (api === null) {
    throw new Error('useSoftphone must be used inside <SoftphoneProvider>');
  }
  return api;
}

const CONNECT_PROMPT = 'Connect FreJun in your profile to place calls';

export function SoftphoneProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  /** Off for a signed-out or customer shell: no session request, no dock. */
  enabled?: boolean;
}) {
  const session = useSoftphoneSession(enabled);
  const queryClient = useQueryClient();
  const [state, setState] = useState<SoftphoneState>(INITIAL_SOFTPHONE_STATE);
  const [collapsed, setCollapsed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  const sessionState = (session.data as SoftphoneSessionState | undefined) ?? null;
  const sessionData = sessionState?.connected === true ? sessionState : null;

  // WHO ANSWERS (2026-12-14): the shared FreJun account is one agent, so every
  // logged-in dialer rings at once. With nobody marked on duty the roster cannot
  // say who is meant to pick up, and telecallers find that out by hearing a
  // colleague answer a call they were reaching for. Ask only once there is a
  // session to warn about.
  const duty = useTelephonyDuty(enabled && sessionData !== null);
  const dutyState = duty.data;
  const dutyNotice =
    dutyState !== undefined &&
    dutyState.sharedSeatInUse &&
    dutyState.dutyUserId === null &&
    sessionData !== null
      ? 'No one is marked on duty, so every open dialer rings. An admin picks who answers in Settings.'
      : undefined;
  // Consent is offered from the failure that needs it: press Call with no
  // grant, and the dock's error state carries the button.
  const frejun = useFreJunConnect();

  const post = useCallback((payload: Record<string, unknown>) => {
    // targetOrigin, not '*': the token must not be readable by whatever else
    // might be framed on this page.
    frameRef.current?.contentWindow?.postMessage(payload, FREJUN_DIALER_ORIGIN);
  }, []);

  // The handshake and the event stream from the vendor.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!isVendorMessage(event.origin)) return;
      const data = (event.data ?? {}) as { eventName?: string; data?: Record<string, unknown> };

      if (data.eventName === 'ready' && sessionData !== null) {
        // Authorizing on every `ready` is correct: the iframe reloads on its own
        // schedule and comes back unauthenticated.
        post(buildAuthorize(sessionData));
        // ...and a widget that has just come up proves any error on screen is
        // stale (see applyVendorMessage). The early return used to skip the state
        // machine entirely, which is why the error strip outlived the reconnect.
        setState((prev) => applyVendorMessage(prev, data));
        return;
      }
      setState((prev) => {
        const next = applyVendorMessage(prev, data);
        // A new call always re-opens a collapsed dock: the strip is the only
        // indication that a customer is calling.
        if (next.since !== prev.since) setCollapsed(false);
        // T-SEAT-LOCK (2026-12-12): the vendor just told us the call is over, so
        // the "wait for them" message on the other tabs is already stale. Ask
        // the seat now instead of leaving them locked out for the next poll.
        if (next.phase === 'ended' && prev.phase !== 'ended') {
          void queryClient.invalidateQueries({ queryKey: telephonySeatKey });
        }
        return next;
      });
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [post, sessionData]);

  // One timer for the strip, running only while a call is on screen.
  const ticking =
    state.phase === 'connecting' || state.phase === 'ringing' || state.phase === 'in-call';
  useEffect(() => {
    if (!ticking) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);

  // The session arrives after the iframe did; authorize as soon as we have both.
  useEffect(() => {
    if (sessionData !== null) post(buildAuthorize(sessionData));
  }, [post, sessionData]);

  // RECONNECT CLEARS A STALE ERROR (owner, 2026-12-13: "even when i connected
  // with frejun the error popup messages still shows"). The error the user is
  // told to fix by reconnecting has to disappear once the reconnect lands -
  // otherwise the instruction outlives its own cause and the strip stays red for
  // the rest of the session.
  useEffect(() => {
    if (sessionData === null) return;
    setState((prev) =>
      prev.phase === 'error' ? { phase: 'idle', party: null, since: null } : prev,
    );
  }, [sessionData]);

  const showOutgoing = useCallback(
    (target: SoftphoneTarget) => {
      // CALLING OFF IS A TOAST, NOT A DOCK (owner, 2026-12-14). The server refuses
      // the placement anyway, and the call site already toasts that refusal, so
      // opening the strip here would say the same thing twice and leave a bar
      // pinned to the bottom of the page that nothing can clear.
      if (
        sessionState !== null &&
        !sessionState.connected &&
        sessionState.reason === 'CALLS_DISABLED'
      ) {
        return;
      }
      setCollapsed(false);
      const party = { name: target.name, phone: target.number };
      if (sessionData === null) {
        setState({
          phase: 'error',
          party,
          since: Date.now(),
          // The server's own words when it has them: "not configured" (an
          // operator job) reads very differently from "connect FreJun".
          errorMessage:
            sessionState !== null && !sessionState.connected
              ? sessionState.message
              : CONNECT_PROMPT,
        });
        return;
      }
      // The server dials. Until its webhook arrives the strip says Connecting,
      // which is true: the customer's phone has not rung yet either.
      setState({ phase: 'connecting', party, since: Date.now() });
    },
    [sessionData, sessionState],
  );

  const api = useMemo<SoftphoneApi>(
    () => ({ showOutgoing, connected: sessionData !== null }),
    [sessionData, showOutgoing],
  );

  const elapsedSec = state.since === null ? 0 : Math.floor((now - state.since) / 1000);

  return (
    <SoftphoneContext.Provider value={api}>
      {children}
      <SoftphoneDock
        phase={collapsed && state.phase !== 'ringing' ? 'idle' : state.phase}
        party={state.party}
        elapsedSec={elapsedSec}
        // Only for a connected user: there is no softphone to show otherwise,
        // and loading a third-party frame on every page for everyone is a
        // needless network dependency.
        iframeSrc={sessionData === null ? undefined : `${FREJUN_DIALER_ORIGIN}/`}
        iframeRef={frameRef}
        errorMessage={state.errorMessage}
        dutyNotice={dutyNotice}
        onCancel={() => {
          // Best effort: the widget owns hang-up, and this message is only sent
          // so a mis-dial does not keep ringing. A vendor that ignores it costs
          // nothing; a UI that refuses to close costs the telecaller a call.
          post({ eventName: 'end-call' });
          setState((prev) => ({ ...prev, phase: 'ended', since: Date.now() }));
        }}
        onCollapse={() => setCollapsed(true)}
        onConnect={() => void frejun.start()}
        connectBusy={frejun.busy}
      />
    </SoftphoneContext.Provider>
  );
}
