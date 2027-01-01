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
  <a href="CHANGELOG.md">Changes</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a>
</p>

![The Momentsnip bar under a video on a test page: pictures of the video along a timeline, the first minute marked, and under it the times, Settings, More and a Save clip button](docs/readme/bar-under-video.png)

That is the whole tool. Someone is watching a two-minute video and wants the
first minute of it. They start Momentsnip, drag the edges of the bar around that
part and choose **Save clip**. The part they chose lands in Downloads as an MP4,
and the player stays free while Momentsnip copies it.

**Privacy, in one line:** Momentsnip asks only the site that serves the video for
it, saves the clip on your computer, and has no server of its own, no account and
no analytics.

## Install from source

You need [Node.js](https://nodejs.org/) 22.12 or newer, Git and Chrome 120 or
newer. Three commands, the same in every shell:

```sh
git clone https://github.com/Aron-Chu/momentsnip.git
npm ci --prefix momentsnip
npm run build:store --prefix momentsnip
```

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**
   and pick the folder `momentsnip/dist/store`. This is the build that goes to the
   Chrome Web Store, with its restrictions. Chrome doesn't update a copy loaded
   this way.
2. Open a page with a video. Start Momentsnip in one of these ways:
   - click the Momentsnip toolbar icon once. Pin it from Chrome’s Extensions menu for quick access. If the icon shows **!**, hover over it for the reason.
   - right-click the video (or the page) and choose **Clip a section**;
   - press a keyboard shortcut. Chrome may not assign one. The settings page shows the
     current shortcut, and you can choose one at `chrome://extensions/shortcuts`.
3. Drag the two times, or use the arrow keys, then choose **Save clip**.
   Check Chrome's downloads for the finished file.

**How a clip is made.** Momentsnip copies the section from the video’s own
file or stream. It doesn’t play or record it, so your player stays free. The
clip plays from your start. When the video has no complete picture at
that point, Momentsnip encodes the picture again from there, which takes
longer than a plain copy. It can do that for clips of up to 2 minutes on
secure (https) pages. Where it can’t, the file keeps a hidden lead-in before
your start, and Momentsnip says how many seconds once the clip is saved. Some
apps show that lead-in. Up to 0.1 s before your start, or a frame after your
end, can stay without a message. **If the footage just before your start is private,
check the file before you share it.**

**When a video can’t be copied.** The bar says so before you save, keeps the
times you chose and offers **Try again** and, where it could help, **Open
settings**. Nothing is saved when Momentsnip can’t tell which file belongs to
the video you chose, or can’t find its sound.

Momentsnip stops on protected video. The release build is also turned off for
one video service, including its players embedded on other pages, and says so
there.

## Report a problem

Use the [problem form](https://github.com/Aron-Chu/momentsnip/issues/new?template=bug.yml).
It asks for your Momentsnip version, which `chrome://extensions` shows under
**Details**. The form is public, so leave out private links. Found a way to
misuse Momentsnip? Report that privately instead: see [SECURITY.md](SECURITY.md).

## What it asks for and what it keeps

Installing it gives Momentsnip no access to any site, and Chrome shows no
permission warning. This is every permission it has, by the name in the manifest:

| Permission | When | What it is for |
| --- | --- | --- |
| `activeTab` | always | Read the tab you are on, only after you start Momentsnip there. |
| `scripting` | always | Put the clip bar into that tab. |
| `contextMenus` | always | Add **Clip a section** to the right-click menu. |
| `storage` | always | Keep your settings. Until Chrome restarts, also the saves in progress and, with **Work on all sites**, the video addresses it noticed. |
| `offscreen` | always, used only with **Work on all sites** | Copy a clip in a hidden page of the extension when the site refuses the page’s own request. |
| `webRequest` | always, used only with **Work on all sites** | Notice which addresses are video. Until you turn the switch on, Chrome tells it nothing. It can’t block or change a request. |
| `<all_urls>` | only if you turn on **Work on all sites** | Show **Clip** on any page, reach embedded players, and copy from sites that refuse the page’s own request. |
| `downloads` | only if you turn on **Work on all sites** | Save those copies, and show you the file. |

**Without Work on all sites.** Momentsnip reads a page only when you start it there: the toolbar
button, **Clip a section** in the right-click menu or your shortcut. Chrome
then gives it that tab until the tab loads another page.

**Work on all sites** is optional. Right-click the toolbar icon and choose **Options** to find the switch and the current shortcut. Chrome asks for two
things in one prompt: to read and change all your data on all websites, and to
manage your downloads. With it on, Momentsnip:

- can show a **Clip** button when you rest the pointer on a video if you allow it in Options.
- reaches players embedded from another site;
- copies from sites that refuse the page's own requests, saving through
  Chrome's downloads;
- can remember media addresses in this browser session while hover is on,
  outside Quiet mode and your site exceptions. It forgets addresses when
  the tab closes or loads a new page, discovery pauses, the exceptions change,
  access is revoked or Chrome restarts. After granting access, some Chrome
  versions may need a restart before they report media requests. In the meantime
  Momentsnip can still use the player on the page.

For media loaded by a site's scripts, Momentsnip checks that the same page
loaded that address directly before adding it to the session list. Redirected
or slow requests and pages that hide loading times can leave gaps. If the
player offers no other source, Momentsnip says that it can’t find a file to
copy.

After you allow access, reload open video pages to see Clip. New pages use
your saved hover preference. If Fast copy is missing after the first grant,
restart Chrome and reopen the video. In a clean profile Chrome can show
Clip before it delivers media requests to the extension. A restart cannot
make a protected or incompatible video copyable. Opening settings never
starts a clip or injects code into an existing page.

If the Clip button doesn’t appear, or the page seems to have forgotten its video,
click the toolbar button instead, or close the page and open it again.

Turning the switch off gives both permissions back and removes the Clip buttons
from pages that are already open.

**Media requests.** While the clip bar is open, Momentsnip reads parts of the
video to draw its picture timeline, unless your browser is set to save data. It
stops when you close the bar. To save a section, Momentsnip requests that part
of the video from the site serving it. When a server can't send just a section,
Momentsnip asks before it downloads the whole file, however small the file is,
and keeps nothing of the answer it stopped (the browser may already have
received some of it). On a live stream, only a section that is still in the
stream's playlist is saved; otherwise the bar says the stream moved on.

**Downloads.** Look for the filename in Chrome’s Downloads list. “Download
started” means the page handed the clip to Chrome. Check the list for progress
and the final filename. With Work on all sites enabled, Momentsnip can also
save through Chrome’s downloads API. “Saved” means Chrome confirmed completion.

### Choose how much Momentsnip shows

Right-click the toolbar icon and choose **Options**. You can also choose
the gear on the clip bar. Changes save in this browser.

| If you want to… | In Options |
| --- | --- |
| Clip only when you ask | Leave **Work on all sites** off. Start with the toolbar, shortcut or right-click menu. |
| Keep manual access to embedded players without passive discovery | Leave **Work on all sites** on and turn off **Show Clip on hover**. |
| Keep Clip out of the way of a player’s controls | Set **Button position** to **Top left** or **Top right**. This moves the hover button. |
| Hide Clip on particular sites | Under **Hide Clip on these sites**, type a domain such as `example.com` and choose **Add**. Choose **Remove** beside a site to show Clip there again. |
| Hide the hover button and skip visual effects | Turn on **Quiet mode**. The next bar opens without blur or animation. Turning Quiet mode off restores your previous button choice. |
| Make the bar wider or more precise | Choose **Default width** and **Show all controls when the bar opens**. In a clip, choose **More tools** (the three dots) to change the width for that clip or choose **Fit video**. |

A site exception covers that domain and its subdomains. It also covers an
embedded player when its own origin or an available parent origin matches.
The list starts empty. Only the names you enter are stored in this profile.
An exception hides the hover button and prevents background source discovery
there. Quiet mode and switching off hover both pause discovery everywhere.
You can still choose a player manually. To return the permissions to Chrome,
turn off **Work on all sites**.

If a feed moves, Clip waits for the same player to settle again. If the page
replaces the video, move the pointer over the new one. When you deliberately
open the multi-video picker, its outlines follow their players.
The tutorial and limits links open momentsnip.com when you choose them.

### Local files and limits

**Storage.** Momentsnip keeps no history of what you clip. While Chrome runs,
it uses Chrome's session storage, which stays in memory and is cleared when
Chrome restarts, for the noted video addresses and saves still in progress.
Chrome handles each tab’s toolbar error badge. While preparing the clip,
Chrome can use temporary disk space in addition to the final download.
For large clips, allow room for roughly twice the file size. Choose
**Open Chrome downloads** in Options to find the saved file or check progress.
This opens Chrome’s own list without reading it or making a second copy.
If no data arrives for 15 seconds, try the save again. When using the extra
site access, some media links that redirect to another address will fail.
If you turn access off during a save, check Downloads before retrying.

**Limits.** A clip is 1 second to 10 minutes. The video must be at least
200 × 112 pixels on screen. Momentsnip clips videos on web pages, not video
files on your computer; a video editor can cut those.

The settings page’s links open momentsnip.com in a new tab, only when you click
them. One row says what **Momentsnip Desktop**, a separate Windows app, adds. Its
link opens the page that says if the app is out.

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
| `npm run package:store` | `dist/Momentsnip-<version>.zip` and a SHA-256 sidecar | Rebuild, check the archive’s exact contents, size and manifest, and print the hash. Requires Python 3.10+ on PATH as `python`. |
| `npm run build` | `dist/dev` | local use, no blocked sites, the Tiltup hand-off |
| `npm run build:e2e` | `dist/e2e` | test build with a test hook and no hand-off; never ship. `e2e-power` has Work on all sites on from the start |

### Checks

```sh
npm run check        # typecheck, unit tests, engine tests, store build, size budgets, package rules
npm run check:full   # the above plus the end-to-end suite in real Chromium
```

The engine and end-to-end tests need `ffmpeg` and `ffprobe` on the PATH; test
media is generated on first run. The end-to-end suite needs Playwright's
Chromium (`npx playwright install chromium`).

Want to change something? Read [CONTRIBUTING.md](CONTRIBUTING.md) first. How a
version gets out is in [docs/RELEASING.md](docs/RELEASING.md).

## Licence

Apache-2.0: see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE). Third-party
software bundled into the extension is listed in
[`static/THIRD-PARTY-NOTICES.txt`](./static/THIRD-PARTY-NOTICES.txt). The licence
covers the code. If you publish your own version, give it another name and icon.
