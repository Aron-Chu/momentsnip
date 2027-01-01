// Tiny MSE player for the DASH fixture, so Chromium behaves like a dash.js or Shaka site: the .mpd and its
// segments are fetched by script and video.currentSrc is a blob: URL. One period, $Number$ templates with a
// SegmentTimeline, the first Representation of each AdaptationSet, no ABR.
// Progress is mirrored on video.dataset.tinyDash: loading | ready | error:<message>; ready means all is appended.
(function () {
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

  function read(set, base) {
    const rep = set.querySelector('Representation');
    const attr = (name) => rep.getAttribute(name) ?? set.getAttribute(name);
    const template = rep.querySelector('SegmentTemplate') ?? set.querySelector('SegmentTemplate');
    const at = (text, number) => new URL(text.replaceAll('$RepresentationID$', attr('id')).replaceAll('$Number$', number), base).href;
    let count = 0;
    for (const s of template.querySelectorAll('S')) count += 1 + Number(s.getAttribute('r') ?? 0);
    const first = Number(template.getAttribute('startNumber') ?? 1);
    return {
      mime: `${attr('mimeType')}; codecs="${attr('codecs')}"`,
      urls: [at(template.getAttribute('initialization')), ...Array.from({ length: count }, (_, i) => at(template.getAttribute('media'), first + i))],
    };
  }

  async function play(video, manifest) {
    video.dataset.tinyDash = 'loading';
    try {
      const url = new URL(manifest, location.href).href;
      const mpd = new DOMParser().parseFromString(await (await fetch(url)).text(), 'application/xml').documentElement;
      const tracks = [...mpd.querySelectorAll('AdaptationSet')].map((set) => read(set, url));
      const ms = new MediaSource();
      video.src = URL.createObjectURL(ms);
      await new Promise((ok) => ms.addEventListener('sourceopen', ok, { once: true }));
      const buffers = tracks.map((t) => ms.addSourceBuffer(t.mime));
      const [, h, m, s] = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(mpd.getAttribute('mediaPresentationDuration'));
      ms.duration = Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
      await Promise.all(tracks.map(async (t, i) => {
        for (const part of t.urls) await append(buffers[i], await bytes(part));
      }));
      ms.endOfStream();
      video.dataset.tinyDash = 'ready';
    } catch (e) {
      video.dataset.tinyDash = 'error:' + e.message;
      throw e;
    }
  }

  window.TinyDash = { play };
})();
