#!/usr/bin/env node
/**
 * verify_hud_layout.js · 左侧 HUD「天气 / 武器」排版几何验收（无头 Chrome + CDP）
 *
 *   node --experimental-websocket tools/verify_hud_layout.js
 *
 * 事实来源：直接抽 index.html 的真实 HUD 片段 + css/style.css 全文，内联成预览页，
 * 不另写一份 DOM（手写副本会静默漂移）。不启动 WebGL 世界，秒级出结果。
 *
 * 判据全部是 DOM 实际几何（getBoundingClientRect），不数 class、不数标签：
 *   - 三行标签同 x、不同 y；「风」不能与天气值同一行（旧 bug 的核心症状）
 *   - 三行数值右边界一致、不溢出卡片
 *   - 武器三列不重叠、内容与长数值不溢出所在列、标签等高
 *   - 数值由 36/36 换成 888/888 时列宽不变（证明 minmax(0,1fr) 真的锁住列宽）
 *
 * 反证：注入旧版 CSS（.env 三列自动流 grid + .env-row:contents、.weapons 裸 1fr），
 * 同一套判据必须至少 3 条变红；移除覆写后必须恢复全绿。恒绿断言不算验收。
 *
 * 产物：tools/shots/hud-layout-fixed.png（修复后）、hud-layout-legacy.png（反证对照）
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch } = require('./cdp.js');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');

/** 抽真实 HUD 片段（单一事实来源：index.html） */
function hudFragment() {
  const mark = '<!-- 左：飞行数据 -->';
  const start = HTML.indexOf(mark);
  const close = '</section>';
  const end = HTML.indexOf(close, start);
  if (start < 0 || end < 0) throw new Error('index.html 里找不到左侧 HUD 片段');
  return HTML.slice(start, end + close.length).replace(/\s+hidden(?=[\s>])/g, '');
}

// 旧 CSS 覆写只用于反证：把行容器打散回 grid 自动流，复现「晴朗风」串列
const LEGACY_CSS = `
  .env { display: grid !important; grid-template-columns: 46px 1fr auto !important; align-items: baseline !important; row-gap: 2px !important; }
  .env-row { display: contents !important; }
  .env-val { display: inline !important; }
  .weapons { grid-template-columns: 1fr 1fr 1fr !important; }
  .wp { min-width: auto !important; }
  .wp .label { display: inline !important; min-height: 0 !important; white-space: normal !important; }
  .wp b { white-space: normal !important; }`;

