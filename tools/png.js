/**
 * 极小 PNG 解码器（零依赖，仅用 Node 内置 zlib）。
 * 支持：8 bit、非隔行、colorType 0/2/4/6（灰度 / RGB / 灰+α / RGBA）。
 * 用途：把无头截图变成可断言的像素数据（当前模型读不了图，必须机械化"看图"）。
 */
'use strict';

const zlib = require('zlib');

function decode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  let off = 8;
  let w = 0, h = 0, bd = 0, ct = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bd = data[8]; ct = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bd !== 8) throw new Error('仅支持 8 bit，实际 ' + bd);
  if (interlace !== 0) throw new Error('不支持隔行扫描');
  const chMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const ch = chMap[ct];
  if (!ch) throw new Error('不支持的 colorType ' + ct);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    const base = y * stride;
    const prev = y > 0 ? (y - 1) * stride : -1;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[base + x - ch] : 0;
      const b = prev >= 0 ? out[prev + x] : 0;
      const c = (prev >= 0 && x >= ch) ? out[prev + x - ch] : 0;
      let v = line[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      out[base + x] = v & 0xff;
    }
  }
  return { width: w, height: h, channels: ch, data: out };
}

function lum(png, x, y) {
  const i = (y * png.width + x) * png.channels;
  const d = png.data;
  const r = d[i], g = png.channels >= 3 ? d[i + 1] : d[i], b = png.channels >= 3 ? d[i + 2] : d[i];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** 区域统计：平均亮度、亮像素占比、蓝色偏置像素占比（用于识别强调色） */
function regionStats(png, x0, y0, x1, y1) {
  x0 = Math.max(0, x0 | 0); y0 = Math.max(0, y0 | 0);
  x1 = Math.min(png.width, x1 | 0); y1 = Math.min(png.height, y1 | 0);
  let n = 0, sum = 0, bright = 0, accent = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * png.width + x) * png.channels;
      const d = png.data;
      const r = d[i], g = png.channels >= 3 ? d[i + 1] : d[i], b = png.channels >= 3 ? d[i + 2] : d[i];
      const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      n++; sum += L;
      if (L > 140) bright++;
      if (b > 120 && b > r + 30 && g > r) accent++;
    }
  }
  return {
    pixels: n,
    mean: n ? sum / n : 0,
    brightRatio: n ? bright / n : 0,
    accentRatio: n ? accent / n : 0
  };
}

/** 降采样成 ASCII 图：' '=暗 → '@'=最亮，'C'=强调色（偏蓝且亮） */
function ascii(png, cols, rows) {
  const cw = png.width / cols, chh = png.height / rows;
  const ramp = ' .:-=+*#%@';
  const lines = [];
  for (let ry = 0; ry < rows; ry++) {
    let s = '';
    for (let rx = 0; rx < cols; rx++) {
      const x0 = Math.floor(rx * cw), x1 = Math.max(x0 + 1, Math.floor((rx + 1) * cw));
      const y0 = Math.floor(ry * chh), y1 = Math.max(y0 + 1, Math.floor((ry + 1) * chh));
      let n = 0, sum = 0, acc = 0;
      for (let y = y0; y < y1 && y < png.height; y++) {
        for (let x = x0; x < x1 && x < png.width; x++) {
          const i = (y * png.width + x) * png.channels;
          const d = png.data;
          const r = d[i], g = png.channels >= 3 ? d[i + 1] : d[i], b = png.channels >= 3 ? d[i + 2] : d[i];
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (b > 120 && b > r + 30) acc++;
          n++;
        }
      }
      const L = sum / n;
      if (acc / n > 0.18 && L > 60) s += 'C';
      else s += ramp[Math.min(ramp.length - 1, Math.floor((L / 255) * ramp.length))];
    }
    lines.push(s);
  }
  return lines.join('\n');
}

module.exports = { decode, lum, regionStats, ascii };
