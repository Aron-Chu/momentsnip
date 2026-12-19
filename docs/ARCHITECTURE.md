# Momentsnip — architecture

Read [`REQUIREMENTS.md`](./REQUIREMENTS.md) first. The shared types and message
protocol are in [`../src/shared/contracts.ts`](../src/shared/contracts.ts); that
file is the seam between modules.

## Shape

Chrome MV3, TypeScript, esbuild, no UI framework. One runtime dependency
(Mediabunny, loaded only on the first Save). Store and browser-test builds
run Terser after esbuild on the worker, boot and picker bundles. Property
names are preserved. Development builds keep source maps. Six bundles:

| Bundle | Entry | Runs in | Loaded when | Budget (gzip) |
|---|---|---|---|---|
| `sw.js` | `src/background/sw.ts` | service worker (ESM) | on events only | 7 KB |
| `content/picker.js` | `src/content/picker.ts` | isolated world of the frame | user invokes Momentsnip | 31.5 KB |
| `content/engine.js` | `src/engine/engine-content.ts` | same isolated world | first Save in that frame | 150 KB |
| `content/boot.js` | `src/content/boot.ts` | isolated world, every frame | only with "Work on all sites" | 3 KB |
| `offscreen/offscreen.js` | `src/offscreen/offscreen.ts` | offscreen document, after `content/engine.js` | only for extension-context copy | 1 KB with its HTML |
| `popup/popup.js` | `src/popup/popup.ts` | Chrome Options tab | settings opened | 4.5 KB with CSS and HTML |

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

Nothing is listed under `content_scripts` in the manifest and nothing is
web-accessible. `boot.js` is registered at runtime with
`chrome.scripting.registerContentScripts` when the user grants all-site access,
and unregistered when they revoke it.

## Permissions

Required: `activeTab`, `scripting`, `storage`, `contextMenus`, `offscreen` (none
of these shows an install warning). Optional, requested together by the settings page’s
"Work on all sites" switch: host `<all_urls>`, `webRequest`, `downloads`. That
one request shows Chrome's "Read and change all your data on all websites" and
"Manage your downloads" (`webRequest` adds no line), so the settings page’s help names
both; turning the switch off removes all three.

