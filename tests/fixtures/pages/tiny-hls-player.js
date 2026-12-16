// Tiny MSE player for the fMP4 HLS fixtures, so Chromium behaves like an hls.js site:
// the .m3u8 and segments are fetched by script and video.currentSrc is a blob: URL.
// Media playlists, or a master whose first variant it plays (no ABR), no TS. Live (no ENDLIST): duration Infinity, no endOfStream.
// Progress is mirrored on video.dataset.tinyHls: loading | ready | error:<message>; ready comes after the
// first segment. video.dataset.tinyHlsAppended is set once every listed segment is appended.
// play(video, url, { reload: ms }) re-reads a live playlist every `ms` like hls.js does and appends
// segments it has not seen; video.dataset.tinyHlsReloads counts the re-reads that appended something.
(function () {
  const FALLBACK_CODECS = ['avc1.64001e,mp4a.40.2', 'avc1.4d401e,mp4a.40.2', 'avc1.42e01e,mp4a.40.2'];

  function parse(text, base) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let init = null;
    const segments = [];
    for (let i = 0; i < lines.length; i++) {
      const map = /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(lines[i]);
      if (map) init = new URL(map[1], base).href;
      else if (lines[i].startsWith('#EXTINF:') && lines[i + 1]) segments.push(new URL(lines[++i], base).href);
    }
    return { init, segments, live: !lines.includes('#EXT-X-ENDLIST') };
  }

  async function mimeFor(initUrl) {
    try {
      const res = await fetch(new URL('codecs.json', initUrl));
      if (res.ok) {
        const { mime } = await res.json();
        if (MediaSource.isTypeSupported(mime)) return mime;
      }
    } catch (_) { /* fall through to probing */ }
    const codecs = FALLBACK_CODECS.find((c) => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`));
    if (!codecs) throw new Error('no supported codecs');
    return `video/mp4; codecs="${codecs}"`;
  }

  const bytes = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return res.arrayBuffer();
  };
  const append = (sb, data) =>
    new Promise((ok, fail) => {
      sb.addEventListener('updateend', ok, { once: true });
      sb.addEventListener('error', () => fail(new Error('append failed')), { once: true });
      sb.appendBuffer(data);
    });

  async function play(video, playlistUrl, opts = {}) {
    video.dataset.tinyHls = 'loading';
    try {
      let url = new URL(playlistUrl, location.href).href;
      let text = await (await fetch(url)).text();
      // A master: play its first variant, like a player that starts on the first listed rendition.
      const variant = /#EXT-X-STREAM-INF:[^\n]*\n\s*([^#\s][^\n]*)/.exec(text);
      if (variant) {
        url = new URL(variant[1].trim(), url).href;
        text = await (await fetch(url)).text();
      }
      const list = parse(text, url);
      if (!list.init) throw new Error('not an fMP4 playlist');
      const mime = await mimeFor(list.init);
      const ms = new MediaSource();
      video.src = URL.createObjectURL(ms);
      await new Promise((ok) => ms.addEventListener('sourceopen', ok, { once: true }));
      if (list.live) ms.duration = Infinity;
      const sb = ms.addSourceBuffer(mime);
      await append(sb, await bytes(list.init));
      const seen = new Set();
      for (const seg of list.segments) {
        seen.add(seg);
        await append(sb, await bytes(seg));
        // A live window starts mid-timeline; jump to it once it is buffered.
        if (list.live && video.currentTime < sb.buffered.start(0)) video.currentTime = sb.buffered.start(0);
        if (video.dataset.tinyHls === 'loading') video.dataset.tinyHls = 'ready';
      }
      if (!list.live) ms.endOfStream();
      video.dataset.tinyHls = 'ready';
      video.dataset.tinyHlsAppended = 'true';
      if (list.live && opts.reload > 0) {
        let busy = false;
        let reloads = 0;
        const timer = setInterval(async () => {
          if (busy) return;
          busy = true;
          try {
            const next = parse(await (await fetch(url, { cache: 'no-store' })).text(), url);
            const fresh = next.segments.filter((s) => !seen.has(s));
            // A segment counts as seen only once appended, so a failed fetch is retried on the next poll.
            for (const seg of fresh) {
              await append(sb, await bytes(seg));
              seen.add(seg);
            }
            if (fresh.length) video.dataset.tinyHlsReloads = String(++reloads);
            if (!next.live) {
              clearInterval(timer);
              ms.endOfStream();
            }
          } catch (_) {
            /* keep trying, like a real player */
          } finally {
            busy = false;
          }
        }, opts.reload);
      }
    } catch (e) {
      video.dataset.tinyHls = 'error:' + (e && e.message ? e.message : String(e));
      throw e;
    }
  }

  window.TinyHls = { play, parse };
})();
