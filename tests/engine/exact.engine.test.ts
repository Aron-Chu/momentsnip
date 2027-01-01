// A clip that starts between key frames, in real Chromium: node has no WebCodecs, so the engine is bundled as
// content/engine.js is and run in a page. ffmpeg decodes the result and the source, and the frames are compared.
import { execFile } from 'node:child_process';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser } from '@playwright/test';
import { build } from 'esbuild';
import { PRIVATE_FIELDS, leanMedia } from '../../scripts/lean-media.mjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENGINE_GLOBAL, type EngineInfo, type EngineRequest, type MomentsnipEngine } from '../../src/shared/contracts';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const OUT = join(HERE, '..', 'fixtures', 'out', 'engine');
const GEN = join(OUT, 'exact');
const FPS = 30;
const START = 7.4;
const END = 12.4;

interface Saved {
  file: string;
  info: EngineInfo;
  progress: number[];
}
let server: { url: string; close(): Promise<void> };
let browser: Browser;

// `npm run check` runs this suite in CI before a browser is installed there.
const installed = await access(chromium.executablePath()).then(() => true, () => false);

beforeAll(async () => {
  if (!installed) return;
  await mkdir(GEN, { recursive: true });
  const { startFixtureServer } = await import(new URL('../fixtures/server.mjs', import.meta.url).href);
  server = await startFixtureServer({ mounts: { '/exact/': GEN } });
  await build({
    entryPoints: [join(ROOT, 'src/engine/engine-content.ts')],
    outfile: join(GEN, 'engine.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    logLevel: 'error',
    minify: true,
    mangleProps: PRIVATE_FIELDS,
    plugins: [leanMedia],
    define: { __PC_TARGET__: '"store"', __PC_BLOCKED_HOSTS__: '[]', __PC_E2E__: 'false', __PC_HANDOFF__: 'false' },
  });
  await writeFile(join(GEN, 'page.html'), '<!doctype html><meta charset="utf-8"><title>engine</title><script src="engine.js"></script>');
  browser = await chromium.launch({ channel: 'chromium' });
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** Ten seconds between key frames, so START is 7.4 s after the one before it. */
async function source(name: string, args: string[]): Promise<string> {
  const file = join(GEN, name);
  if (!(await access(file).then(() => true, () => false))) {
    await run('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=${FPS}:d=20`, '-f', 'lavfi', '-i', 'sine=r=48000:d=20',
      '-g', String(10 * FPS), '-keyint_min', String(10 * FPS), '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...args, '-shortest', file.replaceAll('\\', '/'),
    ]);
  }
  return file;
}

/**
 * Clips in a fresh page. `init` runs there first, to take a part of WebCodecs away. `blob`: the page downloads the
 * file and plays it from a blob: address of its own.
 */
async function clip(name: string, { path, blob, soundPath, ...rest }: Omit<EngineRequest, 'url'> & { path: string; blob?: boolean; soundPath?: string }, init?: () => void): Promise<Saved> {
  const page = await browser.newPage();
  try {
    if (init) await page.addInitScript(init);
    await page.goto(new URL('/exact/page.html', server.url).href);
    const request: EngineRequest = { ...rest, url: new URL(path, server.url).href };
    if (soundPath) request.soundUrl = new URL(soundPath, server.url).href;
    const r = await page.evaluate(async ([key, request, local]) => {
      if (local) request.url = URL.createObjectURL(await (await fetch(request.url)).blob());
      const engine = (globalThis as unknown as Record<string, MomentsnipEngine>)[key]!;
      const progress: number[] = [];
      const { blob, info } = await engine.clip(request, { onProgress: (p) => progress.push(p) });
      const data = await new Promise<string>((ok) => {
        const reader = new FileReader();
        reader.onload = () => ok(String(reader.result).split(',')[1]!);
        reader.readAsDataURL(blob);
      });
      return { data, info, progress };
    }, [ENGINE_GLOBAL, request, !!blob] as const);
    const file = join(OUT, `exact-${name}.mp4`);
    await writeFile(file, Buffer.from(r.data, 'base64'));
    return { file, info: r.info, progress: r.progress };
  } finally {
    await page.close();
  }
}

/** The luma of `count` frames shown from `at` seconds on (with the file's edit list, as a player shows them). */
async function luma(file: string, at: number, count = 1): Promise<Buffer[]> {
  const { stdout } = await run('ffmpeg', [
    '-v', 'error', '-ss', String(at), '-i', file, '-map', '0:v:0', '-frames:v', String(count), '-fps_mode', 'passthrough',
    '-vf', 'extractplanes=y', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer', maxBuffer: 1e9 });
  const size = stdout.length / count;
  return Array.from({ length: count }, (_, i) => stdout.subarray(i * size, (i + 1) * size));
}

function psnr(a: Buffer, b: Buffer): number {
  expect(a.length).toBe(b.length);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i]! - b[i]!) ** 2;
  return sum ? 10 * Math.log10((255 * 255 * a.length) / sum) : Infinity;
}

/** An HLS player of ffmpeg's MP4 parts shows the first frame two frames after 0 (see clip.engine.test.ts). */
const FMP4_LATE = 2;

/** Every frame of `file` is the source's frame `from` + n, and closer to it than to its neighbours. */
async function expectFrames(file: string, original: string, from: number, count: number): Promise<void> {
  const half = 0.5 / FPS;
  const shown = await luma(file, 0, count);
  const wanted = await luma(original, Math.max(0, from / FPS - half), count);
  for (const n of [0, 1, count >> 1, count - 1]) {
    expect(psnr(shown[n]!, wanted[n]!), `frame ${n}`).toBeGreaterThan(38);
    if (n) expect(psnr(shown[n]!, wanted[n - 1]!), `frame ${n} against the one before`).toBeLessThan(psnr(shown[n]!, wanted[n]!) - 6);
  }
}

async function streams(file: string, args: string[] = []): Promise<Record<string, unknown>[]> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', ...args, '-count_frames', '-show_entries', 'stream=codec_type,codec_name,width,height,duration,nb_read_frames,color_space,color_range,start_time:stream_side_data=rotation', '-of', 'json', file,
  ]);
  return (JSON.parse(stdout) as { streams: Record<string, unknown>[] }).streams;
}

