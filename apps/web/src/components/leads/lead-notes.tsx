'use client';

/**
 * The lead's notes, with the three colour flags beside them (2026-12-10).
 *
 * Owner's words: "add red, yellow, green button without text beside notes right
 * side, if user click that button change the background color of the notes".
 *
 * Two decisions worth keeping:
 *
 * 1. The colour lives on the lead, not in this component. A flag that vanished
 *    when the page reloaded would be a toy - the whole point is that the next
 *    person to open the lead, or the manager reading over the team's shoulder,
 *    sees it. So the click is a PATCH of `noteColor` and the background follows
 *    `lead.noteColor`.
 * 2. Clicking the active colour clears it. A rep needs a way to undo a wrong
 *    flag, and inventing a fourth "none" button would give an unlabelled row
 *    four buttons where the ask was three.
 *
 * The buttons carry no text, so each one needs `aria-label` and `aria-pressed`
 * to exist for a screen reader at all - a bare coloured square is invisible to
 * one otherwise.
 */
import type { LeadNoteColor } from '@shadhil/api-types';
import { toast } from '@paalstack/react-ui';

import { useUpdateLead } from '@/hooks/queries/crm';

/** The palette, in the order the owner named the colours. */
const NOTE_COLORS: ReadonlyArray<{
  value: Exclude<LeadNoteColor, 'NONE'>;
  label: string;
  /** The small round button itself. */
  swatch: string;
  /** The tinted panel the notes sit on. */
  panel: string;
}> = [
  {
    value: 'RED',
    label: 'Red',
    swatch: 'bg-red-500 hover:bg-red-600 focus-visible:ring-red-500',
    panel: 'border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40',
  },
  {
    value: 'YELLOW',
    label: 'Yellow',
    swatch: 'bg-amber-400 hover:bg-amber-500 focus-visible:ring-amber-400',
    panel: 'border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40',
  },
  {
    value: 'GREEN',
    label: 'Green',
    swatch: 'bg-emerald-500 hover:bg-emerald-600 focus-visible:ring-emerald-500',
    panel: 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40',
  },
];

/** The panel styling for a flag; untinted when the lead carries none. */
function panelClass(noteColor: LeadNoteColor): string {
  const match = NOTE_COLORS.find((c) => c.value === noteColor);
  return match === undefined ? 'border-t' : `rounded-md border px-3 py-2 ${match.panel}`;
}

export function LeadNotes({
  leadId,
  notes,
  noteColor,
}: {
  leadId: string;
  notes: string | null;
  noteColor: LeadNoteColor;
}) {
  const update = useUpdateLead(leadId);

  if (typeof notes !== 'string' || notes.trim().length === 0) return null;

  const setColor = (next: LeadNoteColor): void => {
    update.mutate(
      // Only the flag travels: the endpoint treats an absent field as "leave it
      // alone", so this can never touch the note text the rep wrote.
      { id: leadId, noteColor: next },
      {
        onError: (error) => {
          toast.error(error instanceof Error ? error.message : 'Could not set the note colour');
        },
      },
    );
  };

  return (
    <div className="border-t pt-3" data-qa="lead-notes">
      <div className="flex items-start justify-between gap-3">
        <div className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
          Notes
        </div>
        <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label="Note colour">
          {NOTE_COLORS.map((colour) => {
            const active = noteColor === colour.value;
            return (
              <button
                key={colour.value}
                type="button"
                aria-label={
                  active
                    ? `Clear the ${colour.label.toLowerCase()} note flag`
                    : `Flag notes ${colour.label.toLowerCase()}`
                }
                aria-pressed={active}
                title={active ? `${colour.label} (click to clear)` : colour.label}
                disabled={update.isPending}
                onClick={() => {
                  setColor(active ? 'NONE' : colour.value);
                }}
                data-qa={`note-color-${colour.value.toLowerCase()}`}
                className={[
                  'size-5 rounded-full border border-black/10 transition',
                  'focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-none',
                  'disabled:cursor-not-allowed disabled:opacity-60',
                  colour.swatch,
                  // The active flag is ringed rather than enlarged, so the three
                  // buttons keep one size and the row does not jump on click.
                  active ? 'ring-foreground/40 ring-2 ring-offset-1' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
            );
          })}
        </div>
      </div>
      <div className={`mt-2 ${panelClass(noteColor)}`} data-note-color={noteColor}>
        <p className="text-sm whitespace-pre-wrap">{notes}</p>
      </div>
    </div>
  );
}
