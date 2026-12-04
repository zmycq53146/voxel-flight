/*!
 * autopilot.js · 自动驾驶（纯逻辑，零依赖，不碰 DOM）
 *
 * 两个用途：
 *   1. 玩家按键「自动返航 / 自动观光」时的飞行指引
 *   2. 验收脚本在 Node 里把「起飞 → 巡航 → 返航 → 降落」整条链路跑通
 * 阶段：takeoff（滑跑拉起）→ climb（爬到安全高度）→ enroute（飞向航路点）
 *       → final（五边：截获跑道延长线、下滑道、减速）→ flare（拉平）→ rollout（刹车对中）
 * 只输出与玩家相同的操纵量（俯仰 / 滚转 / 方向舵 / 油门 / 刹车），不改飞行状态。
 *
 * 球面版本：所有方向都是切向量；航向误差用「绕 up 的有符号夹角」表示。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(require("./terrain.js"));
  else root.VoxelAutopilot = factory(root.VoxelTerrain);
})(typeof self !== "undefined" ? self : this, function (Terrain) {
  "use strict";

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function norm(a) {
    var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }
  /** 切向量 t 在 up 处投影到切平面 */
  function tangent(t, up) {
    var k = dot(t, up);
    return norm([t[0] - up[0] * k, t[1] - up[1] * k, t[2] - up[2] * k]);
  }
  function upOf(s) {
    var l = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z) || 1;
    return [s.x / l, s.y / l, s.z / l];
  }
  /** 从 a 到 b 绕 up 的有符号夹角（正 = 逆时针 = 向左） */
  function signedAngle(a, b, up) {
    return Math.atan2(dot(cross(a, b), up), dot(a, b));
  }

  /** 观光航路点（经纬度）：山脉 → 森林 → 湖泊 → 沙漠 → 海岸港口 → 远洲 */
  var TOUR = [
    { name: "山脉", lat: 38, lon: -35 },
    { name: "森林", lat: 15, lon: 40 },
    { name: "湖泊", lat: -6, lon: 22 },
    { name: "沙漠", lat: -5, lon: -40 },
    { name: "海岸港口", lat: -24, lon: 30 },
    { name: "远洲", lat: 20, lon: 168 }
  ];

  var CFG = {
    climbAgl: 110,        // 爬到这个离地高度才算进入航路
    cruiseSpeed: 52,
    approachSpeed: 33,    // 进近速度（约 1.3 倍失速速度）
    fafDistance: 1500,    // 五边起点距跑道入口的距离
    fafHeight: 150,       // 五边起点高出跑道的高度
    interceptLead: 1800,  // 截获点再往外推这么远：即使背对跑道到达，也有足够距离掉头对正
    aimPast: 120,         // 接地点在入口之后多少米
    flareAgl: 7,          // 低于这个离地高度开始拉平
    arriveRadius: 260,
    establishedXtk: 110,  // 横向偏差小于它才算「建立」
    establishedHdg: 0.4   // 航向误差小于它才算「建立」
  };

  function create(world, opts) {
    opts = opts || {};
    return {
      mode: opts.mode === "tour" ? "tour" : "return",
      phase: "takeoff",
      wp: 0,
      landingSign: 0,         // +1 = 沿跑道正向降落，−1 = 反向
      log: []
    };
  }

  /** 选定降落方向：五边起点离飞机近的那一端 */
  function pickLanding(ap, s, world) {
    var A = world.airport;
    var half = (A.runway.a1 - A.runway.a0) / 2;
    var dPos = A.fwd, dNeg = [-A.fwd[0], -A.fwd[1], -A.fwd[2]];
    var fafPos = world.airportPoint(-half - CFG.fafDistance, 0, 0);
    var fafNeg = world.airportPoint(half + CFG.fafDistance, 0, 0);
    var d1 = Math.hypot(s.x - fafPos[0], s.y - fafPos[1], s.z - fafPos[2]);
    var d2 = Math.hypot(s.x - fafNeg[0], s.y - fafNeg[1], s.z - fafNeg[2]);
    ap.landingSign = d1 <= d2 ? 1 : -1;
    ap.landingDir = ap.landingSign > 0 ? dPos : dNeg;
  }

  function geometry(ap, world) {
    var A = world.airport;
    var d = ap.landingDir;
    return { d: d, half: (A.runway.a1 - A.runway.a0) / 2, surfaceY: world.terrain.R + A.elevation + A.slab };
  }

  /** 飞机在机场局部坐标里的位置：along = 距入口（负 = 还没到），xtk = 横向偏差（正 = 偏左） */
  function localOf(ap, s, world) {
    var loc = world.airportLocal(s.x, s.y, s.z);
    if (!loc) return { along: -1e9, xtk: 0, far: true };
    return {
      along: loc.along * ap.landingSign + geometry(ap, world).half,
      xtk: loc.across * ap.landingSign,
      far: false
    };
  }

  /** 沿切向 dir 前方 dist 米（每 step 米采样，左右各偏 40%）的地形最高点 */
  function pathMaxHeight(world, s, dir, dist, step) {
    var up = upOf(s);
    var h = tangent(dir, up);
    var left = cross(up, h);
    var best = world.terrain.heightAtPos(s.x, s.y, s.z);
    for (var d = step; d <= dist; d += step) {
      for (var side = -1; side <= 1; side++) {
        var off = side * d * 0.4;
        var hh = world.terrain.heightAtPos(
          s.x + h[0] * d + left[0] * off, s.y + h[1] * d + left[1] * off, s.z + h[2] * d + left[2] * off);
        if (hh > best) best = hh;
      }
    }
    return best;
  }

  /** 横向：按航向误差给坡度指令（err > 0 = 需要向左转 = 左坡度） */
  function lateral(s, up, desired, maxBank) {
    var err = signedAngle([s.hx, s.hy, s.hz], desired, up);
    var bank = clamp(-err * 1.5, -maxBank, maxBank);
    return clamp((bank - s.roll) * 2.5, -1, 1);
  }
  /** 纵向：按垂直速度误差给俯仰操纵 */
  function vertical(s, vsCmd) { return clamp((vsCmd - s.vs) * 0.28, -1, 1); }
  function throttleFor(s, vTarget) { return clamp(0.5 + 0.08 * (vTarget - s.speed), 0, 1); }

  /**
   * 计算一步操纵量。
   * @returns {{pitch:number, roll:number, yaw:number, throttle:number, brake:boolean, assist?:boolean}}
   */
  function update(ap, s, world) {
    var out = { pitch: 0, roll: 0, yaw: 0, throttle: 0, brake: false };
    if (s.crashed) return out;
    var A = world.airport;
    var up = upOf(s);
    var heading = [s.hx, s.hy, s.hz];

    /* ---------- 地面 ---------- */
    if (s.onGround) {
      if (!s.tookOff) {
        ap.phase = "takeoff";
        out.throttle = 1;
        out.pitch = s.speed > 30 ? 1 : 0;
        return out;
      }
      if (s.phase === "landed" || s.phase === "parked") {
        ap.phase = "rollout";
        out.throttle = 0;
        out.brake = true;
        return out;
      }
      // 接地后滑跑：刹车 + 对中
      ap.phase = "rollout";
      if (!ap.landingDir) pickLanding(ap, s, world);
      var loc0 = localOf(ap, s, world);
      out.throttle = 0;
      out.brake = true;
      out.yaw = clamp(loc0.xtk * 0.05, -1, 1);   // 偏左（xtk>0）→ 向右打方向舵
      return out;
    }

    /* ---------- 空中 ---------- */
    if (!ap.landingDir) pickLanding(ap, s, world);
    var g = geometry(ap, world);
    var loc = localOf(ap, s, world);
    var along = loc.along, xtk = loc.xtk;       // along 距入口（负 = 还没到），xtk 横向偏差（正 = 偏左）
    var ground = world.groundAt(s.x, s.y, s.z);

    if (ap.phase === "takeoff") ap.phase = "climb";
    if (ap.phase === "climb") {
      // 爬升阶段也要看路：沿当前航向与跑道方向各看 1200 m（星球很小，1200 m 已接近半圈）
      var climbSafe = Math.max(
        pathMaxHeight(world, s, heading, 1200, 120),
        pathMaxHeight(world, s, A.fwd, 1200, 120)) + 100;
      if (s.agl >= CFG.climbAgl && s.altitude >= Math.max(150, climbSafe - 60)) ap.phase = "enroute";
      else {
        out.throttle = 1;
        out.roll = lateral(s, up, tangent(A.fwd, up), 0.35);
        out.pitch = vertical(s, clamp((Math.max(150, climbSafe) - s.altitude) * 0.25, 3, 8));
        return out;
      }
    }

    /* ---------- 航路 ---------- */
    if (ap.phase === "enroute") {
      // 复飞后：先沿跑道方向爬到安全高度，再去截获点（低空急转容易撞山）
      if (ap.goAround) {
        var safeGa = Math.max(150, pathMaxHeight(world, s, heading, 1400, 100) + 100);
        if (s.altitude < safeGa - 20) {
          out.throttle = 1;
          out.roll = lateral(s, up, tangent(ap.landingDir, up), 0.3);
          out.pitch = vertical(s, clamp((safeGa - s.altitude) * 0.25, 3, 8));
          return out;
        }
        ap.goAround = false;
      }
      var list = ap.mode === "tour" ? TOUR : [];
      var targetDir = null;
      if (ap.wp < list.length) {
        targetDir = Terrain.ll(list[ap.wp].lat, list[ap.wp].lon);
        if (Terrain.angle(up, targetDir) * world.terrain.R < CFG.arriveRadius) {
          ap.log.push("到达 " + list[ap.wp].name);
          ap.wp++;
          targetDir = ap.wp < list.length ? Terrain.ll(list[ap.wp].lat, list[ap.wp].lon) : null;
        }
      }
      if (!targetDir) {
        // 去截获点（跑道延长线上、五边起点再往外 1800 m）：先对正再下高。
        // 已经大致对正（偏差不大、航向差不多、离入口还远）就直接切入五边，省掉绕远。
        var lead = CFG.fafDistance + CFG.interceptLead;
        var ic = world.airportPoint(-g.half * ap.landingSign - lead * ap.landingSign, 0, 0);
        targetDir = norm(ic);
        var hErr0 = signedAngle(heading, tangent(g.d, up), up);
        var ready = Math.abs(xtk) < 400 && along < -1500 && Math.abs(hErr0) < 0.8;
        if (ready || Math.hypot(s.x - ic[0], s.y - ic[1], s.z - ic[2]) < 500) {
          ap.phase = "final";
          ap.log.push("进入五边");
        }
      }
      var ahead = norm([s.x + s.vx * 3, s.y + s.vy * 3, s.z + s.vz * 3]);
      // 沿「当前航向」与「去目标方向」两条路径各看 1400 m，取最高地形 + 100 m
      var toTarget = tangent(targetDir, up);
      var safeAlt = Math.max(
        pathMaxHeight(world, s, heading, 1400, 120),
        pathMaxHeight(world, s, toTarget, 1400, 120)) + 100;
      safeAlt = Math.max(safeAlt, 150);
      var alt = ap.mode === "tour" && ap.wp < list.length ? safeAlt : Math.max(safeAlt, g.surfaceY - world.terrain.R + CFG.fafHeight);
      out.throttle = throttleFor(s, CFG.cruiseSpeed);
      // 低空或前方地形逼近时不急转：离地 120 m 以上且前方 600 m 地形低于当前高度 100 m 才允许大坡度
      var nearTerr = pathMaxHeight(world, s, heading, 600, 80);
      var canTurnHard = s.agl > 120 && nearTerr < s.altitude - 100;
      out.roll = lateral(s, up, toTarget, canTurnHard ? 0.9 : 0.4);
      out.pitch = vertical(s, clamp((alt - s.altitude) * 0.25, -4, 8));
      return out;
    }

    /* ---------- 五边 ---------- */
    var glideSlope = CFG.fafHeight / (CFG.fafDistance + CFG.aimPast);
    var distAim = CFG.aimPast - along;
    var pathAlt = distAim > 0 ? g.surfaceY + glideSlope * distAim : g.surfaceY;
    if (along < -CFG.fafDistance) pathAlt = g.surfaceY + CFG.fafHeight;
    var hdgErr = signedAngle(heading, tangent(g.d, up), up);
    var established = Math.abs(xtk) < CFG.establishedXtk && Math.abs(hdgErr) < CFG.establishedHdg;
    var R0 = world.terrain.R;
    var holdAlt = Math.max(g.surfaceY + CFG.fafHeight,
      R0 + pathMaxHeight(world, s, heading, 1400, 100) + 100,
      R0 + pathMaxHeight(world, s, g.d, 1400, 100) + 100);
    var targetAlt = established ? pathAlt : Math.max(holdAlt, pathAlt);
    // 跑道之前保持地形净空：跑道方向与当前航向都要看（刚建立时飞机可能还斜着飞）
    if (along < -200) {
      targetAlt = Math.max(targetAlt,
        R0 + pathMaxHeight(world, s, g.d, 600, 60) + 50,
        R0 + pathMaxHeight(world, s, heading, 600, 60) + 50);
    }

    // 复飞：离跑道太近却还没建立、或者比下滑道高太多、或者（已建立时）前方地形戳到下滑道以上
    var terrAhead = along < -150 && established ? R0 + pathMaxHeight(world, s, g.d, 150, 50) : -1e9;
    if ((along > -700 && (!established || s.altitude + R0 - pathAlt > 70)) ||
        (terrAhead + 5 > pathAlt)) {
      ap.phase = "enroute";
      ap.goAround = true;
      // 换另一端进近：这一端的地形挡在下滑道上，再试同一边只会一直复飞
      ap.landingSign = -ap.landingSign;
      var A0 = world.airport;
      ap.landingDir = ap.landingSign > 0 ? A0.fwd : [-A0.fwd[0], -A0.fwd[1], -A0.fwd[2]];
      ap.log.push("复飞");
      out.throttle = 1;
      out.roll = lateral(s, up, tangent(g.d, up), 0.3);
      out.pitch = vertical(s, 6);
      return out;
    }

    if (!established) {
      // 还没建立：保持高度（飞行模型自己的低空辅助继续生效），用远胡萝卜点把航向带正
      var carrotFar = world.airportPoint((along + 900 - g.half) * ap.landingSign, 0, 0);
      var toFar = tangent(norm([carrotFar[0] - s.x, carrotFar[1] - s.y, carrotFar[2] - s.z]), up);
      out.throttle = throttleFor(s, CFG.cruiseSpeed);
      out.roll = lateral(s, up, toFar, 0.6);
      out.pitch = vertical(s, clamp((targetAlt - (s.altitude + world.terrain.R)) * 0.25, -4, 8));
      return out;
    }

    // 建立之后才关掉飞行模型的低空辅助（否则会顶着拉平）
    out.assist = false;
    // 横向：追中心线上前方的「胡萝卜点」（偏得远时把点放远一些，截获更平滑）
    var lead2 = Math.abs(xtk) < 300 ? 350 : 700;
    var carrot = world.airportPoint((along + lead2 - g.half) * ap.landingSign, 0, 0);
    var desired = tangent(norm([carrot[0] - s.x, carrot[1] - s.y, carrot[2] - s.z]), up);
    out.roll = lateral(s, up, desired, 0.5);
    var vsCmd = clamp((targetAlt - (s.altitude + world.terrain.R)) * 0.35, -10, 4);
    var agl = s.agl;
    var overRunway = ground.kind === "runway";
    // 已经飘过跑道大半还没落地：不管下滑道，直接大坡度压下去，避免冲出跑道
    if (overRunway && along > 520 && agl > CFG.flareAgl && established) {
      out.throttle = 0;
      out.pitch = vertical(s, -8);
      out.roll = lateral(s, up, desired, 0.2);
      return out;
    }
    // 拉平：下沉率随高度线性收到 -0.5 m/s
    if (agl < CFG.flareAgl && along > -30 && established) {
      ap.phase = "flare";
      var k = clamp(agl / CFG.flareAgl, 0, 1);
      vsCmd = -(0.5 + 2.0 * k);
      out.throttle = 0.2;   // 拉平全程带一点油门：收到底会让速度掉到 1.2 倍失速速度以下，失速保护会压机头、接地变重
      out.pitch = vertical(s, vsCmd);
      out.roll = lateral(s, up, desired, 0.15);
      return out;
    }
    ap.phase = "final";
    out.throttle = throttleFor(s, CFG.approachSpeed);
    out.pitch = vertical(s, vsCmd);
    return out;
  }

  return { CFG: CFG, TOUR: TOUR, create: create, update: update, pickLanding: pickLanding };
});
