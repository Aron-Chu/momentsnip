// Generates the ffmpeg fixture media once (gen-media skips files that already exist).
type GenMedia = { ensureFixtures(): Promise<string> };

export default async function setup(): Promise<void> {
  const mod = (await import(new URL('../fixtures/gen-media.mjs', import.meta.url).href)) as GenMedia;
  await mod.ensureFixtures();
}
