import { z } from 'zod';

// Telephony DTOs (FreJun slice 1). Kept in api-types so the web app and the
// backend agree on one shape, the same as every other resource in this repo.

export const StartCallDtoSchema = z.object({
  leadId: z.string().min(1, 'leadId is required'),
});
export type StartCallDto = z.infer<typeof StartCallDtoSchema>;

export const CallStatusSchema = z.enum([
  'INITIATING',
  'RINGING',
  'ANSWERED',
  'COMPLETED',
  'MISSED',
  'FAILED',
  'BUSY',
]);
export type CallStatusDto = z.infer<typeof CallStatusSchema>;

export const CallDirectionSchema = z.enum(['OUTBOUND', 'INBOUND']);
export type CallDirectionDto = z.infer<typeof CallDirectionSchema>;

export const RecordingStatusSchema = z.enum(['NONE', 'PENDING', 'READY', 'FAILED']);
export type RecordingStatusDto = z.infer<typeof RecordingStatusSchema>;

/**
 * What the UI gets back. `recordingAvailable` is derived, not stored: a key
 * exists only once the archive job has the bytes, and the player must not
 * offer a URL the media route will 404 on.
 */
export interface CallDto {
  id: string;
  leadId: string;
  userId: string | null;
  direction: CallDirectionDto;
  status: CallStatusDto;
  fromNumber: string;
  toNumber: string;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  recordingStatus: RecordingStatusDto;
  recordingAvailable: boolean;
  /**
   * Same-origin BFF path for the archived audio, or null when there is nothing
   * to play. Built server-side by the media display policy so the browser never
   * invents a storage key or talks to the provider.
   */
  recordingUrl: string | null;
  failureReason: string | null;
}

/** Why the Call action is disabled. Null means it can be pressed. */
export type CallBlockedReason =
  | 'TELEPHONY_NOT_CONFIGURED'
  | 'AGENT_NOT_PROVISIONED'
  | 'LEAD_HAS_NO_PHONE'
  | 'LEAD_BUSY'
  | 'AGENT_BUSY'
  | 'NOT_YOUR_LEAD';
