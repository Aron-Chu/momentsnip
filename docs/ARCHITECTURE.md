# Momentsnip — architecture

Read [`REQUIREMENTS.md`](./REQUIREMENTS.md) first. The shared types and message
protocol are in [`../src/shared/contracts.ts`](../src/shared/contracts.ts); that
file is the seam between modules.

## Shape

Chrome MV3, TypeScript, esbuild, no UI framework. One runtime dependency
(Mediabunny, loaded on the first Save or for strip pictures from a stream). Store and browser-test builds
run Terser after esbuild on the worker, boot and picker bundles. Property
names are preserved. Development builds keep source maps. Six bundles:

| Bundle | Entry | Runs in | Loaded when | Budget (gzip) |
|---|---|---|---|---|
| `sw.js` | `src/background/sw.ts` | service worker (ESM) | on events only | 7.3 KB |
| `content/picker.js` | `src/content/picker.ts` | isolated world of the frame | user invokes Momentsnip | 39 KB |
| `content/engine.js` | `src/engine/engine-content.ts` | same isolated world | first Save in that frame, or strip pictures from a stream | 150 KB |
| `content/boot.js` | `src/content/boot.ts` | isolated world, every frame | only with "Work on all sites" | 3 KB |
| `offscreen/offscreen.js` | `src/offscreen/offscreen.ts` | offscreen document, after `content/engine.js` | only for extension-context copy | 1 KB with its HTML |
| `popup/popup.js` | `src/popup/popup.ts` | Chrome Options tab | settings opened | 4.9 KB with CSS and HTML |

The extension ships one copy of the engine. `offscreen.html` loads
`../content/engine.js` and then `offscreen.js` as classic scripts, so the host
calls the same `__momentsnipEngine` global the page uses.

Budgets are `BUDGETS` in `scripts/build-config.mjs`, set about 5 % above the
measured store build; `npm run size` checks them.

The build writes each entry once. No bundle carries a message catalog: `t()`
reads `chrome.i18n`. The shipped `_locales/*/messages.json` keeps only each
message and its placeholder contents (descriptions stay in the source for
translators), copied CSS is minified like the bundles, and
`static/icons/icon.svg` (the source of the PNG icons) is not shipped
(`STATIC_SKIP` in `scripts/build-config.mjs`).

Targets: `dev` (no blocked hosts, source maps, the Tiltup hand-off), `store`
(the blocked-host list, minified, no hand-off) and `e2e` / `e2e-power` (a test
hook, no hand-off, so the end-to-end suite runs what the store ships). The
hand-off is the Tiltup address in the settings page, Open Tiltup in the saved toast,
`pc/open-handoff` and the synced `pc.settings`. It is built in only where
`handoffFor(target)` is true, through the `__PC_HANDOFF__` define: code reads
the define bare (`if (__PC_HANDOFF__)`, `__PC_HANDOFF__ && ...`) so esbuild
drops the branch and the functions only it uses; read through an exported
constant, the branch folds but those functions stay. Elsewhere the worker
answers `pc/status` with the default settings and refuses `pc/open-handoff`.
`dropHandoff` removes the settings markup and styles between `handoff` comment
markers, and the shipped catalog leaves out `HANDOFF_MESSAGES`. Package
validation fails a build whose code still reads a left-out message, and a
store build whose messages or pages name Tiltup or a loopback address.

