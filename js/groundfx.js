/*!
 * groundfx.js · 贴地 / 贴水互动特效（three.js r128）
 *
 * 全部按「离地高度 + 速度 + 地表类型」连续调制强度，低空才有、高空归零：
 *   - 地面扬尘：草地 / 沙地 / 雪地低空掠过或滑跑时，机尾下方扬起一串尘团（颜色取地表色）
 *   - 水面水花：贴近水面时水面被吹起白雾
 *   - 水面涟漪：定期在飞机正下方水面投下一圈向外扩散的环（写进水面着色器的 uRipple）
 *   - 下洗气流：贴近水面时把水面压出凹坑与环形波（uWashPos / uWashAmp）
 *   - 翼尖涡流：大迎角 / 急转时两侧翼尖拉出白色涡带；潮湿天气更容易凝结
 *   - 机尾尾迹：低空高速时尾部一条淡气流带
 *   - 接触阴影：贴地时正下方一块柔和暗斑（阴天太阳阴影很淡时仍有「接地感」）
 *   - 气流抖动：贴地高速时给镜头一点低频抖动（独立通道，不污染爆炸抖动）
 *
 * 性能：粒子与尾迹都是固定容量的环形缓冲，运行期零分配；所有强度乘以 intensity（UI 可调）。
 */
