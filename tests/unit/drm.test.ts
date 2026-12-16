// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { detectDrm, watchDrm } from '../../src/detect/drm';

function video(): HTMLVideoElement {
  return document.createElement('video');
}

describe('detectDrm', () => {
  it('is false for a plain video', () => {
    expect(detectDrm(video())).toBe(false);
  });

  it('is true when mediaKeys is set', () => {
    const v = video();
    Object.defineProperty(v, 'mediaKeys', { value: {} as MediaKeys });
    expect(detectDrm(v)).toBe(true);
  });

  it('treats mediaKeys null as not protected', () => {
    const v = video();
    Object.defineProperty(v, 'mediaKeys', { value: null });
    expect(detectDrm(v)).toBe(false);
  });

  it('remembers an encrypted event seen by a watcher', () => {
    const v = video();
    const stop = watchDrm(v, () => undefined);
    v.dispatchEvent(new Event('encrypted'));
    stop();
    expect(detectDrm(v)).toBe(true);
  });

  it('remembers the event for the media that was loaded, not for the element', () => {
    const v = video();
    const load = (src: string): void => void Object.defineProperty(v, 'currentSrc', { value: src, configurable: true });
    load('blob:https://site.test/1');
    watchDrm(v, () => undefined);
    v.dispatchEvent(new Event('encrypted'));
    expect(detectDrm(v)).toBe(true);
    // The player reuses the element for a clear video: a new MediaSource, a new blob: URL.
    load('blob:https://site.test/2');
    expect(detectDrm(v)).toBe(false);
  });
});

describe('watchDrm', () => {
  it.each(['encrypted', 'waitingforkey'])('calls back once on %s', (type) => {
    const v = video();
    const cb = vi.fn();
    watchDrm(v, cb);
    v.dispatchEvent(new Event(type));
    v.dispatchEvent(new Event(type));
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it.each(['encrypted', 'waitingforkey'])('stops listening to %s after the returned function runs', (type) => {
    const v = video();
    const cb = vi.fn();
    const stop = watchDrm(v, cb);
    stop();
    v.dispatchEvent(new Event(type));
    expect(cb).not.toHaveBeenCalled();
    expect(detectDrm(v)).toBe(false);
  });

  it('registers passive listeners and removes the same ones', () => {
    const add = vi.fn();
    const remove = vi.fn();
    const fake = { addEventListener: add, removeEventListener: remove } as unknown as HTMLVideoElement;
    const stop = watchDrm(fake, () => undefined);
    expect(add.mock.calls.map((c) => c[0])).toEqual(['encrypted', 'waitingforkey']);
    expect(add.mock.calls.every((c) => (c[2] as AddEventListenerOptions).passive === true)).toBe(true);
    stop();
    expect(remove.mock.calls.map((c) => [c[0], c[1]])).toEqual(add.mock.calls.map((c) => [c[0], c[1]]));
  });
});
