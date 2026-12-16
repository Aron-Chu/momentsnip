import { Input, Output, Conversion, UrlSource, BufferTarget, Mp4OutputFormat, MP4, QTFF } from 'mediabunny';
export async function clipMp4(url, start, end) {
  const input = new Input({ source: new UrlSource(url), formats: [MP4, QTFF] });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const c = await Conversion.init({ input, output, trim: { start, end }, copy: { mode: 'forced' } });
  await c.execute();
  return target.buffer;
}
