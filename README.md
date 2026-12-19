<p align="center">
  <img src="static/icons/icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">Momentsnip</h1>

<p align="center">
  <strong>Make a clip from a web video.</strong><br>
  Choose a start and end under the video, then save the clip in Chrome.
</p>

<p align="center">
  <a href="https://github.com/Aron-Chu/momentsnip/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Aron-Chu/momentsnip/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/Aron-Chu/momentsnip/actions/workflows/security.yml"><img alt="Security" src="https://github.com/Aron-Chu/momentsnip/actions/workflows/security.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  Website: <a href="https://momentsnip.com/">momentsnip.com</a> ·
  <a href="https://momentsnip.com/go/help">Help</a> ·
  <a href="https://momentsnip.com/go/privacy">Privacy</a> ·
  <a href="https://momentsnip.com/go/report">Report a problem</a>
</p>

<p align="center">
  <a href="docs/REQUIREMENTS.md">Requirements</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/DESIGN.md">Design</a> ·
  <a href="SECURITY.md">Security</a>
</p>

![The Momentsnip bar under a video on a test page: a 30-second section from 0:30 to 1:00 is selected, with Fast copy, MP4, 360p and a Save clip button](docs/readme/bar-under-video.png)

Momentsnip requests the video from the site serving it and saves the clip on
your computer. It has no server of its own, no account and no analytics.

## Try the release build

From a clean checkout:

```sh
npm ci
npm run build:store   # writes dist/store
```

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**
   and pick `dist/store`. This is the build that goes to the Chrome Web Store,
   with its restrictions.
2. Open a page with a video. Start Momentsnip in one of these ways:
   - click the Momentsnip toolbar icon once. Pin it from Chrome’s Extensions menu for quick access. If the icon shows **!**, hover over it for the reason.
   - right-click the video (or the page) and choose **Clip a section**;
   - press a keyboard shortcut. Chrome may not assign one. The settings page shows the
     current shortcut, and you can choose one at `chrome://extensions/shortcuts`.
3. Drag the two handles or use the arrow keys, then choose **Save clip**.
   Check Chrome's downloads for the finished file.

The bar says how the clip is made before you save:

- **Fast copy** copies the encoded video without re-encoding it. The file can
  contain a few frames just before the start or just after the end, so that the
  first frames decode correctly. Players that honor MP4 edit lists hide these
  frames. Other players may show them. **If the footage around your selection
  is private, do not share a fast copy as it is.** Re-encode the clip in a video
  editor and check it before sharing.
- **Real-time recording** plays and records the selection when the site offers
  nothing to copy. It takes as long as the clip. Players with a blob source
  use WebM so the recording can handle a change of resolution. Other sources
  use MP4 when available. A recording can include
  full-volume sound even when the player is muted. If Chrome records no
  data, Momentsnip skips the download. On older Chrome versions, unmute
  the player and raise its volume before trying again. If motion looks
  choppy at 4K, choose 1080p or 720p in the player before recording again.
  Momentsnip leaves the player’s quality setting up to you.

Momentsnip stops on protected video. The release build is also turned off for
one video service, including its players embedded on other pages, and says so
there.

## What it asks for and what it keeps

**Without Work on all sites.** Momentsnip reads a page only when you start it there: the toolbar
button, **Clip a section** in the right-click menu or your shortcut. Chrome
then gives it that tab until the tab loads another page.

**Work on all sites** is optional. Right-click the toolbar icon and choose **Options** to find the switch and the current shortcut. Chrome asks for two
things in one prompt: to read and change all your data on all websites, and to
manage your downloads. With it on, Momentsnip:

- shows a **Clip** button when you rest the pointer on a video;
- reaches players embedded from another site;
- copies from sites that refuse the page's own requests, saving through
  Chrome's downloads;
- notes the addresses of videos each tab loads, to find the right source. It
  forgets them when the tab closes or loads a new page, when you turn the
  switch off, and when Chrome restarts. After you turn the switch on, Chrome
  passes these addresses to Momentsnip only from its next restart; until then
  the Clip button finds the video from the page itself.