function previewHtml(legacy) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>
${CSS}
body { background: #86b45f; }
${legacy ? LEGACY_CSS : ''}
</style></head><body>
${hudFragment()}
<script>
  document.getElementById('hud-weather').textContent = '⛈️ 雷暴';
  document.getElementById('hud-wind').textContent = '25';
  document.getElementById('hud-vis').textContent = '＞9';
  document.getElementById('hud-gun').textContent = '∞';
  document.getElementById('hud-missiles').textContent = '8';
  document.getElementById('hud-targets').textContent = '36/36';
</script></body></html>`;
}

const MEASURE = `(function(){
  var box = function(e){ var r = e.getBoundingClientRect();
    return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height}; };
  var rows = [].slice.call(document.querySelectorAll('.env-row'));
  var wps  = [].slice.call(document.querySelectorAll('.weapons .wp'));
  return JSON.stringify({
    counts: { rows: rows.length, wps: wps.length },
    env: box(document.querySelector('.env')),
    wbox: box(document.querySelector('.weapons')),
    rows: rows.map(function(r){ return {
      row: box(r), label: box(r.querySelector('.label')), val: box(r.querySelector('.env-val'))
    }; }),
    wps: wps.map(function(w){ return {
      wp: box(w), label: box(w.querySelector('.label')), val: box(w.querySelector('b'))
    }; })
  });
})()`;

const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 1 : tol);

/** 一套判据同时用于正常态 / 反证态 / 恢复态；返回所有失败项 */
async function verify(cdp, tag) {
  const fails = [];
  const ok = (name, cond, detail) => {
    if (!cond) fails.push(name + (detail ? ' · ' + detail : ''));
  };
  const m = JSON.parse(await cdp.evalJs(MEASURE));

  // 先断锚点找得到，再断关系：否则空数组会让后续断言恒真
  ok('锚点：3 行天气 / 3 列武器', m.counts.rows === 3 && m.counts.wps === 3,
    JSON.stringify(m.counts));
  if (m.counts.rows !== 3 || m.counts.wps !== 3) return { fails, m };

  const R = m.rows, W = m.wps;
  for (let i = 0; i < 3; i++) {
    ok('天气第 ' + (i + 1) + ' 行标签左对齐', near(R[i].label.l, R[0].label.l),
      'l=' + R[i].label.l.toFixed(1) + ' 基准=' + R[0].label.l.toFixed(1));
    ok('天气第 ' + (i + 1) + ' 行数值右边界一致', near(R[i].val.r, R[0].val.r),
      'r=' + R[i].val.r.toFixed(1) + ' 基准=' + R[0].val.r.toFixed(1));
    ok('天气第 ' + (i + 1) + ' 行数值不溢出卡片',
      R[i].val.l >= m.env.l - 1 && R[i].val.r <= m.env.r + 1,
      'val=[' + R[i].val.l.toFixed(1) + ',' + R[i].val.r.toFixed(1) + '] env=[' +
      m.env.l.toFixed(1) + ',' + m.env.r.toFixed(1) + ']');
  }
  ok('天气三行彼此分离', R[1].label.t > R[0].label.t + 10 && R[2].label.t > R[1].label.t + 10,
    'tops=' + R.map(function (r) { return r.label.t.toFixed(1); }).join(','));
  // 旧 bug 的核心症状：「风」被塞进第一行天气值后面
  ok('「风」标签不与天气值同行', R[0].val.b <= R[1].label.t + 2,
    '天气值 bottom=' + R[0].val.b.toFixed(1) + ' 风 top=' + R[1].label.t.toFixed(1));

  for (let i = 0; i < 3; i++) {
    ok('武器第 ' + (i + 1) + ' 列在卡片内',
      W[i].wp.l >= m.wbox.l - 1 && W[i].wp.r <= m.wbox.r + 1);
    ok('武器第 ' + (i + 1) + ' 列数值不溢出列',
      W[i].val.l >= W[i].wp.l - 1 && W[i].val.r <= W[i].wp.r + 1,
      'val=[' + W[i].val.l.toFixed(1) + ',' + W[i].val.r.toFixed(1) + '] col=[' +
      W[i].wp.l.toFixed(1) + ',' + W[i].wp.r.toFixed(1) + ']');
    ok('武器第 ' + (i + 1) + ' 列标签等高', near(W[i].label.h, W[0].label.h),
      'h=' + W[i].label.h.toFixed(1) + ' 基准=' + W[0].label.h.toFixed(1));
  }
  ok('武器三列互不重叠', W[0].wp.r <= W[1].wp.l + 1 && W[1].wp.r <= W[2].wp.l + 1,
    'edges=' + W.map(function (w) { return w.wp.l.toFixed(1) + '~' + w.wp.r.toFixed(1); }).join(' | '));

  // 长数值不改列宽：minmax(0,1fr) 的专属判据（裸 1fr 会被 min-content 撑宽）
  const before = W.map(function (w) { return [w.wp.l, w.wp.w]; });
  await cdp.evalJs("document.getElementById('hud-targets').textContent='888/888'");
  const wide = JSON.parse(await cdp.evalJs(MEASURE));
  await cdp.evalJs("document.getElementById('hud-targets').textContent='36/36'");
  const afterW = wide.wps.map(function (w) { return [w.wp.l, w.wp.w]; });
  const stable = before.every(function (v, i) {
    return near(v[0], afterW[i][0], 0.5) && near(v[1], afterW[i][1], 0.5);
  });
  ok('长数值不撑宽武器列', stable,
    '前=' + JSON.stringify(before.map(function (v) { return v[1].toFixed(1); })) +
    ' 后=' + JSON.stringify(afterW.map(function (v) { return v[1].toFixed(1); })));

  console.log('[' + tag + '] ' + (fails.length ? 'FAIL ' + fails.length + ' 项' : '全部通过') +
    (fails.length ? '\n  - ' + fails.join('\n  - ') : ''));
  return { fails, m };
}

async function shot(cdp, file) {
  const clip = JSON.parse(await cdp.evalJs(`(function(){
    var a = document.querySelector('.env').getBoundingClientRect();
    var b = document.querySelector('.weapons').getBoundingClientRect();
    return JSON.stringify({x: Math.max(0, a.left - 8), y: Math.max(0, a.top - 8),
      width: a.width + 16, height: b.bottom - a.top + 16, scale: 3});
  })()`));
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip });
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const tmp = path.join(os.tmpdir(), 'vf-hud-layout.html');
  fs.writeFileSync(tmp, previewHtml(false), 'utf8');
  const url = 'file:///' + tmp.replace(/\\/g, '/');
  const cdp = await launch({ windowSize: '1200,900' });
  try {
    await cdp.navigate(url);
    if (!await cdp.waitFor('!!document.querySelector(".env-row") && !!document.querySelector(".weapons .wp")', 8000)) {
      throw new Error('预览页未就绪');
    }

    const fixed = await verify(cdp, '修复后');
    await shot(cdp, path.join(SHOTS, 'hud-layout-fixed.png'));

    // 反证：旧 CSS 必须让判据变红
    await cdp.evalJs(`(function(){
      var s = document.createElement('style'); s.id = 'legacy-css';
      s.textContent = ${JSON.stringify(LEGACY_CSS)};
      document.head.appendChild(s);
    })()`);
    const legacy = await verify(cdp, '旧 CSS 反证');
    await shot(cdp, path.join(SHOTS, 'hud-layout-legacy.png'));

    // 恢复：移除覆写后必须重新全绿
    await cdp.evalJs("document.getElementById('legacy-css').remove()");
    const restored = await verify(cdp, '移除覆写后');

    const counterOk = legacy.fails.length >= 3;
    console.log('\n汇总：修复后 ' + (fixed.fails.length ? 'FAIL' : 'PASS') +
      ' · 反证 ' + (counterOk ? 'PASS（' + legacy.fails.length + ' 项变红）' : 'FAIL（断言恒绿，不可信）') +
      ' · 恢复 ' + (restored.fails.length ? 'FAIL' : 'PASS'));
    console.log('截图：tools/shots/hud-layout-fixed.png、hud-layout-legacy.png');
    if (fixed.fails.length || !counterOk || restored.fails.length) process.exitCode = 1;
  } finally {
    cdp.close();
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
  }
})().catch((e) => { console.error('异常：' + (e && e.message ? e.message : e)); process.exit(1); });
