// A Twitch archive can keep the original clock paused while a second, full-size
// video plays inside its overlay. The two rectangles are identical. Only the
// direct child of this archive's player owns its timestamps.
export const twitchRef = '[data-a-target=video-ref]';
export const overlay = '[data-a-target=ax-overlay]';
export function twitchInterrupted(video: HTMLVideoElement): boolean {
  if (video.closest(overlay)) return true;
  return !!video.parentElement?.matches(twitchRef) &&
    [...video.parentElement.querySelectorAll<HTMLVideoElement>(overlay+' video')]
      .some(other => !other.ended && other.getClientRects().length > 0);
}
