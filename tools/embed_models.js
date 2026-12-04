#!/usr/bin/env node
/**
 * embed_models.js · 把 Blender 导出的 GLB 内嵌成前端可直接加载的 JS
 *
 *   node tools/embed_models.js
 *
 * 为什么要内嵌：工作区约定「原生 file:// 双击即用」，而浏览器在 file:// 下
 * 不能 fetch 本地 .glb。所以把 GLB 原文转成 base64 写进 js/model_data.js，
 * 运行时用 js/glb.js 解码 —— 产物仍是 Blender 导出的那份字节，不做二次加工。
 *
 * 同时从 GLB 里**实测**每个节点的包围盒 / 三角形数写进 manifest：
 * 前端摆放、碰撞盒、验收判据一律读这份实测数据，不写死任何尺寸。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const glb = require('../js/glb.js');
const { GROUPS } = require('./blender/models.js');

const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets', 'models');
const OUT = path.join(ROOT, 'js', 'model_data.js');

const groups = {};
const manifest = {};
const stats = [];

for (const group of Object.keys(GROUPS)) {
  const file = path.join(ASSETS, group + '.glb');
  const bytes = fs.readFileSync(file);
  groups[group] = bytes.toString('base64');
  const doc = glb.parse(new Uint8Array(bytes));
  for (const node of doc.nodes) {
    manifest[node.name] = {
      group,
      bytes: bytes.length,
      sha1: crypto.createHash('sha1').update(bytes).digest('hex'),
      translation: node.translation.map((n) => +n.toFixed(4)),
      bbox: {
        min: node.bbox.min.map((n) => +n.toFixed(4)),
        max: node.bbox.max.map((n) => +n.toFixed(4))
      },
      triangles: node.indices.length / 3
    };
  }
  stats.push(group + '.glb ' + bytes.length + ' 字节 / ' + doc.nodes.length + ' 节点');
}

const expected = Object.keys(GROUPS).reduce((n, g) => n + GROUPS[g].length, 0);
if (Object.keys(manifest).length !== expected) {
  console.error('✗ manifest 节点数 ' + Object.keys(manifest).length + ' ≠ 规格 ' + expected);
  process.exit(1);
}

const body =
  '/*! 自动生成：tools/embed_models.js —— 请勿手改。来源 = assets/models/*.glb（Blender MCP 导出） */\n' +
  '(function (root) {\n' +
  '  "use strict";\n' +
  '  root.VOXEL_MODEL_DATA = {\n' +
  '    groups: ' + JSON.stringify(groups) + ',\n' +
  '    manifest: ' + JSON.stringify(manifest, null, 1) + '\n' +
  '  };\n' +
  '})(typeof self !== "undefined" ? self : this);\n';

fs.writeFileSync(OUT, body, 'utf8');
fs.writeFileSync(path.join(ASSETS, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');

console.log('写入 ' + path.relative(ROOT, OUT) + '（' + body.length + ' 字节）');
stats.forEach((s) => console.log('  ' + s));
console.log('manifest：' + Object.keys(manifest).length + ' 个模型');