To save room, names only the bar's own code reads are shortened in the picker
bundle (`PICKER_FIELDS`; a unit test checks that none is a message field, a
string or part of the engine's interface).

Nothing is listed under `content_scripts` in the manifest and nothing is
web-accessible. `boot.js` is registered at runtime with
`chrome.scripting.registerContentScripts` when the user grants all-site access,
and unregistered when they revoke it.

## Permissions

Required: `activeTab`, `scripting`, `storage`, `contextMenus`, `offscreen`,
`webRequest` (none of these shows an install warning; Chrome sends `webRequest`
no events for a host the extension has no access to). Optional, requested together
by the settings page’s "Work on all sites" switch: host `<all_urls>` and `downloads`.
That one request shows Chrome's "Read and change all your data on all websites" and
"Manage your downloads", so the settings page’s help names both; turning the switch
off removes both. `webRequest` is required so the worker attaches its listener on its
first run, before any grant.

Installation opens no tabs. Click the toolbar icon on a blank tab or right-click it and choose **Open Momentsnip website**. Pages with video still go straight to clipping. The settings header also links to the homepage.

The manifest's `homepage_url` is `https://momentsnip.com/`. The settings page’s Help,
Privacy, Report a problem and Desktop links are plain `target="_blank"` anchors (no
permission needed) whose addresses come from `SITE_LINKS` in
`src/shared/site.ts`, short `momentsnip.com/go/...` addresses the site
redirects. Only the settings page imports that file; package validation allows the
`momentsnip.com` origin in `popup/popup.js` and nowhere else.

## Flows

### Invoke (default install)

```
toolbar icon (action.onClicked) / shortcut (no frame known)
  -> sw: executeScript({ target: { tabId, allFrames: true }, files: ['content/picker.js'] })   (activeTab)
  -> sw: 'pc/count' to every injected frame -> { videos, tooSmall, open?, loading?, handled? } (no answer = 0)
       lone top frame, fully loaded and allowed -> single: true lets it act in one pass
       handled -> no second activation message. A zero count still uses the no-video fallback.
       still loading -> offer provisional choices and recount after load unless cancelled
       any open -> plain 'pc/activate' to that frame only (focuses its bar; no pills anywhere)
       total 1  -> 'pc/activate' { mode: 'open' } to that frame only (bar opens)
       total >1 -> 'pc/activate' { mode: 'pills', first, total } to every frame holding one
       total 0  -> picker.js into frame 0 again, then 'pc/notice' { reason: 'no-video', tooSmall? } to frame 0
context menu / boot.js Clip pill (frame known)
  -> sw: executeScript({ frameIds: [frameId] }) -> 'pc/activate' { srcUrl } to that frame (no count round)
     (srcUrl only when Chrome says the menu was opened on a video; an address no player in the frame
      shows any more is a stop, never another player's bar)
```

One activation never opens more than one bar. A frame that already has a bar
answers `open: true`; the worker then only focuses that bar, in any frame, and
shows no pills. A `srcUrl` for another video moves the bar unless a save is
running. Pills are numbered across the tab: each frame gets the
number of its first pill (`first`) and the tab's `total`, so the names read
"Clip video 1 of 2" in the top page and "Clip video 2 of 2" in a frame. Only
the frame holding pill 1 moves focus to it. Esc or a click outside the pills in
any frame ends picking there and sends `pc/picked`; the worker sends
`pc/cancel-picking` to the tab's other frames (the same as after a pick). The
frame where picking ended gives focus back to the element that had it before,
so the bar's Close can return it there too. The no-video sentence is chosen in the top frame:
too small, then "turn on Work on all sites" (only when a cross-site frame of at
least 200x112 exists and all-sites is off), then no video. A failed toolbar, shortcut or
context-menu activation shows a `!` badge and the reason as the action title
for that tab, cleared on the next success or page load. The worker checks
Chrome’s per-tab badge on the first observed load after restart. Later loads use
in-memory state. A late badge read cannot clear a newer failure on the same tab.
`tabs.onUpdated` stays registered at top level.

The action has no default popup. Clicking the icon grants temporary tab
access and calls the same activation handler as the shortcut. Chrome’s
**Options** command opens `popup/popup.html` as a top-level extension tab.
It cannot request activation of a web tab. Only that extension URL in frame
zero may send `pc/power-changed`. The worker rechecks Chrome’s permissions.

`picker.js` is idempotent: a second injection finds the first instance through
a symbol on `globalThis` and just re-activates. It does not stay behind
(check 10): once its frame shows no bar, pills or notice, and none is on its
way, it removes its `runtime.onMessage` listener and clears the symbol. A frame
that counted no video lets go at once, so the worker injects `picker.js` into
the top frame again before it sends the no-video notice. The activation counts
as done only when a picker there answers the notice; if that injection is
refused and no picker answers, nothing was shown, so it reports the failure
with the toolbar badge and tooltip. The next invocation
injects a fresh instance.

### Bar ready

```
controller (content):
  facts   = readVideoFacts(video)
  drm     = detectDrm(video)                 -> stop('drm')
  blocked = isBlockedHost(location.hostname) or isBlockedUrl(currentSrc | source url) -> stop('blocked-host')
            (media URLs are checked again after every detection and at Save)
  cands   = findSources(video) (+ pc/registry-get when all-sites is on)
  best    = cands[0]; if it is an http(s) currentSrc with no known kind (no extension, no registry
            entry): one HEAD from the page (a GET with Range: bytes=0-0 if HEAD is refused) for its
            Content-Type; hls or mp4 makes it a fast-copy source. One answer per URL per frame; a probe
            cut off by a new detection or by closing the bar is asked again next time.
            a blob: currentSrc that can be fetched is a file the page made itself: it is the source.
            a DASH manifest among the requests: engine.findDash reads it as HLS (src/detect/dash.ts).
            if hls: probe = probeHls(url) (text fetch, small)
            probe.protected -> stop('drm'); probe.heights -> quality menu; probe.segments -> marks
  source  = the file or playlist to copy, or null
  bar     = createClipBar(model, callbacks)   (no source -> a notice before Save, with Try again)
```

**Which file is this video.** A source the player names itself (`currentSrc`,
`<source>`, a `blob:` that can be read) is taken as it is. One that is only
found among the page's requests must prove itself (`chooseHls`, `fits` in
`src/detect/sources.ts`), because names and order mislead:

