#!/usr/bin/env node
/**
 * verify_glb.js · GLB 二进制取证（纯 Node，零依赖）
 *
 *   node tools/verify_glb.js
 *
 * 做法：不信 Blender 的打印，自己用 tools/blender/models.js 的规格**独立复算**
 * 「外露面集合」，再把 GLB 里的三角形逐个还原成体素面，与规格做集合对账：
 *   - 顶点必须落在体素格点上（坐标是 voxel 的整数倍）→ 证明是体素网格
 *   - 每个三角形必须是某个体素面的半个单位正方形，且绕向法线朝外
 *   - GLB 的面集合 == 规格复算的面集合（双向，缺面 / 多面都报错）
 *   - 每个面的顶点色（线性→sRGB）== 调色板里该体素的颜色
 *   - 节点平移 == 规格 pos；包围盒 == 规格复算值
 * 末尾带反证探针：故意破坏数据，判据必须报错（防「永远全绿」）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const glb = require('../js/glb.js');
const { PALETTE, GROUPS, facesOf, bboxOf } = require('./blender/models.js');

const ASSETS = path.resolve(__dirname, '..', 'assets', 'models');
let pass = 0, fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; failures.push(name + (detail ? '  \u2192 ' + detail : '')); console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}
function section(t) { console.log('\n\u2500\u2500 ' + t + ' ' + '\u2500'.repeat(Math.max(0, 46 - t.length))); }

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function linToSrgb255(c) {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return v * 255;
}
const PAL_RGB = {};
for (const k of Object.keys(PALETTE)) PAL_RGB[k] = hexToRgb(PALETTE[k]);

/** 把一个三角形还原成体素面 key（"i,j,k|dx,dy,dz"）；不是体素面则返回 null */
function triKey(a, b, c) {
  const xs = [a[0], b[0], c[0]], ys = [a[1], b[1], c[1]], zs = [a[2], b[2], c[2]];
  let axis = -1;
  if (xs[0] === xs[1] && xs[1] === xs[2]) axis = 0;
  else if (ys[0] === ys[1] && ys[1] === ys[2]) axis = 1;
  else if (zs[0] === zs[1] && zs[1] === zs[2]) axis = 2;
  if (axis < 0) return null;
  const plane = [xs[0], ys[0], zs[0]][axis];
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
  const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const others = [0, 1, 2].filter((x) => x !== axis);
  for (let i = 0; i < 3; i++) if (i !== axis && Math.abs(n[i]) > 1e-9) return null;
  if (Math.abs(n[axis]) < 1e-9) return null;
  const sign = n[axis] > 0 ? 1 : -1;
  const pts = [a, b, c];
  const mins = others.map((x) => Math.min(...pts.map((p) => p[x])));
  const maxs = others.map((x) => Math.max(...pts.map((p) => p[x])));
  if (maxs[0] - mins[0] !== 1 || maxs[1] - mins[1] !== 1) return null;
  const ijk = [0, 0, 0];
  ijk[axis] = sign > 0 ? plane - 1 : plane;
  ijk[others[0]] = mins[0];
  ijk[others[1]] = mins[1];
  const d = [0, 0, 0];
  d[axis] = sign;
  return ijk.join(',') + '|' + d.join(',');
}

/** 对单个模型做全部判据，返回问题列表（空 = 通过） */
function verifyModel(model, node) {
  const problems = [];
  const v = model.voxel;
  const P = node.positions, I = node.indices, C = node.colors;

  if (!C) problems.push('缺少顶点色 COLOR_0');
  if (I.length % 3 !== 0) problems.push('索引数不是 3 的倍数');
  if (I.length === 0) problems.push('没有三角形');

  // 1. 顶点落在体素格点上
  let offGrid = 0;
  const V = new Int32Array(P.length);
  for (let i = 0; i < P.length; i++) {
    const q = P[i] / v;
    const r = Math.round(q);
    if (Math.abs(q - r) > 1e-3) offGrid++;
    V[i] = r;
  }
  if (offGrid) problems.push('有 ' + offGrid + ' 个顶点不在体素格点上');

  // 2. 三角形 → 体素面
  const expected = facesOf(model);
  const got = new Map();
  let bad = 0;
  for (let t = 0; t + 2 < I.length; t += 3) {
    const i0 = I[t], i1 = I[t + 1], i2 = I[t + 2];
    const a = [V[i0 * 3], V[i0 * 3 + 1], V[i0 * 3 + 2]];
    const b = [V[i1 * 3], V[i1 * 3 + 1], V[i1 * 3 + 2]];
    const c = [V[i2 * 3], V[i2 * 3 + 1], V[i2 * 3 + 2]];
    const key = triKey(a, b, c);
    if (!key) { bad++; continue; }
    if (!got.has(key)) got.set(key, []);
    got.get(key).push([i0, i1, i2]);
  }
  if (bad) problems.push('有 ' + bad + ' 个三角形不是体素面（不共面 / 非单位正方形 / 绕向退化）');

  // 3. 面集合双向对账
  const missing = [...expected.keys()].filter((k) => !got.has(k));
  const extra = [...got.keys()].filter((k) => !expected.has(k));
  if (missing.length) problems.push('缺 ' + missing.length + ' 个外露面，例如 ' + missing[0]);
  if (extra.length) problems.push('多 ' + extra.length + ' 个面，例如 ' + extra[0]);
  if (I.length / 3 !== expected.size * 2) {
    problems.push('三角形数 ' + I.length / 3 + ' ≠ 规格面数×2 = ' + expected.size * 2);
  }
  for (const [k, tris] of got) {
    if (tris.length !== 2) problems.push('面 ' + k + ' 有 ' + tris.length + ' 个三角形（应为 2）');
  }

  // 4. 颜色对账
  if (C) {
    let wrong = 0, firstWrong = '';
    for (const [k, tris] of got) {
      const exp = expected.get(k);
      if (!exp) continue;
      const rgb = PAL_RGB[exp.color];
      for (const tri of tris) {
        for (const vi of tri) {
          for (let ch = 0; ch < 3; ch++) {
            const got255 = linToSrgb255(C[vi * 3 + ch]);
            if (Math.abs(got255 - rgb[ch]) > 2.0) {
              wrong++;
              if (!firstWrong) firstWrong = k + ' 期望 ' + exp.color + ' 实际 ' + [0, 1, 2].map((x) => linToSrgb255(C[vi * 3 + x]).toFixed(0)).join(',');
            }
          }
        }
      }
    }
    if (wrong) problems.push('有 ' + wrong + ' 个顶点颜色与调色板不符，例如 ' + firstWrong);
  }

  // 5. 节点变换与包围盒
  const near = (a, b) => Math.abs(a - b) < 1e-4;
  for (let i = 0; i < 3; i++) {
    if (!near(node.translation[i], model.pos[i])) problems.push('节点平移 ' + node.translation.join(',') + ' ≠ 规格 ' + model.pos.join(','));
    if (!near(node.scale[i], 1)) problems.push('节点缩放不是 1');
  }
  if (!near(node.rotation[3], 1) || !near(node.rotation[0], 0) || !near(node.rotation[1], 0) || !near(node.rotation[2], 0)) {
    problems.push('节点带旋转：' + node.rotation.join(','));
  }
  const bb = bboxOf(model);
  for (let i = 0; i < 3; i++) {
    if (!near(node.bbox.min[i], bb.min[i]) || !near(node.bbox.max[i], bb.max[i])) {
      problems.push('包围盒 ' + node.bbox.min.map((n) => n.toFixed(2)) + '~' + node.bbox.max.map((n) => n.toFixed(2)) +
        ' ≠ 规格 ' + bb.min.map((n) => n.toFixed(2)) + '~' + bb.max.map((n) => n.toFixed(2)));
      break;
    }
  }
  return problems;
}

