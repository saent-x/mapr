# Design

The desk is drawn as a printed field atlas that happens to be live: black ink on paper, a stipple for land, hairline controls, and one blue for anything happening now.

The tokens and components are at the top of [`v2/web/src/client/atlas.css`](v2/web/src/client/atlas.css). Use the variables there rather than raw values.

## Colour

- Screens are built from `ground`, `surface`, the three `ink` levels and `line`. The desk has no colour until something happens.
- `signal` (blue) means live: event marks, counts beside labels, reference numbers, the focus ring. It never decorates.
- `flash` (yellow) marks the newest event only, and fades.
- Severity uses `critical`, `elevated` and `signal`, always with the word next to it.
- Paper is the main theme. Night swaps the same roles.

## Type

- Geist for names and prose. Geist Mono for every number, time and coordinate.
- Numbers that update in place use tabular figures.

## Shape and space

- Square by default. Chips, buttons and the avatar have a 2px radius. Only the chat input, its send button and the live dot are round.
- Edges are 1px hairlines. The one shadow sits under the chat input.
- Spacing uses the `space-*` steps.

## Map

- Two views of the same data: a globe, and an Equal Earth flat map. Both draw from a bundled basemap, so the page asks no other host for anything.
- An event is a blue "+". Height or size shows how many sources report it.
- A question moves the map: it flies to the place, shades the countries that match and dims the rest.

## Motion

- 120ms for hover and press, 240ms for panels and menus, 1200ms for the newest-event flash.
- With reduced motion, nothing drifts, pulses or flashes. Updates still arrive.

## Words

- No taglines, helper text, hints or secondary labels. If a control needs explaining, change the layout.
- Short and literal, in sentence case. Only the wordmark is lowercase: `mapr`.
- Places as "Sudan, El Fasher". Times in UTC on a 24-hour clock. A middle dot joins facts on one line.
- No emoji and no exclamation marks.

## Access

- Every control works from the keyboard, with a 2px focus ring.
- Text meets 4.5:1 contrast in both themes. Colour never carries meaning alone.
- On a phone the map fills the screen, and the feed, answer and event open as sheets.