- it is as live as the player and as long, within 1 s;
- it is not a rendition or variant another playlist lists: the master stands
  for it;
- when several playlists still fit, the one whose variants or segments the page
  asked for last (Resource Timing) wins. With no such request none is taken.
  Two playlists that list the same last piece are the same video;
- an encrypted playlist that could be this video's is a DRM stop;
- two MP4 requests of a `blob:` player are neither of them its file. Requests a
  media element made itself do not count, nor does what another video on the
  page plays.

A playlist or file the page cannot read is measured by the engine instead: the
request carries `length`, and a file of another length is `otherLength`. A
refused address is never tried again under another query, and **Try again**
looks for the source afresh.

### Save, fast copy

```
controller: sendMessage('pc/inject-engine')  (first time in this frame)
  -> sw: executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content/engine.js'] })
controller: globalThis.__momentsnipEngine.clip(req, { onProgress, signal })
  -> Blob (video/mp4) -> save.ts: cancelable <a download> click on a blob: URL -> toast
     (when nothing came of the click, the bar says "The browser didn't start the download")
on ClipError('cors'):
  all-sites on  -> port 'pc/ext-clip' -> sw -> offscreen engine -> blob URL -> chrome.downloads
  all-sites off -> notice + [Open settings]
on ClipError('no-range'): notice + [Download whole file and trim] / close
   (whatever the file's size, one no bigger than a single 512 KiB read included: the server
    ignored the range. The engine cancels that answer unread and keeps none of it, but the
    network may already have delivered part or all of a small file to Chrome)
on ClipError('drm' | 'blocked'): stop; 'refused' (401/403/404/410): notice + [Try again]; 'stale': reload the page
on ClipError('blocked', ENGINE_MSG.localAddress): notice "comes from your own computer or network"
on ClipError('too-large', ENGINE_MSG.wholeFileTooLarge): notice "too large to download whole"
on ClipError('unknown', ENGINE_MSG.liveMoved): notice "the live stream moved on" + [Try again]
on ClipError('unknown', ENGINE_MSG.qualityUnchecked): notice "couldn't check this quality" + [Try again]
on ClipError('unsupported', ENGINE_MSG.noSound): notice "can't find this video's sound"
on ClipError('unsupported', ENGINE_MSG.otherLength): notice "can't tell which file on this page is this video"
on ClipError('unsupported', ENGINE_MSG.mixedParts): notice "an ad was stitched in here"
on any other ClipError('unsupported'): notice "this video's format can't be copied"
```

**When Save does nothing or asks first.** A press within a second of the page
changing the player's video is ignored: it was meant for the video before. When
another video now lies over the chosen one, Save asks first (**Save this one
anyway**). When the video changes while nothing is being saved, the range
resets and the bar says so. Save then asks first too, until a section of the new
video has been chosen. A player that had nothing loaded when the bar opened is
not a change. A copy that has started finishes the video that was
chosen, under its own title; a live one stops instead.

**Messages that cross contexts.** Engine, offscreen document and worker never
translate an error. Some cases need their own sentence, so the engine throws a
fixed `ClipError.message` from `ENGINE_MSG` (contracts) that every hop passes
on unchanged and only the controller turns into words: `localAddress` (a
playlist, segment or redirect on a local address, refused in the extension
context) and `wholeFileTooLarge` ("Download the whole file" chosen, and the
whole file is over the limit, by Content-Length or by the bytes counted; a
shorter range cannot help) and `liveMoved` (a live window moved on past the
section, below). `qualityUnchecked` never leaves the controller: a live quality
whose playlist listed no segment at Save, with no read of that quality to fall
back on. `noSound` (the player was heard, but no file found holds its sound),
`otherLength` (above) and `mixedParts` (the section runs into a part of the
stream with another setup) are kinds of `unsupported`. Any other `blocked` is
the blocked-site stop, any other `too-large` asks for a shorter range.