/** Hashes of the audio packets as stored. */
async function audioPackets(file: string, args: string[] = []): Promise<string[]> {
  const { stdout } = await run('ffmpeg', ['-v', 'error', ...args, '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'framemd5', '-']);
  return stdout.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',')[5]!.trim());
}

async function expectExact(saved: Saved, original: string, late = 0): Promise<void> {
  expect(saved.info.exact).toBe('encoded');
  expect(saved.info.lead).toBeUndefined();
  expect(saved.info.videoCodec).toBe('avc');
  const [video, audio] = await streams(saved.file);
  expect(video).toMatchObject({ codec_name: 'h264', width: 640, height: 360, nb_read_frames: String((END - START) * FPS) });
  expect(Number(video!.start_time)).toBeCloseTo(0, 3);
  expect(Number(video!.duration)).toBeCloseTo(END - START, 2);
  expect(Number(audio!.duration)).toBeCloseTo(END - START, 2);
  // With edit lists ignored the file holds the same frames: nothing before the start is in it.
  const [raw] = await streams(saved.file, ['-ignore_editlist', '1']);
  expect(raw!.nb_read_frames).toBe(video!.nb_read_frames);
  await expectFrames(saved.file, original, START * FPS - late, (END - START) * FPS);
  // The sound is the source's own packets, in one unbroken run.
  const sound = await audioPackets(saved.file);
  expect(sound.length).toBeGreaterThan(230);
  expect((await audioPackets(original)).join()).toContain(sound.join());
  const { stderr } = await run('ffmpeg', ['-v', 'error', '-i', saved.file, '-f', 'null', '-']);
  expect(stderr).toBe('');
  expect(saved.progress.at(-1)).toBe(1);
  expect(saved.progress).toEqual([...saved.progress].sort((a, b) => a - b));
}