(function (root) {
  "use strict";

  var THREE = root.THREE;
  var T = root.VoxelTerrain;

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function srgb2lin(c) { return Math.pow(c / 255, 2.2); }
  function norm(a) {
    var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  /** 确定性伪随机（不占用游戏的随机序列，验收可复现） */
  function rnd(i, salt) {
    var h = Math.imul(i | 0, 374761393) ^ Math.imul(salt | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  /* ---------------- 软粒子池 ---------------- */
  function ParticlePool(cap, glslShared, U, hasNoise3D, opts) {
    this.cap = cap;
    this.cursor = 0;
    this.alive = 0;
    this.pos = new Float32Array(cap * 3);
    this.vel = new Float32Array(cap * 3);
    this.col = new Float32Array(cap * 3);
    this.life = new Float32Array(cap);
    this.max = new Float32Array(cap);
    this.size0 = new Float32Array(cap);
    this.size1 = new Float32Array(cap);
    this.alpha0 = new Float32Array(cap);
    this.grav = new Float32Array(cap);
    this.drag = new Float32Array(cap);
    this.seed = new Float32Array(cap);

    var base = new THREE.PlaneGeometry(1, 1);
    var geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute("position", base.attributes.position);
    geo.setAttribute("uv", base.attributes.uv);
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.aCol = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);   // rgb + alpha
    this.aSize = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    this.aPos.setUsage(THREE.DynamicDrawUsage);
    this.aCol.setUsage(THREE.DynamicDrawUsage);
    this.aSize.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("iPos", this.aPos);
    geo.setAttribute("iCol", this.aCol);
    geo.setAttribute("iSize", this.aSize);
    geo.instanceCount = cap;
    this.geo = geo;

    var mat = new THREE.ShaderMaterial({
      defines: hasNoise3D ? { VF_NOISE3D: "" } : {},
      uniforms: {
        uNoise: U.uNoise, uTime: U.uTime, uSunDir: U.uSunDir, uSunColor: U.uSunColor, uSunPower: U.uSunPower,
        uSkyZenith: U.uSkyZenith, uSkyHorizon: U.uSkyHorizon, uFogColor: U.uFogColor, uSigma: U.uSigma,
        uFogFalloff: U.uFogFalloff, uPlanetR: U.uPlanetR, uCloudCover: U.uCloudCover, uCloudShadow: U.uCloudShadow,
        uWetness: U.uWetness, uWave: U.uWave, uUp: U.uUp,
        uLit: { value: opts.lit === undefined ? 1 : opts.lit }
      },
      vertexShader: [
        "attribute vec3 iPos; attribute vec4 iCol; attribute float iSize;",
        "varying vec2 vUv; varying vec4 vCol; varying vec3 vWorldPos;",
        "void main() {",
        "  vUv = uv; vCol = iCol;",
        "  vWorldPos = iPos;",
        "  vec4 mv = viewMatrix * vec4(iPos, 1.0);",
        "  mv.xy += position.xy * iSize;",
        "  gl_Position = projectionMatrix * mv;",
        "}"
      ].join("\n"),
      fragmentShader: [
        glslShared,
        "uniform float uLit;",
        "varying vec2 vUv; varying vec4 vCol; varying vec3 vWorldPos;",
        "void main() {",
        "  vec2 q = vUv - 0.5;",
        "  float r = length(q) * 2.0;",
        "  float a = smoothstep(1.0, 0.15, r);",
        "  if (a <= 0.002 || vCol.a <= 0.002) discard;",
        "  // 简易体积感：朝太阳一侧略亮",
        "  vec3 light = mix(vec3(1.0), uSunColor * uSunPower * 0.32 + uSkyHorizon * 0.55, uLit);",
        "  vec3 col = vCol.rgb * light;",
        "  col = mix(col, uFogColor, vfFogFactor(vWorldPos));",
        "  gl_FragColor = vec4(col, vCol.a * a);",
        "}"
      ].join("\n"),
      transparent: true, depthWrite: false, blending: THREE.NormalBlending, fog: false
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = opts.renderOrder || 8;
    this.mesh.visible = false;
  }

  ParticlePool.prototype.spawn = function (x, y, z, vx, vy, vz, life, s0, s1, alpha, r, g, b, grav, drag, seed) {
    var i = this.cursor;
    this.cursor = (this.cursor + 1) % this.cap;
    var o = i * 3;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.vel[o] = vx; this.vel[o + 1] = vy; this.vel[o + 2] = vz;
    this.col[o] = r; this.col[o + 1] = g; this.col[o + 2] = b;
    this.life[i] = life; this.max[i] = life;
    this.size0[i] = s0; this.size1[i] = s1;
    this.alpha0[i] = alpha;
    this.grav[i] = grav; this.drag[i] = drag;
    this.seed[i] = seed;
  };

  ParticlePool.prototype.update = function (dt, wind, up) {
    var alive = 0;
    var P = this.aPos.array, C = this.aCol.array, S = this.aSize.array;
    for (var i = 0; i < this.cap; i++) {
      if (this.life[i] <= 0) {
        if (S[i] !== 0) { S[i] = 0; C[i * 4 + 3] = 0; }
        continue;
      }
      this.life[i] -= dt;
      var o = i * 3;
      if (this.life[i] <= 0) { S[i] = 0; C[i * 4 + 3] = 0; continue; }
      alive++;
      // 重力指向球心；风把粒子往顺风方向带
      var px = this.pos[o], py = this.pos[o + 1], pz = this.pos[o + 2];
      var l = Math.sqrt(px * px + py * py + pz * pz) || 1;
      var gk = this.grav[i] * dt;
      this.vel[o] += -px / l * gk + wind[0] * dt * 0.9;
      this.vel[o + 1] += -py / l * gk + wind[1] * dt * 0.9;
      this.vel[o + 2] += -pz / l * gk + wind[2] * dt * 0.9;
      var k = Math.max(0, 1 - this.drag[i] * dt);
      this.vel[o] *= k; this.vel[o + 1] *= k; this.vel[o + 2] *= k;
      this.pos[o] += this.vel[o] * dt; this.pos[o + 1] += this.vel[o + 1] * dt; this.pos[o + 2] += this.vel[o + 2] * dt;
      var t = 1 - this.life[i] / this.max[i];
      var fadeIn = Math.min(1, t * 7);
      var fadeOut = t > 0.45 ? (1 - t) / 0.55 : 1;
      S[i] = this.size0[i] + (this.size1[i] - this.size0[i]) * (1 - (1 - t) * (1 - t));
      P[o] = this.pos[o]; P[o + 1] = this.pos[o + 1]; P[o + 2] = this.pos[o + 2];
      C[i * 4] = this.col[o]; C[i * 4 + 1] = this.col[o + 1]; C[i * 4 + 2] = this.col[o + 2];
      C[i * 4 + 3] = this.alpha0[i] * fadeIn * fadeOut;
    }
    this.alive = alive;
    this.mesh.visible = alive > 0;
    if (alive > 0 || this.dirty) {
      this.aPos.needsUpdate = true;
      this.aCol.needsUpdate = true;
      this.aSize.needsUpdate = true;
    }
    this.dirty = alive > 0;
  };

  /* ---------------- 尾迹带（相机朝向的带状网格） ---------------- */
  function Trail(segs, glslShared, U, hasNoise3D) {
    this.segs = segs;
    this.head = 0;
    this.pts = new Float32Array(segs * 3);
    this.dir = new Float32Array(segs * 3);
    this.str = new Float32Array(segs);      // 该点的强度（0 = 断点）
    this.count = 0;
    this.strength = 0;                      // 当前整体强度（0 时整条淡出）

    var base = new THREE.PlaneGeometry(1, 1, 1, 1);
    var geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute("position", base.attributes.position);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(segs * 3), 3);
    this.aB = new THREE.InstancedBufferAttribute(new Float32Array(segs * 3), 3);
    this.aW = new THREE.InstancedBufferAttribute(new Float32Array(segs * 2), 2);   // 半宽, 强度
    this.aA.setUsage(THREE.DynamicDrawUsage);
    this.aB.setUsage(THREE.DynamicDrawUsage);
    this.aW.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("iA", this.aA);
    geo.setAttribute("iB", this.aB);
    geo.setAttribute("iW", this.aW);
    geo.instanceCount = segs - 1;
    this.geo = geo;

    var mat = new THREE.ShaderMaterial({
      defines: hasNoise3D ? { VF_NOISE3D: "" } : {},
      uniforms: {
        uNoise: U.uNoise, uTime: U.uTime, uSunDir: U.uSunDir, uSunColor: U.uSunColor, uSunPower: U.uSunPower,
        uSkyZenith: U.uSkyZenith, uSkyHorizon: U.uSkyHorizon, uFogColor: U.uFogColor, uSigma: U.uSigma,
        uFogFalloff: U.uFogFalloff, uPlanetR: U.uPlanetR, uCloudCover: U.uCloudCover, uCloudShadow: U.uCloudShadow,
        uWetness: U.uWetness, uWave: U.uWave, uUp: U.uUp
      },
      vertexShader: [
        "attribute vec3 iA; attribute vec3 iB; attribute vec2 iW;",
        "varying float vAlpha; varying float vSide; varying vec3 vWorldPos;",
        "void main() {",
        "  float s = position.x + 0.5;",           // 0 = A 端，1 = B 端
        "  float side = position.y * 2.0;",        // −1 / +1
        "  vec3 c = mix(iA, iB, s);",
        "  vec3 seg = iB - iA;",
        "  float sl = length(seg);",
        "  vec3 aV = (viewMatrix * vec4(iA, 1.0)).xyz;",
        "  vec3 bV = (viewMatrix * vec4(iB, 1.0)).xyz;",
        "  vec3 dirV = sl > 1e-4 ? (bV - aV) / sl : vec3(0.0, 0.0, -1.0);",
        "  vec3 pV = mix(aV, bV, s);",
        "  vec3 perp = normalize(cross(dirV, normalize(pV)) + vec3(1e-5));",
        "  pV += perp * side * iW.x;",
        "  vWorldPos = c;",
        "  vAlpha = iW.y * step(1e-4, sl);",
        "  vSide = side;",
        "  gl_Position = projectionMatrix * vec4(pV, 1.0);",
        "}"
      ].join("\n"),
      fragmentShader: [
        glslShared,
        "varying float vAlpha; varying float vSide; varying vec3 vWorldPos;",
        "void main() {",
        "  if (vAlpha <= 0.003) discard;",
        "  float a = (1.0 - vSide * vSide) * vAlpha;",
        "  vec3 col = mix(uFogColor * 0.9, uSkyHorizon * 1.05 + uSunColor * uSunPower * 0.06, 0.6);",
        "  col = mix(col, uFogColor, vfFogFactor(vWorldPos) * 0.8);",
        "  gl_FragColor = vec4(col, a);",
        "}"
      ].join("\n"),
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 9;
    this.mesh.visible = false;
  }

  /** 推入一个采样点（强度 0 表示在这里断开） */
  Trail.prototype.push = function (x, y, z, strength) {
    var i = this.head;
    var o = i * 3;
    // 切线方向 = 新点 − 上一点
    var prev = (i - 1 + this.segs) % this.segs;
    var dx = x - this.pts[prev * 3], dy = y - this.pts[prev * 3 + 1], dz = z - this.pts[prev * 3 + 2];
    var dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    this.dir[o] = dx / dl; this.dir[o + 1] = dy / dl; this.dir[o + 2] = dz / dl;
    this.pts[o] = x; this.pts[o + 1] = y; this.pts[o + 2] = z;
    this.str[i] = strength;
    this.head = (i + 1) % this.segs;
    if (this.count < this.segs) this.count++;
  };

  Trail.prototype.reset = function () {
    this.count = 0;
    this.head = 0;
    this.str.fill(0);
    this.mesh.visible = false;
  };

  Trail.prototype.update = function (dt, width0, widthGrow, fade) {
    if (this.count < 2) { this.mesh.visible = false; return; }
    var A = this.aA.array, B = this.aB.array, W = this.aW.array;
    var n = this.segs;
    var visible = false;
    // 强度整体衰减（停止供料后尾迹自己淡出）
    for (var i = 0; i < n; i++) {
      if (this.str[i] > 0) this.str[i] = Math.max(0, this.str[i] - dt * fade);
    }
    // 第 k 段连接 head-1-k → head-2-k（head 指向下一个写入位置）
    var newest = (this.head - 1 + n) % n;
    for (var k = 0; k < n - 1; k++) {
      var ia = (newest - k + n * 2) % n;
      var ib = (newest - k - 1 + n * 2) % n;
      var valid = k < this.count - 1;
      var o3 = k * 3, o2 = k * 2;
      A[o3] = this.pts[ia * 3]; A[o3 + 1] = this.pts[ia * 3 + 1]; A[o3 + 2] = this.pts[ia * 3 + 2];
      B[o3] = this.pts[ib * 3]; B[o3 + 1] = this.pts[ib * 3 + 1]; B[o3 + 2] = this.pts[ib * 3 + 2];
      var age = k / (n - 1);
      var s = valid ? Math.min(this.str[ia], this.str[ib]) : 0;
      // 沿长度淡出 + 逐渐变宽（涡流扩散）
      var a = s * (1 - age) * (1 - age);
      if (a > 0.003) visible = true;
      W[o2] = width0 + widthGrow * age;
      W[o2 + 1] = a;
    }
    this.mesh.visible = visible;
    if (visible) {
      this.aA.needsUpdate = true;
      this.aB.needsUpdate = true;
      this.aW.needsUpdate = true;
    }
  };

  /* ---------------- 主入口 ---------------- */
  function create(gfx, world) {
    var U = gfx.uniforms;
    var shared = gfx.glslShared;
    var hasNoise = gfx.hasNoise3D;
    var scene = gfx.scene;
    var MAXR = gfx.MAX_RIPPLE;

    var dust = new ParticlePool(360, shared, U, hasNoise, { lit: 1, renderOrder: 8 });
    var spray = new ParticlePool(300, shared, U, hasNoise, { lit: 0.6, renderOrder: 8 });
    scene.add(dust.mesh);
    scene.add(spray.mesh);

    var SEG = 44;
    var trails = [new Trail(SEG, shared, U, hasNoise), new Trail(SEG, shared, U, hasNoise), new Trail(SEG, shared, U, hasNoise)];
    trails.forEach(function (t) { scene.add(t.mesh); });

    /* 接触阴影：正下方一块软暗斑，贴地时才显现 */
    var contactMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0 } },
      vertexShader: "varying vec2 vUv;\nvoid main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: [
        "uniform float uOpacity; varying vec2 vUv;",
        "void main() {",
        "  vec2 q = (vUv - 0.5) * 2.0;",
        "  // 机身 + 机翼的十字形暗斑",
        "  float body = exp(-pow(q.x * 4.2, 2.0) - pow(q.y * 1.5, 2.0));",
        "  float wing = exp(-pow(q.x * 1.25, 2.0) - pow(q.y * 5.0, 2.0));",
        "  float a = max(body, wing) * uOpacity;",
        "  if (a <= 0.003) discard;",
        "  gl_FragColor = vec4(0.0, 0.0, 0.0, a);",
        "}"
      ].join("\n"),
      transparent: true, depthWrite: false, fog: false
    });
    var contact = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), contactMat);
    contact.renderOrder = 4;
    contact.frustumCulled = false;
    contact.visible = false;
    scene.add(contact);

    /* 涟漪槽位 */
    var ripples = [];
    for (var i = 0; i < MAXR; i++) ripples.push({ x: 0, y: 0, z: 0, life: 0, max: 1, amp: 0 });
    var rippleCursor = 0, rippleTimer = 0;

    var api = {
      intensity: 1.0,
      shake: 0,
      last: { dust: 0, spray: 0, ripple: 0, vortex: 0, trail: 0, contact: 0 },
      reset: function () {
        dust.life.fill(0); spray.life.fill(0);
        dust.mesh.visible = false; spray.mesh.visible = false;
        trails.forEach(function (t) { t.reset(); });
        ripples.forEach(function (r, k) { r.life = 0; gfx.setRipple(k, 0, 0, 0, 0); });
        contact.visible = false;
        api.shake = 0;
      },
      /**
       * @param {number} dt
       * @param {object} c  { pos:[x,y,z], up, fwd, left, speed, agl, onGround, aoa, roll, throttle,
       *                      ground:{kind,h,y}, surf, wind:[x,y,z]（世界空间风矢量 m/s）,
       *                      wetness, crashed, fxEnabled }
       */
      update: function (dt, c) {
        var I = api.intensity;
        var k = c.fxEnabled === false ? 0 : I;
        var speed = c.speed;
        var agl = Math.max(0, c.agl);
        var up = c.up;
        var wet = c.wetness || 0;
        var wind = c.wind || [0, 0, 0];
        var p = c.pos;
        var isWater = c.ground.kind === "water";
        var paved = c.ground.kind === "runway" || c.ground.kind === "apron";
        var sp = clamp(speed / 40, 0, 1.6);
        var crashed = !!c.crashed;

        /* ---- 地面扬尘 / 轮胎烟 ---- */
        var dustK = 0;
        if (!crashed && !isWater && speed > 3) {
          dustK = clamp(1 - agl / 46, 0, 1) * sp;
          if (paved) dustK *= c.onGround ? 0.55 : 0.25;       // 铺装面上只有轮胎烟
          else dustK *= 1.0;
        }
        var want = dustK * k * (paved ? 30 : 54) * dt;         // 本帧应生成的粒子数
        var n = Math.floor(want);
        if (rnd(Math.floor(c.time * 60), 91) < want - n) n++;
        var surfRgb = T.SURFACE_RGB[c.surf === undefined ? 0 : c.surf] || T.SURFACE_RGB[0];
        var dr = srgb2lin(surfRgb[0]), dg = srgb2lin(surfRgb[1]), db = srgb2lin(surfRgb[2]);
        var gr = dr * 0.55 + 0.20, gg = dg * 0.55 + 0.19, gb = db * 0.55 + 0.17;
        for (var d = 0; d < n; d++) {
          var salt = Math.floor(c.time * 1000) + d * 7;
          var r1 = rnd(salt, 1), r2 = rnd(salt, 2), r3 = rnd(salt, 3), r4 = rnd(salt, 4), r5 = rnd(salt, 5);
          var back = 3 + 9 * r1;
          var lateral = (r2 - 0.5) * 9;
          var lift = 1.5 + 5 * r3;
          // 起点：机尾下方地面上，沿机翼展向散开
          var sx = p[0] - c.fwd[0] * back + c.left[0] * lateral - up[0] * agl;
          var sy = p[1] - c.fwd[1] * back + c.left[1] * lateral - up[1] * agl;
          var sz = p[2] - c.fwd[2] * back + c.left[2] * lateral - up[2] * agl;
          var g = c.ground.y + 0.8;
          var sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
          sx = sx / sl * g; sy = sy / sl * g; sz = sz / sl * g;
          var vbk = speed * (0.10 + 0.14 * r4);
          dust.spawn(sx, sy, sz,
            -c.fwd[0] * vbk + up[0] * lift + c.left[0] * (r2 - 0.5) * 6,
            -c.fwd[1] * vbk + up[1] * lift + c.left[1] * (r2 - 0.5) * 6,
            -c.fwd[2] * vbk + up[2] * lift + c.left[2] * (r2 - 0.5) * 6,
            1.5 + 1.8 * r5, 2.2 + 2.5 * r1, 12 + 16 * r3,
            (paved ? 0.20 : 0.40) * (0.55 + 0.45 * dustK) * (1 - 0.45 * wet),
            gr, gg, gb, 1.2, 1.1, salt % 997);
        }

        /* ---- 水面水花 ---- */
        var sprayK = 0;
        if (!crashed && isWater && speed > 6) sprayK = clamp(1 - agl / 15, 0, 1) * sp;
        var wantS = sprayK * k * 70 * dt;
        var m = Math.floor(wantS);
        if (rnd(Math.floor(c.time * 60), 77) < wantS - m) m++;
        for (var s2 = 0; s2 < m; s2++) {
          var salt2 = Math.floor(c.time * 1000) + s2 * 13;
          var q1 = rnd(salt2, 11), q2 = rnd(salt2, 12), q3 = rnd(salt2, 13), q4 = rnd(salt2, 14);
          var lat = (q1 - 0.5) * 16;
          var bk = 2 + 10 * q2;
          var ax = p[0] - c.fwd[0] * bk + c.left[0] * lat - up[0] * agl;
          var ay = p[1] - c.fwd[1] * bk + c.left[1] * lat - up[1] * agl;
          var az = p[2] - c.fwd[2] * bk + c.left[2] * lat - up[2] * agl;
          var gw = c.ground.y + 0.4;
          var al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
          ax = ax / al * gw; ay = ay / al * gw; az = az / al * gw;
          var out = 5 + 11 * q3, upv = 5 + 9 * q4;
          spray.spawn(ax, ay, az,
            c.left[0] * lat * 0.7 + up[0] * upv - c.fwd[0] * speed * 0.12,
            c.left[1] * lat * 0.7 + up[1] * upv - c.fwd[1] * speed * 0.12,
            c.left[2] * lat * 0.7 + up[2] * upv - c.fwd[2] * speed * 0.12,
            0.6 + 0.8 * q1, 1.0 + 1.2 * q2, 5 + 6 * q3,
            0.17 * (0.5 + 0.5 * sprayK), 0.82, 0.90, 0.97, 7.5, 1.6, salt2 % 991);
        }

        /* ---- 水面涟漪 + 下洗气流 ---- */
        var washK = 0;
        if (!crashed && isWater && speed > 4) washK = clamp(1 - agl / 26, 0, 1) * clamp(speed / 30, 0, 1.4);
        for (var ri = 0; ri < MAXR; ri++) {
          var rp = ripples[ri];
          if (rp.life <= 0) continue;
          rp.life -= dt;
          gfx.setRipple(ri, rp.x, rp.y, rp.z, rp.life > 0 ? rp.amp * (rp.life / rp.max) : 0);
        }
        rippleTimer -= dt;
        if (washK > 0.05 && k > 0 && rippleTimer <= 0) {
          rippleTimer = 0.24;
          var slot = ripples[rippleCursor];
          rippleCursor = (rippleCursor + 1) % MAXR;
          var wr = c.ground.y;
          slot.x = up[0] * wr; slot.y = up[1] * wr; slot.z = up[2] * wr;
          slot.max = slot.life = 2.4;
          slot.amp = clamp(washK * 1.15 * k, 0, 1.2);
        }
        gfx.setWash(p[0] - up[0] * agl, p[1] - up[1] * agl, p[2] - up[2] * agl, washK * k);
        api.last.ripple = washK * k;

        /* ---- 翼尖涡流 + 机尾尾迹 ---- */
        var gLoad = Math.abs(c.aoa || 0);
        var vortex = 0;
        if (!crashed && !c.onGround && speed > 22) {
          vortex = clamp((gLoad - 0.055) / 0.11, 0, 1) * clamp(speed / 45, 0, 1);
          vortex = Math.max(vortex, clamp(1 - agl / 40, 0, 1) * 0.45);   // 低空拉出气流
          vortex *= 0.55 + 0.75 * wet;                                   // 潮湿空气更容易凝结
        }
        vortex *= k;
        var trailK = 0;
        if (!crashed && !c.onGround && speed > 20) {
          trailK = clamp((speed - 20) / 50, 0, 1) * (0.35 + 0.65 * clamp(1 - agl / 120, 0, 1)) * k;
        }
        api.last.vortex = vortex;
        api.last.trail = trailK;
        // 采样间隔：按飞过的距离推点，尾迹才连续
        api._trailAcc = (api._trailAcc || 0) + speed * dt;
        if (api._trailAcc > 2.6 || !api._trailInit) {
          api._trailAcc = 0;
          api._trailInit = true;
          var hw = 5.6;      // 翼尖到机身中线的距离（翼展 12 m）
          var bl = c.basis ? c.basis.left : c.left;
          var bu = c.basis ? c.basis.up : up;
          for (var w = 0; w < 2; w++) {
            var sgn = w === 0 ? 1 : -1;
            trails[w].push(
              p[0] + bl[0] * hw * sgn - c.fwd[0] * 0.6,
              p[1] + bl[1] * hw * sgn - c.fwd[1] * 0.6,
              p[2] + bl[2] * hw * sgn - c.fwd[2] * 0.6,
              vortex);
          }
          trails[2].push(
            p[0] - c.fwd[0] * 3.2 - bu[0] * 0.2,
            p[1] - c.fwd[1] * 3.2 - bu[1] * 0.2,
            p[2] - c.fwd[2] * 3.2 - bu[2] * 0.2,
            trailK);
        }
        trails[0].update(dt, 0.16, 1.5, 2.2);
        trails[1].update(dt, 0.16, 1.5, 2.2);
        trails[2].update(dt, 0.30, 2.6, 1.6);

        /* ---- 接触阴影 ---- */
        var contactK = crashed ? 0 : clamp(1 - agl / 14, 0, 1);
        contact.visible = contactK > 0.02 && k > 0;
        if (contact.visible) {
          var gy = c.ground.y + 0.25;
          var pl = Math.sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]) || 1;
          contact.position.set(p[0] / pl * gy, p[1] / pl * gy, p[2] / pl * gy);
          contact.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(up[0], up[1], up[2]));
          var size = 15 + agl * 0.9;
          contact.scale.set(size, 1, size);
          // 太阳越强，真实阴影越明显，接触阴影越淡
          var sunStrength = clamp(gfx.sun.intensity / 3, 0, 1);
          contactMat.uniforms.uOpacity.value = contactK * 0.46 * (1 - 0.55 * sunStrength) * Math.min(1, k);
        }
        api.last.contact = contactK;

        /* ---- 气流抖动（独立通道） ---- */
        var shakeK = clamp(1 - agl / 18, 0, 1) * clamp(speed / 55, 0, 1.4) * (isWater ? 0.7 : 1.0);
        var target = shakeK * 0.05 * k * (0.6 + 0.8 * (c.gust || 0));
        api.shake += (target - api.shake) * Math.min(1, dt * 6);

        dust.update(dt, wind, up);
        spray.update(dt, wind, up);
        api.last.dust = dustK * k;
        api.last.spray = sprayK * k;
      },
      counts: function () {
        return {
          dust: dust.alive, spray: spray.alive,
          ripples: ripples.filter(function (r) { return r.life > 0; }).length,
          trailsVisible: trails.filter(function (t) { return t.mesh.visible; }).length,
          contact: contact.visible, shake: api.shake
        };
      },
      /** 验收用：把粒子池摆到指定状态（不改动任何游戏规则） */
      debug: { dust: dust, spray: spray, trails: trails, ripples: ripples, contact: contact }
    };
    return api;
  }

  root.VoxelGroundFx = { create: create };
})(typeof self !== "undefined" ? self : this);
