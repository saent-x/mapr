// The rounded input that drives the map.
import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { cancelAnswer } from '../answer';
import { byWeight, title } from '../format';
import { countryName, fold, list, place } from '../geo';
import { answer, ask, liveCount, query, shown } from '../state';
import { kept } from '../store';
import { Icon } from './icons';

const recent = kept<string[]>('asked', []);
const draft = signal('');
export const focusAsk = signal(0);

/** With nothing typed: what is most reported now, then what was asked before. While typing: countries that finish the last word. */
function ideas(text: string): string[] {
  const t = text.trim();
  if (!t) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const e of [...shown.value].sort(byWeight)) {
      const c = place(e).country;
      if (!c || !e.category || e.category === 'other' || seen.has(c) || seen.has(e.category)) continue;
      seen.add(c).add(e.category);
      out.push(`${title(e.category)} in ${countryName(c)}`);
      if (out.length === 3) break;
    }
    return [...out, ...recent.value.filter((r) => !out.includes(r)).slice(0, 3)];
  }
  const [, head = '', word = ''] = /^(.*?)([\p{L}\p{M}]+)$/u.exec(text) ?? [];
  if (word.length < 2) return [];
  const w = fold(word);
  return list
    .filter((c) => fold(c.name).startsWith(w) && fold(c.name) !== w)
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 4)
    .map((c) => head + c.name);
}

type Recognition = {
  lang: string;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
};
const speech = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
const Speech = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;

export function Ask() {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const [talking, setTalking] = useState<Recognition | null>(null);
  const q = query.value?.text ?? '';
  useEffect(() => {
    draft.value = q;
  }, [q]);
  useEffect(() => {
    if (focusAsk.value) input.current?.focus();
  }, [focusAsk.value]);

  const writing = answer.value?.state === 'waiting' || answer.value?.state === 'writing';
  const same = draft.value.trim() === q;
  const options = open && liveCount.value ? ideas(draft.value) : [];

  const send = (text: string) => {
    const t = text.trim();
    draft.value = t;
    setOpen(false);
    setAt(-1);
    input.current?.blur();
    if (t) recent.value = [t, ...recent.value.filter((r) => r !== t)].slice(0, 8);
    ask(t);
  };
  const talk = () => {
    if (talking) return talking.stop();
    const rec = new Speech!();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    let final = false;
    rec.onresult = (e) => {
      const all = Array.from(e.results as unknown as Array<{ 0: { transcript: string }; isFinal: boolean }>);
      draft.value = all.map((r) => r[0].transcript).join(' ');
      final = all[all.length - 1]!.isFinal;
    };
    rec.onend = () => {
      setTalking(null);
      if (final) send(draft.value);
    };
    rec.start();
    setTalking(rec);
  };

  return (
    <div class="m-ask">
      {options.length > 0 && (
        <ul class="m-ideas" id="ideas" role="listbox" aria-label="Suggestions">
          {options.map((o, i) => (
            <li key={o} id={`idea-${i}`} role="option" aria-selected={i === at} onPointerDown={(e) => (e.preventDefault(), send(o))}>
              {o}
            </li>
          ))}
        </ul>
      )}
      <form
        class={`m-chat${writing ? ' is-busy' : ''}`}
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (writing && same) cancelAnswer();
          else send(at >= 0 && options[at] ? options[at] : draft.value);
        }}
      >
        <input
          ref={input}
          type="text"
          name="q"
          placeholder="Ask the map"
          aria-label="Ask the map"
          autocomplete="off"
          spellcheck={false}
          enterkeyhint="search"
          maxLength={400}
          role="combobox"
          aria-expanded={options.length > 0}
          aria-controls="ideas"
          aria-activedescendant={at >= 0 ? `idea-${at}` : undefined}
          value={draft.value}
          onInput={(e) => {
            draft.value = e.currentTarget.value;
            setAt(-1);
            setOpen(true);
          }}
          onFocus={(e) => {
            setOpen(true);
            e.currentTarget.select();
          }}
          onBlur={() => (setOpen(false), setAt(-1))}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              if (draft.value !== q) draft.value = q;
              else if (q) ask('');
              else input.current?.blur();
            }
            const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
            if (!step || !options.length) return;
            e.preventDefault();
            setAt((at + step + options.length + (at < 0 && step < 0 ? 1 : 0)) % options.length);
          }}
        />
        {Speech && (
          <button type="button" class="m-chat__mic" aria-label="Speak" title="Speak" aria-pressed={!!talking} onClick={talk}>
            <Icon name="mic" />
          </button>
        )}
        <button type="submit" class="m-chat__send" aria-label={writing && same ? 'Stop' : 'Ask'} disabled={!draft.value.trim() && !q}>
          <Icon name={writing && same ? 'stop' : 'send'} solid={writing && same} />
        </button>
      </form>
    </div>
  );
}
