'use client';

// ReasonSuggestions - one phrase list, three reason surfaces (2026-12-13).
//
// The reassign dialog, the co-owner dialog and the status-change reason field
// all ask a manager to write why they moved a lead. Typing it from scratch
// every time produces four spellings of "on leave", so the same six phrases
// are offered as chips everywhere. One component, not three copies of the
// list: the surfaces are different, the vocabulary is not.
//
// Clicking a chip must never turn the audit trail into a pile of glued
// phrases. The rule, in order:
//   - field empty                   -> the phrase
//   - field is another suggestion   -> replace it, so the trail reads
//                                      "Territory change", not a chain
//   - the user typed their own text -> append on a NEW line, never destroy it
//
// The chips are `type="button"` on purpose: a chip inside a <form> must not
// submit it, and a rep clicking "Territory change" after choosing an assignee
// would otherwise fire the mutation halfway through the form.
import { Button } from '@paalstack/react-ui';

/**
 * What a manager tells the person taking a lead over (2026-12-13, owner's list).
 *
 * Ten of the thirty-odd lines the owner pasted, chosen so each chip answers a
 * different question: how fast, what to ask, what to offer, what to check, and
 * which handover it is. Near-duplicates were cut - "call the customer" appears
 * four times in the original list and would have produced four chips that read
 * the same on a screen a manager scans in two seconds.
 *
 * These are INSTRUCTIONS to the assignee, not the audit reasons offered by the
 * status-change field, which is why they are a separate list.
 */
export const ASSIGN_REASON_SUGGESTIONS = [
  'Please contact this lead as soon as possible.',
  'Call the customer and understand their requirements.',
  'Connect with the customer and share the relevant property details.',
  'Please take ownership of this lead and follow up regularly.',
  'Verify the lead details and update the CRM.',
  "Check the customer's availability and schedule a site visit.",
  'Explain the project details and encourage a property visit.',
  'Share the latest project updates with the customer.',
  'Customer has shown strong interest. Prioritize this lead.',
  "Confirm the customer's budget and payment preferences.",
] as const;

/** The phrases a manager actually writes - the same list on every surface. */
export const REASON_SUGGESTIONS = [
  'On leave - load rebalanced',
  'Customer asked for a different contact',
  'Language mismatch with the customer',
  'Territory change',
  'New joiner - first allocation',
  'Performance review',
] as const;

/**
 * The phrases a LOST/closed lead is actually closed for. A reassignment reason
 * ("On leave - load rebalanced") is not a loss reason; putting it on the close
 * field would write a false sentence into an audit row, so that surface gets its
 * own list.
 */
export const LOSS_REASON_SUGGESTIONS = [
  'Budget above the current price',
  'Chose a competitor project',
  'Location not suitable',
  'Could not reach after 3 follow-ups',
  'Loan or approval fell through',
] as const;

const SUGGESTION_SET: ReadonlySet<string> = new Set(REASON_SUGGESTIONS);

/**
 * The next value for the reason field after a chip click.
 *
 * Exported so the dialogs (and their tests) can assert the rule without
 * re-rendering a chip. Whitespace-only input counts as empty - a field holding
 * a stray space should not gain a leading blank line.
 */
export function reasonWithSuggestion(
  current: string,
  phrase: string,
  phrases: readonly string[] = REASON_SUGGESTIONS,
): string {
  const trimmed = current.trim();
  if (trimmed.length === 0) return phrase;
  // Replace when the field holds another suggestion FROM THIS LIST (the default
  // list keeps its precomputed set; a custom list is six strings).
  const isSuggestion =
    phrases === REASON_SUGGESTIONS ? SUGGESTION_SET.has(trimmed) : phrases.includes(trimmed);
  if (isSuggestion) return phrase;
  // Keep the user's words, put the suggestion on its own line.
  return `${current.trimEnd()}\n${phrase}`;
}

export function ReasonSuggestions({
  value,
  onChange,
  disabled = false,
  className,
  phrases = REASON_SUGGESTIONS,
}: {
  /** The current reason text - controlled by the form that owns it. */
  value: string;
  onChange: (next: string) => void;
  /** Which chips to offer. Defaults to the reassignment vocabulary. */
  phrases?: readonly string[];
  /**
   * True while the mutation is pending. The chips disappear rather than sit
   * disabled: a half-submitted audit reason should offer no second edit.
   */
  disabled?: boolean;
  className?: string;
}) {
  // Hidden, not merely disabled - a chip that looks clickable during a save is
  // a dead control, and one click would change a value already in flight.
  if (disabled) return null;

  return (
    <div
      role="group"
      aria-label="Suggested reasons"
      data-qa="reassign-reason-suggestions"
      className={['flex flex-wrap gap-1.5', className].filter(Boolean).join(' ')}
    >
      {phrases.map((phrase) => (
        <Button
          key={phrase}
          type="button"
          variant="outline"
          size="sm"
          data-qa="reassign-reason-suggestion"
          // 44px on a finger, tighter under a mouse (repo coarse-pointer rule).
          className="h-auto min-h-11 justify-start px-2.5 py-1 text-left text-xs font-normal whitespace-normal pointer-fine:min-h-8"
          onClick={() => onChange(reasonWithSuggestion(value, phrase, phrases))}
        >
          {phrase}
        </Button>
      ))}
    </div>
  );
}
