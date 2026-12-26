import type { ComponentChildren } from 'preact';

export const Page = ({ title, actions, children, narrow }: { title: string; actions?: ComponentChildren; children: ComponentChildren; narrow?: boolean }) => (
  <main class="d-page">
    <div class={`d-page__in${narrow ? ' is-narrow' : ''}`}>
      <header class="d-page__head">
        <h1>{title}</h1>
        {actions && <span class="m-actions">{actions}</span>}
      </header>
      {children}
    </div>
  </main>
);
