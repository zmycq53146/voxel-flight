/*!
 * voxelmesh.js · 球面高度场 → 体素分块网格（纯逻辑，零依赖，不碰 DOM / THREE）
 *
 * 只生成「看得见」的面：
 *   - 顶面：水面淹没的格子不出（被水面盖住）
 *   - 侧面：只在比邻居高时出，且从邻居的水面（而不是水底）开始，水下部分不出
 *   - 水面：每个有水的格子一层，外加水位差处的「瀑布」立面
 * 每个四边形带一个法线（顶面 = 径向，侧面 = 从格心指向棱中点），供 Lambert 光照与阴影使用。
 * 跨面邻格由 terrain.neighbor() 给出；公共棱上的节点方向逐字一致，所以网格无缝。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(require("./terrain.js"));
  else root.VoxelMesh = factory(root.VoxelTerrain);
})(typeof self !== "undefined" ? self : this, function (Terrain) {
  "use strict";

  var CHUNK = 16;
  var NONE = Terrain.NONE, DROP = Terrain.WATER_DROP, HSTEP = Terrain.HSTEP, N = Terrain.N;
  var SIDE_LAYERS = 3;   // 侧面前 3 层单独着色，更深的合并成一块
  var NO_SURF = 255;     // 水面四边形没有「地表类型」，材质里据此跳过地表细节

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function mix(a, b, k) { return a + (b - a) * k; }
  function jitterOf(i, j, f, seed) {
    var h = Math.imul(i | 0, 374761393) ^ Math.imul(j | 0, 668265263) ^ Math.imul(f | 0, 2147483647) ^ Math.imul(seed | 0, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return 0.93 + 0.14 * ((h >>> 0) / 4294967296);
  }

  /**
   * 遍历一个分块里的所有四边形。
   * sink(kind, p0, p1, p2, p3, normal, r, g, b)
   *   kind：0 = 地形，1 = 水面；顶点按「从外侧看逆时针」给出；每个点是 [x,y,z]；颜色 0-255
   */
  function forEachQuad(world, f, ci, cj, sink) {
    var t = world.terrain;
    var R = t.R;
    var H = t.height, W = t.water;
    var SURF = Terrain.SURFACE_RGB, SUB = Terrain.SUBSOIL_RGB, DEEP = Terrain.DEEP_RGB;
    var i0 = ci * CHUNK, j0 = cj * CHUNK;
    var i1 = Math.min(N, i0 + CHUNK), j1 = Math.min(N, j0 + CHUNK);
    var SEED = t.seed;
    // 节点方向：按需从预计算表里取（避免大量小数组分配）
    var ND = t.nodeDirs, N1 = N + 1;
    function node(i, j) {
      var o = ((f * N1 + j) * N1 + i) * 3;
      return [ND[o], ND[o + 1], ND[o + 2]];
    }
    function at(n, rad) { return [n[0] * rad, n[1] * rad, n[2] * rad]; }

    for (var j = j0; j < j1; j++) {
      for (var i = i0; i < i1; i++) {
        var idx = Terrain.cellIndex(f, i, j);
        var h = H[idx], wl = W[idx];
        var wet = wl !== NONE && h < wl;
        var jit = jitterOf(i, j, f, SEED);
        var s = t.surf[idx];
        var top = SURF[s];
        var n00 = node(i, j), n10 = node(i + 1, j), n11 = node(i + 1, j + 1), n01 = node(i, j + 1);
        var cx = n00[0] + n10[0] + n11[0] + n01[0], cy = n00[1] + n10[1] + n11[1] + n01[1], cz = n00[2] + n10[2] + n11[2] + n01[2];
        var cl = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
        var center = [cx / cl, cy / cl, cz / cl];
        var rTop = R + h;

        if (!wet) {
          sink(0, at(n00, rTop), at(n10, rTop), at(n11, rTop), at(n01, rTop), center,
            clamp(top[0] * jit, 0, 255), clamp(top[1] * jit, 0, 255), clamp(top[2] * jit, 0, 255), s);
        }

        // 四个方向的侧面：k=0 +u、1 +v、2 −u、3 −v；每条棱的两个节点
        var edges = [[n10, n11], [n01, n11], [n00, n01], [n00, n10]];
        for (var k = 0; k < 4; k++) {
          var nb = t.neighbor(f, i, j, k);
          var nIdx = Terrain.cellIndex(nb.f, nb.i, nb.j);
          var hn = H[nIdx], wn = W[nIdx];
          var bottom = hn;
          if (wn !== NONE && hn < wn) bottom = Math.max(bottom, wn - DROP);
          if (h <= bottom) continue;
          if (wet) continue;                       // 自己就在水下，侧面看不见
          var ea = edges[k][0], eb = edges[k][1];
          // 侧面法线：从格心指向棱中点（切向）
          var mx = ea[0] + eb[0], my = ea[1] + eb[1], mz = ea[2] + eb[2];
          var ml = Math.sqrt(mx * mx + my * my + mz * mz) || 1;
          var nrm = [mx / ml - center[0], my / ml - center[1], mz / ml - center[2]];
          var nl = Math.sqrt(nrm[0] * nrm[0] + nrm[1] * nrm[1] + nrm[2] * nrm[2]) || 1;
          nrm = [nrm[0] / nl, nrm[1] / nl, nrm[2] / nl];
          var shade = k === 0 ? 0.86 : k === 1 ? 0.8 : k === 2 ? 0.72 : 0.66;
          var layers = Math.ceil((h - bottom) / HSTEP);
          var yTop = h;
          for (var L = 0; L < layers; L++) {
            var yBot = L === layers - 1 ? bottom : yTop - HSTEP;
            var cr, cg, cb;
            if (L === 0) { cr = top[0] * 0.82; cg = top[1] * 0.82; cb = top[2] * 0.82; }
            else if (L === 1) { cr = SUB[s][0] * 0.9; cg = SUB[s][1] * 0.9; cb = SUB[s][2] * 0.9; }
            else {
              var fade = Math.max(0.6, 1 - 0.05 * (L - 2));
              cr = DEEP[0] * fade; cg = DEEP[1] * fade; cb = DEEP[2] * fade;
            }
            cr = clamp(cr * shade * jit, 0, 255); cg = clamp(cg * shade * jit, 0, 255); cb = clamp(cb * shade * jit, 0, 255);
            emitSide(sink, k, ea, eb, R + yBot, R + yTop, nrm, cr, cg, cb, 0, s);
            yTop = yBot;
            if (L >= SIDE_LAYERS - 1 && L < layers - 1) {
              var fy = Math.max(0.6, 1 - 0.05 * (L - 1));
              cr = clamp(DEEP[0] * fy * shade * jit, 0, 255);
              cg = clamp(DEEP[1] * fy * shade * jit, 0, 255);
              cb = clamp(DEEP[2] * fy * shade * jit, 0, 255);
              emitSide(sink, k, ea, eb, R + bottom, R + yTop, nrm, cr, cg, cb, 0, s);
              break;
            }
          }
        }

        // 水面
        if (wet) {
          var depth = wl - h;
          var kk = clamp((depth - HSTEP) / 30, 0, 1);
          var fresh = t.fresh[idx] === 1;
          var wr = fresh ? 72 : mix(96, 36, kk);
          var wg = fresh ? 160 : mix(178, 96, kk);
          var wb = fresh ? 200 : mix(224, 170, kk);
          var rw = R + wl - DROP;
          sink(1, at(n00, rw), at(n10, rw), at(n11, rw), at(n01, rw), center, wr, wg, wb, NO_SURF);
          for (var e = 0; e < 4; e++) {
            var mb = t.neighbor(f, i, j, e);
            var mIdx = Terrain.cellIndex(mb.f, mb.i, mb.j);
            var hm = H[mIdx], wm = W[mIdx];
            var wBot = hm;
            if (wm !== NONE && hm < wm) wBot = Math.max(wBot, wm - DROP);
            if (wBot >= wl - DROP) continue;
            var ea2 = edges[e][0], eb2 = edges[e][1];
            var mx2 = ea2[0] + eb2[0], my2 = ea2[1] + eb2[1], mz2 = ea2[2] + eb2[2];
            var ml2 = Math.sqrt(mx2 * mx2 + my2 * my2 + mz2 * mz2) || 1;
            var n2 = [mx2 / ml2 - center[0], my2 / ml2 - center[1], mz2 / ml2 - center[2]];
            var nl2 = Math.sqrt(n2[0] * n2[0] + n2[1] * n2[1] + n2[2] * n2[2]) || 1;
            n2 = [n2[0] / nl2, n2[1] / nl2, n2[2] / nl2];
            var ws = e === 0 ? 0.86 : e === 1 ? 0.8 : e === 2 ? 0.72 : 0.66;
            emitSide(sink, e, ea2, eb2, R + wBot, rw, n2,
              clamp(206 * ws, 0, 255), clamp(232 * ws, 0, 255), clamp(250 * ws, 0, 255), 1, NO_SURF);
          }
        }
      }
    }
  }

  /** 按 k 的绕向输出一条棱上的侧面四边形（a、b 为棱的两个节点方向）
   *  kind：0 = 地形、1 = 水面；surf：地表类型（水面立面传 NO_SURF） */
  function emitSide(sink, k, a, b, rBot, rTop, nrm, cr, cg, cb, kind, surf) {
    var A0 = [a[0] * rBot, a[1] * rBot, a[2] * rBot], A1 = [a[0] * rTop, a[1] * rTop, a[2] * rTop];
    var B0 = [b[0] * rBot, b[1] * rBot, b[2] * rBot], B1 = [b[0] * rTop, b[1] * rTop, b[2] * rTop];
    var kd = kind === undefined ? 0 : kind;
    if (k === 0) sink(kd, A0, B0, B1, A1, nrm, cr, cg, cb, surf);
    else if (k === 1) sink(kd, A0, A1, B1, B0, nrm, cr, cg, cb, surf);
    else if (k === 2) sink(kd, A0, A1, B1, B0, nrm, cr, cg, cb, surf);
    else sink(kd, A0, B0, B1, A1, nrm, cr, cg, cb, surf);
  }

  /**
   * 生成一个分块的网格数据。
   * @returns {{terrain:{positions,colors,normals,indices,quads}, water:{...}, bounds:{center:[x,y,z], radius}}}
   */
  function buildChunk(world, f, ci, cj) {
    var count = [0, 0];
    forEachQuad(world, f, ci, cj, function (kind) { count[kind]++; });

    function alloc(n) {
      var verts = n * 4;
      return {
        positions: new Float32Array(verts * 3),
        normals: new Float32Array(verts * 3),
        colors: new Uint8Array(verts * 3),
        // 格内 uv（0/255 → 归一化 0/1）与地表类型：给材质的程序化细节与格边压暗用
        uvs: new Uint8Array(verts * 2),
        surfs: new Uint8Array(verts),
        indices: verts > 65535 ? new Uint32Array(n * 6) : new Uint16Array(n * 6),
        quads: n
      };
    }
    var terrain = alloc(count[0]);
    var water = alloc(count[1]);
    var cursor = [0, 0];
    var minR = Infinity, maxR = -Infinity;
    var t = world.terrain;
    var cx = 0, cy = 0, cz = 0, cn = 0;

    forEachQuad(world, f, ci, cj, function (kind, p0, p1, p2, p3, nrm, r, g, b, surf) {
      var buf = kind === 0 ? terrain : water;
      var q = cursor[kind]++;
      var p = buf.positions, nr = buf.normals, c = buf.colors, ix = buf.indices;
      var uv = buf.uvs, sf = buf.surfs;
      var o = q * 12;
      var pts = [p0, p1, p2, p3];
      for (var v = 0; v < 4; v++) {
        p[o + v * 3] = pts[v][0]; p[o + v * 3 + 1] = pts[v][1]; p[o + v * 3 + 2] = pts[v][2];
        nr[o + v * 3] = nrm[0]; nr[o + v * 3 + 1] = nrm[1]; nr[o + v * 3 + 2] = nrm[2];
        c[o + v * 3] = r; c[o + v * 3 + 1] = g; c[o + v * 3 + 2] = b;
        // 四边形四个角：p0(0,0) p1(1,0) p2(1,1) p3(0,1)
        uv[q * 8 + v * 2] = (v === 1 || v === 2) ? 255 : 0;
        uv[q * 8 + v * 2 + 1] = (v >= 2) ? 255 : 0;
        sf[q * 4 + v] = surf === undefined ? NO_SURF : surf;
      }
      var io = q * 6, vo = q * 4;
      ix[io] = vo; ix[io + 1] = vo + 1; ix[io + 2] = vo + 2;
      ix[io + 3] = vo; ix[io + 4] = vo + 2; ix[io + 5] = vo + 3;
      if (kind === 0) {
        var rr = Math.sqrt(p0[0] * p0[0] + p0[1] * p0[1] + p0[2] * p0[2]);
        if (rr < minR) minR = rr;
        if (rr > maxR) maxR = rr;
        cx += p0[0]; cy += p0[1]; cz += p0[2]; cn++;
      }
    });

    if (cn === 0) {
      minR = t.R; maxR = t.R;
      var cc = t.cellCenter(f, ci * CHUNK, cj * CHUNK);
      cx = cc[0]; cy = cc[1]; cz = cc[2]; cn = 1;
    }
    var cl = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
    var midR = (minR + maxR) / 2;
    var center = [cx / cl * midR, cy / cl * midR, cz / cl * midR];
    // 半径：分块对角线的一半 + 高度差的一半 + 余量（格边长取模块常量，球面地形对象上没有 CELL）
    var arc = (CHUNK * Terrain.CELL * Math.SQRT2) / 2 + (maxR - minR) / 2 + 30;
    return { terrain: terrain, water: water, bounds: { center: center, radius: arc } };
  }

  /** 整颗星球的统计（验收用）：四边形总数、是否有 NaN、索引是否越界、顶面法线是否朝外 */
  function stats(world, chunks) {
    var out = { terrainQuads: 0, waterQuads: 0, nan: 0, badIndex: 0, chunks: 0, inward: 0 };
    for (var f = 0; f < Terrain.FACES; f++) {
      for (var cj = 0; cj < chunks; cj++) {
        for (var ci = 0; ci < chunks; ci++) {
          var c = buildChunk(world, f, ci, cj);
          out.chunks++;
          out.terrainQuads += c.terrain.quads;
          out.waterQuads += c.water.quads;
          [c.terrain, c.water].forEach(function (buf) {
            for (var i = 0; i < buf.positions.length; i++) {
              if (!isFinite(buf.positions[i]) || !isFinite(buf.normals[i])) out.nan++;
            }
            var verts = buf.quads * 4;
            for (var k = 0; k < buf.indices.length; k++) if (buf.indices[k] >= verts) out.badIndex++;
            // 法线必须与位置同向（朝外）
            for (var v = 0; v < verts; v++) {
              var d = buf.positions[v * 3] * buf.normals[v * 3] + buf.positions[v * 3 + 1] * buf.normals[v * 3 + 1] +
                buf.positions[v * 3 + 2] * buf.normals[v * 3 + 2];
              if (d <= 0) out.inward++;
            }
          });
        }
      }
    }
    return out;
  }

  return { CHUNK: CHUNK, NO_SURF: NO_SURF, forEachQuad: forEachQuad, buildChunk: buildChunk, stats: stats };
});
