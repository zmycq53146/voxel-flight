/*!
 * world.js · 球面世界装配（纯逻辑，零依赖，不碰 DOM）
 *
 * 在 terrain.js 生成的球面高度场上：
 *   1. 把机场与各聚落的地坪压平（否则体素建筑会悬空或被埋）
 *   2. 摆放 Blender 模型：机场城、农场、湖畔村落、山间小镇、沙漠驿站、港口、
 *      远洲城镇、南洲据点、极地科考站 —— 共九个建筑群落
 *   3. 按地貌撒树、石头、仙人掌（确定性哈希）
 *   4. 生成「有向包围盒」碰撞体（建筑 + 植被）与空中靶标
 * 模型尺寸一律来自调用方传入的包围盒（由 GLB 实测），这里不写死任何模型尺寸。
 *
 * 球面上的局部坐标：up = 径向；fwd / side 为切平面内的一对正交方向；
 * 摆放的模型以 (up, fwd, side) 为基，side = up × fwd。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./terrain.js"), require("./noise.js"));
  } else {
    root.VoxelWorld = factory(root.VoxelTerrain, root.VoxelNoise);
  }
})(typeof self !== "undefined" ? self : this, function (Terrain, noise) {
  "use strict";

  var R = Terrain.R, N = Terrain.N, HSTEP = Terrain.HSTEP, DEG = Terrain.DEG;
  var CHUNK = 32;                       // 植被与碰撞体的分块格数（渲染分块在 voxelmesh.js 里是 16）
  var CHUNKS = N / CHUNK;               // 每边分块数
  var POLE = [0, 1, 0];                 // 「北极」轴：罗盘航向以它为基准

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) {
    var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }
  /** 切向量 t 在 up 处重新投影到切平面并归一化 */
  function tangent(t, up) {
    var k = dot(t, up);
    return norm([t[0] - up[0] * k, t[1] - up[1] * k, t[2] - up[2] * k]);
  }
  /** 位置处的局部地理坐标架：up 径向、north 指向北极、east = north × up */
  function frameAt(px, py, pz) {
    var up = norm([px, py, pz]);
    var north = Math.abs(up[1]) > 0.999 ? tangent([1, 0, 0], up) : tangent(POLE, up);
    return { up: up, north: north, east: cross(north, up) };
  }

  /* 机场：位于经纬度 (0,0)，跑道沿正东；along = 沿跑道，across = 跑道北侧 */
  var AIRPORT = {
    lat: 0, lon: 0,
    heading: 90,
    elevation: 30,                      // 地坪高度（相对海平面，米）
    slab: 2,                            // 跑道 / 停机坪模型厚度
    halfLength: 400, halfWidth: 20,
    runway: { a0: -400, a1: 400, c0: -20, c1: 20 },
    apron: { a0: -240, a1: 0, c0: 20, c1: 100 },
    flat: { a0: -470, a1: 470, c0: -70, c1: 300 },
    start: { along: -340, across: 0 }
  };

  /* 九个建筑群落（lat / lon 为大致位置，搜索半径 searchDeg，场地半径 r 米） */
  var SITES = [
    { name: "机场城", lat: 0, lon: 0, r: 0, kind: "airport" },
    { name: "风车农场", lat: 9, lon: 16, r: 85, searchDeg: 6, kind: "farm" },
    { name: "湖畔村落", lat: -2, lon: 27, r: 70, searchDeg: 5, kind: "village" },
    { name: "山间小镇", lat: 30, lon: -18, r: 60, searchDeg: 8, kind: "mountain" },
    { name: "沙漠驿站", lat: -5, lon: -40, r: 95, searchDeg: 7, kind: "desert" },
    { name: "海岸港口", lat: -24, lon: 30, r: 70, searchDeg: 12, kind: "harbor", wantBeach: true },
    { name: "远洲城镇", lat: 20, lon: 168, r: 70, searchDeg: 8, kind: "town" },
    { name: "南洲据点", lat: -52, lon: -62, r: 55, searchDeg: 8, kind: "outpost" },
    { name: "极地科考站", lat: 84, lon: 12, r: 55, searchDeg: 8, kind: "polar" }
  ];

  var REGION_NAMES = ["森林", "山脉", "河湖", "平原", "沙漠", "海岸"];

  function inRectLocal(r, along, across) {
    return along >= r.a0 && along < r.a1 && across >= r.c0 && across < r.c1;
  }

  /** 遍历中心方向 c、角半径 rad（弧度）内的所有格，回调 (idx, dir) */
  function forCellsNear(t, c, rad, fn) {
    var cosR = Math.cos(Math.min(Math.PI, rad + 0.02));
    var cd = t.cellDirs;
    for (var idx = 0; idx < cd.length / 3; idx++) {
      var o = idx * 3;
      if (cd[o] * c[0] + cd[o + 1] * c[1] + cd[o + 2] * c[2] < cosR) continue;
      fn(idx, [cd[o], cd[o + 1], cd[o + 2]]);
    }
  }

  /** 在目标方向附近找一块平地：返回 {idx, dir, h} 或 null
   *  场地半径内不能有河湖（否则建筑会落在河道里），评分越小越好 */
  function findSite(t, target, searchDeg, wantBeach, minH, radiusM, skipFreshGuard) {
    var best = null, bestScore = Infinity;
    var guard = ((radiusM || 60) + 70) / R;
    forCellsNear(t, target, searchDeg * DEG, function (idx, d) {
      var h = t.height[idx];
      if (t.water[idx] !== Terrain.NONE && h < t.water[idx]) return;
      if (h < (minH === undefined ? HSTEP * 2 : minH)) return;
      if (wantBeach && t.biome[idx] !== Terrain.BIOME.BEACH) return;
      var c = t.dirToCell(d);
      var lo = h, hi = h;
      for (var dj = -2; dj <= 2; dj++) {
        for (var di = -2; di <= 2; di++) {
          var ii = c.i + di, jj = c.j + dj;
          if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
          var hh = t.height[Terrain.cellIndex(c.f, ii, jj)];
          if (hh < lo) lo = hh;
          if (hh > hi) hi = hh;
        }
      }
      var score = (hi - lo) + Math.abs(Terrain.angle(d, target)) / DEG * 4;
      if (score >= bestScore) return;
      if (skipFreshGuard) { bestScore = score; best = { idx: idx, dir: d, h: h }; return; }
      // 场地范围内有河湖 → 直接淘汰
      var wet = false;
      forCellsNear(t, d, guard, function (j) {
        if (t.fresh[j] === 1 && t.water[j] !== Terrain.NONE && t.height[j] < t.water[j]) wet = true;
      });
      if (wet) return;
      bestScore = score; best = { idx: idx, dir: d, h: h };
    });
    return best;
  }

  /** 把以 c 为中心、半径 r 米的圆压平到 elev，外圈 margin 米线性过渡
   *  河湖不动（否则会把河道挖断），海面照常填平（港口需要陆地） */
  function flattenDisc(t, c, r, elev, margin) {
    var rad = r / R, reach = (r + margin) / R;
    forCellsNear(t, c, reach, function (idx, d) {
      if (t.fresh[idx] === 1) return;
      var ang = Terrain.angle(d, c);
      if (ang <= rad) {
        t.height[idx] = elev;
        t.water[idx] = Terrain.NONE;
        t.fresh[idx] = 0;
      } else if (ang < reach) {
        var k = (ang - rad) / (reach - rad);
        t.height[idx] = Math.round((elev * (1 - k) + t.height[idx] * k) / HSTEP) * HSTEP;
        t.water[idx] = Terrain.NONE;
        t.fresh[idx] = 0;
      }
    });
  }

  function medianHeight(t, c, r) {
    var vals = [];
    forCellsNear(t, c, r / R, function (idx) { vals.push(t.height[idx]); });
    vals.sort(function (a, b) { return a - b; });
    return vals.length ? Math.round(vals[Math.floor(vals.length / 2)] / HSTEP) * HSTEP : HSTEP * 2;
  }

  /**
   * 装配世界。
   * @param {{terrain?:object, seed?:number, boxes?:object}} opts
   *   boxes：模型名 → {min:[x,y,z], max:[x,y,z]}（米，来自 GLB 实测）
   */
  function build(opts) {
    opts = opts || {};
    var t = opts.terrain || Terrain.generate({ seed: opts.seed });
    var boxes = opts.boxes || {};
    var seed = t.seed;

    /* ---------- 机场局部坐标架 ---------- */
    var A = AIRPORT;
    var aDir = Terrain.ll(A.lat, A.lon);
    var aUp = aDir;
    var aFwd = tangent(frameAt(aDir[0] * R, aDir[1] * R, aDir[2] * R).east, aUp);   // 正东（由地理坐标架推出，不写死）
    var aSide = cross(aUp, aFwd);               // 跑道北侧（fwd 的左手边）
    A.dir = aDir; A.up = aUp; A.fwd = aFwd; A.side = aSide;
    /** 机场局部坐标 (along, across, 高度 h) → 世界坐标
     *  along / across 是沿大圆的弧长（米），用球面三角换算，任意距离都自洽
     *  （心射投影在 along > πR/2 ≈ 2356 m 时会发散，不能用） */
    function airportPoint(along, across, h) {
      var la = along / R, ac = across / R;
      var cl = Math.cos(la) * Math.cos(ac), sl = Math.sin(la) * Math.cos(ac), sa = Math.sin(ac);
      var d = norm([
        aUp[0] * cl + aFwd[0] * sl + aSide[0] * sa,
        aUp[1] * cl + aFwd[1] * sl + aSide[1] * sa,
        aUp[2] * cl + aFwd[2] * sl + aSide[2] * sa
      ]);
      return [d[0] * (R + h), d[1] * (R + h), d[2] * (R + h)];
    }
    /** 世界坐标 → 机场局部 (along, across)（弧长，米）；离机场太远（横向 > 60°）时返回 null */
    function airportLocal(px, py, pz) {
      var d = norm([px, py, pz]);
      var sa = dot(d, aSide);
      if (Math.abs(sa) > 0.87) return null;
      return {
        along: Math.atan2(dot(d, aFwd), dot(d, aUp)) * R,
        across: Math.asin(clamp(sa, -1, 1)) * R
      };
    }

    /* ---------- 1. 压平 ---------- */
    // 机场大平地（矩形 + 90 m 过渡带）；河湖不动（否则会把河道挖断）
    (function () {
      var f = A.flat, margin = 90;
      forCellsNear(t, aDir, (Math.sqrt(470 * 470 + 300 * 300) + margin) / R, function (idx, d) {
        if (t.fresh[idx] === 1) return;
        var p = [d[0] * R, d[1] * R, d[2] * R];
        var along = dot(p, aFwd), across = dot(p, aSide);
        var da = Math.max(f.a0 - along, 0, along - f.a1);
        var dc = Math.max(f.c0 - across, 0, across - f.c1);
        var dist = Math.sqrt(da * da + dc * dc);
        if (dist <= 0) {
          t.height[idx] = A.elevation;
        } else if (dist < margin) {
          var k = dist / margin;
          t.height[idx] = Math.round((A.elevation * (1 - k) + t.height[idx] * k) / HSTEP) * HSTEP;
        } else {
          return;
        }
        t.water[idx] = Terrain.NONE;
        t.fresh[idx] = 0;
      });
    })();

    // 进近净空带：跑道延长线两侧 250 m、沿跑道 ±1500 m 内的地形压到 40 m 以下，
    // 向外按坡度放开（避免在净空带边缘留下陡坎）
    (function () {
      forCellsNear(t, aDir, 1900 / R, function (idx, d) {
        var loc = airportLocal(d[0] * R, d[1] * R, d[2] * R);
        if (!loc) return;
        if (t.water[idx] !== Terrain.NONE) return;      // 不动河湖海
        var lim = 40 + Math.max(0, Math.abs(loc.across) - 250) * 0.6 + Math.max(0, Math.abs(loc.along) - 1500) * 0.5;
        if (t.height[idx] > lim) t.height[idx] = Math.round(lim / HSTEP) * HSTEP;
      });
    })();

    // 聚落场地
    var sites = {};
    SITES.forEach(function (s) {
      if (s.kind === "airport") { sites.airport = { name: s.name, kind: s.kind, dir: aDir, up: aUp, fwd: aFwd, side: aSide, y: A.elevation, r: 0 }; return; }
      var target = Terrain.ll(s.lat, s.lon);
      var spot = findSite(t, target, s.searchDeg, s.wantBeach, undefined, s.r, !!s.wantBeach);
      if (!spot) return;
      var elev = medianHeight(t, spot.dir, s.r);
      if (elev < HSTEP * 2) elev = HSTEP * 2;
      flattenDisc(t, spot.dir, s.r, elev, 60);
      var up = spot.dir;
      var fwd = tangent(POLE, up);
      sites[s.kind] = { name: s.name, kind: s.kind, dir: spot.dir, up: up, fwd: fwd, side: cross(up, fwd), y: elev, r: s.r };
    });

    /* ---------- 2. 摆放建筑 ---------- */
    var placements = [];
    /** 在场地的切平面内摆放：ox / oz 为模型原点偏移（米，oz 沿 fwd），rot 为绕 up 的 90° 整数倍 */
    function placeAt(site, model, ox, oz, rot, tag, extraY) {
      var base = [site.dir[0] * R, site.dir[1] * R, site.dir[2] * R];
      var p = [base[0] + site.fwd[0] * oz + site.side[0] * ox,
        base[1] + site.fwd[1] * oz + site.side[1] * ox,
        base[2] + site.fwd[2] * oz + site.side[2] * ox];
      // 落点若在河湖上（河汊穿过聚落），沿场地两个方向挪到最近的陆地格
      var tryOffsets = [[0, 0], [12, 0], [-12, 0], [0, 12], [0, -12], [24, 0], [-24, 0], [0, 24], [0, -24], [36, 0], [-36, 0], [0, 36], [0, -36]];
      for (var oi = 0; oi < tryOffsets.length; oi++) {
        var q2 = [base[0] + site.fwd[0] * (oz + tryOffsets[oi][0]) + site.side[0] * (ox + tryOffsets[oi][1]),
          base[1] + site.fwd[1] * (oz + tryOffsets[oi][0]) + site.side[1] * (ox + tryOffsets[oi][1]),
          base[2] + site.fwd[2] * (oz + tryOffsets[oi][0]) + site.side[2] * (ox + tryOffsets[oi][1])];
        var dq = norm(q2);
        if (!t.isWaterPos(dq[0] * R, dq[1] * R, dq[2] * R) || oi === tryOffsets.length - 1) { p = q2; break; }
      }
      var d = norm(p);
      var h = site.y + (extraY || 0);
      var pos = [d[0] * (R + h), d[1] * (R + h), d[2] * (R + h)];
      var up = d;
      var fwd = tangent(site.fwd, up);
      // rot：绕 up 转 rot×90°（模型 +z 指向 fwd 旋转后的方向）
      var side = cross(up, fwd);
      var r = ((rot || 0) % 4 + 4) % 4;
      for (var k = 0; k < r; k++) {
        var nf = side;                 // +z 转向 +x 方向
        side = cross(up, nf);
        fwd = nf;
      }
      placements.push({ model: model, pos: pos, up: up, fwd: fwd, side: side, rot: r, y: h, tag: tag || site.kind, site: site.kind });
    }

    // 机场城（placeAt 的参数顺序：ox = 横向 across，oz = 沿跑道 along）
    // 模型长轴是 x：跑道 / 停机坪要转 90°（rot=1）才与跑道方向一致；
    // 建筑正面是 +z：朝向跑道（−across）用 rot=3，背向跑道用 rot=1。
    var ap = sites.airport;
    placeAt(ap, "runway", 0, 0, 1, "airport");
    placeAt(ap, "apron", 60, -120, 1, "airport");
    placeAt(ap, "terminal", 120, -120, 3, "airport");
    placeAt(ap, "tower", 123, -82, 3, "airport");
    placeAt(ap, "hangar", 150, -200, 3, "airport");
    placeAt(ap, "fueltank", 143, -130, 0, "airport");
    placeAt(ap, "radar", 78, 240, 3, "airport");
    placeAt(ap, "windsock", 38, 340, 0, "airport");
    for (var la = A.runway.a0; la <= A.runway.a1; la += 40) {
      [-24, 24].forEach(function (ac) {
        var paved = inRectLocal(A.runway, la, ac) || inRectLocal(A.apron, la, ac);
        placeAt(ap, "runway_light", ac, la, 0, "airport", paved ? A.slab : 0);
      });
    }
    placeAt(ap, "aircraft_body", 58, -180, 3, "parked", A.slab);
    placeAt(ap, "aircraft_prop", 58, -180, 3, "parked", A.slab);
    placeAt(ap, "aircraft_body", 58, -60, 3, "parked", A.slab);
    placeAt(ap, "aircraft_prop", 58, -60, 3, "parked", A.slab);
    var rowA = ["house_a", "house_b", "house_c", "shop", "house_a", "house_b", "house_c", "house_a"];
    for (var a = 0; a < rowA.length; a++) placeAt(ap, rowA[a], 210, -270 + a * 38, 3, "town");
    var rowB = ["house_b", "house_c", "house_a", "shop", "house_b", "house_a"];
    for (var b = 0; b < rowB.length; b++) placeAt(ap, rowB[b], 260, -250 + b * 40, 1, "town");
    placeAt(ap, "church", 232, 50, 3, "town");
    placeAt(ap, "watertower", 250, -335, 0, "town");

    // 风车农场
    if (sites.farm) {
      var fm = sites.farm;
      placeAt(fm, "barn", -20, 0, 0);
      placeAt(fm, "silo", 4, -10, 0);
      placeAt(fm, "house_c", -50, -40, 0);
      placeAt(fm, "windmill", 50, -50, 0);
      placeAt(fm, "house_a", -62, 20, 2);
      placeAt(fm, "silo", 22, 26, 0);
    }
    // 湖畔村落
    if (sites.village) {
      var vl = sites.village;
      placeAt(vl, "house_a", -30, 10, 0);
      placeAt(vl, "house_b", 0, 14, 0);
      placeAt(vl, "house_c", 28, 8, 0);
      placeAt(vl, "shop", -10, 40, 2);
      placeAt(vl, "watertower", 46, 30, 0);
    }
    // 山间小镇
    if (sites.mountain) {
      var mt = sites.mountain;
      placeAt(mt, "cabin", -30, 0, 0);
      placeAt(mt, "cabin", 6, 16, 1);
      placeAt(mt, "church", 34, -8, 0);
      placeAt(mt, "shop", -8, 34, 2);
      placeAt(mt, "watertower", 52, 28, 0);
      placeAt(mt, "radiotower", -52, -30, 0);
    }
    // 沙漠驿站
    if (sites.desert) {
      var ds = sites.desert;
      placeAt(ds, "pyramid", 0, 0, 0);
      placeAt(ds, "tent", 46, 30, 0);
      placeAt(ds, "tent", 60, 16, 1);
      placeAt(ds, "tent", 52, 46, 3);
      placeAt(ds, "house_c", -50, 30, 0);
      placeAt(ds, "shop", -36, 54, 2);
    }
    // 海岸港口
    if (sites.harbor) {
      var hb = sites.harbor;
      placeAt(hb, "shop", -24, 6, 0);
      placeAt(hb, "house_b", 0, 10, 0);
      placeAt(hb, "house_a", 26, 6, 0);
      placeAt(hb, "house_c", -48, 14, 0);
      placeAt(hb, "watertower", 50, 20, 0);
      placeAt(hb, "lighthouse", 0, -44, 0);
    }
    // 远洲城镇
    if (sites.town) {
      var tw = sites.town;
      placeAt(tw, "house_a", -36, 0, 0);
      placeAt(tw, "house_b", -8, 4, 0);
      placeAt(tw, "shop", 22, 0, 0);
      placeAt(tw, "church", 52, 6, 0);
      placeAt(tw, "windmill", -58, 24, 0);
      placeAt(tw, "house_c", 4, 34, 2);
      placeAt(tw, "watertower", -30, 40, 0);
    }
    // 南洲据点
    if (sites.outpost) {
      var op = sites.outpost;
      placeAt(op, "cabin", -18, 0, 0);
      placeAt(op, "cabin", 12, 10, 1);
      placeAt(op, "radar", 34, -8, 0);
      placeAt(op, "watertower", -40, 22, 0);
    }
    // 极地科考站
    if (sites.polar) {
      var pl = sites.polar;
      placeAt(pl, "cabin", -22, 0, 0);
      placeAt(pl, "cabin", 8, 12, 1);
      placeAt(pl, "radar", 30, -6, 0);
      placeAt(pl, "radiotower", -44, -18, 0);
      placeAt(pl, "fueltank", 44, 22, 0);
    }

    // 码头与小船：沿主湖的岸找平缓处
    var lake = Terrain.LAYOUT.lake;
    var lakeDir = Terrain.ll(lake.lat, lake.lon);
    var shore = null;
    for (var ang = 0; ang < 360 && !shore; ang += 5) {
      // 在湖心周围取一圈方向，找第一个不是水、且不太高的格
      var rad = lake.radiusDeg * DEG;
      var u = norm(cross(lakeDir, [0, 1, 0]));
      var v = cross(lakeDir, u);
      var dir = norm([
        lakeDir[0] * Math.cos(rad) + (u[0] * Math.cos(ang * DEG) + v[0] * Math.sin(ang * DEG)) * Math.sin(rad),
        lakeDir[1] * Math.cos(rad) + (u[1] * Math.cos(ang * DEG) + v[1] * Math.sin(ang * DEG)) * Math.sin(rad),
        lakeDir[2] * Math.cos(rad) + (u[2] * Math.cos(ang * DEG) + v[2] * Math.sin(ang * DEG)) * Math.sin(rad)
      ]);
      for (var step = 0; step < 12; step++) {
        var q = norm([dir[0] + u[0] * 0.01 * step, dir[1] + u[1] * 0.01 * step, dir[2] + u[2] * 0.01 * step]);
        var c = t.dirToCell(q);
        var idx = Terrain.cellIndex(c.f, c.i, c.j);
        var wet = t.water[idx] !== Terrain.NONE && t.height[idx] < t.water[idx];
        if (!wet && t.height[idx] <= lake.level + 2 * HSTEP && t.fresh[idx] === 0) {
          shore = { dir: q, toward: norm([lakeDir[0] - q[0], lakeDir[1] - q[1], lakeDir[2] - q[2]]) };
          break;
        }
      }
    }
    if (shore) {
      var sUp = shore.dir, sFwd = tangent(shore.toward, sUp), sSide = cross(sUp, sFwd);
      var dockSite = { dir: sUp, up: sUp, fwd: sFwd, side: sSide, y: lake.level - Terrain.WATER_DROP, kind: "lake" };
      placeAt(dockSite, "dock", 0, 8, 0, "lake");
      var boatSite = { dir: norm([lakeDir[0] + 0.02, lakeDir[1] + 0.01, lakeDir[2] + 0.015]), up: null, fwd: null, side: null, y: lake.level - Terrain.WATER_DROP - 0.3, kind: "lake" };
      boatSite.up = boatSite.dir;
      boatSite.fwd = tangent(POLE, boatSite.up);
      boatSite.side = cross(boatSite.up, boatSite.fwd);
      placeAt(boatSite, "boat", 0, 0, 1, "lake");
    }

    /* ---------- 3. 撒植被 ---------- */
    var propsByChunk = [];
    for (var ch = 0; ch < Terrain.FACES * CHUNKS * CHUNKS; ch++) propsByChunk.push([]);
    var propCount = 0;
    var nearAirport = function (d) { return dot(d, aDir) > Math.cos((Math.sqrt(470 * 470 + 300 * 300) + 40) / R); };
    var nearSite = function (d) {
      for (var k in sites) {
        var s = sites[k];
        if (s.kind === "airport") continue;
        if (Terrain.angle(d, s.dir) * R < s.r + 14) return true;
      }
      return false;
    };
    var density = {};
    density[Terrain.BIOME.FOREST] = 0.32;
    density[Terrain.BIOME.PLAINS] = 0.02;
    density[Terrain.BIOME.DESERT] = 0.028;
    density[Terrain.BIOME.MOUNTAIN] = 0.07;
    density[Terrain.BIOME.SNOW] = 0.05;
    density[Terrain.BIOME.BEACH] = 0.10;
    density[Terrain.BIOME.TUNDRA] = 0.03;

    for (var idx2 = 0; idx2 < t.height.length; idx2++) {
      var bio = t.biome[idx2];
      var dens = density[bio];
      if (!dens) continue;
      var f2 = Math.floor(idx2 / (N * N)), rem = idx2 - f2 * N * N;
      var cj2 = Math.floor(rem / N), ci2 = rem - cj2 * N;
      var r1 = noise.hash3(ci2, cj2, f2, seed + 900);
      if (r1 >= dens) continue;
      var d2 = [t.cellDirs[idx2 * 3], t.cellDirs[idx2 * 3 + 1], t.cellDirs[idx2 * 3 + 2]];
      if (nearAirport(d2) || nearSite(d2)) continue;
      var hgt = t.height[idx2];
      // 陡坡不种：与四邻高差过大
      var cell = t.dirToCell(d2);
      var steep = false;
      for (var k2 = 0; k2 < 4; k2++) {
        var nb = t.neighbor(cell.f, cell.i, cell.j, k2);
        if (Math.abs(t.height[Terrain.cellIndex(nb.f, nb.i, nb.j)] - hgt) > 2 * HSTEP) steep = true;
      }
      if (steep) continue;
      var r2 = noise.hash3(ci2, cj2, f2, seed + 901);
      var model;
      if (bio === Terrain.BIOME.FOREST) {
        model = hgt >= 90 ? (r2 < 0.8 ? "pine" : "snowpine") : (r2 < 0.3 ? "oak" : (r2 < 0.7 ? "pine" : "birch"));
      } else if (bio === Terrain.BIOME.PLAINS) {
        model = r2 < 0.5 ? "oak" : (r2 < 0.75 ? "bush" : "birch");
      } else if (bio === Terrain.BIOME.DESERT) {
        model = r2 < 0.55 ? "cactus" : (r2 < 0.8 ? "deadtree" : "rock_b");
      } else if (bio === Terrain.BIOME.MOUNTAIN) {
        model = r2 < 0.5 ? "rock_a" : (r2 < 0.8 ? "pine" : "rock_b");
      } else if (bio === Terrain.BIOME.SNOW) {
        model = r2 < 0.7 ? "snowpine" : "rock_a";
      } else if (bio === Terrain.BIOME.TUNDRA) {
        model = r2 < 0.5 ? "rock_b" : "snowpine";
      } else {
        model = r2 < 0.8 ? "palm" : "rock_b";
      }
      var jitterA = (noise.hash3(ci2, cj2, f2, seed + 902) - 0.5) * 6;
      var jitterB = (noise.hash3(ci2, cj2, f2, seed + 903) - 0.5) * 6;
      var up2 = d2;
      var fwd2 = tangent(POLE, up2);
      var side2 = cross(up2, fwd2);
      var base2 = [up2[0] * (R + hgt) + fwd2[0] * jitterA + side2[0] * jitterB,
        up2[1] * (R + hgt) + fwd2[1] * jitterA + side2[1] * jitterB,
        up2[2] * (R + hgt) + fwd2[2] * jitterA + side2[2] * jitterB];
      var dirP = norm(base2);
      propsByChunk[(f2 * CHUNKS + Math.floor(cj2 / CHUNK)) * CHUNKS + Math.floor(ci2 / CHUNK)].push({
        model: model,
        pos: [dirP[0] * (R + hgt), dirP[1] * (R + hgt), dirP[2] * (R + hgt)],
        up: dirP,
        fwd: fwd2,
        side: side2,
        rot: Math.floor(noise.hash3(ci2, cj2, f2, seed + 904) * 4)
      });
      propCount++;
    }

    /* ---------- 4. 有向包围盒碰撞体 ---------- */
    function boxOf(pl) {
      var bb = boxes[pl.model];
      if (!bb) return null;
      var hx = (bb.max[0] - bb.min[0]) / 2, hy = (bb.max[1] - bb.min[1]) / 2, hz = (bb.max[2] - bb.min[2]) / 2;
      var cx = (bb.max[0] + bb.min[0]) / 2, cy = (bb.max[1] + bb.min[1]) / 2, cz = (bb.max[2] + bb.min[2]) / 2;
      return {
        model: pl.model,
        center: [pl.pos[0] + pl.side[0] * cx + pl.up[0] * cy + pl.fwd[0] * cz,
          pl.pos[1] + pl.side[1] * cx + pl.up[1] * cy + pl.fwd[1] * cz,
          pl.pos[2] + pl.side[2] * cx + pl.up[2] * cy + pl.fwd[2] * cz],
        ax: pl.side, ay: pl.up, az: pl.fwd,
        hx: hx, hy: hy, hz: hz,
        radius: Math.sqrt(hx * hx + hy * hy + hz * hz)
      };
    }
    var solidsByChunk = [];
    for (var s2 = 0; s2 < Terrain.FACES * CHUNKS * CHUNKS; s2++) solidsByChunk.push([]);
    function chunkOfPos(px, py, pz) {
      var c = t.dirToCell(norm([px, py, pz]));
      return (c.f * CHUNKS + Math.floor(c.j / CHUNK)) * CHUNKS + Math.floor(c.i / CHUNK);
    }
    function addSolid(pl) {
      var bx = boxOf(pl);
      if (!bx) return;
      solidsByChunk[chunkOfPos(bx.center[0], bx.center[1], bx.center[2])].push(bx);
    }
    placements.forEach(function (pl) {
      if (pl.model === "runway" || pl.model === "apron" || pl.model === "runway_light" || pl.tag === "parked") return;
      addSolid(pl);
    });
    propsByChunk.forEach(function (list) { list.forEach(addSolid); });

    /* ---------- 5. 空中靶标（武器的命中对象） ---------- */
    var targets = [];
    for (var n = 0; n < 400 && targets.length < 36; n++) {
      var tx = noise.hash3(n, 1, 7, seed + 3001) * 2 - 1;
      var ty = noise.hash3(n, 2, 7, seed + 3001) * 2 - 1;
      var tz = noise.hash3(n, 3, 7, seed + 3001) * 2 - 1;
      var tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl < 0.2 || tl > 1) continue;
      var td = [tx / tl, ty / tl, tz / tl];
      if (nearAirport(td) || nearSite(td)) continue;
      var tc = t.dirToCell(td);
      var tidx = Terrain.cellIndex(tc.f, tc.i, tc.j);
      var ground = t.water[tidx] !== Terrain.NONE && t.height[tidx] < t.water[tidx]
        ? t.water[tidx] - Terrain.WATER_DROP : t.height[tidx];
      var alt = ground + 45 + 120 * noise.hash3(n, 4, 7, seed + 3001);
      targets.push({
        id: targets.length,
        pos: [td[0] * (R + alt), td[1] * (R + alt), td[2] * (R + alt)],
        up: td,
        radius: 7,
        alive: true
      });
    }

    var landmarks = [];
    Object.keys(sites).forEach(function (k) { landmarks.push({ name: sites[k].name, dir: sites[k].dir, pos: [sites[k].dir[0] * (R + sites[k].y), sites[k].dir[1] * (R + sites[k].y), sites[k].dir[2] * (R + sites[k].y)] }); });

    var world = {
      terrain: t,
      airport: A,
      sites: sites,
      placements: placements,
      propsByChunk: propsByChunk,
      propCount: propCount,
      targets: targets,
      landmarks: landmarks,
      frameAt: frameAt,
      chunkOfPos: chunkOfPos,
      airportPoint: airportPoint,
      airportLocal: airportLocal,
      /** 跑道入口 / 出口（沿跑道方向的端点）与跑道中线方向 */
      runwayEnds: function () {
        return {
          west: airportPoint(A.runway.a0, 0, A.elevation + A.slab),
          east: airportPoint(A.runway.a1, 0, A.elevation + A.slab),
          center: airportPoint(0, 0, A.elevation + A.slab)
        };
      },
      /** 地表：返回 { y: 绝对半径, kind: 'runway'|'apron'|'water'|'land', h: 相对海平面高度 } */
      groundAt: function (px, py, pz) {
        var d = norm([px, py, pz]);
        var loc = airportLocal(px, py, pz);
        if (loc) {
          var rr = Math.sqrt(px * px + py * py + pz * pz);
          if (Math.abs(rr - (R + A.elevation)) < 40) {
            if (inRectLocal(A.runway, loc.along, loc.across)) return { y: R + A.elevation + A.slab, kind: "runway", h: A.elevation + A.slab };
            if (inRectLocal(A.apron, loc.along, loc.across)) return { y: R + A.elevation + A.slab, kind: "apron", h: A.elevation + A.slab };
          }
        }
        var c = t.dirToCell(d);
        var idx = Terrain.cellIndex(c.f, c.i, c.j);
        var h = t.height[idx], wl = t.water[idx];
        if (wl !== Terrain.NONE && h < wl) return { y: R + wl - Terrain.WATER_DROP, kind: "water", h: wl - Terrain.WATER_DROP };
        return { y: R + h, kind: "land", h: h };
      },
      /** 该点是否撞上建筑或植被；返回模型名或 null */
      obstacleAt: function (px, py, pz) {
        var list = solidsByChunk[chunkOfPos(px, py, pz)];
        for (var k = 0; k < list.length; k++) {
          var b = list[k];
          var dx = px - b.center[0], dy = py - b.center[1], dz = pz - b.center[2];
          if (dx * dx + dy * dy + dz * dz > b.radius * b.radius) continue;
          var lx = dx * b.ax[0] + dy * b.ax[1] + dz * b.ax[2];
          var ly = dx * b.ay[0] + dy * b.ay[1] + dz * b.ay[2];
          var lz = dx * b.az[0] + dy * b.az[1] + dz * b.az[2];
          if (Math.abs(lx) <= b.hx && Math.abs(ly) <= b.hy && Math.abs(lz) <= b.hz) return b.model;
        }
        return null;
      },
      /** 飞机所在位置属于哪一类地貌（用于「地貌发现」） */
      regionAt: function (px, py, pz) {
        var d = norm([px, py, pz]);
        var c = t.dirToCell(d);
        var idx = Terrain.cellIndex(c.f, c.i, c.j);
        switch (t.biome[idx]) {
          case Terrain.BIOME.FOREST: return "森林";
          case Terrain.BIOME.MOUNTAIN:
          case Terrain.BIOME.SNOW: return "山脉";
          case Terrain.BIOME.FRESH: return "河湖";
          case Terrain.BIOME.PLAINS:
          case Terrain.BIOME.TUNDRA: return "平原";
          case Terrain.BIOME.DESERT: return "沙漠";
          case Terrain.BIOME.BEACH: return "海岸";
          default: return t.land[idx] > 0.04 ? "海岸" : null;
        }
      },
      /** 附近的地标（300 m 内），返回名称或 null */
      landmarkNear: function (px, py, pz) {
        for (var k = 0; k < landmarks.length; k++) {
          var l = landmarks[k].pos;
          var dx = px - l[0], dy = py - l[1], dz = pz - l[2];
          if (dx * dx + dy * dy + dz * dz < 300 * 300) return landmarks[k].name;
        }
        return null;
      },
      stats: function () {
        var byModel = {}, bySite = {};
        placements.forEach(function (p) {
          byModel[p.model] = (byModel[p.model] || 0) + 1;
          bySite[p.site] = (bySite[p.site] || 0) + 1;
        });
        var props = {};
        propsByChunk.forEach(function (list) { list.forEach(function (p) { props[p.model] = (props[p.model] || 0) + 1; }); });
        var solids = 0;
        solidsByChunk.forEach(function (l) { solids += l.length; });
        return { placements: placements.length, byModel: byModel, bySite: bySite, props: props, propCount: propCount, solids: solids, targets: targets.length };
      }
    };
    return world;
  }

  return {
    CHUNK: CHUNK, CHUNKS: CHUNKS, AIRPORT: AIRPORT, SITES: SITES, REGION_NAMES: REGION_NAMES,
    POLE: POLE, frameAt: frameAt, cross: cross, dot: dot, norm: norm, tangent: tangent,
    build: build
  };
});
