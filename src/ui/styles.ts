/**
 * CSS for the bar's closed shadow root. Tokens: DESIGN §2 (warm ink glass, one lime accent).
 * The tokens live on `.L` (the root inside the shadow), not `:host`, because page
 * rules aimed at the host element win over `:host` and could repaint us.
 *
 * The CSS string ships as written, so its notes live here (DESIGN §8 budgets):
 * - Material: over the video the bar is one flat warm ink glass, with the backdrop blurred and fully greyed so
 *   the page's colours don't tint the text. Docked below the player (over page content), with reduced
 *   transparency, or without backdrop-filter it is solid.
 * - Save is a lime ticket stub: notched ends (a mask), so its focus ring is drawn inside, where the mask keeps
 *   it; in forced colours the mask goes and the ring is outside again. Dotted perforations mark off the length
 *   readout and the saved line.
 * - Control row: the arrangement depends only on the bar's own width (container queries), never on content or
 *   state. Wide (>= 720): one line, Play and the mode at the start, the times, Save and Close/Cancel at the end.
 *   Compact (default): the times on a line of their own, then Play ... mode, Save, Close. Narrow (< 480): Save
 *   on a line of its own. The mode chip is the only flexible item and truncates; Save and the Close/Cancel slot
 *   have fixed widths, so nothing moves between states.
 * - Tight (taller than the viewport: a tiny window, 400 % zoom): the bar scrolls. Below 720 the times and the
 *   mode share the line under the ruler, and only Play, Save and Close/Cancel stay pinned to the bottom edge
 *   on an opaque strip (.row::after), so the ruler and both handles stay reachable. Save takes the room left
 *   on that line (flex-basis 0), so the line never wraps. Focus scrolling keeps clear of the strip
 *   (scroll-padding).
 * - Busy is also aria-disabled (DESIGN §7), but Save's label is then the progress readout: full opacity.
 *   Progress is a 3 px lime bar under the label, so the label never sits on lime.
 * - A notice's primary action is the one lime action; Save goes quiet until the notice is gone.
 * - Saved toast: in the message row, in place of the rights line, under a dotted perforation; one line
 *   where it fits (the file name truncates), flowing text under 480. The row is always tall enough for
 *   the perforation, so the bar keeps its height when the toast comes and goes. A download Chrome confirmed gets the green check, a page download
 *   only the neutral arrow.
 * - Stops: one compact row (mark, sentence, Close), at most 480 px wide (place() sets the width).
 */

/** Warm ink glass: one flat ground; the backdrop blurred and fully grey. */
const SMOKE = 'background:rgb(36 28 33/.91);-webkit-backdrop-filter:blur(20px) grayscale(1);backdrop-filter:blur(20px) grayscale(1)';
/** The same ground, opaque. */
const SOLID = 'background:var(--sc-solid);-webkit-backdrop-filter:none;backdrop-filter:none';

