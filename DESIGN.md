# Design

The desk is drawn as a printed field atlas that happens to be live: black ink on paper, a stipple for land, hairline controls, and one blue for anything happening now.

Every value is a token in [`v2/web/src/client/styles/tokens.css`](v2/web/src/client/styles/tokens.css). Each colour is a pair, Paper then Night. The map reads the same tokens, so a change there reaches the page and the globe together.

| File in `v2/web/src/client/styles` | Holds |
| --- | --- |
| `tokens.css` | Colour, type, space, motion |
| `base.css` | Resets, focus ring, reduced motion |
| `parts.css` | Components, `m-*` |
| `map.css` | What floats on the map: labels, pins, callouts |
| `desk.css` | The map page on desktop and phone, `d-*` |
| `pages.css` | The pages behind the menu, and print |

## Colour

- Screens are built from `surface`, `surface-sunk`, the three `ink` levels and `line`. The desk has no colour until something happens.
- `signal` (blue) means live: events, counts beside labels, reference numbers, the focus ring. It never decorates.
- `flash` (yellow) marks the newest event only, and fades.
- Severity has one mark everywhere, a small square. Low is a blue outline, elevated is solid blue, `high` is orange and `critical` is red. The panels and the page of an event put the word next to it.

## Type

- Geist for everything, with tabular figures so numbers line up. Geist Mono only for literal codes, such as the recovery code.
- Facts that sit side by side are kept apart by space, never joined with `·` or `|`.
- Both fonts carry Latin, Cyrillic and Vietnamese. Headlines in other scripts use the reader's own fonts and their own direction.
- Use the `type-*` tokens. There are eight, from 12px data to the 28px page title.

## Shape and space

- Square by default. Chips, buttons, pins and the avatar have a 2px radius. Only the chat input, its buttons and the live dot are round.
- Edges are 1px. `edge` is for what can be opened or pressed, `hair` divides rows. The one shadow sits under the chat input.
- No coloured bars on the edge of a block, and no border inside a bordered box: a group of choices sits in one sunk tray.
- One filled button per view, for its main action.
- Spacing uses the `space-*` steps.

## Map

- One map, two shapes. The globe unrolls into an Equal Earth sheet and back, and the place in view stays in view.
- An event is a spike. Its height is how many sources report it, its colour the severity. Events at one place share a spike.
- Density is a halftone printed into the stipple. It fades as the map closes in and single events take over.
- Arcs run from the countries that report an event to where it happened.
- A question moves the map. It flies to the place, shades the countries that match, numbers the events the answer cites and steps the rest back.
- Labels never overlap. The most reported places win, then country names, then cities.

## Layout

- The map fills the screen. Lists are its margins: the feed or the answer on the left, layers or the open event on the right, the input under the middle.
- The map centres on the part of it that is not covered.
- On a phone the panels share one sheet with three heights, and the input stays at the foot.
- Every view has its own address, so it can be shared, reloaded and left with the back button. That includes globe or flat, the time window and the feed order.

## Motion

- `tick` (120ms) for hover and press, `move` (240ms) for sheets and messages. A new row flashes for 1200ms.
- Nothing pulses, blinks or shimmers, the live dot and loading placeholders included.
- With reduced motion nothing drifts or flies. Updates still arrive.

## Words

- No taglines, helper text, hints or secondary labels. If a control needs explaining, change the layout.
- Short and literal, in sentence case. Only the wordmark is lowercase: `mapr`.
- Places as "El Fasher, Sudan". Times in UTC on a 24-hour clock, with the date when it is not today. A middle dot joins facts on one line.
- An empty list says so and offers the next step. An error says what did not happen and offers to try again.
- No emoji and no exclamation marks.

## Access

- Everything works from the keyboard, the map included: arrows move it, `+` and `-` zoom, `/` goes to the input, `j` and `k` step through the list, Escape goes back.
- Text meets 4.5:1 contrast in both themes. Colour never carries meaning alone.
- Targets are at least 24px, and 40px for icon buttons on a phone.
