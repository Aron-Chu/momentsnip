# Momentsnip — requirements

Name: **Momentsnip** (chosen 16 Dec 2026; a lawyer's trademark check is still
to do. Every user-facing string comes from `_locales/en/messages.json`).
Website: https://momentsnip.com/ (the manifest's `homepage_url`).

Status: the rules every 0.1 release follows. First written 8 Dec 2026.

## 1. What we are trying to accomplish

A creator is watching a video on any web page and wants **one part of it** as a
file, now: 4:30 to 5:00, not the two-hour VOD.

Today that means a whole-file downloader (slow, heavy, needs a helper app),
then a trim in an editor. Momentsnip makes it **two clicks and one drag**:

1. Click the video's **Clip** button (or the toolbar button, a keyboard
   shortcut, or right-click → "Clip a section").
2. Drag across an animated timeline of the video's length. The video shows the
   frame under the time while you drag.
3. Click **Save clip**. Only the bytes for that range are downloaded, and an MP4
   lands in Downloads, ready to use or to drop into an editor.

It works like a download manager, but for a time range, with no helper app and
nothing running on pages you are not clipping.

### Who it is for

Streamers, editors and clippers who clip their own streams, VODs and footage
they have the right to use.

### What success looks like

- First clip saved within 20 seconds of installing, with no instructions.
- A 30 s section of a 2 h HLS VOD downloads a few segments, not the VOD.
- The extension costs nothing on pages where it was never invoked.
- It looks and moves like the StreamPulse extension panel.

## 2. Product rules (non-negotiable)

- **R1 — Section only.** Fast copy downloads only the playlist/index and the
  chunks that cover the range. Never the whole file unless the server has no
  range support, in which case say so before starting, whatever the file's
  size: a file small enough for one read is no exception. Momentsnip keeps none
  of the answer it stopped, but the browser may already have received part or
  all of a small file by then. (One exception: see the HLS end-boundary limit
  in §11.)
- **R2 — Honest copies.** There is one way to make a clip: `Fast copy`. A video
  that cannot be copied is named as such before Save, with the reason, and
  Momentsnip never records the player instead (owner decision, 24 Dec 2026).
  Never show fake data: every bar on the timeline means something real.
- **R3 — DRM is a hard stop.** If the video uses encrypted media (EME,
  `mediaKeys`, an `encrypted` event, an HLS key tag of any method, AES-128
  included, or DASH `ContentProtection`), show "This video is protected and
  can't be clipped." No workaround and no hints.
- **R4 — Rights.** One quiet line, no modal: "Only clip video you have the right
  to use."
- **R5 — Least privilege.** Install asks for no site access. `activeTab` gives
  access to the tab the user invoked Momentsnip on. "Work on all sites" is an
  optional, revocable grant made from the settings page. It asks for all sites and the
  downloads permission in one Chrome prompt, so the settings page names both of
  Chrome's lines ("read and change all your data on all websites", "manage
  your downloads") before and while it is on. The page shows that
  text in full and in view until access is granted; after that it folds under
  **What Chrome will ask**.
  Verify both states and the native prompt independently before sign-off.
- **R6 — Lightweight.** Nothing is injected anywhere until the user invokes
  Momentsnip (or turns on "Work on all sites", which adds one ≤ 3 KB gzipped
  listener script with no timers or polling). Budgets in §7.
- **R7 — Private.** No analytics, no network calls except the media requests for
  the clip itself and for the small pictures on the open bar (from the same
  video, never with data saver on), no remote code, no account. The settings page’s links
  (Help, Privacy, Report a problem and the one about Desktop) open the website in a new tab only when clicked.
- **R8 — Store-safe build.** The `store` build refuses to run on hosts in
  `BLOCKED_HOSTS` (YouTube domains to start with) and says why. The `dev` build
  has an empty list. Which list ships is the owner's decision. With "Work on all
  sites" on, boot.js is registered with `excludeMatches` for every blocked host
  and its subdomains (and an older registration is updated to it), boot.js keeps
  its own host check (trailing dots), the worker answers "off" to a frame of a
  blocked host or of a tab showing one, and the request registry drops, before
  any write, a response whose address or initiator is blocked, a response of a
  request redirected from a blocked address, and any response in a tab showing
  a blocked page.
