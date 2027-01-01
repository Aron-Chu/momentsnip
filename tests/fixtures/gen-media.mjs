// Generates the test media into tests/fixtures/media/ (gitignored) with ffmpeg/ffprobe from PATH.
// Only missing outputs are produced, unless the media was made by a different version of this
// file: then everything is regenerated (see .generator-stamp). Run directly to generate everything and print sizes:
//   node tests/fixtures/gen-media.mjs
// ffmpeg always runs with cwd = media folder and relative paths, so no drive letters reach filtergraphs.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MEDIA_DIR = join(HERE, 'media');

const Q = ['-hide_banner', '-loglevel', 'error', '-y'];
const GOP = ['-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*2)'];
const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', ...GOP];
const AAC = ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'];
const HLS_VOD = ['-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod'];

// Fonts tried for the burned-in timecode; plain testsrc2 if none exists or drawtext fails.
const FONTS = [
  'C:/Windows/Fonts/consola.ttf',
  'C:/Windows/Fonts/arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  '/usr/share/fonts/dejavu/DejaVuSansMono.ttf',
  '/System/Library/Fonts/Supplemental/Courier New.ttf',
  '/Library/Fonts/Arial.ttf',
];

function run(cmd, args) {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { cwd: MEDIA_DIR, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => fail(new Error(`${cmd} could not start (is it on PATH?): ${e.message}`)));
    p.on('close', (code) => (code === 0 ? ok(out) : fail(new Error(`${cmd} ${args.join(' ')}\nexit ${code}: ${err.trim()}`))));
  });
}
const ffmpeg = (...args) => run('ffmpeg', [...Q, ...args]);

const have = (...files) => files.every((f) => existsSync(join(MEDIA_DIR, f)));

/** Writes `file` via a temp name so an interrupted run never leaves a file that looks complete. */
async function atomicMp4(file, args) {
  const tmp = file.replace(/\.mp4$/, '.part.mp4');
  await ffmpeg(...args, tmp);
  await rename(join(MEDIA_DIR, tmp), join(MEDIA_DIR, file));
}

/** RFC 6381 codecs string from ffprobe, e.g. "avc1.64001e,mp4a.40.2". */
export async function probeCodecs(file) {
  const json = JSON.parse(
    await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,profile,level', '-of', 'json', file]),
  );
  const out = [];
  for (const s of json.streams ?? []) {
    if (s.codec_name === 'h264') {
      const profile = { High: '6400', Main: '4d40', Baseline: '4200', 'Constrained Baseline': '42e0' }[s.profile] ?? '6400';
      out.push(`avc1.${profile}${Number(s.level).toString(16).padStart(2, '0')}`);
    } else if (s.codec_name === 'aac') {
      out.push(s.profile === 'HE-AAC' ? 'mp4a.40.5' : 'mp4a.40.2');
    }
  }
  return out.join(',');
}

// Pitch steps every 10 s (330, 440, 550, 660 Hz, repeating) so A/V sync is audible against the timecode.
const AUDIO_SRC = "aevalsrc=exprs=0.3*sin(2*PI*(330+110*mod(floor(t/10)\\,4))*t):s=48000:c=stereo";
/** Test pattern and tone, both starting at 0. */
const LAVFI = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', AUDIO_SRC];

// ffmpeg 6.1 and 8.0 write source.mkv's audio from -21 ms (its AAC priming), and when they read it they move
// every stream up by those 21 ms, so an MP4 made from it starts its video late: 21 ms after a copy, one frame
// after a re-encode. -copyts keeps the video at 0 and the trim drops the priming, so the MP4s below start
// both tracks at 0 with every version. ffmpeg 9 writes the audio from 0; there, both change nothing.
const FROM_SOURCE = ['-copyts', '-i', 'source.mkv'];
const AUDIO_FROM_0 = ['-af', 'atrim=start=0', ...AAC];

