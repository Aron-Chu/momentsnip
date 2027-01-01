// Engine tests in node: clipSection against ffmpeg fixtures served over loopback.
// Checks the decoded duration (ffmpeg honors the MP4 edit list) and requirement R1 via the server's request log.
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ALL_FORMATS, BlobSource, HLS_FORMATS, EncodedPacketSink, Input, UrlSource, type InputVideoTrack } from 'mediabunny';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipError, ENGINE_MSG, type ClipErrorCode, type EngineRequest } from '../../src/shared/contracts';
import { probeDash } from '../../src/detect/dash';
import { probeHls } from '../../src/detect/hls-probe';
import { BlobSink, clipSection, encodingFor, endTracksAt, hasProtectedKey, mediaOffset, MAX_ENCODE_SECONDS, MAX_RANGE_BYTES, openFrames, readOnDemand, type ClipSectionOptions } from '../../src/engine/clip';
import { editsLength, movieTiming } from './mp4-tracks';

interface LoggedRequest {
  method: string;
  path: string;
  range: string | null;
  status: number;
  bytes: number;
}
interface FixtureServer {
  url: string;
  port: number;
  requests: LoggedRequest[];
  resetLog(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
  /** Moves the /roll/ live window forward by `n` 4 s segments; returns its new first sequence number. */
  roll(n?: number): number;
}
interface Cut {
  frames: number;
  startErr: number | null;
  endErr: number | null;
  gaps: number;
}
type BenchLib = {
  frameCheck(file: string, source: string, start: number, end: number, fps: number): Promise<Cut>;
  frameHashes(file: string, args?: string[]): Promise<string[]>;
};
type ServerModule = {
  startFixtureServer(o?: {
    port?: number;
    cors?: boolean;
    exposeHeaders?: boolean;
    range?: boolean;
    root?: string;
    mounts?: Record<string, string>;
  }): Promise<FixtureServer>;
};

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const MEDIA = join(HERE, '..', 'fixtures', 'media');
const OUT = join(HERE, '..', 'fixtures', 'out', 'engine');
/** Media these tests derive from the fixtures, served under /gen/. */
const GEN = join(OUT, 'gen');
const START = 61.3;
const END = 75.5;
const GOP = 2;
/**
 * End of the HLS cuts whose requests are counted: two seconds before a segment mark (segments are 4 s).
 * Mediabunny's packet reader reads about a second past a cut, so a cut ending nearer to a mark also
 * requests the next segment; whether that request is cancelled before any of it arrives depends on timing.
 */
const HLS_END = 74;

/** faststart.mp4, moov-end.mp4 and the HLS fixtures are stream copies of this file. */
const SOURCE = join(MEDIA, 'source.mkv');

let server: FixtureServer;
let startFixtureServer: ServerModule['startFixtureServer'];
/** The fixture generator's stamp, so media derived from an older set of fixtures is made again. */
let fixtureStamp = '';
/** The benchmark's frame checker: looks up every shown frame in the source. */
let lib: BenchLib;

beforeAll(async () => {
  const mod = (await import(new URL('../fixtures/server.mjs', import.meta.url).href)) as ServerModule;
  startFixtureServer = mod.startFixtureServer;
  lib = (await import(new URL('../../bench/lib.mjs', import.meta.url).href)) as BenchLib;
  server = await startFixtureServer({ mounts: { '/gen/': GEN } });
  await mkdir(GEN, { recursive: true });
  fixtureStamp = (await readFile(join(MEDIA, '.generator-stamp'), 'utf8')).trim();
});
afterAll(async () => {
  await server?.close();
});

/** The fixture server serves tests/fixtures/media under /media/. */
const urlOf = (s: FixtureServer, path: string): string => s.url.replace(/\/$/, '') + '/media/' + path;
const genUrlOf = (s: FixtureServer, path: string): string => s.url.replace(/\/$/, '') + '/gen/' + path;

/** Response headers a cross-origin page may read without Access-Control-Expose-Headers. */
const SAFELISTED = new Set(['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma']);

/**
 * node's fetch does no CORS filtering. This one hides the response headers a browser hides from a
 * cross-origin page: all but the safelisted ones and those named in Access-Control-Expose-Headers.
 */
const crossOriginFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const exposed = new Set(
    (res.headers.get('access-control-expose-headers') ?? '').split(',').map((h) => h.trim().toLowerCase()),
  );
  const headers = new Headers();
  res.headers.forEach((v, k) => {
    if (SAFELISTED.has(k) || exposed.has(k)) headers.set(k, v);
  });
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  Object.defineProperty(out, 'url', { value: res.url });
  Object.defineProperty(out, 'type', { value: 'cors' });
  return out;
};

/**
 * An ffmpeg output derived from the fixtures (kept under tests/fixtures/out). It is made again when the
 * fixtures were regenerated or the arguments changed, when an earlier run stopped before ffmpeg finished (the key
 * file is written only after ffmpeg exits), and when the output itself was removed.
 */
async function generate(name: string, args: string[]): Promise<string> {
  // FFmpeg resolves relative fMP4 init paths against the last forward slash on Windows.
  const file = join(GEN, name).replaceAll('\\', '/');
  const keyFile = file + '.key';
  const key = JSON.stringify([fixtureStamp, args]);
  await mkdir(dirname(file), { recursive: true });
  const cached = (await readFile(keyFile, 'utf8').catch(() => '')) === key && (await stat(file).then(() => true, () => false));
  if (!cached) {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, file]);
    await writeFile(keyFile, key);
  }
  return file;
}

/**
 * An HLS rendition of faststart.mp4 with 14 s TS segments (.m2ts: tsc reads *.ts). The two that hold the
 * section (56-70 s and 70-84 s) are each over twice MAX_RANGE_BYTES (about 3.3x with ffmpeg 6.1, 8.0 and 9.0).
 */
async function bigSegmentHls(): Promise<string> {
  await mkdir(join(GEN, 'hls-big14'), { recursive: true });
  await generate('hls-big14/index.m3u8', [
    '-i', join(MEDIA, 'faststart.mp4'), '-c', 'copy', '-f', 'hls', '-hls_time', '14',
    '-hls_playlist_type', 'vod', '-hls_segment_filename', join(GEN, 'hls-big14', 'seg%03d.m2ts'),
  ]);
  for (const seg of ['seg004.m2ts', 'seg005.m2ts']) {
    expect((await stat(join(GEN, 'hls-big14', seg))).size).toBeGreaterThan(2 * MAX_RANGE_BYTES);
  }
  return 'hls-big14/index.m3u8';
}

async function expectCode(p: Promise<unknown>, code: ClipErrorCode): Promise<ClipError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClipError);
  expect((err as ClipError).code).toBe(code);
  return err as ClipError;
}

/** Decoded video frame count, stream types and decoder complaints of an MP4 on disk. */
async function inspect(file: string): Promise<{ frames: number; types: string[]; starts: number[]; errors: string }> {
  const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', file]);
  const streams = (JSON.parse(probe.stdout) as { streams: { codec_type: string; start_time: string }[] }).streams;
  const types = streams.map((s) => s.codec_type);
  // ffprobe applies the MP4 edit list, so these are presentation start times.
  const starts = streams.map((s) => Number(s.start_time));
  const dec = await run('ffmpeg', ['-hide_banner', '-nostats', '-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'null', '-', '-progress', 'pipe:1']);
  const frames = [...dec.stdout.matchAll(/^frame=(\d+)$/gm)].map((m) => Number(m[1]));
  const all = await run('ffmpeg', ['-hide_banner', '-nostats', '-v', 'error', '-i', file, '-f', 'null', '-']);
  return { frames: frames.at(-1) ?? 0, types, starts, errors: probe.stderr + dec.stderr + all.stderr };
}

/** Mediabunny reads its own output back: both tracks and the duration. */
async function reread(blob: Blob): Promise<number> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    expect(await input.getPrimaryVideoTrack()).not.toBeNull();
    expect(await input.getPrimaryAudioTrack()).not.toBeNull();
    return await input.computeDuration();
  } finally {
    input.dispose();
  }
}

interface Segment {
  path: string;
  start: number;
  end: number;
  index: number;
}
interface Rendition {
  playlist: string;
  /** Init segment and key, request paths. */
  extras: string[];
  segments: Segment[];
}

/** Parses a media playlist served at `path` (URL path relative to the server root). */
async function rendition(path: string): Promise<Rendition> {
  const text = await readFile(join(MEDIA, path), 'utf8');
  const dir = posix.dirname(path);
  const abs = (uri: string): string => posix.normalize(posix.join('/media', dir, uri));
  const extras: string[] = [];
  const segments: Segment[] = [];
  let t = 0;
  let dur = 0;
  for (const line of text.split(/\r?\n/)) {
    const uri = /URI="([^"]+)"/.exec(line)?.[1];
    if (uri && /^#EXT-X-(MAP|KEY):/.test(line)) extras.push(abs(uri));
    else if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8));
    else if (line && !line.startsWith('#')) {
      segments.push({ path: abs(line), start: t, end: t + dur, index: segments.length });
      t += dur;
    }
  }
  return { playlist: '/media/' + path, extras, segments };
}