Save takes the range and the quality as they are at the click, before any
await. A live HLS source then re-reads its playlist right before each fast
copy, so the range maps to the current window. The controller keeps one read
at a time (`liveRead`: offset, playlist end, anchor and the height it was read
with) and checks the range against it before anything rounds it: a range that
starts before the playlist's first segment or ends after its last, by more than
1 ms of float error (`LIVE_SLACK`), stops with `liveMoved`. The player's
seekable window can reach further back than its playlist does, so the window
alone does not show what can be copied. If the player's seekable end moves while
that read is in flight, the controller reads once more. It does not retry a
second time: if the edge moves again during that read, the newer edge is used,
and the clip can shift by as far as the edge moved during that read (a live
limit in REQUIREMENTS §11). The request carries an `anchor`: the media
sequence number of the segment after the last one listed, and the playlist
time it starts at. Variants of one stream may number their segments
differently, so that read uses the request's height limit. Detection reads
with no limit (the tallest variant); when the re-read at Save fails and a
height is chosen, or there is no read at all, the save stops with that read's
error (a network error stays one), and when it lists no segment, with
`qualityUnchecked`, rather than send the detection anchor or cut player time. The engine
reads the playlist again itself, and the window may slide in between. So the
engine finds the anchor segment in its own first read of the playlist it
copies (for a master, the variant `pickVariant` picks). It adds the track's
first timestamp and moves the range by the difference. Two cases stop with
`liveMoved` instead of a clip: that read lists neither the anchor segment nor
the boundary after its last one (its start would only be an estimate), or the
moved range starts before the first listed segment (part of the section has
left the window; the engine never saves less than was chosen). The bar follows
the window as it moves, so the range it then shows can be saved again. When
the copy did not read that playlist at all, because its video comes from
another one (an `EXT-X-MEDIA` video rendition), the range cannot be lined up
and the engine stops with `unsupported`. The remaining limit, a player that lags behind the
playlist, is in REQUIREMENTS §11. Detection and Save check the DRM state again.

**Engine fetch rules.** Check playlists, variants, segments and MP4 ranges
against the excluded sites before fetching and check the response URL before
reading it. The privileged offscreen fetch omits credentials and sets
`redirect: 'error'` for every request, including probes. Even a redirect to a
permitted CDN stops the copy. A normal page fetch can follow redirects under
the page's own access rules. Reject a local address in the privileged path
unless the requesting page is itself local. Everywhere, an address a playlist or
manifest names must be `http`, `https`, `blob` or `data`, so only a file on the
computer can name another. In the privileged path `https` media may also not lead
to `http` parts. URL checks do not verify which address a public name resolves to. A playlist may be
8 MB, a DASH manifest and the first look at a playlist 2 MB, a set-up file (`EXT-X-MAP`) 1 MB, and one section may use 32 of
those. HTTP 401, 403, 404 and 410 become
`refused`. Server errors and dropped connections become `network`.

Allow 15 seconds for headers. Start a fresh 15-second deadline for each
pending body read. Nonempty bytes end that wait. Do not count time spent
processing data or waiting for the consumer to request more. On a stall,
cancel the reader and offer a retry. User cancellation stays separate.
A failure
on an origin that already answered readably in this run is `network`, unless
the same URL never answered readably and fails on every try while the server
still answers a no-cors HEAD: then it is `cors`.

