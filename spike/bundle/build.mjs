// Tree-shaken bundle size measurement. rolldown is not a dependency of this spike: point ROLLDOWN at an
// installed copy (a file:// URL to its dist/index.mjs), or install it first.
const { rolldown } = await import(process.env.ROLLDOWN ?? 'rolldown');
import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
const dir = import.meta.dirname;
for (const name of ['entry-mp4-only', 'entry-hls-mp4', 'entry-all']) {
  const b = await rolldown({ input: path.join(dir, name + '.mjs'), platform: 'browser', resolve: { conditionNames: ['browser', 'import'] }, logLevel: 'silent' });
  const { output } = await b.write({ dir: path.join(dir, 'dist'), entryFileNames: name + '.min.js', format: 'esm', minify: true, codeSplitting: false });
  const code = fs.readFileSync(path.join(dir, 'dist', name + '.min.js'));
  console.log(name, 'min', code.length, 'gzip', zlib.gzipSync(code, { level: 9 }).length, 'brotli', zlib.brotliCompressSync(code).length, 'chunks', output.length);
}
