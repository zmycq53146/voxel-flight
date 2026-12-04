#!/usr/bin/env node
/**
 * make_demo_gif.js · 把端到端验收的流程连拍合成 GIF 演示（零依赖，纯 Node）
 *
 *   node tools/make_demo_gif.js              → tools/shots/demo.gif（流程连拍，10 帧 / 9 s）
 *   node tools/record_demo.js                → tools/tmp/live-frames/live-*.png（真实连续录帧）
 *   node tools/make_demo_gif.js --live       → tools/shots/demo-live.gif（12.5 fps 连续画面）
 *
 * 帧源：默认取 tools/verify_game.js 落盘的 sphere-*.png 精选十帧；--live 取 record_demo.js
 * 逐帧录下的真实游戏画面。自带 PNG 解码（复用 tools/png.js）、固定 256 色调色板、
 * GIF89a LZW 编码与循环扩展；不依赖 ffmpeg / ImageMagick / PIL，符合零依赖零构建约定。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const png = require('./png.js');

const SHOTS = path.join(__dirname, 'shots');
const LIVE_DIR = path.join(__dirname, 'tmp', 'live-frames');
const LIVE = process.argv.includes('--live');
const OUT = path.join(SHOTS, LIVE ? 'demo-live.gif' : 'demo.gif');
const FRAME_DIR = LIVE ? LIVE_DIR : SHOTS;
const WIDTH = 640;
const DELAY_CS = LIVE ? 8 : 90;          // 连续录屏 12.5 fps；流程连拍每帧停留 0.9 s

const FRAME_FILES = LIVE
  ? fs.readdirSync(LIVE_DIR).filter((f) => /^live-\d+\.png$/.test(f)).sort()
  : [
    'sphere-02-runway.png',
    'sphere-03-airborne.png',
    'sphere-04-gun.png',
    'sphere-05-missile.png',
    'sphere-06-explosion.png',
    'sphere-07-cruise.png',
    'sphere-08-final.png',
    'sphere-09-landed.png',
    'sphere-11-rain.png',
    'sphere-14-water.png'
  ];
if (!FRAME_FILES.length) throw new Error('没有可用帧源，先跑 node tools/record_demo.js');

/** 6×6×6 彩色立方 + 40 级灰阶 = 256 色；固定调色板便于全片共用 GCT */
function buildPalette() {
  const pal = [];
  const levels = [0, 51, 102, 153, 204, 255];
  for (const r of levels) for (const g of levels) for (const b of levels) pal.push([r, g, b]);
  for (let i = 0; i < 40; i++) {
    const v = Math.round(i * 255 / 39);
    pal.push([v, v, v]);
  }
  return pal;                            // 216 + 40 = 256
}

/** 5 bit 立方查表：32768 个格子 → 最近的调色板下标（亮度加权距离） */
function buildLut(pal) {
  const lut = new Uint8Array(32 * 32 * 32);
  for (let r = 0; r < 32; r++) for (let g = 0; g < 32; g++) for (let b = 0; b < 32; b++) {
    const rr = r * 8 + 4, gg = g * 8 + 4, bb = b * 8 + 4;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const p = pal[i];
      const dr = rr - p[0], dg = gg - p[1], db = bb - p[2];
      const d = dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11;
      if (d < bestD) { bestD = d; best = i; }
    }
    lut[(r << 10) | (g << 5) | b] = best;
  }
  return lut;
}

/** 区域均值降采样 + 量化，输出 W×H 的调色板索引 */
function quantize(img, w, h, lut) {
  const out = new Uint8Array(w * h);
  const ch = img.channels, d = img.data;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * img.height / h);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * img.height / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * img.width / w);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * img.width / w));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const i = (sy * img.width + sx) * ch;
        r += d[i];
        g += ch >= 3 ? d[i + 1] : d[i];
        b += ch >= 3 ? d[i + 2] : d[i];
        n++;
      }
      r = Math.round(r / n) >> 3;
      g = Math.round(g / n) >> 3;
      b = Math.round(b / n) >> 3;
      out[y * w + x] = lut[(r << 10) | (g << 5) | b];
    }
  }
  return out;
}

