'use client';

// useRealtimeChannel - React hook wrapping the sse.ts helper.
//
// T-E2 (Week 6, 2026-09-04). Subscribes to a ticket-authenticated SSE
// channel for the lifetime of the component. On every non-ping event,
// invokes `onMessage` (typically a queryClient.invalidateQueries call
// so the TanStack Query cache refreshes and the page re-renders).
//
// Usage (inside a hook or component):
//   useRealtimeChannel(`chat:${leadId}`, () => {
//     void queryClient.invalidateQueries({ queryKey: ['chat', leadId] });
//   });
//
// ONE STREAM PER CHANNEL (2026-12-12). The same channel is subscribed from
// more than one component - `notifications` is mounted by the header bell AND
// by the notifications page - and each mount used to open its own EventSource.
// Two streams mean two tickets, two reconnect loops and two sets of
// invalidations for one state change. Connections are now shared per channel
// and reference counted: the first subscriber opens the stream, later ones
// join it, and the stream closes when the last one unmounts.
import { useEffect, useRef } from 'react';

import { ssePathForChannel } from '@shadhil/api-types';

import { openStream } from '@/lib/sse';

type Listener = () => void;

type SharedStream = {
  listeners: Set<Listener>;
  close: () => void;
};

/** Open streams for THIS tab, keyed by channel. */
const streams = new Map<string, SharedStream>();

/** Join (or open) the shared stream for `channel`. Returns the leave function. */
function subscribe(channel: string, listener: Listener): () => void {
  let entry = streams.get(channel);
  if (entry === undefined) {
    const listeners = new Set<Listener>();
    const close = openStream<unknown>({
      // The channel -> URL mapping lives in @shadhil/api-types so the hook and
      // the SSE service cannot drift. Before 2026-11-21 this hand-rolled
      // `chat:${id}` -> `/chat/${id}` and had no case for contact threads.
      path: ssePathForChannel(channel),
      channel,
      onMessage: () => {
        // Snapshot: a listener may leave while the loop runs.
        for (const current of Array.from(listeners)) current();
      },
    });
    entry = { listeners, close };
    streams.set(channel, entry);
  }
  const opened = entry;
  opened.listeners.add(listener);

  return () => {
    opened.listeners.delete(listener);
    if (opened.listeners.size > 0) return;
    // Only drop the entry if it is still the one we opened - a leave that
    // races a re-subscribe must not close the newer stream.
    if (streams.get(channel) === opened) streams.delete(channel);
    opened.close();
  };
}

export function useRealtimeChannel(channel: string | null, onMessage: () => void): void {
  // Keep the latest callback in a ref so the effect doesn't re-run
  // (and re-open the stream) when the caller passes a new closure
  // every render.
  const onMessageRef = useRef(onMessage);
  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    if (channel === null || channel.length === 0) return;
    // Guard: EventSource is a browser runtime global. jsdom (the vitest
    // environment) doesn't provide it, so unit tests that mount pages
    // with realtime subscriptions would crash on `new EventSource()`.
    // Skipping the subscription in non-browser runtimes is the honest
    // behavior - tests still exercise the query/mutation paths, and the
    // browser gets the live stream.
    if (typeof EventSource === 'undefined') return;
    return subscribe(channel, () => {
      onMessageRef.current();
    });
  }, [channel]);
}
