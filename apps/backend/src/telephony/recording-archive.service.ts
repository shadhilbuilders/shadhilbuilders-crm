// Recording archive: pulls each finished call's audio into our own storage.
//
// WHY WE COPY: FreJun keeps recordings for two years and hands out time-limited
// URLs. The client asked for "recorded and playable", and a booking dispute two
// years from now needs the file in our hands, not behind a vendor account that
// could lapse. This is the reason D1 chose "own the files".
//
// NO QUEUE. The repo defers work with cron + claim-lease (OutboundMessage,
// Reminder), so this follows the same shape: pick PENDING rows, CLAIM one with a
// conditional UPDATE that also bumps the attempt counter, and only the winner
// does the download. Two replicas cannot archive the same call twice.
//
// The key is `{organizationId}/...` because MediaKeyScope fails closed on a key
// that does not start with the caller's org - and MediaAccessService must know a
// Call may own that key, or /api/media/:key 404s the recording.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { withRlsContext } from '@shadhil/database';

import { cronContextFor, listOrganizationIds } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';
import { sniffMime } from '../storage/sniff-mime';
import { STORAGE_PROVIDER } from '../storage/storage.tokens';
import type { StorageProvider } from '../storage/storage.provider';
import { TELEPHONY_PROVIDER, type TelephonyProvider } from './telephony.provider';

/** The extension a stored recording gets, keyed by what its bytes actually are. */
const AUDIO_EXTENSION: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
};

const MAX_ATTEMPTS = 5;
/** A call older than this is not worth retrying; FreJun has expired the URL. */
const LOOKBACK_DAYS = 3;
const BATCH = 10;

@Injectable()
export class RecordingArchiveService {
  private readonly logger = new Logger(RecordingArchiveService.name);
  private running = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(TELEPHONY_PROVIDER) private readonly provider: TelephonyProvider,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    // A slow batch must not stack up behind the next minute's tick.
    if (this.running) return;
    this.running = true;
    try {
      const orgs = await listOrganizationIds(this.prisma.$client);
      for (const organizationId of orgs) await this.archiveOrg(organizationId);
    } catch (error) {
      this.logger.error(`Recording archive pass failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async archiveOrg(organizationId: string): Promise<void> {
    const ctx = cronContextFor(organizationId);
    const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    const pending = await withRlsContext(this.prisma.$client, ctx, (tx) =>
      tx.call.findMany({
        where: {
          recordingStatus: 'PENDING',
          recordingAttempts: { lt: MAX_ATTEMPTS },
          startedAt: { gte: since },
        },
        orderBy: { startedAt: 'asc' },
        take: BATCH,
        select: { id: true, providerCallId: true, recordingAttempts: true },
      }),
    );

    for (const row of pending) {
      // Claim: the attempt counter doubles as the lease. Whoever increments it
      // first owns this row for this pass.
      const claimed = await withRlsContext(this.prisma.$client, ctx, (tx) =>
        tx.call.updateMany({
          where: {
            id: row.id,
            recordingStatus: 'PENDING',
            recordingAttempts: row.recordingAttempts,
          },
          data: { recordingAttempts: { increment: 1 } },
        }),
      );
      if (claimed.count === 0) continue;

      try {
        await this.fetchAndStore(organizationId, ctx, row.id, row.providerCallId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const exhausted = row.recordingAttempts + 1 >= MAX_ATTEMPTS;
        this.logger.warn(
          `Recording for call ${row.id} failed (attempt ${row.recordingAttempts + 1}/${MAX_ATTEMPTS}): ${message}`,
        );
        if (exhausted) {
          // Park it visibly. Task 9's UI renders this as "recording unavailable"
          // instead of an empty player, so a failure is not silent.
          await withRlsContext(this.prisma.$client, ctx, (tx) =>
            tx.call.update({
              where: { id: row.id },
              data: { recordingStatus: 'FAILED', failureReason: message.slice(0, 500) },
            }),
          );
        }
      }
    }
  }

  private async fetchAndStore(
    organizationId: string,
    ctx: ReturnType<typeof cronContextFor>,
    callId: string,
    providerCallId: string | null,
  ): Promise<void> {
    if (providerCallId === null) throw new Error('call has no provider id');

    const { url } = await this.provider.fetchRecordingUrl(providerCallId);
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`recording download failed: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error('recording download was empty');
    const sniffed = sniffMime(bytes);
    // Only audio is accepted. A provider that starts answering with an HTML
    // error page, or returns a video, must not be archived as if it were the
    // call: the row would claim READY and play nothing.
    const mimeType = sniffed !== null && sniffed.startsWith('audio/') ? sniffed : 'audio/mpeg';

    const stored = await this.storage.save(bytes, {
      organizationId,
      // THE BYTES DECIDE THE TYPE, NOT THE VENDOR'S FILENAME (2026-12-12).
      // FreJun names every recording `.mp3` and its dashboard serves them as
      // audio/vnd.wave; the first archived call stored a 50.8 s RIFF/WAVE under
      // an .mp3 name, so /api/media answered audio/mpeg for WAV bytes. Chrome
      // sniffs and copes, a stricter client does not.
      mimeType,
      filename: `${callId}.${AUDIO_EXTENSION[mimeType] ?? 'mp3'}`,
      // A recording is a customer conversation. Public by URL means public to
      // anyone who ever sees the link, forever, so it is stored private and
      // read only through the authenticated media route.
      private: true,
    });

    await withRlsContext(this.prisma.$client, ctx, (tx) =>
      tx.call.update({
        where: { id: callId },
        data: { recordingKey: stored.key, recordingStatus: 'READY' },
      }),
    );
  }
}