/**
 * GIF LZW：LSB-first 位打包，字典按 (prefix<<8)|pixel 索引。
 * 位宽调整必须在「写完当前码之后」做：解码器加字典比编码器滞后一个码，
 * 若在 dict.set 之后立刻加宽，从第 256 个码起整片错位、画面会被洗成黑屏。
 */
function lzw(indices) {
  const CLEAR = 256, END = 257;
  let codeSize = 9, next = 258;
  const dict = new Map();
  const bytes = [];
  let bitBuf = 0, bitCnt = 0;
  function emit(code) {
    bitBuf |= code << bitCnt;
    bitCnt += codeSize;
    while (bitCnt >= 8) { bytes.push(bitBuf & 0xff); bitBuf >>>= 8; bitCnt -= 8; }
    if (next > (1 << codeSize) - 1 && codeSize < 12) codeSize++;
  }
  function reset() { dict.clear(); next = 258; codeSize = 9; }
  emit(CLEAR);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = prefix * 256 + k;
    const found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
    } else {
      emit(CLEAR);
      reset();
    }
    prefix = k;
  }
  emit(prefix);
  emit(END);
  if (bitCnt > 0) bytes.push(bitBuf & 0xff);
  return Buffer.from(bytes);
}

/** 独立 GIF LZW 解码器：用于把产物回解成像素，与源帧逐像素对账 */
function lzwDecode(buf, minCodeSize, expectedLen) {
  const CLEAR = 1 << minCodeSize, END = CLEAR + 1;
  let codeSize, next, dict;
  function reset() {
    codeSize = minCodeSize + 1; next = END + 1;
    dict = new Array(4096);
    for (let i = 0; i < CLEAR; i++) dict[i] = Uint8Array.of(i);
  }
  reset();
  const out = new Uint8Array(expectedLen);
  let pos = 0, bitPos = 0, prev = null;
  function readCode() {
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      const byte = buf[bitPos >> 3] || 0;
      code |= ((byte >> (bitPos & 7)) & 1) << i;
      bitPos++;
    }
    return code;
  }
  while (bitPos + codeSize <= buf.length * 8) {
    const code = readCode();
    if (code === CLEAR) { reset(); prev = null; continue; }
    if (code === END) break;
    let entry;
    if (code < next && dict[code]) entry = dict[code];
    else if (code === next && prev) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev); entry[prev.length] = prev[0];
    } else throw new Error('非法 LZW 码 ' + code + ' @bit ' + bitPos);
    if (pos + entry.length > out.length) throw new Error('解码像素数超出画布');
    out.set(entry, pos); pos += entry.length;
    if (prev && next < 4096) {
      const added = new Uint8Array(prev.length + 1);
      added.set(prev); added[prev.length] = entry[0];
      dict[next++] = added;
      if (next > (1 << codeSize) - 1 && codeSize < 12) codeSize++;
    }
    prev = entry;
  }
  if (pos !== out.length) throw new Error('解码像素数不足：' + pos + ' / ' + out.length);
  return out;
}

/** GIF 数据子块：每块最多 255 字节，0x00 结尾 */
function subBlocks(buf) {
  const parts = [];
  for (let i = 0; i < buf.length; i += 255) {
    const chunk = buf.subarray(i, Math.min(i + 255, buf.length));
    parts.push(Buffer.from([chunk.length]), chunk);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function writeGif(frames, w, h, pal, file) {
  const out = [Buffer.from('GIF89a', 'ascii')];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(w, 0); lsd.writeUInt16LE(h, 2);
  lsd[4] = 0xF7;                                   // GCT 存在 / 256 色
  out.push(lsd);
  const gct = Buffer.alloc(pal.length * 3);
  pal.forEach((p, i) => { gct[i * 3] = p[0]; gct[i * 3 + 1] = p[1]; gct[i * 3 + 2] = p[2]; });
  out.push(gct);
  out.push(Buffer.concat([
    Buffer.from([0x21, 0xFF, 0x0B]), Buffer.from('NETSCAPE2.0', 'ascii'),
    Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00])  // 无限循环
  ]));
  for (const f of frames) {
    const gce = Buffer.from([0x21, 0xF9, 0x04, 0x00, DELAY_CS & 0xff, DELAY_CS >> 8, 0x00, 0x00]);
    out.push(gce);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2C;
    desc.writeUInt16LE(w, 5); desc.writeUInt16LE(h, 7);
    out.push(desc, Buffer.from([8]), subBlocks(lzw(f)));
  }
  out.push(Buffer.from([0x3B]));
  fs.writeFileSync(file, Buffer.concat(out));
}

