import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

type Step = [out: string | string[], make: () => Promise<void>];
type GenMedia = {
  generatorStamp(text: string): string;
  stampMatches(dir: string, stamp: string): boolean;
  ensureFixtures(opts?: { dir?: string; steps?: Step[]; prepare?: () => Promise<void> }): Promise<string>;
};
const genUrl = new URL('../fixtures/gen-media.mjs', import.meta.url);
const gen = (await import(genUrl.href)) as GenMedia;

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

describe('fixture media version stamp', () => {
  it('changes when the generator changes, not with line endings', () => {
    const text = readFileSync(genUrl, 'utf8');
    const stamp = gen.generatorStamp(text);
    expect(stamp).toMatch(/^[0-9a-f]{16}$/);
    expect(gen.generatorStamp(text.replace("'-hls_time', '4'", "'-hls_time', '6'"))).not.toBe(stamp);
    expect(gen.generatorStamp(text.replace(/\r?\n/g, '\r\n'))).toBe(gen.generatorStamp(text.replace(/\r?\n/g, '\n')));
  });

  it('treats media without a stamp or with another stamp as stale', () => {
    dir = mkdtempSync(join(tmpdir(), 'pc-stamp-'));
    expect(gen.stampMatches(dir, 'abc')).toBe(false);
    writeFileSync(join(dir, '.generator-stamp'), 'old\n');
    expect(gen.stampMatches(dir, 'abc')).toBe(false);
    writeFileSync(join(dir, '.generator-stamp'), 'abc\n');
    expect(gen.stampMatches(dir, 'abc')).toBe(true);
  });

  it('empties a media folder with an old stamp before generating, and keeps one with the current stamp (#66)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pc-stamp-'));
    const stamp = gen.generatorStamp(readFileSync(genUrl, 'utf8'));
    writeFileSync(join(dir, '.generator-stamp'), 'old\n');
    writeFileSync(join(dir, 'vod.mp4'), 'made by an older generator');
    writeFileSync(join(dir, 'leftover.bin'), 'x');
    const made: string[] = [];
    const steps: Step[] = [['vod.mp4', async () => void (made.push('vod.mp4'), writeFileSync(join(dir, 'vod.mp4'), 'new'))]];
    let prepared = 0;
    expect(await gen.ensureFixtures({ dir, steps, prepare: async () => void prepared++ })).toBe(dir);
    expect(made).toEqual(['vod.mp4']);
    expect(prepared).toBe(1);
    expect(existsSync(join(dir, 'leftover.bin'))).toBe(false);
    expect(readFileSync(join(dir, 'vod.mp4'), 'utf8')).toBe('new');
    expect(readFileSync(join(dir, '.generator-stamp'), 'utf8').trim()).toBe(stamp);

    // Current stamp: nothing is removed or regenerated.
    writeFileSync(join(dir, 'leftover.bin'), 'x');
    await gen.ensureFixtures({ dir, steps, prepare: async () => void prepared++ });
    expect(made).toEqual(['vod.mp4']);
    expect(prepared).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['.generator-stamp', 'leftover.bin', 'vod.mp4']);
  });

  it('runs a step that makes two files again when either one is gone', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pc-stamp-'));
    let made = 0;
    const steps: Step[] = [
      [
        ['a/index.m3u8', 'a/codecs.json'],
        async () => {
          made++;
          mkdirSync(join(dir, 'a'), { recursive: true });
          writeFileSync(join(dir, 'a/index.m3u8'), '#EXTM3U\n');
          writeFileSync(join(dir, 'a/codecs.json'), '{}\n');
        },
      ],
    ];
    const prepare = async () => undefined;
    await gen.ensureFixtures({ dir, steps, prepare });
    await gen.ensureFixtures({ dir, steps, prepare });
    expect(made).toBe(1);
    rmSync(join(dir, 'a/index.m3u8'));
    await gen.ensureFixtures({ dir, steps, prepare });
    expect(made).toBe(2);
    rmSync(join(dir, 'a/codecs.json'));
    await gen.ensureFixtures({ dir, steps, prepare });
    expect(made).toBe(3);
    expect(existsSync(join(dir, 'a/index.m3u8')) && existsSync(join(dir, 'a/codecs.json'))).toBe(true);
  });
});