async function source() {
  if (have('source.mkv')) return;
  const base = [...LAVFI, '-t', '120'];
  const enc = [...H264, ...AAC];
  for (const font of FONTS.filter((f) => existsSync(f))) {
    const fontfile = font.replace(/[\\:]/g, '\\$&');
    const vf =
      `drawtext=fontfile='${fontfile}':text='%{pts\\:hms}':x=16:y=16:fontsize=40:` +
      'fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8';
    try {
      await ffmpeg(...base, '-vf', vf, ...enc, 'source.part.mkv');
      await rename(join(MEDIA_DIR, 'source.part.mkv'), join(MEDIA_DIR, 'source.mkv'));
      return;
    } catch (e) {
      console.warn(`drawtext with ${font} failed, trying next: ${String(e.message).split('\n').pop()}`);
    }
  }
  console.warn('no usable font: source has no burned-in timecode');
  await ffmpeg(...base, ...enc, 'source.part.mkv');
  await rename(join(MEDIA_DIR, 'source.part.mkv'), join(MEDIA_DIR, 'source.mkv'));
}

async function hls(dir, args) {
  await rm(join(MEDIA_DIR, dir), { recursive: true, force: true });
  await mkdir(join(MEDIA_DIR, dir), { recursive: true });
  await ffmpeg(...args);
}

/** Parses a media playlist into header lines and [EXTINF, URI] pairs. */
function splitPlaylist(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const header = [];
  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXTINF:')) segments.push([line, lines[++i]]);
    else if (segments.length === 0) header.push(line);
  }
  return { header, segments };
}