async function sizeOfPaths(paths: string[]): Promise<number> {
  let total = 0;
  for (const p of new Set(paths)) total += (await stat(join(MEDIA, p.replace(/^\/media\//, '')))).size;
  return total;
}

async function clipToFile(name: string, req: EngineRequest, opts?: ClipSectionOptions) {
  const result = await clipSection(req, opts);
  const file = join(OUT, name + '.mp4');
  await writeFile(file, new Uint8Array(await result.blob.arrayBuffer()));
  return { result, file };
}

const FRAME = 1 / 30;
/**
 * Players of HLS in MP4 parts show the media's own clock, and ffmpeg's parts start their picture two frames after 0
 * (the B-frame delay), so the player's time is two frames ahead of the source's. Compared by hand
 * with a real player: hls.js 1.6.16 and 1.7.4 show the same.
 */
const FMP4_LATE = 2;
/**
 * How far Mediabunny's duration of a copied clip may run past its range. It counts to the end of the last frame in
 * the file, and a copy keeps the reference frames the last wanted frames need, hidden by the edit list. x264's
 * veryfast preset puts up to three B-frames between references, so those can end three frame times late; which
 * frames it picks differs between ffmpeg versions.
 */
const PAST_END = 3 * FRAME + 0.001;

/**
 * Frame-exact: a player shows exactly the source frames in [START, end), the first and the last
 * wanted frame included, with nothing skipped or added. Also decodes cleanly in ffmpeg, Mediabunny
 * reads it back, and audio and video start together. `late`: frames after 0 at which a player shows the first one.
 */
async function expectExactClip(file: string, blob: Blob, end = END, late = 0): Promise<void> {
  const { frames, types, starts, errors } = await inspect(file);
  expect(types).toContain('video');
  expect(types).toContain('audio');
  expect(errors).toBe('');
  const wanted = Math.round((end - START) * 30);
  expect(frames).toBe(wanted);
  expect(await lib.frameCheck(file, SOURCE, START - late / 30, end - late / 30, 30)).toMatchObject({ frames: wanted, startErr: 0, endErr: 0, gaps: 0 });
  expect(Math.max(...starts) - Math.min(...starts)).toBeLessThanOrEqual(FRAME);
  expect(Math.abs((await reread(blob)) - (end - START))).toBeLessThanOrEqual(PAST_END);
}

describe('a file that was swapped under its address', () => {
  /** Answers every request for `from` with the file at `to`, as a site does that puts another one there. */
  const swapped = (from: string, to: string): typeof fetch => (input, init) => fetch(String(input) === from ? to : input, init);

  it('is refused before anything is saved: other bytes, the same length, or only another sound', async () => {
    const address = urlOf(server, 'faststart.mp4');
    const redub = join(GEN, `redub-${fixtureStamp.slice(0, 8)}.mp4`);
    if (!(await stat(redub).catch(() => null))) {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', join(MEDIA, 'faststart.mp4'), '-c:v', 'copy', '-c:a', 'aac', '-af', 'volume=0.5', '-movflags', '+faststart', redub]);
    }
    for (const reader of [address, urlOf(server, 'moov-end.mp4')]) {
      // Bytes 0 to the end of the index, as the bar reads them when it opens.
      const marks = await openFrames({ url: reader, kind: 'mp4' }).marks!();
      expect(marks.size).toBe((await stat(join(MEDIA, basename(reader)))).size);
      const req: EngineRequest = { url: reader, kind: 'mp4', start: 10, end: 14 };
      const other = reader === address ? urlOf(server, 'moov-end.mp4') : address;
      const same = await clipSection(req, { marks });
      expect(same.blob.size).toBeGreaterThan(0);
      expect(marks.met).toBe(true);
      for (const now of [other, genUrlOf(server, basename(redub)), urlOf(server, 'short.mp4')]) {
        for (const size of [marks.size, undefined]) {
          await expect(clipSection(req, { marks: { ...marks, size }, fetchFn: swapped(reader, now) }))
            .rejects.toMatchObject({ code: 'unsupported', message: ENGINE_MSG.changed });
        }
      }
    }
  });
});

describe('fixtures', () => {
  // The frame-exact checks assume both tracks of each MP4 start at 0. ffmpeg versions have moved the video
  // of an MP4 made from source.mkv by 21 ms or a frame (see gen-media.mjs), which fails them far from here.
  for (const name of ['faststart', 'moov-end', 'tiny', 'short']) {
    it(`${name}.mp4 starts its video and its audio at 0 with this ffmpeg`, async () => {
      const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'csv=p=0', join(MEDIA, `${name}.mp4`)]);
      const starts = Object.fromEntries(stdout.trim().split(/\r?\n/).map((l) => l.split(',')).map(([type, t]) => [type, Number(t)]));
      expect(starts, name).toEqual({ video: 0, audio: 0 });
    });
  }
});

// The picture drops from 30 to 15 fps for the middle four seconds. Tone bursts mark
// both rate changes, with two more just outside the cut to catch leaked audio.
it('preserves the decoded VFR picture and sound across a non-keyframe cut', async () => {
  const source = await generate('sync-vfr.mp4', [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=12',
    '-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*880*t)*(between(t,2.8,2.9)+between(t,4,4.1)+between(t,8,8.1)+between(t,11.1,11.2))':s=48000:d=12",
    '-vf', "select='not(between(n,120,239)*mod(n,2))'", '-fps_mode', 'vfr',
    '-c:v', 'libx264', '-g', '240', '-sc_threshold', '0', '-c:a', 'aac',
  ]);
  const { file } = await clipToFile('sync-vfr', {
    url: genUrlOf(server, basename(source)), kind: 'mp4', start: 3, end: 11,
  });

  // All presented frames in [3,11), including the first and the last. Counting frames
  // alone would miss a shifted cut, and hashing them alone would miss retiming.
  const original = await lib.frameHashes(source);
  const startFrame = 3 * 30;
  const endFrame = 11 * 30 - 4 * 15; // 15 frames dropped per second from 4 to 8 s.
  expect(await lib.frameHashes(file)).toEqual(original.slice(startFrame, endFrame));
  const probe = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'json', file,
  ]);
  const frames: { pts_time: string }[] = JSON.parse(probe.stdout).frames;
  expect(frames).toHaveLength(endFrame - startFrame);
  for (const [i, frame] of frames.entries()) {
    const dropped = Math.max(0, Math.min(i - 30, 60));
    const expected = (i + dropped) / 30;
    expect(Number(frame.pts_time), `frame ${i}`).toBeCloseTo(expected, 3);
  }

  // Decode to mono PCM. A 10 ms bin is loud if its peak exceeds 25% of full scale.
  // Both bursts must line up with the pictured rate changes, even late in the cut.
  const { stdout: pcm } = await run('ffmpeg', [
    '-v', 'error', '-i', file, '-map', '0:a:0', '-af', 'aresample=48000:async=1:first_pts=0', '-ac', '1', '-f', 's16le', '-',
  ], { encoding: 'buffer' });
  const samplesPerBin = 480;
  const loud = new Set<number>();
  for (let i = 0; i < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > 8192) loud.add(Math.floor(i / (2 * samplesPerBin)));
  }
  expect(Math.abs(pcm.length / 2 - 8 * 48000)).toBeLessThanOrEqual(1024); // one AAC packet
  for (const start of [100, 500]) {
    for (let bin = start + 1; bin < start + 9; bin++) expect(loud.has(bin), `audio bin ${bin}`).toBe(true);
  }
  for (const bin of loud) expect((bin >= 99 && bin <= 110) || (bin >= 499 && bin <= 510), `audio bin ${bin}`).toBe(true);
});

