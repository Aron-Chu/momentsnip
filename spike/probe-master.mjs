// Which calls trigger media-segment fetches on a master playlist?
import fs from 'node:fs';
import { Input, Output, Conversion, UrlSource, BufferTarget, Mp4OutputFormat, HLS_FORMATS, desc } from 'mediabunny';
import { startServer, LOG } from './server.mjs';
const s = await startServer(8787);
const log = () => { const l = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x).path.split('/').slice(-2).join('/')); fs.writeFileSync(LOG, ''); return l; };
const wait = () => new Promise((r) => setTimeout(r, 300));
fs.writeFileSync(LOG, '');
const input = new Input({ source: new UrlSource('http://127.0.0.1:8787/hls-master/master.m3u8'), formats: HLS_FORMATS });
const v = await input.getPrimaryVideoTrack({ sortBy: async (t) => desc(await t.getDisplayHeight()) }); await wait(); console.log('getPrimaryVideoTrack', log());
const a = await v.getPrimaryPairableAudioTrack(); await wait(); console.log('getPrimaryPairableAudioTrack', log());
const out = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
const c = await Conversion.init({ input, output: out, tracks: 'all', video: (t) => (t === v ? {} : { discard: true }), audio: (t) => (t === a ? {} : { discard: true }), trim: { start: 61.3, end: 75.5 }, copy: { mode: 'forced' }, showWarnings: false });
await wait(); console.log('Conversion.init', log());
await c.execute(); await wait(); console.log('execute', log());
input.dispose(); s.close(); process.exit(0);
