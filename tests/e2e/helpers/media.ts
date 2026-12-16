/** ffprobe / ffmpeg checks on downloaded clips (ffmpeg and ffprobe must be on PATH, as for the fixtures). */
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface StreamInfo {
  type: 'video' | 'audio' | string;
  codec: string;
  /** Seconds, NaN when the container does not say. */
  duration: number;
  /** Frames per second for video, 0 otherwise. */
  fps: number;
}

export interface MediaInfo {
  format: string;
  duration: number;
  streams: StreamInfo[];
  video: StreamInfo | undefined;
  audio: StreamInfo | undefined;
}

export function probeFile(file: string): MediaInfo {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,duration,r_frame_rate', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  const j = JSON.parse(out) as {
    format: { format_name: string; duration?: string };
    streams: { codec_type: string; codec_name: string; duration?: string; r_frame_rate?: string }[];
  };
  const streams = j.streams.map((s) => {
    const [n, d] = (s.r_frame_rate ?? '0/1').split('/').map(Number);
    return { type: s.codec_type, codec: s.codec_name, duration: Number(s.duration ?? NaN), fps: d ? n! / d : 0 };
  });
  return {
    format: j.format.format_name,
    duration: Number(j.format.duration ?? NaN),
    streams,
    video: streams.find((s) => s.type === 'video'),
    audio: streams.find((s) => s.type === 'audio'),
  };
}

function decodeRaw(file: string): SpawnSyncReturns<string> {
  return spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-i', file, '-f', 'null', '-'], {
    encoding: 'utf8',
  });
}

/** An error line without its context address ("0x5d1b..." on Linux, bare hex on Windows): "[opus @ 0x5d1b...] x" becomes "[opus] x". */
const unaddressed = (line: string): string => line.replace(/ @ (?:0x)?[0-9a-f]+\]/i, ']').trim();

let selfNoise: string[] | undefined;

/**
 * What this ffmpeg reports when it decodes an Opus WebM that it made itself. ffmpeg 6.1 and 9.0 report
 * nothing; ffmpeg 8.0 reports "Error parsing Opus packet header." once at the end of any Opus WebM, and
 * still decodes the same samples as 6.1 and 9.0.
 */
function ffmpegSelfNoise(): string[] {
  if (selfNoise) return selfNoise;
  const dir = mkdtempSync(join(tmpdir(), 'pc-opus-'));
  try {
    const ref = join(dir, 'ref.webm');
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1:r=48000', '-ac', '2', '-c:a', 'libopus', ref]);
    const r = decodeRaw(ref);
    if (r.status !== 0) throw new Error(`ffmpeg could not decode its own Opus WebM: ${r.stderr}`);
    selfNoise = r.stderr.split(/\r?\n/).map(unaddressed).filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return selfNoise;
}

/**
 * Decodes every frame of every stream. Returns the decoded duration (from the last
 * progress `out_time`) and ffmpeg's error output, which is empty for a clean file. Lines this
 * ffmpeg also reports for its own Opus WebM (ffmpegSelfNoise) are left out, each at most as
 * many times as it reports them there. With an ffmpeg that reports such a line (8.0), a fault
 * therefore shows only if it adds a line of its own; a corrupted Opus packet does.
 */
export function decodeFile(file: string): { seconds: number; errors: string } {
  const r = decodeRaw(file);
  if (r.status !== 0) return { seconds: 0, errors: r.stderr || `ffmpeg exit ${r.status}` };
  const times = [...r.stdout.matchAll(/out_time_us=(\d+)/g)].map((m) => Number(m[1]) / 1e6);
  const seconds = times.length ? times[times.length - 1]! : 0;
  // Nothing reported, nothing to compare: a clean decode never builds the Opus reference.
  if (!r.stderr.trim()) return { seconds, errors: '' };
  const noise = [...ffmpegSelfNoise()];
  const errors = r.stderr.split(/\r?\n/).filter((line) => {
    const i = noise.indexOf(unaddressed(line));
    if (i < 0) return line.trim() !== '';
    noise.splice(i, 1);
    return false;
  });
  return { seconds, errors: errors.join('\n').trim() };
}

/** Loudest sample of the audio track in dBFS (-91 is digital silence). */
export function maxVolumeDb(file: string): number {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
  });
  const m = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(r.stderr);
  if (!m) throw new Error(`volumedetect found no audio in ${file}:\n${r.stderr.slice(-800)}`);
  return m[1] === '-inf' ? -Infinity : Number(m[1]);
}

/** One md5 per decoded video frame, in presentation order (edit lists applied, no frame dropped or repeated). */
export function frameHashes(file: string): string[] {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`framemd5 of ${file} failed: ${r.stderr}`);
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',').pop()!.trim());
}

const sourceHashes = new Map<string, string[]>();

/**
 * Where a clip's frames sit in `source` (a stream copy of the same encode, so decoded frames are
 * bit-identical): the source time of its first and last frame, and whether every frame in between
 * follows its predecessor in the source. Times are frame index / fps.
 */
export function locateInSource(clip: string, source: string, fps = 30): { first: number; last: number; frames: number; contiguous: boolean } {
  let src = sourceHashes.get(source);
  if (!src) sourceHashes.set(source, (src = frameHashes(source)));
  const index = new Map<string, number>();
  src.forEach((h, i) => index.set(h, i));
  const got = frameHashes(clip).map((h) => index.get(h) ?? -1);
  if (got.length === 0) throw new Error(`${clip} has no video frames`);
  const missing = got.filter((i) => i < 0).length;
  if (missing) throw new Error(`${missing} of ${got.length} frames of ${clip} are not frames of ${source}`);
  const contiguous = got.every((i, k) => k === 0 || i === got[k - 1]! + 1);
  return { first: got[0]! / fps, last: got[got.length - 1]! / fps, frames: got.length, contiguous };
}
