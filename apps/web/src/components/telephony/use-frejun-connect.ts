'use client';

// The consent handshake, in one hook.
//
// FreJun's flow (docs/dialer/getting-started/authorization): open
// https://product.frejun.com/oauth/authorize/?client_id=… in a window, the user
// accepts, and the code comes back BOTH as a redirect query string and as a
// postMessage to the opener:
//
//   { eventName: 'oauth-code', data: { code, email, state } }
//
// We use the message, because it needs no callback page and keeps the user in
// the CRM. The `state` we generated is echoed back in that message, which is the
// only proof we can check that the code answers OUR request.
import { useCallback, useEffect, useRef, useState } from 'react';

import { useConnectFreJun, useFreJunAuthorizeUrl } from '@/hooks/queries/telephony';

/** Where consent happens. Not the dialer, not the API. */
export const FREJUN_CONSENT_ORIGIN = 'https://product.frejun.com';

type ConsentMessage = {
  eventName?: string;
  data?: { code?: string; email?: string; state?: string };
};

export function useFreJunConnect(options: { onConnected?: () => void } = {}) {
  const authorizeUrl = useFreJunAuthorizeUrl();
  const connect = useConnectFreJun();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const popupRef = useRef<Window | null>(null);
  const stateRef = useRef<string | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== FREJUN_CONSENT_ORIGIN) return;
      const data = (event.data ?? {}) as ConsentMessage;
      if (data.eventName !== 'oauth-code') return;

      const code = data.data?.code ?? '';
      const email = data.data?.email ?? '';
      const state = data.data?.state ?? '';

      // A declined consent arrives as an empty code. Say so plainly rather than
      // exchanging nothing and showing a vendor error.
      if (code === '') {
        setError('FreJun consent was declined.');
        setBusy(false);
        return;
      }
      if (stateRef.current !== null && state !== '' && state !== stateRef.current) {
        // Someone else's consent message, or a stale window. Refuse it: the code
        // would bind to the wrong session.
        setError('The consent window did not match this request. Try again.');
        setBusy(false);
        return;
      }
      if (email === '') {
        setError('FreJun did not return an account email.');
        setBusy(false);
        return;
      }

      connect.mutate(
        { code, email },
        {
          onSuccess: () => {
            setError(null);
            setBusy(false);
            popupRef.current?.close();
            options.onConnected?.();
          },
          onError: (err) => {
            setBusy(false);
            setError(err instanceof Error ? err.message : 'Could not finish connecting FreJun');
          },
        },
      );
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [connect, options]);

  const start = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const { url, state } = await authorizeUrl.mutateAsync();
      stateRef.current = state;
      // A named window, so a second press focuses the existing consent window
      // instead of opening a stack of them.
      popupRef.current = window.open(
        url,
        'frejun-consent',
        'width=520,height=680,menubar=no,toolbar=no',
      );
      if (popupRef.current === null) {
        setBusy(false);
        setError('Your browser blocked the FreJun window. Allow pop-ups for this site.');
      }
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Could not open the FreJun consent window');
    }
  }, [authorizeUrl]);

  return { start, busy, error };
}
