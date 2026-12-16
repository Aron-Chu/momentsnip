/**
 * The real Momentsnip content code on a small fake video site, without extension
 * APIs, for visual checks in a normal tab (npm run demo, then /demo/).
 * ?v=mp4|hls|blob|drm|two|none picks the page; ?handoff=<url> shows the hand-off
 * button after a save; ?host=<name> pretends to be another host (e.g. blocked.localhost).
 */
import { ClipError, type SourceCandidate } from '../src/shared/contracts';
import { clipSection } from '../src/engine/clip';
import { createRecorder } from '../src/record/recorder';
import type { ControllerDeps } from '../src/content/deps';
import { activatePicker, showNoVideoNotice } from '../src/content/picker';
import { saveBlob } from '../src/content/save';

declare global {
  interface Window {
    TinyHls?: { play(video: HTMLVideoElement, url: string): Promise<void> };
  }
}

const q = new URLSearchParams(location.search);
const page = q.get('v') ?? 'mp4';
const media = (name: string): string => new URL(`/media/${name}`, location.href).href;
const HLS_URL = media('hls-fmp4/index.m3u8');
const handoffUrl = q.get('handoff') ?? '';

const stage = document.getElementById('stage')!;
const about = document.getElementById('about')!;

function addVideo(id: string): HTMLVideoElement {
  const v = document.createElement('video');
  v.id = id;
  v.controls = true;
  v.muted = true;
  v.playsInline = true;
  v.width = 640;
  v.height = 360;
  stage.appendChild(v);
  return v;
}

/** Same loader as tests/fixtures/pages/blob-only.html: MSE from extension-less URLs, nothing to copy. */
async function playOpaque(v: HTMLVideoElement): Promise<void> {
  const get = async (name: string): Promise<ArrayBuffer | null> => {
    const res = await fetch('/opaque/' + name);
    return res.ok ? res.arrayBuffer() : null;
  };
  const append = (sb: SourceBuffer, data: ArrayBuffer): Promise<void> =>
    new Promise((ok) => {
      sb.addEventListener('updateend', () => ok(), { once: true });
      sb.appendBuffer(data);
    });
  const codecs = await get('clip-codecs');
  if (!codecs) throw new Error('fixture media missing: run "npm run fixtures"');
  const { mime } = JSON.parse(new TextDecoder().decode(codecs)) as { mime: string };
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((ok) => ms.addEventListener('sourceopen', ok, { once: true }));
  const sb = ms.addSourceBuffer(mime);
  const init = await get('clip-init');
  if (init) await append(sb, init);
  for (let i = 0; ; i++) {
    const seg = await get('clip-' + i);
    if (!seg) break;
    await append(sb, seg);
  }
  ms.endOfStream();
}

function fakeEncrypted(v: HTMLVideoElement): void {
  // Only an event, like the fixture page: no real DRM is involved.
  v.dispatchEvent(new Event('encrypted'));
}

switch (page) {
  case 'hls': {
    about.textContent = 'HLS through a tiny MediaSource player: currentSrc is blob:, the playlist comes from resource timing and the demo registry.';
    const v = addVideo('main');
    void window.TinyHls?.play(v, HLS_URL);
    break;
  }
  case 'blob': {
    about.textContent = 'MediaSource from extension-less URLs: nothing to copy, so Momentsnip records in real time.';
    void playOpaque(addVideo('main')).catch((e: unknown) => (about.textContent = String(e)));
    break;
  }
  case 'drm': {
    about.textContent = 'A normal MP4. The button fires an encrypted event, as a protected player would; Momentsnip must stop.';
    const v = addVideo('main');
    v.src = media('faststart.mp4');
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Start protected playback';
    b.addEventListener('click', () => fakeEncrypted(v));
    stage.appendChild(b);
    break;
  }
  case 'two': {
    about.textContent = 'Two players: the Clip button shows a pill on each.';
    addVideo('first').src = media('faststart.mp4');
    addVideo('second').src = media('short.mp4');
    break;
  }
  case 'none':
    about.textContent = 'No video on this page.';
    break;
  default: {
    about.textContent = 'A progressive MP4 with the index at the start.';
    addVideo('main').src = media('faststart.mp4');
  }
}

const deps: ControllerDeps = {
  getEngine: async () => ({ version: 'demo', clip: (req, opts) => clipSection(req, opts) }),
  // There is no worker here; for the HLS page return what its registry would have seen.
  registry: async (): Promise<SourceCandidate[]> =>
    page === 'hls' ? [{ url: HLS_URL, kind: 'hls', from: 'registry', contentType: 'application/vnd.apple.mpegurl', score: 0 }] : [],
  status: async () => ({ allSites: false, settings: { handoffUrl } }),
  extClip: async () => {
    throw new ClipError('unsupported');
  },
  openHandoff: () => {
    if (handoffUrl) window.open(handoffUrl.replace(/\/+$/, '') + '/editor', '_blank', 'noopener');
  },
  recorder: createRecorder(),
  saveBlob: (blob, filename) => saveBlob(blob, filename),
  pageTitle: () => document.title,
  hostname: () => q.get('host') ?? location.hostname,
};

document.getElementById('clip')!.addEventListener('click', () => {
  const { videos } = activatePicker(document, deps);
  if (videos === 0) void showNoVideoNotice(document, deps);
});
