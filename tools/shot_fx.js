#!/usr/bin/env node
/**
 * shot_fx.js · 贴地 / 贴水互动特效验收截图
 *
 *   node tools/shot_fx.js
 *
 * 四个场景：低空掠草地（扬尘）、低空掠湖面（涟漪 + 水花）、跑道滑跑（轮胎烟）、
 * 高空（对照：不该有任何互动特效）。每场推进若干帧让粒子累积，再截图落盘。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { launch } = require('./cdp.js');
const png = require('./png.js');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');

// 湖心（lat -6, lon 22）是水面；机场西侧草地；跑道中段
const SCENES = [
  { tag: 'dust', label: '低空掠草地', place: { lat: 4, lon: -10, agl: 9, speed: 48, heading: 90 } },
  { tag: 'water', label: '低空掠湖面', place: { lat: -6, lon: 22, agl: 5, speed: 50, heading: 90 } },
  { tag: 'runway', label: '跑道滑跑', place: { lat: 0, lon: 0, agl: 0, speed: 30, heading: 90, onGround: true, throttle: 1 } },
  { tag: 'high', label: '高空对照', place: { lat: 4, lon: -10, agl: 300, speed: 48, heading: 90 } }
];

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const cdp = await launch({ windowSize: '1440,900' });
  try {
    await cdp.navigate(URL);
    const ready = await cdp.waitFor('!!(window.__vf && window.__vf.isReady())', 240000, 500);
    if (!ready) { console.log('页面未就绪'); return; }
    await cdp.evalJs('window.__vf.start(false); window.__vf.setFrozen(true);');
    await cdp.evalJs('window.__vf.setWeather("clear"); window.__vf.advance(4, 1/20)');

    for (const sc of SCENES) {
      await cdp.evalJs('window.__vf.resetFx()');
      const placed = await cdp.evalJson(`window.__vf.place(${JSON.stringify(sc.place)})`);
      // 推进画面让粒子累积（不动物理，飞机停在原地 → 粒子会一直生成在同一个位置）
      await cdp.evalJs('window.__vf.advance(1.2, 1/30)');
      const fx = await cdp.evalJson('window.__vf.fxInfo()');
      const buf = await cdp.screenshot();
      const file = path.join(SHOTS, `fx-${sc.tag}.png`);
      fs.writeFileSync(file, buf);
      const img = png.decode(buf);
      console.log(`${sc.label}（地面 ${placed.ground}，离地 ${placed.agl.toFixed(0)} m）：` +
        `扬尘 ${fx.dust} 水花 ${fx.spray} 涟漪 ${fx.ripples} 尾迹带 ${fx.trailsVisible} 接触阴影 ${fx.contact} ` +
        `强度 [尘 ${fx.last.dust.toFixed(2)} 水 ${fx.last.spray.toFixed(2)} 涡 ${fx.last.vortex.toFixed(2)} 尾 ${fx.last.trail.toFixed(2)}] → ${path.basename(file)}`);
    }
    const errs = cdp.consoleErrors().concat(cdp.exceptions());
    console.log(errs.length ? '控制台错误:\n' + errs.slice(0, 4).join('\n').slice(0, 1500) : '无控制台错误');
  } catch (err) {
    console.log('异常：' + (err && err.message ? err.message : err));
    console.log(cdp.consoleErrors().concat(cdp.exceptions()).slice(0, 4).join('\n').slice(0, 1500));
  } finally {
    cdp.close();
  }
})();
