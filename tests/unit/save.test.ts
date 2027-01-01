// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipError } from '../../src/shared/contracts';

vi.mock('../../src/shared/i18n', () => ({ t: (key: string) => key }));

// The note for the list of saves and for Desktop has its own tests (clip-receipt, saves-list).
const rememberClip = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../src/shared/remember-clip', () => ({ rememberClip }));

const { saveBlob } = await import('../../src/content/save');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('saveBlob', () => {
  /** The page listens everywhere it can, and tries to rename, redirect and stop what it sees. */
  const page = (): { saw: Event[]; leave(): void } => {
    const saw: Event[] = [];
    const meddle = (e: Event): void => {
      saw.push(e);
      e.preventDefault();
      const a = e.target as HTMLAnchorElement;
      a.download = 'other.exe';
      a.href = 'https://site.test/other';
    };
    for (const at of [window, document, document.body]) at.addEventListener('click', meddle, true);
    return { saw, leave: () => [window, document, document.body].forEach((at) => at.removeEventListener('click', meddle, true)) };
  };

  it('clicks an <a download> on a blob: URL that the page never sees, and revokes it later', async () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:https://site.test/1');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const clicks: HTMLAnchorElement[] = [];
    const real = HTMLAnchorElement.prototype.click;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.isConnected).toBe(false);
      real.call(this);
      clicks.push(this);
    });
    const { saw, leave } = page();

    const blob = new Blob(['x'], { type: 'video/mp4' });
    await saveBlob(blob, 'clip-a-0m01s-0m05s.mp4');
    leave();

    expect(create).toHaveBeenCalledWith(blob);
    expect(rememberClip.mock.calls).toEqual([]);
    expect(saw).toEqual([]);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.download).toBe('clip-a-0m01s-0m05s.mp4');
    expect(clicks[0]!.href).toBe('blob:https://site.test/1');
    expect(document.querySelectorAll('a').length).toBe(0);
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:https://site.test/1');
  });

  it('fails instead of claiming a file in a frame sandboxed without allow-downloads', async () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:https://site.test/3');
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    const sandboxed = (flags: string): Document => {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', flags);
      document.body.appendChild(frame);
      return frame.contentDocument!;
    };
    const clicked: Event[] = [];
    const inner = sandboxed('allow-scripts allow-same-origin');
    inner.addEventListener('click', (e) => clicked.push(e));
    const err = await saveBlob(new Blob(['x']), 'clip.mp4', inner).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClipError);
    expect((err as ClipError).message).toBe('noticeSaveBlocked');
    expect(create).not.toHaveBeenCalled();
    expect(clicked).toHaveLength(0);
    // With the flag, the download goes ahead.
    await expect(saveBlob(new Blob(['x']), 'clip.mp4', sandboxed('allow-same-origin allow-downloads'))).resolves.toMatch(/^blob:/);
    expect(create).toHaveBeenCalledTimes(1);
    document.body.innerHTML = '';
  });
});
