import { useState } from 'preact/hooks';
import { me, signOut, unread } from '../account';
import { num } from '../format';
import { go, route, type Page } from '../router';
import { link, liveCount, loaded, mode, now, query, theme } from '../state';
import { Icon } from './icons';
import { Menu } from './bits';

const PAGES: Array<[Page, string, string]> = [
  ['map', '/', 'Map'],
  ['watchlists', '/watchlists', 'Watchlists'],
  ['alerts', '/alerts', 'Alerts'],
  ['reports', '/reports', 'Reports'],
  ['sources', '/sources', 'Sources'],
];
const THEMES = { system: 'System', paper: 'Paper', night: 'Night' } as const;
const LINK = { connecting: 'Connecting', live: 'Live', offline: 'Offline' } as const;

export function ModeSwitch() {
  return (
    <span class="m-views" role="group" aria-label="View">
      {(['globe', 'flat'] as const).map((m) => (
        <button key={m} type="button" class="m-link" aria-pressed={mode.value === m} onClick={() => (mode.value = m)}>
          {m === 'globe' ? 'Globe' : 'Flat'}
        </button>
      ))}
    </span>
  );
}

export function Nav() {
  const [open, setOpen] = useState<'menu' | 'account' | null>(null);
  const page = route.value.page;
  const toggle = (k: 'menu' | 'account') => setOpen(open === k ? null : k);
  return (
    <header class="m-nav">
      <a class="m-word" href="/" onClick={() => page === 'map' && query.value && go('/')}>
        mapr
      </a>
      <span class="m-status">
        <span class={`m-live is-${link.value}`} />
        <strong>{LINK[link.value]}</strong>
        <span class="m-status__more">
          {loaded.value === 'ready' && `${num(liveCount.value)} events · `}
          {new Date(now.value).toISOString().slice(11, 16)} UTC
        </span>
      </span>
      <span class="m-nav__gap" />
      {page === 'map' && <ModeSwitch />}
      <span class="m-nav__menu">
        <button type="button" class="m-btn m-btn--icon" aria-label={unread.value ? `Menu, ${unread.value} new alerts` : 'Menu'} aria-expanded={open === 'menu'} aria-controls="menu" onClick={() => toggle('menu')}>
          <Icon name="menu" />
          {unread.value > 0 && <i class="m-badge" />}
        </button>
        <Menu id="menu" label="Pages" open={open === 'menu'} onClose={() => setOpen(null)}>
          {PAGES.map(([p, href, name]) => (
            <a key={p} href={href} aria-current={page === p ? 'page' : undefined}>
              {name}
              {p === 'alerts' && unread.value > 0 && <kbd>{num(unread.value)}</kbd>}
            </a>
          ))}
        </Menu>
      </span>
      <span class="m-nav__menu">
        <button type="button" class="m-avatar" aria-label="Account" aria-expanded={open === 'account'} aria-controls="account" onClick={() => toggle('account')}>
          {me.value ? initials(me.value.name) : <Icon name="account" />}
        </button>
        <Menu id="account" label="Account" open={open === 'account'} onClose={() => setOpen(null)}>
          <a href="/account" aria-current={page === 'account' ? 'page' : undefined}>
            {me.value ? me.value.name : 'Sign in'}
          </a>
          <button type="button" data-stay onClick={() => (theme.value = theme.value === 'system' ? 'paper' : theme.value === 'paper' ? 'night' : 'system')}>
            Theme <kbd>{THEMES[theme.value]}</kbd>
          </button>
          {me.value && (
            <button type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </Menu>
      </span>
    </header>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
