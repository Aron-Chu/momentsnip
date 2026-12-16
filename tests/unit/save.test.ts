// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipError } from '../../src/shared/contracts';

vi.mock('../../src/shared/i18n', () => ({ t: (key: string) => key }));

const { saveBlob } = await import('../../src/content/save');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('saveBlob', () => {
  it('clicks a temporary <a download> on a blob: URL and revokes it later', async () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:https://site.test/1');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const clicks: HTMLAnchorElement[] = [];
    const onClick = (e: Event): void => {
      clicks.push(e.target as HTMLAnchorElement);
    };
    document.addEventListener('click', onClick);

    const blob = new Blob(['x'], { type: 'video/mp4' });
    await saveBlob(blob, 'clip-a-0m01s-0m05s.mp4');

    expect(create).toHaveBeenCalledWith(blob);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.download).toBe('clip-a-0m01s-0m05s.mp4');
    expect(clicks[0]!.href).toBe('blob:https://site.test/1');
    expect(clicks[0]!.isConnected).toBe(false);
    document.removeEventListener('click', onClick);
    expect(document.querySelectorAll('a').length).toBe(0);
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:https://site.test/1');
  });

  it('fails instead of claiming a file when a page listener cancels the click (#25)', async () => {
    const create = vi.fn(() => 'blob:https://site.test/2');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const cancel = (e: Event): void => e.preventDefault();
    document.addEventListener('click', cancel, true);
    try {
      const err = await saveBlob(new Blob(['x']), 'clip.mp4').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ClipError);
      expect((err as ClipError).message).toBe('noticeSaveBlocked');
      expect(revoke).toHaveBeenCalledWith('blob:https://site.test/2');
      expect(document.querySelectorAll('a').length).toBe(0);
    } finally {
      document.removeEventListener('click', cancel, true);
    }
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
    await expect(saveBlob(new Blob(['x']), 'clip.mp4', sandboxed('allow-same-origin allow-downloads'))).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    document.body.innerHTML = '';
  });
});
