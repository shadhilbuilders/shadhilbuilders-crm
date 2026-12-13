'use client';

// The one Call button for a lead, used twice on the lead page: beside Edit in
// the page header (owner, 2026-12-13: "add that call button before edit button")
// and as the CallHistory card's action.
//
// It is a component rather than two copies because every part of it is a rule,
// not decoration: no phone means no dial, a colleague holding the shared line
// means no dial, and each of those has to say why. Two copies drift, and the one
// that drifts is the one that dials when it should not.
//
// It owns no query. The page already knows the seat state and the phone number;
// this only decides how that reads on screen and forwards the click.
import { Button } from '@paalstack/react-ui';
import { LuPhone } from '@paalstack/react-icons/lu';

export function LeadCallButton({
  onCall,
  isPending,
  hasPhone,
  lineIsTaken,
  lineHeldByMe,
  seatMessage,
  size = 'sm',
}: {
  onCall: () => void;
  isPending: boolean;
  hasPhone: boolean;
  lineIsTaken: boolean;
  lineHeldByMe: boolean;
  seatMessage: string | null;
  size?: 'sm' | 'default';
}) {
  return (
    <Button
      size={size}
      leftIcon={<LuPhone className="size-4" />}
      onClick={onCall}
      isLoading={isPending}
      loadingText="Calling..."
      disabled={!hasPhone || lineIsTaken}
      title={
        !hasPhone
          ? 'This lead has no phone number to call'
          : lineIsTaken
            ? (seatMessage ?? 'The shared line is in use')
            : 'The customer rings first, then you are connected in the dialler'
      }
      data-qa="lead-call-button"
      aria-label={lineHeldByMe ? 'On a call' : 'Call'}
    >
      {/* The label folds away below `sm`. In the page header this button is the
          third in the row beside Edit and Delete, and at 320px a third word is
          the difference between a title that reads "Lead" and one clipped to
          "Le.." - the header audit fails on exactly that. The icon still says
          phone, and the accessible name comes from aria-label, so nothing is
          lost to a screen reader or to a test that asks for the button by name. */}
      <span className="hidden sm:inline">{lineHeldByMe ? 'On a call' : 'Call'}</span>
    </Button>
  );
}
