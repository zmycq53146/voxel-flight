/*!
 * terrain.js · 球体地球的地形生成（纯逻辑，零依赖，不碰 DOM）
 *
 * 立方球（cube-sphere）体素高度场：
 *   - 6 个面 × 192 × 192 格，海平面半径 R = 1500 m，每格弧长约 12.3 m
 *   - 高度按 5 m 量化成体素台阶（相对海平面），海床最低 −45 m、山峰最高约 460 m
 *   - 节点方向用 tan 映射（等面积化），相邻面在公共棱上的节点方向逐字一致 → 网格无缝
 * 地貌 = 「区域布局（经纬度）+ 三维噪声细节」：三块大陆、四条山脉、沙漠、森林、
 * 湖泊与两条河流、极地冰盖。全部确定性（种子固定），Node 与浏览器结果一致。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(require("./noise.js"));
  else root.VoxelTerrain = factory(root.VoxelNoise);
})(typeof self !== "undefined" ? self : this, function (noise) {
  "use strict";

  var R = 1500;                 // 海平面半径（米）
  var N = 192;                  // 每个面的格数
  var CELL = (Math.PI / 2 * R) / N;   // 每格弧长（米，约 12.3）
  var FACES = 6;
  var HSTEP = 5;                // 高度量化步长（米）
  var SEA = 0;                  // 海平面水位（相对 R 的高度）
  var WATER_DROP = 1;           // 水面比水位低 1 m，避免与同高度陆地顶面共面
  var NONE = -32768;            // 该格无水
  var MIN_H = -45, MAX_H = 460;
  var DEG = Math.PI / 180;

  var BIOME = { SEA: 0, BEACH: 1, PLAINS: 2, FOREST: 3, DESERT: 4, MOUNTAIN: 5, SNOW: 6, FRESH: 7, TUNDRA: 8 };
  var BIOME_NAMES = ["海洋", "海岸", "平原", "森林", "沙漠", "山脉", "雪峰", "河湖", "苔原"];
  var SURF = {
    GRASS: 0, GRASS_DARK: 1, ALPINE: 2, SAND: 3, SAND_DARK: 4, BEACH: 5,
    ROCK: 6, ROCK_DARK: 7, SNOW: 8, SEABED: 9, RIVERBED: 10, TUNDRA: 11, PLATEAU: 12
  };

  /* 顶面基色（sRGB 0-255）与侧面第二层（土 / 岩）颜色 */
  var SURFACE_RGB = [
    [124, 190, 88],    // GRASS
    [86, 150, 74],     // GRASS_DARK
    [140, 165, 110],   // ALPINE
    [226, 196, 128],   // SAND
    [208, 168, 104],   // SAND_DARK
    [238, 224, 170],   // BEACH
    [138, 142, 150],   // ROCK
    [110, 114, 122],   // ROCK_DARK
    [244, 248, 252],   // SNOW
    [196, 186, 140],   // SEABED
    [150, 160, 130],   // RIVERBED
    [168, 176, 150],   // TUNDRA
    [152, 186, 104]    // PLATEAU
  ];
  var SUBSOIL_RGB = [
    [134, 96, 67], [118, 86, 60], [120, 118, 112], [200, 168, 110], [186, 152, 98],
    [214, 196, 146], [118, 120, 128], [100, 102, 110], [206, 214, 226], [170, 160, 120],
    [132, 140, 116], [128, 122, 104], [126, 100, 70]
  ];
  var DEEP_RGB = [104, 102, 108];

  /* 六个面：a 为外法线，u / v 为面内切向，满足 u × v = a（保证绕向一致） */
  var FACE_AXES = [
    { a: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
    { a: [-1, 0, 0], u: [0, 1, 0], v: [0, 0, -1] },
    { a: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
    { a: [0, -1, 0], u: [0, 0, 1], v: [-1, 0, 0] },
    { a: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    { a: [0, 0, -1], u: [-1, 0, 0], v: [0, 1, 0] }
  ];

  /** 经纬度 → 单位方向（北极 = +y，经度 0 = +x，经度增大 = 向东）
   *  东向取 −z：这样 (east, up, north) 构成右手系，与 world.js 的 frameAt 一致 */
  function ll(lat, lon) {
    var la = lat * DEG, lo = lon * DEG;
    return [Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo)];
  }

  var LAYOUT = {
    continents: [
      { name: "home", lat: 10, lon: 0, radius: 72 },
      { name: "far", lat: 25, lon: 175, radius: 56 },
      { name: "south", lat: -55, lon: -60, radius: 42 },
      { name: "north", lat: 86, lon: 0, radius: 24 },
      { name: "southpole", lat: -86, lon: 0, radius: 22 }
    ],
    mountains: [
      { lat: 38, lon: -35, radius: 24, height: 400 },
      { lat: -22, lon: 45, radius: 20, height: 330 },
      { lat: 30, lon: 165, radius: 22, height: 380 },
      { lat: -50, lon: -70, radius: 18, height: 300 }
    ],
    deserts: [{ lat: -5, lon: -40, radius: 28 }, { lat: -10, lon: 150, radius: 18 }],
    forests: [
      { lat: 15, lon: 40, radius: 34 },
      { lat: 15, lon: 150, radius: 30 },
      { lat: 45, lon: -5, radius: 20 }
    ],
    lake: { lat: -6, lon: 22, radiusDeg: 4.2, level: 10 },
    lake2: { lat: 35, lon: 60, radiusDeg: 3.0, level: 15 },
    rivers: [
      {
        name: "main", halfWidth: 18,
        points: [
          { lat: 34, lon: -22, level: 45 }, { lat: 28, lon: -8, level: 35 },
          { lat: 20, lon: 10, level: 25 }, { lat: -6, lon: 22, level: 10 },
          { lat: -18, lon: 32, level: 10 }, { lat: -30, lon: 40, level: 5 },
          { lat: -44, lon: 47, level: 0 }, { lat: -58, lon: 58, level: 0 }
        ]
      },
      {
        name: "east", halfWidth: 14,
        points: [
          { lat: 30, lon: 150, level: 30 }, { lat: 22, lon: 160, level: 25 },
          { lat: 12, lon: 172, level: 15 }, { lat: 2, lon: 178, level: 5 },
          { lat: -12, lon: 182, level: 0 }, { lat: -26, lon: 186, level: 0 }
        ]
      }
    ]
  };

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function quantize(h) { return clamp(Math.round(h / HSTEP) * HSTEP, MIN_H, MAX_H); }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) {
    var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }
  /** 两个单位方向的夹角（弧度） */
  function angle(a, b) { return Math.acos(clamp(dot(a, b), -1, 1)); }

  /* ---------- 立方球映射 ---------- */
  var QUARTER = Math.PI / 4;

  /** 面 f 上第 (i,j) 个节点的方向（i、j ∈ [0, N]） */
  function nodeDir(f, i, j) {
    var F = FACE_AXES[f];
    var pu = Math.tan((-1 + 2 * i / N) * QUARTER);
    var pv = Math.tan((-1 + 2 * j / N) * QUARTER);
    return norm([
      F.a[0] + pu * F.u[0] + pv * F.v[0],
      F.a[1] + pu * F.u[1] + pv * F.v[1],
      F.a[2] + pu * F.u[2] + pv * F.v[2]
    ]);
  }

  /** 方向 → 所在的面与格（f, i, j） */
  function dirToCell(d) {
    var ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
    var f;
    if (ax >= ay && ax >= az) f = d[0] >= 0 ? 0 : 1;
    else if (ay >= az) f = d[1] >= 0 ? 2 : 3;
    else f = d[2] >= 0 ? 4 : 5;
    var F = FACE_AXES[f];
    var s = dot(d, F.a) || 1e-9;
    var px = d[0] / s, py = d[1] / s, pz = d[2] / s;
    var pu = px * F.u[0] + py * F.u[1] + pz * F.u[2];
    var pv = px * F.v[0] + py * F.v[1] + pz * F.v[2];
    var u = Math.atan(pu) / QUARTER, v = Math.atan(pv) / QUARTER;
    return {
      f: f,
      i: clamp(Math.floor((u + 1) / 2 * N), 0, N - 1),
      j: clamp(Math.floor((v + 1) / 2 * N), 0, N - 1)
    };
  }

  function cellIndex(f, i, j) { return (f * N + j) * N + i; }

  /* ---------- 区域掩码 ---------- */
  /** 预计算区域中心与外接余弦（快速剔除用） */
  function prepRegions(list) {
    return list.map(function (r) {
      return { c: ll(r.lat, r.lon), radius: r.radius, cosOuter: Math.cos(Math.min(179, r.radius + 12) * DEG), h: r.height || 0 };
    });
  }
  /** warp：本格共享的一条低频扰动（度），避免每个区域各算一遍噪声 */
  function regionMask(d, regions, warp) {
    var best = 0;
    for (var k = 0; k < regions.length; k++) {
      var dp = dot(d, regions[k].c);
      if (dp < regions[k].cosOuter) continue;
      var th = Math.acos(clamp(dp, -1, 1)) / DEG + warp * (0.6 + 0.4 * ((k * 37) % 5) / 4);
      var m = noise.smoothstep(regions[k].radius, regions[k].radius * 0.62, th);
      if (m > best) best = m;
    }
    return best;
  }

  /* ---------- 水系 ---------- */
  function toPolyline(points) {
    var pts = points.map(function (p) { return { d: ll(p.lat, p.lon), level: p.level }; });
    var cum = [0];
    for (var k = 0; k + 1 < pts.length; k++) cum.push(cum[k] + angle(pts[k].d, pts[k + 1].d) * R);
    return { pts: pts, cum: cum };
  }

  /** 点到折线的最近距离（米）与弧长、水位 */
  function nearestOnPolyline(d, line) {
    var best = { dist: Infinity, s: 0, level: 0 };
    var pts = line.pts;
    for (var k = 0; k + 1 < pts.length; k++) {
      var a = pts[k].d, b = pts[k + 1].d;
      // 在弦上做线性投影，再归一化回球面
      var vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
      var len2 = vx * vx + vy * vy + vz * vz;
      var t = len2 > 0 ? ((d[0] - a[0]) * vx + (d[1] - a[1]) * vy + (d[2] - a[2]) * vz) / len2 : 0;
      t = clamp(t, 0, 1);
      var c = norm([a[0] + vx * t, a[1] + vy * t, a[2] + vz * t]);
      var dd = angle(d, c) * R;
      if (dd < best.dist) {
        best.dist = dd;
        best.s = line.cum[k] + (line.cum[k + 1] - line.cum[k]) * t;
        best.level = pts[k].level + (pts[k + 1].level - pts[k].level) * t;
      }
    }
    return best;
  }

  function carveLake(height, water, fresh, lake, seed, cellDirs) {
    var c = ll(lake.lat, lake.lon);
    var rad = lake.radiusDeg * DEG;
    var reach = rad + 30 / R;
    var cosReach = Math.cos(reach);
    for (var idx = 0; idx < height.length; idx++) {
      var o = idx * 3;
      var dx = cellDirs[o], dy = cellDirs[o + 1], dz = cellDirs[o + 2];
      if (dx * c[0] + dy * c[1] + dz * c[2] < cosReach) continue;
      var d = [dx, dy, dz];
      var ang = angle(d, c);
      var Rn = rad * (0.82 + 0.36 * noise.fbm3(dx * 40, dy * 40, dz * 40, 2, seed + 71));
      if (ang <= Rn) {
        var deep = Math.min(3, Math.floor((Rn - ang) * R / 70));
        height[idx] = lake.level - HSTEP * (1 + deep);
        water[idx] = lake.level;
        fresh[idx] = 1;
      } else if (ang <= Rn + 30 / R) {
        // 湖岸压到与水位齐平（比水面高 1 m），形成平缓沙滩
        if (height[idx] < lake.level) height[idx] = lake.level;
      }
    }
  }

  function carveRiver(height, water, fresh, line, halfWidth, cellDirs) {
    var bank = 80, reach = halfWidth + bank;
    // 每段一个包围球（余弦阈值）做快速剔除，只有落进包围球的格子才做精确最近点计算
    var caps = [];
    for (var k = 0; k + 1 < line.pts.length; k++) {
      var a = line.pts[k].d, b = line.pts[k + 1].d;
      var mid = norm([a[0] + b[0], a[1] + b[1], a[2] + b[2]]);
      caps.push({ mid: mid, cos: Math.cos(angle(a, b) / 2 + reach / R + 0.01) });
    }
    for (var idx = 0; idx < height.length; idx++) {
      var o = idx * 3;
      var dx = cellDirs[o], dy = cellDirs[o + 1], dz = cellDirs[o + 2];
      var hit = false;
      for (var s = 0; s < caps.length; s++) {
        if (dx * caps[s].mid[0] + dy * caps[s].mid[1] + dz * caps[s].mid[2] >= caps[s].cos) { hit = true; break; }
      }
      if (!hit) continue;
      var near = nearestOnPolyline([dx, dy, dz], line);
      if (near.dist > reach) continue;
      var level = Math.round(near.level / HSTEP) * HSTEP;
      if (near.dist <= halfWidth) {
        height[idx] = level - HSTEP;
        water[idx] = level;
        fresh[idx] = 1;
      } else if (fresh[idx] === 1) {
        continue;   // 已经是湖面的格子不改造（否则河岸规则会把湖床抬平）
      } else {
        // 河谷：把两岸压到「水位 + 每 20 m 抬一级」，并保证不低于水位
        var cap = level + HSTEP * Math.ceil((near.dist - halfWidth) / 20);
        var h = height[idx];
        if (h < level) h = level;
        if (h > cap) h = cap;
        height[idx] = h;
      }
    }
  }

  /* ---------- 生成 ---------- */
  var _cellDirs = null;   // 生成期临时引用
  function cellDirsOf(idx) {
    var o = idx * 3;
    return [_cellDirs[o], _cellDirs[o + 1], _cellDirs[o + 2]];
  }

  function generate(opts) {
    opts = opts || {};
    var seed = opts.seed === undefined ? 20251204 : opts.seed;
    var per = N * N, total = FACES * per;

    // 预计算节点方向与格心方向
    var nodeDirs = new Float32Array(FACES * (N + 1) * (N + 1) * 3);
    for (var f = 0; f < FACES; f++) {
      for (var j = 0; j <= N; j++) {
        for (var i = 0; i <= N; i++) {
          var nd = nodeDir(f, i, j);
          var o = ((f * (N + 1) + j) * (N + 1) + i) * 3;
          nodeDirs[o] = nd[0]; nodeDirs[o + 1] = nd[1]; nodeDirs[o + 2] = nd[2];
        }
      }
    }
    var cellDirs = new Float32Array(total * 3);
    for (f = 0; f < FACES; f++) {
      for (j = 0; j < N; j++) {
        for (i = 0; i < N; i++) {
          var a = nodeDir(f, i, j), b = nodeDir(f, i + 1, j), c = nodeDir(f, i + 1, j + 1), e = nodeDir(f, i, j + 1);
          var m = norm([a[0] + b[0] + c[0] + e[0], a[1] + b[1] + c[1] + e[1], a[2] + b[2] + c[2] + e[2]]);
          var co = cellIndex(f, i, j) * 3;
          cellDirs[co] = m[0]; cellDirs[co + 1] = m[1]; cellDirs[co + 2] = m[2];
        }
      }
    }
    _cellDirs = cellDirs;

    var height = new Int16Array(total);
    var water = new Int16Array(total);
    var fresh = new Uint8Array(total);
    var biome = new Uint8Array(total);
    var surf = new Uint8Array(total);
    var landArr = new Float32Array(total);
    var mArr = new Float32Array(total);
    var dArr = new Float32Array(total);
    var fArr = new Float32Array(total);
    var plateauArr = new Float32Array(total);
    for (var t = 0; t < total; t++) water[t] = NONE;

    var idx, d, x, y, z;
    var regCont = prepRegions(LAYOUT.continents), regMtn = prepRegions(LAYOUT.mountains);
    var regDes = prepRegions(LAYOUT.deserts), regFor = prepRegions(LAYOUT.forests);
    for (idx = 0; idx < total; idx++) {
      d = cellDirsOf(idx);
      x = d[0]; y = d[1]; z = d[2];
      // 每格只算一条低频扰动，四个区域掩码共用（区域中心已预计算，快速剔除）
      var warp = (noise.fbm3(x * 4.5, y * 4.5, z * 4.5, 3, seed + 11) - 0.5) * 2;
      var land = regionMask(d, regCont, warp * 9);
      var m = regionMask(d, regMtn, warp * 7) * land;
      var de = regionMask(d, regDes, warp * 6) * land;
      var fo = regionMask(d, regFor, warp * 8) * land;
      var rid = noise.ridged3(x * 9, y * 9, z * 9, 4, seed + 41);
      var plains = 16 + 12 * noise.fbm3(x * 7, y * 7, z * 7, 3, seed + 31);
      var relief = 34 * Math.pow(noise.fbm3(x * 13, y * 13, z * 13, 3, seed + 53), 1.6) * (0.35 + 0.65 * Math.max(fo, m));
      var mountain = m * (50 + 390 * Math.pow(rid, 1.3));
      var dune = Math.pow(Math.abs(Math.sin(x * 26 + 2.2 * noise.fbm3(x * 5, y * 5, z * 5, 2, seed + 61))), 1.5);
      var dunes = de * (6 + 22 * dune * (0.6 + 0.4 * noise.fbm3(x * 11, y * 11, z * 11, 2, seed + 67)));
      // 台地：低频噪声过阈值处整体抬升 35 m，形成「平原 / 台地」的明显高差
      var plat = noise.smoothstep(0.56, 0.62, noise.fbm3(x * 3.1, y * 3.1, z * 3.1, 3, seed + 79)) * land * (1 - de);
      var inland = plains + relief + mountain + dunes + 35 * plat;
      height[idx] = quantize(-45 + land * (inland + 45));
      landArr[idx] = land; mArr[idx] = m; dArr[idx] = de; fArr[idx] = fo; plateauArr[idx] = plat;
    }

    for (idx = 0; idx < total; idx++) if (height[idx] < SEA) water[idx] = SEA;

    carveLake(height, water, fresh, LAYOUT.lake, seed, cellDirs);
    carveLake(height, water, fresh, LAYOUT.lake2, seed, cellDirs);
    for (var r = 0; r < LAYOUT.rivers.length; r++) {
      carveRiver(height, water, fresh, toPolyline(LAYOUT.rivers[r].points), LAYOUT.rivers[r].halfWidth, cellDirs);
    }

    // 地貌与地表类型
    for (idx = 0; idx < total; idx++) {
      d = cellDirsOf(idx);
      var h = height[idx], wl = water[idx];
      if (wl !== NONE && h < wl) {
        biome[idx] = fresh[idx] ? BIOME.FRESH : BIOME.SEA;
        surf[idx] = fresh[idx] ? SURF.RIVERBED : SURF.SEABED;
        continue;
      }
      var lat = Math.abs(Math.asin(clamp(d[1], -1, 1))) / DEG;
      var nearFresh = false;
      if (wl === NONE && h <= 20) {
        var cell = dirToCell(d);
        for (var dj = -1; dj <= 1 && !nearFresh; dj++) {
          for (var di = -1; di <= 1; di++) {
            var ii = cell.i + di, jj = cell.j + dj;
            if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
            var nIdx = cellIndex(cell.f, ii, jj);
            if (fresh[nIdx] && water[nIdx] !== NONE && height[nIdx] < water[nIdx] && h <= water[nIdx] + HSTEP) {
              nearFresh = true;
              break;
            }
          }
        }
      }
      if (nearFresh) { biome[idx] = BIOME.BEACH; surf[idx] = SURF.BEACH; continue; }
      if (h <= HSTEP && landArr[idx] < 0.86) { biome[idx] = BIOME.BEACH; surf[idx] = SURF.BEACH; continue; }
      if (h >= 280 || lat > 70) { biome[idx] = BIOME.SNOW; surf[idx] = SURF.SNOW; continue; }
      if (mArr[idx] > 0.35 && h >= 120) {
        biome[idx] = BIOME.MOUNTAIN;
        surf[idx] = h >= 200 ? SURF.ROCK_DARK : SURF.ROCK;
        continue;
      }
      if (dArr[idx] > 0.5) {
        biome[idx] = BIOME.DESERT;
        surf[idx] = noise.fbm3(d[0] * 60, d[1] * 60, d[2] * 60, 2, seed + 83) > 0.5 ? SURF.SAND : SURF.SAND_DARK;
        continue;
      }
      if (lat > 58) { biome[idx] = BIOME.TUNDRA; surf[idx] = SURF.TUNDRA; continue; }
      // 山麓（山体边缘、海拔不高）长针叶林
      if (fArr[idx] > 0.45 || (mArr[idx] > 0.15 && h < 150)) {
        biome[idx] = BIOME.FOREST; surf[idx] = SURF.GRASS_DARK; continue;
      }
      if (mArr[idx] > 0.2 && h >= 70) { biome[idx] = BIOME.MOUNTAIN; surf[idx] = SURF.ALPINE; continue; }
      biome[idx] = BIOME.PLAINS;
      surf[idx] = plateauArr[idx] > 0.5 ? SURF.PLATEAU : SURF.GRASS;
    }

    function dirOf(px, py, pz) {
      var l = Math.sqrt(px * px + py * py + pz * pz) || 1;
      return [px / l, py / l, pz / l];
    }
    function idxOf(px, py, pz) {
      var c = dirToCell(dirOf(px, py, pz));
      return cellIndex(c.f, c.i, c.j);
    }
    /** 邻格（k：0=+u 1=+v 2=−u 3=−v）；跨面时用「越过棱的方向」反查 */
    function neighbor(f, i, j, k) {
      var ni = i + (k === 0 ? 1 : k === 2 ? -1 : 0);
      var nj = j + (k === 1 ? 1 : k === 3 ? -1 : 0);
      if (ni >= 0 && ni < N && nj >= 0 && nj < N) return { f: f, i: ni, j: nj };
      var p0, p1;
      if (k === 0 || k === 2) {
        var ei = k === 0 ? N : 0;
        p0 = nodeDir(f, ei, j); p1 = nodeDir(f, ei, j + 1);
      } else {
        var ej = k === 1 ? N : 0;
        p0 = nodeDir(f, i, ej); p1 = nodeDir(f, i + 1, ej);
      }
      var mid = norm([p0[0] + p1[0], p0[1] + p1[1], p0[2] + p1[2]]);
      var c = cellCenter(f, i, j);
      var out = norm([mid[0] * 2 - c[0], mid[1] * 2 - c[1], mid[2] * 2 - c[2]]);
      return dirToCell(out);
    }
    function nodeAt(f, i, j) {
      var o = ((f * (N + 1) + j) * (N + 1) + i) * 3;
      return [nodeDirs[o], nodeDirs[o + 1], nodeDirs[o + 2]];
    }
    function cellCenter(f, i, j) {
      var o = cellIndex(f, i, j) * 3;
      return [cellDirs[o], cellDirs[o + 1], cellDirs[o + 2]];
    }

    var world = {
      R: R, N: N, FACES: FACES, CELL: CELL, HSTEP: HSTEP, SEA: SEA, WATER_DROP: WATER_DROP, NONE: NONE,
      seed: seed,
      height: height, water: water, fresh: fresh, biome: biome, surf: surf,
      land: landArr, mountainMask: mArr, desertMask: dArr, forestMask: fArr,
      nodeDirs: nodeDirs, cellDirs: cellDirs,
      nodeDir: nodeDir, nodeAt: nodeAt, cellCenter: cellCenter,
      dirToCell: dirToCell, cellIndex: cellIndex, neighbor: neighbor,
      /** 位置 → 格索引 */
      cellOfPos: function (px, py, pz) { return idxOf(px, py, pz); },
      /** 方向 → 地形高度（相对海平面，米） */
      heightAtDir: function (dd) {
        var c = dirToCell(dd);
        return height[cellIndex(c.f, c.i, c.j)];
      },
      heightAtPos: function (px, py, pz) { return height[idxOf(px, py, pz)]; },
      waterLevelAtPos: function (px, py, pz) { var w = water[idxOf(px, py, pz)]; return w === NONE ? null : w; },
      isWaterPos: function (px, py, pz) { var c = idxOf(px, py, pz); return water[c] !== NONE && height[c] < water[c]; },
      biomeAtPos: function (px, py, pz) { return biome[idxOf(px, py, pz)]; },
      surfaceAtPos: function (px, py, pz) { return surf[idxOf(px, py, pz)]; },
      /** 方向 → 该处水面高度（相对海平面，米）；无水返回 -Infinity */
      waterSurfaceAtDir: function (dd) {
        var c = dirToCell(dd);
        var idx2 = cellIndex(c.f, c.i, c.j);
        if (water[idx2] === NONE || height[idx2] >= water[idx2]) return -Infinity;
        return water[idx2] - WATER_DROP;
      },
      /** 以方向 dd 为中心、角半径 rad（弧度）内的最高地形（自动驾驶避障用） */
      maxHeightNearDir: function (dd, rad) {
        var best = -Infinity;
        var steps = 3;
        var up = Math.abs(dd[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        var t1 = norm([
          up[1] * dd[2] - up[2] * dd[1], up[2] * dd[0] - up[0] * dd[2], up[0] * dd[1] - up[1] * dd[0]
        ]);
        var t2 = [
          dd[1] * t1[2] - dd[2] * t1[1], dd[2] * t1[0] - dd[0] * t1[2], dd[0] * t1[1] - dd[1] * t1[0]
        ];
        for (var a = 0; a < 8; a++) {
          var ang = a * Math.PI / 4;
          for (var s = 1; s <= steps; s++) {
            var rr = rad * s / steps;
            var cx = Math.cos(ang) * Math.sin(rr), cy = Math.sin(ang) * Math.sin(rr), cz = Math.cos(rr);
            var q = norm([
              dd[0] * cz + t1[0] * cx + t2[0] * cy,
              dd[1] * cz + t1[1] * cx + t2[1] * cy,
              dd[2] * cz + t1[2] * cx + t2[2] * cy
            ]);
            var hh = height[cellIndex(dirToCell(q).f, dirToCell(q).i, dirToCell(q).j)];
            if (hh > best) best = hh;
          }
        }
        var center = height[cellIndex(dirToCell(dd).f, dirToCell(dd).i, dirToCell(dd).j)];
        return Math.max(best, center);
      },
      stats: function () {
        var out = { biome: {}, surf: {}, minH: Infinity, maxH: -Infinity, water: 0, fresh: 0, sea: 0, cells: total };
        for (var k = 0; k < BIOME_NAMES.length; k++) out.biome[BIOME_NAMES[k]] = 0;
        for (var s = 0; s < SURFACE_RGB.length; s++) out.surf[s] = 0;
        for (var c = 0; c < total; c++) {
          out.biome[BIOME_NAMES[biome[c]]]++;
          out.surf[surf[c]]++;
          if (height[c] < out.minH) out.minH = height[c];
          if (height[c] > out.maxH) out.maxH = height[c];
          if (water[c] !== NONE && height[c] < water[c]) {
            out.water++;
            if (fresh[c]) out.fresh++; else out.sea++;
          }
        }
        return out;
      }
    };
    return world;
  }

  return {
    R: R, N: N, FACES: FACES, CELL: CELL, HSTEP: HSTEP, SEA: SEA, WATER_DROP: WATER_DROP, NONE: NONE,
    MIN_H: MIN_H, MAX_H: MAX_H, DEG: DEG,
    BIOME: BIOME, BIOME_NAMES: BIOME_NAMES, SURF: SURF,
    SURFACE_RGB: SURFACE_RGB, SUBSOIL_RGB: SUBSOIL_RGB, DEEP_RGB: DEEP_RGB,
    FACE_AXES: FACE_AXES, LAYOUT: LAYOUT,
    ll: ll, angle: angle, dot: dot, norm: norm,
    nodeDir: nodeDir, dirToCell: dirToCell, cellIndex: cellIndex,
    generate: generate
  };
});
