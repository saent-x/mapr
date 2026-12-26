import { useState } from 'preact/hooks';
import { noteOn, setNote } from '../account';

/** The reader's own note on a saved event. Enter or leaving the field keeps it. */
export function Note({ id, title }: { id: number; title: string }) {
  const kept = noteOn(id);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <textarea
      class="m-input is-note"
      rows={1}
      maxLength={2000}
      placeholder="Note"
      aria-label={`Note on ${title}`}
      dir="auto"
      value={draft ?? kept}
      onInput={(e) => setDraft(e.currentTarget.value)}
      onBlur={() => {
        const note = draft?.trim();
        setDraft(null);
        if (note !== undefined && note !== kept) void setNote(id, note);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}
