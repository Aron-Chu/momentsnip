/**
 * What a saved file holds besides the chosen section, once no bar is left to say it: the bar was closed, or
 * is on the next clip. It stays on the page until it is dismissed, because such a file may be about to be
 * shared. The toolbar button counts it too, and its panel shows the same words.
 */
import type { QueueRow } from '../shared/contracts';
import { t } from '../shared/i18n';
import { GLASS_SOLID, mountHost, type Host } from './pill';

const CSS =
  ':host{all:initial}' +
  `.c{box-sizing:border-box;width:min(340px,100%);margin-left:auto;max-height:60vh;overflow-y:auto;padding:14px 16px 10px;border-radius:12px;${GLASS_SOLID};` +
  'color:#faf9f4;font:400 14px/1.4 system-ui,sans-serif;pointer-events:auto;box-shadow:0 8px 24px #0007;overflow-wrap:anywhere}' +
  'h2,p{margin:0;font-size:inherit}h2{font-size:15px;font-weight:700}p{margin-top:8px}b{display:block;font-weight:600;color:#d6c8bf}' +
  'button{all:initial;box-sizing:border-box;min-height:32px;margin:8px 0 0 -8px;padding:6px 8px;border-radius:6px;color:#ff895e;font:600 14px/20px system-ui,sans-serif;cursor:pointer}' +
  'button:hover{text-decoration:underline}button:focus-visible{outline:2px solid #faf9f4}' +
  '@media(pointer:coarse){button{min-height:44px}}';

export function heldCard(dismiss: () => void): (rows: QueueRow[]) => void {
  let host: Host | undefined;
  const raise = (): void => host?.raise();
  return (rows) => {
    if (!rows.length) {
      host?.remove();
      host = undefined;
      return document.removeEventListener('fullscreenchange', raise);
    }
    if (!host) {
      host = mountHost('momentsnip-note', CSS, '<div class="c"><div role="status"></div><button></button></div>', { inset: '16px 16px auto', margin: '0', width: 'auto', height: 'auto' });
      const button = host.root.querySelector('button')!;
      button.textContent = t('actionDismiss');
      // Only the person may dismiss it, not a script of the page.
      button.onclick = (e) => e.isTrusted && dismiss();
      document.addEventListener('fullscreenchange', raise);
    }
    const head = document.createElement('h2');
    head.textContent = t('queueHeld');
    host.root.querySelector('div div')!.replaceChildren(head, ...rows.map((r) => {
      const p = document.createElement('p'), name = document.createElement('b');
      name.textContent = r.name;
      p.append(name, r.note!);
      return p;
    }));
  };
}