/**
 * 产物自检：魔数 / 尺寸 / 循环扩展 / 帧数 / 延迟 / 尾块，
 * 并把每帧 LZW 数据**独立回解**成像素，与源帧索引逐像素对账（画面坏必须报错）。
 */
function verifyGif(file, sourceFrames) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 6) !== 'GIF89a') throw new Error('缺少 GIF89a 魔数');
  const w = b.readUInt16LE(6), h = b.readUInt16LE(8);
  if (b[b.length - 1] !== 0x3B) throw new Error('缺少文件尾 0x3B');
  if (b.indexOf(Buffer.from('NETSCAPE2.0', 'ascii')) < 0) throw new Error('缺少循环扩展');
  let frames = 0, delays = 0, off = 13 + 768;
  const lzwBufs = [];
  while (off < b.length - 1) {
    const t = b[off];
    if (t === 0x21) {                              // 扩展块
      if (b[off + 1] === 0xF9) { frames++; delays += b.readUInt16LE(off + 4); }
      off += 2;
      while (b[off] !== 0) off += b[off] + 1;      // 逐子块跳过（GCE / Netscape 同构）
      off++;
    } else if (t === 0x2C) {                      // 图像描述符 + LZW 数据
      if (b.readUInt16LE(off + 5) !== w || b.readUInt16LE(off + 7) !== h) throw new Error('帧尺寸不一致');
      off += 10;
      if (b[off++] !== 8) throw new Error('minCodeSize 不是 8');
      const parts = [];
      while (b[off] !== 0) { parts.push(b.subarray(off + 1, off + 1 + b[off])); off += b[off] + 1; }
      off++;
      lzwBufs.push(Buffer.concat(parts));
    } else if (t === 0x3B) break;
    else throw new Error('未知块 0x' + t.toString(16) + ' @' + off);
  }
  if (frames !== sourceFrames.length) throw new Error('帧数不符：期望 ' + sourceFrames.length + '，实际 ' + frames);
  if (delays !== sourceFrames.length * DELAY_CS) throw new Error('总时长不符');
  if (lzwBufs.length !== sourceFrames.length) throw new Error('LZW 数据块数与帧数不符');
  let diff = 0;
  lzwBufs.forEach((buf, i) => {
    const got = lzwDecode(buf, 8, sourceFrames[i].length);
    for (let p = 0; p < got.length; p++) if (got[p] !== sourceFrames[i][p]) diff++;
  });
  if (diff) throw new Error('GIF 回解与源帧不一致的像素数：' + diff);
  return { w, h, frames, seconds: delays / 100, bytes: b.length };
}

const pal = buildPalette();
const lut = buildLut(pal);
const imgs = FRAME_FILES.map((name) => {
  const file = path.join(FRAME_DIR, name);
  if (!fs.existsSync(file)) throw new Error('缺少帧源截图：' + file);
  return png.decode(fs.readFileSync(file));
});
const first = imgs[0];
const W = WIDTH, H = Math.round(WIDTH * first.height / first.width);
if (imgs.some((im) => im.width !== first.width || im.height !== first.height)) {
  throw new Error('帧源尺寸不一致，需重新连拍');
}
const frames = imgs.map((im, i) => {
  const idx = quantize(im, W, H, lut);
  console.log(`  ${FRAME_FILES[i]} → ${W}×${H}`);
  return idx;
});
writeGif(frames, W, H, pal, OUT);
const info = verifyGif(OUT, frames);
console.log(`已生成 ${path.relative(path.join(__dirname, '..'), OUT).replace(/\\/g, '/')}：` +
  `${info.w}×${info.h}，${info.frames} 帧 / ${info.seconds} s 循环，${(info.bytes / 1024 / 1024).toFixed(2)} MiB`);
