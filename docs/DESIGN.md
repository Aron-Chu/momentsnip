# Momentsnip — design

Decided 8 Dec 2026 after three working mockups ([`mockups/`](./mockups/)) were
scored by three judges (first-time user, StreamPulse craft, accessibility and
robustness). **Base: A, "Wave bar"** (two of three judges), with the grafts and
must-fixes below. Restyled 9 Dec 2026 to neutral glass, one lime accent and a
hairline ruler (§1.5, §2, §4); the mockups keep their original violet
look as a record and are not the spec. Tokens and motion come from the StreamPulse **extension**,
the range feel from the BrainChat combined graph.

## 1. Principles

1. **The video is the preview.** Momentsnip never covers the frame being judged
   when it can avoid it.
2. **One primary.** One filled lime button per view: Save clip.
3. **Every mark is real** (R2). The timeline shows time, what is loaded, what
   was played, real segment and chapter boundaries, and what is selected.
   Nothing imitates audio or "activity".
4. **Quiet until touched.** The timeline rests low and grows when the pointer,
   a drag or keyboard focus is on it. The animation loop stops when nothing
   moves.
5. **Neutral glass, one accent** (owner decision, 9 Dec 2026). The ground,
   greys, borders, focus rings and handles' keylines carry no hue: no violet
   or lavender anywhere. The one accent is lime `#e8ff5a`, with ink `#0b0d00`
   for text on it, and it means two things only: **Save** and **the
   selection**. The Momentsnip mark is the toolbar icon's orange `#ff895e`
   (§2): a brand mark, never an action or a state. Other colour is meaning:
   amber for recording and warnings, red for errors, green for saved. This
   departs from the StreamPulse rule that violet is the mark; the system font
   and the extension's curves and durations stay.

## 2. Tokens

The `--sc-*` set lives on `.L` inside the shadow root (`src/ui/styles.ts`):

| Token | Value | Use |
|---|---|---|
| `--sc-accent` | `#e8ff5a` | Save, handles, the selection (canvas `lit`, `sel`, `edge`) |
| `--sc-on-accent` | `#0b0d00` | text and grip lines on lime (17.6:1) |
| `--sc-text` | `#fafafa` | values, the clip length, emphasis |
| `--sc-text-2` | `#a1a1aa` | In/Out at rest, chip detail, icons |
| `--sc-text-3` | `#9a9aa4` | labels, the rights line |
| `--sc-toast` | `#1a1a1d` | raised surfaces: menu, "Whole video" |
| `--sc-border` / `--sc-border-hi` | white at .14 / .28 | chip, Close, menu; hover |
| `--sc-focus` | `2px solid rgb(255 255 255 / .9)` | every focus ring in the bar |
| `--sc-ok` `--sc-warn` `--sc-danger` | `#22c55e` `#fdba74` `#f87171` | saved, recording and warnings, errors |

