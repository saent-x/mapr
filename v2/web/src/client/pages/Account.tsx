import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import * as acc from '../account';
import { ago, fullDate, ms, num } from '../format';
import { mode, now, theme, toast, type Theme } from '../state';
import { copy } from '../ui/bits';
import { IconButton } from '../ui/icons';
import { Page } from './Page';

const Row = ({ name, children }: { name: string; children: ComponentChildren }) => (
  <div class="m-setting">
    <h2>{name}</h2>
    <div>{children}</div>
  </div>
);

export default function Account() {
  const user = acc.me.value;
  return (
    <Page title="Account" narrow>
      {acc.recoveryCode.value && <Recovery code={acc.recoveryCode.value} />}
      {user ? <Profile /> : acc.accounts.value === 'ready' ? <Enter /> : acc.accounts.value === 'off' ? <p class="m-empty">Sign-in is not available right now.</p> : null}
      <Row name="Theme">
        <Choice<Theme> value={theme.value} options={[['system', 'System'], ['paper', 'Paper'], ['night', 'Night']]} onPick={(v) => (theme.value = v)} label="Theme" />
      </Row>
      <Row name="Opening view">
        <Choice value={mode.value} options={[['globe', 'Globe'], ['flat', 'Flat']]} onPick={(v) => (mode.value = v)} label="Opening view" />
      </Row>
      {!user && acc.localCount.value > 0 && (
        <Row name="In this browser">
          <Sure onYes={acc.clearLocal} ask={`Clear ${num(acc.localCount.value)} items`} yes="Clear" />
        </Row>
      )}
    </Page>
  );
}

function Choice<T extends string>({ value, options, onPick, label }: { value: T; options: Array<[T, string]>; onPick: (v: T) => void; label: string }) {
  return (
    <div class="m-seg" role="group" aria-label={label}>
      {options.map(([v, name]) => (
        <button key={v} type="button" class="m-chip" aria-pressed={value === v} onClick={() => onPick(v)}>
          {name}
        </button>
      ))}
    </div>
  );
}

/** A step that cannot be undone asks once more, in place. */
function Sure({ ask, yes, onYes }: { ask: string; yes: string; onYes: () => unknown }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" class="m-btn" onClick={() => setOpen(true)}>
        {ask}
      </button>
    );
  return (
    <span class="m-actions">
      <button type="button" class="m-btn is-danger" onClick={() => (setOpen(false), void onYes())}>
        {yes}
      </button>
      <button type="button" class="m-btn" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </span>
  );
}

function Recovery({ code }: { code: string }) {
  return (
    <section class="m-recovery" aria-label="Recovery code">
      <h2>Recovery code</h2>
      <p>This code is shown once. It opens the account if every passkey is lost.</p>
      <code>{code}</code>
      <span class="m-actions">
        <button type="button" class="m-btn" onClick={() => void copy(code).then((ok) => toast(ok ? 'Code copied' : 'Copying is blocked in this browser'))}>
          Copy
        </button>
        <button type="button" class="m-btn m-btn--solid" onClick={() => (acc.recoveryCode.value = null)}>
          I have saved it
        </button>
      </span>
    </section>
  );
}

function Enter() {
  const [name, setName] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setError(await f());
    setBusy(false);
  };
  if (!acc.canPasskey) return <p class="m-empty">This browser does not support passkeys, which sign-in needs.</p>;
  return (
    <section class="m-enter">
      <button type="button" class="m-btn m-btn--solid m-btn--big" disabled={busy} onClick={() => void run(acc.signIn)}>
        Sign in with a passkey
      </button>
      <form
        class="m-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => acc.register(name.trim()));
        }}
      >
        <input class="m-input" type="text" aria-label="Your name" placeholder="Your name" autocomplete="name" maxLength={60} value={name} onInput={(e) => setName(e.currentTarget.value)} />
        <button type="submit" class="m-btn" disabled={busy || !name.trim()}>
          Create an account
        </button>
      </form>
      {code === null ? (
        <button type="button" class="m-link" onClick={() => setCode('')}>
          Use a recovery code
        </button>
      ) : (
        <form
          class="m-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => acc.recover(code.trim()));
          }}
        >
          <input class="m-input is-mono" type="text" aria-label="Recovery code" placeholder="Recovery code" autocomplete="off" spellcheck={false} value={code} onInput={(e) => setCode(e.currentTarget.value)} />
          <button type="submit" class="m-btn" disabled={busy || !code.trim()}>
            Recover
          </button>
        </form>
      )}
      {error && (
        <p class="m-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function Profile() {
  const user = acc.me.value!;
  const [name, setName] = useState(user.name);
  const u = acc.usage.value;
  return (
    <>
      <Row name="Name">
        <form
          class="m-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void acc.rename(name.trim());
          }}
        >
          <input class="m-input" type="text" aria-label="Name" value={name} maxLength={60} onInput={(e) => setName(e.currentTarget.value)} />
          {name.trim() !== user.name && (
            <button type="submit" class="m-btn" disabled={!name.trim()}>
              Save
            </button>
          )}
        </form>
      </Row>
      {u && (
        <Row name="Answers today">
          <div class="m-quota">
            <span>
              <b>{num(u.asks_used)}</b> of {num(u.asks_limit)}
            </span>
            <i>
              <i style={{ width: `${Math.min(100, (u.asks_used / Math.max(1, u.asks_limit)) * 100)}%` }} />
            </i>
          </div>
        </Row>
      )}
      <Row name="Passkeys">
        <ul class="m-list">
          {acc.passkeys.value.map((p) => (
            <li key={p.id}>
              <input
                class="m-input is-title"
                aria-label="Passkey name"
                defaultValue={p.name}
                maxLength={60}
                onBlur={(e) => {
                  const v = e.currentTarget.value.trim();
                  if (v && v !== p.name) void acc.renamePasskey(p.id, v);
                }}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              />
              <span class="m-meta">{p.last_used_at ? ago(p.last_used_at, now.value) : fullDate(ms(p.created_at))}</span>
              {acc.passkeys.value.length > 1 && <IconButton quiet icon="trash" label={`Remove ${p.name}`} onClick={() => void acc.removePasskey(p.id)} />}
            </li>
          ))}
        </ul>
        <span class="m-actions">
          <button type="button" class="m-btn" onClick={() => void acc.register(user.name).then((e) => e && toast(e))}>
            Add a passkey
          </button>
          <button type="button" class="m-btn" onClick={() => void acc.newRecoveryCode().then(() => document.querySelector('.d-page')?.scrollTo(0, 0))}>
            New recovery code
          </button>
        </span>
      </Row>
      <Row name="Your data">
        <span class="m-actions">
          <a class="m-btn" href="/api/me/export" download="mapr-account.json">
            Download
          </a>
          <button type="button" class="m-btn" onClick={() => void acc.signOut()}>
            Sign out
          </button>
          <button type="button" class="m-btn" onClick={() => void acc.signOut(true)}>
            Sign out everywhere
          </button>
          <Sure ask="Delete account" yes="Delete everything" onYes={acc.deleteAccount} />
        </span>
      </Row>
    </>
  );
}
