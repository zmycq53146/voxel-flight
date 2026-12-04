/*!
 * effects.js · 特效层（three.js，固定对象池，运行期零分配）
 *
 * 池：additive（火花 / 火焰，叠加混合）、smoke（半透明烟）、debris（受光碎片）。
 * 粒子受「指向球心」的重力影响（球面世界），颜色用实例色，寿命结束时缩到 0 消失。
 * 另外提供两盏可复用的点光源做闪光，以及一个镜头抖动量。
 */
(function (root) {
  "use strict";

  function Pool(THREE, scene, count, material, geo) {
    this.count = count;
    this.mesh = new THREE.InstancedMesh(geo, material, count);
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.pos = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);
    this.col = new Float32Array(count * 3);
    this.life = new Float32Array(count);
    this.max = new Float32Array(count);
    this.size = new Float32Array(count);
    this.grow = new Float32Array(count);
    this.cursor = 0;
    this.alive = 0;
    var m = new THREE.Matrix4();
    var c = new THREE.Color(0, 0, 0);
    for (var i = 0; i < count; i++) {
      m.makeScale(0, 0, 0);
      this.mesh.setMatrixAt(i, m);
      this.mesh.setColorAt(i, c);
    }
    scene.add(this.mesh);
  }

  Pool.prototype.spawn = function (x, y, z, vx, vy, vz, life, size, grow, r, g, b) {
    var i = this.cursor;
    this.cursor = (this.cursor + 1) % this.count;
    var o = i * 3;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.vel[o] = vx; this.vel[o + 1] = vy; this.vel[o + 2] = vz;
    this.col[o] = r; this.col[o + 1] = g; this.col[o + 2] = b;
    this.life[i] = life; this.max[i] = life; this.size[i] = size; this.grow[i] = grow;
  };

  Pool.prototype.update = function (THREE, dt, gravity, drag) {
    var m = new THREE.Matrix4();
    var c = new THREE.Color();
    var alive = 0;
    for (var i = 0; i < this.count; i++) {
      if (this.life[i] <= 0) continue;
      var o = i * 3;
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        m.makeScale(0, 0, 0);
        this.mesh.setMatrixAt(i, m);
        continue;
      }
      alive++;
      var px = this.pos[o], py = this.pos[o + 1], pz = this.pos[o + 2];
      var l = Math.sqrt(px * px + py * py + pz * pz) || 1;
      // 重力指向球心
      this.vel[o] -= (px / l) * gravity * dt;
      this.vel[o + 1] -= (py / l) * gravity * dt;
      this.vel[o + 2] -= (pz / l) * gravity * dt;
      var k = Math.max(0, 1 - drag * dt);
      this.vel[o] *= k; this.vel[o + 1] *= k; this.vel[o + 2] *= k;
      this.pos[o] += this.vel[o] * dt;
      this.pos[o + 1] += this.vel[o + 1] * dt;
      this.pos[o + 2] += this.vel[o + 2] * dt;
      var t = 1 - this.life[i] / this.max[i];           // 0 → 1
      var s = (this.size[i] + this.grow[i] * t) * (t > 0.7 ? (1 - t) / 0.3 : 1);
      m.makeScale(s, s, s);
      m.setPosition(this.pos[o], this.pos[o + 1], this.pos[o + 2]);
      this.mesh.setMatrixAt(i, m);
      // 叠加池：颜色随寿命变暗即「淡出」；烟：颜色略微变亮
      var f = this.fade ? (1 - t) : 1;
      c.setRGB(this.col[o] * f, this.col[o + 1] * f, this.col[o + 2] * f);
      this.mesh.setColorAt(i, c);
    }
    if (alive || this.alive) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    }
    this.alive = alive;
    this.mesh.visible = alive > 0;
  };

  function create(THREE, scene) {
    var box = new THREE.BoxGeometry(1, 1, 1);
    var additive = new Pool(THREE, scene, 420,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }), box);
    additive.fade = true;
    additive.mesh.renderOrder = 6;
    var smoke = new Pool(THREE, scene, 420,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false }), box);
    smoke.mesh.renderOrder = 5;
    var debris = new Pool(THREE, scene, 140,
      new THREE.MeshLambertMaterial({ color: 0xffffff }), box);
    debris.fade = false;

    var lights = [];
    for (var i = 0; i < 2; i++) {
      // 物理光照下点光源按 1/d 衰减（renderer.physicallyCorrectLights = true），
      // 强度要比旧的「线性截断衰减」大一档：近处不过曝，50~100 m 外仍能照亮地表
      var pl = new THREE.PointLight(0xffb060, 0, 400, 1.0);
      pl.userData = { life: 0, max: 1, peak: 0 };
      scene.add(pl);
      lights.push(pl);
    }

    var api = {
      shake: 0,
      pools: { additive: additive, smoke: smoke, debris: debris },
      /** 机枪枪口火花 */
      muzzle: function (p, dir, vx, vy, vz) {
        for (var k = 0; k < 4; k++) {
          var s = 30 + Math.random() * 50;
          additive.spawn(p[0], p[1], p[2],
            vx + dir[0] * s + (Math.random() - 0.5) * 22, vy + dir[1] * s + (Math.random() - 0.5) * 22, vz + dir[2] * s + (Math.random() - 0.5) * 22,
            0.14 + Math.random() * 0.12, 1.3, 0.8, 1.0, 0.85, 0.4);
        }
        api.flash(p, 1.6, 0.08);
        api.shake = Math.max(api.shake, 0.2);
      },
      /** 子弹命中：火花 + 小股烟 */
      spark: function (p, n) {
        for (var k = 0; k < 14; k++) {
          var s = 14 + Math.random() * 30;
          additive.spawn(p[0], p[1], p[2],
            n[0] * s + (Math.random() - 0.5) * 34, n[1] * s + (Math.random() - 0.5) * 34, n[2] * s + (Math.random() - 0.5) * 34,
            0.3 + Math.random() * 0.4, 1.2, 0.5, 1.0, 0.78, 0.32);
        }
        for (var j = 0; j < 5; j++) {
          smoke.spawn(p[0], p[1], p[2], n[0] * 6 + (Math.random() - 0.5) * 8, n[1] * 6 + (Math.random() - 0.5) * 8, n[2] * 6 + (Math.random() - 0.5) * 8,
            0.8 + Math.random() * 0.6, 1.6, 4.0, 0.55, 0.55, 0.55);
        }
      },
      /** 导弹尾焰 + 尾烟（每帧调用） */
      trail: function (p, dir, speed) {
        additive.spawn(p[0] - dir[0] * 3, p[1] - dir[1] * 3, p[2] - dir[2] * 3,
          -dir[0] * 24 + (Math.random() - 0.5) * 8, -dir[1] * 24 + (Math.random() - 0.5) * 8, -dir[2] * 24 + (Math.random() - 0.5) * 8,
          0.2, 2.2, 1.0, 1.0, 0.62, 0.22);
        smoke.spawn(p[0] - dir[0] * 4, p[1] - dir[1] * 4, p[2] - dir[2] * 4,
          (Math.random() - 0.5) * 5, (Math.random() - 0.5) * 5, (Math.random() - 0.5) * 5,
          1.1 + Math.random() * 0.6, 1.8, 4.5, 0.8, 0.8, 0.82);
      },
      /** 导弹发射：尾部喷火 + 抖动 */
      launch: function (p, dir, vx, vy, vz) {
        for (var k = 0; k < 14; k++) {
          additive.spawn(p[0], p[1], p[2],
            vx - dir[0] * (20 + Math.random() * 40) + (Math.random() - 0.5) * 18,
            vy - dir[1] * (20 + Math.random() * 40) + (Math.random() - 0.5) * 18,
            vz - dir[2] * (20 + Math.random() * 40) + (Math.random() - 0.5) * 18,
            0.3 + Math.random() * 0.25, 2.0, 1.6, 1.0, 0.7, 0.25);
        }
        api.flash(p, 2.6, 0.2);
        api.shake = Math.max(api.shake, 0.5);
      },
      /** 爆炸：火球 + 烟 + 碎片 + 闪光 + 抖动 */
      explode: function (p, scale) {
        var s = scale || 1;
        for (var k = 0; k < 30; k++) {
          var sp = 14 + Math.random() * 34;
          var ax = Math.random() * 2 - 1, ay = Math.random() * 2 - 1, az = Math.random() * 2 - 1;
          var al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
          additive.spawn(p[0], p[1], p[2], ax / al * sp, ay / al * sp, az / al * sp,
            0.4 + Math.random() * 0.5, 3.0 * s, 6 * s, 0.85, 0.42 + Math.random() * 0.22, 0.1);
        }
        for (var j = 0; j < 24; j++) {
          var sp2 = 5 + Math.random() * 16;
          var bx = Math.random() * 2 - 1, by = Math.random() * 2 - 1, bz = Math.random() * 2 - 1;
          var bl = Math.sqrt(bx * bx + by * by + bz * bz) || 1;
          smoke.spawn(p[0] + bx * 4, p[1] + by * 4, p[2] + bz * 4, bx / bl * sp2, by / bl * sp2, bz / bl * sp2,
            1.6 + Math.random() * 1.4, 3.0 * s, 7 * s, 0.3 + Math.random() * 0.18, 0.3, 0.32);
        }
        for (var d = 0; d < 18; d++) {
          var sp3 = 25 + Math.random() * 50;
          var cx = Math.random() * 2 - 1, cy = Math.random() * 2 - 1, cz = Math.random() * 2 - 1;
          var cl = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
          debris.spawn(p[0], p[1], p[2], cx / cl * sp3, cy / cl * sp3, cz / cl * sp3,
            1.4 + Math.random() * 1.2, 1.0 + Math.random() * 1.0, 0, 0.85, 0.3, 0.2);
        }
        api.flash(p, 7 * s, 0.6);
        api.shake = Math.max(api.shake, 1.0);
      },
      /** 靶标被击落：额外的红白碎片 */
      burst: function (p) {
        for (var k = 0; k < 14; k++) {
          var sp = 18 + Math.random() * 30;
          var ax = Math.random() * 2 - 1, ay = Math.random() * 2 - 1, az = Math.random() * 2 - 1;
          var al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
          var white = k % 2 === 0;
          debris.spawn(p[0], p[1], p[2], ax / al * sp, ay / al * sp, az / al * sp,
            1.4 + Math.random() * 1.0, 1.1, 0, white ? 0.95 : 0.85, white ? 0.95 : 0.2, white ? 0.95 : 0.18);
        }
      },
      flash: function (p, intensity, duration) {
        var best = lights[0];
        for (var k = 1; k < lights.length; k++) if (lights[k].userData.life <= 0) { best = lights[k]; break; }
        best.position.set(p[0], p[1], p[2]);
        best.userData.life = duration;
        best.userData.max = duration;
        // 物理光照按 1/d 衰减：峰值乘 12 才和旧的线性衰减观感相当
        best.userData.peak = intensity * 12;
      },
      update: function (dt) {
        additive.update(THREE, dt, 6, 1.2);
        smoke.update(THREE, dt, -1.5, 0.9);   // 烟微微上浮（负重力 = 远离球心）
        debris.update(THREE, dt, 16, 0.25);
        for (var k = 0; k < lights.length; k++) {
          var u = lights[k].userData;
          if (u.life > 0) {
            u.life -= dt;
            lights[k].intensity = Math.min(90, u.peak * Math.max(0, u.life / u.max) * 0.8);
          } else if (lights[k].intensity !== 0) {
            lights[k].intensity = 0;
          }
        }
        api.shake = Math.max(0, api.shake - dt * 2.2);
      }
    };
    return api;
  }

  root.VoxelEffects = { create: create };
})(typeof self !== "undefined" ? self : this);