- **Glass** (`GLASS` in `src/ui/pill.ts`, the Clip pill and the picker hint):
  `rgb(14 14 16 / .92)`, `backdrop-filter: blur(18px)` with no `saturate()`
  (it pulls the video's colour into the panel). `prefers-reduced-transparency:
  reduce` gets the opaque `rgb(14 14 16)` (`GLASS_SOLID`), forced colors get
  `Canvas`.
- **Smoked glass** (`SMOKE` in `src/ui/styles.ts`, the bar over the video, 15
  Dec 2026): a vertical gradient from `rgb(22 22 23 / .88)` by the ruler to
  `rgb(13 13 14 / .93)` behind the actions, `backdrop-filter: blur(18px)
  grayscale(.75)` so the page's colours don't tint the text, 1 px border white
  at .10, a soft inset highlight (white at .07). The trial value for the top
  stop was .85; over a white frame that is `rgb(57 57 58)`, where
  `--sc-text-3` reads 4.14:1 and `--sc-danger` 4.17:1, so the top stop is .88
  (`rgb(50 50 51)`: text-3 4.59:1, danger 4.63:1, text-2 5.0:1, lime 11.5:1,
  focus ring 10.7:1). Solid `--sc-solid` (`#111112`) wherever glass does not
  help: docked below the player (over page content), with
  `prefers-reduced-transparency: reduce`, and without `backdrop-filter`;
  forced colors get `Canvas`.
- Text never below 12 px (timecodes 12 px tabular-nums, labels 12–13 px, Save
  13 px/600). Two weights only: 500 and 600. Contrast ≥ 4.5:1 for text, ≥ 3:1
  for every meaningful mark, measured on the glass over a white frame. Measured
  on the rendered bar (15 Dec 2026: the glyphs hidden, each run scored against
  the lightest pixel under it, over white, black, saturated stripes, the busy
  page and a playing video; the backdrop filter confirmed on, and the solid path
  forced separately): text at least 5.07:1 (the ruler labels over white), icons
  5.44:1, the focus ring 12.6:1; solid at least 6.77:1.
  `tests/unit/styles.test.ts` and the palette tests in `view.test.ts` check
  this, keep the popup's dark tokens equal to the bar's, and fail on any
  violet colour in the UI sources.
- The Momentsnip mark is the mascot of `static/icons/icon.svg` without its
  tile, redrawn at 16 px with the toolbar icon's two clear eyes
  (`src/ui/icons.ts`, one `currentColor` path). In the bar and on the Clip pill
  it is the toolbar icon's orange `#ff895e`, so the toolbar button, the pill and
  the bar read as one product: 5.48:1 on the bar's glass over a white frame,
  8.08:1 on the solid bar, 6.88:1 on the pill (`tests/unit/styles.test.ts`).
  Orange is only the mark; lime stays the colour of the selected range, Save
  and the popup's primary. The popup shows the icon itself (`icon-48.png`).
- The toolbar icon is the mascot in `#241c21` on an orange `#ff895e` rounded
  tile. `scripts/make-icons.mjs` renders the PNGs: 16 px from
  `scripts/icon-16.svg`, 32 and 48 px filling their canvas, and the 128 px
  store icon as 96 × 96 artwork centred on a clear 128 × 128 canvas (16 px on
  every side, as the Chrome Web Store asks). Do **not** use the StreamPulse
  Peak mark.

## 3. Where the bar sits

In order of preference, re-evaluated on resize, scroll and fullscreen change:

1. **Below the video**, same width (min 320 px, max the viewport minus 16 px),
   8 px gap, when that fits in the viewport without covering the video.
2. **Inside the video, lifted above the player's control row** (assume 56 px of
   native or custom controls at the bottom), when there is no room below.
3. **Bottom of the viewport**, centred, max width 960 px, when the video is
   small, off-screen, or fullscreen.

The bar is placed again whenever its height can change, not only when the video
moves: a new state kind, a new notice, stop or toast (even of the same kind), a
change of the message line (the length warning appearing or going), the mode or
the quality list. Docked inside the video, a taller notice grows upwards and
keeps its gap above the control row. Progress ticks while saving or recording
do not place it again.

The host is a custom element (`<momentsnip-bar>`) appended as the last child of
`document.documentElement`, shown in the **top layer** (`popover="manual"` +
`showPopover()`, re-shown on `fullscreenchange`) so it stays visible over
fullscreen video and above any page z-index. Critical host properties
(`display`, `position`, `inset`, `margin`, `visibility`, `opacity`,
`transform`, `pointer-events`, `z-index`, `color-scheme`, `direction`) are set
inline with `!important`; the shadow root is closed and starts from
`:host { all: initial }`. The bar never exceeds the viewport: top is clamped to
≥ 8 px and height to `100vh − 16px`. A bar taller than that scrolls, with the
control row (readouts, Save, Close) pinned to its bottom edge on an opaque
ground, so Save stays in view at every scroll position, including at 400 % zoom
(320 × 200). The quality menu then opens on the side of the chip with more room
and scrolls if it fits neither.

**Layout depends on the bar's width only** (container queries on `.bar`), never
on whether something happened to wrap:

- **720 px or wider:** one row. Play, In, Out and the length at the start; the
  mode, Save and Close/Cancel at the end.
- **Compact (under 720 px):** row 1 is In, Out and the length. Row 2 is the
  mark and Play, the mode chip (the one flexible item: it truncates with an
  ellipsis, its title has the full text), then Save and Close/Cancel.
- **Under 480 px:** Save takes a full-width third row, so the mode keeps room
  for its name.
- **Tight** (the bar is taller than the viewport: a tiny window, 400 % zoom):
  the bar scrolls. The times and the mode share the line under the ruler, and
  only Play, Save and Close/Cancel stay pinned to the bottom edge, on an opaque
  strip, so the ruler and both handles stay reachable (at 320 × 200 with touch
  input both 44 × 48 handles are under the pointer when the bar opens). Save
  takes the room left on that line. Focus scrolling keeps clear of the strip.
  After a save or a notice the bar scrolls down to the message.