**Range reads.** One request asks for at most 512 KiB (`MAX_RANGE_BYTES`) and
ends at a multiple of it (`capRange`), so an aborted read cannot pull megabytes
past the section (R1). A progressive MP4 is read on demand: a read starts one
64 KiB step early, on a multiple of 64 KiB, and ends at the end of its 512 KiB
block (`onDemandRange`), and nothing is fetched for reads that have not
happened. The bytes fetched are therefore the blocks that hold bytes the demuxer
reads, not as many as timing allows. Mediabunny's `UrlSource` reads
ahead on its own (its network profile grows a sequential reader's target to the
next power of two of its region, until the input is closed) and has no option
to turn that off, so `readOnDemand` replaces the profile on its internal read
orchestrator. It is the engine's one use of a Mediabunny internal: the version
is pinned exactly, an engine test fails if the internal moves, and if it is
missing the engine keeps the library's read-ahead rather than failing a save.
Two limits remain. Mediabunny's packet reader reads up to about a second of
media (at least 8 packets a track) past the cut, so a cut can also fetch the
blocks that hold that second; when the second spans more than one block (above
about 4 Mbit/s), how many of them arrive before the source is closed depends on
timing. And a read that fills a gap in front of bytes already held can be
stopped before its block end, which can waste under one block. HLS keeps
Mediabunny's read-ahead; its segment requests are capped to the same blocks.
The copy itself reads six frames past the first frame at or after the cut, to
place reordered frames, and waits for them, so a cut ending within six frames of
the mark reads part or all of the next segment. The packet reader's read-ahead
counts from there; when it reaches into the next segment, that segment is
requested too, and how much of it arrives before the source closes depends on
timing (at normal frame rates, with the cut ending about two seconds before the
mark, nothing). At low frame rates the 8-packet minimum is the longer reach: on a
2 fps stream the copy reaches three seconds past the cut and the read-ahead up to
four and a half more, so with 6 s segments any cut may read part of the next
segment. Engine tests pin both on a 2 fps rendition: six frames before a mark the
next segment is read, and never the one after it; seven frames before, the next
segment may or may not arrive. Mediabunny has no option that bounds either read:
bounding them would need a hook on a second Mediabunny internal.
Each ranged source uses a 2 MiB read cache. When the user approves downloading
the whole file, the cache retains the bytes needed to seek backwards on a
server without Range support. The fetch wrapper still enforces the byte limit.

**Output file.** A plain MP4 with the index (moov) at the end
(`fastStart: false`), streamed through a TransformStream into Response.blob().
Writes wait for the consumer and are split into pieces of at most 1 MiB.
A backward header patch finishes the stream and replaces the target bytes
using Blob slices. Finalization checks the streamed length. Cancellation
or a storage error aborts the writer. The output limit remains 1.5 GiB.
Chrome chooses memory or temporary disk for the Blob. The write size
does not cap total memory, including demuxer reads and whole-file input.
The source's metadata tags (title, cover art) are
not copied.

**Frame-exact cut.** A clip starts on the frame that was chosen. When that frame
is at most 0.1 s after its keyframe (`EXACT_LEAD`) the packets are copied. When
it is further, the picture is encoded again as H.264 with WebCodecs, so nothing
from before the start is in the file; the sound is copied. The picture is copied
from the keyframe instead, with an edit list that hides the frames before the
start, when Chrome has no WebCodecs there (http pages), for HDR or more than
8 bits, for pixels that are not square, for a section over 120 s
(`MAX_ENCODE_SECONDS`) and over `MAX_ENCODE_PIXELS`. The result then carries
`lead`, and the saved toast says how many seconds stay hidden. VP8 and Vorbis
are always encoded again, because few players open them in an MP4. At the end, B-frames need a
reference frame that is shown after the end, so that frame stays in the file.
After the conversion the engine reads the moov back and cuts every track's edit
list at the clip length (`src/engine/mp4-end.ts`), adding an edit list to a
track that has none. A player then shows exactly the frames in [start, end).
Limits: a player that ignores edit lists shows the frames it hides;
Mediabunny's own duration counts packets, not the edit, so it reads up to two
frames longer. Mediabunny looks 6 packets ahead for B-frames before the end, so
a stream with a deeper reorder than that could lose a last frame.
Times are the player's. Mediabunny counts from the first frame, but a DASH
player, and an HLS player of MP4 parts, show the media's own clock, on which
the first frame can come a little after 0 when frames are stored out of order
(`clockShift` corrects both). For HLS this is done only when that offset is
under 0.5 s and the playlist was read from its beginning. Players of TS parts
differ (hls.js 1.6 puts the first frame one frame after 0, 1.7 two), and the
file does not tell which, so those times are used as they are.

A live list and the player are lined up at their newest end. The same is done
when the window does not move and the player gives it a length: hls.js puts the
moment decoding starts at 0, not the first frame, which comes 2 or 3 frames
later. After an `EXT-X-DISCONTINUITY` hls.js goes on from the measured length
of the parts it has loaded, which the list does not tell and which changes with
what was loaded. A section past such a join can start a few frames off, so the
bar says that before it saves (`noticeJoined`).

