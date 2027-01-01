/**
 * CSS for the bar's closed shadow root. Tokens: DESIGN §2 (warm ink, one lime accent).
 * The tokens live on `.L` (the root inside the shadow), not `:host`, because page
 * rules aimed at the host element win over `:host` and could repaint us.
 *
 * The CSS string ships as written, so its notes live here (DESIGN §8 budgets):
 * - The dock (DESIGN, "Clear dock"): no panel. Play, the strip, Settings, More, Close and Save stand apart on the
 *   video. Tiles that hold only a sign let the picture through, dark enough for the sign to read on a white page
 *   (3:1). Everything with words on it is solid: Save, Cancel, the times, the message, the tools.
 * - Below the player there is no picture to see, only the page: there the tiles are nearly solid (--tile).
 * - `--m` (0 to 1) is how near the pointer is to a tile. Tiles grow by `scale`, from their foot, so neither the
 *   strip nor any other tile moves.
 * - The two times are the handles: lime tags on the upper corners of the clip. `.h` is the slider behind each, seen
 *   only through its tag. A tag is dragged; a click on it types in it.
 * - The 30 px over the row belong to the times and the tile names. They are a margin, so the page under them can
 *   still be pressed.
 * - Under 720 px the strip has a line of its own over the tiles (placeDock() uses the same number).
 * - Saving hides Settings and More, and Cancel is exactly as wide as the two: the strip keeps its width.
 * - Tight (taller than the viewport: a tiny window, 400 % zoom): the bar gets the solid ground and scrolls.
 * - Busy is also aria-disabled (DESIGN §7), but Save's label is then the progress readout: full opacity.
 *   Progress is a 3 px lime bar under the label, so the label never sits on lime.
 * - A notice's primary action is the one lime action; Save goes quiet until the notice is gone.
 * - Saved toast: in the message line, in place of the rights line, under a dotted perforation; one line
 *   where it fits (the file name truncates), flowing text under 480. A download Chrome confirmed gets the green
 *   check, a page download only the neutral arrow.
 * - Stops: one compact row (mark, sentence, Close), at most 480 px wide (place() sets the width).
 */

