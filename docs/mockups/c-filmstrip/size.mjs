// Measures the product UI code: the momentsnip-product script (its CSS string + JS), minus the mockup-only hooks.
import fs from 'node:fs';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const open = '<script id="momentsnip-product">';
if (!html.includes(open)) throw new Error('the momentsnip-product script is missing from index.html');
const start = html.lastIndexOf(open) + open.length;
const body = html.slice(start, html.indexOf('</script>', start));
const cut = body.indexOf('/* ---------- mockup-only hooks');
if (cut < 0) throw new Error('the mockup-only hooks marker is missing from index.html');
const prod = body.slice(0, cut) + '})();';
const css = prod.match(/const CSS = `([\s\S]*?)`;/)[1];
const min = esbuild.transformSync(prod, { minify: true }).code;
const gz = (s) => zlib.gzipSync(s, { level: 9 }).length;
console.log(JSON.stringify({ rawBytes: Buffer.byteLength(prod), rawGzip: gz(prod), cssRawBytes: Buffer.byteLength(css), minifiedBytes: min.length, minifiedGzip: gz(min), mockupHooksRawBytes: body.length - cut }));