export const CSS = `
:host{all:initial}
.L{all:initial;position:absolute;inset:0;pointer-events:none;direction:ltr;
--sc-accent:#e8ff5a;--sc-on-accent:#0b0d00;--sc-toast:#2f262b;--sc-solid:#241c21;--sc-border:rgb(255 255 255/.14);--sc-border-hi:rgb(255 255 255/.28);
--sc-text:#faf9f4;--sc-text-2:#d6c8bf;--sc-text-3:#b9aaa1;--sc-ok:#4ade80;--sc-warn:#fdba74;--sc-danger:#fb8c8c;

--sc-focus:2px solid rgb(255 255 255/.9);
--sc-ui:140ms;
font:500 13px/1.35 system-ui,sans-serif;color:var(--sc-text);font-variant-numeric:tabular-nums;text-align:start;color-scheme:dark}
.L *,.L *::before,.L *::after{box-sizing:border-box}
[hidden]{display:none!important}
button{all:unset;box-sizing:border-box;cursor:pointer;font:inherit;color:inherit}
button:focus-visible{outline:var(--sc-focus);outline-offset:2px}
@keyframes in{from{opacity:0;translate:0 4px}}
@keyframes out{to{opacity:0;translate:0 2px}}
@keyframes fade{from{opacity:0}}
.bar{position:absolute;left:8px;top:8px;width:min(960px,calc(100% - 16px));pointer-events:auto;display:flex;flex-direction:column;gap:4px;container-type:inline-size;
padding:8px 12px 10px;border-radius:14px;${SMOKE};border:1px solid rgb(255 255 255/.1);
box-shadow:0 12px 26px -16px rgb(0 0 0/.75),0 2px 8px rgb(0 0 0/.25);animation:in 180ms cubic-bezier(.2,0,0,1) both}
.bar.below{${SOLID}}
.bar.out{animation:out var(--sc-ui) cubic-bezier(.4,0,1,1) both}
.bar.tight{max-height:calc(100vh - 16px);overflow-y:auto;overscroll-behavior:contain;padding:6px 8px 8px;scroll-padding-bottom:64px}
.bar>*{flex-shrink:0}
.tl{position:relative;height:86px;margin:0 -6px;direction:ltr;touch-action:pan-y;cursor:crosshair;user-select:none}
.tl canvas{position:absolute;inset:0;display:block;width:100%;height:100%}
.tl.pan{cursor:grab}.tl.lock{cursor:default}
.h{position:absolute;left:0;top:18px;width:24px;height:44px;margin-left:-12px;display:grid;place-items:center;cursor:ew-resize;touch-action:none;outline:none;
opacity:0;transition:opacity 180ms cubic-bezier(.2,0,0,1)}
.h i{position:relative;display:block;width:12px;height:32px;border-radius:6px;background:var(--sc-accent);box-shadow:0 0 0 1.5px #0b0b0d,0 2px 6px rgb(0 0 0/.45);transition:scale 180ms cubic-bezier(.16,1,.3,1)}
.h i::before,.h i::after{content:"";position:absolute;top:10px;left:3.5px;width:1.5px;height:12px;border-radius:1px;background:var(--sc-on-accent)}
.h i::after{left:7px}
.h:hover i{scale:1.08}
.h:focus i{outline:var(--sc-focus);outline-offset:2px}
.tl.on .h{opacity:1}
.tl.live .h{opacity:0;transition-duration:90ms}
.tl.lock .h{cursor:default}.tl.lock .h i{background:#6b6f48}
.whole{position:absolute;right:8px;top:-4px;height:24px;padding:0 10px;border-radius:8px;font-size:12px;line-height:22px;
background:var(--sc-toast);border:1px solid var(--sc-border);animation:fade 180ms cubic-bezier(.2,0,0,1) both}
.whole:hover,button.chip:hover{border-color:var(--sc-border-hi)}
.stopm{margin:0;font-size:13px;font-weight:600;line-height:1.4;color:var(--sc-text)}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:0 8px}
.row::before{content:"";order:2;flex:0 0 100%;height:6px}
.ro{order:1;flex:1 1 100%}.brand{order:3}.play{order:4}.qw{order:5}.save{order:6}.end{order:7}
@container (width<480px){.row .save{order:8;flex:1 1 100%;margin:6px 0 0}}
@container (width>=720px){.row{flex-wrap:nowrap}.row::before{display:none}.row>*{order:0}.brand{order:-2}.play{order:-1}.ro{flex:none;margin-left:4px}.row .qw{order:-1;justify-content:start}.row::after{order:-3}}
.bar.tight .brand{display:none}
.bar.tight .row>*,.bar.tight .row::after{position:sticky;bottom:8px;z-index:2}
.bar.tight .row::after{content:"";order:3;align-self:stretch;width:calc(100% + 16px);margin:-6px calc(-100% - 8px) -8px -8px;bottom:0;z-index:1;background:var(--sc-solid);border-top:1px solid var(--sc-border)}
@container (width<720px){.bar.tight .row{gap:0 6px}.bar.tight .ro{position:static;flex:none}.bar.tight .qw{position:relative;bottom:0;order:1}.bar.tight .save{order:6;flex:1 1 0;min-width:0;margin:0;padding:0 8px}}
.brand{display:inline-flex;align-items:center;flex:none;width:16px;color:#ff895e}
.mk{display:block;flex:none}
.ro{display:inline-flex;align-items:baseline;gap:10px;font-size:13px;white-space:nowrap}
.ro span{display:inline-flex;align-items:baseline;gap:5px}
.ro i{font-style:normal;font-size:12px;color:var(--sc-text-3)}
.ro bdi{font-weight:600;color:var(--sc-text-2);transition:color var(--sc-ui) cubic-bezier(.2,0,0,1)}
.ro .len{margin-left:2px;padding-left:12px;border-left:2px dotted var(--sc-border-hi)}
.ro .len bdi{font-size:15px;color:var(--sc-text)}.ro bdi.hot{color:var(--sc-text)}
.ro .bad bdi{color:var(--sc-warn)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;flex:none;height:34px;padding:0 14px;border-radius:9px;
border:1px solid transparent;font-size:13px;font-weight:600;white-space:nowrap;
transition:filter var(--sc-ui),background-color var(--sc-ui),border-color var(--sc-ui),color var(--sc-ui),scale 100ms cubic-bezier(.2,0,0,1)}
.btn:active:not([aria-disabled=true]){scale:.97}
.ico{width:34px;padding:0;color:var(--sc-text-2);background:rgba(255,255,255,.04);border-color:rgba(255,255,255,.1)}
.ico:hover{color:var(--sc-text);background:rgba(255,255,255,.1)}
.quiet{color:var(--sc-text-2);border-color:var(--sc-border)}
.quiet:hover{color:var(--sc-text);background:rgba(255,255,255,.08);border-color:var(--sc-border-hi)}
.chip{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;height:26px;font-size:12px;font-weight:600;white-space:nowrap}
.chip .ct{min-width:0;overflow:hidden;text-overflow:ellipsis}
.chip svg{flex:none}
.chip em{font-style:normal;font-weight:500;color:var(--sc-text-3)}
.chip[data-mode=record]{color:var(--sc-warn)}
.chip[data-mode=record]::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--sc-warn)}
button.chip{padding:0 10px;border-radius:8px;background:rgba(255,255,255,.06);border:1px solid var(--sc-border)}
button.chip:hover{background:rgba(255,255,255,.1)}
button.chip svg{color:var(--sc-text-2);transition:rotate var(--sc-ui) cubic-bezier(.2,0,0,1)}
button.chip[aria-expanded=true] svg{rotate:180deg}
.qw{position:relative;flex:1 1 0;min-width:0;display:flex;justify-content:flex-end}
.menu{position:absolute;right:0;bottom:calc(100% + 6px);z-index:3;min-width:128px;padding:4px;border-radius:10px;background:var(--sc-toast);overflow-y:auto;overscroll-behavior:contain;
border:1px solid var(--sc-border);box-shadow:0 8px 24px rgb(0 0 0/.5);animation:fade 180ms cubic-bezier(.2,0,0,1) both}
.menu.down{top:calc(100% + 6px);bottom:auto}
.menu button{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 10px;border-radius:7px;font-size:13px;white-space:nowrap;color:var(--sc-text)}
.menu button:hover,.menu button:focus-visible{background:rgba(255,255,255,.08);outline-offset:-2px}
.menu button svg{visibility:hidden}.menu button[aria-checked=true] svg{visibility:visible}
.pri{position:relative;isolation:isolate;overflow:hidden;min-width:120px;border-radius:6px;mask:radial-gradient(6px at 0,#0000 98%,#000) 0/51% no-repeat,radial-gradient(6px at 100%,#0000 98%,#000) 100%/51% no-repeat;background:var(--sc-accent);color:var(--sc-on-accent);font-variant-numeric:tabular-nums}
.save{display:inline-grid;grid-template-areas:"a";place-items:center}
.save>.lbl,.save>.sz{grid-area:a}
.sz,.szc{visibility:hidden}.sz::before,.szc::before{content:attr(data-a)}
.pri:hover{filter:brightness(.92)}.pri:focus-visible{outline-color:var(--sc-on-accent);outline-offset:-5px}
.pri[aria-disabled=true]{opacity:.45;cursor:not-allowed;filter:none}
.pri[aria-busy=true]{opacity:1;background:#2a2d18;color:#f4f6dc;cursor:progress;filter:none}
.pri .fill{position:absolute;inset:auto 0 0 0;height:3px;z-index:-1;background:var(--sc-accent);transform-origin:0 0;transform:scaleX(var(--p,0));transition:transform 180ms linear}
.pri[aria-busy=true] .fill{display:block}.pri .fill{display:none}
.bar[data-kind=notice]:has(.act.primary) .save{background:rgba(255,255,255,.08);color:var(--sc-text);border-color:var(--sc-border)}
.end{display:inline-grid;flex:none}
.end>*{grid-area:1/1}
.end .close{justify-self:end}
.msgrow{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;min-height:28px;line-height:1.4}
.msg{flex:1 1 200px;min-width:0;margin:0;font-size:12px;line-height:1.4;color:var(--sc-text-3)}
.msg[data-tone=info]{color:var(--sc-text-2)}
.msg[data-tone=warn]{color:var(--sc-warn);font-weight:600}
.msg[data-tone=error]{color:var(--sc-danger);font-weight:600}
.acts{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 12px}.acts:empty{display:none}
.act{display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:0 2px;font-size:12px;font-weight:600;color:var(--sc-text-2);text-decoration:underline;text-decoration-color:rgba(255,255,255,.25);text-underline-offset:3px}
.act:hover{color:var(--sc-text);text-decoration-color:currentColor}
.act.primary{min-height:30px;padding:0 12px;border-radius:8px;background:var(--sc-accent);color:var(--sc-on-accent);text-decoration:none}
.act.primary:hover{color:var(--sc-on-accent);filter:brightness(.92)}
.toast{border-top:2px dotted var(--sc-border);padding-top:2px;display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;flex:1 1 100%;min-width:0;font-size:12px;color:#ece4df;animation:fade 180ms cubic-bezier(.2,0,0,1) both}
.ti{display:flex;flex:none;color:var(--sc-text-2)}
.toast[data-done] .ti{color:var(--sc-ok)}
.toast .tt{display:flex;flex:1 1 12em;min-width:0;white-space:pre}
.toast b{flex:0 1000 auto;min-width:3em;overflow:hidden;text-overflow:ellipsis;font-weight:600;color:var(--sc-text)}
.toast .tt span{flex:none}
.toast .act{flex:none;padding:0 10px;border:1px solid var(--sc-border);border-radius:8px;color:var(--sc-text);text-decoration:none}
.toast .act:hover{border-color:var(--sc-border-hi)}
@container (width<480px){.toast .tt{display:block;white-space:normal}.toast b{display:inline-block;max-width:100%;vertical-align:bottom;white-space:nowrap}}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.fc{display:none}
.bar[data-kind=stop] :is(.tl,.ro,.play,.qw,.chip,.save,.msgrow,.szc){display:none!important}
.bar[data-kind=stop] .row::before{display:none}
.bar[data-kind=stop]{flex-direction:row;align-items:center;gap:10px;padding:6px 6px 6px 14px}
.bar[data-kind=stop] .row{display:contents}
.bar[data-kind=stop] .brand{order:-1}
.bar[data-kind=stop] .stopm{flex:1 1 auto;min-width:0}
@media (pointer:coarse){.msgrow{min-height:44px}.btn{height:44px}.ico{width:44px}.h{top:16px;width:44px;height:48px;margin-left:-22px}button.chip,.menu button,.act{min-height:44px}.act{min-width:44px}.whole::before{content:"";position:absolute;inset:-10px 0}}
@media (prefers-reduced-transparency:reduce){.bar{${SOLID}}}
@supports not (backdrop-filter:blur(1px)){.bar{${SOLID}}}
@media (prefers-reduced-motion:reduce){
@keyframes in{from{opacity:0}}@keyframes out{to{opacity:0}}
.btn:active:not([aria-disabled=true]){scale:none}.h i{transition:none}.h:hover i{scale:none}.pri .fill{transition:none}button.chip svg{transition:none}}
@media (forced-colors:active){
.bar{background:Canvas;border-color:CanvasText;-webkit-backdrop-filter:none;backdrop-filter:none}
.h i{forced-color-adjust:none;background:Highlight;box-shadow:0 0 0 1.5px Canvas}.h i::before,.h i::after{forced-color-adjust:none;background:Canvas}
.h:focus i{outline-color:CanvasText}.tl.lock .h i{background:GrayText}
.pri,.act.primary{forced-color-adjust:none;background:Highlight;color:HighlightText;border-color:Highlight;mask:none}
.pri[aria-busy=true],.bar[data-kind=notice]:has(.act.primary) .save{background:Canvas;color:CanvasText;border-color:CanvasText}
.pri:focus-visible,.act.primary:focus-visible{outline-color:CanvasText;outline-offset:2px}
.pri .fill{forced-color-adjust:none;background:Highlight}
.chip,.menu,.whole,.toast .act{border-color:CanvasText}.chip::before{forced-color-adjust:none;background:CanvasText}
.fc.a{color:CanvasText}.fc.b{color:GrayText}.fc.c{color:Highlight}.fc.d{color:Canvas}}
`;
