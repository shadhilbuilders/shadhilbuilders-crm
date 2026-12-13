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

/**
 * The palette, in the order the owner named the colours.
 *
 * The panel fill is a SOLID semantic token pair, not a raw Tailwind palette
 * tint (2026-12-13). `bg-destructive` / `bg-warning` / `bg-success` are the
 * same tokens `Badge variant="success|warning|destructive"` uses, so the flag
 * speaks the app's one colour language and stays inside the contrast gate
 * (`packages/ui-tokens/test/compliance.test.ts`). A raw `bg-red-600` would be
 * invisible to that gate and break silently at the next theme change.
 *
 * The panel keeps its border and padding: a solid fill behind prose at the
 * green pair's 4.53:1 has no headroom, so the fill must stay a panel, not a
 * full-bleed slab. The editor stays neutral on purpose - the tint belongs to
 * the recorded note, not to a half-written sentence.
 *
 * `label` names the MEANING, not the hue (owner: three wordless squares). The
 * words live in `aria-label` and `title` so colour is never the only signal.
 */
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
    label: 'Urgent',
    swatch: 'bg-red-500 hover:bg-red-600 focus-visible:ring-red-500',
    panel: 'bg-destructive text-destructive-foreground',
  },
  {
    value: 'YELLOW',
    label: 'Follow up',
    swatch: 'bg-amber-400 hover:bg-amber-500 focus-visible:ring-amber-400',
    panel: 'bg-warning text-warning-foreground',
  },
  {
    value: 'GREEN',
    label: 'On track',
    swatch: 'bg-emerald-500 hover:bg-emerald-600 focus-visible:ring-emerald-500',
    panel: 'bg-success text-success-foreground',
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
                title={
                  active
                    ? `${colour.label} - click to clear the flag`
                    : `Flag notes as ${colour.label.toLowerCase()}`
                }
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