**Offscreen document** (extension-context copy). Created on the first job,
reason `BLOBS`. Create and close run one after another through one promise
chain. It closes only when no job runs and no download still reads one of its
blob URLs; pending `{downloadId: blobUrl}` pairs live in
`chrome.storage.session` (`pc.extclip.pending`) so a restarted worker can still
revoke the blob and close it. `downloads.onChanged` is registered at the top
level. The port reports `done` only on `complete`, with the file name Chrome
actually used; `interrupted` reports an error. While it waits for the download
the worker calls `downloads.search` and posts `progress` 1 every 20 s
(`HEARTBEAT_MS`), so Chrome does not stop the idle worker and drop the port;
the bar treats that as no change. A save needs the entire optional grant
(origins and downloads). The worker tracks the job before the
grant check so revocation can also interrupt a pending start. On access
loss it releases the session records, timers and offscreen resources.
A download already handed to Chrome may still finish. The notice asks
the user to check Downloads before trying again. Cancel from the user while the file is being
saved cancels the download (`downloads.cancel`, or as soon as its id is known),
so a cancelled clip is not saved. A port that only closes (tab closed or
navigated) lets a started save finish. The document accepts messages
only from the worker (`sender.url` is `sw.js`, no tab) and revokes only its own
blob URLs. It runs the engine from `content/engine.js` with a fetch that omits
credentials and refuses local addresses unless the page was local
(`ExtEngineRunOptions`). Errors from that bundle match by name and code
(`toClipError` in contracts); an abort is `cancelled`, and a missing engine
global is `unknown`.

### "Work on all sites"

```
Options switch -> request all URLs and downloads together on click
  -> permission event synchronizes registration even if Options closes
  -> pc/power-changed reconciles the switch with the actual grant
  -> register pc-boot (content/boot.js, permitted frames, document_start)
        New navigations receive boot.js. Reload existing pages for hover controls.
        With webRequest optional, a fresh grant registered the listener without
        delivering media events until Chrome restarted (Chrome for Testing 151).
        webRequest is now required, so the listener exists before the grant; that
        this removes the restart is not yet checked by hand. The hover pill alone
        proves no discovery.
        Check the session mirror in a fresh profile and after a browser restart.
        The pre-granted e2e-power build cannot exercise this transition.
        Settings never stores a previous tab ID or targets one for injection.
        webRequest.onHeadersReceived, three listeners:
          frames:         <all_urls>, types main_frame/sub_frame, no headers -> clear that frame, or the
                          tab for a main_frame in frame 0 (a prerendered page loads as a main_frame
                          under its own frame id and clears only that frame)
          script fetches: *://*/*.{m3u8,m3u,mp4,m4v,mov}* (either case), types xmlhttprequest/other,
                          responseHeaders -> check the exact URL in the requesting document's
                          Resource Timing entries after 180 ms, and again 0.7 s and 2.9 s later when
                          the entry isn't there yet -> registry only if confirmed
          element media:  <all_urls>, type media only, responseHeaders -> registry by Content-Type
                          (an extension-less MP4 or playlist the <video> element loads itself)
        Excluded redirect hops visible to these filters mark a request ID in worker memory only.
        Stop discovery at 4096 marks until revocation or worker restart. A script redirect from
        an extension-less URL can hide the first hop. Resource Timing names the initial address,
        so a destination alone is insufficient. Require a matching load finishing at or after the
        headers (500 ms tolerance: a busy Chrome stamps them late). Concurrent direct loads of that same URL are indistinguishable.
        Missing or late entries, missing document IDs and inaccessible documents skip script discovery.
        Recheck the grant before noting an address. Three looks at most: no polling beyond them, no response body
        reads or extra request listeners.
        registry: at most 100 tabs and 16 frames a tab (least recently active dropped), 20 entries a frame
                  (over that, the oldest non-playlist entry of a document other than the one just
                  recorded goes first, then the oldest non-playlist entry, then the oldest entry of
                  another document); an entry is url, kind, content type, the requesting document's
                  documentId (when Chrome gives one) and, for a file the player itself loaded, its size in bytes
                  (a save by address is only taken for the same file when the size is the same);
                  a URL the frame already has, with the same content type and document, changes nothing
                  (no reorder, no storage write), so alternating video/audio playlist refreshes cost
                  nothing; the same URL from another document (a reload) replaces the entry; an .mp4
                  under the folder of a playlist the same document has is one of its fMP4
                  segments and is ignored (not when that folder is the host root: there every
                  MP4 on the host would match); the chrome.storage.session mirror (pc.registry) is ordered
                  arrays, least recently active first, so a restarted worker keeps tab and frame order;
                  a failed write removes the mirror, so a restarted worker starts empty, not stale
        pc/registry-get: the sender's tab, frame and sender.documentId; only entries of that document,
                  and entries without a documentId, are returned. The old document lives until the new
                  one commits, and a keepalive fetch outlives it: such a response arrives after the
                  frame load cleared the frame and is stored under the same tab and frame id, but the
                  new document is never offered it. A page restored from the back/forward cache makes
                  no frame request, so the page it left stays stored, and is not offered either.
                  The candidates carry no documentId.
                  Known limits: a main_frame response that commits no document (a download, a 204)
                  still clears the tab while its page stays; what a page requested while prerendered
                  is filed under the prerender's frame id and is not found after it is shown.
```

