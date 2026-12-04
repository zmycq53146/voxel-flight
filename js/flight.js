/*!
 * flight.js · 球面飞行物理 + 起飞 / 降落判定（纯逻辑，零依赖，不碰 DOM）
 *
 * 球面坐标：位置 p（三维），「上」= 径向 up = p̂，重力指向球心。
 * 航向用切平面内的单位向量 fwdH 表示，并随位置变化重新投影（平行移动），
 * 因此没有经纬度奇点，飞机能一直绕着星球飞。
 *
 * 半物理模型：推力沿机头、升力垂直于速度且随迎角变化、阻力含诱导阻力与失速惩罚，
 * 滚转带来的转弯由升力倾斜 + 协调转弯共同产生；低于失速速度时升力不足、机头自动下沉。
 * 地面段只沿航向滑跑，可刹车、可转向；离地与接地都有明确判定。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(require("./world.js"));
  else root.VoxelFlight = factory(root.VoxelWorld);
})(typeof self !== "undefined" ? self : this, function (W) {
  "use strict";

  var G = 9.81;
  var DEG = Math.PI / 180;

  var P = {
    gear: 1.5,            // 重心到轮胎底面的高度（米）
    thrustMax: 8.0,       // 静止时的最大推力加速度（m/s²）
    vProp: 95,            // 推力衰减到 0 的速度（m/s）
    KL: 0.01001,          // 升力系数：升力加速度 = KL · v² · CL
    CL0: 0.28,            // 零迎角升力系数（机翼安装角）
    CLA: 4.6,             // 升力线斜率（每弧度）
    CLMAX: 1.45,          // 最大升力系数
    AOA_STALL: 0.24,      // 失速迎角（弧度，约 14°）
    CD0: 0.035,           // 零升阻力系数
    K: 0.05,              // 诱导阻力因子
    CD_STALL: 1.2,        // 失速后的附加阻力
    CD_IDLE: 0.10,        // 收油门后螺旋桨风车阻力（附加阻力系数）
    sideK: 0.035,         // 侧滑阻尼
    pitchRate: 0.8,       // 俯仰操纵速率（rad/s）
    rollRate: 1.7,
    yawRate: 0.45,
    pitchStab: 2.0,       // 俯仰稳定性（把机头拉回目标俯仰）
    pathGain: 2.5,        // 航迹保持增益：手放杆时把航迹角拉回 0（改平）
    gammaDamp: 0.3,       // 航迹角变化率阻尼
    rollLevel: 0.8,       // 松杆后自动改平
    weather: 1.5,         // 风标效应（机头对准速度方向）
    friction: 0.35,       // 地面滚动摩擦（m/s²）
    brake: 7.0,           // 刹车（m/s²）
    roughFriction: 5,     // 野地滚动阻力倍数
    maxRoll: 1.2,
    maxPitch: 1.2,
    sinkCrash: 8.0,       // 接地时下沉率超过它 → 坠毁
    rollCrash: 0.42,      // 接地时坡度超过它 → 坠毁
    pitchCrash: -0.18,    // 接地时机头低于它 → 坠毁
    wallCrash: 12,        // 前方地形台阶高于它且速度较大 → 撞山
    ceiling: 900          // 升限（相对海平面，米）
  };
  /** 失速速度（米/秒）：CLMAX 恰好托住重量 */
  P.vStall = Math.sqrt(G / (P.KL * P.CLMAX));

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  function upOf(s) {
    var l = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z) || 1;
    return [s.x / l, s.y / l, s.z / l];
  }
  /** 把航向向量重新投影到当前切平面并归一化（平行移动） */
  function reorth(s, up) {
    var k = s.hx * up[0] + s.hy * up[1] + s.hz * up[2];
    var x = s.hx - up[0] * k, y = s.hy - up[1] * k, z = s.hz - up[2] * k;
    var l = Math.sqrt(x * x + y * y + z * z) || 1;
    s.hx = x / l; s.hy = y / l; s.hz = z / l;
  }
  /** 绕 up 旋转航向向量（右手定则；正角 = 从上方看逆时针） */
  function rotateHeading(s, up, ang) {
    var c = Math.cos(ang), sn = Math.sin(ang);
    var cx = up[1] * s.hz - up[2] * s.hy, cy = up[2] * s.hx - up[0] * s.hz, cz = up[0] * s.hy - up[1] * s.hx;
    s.hx = s.hx * c + cx * sn; s.hy = s.hy * c + cy * sn; s.hz = s.hz * c + cz * sn;
    reorth(s, up);
  }

  /** 机体坐标架：fwd 机头、left 左翼、up 机体上方（滚转为正 = 右翼下沉） */
  function basis(s, up) {
    var h = [s.hx, s.hy, s.hz];
    var cp = Math.cos(s.pitch), sp = Math.sin(s.pitch);
    var cr = Math.cos(s.roll), sr = Math.sin(s.roll);
    var fwd = [h[0] * cp + up[0] * sp, h[1] * cp + up[1] * sp, h[2] * cp + up[2] * sp];
    var left0 = cross(up, h);
    var up0 = [up[0] * cp - h[0] * sp, up[1] * cp - h[1] * sp, up[2] * cp - h[2] * sp];
    return {
      fwd: fwd,
      left: [left0[0] * cr + up0[0] * sr, left0[1] * cr + up0[1] * sr, left0[2] * cr + up0[2] * sr],
      up: [up0[0] * cr - left0[0] * sr, up0[1] * cr - left0[1] * sr, up0[2] * cr - left0[2] * sr],
      heading: h, left0: left0
    };
  }

  function createState(world) {
    var A = world.airport;
    var p = world.airportPoint(A.start.along, A.start.across, A.elevation + A.slab + P.gear);
    var l = Math.sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]);
    return {
      x: p[0], y: p[1], z: p[2], vx: 0, vy: 0, vz: 0,
      hx: A.fwd[0], hy: A.fwd[1], hz: A.fwd[2],
      pitch: 0, roll: 0,
      throttle: 0,
      onGround: true,
      phase: "parked",          // parked | rollout | airborne | landing | landed | crashed
      tookOff: false,
      landed: false,
      crashed: null,            // { reason, model }
      touchdownVs: null,
      touchdownQuality: null,
      airborneTime: 0,
      flightTime: 0,
      distance: 0,
      maxAlt: 0,
      maxSpeed: 0,
      speed: 0, agl: 0, vs: 0, aoa: 0, stall: false, ceiling: false, altitude: 0,
      events: []
    };
  }

  function liftCoef(aoa) {
    var cl = P.CL0 + P.CLA * aoa;
    if (aoa > P.AOA_STALL) cl = P.CLMAX * Math.max(0.3, 1 - (aoa - P.AOA_STALL) * 2.2);
    return clamp(cl, -0.6, P.CLMAX);
  }

  function dragCoef(cl, aoa) {
    return P.CD0 + P.K * cl * cl + P.CD_STALL * Math.max(0, aoa - P.AOA_STALL);
  }

  function crash(s, reason, model) {
    s.crashed = { reason: reason, model: model || null };
    s.phase = "crashed";
    s.onGround = false;
    s.throttle = 0;
    s.vx = s.vy = s.vz = 0;
    s.speed = 0; s.vs = 0;
    s.events.push({ type: "crash", reason: reason, model: model || null });
  }

  /**
   * 推进一步。
   * @param {object} s     createState() 的状态（原地修改）
   * @param {object} input { pitch:-1..1(正=抬头), roll:-1..1(正=右滚), yaw:-1..1(正=右偏), throttle:0..1, brake:bool, assist?:bool }
   * @param {object} world world.js 的世界对象
   * @param {number} dt    秒
   */
  function step(s, input, world, dt) {
    if (s.crashed) return s;
    var R = world.terrain.R;
    var up = upOf(s);
    reorth(s, up);
    var speed = Math.sqrt(s.vx * s.vx + s.vy * s.vy + s.vz * s.vz);
    var thr = clamp(input.throttle === undefined ? s.throttle : input.throttle, 0, 1);
    s.throttle = thr;
    var thrust = thr * P.thrustMax * Math.max(0, 1 - speed / P.vProp);
    var radius = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z);
    s.altitude = radius - R;

    if (s.onGround) {
      var g = world.groundAt(s.x, s.y, s.z);
      var along = s.vx * s.hx + s.vy * s.hy + s.vz * s.hz;
      var clG = liftCoef(s.pitch);
      var dragG = P.KL * along * along * dragCoef(clG, s.pitch);
      var fric = P.friction * (g.kind === "land" ? P.roughFriction : 1);
      var acc = thrust * Math.cos(s.pitch) - dragG - fric - (input.brake ? P.brake : 0);
      along += acc * dt;
      if (along < 0) along = 0;
      s.vx = s.hx * along; s.vy = s.hy * along; s.vz = s.hz * along;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
      s.speed = along;
      // 位置已经前移：径向 up 与地面高度必须按新位置重算。
      // 若沿用本步开头（移动前）的 up，下面「贴地」那一步会把切向位移整个抹掉，飞机原地不动。
      up = upOf(s);
      g = world.groundAt(s.x, s.y, s.z);

      var steer = ((input.yaw || 0) + (input.roll || 0) * 0.8) * 0.9 * clamp(along / 6, 0, 1);
      if (steer) rotateHeading(s, up, -steer * dt);   // 正 = 向右转（从上方看顺时针）
      s.roll += (0 - s.roll) * Math.min(1, 6 * dt);
      var rotAuth = clamp((along - 14) / 14, 0, 1);
      var pin = input.pitch || 0;
      s.pitch += (pin > 0 ? pin * 0.5 * rotAuth : pin * 0.8) * dt;
      s.pitch = clamp(s.pitch, -0.03, 0.22);

      var liftG = P.KL * along * along * clG;
      if (liftG * Math.cos(s.roll) > G && s.pitch > 0.02) {
        s.onGround = false;
        s.vx += up[0] * 0.6; s.vy += up[1] * 0.6; s.vz += up[2] * 0.6;
        s.phase = "airborne";
        s.events.push({ type: "liftoff" });
      } else {
        var rr = g.y + P.gear;
        s.x = up[0] * rr; s.y = up[1] * rr; s.z = up[2] * rr;
        s.agl = 0;
        if (s.phase === "parked" && along > 0.5) s.phase = "rollout";
        if (s.phase === "landing" && along < 0.6) {
          if (g.kind === "runway") {
            s.landed = true;
            s.phase = "landed";
            s.events.push({ type: "landed" });
          } else {
            s.phase = "parked";
            s.events.push({ type: "stopped", kind: g.kind });
          }
        }
        if (s.phase === "landed" && along > 3) { s.landed = false; s.phase = "rollout"; }
        if (s.phase === "rollout" && along < 0.3 && thr < 0.05) s.phase = "parked";
      }
      s.vs = 0;
      s.aoa = s.pitch;
      s.stall = false;
      s.distance += along * dt;
      if (s.speed > s.maxSpeed) s.maxSpeed = s.speed;
      return s;
    }

    /* ---------------- 空中 ---------------- */
    var b = basis(s, up);
    var vf = s.vx * b.fwd[0] + s.vy * b.fwd[1] + s.vz * b.fwd[2];
    var vu = s.vx * b.up[0] + s.vy * b.up[1] + s.vz * b.up[2];
    var vl = s.vx * b.left[0] + s.vy * b.left[1] + s.vz * b.left[2];
    var aoa = speed > 1 ? Math.atan2(-vu, vf) : 0;
    var beta = speed > 1 ? Math.atan2(vl, vf) : 0;
    var cl = liftCoef(aoa);
    // 升限：超过后升力逐渐消失，飞机自己掉下来
    var liftScale = s.altitude > P.ceiling ? clamp(1 - (s.altitude - P.ceiling) / 200, 0, 1) : 1;
    s.ceiling = s.altitude > P.ceiling;
    var lift = P.KL * speed * speed * cl * liftScale;
    // 收油门（thr < 0.05）时螺旋桨变成风车：额外一份阻力，否则光靠机体阻力在下滑道上几乎减不下速度
    var drag = P.KL * speed * speed * (dragCoef(cl, aoa) + (thr < 0.05 ? P.CD_IDLE : 0));
    var ux = b.up[0], uy = b.up[1], uz = b.up[2];
    if (speed > 1) {
      var vx = s.vx / speed, vy = s.vy / speed, vz = s.vz / speed;
      var dt2 = ux * vx + uy * vy + uz * vz;
      ux -= vx * dt2; uy -= vy * dt2; uz -= vz * dt2;
      var ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
      ux /= ul; uy /= ul; uz /= ul;
    }
    var side = P.sideK * speed * vl;
    var dvx = speed > 1 ? drag * s.vx / speed : 0;
    var dvy = speed > 1 ? drag * s.vy / speed : 0;
    var dvz = speed > 1 ? drag * s.vz / speed : 0;
    s.vx += (thrust * b.fwd[0] + lift * ux - dvx - side * b.left[0] - G * up[0]) * dt;
    s.vy += (thrust * b.fwd[1] + lift * uy - dvy - side * b.left[1] - G * up[1]) * dt;
    s.vz += (thrust * b.fwd[2] + lift * uz - dvz - side * b.left[2] - G * up[2]) * dt;
    s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;

    var auth = clamp(speed / 28, 0, 1);
    var vr = s.vx * up[0] + s.vy * up[1] + s.vz * up[2];         // 径向速度
    var gamma = speed > 1 ? Math.asin(clamp(vr / speed, -1, 1)) : 0;
    var bankCos = Math.max(0.35, Math.cos(s.roll));
    var clTrim = clamp(G / (P.KL * Math.max(speed, 1) * Math.max(speed, 1) * bankCos), -0.3, P.CLMAX);
    var aoaTrim = (clTrim - P.CL0) / P.CLA;
    var gammaTarget = speed < P.vStall * 1.2 ? -0.22 : 0;
    var pin2 = input.pitch || 0, rin = input.roll || 0, yin = input.yaw || 0;
    // 低空地形规避（自动驾驶进近 / 拉平时会传 assist:false 关掉）
    var gNow = world.groundAt(s.x, s.y, s.z);
    var ahead4 = world.groundAt(s.x + s.vx * 4, s.y + s.vy * 4, s.z + s.vz * 4);
    var paved = gNow.kind === "runway" || gNow.kind === "apron" || ahead4.kind === "runway" || ahead4.kind === "apron";
    if (input.assist !== false && speed > 5 && pin2 > -0.2) {
      if (!paved) {
        var need = ahead4.y + 18 - (radius - P.gear);
        if (need > 0) gammaTarget = Math.max(gammaTarget, clamp(need / (speed * 4), 0, 0.3));
      }
      // 离地后或低空平飞时保持一个小的爬升角，避免贴着地面飞（正在下降进近时不介入）。
      // 跑道 / 停机坪上方平时不介入（免得顶住拉平），但起飞爬升段必须介入：
      // 否则离地后会在跑道上空 3~5 m 处平飘十几秒、迟迟判不了「起飞」。
      // 判据是「还没判定起飞 且 油门还推着」——收油门降落时不会触发。
      if (vr > -1 && s.agl < 50 && (!paved || (!s.tookOff && thr > 0.3))) gammaTarget = Math.max(gammaTarget, 0.1);
    }
    var aoaCmd = clamp(aoaTrim + P.pathGain * (gammaTarget - gamma), -0.12, P.AOA_STALL * 0.95);
    var pitchTarget = gamma + aoaCmd;
    var pullFade = pin2 > 0 ? clamp((P.AOA_STALL - aoa) / (0.4 * P.AOA_STALL), 0, 1) : 1;
    var stabAuth = Math.max(auth, 0.4);
    var pitchRate = pin2 * pullFade * P.pitchRate * auth + (pitchTarget - s.pitch) * P.pitchStab * stabAuth;
    var gammaRate = s._gammaPrev === undefined ? 0 : (gamma - s._gammaPrev) / dt;
    s._gammaPrev = gamma;
    pitchRate -= P.gammaDamp * clamp(gammaRate, -0.6, 0.6);
    var rollRate = rin * P.rollRate * auth - (Math.abs(rin) < 0.05 ? s.roll * P.rollLevel : 0);
    var yawRate = yin * P.yawRate * auth + G * Math.tan(s.roll) / Math.max(speed, 18) - P.weather * beta * auth;

    s.pitch = clamp(s.pitch + pitchRate * dt, -P.maxPitch, P.maxPitch);
    s.roll = clamp(s.roll + rollRate * dt, -P.maxRoll, P.maxRoll);
    if (yawRate) rotateHeading(s, up, -yawRate * dt);

    speed = Math.sqrt(s.vx * s.vx + s.vy * s.vy + s.vz * s.vz);
    up = upOf(s);
    s.speed = speed;
    s.vs = s.vx * up[0] + s.vy * up[1] + s.vz * up[2];
    s.aoa = aoa;
    s.stall = aoa > P.AOA_STALL * 0.92 || speed < P.vStall * 1.04;
    s.airborneTime += dt;
    if (s.tookOff) s.flightTime += dt;
    s.distance += speed * dt;
    if (speed > s.maxSpeed) s.maxSpeed = speed;

    var g2 = world.groundAt(s.x, s.y, s.z);
    s.agl = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z) - P.gear - g2.y;
    if (s.agl > s.maxAlt) s.maxAlt = s.agl;
    if (!s.tookOff && s.agl > 12) {
      s.tookOff = true;
      s.events.push({ type: "takeoff" });
    }

    var hit = world.obstacleAt(s.x, s.y, s.z);
    if (hit) { crash(s, "撞上障碍物", hit); return s; }

    if (s.agl <= 0) {
      var sink = -s.vs;
      var ahead = world.groundAt(s.x + s.vx * 0.35, s.y + s.vy * 0.35, s.z + s.vz * 0.35);
      if (g2.kind === "water") { crash(s, "坠入水中"); return s; }
      if (sink > P.sinkCrash) { crash(s, "接地过重"); return s; }
      if (Math.abs(s.roll) > P.rollCrash) { crash(s, "机翼触地"); return s; }
      if (s.pitch < P.pitchCrash) { crash(s, "机头触地"); return s; }
      if (ahead.y - g2.y > P.wallCrash && speed > 15) { crash(s, "撞山"); return s; }

      s.onGround = true;
      var rg = g2.y + P.gear;
      s.x = up[0] * rg; s.y = up[1] * rg; s.z = up[2] * rg;
      s.vx -= up[0] * s.vs; s.vy -= up[1] * s.vs; s.vz -= up[2] * s.vs;   // 去掉径向分量
      s.touchdownVs = sink;
      s.touchdownQuality = sink < 1.5 ? "完美" : (sink < 3 ? "良好" : (sink < 5 ? "一般" : "粗暴"));
      s.phase = "landing";
      s.events.push({ type: "touchdown", vs: sink, quality: s.touchdownQuality, kind: g2.kind });
    }
    return s;
  }

  /** 航向（度，0 = 北，90 = 东）；以「北极」轴为基准，极点附近无意义 */
  function headingDeg(s) {
    var fr = W.frameAt(s.x, s.y, s.z);
    var e = s.hx * fr.east[0] + s.hy * fr.east[1] + s.hz * fr.east[2];
    var n = s.hx * fr.north[0] + s.hy * fr.north[1] + s.hz * fr.north[2];
    return (Math.atan2(e, n) / DEG + 360) % 360;
  }

  /** 相对机场跑道中心的距离与方位（度） */
  function airportBearing(s, world) {
    var c = world.runwayEnds().center;
    var dx = c[0] - s.x, dy = c[1] - s.y, dz = c[2] - s.z;
    var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    var up = upOf(s);
    var fr = W.frameAt(s.x, s.y, s.z);
    var k = dx * up[0] + dy * up[1] + dz * up[2];
    var tx = dx - up[0] * k, ty = dy - up[1] * k, tz = dz - up[2] * k;
    var e = tx * fr.east[0] + ty * fr.east[1] + tz * fr.east[2];
    var n = tx * fr.north[0] + ty * fr.north[1] + tz * fr.north[2];
    return { distance: dist, bearing: (Math.atan2(e, n) / DEG + 360) % 360 };
  }

  /** 飞行状态文字（HUD 用） */
  function statusText(s) {
    if (s.crashed) return "坠毁 · " + s.crashed.reason;
    if (s.phase === "landed") return "降落完成";
    if (s.onGround) {
      if (s.phase === "parked") return s.tookOff ? "已停稳" : "停机待命";
      if (s.phase === "landing") return "接地滑跑";
      return "起飞滑跑";
    }
    if (s.ceiling) return "已达升限";
    if (s.stall) return "失速警告";
    if (!s.tookOff) return "离地爬升";
    if (s.agl < 60 && s.vs < -0.5) return "进近";
    if (s.vs > 3) return "爬升";
    if (s.vs < -3) return "下降";
    return "巡航";
  }

  return {
    G: G, P: P, DEG: DEG,
    createState: createState, step: step, basis: basis, upOf: upOf,
    liftCoef: liftCoef, dragCoef: dragCoef,
    headingDeg: headingDeg, airportBearing: airportBearing, statusText: statusText
  };
});
