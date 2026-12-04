#!/usr/bin/env node
/**
 * shot_env.js · 天气 / 画面验收截图（无头 Chrome + CDP）
 *
 *   node tools/shot_env.js [预设 ...]
 *
 * 页面启动后依次切到各天气预设，推进画面让过渡走完，截图落盘到 tools/shots/env-*.png，
 * 同时打印渲染管线状态与控制台错误。默认跑全部五个预设。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { launch, sleep } = require('./cdp.js');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const PRESETS = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const LIST = PRESETS.length ? PRESETS : ['clear', 'cloudy', 'rain', 'fog', 'windy'];
const QUALITY = (process.argv.find((a) => a.startsWith('--quality=')) || '--quality=medium').split('=')[1];

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const cdp = await launch({ windowSize: '1440,900' });
  try {
    await cdp.navigate(URL);
    const ready = await cdp.waitFor('!!(window.__vf && window.__vf.isReady())', 240000, 500);
    console.log('ready =', ready);
    if (!ready) {
      console.log('errors:', cdp.consoleErrors().concat(cdp.exceptions()).join('\n'));
      return;
    }
    await cdp.evalJs(`window.__vf.setQuality(${JSON.stringify(QUALITY)})`);
    // 起飞到空中再拍：跑道上空看不到水面与地形层次
    await cdp.evalJs('window.__vf.start(false); window.__vf.setFrozen(true);');
    await cdp.evalJs('window.__vf.step(1)');
    await cdp.evalJs('(function(){var s=window.__vf.state();s.onGround=false;s.phase="airborne";s.tookOff=true;})()');
    await cdp.evalJson('window.__vf.aimAtNearestTarget()');
    await cdp.evalJs('window.__vf.step(1.5)');

    for (const p of LIST) {
      await cdp.evalJs(`window.__vf.setWeather(${JSON.stringify(p)})`);
      await cdp.evalJs('window.__vf.advance(6, 1/20)');          // 过渡约 3 秒，多跑一倍
      const info = await cdp.evalJson('window.__vf.gfxInfo()');
      const w = await cdp.evalJson('window.__vf.weather()');
      const buf = await cdp.screenshot();
      const file = path.join(SHOTS, `env-${p}.png`);
      fs.writeFileSync(file, buf);
      console.log(`${p}: 亮度 ${w.sunIntensity.toFixed(2)} 能见度 ${w.visibility.toFixed(0)} m 雨 ${w.precip.toFixed(2)} ` +
        `云 ${w.cloudCover.toFixed(2)} 雨丝 ${info.rain} 云朵 ${info.clouds} drawCalls ${info.calls} → ${path.basename(file)}`);
    }
    const errs = cdp.consoleErrors().concat(cdp.exceptions());
    console.log(errs.length ? '控制台错误:\n' + errs.join('\n') : '无控制台错误');
  } catch (err) {
    console.log('异常：' + (err && err.message ? err.message : err));
    console.log(cdp.consoleErrors().concat(cdp.exceptions()).join('\n'));
  } finally {
    cdp.close();
  }
})();
