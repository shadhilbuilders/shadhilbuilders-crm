import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { CallDto } from '@shadhil/api-types';

import { CallHistory } from './call-history';

const call = (patch: Partial<CallDto> = {}): CallDto => ({
  id: 'call-1',
  leadId: 'lead-1',
  userId: 'user-1',
  direction: 'OUTBOUND',
  status: 'COMPLETED',
  fromNumber: '+918645625049',
  toNumber: '+919876543210',
  startedAt: '2026-12-10T10:00:00.000Z',
  answeredAt: '2026-12-10T10:00:12.000Z',
  endedAt: '2026-12-10T10:02:12.000Z',
  durationSec: 132,
  recordingStatus: 'READY',
  recordingAvailable: true,
  recordingUrl: '/api/bff/media/org-1%2Fcall-1%2Frecording.mp3',
  failureReason: null,
  ...patch,
});

describe('CallHistory', () => {
  it('renders a completed call with friendly labels and its duration', () => {
    const html = renderToStaticMarkup(<CallHistory calls={[call()]} isLoading={false} />);
    expect(html).toContain('Outgoing');
    expect(html).toContain('Completed');
    // 132 seconds is 2:12, never 132.
    expect(html).toContain('2:12');
    expect(html).toContain('+919876543210');
    // Machine values must not reach the screen.
    expect(html).not.toContain('OUTBOUND');
    expect(html).not.toContain('COMPLETED');
  });

  it('keeps the log clear of the Calls title', () => {
    // The title sits in the card header and the log in the content: with no gap
    // the first call row crowds the heading, which is the report. Margin on the
    // scroll box, not padding on the list, so the gap does not scroll away.
    const html = renderToStaticMarkup(<CallHistory calls={[call()]} isLoading={false} />);
    expect(html).toContain('mt-2 max-h-80 overflow-y-auto');
  });

  it('offers a player only when there is audio to play', () => {
    const withAudio = renderToStaticMarkup(<CallHistory calls={[call()]} isLoading={false} />);
    expect(withAudio).toContain('<audio');
    expect(withAudio).toContain('/api/bff/media/org-1%2Fcall-1%2Frecording.mp3');

    const pending = renderToStaticMarkup(
      <CallHistory
        calls={[
          call({ recordingStatus: 'PENDING', recordingAvailable: false, recordingUrl: null }),
        ]}
        isLoading={false}
      />,
    );
    expect(pending).not.toContain('<audio');
    expect(pending).toContain('Recording arrives shortly');
  });

  it('says a call is unanswered instead of showing a fake duration', () => {
    const html = renderToStaticMarkup(
      <CallHistory
        calls={[
          call({
            status: 'MISSED',
            durationSec: null,
            answeredAt: null,
            endedAt: null,
            recordingStatus: 'NONE',
            recordingAvailable: false,
            recordingUrl: null,
          }),
        ]}
        isLoading={false}
      />,
    );
    expect(html).toContain('Missed');
    expect(html).toContain('-');
  });

  it('shows the failure reason when the provider refused the call', () => {
    const html = renderToStaticMarkup(
      <CallHistory
        calls={[
          call({
            status: 'FAILED',
            durationSec: null,
            recordingStatus: 'NONE',
            recordingAvailable: false,
            recordingUrl: null,
            failureReason: 'Number not verified for outbound calls',
          }),
        ]}
        isLoading={false}
      />,
    );
    expect(html).toContain('Number not verified for outbound calls');
  });

  it('says so plainly when there are no calls', () => {
    const html = renderToStaticMarkup(<CallHistory calls={[]} isLoading={false} />);
    expect(html).toContain('No calls logged yet');
    expect(html).not.toContain('<audio');
  });

  it('shows a skeleton while loading rather than an empty state', () => {
    const html = renderToStaticMarkup(<CallHistory calls={undefined} isLoading />);
    expect(html).toContain('Calls');
    expect(html).not.toContain('No calls logged yet');
  });
});
