// Leaves out of the bundled Mediabunny what the engine has no use for, so its bundle stays inside the size budget:
//   - the sentences of its argument checks (the checks stay and still throw a TypeError, only without the words);
//   - titles, artists, lyrics, cover art and attached files. The PRIV frame of an ID3 tag stays: HLS keeps a sound
//     segment's timestamp in it;
//   - AES and the other ways to undo encryption, because an encrypted stream is refused before anything is read;
//   - transparency: a clip has no see-through parts, so the second picture that holds them is neither read nor made;
//   - writing raw (PCM) sound, titles and subtitle cues: a clip holds AAC, Opus or the source's own sound.
// scripts/build.mjs and the engine tests load Mediabunny through this. The library on disk is untouched, and a new
// version whose text moved fails the build instead of shipping something half cut.
import { readFile } from 'node:fs/promises';

/** `text` without what runs from `from` up to `to`; `put` takes its place. */
function cut(text, from, to, put = '') {
  const a = text.indexOf(from);
  const b = a < 0 ? -1 : text.indexOf(to, a + from.length);
  if (b < 0) throw new Error(`lean-media: Mediabunny changed; not found: ${a < 0 ? from : to}`);
  return text.slice(0, a) + put + text.slice(b);
}

/** Every `new TypeError(…)` without its words: strings, templates and one level of brackets are all its arguments hold. */
const wordless = (text) =>
  text.replace(/new TypeError\((?:'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\((?:[^()'`]|'(?:[^'\\]|\\.)*')*\)|[^'`()])*\)/g, 'new TypeError()');

const LEAN = {
  id3(text) {
    text = cut(text, 'export const parseId3V1Tag', 'export const readId3V1String', 'export const parseId3V1Tag = () => {};\n');
    text = cut(text, "if (frame.id === 'TXXX'", '{\n            // For the others', "if (frame.id === 'PRIV') ");
    text = cut(text, 'reader.pos = frameStartPos;', 'reader.pos = nextFramePos;\n    }\n    if (year !== null)');
    text = cut(text, 'if (year !== null)', '};\n// https://id3.org/id3v2.3.0\nexport class Id3V2Reader');
    return cut(text, 'readId3V2TextEncoding() {', '}\nexport class Id3V2Writer');
  },
  aes: () => `const no = () => { throw new Error('encrypted'); };
export const AES_128_BLOCK_SIZE = 16;
export class Aes128CbcContext { constructor() { no(); } }
export const createAes128CbcDecryptStream = no;
`,
  'media-sink'(text) {
    text = cut(text, 'decodeAlphaData(packet) {', 'fixFirstPacketDataForChromium(data) {', 'decodeAlphaData() { this.pushNullAlphaFrame(); }\n');
    return cut(text, 'export class ColorAlphaMerger {', 'const validateVideoSinkDecoderOptions');
  },
  'media-source'(text) {
    text = cut(text, 'if (!this.splitter) {', 'this.alphaFrameQueue.push(alphaFrame);', 'const colorFrame = videoFrame, alphaFrame = null;\n');
    text = cut(text, "if (this.encodingConfig.alpha === 'keep') {\n            const stack", '}\n    addPacket(');
    text = cut(text, 'export class ColorAlphaSplitter {', 'export class VideoSampleSource');
    text = cut(text, 'async doPcmEncoding(', 'ensureEncoder(audioSample) {', 'async doPcmEncoding() {}\n    async emitPcmScratchPacket() {}\n    ');
    return cut(text, 'initPcmEncoder() {', 'async flushAndClose(', "initPcmEncoder() { throw new Error('raw sound'); }\n");
  },
  'isobmff/isobmff-demuxer'(text) {
    text = cut(text, "case 'ilst':", '}\n        slice.filePos = boxEndPos;\n        return true;');
    return cut(text, 'const decryptSample =', 'const decryptCtr =', "const decryptSample = () => { throw new Error('encrypted'); };\n");
  },
  'isobmff/isobmff-muxer': (text) => cut(text, 'async processWebVTTCues(', 'createSampleForTrack(trackData, data, timestamp', 'async processWebVTTCues() {}\n'),
  'isobmff/isobmff-boxes'(text) {
    return cut(text, 'const addQuickTimeMetadataTagBoxes =', '/** Metadata Box (mdir format) */', 'const addQuickTimeMetadataTagBoxes = () => {};\nconst generateMetadataPairs = () => [];\n');
  },
  metadata: (text) => cut(text, 'export const validateMetadataTags =', 'export const metadataTagsAreEmpty', 'export const validateMetadataTags = () => {};\n'),
  'matroska/matroska-demuxer'(text) {
    text = cut(text, 'case EBMLId.Tag:', 'case EBMLId.ContentEncodings:');
    return cut(text, 'processTagValue(name, value) {', 'getDurationFromMetadata(segment) {');
  },
};

export const LEAN_FILES = /[\\/]mediabunny[\\/]dist[\\/]modules[\\/]src[\\/](.+)\.js$/;

/** The text to bundle for the Mediabunny file at `path`, whose own text is `text`. */
export function lean(path, text) {
  const name = LEAN_FILES.exec(path)[1].replaceAll('\\', '/');
  text = wordless(text.replaceAll('\r\n', '\n'));
  return LEAN[name]?.(text) ?? text;
}

/** Mediabunny's private fields: a leading underscore, which nothing else in the bundles has. For esbuild's `mangleProps`. */
export const PRIVATE_FIELDS = /^_[a-z]/;

/** esbuild plugin. */
export const leanMedia = {
  name: 'lean-media',
  setup(builder) {
    builder.onLoad({ filter: LEAN_FILES }, async ({ path }) => ({ contents: lean(path, await readFile(path, 'utf8')), loader: 'js' }));
  },
};
