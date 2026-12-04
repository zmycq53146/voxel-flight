/*!
 * noise.js · 确定性噪声（纯逻辑，零依赖）
 *
 * 全部基于整数哈希，不使用 Math.random：同一个 seed 在 Node 与浏览器里
 * 逐位一致，验收脚本才能对地形做数值断言。
 * 提供 2D（平面工装用）与 3D（球面地形用）两套：球面上没有天然的 2D 坐标，
 * 直接用单位方向向量的 (x,y,z) 采样。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VoxelNoise = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function mix(h) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    h = Math.imul(h, 2246822519);
    h ^= h >>> 15;
    return h >>> 0;
  }

  /** 二维整数格点哈希 → [0,1) */
  function hash2(ix, iz, seed) {
    return mix(Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(seed | 0, 1274126177)) / 4294967296;
  }

  /** 三维整数格点哈希 → [0,1) */
  function hash3(ix, iy, iz, seed) {
    return mix(Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(iz | 0, 2147483647) ^
      Math.imul(seed | 0, 1274126177)) / 4294967296;
  }

  function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }

  /** 值噪声（平滑插值），返回 [0,1) */
  function value2(x, z, seed) {
    var x0 = Math.floor(x), z0 = Math.floor(z);
    var fx = fade(x - x0), fz = fade(z - z0);
    var a = hash2(x0, z0, seed), b = hash2(x0 + 1, z0, seed);
    var c = hash2(x0, z0 + 1, seed), d = hash2(x0 + 1, z0 + 1, seed);
    return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz;
  }

  /** 三维值噪声，返回 [0,1) */
  function value3(x, y, z, seed) {
    var x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    var fx = fade(x - x0), fy = fade(y - y0), fz = fade(z - z0);
    function lerp(a, b, t) { return a + (b - a) * t; }
    var c000 = hash3(x0, y0, z0, seed), c100 = hash3(x0 + 1, y0, z0, seed);
    var c010 = hash3(x0, y0 + 1, z0, seed), c110 = hash3(x0 + 1, y0 + 1, z0, seed);
    var c001 = hash3(x0, y0, z0 + 1, seed), c101 = hash3(x0 + 1, y0, z0 + 1, seed);
    var c011 = hash3(x0, y0 + 1, z0 + 1, seed), c111 = hash3(x0 + 1, y0 + 1, z0 + 1, seed);
    return lerp(
      lerp(lerp(c000, c100, fx), lerp(c010, c110, fx), fy),
      lerp(lerp(c001, c101, fx), lerp(c011, c111, fx), fy),
      fz
    );
  }

  /** 分形布朗运动（2D），返回约 [0,1) */
  function fbm(x, z, octaves, seed) {
    var sum = 0, amp = 0.5, norm = 0, f = 1;
    for (var i = 0; i < octaves; i++) {
      sum += amp * value2(x * f, z * f, seed + i * 101);
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / norm;
  }

  /** 分形布朗运动（3D），返回约 [0,1) */
  function fbm3(x, y, z, octaves, seed) {
    var sum = 0, amp = 0.5, norm = 0, f = 1;
    for (var i = 0; i < octaves; i++) {
      sum += amp * value3(x * f, y * f, z * f, seed + i * 101);
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / norm;
  }

  /** 脊状噪声（3D，山脊），返回 [0,1]，值越大越像山脊线 */
  function ridged3(x, y, z, octaves, seed) {
    var sum = 0, amp = 0.5, norm = 0, f = 1;
    for (var i = 0; i < octaves; i++) {
      var n = 1 - Math.abs(value3(x * f, y * f, z * f, seed + i * 131) * 2 - 1);
      sum += amp * n * n;
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / norm;
  }

  /** 0..1 的平滑阶跃；edge0 > edge1 时自动反向 */
  function smoothstep(edge0, edge1, v) {
    var t = (v - edge0) / (edge1 - edge0);
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return t * t * (3 - 2 * t);
  }

  return {
    hash2: hash2, hash3: hash3,
    value2: value2, value3: value3,
    fbm: fbm, fbm3: fbm3, ridged3: ridged3,
    smoothstep: smoothstep
  };
});