The manifest's `homepage_url` is `https://momentsnip.com/`. The settings page’s Help,
Privacy and Report a problem links are plain `target="_blank"` anchors (no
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
```

One activation never opens more than one bar. A frame that already has a bar
answers `open: true`; the worker then only focuses that bar, in any frame, and
shows no pills. A `srcUrl` for another video moves the bar unless a save or
recording is running. Pills are numbered across the tab: each frame gets the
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
for that tab, cleared on the next success or page load. The
flagged tab ids live in `chrome.storage.session` (`pc.flagged`) and
`tabs.onUpdated` is registered at the top level, so a restarted worker still
clears the badge when the page loads again.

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
            if hls: probe = probeHls(url) (text fetch, small)
            probe.protected -> stop('drm'); probe.heights -> quality menu; probe.segments -> marks
  mode    = best is hls|mp4 ? 'fast' : 'record'
  bar     = createClipBar(model, callbacks)
```

### Save, fast copy

```
controller: sendMessage('pc/inject-engine')  (first time in this frame)
  -> sw: executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content/engine.js'] })
controller: globalThis.__momentsnipEngine.clip(req, { onProgress, signal })
  -> Blob (video/mp4) -> save.ts: cancelable <a download> click on a blob: URL -> toast
     (a page that cancels the click gets "This page stopped the download")
on ClipError('cors'):
  all-sites on  -> port 'pc/ext-clip' -> sw -> offscreen engine -> blob URL -> chrome.downloads
  all-sites off -> notice; [Record it instead] only when the element can be captured
on ClipError('no-range'): notice + [Download whole file and trim] / close
   (whatever the file's size, one no bigger than a single 512 KiB read included: the server
    ignored the range. The engine cancels that answer unread and keeps none of it, but the
    network may already have delivered part or all of a small file to Chrome)
on ClipError('drm' | 'blocked'): stop; 'refused' (401/403/404/410): no retry; 'stale': reload the page
on ClipError('blocked', ENGINE_MSG.localAddress): notice "comes from your own computer or network"
on ClipError('too-large', ENGINE_MSG.wholeFileTooLarge): notice "too large to download whole"
on ClipError('unknown', ENGINE_MSG.liveMoved): notice "the live stream moved on" + [Try again]
on ClipError('unknown', ENGINE_MSG.qualityUnchecked): notice "couldn't check this quality" + [Try again]
```

**Messages that cross contexts.** Engine, offscreen document and worker never
translate an error. Three cases need their own sentence, so the engine throws a
fixed `ClipError.message` from `ENGINE_MSG` (contracts) that every hop passes
on unchanged and only the controller turns into words: `localAddress` (a
playlist, segment or redirect on a local address, refused in the extension
context) and `wholeFileTooLarge` ("Download the whole file" chosen, and the
whole file is over the limit, by Content-Length or by the bytes counted; a
shorter range cannot help) and `liveMoved` (a live window moved on past the
section, below). `qualityUnchecked` never leaves the controller: a live quality
whose playlist listed no segment at Save, with no read of that quality to fall
back on. Any other `blocked` is the blocked-site stop, any other
`too-large` asks for a shorter range.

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
and the engine stops with `unsupported`, which offers a recording. The remaining limit, a player that lags behind the
playlist, is in REQUIREMENTS §11. Detection and Save check the DRM state again.

**Engine fetch rules.** Check playlists, variants, segments and MP4 ranges
against the excluded sites before fetching and check the response URL before
reading it. The privileged offscreen fetch omits credentials and sets
`redirect: 'error'` for every request, including probes. Even a redirect to a
permitted CDN stops the copy. A normal page fetch can follow redirects under
the page's own access rules. Reject a local address in the privileged path
unless the requesting page is itself local. URL checks do not verify which
address a public name resolves to. HTTP 401, 403, 404 and 410 become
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

**Frame-exact cut.** The copy starts at the keyframe before the start; the
edit list hides the frames before the start. At the end, B-frames need a
reference frame that is shown after the end, so that frame stays in the file.
After the conversion the engine reads the moov back and cuts every track's edit
list at the clip length (`src/engine/mp4-end.ts`), adding an edit list to a
track that has none. A player then shows exactly the frames in [start, end).
Limits: a player that ignores edit lists shows the extra frames at both ends;
Mediabunny's own duration counts packets, not the edit, so it reads up to two
frames longer. Mediabunny looks 6 packets ahead for B-frames before the end, so
a stream with a deeper reorder than that could lose a last frame.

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
(origins, webRequest and downloads). The worker tracks the job before the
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

### Save, recording

```
recorder.record(video, range): remember time/paused/volume/rate -> seek start ->
  captureStream() + MediaRecorder -> play to end -> stop -> restore player -> Blob (WebM for blob sources, otherwise MP4 preferred)
bitrate (pickBitrate): video = clamp(round(videoWidth * videoHeight * fps * 0.08), 2.5 Mbit/s, 8 Mbit/s),
  fps from the track settings (24..60, else 30); audio 128 kbit/s. The bitrate is set once from the
  starting rendition, so the floor equals Chrome's earlier 2.5 Mbit/s default: a switch-up is never
  encoded worse than before.
interrupted (visibilitychange hidden, emptied/src change, seeking by the user) -> ClipError('interrupted')
```

For a blob source the recording path selects WebM (VP9 or VP8) even if
Chrome advertises MP4. On the DASH-IF Big Buck Bunny demo a 270p to 2160p
switch produced undecodable H.264 frames in a fragmented MP4. A WebM can
lack duration metadata or a seek index. Fast copy still produces MP4.

For real-time recording above 1920 × 1080 pixels in total, the bar suggests
1080p in the player. A video resize updates that hint without changing quality.
For blob playback, remember the last high-resolution frame observed during
recording. At the selected end, pause and wait for the remainder of 850 ms
since that frame, even if the player just switched to a smaller rendition.
Cancel, a hidden tab or a source change can interrupt this wait. MediaRecorder
has no flush acknowledgement, so timing and frame pacing remain approximate.

A stop event alone cannot prove the recorder emitted media. On Chrome 120
a muted or zero-volume MSE player can finish with no bytes. Reject the
empty result, restore the player and suggest a retry with sound enabled.
On Chromium 151 the same muted player recorded audible audio.

### "Work on all sites"

```
Options switch -> request all URLs, webRequest and downloads together on click
  -> permission event synchronizes registration even if Options closes
  -> pc/power-changed reconciles the switch with the actual grant
  -> register pc-boot (content/boot.js, all URLs, all frames, document_idle)
        New navigations receive boot.js. Reload existing pages for hover controls.
        Settings never stores a previous tab ID or targets one for injection.
        webRequest.onHeadersReceived, three listeners:
          frames:         <all_urls>, types main_frame/sub_frame, no headers -> clear that frame, or the
                          tab for a main_frame in frame 0 (a prerendered page loads as a main_frame
                          under its own frame id and clears only that frame)
          script fetches: *://*/*.{m3u8,m3u,mp4,m4v,mov}* (either case), types xmlhttprequest/other,
                          responseHeaders -> check the exact URL in the requesting document's
                          Resource Timing entries once after 180 ms -> registry only if confirmed
          element media:  <all_urls>, type media only, responseHeaders -> registry by Content-Type
                          (an extension-less MP4 or playlist the <video> element loads itself)
        Excluded redirect hops visible to these filters mark a request ID in worker memory only.
        Stop discovery at 4096 marks until revocation or worker restart. A script redirect from
        an extension-less URL can hide the first hop. Resource Timing names the initial address,
        so a destination alone is insufficient. Require a matching load finishing at or after the
        headers (10 ms clock tolerance). Concurrent direct loads of that same URL are indistinguishable.
        Missing or late entries, missing document IDs and inaccessible documents skip script discovery.
        Recheck the grant before recording. No polling, response body reads or extra request listeners.
        registry: at most 100 tabs and 16 frames a tab (least recently active dropped), 20 entries a frame
                  (over that, the oldest non-playlist entry of a document other than the one just
                  recorded goes first, then the oldest non-playlist entry, then the oldest entry of
                  another document); an entry is url, kind, content type and the requesting document's
                  documentId (when Chrome gives one);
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
complete MP4 from a segment with an MP4 or M4V suffix. In that case keep
the candidate for blocked-host checks and record the selected video. An
MP4 linked directly by the video element can still use fast copy.

An extension-less playlist fetched by a script player (hls.js and the like on a
`blob:` source) matches neither media listener, so that video is recorded, not
copied.

```
boot.js: one passive pointerover listener; when the pointer rests on an eligible <video>, shows the Clip pill;
         a click asks the sw to inject picker.js into that frame and activate on that video.
```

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
| detection | `src/detect/sources.ts`, `src/detect/hls-probe.ts`, `src/detect/drm.ts`, `src/detect/video-facts.ts` | no `chrome.*` except via injected deps |
| engine | `src/engine/clip.ts`, `src/engine/mp4-end.ts`, `src/engine/engine-content.ts`, `src/offscreen/offscreen.ts`, `src/offscreen/offscreen.html` | Mediabunny only in `content/engine.js` |
| recorder | `src/record/recorder.ts` | |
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