Save has one fixed width (hidden sizers hold its longest label: Save, Saving,
100 %, the recording label), and Cancel takes exactly Close's slot. Height,
Save's edges and the end slot do not move between ready, saving, recording and
saved. The brand name is not shown in the bar; the mark is.

## 4. Anatomy

```
┌────────────────────────────────────────────────────────────────────────┐
│ overview rail (whole video: loaded · played · selection · view window) │  4 px, 16 px hit
│ ╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷┃┃┃┃┃┃┃┃┃┃┃┃┃┃┃╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│ │  ruler ticks (canvas)
│ 0:00      0:15      0:30  ⟦       ⟧  1:00      1:15      1:30     2:00 │  ruler labels
├────────────────────────────────────────────────────────────────────────┤
│ ◧ In 0:20.0 · Out 1:10.0 · 50.0 s   ▶   [Fast copy · MP4 · 360p]  [ Save clip ] ✕ │
│ Only clip video you have the right to use.                              │
└────────────────────────────────────────────────────────────────────────┘
```

- **Overview rail:** the whole selectable window at all times. Layers, bottom
  to top: track, loaded (`video.buffered`), played (`video.played`), the
  selection, and, when the field is zoomed, a bracket for the visible window.
  Dragging it pans the field.
- **Bar field (one canvas):** an honest time ruler drawn as 1 px hairline
  ticks, one per ~5 px, heights by tick level only (major / mid / minor from a
  1-2-5 ladder chosen for the current zoom). It never imitates a waveform.
  Ticks are grey (`#74747e`) outside the selection. Unloaded stretches are
  hatched, never just faded below 3:1. HLS segment boundaries and chapter
  starts are 1.5 px marks on the baseline, ≥ 3:1. The playhead is a thin white
  needle with a dark halo, so it stays apart from lime ticks.
- **Selection:** a lime wash (`rgba(232,255,90,.08)`) with radius 8 under the
  ticks and 1.5 px lime edges, full field height. Ticks inside are lime, at the
  same height as outside: the colour, the wash and the edges carry the
  selection, never a change of height. On the rail the selection is lime over
  grey loaded (`#71717a`) and played (`#a1a1aa`) layers.
- **Handles:** two real DOM elements with `role="slider"` skinned as 12×32 px
  lime pills with two ink grip lines and a 1.5 px near-black keyline
  (`#0b0b0d`); hit area 24×44 px (44×48 on coarse pointers). Locked (while
  saving) they turn olive `#6b6f48`. Hidden while a new range is being drawn,
  fade in on release (BrainChat rule). The pills never overlap: the minimum
  range is 1 s and they separate visually at tight ranges. Touch hit areas can
  overlap; a press then goes to the handle whose pill is nearer.
- **Readouts:** DOM text, once: `In`, `Out`, length. In and Out rest at
  `--sc-text-2`; the length and the value being moved during a drag are
  `--sc-text`. Times are wrapped in `<bdi dir="ltr">`.
- **Play selection:** an icon button (▶), also `Space`. While the selection
  plays it shows ❚❚ and is named "Pause selection"; pressing it again pauses
  where the video is, without seeking. Playback that ends any other way
  (the end of the range, the user's own pause or seek, Save, close) turns it
  back into Play selection.
- **Mode chip** (next to Save, never wraps): `Fast copy · MP4 · 360p`, `Fast
  copy · HLS · 1080p`, or `Real-time recording · takes 30 s`. The method is
  always named first, 12 px/600; the detail is 500 in `--sc-text-3`. With one
  height it is quiet text; with several it is a menu button for quality (1 px
  neutral border, radius 8, a faint fill and a chevron). The menu marks the
  checked item with a check, and "Highest available" names the height it
  resolves to (`Highest available · 1080p`). Only recording has a dot, amber,
  with amber text. It always agrees with what Save will do, and it is part of
  Save's description (`aria-describedby`), so the mode is named even when the
  chip is cut short.
- **Type:** system UI with tabular numerals. Labels 12 px, values 13 px/600,
  the length 15 px/600 in `--sc-text`, set apart from Out by a hairline.
- **Save clip:** the one lime button (`--sc-accent`, ink label). While saving
  or recording the button turns dark olive (`#2a2d18`, label `#f4f6dc`) and a
  3 px lime bar along its bottom edge grows left to right with real engine
  progress, so the label `Saving 42 %` never sits on lime; Close swaps in
  place to Cancel (no reflow of the timeline).
- **Rights line:** always present in ready states, 12 px, `--sc-text-3`.
- **Notices** replace the rights line: one sentence + up to two actions. Info
  notices are announced politely; warnings and errors through the alert region.
  A notice's next step (Try again after a network fault, Record it instead
  after a definitive copy refusal on a capture-safe player) is the one lime
  action; Save turns quiet beside it until the notice is gone. Recording only
  starts from that explicit choice, and focus stays where it was.