const parsed = {};
for (const group of Object.keys(GROUPS)) {
  section('GLB：' + group);
  const file = path.join(ASSETS, group + '.glb');
  if (!fs.existsSync(file)) { ok(group + '.glb 存在', false, file); continue; }
  ok(group + '.glb 存在（' + fs.statSync(file).size + ' 字节）', true);
  const doc = glb.parse(new Uint8Array(fs.readFileSync(file)));
  parsed[group] = doc;
  const names = doc.nodes.map((n) => n.name);
  const spec = GROUPS[group].map((m) => m.name);
  ok('节点集合与规格一致（' + spec.length + ' 个）',
    names.length === spec.length && spec.every((n) => names.indexOf(n) >= 0),
    'GLB: ' + names.join(','));
  for (const model of GROUPS[group]) {
    const node = doc.nodes.find((n) => n.name === model.name);
    if (!node) { ok(model.name + ' 节点存在', false); continue; }
    const problems = verifyModel(model, node);
    const expFaces = facesOf(model).size;
    ok(model.name + '：' + expFaces + ' 个外露面 / ' + expFaces * 2 + ' 三角形 / 体素 ' + model.voxel + ' m',
      problems.length === 0, problems.join('；'));
  }
}

/* ---------------- 反证探针：破坏数据后判据必须报错 ---------------- */
section('反证探针（判据自身必须会红）');
{
  const model = GROUPS.aircraft[0];
  const node = parsed.aircraft && parsed.aircraft.nodes.find((n) => n.name === model.name);
  if (!node) {
    ok('反证探针可运行', false, '缺少 aircraft_body 节点');
  } else {
    const clone = () => ({
      name: node.name,
      translation: node.translation.slice(), rotation: node.rotation.slice(), scale: node.scale.slice(),
      positions: new Float32Array(node.positions),
      colors: node.colors ? new Float32Array(node.colors) : null,
      indices: new Uint32Array(node.indices),
      bbox: { min: node.bbox.min.slice(), max: node.bbox.max.slice() }
    });
    ok('原始数据通过（对照组）', verifyModel(model, node).length === 0);

    const drop = clone();
    drop.indices = drop.indices.slice(3);
    ok('删掉一个三角形 → 报错', verifyModel(model, drop).length > 0);

    const flip = clone();
    const t = flip.indices[0]; flip.indices[0] = flip.indices[1]; flip.indices[1] = t;
    ok('反转一个三角形绕向 → 报错', verifyModel(model, flip).length > 0);

    const nudge = clone();
    nudge.positions[0] += model.voxel * 0.5;
    ok('把一个顶点挪离格点 → 报错', verifyModel(model, nudge).length > 0);

    const recolor = clone();
    if (!recolor.colors) {
      ok('改一个顶点色 → 报错', false, '对照组没有顶点色，探针无法运行');
    } else {
      recolor.colors[0] = 0; recolor.colors[1] = 0; recolor.colors[2] = 0;
      ok('改一个顶点色 → 报错', verifyModel(model, recolor).length > 0);
    }

    const moved = clone();
    moved.translation[1] += 1;
    ok('改节点平移 → 报错', verifyModel(model, moved).length > 0);
  }
}

console.log('\n' + '\u2500'.repeat(58));
console.log(fail ? '\u2717 失败 ' + fail + ' 项：\n  ' + failures.join('\n  ') : '\u2713 全部通过');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
