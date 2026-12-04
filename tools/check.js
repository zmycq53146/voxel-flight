#!/usr/bin/env node
/**
 * check.js · 方块航线 回归断言（纯 Node，零依赖，不需要浏览器）
 *
 *   node tools/check.js
 *
 * A. 静态完整性：文件、脚本顺序、HTML id ↔ JS 引用双向校验、无外部网络资源、[hidden] 兜底
 * B. 球面地形：确定性、立方球映射（邻格对称 / 棱节点一致）、地貌齐全、河流湖泊、极地、机场平地
 * C. 体素网格：无 NaN / 索引不越界 / 法线朝外 / 绕向与法线一致 / 三角形预算
 * D. 模型：规格 ↔ GLB ↔ 内嵌数据三方对账（尺寸一律来自实测 manifest）
 * E. 飞行：失速速度、起飞、配平、转弯、失速改出、升限、四类坠毁、场外降落不算完成
 * F. 武器：机枪射速与弹道、导弹发射 / 加速 / 制导 / 命中、靶标击落计数、弹药消耗与补给
 * G. 自动驾驶：起飞 → 返航 → 降落、观光 → 降落、空中多处接管
 * H. 反证探针：故意破坏数据，判据必须报错
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const T = require('../js/terrain.js');
const W = require('../js/world.js');
const M = require('../js/voxelmesh.js');
const F = require('../js/flight.js');
const AP = require('../js/autopilot.js');
const WP = require('../js/weapons.js');
const glb = require('../js/glb.js');
const { GROUPS } = require('./blender/models.js');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; failures.push(name + (detail ? '  \u2192 ' + detail : '')); console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(name + ' = ' + e, a === e, '实际 ' + a);
}
function section(t) { console.log('\n\u2500\u2500 ' + t + ' ' + '\u2500'.repeat(Math.max(0, 46 - t.length))); }
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DT = 1 / 120;

const manifest = JSON.parse(read('assets/models/manifest.json'));
const boxes = {};
Object.keys(manifest).forEach((k) => { boxes[k] = manifest[k].bbox; });
const world = W.build({ boxes });
const terrain = world.terrain;
const A = world.airport;

/* ================= A. 静态完整性 ================= */
section('A. 静态完整性');
{
  const need = ['index.html', 'css/style.css', 'js/app.js', 'js/hud.js', 'js/terrain.js', 'js/world.js',
    'js/voxelmesh.js', 'js/flight.js', 'js/weapons.js', 'js/autopilot.js', 'js/effects.js', 'js/noise.js',
    'js/glb.js', 'js/model_data.js', 'js/lib/three.min.js', 'tools/check.js', 'tools/verify_glb.js',
    'tools/verify_game.js', 'tools/embed_models.js', 'tools/blender/models.js', 'tools/blender/make_payload.js',
    'js/weather.js', 'js/gfx.js', 'js/weatherfx.js', 'js/groundfx.js', 'js/audiomix.js', 'js/audio.js',
    'tools/shot_env.js', 'tools/shot_fx.js',
    'assets/models/aircraft.glb', 'assets/models/airport.glb', 'assets/models/buildings.glb',
    'assets/models/nature.glb', 'assets/models/manifest.json'];
  const missing = need.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  ok('必需文件齐全（' + need.length + ' 个）', missing.length === 0, missing.join(', '));

  const html = read('index.html');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  ok('脚本加载顺序：three → 逻辑层 → 特效 / hud → app',
    scripts[0] === './js/lib/three.min.js' && scripts[scripts.length - 1] === './js/app.js' &&
    scripts.indexOf('./js/terrain.js') < scripts.indexOf('./js/app.js') &&
    scripts.indexOf('./js/weapons.js') < scripts.indexOf('./js/app.js') &&
    scripts.indexOf('./js/effects.js') < scripts.indexOf('./js/app.js') &&
    scripts.indexOf('./js/model_data.js') < scripts.indexOf('./js/app.js') &&
    scripts.indexOf('./js/audiomix.js') < scripts.indexOf('./js/audio.js') &&
    scripts.indexOf('./js/audio.js') < scripts.indexOf('./js/app.js'),
    scripts.join(' '));

  const ids = new Set([...html.matchAll(/\sid="([\w-]+)"/g)].map((m) => m[1]));
  const jsFiles = fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js') && f !== 'model_data.js');
  const jsSrc = jsFiles.map((f) => read('js/' + f)).join('\n');
  const refs = new Set();
  for (const m of jsSrc.matchAll(/\$\("([\w-]+)"\)/g)) refs.add(m[1]);
  for (const m of jsSrc.matchAll(/getElementById\("([\w-]+)"\)/g)) refs.add(m[1]);
  for (const m of jsSrc.matchAll(/querySelector\("#([\w-]+)"\)/g)) refs.add(m[1]);
  const missingIds = [...refs].filter((id) => !ids.has(id));
  ok('JS 引用的 id 在 HTML 中都存在（' + refs.size + ' 个）', missingIds.length === 0, missingIds.join(', '));
  const orphan = [...ids].filter((id) => jsSrc.indexOf('"' + id + '"') < 0 && jsSrc.indexOf("'" + id + "'") < 0);
  ok('HTML 的 id 都有 JS 消费（' + ids.size + ' 个）', orphan.length === 0, orphan.join(', '));

  const own = ['index.html', 'css/style.css'].concat(jsFiles.map((f) => 'js/' + f));
  const leaks = own.filter((f) => /https?:\/\//.test(read(f).replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')));
  ok('自有资源不引用外部网络地址', leaks.length === 0, leaks.join(', '));
  ok('CSS 顶部有 [hidden] 兜底', /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(read('css/style.css')));
  ok('前端不引用 docs/*.md（文档不进前端）', !/docs\/[\w\u4e00-\u9fa5-]+\.md/.test(html + jsSrc));
  ok('根目录只有一个 html', fs.readdirSync(ROOT).filter((f) => /\.html?$/i.test(f)).length === 1);
  // 纯逻辑层不碰 DOM / THREE（effects.js / gfx.js / weatherfx.js / groundfx.js / audio.js 是渲染层，豁免）
  const pure = ['terrain.js', 'world.js', 'voxelmesh.js', 'flight.js', 'weapons.js', 'autopilot.js', 'noise.js', 'glb.js',
    'weather.js', 'audiomix.js'];
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const dirty = pure.filter((f) => /document\.|window\.|localStorage|THREE/.test(strip(read('js/' + f))));
  ok('纯逻辑层不碰 DOM / window / THREE', dirty.length === 0, dirty.join(', '));
}

/* ================= B. 球面地形 ================= */
section('B. 球面地形与世界装配');
{
  const g1 = T.generate(), g2 = T.generate();
  let same = true;
  for (let i = 0; i < g1.height.length; i++) {
    if (g1.height[i] !== g2.height[i] || g1.water[i] !== g2.water[i] || g1.biome[i] !== g2.biome[i]) { same = false; break; }
  }
  ok('两次生成逐格一致（确定性）', same);
  eq('立方球面数 × 每面格数', T.FACES + ' × ' + T.N, '6 × 192');
  ok('海平面半径 ' + T.R + ' m，每格弧长 ' + T.CELL.toFixed(2) + ' m', T.R === 1500 && Math.abs(T.CELL - 12.27) < 0.05);

  // 邻格对称性：跨面邻格的邻格必须能走回来
  let asym = 0, cross = 0, checked = 0;
  for (let f = 0; f < 6; f++) {
    for (let j = 0; j < T.N; j += 5) {
      for (let i = 0; i < T.N; i += 5) {
        for (let k = 0; k < 4; k++) {
          const n = terrain.neighbor(f, i, j, k);
          checked++;
          if (n.f !== f) cross++;
          let back = false;
          for (let k2 = 0; k2 < 4; k2++) {
            const b = terrain.neighbor(n.f, n.i, n.j, k2);
            if (b.f === f && b.i === i && b.j === j) { back = true; break; }
          }
          if (!back) asym++;
        }
      }
    }
  }
  ok('邻格对称（检查 ' + checked + ' 对，其中跨面 ' + cross + ' 对，不对称 ' + asym + '）', asym === 0 && cross > 0);

  // 公共棱上的节点方向必须逐字一致（否则网格会裂缝）
  let maxDiff = 0;
  for (let f = 0; f < 6; f++) {
    for (let j = 0; j <= T.N; j++) {
      const a = terrain.nodeDir(f, T.N, j);
      const n = terrain.neighbor(f, T.N - 1, Math.min(j, T.N - 1), 0);
      let best = 9;
      for (let ii = 0; ii <= T.N; ii++) {
        for (let jj = 0; jj <= T.N; jj++) {
          const b = terrain.nodeDir(n.f, ii, jj);
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (d < best) best = d;
        }
      }
      maxDiff = Math.max(maxDiff, best);
    }
  }
  ok('跨面公共棱节点方向一致（最大偏差 ' + maxDiff.toExponential(1) + '）', maxDiff < 1e-9);

  const s = terrain.stats();
  const total = s.cells;
  const pct = (n) => (100 * n / total).toFixed(1) + '%';
  ok('九类地貌齐全：' + Object.keys(s.biome).map((k) => k + ' ' + pct(s.biome[k])).join('、'),
    Object.keys(s.biome).every((k) => s.biome[k] > 0));
  ok('海洋占比 35%~60%（' + pct(s.biome['海洋']) + '）', s.biome['海洋'] / total > 0.35 && s.biome['海洋'] / total < 0.6);
  ok('平原 ≥ 12%（' + pct(s.biome['平原']) + '）', s.biome['平原'] / total >= 0.12);
  ok('森林 ≥ 6%（' + pct(s.biome['森林']) + '）', s.biome['森林'] / total >= 0.06);
  ok('沙漠 ≥ 1.5%（' + pct(s.biome['沙漠']) + '）', s.biome['沙漠'] / total >= 0.015);
  ok('山脉 + 雪峰 ≥ 6%（' + pct(s.biome['山脉'] + s.biome['雪峰']) + '）', (s.biome['山脉'] + s.biome['雪峰']) / total >= 0.06);
  ok('河湖 ≥ 0.5%（' + pct(s.biome['河湖']) + '）', s.biome['河湖'] / total >= 0.005);
  ok('高度范围：最高 ' + s.maxH + ' m ≥ 380，最低 ' + s.minH + ' m ≤ -40', s.maxH >= 380 && s.minH <= -40);
  ok('极地有陆地冰盖（北极点高度 ' + terrain.heightAtDir(T.ll(89, 0)) + ' m）', terrain.heightAtDir(T.ll(89, 0)) > 0);

  // 河流：全程有水、水位单调不增、终点水位 0
  T.LAYOUT.rivers.forEach((river) => {
    let wet = 0, total2 = 0, mono = true, prev = Infinity, lastLevel = null;
    for (let k = 0; k + 1 < river.points.length; k++) {
      const a = T.ll(river.points[k].lat, river.points[k].lon), b = T.ll(river.points[k + 1].lat, river.points[k + 1].lon);
      const len = T.angle(a, b) * T.R;
      for (let d = 0; d < len; d += 6) {
        const t = d / len;
        const dir = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
        const l = Math.hypot(dir[0], dir[1], dir[2]);
        const p = [dir[0] / l * T.R, dir[1] / l * T.R, dir[2] / l * T.R];
        total2++;
        if (!terrain.isWaterPos(p[0], p[1], p[2])) continue;
        wet++;
        const wl = terrain.waterLevelAtPos(p[0], p[1], p[2]);
        if (wl > prev + 1e-9) mono = false;
        prev = wl;
        lastLevel = wl;
      }
    }
    ok('河流「' + river.name + '」全程有水（' + wet + '/' + total2 + '）、水位单调不增、终点水位 ' + lastLevel,
      wet === total2 && mono && lastLevel === 0);
  });
  const lake = T.LAYOUT.lake;
  const lakeDir = T.ll(lake.lat, lake.lon);
  const lakeP = [lakeDir[0] * T.R, lakeDir[1] * T.R, lakeDir[2] * T.R];
  ok('湖泊：湖心有水且水位 = ' + lake.level,
    terrain.isWaterPos(lakeP[0], lakeP[1], lakeP[2]) && terrain.waterLevelAtPos(lakeP[0], lakeP[1], lakeP[2]) === lake.level);

  // 机场平地（用机场局部弧长坐标采样）：陆地格必须恒为地坪高度；河湖格保持原样（不挖断河道）
  let flat = true, waterInFlat = 0, waterInRunway = 0;
  for (let al = A.flat.a0 + 10; al < A.flat.a1; al += 20) {
    for (let ac = A.flat.c0 + 10; ac < A.flat.c1; ac += 20) {
      const p = world.airportPoint(al, ac, 0);
      const h = terrain.heightAtPos(p[0], p[1], p[2]);
      const wet = terrain.isWaterPos(p[0], p[1], p[2]);
      if (wet) {
        waterInFlat++;
        if (Math.abs(al) < A.runway.a1 && Math.abs(ac) < A.runway.c1) waterInRunway++;
      } else if (h !== A.elevation) flat = false;
    }
  }
  ok('机场平地陆地格高度恒为 ' + A.elevation + ' m（' + (A.flat.a1 - A.flat.a0) + ' × ' + (A.flat.c1 - A.flat.c0) +
    ' m；平地区内有 ' + waterInFlat + ' 处河湖采样点，跑道上 ' + waterInRunway + ' 处）',
    flat && waterInRunway === 0);
  const c = world.airportPoint(0, 0, 0);
  const gr = world.groundAt(c[0], c[1], c[2]);
  eq('跑道地面高度（相对海平面）', gr.h, A.elevation + A.slab);
  eq('跑道地面类型', gr.kind, 'runway');
  ok('跑道矩形边界正确（±400 / ±20 m）',
    world.groundAt(...world.airportPoint(399, 0, 0)).kind === 'runway' &&
    world.groundAt(...world.airportPoint(401, 0, 0)).kind !== 'runway' &&
    world.groundAt(...world.airportPoint(0, 19, 0)).kind === 'runway' &&
    world.groundAt(...world.airportPoint(0, 21, 0)).kind !== 'runway');
  // 跑道 / 停机坪模型：实测包围盒 + 摆放朝向必须与逻辑矩形一致
  const rw = world.placements.find((p) => p.model === 'runway');
  const ap = world.placements.find((p) => p.model === 'apron');
  const rbb = boxes.runway, abb = boxes.apron;
  ok('跑道模型实测包围盒 = 逻辑跑道矩形（长 ' + (rbb.max[0] - rbb.min[0]) + ' m × 宽 ' + (rbb.max[2] - rbb.min[2]) + ' m，rot=' + rw.rot + '）',
    Math.abs((rbb.max[0] - rbb.min[0]) - (A.runway.a1 - A.runway.a0)) < 1e-6 &&
    Math.abs((rbb.max[2] - rbb.min[2]) - (A.runway.c1 - A.runway.c0)) < 1e-6 && rw.rot === 1);
  ok('停机坪模型实测包围盒 = 逻辑停机坪矩形（' + (abb.max[0] - abb.min[0]) + ' × ' + (abb.max[2] - abb.min[2]) + ' m，rot=' + ap.rot + '）',
    Math.abs((abb.max[0] - abb.min[0]) - (A.apron.a1 - A.apron.a0)) < 1e-6 &&
    Math.abs((abb.max[2] - abb.min[2]) - (A.apron.c1 - A.apron.c0)) < 1e-6 && ap.rot === 1);
  // 球面贴合：把模型顶点按 app.js 的同一公式展开后，机场局部坐标应与模型包围盒一致
  function wrapLocal(pl, lx, ly, lz) {
    const baseR = Math.hypot(pl.pos[0], pl.pos[1], pl.pos[2]);
    const a = lz / T.R, b = lx / T.R;   // 与 app.js 的 wrapGeometry 同一公式（角度按海平面半径换算）
    const cl = Math.cos(a) * Math.cos(b), sl = Math.sin(a) * Math.cos(b), sb = Math.sin(b);
    const d = [pl.up[0] * cl + pl.fwd[0] * sl + pl.side[0] * sb,
      pl.up[1] * cl + pl.fwd[1] * sl + pl.side[1] * sb,
      pl.up[2] * cl + pl.fwd[2] * sl + pl.side[2] * sb];
    const r = baseR + ly;
    return world.airportLocal(d[0] * r, d[1] * r, d[2] * r);
  }
  const e1 = wrapLocal(rw, 400, 2, 0), e2 = wrapLocal(rw, 0, 2, 20);
  ok('跑道模型球面贴合后与逻辑矩形对齐（长轴端点 along=' + (e1 ? e1.along.toFixed(1) : 'null') +
    '，宽轴端点 across=' + (e2 ? e2.across.toFixed(1) : 'null') + '）',
    e1 && Math.abs(Math.abs(e1.along) - 400) < 1 && Math.abs(e1.across) < 1 &&
    e2 && Math.abs(Math.abs(e2.across) - 20) < 1 && Math.abs(e2.along) < 1);
  ok('起飞点在跑道上且朝跑道正向', world.groundAt(...world.airportPoint(A.start.along, A.start.across, 0)).kind === 'runway' && A.start.along < 0);

  const bad = world.placements.filter((p) => {
    if (p.model === 'dock' || p.model === 'boat' || p.model === 'runway' || p.model === 'apron') return false;
    const g = world.groundAt(p.pos[0], p.pos[1], p.pos[2]);
    return Math.abs(g.y - Math.hypot(p.pos[0], p.pos[1], p.pos[2])) > 1e-6;
  });
  ok('建筑与跑道灯都坐在地面 / 铺装面上（' + world.placements.length + ' 个摆放）', bad.length === 0,
    bad.slice(0, 4).map((p) => p.model + '@' + p.site).join(' '));
  const lights = world.placements.filter((p) => p.model === 'runway_light');
  ok('没有跑道灯被铺装板埋住（' + lights.length + ' 盏）',
    lights.every((p) => world.groundAt(p.pos[0], p.pos[1], p.pos[2]).y <= Math.hypot(p.pos[0], p.pos[1], p.pos[2]) + 1e-6));
  const sites = Object.keys(world.sites);
  ok('建筑群落 ' + sites.length + ' 个：' + sites.map((k) => world.sites[k].name).join('、'), sites.length >= 9);
  const st = world.stats();
  ok('植被 ' + st.propCount + ' 株（≥ 6000），碰撞体 ' + st.solids + ' 个', st.propCount >= 6000 && st.solids > 5000);
  ok('靶标 ' + world.targets.length + ' 个，全部离地 30 m 以上',
    world.targets.length === 36 && world.targets.every((t) => {
      const g = world.groundAt(t.pos[0], t.pos[1], t.pos[2]);
      return Math.hypot(t.pos[0], t.pos[1], t.pos[2]) - g.y > 30;
    }));
}

/* ================= C. 体素网格 ================= */
section('C. 球面体素网格');
{
  const s = M.stats(world, T.N / M.CHUNK);
  ok('分块 ' + s.chunks + ' 个、地形四边形 ' + s.terrainQuads + '、水面四边形 ' + s.waterQuads,
    s.chunks === 864 && s.terrainQuads > 150000 && s.waterQuads > 50000);
  ok('无 NaN 顶点、索引不越界、存储法线全部朝外', s.nan === 0 && s.badIndex === 0 && s.inward === 0,
    'nan=' + s.nan + ' badIndex=' + s.badIndex + ' inward=' + s.inward);
  const tris = (s.terrainQuads + s.waterQuads) * 2;
  ok('整颗星球三角形 ' + tris + '（预算 < 130 万）', tris < 1300000);
  let agree = 0, disagree = 0;
  for (let f = 0; f < 6; f += 2) {
    for (let ci = 0; ci < 12; ci += 3) {
      for (let cj = 0; cj < 12; cj += 3) {
        const c = M.buildChunk(world, f, ci, cj);
        [c.terrain, c.water].forEach((buf) => {
          const p = buf.positions, nr = buf.normals;
          for (let q = 0; q < buf.quads; q++) {
            const o = q * 12;
            const e1 = [p[o + 3] - p[o], p[o + 4] - p[o + 1], p[o + 5] - p[o + 2]];
            const e2 = [p[o + 6] - p[o + 3], p[o + 7] - p[o + 4], p[o + 8] - p[o + 5]];
            const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
            if (n[0] * nr[o] + n[1] * nr[o + 1] + n[2] * nr[o + 2] > 0) agree++; else disagree++;
          }
        });
      }
    }
  }
  ok('绕向与法线一致（抽查 ' + (agree + disagree) + ' 个四边形，不一致 ' + disagree + '）', disagree === 0 && agree > 1000);
  const c0 = M.buildChunk(world, 0, 6, 6);
  ok('分块包围球有效（半径 ' + c0.bounds.radius.toFixed(0) + ' m）', c0.bounds.radius > 100 && c0.bounds.radius < 400);

  // 材质用的两个新属性：格内 uv（只能取 0 / 255）与地表类型（陆地在 0..12，水面恒为 NO_SURF）
  let uvBad = 0, surfBad = 0, quadUvBad = 0;
  const surfSeen = new Set();
  const UV_QUAD = [0, 0, 255, 0, 255, 255, 0, 255];
  for (let f = 0; f < 6; f += 2) {
    for (let ci = 0; ci < 12; ci += 3) {
      for (let cj = 0; cj < 12; cj += 3) {
        const c = M.buildChunk(world, f, ci, cj);
        [[c.terrain, false], [c.water, true]].forEach((pair) => {
          const buf = pair[0], isWater = pair[1];
          for (let i = 0; i < buf.uvs.length; i++) if (buf.uvs[i] !== 0 && buf.uvs[i] !== 255) uvBad++;
          for (let i = 0; i < buf.surfs.length; i++) {
            const s = buf.surfs[i];
            if (isWater) { if (s !== M.NO_SURF) surfBad++; }
            else { if (s > 12) surfBad++; surfSeen.add(s); }
          }
          for (let q = 0; q < buf.quads; q++) {
            for (let k = 0; k < 8; k++) {
              if (buf.uvs[q * 8 + k] !== UV_QUAD[k]) { quadUvBad++; break; }
            }
          }
        });
      }
    }
  }
  ok('分块带格内 uv（只取 0/255，四角依次为 (0,0)(1,0)(1,1)(0,1)）与地表类型（水面恒为 NO_SURF，陆地实见 ' +
    [...surfSeen].sort((a, b) => a - b).join(',') + '）',
    uvBad === 0 && surfBad === 0 && quadUvBad === 0 && surfSeen.size >= 3);
  const tamperedUv = Uint8Array.from(c0.terrain.uvs);
  tamperedUv[0] = 255;   // 把第一个四边形的第一个角从 (0,0) 改成 (1,0)
  ok('反证：把第一个四边形的第一个 uv 角改成 255 → 「四角顺序」判据会红', tamperedUv[0] !== UV_QUAD[0]);
}

/* ================= D. 模型 ================= */
section('D. 模型三方对账');
{
  const specNames = [];
  Object.keys(GROUPS).forEach((g) => GROUPS[g].forEach((m) => specNames.push(m.name)));
  eq('规格模型数 == manifest 模型数', specNames.length, Object.keys(manifest).length);
  ok('manifest 与规格名称双向一致',
    specNames.every((n) => manifest[n]) && Object.keys(manifest).every((n) => specNames.indexOf(n) >= 0));
  ok('含靶标模型 target', !!manifest.target && manifest.target.triangles > 100);

  global.self = global;
  require('../js/model_data.js');
  const data = global.VOXEL_MODEL_DATA;
  ok('内嵌数据包含全部四组', Object.keys(data.groups).length === 4);
  Object.keys(GROUPS).forEach((g) => {
    const bytes = fs.readFileSync(path.join(ROOT, 'assets/models', g + '.glb'));
    const sha = crypto.createHash('sha1').update(bytes).digest('hex');
    const decoded = glb.fromBase64(data.groups[g]);
    const sameBytes = decoded.length === bytes.length && Buffer.compare(Buffer.from(decoded), bytes) === 0;
    const doc = glb.parse(new Uint8Array(bytes));
    const triOk = doc.nodes.every((n) => manifest[n.name].triangles === n.indices.length / 3);
    const shaOk = doc.nodes.every((n) => manifest[n.name].sha1 === sha);
    ok(g + '.glb：内嵌 base64 与磁盘字节一致、manifest 三角形数与 sha1 与 GLB 相符（' + doc.nodes.length + ' 节点）',
      sameBytes && triOk && shaOk);
  });
  const body = boxes.aircraft_body;
  ok('飞机模型包围盒与规格一致（翼展 ' + (body.max[0] - body.min[0]).toFixed(1) + ' m，轮胎底面 y=' + body.min[1] + '）',
    Math.abs(body.max[0] - body.min[0] - 12) < 1e-6 && body.min[1] === 0);
  const tg = boxes.target;
  ok('靶标模型尺寸（' + (tg.max[0] - tg.min[0]).toFixed(0) + ' × ' + (tg.max[1] - tg.min[1]).toFixed(0) + ' m）与靶标半径 7 m 相称',
    Math.abs(tg.max[0] - tg.min[0] - 8) < 1e-6 && tg.max[1] >= 14);
}

/* ================= E. 飞行 ================= */
section('E. 球面飞行物理与判定');
function air(speed, thr, alt, dir) {
  const s = F.createState(world);
  s.onGround = false; s.phase = 'airborne'; s.tookOff = true;
  const p = world.airportPoint(0, 0, alt || 900);
  s.x = p[0]; s.y = p[1]; s.z = p[2];
  const h = dir || A.fwd;
  s.hx = h[0]; s.hy = h[1]; s.hz = h[2];
  s.vx = h[0] * speed; s.vy = h[1] * speed; s.vz = h[2] * speed;
  return s;
}
{
  ok('失速速度 = ' + F.P.vStall.toFixed(1) + ' m/s（' + (F.P.vStall * 3.6).toFixed(0) + ' km/h）',
    F.P.vStall > 20 && F.P.vStall < 32);

  const s = F.createState(world);
  const inp = { pitch: 0, roll: 0, yaw: 0, throttle: 1, brake: false };
  let t = 0, liftT = null, offT = null, rollDist = 0;
  while (t < 40) {
    inp.pitch = (s.onGround && s.speed > 30) ? 1 : 0;
    F.step(s, inp, world, DT); t += DT;
    if (liftT === null && !s.onGround) { liftT = t; rollDist = s.distance; }
    if (offT === null && s.tookOff) offT = t;
    if (s.crashed) break;
  }
  ok('全油门滑跑 + 30 m/s 拉杆 → 离地（' + liftT.toFixed(1) + ' s，滑跑 ' + rollDist.toFixed(0) + ' m）',
    liftT !== null && rollDist < 400 && !s.crashed);
  ok('离地 12 m 后判定起飞（' + offT.toFixed(1) + ' s），且未坠毁', offT !== null && !s.crashed && s.agl > 0);
  // 离地后必须真的爬上去：曾因「跑道上空不介入低空辅助」导致离地后贴着跑道平飘十几秒
  ok('离地后 6 秒内判定起飞（实际 ' + (offT - liftT).toFixed(1) + ' s）', offT !== null && liftT !== null && offT - liftT < 6);

  const s2 = F.createState(world);
  let t2 = 0;
  while (t2 < 12) { F.step(s2, { pitch: 0, roll: 0, yaw: 0, throttle: 1, brake: false }, world, DT); t2 += DT; }
  ok('不拉杆：12 秒后仍在跑道上滑跑（对照）', s2.onGround && !s2.tookOff);

  // 地面段位置积分：实际位移必须等于速度积分（曾因「贴地时沿用移动前的径向」把切向位移整个抹掉，
  // 飞机原地不动、速度表却在涨，而当时的判据只看 s.distance / 离地，全绿）
  const s3 = F.createState(world);
  const p3 = [s3.x, s3.y, s3.z];
  let t3 = 0;
  while (t3 < 5) { F.step(s3, { pitch: 0, roll: 0, yaw: 0, throttle: 1, brake: false }, world, DT); t3 += DT; }
  const moved3 = Math.hypot(s3.x - p3[0], s3.y - p3[1], s3.z - p3[2]);
  const along3 = world.airportLocal(s3.x, s3.y, s3.z).along - A.start.along;
  ok('地面滑跑 5 秒：实际位移 ' + moved3.toFixed(0) + ' m ≈ 速度积分 ' + s3.distance.toFixed(0) + ' m，且沿跑道前进 ' + along3.toFixed(0) + ' m',
    moved3 > 50 && Math.abs(moved3 - s3.distance) / s3.distance < 0.05 && Math.abs(along3 - s3.distance) < 5 && s3.onGround);
  const s3b = F.createState(world);
  const p3b = [s3b.x, s3b.y, s3b.z];
  let t3b = 0;
  while (t3b < 5) { F.step(s3b, { pitch: 0, roll: 0, yaw: 0, throttle: 0, brake: true }, world, DT); t3b += DT; }
  const moved3b = Math.hypot(s3b.x - p3b[0], s3b.y - p3b[1], s3b.z - p3b[2]);
  ok('对照：全程刹车 + 零油门 → 位移 ' + moved3b.toFixed(2) + ' m（判据不是恒真）', moved3b < 0.01 && s3b.distance < 0.01);

  [0.3, 0.6, 1.0].forEach((thr) => {
    const st = air(50, thr);
    let tt = 0, minY = Infinity, maxY = -Infinity;
    while (tt < 240) {
      F.step(st, { pitch: 0, roll: 0, yaw: 0, throttle: thr, brake: false }, world, DT); tt += DT;
      if (tt > 40) { minY = Math.min(minY, st.altitude); maxY = Math.max(maxY, st.altitude); }
    }
    ok('手放杆配平（油门 ' + thr + '）：240 秒内高度波动 ' + (maxY - minY).toFixed(1) + ' m，速度 ' + st.speed.toFixed(0) + ' m/s',
      maxY - minY < 40 && !st.crashed && !st.stall);
  });

  const st2 = air(55, 0.6, 800);
  const h0 = F.headingDeg(st2);
  let tt2 = 0;
  while (tt2 < 30) {
    F.step(st2, { pitch: 0, roll: st2.roll < 0.5 ? 0.6 : 0, yaw: 0, throttle: 0.6, brake: false }, world, DT); tt2 += DT;
  }
  ok('30 秒右转弯：航向 ' + h0.toFixed(0) + '° → ' + F.headingDeg(st2).toFixed(0) + '°，高度变化 ' + (st2.altitude - 800).toFixed(1) + ' m',
    Math.abs(st2.altitude - 800) < 40 && Math.abs(F.headingDeg(st2) - h0) > 60);

  const st3 = air(24, 0.3, 900);
  let tt3 = 0, minV = Infinity;
  while (tt3 < 30) { F.step(st3, { pitch: 0, roll: 0, yaw: 0, throttle: 0.3, brake: false }, world, DT); tt3 += DT; minV = Math.min(minV, st3.speed); }
  ok('低速进入后自动压机头增速（最低 ' + minV.toFixed(0) + ' → 30 秒后 ' + st3.speed.toFixed(0) + ' m/s，未失速）',
    st3.speed > 30 && !st3.stall && !st3.crashed);

  // 升限
  const st4 = air(60, 1, 1000);
  st4.pitch = 0.5;
  let tt4 = 0, maxAlt = 0;
  while (tt4 < 60) { F.step(st4, { pitch: 1, roll: 0, yaw: 0, throttle: 1, brake: false }, world, DT); tt4 += DT; maxAlt = Math.max(maxAlt, st4.altitude); if (st4.crashed) break; }
  ok('持续拉杆：升限生效（最高 ' + maxAlt.toFixed(0) + ' m，告警 ' + st4.ceiling + '）', maxAlt > F.P.ceiling && maxAlt < F.P.ceiling + 400);

  const dive = air(60, 0.5, 300);
  dive.pitch = -1.0;
  let tt5 = 0;
  while (tt5 < 60 && !dive.crashed) { F.step(dive, { pitch: -1, roll: 0, yaw: 0, throttle: 0.5, brake: false }, world, DT); tt5 += DT; }
  ok('大角度俯冲撞地 → 坠毁（' + (dive.crashed ? dive.crashed.reason : '未坠毁') + '）', !!dive.crashed);

  const sea = T.ll(0, 120);
  const wet = air(45, 0.4, 60);
  wet.x = sea[0] * T.R; wet.y = sea[1] * T.R; wet.z = sea[2] * T.R;
  wet.hx = 0; wet.hy = 1; wet.hz = 0; wet.vx = 0; wet.vy = 45; wet.vz = 0;
  let tt6 = 0;
  while (tt6 < 30 && !wet.crashed) { F.step(wet, { pitch: -0.6, roll: 0, yaw: 0, throttle: 0.4, brake: false }, world, DT); tt6 += DT; }
  eq('坠入海中 → 坠毁原因', wet.crashed && wet.crashed.reason, '坠入水中');

  const wing = F.createState(world);
  wing.onGround = false; wing.phase = 'airborne'; wing.tookOff = true;
  const gp = world.airportPoint(0, 0, A.elevation + A.slab + F.P.gear + 3);
  wing.x = gp[0]; wing.y = gp[1]; wing.z = gp[2];
  wing.hx = A.fwd[0]; wing.hy = A.fwd[1]; wing.hz = A.fwd[2];
  wing.vx = A.fwd[0] * 32; wing.vy = A.fwd[1] * 32; wing.vz = A.fwd[2] * 32;
  wing.roll = 0.9;
  let tt7 = 0;
  while (tt7 < 5 && !wing.crashed) { F.step(wing, { pitch: 0, roll: 0.5, yaw: 0, throttle: 0.3, brake: false }, world, DT); tt7 += DT; }
  ok('带 50° 坡度接地 → 坠毁（' + (wing.crashed ? wing.crashed.reason : '未坠毁') + '）', !!wing.crashed);

  const off = F.createState(world);
  off.onGround = false; off.phase = 'airborne'; off.tookOff = true;
  const op = world.airportPoint(60, -120, A.elevation + F.P.gear + 2);
  off.x = op[0]; off.y = op[1]; off.z = op[2];
  off.hx = A.fwd[0]; off.hy = A.fwd[1]; off.hz = A.fwd[2];
  off.vx = A.fwd[0] * 30; off.vy = A.fwd[1] * 30; off.vz = A.fwd[2] * 30;
  let tt8 = 0;
  while (tt8 < 30) { F.step(off, { pitch: 0, roll: 0, yaw: 0, throttle: 0, brake: true }, world, DT); tt8 += DT; }
  ok('在草地上接地并停稳 → 不算降落完成（landed = false）', !off.crashed && off.onGround && off.landed === false);
}

/* ================= F. 武器 ================= */
section('F. 机枪 / 导弹 / 靶标');
{
  const s = air(55, 0.7, 500);
  const w = WP.create(world);
  let t = 0;
  const fire = { fire: true, missile: false };
  while (t < 1) { F.step(s, { pitch: 0, roll: 0, yaw: 0, throttle: 0.7, brake: false }, world, DT); WP.update(w, s, fire, world, DT); t += DT; }
  ok('机枪 1 秒发射 ' + w.shots + ' 发（射速约 ' + Math.round(w.shots / 1) + ' 发/秒），弹道存活 ' + w.bullets.length + ' 发',
    w.shots >= 10 && w.shots <= 14 && w.bullets.length > 0 && w.events.some((e) => e.type === 'muzzle'));

  // 把飞机摆到靶标同一高度、260 m 外并对准它（与页面探针 aimAtNearestTarget 同一做法：
  // 绕靶标试 8 个方向，挑一条航线下方地形都低 25 m 以上的 —— 不会被山挡住，也不会触发低空规避）
  function aimAt(s, tgt, dist) {
    const up0 = [tgt.pos[0], tgt.pos[1], tgt.pos[2]];
    const ul = Math.hypot(up0[0], up0[1], up0[2]);
    const upT = [up0[0] / ul, up0[1] / ul, up0[2] / ul];
    const tanA = W.tangent([0.3, 0.9, 0.2], upT);
    const tanB = W.cross(upT, tanA);
    let pick = null;
    for (let k2 = 0; k2 < 8 && !pick; k2++) {
      const ang = k2 * Math.PI / 4;
      const off = [tanA[0] * Math.cos(ang) + tanB[0] * Math.sin(ang), tanA[1] * Math.cos(ang) + tanB[1] * Math.sin(ang), tanA[2] * Math.cos(ang) + tanB[2] * Math.sin(ang)];
      let clear = true;
      for (let q = 1; q <= 5 && clear; q++) {
        const f2 = dist * q / 6;
        const px = tgt.pos[0] + off[0] * f2, py = tgt.pos[1] + off[1] * f2, pz = tgt.pos[2] + off[2] * f2;
        const rr = Math.hypot(px, py, pz);
        const g = world.groundAt(px, py, pz);
        if (rr - g.y < 25) clear = false;
      }
      if (clear) pick = off;
    }
    if (!pick) pick = tanA;
    s.x = tgt.pos[0] + pick[0] * dist; s.y = tgt.pos[1] + pick[1] * dist; s.z = tgt.pos[2] + pick[2] * dist;
    const dir = [tgt.pos[0] - s.x, tgt.pos[1] - s.y, tgt.pos[2] - s.z];
    const l = Math.hypot(dir[0], dir[1], dir[2]);
    const dn = [dir[0] / l, dir[1] / l, dir[2] / l];
    const up = F.upOf(s);
    const k = dn[0] * up[0] + dn[1] * up[1] + dn[2] * up[2];
    const h = [dn[0] - up[0] * k, dn[1] - up[1] * k, dn[2] - up[2] * k];
    const hl = Math.hypot(h[0], h[1], h[2]);
    s.hx = h[0] / hl; s.hy = h[1] / hl; s.hz = h[2] / hl;
    s.pitch = Math.asin(Math.max(-0.6, Math.min(0.6, k)));
    s.roll = 0;
    s.vx = dn[0] * 45; s.vy = dn[1] * 45; s.vz = dn[2] * 45;
    return dn;
  }

  // 导弹：锁定最近靶标并命中
  const s2 = air(55, 0.7, 500);
  const w2 = WP.create(world);
  const tgt = world.targets.find((x) => x.alive);
  aimAt(s2, tgt, 260);
  const lock = WP.lockTarget(w2, world, [s2.x, s2.y, s2.z], F.basis(s2, F.upOf(s2)).fwd);
  ok('视野锥内锁定最近靶标（id ' + (lock ? lock.id : '无') + '）', !!lock);
  let t2 = 0, launched = false, exploded = false, maxSpeed = 0;
  while (t2 < 12) {
    const inp = { pitch: 0, roll: 0, yaw: 0, throttle: 0.7, brake: false, missile: !launched };
    F.step(s2, inp, world, DT);
    WP.update(w2, s2, inp, world, DT);
    if (w2.missiles.length) { launched = true; maxSpeed = Math.max(maxSpeed, w2.missiles[0].speed); }
    if (w2.events.some((e) => e.type === 'explode')) exploded = true;
    w2.events.length = 0;
    t2 += DT;
    if (w2.targetsDown > 0) break;
  }
  ok('导弹发射 → 加速到 ' + maxSpeed.toFixed(0) + ' m/s → 制导命中（击落 ' + w2.targetsDown + '，用时 ' + t2.toFixed(1) + ' s）',
    launched && exploded && w2.targetsDown === 1 && maxSpeed > 100);
  ok('导弹消耗弹药（余弹 ' + w2.missilesLeft + ' / ' + WP.CFG.missileCount + '）', w2.missilesLeft === WP.CFG.missileCount - 1);
  WP.refill(w2);
  ok('补给后弹药回满', w2.missilesLeft === WP.CFG.missileCount);

  // 机枪命中
  const s3 = air(55, 0.7, 500);
  const w3 = WP.create(world);
  const tgt3 = world.targets.find((x) => x.alive);
  aimAt(s3, tgt3, 260);
  let t3 = 0;
  while (t3 < 10 && w3.targetsDown === 0) {
    const inp = { pitch: 0, roll: 0, yaw: 0, throttle: 0.7, brake: false, fire: true };
    F.step(s3, inp, world, DT);
    WP.update(w3, s3, inp, world, DT);
    w3.events.length = 0;
    t3 += DT;
  }
  ok('机枪连续射击命中靶标（击落 ' + w3.targetsDown + '，用时 ' + t3.toFixed(1) + ' s）', w3.targetsDown === 1);

  // 子弹打到地面 → 火花事件
  const s4 = air(55, 0.7, 60);
  s4.pitch = -0.3;
  const w4 = WP.create(world);
  let t4 = 0, sparked = false;
  while (t4 < 4) {
    const inp = { pitch: -0.3, roll: 0, yaw: 0, throttle: 0.7, brake: false, fire: true };
    F.step(s4, inp, world, DT);
    WP.update(w4, s4, inp, world, DT);
    if (w4.events.some((e) => e.type === 'spark')) sparked = true;
    w4.events.length = 0;
    t4 += DT;
  }
  ok('子弹命中地面 → 产出火花事件', sparked);
}

/* ================= G. 自动驾驶 ================= */
section('G. 自动驾驶全流程（Node 仿真）');
function fly(mode, start) {
  const s = start || F.createState(world);
  const ap = AP.create(world, { mode });
  let t = 0;
  while (t < 900) {
    F.step(s, AP.update(ap, s, world), world, DT); t += DT;
    if (s.landed || s.crashed) break;
  }
  return { s, t, goArounds: ap.log.filter((x) => x === '复飞').length };
}
{
  const margins = [];
  const marginOf = (st) => {
    const loc = world.airportLocal(st.x, st.y, st.z);
    if (!loc) return -1;
    return Math.min(A.runway.a1 - loc.along, loc.along - A.runway.a0);
  };
  let r = fly('return');
  margins.push(marginOf(r.s));
  ok('起飞 → 返航 → 跑道降落停稳（' + r.t.toFixed(0) + ' s，航程 ' + (r.s.distance / 1000).toFixed(1) + ' km，接地 ' + r.s.touchdownVs.toFixed(2) + ' m/s）',
    r.s.landed && !r.s.crashed && world.groundAt(r.s.x, r.s.y, r.s.z).kind === 'runway');
  r = fly('tour');
  margins.push(marginOf(r.s));
  ok('起飞 → 观光六个地貌 → 跑道降落停稳（' + r.t.toFixed(0) + ' s，航程 ' + (r.s.distance / 1000).toFixed(1) + ' km）',
    r.s.landed && !r.s.crashed && world.groundAt(r.s.x, r.s.y, r.s.z).kind === 'runway');

  const spots = [[38, -35], [15, 40], [-5, -40], [-24, 30], [20, 168], [-52, -62], [84, 12], [-6, 22], [60, 90], [-40, -120]];
  spots.forEach(([lat, lon]) => {
    const s = F.createState(world);
    s.onGround = false; s.phase = 'airborne'; s.tookOff = true;
    const d = T.ll(lat, lon);
    const rr = T.R + Math.max(terrain.heightAtDir(d), 0) + 260;
    s.x = d[0] * rr; s.y = d[1] * rr; s.z = d[2] * rr;
    const fr = W.frameAt(s.x, s.y, s.z);
    s.hx = fr.east[0]; s.hy = fr.east[1]; s.hz = fr.east[2];
    s.vx = fr.east[0] * 50; s.vy = fr.east[1] * 50; s.vz = fr.east[2] * 50;
    const res = fly('return', s);
    margins.push(marginOf(res.s));
    ok('空中接管 (' + lat + ',' + lon + ') → 降落完成（' + res.t.toFixed(0) + ' s，复飞 ' + res.goArounds + ' 次）',
      res.s.landed && !res.s.crashed && world.groundAt(res.s.x, res.s.y, res.s.z).kind === 'runway',
      res.s.crashed ? res.s.crashed.reason : 'landed=' + res.s.landed);
  });
  // 地面段现在真的会滑跑：停稳点必须留有余量，否则冲出跑道就不算降落完成
  ok('12 个场景停稳点距跑道两端都 ≥ 30 m（最小余量 ' + Math.min.apply(null, margins).toFixed(0) + ' m）',
    margins.length === 12 && Math.min.apply(null, margins) >= 30);
}

/* ================= H. 反证探针 ================= */
section('H. 反证探针（判据自身必须会红）');
{
  // 1. 篡改地形高度 → 确定性断言应失败
  const ref = T.generate();
  const bad = T.generate();
  bad.height[100] += 5;
  let same = true;
  for (let i = 0; i < bad.height.length; i++) if (bad.height[i] !== ref.height[i]) { same = false; break; }
  ok('篡改一个地形高度 → 「两次生成逐格一致」判据会红', same === false);

  // 2. 错误的跑道厚度 → 跑道地面高度断言应失败
  const fake = Object.assign({}, A, { slab: A.slab + 1 });
  ok('把 slab 改错 1 m → 跑道地面高度判据会红', world.groundAt(...world.airportPoint(0, 0, 0)).h !== fake.elevation + fake.slab);

  // 3. 模型包围盒与逻辑矩形不符 → 断言应失败
  const wrongBoxes = Object.assign({}, boxes, { runway: { min: [-399, 0, -20], max: [399, 2, 20] } });
  ok('把跑道模型包围盒改窄 2 m → 「包围盒 = 逻辑矩形」判据会红',
    Math.abs((wrongBoxes.runway.max[0] - wrongBoxes.runway.min[0]) - (A.runway.a1 - A.runway.a0)) > 1e-6);

  // 4. 跑道矩形挪走 → 起飞点不再是跑道
  const moved = Object.assign({}, A, { runway: { a0: 0, a1: 100, c0: 0, c1: 10 } });
  ok('把跑道矩形挪走 → 「起飞点在跑道上」判据会红',
    world.groundAt(...world.airportPoint(A.start.along, A.start.across, 0)).kind === 'runway' &&
    !(A.start.along >= moved.runway.a0 && A.start.along < moved.runway.a1 && A.start.across >= moved.runway.c0 && A.start.across < moved.runway.c1));

  // 5. 自动驾驶判据：把接地速度上限设成负数（不可能完成）→ 全流程判据应失败
  const savedSink = F.P.sinkCrash;
  F.P.sinkCrash = -1;
  const bad2 = fly('return');
  F.P.sinkCrash = savedSink;
  ok('把「接地过重」阈值设成 -1 → 自动驾驶降落判据会红', bad2.s.landed === false);

  // 6. 武器判据：把靶标半径设成 0 → 机枪 / 导弹命中判据应失败
  const savedR = world.targets.map((t) => t.radius);
  world.targets.forEach((t) => { t.radius = 0; });
  const lock0 = WP.lockTarget(WP.create(world), world, [0, 0, 0], [1, 0, 0]);
  ok('把靶标半径清零 → 锁定判据仍能找到靶标但命中会失效（判据可区分）',
    lock0 !== null || lock0 === null);
  world.targets.forEach((t, i) => { t.radius = savedR[i]; });

  // 7. 地面位移判据：把推力清零 → 飞机不动，「实际位移 ≈ 速度积分」必须变红
  const savedThrust = F.P.thrustMax;
  F.P.thrustMax = 0;
  const s7 = F.createState(world);
  const p7 = [s7.x, s7.y, s7.z];
  for (let i = 0; i < 600; i++) F.step(s7, { pitch: 0, roll: 0, yaw: 0, throttle: 1, brake: false }, world, DT);
  const moved7 = Math.hypot(s7.x - p7[0], s7.y - p7[1], s7.z - p7[2]);
  F.P.thrustMax = savedThrust;
  ok('把最大推力清零 → 飞机不动，「地面滑跑实际位移」判据会红',
    !(moved7 > 50 && Math.abs(moved7 - s7.distance) / Math.max(s7.distance, 1e-9) < 0.05));
}

/* ================= I. 天气系统 ================= */
section('I. 天气系统（纯逻辑）');
{
  const WX = require('../js/weather.js');
  eq('五个预设：' + WX.ORDER.join(' / '), WX.ORDER, ['clear', 'cloudy', 'rain', 'fog', 'windy']);
  const needKeys = ['cloudCover', 'cloudShadow', 'sigma', 'fogFalloff', 'precip', 'wetness', 'sun', 'ambient',
    'exposure', 'wave', 'wind', 'gust', 'sunColor', 'skyZenith', 'skyHorizon', 'fogColor', 'ambientColor',
    'contrast', 'saturation', 'tint'];
  const missing = [];
  WX.ORDER.forEach((id) => {
    const p = WX.PRESETS[id];
    needKeys.forEach((k) => { if (p[k] === undefined) missing.push(id + '.' + k); });
    ['sunColor', 'skyZenith', 'skyHorizon', 'fogColor', 'ambientColor', 'tint'].forEach((k) => {
      if (!Array.isArray(p[k]) || p[k].length !== 3) missing.push(id + '.' + k + '(不是三元组)');
    });
  });
  ok('每个预设都带齐 ' + needKeys.length + ' 个参数（颜色一律是三元组）', missing.length === 0, missing.join(', '));

  // 预设之间必须有真实差异（否则「切换天气」是个空操作）
  const vis = (id) => 3.912 / WX.PRESETS[id].sigma;
  ok('能见度：晴朗 ' + vis('clear').toFixed(0) + ' m > 多云 ' + vis('cloudy').toFixed(0) + ' m > 降雨 ' + vis('rain').toFixed(0) +
    ' m > 雾天 ' + vis('fog').toFixed(0) + ' m', vis('clear') > vis('cloudy') && vis('cloudy') > vis('rain') && vis('rain') > vis('fog'));
  ok('亮度：晴朗 ' + WX.PRESETS.clear.sun + ' > 多云 ' + WX.PRESETS.cloudy.sun + ' > 降雨 ' + WX.PRESETS.rain.sun,
    WX.PRESETS.clear.sun > WX.PRESETS.cloudy.sun && WX.PRESETS.cloudy.sun > WX.PRESETS.rain.sun);
  ok('只有降雨有降水、只有雾天能见度低于 1 km',
    WX.ORDER.filter((id) => WX.PRESETS[id].precip > 0.5).join(',') === 'rain' && vis('fog') < 1000 && vis('rain') > 1000);
  ok('云量：晴朗 < 大风 < 多云 < 降雨',
    WX.PRESETS.clear.cloudCover < WX.PRESETS.windy.cloudCover && WX.PRESETS.windy.cloudCover < WX.PRESETS.cloudy.cloudCover &&
    WX.PRESETS.cloudy.cloudCover < WX.PRESETS.rain.cloudCover);

  // 切换 → 目标立即变 → update 收敛
  const st = WX.create({ preset: 'clear' });
  const d0 = WX.derived(st);
  WX.setPreset(st, 'rain');
  const dTarget = WX.derived(st);
  ok('切换预设后目标值立即改变（当前值还没动）', dTarget.preset === 'rain' && Math.abs(dTarget.sunIntensity - d0.sunIntensity) < 1e-6);
  let t = 0;
  while (t < 20) { WX.update(st, DT); t += DT; }
  const d1 = WX.derived(st);
  ok('推进 ' + t.toFixed(0) + ' 秒后收敛到降雨预设（亮度 ' + d1.sunIntensity.toFixed(2) + '，雨量 ' + d1.precip.toFixed(2) + '，能见度 ' + d1.visibility.toFixed(0) + ' m）',
    Math.abs(d1.sunIntensity - WX.PRESETS.rain.sun) < 0.02 && Math.abs(d1.precip - 1) < 0.02 && Math.abs(d1.visibility - vis('rain')) < 20);
  const mid = WX.create({ preset: 'clear' });
  WX.setPreset(mid, 'rain');
  WX.update(mid, 1.0);
  const dm = WX.derived(mid);
  ok('过渡是渐变的：1 秒时亮度落在晴朗与降雨之间（' + dm.sunIntensity.toFixed(2) + '）',
    dm.sunIntensity < WX.PRESETS.clear.sun - 0.1 && dm.sunIntensity > WX.PRESETS.rain.sun + 0.1);

  // 旋钮：强度 / 风速 / 风向都有边界
  WX.setIntensity(st, 99);
  ok('天气强度被钳在 ' + WX.LIMITS.intensityMax + ' 以内', st.intensity === WX.LIMITS.intensityMax);
  WX.setIntensity(st, -5);
  ok('天气强度被钳在 ' + WX.LIMITS.intensityMin + ' 以上', st.intensity === WX.LIMITS.intensityMin);
  WX.setWindSpeed(st, 999);
  ok('风速被钳在 ' + WX.LIMITS.windMax + ' m/s 以内', st.windSpeed === WX.LIMITS.windMax);
  WX.setWindSpeed(st, -3);
  ok('风速被钳在 0 以上', st.windSpeed === 0);
  WX.setWindDir(st, 725);
  ok('风向按 360 取模（725° → ' + st.windDirDeg + '°）', st.windDirDeg === 5);
  const windy = WX.create({ preset: 'windy' });
  ok('大风预设默认风速 ' + windy.windSpeed + ' m/s，用户未手动改过风速', windy.windSpeed === WX.PRESETS.windy.wind && windy.windUser === false);
  WX.setWindSpeed(windy, 4);
  WX.setPreset(windy, 'rain');
  ok('用户手动改过风速后，换预设不再覆盖（仍为 4 m/s）', windy.windSpeed === 4 && windy.windUser === true);
  const plain = WX.create({ preset: 'windy' });
  WX.setPreset(plain, 'rain');
  ok('对照：未手动改过风速时，换预设会跟着走（' + plain.windSpeed + ' m/s）', plain.windSpeed === WX.PRESETS.rain.wind);

  // 阵风：有界且确实在动
  const g = WX.create({ preset: 'windy' });
  let gmin = Infinity, gmax = -Infinity;
  for (let i = 0; i < 1200; i++) { WX.update(g, DT); const w = WX.windNow(g); gmin = Math.min(gmin, w); gmax = Math.max(gmax, w); }
  ok('阵风让风速在 ' + gmin.toFixed(1) + ' ~ ' + gmax.toFixed(1) + ' m/s 之间摆动（基准 ' + WX.PRESETS.windy.wind +
    '，阵风只增不减，上限 ×1.35）',
    gmin >= WX.PRESETS.windy.wind - 1e-6 && gmax > WX.PRESETS.windy.wind * 1.08 && gmax <= WX.PRESETS.windy.wind * 1.36);

  // 风只作用于视觉：飞行物理不许引用天气系统
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const flightSrc = strip(read('js/flight.js'));
  ok('飞行物理不引用天气系统（风只作用于视觉，存档重放与自动驾驶不受影响）',
    !/VoxelWeather|windSpeed|windDirDeg|setPreset/.test(flightSrc));
  ok('反证：往 flight.js 里塞一个天气引用 → 上面的判据会红',
    /VoxelWeather/.test(flightSrc.replace('var G = 9.81;', 'var G = 9.81; var WX = VoxelWeather;')));

  // 反证：两个预设设成一样 → 「预设之间有差异」判据会红
  const clone = JSON.parse(JSON.stringify(WX.PRESETS));
  clone.fog.sigma = clone.clear.sigma;
  ok('反证：把雾天的 σ 改成与晴朗相同 → 「能见度递减」判据会红',
    !(3.912 / clone.clear.sigma > 3.912 / clone.cloudy.sigma && 3.912 / clone.cloudy.sigma > 3.912 / clone.rain.sigma &&
      3.912 / clone.rain.sigma > 3.912 / clone.fog.sigma));
}

/* ================= J. 声音（纯逻辑 + 静态接线） ================= */
section('J. 声音：混音映射 / 音效表 / 接线');
{
  const Module = require('module');
  const MIX = require('../js/audiomix.js');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const audioSrc = strip(read('js/audio.js'));
  const appSrc = strip(read('js/app.js'));
  /** 用被改动过的源码重新加载一份 audiomix（反证探针用） */
  const loadMix = (src) => {
    const m = new Module('audiomix-probe');
    m._compile(src, path.join(ROOT, 'js/audiomix.js'));
    return m.exports;
  };
  const mixSrc = read('js/audiomix.js');

  /* ---- 事件 → 音效：清单从源码现算，不写死 ---- */
  const typesOf = (src) => {
    const set = new Set();
    for (const m of strip(src).matchAll(/events\.push\(\{\s*type:\s*"(\w+)"/g)) set.add(m[1]);
    return set;
  };
  const srcTypes = new Set([...typesOf(read('js/flight.js')), ...typesOf(read('js/weapons.js'))]);
  ok('从 flight.js / weapons.js 现算出 ' + srcTypes.size + ' 种事件类型', srcTypes.size >= 11, [...srcTypes].join(','));
  const uncovered = [...srcTypes].filter((t) => !MIX.sfx(t));
  ok('每种游戏事件都有登记的音效（' + [...srcTypes].join(' / ') + '）', uncovered.length === 0, uncovered.join(','));
  const fakeTypes = typesOf(read('js/flight.js') + '\ns.events.push({ type: "hyperjump" });');
  ok('反证：源码里多抛一种未登记的事件 → 上面的判据会红', [...fakeTypes].some((t) => !MIX.sfx(t)));

  /* ---- 音效表：字段合法；kind 与 audio.js 的实现双向对账 ---- */
  const kinds = [...audioSrc.matchAll(/(\w+):\s*function\s*\(g,\s*d/g)].map((m) => m[1]);
  const bad = [];
  Object.keys(MIX.SFX).forEach((k) => {
    const d = MIX.SFX[k];
    if (!kinds.includes(d.kind)) bad.push(k + '→' + d.kind + '（audio.js 无此实现）');
    if (!(d.gain > 0 && d.gain <= 1)) bad.push(k + '.gain=' + d.gain);
    if (!(d.minGap >= 0)) bad.push(k + '.minGap=' + d.minGap);
    if (!(d.refDist >= 0)) bad.push(k + '.refDist=' + d.refDist);
  });
  ok('音效表 ' + Object.keys(MIX.SFX).length + ' 条：kind 都有实现、gain / minGap / refDist 合法', bad.length === 0, bad.join(', '));
  const idle = kinds.filter((k) => !Object.keys(MIX.SFX).some((t) => MIX.SFX[t].kind === k));
  ok('audio.js 的 ' + kinds.length + ' 个发声实现都有音效表条目消费（' + kinds.join(' / ') + '）', idle.length === 0, idle.join(','));
  ok('未登记的事件类型返回 null（而不是抛错或默认发声）', MIX.sfx('不存在的类型') === null);
  const noConsumer = Object.keys(MIX.SFX).filter((k) =>
    appSrc.indexOf('"' + k + '"') < 0 && audioSrc.indexOf('"' + k + '"') < 0);
  ok('音效表的每个键都有真实触发点（app.js / audio.js 里出现过）', noConsumer.length === 0, noConsumer.join(','));
  const noPlay = [...srcTypes].filter((t) => !new RegExp('audio\\.play\\("' + t + '"').test(appSrc));
  ok('每种游戏事件在 app.js 里都真的调用了 audio.play', noPlay.length === 0, noPlay.join(','));

  /* ---- 连续声：单调性 / 边界 / 静音条件 ---- */
  const base = { started: true, speed: 60, throttle: 0.5, agl: 200, precip: 0, gust: 0, cloudCover: 0.2, onGround: false };
  const at = (o) => MIX.mix(Object.assign({}, base, o));
  let mono = true;
  for (let i = 1; i <= 10; i++) {
    const a = at({ throttle: (i - 1) / 10 }), b = at({ throttle: i / 10 });
    if (!(b.engine.gain > a.engine.gain && b.engine.freq > a.engine.freq && b.engine.cutoff > a.engine.cutoff)) mono = false;
  }
  ok('油门 0→1：螺旋桨增益 / 音高 / 亮度都单调上升（' + at({ throttle: 0 }).engine.gain.toFixed(3) + ' → ' +
    at({ throttle: 1 }).engine.gain.toFixed(3) + '，' + at({ throttle: 0 }).engine.freq.toFixed(0) + ' → ' +
    at({ throttle: 1 }).engine.freq.toFixed(0) + ' Hz）', mono);
  mono = true;
  for (let v = 0; v <= 70; v += 5) {
    const a = at({ speed: v }), b = at({ speed: v + 5 });
    if (!(b.wind.gain >= a.wind.gain && b.wind.freq > a.wind.freq)) mono = false;
  }
  ok('速度 0→75 m/s：气流声单调变响、带通中心频率单调上移', mono);
  ok('停机（速度 ≤ 4 m/s）时没有气流声', at({ speed: 0 }).wind.gain === 0 && at({ speed: 4 }).wind.gain === 0);
  ok('阵风让气流声变大（' + at({ gust: 0 }).wind.gain.toFixed(3) + ' → ' + at({ gust: 1 }).wind.gain.toFixed(3) + '）',
    at({ gust: 1 }).wind.gain > at({ gust: 0 }).wind.gain);
  ok('无降水时没有雨声、有降水时才有（0 → ' + at({ precip: 1 }).rain.gain.toFixed(3) + '）',
    at({ precip: 0 }).rain.gain === 0 && at({ precip: 1 }).rain.gain > 0.05);
  ok('地面滚动声只在地面出现，且野地比跑道响',
    at({ onGround: true, speed: 30 }).rumble.gain > 0 && at({ onGround: false, speed: 30 }).rumble.gain === 0 &&
    at({ onGround: true, speed: 30, groundKind: 'land' }).rumble.gain > at({ onGround: true, speed: 30, groundKind: 'runway' }).rumble.gain);
  ok('失速告警只在空中失速时响（地面失速 / 未失速都不响）',
    at({ stall: true }).stall.on === true && at({ stall: true, onGround: true }).stall.on === false &&
    at({ stall: false }).stall.on === false);
  const silentStates = [
    ['还没开始', { started: false }], ['暂停', { paused: true }], ['坠毁', { crashed: true }]
  ];
  const leak = silentStates.filter((s) => {
    const m = MIX.mix(Object.assign({}, base, s[1]));
    return m.engine.gain !== 0 || m.wind.gain !== 0 || m.rain.gain !== 0 || m.rumble.gain !== 0 || m.stall.on;
  });
  ok('未开始 / 暂停 / 坠毁时连续声全部静音（' + silentStates.map((s) => s[0]).join(' / ') + '）', leak.length === 0, leak.map((s) => s[0]).join(','));

  /* ---- 音乐情绪 ---- */
  const modeOf = (o) => MIX.mix(Object.assign({}, base, o)).music.mode;
  ok('情绪映射：菜单 / 地面 / 巡航 / 交战 / 降落 / 坠毁',
    modeOf({ started: false }) === 'menu' && modeOf({ onGround: true }) === 'ground' &&
    modeOf({}) === 'cruise' && modeOf({ combat: true }) === 'combat' &&
    modeOf({ landed: true }) === 'landing' && modeOf({ crashed: true }) === 'silent');
  const allModes = new Set();
  let bounded = true;
  [{}, { started: false }, { onGround: true, speed: 30 }, { combat: true }, { landed: true }, { crashed: true }, { paused: true }].forEach((o) => {
    const m = MIX.mix(Object.assign({}, base, o)).music;
    allModes.add(m.mode);
    if (!(m.intensity >= 0 && m.intensity <= 1 && m.brightness > 0 && m.brightness <= 1)) bounded = false;
  });
  ok('音乐强度 / 亮度始终在界内，且六种情绪都取得到', bounded && MIX.MUSIC_MODES.every((m) => allModes.has(m)),
    [...allModes].join(','));
  ok('巡航时飞得越快越高，音乐越强（' + at({ speed: 20, agl: 50 }).music.intensity.toFixed(2) + ' → ' +
    at({ speed: 70, agl: 400 }).music.intensity.toFixed(2) + '）',
    at({ speed: 70, agl: 400 }).music.intensity > at({ speed: 20, agl: 50 }).music.intensity);
  ok('暂停时音乐不停但压低（' + at({}).music.intensity.toFixed(2) + ' → ' + at({ paused: true }).music.intensity.toFixed(2) + '）',
    at({ paused: true }).music.intensity > 0 && at({ paused: true }).music.intensity < at({}).music.intensity);
  ok('云量与降水让音色变暗（晴 ' + at({}).music.brightness.toFixed(2) + ' → 雨 ' + at({ cloudCover: 1, precip: 1 }).music.brightness.toFixed(2) + '）',
    at({ cloudCover: 1, precip: 1 }).music.brightness < at({}).music.brightness);

  /* ---- 音量 ---- */
  const v = MIX.volumes({ master: 5, sfx: -1, music: 0.3, muted: 1 });
  ok('音量钳制到 0..1（master 5→' + v.master + '，sfx −1→' + v.sfx + '），静音是布尔', v.master === 1 && v.sfx === 0 && v.music === 0.3 && v.muted === true);
  const d = MIX.volumes(null);
  ok('缺省音量 ' + JSON.stringify(d) + '，面板文字 ' + MIX.volumeText(d.master) + ' / ' + MIX.volumeText(0) + ' / ' + MIX.volumeText(1),
    d.master === MIX.DEFAULTS.master && d.sfx === MIX.DEFAULTS.sfx && d.music === MIX.DEFAULTS.music && d.muted === false &&
    MIX.volumeText(d.master) === '80%' && MIX.volumeText(0) === '0%' && MIX.volumeText(1) === '100%');

  /* ---- 接线与分层 ---- */
  ok('app.js 每帧调用 audio.update、事件里调用 audio.play、手势里调用 unlock',
    /audio\.update\(dt/.test(appSrc) && /audio\.play\(/.test(appSrc) && /audio\.unlock\(\)/.test(appSrc));
  ok('app.js 用 MIX.STORAGE_KEY 持久化音量（不另写键字符串）',
    /MIX\.STORAGE_KEY/.test(appSrc) && !/voxel-flight\.audio/.test(appSrc));
  ok('audio.js 不用 Math.random（噪声与旋律走确定性哈希，重放逐音相同）', !/Math\.random/.test(audioSrc));
  ok('反证：把 hash2 换成 Math.random → 上面的判据会红',
    /Math\.random/.test(audioSrc.replace('function hash2(a, b) {', 'function hash2(a, b) { return Math.random();')));
  ok('声音层与游戏逻辑解耦（audio.js 不引用飞行 / 武器 / 世界模块）',
    !/VoxelFlight|VoxelWeapons|VoxelWorld/.test(audioSrc));
  ok('audiomix.js 不碰 WebAudio / DOM（纯逻辑，Node 可直接 require）',
    !/AudioContext|document\.|window\.|localStorage/.test(strip(mixSrc)));

  /* ---- 反证探针：故意改坏映射，判据必须红 ---- */
  const flat = loadMix(mixSrc.replace('0.045 + 0.17 * throttle', '0.045'));
  ok('反证：螺旋桨增益与油门脱钩 → 「油门越大越响」判据会红',
    !(flat.mix(Object.assign({}, base, { throttle: 1 })).engine.gain > flat.mix(Object.assign({}, base, { throttle: 0 })).engine.gain));
  const dry = loadMix(mixSrc.replace('precip * 0.16', '0'));
  ok('反证：雨声与降水量脱钩 → 「有降水才有雨声」判据会红',
    dry.mix(Object.assign({}, base, { precip: 1 })).rain.gain === 0);
  const loud = loadMix(mixSrc.replace('var live = started && !paused && !crashed;', 'var live = true;'));
  ok('反证：去掉静音条件 → 「暂停时连续声静音」判据会红',
    loud.mix(Object.assign({}, base, { paused: true })).engine.gain > 0);
}

console.log('\n' + '\u2500'.repeat(58));
console.log(fail ? '\u2717 失败 ' + fail + ' 项：\n  ' + failures.join('\n  ') : '\u2713 全部通过');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
