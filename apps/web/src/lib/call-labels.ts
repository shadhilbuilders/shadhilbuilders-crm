// Friendly copy for call enums.
//
// The API speaks in machine values (OUTBOUND, MISSED, PENDING); a telecaller
// reads this screen all day and should never see one. Kept out of the component
// so a second surface (a calls list, an export) reads the same words instead of
// growing its own map.
import type { CallDirectionDto, CallStatusDto, RecordingStatusDto } from '@shadhil/api-types';

export const CALL_DIRECTION_LABELS: Record<CallDirectionDto, string> = {
  OUTBOUND: 'Outgoing',
  INBOUND: 'Incoming',
};

export const CALL_STATUS_LABELS: Record<CallStatusDto, string> = {
  INITIATING: 'Dialling',
  RINGING: 'Ringing',
  ANSWERED: 'In progress',
  COMPLETED: 'Completed',
  MISSED: 'Missed',
  FAILED: 'Failed',
  BUSY: 'Busy',
};

export const RECORDING_STATUS_LABELS: Record<RecordingStatusDto, string> = {
  NONE: 'Not recorded',
  PENDING: 'Recording arrives shortly',
  READY: 'Recording',
  FAILED: 'Recording unavailable',
};

/** A call that never connected is worth a different tone than one that failed. */
export const CALL_STATUS_TONE: Record<CallStatusDto, 'neutral' | 'positive' | 'negative'> = {
  INITIATING: 'neutral',
  RINGING: 'neutral',
  ANSWERED: 'positive',
  COMPLETED: 'positive',
  MISSED: 'negative',
  FAILED: 'negative',
  BUSY: 'neutral',
};

/** `durationSec` as m:ss, or a dash placeholder when the call never connected. */
export function formatCallDuration(seconds: number | null): string {
  if (seconds === null || seconds < 0) return '-';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