When a frame has a DASH manifest, a request alone cannot distinguish a
complete MP4 from a segment with an MP4 or M4V suffix. In that case the
candidate is kept for blocked-host checks only, and the manifest says how the
segments join: it is answered with HLS playlists that list the same segments,
so the probe and the engine read it as any other HLS, behind the same checks.
One with `ContentProtection` is never copied. A live manifest, one in WebM
and one with more than one period are not copied either.

A player fed parts that no list or manifest names is not copied. An MP4 linked directly by the video element
is copied as before.

A video file on this computer (`file:`) is not copied: the page can't read it, and
Momentsnip says that it can't clip one.

An extension-less playlist fetched by a script player (hls.js and the like on a
`blob:` source) matches neither media listener, so that video has no file to
copy.

The optional content script keeps right-click targeting available. It reads
`barView` from local extension storage and listens for changes. The saved
fields describe width, expansion, Quiet mode, hover visibility, corner and
an optional list of manually entered domains. Beside it, `clipped` is `true`
once a first clip was saved, so the bar stops opening with its first steps; it
says nothing about which clip or where. No visited address is added
to this list. The player hostname and available ancestor origins are
matched in the frame against whole labels. Site exceptions suppress hover and
passive media discovery for the matching page or player. Quiet mode and hover
off pause both across sites. A storage read failure leaves discovery off.
The worker invalidates pending media checks and clears the session registry
on a discovery policy change. Layout-only changes keep the current registry.
These switches leave Chrome’s grants intact until Work on all sites is disabled.

When allowed, one passive pointerover listener waits for a mouse or pen.
A 300 ms pointer rest on an eligible player triggers a permission check. The visible
area comes from the browser’s intersection with the viewport and scroll
containers. One intersection observer and one resize observer exist only
for a candidate that has passed the rest delay. A change of source,
movement, page hide, a new activation or a disabled preference clears
the pending or visible control. The button checks the source and player
bounds once more on click. The picker also checks the source and bounds
before opening a numbered selection. `trackRect` watches scroll inside
the player’s shadow root and re-arms the position observer after settling.
There is no continuous hover animation loop.

While `picker.js` has anything open in a frame (a bar, the picker's pills, a
notice, or one on its way), its `Symbol.for('momentsnip.picker')` guard is set
and `boot.js` shows no hover pill in that frame (`onOver` in
`src/content/boot.ts`). Removing a picker pill exposes the video under it, and
without the guard the hover pill would come back over the video the bar was
just opened on, or stay behind after Esc. The cost: on a page with several
videos, the others get no hover pill until the bar closes; right-click → "Clip
a section" still moves the bar to them. A narrower guard (no pill only on the
video that owns the bar) is the follow-up.

## Module ownership (one owner per file while building)