const STEPS = [
  ['faststart.mp4', () => atomicMp4('faststart.mp4', [...FROM_SOURCE, '-c:v', 'copy', ...AUDIO_FROM_0, '-movflags', '+faststart'])],
  // ffmpeg's default MP4 layout writes moov after mdat.
  ['moov-end.mp4', () => atomicMp4('moov-end.mp4', [...FROM_SOURCE, '-c:v', 'copy', ...AUDIO_FROM_0])],
  [
    'hls-ts/index.m3u8',
    () => hls('hls-ts', ['-i', 'source.mkv', '-c', 'copy', ...HLS_VOD, '-hls_segment_filename', 'hls-ts/seg%03d.ts', 'hls-ts/index.m3u8']),
  ],
  [
    // Its playlist is named too: the other playlists use its init file and segments, not the playlist itself.
    ['hls-fmp4/index.m3u8', 'hls-fmp4/codecs.json'],
    async () => {
      await hls('hls-fmp4', [
        '-i', 'source.mkv', '-c', 'copy', ...HLS_VOD, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', 'hls-fmp4/seg%03d.m4s', 'hls-fmp4/index.m3u8',
      ]);
      const codecs = await probeCodecs('source.mkv');
      const json = { codecs, mime: `video/mp4; codecs="${codecs}"` };
      await writeFile(join(MEDIA_DIR, 'hls-fmp4/codecs.json'), JSON.stringify(json, null, 2) + '\n');
    },
  ],
  [
    'hls-master/master.m3u8',
    async () => {
      await rm(join(MEDIA_DIR, 'hls-master'), { recursive: true, force: true });
      await mkdir(join(MEDIA_DIR, 'hls-master/180p'), { recursive: true });
      await cp(join(MEDIA_DIR, 'hls-ts'), join(MEDIA_DIR, 'hls-master/360p'), { recursive: true });
      await ffmpeg(
        '-i', 'source.mkv', '-vf', 'scale=320:180', ...H264, '-c:a', 'aac', '-b:a', '64k', '-ac', '2', ...HLS_VOD,
        '-hls_segment_filename', 'hls-master/180p/seg%03d.ts', 'hls-master/180p/index.m3u8',
      );
      const c360 = await probeCodecs('hls-master/360p/seg000.ts');
      const c180 = await probeCodecs('hls-master/180p/seg000.ts');
      const master = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        `#EXT-X-STREAM-INF:BANDWIDTH=900000,AVERAGE-BANDWIDTH=800000,RESOLUTION=640x360,CODECS="${c360}"`,
        '360p/index.m3u8',
        `#EXT-X-STREAM-INF:BANDWIDTH=300000,AVERAGE-BANDWIDTH=250000,RESOLUTION=320x180,CODECS="${c180}"`,
        '180p/index.m3u8',
        '',
      ];
      await writeFile(join(MEDIA_DIR, 'hls-master/master.m3u8'), master.join('\n'));
    },
  ],
  [
    'hls-aes/index.m3u8',
    async () => {
      await rm(join(MEDIA_DIR, 'hls-aes'), { recursive: true, force: true });
      await mkdir(join(MEDIA_DIR, 'hls-aes'), { recursive: true });
      await writeFile(join(MEDIA_DIR, 'hls-aes/key.bin'), randomBytes(16));
      // key info file: URI written into the playlist, then the local key path (relative to cwd).
      await writeFile(join(MEDIA_DIR, 'hls-aes.keyinfo'), 'key.bin\nhls-aes/key.bin\n');
      try {
        await ffmpeg(
          '-i', 'source.mkv', '-c', 'copy', ...HLS_VOD, '-hls_key_info_file', 'hls-aes.keyinfo',
          '-hls_segment_filename', 'hls-aes/seg%03d.ts', 'hls-aes/index.m3u8',
        );
      } finally {
        await rm(join(MEDIA_DIR, 'hls-aes.keyinfo'), { force: true });
      }
    },
  ],
  [
    'hls-sample-aes/index.m3u8',
    async () => {
      const { header, segments } = splitPlaylist(await readFile(join(MEDIA_DIR, 'hls-ts/index.m3u8'), 'utf8'));
      const key =
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fixture",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"';
      const body = segments.flatMap(([inf, uri]) => [inf, `../hls-ts/${uri}`]);
      await mkdir(join(MEDIA_DIR, 'hls-sample-aes'), { recursive: true });
      await writeFile(join(MEDIA_DIR, 'hls-sample-aes/index.m3u8'), [...header, key, ...body, '#EXT-X-ENDLIST', ''].join('\n'));
    },
  ],
  [
    'hls-live/index.m3u8',
    async () => {
      // A frozen moment of a sliding window: 5 fMP4 segments from sequence 10, no ENDLIST, no PLAYLIST-TYPE.
      // fMP4 (not TS) so the tiny MSE player can play it on live.html.
      const { header, segments } = splitPlaylist(await readFile(join(MEDIA_DIR, 'hls-fmp4/index.m3u8'), 'utf8'));
      const target = header.find((l) => l.startsWith('#EXT-X-TARGETDURATION')) ?? '#EXT-X-TARGETDURATION:4';
      const lines = ['#EXTM3U', '#EXT-X-VERSION:7', target, '#EXT-X-MEDIA-SEQUENCE:10', '#EXT-X-MAP:URI="../hls-fmp4/init.mp4"'];
      for (const [inf, uri] of segments.slice(10, 15)) lines.push(inf, `../hls-fmp4/${uri}`);
      await mkdir(join(MEDIA_DIR, 'hls-live'), { recursive: true });
      await writeFile(join(MEDIA_DIR, 'hls-live/index.m3u8'), lines.join('\n') + '\n');
    },
  ],
  [
    // Segments named .mp4, as many sites have them: each alone looks like a file to copy, and is not one.
    ['dash/index.mpd', 'dash/protected.mpd'],
    async () => {
      await rm(join(MEDIA_DIR, 'dash'), { recursive: true, force: true });
      await mkdir(join(MEDIA_DIR, 'dash'), { recursive: true });
      await ffmpeg(
        '-i', 'faststart.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', '-seg_duration', '4',
        '-init_seg_name', 'init-$RepresentationID$.mp4', '-media_seg_name', 'part-$RepresentationID$-$Number$.mp4', '-f', 'dash', 'dash/index.mpd',
      );
      // The same, said to be protected.
      const mpd = await readFile(join(MEDIA_DIR, 'dash/index.mpd'), 'utf8');
      const key = '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>';
      await writeFile(join(MEDIA_DIR, 'dash/protected.mpd'), mpd.replace(/(<AdaptationSet[^>]*>)/, '$1' + key));
    },
  ],
  [
    'tiny.mp4',
    () => atomicMp4('tiny.mp4', [...FROM_SOURCE, '-t', '10', '-vf', 'scale=160:90', ...H264, ...AUDIO_FROM_0, '-movflags', '+faststart']),
  ],
  // No sound: the bar has a note about such a file, so a note can be tested with a save of a second.
  ['silent.mp4', () => atomicMp4('silent.mp4', ['-i', 'tiny.mp4', '-an', '-c', 'copy', '-movflags', '+faststart'])],
  [
    ['hls-silent/index.m3u8', 'hls-silent/codecs.json'],
    async () => {
      await hls('hls-silent', [
        '-i', 'silent.mp4', '-c', 'copy', ...HLS_VOD, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', 'hls-silent/seg%03d.m4s', 'hls-silent/index.m3u8',
      ]);
      const codecs = await probeCodecs('silent.mp4');
      await writeFile(join(MEDIA_DIR, 'hls-silent/codecs.json'), JSON.stringify({ codecs, mime: `video/mp4; codecs="${codecs}"` }) + '\n');
    },
  ],
  // Encoded from the lavfi sources, not from source.mkv, so its video starts at 0 with every ffmpeg version.
  ['short.mp4', () => atomicMp4('short.mp4', [...LAVFI, '-t', '3', ...H264, ...AAC, '-movflags', '+faststart'])],
];

