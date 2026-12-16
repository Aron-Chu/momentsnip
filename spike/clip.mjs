// Section clip by stream copy (no decode/encode): Mediabunny Conversion with trim + copy.
// Works for progressive MP4 (any moov position) and HLS (TS or fMP4 segments, master playlists).
import {
  Input, Output, Conversion, UrlSource, BufferTarget, StreamTarget, Mp4OutputFormat,
  HLS_FORMATS, MP4, QTFF, desc,
} from 'mediabunny';

/**
 * @param {string} url  media URL (.mp4 or .m3u8)
 * @param {number} start seconds
 * @param {number} end seconds
 * @param {object} [o]
 * @param {'expand'|'shrink'} [o.boundaryPolicy]
 * @param {number} [o.maxHeight] pick highest variant with height <= maxHeight (HLS)
 * @param {WritableStream} [o.writable] stream output instead of buffering
 * @param {(p:number,t:number)=>void} [o.onProgress]
 * @param {AbortSignal} [o.signal]
 * @param {RequestInit} [o.requestInit]
 */
export async function clipSection(url, start, end, o = {}) {
  const isHls = /\.m3u8(\?|$)/i.test(url);
  const source = new UrlSource(url, {
    requestInit: o.requestInit,          // e.g. { credentials: 'include', headers: {...} }
    parallelism: o.parallelism ?? 2,     // default 2
    maxCacheSize: o.maxCacheSize,        // default 64 MiB
    getRetryDelay: (n) => (n < 3 ? 0.5 * 2 ** n : null), // finite retries (default never gives up)
    fetchFn: o.fetchFn,
  });
  const input = new Input({ source, formats: isHls ? HLS_FORMATS : [MP4, QTFF] });
  if (o.signal) o.signal.addEventListener('abort', () => input.dispose(), { once: true });

  const target = o.writable ? new StreamTarget(o.writable, { chunked: true, chunkSize: 1 << 20 }) : new BufferTarget();
  // fastStart 'in-memory' => moov at start, all media held in RAM; 'fragmented' => streamable fMP4.
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: o.fastStart ?? (o.writable ? 'fragmented' : 'in-memory') }),
    target,
  });

  // Variant selection: choose the video track explicitly; its pairable audio is chosen from it.
  const video = await input.getPrimaryVideoTrack(o.maxHeight
    ? {
      filter: async (t) => (await t.getDisplayHeight()) <= o.maxHeight,
      sortBy: async (t) => [desc(await t.getDisplayHeight()), desc(await t.getBitrate())],
    }
    : { sortBy: async (t) => [desc(await t.getDisplayHeight()), desc(await t.getBitrate())] });
  const audio = video ? await video.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();

  const conversion = await Conversion.init({
    input, output,
    tracks: 'all',
    video: (t) => (t === video ? {} : { discard: true }),
    audio: (t) => (t === audio ? {} : { discard: true }),
    trim: { start, end },
    copy: { mode: 'forced', boundaryPolicy: o.boundaryPolicy ?? 'expand', shiftTolerance: o.shiftTolerance ?? 0 },
    showWarnings: false,
  });
  if (!conversion.isValid) {
    throw new Error('invalid conversion: ' + JSON.stringify(conversion.discardedTracks.map((d) => d.reason)));
  }
  if (o.onProgress) conversion.onProgress = o.onProgress;
  if (o.signal) o.signal.addEventListener('abort', () => conversion.cancel(), { once: true });
  await conversion.execute();
  const info = {
    format: (await input.getFormat()).name,
    videoHeight: video ? await video.getDisplayHeight() : null,
    videoCodec: video ? await video.getCodec() : null,
    audioCodec: audio ? await audio.getCodec() : null,
    live: video ? await video.isLive() : null,
    utilized: conversion.utilizedTracks.map((t) => t.type),
  };
  input.dispose();
  return { buffer: o.writable ? null : target.buffer, info };
}