For media loaded by a site's scripts, Momentsnip checks that the same page
loaded that address directly before adding it to the session list. Redirected
or slow requests and pages that hide loading times can leave gaps. If the
player offers no other source to copy, Momentsnip may offer recording instead.

After you allow access, reload video pages that were already open. New pages
pick up the hover button automatically. Opening settings never starts a clip
or injects code into an existing video page.

Turning the switch off gives both permissions back and removes the Clip buttons
from pages that are already open.

**Media requests.** To save a section, Momentsnip requests that part of the
video from the site serving it. When a server can't send just a section,
Momentsnip asks before it downloads the whole file, however small the file is,
and keeps nothing of the answer it stopped (the browser may already have
received some of it). On a live stream, only a section that is still in the
stream's playlist is saved; otherwise the bar says the stream moved on.

**Downloads.** Look for the filename in Chrome’s Downloads list. “Download
started” means the page handed the clip to Chrome. Check the list for progress
and the final filename. With Work on all sites enabled, Momentsnip can also
save through Chrome’s downloads API. “Saved” means Chrome confirmed completion.

**Storage.** Momentsnip keeps no history of what you clip. While Chrome runs,
it uses Chrome's session storage, which stays in memory and is cleared when
Chrome restarts, for the noted video addresses, saves still in progress and
tabs whose toolbar button shows an error mark. While preparing the clip,
Chrome can use temporary disk space in addition to the final download.
For large clips, allow room for roughly twice the file size. Choose
**Open Chrome downloads** in Options to find the saved file or check progress.
This opens Chrome’s own list without reading it or making a second copy.
If no data arrives for 15 seconds, try the save again. When using the extra
site access, some media links that redirect to another address will fail.
If you turn access off during a save, check Downloads before retrying.

**Limits.** A clip is 1 second to 10 minutes with Fast copy, and up to
5 minutes with Real-time recording. The video must be at least 200 × 112 pixels
on screen.

The settings page’s **Help**, **Privacy** and **Report a problem** links open
momentsnip.com in a new tab, only when you click them.

What it is for, the rules it follows and its known limits:
[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). How it is built:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). How it looks and moves:
[docs/DESIGN.md](docs/DESIGN.md).

## Development

The developer build is for local testing. It has no blocked sites, and it can
hand a saved clip to Tiltup, the clip editor. The release build leaves the
hand-off out.

```sh
npm install
npm run build        # writes dist/dev
```

Load `dist/dev` as in the release steps. If you set a **Tiltup address** in the
developer build’s settings, Chrome may sync that setting across your signed-in
browsers. Leave it blank to hide **Open Tiltup**. Use a plain editor base
address without personal details, sign-in information or a query string.
**Open Tiltup** opens the configured address with `/editor#snip` appended. It
does not send the video, filename or source page. When the download finishes,
choose the saved file in the editor.

To try the interface without installing anything: `npm run demo`, then open
the address it prints (`/demo/` for whole flows, `/demo/ui.html` for every
state of the bar).

### Builds

| Command | Output | Use |
|---|---|---|
| `npm run build:store` | `dist/store` | the Web Store package, with the blocked-site list and no Tiltup hand-off |
| `npm run build` | `dist/dev` | local use, no blocked sites, the Tiltup hand-off |
| `npm run build:e2e` | `dist/e2e` | test build with a test hook and no hand-off; never ship |

### Checks

```sh
npm run check        # typecheck, unit tests, engine tests, store build, size budgets, package rules
npm run check:full   # the above plus the end-to-end suite in real Chromium
```

The engine and end-to-end tests need `ffmpeg` and `ffprobe` on the PATH; test
media is generated on first run. The end-to-end suite needs Playwright's
Chromium (`npx playwright install chromium`).

## Licence

Apache-2.0: see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE). Third-party
software bundled into the extension is listed in
[`static/THIRD-PARTY-NOTICES.txt`](./static/THIRD-PARTY-NOTICES.txt).