export function barCSS() {
  return `
:host{all:initial}
.L{all:initial;position:absolute;inset:0;pointer-events:none;direction:ltr;
--sc-accent:#e8ff5a;--sc-on-accent:#0b0d00;--sc-toast:#2f262b;--sc-solid:#241c21;--sc-border:#ffffff24;--sc-border-hi:#ffffff47;
--sc-text:#faf9f4;--sc-text-2:#d6c8bf;--sc-text-3:#b9aaa1;--sc-ok:#4ade80;--sc-warn:#fdba74;--sc-danger:#fb8c8c;
--sc-focus:2px solid rgb(255 255 255/.9);
--sc-ui:140ms;
font:500 13px/1.35 system-ui,sans-serif;color:var(--sc-text);font-variant-numeric:tabular-nums;text-align:start;color-scheme:dark}
.L *,.L :before,.L :after{box-sizing:border-box}
[hidden]{display:none!important}
button{all:unset;box-sizing:border-box;cursor:pointer}
button:focus-visible,input:focus-visible,.msg:focus-visible{outline:var(--sc-focus);outline-offset:2px}
@keyframes out{to{opacity:0;translate:0 2px}}
@keyframes fade{from{opacity:0}}
@keyframes rise{from{opacity:0;scale:1 .84}}
@keyframes pet{from{transform:translateY(34px)}}
@keyframes step{from{rotate:-28deg}to{rotate:28deg}}
@keyframes film{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0)}}
.bar{position:absolute;left:8px;top:8px;width:min(960px,calc(100% - 16px));display:flex;flex-direction:column;align-items:center;gap:8px;container-type:inline-size;--tile:rgb(30 22 27/.56)}
.bar>*{flex-shrink:0;max-width:100%;pointer-events:auto}
.bar[data-kind=stop]{pointer-events:auto;background:var(--sc-solid);border-radius:24px;box-shadow:inset 0 0 0 1px #968681,0 3px 9px #0003}
:is(.msgrow,.precision,.back){border-radius:15px;background:var(--sc-solid);box-shadow:inset 0 0 0 1px #968681,0 4px 16px #0004}
.bar.up{flex-direction:column-reverse}
.bar.split>.precision{order:-1}
.bar.below{--tile:rgb(30 22 27/.84)}
.bar.out{animation:out var(--sc-ui) ease-in both}
.bar.wait[data-quiet]{animation:fade 1s steps(1)!important}
.enter .row>*{animation:rise .38s cubic-bezier(.2,1.4,.4,1) both}
.enter .more{animation-delay:.05s}.enter .close{animation-delay:.1s}.enter .save{animation-delay:.15s}
.enter canvas{animation:film .52s cubic-bezier(.2,1.4,.4,1) .09s both}
.enter:has(button:active) *{animation-play-state:paused!important}
.bar.tight{max-height:calc(100vh - 16px);overflow-y:auto;overscroll-behavior:contain;padding:0 6px 6px;pointer-events:auto;border-radius:16px;background:var(--sc-solid)}
.row{display:flex;align-items:center;justify-content:center;gap:10px}
.dock .row{width:100%;margin-top:30px;reading-flow:flex-visual}
.tl{position:relative;flex:1;min-width:0;height:60px;margin:0 -8px;overflow-x:clip;touch-action:pan-y;cursor:crosshair;user-select:none}
.tl canvas{position:absolute;inset:0;width:100%;height:100%}
.tl.pan{cursor:grab}.tl.lock{cursor:default}
.h{position:absolute;left:0;top:0;width:26px;height:100%;margin-left:-16px;cursor:ew-resize;touch-action:none;outline:none}
.h:last-child{margin-left:-10px}
.pet{position:absolute;left:-20px;bottom:100%;width:40px;height:38px;fill:#ff895e;overflow:visible;pointer-events:none;rotate:calc(var(--l,0)*1.2deg);transform-origin:50% 100%;transition:translate .4s cubic-bezier(.2,1.4,.4,1),rotate .25s ease-out}
.pet path+path{fill:var(--sc-solid);translate:calc(var(--l,0)*1px) 0;transform-origin:50% 47px;transition:translate .16s ease-out}
.pet rect{transform-box:fill-box;transform-origin:50% 0}.pet rect+rect{--d:-.16s}
:is(.tl:has(.hot),[data-kind=saving]) .pet rect{animation:step .16s var(--d,0s) linear infinite alternate}
.enter .pet{transition:none;animation:pet .38s cubic-bezier(.2,1.4,.4,1) .2s both}
.tl:has(.hot){cursor:ew-resize}
.tl.lock :is(.h,.ro span){cursor:default}
.ro{position:absolute;inset:auto 0 100%;font-size:14px;font-weight:700;white-space:nowrap}
.ro span{position:absolute;left:0;bottom:0;cursor:ew-resize;touch-action:none}
.ro bdi{display:block;padding:4px 10px 5px;border-radius:10px 10px 0;background:var(--sc-accent);color:var(--sc-on-accent);box-shadow:0 0 0 2px var(--sc-solid);clip-path:inset(-2px -2px 0);transform-origin:100% 100%;transition:scale .24s cubic-bezier(.2,1.4,.4,1),background-color .14s}
.out bdi{border-radius:10px 10px 10px 0;transform-origin:0 100%}
:is(.ro span:hover,.grp:has(:first-child:hover)+.ro .in,.grp:has(:last-child:hover)+.ro .out) bdi:not(:focus,.lock *),.ro .hot{background:#f4ffa3;scale:1.12}
:is(.keys .grp:has(:first-child:focus-visible)+.ro .in,.keys .grp:has(:last-child:focus-visible)+.ro .out) bdi,.ro bdi:focus{outline:var(--sc-focus);outline-offset:2px;box-shadow:0 0 0 6px var(--sc-solid);clip-path:inset(-9px)}
.ro span bdi:focus{background:var(--sc-solid);color:var(--sc-text);cursor:text}
.lock .ro bdi{background:var(--sc-solid);color:var(--sc-text);pointer-events:none}
.btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;flex:none;height:36px;padding:0 9px;border-radius:22px;
font-size:13px;font-weight:600;white-space:nowrap}
.btn,.act{transition:background-color var(--sc-ui),color var(--sc-ui)}
.ico{width:36px;padding:0}
.ico,.quiet{color:var(--sc-text-2)}
:is(.ico,.quiet,.precision button):hover{color:var(--sc-text);background:#ffffff14}
.end{flex:none;display:flex;justify-content:flex-end}
.dock .end{display:contents}
.dock .row .btn{height:54px;border-radius:15px;scale:calc(1 + var(--m,0)*.2);transform-origin:50% 100%;transition:scale .24s cubic-bezier(.2,1.4,.4,1),background-color var(--sc-ui)}
.dock .btn:active{--m:0!important}
.dock .row .ico{width:54px;color:var(--sc-text);background:var(--tile);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 0 0 1px #fff3}
.dock .row .ico:hover{background:rgb(30 22 27/.8)}
.dock .ico svg{width:22px;height:22px}
.dock .row .ico:after{content:attr(aria-label) / "";position:absolute;bottom:calc(100% + 7px);padding:3px 9px;border-radius:9px;background:var(--sc-solid);font-size:13px;opacity:0;pointer-events:none;transition:opacity .16s;z-index:2}
.dock .row .play:after{left:0}.dock .row .close:after{content:attr(data-tip) / ""}
.dock .row .ico:is(:hover,:focus-visible):after{opacity:1}
.dock .row .btn:focus-visible{box-shadow:0 0 0 6px var(--sc-solid)}
.dock .row .cancel{width:118px;padding:0;background:var(--sc-solid);box-shadow:inset 0 0 0 1px #968681}
.dock .row .cancel:hover{background:var(--sc-toast)}
.dock .row .save{width:118px;padding:0;flex-direction:column;gap:0;font-size:15px;line-height:1.2;scale:calc(1 + var(--m,0)*.06)}
.len{font-size:13px}.pri[aria-busy=true] .len{display:none}.pri[aria-busy=true] .lbl{font-size:13px;white-space:normal;text-align:center}.len.bad{color:var(--sc-warn)}
.dock .cancel:has(+[hidden]){margin-left:64px}
.bar[data-kind=saving] :is(.more,.settings){display:none}
@container(width<720px){
.dock .row{flex-wrap:wrap;gap:6px;justify-content:flex-start}
.tl{order:-1;flex:1 0 100%;height:50px;margin:0 -10px}
.dock .row .btn{height:44px;border-radius:12px}.dock .row .ico{width:44px;scale:calc(1 + var(--m,0)*.1)}.dock .ico svg{width:18px;height:18px}
.dock .row .cancel{width:94px;margin-left:0}.dock .row .save{width:104px;margin-left:auto;font-size:14px}
.dock .row .ico:after{inset:calc(100% + 7px) auto auto}
}
.whole{position:relative;height:24px;padding:0 9px;border-radius:7px;font-size:12px;border:1px solid var(--sc-border)}
button.chip:hover,:is(.whole,.toast .act):hover{border-color:var(--sc-border-hi)}
.stopm{margin:0;font-weight:600;line-height:1.4}
.precision,.precision label{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 12px;font-size:12px;color:var(--sc-text-2)}
.precision input{width:128px;margin:0;min-height:30px;accent-color:var(--sc-text);cursor:ew-resize}
.precision input::-webkit-slider-runnable-track{background:#968681;border-radius:16px}
.precision button{border:1px solid var(--sc-border-hi);border-radius:7px;min-height:30px;padding:0 9px}
.precision button:disabled{opacity:.72}
.precision{padding:8px 14px}
.precision small{font-size:12px}
.chip{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;height:30px;font-size:12px;font-weight:600;white-space:nowrap}
.chip .ct{min-width:0;overflow:hidden;text-overflow:ellipsis}
.chip svg{flex:none}
.chip em{font-style:normal;font-weight:500;color:var(--sc-text-3)}
button.chip{padding:0 10px;border-radius:8px;background:#ffffff0f;border:1px solid var(--sc-border)}
button.chip:hover{background:#ffffff1a}
button.chip svg{color:var(--sc-text-2);transition:rotate var(--sc-ui) ease-out}
button.chip[aria-expanded=true] svg{rotate:180deg}
.qw{position:relative;min-width:0;display:flex}
.menu{position:absolute;left:0;bottom:calc(100% + 6px);z-index:3;min-width:128px;padding:4px;border-radius:10px;background:var(--sc-toast);overflow-y:auto;overscroll-behavior:contain;
border:1px solid var(--sc-border);box-shadow:0 8px 24px #0008;transform-origin:0 100%;animation:rise .24s cubic-bezier(.2,1.4,.4,1)}
.menu.down{top:calc(100% + 6px);bottom:auto;transform-origin:0 0}
.menu button{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 10px;border-radius:7px;font-size:13px;white-space:nowrap;color:var(--sc-text)}
.menu button:is(:hover,:focus-visible){background:#ffffff14;outline-offset:-2px}
.menu button svg{visibility:hidden}.menu button[aria-checked=true] svg{visibility:visible}
.pri{isolation:isolate;overflow:hidden;background:var(--sc-accent);color:var(--sc-on-accent)}
.pri:hover,.act.primary:hover{filter:brightness(.92)}
.pri[aria-disabled=true]{background:var(--sc-solid);color:var(--sc-text-3);cursor:not-allowed;filter:none}
.pri[aria-busy=true]{background:#2a2d18;color:#f4f6dc;cursor:progress;filter:none}
.pri .fill{position:absolute;inset:auto 0 0 0;height:3px;z-index:-1;background:var(--sc-accent);transform-origin:0 0;transform:scaleX(var(--p,0));transition:transform 180ms linear}
.pri:not([aria-busy=true]) .fill{display:none}
.bar[data-kind=notice]:has(.act.primary) .save{background:var(--sc-solid);color:var(--sc-text);box-shadow:inset 0 0 0 1px #968681}
:is(.msgrow,.precision,.back):not([hidden]){transform-origin:50% 100%;animation:rise .24s cubic-bezier(.2,1.4,.4,1)}
.msgrow{padding:3px 14px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;min-height:30px}
.slim[data-kind=ready]>.msgrow{display:none}
.msg{text-wrap:balance;min-width:0;margin:0;font-size:12px;line-height:1.4;color:var(--sc-text-3)}
.bar[data-kind=ready] .msg{text-wrap:wrap}
.msg:not(:focus-visible) .guide{display:none}
.msg[data-tone=info]{color:var(--sc-text-2)}
.msg:is([data-tone=warn],[data-tone=error]){color:var(--sc-warn);font-weight:600}
.msg[data-tone=error]{color:var(--sc-danger)}
.acts{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 12px}.acts:empty{display:none}
.act{display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:0 2px;font-size:12px;font-weight:600;color:var(--sc-text-2);text-decoration:underline;text-decoration-color:#ffffff40;text-underline-offset:3px}
.act:hover:not(.primary,[aria-disabled=true]){color:var(--sc-text);text-decoration-color:currentColor}
.bar[data-kind=ready] .act{padding:0 6px;min-height:var(--ms-tap,28px);border-radius:7px;border:1px solid var(--sc-border);text-decoration:none}
.bar[data-kind=ready] .act:hover:not([aria-disabled=true]){background:#ffffff14;border-color:var(--sc-border-hi)}
.turned>:not(.back){display:none!important}
.back{display:grid;grid-template-columns:1fr 1fr auto;gap:2px 28px;align-items:center;padding:6px 8px 6px 14px}
.back label{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:var(--ms-tap,34px)}
.back :disabled{opacity:.5}
.back input{appearance:none;flex:none;width:38px;height:22px;margin:0;border-radius:11px;background:#7d6d67;cursor:pointer;transition:background var(--sc-ui)}
.back input:after{content:"";display:block;width:16px;height:16px;margin:3px;border-radius:50%;background:#fff;transition:translate .24s cubic-bezier(.2,1.4,.4,1)}
.back input:checked{background:var(--sc-text)}.back input:checked:after{translate:16px;background:#241c21}
.back select{height:28px;border-radius:8px;border:1px solid #968681;background:var(--sc-toast);color:inherit;font:inherit}
.back select:enabled:hover{border-color:var(--sc-text)}.back select:focus-visible{outline:var(--sc-focus);outline-offset:2px}
@supports(appearance:base-select){
.back select,.back ::picker(select){appearance:base-select}
.back select{align-items:center;width:104px;height:var(--ms-tap,28px);padding:0 9px}
.back ::picker-icon{content:"";width:6px;height:6px;border:solid;border-width:0 1.5px 1.5px 0;rotate:45deg;translate:0 -2px}
.back select:open::picker-icon{rotate:225deg;translate:0 2px}
.back ::picker(select){margin:4px 0;padding:3px;border:1px solid #968681;border-radius:11px;background:var(--sc-toast);color:var(--sc-text);box-shadow:0 4px 16px #0006}
.back option{min-height:var(--ms-tap,30px);padding:0 8px;border-radius:8px;cursor:pointer}
.back option:is(:hover,:focus-visible){background:#ffffff24}
.back option:focus-visible{outline:var(--sc-focus);outline-offset:-2px}
.back option:checked{font-weight:600}
.back ::checkmark{order:1;margin-inline-start:auto}}
.back p{margin:0;color:var(--sc-danger)}.back p:empty{display:none}
.back .btn{grid-area:1/3}.back .act{grid-area:2/3}
@container(width<480px){.back{grid-template-columns:1fr auto}.back label,.back p{grid-column:1/-1}.back .btn{grid-area:auto/2}.back .act{grid-area:auto;justify-self:start}}
.peek{position:absolute;left:0;top:0;width:164px;padding:2px;border-radius:12px;background:var(--sc-solid);box-shadow:inset 0 0 0 1px #968681,0 4px 16px #0006;font-size:12px;font-weight:600;line-height:22px;text-align:center}
.peek canvas{display:block;width:160px;height:90px;border-radius:10px;background:#0b0b0d}
.peek.bare{width:76px}.peek.bare canvas{display:none}
@container(width<440px){.precision:not(:has(label+button:enabled)) label,.precision:not(:has(label+button:enabled)) label+button,.precision small{display:none}}
.act.primary{min-height:30px;padding:0 12px;border-radius:8px;background:var(--sc-accent);color:var(--sc-on-accent);text-decoration:none}
.toast{border-top:2px dotted var(--sc-border);padding-top:2px;display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;flex:1 1 100%;min-width:0;font-size:12px;color:#ece4df;animation:fade .18s}
.torn{animation:none}
.piece{position:relative;z-index:3;flex:none;height:20px;margin:-2px 0 -1px;transform-origin:0 0}
.bar[data-kind=saved] .msg:not([data-tone=error]){display:none}
.ti{display:flex;flex:none;color:var(--sc-text-2)}
.toast[data-done] .ti{color:var(--sc-ok)}
.toast .tt{display:flex;flex:1 1 12em;min-width:0;white-space:pre}
.toast b{flex:0 1000 auto;min-width:3em;overflow:hidden;text-overflow:ellipsis;font-weight:600;color:var(--sc-text)}
.toast .act{flex:none;padding:0 10px;border:1px solid var(--sc-border);border-radius:8px;color:var(--sc-text);text-decoration:none}
@container(width<480px){.toast .tt{display:block;white-space:normal;min-width:0!important}.toast b{display:inline-block;max-width:calc(100% - 1ch);vertical-align:bottom;white-space:nowrap}}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bar[data-kind=stop] :is(.more,.tl,.play,.save,.msgrow,.precision){display:none!important}
.bar[data-kind=stop]{flex-flow:wrap;align-items:center;gap:6px 10px;padding:6px 6px 6px 14px}
.bar[data-kind=stop] .row{display:contents}
.bar[data-kind=stop] .stopm{flex:1;min-width:0}.bar[data-kind=stop] .acts{flex:1 0 100%;padding-bottom:4px}
@media(pointer:coarse){.L{--ms-tap:44px}.bar .msgrow,.bar .precision button{min-height:44px}.btn{height:44px}.ico{width:44px}.ro span{padding-top:16px}.h{width:44px;margin-left:-26px}.h:last-child{margin-left:-18px}.dock .row .ico:after{display:none}button.chip,.menu button,.act{min-height:44px}.act{min-width:44px}.whole:before{content:"";position:absolute;inset:-10px 0}}
.bar[data-quiet],.bar[data-quiet] *,.bar[data-quiet] :before,.bar[data-quiet] :after{animation:none!important;transition:none!important;scale:none!important}
@media(prefers-reduced-motion:reduce){.bar *{animation:none!important;transition:none!important;scale:none!important}}
@media(prefers-reduced-transparency:reduce){.bar.dock{--tile:var(--sc-solid)}}
@media (forced-colors:active){
.precision input::-webkit-slider-runnable-track{border:1px solid}
.bar.bar>div:not(.row),.bar[data-kind=stop],.peek,.dock .row .btn{outline:1px solid}
.dock .row .ico{background:Canvas;backdrop-filter:none}
.dock .row .btn:focus-visible{outline:3px solid Highlight}
.ro bdi:not(:focus,.lock *){forced-color-adjust:none;background:Highlight!important;color:HighlightText;box-shadow:0 0 0 2px Canvas}
.pet{fill:CanvasText}.pet path+path{fill:Canvas}
.pri,.act.primary{forced-color-adjust:none;background:Highlight;color:HighlightText;border-color:Highlight}
.pri[aria-busy=true],.bar[data-kind=notice]:has(.act.primary) .save{background:Canvas;color:CanvasText}
.back input{appearance:auto}.back input:after{content:none}
.back option:is(:hover,:focus-visible){forced-color-adjust:none;background:Highlight;color:HighlightText}
.pri:focus-visible{outline-color:CanvasText}
.pri .fill{forced-color-adjust:none;background:Highlight}
}
`;
}
