<p align="center">
  <img src="static/icons/icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">Momentsnip</h1>

<p align="center">
  <strong>Save only the part of a web video you pick.</strong><br>
  A Chrome extension. Choose a start and an end under the video; only that section is downloaded.
</p>

<p align="center">
  <a href="https://github.com/Aron-Chu/momentsnip/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Aron-Chu/momentsnip/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/Aron-Chu/momentsnip/actions/workflows/security.yml"><img alt="Security" src="https://github.com/Aron-Chu/momentsnip/actions/workflows/security.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  <a href="docs/REQUIREMENTS.md">Requirements</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/DESIGN.md">Design</a> ·
  <a href="SECURITY.md">Security</a>
</p>

![The Momentsnip bar under a video on a test page: a 30-second section from 0:30 to 1:00 is selected, with Fast copy, MP4, 360p and a Save clip button](docs/readme/bar-under-video.png)

Momentsnip has no server of its own and uploads nothing: it requests the video's
media from the site that serves it, and the browser saves the clip on this
computer. Its one setting, the optional ReplayForge address (set up under Make
in the popup), is kept in Chrome's synced storage, so with Chrome sync on it
reaches your other signed-in browsers; the Open Make button opens that address
plus `/editor`.

What it is for, the rules it follows and its known limits:
[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). How it is built:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). How it looks and moves:
[docs/DESIGN.md](docs/DESIGN.md).

## Try it

```sh
npm install
npm run build        # writes dist/dev
```

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**
   and pick `dist/dev`.
2. Open a page with a video. Click the Momentsnip button in the toolbar and
   choose **Clip a video on this page**, or press `Alt+Shift+C`, or right-click
   the video and choose **Clip a section**.
3. Drag the two handles (or use the arrow keys), then **Save clip**. The file
   lands in Downloads.

The chip next to Save says what you will get: "Fast copy" fetches just that
section from the site without re-encoding; "Real-time recording" plays the
section and records it, when the site gives nothing to copy. Protected (DRM)
video is never clipped.

When a server can't send just a section, Momentsnip asks before it downloads the
whole file, however small the file is, and keeps nothing of the answer it
stopped (the browser may already have received some of it). On a live stream,
only a section that is still in the stream's playlist is saved; otherwise the
bar says the stream moved on.

**Work on all sites** in the popup is optional. It adds a Clip button when you
point at a video, reaches embedded players, and lets Momentsnip copy from sites
that refuse the page's own requests. It asks Chrome for access to all sites.

To try the interface without installing anything: `npm run demo`, then open
the address it prints (`/demo/` for whole flows, `/demo/ui.html` for every
state of the bar).

## Builds

| Command | Output | Use |
|---|---|---|
| `npm run build` | `dist/dev` | local use, no blocked sites |
| `npm run build:store` | `dist/store` | the Web Store package, with the blocked-site list |
| `npm run build:e2e` | `dist/e2e` | test build with a test hook; never ship |

## Checks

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
