// The softphone's vendor-message state machine, as a pure function.
//
// Kept out of the React component on purpose: the component is untestable
// without a browser and a WebRTC stack, but the rules about which message moves
// the dock into which phase are exactly where a bug would hide, and those test
// in microseconds.
//
// The vendor contract (frejun.com/docs/dialer/calling/dialer-widget):
//   parent -> iframe  authorize {access_token, user_email}
//                     initiate-call {user_email, candidate_number, candidate_name, ...}
//   iframe -> parent  ready, incoming-call, close, height-change, unauthorized, end-call-error
import type { SoftphonePhase, SoftphoneParty } from '@/components/telephony/softphone-dock';

export const FREJUN_DIALER_ORIGIN = 'https://dialer.frejun.com';

export type SoftphoneState = {
  phase: SoftphonePhase;
  party: SoftphoneParty | null;
  /** Epoch ms the current phase began, so the timer does not reset on re-render. */
  since: number | null;
  errorMessage?: string;
};

export const INITIAL_SOFTPHONE_STATE: SoftphoneState = {
  phase: 'idle',
  party: null,
  since: null,
};

export type VendorMessage = {
  eventName?: string;
  data?: Record<string, unknown> | null;
};

/** Only accept messages from the vendor origin. A page can post us anything. */
export function isVendorMessage(origin: string, expected: string = FREJUN_DIALER_ORIGIN): boolean {
  return origin === expected;
}

function partyFrom(data: Record<string, unknown> | null | undefined): SoftphoneParty | null {
  if (data == null) return null;
  const name = typeof data.candidate_name === 'string' ? data.candidate_name : '';
  const phone = typeof data.candidate_number === 'string' ? data.candidate_number : '';
  if (name === '' && phone === '') return null;
  // A customer we have never spoken to has no name in the payload; the number
  // is the identifier, and the dock shows "-" rather than an empty gap.
  return { name: name === '' ? 'Unknown caller' : name, phone: phone === '' ? '—' : phone };
}

export function applyVendorMessage(
  state: SoftphoneState,
  message: VendorMessage,
  now: number = Date.now(),
): SoftphoneState {
  switch (message.eventName) {
    case 'incoming-call':
      // An inbound call is the case the client asked for by name: the customer
      // calls back on the virtual number and the assigned telecaller's dock
      // rings.
      return { phase: 'ringing', party: partyFrom(message.data), since: now };
    case 'close':
      return { ...state, phase: 'ended', since: now };
    case 'unauthorized':
      return {
        phase: 'error',
        party: state.party,
        since: now,
        errorMessage: 'FreJun rejected the softphone session. Reconnect FreJun.',
      };
    case 'end-call-error':
      return {
        phase: 'error',
        party: state.party,
        since: now,
        errorMessage:
          typeof message.data?.message === 'string'
            ? message.data.message
            : 'The call could not be ended',
      };
    case 'ready':
      // A `ready` means the widget has just come up and is asking to be
      // authorized. If we were showing an error, that error is already history:
      // it was about a session that no longer exists ("Reconnect FreJun", or a
      // widget that never loaded). Leaving it on screen is the bug the owner hit
      // on 2026-12-13 - he reconnected FreJun, the dock still said No audio path,
      // and the popup never went away because no later event clears `error`.
      return state.phase === 'error' ? { phase: 'idle', party: null, since: null } : state;
    case 'height-change':
    default:
      // Nothing about the phase changes; the caller handles `ready` by
      // authorizing, which is a side effect rather than a state transition.
      return state;
  }
}

/** What we post once, so the iframe knows who it is acting as. */
export function buildAuthorize(session: {
  accessToken: string;
  frejunEmail: string;
}): Record<string, unknown> {
  return {
    eventName: 'authorize',
    data: { access_token: session.accessToken, user_email: session.frejunEmail },
  };
}
