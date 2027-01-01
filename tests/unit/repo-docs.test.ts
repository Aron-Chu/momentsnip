// What a stranger reads first has to match the code: links, commands, permissions and version numbers.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');
const read = (f: string): string => readFileSync(join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json')) as { version: string; scripts: Record<string, string> };
const manifest = JSON.parse(read('manifest.base.json')) as Record<string, string[]> & { version: string };
const docs = [
  ...readdirSync(root).filter((f) => f.endsWith('.md')),
  ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
  '.github/pull_request_template.md',
];
const form = '.github/ISSUE_TEMPLATE/bug.yml';

describe('the public documents', () => {
  it('link only to files that are here', () => {
    const dead = docs.flatMap((doc) =>
      [...read(doc).matchAll(/\]\(([^)\s]+)\)|(?:href|src)="([^"]+)"/g)]
        .map((m) => (m[1] ?? m[2])!)
        .filter((to) => !/^(https?:|#|mailto:)/.test(to) && !existsSync(join(root, dirname(doc), to.replace(/#.*/, ''))))
        .map((to) => `${doc}: ${to}`));
    expect(dead).toEqual([]);
  });

  it('name only npm commands that exist', () => {
    const missing = docs.flatMap((doc) =>
      [...read(doc).matchAll(/npm run ([a-z0-9][a-z0-9:-]*)/g)].map((m) => m[1]!).filter((s) => !pkg.scripts[s]).map((s) => `${doc}: ${s}`));
    expect(missing).toEqual([]);
  });

  it('the README explains every permission the manifest asks for, and no other', () => {
    const table = read('README.md').split('| Permission |')[1]!.split('\n\n')[0]!;
    const row = (name: string): string => table.split('\n').find((l) => l.startsWith(`| \`${name}\` |`)) ?? '';
    const always = manifest.permissions!;
    const optional = [...manifest.optional_permissions!, ...manifest.optional_host_permissions!];
    expect(always.filter((p) => !/^\| `\w+` \| always/.test(row(p)))).toEqual([]);
    expect(optional.filter((p) => !row(p).includes('| only if you turn on **Work on all sites** |'))).toEqual([]);
    expect([...table.matchAll(/^\| `([^`]+)`/gm)].map((m) => m[1]).sort()).toEqual([...always, ...optional].sort());
  });

  it('the three version numbers agree, and the changelog starts with that version', () => {
    const lock = JSON.parse(read('package-lock.json')) as { version: string };
    expect([manifest.version, lock.version, /^## (\S+)/m.exec(read('CHANGELOG.md'))?.[1]]).toEqual([pkg.version, pkg.version, pkg.version]);
  });

  it('a problem goes to the form and a security problem goes to private reporting', () => {
    const advisory = 'https://github.com/Aron-Chu/momentsnip/security/advisories/new';
    for (const f of ['SECURITY.md', form, '.github/ISSUE_TEMPLATE/config.yml']) expect(read(f), f).toContain(advisory);
    for (const f of ['README.md', 'CONTRIBUTING.md']) expect(read(f), f).toContain('issues/new?template=bug.yml');
    expect(read(form)).toMatch(/don't post private or unlisted links/);
    expect(read(form)).toMatch(/id: version[\s\S]*?required: true/);
    // It has to stay true on the day the store version goes live.
    expect(read('SECURITY.md')).not.toMatch(/not been published|yet/);
  });
});

describe('what the repository holds', () => {
  it('no old experiments, and no workflow for a private copy or an old branch', () => {
    expect(['spike', 'docs/mockups'].filter((d) => existsSync(join(root, d)))).toEqual([]);
    for (const f of readdirSync(join(root, '.github/workflows'))) {
      expect(read(`.github/workflows/${f}`), f).not.toMatch(/momentsnip-preview|codex\//);
    }
  });

  it('the notice that ships names a source file that is here', () => {
    const file = /scripts\/[\w-]+\.mjs/.exec(read('static/THIRD-PARTY-NOTICES.txt'))?.[0];
    expect(file && existsSync(join(root, file))).toBe(true);
  });

  it('the HTML parser of the test tools has the fix for GHSA-wp8c-jm64-5g84 (parse5 8.1.1)', () => {
    const { packages } = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version: string }> };
    const old = Object.entries(packages).filter(([k]) => /(^|\/)node_modules\/parse5$/.test(k)).map(([, v]) => v.version.split('.').map(Number));
    expect(old.length).toBeGreaterThan(0);
    expect(old.filter(([a, b, c]) => a! * 1e6 + b! * 1e3 + c! < 8_001_001)).toEqual([]);
  });
});