it('saves a video-only HLS master, as Reddit serves them, with exactly the chosen frames', async () => {
  const url = 'https://v.redd.it/abc/HLSPlaylist.m3u8?f=hd';
  const source = await generate('silent-reddit.mp4', [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=12',
    '-c:v', 'libx264', '-threads', '2', '-g', '120', '-bf', '0', '-sc_threshold', '0',
  ]);
  await generate('silent-reddit/video.m3u8', [
    '-i', source, '-c', 'copy', '-f', 'hls', '-hls_playlist_type', 'vod', '-hls_time', '4',
    '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file',
  ]);
  const req = {url, kind:'hls', start:4.25, end:9.55} as const;
  const video = genUrlOf(server, 'silent-reddit/video.m3u8');
  const fetchFn: typeof fetch = async (input, init) => String(input) === url
    ? new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90,CODECS="avc1.4d401f"\n${video}\n`)
    : fetch(input, init);
  const {file, result} = await clipToFile('reddit-silent-cut', req, {fetchFn});
  expect(result.info.audioCodec).toBeNull();
  expect(await lib.frameHashes(file)).toEqual((await lib.frameHashes(source)).slice(128,287));
});

describe('clipSection: fractional movie tail', () => {
  // A player may report the AAC end as the movie end. Check both a true audio-only
  // tail and a video continuing through the same cut, including reordered frames.
  for (const frames of [360, 362]) {
    it(`keeps the available 24 fps frames through a fractional end (${frames} source frames)`, async () => {
      const name = `tail-${frames}.mp4`;
      const source = await generate(name, [
        '-f', 'lavfi', '-i', `testsrc2=size=160x90:rate=24:duration=${frames / 24}`,
        '-f', 'lavfi', '-i', 'sine=sample_rate=44100:duration=15.046439',
        '-c:v', 'libx264', '-threads', '2', '-g', '72', '-sc_threshold', '0', '-bf', '3', '-c:a', 'aac',
      ]);
      const start = 12.096;
      const end = 15.046;
      const dir = `tail-${frames}`;
      for (const track of ['v', 'a']) {
        await generate(`${dir}/${track}.m3u8`, [
          // Standalone HLS muxes shift video by two B-frames and audio by one AAC priming packet.
          ...(track === 'a' ? ['-itsoffset', String(2 / 24 + 1024 / 44100)] : []),
          '-i', source, '-map', `0:${track}`, '-c', 'copy', '-f', 'hls', '-hls_playlist_type', 'vod', '-hls_time', '3',
          '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `${track}-init.mp4`,
        ]);
      }
      await writeFile(join(GEN, dir, 'master.m3u8'), [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,URI="a.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=400000,AUDIO="audio"',
        'v.m3u8',
      ].join('\n'));
      const original = await lib.frameHashes(source);
      expect(original).toHaveLength(frames);
      for (const kind of ['mp4', 'hls'] as const) {
        const url = genUrlOf(server, kind === 'mp4' ? name : `${dir}/master.m3u8`);
        const { file } = await clipToFile(`tail-cut-${frames}-${kind}`, { url, kind, start, end });
        const late = kind === 'hls' ? FMP4_LATE : 0;
        expect(await lib.frameHashes(file)).toEqual(original.slice(Math.ceil(start * 24) - late, Math.ceil(end * 24) - late));
        const timing = movieTiming(await readFile(file));
        const ticks = (handler: string) => timing.tracks.find((t) => t.handler === handler)!.duration;
        expect(Math.abs(ticks('vide') - (Math.min(end, (frames + late) / 24) - start) * timing.timescale)).toBeLessThanOrEqual(1);
        expect(Math.abs(ticks('soun') - (end - start) * timing.timescale)).toBeLessThanOrEqual(1);
      }
    });
  }
});

describe('clipSection: progressive MP4', () => {
  it('predicts the hidden keyframe interval seen with edit lists ignored', async () => {
    await generate('long-gop.mp4', ['-f','lavfi','-i','testsrc2=size=320x180:rate=30:duration=15',
      '-c:v','libx264','-threads','2','-g','300','-sc_threshold','0','-bf','0']);
    const req = {url:genUrlOf(server, 'long-gop.mp4'), kind:'mp4' as const, start:9.9, end:13.9};
    const {file, result} = await clipToFile('long-gop-cut', req);
    expect(result.info.lead).toBeCloseTo(9.9, 3);
    expect(result.info.exact).toBeUndefined();
    for (const [ignore,frames] of [['0',120],['1',417]] as const) {
      const {stdout} = await run('ffprobe',['-v','error','-ignore_editlist',ignore,'-count_frames',
        '-select_streams','v:0','-show_entries','stream=nb_read_frames','-of','csv=p=0',file]);
      expect(Number(stdout.trim())).toBe(frames);
    }
  });

  for (const name of ['faststart', 'moov-end']) {
    it(`${name}.mp4: 61.3 -> 75.5 s, frame-exact, section only`, async () => {
      server.resetLog();
      const { result, file } = await clipToFile(name, { url: urlOf(server, `${name}.mp4`), kind: 'mp4', start: START, end: END });
      await server.idle();
      await expectExactClip(file, result.blob);
      expect(result.mime).toBe('video/mp4');
      expect(result.info.videoCodec).toMatch(/^avc/);
      expect(result.info.audioCodec).toMatch(/^mp4a/);
      expect(result.info.height).toBe(360);

      const total = (await stat(join(MEDIA, `${name}.mp4`))).size;
      const sent = server.requests.reduce((n, r) => n + r.bytes, 0);
      expect([...new Set(server.requests.map(r => r.path))]).toEqual([`/media/${name}.mp4`]);
      expect(sent / total).toBeLessThanOrEqual(0.25);
      expect(result.info.bytesFetched).toBeGreaterThan(0);
      expect(result.info.bytesFetched!).toBeLessThanOrEqual(sent);
    });
  }
});

interface Packet {
  pts: number;
  pos: number;
  size: number;
}

/** Every packet of `file` with its presentation time and byte position (ffprobe). */
async function packetsOf(file: string): Promise<Packet[]> {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts_time,pos,size', '-of', 'json', file], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const raw = (JSON.parse(out.stdout) as { packets: { pts_time?: string; pos?: string; size: string }[] }).packets;
  return raw
    .filter((p) => p.pts_time !== undefined && p.pos !== undefined)
    .map((p) => ({ pts: Number(p.pts_time), pos: Number(p.pos), size: Number(p.size) }));
}

/** Offset and end of the top-level box `type` of `file`. */
function topBox(file: Uint8Array, type: string): { start: number; end: number } {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let p = 0; p + 8 <= file.length; ) {
    let size = v.getUint32(p);
    if (size === 1) size = Number(v.getBigUint64(p + 8));
    else if (size === 0) size = file.length - p;
    if (String.fromCharCode(...file.subarray(p + 4, p + 8)) === type) return { start: p, end: p + size };
    p += size;
  }
  throw new Error(`no ${type} box`);
}

describe('encodingFor: when the picture is encoded again (exact.engine.test.ts runs it)', () => {
  let input: Input;
  let video: InputVideoTrack;
  const decide = async (start: number, end: number) =>
    encodingFor(video, (await new EncodedPacketSink(video).getKeyPacket(start))!, start, end);

  beforeEach(async () => {
    vi.stubGlobal('VideoEncoder', class {});
    input = new Input({ source: new UrlSource(urlOf(server, 'faststart.mp4')), formats: ALL_FORMATS });
    video = (await input.getPrimaryVideoTrack())!;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    input.dispose();
  });

  it('to H.264, in the colours the source is shown in', async () => {
    expect(await decide(START, END)).toMatchObject({ codec: 'avc', forceTranscode: true });
    // The fixture is an SD picture that names no colours: Chrome shows it as BT.601.
    expect((await video.getDecoderConfig())!.colorSpace).toMatchObject({ matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m' });
  });

  it('not in a browser without WebCodecs', async () => {
    vi.unstubAllGlobals();
    expect(await decide(START, END)).toBeNull();
  });

  it('not over the length, or over the pixels, that were measured', async () => {
    expect(await decide(1, 1 + MAX_ENCODE_SECONDS)).not.toBeNull();
    expect(await decide(1, 1.1 + MAX_ENCODE_SECONDS)).toBeNull();
    for (const [side, size] of [['Width', 3840], ['Height', 2160]] as const) {
      vi.spyOn(video, `getCoded${side}`).mockResolvedValue(size);
      vi.spyOn(video, `getSquarePixel${side}`).mockResolvedValue(size);
    }
    expect(await decide(1, 30)).not.toBeNull();
    expect(await decide(1, 33)).toBeNull();
  });

  it('not a picture that would lose something: HDR, 10 bits, pixels that are not square', async () => {
    const hdr = vi.spyOn(video, 'hasHighDynamicRange').mockResolvedValue(true);
    expect(await decide(START, END)).toBeNull();
    hdr.mockRestore();
    const codec = vi.spyOn(video, 'getCodecParameterString');
    for (const name of ['avc1.6E0028', 'hvc1.2.4.L120.B0', 'vp09.02.40.10', 'av01.0.08M.10', 'mp4v.20.9', null]) {
      codec.mockResolvedValue(name);
      expect(await decide(START, END), String(name)).toBeNull();
    }
    for (const name of ['avc3.42E01E', 'hev1.1.6.L93.B0', 'vp8', 'vp09.00.40.08', 'av01.0.08M.08']) {
      codec.mockResolvedValue(name);
      expect(await decide(START, END), name).not.toBeNull();
    }
    vi.spyOn(video, 'getSquarePixelWidth').mockResolvedValue(853);
    expect(await decide(START, END)).toBeNull();
  });
});

describe('clipSection: fetched ranges of a moov-at-end cut (check 5)', () => {
  // Mediabunny's packet reader runs at most about one second of media ahead of the copy.
  const READ_AHEAD_S = 2;
  const CUT = { start: 40, end: 55 };
  /** Wait before each answer. */
  const LATENCY_MS = 20;

  it('are the ranges the cut reads, none past the block of its last byte, the same on every run', async () => {
    const path = join(MEDIA, 'moov-end.mp4');
    const file = new Uint8Array(await readFile(path));
    const moov = topBox(file, 'moov');
    expect(moov.end).toBe(file.length);
    const packets = await packetsOf(path);
    const block = (pos: number): number => Math.floor(pos / MAX_RANGE_BYTES);
    const lastByte = (until: number): number =>
      Math.max(...packets.filter((p) => p.pts < until).map((p) => p.pos + p.size - 1));
    const lastNeeded = block(lastByte(CUT.end));
    // The premise that makes the set exact: the packet reader's read-ahead ends in the same block.
    expect(block(lastByte(CUT.end + READ_AHEAD_S))).toBe(lastNeeded);
    const moovFirst = block(moov.start);
    expect(moovFirst).toBeGreaterThan(lastNeeded + 1);

    const runs: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const ranges: string[] = [];
      // Logged when asked, before any answer: a request aborted later still counts. Each answer arrives
      // whole (a link faster than the copy), so a reader that wants more asks for it before the copy ends.
      const fetchFn: typeof fetch = async (input, init) => {
        const range = new Headers(init?.headers).get('range');
        if (range) ranges.push(range);
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        const res = await fetch(input, init);
        const whole = new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers: res.headers });
        Object.defineProperty(whole, 'url', { value: res.url });
        return whole;
      };
      const result = await clipSection({ url: urlOf(server, 'moov-end.mp4'), kind: 'mp4', start: CUT.start, end: CUT.end }, { fetchFn });
      expect(result.blob.size).toBeGreaterThan(0);
      // Let a request issued at the very end reach the log.
      await new Promise((r) => setTimeout(r, 2 * LATENCY_MS));
      runs.push(ranges);
    }
    console.log(`[moov-end ranges] last needed block ${lastNeeded}, moov from block ${moovFirst}: ${runs.map((r) => r.join(' ')).join(' | ')}`);
    for (const ranges of runs) {
      const spans = ranges.map((r) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(r);
        expect(m, r).not.toBeNull();
        return { start: Number(m![1]), last: Math.min(Number(m![2]), file.length - 1) };
      });
      const past = spans.filter((s) => block(s.start) > lastNeeded && block(s.start) < moovFirst);
      expect(past, 'requests past the block of the last byte the cut needs').toEqual([]);
      // Nor a byte past that block, and a request ends where a block ends (or the file does), so a
      // sequential read is never stopped part-way through a request.
      expect(spans.filter((s) => block(s.last) > lastNeeded && block(s.start) < moovFirst)).toEqual([]);
      for (const s of spans) expect([0, file.length % MAX_RANGE_BYTES]).toContain((s.last + 1) % MAX_RANGE_BYTES);
      expect(spans.some((s) => s.start <= lastByte(CUT.end) && lastByte(CUT.end) <= s.last)).toBe(true);
      const asked = spans.reduce((n, s) => n + s.last - s.start + 1, 0);
      expect(asked).toBeLessThanOrEqual(0.25 * file.length);
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);
  });

  it('a 503 mid-copy is retried, and the retried cut asks for the same ranges', async () => {
    const url = urlOf(server, 'moov-end.mp4');
    const req: EngineRequest = { url, kind: 'mp4', start: START, end: END };
    const plain: string[] = [];
    await clipSection(req, {
      fetchFn: (input, init) => (plain.push(new Headers(init?.headers).get('range') ?? ''), fetch(input, init)),
    });
    // The second request into the section fails twice, then succeeds (3 tries in all).
    const target = plain[4]!;
    expect(target).toMatch(/^bytes=\d+-\d+$/);
    const asked: string[] = [];
    let failed = 0;
    const fetchFn: typeof fetch = async (input, init) => {
      const range = new Headers(init?.headers).get('range') ?? '';
      asked.push(range);
      if (range === target && failed < 2) {
        failed++;
        return new Response('busy', { status: 503 });
      }
      return fetch(input, init);
    };
    const { result, file } = await clipToFile('moov-end-retried', req, { fetchFn });
    expect(failed).toBe(2);
    await expectExactClip(file, result.blob);
    expect(asked.filter((r) => r !== target)).toEqual(plain.filter((r) => r !== target));
    expect(asked.filter((r) => r === target)).toHaveLength(3);
  });

  it('the on-demand hook still reaches the UrlSource of this Mediabunny version', () => {
    // Fails when a Mediabunny upgrade moves the internal readOnDemand replaces; the engine would
    // then fall back to the library's read-ahead and fetch past the cut again.
    expect(readOnDemand(new UrlSource('http://127.0.0.1:9/v.mp4'))).toBe(true);
  });
});

describe('clipSection: CORS allowed, Content-Range not exposed', () => {
  // Access-Control-Allow-Origin without Access-Control-Expose-Headers (default S3/GCS-style CORS):
  // the page reads Content-Length but not Content-Range, so a capped answer must not pass for the whole file.
  let hidden: FixtureServer;
  beforeAll(async () => {
    hidden = await startFixtureServer({ exposeHeaders: false, mounts: { '/gen/': GEN } });
  });
  afterAll(async () => {
    await hidden?.close();
  });

  for (const name of ['faststart', 'moov-end']) {
    it(`${name}.mp4 gives a complete frame-exact clip`, async () => {
      const req: EngineRequest = { url: urlOf(hidden, `${name}.mp4`), kind: 'mp4', start: START, end: END };
      const { result, file } = await clipToFile(`${name}-hidden-range`, req, { fetchFn: crossOriginFetch });
      await expectExactClip(file, result.blob);
    });
  }

  it('HLS with segments larger than the range cap keeps every frame', async () => {
    const path = await bigSegmentHls();
    const req: EngineRequest = { url: genUrlOf(hidden, path), kind: 'hls', start: START, end: END };
    const { result, file } = await clipToFile('hls-big-hidden-range', req, { fetchFn: crossOriginFetch });
    await expectExactClip(file, result.blob);
  });
});

describe('clipSection: HLS', () => {
  it('reads a moment after hour ten without walking or downloading the whole twelve-hour VOD', async () => {
    // A real TS timeline at hour ten. Only initialization and the 24 s around
    // the selection exist on disk. Reading the rest is an observable failure.
    const offset = 36_000;
    const dir = join(GEN, 'long-vod');
    // Shift the same muxed transport timestamps as the first segment, including
    // its initial decode delay. A second remux from MP4 has a different epoch.
    for (let i=14; i<=19; i++) {
      const name = String(i).padStart(3,'0');
      await generate('long-vod/part'+name+'.m2ts', [
        '-copyts', '-i', join(MEDIA, 'hls-ts', 'seg'+name+'.ts'), '-c', 'copy',
        '-output_ts_offset', String(offset), '-mpegts_copyts', '1', '-mpegts_m2ts_mode', '0', '-f', 'mpegts',
      ]);
    }
    const lines = ['#EXTM3U','#EXT-X-TARGETDURATION:4','#EXT-X-MEDIA-SEQUENCE:0','#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let i=0; i<10_800; i++) {
      const n = i - offset/4;
      lines.push('#EXTINF:4.000,', i===0 ? '/media/hls-ts/seg000.ts' :
        n>=14 && n<=19 ? 'part'+String(n).padStart(3,'0')+'.m2ts' : 'outside-'+i+'.m2ts');
    }
    await writeFile(join(dir,'index.m3u8'), [...lines,'#EXT-X-ENDLIST',''].join('\n'));
    const url = genUrlOf(server,'long-vod/index.m3u8');
    const probe = await probeHls(url, fetch, new AbortController().signal);
    expect(probe.duration).toBe(43_200);
    expect(probe.segments.length).toBeLessThanOrEqual(2000);
    server.resetLog();
    const {result,file}=await clipToFile('hour-ten',{url,kind:'hls',start:offset+START,end:offset+HLS_END})
      .catch(error=>{ console.log('Failed reads',server.requests.map(r=>[r.path,r.status,r.bytes])); throw error; });
    await server.idle();
    const reads = server.requests.filter(r => r.bytes>0 && !r.path.endsWith('.m3u8'));
    console.log('Twelve-hour VOD', reads.map(r=>[r.path,r.bytes]));
    expect(server.requests.some(r=>r.path.includes('outside-'))).toBe(false);
    expect(new Set(reads.map(r=>r.path)).size).toBeLessThanOrEqual(6);
    await expectExactClip(file,result.blob,HLS_END);
  });

  const cases: { name: string; url: string; media: string[]; height: number; maxHeight?: number; late?: number }[] = [
    { name: 'hls-ts', url: 'hls-ts/index.m3u8', media: ['hls-ts/index.m3u8'], height: 360 },
    { name: 'hls-fmp4', url: 'hls-fmp4/index.m3u8', media: ['hls-fmp4/index.m3u8'], height: 360, late: FMP4_LATE },
    {
      name: 'hls-master',
      url: 'hls-master/master.m3u8',
      media: ['hls-master/360p/index.m3u8', 'hls-master/180p/index.m3u8'],
      height: 360,
    },
  ];
  for (const c of cases) {
    it(`${c.name}: 61.3 -> 74 s, frame-exact, only playlists, init, covering segments and segment 0`, async () => {
      server.resetLog();
      const { result, file } = await clipToFile(c.name, { url: urlOf(server, c.url), kind: 'hls', start: START, end: HLS_END });
      await server.idle();
      await expectExactClip(file, result.blob, HLS_END, c.late);
      expect(result.info.height).toBe(c.height);

      const renditions = await Promise.all(c.media.map(rendition));
      const chosen = renditions[0]!;
      const allowed = new Set<string>(['/media/' + c.url]);
      for (const r of renditions) {
        allowed.add(r.playlist);
        r.extras.forEach((p) => allowed.add(p));
        allowed.add(r.segments[0]!.path);
      }
      for (const s of chosen.segments) if (s.end > START - GOP && s.start < HLS_END) allowed.add(s.path);
      const unexpected = server.requests.filter((r) => r.bytes > 0 && !allowed.has(r.path)).map((r) => r.path);
      expect(unexpected).toEqual([]);

      const total = await sizeOfPaths([chosen.playlist, ...chosen.extras, ...chosen.segments.map((s) => s.path)]);
      const sent = server.requests.reduce((n, r) => n + r.bytes, 0);
      expect(sent / total).toBeLessThanOrEqual(0.3);
      expect(result.info.bytesFetched).toBeGreaterThan(0);
    });
  }

  it('reads the full decoded HLS master when CORS exposes only the compressed length', async () => {
    const url = urlOf(server, 'hls-master/master.m3u8');
    let served = false;
    const fetchFn: typeof fetch = async (input, init) => {
      const res = await crossOriginFetch(input, init);
      if (res.url === url) {
        served = true;
        const text = await res.text();
        const cutoff = text.indexOf('360p/index.m3u8');
        expect(cutoff).toBeGreaterThan(0);
        res.headers.set('content-length', String(cutoff));
        res.headers.delete('content-range');
        const partial = new Response(text, { status: 206, headers: res.headers });
        Object.defineProperty(partial, 'type', { value: 'cors' });
        return partial;
      }
      return res;
    };
    const { result, file } = await clipToFile('hls-decoded-master', {
      url, kind: 'hls', start: START, end: END,
    }, { fetchFn });
    expect(served).toBe(true);
    expect(result.info.height).toBe(360);
    await expectExactClip(file, result.blob);
  });

  it('maxHeight 200 picks the 180p variant', async () => {
    const { result } = await clipToFile('hls-master-180', {
      url: urlOf(server, 'hls-master/master.m3u8'),
      kind: 'hls',
      start: START,
      end: END,
      maxHeight: 200,
    });
    expect(result.info.height).toBe(180);
  });

  it('a maxHeight under every variant picks the shortest, not the tallest', async () => {
    const req: EngineRequest = { url: urlOf(server, 'hls-master/master.m3u8'), kind: 'hls', start: START, end: END, maxHeight: 100 };
    const { result } = await clipToFile('hls-master-under', req);
    expect(result.info.height).toBe(180);
  });

  it('a SAMPLE-AES (FairPlay) playlist is a DRM stop, before any segment is fetched', async () => {
    // A cancelled request from a preceding adaptive stream can arrive after
    // resetLog(). Isolate this origin so even zero-byte DRM requests count.
    const isolated = await startFixtureServer({ mounts: { '/gen/': GEN } });
    try {
      const url = urlOf(isolated, 'hls-sample-aes/index.m3u8');
      await expectCode(clipSection({ url, kind: 'hls', start: START, end: END }), 'drm');
      await isolated.idle();
      expect(isolated.requests.some((r) => r.path.endsWith('index.m3u8'))).toBe(true);
      expect(isolated.requests.filter((r) => !r.path.endsWith('.m3u8'))).toEqual([]);
    } finally {
      await isolated.close();
    }
  });
});

describe('clipSection: an AES-128 playlist', () => {
  const AT = { start: 4, end: 8 };

  it('is a DRM stop, and neither its key nor a segment is fetched', async () => {
    server.resetLog();
    await expectCode(clipSection({ url: urlOf(server, 'hls-aes/index.m3u8'), kind: 'hls', ...AT }), 'drm');
    expect(server.requests.map((r) => r.path)).toEqual(['/media/hls-aes/index.m3u8']);
  });

  it('is one behind a master, and under a name and type that do not say it is a playlist', async () => {
    const seen: string[] = [];
    const playlist = await readFile(join(MEDIA, 'hls-aes/index.m3u8'), 'utf8');
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push(url);
      const text = url.endsWith('/master') ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nvariant\n' : playlist;
      return new Response(text, { headers: { 'content-type': 'text/plain' } });
    };
    await expectCode(clipSection({ url: 'http://127.0.0.1/master', kind: 'hls', ...AT }, { fetchFn }), 'drm');
    expect(seen).toEqual(['http://127.0.0.1/master', 'http://127.0.0.1/variant']);
  });
});

describe('clipSection: an ad stitched into fMP4 HLS, with a setup of its own', () => {
  /** The map and segment lines of a media playlist, with rooted URIs. */
  const listed = (text: string, dir: string): { map: string; segments: string[] } => {
    const lines = text.split(/\r?\n/).map((l) => (l && !l.startsWith('#') ? dir + l : l.replace('URI="', `URI="${dir}`)));
    const segments: string[] = [];
    lines.forEach((l, i) => l.startsWith('#EXTINF') && segments.push(l + '\n' + lines[i + 1]));
    return { map: lines.find((l) => l.startsWith('#EXT-X-MAP'))!, segments };
  };
  const write = async (name: string, lines: string[]): Promise<string> => {
    await writeFile(join(GEN, name), ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:4', ...lines].join('\n'));
    return genUrlOf(server, name);
  };
  const BREAK = '#EXT-X-DISCONTINUITY';
  const VOD = '#EXT-X-PLAYLIST-TYPE:VOD';
  const END_LIST = '#EXT-X-ENDLIST';
  const hls = async (dir: string, args: string[]) => {
    await mkdir(join(GEN, dir), { recursive: true });
    const file = await generate(`${dir}/index.m3u8`, [
      ...args, '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', join(GEN, dir, 's%d.m4s').replaceAll('\\', '/'),
    ]);
    return listed(await readFile(file, 'utf8'), `/gen/${dir}/`);
  };
  /** An ad of another size, frame rate and profile. */
  const AD = ['-f', 'lavfi', '-i', 'testsrc2=s=426x240:r=25:d=6', '-f', 'lavfi', '-i', 'sine=880:r=44100:d=6', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-g', '25'];
  let show: ReturnType<typeof listed>;
  let ad: ReturnType<typeof listed>;
  /** 40..60 s of the source, the ad, and 60..100 s of the source: after the ad, playlist time is source time less 34 s. */
  let mixed: string;

  beforeAll(async () => {
    show = listed(await readFile(join(MEDIA, 'hls-fmp4', 'index.m3u8'), 'utf8'), '/media/hls-fmp4/');
    ad = await hls('mixed-ad', AD);
    mixed = await write('mixed.m3u8', [
      VOD, show.map, ...show.segments.slice(10, 15), BREAK, ad.map, ...ad.segments, BREAK, show.map, ...show.segments.slice(15, 25), END_LIST,
    ]);
  }, 120_000);

  const expectShow = async (file: string, start: number, end: number): Promise<void> => {
    expect((await inspect(file)).errors).toBe('');
    expect(await lib.frameCheck(file, SOURCE, start, end, 30)).toMatchObject({ frames: Math.round((end - start) * 30), startErr: 0, endErr: 0, gaps: 0 });
  };

  it('a section after it, before it or inside it saves with its own setup', async () => {
    const { file, result } = await clipToFile('mixed-after', { url: mixed, kind: 'hls', start: START - 34, end: END - 34 });
    await expectExactClip(file, result.blob);
    await expectShow((await clipToFile('mixed-before', { url: mixed, kind: 'hls', start: 5.3, end: 19 })).file, 45.3, 59);
    const inside = await clipToFile('mixed-inside', { url: mixed, kind: 'hls', start: 21, end: 25 });
    expect(await inspect(inside.file)).toMatchObject({ frames: 100, errors: '' });
    expect(inside.result.info.height).toBe(240);
  });

  it('a section up to it, or from its very end, is not taken for one that runs into it', async () => {
    await expectShow((await clipToFile('mixed-up-to', { url: mixed, kind: 'hls', start: 16, end: 20 })).file, 56, 60);
    await expectShow((await clipToFile('mixed-from', { url: mixed, kind: 'hls', start: 26, end: 30 })).file, 60, 64);
  });

  it('a section that runs into it, or out of it, or across it is refused, not saved broken', async () => {
    for (const [start, end] of [[18, 22], [24, 28], [18, 28]] as const) {
      const err = await expectCode(clipSection({ url: mixed, kind: 'hls', start, end }), 'unsupported');
      expect(err.message).toBe(ENGINE_MSG.mixedParts);
    }
  });

  it('the same setup under another name joins: such a section saves as before', async () => {
    await writeFile(join(GEN, 'mixed-init2.mp4'), await readFile(join(MEDIA, 'hls-fmp4', 'init.mp4')));
    const url = await write('mixed-same.m3u8', [
      VOD, ad.map, ...ad.segments, BREAK, show.map, ...show.segments.slice(10, 15), BREAK,
      '#EXT-X-MAP:URI="mixed-init2.mp4"', ...show.segments.slice(15, 25), END_LIST,
    ]);
    const { file } = await clipToFile('mixed-same', { url, kind: 'hls', start: 57.3 - 34, end: 65 - 34 });
    await expectShow(file, 57.3, 65);
  });

  it('a master with a separate sound track, whose breaks lie a little beside the picture\'s', async () => {
    for (const kind of ['v', 'a']) {
      const all = await hls(`mixed-show-${kind}`, ['-i', SOURCE, '-map', `0:${kind}`, '-c', 'copy']);
      const between = await hls(`mixed-ad-${kind}`, [...AD, '-map', kind === 'v' ? '0:v' : '1:a']);
      await write(`mixed-${kind}.m3u8`, [
        VOD, all.map, ...all.segments.slice(10, 15), BREAK, between.map, ...between.segments, BREAK, all.map, ...all.segments.slice(15, 25), END_LIST,
      ]);
    }
    const [picture, sound] = await Promise.all(['v', 'a'].map((k) => probeHls(genUrlOf(server, `mixed-${k}.m3u8`))));
    expect(sound!.segments[5]).not.toBe(picture!.segments[5]);
    const url = await write('mixed-master.m3u8', [
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="mixed-a.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.64001e,mp4a.40.2",AUDIO="a"', 'mixed-v.m3u8',
    ]);
    const { file, result } = await clipToFile('mixed-split', { url, kind: 'hls', start: START - 34, end: END - 34 });
    await expectExactClip(file, result.blob);
    // From the picture's break: the sound's own lies some milliseconds off, which must not refuse it.
    await expectShow((await clipToFile('mixed-split-from', { url, kind: 'hls', start: 26, end: 30 })).file, 60, 64);
  });

  it('live, with the ad and what follows it still in a window that moved', async () => {
    const window = (first: number, number: number): Promise<string> => write('mixed-live.m3u8', [
      `#EXT-X-MEDIA-SEQUENCE:${number}`, '#EXT-X-DISCONTINUITY-SEQUENCE:7', show.map, ...show.segments.slice(first, 15),
      BREAK, ad.map, ...ad.segments, BREAK, show.map, ...show.segments.slice(15, 20),
    ]);
    const url = await window(12, 100);
    const probe = await probeHls(url);
    const anchor = { sequence: probe.endSequence, time: probe.segments.at(-1)! };
    // 12 s of the show and 6 s of the ad come before 60 s of the source.
    const at = (t: number): number => t - 60 + 18;
    await window(13, 101);
    const { file } = await clipToFile('mixed-live', { url, kind: 'hls', start: at(63), end: at(75.5), anchor });
    await expectShow(file, 63, 75.5);
    const err = await expectCode(clipSection({ url, kind: 'hls', start: at(59), end: at(63), anchor }), 'unsupported');
    expect(err.message).toBe(ENGINE_MSG.mixedParts);
  });
});

describe('clipSection: DASH', () => {
  /** A stream copy of the source as DASH, a folder for each way to list segments. */
  const dash = async (dir: string, args: string[], maps = ['-map', '0:v', '-map', '0:a', '-c', 'copy']): Promise<string> => {
    await mkdir(join(GEN, dir), { recursive: true });
    await generate(`${dir}/index.mpd`, ['-i', SOURCE, ...maps, '-seg_duration', '4', ...args, '-f', 'dash']);
    return `${dir}/index.mpd`;
  };
  /** Writes `name` from the manifest at `path`. */
  const rewrite = async (path: string, name: string, change: (mpd: string) => string): Promise<string> => {
    const text = await readFile(join(GEN, path), 'utf8');
    const out = change(text);
    expect(out).not.toBe(text);
    await writeFile(join(GEN, name), out);
    return name;
  };
  const expectSection = async (name: string, path: string): Promise<void> => {
    const { file, result } = await clipToFile(name, { url: genUrlOf(server, path), kind: 'dash', start: START, end: END });
    await expectExactClip(file, result.blob);
  };

  it('$Number$ with a SegmentTimeline: frame-exact, and only the segments of the section are fetched', async () => {
    const path = await dash('dash-time', []);
    server.resetLog();
    const { file, result } = await clipToFile('dash-time', { url: genUrlOf(server, path), kind: 'dash', start: START, end: HLS_END });
    await expectExactClip(file, result.blob, HLS_END);
    expect(result.info).toMatchObject({ container: 'DASH', videoCodec: 'avc1.64001e', audioCodec: 'mp4a.40.2', height: 360 });
    // ffmpeg 8 starts the video 21 ms in, so its keyframes are that much later.
    expect(Math.abs(result.info.lead! - (START % GOP))).toBeLessThan(FRAME);
    await server.idle();
    // Segments of 4 s: 60..76 s are the 16th to the 19th. The first tells where the media's time starts.
    const video = [...new Set(server.requests.map((q) => /chunk-stream0-0*(\d+)/.exec(q.path)?.[1]).filter(Boolean))].map(Number);
    expect(video.sort((a, b) => a - b)).toEqual([1, 16, 17, 18, 19]);
  });

  it('$Number$ with a fixed duration, and a SegmentList of files', async () => {
    await expectSection('dash-number', await dash('dash-number', ['-use_timeline', '0']));
    await expectSection('dash-list', await dash('dash-list', ['-use_template', '0', '-use_timeline', '0']));
  });

  it('one file for each track: a SegmentList of byte ranges, and a SegmentBase with an index', async () => {
    const path = await dash('dash-single', ['-single_file', '1', '-global_sidx', '1']);
    await expectSection('dash-ranges', path);
    const index = async (n: number): Promise<string> => {
      const file = await readFile(join(GEN, 'dash-single', `index-stream${n}.mp4`));
      const box = file.indexOf('sidx') - 4;
      return `<SegmentBase indexRange="${box}-${box + file.readUInt32BE(box) - 1}"><Initialization range="0-${box - 1}"/></SegmentBase>`;
    };
    const [video, audio] = [await index(0), await index(1)];
    const base = await rewrite(path, 'dash-single/base.mpd', (mpd) => {
      let n = 0;
      return mpd.replace(/<SegmentList[\s\S]*?<\/SegmentList>/g, () => (n++ ? audio : video));
    });
    server.resetLog();
    await expectSection('dash-base', base);
    await server.idle();
    // A section out of files of 12 MB and 2 MB.
    expect(server.requests.reduce((sum, q) => sum + q.bytes, 0)).toBeLessThan(6 * 1024 * 1024);
    const probe = await probeDash(genUrlOf(server, base));
    expect(probe).toMatchObject({ isMaster: true, live: false, heights: [360], protected: false, endSequence: 30 });
    expect(probe.segments.slice(0, 3)).toEqual([0, 4, 8]);
    expect(probe.duration).toBeCloseTo(120, 1);
  });

  it('$Time$, and media whose own time starts a thousand seconds in (presentationTimeOffset)', async () => {
    const path = await dash('dash-time', []);
    const dir = join(GEN, 'dash-late');
    await mkdir(dir, { recursive: true });
    // $Time$ is the manifest's time. With ffmpeg 8 the picture starts 21 ms in, and parts can differ a little in length.
    const times: number[] = [];
    let next = 0;
    for (const [, t, d, r] of (await readFile(join(GEN, path), 'utf8')).split('</SegmentTimeline>')[0]!.matchAll(/<S (?:t="(\d+)" )?d="(\d+)"(?: r="(\d+)")?/g)) {
      next = Number(t ?? next);
      for (let i = 0; i <= Number(r ?? 0); i++, next += Number(d)) times.push(next);
    }
    for (const name of await readdir(join(GEN, 'dash-time'))) {
      const [, track, number] = /^chunk-stream(\d)-0*(\d+)\.m4s$/.exec(name) ?? [];
      if (name.startsWith('init')) await writeFile(join(dir, name), await readFile(join(GEN, 'dash-time', name)));
      if (!number) continue;
      const data = await readFile(join(GEN, 'dash-time', name));
      const at = data.indexOf('tfdt') + 8;
      const time = data.readBigUInt64BE(at) + 1000n * (track === '0' ? 16000n : 48000n);
      data.writeBigUInt64BE(time, at);
      // The first sound segment starts with the encoder's own lead-in, which the manifest does not count.
      await writeFile(join(dir, `${track}-${number}.m4s`), data);
      if (track === '0') await writeFile(join(dir, `t0-${16000000 + times[Number(number) - 1]!}.m4s`), data);
    }
    const late = (mpd: string): string => mpd
      .replace(/timescale="(\d+)"/g, (all, scale: string) => `${all} presentationTimeOffset="${1000 * Number(scale)}"`)
      .replace(/<S t="(\d+)"([^]*)<S t="(\d+)"/, (_, video: string, between: string, sound: string) =>
        `<S t="${16000000 + Number(video)}"${between}<S t="${48000000 + Number(sound)}"`);
    const numbered = await rewrite(path, 'dash-late/index.mpd', (mpd) => late(mpd).replaceAll('chunk-stream$RepresentationID$-$Number%05d$', '$RepresentationID$-$Number$'));
    await expectSection('dash-late', numbered);
    const timed = await rewrite(path, 'dash-late/time.mpd', (mpd) => late(mpd).replace('chunk-stream$RepresentationID$-$Number%05d$', 't$RepresentationID$-$Time$')
      .replaceAll('chunk-stream$RepresentationID$-$Number%05d$', '$RepresentationID$-$Number$'));
    await expectSection('dash-late-time', timed);
  });

  it('media whose first frame is shown after 0, as without an edit list: the player\'s own time counts', async () => {
    // The two B-frames before the first reference put the first frame at 0.067 s, in a player and here.
    const path = await dash('dash-shifted', ['-format_options', 'use_editlist=0']);
    const { file } = await clipToFile('dash-shifted', { url: genUrlOf(server, path), kind: 'dash', start: START, end: END });
    const shift = 2 / 30;
    expect(await lib.frameCheck(file, SOURCE, START - shift, END - shift, 30)).toMatchObject({ startErr: 0, endErr: 0, gaps: 0 });
  });

  it('several qualities: maxHeight picks one, as probeDash does', async () => {
    const path = await dash('dash-qualities', ['-adaptation_sets', 'id=0,streams=v id=1,streams=a'], [
      '-map', '0:v', '-map', '0:v', '-map', '0:a', '-c', 'copy', '-c:v:1', 'libx264', '-preset', 'veryfast', '-s:v:1', '320x180', '-g:v:1', '60',
    ]);
    const url = genUrlOf(server, path);
    expect((await probeDash(url)).heights).toEqual([360, 180]);
    const low = await clipSection({ url, kind: 'dash', start: START, end: END, maxHeight: 200 });
    expect(low.info.height).toBe(180);
    expect((await clipSection({ url, kind: 'dash', start: START, end: END })).info.height).toBe(360);
  });

  it('a protected one is a DRM stop, before any segment is fetched', async () => {
    const path = await rewrite(await dash('dash-time', []), 'dash-time/protected.mpd', (mpd) =>
      mpd.replace(/(<AdaptationSet id="1"[^>]*>)/, '$1<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>'));
    const url = genUrlOf(server, path);
    server.resetLog();
    await expectCode(clipSection({ url, kind: 'dash', start: START, end: END }), 'drm');
    expect((await probeDash(url)).protected).toBe(true);
    await server.idle();
    expect(server.requests.map((q) => q.path.split('/').pop())).toEqual(['protected.mpd', 'protected.mpd']);
  });

  it('one that the server gives whole when asked for a part is refused', async () => {
    await dash('dash-single', ['-single_file', '1', '-global_sidx', '1']);
    const plain = await startFixtureServer({ range: false, mounts: { '/gen/': GEN } });
    try {
      await expectCode(clipSection({ url: genUrlOf(plain, 'dash-single/base.mpd'), kind: 'dash', start: START, end: END }), 'unsupported');
      await expectCode(clipSection({ url: genUrlOf(plain, 'dash-single/index.mpd'), kind: 'dash', start: START, end: END }), 'no-range');
    } finally {
      await plain.close();
    }
  });

  it('every address in a manifest passes the engine\'s checks, that of an index too', async () => {
    const asked: string[] = [];
    const mpd = `<MPD mediaPresentationDuration="PT120S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="0" bandwidth="1" width="640" height="360">
      <BaseURL>${genUrlOf(server, 'dash-single/index-stream0.mp4')}</BaseURL><SegmentBase indexRange="800-1200"/></Representation></AdaptationSet></Period></MPD>`;
    const fetchFn: typeof fetch = async (input) => {
      asked.push(String(input));
      return new Response(mpd, { headers: { 'content-type': 'application/dash+xml' } });
    };
    const url = 'https://media.example/index.mpd';
    const err = await expectCode(clipSection({ url, kind: 'dash', start: 1, end: 2 }, { fetchFn, refuseLocal: true }), 'blocked');
    expect(err.message).toBe(ENGINE_MSG.localAddress);
    expect(asked).toEqual([url]);
  });

  it('Mediabunny still tells where it put the media\'s own time', async () => {
    const input = new Input({ source: new UrlSource(server.url.replace(/\/$/, '') + '/roll/index.m3u8'), formats: HLS_FORMATS, formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
    try {
      await input.getTracks();
      // The window starts at its tenth segment or a later one, of 4 s each, and is counted from 0.
      expect(await mediaOffset(input)).toBeLessThanOrEqual(-40);
    } finally {
      input.dispose();
    }
  });
});

describe('clipSection: where an HLS cut stops reading on a low frame rate video', () => {
  /**
   * 2 fps, a keyframe and a segment mark every 6 s. In copy mode Mediabunny reads six frames past the first
   * frame at or after the cut, to place reordered frames: three seconds here, which can cross a mark. Its
   * packet reader then reads ahead of the copy by at least 8 packets plus the one it is fetching: up to
   * 4.5 s more here, and whether that arrives before the source closes depends on timing.
   */
  const PATH = 'hls-2fps/index.m3u8';
  /** Start of seg011. */
  const MARK = 66;
  const START_2FPS = 49;

  beforeAll(async () => {
    await mkdir(join(GEN, 'hls-2fps'), { recursive: true });
    await generate(PATH, [
      '-i', join(MEDIA, 'faststart.mp4'), '-r', '2', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '12',
      '-keyint_min', '12', '-sc_threshold', '0', '-c:a', 'aac', '-f', 'hls', '-hls_time', '6',
      '-hls_playlist_type', 'vod', '-hls_segment_filename', join(GEN, 'hls-2fps', 'seg%03d.m2ts'),
    ]);
    const lengths = [...(await readFile(join(GEN, PATH), 'utf8')).matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
    // The premise: segment n starts at 6n s, so seg011 starts at MARK.
    expect(lengths.slice(0, 12)).toEqual(Array(12).fill(6));
  }, 120_000);

  /** Segments of which any byte was sent. A request cancelled before its answer sent nothing. */
  async function segmentsRead(end: number): Promise<string[]> {
    server.resetLog();
    await clipSection({ url: genUrlOf(server, PATH), kind: 'hls', start: START_2FPS, end });
    await server.idle();
    const read = server.requests.filter((r) => r.bytes > 0 && r.path.endsWith('.m2ts')).map((r) => basename(r.path));
    return [...new Set(read)].sort();
  }

  it('reads into the next segment, and never the one after, when the cut ends six frames before its mark (a documented limit)', async () => {
    expect(await segmentsRead(MARK - 3)).toEqual(['seg000.m2ts', 'seg008.m2ts', 'seg009.m2ts', 'seg010.m2ts', 'seg011.m2ts']);
  });

  it('seven frames before its mark, only the read-ahead can reach the next segment, and never the one after', async () => {
    // Whether any of seg011 arrives depends on timing (none on a Windows desktop, some on the Linux runner).
    const read = await segmentsRead(MARK - 3.5);
    expect(read.filter((s) => s !== 'seg011.m2ts')).toEqual(['seg000.m2ts', 'seg008.m2ts', 'seg009.m2ts', 'seg010.m2ts']);
  });
});

describe('clipSection: a live window that slides between the probe and the copy', () => {
  // /roll/ lists five 4 s segments of hls-fmp4 with their media times kept: playlist time + 4 * first = source time.
  for (const path of ['/roll/index.m3u8', '/roll/master.m3u8']) {
    it(`${path}: the anchor keeps the clip on the selected frames, which it otherwise misses by a segment`, async () => {
      const url = server.url.replace(/\/$/, '') + path;
      const probe = await probeHls(url);
      const first = probe.endSequence - (probe.segments.length - 1);
      const anchor = { sequence: probe.endSequence, time: probe.segments.at(-1)! };
      // 10..18 s into the probe's window. Then a segment is published, and the oldest leaves the playlist.
      const from = 4 * first + 10;
      const to = from + 8;
      server.roll(1);
      const plain = await clipToFile('live-slide-plain', { url, kind: 'hls', start: 10, end: 18 });
      expect((await lib.frameCheck(plain.file, SOURCE, from, to, 30)).startErr).toBe(4 * 30);
      const { file } = await clipToFile('live-slide-anchored', { url, kind: 'hls', start: 10, end: 18, anchor });
      expect(await lib.frameCheck(file, SOURCE, from, to, 30)).toMatchObject({ frames: 240, startErr: 0, endErr: 0, gaps: 0 });
    });
  }

  it('a section whose start left the window before the copy is refused, not saved shorter', async () => {
    const url = server.url.replace(/\/$/, '') + '/roll/index.m3u8';
    const probe = await probeHls(url);
    const anchor = { sequence: probe.endSequence, time: probe.segments.at(-1)! };
    // 2..18 s into the probe's window; the window then moves on by one 4 s segment, past 2 s.
    server.roll(1);
    const err = await expectCode(clipSection({ url, kind: 'hls', start: 2, end: 18, anchor }), 'unknown');
    expect(err.message).toBe(ENGINE_MSG.liveMoved);
    // From 4 s on, the same move leaves every chosen frame listed: that one saves, frame-exact.
    const later = await probeHls(url);
    const at = { sequence: later.endSequence, time: later.segments.at(-1)! };
    const first = later.endSequence - (later.segments.length - 1);
    server.roll(1);
    const { file } = await clipToFile('live-slide-edge', { url, kind: 'hls', start: 4, end: 12, anchor: at });
    expect(await lib.frameCheck(file, SOURCE, 4 * first + 4, 4 * first + 12, 30)).toMatchObject({ frames: 240, startErr: 0, endErr: 0, gaps: 0 });
  });

  it('an anchor that the engine\'s own read of the playlist does not list is refused, not estimated', async () => {
    const url = server.url.replace(/\/$/, '') + '/roll/index.m3u8';
    const probe = await probeHls(url);
    const anchor = { sequence: probe.endSequence, time: probe.segments.at(-1)! };
    // The window moves on by more than its length, so even the anchor boundary has left it.
    server.roll(probe.segments.length + 1);
    const err = await expectCode(clipSection({ url, kind: 'hls', start: 10, end: 14, anchor }), 'unknown');
    expect(err.message).toBe(ENGINE_MSG.liveMoved);
  });

  it('video from an EXT-X-MEDIA rendition: the anchor names a playlist the copy does not read, so it is refused, not copied unmoved', async () => {
    const url = server.url.replace(/\/$/, '') + '/roll/rendition.m3u8';
    // The probe reads the variant's own playlist, as the controller's does.
    const probe = await probeHls(url);
    const anchor = { sequence: probe.endSequence, time: probe.segments.at(-1)! };
    server.roll(1);
    await expectCode(clipSection({ url, kind: 'hls', start: 10, end: 14, anchor }), 'unsupported');
    // The premise: the stream itself copies; only the anchor cannot be placed on it.
    const plain = await clipSection({ url, kind: 'hls', start: 10, end: 14 });
    expect(plain.blob.size).toBeGreaterThan(0);
  });
});

describe('clipSection: a playlist or file that only its length ties to the player', () => {
  it.each(['hls-ts/index.m3u8', 'hls-fmp4/index.m3u8', 'faststart.mp4'])('%s: copied at the length of the player, refused at another', async (path) => {
    const kind = path.endsWith('.mp4') ? 'mp4' as const : 'hls' as const;
    const req: EngineRequest = { url: urlOf(server, path), kind, start: 10, end: 14 };
    expect((await clipSection({ ...req, length: 120 })).blob.size).toBeGreaterThan(0);
    const e = await expectCode(clipSection({ ...req, length: 60 }), 'unsupported');
    expect(e.message).toBe(ENGINE_MSG.otherLength);
  });
});

describe('clipSection: failures', () => {
  it('cancel mid-way rejects with cancelled quickly', async () => {
    const ctrl = new AbortController();
    let abortedAt = 0;
    const p = clipSection(
      { url: urlOf(server, 'hls-ts/index.m3u8'), kind: 'hls', start: 10, end: 110 },
      {
        signal: ctrl.signal,
        onProgress: () => {
          if (!abortedAt) {
            abortedAt = Date.now();
            ctrl.abort();
          }
        },
      },
    );
    await expectCode(p, 'cancelled');
    expect(abortedAt).toBeGreaterThan(0);
    expect(Date.now() - abortedAt).toBeLessThan(1000);
  });

  it('a cancel that arrives while the finished copy is being ended rejects with cancelled', async () => {
    const ctrl = new AbortController();
    // endTracksAt reads the finished file back through Blob.slice, after the copy is over.
    const slice = Blob.prototype.slice;
    const spy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(function (this: Blob, ...args) {
      ctrl.abort();
      return slice.apply(this, args);
    });
    try {
      const req: EngineRequest = { url: urlOf(server, 'short.mp4'), kind: 'mp4', start: 0, end: 1 };
      await expectCode(clipSection(req, { signal: ctrl.signal }), 'cancelled');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels a held first fetch before the demuxer has a response', async () => {
    const ctrl = new AbortController();
    let stopped = false;
    const fetchFn: typeof fetch = async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('missing request signal');
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => {
          stopped = true;
          reject(signal.reason);
        }, { once: true });
        queueMicrotask(() => ctrl.abort());
      });
    };
    await expectCode(clipSection({ url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 1, end: 2 }, {
      signal: ctrl.signal, fetchFn,
    }), 'cancelled');
    expect(stopped).toBe(true);
  });

  it('an already aborted signal rejects with cancelled', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expectCode(clipSection({ url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 1, end: 2 }, { signal: ctrl.signal }), 'cancelled');
  });

  it('a server without Range support stops with no-range, or downloads it all when allowed', async () => {
    const plain = await startFixtureServer({ range: false });
    try {
      const req: EngineRequest = { url: urlOf(plain, 'moov-end.mp4'), kind: 'mp4', start: START, end: END };
      await expectCode(clipSection(req), 'no-range');
      const { result, file } = await clipToFile('moov-end-full', req, { allowFullDownload: true });
      await expectExactClip(file, result.blob);
    } finally {
      await plain.close();
    }
  });

  it('a small file from a server without Range support asks too, whatever its index layout (R1)', async () => {
    // About 2.4 MB each: under the old 8 MiB tolerance, over one 512 KiB read.
    const head = await generate('small-faststart.mp4', ['-i', join(MEDIA, 'faststart.mp4'), '-t', '20', '-c', 'copy', '-movflags', '+faststart']);
    const tail = await generate('small-moov-end.mp4', ['-i', join(MEDIA, 'moov-end.mp4'), '-t', '20', '-c', 'copy']);
    const plain = await startFixtureServer({ range: false, mounts: { '/gen/': GEN } });
    try {
      for (const file of [head, tail]) {
        const size = (await stat(file)).size;
        expect(size).toBeGreaterThan(MAX_RANGE_BYTES);
        expect(size).toBeLessThan(8 * 1024 * 1024);
        const req: EngineRequest = { url: genUrlOf(plain, basename(file)), kind: 'mp4', start: 1, end: 3 };
        await expectCode(clipSection(req), 'no-range');
        const whole = await clipSection(req, { allowFullDownload: true });
        expect(whole.blob.size).toBeGreaterThan(0);
      }
      // A file no bigger than one read asks too (R1): the server still sent the whole file for a section.
      const short = (await stat(join(MEDIA, 'short.mp4'))).size;
      expect(short).toBeLessThanOrEqual(MAX_RANGE_BYTES);
      plain.resetLog();
      await expectCode(clipSection({ url: urlOf(plain, 'short.mp4'), kind: 'mp4', start: 0, end: 1 }), 'no-range');
      await plain.idle();
      expect(plain.requests.map((r) => r.status)).toEqual([200]);
    } finally {
      await plain.close();
    }
  });

  /**
   * tiny.mp4 (ten seconds, under one read block) followed by a `free` box, so the file is exactly `size` bytes: a player
   * skips the box, and the frames stay tiny.mp4's.
   */
  async function paddedTiny(size: number): Promise<string> {
    const tiny = await readFile(join(MEDIA, 'tiny.mp4'));
    const box = new Uint8Array(size - tiny.length);
    new DataView(box.buffer).setUint32(0, box.length);
    box.set([0x66, 0x72, 0x65, 0x65], 4); // 'free'
    const file = join(GEN, `tiny-${size}.mp4`);
    await writeFile(file, new Uint8Array([...tiny, ...box]));
    return file;
  }

  it('tiny.mp4 and files of 524287, 524288 and 524289 bytes ask before a whole-file download, then cut 3–5 exactly (R1)', async () => {
    const tiny = join(MEDIA, 'tiny.mp4');
    // The encoder sets its size (FFmpeg's version and fonts differ between machines): it only has to leave room
    // below the smallest padded file for an 8-byte `free` box.
    const tinySize = (await stat(tiny)).size;
    expect(tinySize).toBeLessThanOrEqual(MAX_RANGE_BYTES - 1 - 8);
    const padded = [];
    for (const size of [MAX_RANGE_BYTES - 1, MAX_RANGE_BYTES, MAX_RANGE_BYTES + 1]) padded.push(await paddedTiny(size));
    const plain = await startFixtureServer({ range: false, mounts: { '/gen/': GEN } });
    try {
      const cases = [
        { name: 'tiny', size: tinySize, url: (s: FixtureServer) => urlOf(s, 'tiny.mp4') },
        ...padded.map((file) => ({ name: basename(file, '.mp4'), size: Number(/(\d+)\.mp4$/.exec(file)![1]), url: (s: FixtureServer) => genUrlOf(s, basename(file)) })),
      ];
      for (const c of cases) {
        expect((await stat(c.name === 'tiny' ? tiny : join(GEN, c.name + '.mp4'))).size, c.name).toBe(c.size);
        const req: EngineRequest = { url: c.url(plain), kind: 'mp4', start: 3, end: 5 };
        // Without the user's yes: one request for the first read, answered with the whole file, and refused.
        plain.resetLog();
        await expectCode(clipSection(req), 'no-range');
        await plain.idle();
        expect(plain.requests.map((r) => [r.range, r.status]), c.name).toEqual([[`bytes=0-${MAX_RANGE_BYTES - 1}`, 200]]);
        // With it: a two-second copy, frame-exact against tiny.mp4, that decodes cleanly.
        const { result, file } = await clipToFile(`no-range-${c.name}`, req, { allowFullDownload: true });
        const { frames, types, starts, errors } = await inspect(file);
        expect(errors, c.name).toBe('');
        expect(types, c.name).toEqual(expect.arrayContaining(['video', 'audio']));
        expect(frames, c.name).toBe(60);
        expect(await lib.frameCheck(file, tiny, 3, 5, 30), c.name).toMatchObject({ frames: 60, startErr: 0, endErr: 0, gaps: 0 });
        expect(Math.max(...starts) - Math.min(...starts), c.name).toBeLessThanOrEqual(FRAME);
        expect(Math.abs((await reread(result.blob)) - 2), c.name).toBeLessThanOrEqual(PAST_END);
        // The control: the same file from a server that honours Range is read in parts, with no question.
        server.resetLog();
        const ranged = await clipSection({ ...req, url: c.url(server) });
        expect(ranged.blob.size, c.name).toBeGreaterThan(0);
        await server.idle();
        expect(server.requests.length, c.name).toBeGreaterThan(0);
        expect(server.requests.every((r) => r.status === 206), c.name).toBe(true);
      }
    } finally {
      await plain.close();
    }
  });

  it('"download the whole file" works for a moov-at-end file larger than the default 64 MiB cache', async () => {
    // Eight loops of moov-end.mp4 (about 110 MB) with the index at the end: the tail is read first, then
    // the section near the start, about 100 MB back.
    const big = await generate('long-moov-end.mp4', ['-stream_loop', '7', '-i', join(MEDIA, 'moov-end.mp4'), '-c', 'copy']);
    expect((await stat(big)).size).toBeGreaterThan(96 * 1024 * 1024);
    const plain = await startFixtureServer({ range: false, mounts: { '/gen/': GEN } });
    try {
      const req: EngineRequest = { url: genUrlOf(plain, 'long-moov-end.mp4'), kind: 'mp4', start: START, end: END };
      const { result, file } = await clipToFile('long-moov-end-full', req, { allowFullDownload: true });
      await expectExactClip(file, result.blob);
    } finally {
      await plain.close();
    }
  });

  it('"download the whole file" is refused with too-large before the download when the file is over the limit', async () => {
    const plain = await startFixtureServer({ range: false });
    try {
      const req: EngineRequest = { url: urlOf(plain, 'moov-end.mp4'), kind: 'mp4', start: START, end: END };
      const total = (await stat(join(MEDIA, 'moov-end.mp4'))).size;
      const err = await expectCode(clipSection(req, { allowFullDownload: true, maxOutputBytes: total / 2 }), 'too-large');
      expect(err.message).toBe(ENGINE_MSG.wholeFileTooLarge); // its own sentence: a shorter range cannot help
      await plain.idle();
      const sent = plain.requests.reduce((n, r) => n + r.bytes, 0);
      expect(sent / total).toBeLessThan(0.5);
    } finally {
      await plain.close();
    }
  });

  it('a clip over the output limit stops with too-large while it is being built', async () => {
    // A media playlist has no BANDWIDTH, so there is no estimate: only the running count can stop it.
    server.resetLog();
    const limit = 3 * 1024 * 1024;
    const req: EngineRequest = { url: urlOf(server, 'hls-ts/index.m3u8'), kind: 'hls', start: 0, end: 110 };
    await expectCode(clipSection(req, { maxOutputBytes: limit }), 'too-large');
    await server.idle();
    const sent = server.requests.reduce((n, r) => n + r.bytes, 0);
    const section = await sizeOfPaths((await rendition('hls-ts/index.m3u8')).segments.map((s) => s.path));
    expect(sent).toBeLessThan(section / 2);
  });

  it('the output streams into Blob parts while the clip is built, never as one buffer at the end', async () => {
    // One ordered log of media fetches ('f') and sink writes ('w'). A clip collected in memory and
    // written out after the conversion would show no fetch after its first write.
    const log: string[] = [];
    const original = BlobSink.prototype.writeChunk;
    const write = vi.spyOn(BlobSink.prototype, 'writeChunk').mockImplementation(function (this: BlobSink, data, position) {
      log.push('w');
      return original.call(this, data, position);
    });
    const fetchFn: typeof fetch = (input, init) => {
      log.push('f');
      return fetch(input, init);
    };
    try {
      const req: EngineRequest = { url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 0, end: 110 };
      const { result } = await clipToFile('streamed', req, { fetchFn });
      expect(result.blob.size).toBeGreaterThan(9 * 1024 * 1024);
      expect(write.mock.calls.length).toBeGreaterThanOrEqual(10);
      for (const [data] of write.mock.calls) expect(data.byteLength).toBeLessThanOrEqual(1024 * 1024);
      expect(log.indexOf('w')).toBeGreaterThan(0);
      expect(log.lastIndexOf('f')).toBeGreaterThan(log.indexOf('w'));
    } finally {
      write.mockRestore();
    }
  });

  it('a dead port rejects with network', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    await expectCode(clipSection({ url: `http://127.0.0.1:${port}/faststart.mp4`, kind: 'mp4', start: START, end: END }), 'network');
  });

  it('HTTP 401, 403, 404 and 410 are refused (retrying cannot help); 5xx stays a network error', async () => {
    for (const status of [401, 403, 404, 410]) {
      const fetchFn: typeof fetch = async () => new Response('no', { status });
      const err = await expectCode(clipSection({ url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 1, end: 2 }, { fetchFn }), 'refused');
      expect(err.message).toMatch(/refused/);
    }
    await expectCode(clipSection({ url: urlOf(server, 'missing.mp4'), kind: 'mp4', start: 1, end: 2 }), 'refused');
    const fetchFn: typeof fetch = async () => new Response('busy', { status: 503 });
    await expectCode(clipSection({ url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 1, end: 2 }, { fetchFn }), 'network');
  });

  it('progress moves while the index is still being read', async () => {
    // The second read starts once the first block is in, long before a frame can be copied.
    const seen: number[] = [];
    let reads = 0;
    let early = 0;
    const fetchFn: typeof fetch = async (input, init) => {
      if (++reads === 2) early = seen.length;
      await new Promise((ok) => setTimeout(ok, 120));
      return fetch(input, init);
    };
    await clipSection({ url: urlOf(server, 'moov-end.mp4'), kind: 'mp4', start: START, end: END }, { fetchFn, onProgress: (p) => seen.push(p) });
    expect(early).toBeGreaterThan(0);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThan(0.2);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(1);
  });

  it('progress is throttled and ends with 1', async () => {
    const calls: number[] = [];
    const times: number[] = [];
    await clipSection(
      { url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 0, end: 110 },
      { onProgress: (f) => (calls.push(f), times.push(Date.now())) },
    );
    expect(calls.at(-1)).toBe(1);
    for (let i = 1; i < times.length - 1; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(99);
  });
});

