/*!
 * weatherfx.js · 天气粒子与云层（three.js r128）
 *
 *   - 雨：GPU 端循环的雨丝（固定数量的实例，位置在着色器里按「相机周围盒子 + 速度 × 时间」取模），
 *     CPU 每帧只改几个 uniform，零逐粒子开销。风向与风速直接把雨丝吹斜。
 *   - 云：体素云实例整体随风绕星球漂移；云量决定显示的实例数与不透明度。
 *
 * 数量上限按画质档位的 particles 系数缩放；降水量为 0 时整批雨丝不提交。
 */
(function (root) {
  "use strict";

  var THREE = root.THREE;

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function hash(i, s) {
    var h = Math.imul(i | 0, 374761393) ^ Math.imul(s | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  var RAIN_MAX = 5200;

  function create(gfx, opts) {
    opts = opts || {};
    var U = gfx.uniforms;
    var scene = gfx.scene;
    var R = opts.planetR || 1500;

    /* ---------------- 雨丝 ---------------- */
    var seeds = new Float32Array(RAIN_MAX * 3);
    for (var i = 0; i < RAIN_MAX; i++) {
      seeds[i * 3] = hash(i, 1);
      seeds[i * 3 + 1] = hash(i, 2);
      seeds[i * 3 + 2] = hash(i, 3);
    }
    var quad = new THREE.PlaneGeometry(1, 1);
    var geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute("position", quad.attributes.position);
    geo.setAttribute("iSeed", new THREE.InstancedBufferAttribute(seeds, 3));
    geo.instanceCount = 0;
    var rainMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: U.uTime, uFogColor: U.uFogColor, uSigma: U.uSigma, uFogFalloff: U.uFogFalloff,
        uPlanetR: U.uPlanetR, uSunColor: U.uSunColor, uSunPower: U.uSunPower, uSkyHorizon: U.uSkyHorizon,
        uUp: U.uUp,
        uVel: { value: new THREE.Vector3(0, -30, 0) },
        uBox: { value: new THREE.Vector3(95, 60, 95) },
        uLen: { value: 2.2 },
        uWidth: { value: 0.07 },
        uAlpha: { value: 0.0 }
      },
      vertexShader: [
        "attribute vec3 iSeed;",
        "uniform float uTime; uniform vec3 uVel; uniform vec3 uBox; uniform float uLen; uniform float uWidth;",
        "varying float vA; varying vec3 vWorldPos; varying float vV;",
        "void main() {",
        "  vec3 base = iSeed * 2.0 - 1.0;",
        "  float sp = 0.82 + 0.36 * fract(iSeed.x * 7.31);",
        "  vec3 p = base * uBox + uVel * (uTime * sp);",
        "  // 以相机为中心的循环窗口：雨滴在世界空间里位置固定，只是循环窗口跟着相机走",
        "  p = mod(p - cameraPosition + uBox, 2.0 * uBox) - uBox + cameraPosition;",
        "  vec3 dir = normalize(uVel);",
        "  vec3 toCam = cameraPosition - p;",
        "  float dist = length(toCam);",
        "  vec3 side = normalize(cross(dir, toCam / max(dist, 1e-3)) + vec3(1e-5));",
        "  vec3 pos = p + dir * (position.y * uLen * sp) + side * (position.x * uWidth);",
        "  vWorldPos = p;",
        "  vV = position.y;",
        "  // 近处更实，远处被空气吃掉；窗口边缘淡出避免突然出现",
        "  float edge = 1.0 - smoothstep(0.75, 1.0, max(abs(p.x - cameraPosition.x) / uBox.x, max(abs(p.y - cameraPosition.y) / uBox.y, abs(p.z - cameraPosition.z) / uBox.z)));",
        "  vA = edge * smoothstep(3.0, 14.0, dist) * (1.0 - smoothstep(55.0, 95.0, dist));",
        "  gl_Position = projectionMatrix * viewMatrix * vec4(pos, 1.0);",
        "}"
      ].join("\n"),
      fragmentShader: [
        "uniform vec3 uFogColor; uniform float uSigma; uniform float uAlpha; uniform vec3 uSunColor; uniform float uSunPower; uniform vec3 uSkyHorizon;",
        "varying float vA; varying vec3 vWorldPos; varying float vV;",
        "void main() {",
        "  if (vA <= 0.003 || uAlpha <= 0.003) discard;",
        "  float streak = 1.0 - abs(vV) * 2.0;",
        "  vec3 col = uSkyHorizon * 0.75 + uSunColor * uSunPower * 0.06 + 0.12;",
        "  float dist = length(vWorldPos - cameraPosition);",
        "  col = mix(col, uFogColor, 1.0 - exp(-uSigma * dist * 3.0));",
        "  gl_FragColor = vec4(col, uAlpha * vA * streak);",
        "}"
      ].join("\n"),
      transparent: true, depthWrite: false, fog: false
    });
    var rain = new THREE.Mesh(geo, rainMat);
    rain.frustumCulled = false;
    rain.renderOrder = 12;
    rain.visible = false;
    scene.add(rain);

    /* ---------------- 云 ---------------- */
    var cloudMeshes = [];
    var cloudGroup = null;
    var cloudTotal = 0;
    var cloudAngle = 0;
    function attachClouds(group, meshes) {
      cloudGroup = group;
      cloudMeshes = meshes;
      cloudTotal = meshes.reduce(function (a, m) { return a + m.count; }, 0);
    }

    var _axis = new THREE.Vector3(), _q = new THREE.Quaternion();
    var api = {
      rainMax: RAIN_MAX,
      attachClouds: attachClouds,
      /**
       * @param {number} dt
       * @param {object} w  weather.derived() 的结果
       * @param {number[]} windVec 世界空间风矢量（m/s）
       * @param {number[]} up 当地上方向
       */
      update: function (dt, w, windVec, up) {
        // 雨：数量随降水量与画质系数缩放；速度 = 下落 + 风偏
        var count = Math.round(RAIN_MAX * clamp(w.precip, 0, 1) * gfx.qualityInfo().particles);
        geo.instanceCount = count;
        rain.visible = count > 0;
        if (rain.visible) {
          var fall = 26 + 8 * w.precip;
          // 下落方向沿当地 −up（球面世界的「下」是朝球心），风矢量叠在上面
          rainMat.uniforms.uVel.value.set(
            windVec[0] - up[0] * fall,
            windVec[1] - up[1] * fall,
            windVec[2] - up[2] * fall);
          rainMat.uniforms.uLen.value = 1.5 + 1.3 * w.precip;
          rainMat.uniforms.uAlpha.value = 0.30 + 0.30 * w.precip;
        }
        // 云：绕「风 × 上」轴漂移（顺风走），云量决定显示多少朵
        if (cloudGroup && cloudTotal > 0) {
          var wl = Math.sqrt(windVec[0] * windVec[0] + windVec[1] * windVec[1] + windVec[2] * windVec[2]);
          if (wl > 0.2) {
            _axis.set(up[1] * windVec[2] - up[2] * windVec[1], up[2] * windVec[0] - up[0] * windVec[2], up[0] * windVec[1] - up[1] * windVec[0]);
            var al = _axis.length();
            if (al > 1e-4) {
              _axis.divideScalar(al);
              cloudAngle += dt * (wl / R) * 2.4;
              _q.setFromAxisAngle(_axis, cloudAngle);
              cloudGroup.quaternion.copy(_q);
              cloudGroup.updateMatrixWorld(true);
            }
          }
          var show = Math.round(cloudTotal * clamp(0.25 + 0.75 * w.cloudCover, 0, 1));
          var left = show;
          for (var c = 0; c < cloudMeshes.length; c++) {
            var n = Math.min(cloudMeshes[c].count, left);
            cloudMeshes[c].count = n;
            cloudMeshes[c].visible = n > 0;
            left -= n;
          }
          var cm = gfx.materials.cloud;
          if (cm && cm.userData.shader) cm.userData.shader.uniforms.uCloudAlpha.value = 0.55 + 0.42 * w.cloudCover;
        }
      },
      stats: function () {
        return { rain: geo.instanceCount, rainVisible: rain.visible, cloudAngle: cloudAngle,
          clouds: cloudMeshes.reduce(function (a, m) { return a + (m.visible ? m.count : 0); }, 0), cloudTotal: cloudTotal };
      }
    };
    return api;
  }

  root.VoxelWeatherFx = { create: create };
})(typeof self !== "undefined" ? self : this);
