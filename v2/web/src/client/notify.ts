// Alerts outside the page. With an account the server pushes them, even while the desk is closed
// (sw.js shows them); without one, this page shows its own while it is open.
import { effect, signal } from '@preact/signals';
import type { Alert } from '../types';
import * as api from './api';
import { me } from './account';
import { go } from './router';
import { toast } from './state';
import { kept } from './store';

export const canNotify = 'Notification' in window;
const canPush = canNotify && 'serviceWorker' in navigator && 'PushManager' in window;
/** The person switched notifications on in this browser. */
const wanted = kept<boolean>('notify', false);
export const notifying = signal(canNotify && wanted.value && Notification.permission === 'granted');
let pushed = false;

const subscription = async () => (await navigator.serviceWorker.getRegistration('/sw.js'))?.pushManager.getSubscription() ?? null;

async function subscribe() {
  if (!canPush || !me.value) return;
  const { key } = await api.get<{ key: string | null }>('/api/me/push');
  if (!key) return;
  await navigator.serviceWorker.register('/sw.js');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await api.put('/api/me/push', sub.toJSON());
  pushed = true;
}

export async function setNotifying(on: boolean) {
  if (on) {
    const allowed = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (allowed !== 'granted') return toast('Notifications are blocked in this browser');
  }
  notifying.value = wanted.value = on;
  try {
    if (on) await subscribe();
    else if (canPush) {
      const sub = await subscription();
      pushed = false;
      if (!sub) return;
      if (me.value) await api.del('/api/me/push', { endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
  } catch {
    toast(on ? 'Notifications work only while the desk is open' : 'This device may still get notifications');
  }
}

// a browser that had them on keeps them on after signing in; signing out ends them on the server
effect(() => {
  if (me.value && notifying.peek()) void subscribe().catch(() => {});
  else pushed = false;
});

/** Show an alert from the page itself, when nothing else will. */
export function announce(a: Alert) {
  if (!notifying.value || pushed || !document.hidden) return;
  const n = new Notification(a.watch_name, { body: a.event.title, tag: `mapr-${a.event.id}`, icon: '/icon-192.png' });
  n.onclick = () => {
    window.focus();
    n.close();
    go(`/e/${a.event.id}`);
  };
}

if (canPush)
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent<{ type?: string; url?: string }>) => {
    if (e.data?.type === 'open' && e.data.url) go(e.data.url);
  });