| Area | Files | Notes |
|---|---|---|
| contracts + build | `src/shared/contracts.ts`, `scripts/build.mjs`, `scripts/build-config.mjs` (targets, blocked-host list, defines, entries, static files and size budgets; a unit test checks every emitted .js/.html has a budget row), `manifest.base.json`, configs | integration owner only |
| shared helpers | `src/shared/time.ts` (format timecodes, range rules), `src/shared/settings.ts` (`readSettings`, the one checked settings reader), `src/shared/i18n.ts` (`t(key, subs?)` over `chrome.i18n`, the key itself when there is none; unit tests mock it with the English catalog in `tests/unit/setup-i18n.ts`, the demo gets a `chrome.i18n` shim from `scripts/demo-i18n.ts`), `static/_locales/en/messages.json` | pure, unit tested |
| UI | `src/ui/bar.ts` (`createClipBar`), `src/ui/timeline.ts`, `src/ui/scrub.ts`, `src/ui/styles.ts`, `src/ui/pill.ts` | closed shadow root; no `chrome.*` (so the demo page can mount it) |
| detection | `src/detect/sources.ts`, `src/detect/hls-probe.ts`, `src/detect/dash.ts` (bundled with the engine), `src/detect/drm.ts`, `src/detect/video-facts.ts` | no `chrome.*` except via injected deps |
| engine | `src/engine/clip.ts`, `src/engine/hls-parts.ts`, `src/engine/mp4-end.ts`, `src/engine/engine-content.ts`, `src/offscreen/offscreen.ts`, `src/offscreen/offscreen.html` | Mediabunny only in `content/engine.js`, without the parts `scripts/lean-media.mjs` leaves out |
| content | `src/content/picker.ts`, `src/content/videos.ts`, `src/content/controller.ts`, `src/content/save.ts`, `src/content/boot.ts` | the state machine |
| background | `src/background/sw.ts`, `src/background/registry.ts`, `src/background/power.ts`, `src/background/ext-clip.ts` | |
| settings | `src/popup/popup.html`, `popup.css`, `popup.ts`, `src/shared/site.ts` (`SITE_LINKS`) | the Tiltup group only in builds with the hand-off |
| tooling | `scripts/size-budget.mjs`, `scripts/validate-package.mjs` (with `scripts/package-rules.mjs`: `validateBundles` runs the whole bundle scan and is unit tested on a fake dist; network calls only in the media bundles, documentation origins only in `content/engine.js`, no Mediabunny in `offscreen.js`, the website's origin only in `popup/popup.js`, no other hard-coded remote origins, store build carries every blocked host, no code reads a message the build left out; `noticeProblems`: the notice names exactly the bundles with Mediabunny; `storeTextProblems`: no Tiltup or loopback address in store messages and pages), `scripts/make-icons.mjs` (PNG icons; the 128 px one is 96 × 96 artwork on a clear 128 × 128 canvas), `scripts/demo-server.mjs`, `demo/`, `static/icons/`, `static/THIRD-PARTY-NOTICES.txt` | |
| tests | `tests/unit/*.test.ts` (owner of the module), `tests/fixtures/**`, `tests/e2e/**`, `playwright.config.ts` | |

## Rules for every module

- Import types from `src/shared/contracts.ts`; do not redefine them.
- No timers that outlive the gesture, no polling, no `MutationObserver` on the
  whole document. `requestAnimationFrame` loops stop when nothing moves.
- Everything added to a page lives under one host element with a closed shadow
  root and is removed on close. No globals except the two documented symbols.
- Never touch the page's own JS world; never read cookies or storage of the page.
- User-facing text goes through `t()`. Sentences follow REQUIREMENTS §6.
- Errors are `ClipError` with a code from the contract; unknown errors are
  wrapped as `'unknown'` at the module boundary.

## Testing layers

1. **Unit (vitest):** time math, range rules, scrub engine, source scoring, HLS
   probe parser, DRM detector, registry, file names, messages.
2. **Engine (node):** `clip.ts` against ffmpeg-generated fixtures over the
   fixture server. Every shown frame is looked up in the source with the
   benchmark's checker (`bench/lib.mjs` `frameCheck`): the frame count, the
   first and last wanted frame and no gaps must be exact. The request log
   checks R1.
3. **E2E (Playwright, Chromium with the unpacked extension):** `dist/e2e` for
   the default flow, `dist/e2e-power` for all-sites. Fixture pages cover: one
   HLS video, one MP4, two videos, cross-origin media with and without CORS, a
   fake-DRM video, a blocked host, a tiny video, an iframe player, a live HLS,
   a video in the page plus one in a frame, and an MP4 served as `video/mp4`
   from a URL with no extension.
4. **Budgets and package:** `npm run size`, `npm run validate`. `npm run check`
   runs typecheck, unit, engine, store build, size and validate; `check:full`
   adds e2e.
5. **Manual/visual:** the demo page (`npm run demo`) mounts the real UI over a
   test video with no extension APIs.
