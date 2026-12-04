/*!
 * weapons.js · 机枪 / 导弹 / 靶标（纯逻辑，零依赖，不碰 DOM）
 *
 * 只负责「发生了什么」：生成弹药、推进弹道、判定命中、产出事件。
 * 特效（火花、尾焰、爆炸、烟雾、镜头抖动）由 app.js 的特效层按事件播放。
 *
 * 事件类型：
 *   muzzle       机枪开火（枪口位置 + 方向）
 *   missileLaunch 导弹发射
 *   spark        子弹命中地面 / 障碍物（位置 + 法线方向 + 命中物）
 *   explode      导弹爆炸（位置 + 规模）
 *   targetDown   靶标被击落（id + 位置）
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(require("./flight.js"));
  else root.VoxelWeapons = factory(root.VoxelFlight);
})(typeof self !== "undefined" ? self : this, function (F) {
  "use strict";

  var CFG = {
    maxBullets: 48,
    gunInterval: 0.085,     // 机枪射速（约 12 发/秒）
    bulletSpeed: 420,
    bulletLife: 1.5,
    bulletHitRadius: 2.0,
    maxMissiles: 6,
    missileInterval: 0.9,
    missileCount: 8,        // 载弹量（降落 / 重置时补满）
    missileSpeed0: 30,
    missileSpeed: 170,
    missileAccel: 130,
    missileLife: 9,
    missileTurn: 1.7,       // 导弹转向速率（rad/s）
    missileCone: 0.5,       // 锁定锥角（弧度）
    missileRange: 900,
    fuseRadius: 9,
    blastRadius: 26
  };

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) {
    var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }

  function create(world) {
    return {
      bullets: [],
      missiles: [],
      gunTimer: 0,
      missileTimer: 0,
      missilesLeft: CFG.missileCount,
      shots: 0,
      hits: 0,
      targetsDown: 0,
      events: [],
      muzzleSide: 1
    };
  }

  function refill(w) {
    w.missilesLeft = CFG.missileCount;
  }

  /** 在视野锥内找最近的存活靶标；没有则返回 null */
  function lockTarget(w, world, pos, dir) {
    var best = null, bestScore = Infinity;
    for (var i = 0; i < world.targets.length; i++) {
      var t = world.targets[i];
      if (!t.alive) continue;
      var dx = t.pos[0] - pos[0], dy = t.pos[1] - pos[1], dz = t.pos[2] - pos[2];
      var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist > CFG.missileRange || dist < 1) continue;
      var cos = (dx * dir[0] + dy * dir[1] + dz * dir[2]) / dist;
      if (cos < Math.cos(CFG.missileCone)) continue;
      var score = dist * (2 - cos);
      if (score < bestScore) { bestScore = score; best = t; }
    }
    return best;
  }

  function downTarget(w, world, t, cause) {
    t.alive = false;
    w.targetsDown++;
    w.hits++;
    w.events.push({ type: "targetDown", id: t.id, pos: t.pos.slice(), cause: cause });
  }

  /**
   * 推进一步。
   * @param {object} w     create() 的武器状态
   * @param {object} s     飞行状态（flight.js）
   * @param {object} input { fire:bool, missile:bool }
   */
  function update(w, s, input, world, dt) {
    var up = F.upOf(s);
    var b = F.basis(s, up);
    w.gunTimer = Math.max(0, w.gunTimer - dt);
    w.missileTimer = Math.max(0, w.missileTimer - dt);

    if (!s.crashed) {
      tryFire(w, s, b, input);
      // 导弹
      if (w.missileTimer <= 0 && w.missilesLeft > 0 && w.missiles.length < CFG.maxMissiles && input && input.missile) {
        var side = w.missiles.length % 2 ? 1 : -1;
        var mpos = [
          s.x + b.fwd[0] * 2.5 + b.left[0] * 3.2 * side - b.up[0] * 0.9,
          s.y + b.fwd[1] * 2.5 + b.left[1] * 3.2 * side - b.up[1] * 0.9,
          s.z + b.fwd[2] * 2.5 + b.left[2] * 3.2 * side - b.up[2] * 0.9
        ];
        var lock = lockTarget(w, world, mpos, b.fwd);
        w.missiles.push({
          x: mpos[0], y: mpos[1], z: mpos[2],
          vx: s.vx + b.fwd[0] * CFG.missileSpeed0, vy: s.vy + b.fwd[1] * CFG.missileSpeed0, vz: s.vz + b.fwd[2] * CFG.missileSpeed0,
          dir: b.fwd.slice(), speed: Math.max(CFG.missileSpeed0, s.speed + CFG.missileSpeed0 * 0.5),
          life: CFG.missileLife, age: 0, target: lock ? lock.id : -1
        });
        w.missilesLeft--;
        w.missileTimer = CFG.missileInterval;
        w.events.push({ type: "missileLaunch", pos: mpos, locked: lock !== null });
      }
    }

    /* ---------- 子弹 ---------- */
    for (var i = w.bullets.length - 1; i >= 0; i--) {
      var bl = w.bullets[i];
      bl.x += bl.vx * dt; bl.y += bl.vy * dt; bl.z += bl.vz * dt;
      bl.life -= dt;
      var removed = false;
      for (var k = 0; k < world.targets.length; k++) {
        var t = world.targets[k];
        if (!t.alive) continue;
        var dx = t.pos[0] - bl.x, dy = t.pos[1] - bl.y, dz = t.pos[2] - bl.z;
        if (dx * dx + dy * dy + dz * dz < (t.radius + CFG.bulletHitRadius) * (t.radius + CFG.bulletHitRadius)) {
          downTarget(w, world, t, "gun");
          removed = true;
          break;
        }
      }
      if (!removed) {
        var g = world.groundAt(bl.x, bl.y, bl.z);
        var r = Math.sqrt(bl.x * bl.x + bl.y * bl.y + bl.z * bl.z);
        var ob = world.obstacleAt(bl.x, bl.y, bl.z);
        if (r <= g.y || ob) {
          var nrm = norm([bl.x, bl.y, bl.z]);
          w.events.push({ type: "spark", pos: [bl.x, bl.y, bl.z], normal: nrm, hit: ob || g.kind });
          if (ob) w.hits++;
          removed = true;
        }
      }
      if (removed || bl.life <= 0) w.bullets.splice(i, 1);
    }

    /* ---------- 导弹 ---------- */
    for (var m = w.missiles.length - 1; m >= 0; m--) {
      var ms = w.missiles[m];
      ms.age += dt;
      ms.life -= dt;
      ms.speed = Math.min(CFG.missileSpeed, ms.speed + CFG.missileAccel * dt);
      var tgt = ms.target >= 0 ? world.targets[ms.target] : null;
      if (tgt && !tgt.alive) { tgt = null; ms.target = -1; }
      if (tgt) {
        var want = norm([tgt.pos[0] - ms.x, tgt.pos[1] - ms.y, tgt.pos[2] - ms.z]);
        var k2 = Math.min(1, CFG.missileTurn * dt);
        ms.dir = norm([
          ms.dir[0] + (want[0] - ms.dir[0]) * k2,
          ms.dir[1] + (want[1] - ms.dir[1]) * k2,
          ms.dir[2] + (want[2] - ms.dir[2]) * k2
        ]);
      }
      ms.vx = ms.dir[0] * ms.speed; ms.vy = ms.dir[1] * ms.speed; ms.vz = ms.dir[2] * ms.speed;
      ms.x += ms.vx * dt; ms.y += ms.vy * dt; ms.z += ms.vz * dt;
      var boom = ms.life <= 0;
      for (var q = 0; q < world.targets.length && !boom; q++) {
        var tt = world.targets[q];
        if (!tt.alive) continue;
        var ex = tt.pos[0] - ms.x, ey = tt.pos[1] - ms.y, ez = tt.pos[2] - ms.z;
        if (ex * ex + ey * ey + ez * ez < (tt.radius + CFG.fuseRadius) * (tt.radius + CFG.fuseRadius)) boom = true;
      }
      var gm = world.groundAt(ms.x, ms.y, ms.z);
      var rm = Math.sqrt(ms.x * ms.x + ms.y * ms.y + ms.z * ms.z);
      if (rm <= gm.y + 0.5 || world.obstacleAt(ms.x, ms.y, ms.z)) boom = true;
      if (boom) {
        w.events.push({ type: "explode", pos: [ms.x, ms.y, ms.z], scale: 1 });
        for (var z = 0; z < world.targets.length; z++) {
          var tz = world.targets[z];
          if (!tz.alive) continue;
          var fx = tz.pos[0] - ms.x, fy = tz.pos[1] - ms.y, fz = tz.pos[2] - ms.z;
          if (fx * fx + fy * fy + fz * fz < CFG.blastRadius * CFG.blastRadius) downTarget(w, world, tz, "missile");
        }
        w.missiles.splice(m, 1);
      }
    }
  }

  function tryFire(w, s, b, input) {
    if (!(input && input.fire)) return false;
    if (w.gunTimer > 0 || w.bullets.length >= CFG.maxBullets) return false;
    w.gunTimer = CFG.gunInterval;
    w.muzzleSide = -w.muzzleSide;
    var off = 1.4 * w.muzzleSide;
    var p = [
      s.x + b.fwd[0] * 5.4 + b.left[0] * off - b.up[0] * 0.2,
      s.y + b.fwd[1] * 5.4 + b.left[1] * off - b.up[1] * 0.2,
      s.z + b.fwd[2] * 5.4 + b.left[2] * off - b.up[2] * 0.2
    ];
    // 轻微散布
    var jx = (hashish(w.shots * 3 + 1) - 0.5) * 0.012;
    var jy = (hashish(w.shots * 3 + 2) - 0.5) * 0.012;
    var dir = norm([
      b.fwd[0] + b.left[0] * jx + b.up[0] * jy,
      b.fwd[1] + b.left[1] * jx + b.up[1] * jy,
      b.fwd[2] + b.left[2] * jx + b.up[2] * jy
    ]);
    w.bullets.push({
      x: p[0], y: p[1], z: p[2],
      vx: s.vx + dir[0] * CFG.bulletSpeed, vy: s.vy + dir[1] * CFG.bulletSpeed, vz: s.vz + dir[2] * CFG.bulletSpeed,
      dir: dir, life: CFG.bulletLife
    });
    w.shots++;
    w.events.push({ type: "muzzle", pos: p, dir: dir });
    return true;
  }

  function hashish(n) {
    var h = Math.imul(n | 0, 374761393);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  return { CFG: CFG, create: create, update: update, refill: refill, lockTarget: lockTarget };
});
