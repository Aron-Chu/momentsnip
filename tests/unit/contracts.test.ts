import { describe, expect, it } from 'vitest';
import { BLOCKED_HOSTS, isBlockedHost, isBlockedUrl } from '../../src/shared/contracts';

type BuildConfig = {
  STORE_BLOCKED_HOSTS: string[];
  blockedHostsFor(target: string): string[];
  defineFor(target: string): Record<string, string>;
};
const config = (await import(new URL('../../scripts/build-config.mjs', import.meta.url).href)) as BuildConfig;
const STORE = config.STORE_BLOCKED_HOSTS;

describe('isBlockedHost', () => {
  it('blocks a listed host and its subdomains, any case', () => {
    expect(isBlockedHost('youtube.com', STORE)).toBe(true);
    expect(isBlockedHost('WWW.YouTube.com', STORE)).toBe(true);
    expect(isBlockedHost('rr1---sn-x.googlevideo.com', STORE)).toBe(true);
    expect(isBlockedHost('notyoutube.com', STORE)).toBe(false);
    expect(isBlockedHost('youtube.com.evil.test', STORE)).toBe(false);
  });

  it('ignores a trailing dot (www.youtube.com. is the same host)', () => {
    expect(isBlockedHost('www.youtube.com.', STORE)).toBe(true);
    expect(isBlockedHost('youtube.com.', STORE)).toBe(true);
    expect(isBlockedHost('rr1---sn-x.googlevideo.com.', STORE)).toBe(true);
    expect(isBlockedHost('www.youtube-nocookie.com..', STORE)).toBe(true);
    expect(isBlockedHost('site.test.', STORE)).toBe(false);
  });

  it('defaults to the build list (blocked.localhost under vitest)', () => {
    expect(BLOCKED_HOSTS).toEqual(['blocked.localhost']);
    expect(isBlockedHost('a.blocked.localhost.')).toBe(true);
    expect(isBlockedHost('site.localhost')).toBe(false);
  });
});

describe('isBlockedUrl', () => {
  it('checks the URL host, trailing dot and port included', () => {
    expect(isBlockedUrl('https://www.youtube.com./watch?v=x', STORE)).toBe(true);
    expect(isBlockedUrl('https://www.youtube-nocookie.com./embed/x', STORE)).toBe(true);
    expect(isBlockedUrl('https://rr1---sn-x.googlevideo.com.:443/videoplayback?x=1', STORE)).toBe(true);
    expect(isBlockedUrl('https://youtu.be/x', STORE)).toBe(true);
    expect(isBlockedUrl('https://cdn.example/v.mp4', STORE)).toBe(false);
    // The path or query naming a blocked host does not block.
    expect(isBlockedUrl('https://cdn.example/youtube.com/v.mp4?h=googlevideo.com', STORE)).toBe(false);
  });

  it('does not block unparseable input', () => {
    expect(isBlockedUrl('not a url', STORE)).toBe(false);
    expect(isBlockedUrl('', STORE)).toBe(false);
  });
});

describe('store build define', () => {
  it('carries the store BLOCKED_HOSTS list, and only the store build does', () => {
    expect(STORE).toEqual(expect.arrayContaining(['youtube.com', 'youtube-nocookie.com', 'youtu.be', 'googlevideo.com']));
    expect(JSON.parse(config.defineFor('store').__PC_BLOCKED_HOSTS__!)).toEqual(STORE);
    expect(JSON.parse(config.defineFor('store').__PC_TARGET__!)).toBe('store');
    expect(JSON.parse(config.defineFor('store').__PC_E2E__!)).toBe(false);
    expect(JSON.parse(config.defineFor('dev').__PC_BLOCKED_HOSTS__!)).toEqual([]);
    expect(JSON.parse(config.defineFor('e2e').__PC_BLOCKED_HOSTS__!)).toEqual(['blocked.localhost']);
    expect(JSON.parse(config.defineFor('e2e-power').__PC_E2E__!)).toBe(true);
  });
});
