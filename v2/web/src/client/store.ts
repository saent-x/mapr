// Small values kept in this browser: how the desk looks, and watches and saved events until there is an account.
import { signal, type Signal } from '@preact/signals';

export function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`mapr.${key}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

export function write(key: string, value: unknown) {
  try {
    if (value === undefined) localStorage.removeItem(`mapr.${key}`);
    else localStorage.setItem(`mapr.${key}`, JSON.stringify(value));
  } catch {
    // private mode or full: the value lasts until the page closes
  }
}

/** A signal that remembers its value. */
export function kept<T>(key: string, fallback: T): Signal<T> {
  const s = signal(read(key, fallback));
  let first = true;
  s.subscribe((v) => {
    if (first) first = false;
    else write(key, v);
  });
  return s;
}