const STAMP = '.generator-stamp';

/** The version stamp of a generator source: any change to this file's parameters changes it. */
export function generatorStamp(sourceText) {
  return createHash('sha256').update(sourceText.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

/** True when `dir` holds media stamped by the generator whose stamp is `stamp`. */
export function stampMatches(dir, stamp) {
  try {
    return readFileSync(join(dir, STAMP), 'utf8').trim() === stamp;
  } catch {
    return false;
  }
}

/** True when every file a playlist under `dir` refers to (segments, init maps, keys, variants) exists. */
export function playlistsComplete(dir) {
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.m3u8') ? [join(d, e.name)] : []));
  try {
    return walk(dir).every((list) =>
      readFileSync(list, 'utf8')
        .split(/\r?\n/)
        .flatMap((l) => (l.startsWith('#') ? [...l.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]) : l.trim() ? [l.trim()] : []))
        .every((ref) => /^[a-z][a-z0-9+.-]*:/i.test(ref) || existsSync(join(dirname(list), ref))),
    );
  } catch {
    return false;
  }
}

/**
 * Generates whatever is missing (everything, after a generator change) and returns the absolute media folder.
 * `dir`, `steps` and `prepare` are for unit tests only: the real steps always write MEDIA_DIR.
 */
export async function ensureFixtures({ dir = MEDIA_DIR, steps = STEPS, prepare = source } = {}) {
  const stamp = generatorStamp(await readFile(fileURLToPath(import.meta.url), 'utf8'));
  // A playlist whose segment is gone (a half-deleted folder) cannot be repaired step by step: start over.
  if (!stampMatches(dir, stamp) || !playlistsComplete(dir)) await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  // A step names the file it makes, or every file it makes that nothing else checks; any one gone runs it again.
  const missing = steps.filter(([out]) => [out].flat().some((o) => !existsSync(join(dir, o))));
  if (missing.length > 0) {
    await prepare();
    for (const [, make] of missing) await make();
  }
  // Written last, so an interrupted run regenerates next time.
  await writeFile(join(dir, STAMP), stamp + '\n');
  return dir;
}

async function sizeOf(path) {
  const s = await stat(path);
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const name of await readdir(path)) total += await sizeOf(join(path, name));
  return total;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t0 = performance.now();
  const dir = await ensureFixtures();
  const names = (await readdir(dir)).sort();
  for (const name of names) {
    const bytes = await sizeOf(join(dir, name));
    console.log(`${name.padEnd(18)} ${(bytes / 1024).toFixed(0).padStart(8)} KB`);
  }
  console.log(`media in ${dir} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
}
