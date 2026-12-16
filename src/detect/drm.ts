/**
 * DRM detection (requirement R3). This module only detects encrypted media so the
 * controller can stop; nothing here may help get around protection.
 */

type DrmVideo = Pick<HTMLVideoElement, 'addEventListener' | 'removeEventListener'> & {
  mediaKeys?: MediaKeys | null;
  currentSrc?: string;
};

/**
 * Videos on which an "encrypted" or "waitingforkey" event has been seen by watchDrm, with the
 * media they had loaded then. A player that reuses the element for another video loads a new
 * source (a new blob: URL for each MediaSource), so the event does not mark the next video.
 */
const seen = new WeakMap<object, string>();

export function detectDrm(video: DrmVideo): boolean {
  return video.mediaKeys != null || seen.get(video) === (video.currentSrc ?? '');
}

/**
 * Calls `onProtected` once if the video starts using EME after this point.
 * Returns a function that removes the listeners.
 */
export function watchDrm(video: DrmVideo, onProtected: () => void): () => void {
  let fired = false;
  const handler = (): void => {
    seen.set(video, video.currentSrc ?? '');
    if (fired) return;
    fired = true;
    onProtected();
  };
  const opts: AddEventListenerOptions = { passive: true };
  video.addEventListener('encrypted', handler, opts);
  video.addEventListener('waitingforkey', handler, opts);
  return () => {
    video.removeEventListener('encrypted', handler, opts);
    video.removeEventListener('waitingforkey', handler, opts);
  };
}