- **Stops** (DRM, blocked host, no video, too small, needs all sites) are a
  compact message, not the bar: one row of mark, sentence and Close, at most
  480 px wide. No timeline, no Save, no Record. DRM and blocked dock below the
  video like the bar; no video (and the other picker stops) sit at the bottom
  centre of the viewport. Moving from one stop to another updates the sentence.
- **Toast** (saved): inside the bar's message row, in place of the rights line,
  so the bar does not grow. It says "Saved <file> to Downloads." only when
  Chrome reported the download complete (a save the extension made); a save
  made from the page only hands the file to the browser and cannot see how the
  download ends, so it says "Download started: <file>." and the screen reader
  hears "Download started." The symbol follows the same rule: a green check
  only for a download Chrome reported complete, a neutral arrow for a started
  one; an interrupted download ends as a notice, never as saved. The file name
  is cut with an ellipsis and its full name is in the title; under 480 px the
  sentence flows over several lines. In the developer build, with a Tiltup
  address set, it reads "Saved <file>. Open Tiltup, then choose the file."
  (after a started download: "Download started for <file>. When it finishes,
  choose the file in Tiltup.") with the Open Tiltup action, a quiet bordered
  button. The store build has no hand-off, so no toast offers it. The sentence is the same for every clip length. A toast
  without actions clears after 6 s (not while hovered or focused); a toast
  with an action stays until the next state change, range edit or close.

## 5. Motion

| Moment | Motion |
|---|---|
| Bar opens | fade + 4 px rise, `--sc-data` `--sc-ease-out`; the ruler ticks grow in left to right over `--sc-draw` (240 ms); the default 30 s range opens from the playhead on `--sc-ease-expo` (the selection's entry animation, kept by owner decision) |
| Hover the field | needle follows the pointer 1:1; fade in 180 ms, out 130 ms; field grows from rest to engaged height (ticks scale inside a fixed-height canvas: no layout shift) |
| Draw a range | starts after 5 px of movement (320 ms hold on touch); edges follow 1:1, no easing; rubber band past the ends `rb(d) = (1 − 1/(d·0.55/80 + 1))·80` |
| Release | edges settle over 180 ms on `--sc-ease-expo` to the nearest 0.1 s, or to a segment/chapter mark within 6 px (hold `Alt` for free placement); handles fade in |
| Auto-zoom | if the released selection is narrower than 48 px, the field zooms (240 ms, expo) so it spans about a third of the width; a "Whole video" button and the overview bracket appear. Wheel/pinch over the field also zooms around the pointer |
| Press | `scale(.97)`, `--sc-fast` |
| Close | fade + 2 px drop, 140 ms; the host is `inert` during the exit and removed on `animationend` (fallback timer at 200 ms). Removed at once under reduced motion or in a hidden tab. A re-open during the exit gets a fresh bar, so a page can briefly hold two hosts; the old one is inert |

One `requestAnimationFrame` loop drives the canvas and handle transforms; it
reads layout first, writes after, writes DOM text and ARIA only when values
change, and stops when idle. Canvas DPR is capped at 2 and re-measured on
resize. `prefers-reduced-motion`: no movement, tick grow-in or zoom
animation; fades stay. The popup follows the same rule: the switch knob and
the button press do not move, colour fades stay.

## 6. The picker

- **Clip pill:** `[◧ Clip]` (the orange mark, then "Clip" in `#fafafa`), 28 px
  tall, radius 8, the shared glass, 13 px/600 text, anchored 10 px inside the video's top-left corner, plus a two-tone
  outline on the video rect (1.5 px black at .45 outside, 1.5 px white at .45
  inside) so it shows on light and dark frames. Its focus ring is white with a
  dark halo for the same reason. One per eligible video.
- With one eligible video the bar opens directly and no pill is shown. One
  activation never opens more than one bar: with videos in several frames,
  every frame shows pills; with a bar already open anywhere in the tab, the
  activation only moves focus into that bar and shows no pills.
- Focus moves to the first pill; pills are numbered across the whole tab, so
  each name is different ("Clip video 1 of 2" in the page, "Clip video 2 of 2"
  in a frame). Only the frame with pill 1 takes focus. A short hint ("Choose
  the video to clip. Press Esc to cancel.") shows at the bottom of the screen
  in a polite status region while pills are up.
- Ending picking (Esc, a click outside the pills, or choosing one) removes the
  pills and hints in every frame, and focus goes back to the element that had
  it before picking, so closing the bar later returns it there too.
- `Esc` cancels picking. It is only consumed while Momentsnip UI is showing and
  focus or the pointer is inside it, a drag is in progress, or the picker is
  active; never from page inputs, editable content or dialogs. The bar stops
  the keys it handles (Enter, Space, I, O) from reaching the page.

## 7. Keyboard and screen readers

Tab order: Clip start → Clip end → Whole video (only while the field is
zoomed) → Play → mode/quality (if a menu) → Save → Close (Cancel takes Close's
place while saving). Focus moves into the bar on
open (start handle) and back to where it was on close. Focus is never left on a
hidden or disabled control: when saving starts, focus moves to Cancel; when it
ends, to Save. Save uses `aria-disabled` + `aria-describedby` (never the
`disabled` attribute) when the range is invalid.

Sliders: `aria-valuemin/max` reflect the real limits (window, 1 s minimum, the
mode's maximum), `aria-valuetext` is a spoken time. Keys per REQUIREMENTS §5,
plus `Enter` to save and `Esc` to cancel a drag, then close. Progress is
announced in quarters; duration changes politely, debounced 500 ms. Focus rings
are real outlines (`--sc-focus`, offset 2 px), visible on programmatic focus.

Forced colors: system colours throughout, including the canvas (redraw with
`CanvasText` / `Highlight` when `(forced-colors: active)` matches). RTL pages:
the timeline container is `direction: ltr`; the text rows may mirror.

## 8. Popup

320 px wide, the same neutral tokens as the bar (`--pp-*`, dark by default,
light with `prefers-color-scheme: light`). From the top: the icon
(`icon-48.png` at 28 px) and name; the primary button "Clip a video on this
page" (40 px, 48 px on touch), the first thing keyboard focus reaches, and
under it one sentence: with Work on all sites off, "Momentsnip looks at a tab
only when you click this button or use the shortcut."; with it on, "Or hover a
video for its Clip button." Then one 12 px radius card holding the "Work on
all sites" switch (its label turns it too; the hit area is 44 × 32 px, 44 × 44
on touch) with its help. Off: "Adds a Clip button to videos and helps with
embedded players. Chrome will ask to read and change all your data on all
websites and to manage your downloads." On: "Momentsnip can read and change all
your data on all websites and manage your downloads until you turn this off."
The switch asks Chrome for all sites and downloads in one prompt, so the help
names both of Chrome's lines, and the access is said once, here, not again
under the button. Then the shortcut; the rights line and "Clips stay on this
computer."; and a quiet row of three links, Help, Privacy and Report a
problem, in the footer's grey, underlined, 24 px tall targets, each opening its
`https://momentsnip.com/go/...` address in a new tab (`SITE_LINKS` in
`src/shared/site.ts`; the site redirects them). Nothing else.

The developer build adds, below a hairline in the card, **Tiltup**: one line
on what it adds, or where Open Tiltup goes (the saved address + `/editor`),
with Set up Tiltup (or Edit and Remove) as quiet bordered buttons; the Tiltup
address field opens behind them and says it wants the base address. The store
build leaves this group, its styles and its messages out
(`dropHandoff` and `HANDOFF_MESSAGES` in `scripts/build-config.mjs`).

The primary is lime with an ink label in both schemes (on the light page it
gets a hairline edge). The switch's on track is lime with an ink knob in dark;
in light it is ink with a lime knob, because a thin lime part on white is only
about 1.1:1. The off track and the URL field's edge are grey at 3:1 or more on the
card in both schemes. The focus ring is white at .9 in dark and ink in light.
