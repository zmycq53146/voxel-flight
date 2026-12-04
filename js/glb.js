/*!
 * glb.js · 极简 GLB（glTF 2.0 二进制）解析器 —— 纯逻辑，零依赖
 *
 * 只支持本项目需要的子集：POSITION / NORMAL / COLOR_0 / indices，节点 TRS。
 * 不碰 DOM、不碰 THREE，Node 与浏览器共用同一份实现：
 *   - 浏览器：把内嵌的 base64 GLB 解成 BufferGeometry（体素模型只有顶点色 + 单材质）
 *   - Node ：tools/verify_glb.js 用它做二进制取证
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VoxelGlb = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  var BYTE_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  var NORMALIZE = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

  function readComponent(view, offset, type) {
    switch (type) {
      case 5120: return view.getInt8(offset);
      case 5121: return view.getUint8(offset);
      case 5122: return view.getInt16(offset, true);
      case 5123: return view.getUint16(offset, true);
      case 5125: return view.getUint32(offset, true);
      default: return view.getFloat32(offset, true);
    }
  }

  /** 读一个 accessor，返回 Float32Array（normalized 整数已归一化到 0..1） */
  function readAccessor(json, bin, index) {
    var acc = json.accessors[index];
    if (acc.bufferView === undefined) throw new Error('accessor ' + index + ' 无 bufferView（稀疏数据不支持）');
    var bv = json.bufferViews[acc.bufferView];
    if (bv.buffer !== 0) throw new Error('只支持单 buffer 的 GLB');
    var comps = COMPONENTS[acc.type];
    var size = BYTE_SIZE[acc.componentType];
    if (!comps || !size) throw new Error('不支持的 accessor 类型：' + acc.type + '/' + acc.componentType);
    var stride = bv.byteStride || comps * size;
    var base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    var view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    var out = new Float32Array(acc.count * comps);
    var scale = acc.normalized ? 1 / NORMALIZE[acc.componentType] : 1;
    for (var i = 0; i < acc.count; i++) {
      for (var c = 0; c < comps; c++) {
        out[i * comps + c] = readComponent(view, base + i * stride + c * size, acc.componentType) * scale;
      }
    }
    return { data: out, count: acc.count, comps: comps, type: acc.type, normalized: !!acc.normalized };
  }

  /** 节点局部矩阵（列主序 16 元） */
  function nodeMatrix(node) {
    var m = node.matrix;
    if (m && m.length === 16) return m.slice();
    var t = node.translation || [0, 0, 0];
    var q = node.rotation || [0, 0, 0, 1];
    var s = node.scale || [1, 1, 1];
    var x = q[0], y = q[1], z = q[2], w = q[3];
    var x2 = x + x, y2 = y + y, z2 = z + z;
    var xx = x * x2, xy = x * y2, xz = x * z2;
    var yy = y * y2, yz = y * z2, zz = z * z2;
    var wx = w * x2, wy = w * y2, wz = w * z2;
    return [
      (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
      (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
      (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
      t[0], t[1], t[2], 1
    ];
  }

  /**
   * 解析 GLB。
   * @param {ArrayBuffer|Uint8Array} input
   * @returns {{nodes: Array}} 每个节点：
   *   { name, translation, rotation, scale, matrix,
   *     positions:Float32Array, normals:Float32Array|null, colors:Float32Array|null(线性 RGB),
   *     indices:Uint32Array, bbox:{min,max} }
   */
  function parse(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== 0x46546C67) throw new Error('不是 GLB（magic 不符）');
    if (view.getUint32(4, true) !== 2) throw new Error('只支持 glTF 2.0');
    var total = view.getUint32(8, true);
    if (total > bytes.byteLength) throw new Error('GLB 长度字段超出实际字节数');
    var offset = 12;
    var json = null;
    var bin = null;
    while (offset + 8 <= total) {
      var len = view.getUint32(offset, true);
      var type = view.getUint32(offset + 4, true);
      var start = offset + 8;
      if (type === 0x4E4F534A) {
        json = JSON.parse(new TextDecoder('utf-8').decode(bytes.subarray(start, start + len)));
      } else if (type === 0x004E4942) {
        bin = bytes.subarray(start, start + len);
      }
      offset = start + len;
    }
    if (!json || !bin) throw new Error('GLB 缺少 JSON 或 BIN 块');

    var nodes = [];
    var list = json.nodes || [];
    for (var n = 0; n < list.length; n++) {
      var node = list[n];
      if (node.mesh === undefined) continue;
      var mesh = json.meshes[node.mesh];
      var pos = [], nor = [], col = [], idx = [];
      for (var p = 0; p < mesh.primitives.length; p++) {
        var prim = mesh.primitives[p];
        var at = prim.attributes;
        if (at.POSITION === undefined) throw new Error('primitive 缺少 POSITION');
        var P = readAccessor(json, bin, at.POSITION);
        var base = pos.length / 3;
        for (var i = 0; i < P.data.length; i++) pos.push(P.data[i]);
        if (at.NORMAL !== undefined) {
          var N = readAccessor(json, bin, at.NORMAL);
          for (var j = 0; j < N.data.length; j++) nor.push(N.data[j]);
        }
        if (at.COLOR_0 !== undefined) {
          var C = readAccessor(json, bin, at.COLOR_0);
          for (var k = 0; k < C.count; k++) {
            col.push(C.data[k * C.comps], C.data[k * C.comps + 1], C.data[k * C.comps + 2]);
          }
        }
        if (prim.indices !== undefined) {
          var I = readAccessor(json, bin, prim.indices);
          for (var m = 0; m < I.count; m++) idx.push(I.data[m] + base);
        } else {
          for (var q = 0; q < P.count; q++) idx.push(base + q);
        }
      }
      var positions = new Float32Array(pos);
      var min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (var v = 0; v < positions.length; v += 3) {
        for (var a = 0; a < 3; a++) {
          var val = positions[v + a];
          if (val < min[a]) min[a] = val;
          if (val > max[a]) max[a] = val;
        }
      }
      nodes.push({
        name: node.name,
        translation: (node.translation || [0, 0, 0]).slice(),
        rotation: (node.rotation || [0, 0, 0, 1]).slice(),
        scale: (node.scale || [1, 1, 1]).slice(),
        matrix: nodeMatrix(node),
        positions: positions,
        normals: nor.length ? new Float32Array(nor) : null,
        colors: col.length ? new Float32Array(col) : null,
        indices: new Uint32Array(idx),
        bbox: { min: min, max: max }
      });
    }
    return { nodes: nodes };
  }

  /** base64 → Uint8Array（浏览器与 Node 通用，不依赖 atob/Buffer） */
  function fromBase64(b64) {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var lookup = {};
    for (var i = 0; i < chars.length; i++) lookup[chars[i]] = i;
    var clean = String(b64).replace(/[\r\n\s]/g, '');
    var pad = 0;
    if (clean.endsWith('==')) pad = 2; else if (clean.endsWith('=')) pad = 1;
    var n = (clean.length * 3) / 4 - pad;
    var out = new Uint8Array(n);
    var o = 0;
    for (var p = 0; p < clean.length; p += 4) {
      var c0 = lookup[clean[p]], c1 = lookup[clean[p + 1]];
      var c2 = clean[p + 2] === '=' ? 0 : lookup[clean[p + 2]];
      var c3 = clean[p + 3] === '=' ? 0 : lookup[clean[p + 3]];
      var triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      if (o < n) out[o++] = (triple >> 16) & 255;
      if (o < n) out[o++] = (triple >> 8) & 255;
      if (o < n) out[o++] = triple & 255;
    }
    return out;
  }

  return { parse: parse, fromBase64: fromBase64 };
});
