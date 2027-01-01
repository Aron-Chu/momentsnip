const MAX_SLUG = 60;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** "4m30s", "1h02m03s"; preserve fractional trim points to milliseconds. */
export function timeToken(seconds: number): string {
  const ms = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0;
  const whole = Math.floor(ms / 1000);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, '0') + (ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '');
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m${s}s` : `${m}m${s}s`;
}

/** A filename-safe slug from a page title: ASCII-folded where possible, letters and digits only, dashes between words. */
export function slugify(title: string): string {
  const folded = (title ?? '')
    .normalize('NFKD')
    // Drop accents only from Latin letters; other scripts keep their marks (e.g. Japanese voicing marks).
    .replace(/([A-Za-z])\p{M}+/gu, '$1')
    .normalize('NFC')
    .replace(/ß/g, 'ss')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[đĐ]/g, 'd')
    .replace(/[łŁ]/g, 'l')
    .toLowerCase();
  // Anything that is not a letter or digit (including every character illegal on Windows or macOS) becomes a
  // separator. A mark on a letter stays with it (Hindi and Tamil vowel signs); a mark on nothing is dropped.
  const dashed = folded
    .replace(/(^|[^\p{L}\p{N}\p{M}])\p{M}+/gu, '$1')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const cut = Array.from(dashed).slice(0, MAX_SLUG).join('').replace(/-+$/, '');
  if (!cut) return 'video';
  return RESERVED.test(cut) ? `${cut}-video` : cut;
}

/** "clip-<slug>-<in>-<out>.<ext>", e.g. "clip-my-stream-4m30s-5m00s.mp4". Never empty. */
export function clipFilename(opts: { title: string; start: number; end: number; ext: string }): string {
  const ext = (opts.ext ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  return `clip-${slugify(opts.title)}-${timeToken(opts.start)}-${timeToken(opts.end)}.${ext}`;
}