- **R9 — The video that was chosen.** Save the video the user pointed at, or
  nothing. A file found among the page's requests is copied only when it fits
  the player (as live, as long) and the page's own requests show that it is
  the one playing. When that evidence is missing, say so and save nothing. A
  player that was heard is never saved without its sound.

## 3. Scope

### In v0.1

| # | Feature |
|---|---|
| F1 | Invoke on the current tab with one toolbar click, the `clip-video` command, context menu on a video, page or frame. The manifest suggests `Alt+Shift+S`. Chrome leaves a command unassigned when it uses the keys itself (it does with `Alt+Shift+C`, the first choice) or another extension has them, so no text promises a default: the settings page shows the current shortcut or how to set one. |
| F2 | Video picker: one eligible video opens the bar at once; several get an outline and a Clip pill each. Eligible = visible, at least 200×112 px, has a duration or is live with a seekable window. |
| F3 | Clip bar: timeline, drag-to-select range, live seek preview, start and end times that are dragged or typed, length, Save, Close. Full keyboard and screen-reader support. The bar rests as a clear dock with Save on it and adds a line once a part is chosen ([`DESIGN.md`](./DESIGN.md)). |
| F4 | Source detection: `currentSrc`, `<source>` tags, resource timing, and (with "Work on all sites") a request registry kept by the service worker (at most 100 tabs, 16 frames a tab, 20 entries a frame; fMP4 segments under a known playlist's folder are not stored, unless that folder is the host root; a page is offered only the media its own document requested, never a late response of the page before it). Best variant is picked automatically; a quality menu only appears when there is more than one height. |
| F5 | Fast copy engine: HLS (TS and fMP4, separate audio groups), DASH that is not live, progressive MP4/MOV, WebM, and files the page made itself (`blob:`) → MP4. The clip starts on the chosen frame: the picture is copied when a keyframe lies there and encoded again when none does (up to 2 minutes, on secure pages). VP8 and Vorbis are always encoded again, because few players open them in an MP4. Sound that plays from a file of its own is joined in. Progress and cancel. |
| F6 | Removed on 24 Dec 2026: recording the player in real time. |
| F7 | DRM and blocked-host stops (R3, R8). |
| F8 | Save: `clip-<page-title>-<in>-<out>.mp4` to Downloads; a toast with the file name. The toast says "Saved" only when Chrome reports the download complete (an extension save); a save from the page says "Download started", because the page cannot see how the download ends. The developer build adds "Open Tiltup" (the editor address + `/editor#snip`) when a Tiltup address is set; the store build has no hand-off (§3, not in v0.1). |
| F9 | Right-click the toolbar icon and choose **Options**. Settings opens in a tab with invocation instructions, the optional access switch with its full permission text, the excluded sites while that access is on, the bar's width beside a picture of the bar as it is set, the shortcut, a row that says what the separate Windows app does, with a link to the page that says if it is out, rights and privacy notes, and Help, Privacy and Report a problem links. The addresses come from `src/shared/site.ts`. Only the developer build includes the Tiltup address and its edit and removal controls. |
| F10 | "Work on all sites" (optional permissions): Reload tabs already open after granting access. The Clip pill appears when hovering an eligible video, embedded players in cross-origin iframes work, sources the page itself cannot read (no CORS) are copied from the extension, and detection uses real request data. Measured in Chrome for Testing 151 (Dec 2026), with `webRequest` optional: after the grant, Chrome delivered no request events to the extension until its next restart, so until then the registry stayed empty and detection used the page's own sources. `webRequest` is now required (no install warning) so the listener exists before the grant; whether that removes the restart still needs a check by hand. Turning it off removes a Clip button already shown on an open page (`pc/off`). |

### Not in v0.1

- Live DASH, and DASH manifests with more than one period.
- The Tiltup hand-off in the store build: only the developer build has it.
- Direct upload to Tiltup (the hand-off is "save, then choose the file").
- A list of saved clips in the settings page.
- Live-edge clipping beyond the player's seekable window, choosing a format or
  size for the clip, cropping, captions, GIF export, Firefox/Edge packaging,
  mobile.

## 4. The happy path, in detail

1. **Invoke.** The service worker injects `picker.js` into the active tab
   (`activeTab` + `scripting`). Cost before this point: zero.
2. **Pick.** One eligible video → the bar opens on it. Several → each gets a
   two-tone outline (a light ring with a dark keyline, so it shows on any frame)
   and a Clip pill; `Esc` cancels.
3. **Bar opens** docked to the bottom edge of the video (or the viewport bottom
   when the video is small, off-screen or fullscreen). The default range is
   30 s centred on the current time, clamped to the video.
4. **Select.** Drag on the timeline to draw a new range, or drag a time. The
   video seeks to the moving edge. On release the edges settle and the handles
   appear. `Space` plays the selection once.
5. **Save.** The engine chunk loads now (first time only). Progress fills the
   Save button; `Cancel` replaces Close. On success: toast, the bar stays open
   for another clip. On failure: a plain sentence and the next best step
   (for example **Try again** or **Open settings**). The chosen times stay.
6. **Close.** `Esc` or ×. Everything Momentsnip added to the page is removed and
   the player is left as it was found.

## 5. Range rules

- Minimum 1 s. Maximum 10 min.
- The ends move in 0.1 s steps from the keyboard, 1 s with `Shift`, 10 s with
  `PageUp/PageDown`; `Home/End` jump to the ends; `I` / `O` set in / out at the
  current playback time.
- The saved file plays exactly in → out. A start more than 0.1 s after its
  keyframe is encoded again, so nothing from before it is in the file. The
  picture is copied instead, with a hidden lead-in, where Chrome cannot encode
  it (http pages have no WebCodecs), for HDR or more than 8 bits, for pixels
  that are not square, and for sections over 2 minutes or over the pixel limit
  (2 minutes of 1080p at 30 frames a second). An edit list then hides the
  frames before the start, and the bar says how many seconds stay hidden: some
  apps ignore edit lists and show up to one GOP. With B-frames, the reference
  frame shown just after the end can stay in the file for decoding, and the
  edit list ends at the clip length so it is not shown.
- Live streams: the timeline is the player's seekable window; the range cannot
  extend past the live edge. Fast copy saves a live range only when all of it
  lies in the stream's playlist as read at Save; otherwise it says the stream
  moved on and saves nothing, never a shorter clip.

## 6. States the UI must have a sentence for

Idle · picking · no video found · video too small · embedded player needs "Work
on all sites" · bar ready · no file to copy · can't tell which file is this
video · the video changed · another video is in front now · range too short /
too long · saving with progress · cancelled · saved · saved with a hidden
lead-in · source blocked by the page (offer settings) · the site refused ·
format that can't be copied · sound not found · an ad stitched into the section
· server has no range support (warn, continue or cancel) · network error
(retry) · DRM stop · blocked host stop · live stream moved on past the section
(check the range, save again) · live quality that could not be checked (try
again).

Every sentence is short, says what happened, and names the next step.

## 7. Performance budgets (checked by `npm run size` and e2e)

Gzip limits sit about 5 % above the measured store build (`BUDGETS` in
`scripts/build-config.mjs`). Lower them as code shrinks; never raise one to pass.

| Budget | Limit |
|---|---|
| Injected on pages never invoked, default install | 0 bytes |
| `boot.js` (only with "Work on all sites") | ≤ 3 KB gzip, no timers, no polling, passive listeners only |
| `picker.js` + `bar.js` (injected on invoke) | ≤ 39 KB gzip together (raised from 32 KB by the owner on 24 Dec 2026 for the picture strip; 37.5 KB measured that day; no bundle carries a message catalog, `t()` reads `chrome.i18n`) |
| `engine.js` (Mediabunny MP4 + HLS, loaded on first Save, or when the strip needs pictures from a stream) | ≤ 150 KB gzip; the only copy of the engine |
| Offscreen host (`offscreen.js` + `offscreen.html`, loads `content/engine.js` for "Work on all sites") | ≤ 1 KB gzip |
| Service worker | ≤ 7.3 KB gzip, event-driven, no keep-alive |
| Settings | ≤ 4.9 KB gzip including CSS and HTML |
| The picture of the clip bar in Settings (`bar.css` + `bar.webp`, loaded there only) | ≤ 12 KB gzip |
| Time from invoke to bar interactive | ≤ 150 ms on a mid laptop |
| Timeline drag | 60 fps; one `requestAnimationFrame` loop that stops when idle |
| Memory while clipping | output size + ~50 MB |

Runtime dependencies: Mediabunny only (MPL-2.0, bundled without the parts listed in scripts/lean-media.mjs, notice shipped).

## 8. Accessibility

- The range is two ARIA sliders ("Clip start", "Clip end") with
  `aria-valuetext` as a time, in a labelled group; duration changes are
  announced politely and debounced.
- Everything is reachable and operable from the keyboard; focus is visible;
  focus moves into the bar on open and back to the page on close.
- Targets ≥ 24 px (44 px on coarse pointers). Text contrast ≥ 4.5:1 on a solid
  bar surface regardless of the video behind it.
- `prefers-reduced-motion`: movement is dropped, fades stay.
  The bar's ground is always solid.
- Works at 400 % zoom and in RTL pages (the timeline itself stays LTR: time
  flows left to right).

## 9. Look and feel

Stub (owner decisions, 9 and 17 Dec 2026): a warm ink ground (`#241c21`, the
toolbar icon's ink) with barely coloured warm greys, paper text, and one lime
accent `#e8ff5a` (ink `#0b0d00` on it) used only for Save and the selection.
The 18 Dec candidate replaces the original notched Save and Clip ends with
rounded corners, pending visual acceptance. Dotted section dividers stay.
Orange `#ff895e` is the mascot mark and the menu band behind the name.
The band holds an ink Clip button and ends in a torn edge. The menu has no
lime. No violet. Amber, red and green carry meaning only (warning, error,
saved). The bar and the pill use system fonts only and read on bright and
dark pages, over video and in forced colours. The StreamPulse extension's
motion curves stay. The range selector carries over the feel
of the BrainChat combined graph: a needle that follows the pointer, edges that
follow the drag 1:1, a soft settle on release, handles that appear after
release, and everything outside the range dimmed. Details:
[`DESIGN.md`](./DESIGN.md).

## 10. Acceptance checks (each has an automated test unless marked manual)

1. Fresh install: opening ten ordinary pages injects nothing (no content script
   registered, no DOM changes).
2. Toolbar click on a page with one HLS video opens the bar in ≤ 150 ms.
3. Dragging a 15 s range on a 120 s HLS VOD and saving fetches only the
   playlist and the covering segments (plus segment 0 for probing); the request
   log proves it, with the strip's own picture reads turned off. The test range ends well away from a segment boundary; see
   the HLS end-boundary limit in §11.
4. The saved MP4 decodes to the selected duration ± 1 frame, audio in sync
   (ffprobe/ffmpeg in the test).
5. The same for a progressive MP4 with the index at the end: ≤ 25 % of the file
   fetched for a 15 s range of 120 s.
6. A page that gives no file to copy says so before Save, keeps the chosen
   times, offers Try again and Open settings, and saves nothing.
7. A video with `mediaKeys` set shows the protected message and offers no save.
8. A host on `BLOCKED_HOSTS` in the store build shows the blocked message.
9. Keyboard only: open, set in/out, save, close, with correct ARIA values.
10. `Esc` removes every node and listener Momentsnip added; the video's time,
    pause state, volume and rate are unchanged.
11. Two videos on a page: the picker shows two pills; choosing one opens the
    bar on that video.
12. Size budgets in §7 hold in the production build.
13. Package validation: exact permission allowlist, no remote code, no source
    maps, icons present at their sizes, the notice naming the bundle that
    carries Mediabunny; in the store build no message or page that names
    Tiltup or a loopback address, and no code reading a message the build left
    out. A unit test checks that the 128 px icon is 96 × 96 artwork with 16 px
    clear on every side.
14. Manual: looks right over light, dark and busy video frames; reduced motion.
15. The saved file is the video that was chosen, or nothing is saved: the page
    moves on before Save, a player is replaced, two playlists are equally long,
    a loop plays beside the player, or another video lies on top.

## 11. Known limits

- An HLS cut can read part or all of the segment after the one it ends in.
  It always does when it ends within six frames of that segment's start (three
  seconds on a 2 fps stream), because the copy looks that far past the cut for
  reordered frames. Beyond that, depending on timing, the reader's read-ahead
  can fetch part of it: about one second of media past those six frames, or
  nine frames where they span longer (four and a half seconds at 2 fps). So R1
  and check 3 hold at normal frame rates for ranges that end more than six
  frames and about a second before a boundary; on a 2 fps stream with 6 s
  segments, any cut may read part of the next segment.
- A clip of a live HLS stream can be shifted by up to about one segment when
  the player lags behind the playlist, and by as far as the player's live edge
  moved while the playlist was read a second time.
- An HLS clip can start one or two frames late (up to 0.07 s at 30 frames a
  second) when the stream comes in TS parts, or in MP4 parts whose first one does
  not start near 0: players place the first frame differently, and the file does
  not tell how. Measured with hls.js 1.6 and 1.7 on a TS stream.
- A live HLS stream whose video comes from an `EXT-X-MEDIA` rendition is not
  copied: the copy cannot line the range up with the window the bar shows.
- An extension-less playlist loaded by a script player (for example hls.js
  playing from a `blob:` source) is not found, so that video cannot be copied.
- A player that receives its video in a way no file or playlist describes
  (a camera or call, or segments the page puts together itself) cannot be
  copied.
- Two playlists that are equally long can only be told apart by which one the
  page asked for last. Without such a request nothing is saved.
- Encoding the picture again takes time: about 8 s for 30 s of 1080p at 30
  frames a second on the computer this was measured on (24 Dec 2026).
- A picture in a see-through frame of another site, lying over the player,
  cannot be read. Momentsnip opens on the page's own video below it.
- While Momentsnip shows over a fullscreen video, the player's own controls
  cannot be clicked.
- Live DASH, DASH with more than one period and encrypted DASH are not copied.
- After a join in an HLS list (often an ad), a section can start up to 9 frames
  late, because the player's clock and the list's do not agree there. The bar
  says that before it saves, and saving needs a second press.
- A video file on this computer is not copied, and the bar says so.
- A camera, a call or a drawing shown in a video has no file to copy, and
  neither has a player whose page builds the parts itself and names no list.
- The store build is turned off for one video service, including its players
  embedded on other pages (the blocked-host list: its four addresses, R8).
- With Work on all sites on, a frame that has a bar (or the picker's pills or
  a notice) open shows no hover Clip button on its other videos until that
  closes. Right-click → "Clip a section" on another video still moves the bar
  there, unless a save is running.
- A second toolbar click while a bar is open in an embedded player keeps that
  bar. Close it to choose another video on the page.
- When a feed swaps its videos while the numbered Clip buttons show, those
  buttons go without a message. Nothing is saved.
- CI (`.github/workflows/ci.yml`) runs `npm run check`, then `npm run e2e`,
  on every pull request, every push to `main` and every manual run. It stops
  first if the runner's ffmpeg major version is not the one the tests were
  last checked on.
- Security CI (`.github/workflows/security.yml`) fails a pull request on a
  workflow audit finding, a secret in its commits or a known vulnerability in a
  lockfile. Every action is pinned to a commit SHA.
