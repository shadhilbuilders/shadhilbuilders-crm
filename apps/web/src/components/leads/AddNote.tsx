'use client';

// AddNote - write an INTERNAL note on a lead (2026-12-13).
//
// Without this the Messages inbox has nothing to list: today the only place a
// staff note can be written is the WhatsApp pane, which is manager-and-above and
// about the customer. A rep standing on the lead page should be able to leave a
// note for the next person to open it - that is the whole feature.
//
// Append-only in this slice, and the hint says so. Editing an operational record
// is a policy decision (who may delete, soft or hard, what the audit says), not
// something to improvise in a composer.
import { Button, Textarea, toast } from '@paalstack/react-ui';
import { LuNotebookPen } from '@paalstack/react-icons/lu';
import { useState } from 'react';

import { useSendMessage } from '@/hooks/queries/crm';

export function AddNote({ leadId }: { leadId: string }) {
  const [body, setBody] = useState('');
  const send = useSendMessage(leadId, 'INTERNAL');

  const submit = (): void => {
    const text = body.trim();
    if (text.length === 0) return;
    send.mutate(
      { body: text },
      {
        onSuccess: () => {
          setBody('');
          // The note lives in Messages, not beside this box - the lead page shows
          // the legacy `lead.notes` text and the chat threads only in the WhatsApp
          // pane. Saying where it went is the difference between "saved" and
          // "vanished".
          toast.success('Note saved to Messages');
        },
        onError: (error) => {
          toast.error(error instanceof Error ? error.message : 'Could not save the note');
        },
      },
    );
  };

  return (
    <div className="border-t pt-3" data-qa="lead-add-note">
      <label
        htmlFor={`add-note-${leadId}`}
        className="text-muted-foreground text-xs font-semibold tracking-wide uppercase"
      >
        Internal note
      </label>
      <Textarea
        id={`add-note-${leadId}`}
        value={body}
        onChange={(event) => setBody(event.currentTarget.value)}
        rows={3}
        maxLength={4000}
        placeholder="What should the next person know? (staff only - the customer never sees this)"
        className="mt-2"
        data-qa="lead-add-note-input"
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-[11px]">
          Internal notes are append-only. They cannot be edited or deleted yet.
        </p>
        <Button
          type="button"
          size="sm"
          onClick={submit}
          disabled={body.trim().length === 0}
          isLoading={send.isPending}
          loadingText="Saving..."
          leftIcon={<LuNotebookPen className="size-4" />}
          data-qa="lead-add-note-save"
        >
          Add note
        </Button>
      </div>
    </div>
  );
}