describe.skipIf(!installed)('a start between key frames, in Chromium', () => {
  const range = { start: START, end: END };

  it.each([
    ['h264', ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']],
    ['vp9', ['-c:v', 'libvpx-vp9', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '6']],
  ])('%s: the picture is encoded again from the chosen frame, the sound is copied', async (name, args) => {
    const original = await source(`${name}.mp4`, args);
    await expectExact(await clip(name, { path: `/exact/${name}.mp4`, kind: 'mp4', ...range }), original);
  });

  it('HLS (fMP4, 10 s between key frames)', async () => {
    const original = await source('h264.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']);
    await run('ffmpeg', [
      '-v', 'error', '-y', '-i', original, '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'h264-init.mp4', '-hls_segment_filename', join(GEN, 'h264-%d.m4s').replaceAll('\\', '/'), join(GEN, 'h264.m3u8').replaceAll('\\', '/'),
    ]);
    await expectExact(await clip('hls', { path: '/exact/h264.m3u8', kind: 'hls', ...range }), original, FMP4_LATE);
  });

  // The clip a person picks from 13 s to 18 s, however the site spaced its key frames and packed its file.
  it.each([2, 5, 10].flatMap((every) => ['mp4', 'ts', 'fmp4'].map((packed) => [every, packed] as const)))(
    'key frames every %d s in %s: 13 s to 18 s is exactly those 150 pictures',
    async (every, packed) => {
      const gop = String(every * FPS);
      const base = `every${every}`;
      const original = await source(`${base}.mp4`, ['-g', gop, '-keyint_min', gop, '-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']);
      let path = `/exact/${base}.mp4`;
      if (packed !== 'mp4') {
        path = `/exact/${base}-${packed}.m3u8`;
        await run('ffmpeg', [
          '-v', 'error', '-y', '-i', original, '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
          ...(packed === 'ts' ? [] : ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `${base}-init.mp4`]),
          '-hls_segment_filename', join(GEN, `${base}-%d.${packed === 'ts' ? 'ts' : 'm4s'}`).replaceAll('\\', '/'), join(GEN, `${base}-${packed}.m3u8`).replaceAll('\\', '/'),
        ]);
      }
      const { file, info } = await clip(base + packed, { path, kind: packed === 'mp4' ? 'mp4' : 'hls', start: 13, end: 18 });
      expect(info.exact).toBe('encoded');
      const [video, audio] = await streams(file);
      expect(video!.nb_read_frames).toBe('150');
      expect(Number(video!.duration)).toBeCloseTo(5, 2);
      expect(Number(audio!.duration)).toBeCloseTo(5, 1);
      await expectFrames(file, original, packed === 'fmp4' ? 390 - FMP4_LATE : 390, 150);
    },
  );

  it('keeps the rotation, and names the colours a player takes an unnamed small picture to have', async () => {
    const plain = await source('h264.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']);
    const turned = join(GEN, 'turned.mp4');
    await run('ffmpeg', ['-v', 'error', '-y', '-display_rotation', '90', '-i', plain, '-c', 'copy', turned]);
    const { file, info } = await clip('turned', { path: '/exact/turned.mp4', kind: 'mp4', ...range });
    expect(info).toMatchObject({ exact: 'encoded', height: 640 });
    const [video] = await streams(file);
    expect(video).toMatchObject({ width: 640, height: 360, color_space: 'smpte170m', color_range: 'tv', side_data_list: [{ rotation: 90 }] });
  });

  it('a key frame at the start, or up to 0.1 s before it: copied', async () => {
    const original = await source('h264.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']);
    for (const [start, lead] of [[10, 0], [10.09, 0.09]] as const) {
      const { file, info } = await clip('near', { path: '/exact/h264.mp4', kind: 'mp4', start, end: 12 });
      expect(info.exact).toBe('copy');
      expect(info.lead).toBeCloseTo(lead, 3);
      expect(info.videoCodec).toMatch(/^avc1\./);
      // ffmpeg starts on the first frame after the start of the edit; a player shows the one before it as well.
      await expectFrames(file, original, Math.ceil(start * FPS), 50);
    }
  });

  it.each([
    ['no WebCodecs (a page without https)', () => { delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder; }],
    ['an encoder that breaks half way', () => {
      let calls = 0;
      const encode = VideoEncoder.prototype.encode;
      VideoEncoder.prototype.encode = function (frame, options) {
        if (++calls > 60) throw new DOMException('broken', 'EncodingError');
        encode.call(this, frame, options);
      };
    }],
  ])('%s: copied from the key frame before, with the lead hidden and named', async (_, init) => {
    const original = await source('h264.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart']);
    const { file, info } = await clip('copied', { path: '/exact/h264.mp4', kind: 'mp4', ...range }, init);
    expect(info.exact).toBeUndefined();
    expect(info.lead).toBeCloseTo(START, 3);
    expect(info.videoCodec).toMatch(/^avc1\./);
    await expectFrames(file, original, START * FPS, (END - START) * FPS);
  });
});

const VP9 = ['-c:v', 'libvpx-vp9', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '6', '-c:a', 'libopus'];
const VP8 = ['-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libvorbis'];

async function decodes(file: string): Promise<void> {
  const { stderr } = await run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
  expect(stderr).toBe('');
}

