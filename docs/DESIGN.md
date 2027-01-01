# Momentsnip — design

## Clear dock: the bar without a bar

Chosen by the owner on 27 December 2026 from four working mock-ups. It
replaces the solid 52 px bar. Where an older section says otherwise, this one
holds.

- **Only what you use is drawn.** The strip, the tiles (Play, Settings, More,
  Close) and Save stand on the video by themselves. There is no panel behind
  them, so the video shows between them.
- **Words stand on solid ground.** Glass is for icon tiles only: warm ink at
  56%, with blur, or 84% and no need of blur below the video. Times, messages,
  tools and Save have a solid ground, because the video behind them can be any
  colour. `prefers-reduced-transparency` makes the tiles solid too.
- **Three steps.** At rest: strip, tiles and Save (90 px with the times above
  it, 130 px under 720 px wide, where the tiles take a row of their own). The
  first pull on the strip, or the first Enter, adds one line that says what to
  do. **More** adds the tools. The strip never moves while this happens, and
  the dock stays wholly on screen or scrolls inside itself.
- **Save is always there** and carries the clip's length.
- **The times are the handles** (owner's pick, 27 December 2026). There are no
  bars at the edges. The start and end times are lime tags that stand on the
  clip's two corners, joined to the lime frame. Drag a tag to move that end,
  or click it to type a time. The edge under it can be pulled too: 28 px to
  grab, 44 px on touch. Both stay outside the clip, so its first and last
  picture are never covered. Near the end of the strip a tag moves in and stays
  whole. While a time is typed, its tag turns into a dark field. While a clip
  is saved the tags go dark and can't be pulled.
- **Tiles** come up a little as the pointer nears them and name themselves
  after a short rest. Only after all are measured is anything written, and
  nothing grows while a button is held.
- **The mascot is off** until somebody turns on **Show the mascot on the clip bar**
  in the settings or on the back of the bar (owner's pick, 27 December 2026).
  Then it sits on the strip between the two times. It watches the pointer,
  blinks, leans with a drag, hops when a clip is saved, and walks along the
  strip as the copy advances. It takes no clicks, has no name for a screen
  reader, and never says that something was found or saved: the words do. It is
  the only orange here. Quiet mode puts it away; reduced motion keeps it still.

## 0.1.13: opening, saving, the list, the back of the bar

Chosen by the owner on 25 December 2026 from the extension mock-up board. Where
an older section says otherwise, this one holds.

- **Opening.** The dock's pieces rise into place one after another (320 ms
  each) and the strip's pictures fill in from left to right. Its place can change later
  without another entrance.
- **Saving.** The chosen piece of film brightens as it is copied. When the file
  is handed over it tears off the strip and becomes the small picture beside
  the line that says so (720 ms). The bar keeps its height. The line stays until
  the clip changes or the bar closes.
- **The list of saves** is the toolbar button's own panel, there only while a tab
  has saves (`src/popup/queue.*`). It says "Saving 1 of 2", names each clip by
  its times first ("19:45–20:15 my stream"), lets each be cancelled, tried again
  or removed, and closes by itself when all are saved. A clip that failed comes
  first in its heading, also while others are still being copied; the bar says
  so in red at once, in every state, and a screen reader hears it.
  Changing the range while a clip copies sets that save aside, so the next one
  can be marked. Closing the bar, with Close or Esc, leaves it alone: only
  Cancel stops it. A save that needs the bar (a live stream, a video the page
  has swapped) has no Close, and Esc cancels it. Closing the page ends it, so
  the browser asks first.
- **A page that shuts its player in.** A frame that may not download, or that
  the page around it closed off, says so and offers **Open the player in its own
  tab**, on a line of its own. Nothing is called saved that Chrome did not start.
- **Settings on the back.** The gear turns the bar over: the few choices that
  change the bar, **All settings** and **Done**. Focus goes to the first switch
  and returns to the gear.
- **Reduced motion and Quiet mode:** nothing slides, tears or turns. The small
  picture and the other side are simply there.
- A plain wheel scrolls the page; Ctrl and the wheel zoom the strip. While the
  bar has focus, the page's own player keys do not act.
- Every message that is not final ends with one next step.

## One line: the filmstrip bar

Chosen on 24 December 2026 by the owner, with the picker + bar limit raised from
32 KB to 39 KB. It replaces the layout the older sections below describe for a
bar at rest; colours, motion and messages there still hold.

- Start with a single 52 px strip. Highlight the selection and keep both
  edges keyboard accessible without permanent grip bars.
- Until a first clip is saved, the bar opens with that row and the grips on,
  and its message starts with "Drag the two times, then Save clip." Someone
  who has never seen the strip has no reason to press it. After that it rests.
- Grow in steps, never all at once, and keep the strip still while it
  happens: the height animates over 240 ms and only the rows below the strip
  appear. Rest is 52 px. Choosing a part adds one row (115 px, taller when
  hour-long times need a second line): the times, one status line, Play
  selection, More and Save. **More** opens the tools under it (about 165 px). A finished save takes
  the row's place.
- One row, one job. The quality and the width live under More.
  The Settings gear stays on the row, beside More. Under 395 px it moves into
  More, so Save never drops to a line of its own.
- A clip on a video of ten minutes or more would put one edge on top of the
  other, so the strip opens around the clip; **Whole video** shows it all.
  The width control stays in More at any width the person chose with it.
  The rights line stays in every ready state.
- Read the strip's pictures beside the player, never through it: a hidden,
  muted second reader opens the same file, so the video on the page does not
  pause or move. Ask for the picture under the pointer first and then for the
  empty cells, one at a time, and skip both when the browser asks to save
  data. Leave time marks where no picture came. **Preview frames** may use the
  player itself, and only when it is pressed.
- Resting the pointer on the strip shows that moment above it. Never send a
  link on open or on hover.
- Drag to select, or use the keyboard to adjust an edge. The first Enter opens
  the tools.
- Preserve both endpoints when collapsing and reopening. Respect reduced
  motion and stop drawing when idle.

Decided 8 Dec 2026 after three working mockups were
scored by three judges (first-time user, StreamPulse craft, accessibility and
robustness). **Base: A, "Wave bar"** (two of three judges), with the grafts and
must-fixes below. Restyled 9 Dec 2026 to neutral glass, one lime accent and a
hairline ruler, then on 17 Dec 2026 to **Stub** (owner choice): warm ink, Save
as a lime ticket stub, dotted perforations, and an orange band in the menu
(§1.5, §2, §4, §6, §8). Tokens and motion come from the StreamPulse **extension**,
the range feel from the BrainChat combined graph.

## 1. Principles

1. **The video is the preview.** Momentsnip never covers the frame being judged
   when it can avoid it.
2. **One primary.** One filled button per view: Save clip in the bar (lime),
   Clip a video in the menu (an ink stub).
3. **Every mark is real** (R2). The timeline shows time, what is loaded, what
   was played, real segment and chapter boundaries, and what is selected.
   Nothing imitates audio or "activity".
4. **Quiet until touched.** The timeline rests low and grows when the pointer,
   a drag or keyboard focus is on it. The animation loop stops when nothing
   moves.
5. **Warm ink, one accent** (owner decisions, 9 and 17 Dec 2026). The ground
   is the toolbar icon's ink `#241c21`; greys, borders and the ruler are warm
   greys of it, barely coloured (chroma 8 or less), with paper `#faf9f4` for
   text: no violet or lavender anywhere. The one accent is lime `#e8ff5a`, with
   ink `#0b0d00` for text on it, and it means two things only: **Save** and
   **the selection**. The Momentsnip mark is the toolbar icon's orange
   `#ff895e` (§2): a brand mark and, in the menu, the band behind the name;
   never an action or a state. Other colour is meaning: amber for warnings,
   red for errors, green for saved. The 18 Dec release candidate
   keeps the ticket edge on the menu and dotted section dividers. Save and
   Clip use ordinary rounded corners in place of the original notched ends.
   This refinement is pending visual acceptance. This departs from the StreamPulse rule that
   violet is the mark; the system font and the extension's curves and
   durations stay.

## 2. Tokens

The `--sc-*` set lives on `.L` inside the shadow root (`src/ui/styles.ts`):

| Token | Value | Use |
|---|---|---|
| `--sc-accent` | `#e8ff5a` | Save, the two time tags, the selection (canvas `lit`, `sel`, `edge`) |
| `--sc-on-accent` | `#0b0d00` | text on lime (17.6:1) |
| `--sc-text` | `#faf9f4` | values, the clip length, emphasis |
| `--sc-text-2` | `#d6c8bf` | In/Out at rest, chip detail, icons |
| `--sc-text-3` | `#b9aaa1` | labels, the rights line |
| `--sc-toast` | `#2f262b` | raised surfaces: menu, "Whole video" |
| `--sc-solid` | `#241c21` | the opaque ground |
| `--sc-border` / `--sc-border-hi` | white at .14 / .28 | chip, Close, menu, the saved notice's perforation; hover, the length's perforation |
| `--sc-focus` | `2px solid rgb(255 255 255 / .9)` | every focus ring in the bar but Save's (ink, inside) |
| `--sc-ok` `--sc-warn` `--sc-danger` | `#4ade80` `#fdba74` `#fb8c8c` | saved, warnings, errors |

- **Picker surfaces** use opaque warm ink (`#241c21`) without a backdrop
  filter. Multiple simultaneous controls need no live blur. Forced colors
  use system colors.
- **The bar's ground** is solid warm ink `--sc-solid` (`#241c21`) everywhere,
  over the video and beside it, with a 1 px border. There is no glass and no
  blur, so nothing behind it changes the contrast. Forced colors get `Canvas`.
- Text never below 12 px (timecodes 12 px tabular-nums, labels 12–13 px, Save
  13 px/600). Two weights only: 500 and 600. Contrast ≥ 4.5:1 for text, ≥ 3:1
  for every meaningful mark, measured on the solid ground. The
  dotted perforations are decoration, not marks, and sit lower (white at .28,
  about 2.4:1; the notice's at .14).
  `tests/unit/styles.test.ts` and the palette tests in `view.test.ts` check
  this, keep the settings page’s dark text and status tokens equal to the bar's, and
  fail on any violet colour in the UI sources.
- The Momentsnip mark is the mascot of `static/icons/icon.svg` without its
  tile, redrawn at 16 px with the toolbar icon's two clear eyes
  (`src/ui/icons.ts`, one `currentColor` path). On the Clip pill it is the
  toolbar icon's orange `#ff895e`, so the toolbar button and the pill read as
  one product: 7.12:1 on the picker button. The bar carries no mark
  (`tests/unit/styles.test.ts`). Orange is the mark and the menu's band; lime
  stays the colour of the selected range and Save, and the store build's menu has no lime.
  The settings page shows the icon itself (`icon-48.png`).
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
keeps its gap above the control row. Progress ticks while saving do not place
it again.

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

- **720 px or wider:** one row. The mark, Play and the mode at the start; In,
  Out and the length beside Save, then Close/Cancel, at the end.
- **Compact (under 720 px):** row 1 is In, Out and the length. Row 2 is the
  mark and Play, the mode chip (the one flexible item: it truncates with an
  ellipsis, its title has the full text), then Save and Close/Cancel.
- **Under 480 px:** Save takes a full-width third row, so the mode keeps room
  for its name.
- **Tight** (the bar is taller than the viewport: a tiny window, 400 % zoom):
  the bar scrolls inside itself, on a solid ground. It opens at the top, so the
  strip, both times and Save are in view at 320 × 200 and at 200 × 200, with
  touch as well. The line under them is one scroll away. Only **More** scrolls
  by itself, to the tools that were asked for. After a save or a notice the bar
  scrolls down to the message.

Save has one fixed width (hidden sizers hold its longest label: Save, Saving,
100 %). Height, Save's edges and the end
slot do not move between ready, saving and saved. Neither the brand name nor the mark is shown in the bar.

## 4. Anatomy

```
┌────────────────────────────────────────────────────────────────────────┐
│ zoom only (whole video:     loaded · played · selection · view window) │  4 px, 16 px hit
│ ╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷┃┃┃┃┃┃┃┃┃┃┃┃┃┃┃╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│╷╷╷╷│ │  ruler ticks (canvas)
│ 0:00      0:15      0:30  ⟦       ⟧  1:00      1:15      1:30     2:00 │  ruler labels
├────────────────────────────────────────────────────────────────────────┤
│ ◧ ▶ Fast copy · MP4 · 360p  In 0:20.0 Out 1:10.0 ┊ 50.0 s ❨Save clip❩ ✕│
│ Only clip video you have the right to use.                              │
└────────────────────────────────────────────────────────────────────────┘
```

- **Overview rail:** the whole selectable window while zoomed. Layers, bottom
  to top: track, loaded (`video.buffered`), played (`video.played`), the
  selection, and, when the field is zoomed, a bracket for the visible window.
  Dragging it pans the field.
- **Bar field (one canvas):** an honest time ruler drawn as 1 px hairline
  ticks, one per ~10 px, heights by tick level only (major / mid / minor from a
  1-2-5 ladder chosen for the current zoom). It never imitates a waveform.
  Ticks are warm grey (`#8a7a74`) outside the selection. A dashed baseline
  marks unbuffered portions of the selection without changing tick contrast.
  HLS segment boundaries and chapter
  starts are 1.5 px marks on the baseline, ≥ 3:1. The playhead is a thin white
  needle with a dark halo, so it stays apart from lime ticks.
- **Selection:** a lime wash (`rgba(232,255,90,.08)`) with radius 8 under the
  ticks and 1.5 px lime edges, full field height. Ticks inside are lime, at the
  same height as outside: the colour, the wash and the edges carry the
  selection, never a change of height. On the rail the selection is lime over
  warm grey loaded (`#8c7c76`) and played (`#b9aaa1`) layers.
- **Handles:** the two time tags (see "The times are the handles" above). Two
  invisible elements with `role="slider"` lie on the edges for keys, screen
  readers and a pull on the edge itself. Hidden while a new range is being
  drawn, they fade in on release. The minimum range is 1 s, and the tags stay
  apart at tight ranges.
- **Readouts:** DOM text, once: `In`, `Out`, length. In and Out rest at
  `--sc-text-2`; the length and the value being moved during a drag are
  `--sc-text`. Times are wrapped in `<bdi dir="ltr">`. In and Out can be typed
  over: Enter sets the time, leaving the field any other way puts it back.
- **Play selection:** an icon button (▶), also `Space`. While the selection
  plays it shows ❚❚ and is named "Pause selection"; pressing it again pauses
  where the video is, without seeking. Playback that ends any other way
  (the end of the range, the user's own pause or seek, Save, close) turns it
  back into Play selection.
- **Mode chip** (next to Save, never wraps): `Fast copy · MP4 · 360p` or `Fast
  copy · HLS · 1080p`. The method is
  always named first, 12 px/600; the detail is 500 in `--sc-text-3`. With one
  height it is quiet text; with several it is a menu button for quality (1 px
  neutral border, radius 8, a faint fill and a chevron). The menu marks the
  checked item with a check, and "Highest available" names the height it
  resolves to (`Highest available · 1080p`). It always agrees with what Save
  will do, and it is part of
  Save's description (`aria-describedby`), so the mode is named even when the
  chip is cut short.
- **Type:** system UI with tabular numerals. Labels 12 px, values 13 px/600,
  the length 15 px/600 in `--sc-text`, set apart from Out by a 2 px dotted
  perforation (`--sc-border-hi`).
- **Save clip:** the one lime button (`--sc-accent`, ink label), with the same rounded
  corners and outside focus ring as the other controls. In forced colours
  Save uses a `Highlight` fill with a `CanvasText` outer ring. While saving
  the button turns dark olive (`#2a2d18`, label `#f4f6dc`) and a
  3 px lime bar along its bottom edge grows left to right with real engine
  progress, so the label `Saving 42 %` never sits on lime; Cancel shows beside
  it, and Close stays where the save outlives the bar (no reflow of the timeline).
- **Rights line:** always present in ready states, 12 px, `--sc-text-3`. Its
  row is 28 px tall, the height of the saved notice with its perforation, so
  the bar keeps its height when the notice comes and goes. A notice that wraps
  to two lines is taller than that, and the bar grows for it.
- **Notices** replace the rights line: one sentence + up to two actions. Info
  notices are announced politely; warnings and errors through the alert region.
  A notice's next step (Try again after a network fault, Open settings when the
  page blocks copying) is the one lime action; Save turns quiet beside it until
  the notice is gone, and focus stays where it was. A video with no file to
  copy shows its notice before Save is pressed. When a notice names Work on all sites, **Open
  settings** is the lime action, Try again is quiet, and the gear opens the
  same page: the back of the bar does not have that switch.
- **Stops** (DRM, blocked host, no video, too small, needs all sites) are a
  compact message, not the bar: one row of sentence, **Open settings** and
  Close, at most 480 px wide. No timeline, no Save. DRM and blocked dock below the
  video like the bar; no video (and the other picker stops) sit at the bottom
  centre of the viewport. Moving from one stop to another updates the sentence.
- **Toast** (saved): inside the bar's message row, in place of the rights line,
  under a 2 px dotted perforation (`--sc-border`) with 2 px of space below it,
  so the bar does not grow. It says "Saved <file>. Find it in Downloads." only when
  Chrome reported the download complete (a save the extension made); a save
  made from the page only hands the file to the browser and cannot see how the
  download ends, so it says "Download started: <file>. Check Downloads." and the screen reader
  hears "Download started. Check Downloads." The symbol follows the same rule: a green check
  only for a download Chrome reported complete, a neutral arrow for a started
  one; an interrupted download ends as a notice, never as saved. The file name
  is cut with an ellipsis and its full name is in the title; under 480 px the
  sentence flows over several lines. In the developer build, with a Tiltup
  address set, both messages direct the user to Downloads and explain that
  they must choose the file in Tiltup. Open Tiltup is a quiet bordered button. The store build has no hand-off, so no toast offers it. The sentence is the same for every clip length. A toast
  stays until the next state change, range edit or close.

## 5. Motion

| Moment | Motion |
|---|---|
| Bar opens | slides out from behind the video's edge, 320 ms on `cubic-bezier(.16,1,.3,1)`; both handles can be used at once |
| Clip saved | the piece lifts 15 px, tears off where it was and lands beside the line, 720 ms; one scale all the way, tilted 3.5° at most and less when it is long; what passes 86 px is cut off as it lands |
| Settings | the bar turns over, 150 ms in and 260 ms out |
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
animation; fades stay. Settings also disables switch movement when reduced motion is on.

## 6. The picker

A passive hover shows only one small, opaque Clip button. It sits 10 px
inside the visible top corner you picked. A moving feed dismisses it.
No outline, blur, spring or hover animation covers the post. Only an
explicit choice between videos shows outlines. Keep those within the
visible player bounds and hide them when too little remains in view.

- **Clip pill:** `[◧ ┊ Clip]` (the orange mark, a 2 px dotted perforation in
  white at .4, then "Clip" in `#faf9f4`), 28 px tall, radius 6, solid
  ink, 13 px/600 `system-ui` text, anchored 10 px inside the video's top-left corner, plus a two-tone
  outline on the video rect (1.5 px black at .45 outside, 1.5 px white at .45
  inside) so it shows on light and dark frames. Its focus ring is white with a
  dark halo for the same reason. One per eligible video.
- With one eligible video the bar opens directly and no pill is shown. One
  activation never opens more than one bar: with videos in several frames,
  every frame shows pills; with a bar already open anywhere in the tab, the
  activation only moves focus into that bar and shows no pills.
- Focus moves to the first pill; pills are numbered across the whole tab, so
  each name is different ("Clip video 1 of 2" in the page, "Clip video 2 of 2"
  in a frame). Only the frame with pill 1 takes focus. A short hint ("Press
  Clip on the video you want. Press Esc to cancel.") shows at the bottom of the screen
  in a polite status region while pills are up, on the same solid ink, radius 6.
- Ending picking (Esc, a click outside the pills, or choosing one) removes the
  pills and hints in every frame, and focus goes back to the element that had
  it before picking, so closing the bar later returns it there too.
- `Esc` cancels picking. It is only consumed while Momentsnip UI is showing and
  focus or the pointer is inside it, a drag is in progress, or the picker is
  active; never from page inputs, editable content or dialogs. The bar stops
  the keys it handles (Enter, Space, I, O) from reaching the page.

## 7. Keyboard and screen readers

Tab order: Clip start → Clip end → Whole video (only while the field is
zoomed) → written start → written end → Play → mode/quality (if a menu) → Open settings →
More tools → Close → Save (Cancel comes before Save while saving). Focus moves into the bar on
open (start handle) and back to where it was on close. Focus is never left on a
hidden or disabled control: when saving starts from Save, focus moves to
Cancel; when it ends, to Save. An edge that had the focus keeps it, because the
edges stay usable while a clip copies. A stop moves it to Close. Save uses `aria-disabled` + `aria-describedby` (never the
`disabled` attribute) when the range is invalid.

Sliders: `aria-valuemin/max` reflect the real limits (window, 1 s minimum, the
mode's maximum), `aria-valuetext` is a spoken time. The ready message and each
slider's title explain the arrow keys and Esc. The Close tooltip also shows Esc.
Keys per REQUIREMENTS §5,
plus `Enter` to save and `Esc` to cancel a drag, then fold **More**, then close.
A section chosen by hand comes back when the bar is opened again on the same
video near it, until it was saved. The first key on an
edge shows its focus ring; a bar opened with the pointer shows none until then. Progress is
announced in quarters; duration changes politely, debounced 500 ms. Focus rings
are real outlines (`--sc-focus`, offset 2 px), visible on programmatic focus.

Forced colors: system colours throughout, including the canvas (redraw with
`CanvasText` / `Highlight` when `(forced-colors: active)` matches). There the
dashed baseline uses system colours. Save keeps its outer focus ring and its
colours on hover, and the switches on the back are Chrome's own checkboxes.
RTL pages:
the timeline container is `direction: ltr`; the text rows may mirror.

## 8. Settings

The toolbar starts clipping. **Options** opens a normal extension tab. The
gear turns the bar over; **All settings** there opens the same place. Use the orange mark at 36 px, the
system UI font, a 2 px focus outline with a 3 px offset, and the system
paper or warm ink theme. Switches have 44 px hit areas. Both fill and knob
position show the state.

**Your first clip** comes first in reading order. Teach the toolbar, the
range and Save before asking for any access. Follow with tools for Downloads
and the current shortcut. If Chrome has no binding, show how to assign one.
It is one line across the page, with the guide and the supported videos beside it.

Every other subject is a row, within 992 px including gutters: its name and its
help on the left, its controls on the right, a dotted rule above it. Below 761 px
the two sides stack in the same order. Help stands beside what it explains, never
in a column of its own.

The rows, by what they change: **Where Clip appears** (access, hover, position,
excluded sites, quiet), **How the clip bar looks** (width, tools open, the
mascot), and **Files and shortcuts** (Chrome's
downloads, the shortcuts). Say **Saved** beside the control that changed.

**The live clip bar** (0.1.40) heads the second row: the bar over a still of a
video, drawn in `src/popup/bar.css` from the state of the three controls below it.
It stands for a video 960 px wide. Its width, its tools and the mascot change as
they are set, in .3 to .4 s, and at once with reduced motion. It is a picture: no
part can be pressed, and screen readers skip it. The still is
`src/popup/bar.webp` (10 KB), public domain; its source is in
`src/popup/bar-picture.txt`. Lime is on this picture only, as on the bar.

**A dropdown** opens a list of ours, in the card's colours with a 12 px corner
(11 px on the back of the bar) and rows of 36 px, 44 px on touch. The chosen row
has a check mark and heavier text, never lime. One chevron serves dropdowns and
**What Chrome asks for**, and turns while either is open. Chrome before 135 opens
its own list; the closed field looks the same there.

**Work on all sites** is optional. Name all sites, downloads and temporary
media addresses before consent, in full and in view. **What Chrome asks for**
is open until access is on and folds after that. Show how to revoke. Show hover,
position and excluded sites only while access is on: they do nothing without it.
Excluded sites are added one at a time. Name the entry that is not a domain, and
list them with a Remove button each. They are kept, with the clip bar
preferences, in local storage, and stay stored while access is off.

**Quiet mode** works without a grant. It suppresses the passive button,
background media discovery, blur and animations on new clip bars. Quiet
remembers the hover preference. Disabling hover also pauses background
discovery. Explain why a dependent control is unavailable and how to restore
it. Site exclusions apply to the domain and its subdomains. None of these
preferences changes the Chrome grant. Keep deliberate toolbar, keyboard and
menu actions available along with progress, rights and error notices.

Open website links only on request. The developer build
alone has a configurable editor URL. Omit it from the store package.
