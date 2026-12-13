'use client';

/**
 * The three note flags, in one place (2026-12-13).
 *
 * The palette and the buttons that set it used to live only inside
 * `lead-notes.tsx`, which was fine while the lead page was the only surface
 * with notes on it. The Messages inbox now shows the same notes as a chat, so
 * the same three buttons have to appear there too - and two copies of a
 * colour map is exactly how "Urgent" ends up red on one screen and amber on
 * the other.
 *
 * The flag itself stays on the LEAD (`lead.noteColor`), not on a message. A rep
 * who marks a lead urgent in Messages expects the lead page to say the same
 * thing a minute later; per-note colour would let those two disagree.
 */
import type { LeadNoteColor } from '@shadhil/api-types';
import { toast } from '@paalstack/react-ui';

import { useUpdateLead } from '@/hooks/queries/crm';
import type { NoteTint } from '@/components/shared/LeadChatPane';

/**
 * The palette, in the order the owner named the colours.
 *
 * The panel fill is a SOLID semantic token pair, not a raw Tailwind palette
 * tint. `bg-destructive` / `bg-warning` / `bg-success` are the same tokens
 * `Badge` uses and the same pairs the chat bubble uses, so the flag speaks the
 * app's one colour language and stays inside the contrast gate
 * (`packages/ui-tokens/test/compliance.test.ts`).
 *
 * `label` names the MEANING, not the hue: the buttons carry no text, so the
 * words live in `aria-label` and `title` and colour is never the only signal.
 */
export const NOTE_COLORS: ReadonlyArray<{
  value: Exclude<LeadNoteColor, 'NONE'>;
  label: string;
  /** The small round button itself. */
  swatch: string;
  /** The tinted panel the lead page's notes sit on. */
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

/** The chat bubble equivalent of a lead's flag: `NONE` means "no tint". */
export function noteTintOf(noteColor: LeadNoteColor | null | undefined): NoteTint | null {
  if (noteColor === 'RED' || noteColor === 'YELLOW' || noteColor === 'GREEN') return noteColor;
  return null;
}

export function NoteColorButtons({
  leadId,
  noteColor,
  className,
}: {
  leadId: string;
  noteColor: LeadNoteColor;
  className?: string;
}) {
  const update = useUpdateLead(leadId);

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
    <div
      className={['flex shrink-0 items-center gap-1.5', className ?? ''].filter(Boolean).join(' ')}
      role="group"
      aria-label="Note colour"
    >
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
  );
}
