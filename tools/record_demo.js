#!/usr/bin/env node
/**
 * record_demo.js · 用无头 Chrome 逐帧录制**真实连续游戏画面**（零依赖）
 *
 *   node tools/record_demo.js [--frames=72] [--quality=medium] [--dt=0.12]
 *     → tools/tmp/live-frames/live-000.png ...
 *   node tools/make_demo_gif.js --live
 *     → tools/shots/demo-live.gif（12.5 fps 循环）
 *
 * 物理用页面探针 __vf.step() 按固定步长确定性推进（软件渲染帧率低，不能靠实时等待），
 * 但起飞、拉杆、滚转、开火一律走 CDP 真实键盘 / 鼠标事件；每推进一帧就截一帧，
 * 所以 GIF 里是连续时间上的真实渲染，不是把不同阶段的截图拼成幻灯片。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { launch, sleep } = require('./cdp.js');
const png = require('./png.js');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(__dirname, 'tmp', 'live-frames');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : d;
};
const N = parseInt(arg('frames', '72'), 10);
const QUALITY = arg('quality', 'medium');
const DT = parseFloat(arg('dt', '0.12'));

const VK = { ShiftLeft: 16, KeyS: 83, KeyD: 68, KeyA: 65, KeyJ: 74 };
const KEYNAME = { ShiftLeft: 'Shift' };
async function keyDown(cdp, code) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', code, key: KEYNAME[code] || code.replace('Key', '').toLowerCase(),
    windowsVirtualKeyCode: VK[code] || 0, nativeVirtualKeyCode: VK[code] || 0
  });
}
async function keyUp(cdp, code) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', code, key: KEYNAME[code] || code.replace('Key', '').toLowerCase(),
    windowsVirtualKeyCode: VK[code] || 0, nativeVirtualKeyCode: VK[code] || 0
  });
}
async function click(cdp, selector) {
  const r = await cdp.evalJson(`(function(){var e=document.querySelector(${JSON.stringify(selector)});var b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
}

/** 32×18 网格采样：相邻帧的平均亮度差（0..1），用于证明画面真的在动 */
function gridDiff(a, b) {
  let sum = 0, n = 0;
  for (let gy = 0; gy < 18; gy++) for (let gx = 0; gx < 32; gx++) {
    const x = Math.floor(a.width * (gx + 0.5) / 32);
    const y = Math.floor(a.height * (gy + 0.5) / 18);
    sum += Math.abs(png.lum(a, x, y) - png.lum(b, x, y)) / 255;
    n++;
  }
  return sum / n;
}
/** 量化颜色种类：排除「画面全黑 / 纯色」这种假成功 */
function variety(img) {
  const set = new Set();
  for (let gy = 0; gy < 18; gy++) for (let gx = 0; gx < 32; gx++) {
    const x = Math.floor(img.width * (gx + 0.5) / 32);
    const y = Math.floor(img.height * (gy + 0.5) / 18);
    const i = (y * img.width + x) * img.channels;
    set.add((img.data[i] >> 4) + ',' + (img.data[i + 1] >> 4) + ',' + (img.data[i + 2] >> 4));
  }
  return set.size;
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const f of fs.readdirSync(OUT_DIR)) {
    if (/^live-\d+\.png$/.test(f)) fs.unlinkSync(path.join(OUT_DIR, f));  // 只清自己上一轮的帧
  }
  const t0 = Date.now();
  const cdp = await launch({ windowSize: '1440,900' });
  let recorded = 0;
  try {
    await cdp.navigate(URL);
    const ready = await cdp.waitFor('!!(window.__vf && window.__vf.isReady())', 240000, 500);
    if (!ready) throw new Error('页面未就绪：' + cdp.consoleErrors().concat(cdp.exceptions()).join('\n'));
    await cdp.evalJs(`window.__vf.setQuality(${JSON.stringify(QUALITY)})`);

    // 真实点击开始（同时解锁音频），随后冻结主循环物理，改由 step() 确定性推进
    await click(cdp, '#btn-start');
    await sleep(300);
    await cdp.evalJs('window.__vf.setFrozen(true)');

    // 起飞准备（不录）：真实推油门滑跑 → 真实拉杆离地 → 爬升到巡航高度
    await keyDown(cdp, 'ShiftLeft');
    let snap = null;
    for (let i = 0; i < 80; i++) {
      snap = await cdp.evalJson('window.__vf.step(0.5)');
      if (snap.speed > 33) break;
    }
    if (!snap || snap.speed <= 33) throw new Error('滑跑未达到起飞速度：' + JSON.stringify(snap));
    await keyDown(cdp, 'KeyS');
    snap = await cdp.evalJson('window.__vf.step(3)');
    await keyUp(cdp, 'KeyS');
    snap = await cdp.evalJson('window.__vf.step(4)');
    if (snap.crashed) throw new Error('起飞后坠毁：' + snap.crashed);
    console.log(`起飞完成：速度 ${snap.speed.toFixed(1)} m/s，离地 ${snap.agl.toFixed(0)} m，画质 ${QUALITY}`);

    const imgs = [];
    for (let i = 0; i < N; i++) {
      if (i === 10) await keyDown(cdp, 'KeyD');        // 压右坡度转弯
      if (i === 26) { await keyUp(cdp, 'KeyD'); await keyDown(cdp, 'KeyA'); }  // 反滚
      if (i === 42) await keyUp(cdp, 'KeyA');
      if (i === 48) await keyDown(cdp, 'KeyJ');        // 机枪曳光弹
      if (i === 60) await keyUp(cdp, 'KeyJ');
      if (i === 62) await keyDown(cdp, 'KeyD');        // 末段再压一次坡度，避免后半程画面变平
      snap = await cdp.evalJson(`window.__vf.step(${DT})`);
      const buf = await cdp.screenshot();
      if (!buf || buf.length < 10000) throw new Error('第 ' + i + ' 帧截图为空');
      const file = path.join(OUT_DIR, `live-${String(i).padStart(3, '0')}.png`);
      fs.writeFileSync(file, buf);
      const img = png.decode(buf);
      imgs.push(img);
      recorded++;
      if (i % 12 === 0 || i === N - 1) {
        console.log(`  帧 ${String(i).padStart(3, '0')}  速度 ${snap.speed.toFixed(0)} m/s  离地 ${snap.agl.toFixed(0)} m  ` +
          `坡度 ${(snap.roll * 180 / Math.PI).toFixed(0)}°  ${(img.width)}×${img.height}`);
      }
      if (snap.crashed) { console.log('  物理判定坠毁，提前收尾：' + snap.crashed); break; }
    }
    for (const code of ['ShiftLeft', 'KeyD', 'KeyA', 'KeyJ']) await keyUp(cdp, code);

    // 真实判据：不是空白、不是纯色、相邻帧确实在变
    const varieties = imgs.map(variety);
    const diffs = [];
    for (let i = 1; i < imgs.length; i++) diffs.push(gridDiff(imgs[i - 1], imgs[i]));
    const moving = diffs.filter((d) => d > 0.004).length;
    const minVariety = Math.min(...varieties);
    console.log(`录帧 ${recorded} 张，耗时 ${((Date.now() - t0) / 1000).toFixed(1)} s；` +
      `颜色种类最少 ${minVariety}，相邻帧差异均值 ${(diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(4)}，` +
      `明显变化帧 ${moving}/${diffs.length}`);
    if (recorded < 8) throw new Error('有效帧数不足');
    if (minVariety < 10) throw new Error('存在纯色 / 空白帧（颜色种类 ' + minVariety + '）');
    if (moving < diffs.length * 0.8) throw new Error('画面基本静止，不是连续演示');
    const errs = cdp.consoleErrors().concat(cdp.exceptions());
    if (errs.length) throw new Error('控制台错误：\n' + errs.join('\n'));
    console.log('自检通过：画面非空、逐帧在动、无控制台错误');
  } catch (err) {
    console.log('失败：' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  } finally {
    cdp.close();
  }
})();
