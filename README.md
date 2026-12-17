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

Momentsnip requests media from the site serving the video and saves clips on
your computer. It has no server of its own. The popup's **Help**, **Privacy**
and **Report a problem** links open momentsnip.com in a new tab, only when you
click them.

The developer build (`npm run build`) can also hand a saved clip to Tiltup, the
clip editor. The Web Store build leaves this out until Tiltup is open. If you
set a **Tiltup address** in the developer build's popup, Chrome may sync that
setting across your signed-in browsers. Leave it blank to hide **Open Tiltup**.
Use a plain editor base address without personal details, sign-in information
or a query string. **Open Tiltup** opens the configured address with
`/editor#snip` appended. It does not send the video, filename or source page.
When the download finishes, choose the saved file in the editor.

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
3. Drag the two handles or use the arrow keys, then choose **Save clip**.
   Check Chrome’s downloads for the finished file.

**Fast copy** uses the original encoded video. The file can contain frames
before the start or just after the end so that the selected frames decode
correctly. Players that honor MP4 edit lists hide these extra frames.
Other players may show them. **If surrounding footage is private, do not
share a fast copy.** Export a newly encoded clip and verify it before sharing.

**Real-time recording** plays and records the selection when the site
offers nothing to copy. Momentsnip stops on protected video.

When a server can't send just a section, Momentsnip asks before it downloads the
whole file, however small the file is, and keeps nothing of the answer it
stopped (the browser may already have received some of it). On a live stream,
only a section that is still in the stream's playlist is saved; otherwise the
bar says the stream moved on.

**Work on all sites** in the popup is optional. It adds a Clip button when you
point at a video, reaches embedded players, and lets Momentsnip copy from sites
that refuse the page's own requests. Chrome asks for two things in one prompt:
to read and change all your data on all websites, and to manage your downloads.
Turn the switch off to give both back.

To try the interface without installing anything: `npm run demo`, then open
the address it prints (`/demo/` for whole flows, `/demo/ui.html` for every
state of the bar).

## Builds

| Command | Output | Use |
|---|---|---|
| `npm run build` | `dist/dev` | local use, no blocked sites, the Tiltup hand-off |
| `npm run build:store` | `dist/store` | the Web Store package, with the blocked-site list and no Tiltup hand-off |
| `npm run build:e2e` | `dist/e2e` | test build with a test hook and no hand-off; never ship |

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