describe.skipIf(!installed)('WebM, in Chromium', () => {
  it('VP9 and Opus on a key frame: both copied into an MP4', async () => {
    const original = await source('vp9.webm', VP9);
    const { file, info } = await clip('webm-copy', { path: '/exact/vp9.webm', kind: 'mp4', start: 10, end: 14 });
    expect(info).toMatchObject({ exact: 'copy', videoCodec: expect.stringMatching(/^vp09/), audioCodec: 'opus' });
    expect((await streams(file)).map((s) => s.codec_name)).toEqual(['vp9', 'opus']);
    await decodes(file);
    await expectFrames(file, original, 10 * FPS, 4 * FPS);
  });

  it('VP9 between key frames: the picture is encoded again, Opus is copied', async () => {
    const original = await source('vp9.webm', VP9);
    const { file, info } = await clip('webm-exact', { path: '/exact/vp9.webm', kind: 'mp4', start: START, end: END });
    expect(info).toMatchObject({ exact: 'encoded', videoCodec: 'avc', audioCodec: 'opus' });
    await decodes(file);
    await expectFrames(file, original, START * FPS, (END - START) * FPS);
  });

  it('VP8 and Vorbis, which few players open in an MP4: both encoded again, even on a key frame', async () => {
    const original = await source('vp8.webm', VP8);
    for (const start of [10, START]) {
      const { file, info } = await clip('webm-vp8', { path: '/exact/vp8.webm', kind: 'mp4', start, end: start + 4 });
      expect(info).toMatchObject({ exact: 'encoded', videoCodec: 'avc', audioCodec: expect.stringMatching(/^(aac|opus)$/) });
      const [video, audio] = await streams(file);
      expect(video).toMatchObject({ codec_name: 'h264', nb_read_frames: String(4 * FPS) });
      expect(Number(audio!.duration)).toBeCloseTo(4, 1);
      await decodes(file);
      await expectFrames(file, original, start * FPS, 4 * FPS);
    }
  });

  it('VP8 in a page without WebCodecs: refused, not saved as something that will not play', async () => {
    await source('vp8.webm', VP8);
    await expect(clip('webm-none', { path: '/exact/vp8.webm', kind: 'mp4', start: 10, end: 14 }, () => {
      delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
    })).rejects.toThrow('VP8 without WebCodecs');
  });

  it('a file the page made itself (blob:)', async () => {
    const original = await source('vp9.webm', VP9);
    const { file } = await clip('blob', { path: '/exact/vp9.webm', kind: 'mp4', start: 10, end: 14, blob: true });
    await expectFrames(file, original, 10 * FPS, 4 * FPS);
  });
});

describe.skipIf(!installed)('sound in a file of its own, in Chromium', () => {
  // A tone that climbs, so no two moments of it sound the same.
  const CLIMB = ['-filter_complex', "aevalsrc='sin(2*PI*(200+40*t)*t)':s=48000:d=20[a]", '-map', '0:v', '-map', '[a]'];
  const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart'];

  it.each([[10, 'copied'], [START, 'encoded']] as const)('from %d s, the picture %s: joined, and in step', async (start, _how) => {
    const whole = await source('climb.mp4', [...CLIMB, ...H264]);
    await run('ffmpeg', ['-v', 'error', '-y', '-i', whole, '-map', '0:v', '-c', 'copy', join(GEN, 'mute.mp4'), '-map', '0:a', '-c', 'copy', join(GEN, 'sound.m4a')]);
    const { file, info } = await clip('joined', { path: '/exact/mute.mp4', soundPath: '/exact/sound.m4a', heard: true, kind: 'mp4', start, end: start + 5 });
    expect(info.audioCodec).toMatch(/^mp4a/);
    const [video, audio] = await streams(file);
    expect(Number(video!.duration)).toBeCloseTo(5, 1);
    expect(Number(audio!.duration)).toBeCloseTo(5, 1);
    await expectFrames(file, whole, start * FPS, 5 * FPS);
    const all = await audioPackets(whole);
    const sound = await audioPackets(file);
    expect(Math.abs(all.indexOf(sound[0]!) - (start * 48000) / 1024)).toBeLessThan(3);
    expect(all.join()).toContain(sound.join());
    await decodes(file);
  });

  it('heard, but in no file: refused. Never heard: saved without sound', async () => {
    const whole = await source('climb.mp4', [...CLIMB, ...H264]);
    await run('ffmpeg', ['-v', 'error', '-y', '-i', whole, '-map', '0:v', '-c', 'copy', join(GEN, 'mute.mp4')]);
    const req = { path: '/exact/mute.mp4', kind: 'mp4', start: 10, end: 12 } as const;
    await expect(clip('mute', { ...req, heard: true })).rejects.toThrow('pc:no-sound');
    expect((await clip('mute', req)).info.audioCodec).toBeNull();
  });
});
