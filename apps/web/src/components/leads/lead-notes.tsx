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
 * The palette and the buttons moved to `shared/NoteColorButtons` on 2026-12-13,
 * when the Messages inbox started showing the same notes as a chat. One palette,
 * two surfaces, so "Urgent" cannot be red on one screen and amber on the other.
 */
import type { LeadNoteColor } from '@shadhil/api-types';

import { NOTE_COLORS, NoteColorButtons } from '@/components/shared/NoteColorButtons';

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
  if (typeof notes !== 'string' || notes.trim().length === 0) return null;

  return (
    <div className="border-t pt-3" data-qa="lead-notes">
      <div className="flex items-start justify-between gap-3">
        <div className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
          Notes
        </div>
        <NoteColorButtons leadId={leadId} noteColor={noteColor} />
      </div>
      <div className={`mt-2 pt-2 ${panelClass(noteColor)}`} data-note-color={noteColor}>
        <p className="text-sm whitespace-pre-wrap">{notes}</p>
      </div>
    </div>
  );
}
