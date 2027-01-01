import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { startFixtureServer } from '../fixtures/server.mjs';
import { join } from 'node:path';

const code = await build({
  stdin: {resolveDir:process.cwd(), contents:`
    import { createClipBar } from './src/ui/bar';
    const v=document.querySelector('video');
    window.saved=0;
    const noop=()=>{};
    const bar=createClipBar({
      windowStart:0,windowEnd:v.duration,range:{start:20,end:70},mode:'fast',modeDetail:'MP4',
      playhead:0,state:{kind:'ready'},buffered:[],played:[],marks:{},heights:[],height:null,maxClip:120
    },{onSave:()=>window.saved++,onClose:()=>bar.destroy(),onRangeChange:noop,onSeek:noop,
       onHeight:noop,onCancel:noop,onAction:noop,onPlaySelection:noop},v);
    window.bar=bar;
    bar.place(new DOMRect(8,0,Math.min(850,innerWidth-16),285),{width:innerWidth,height:innerHeight});
    bar.focus();
  `},
  bundle:true,write:false,inject:['scripts/demo-i18n.ts'],
  define:{__PC_TARGET__:'"store"',__PC_E2E__:'true',__PC_HANDOFF__:'false',__PC_BLOCKED_HOSTS__:'[]'},
});
const server = await startFixtureServer();
const browser = await chromium.launch({channel:'chromium',headless:true});
try {
  for (const width of [1440,390,320]) for (const reducedMotion of ['no-preference','reduce']) {
    const p=await browser.newPage({viewport:{width,height:820},reducedMotion});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(server.url+'/pages/mp4.html');
    await p.waitForFunction(()=>document.querySelector('video').readyState>=2);
    const v=p.locator('video');
    await v.evaluate(async v=>{
      if (!v.paused) await new Promise(resolve=>{v.addEventListener('pause',()=>resolve(),{once:true});v.pause();});
      window.positions=[];
      v.addEventListener('seeked',()=>window.positions.push(v.currentTime));
    });
    const original=await v.evaluate(v=>v.currentTime);
    await p.addScriptTag({content:code.outputFiles[0].text});
    const bar=p.locator('.bar.dock'), track=bar.locator('.tl');
    const range=()=>bar.locator('.h').evaluateAll(h=>h.map(el=>Number(el.getAttribute('aria-valuenow'))));
    // The strip's own padding hangs over the bar's edges, so look at what can be seen: every control and
    // time is whole inside the window, and no row of text or tools is wider than its place.
    const check=async()=>expect(await bar.evaluate(el=>{
      const shown=s=>[...el.querySelectorAll(s)].filter(e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden');
      const cut=shown('.btn,.ro bdi,.msg,.precision button,.precision input').filter(e=>{const r=e.getBoundingClientRect();return r.left<0||r.right>innerWidth||r.top<0||r.bottom>innerHeight;});
      const wide=shown('.msgrow,.precision,.save').filter(e=>e.scrollWidth>e.clientWidth+1);
      return [...cut,...wide].map(e=>e.className);
    })).toEqual([]);
    const shot=async name=>{
      if(process.env.MS_PREVIEW_SHOTS) await bar.screenshot({path:join(process.env.MS_PREVIEW_SHOTS,`${width}-${reducedMotion}-${name}.png`)});
    };
    const strip=async()=>{const {x,y,width:w}=await track.boundingBox();return [x,y,w].map(Math.round);};
    const colours=()=>track.locator('canvas').evaluate(c=>{
      const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
      return new Set(new Uint32Array(data.buffer)).size;
    });
    // At rest: the strip, the tiles and Save, and nothing behind them.
    await expect(bar).toHaveClass(/slim/);
    await expect(bar).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    await expect(bar.locator('.msgrow')).toBeHidden();
    await expect(bar.locator('.save')).toBeVisible();
    // Save stands at the end of the dock, and no two controls touch.
    const boxes=await bar.locator('.row .btn:visible').evaluateAll(b=>b.map(e=>{const r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom];}));
    for(const [i,a] of boxes.entries()) for(const c of boxes.slice(i+1)) expect(a[2]<=c[0]||c[2]<=a[0]||a[3]<=c[1]||c[3]<=a[1]).toBe(true);
    // The two times are the handles: each stands on its corner of the clip, over the film, outside what is kept.
    const f=await track.boundingBox(), px=t=>f.x+16+(f.width-32)*t/120;
    const tags=()=>bar.locator('.ro bdi').evaluateAll(h=>h.map(e=>e.getBoundingClientRect().toJSON()));
    const [left,right]=await tags();
    // Only the end of the strip pushes one inwards, so it is never cut off.
    for(const [gap,room] of [[left.right-px(20),left.left-f.x],[px(70)-right.left,f.x+f.width-right.right]])
      expect(room<11 ? gap>0 && gap<12 : Math.abs(gap)<=3).toBe(true);
    for(const tag of [left,right]) expect(Math.abs(tag.bottom-f.y)).toBeLessThanOrEqual(4);
    expect(await bar.locator('.h').evaluateAll(h=>h.map(e=>e.childElementCount))).toEqual([0,0]);
    // Nobody meets the mascot without asking for it.
    await expect(bar.locator('.pet')).toBeHidden();
    await check();
    const home=await strip();
    // The strip fills by itself, and the page's player never moves for it.
    await expect.poll(colours,{timeout:12000}).toBeGreaterThan(100);
    await shot('start');
    await p.mouse.move(home[0]+home[2]/2,home[1]+20);
    await expect(p.locator('.peek')).toBeVisible();
    await p.mouse.move(2,2);
    await expect(p.locator('.peek')).toBeHidden();
    expect(await range()).toEqual([20,70]);
    await p.keyboard.press('Enter');
    await expect(bar.locator('.msgrow')).toBeVisible();
    expect(await p.evaluate(()=>window.saved)).toBe(0);
    const motion=()=>bar.evaluate(el=>el.getAnimations({subtree:true}).filter(a=>a.playState==='running').length);
    if(reducedMotion==='reduce') expect(await motion()).toBe(0);
    await check();
    await expect.poll(motion).toBe(0);
    // The dock and one line of text (the tiles take a row of their own on a phone), and the strip stays where it was.
    expect((await bar.boundingBox()).height).toBeLessThanOrEqual(width<720?170:130);
    expect(await strip()).toEqual(home);
    await expect(bar.locator('.precision')).toBeHidden();
    await shot('open');
    await bar.locator('.more').click();
    await expect(bar.locator('.precision')).toBeVisible();
    await expect(bar.getByRole('button',{name:'Preview frames'})).toBeHidden();
    await expect.poll(motion).toBe(0);
    expect(await strip()).toEqual(home);
    await check();
    await shot('tools');
    await bar.locator('.more').click();
    await expect(bar.locator('.precision')).toBeHidden();
    expect(await v.evaluate(v=>v.currentTime)).toBe(original);
    expect(await p.evaluate(()=>window.positions)).toEqual([]);
    expect(await range()).toEqual([20,70]);
    const drag=async (from,to,cancel=false)=>{
      const b=await track.boundingBox(), x=t=>b.x+16+(b.width-32)*t/120;
      await p.mouse.move(x(from),b.y+b.height/2);
      await p.mouse.down();
      await p.mouse.move(x(to),b.y+b.height/2,{steps:8});
      if(cancel) await p.keyboard.press('Escape');
      await p.mouse.up();
    };
    // Pulling a time moves its end of the clip and nothing else; Escape puts it back.
    const pull=async (which,by,cancel=false)=>{
      const b=await bar.locator('.ro bdi').nth(which).boundingBox(), y=b.y+b.height/2;
      await p.mouse.move(b.x+b.width/2,y);
      await p.mouse.down();
      await p.mouse.move(b.x+b.width/2+by,y,{steps:8});
      if(cancel) await p.keyboard.press('Escape');
      await p.mouse.up();
      await p.mouse.move(2,2);
      await expect.poll(motion).toBe(0);
    };
    await pull(0,30,true);
    expect(await range()).toEqual([20,70]);
    await pull(0,30);
    const moved=await range();
    expect(moved[0]).toBeGreaterThan(21);
    expect(moved[1]).toBe(70);
    await pull(1,-30);
    const both=await range();
    expect(both[0]).toBe(moved[0]);
    expect(both[1]).toBeLessThan(69);
    // A press without a pull types there instead.
    const typed=bar.locator('.ro bdi').first();
    await typed.click();
    await expect(typed).toBeFocused();
    expect(await range()).toEqual(both);
    await p.keyboard.type('0:20');
    await p.keyboard.press('Enter');
    const last=bar.locator('.ro bdi').nth(1);
    await last.click();
    await p.keyboard.type('1:10');
    await p.keyboard.press('Enter');
    await expect.poll(range).toEqual([20,70]);
    await expect.poll(motion).toBe(0);
    expect(await strip()).toEqual(home);
    await drag(44,57,true);
    expect(await range()).toEqual([20,70]);
    await drag(44,57);
    const [a,b]=await range();
    expect(a).toBeGreaterThan(30);
    expect(b-a).toBeCloseTo(50,3);
    await expect(bar.locator('.save')).toBeVisible();
    await expect.poll(motion).toBe(0);
    await drag(96,113);
    expect((await range())[0]).toBeGreaterThan(90);
    await p.evaluate(()=>window.bar.update({range:{start:0,end:document.querySelector('video').duration},maxClip:300}));
    await expect.poll(motion).toBe(0);
    await drag(33,66);
    const full=await range();
    expect(full[0]).toBeGreaterThan(30);
    expect(full[1]).toBeLessThan(70);
    // X exposes fractional milliseconds, while the clip range uses whole ms.
    await p.evaluate(()=>window.bar.update({windowEnd:15.046439,range:{start:0,end:15.046}}));
    await expect.poll(motion).toBe(0);
    await drag(30,70);
    const [start,end]=await range();
    expect(start).toBeGreaterThan(3);
    expect(end).toBeLessThan(10);
    expect(end-start).toBeGreaterThan(4);
    const out=bar.getByRole('slider',{name:'Clip end'});
    await out.press('End');
    expect(await range()).toEqual([start,15.046]);
    await out.press('ArrowLeft');
    expect((await range())[1]).toBeLessThan(15.046);
    await out.press('End');
    await expect.poll(motion).toBe(0);
    expect(await range()).toEqual([start,15.046]);
    expect(await p.evaluate(()=>window.saved)).toBe(0);
    await bar.locator('.close').click();
    await expect(bar).toHaveCount(0);
    // A new bar rests again, and the first pull on the strip opens the line without moving the strip.
    await p.addScriptTag({content:code.outputFiles[0].text});
    await expect(bar).toHaveClass(/slim/);
    await expect.poll(motion).toBe(0);
    const rest=await strip();
    await drag(44,57);
    expect((await range())[0]).toBeGreaterThan(30);
    await expect(bar).not.toHaveClass(/slim/);
    expect(await strip()).toEqual(rest);
    // The mascot comes when it is asked for, stands between the two times or on top of them, and lets every press through.
    await bar.evaluate(()=>{
      window.bar.destroy();
      window.chrome??={};
      window.chrome.storage={local:{get:async()=>({barView:{mascot:true},clipped:true}),set:async()=>{}}};
    });
    await expect(bar).toHaveCount(0);
    await p.addScriptTag({content:code.outputFiles[0].text});
    await expect(bar.locator('.pet')).toBeVisible();
    await expect.poll(motion).toBe(0);
    const stands=async()=>{
      const pet=await bar.locator('.pet').boundingBox(), [a,b]=await tags();
      return (pet.x>=a.right-1 && pet.x+pet.width<=b.left+1) || pet.y+pet.height<=Math.min(a.top,b.top)+4;
    };
    await expect.poll(stands).toBe(true);
    await shot('mascot');
    await p.evaluate(()=>window.bar.update({range:{start:50,end:51}}));
    await expect.poll(motion).toBe(0);
    await expect.poll(stands).toBe(true);
    expect(await bar.locator('.pet').evaluate(e=>getComputedStyle(e).pointerEvents)).toBe('none');
    expect(errors).toEqual([]);
    console.log('PASS',width,reducedMotion);
    await p.close();
  }
  // A MediaSource player: no second element can open it, so its own player is stepped through, only on request.
  const p=await browser.newPage({viewport:{width:1440,height:820}});
  await p.goto(server.url+'/pages/hls.html');
  await p.waitForFunction(()=>{const v=document.querySelector('video');return v.readyState>=2 && v.duration>0;});
  const v=p.locator('video');
  await v.evaluate(v=>{v.pause();window.positions=[];v.addEventListener('seeked',()=>window.positions.push(v.currentTime));});
  const original=await v.evaluate(v=>v.currentTime);
  await p.addScriptTag({content:code.outputFiles[0].text});
  const bar=p.locator('.bar.dock');
  await bar.locator('.more').click();
  const scan=bar.getByRole('button',{name:'Preview frames'});
  await expect(scan).toBeVisible();
  expect(await p.evaluate(()=>window.positions)).toEqual([]);
  await scan.click();
  await expect.poll(()=>p.evaluate(()=>window.positions.length),{timeout:12000}).toBeGreaterThan(3);
  await expect(scan).toBeVisible({timeout:12000});
  await expect.poll(()=>v.evaluate((v,t)=>v.paused && !v.seeking && Math.abs(v.currentTime-t)<0.01,original),{timeout:12000}).toBe(true);
  await p.close();
  console.log('PASS frames on request for a MediaSource player');
} finally {
  await browser.close();
  await server.close();
}
