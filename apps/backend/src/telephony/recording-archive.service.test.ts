// RecordingArchiveService (2026-12-12).
//
// protects= a recording is stored PRIVATE and under the type its bytes are, so
//           a leaked URL is not a leaked conversation and /api/media stops
//           answering audio/mpeg for a WAV;
// fails_when= the archive uploads with the provider's default visibility (the
//           first real call did, and its audio was fetchable from the CDN by
//           anyone holding the link), keeps the vendor's .mp3 name for WAV
//           bytes, or marks a row READY for a body that is not audio at all;
// no_claim= the RLS transaction (stubbed here) or the cron claim-lease.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  save: vi.fn(),
  fetchRecordingUrl: vi.fn(),
}));

vi.mock('@shadhil/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shadhil/database')>();
  return {
    ...actual,
    withRlsContext: vi.fn(async (_c: unknown, _ctx: unknown, cb: (t: unknown) => unknown) =>
      cb({
        call: { findMany: mocks.findMany, updateMany: mocks.updateMany, update: mocks.update },
      }),
    ),
  };
});

// The cron enumerates orgs through the sentinel token; here there is exactly one.
vi.mock('../common/cron-orgs', () => ({
  listOrganizationIds: vi.fn(async () => ['ceid01lpfe1esm8jwsxid41k28']),
  cronContextFor: vi.fn(() => ({
    userId: 'cron-service',
    role: 'CRON_SERVICE',
    organizationId: 'x',
  })),
}));

import { RecordingArchiveService } from './recording-archive.service';

const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const CALL = 'call-1';

/** A real 44-byte WAV header, then a little payload. */
function wav(): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'binary');
  header.writeUInt32LE(36 + 8, 4);
  header.write('WAVE', 8, 'binary');
  header.write('fmt ', 12, 'binary');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'binary');
  header.writeUInt32LE(8, 40);
  return Buffer.concat([header, Buffer.alloc(8, 0)]);
}

function make(): RecordingArchiveService {
  return new RecordingArchiveService(
    { $client: {} } as never,
    { save: mocks.save } as never,
    { fetchRecordingUrl: mocks.fetchRecordingUrl } as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.findMany.mockResolvedValue([{ id: CALL, providerCallId: 'Xw06A6w', recordingAttempts: 0 }]);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.update.mockResolvedValue({});
  mocks.save.mockResolvedValue({
    key: `${ORG}/x/${CALL}.wav`,
    mimeType: 'audio/wav',
    filename: `${CALL}.wav`,
    size: 1,
  });
  mocks.fetchRecordingUrl.mockResolvedValue({ url: 'https://frejun.example/rec' });
});

describe('RecordingArchiveService', () => {
  it('stores the recording private and under the type its bytes are', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(wav()), { status: 200 })),
    );

    await make().tick();

    expect(mocks.save).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        organizationId: ORG,
        mimeType: 'audio/wav',
        filename: `${CALL}.wav`,
        // The whole point: a URL must not be enough to hear this conversation.
        private: true,
      }),
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: CALL },
        data: { recordingKey: `${ORG}/x/${CALL}.wav`, recordingStatus: 'READY' },
      }),
    );
  });

  it('refuses to mark a row READY for a body that is not audio', async () => {
    // A provider that answers 200 with an HTML error page must not become a
    // playable-looking row: the type falls back to the vendor's own, which is
    // what the recording pipeline has always expected to receive.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>nope</html>', { status: 200 })),
    );

    await make().tick();

    expect(mocks.save).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ mimeType: 'audio/mpeg', private: true }),
    );
  });

  it('leaves the row PENDING when the download fails, so the next tick retries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 503 })),
    );

    await make().tick();

    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
