import { describe, expect, it } from 'vitest';
import { clipFilename, slugify, timeToken } from '../../src/shared/filename';

describe('timeToken', () => {
  it('writes minutes and seconds, hours when needed', () => {
    expect(timeToken(270)).toBe('4m30s');
    expect(timeToken(300)).toBe('5m00s');
    expect(timeToken(5)).toBe('0m05s');
    expect(timeToken(3723)).toBe('1h02m03s');
    expect(timeToken(269.6)).toBe('4m29.600s');
    expect(timeToken(59.9999)).toBe('1m00s');
    expect(timeToken(3600.002)).toBe('1h00m00.002s');
    expect(clipFilename({title: 'X', start: 27.662, end: 33.645, ext: 'mp4'}))
      .toBe('clip-x-0m27.662s-0m33.645s.mp4');
  });
  it('survives odd input', () => {
    expect(timeToken(NaN)).toBe('0m00s');
    expect(timeToken(-4)).toBe('0m00s');
    expect(timeToken(Infinity)).toBe('0m00s');
  });
});

describe('slugify', () => {
  it('folds, lowercases and dashes', () => {
    expect(slugify('My Stream: Best Bits!')).toBe('my-stream-best-bits');
    expect(slugify('Café Crème — Ünïcode')).toBe('cafe-creme-unicode');
    expect(slugify('Straße Øre')).toBe('strasse-ore');
  });
  it('strips characters illegal on Windows and macOS', () => {
    const s = slugify('a<b>c:d"e/f\\g|h?i*j\u0001k');
    expect(s).toBe('a-b-c-d-e-f-g-h-i-j-k');
    expect(s).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
  });
  it('keeps letters from other scripts', () => {
    expect(slugify('東京 ライブ')).toBe('東京-ライブ');
    expect(slugify('हिन्दी समाचार')).toBe('हिन्दी-समाचार');
    expect(slugify('தமிழ்')).toBe('தமிழ்');
  });
  it('trims to 60 characters without a trailing dash', () => {
    const s = slugify('word '.repeat(40));
    expect(s.length).toBeLessThanOrEqual(60);
    expect(s.endsWith('-')).toBe(false);
  });
  it('falls back to "video"', () => {
    expect(slugify('')).toBe('video');
    expect(slugify('   !!! ... ')).toBe('video');
    expect(slugify('🎮🎮')).toBe('video');
    expect(slugify(undefined as unknown as string)).toBe('video');
  });
  it('avoids reserved Windows names', () => {
    expect(slugify('CON')).toBe('con-video');
    expect(slugify('lpt1')).toBe('lpt1-video');
    expect(slugify('Console')).toBe('console');
  });
});

describe('clipFilename', () => {
  it('builds the documented name', () => {
    expect(clipFilename({ title: 'My Stream', start: 270, end: 300, ext: 'mp4' })).toBe('clip-my-stream-4m30s-5m00s.mp4');
    expect(clipFilename({ title: '', start: 0, end: 30, ext: '.WebM' })).toBe('clip-video-0m00s-0m30s.webm');
  });
  it('never produces an empty or unsafe name', () => {
    const name = clipFilename({ title: '../../etc', start: NaN, end: NaN, ext: '' });
    expect(name).toBe('clip-etc-0m00s-0m00s.mp4');
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
  });
});
