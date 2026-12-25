// 16px grid, 1.25px square-capped strokes. Icons appear only in icon buttons and the input.
const PATHS = {
  menu: 'M2 4.5h12M2 8h12M2 11.5h12',
  account: 'M10.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM3 14c.8-2.6 2.7-3.8 5-3.8s4.2 1.2 5 3.8',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
  back: 'M13 8H3M7 3.5 2.5 8 7 12.5',
  plus: 'M3 8h10M8 3v10',
  minus: 'M3 8h10',
  home: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0ZM2 8h12M8 2c2 2 2.6 4 2.6 6S10 12 8 14C6 12 5.4 10 5.4 8S6 4 8 2',
  send: 'M8 13V3M3.5 7.5 8 3l4.5 4.5',
  stop: 'M5 5h6v6H5Z',
  mic: 'M8 1.5A2.5 2.5 0 0 1 10.5 4v3a2.5 2.5 0 0 1-5 0V4A2.5 2.5 0 0 1 8 1.5ZM3 7.5a5 5 0 0 0 10 0M8 12.5v2',
  play: 'M5 3v10l8-5Z',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  save: 'M4 2.5h8v11L8 10.5 4 13.5Z',
  share: 'M6.5 9.5l5-5M8 4h4v4M12 10.5V13H3V4h2.5',
  watch: 'M8 2v1M4 7a4 4 0 0 1 8 0c0 3 1.5 4 1.5 4h-11S4 10 4 7ZM6.5 13.5h3',
  report: 'M4 2.5h5.5L12.5 5.5v8H4ZM6 7h4.5M6 9.5h4.5M6 12h2.5',
  export: 'M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 9h6l.5-9',
  out: 'M9 3h4v4M13 3 7 9M11 9.5V13H3V5h3.5',
} as const;
export type IconName = keyof typeof PATHS;

export const Icon = ({ name, solid = false }: { name: IconName; solid?: boolean }) => (
  <svg class={`m-icon${solid ? ' is-solid' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

export function IconButton(p: {
  icon: IconName;
  label: string;
  onClick?: () => void;
  solid?: boolean;
  pressed?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  class?: string;
  href?: string;
}) {
  const cls = `m-btn m-btn--icon${p.quiet ? ' m-btn--quiet' : ''}${p.class ? ` ${p.class}` : ''}`;
  const icon = <Icon name={p.icon} solid={p.solid || p.pressed} />;
  if (p.href) return <a class={cls} href={p.href} aria-label={p.label} title={p.label}>{icon}</a>;
  return (
    <button type="button" class={cls} aria-label={p.label} title={p.label} aria-pressed={p.pressed} disabled={p.disabled} onClick={p.onClick}>
      {icon}
    </button>
  );
}