describe('the end of the cut', () => {
  // short.mp4 is encoded straight from the lavfi sources (see gen-media.mjs), so its video starts at 0 with
  // any ffmpeg version, and a keyframe-to-keyframe clip of it (0 to 2 s) has no edit list on its video track.
  const SHORT = join(MEDIA, 'short.mp4');

  async function shortClip(): Promise<Uint8Array<ArrayBuffer>> {
    const { result } = await clipToFile('short-0-2', { url: urlOf(server, 'short.mp4'), kind: 'mp4', start: 0, end: 2 });
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    expect(movieTiming(bytes).tracks.find((t) => t.handler === 'vide')!.edits).toBeNull();
    return bytes;
  }

  /** `bytes` ended at `seconds`, through a sink capped at `limit`. */
  async function ended(bytes: Uint8Array, seconds: number, limit = Infinity): Promise<Uint8Array<ArrayBuffer>> {
    const sink = new BlobSink(limit, () => new Error('too large'));
    sink.write(bytes, 0);
    await endTracksAt(sink, seconds);
    return new Uint8Array(await sink.blob('video/mp4').arrayBuffer());
  }

  /** Every track ends at `seconds`, and a player shows exactly the first frames of `source` up to there. */
  async function expectEndsAt(bytes: Uint8Array<ArrayBuffer>, name: string, seconds: number, source: string): Promise<void> {
    const m = movieTiming(bytes);
    const limit = seconds * m.timescale;
    expect(m.duration).toBe(limit);
    for (const t of m.tracks) expect({ handler: t.handler, tkhd: t.duration, edits: editsLength(t) }).toEqual({ handler: t.handler, tkhd: limit, edits: limit });
    const file = join(OUT, name + '.mp4');
    await writeFile(file, bytes);
    const { frames, errors } = await inspect(file);
    expect(errors).toBe('');
    expect(frames).toBe(seconds * 30);
    expect(await lib.frameHashes(file)).toEqual((await lib.frameHashes(source, ['-t', String(seconds + 1)])).slice(0, seconds * 30));
    // Mediabunny still reads both tracks. Its duration counts packets and ignores the edit's end.
    await reread(new Blob([bytes]));
  }

  it('a track without an edit list gets one, so frames after the end are hidden', async () => {
    const bytes = await shortClip();
    const out = await ended(bytes, 1);
    expect(out.length).toBe(bytes.length + 36); // one edts box added, for the video
    await expectEndsAt(out, 'short-0-1-added', 1, SHORT);
  });

  it('existing edit lists are cut in place: the file does not grow', async () => {
    const once = await ended(await shortClip(), 1.5);
    expect(movieTiming(once).tracks.every((t) => t.edits)).toBe(true);
    const out = await ended(once, 1);
    expect(out.length).toBe(once.length);
    await expectEndsAt(out, 'short-0-1-in-place', 1, SHORT);
  });

  it('a keyframe clip of the stream-copied fixture ends on the right frame, whichever way it needs', async () => {
    // Whether this clip's video has an edit list depends on the ffmpeg that made faststart.mp4.
    const { result } = await clipToFile('kf-0-4', { url: urlOf(server, 'faststart.mp4'), kind: 'mp4', start: 0, end: 4 });
    await expectEndsAt(await ended(new Uint8Array(await result.blob.arrayBuffer()), 2), 'kf-0-2', 2, SOURCE);
  });

  it('a clip that can only end on time with an edit list past the size cap is refused as too large', async () => {
    // Returning it as it is would give a clip that plays past its end.
    const bytes = await shortClip();
    await expect(ended(bytes, 1, bytes.length + 8)).rejects.toThrow('too large');
  });

  it('a file already within the length is left as it is', async () => {
    const bytes = await shortClip();
    expect(await ended(bytes, 2)).toEqual(bytes);
  });
});

describe('hasProtectedKey', () => {
  it('flags every key method but NONE', () => {
    expect(hasProtectedKey('#EXT-X-KEY:METHOD=NONE')).toBe(false);
    expect(hasProtectedKey('#EXT-X-KEY:METHOD=AES-128,URI="k.bin"')).toBe(true);
    expect(hasProtectedKey('#EXTM3U\r\n  #EXT-X-KEY:METHOD=AES-128,URI="k.bin"\r\n')).toBe(true);
    expect(hasProtectedKey('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"')).toBe(true);
    expect(hasProtectedKey('#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES-CTR,URI="data:x"')).toBe(true);
    expect(hasProtectedKey('#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"')).toBe(true);
  });
});
