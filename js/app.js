/*!
 * app.js · 方块航线 —— 渲染 / 交互 / 主循环（球面世界 + 武器 + 特效 + 天气）
 *
 * 分层：地形、世界装配、网格生成、飞行物理、武器、自动驾驶、天气都是纯逻辑模块（js/*.js，不碰 DOM），
 * 渲染管线（gfx.js）、天气粒子（weatherfx.js）、互动特效（groundfx.js）只负责画面，
 * 这里只负责把它们接到 three.js 场景、键盘输入与 HUD 上。
 */
(function () {
  "use strict";

  var THREE = window.THREE;
  var T = window.VoxelTerrain, W = window.VoxelWorld, M = window.VoxelMesh;
  var G = window.VoxelGlb, F = window.VoxelFlight, AP = window.VoxelAutopilot;
  var WP = window.VoxelWeapons, HUD = window.VoxelHud, FX = window.VoxelEffects;
  var WX = window.VoxelWeather, GFX = window.VoxelGfx, WFX = window.VoxelWeatherFx, GFX2 = window.VoxelGroundFx;
  var AUDIO = window.VoxelAudio, MIX = window.VoxelAudioMix;
  var DATA = window.VOXEL_MODEL_DATA;

  var DT = 1 / 120;                      // 物理固定步长
  var NEAR_TREE = 600;                   // 近处用完整模型，更远用两个盒子代替
  var FAR_TREE = 1900;
  var CLOUD_COUNT = 48;
  var SUN_E = 0.45, SUN_U = 0.8, SUN_N = -0.4;   // 太阳在局部坐标里的方向（东 / 上 / 北）

  var $ = function (id) { return document.getElementById(id); };

  var gfx = null, wfx = null, gfx2 = null;
  var renderer, scene, camera, frustum = new THREE.Frustum();
  var models = null, world = null, state = null, weapons = null, fx = null, weather = null;
  var planeGroup = null, propMesh = null;
  var chunks = [], propGroups = [], targetMeshes = [], cloudMeshes = [], cloudGroup = null;
  var bulletMesh = null, missileMesh = null, flameMesh = null;
  var keys = {};
  var settings = { invert: false, weather: "clear", quality: "medium", fxOn: true, autoQuality: true };
  var ap = null;
  var paused = false, frozen = false, started = false;
  var regions = [], landmarks = [];
  var acc = 0, last = 0, fps = 0, fpsFrames = 0, fpsTime = 0, discoverTimer = 0;
  var camMode = 0, fovKick = 0;
  var ready = false;
  var simTime = 0;                       // 画面时间（冻结物理时仍推进，保证天气 / 特效可验收）
  var audio = null;                      // 声音引擎（audio.js），boot 时创建，首次用户手势时解锁
  var lastCombat = -99;                  // 最近一次开火的画面时间（音乐据此切到「交战」）

  function fatal(msg) {
    $("loading").hidden = true;
    $("fatal-msg").textContent = msg;
    $("fatal").hidden = false;
  }

  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function norm(a) { var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

  /* ---------------- 模型 ---------------- */
  function buildModels() {
    var out = {};
    Object.keys(DATA.groups).forEach(function (group) {
      var doc = G.parse(G.fromBase64(DATA.groups[group]));
      doc.nodes.forEach(function (node) {
        // GLB 的 COLOR_0 本身就是线性值：直接用，光照在线性空间叠加，最后由后处理统一做色调映射与 sRGB 编码
        var colors = new Float32Array(node.colors.length);
        var sum = [0, 0, 0];
        for (var i = 0; i < colors.length; i++) {
          colors[i] = node.colors[i];
          sum[i % 3] += colors[i];
        }
        var n = colors.length / 3;
        var geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(node.positions, 3));
        if (node.normals) geo.setAttribute("normal", new THREE.BufferAttribute(node.normals, 3));
        geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geo.setIndex(new THREE.BufferAttribute(node.indices, 1));
        geo.computeBoundingSphere();
        var info = DATA.manifest[node.name];
        var model = {
          name: node.name, group: group, geometry: geo,
          translation: node.translation, bbox: info.bbox, triangles: info.triangles,
          avg: [sum[0] / n, sum[1] / n, sum[2] / n]
        };
        model.proxy = proxyGeometry(model);
        out[node.name] = model;
      });
    });
    return out;
  }

  /** 远景替身：用两个盒子近似一棵树 / 一块石头（颜色取模型平均色） */
  function proxyGeometry(model) {
    var bb = model.bbox;
    var cx = (bb.max[0] + bb.min[0]) / 2, cz = (bb.max[2] + bb.min[2]) / 2;
    var w = bb.max[0] - bb.min[0], h = bb.max[1] - bb.min[1], d = bb.max[2] - bb.min[2];
    var pos = [], nor = [], col = [], idx = [];
    function box(x0, y0, z0, x1, y1, z1, c, shade) {
      var faces = [
        [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], 1.0],
        [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], 0.86],
        [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], 0.72],
        [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], 0.8],
        [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1], 0.66]
      ];
      faces.forEach(function (f) {
        var base = pos.length / 3;
        for (var k = 0; k < 4; k++) {
          pos.push(f[k][0], f[k][1], f[k][2]);
          nor.push(f[4][0], f[4][1], f[4][2]);
          col.push(c[0] * f[5] * shade, c[1] * f[5] * shade, c[2] * f[5] * shade);
        }
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      });
    }
    box(cx - w * 0.36, 0, cz - d * 0.36, cx + w * 0.36, h * 0.6, cz + d * 0.36, model.avg, 0.92);
    box(cx - w * 0.22, h * 0.5, cz - d * 0.22, cx + w * 0.22, h, cz + d * 0.22, model.avg, 1.05);
    var geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(nor), 3));
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(col), 3));
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    return geo;
  }

  /**
   * 把模型的顶点「贴合」到球面：以摆放点为基点，按球面三角把局部 (x, y, z) 展开成
   * (across, 高度, along) 弧长，再落到半径 R + 基点高度 + y 上。
   * 800 m 的直跑道板放在半径 1500 m 的球上会两端翘起 22 m，必须这样处理。
   */
  function wrapGeometry(model, pl) {
    var R = world.terrain.R;
    var baseR = Math.sqrt(pl.pos[0] * pl.pos[0] + pl.pos[1] * pl.pos[1] + pl.pos[2] * pl.pos[2]);
    var geo = model.geometry.clone();
    var p = geo.attributes.position, n = geo.attributes.normal;
    var tr = model.translation;
    for (var i = 0; i < p.count; i++) {
      var lx = p.getX(i) + tr[0], ly = p.getY(i) + tr[1], lz = p.getZ(i) + tr[2];
      // 角度按海平面半径换算：这样展开后的机场局部坐标（airportLocal 也是角度 × R）与逻辑矩形逐米一致
      var a = lz / R, b = lx / R;
      var cl = Math.cos(a) * Math.cos(b), sl = Math.sin(a) * Math.cos(b), sb = Math.sin(b);
      var dx = pl.up[0] * cl + pl.fwd[0] * sl + pl.side[0] * sb;
      var dy = pl.up[1] * cl + pl.fwd[1] * sl + pl.side[1] * sb;
      var dz = pl.up[2] * cl + pl.fwd[2] * sl + pl.side[2] * sb;
      var r = baseR + ly;
      p.setXYZ(i, dx * r, dy * r, dz * r);
      var nx = n.getX(i), ny = n.getY(i), nz = n.getZ(i);
      n.setXYZ(i, pl.side[0] * nx + pl.up[0] * ny + pl.fwd[0] * nz,
        pl.side[1] * nx + pl.up[1] * ny + pl.fwd[1] * nz,
        pl.side[2] * nx + pl.up[2] * ny + pl.fwd[2] * nz);
    }
    geo.computeBoundingSphere();
    return geo;
  }

  /** 由 (位置, up, fwd, rot) 生成实例矩阵：模型 x → side、y → up、z → fwd */
  function basisMatrix(m, pos, up, fwd, rot, tx, ty, tz) {
    var s = cross(up, fwd), f = fwd;
    for (var k = 0; k < ((rot % 4) + 4) % 4; k++) { var nf = s; s = cross(up, nf); f = nf; }
    m.set(
      s[0], up[0], f[0], pos[0] + s[0] * tx + up[0] * ty + f[0] * tz,
      s[1], up[1], f[1], pos[1] + s[1] * tx + up[1] * ty + f[1] * tz,
      s[2], up[2], f[2], pos[2] + s[2] * tx + up[2] * ty + f[2] * tz,
      0, 0, 0, 1
    );
  }

  /* ---------------- 场景 ---------------- */
  function initRenderer() {
    // 渲染管线（线性工作流 + HDR + 后处理 + 天空 + 雾 + 材质）全部在 gfx.js 里
    gfx = GFX.create($("scene"), { planetR: T.R, quality: settings.quality || "medium" });
    renderer = gfx.renderer;
    scene = gfx.scene;
    camera = gfx.camera;
    frustum = new THREE.Frustum();
  }

  function addChunk(f, ci, cj) {
    var data = M.buildChunk(world, f, ci, cj);
    var group = new THREE.Group();
    var sphere = new THREE.Sphere(new THREE.Vector3(data.bounds.center[0], data.bounds.center[1], data.bounds.center[2]), data.bounds.radius);
    [["terrain", gfx.materials.terrain], ["water", gfx.materials.water]].forEach(function (pair) {
      var buf = data[pair[0]];
      if (!buf.quads) return;
      var geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(buf.positions, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(buf.normals, 3));
      geo.setAttribute("color", new THREE.BufferAttribute(buf.colors, 3, true));
      geo.setAttribute("aCell", new THREE.BufferAttribute(buf.uvs, 2, true));
      geo.setAttribute("aSurf", new THREE.BufferAttribute(buf.surfs, 1, true));
      geo.setIndex(new THREE.BufferAttribute(buf.indices, 1));
      geo.boundingSphere = sphere.clone();
      var mesh = new THREE.Mesh(geo, pair[1]);
      mesh.matrixAutoUpdate = false;
      // 水面也接收阴影：飞机掠水时能看到自己的投影
      mesh.receiveShadow = true;
      if (pair[0] === "water") mesh.renderOrder = 2;
      group.add(mesh);
    });
    group.matrixAutoUpdate = false;
    scene.add(group);
    chunks.push({ group: group, sphere: sphere });
  }

  function addPlacements() {
    world.placements.forEach(function (pl) {
      var model = models[pl.model];
      if (!model) return;
      var mesh = new THREE.Mesh(wrapGeometry(model, pl), gfx.materials.model);
      mesh.matrixAutoUpdate = false;
      mesh.castShadow = pl.model !== "runway" && pl.model !== "apron";
      mesh.receiveShadow = true;
      scene.add(mesh);
    });
  }

  function addProps() {
    var m = new THREE.Matrix4();
    for (var c = 0; c < world.propsByChunk.length; c++) {
      var list = world.propsByChunk[c];
      if (!list.length) continue;
      var byModel = {};
      list.forEach(function (p) { (byModel[p.model] = byModel[p.model] || []).push(p); });
      var group = new THREE.Group();
      var near = [], far = [];
      var cx = 0, cy = 0, cz = 0;
      Object.keys(byModel).forEach(function (name) {
        var arr = byModel[name];
        var model = models[name];
        if (!model) return;
        var im = new THREE.InstancedMesh(model.geometry, gfx.materials.model, arr.length);
        var imFar = new THREE.InstancedMesh(model.proxy, gfx.materials.model, arr.length);
        for (var i = 0; i < arr.length; i++) {
          var p = arr[i];
          basisMatrix(m, p.pos, p.up, p.fwd, p.rot, model.translation[0], model.translation[1], model.translation[2]);
          im.setMatrixAt(i, m);
          imFar.setMatrixAt(i, m);
          cx += p.pos[0]; cy += p.pos[1]; cz += p.pos[2];
        }
        im.instanceMatrix.needsUpdate = true;
        imFar.instanceMatrix.needsUpdate = true;
        im.frustumCulled = false;
        imFar.frustumCulled = false;
        im.receiveShadow = true;
        near.push(im);
        far.push(imFar);
        group.add(im);
        group.add(imFar);
      });
      var n = list.length;
      var center = new THREE.Vector3(cx / n, cy / n, cz / n);
      group.matrixAutoUpdate = false;
      propGroups.push({ group: group, near: near, far: far, sphere: new THREE.Sphere(center, 320) });
      scene.add(group);
    }
  }

  function addClouds() {
    var names = ["cloud_a", "cloud_b", "cloud_c"];
    var per = Math.ceil(CLOUD_COUNT / names.length);
    var m = new THREE.Matrix4();
    // 云挂在一个组上：天气系统整体旋转这个组，实现「随风漂移」
    cloudGroup = new THREE.Group();
    names.forEach(function (name, gi) {
      var model = models[name];
      var im = new THREE.InstancedMesh(model.geometry, gfx.materials.cloud, per);
      for (var i = 0; i < per; i++) {
        var hx = window.VoxelNoise.hash3(i, gi, 1, 7001) * 2 - 1;
        var hy = window.VoxelNoise.hash3(i, gi, 2, 7001) * 2 - 1;
        var hz = window.VoxelNoise.hash3(i, gi, 3, 7001) * 2 - 1;
        var d = norm([hx, hy, hz]);
        var alt = 360 + 220 * window.VoxelNoise.hash3(i, gi, 4, 7001);
        var scale = 0.9 + 0.9 * window.VoxelNoise.hash3(i, gi, 5, 7001);
        var up = d, fwd = norm(cross(up, [0.3, 0.9, 0.2]));
        basisMatrix(m, [d[0] * (T.R + alt), d[1] * (T.R + alt), d[2] * (T.R + alt)], up, fwd, 0, 0, 0, 0);
        m.scale(new THREE.Vector3(scale, scale, scale));
        im.setMatrixAt(i, m);
      }
      im.instanceMatrix.needsUpdate = true;
      im.frustumCulled = false;
      im.layers.enable(1);          // 倒影相机也要看到云
      im.renderOrder = 3;
      cloudGroup.add(im);
      cloudMeshes.push(im);
    });
    scene.add(cloudGroup);
  }

  function addTargets() {
    var model = models.target;
    world.targets.forEach(function (t) {
      var mesh = new THREE.Mesh(model.geometry, gfx.materials.model);
      var fwd = norm(cross(t.up, [0.2, 0.9, 0.3]));
      basisMatrix(mesh.matrix, t.pos, t.up, fwd, 0, 0, -7.5, 0);   // 气球中心在模型 y≈7.5
      mesh.matrixAutoUpdate = false;
      mesh.castShadow = false;
      scene.add(mesh);
      targetMeshes.push(mesh);
    });
  }

  function addPlane() {
    planeGroup = new THREE.Group();
    planeGroup.matrixAutoUpdate = false;
    // 飞机材质带程序化天空反射（漆面）；天气一变立即生效
    var planeMat = gfx.materials.plane;
    var body = new THREE.Mesh(models.aircraft_body.geometry, planeMat);
    body.position.set(0, -F.P.gear, 0);
    body.castShadow = true;
    body.layers.enable(1);          // 倒影相机也要看到飞机
    planeGroup.add(body);
    propMesh = new THREE.Mesh(models.aircraft_prop.geometry, planeMat);
    propMesh.position.set(models.aircraft_prop.translation[0],
      models.aircraft_prop.translation[1] - F.P.gear, models.aircraft_prop.translation[2]);
    propMesh.layers.enable(1);
    planeGroup.add(propMesh);
    scene.add(planeGroup);

    // 机枪曳光弹 / 导弹 / 尾焰
    bulletMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.9, 0.9, 12),
      new THREE.MeshBasicMaterial({ color: 0xfff0a0, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }),
      WP.CFG.maxBullets);
    bulletMesh.frustumCulled = false;
    bulletMesh.renderOrder = 6;
    scene.add(bulletMesh);
    missileMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 0.8, 4.6),
      new THREE.MeshLambertMaterial({ color: 0xececec }), WP.CFG.maxMissiles);
    missileMesh.frustumCulled = false;
    scene.add(missileMesh);
    flameMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1.9, 1.9, 3.6),
      new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }),
      WP.CFG.maxMissiles);
    flameMesh.frustumCulled = false;
    flameMesh.renderOrder = 6;
    scene.add(flameMesh);
    var zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (var i = 0; i < WP.CFG.maxBullets; i++) bulletMesh.setMatrixAt(i, zero);
    for (var j = 0; j < WP.CFG.maxMissiles; j++) { missileMesh.setMatrixAt(j, zero); flameMesh.setMatrixAt(j, zero); }
  }

  var _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3();
  var _zAxis = new THREE.Vector3(0, 0, 1);

  function syncPlane(dt) {
    var up = F.upOf(state);
    var b = F.basis(state, up);
    planeGroup.matrix.set(
      b.left[0], b.up[0], b.fwd[0], state.x,
      b.left[1], b.up[1], b.fwd[1], state.y,
      b.left[2], b.up[2], b.fwd[2], state.z,
      0, 0, 0, 1
    );
    planeGroup.matrixWorldNeedsUpdate = true;
    propMesh.rotation.z += (6 + 60 * state.throttle) * dt;

    // 曳光弹
    var zero = _m.makeScale(0, 0, 0);
    for (var i = 0; i < WP.CFG.maxBullets; i++) {
      var bl = weapons.bullets[i];
      if (!bl) { bulletMesh.setMatrixAt(i, zero); continue; }
      _q.setFromUnitVectors(_zAxis, _v.set(bl.dir[0], bl.dir[1], bl.dir[2]));
      _m.compose(_v.set(bl.x, bl.y, bl.z), _q, _s.set(1, 1, 1));
      bulletMesh.setMatrixAt(i, _m);
    }
    bulletMesh.instanceMatrix.needsUpdate = true;

    // 导弹 + 尾焰 + 尾迹
    for (var j = 0; j < WP.CFG.maxMissiles; j++) {
      var ms = weapons.missiles[j];
      if (!ms) { missileMesh.setMatrixAt(j, zero); flameMesh.setMatrixAt(j, zero); continue; }
      _q.setFromUnitVectors(_zAxis, _v.set(ms.dir[0], ms.dir[1], ms.dir[2]));
      _m.compose(_v.set(ms.x, ms.y, ms.z), _q, _s.set(1, 1, 1));
      missileMesh.setMatrixAt(j, _m);
      var fl = 0.8 + Math.random() * 0.6;
      _m.compose(_v.set(ms.x - ms.dir[0] * 2.6, ms.y - ms.dir[1] * 2.6, ms.z - ms.dir[2] * 2.6), _q, _s.set(fl, fl, fl));
      flameMesh.setMatrixAt(j, _m);
      if (ms.age > 0.05) fx.trail([ms.x, ms.y, ms.z], ms.dir, ms.speed);
    }
    missileMesh.instanceMatrix.needsUpdate = true;
    flameMesh.instanceMatrix.needsUpdate = true;
  }

  function updateCamera(dt, snap) {
    var up = F.upOf(state);
    var b = F.basis(state, up);
    camera.up.set(up[0], up[1], up[2]);
    if (camMode === 1) {
      camera.position.set(state.x + b.up[0] * 1.1 + b.fwd[0] * 0.4,
        state.y + b.up[1] * 1.1 + b.fwd[1] * 0.4,
        state.z + b.up[2] * 1.1 + b.fwd[2] * 0.4);
      camera.lookAt(state.x + b.fwd[0] * 60, state.y + b.fwd[1] * 60, state.z + b.fwd[2] * 60);
    } else {
      var tx = state.x - b.fwd[0] * 32 + up[0] * 10, ty = state.y - b.fwd[1] * 32 + up[1] * 10, tz = state.z - b.fwd[2] * 32 + up[2] * 10;
      if (snap) camera.position.set(tx, ty, tz);
      else {
        var k = 1 - Math.exp(-dt * 5);
        camera.position.x += (tx - camera.position.x) * k;
        camera.position.y += (ty - camera.position.y) * k;
        camera.position.z += (tz - camera.position.z) * k;
      }
      var g = world.groundAt(camera.position.x, camera.position.y, camera.position.z);
      var cr = Math.sqrt(camera.position.x * camera.position.x + camera.position.y * camera.position.y + camera.position.z * camera.position.z) || 1;
      if (cr < g.y + 4) camera.position.multiplyScalar((g.y + 4) / cr);
      camera.lookAt(state.x + b.fwd[0] * 30 + up[0] * 2, state.y + b.fwd[1] * 30 + up[1] * 2, state.z + b.fwd[2] * 30 + up[2] * 2);
    }
    // 镜头抖动：武器 / 爆炸（fx.shake，随机高频）+ 贴地气流（gfx2.shake，低频正弦，不闪）
    if (fx.shake > 0.01) {
      var amp = fx.shake * 0.9;
      camera.position.x += (Math.random() - 0.5) * amp;
      camera.position.y += (Math.random() - 0.5) * amp;
      camera.position.z += (Math.random() - 0.5) * amp;
      camera.rotateZ((Math.random() - 0.5) * fx.shake * 0.03);
    }
    if (gfx2 && gfx2.shake > 0.002) {
      var ts = simTime;
      camera.position.x += Math.sin(ts * 31.0) * gfx2.shake;
      camera.position.y += Math.sin(ts * 37.0 + 1.3) * gfx2.shake;
      camera.position.z += Math.sin(ts * 29.0 + 2.1) * gfx2.shake;
      camera.rotateZ(Math.sin(ts * 23.0) * gfx2.shake * 0.04);
    }
    fovKick = Math.max(0, fovKick - dt * 6);
    var fov = 62 + Math.min(9, state.speed / 12) + fovKick;
    if (Math.abs(camera.fov - fov) > 0.05) { camera.fov = fov; camera.updateProjectionMatrix(); }
  }

  var _sunDir = [0, 1, 0];
  function updateEnvironment() {
    var up = F.upOf(state);
    var fr = W.frameAt(state.x, state.y, state.z);
    _sunDir = norm([
      fr.east[0] * SUN_E + up[0] * SUN_U + fr.north[0] * SUN_N,
      fr.east[1] * SUN_E + up[1] * SUN_U + fr.north[1] * SUN_N,
      fr.east[2] * SUN_E + up[2] * SUN_U + fr.north[2] * SUN_N
    ]);
    gfx.setEnvironment(up, _sunDir);
    gfx.updateShadow([state.x, state.y, state.z], state.agl);
  }

  /** 风矢量（世界空间，m/s）：气象「来向」→ 顺风方向；只用当地地理坐标架，不进飞行物理 */
  var _wind = [0, 0, 0];
  function windVector() {
    var up = F.upOf(state);
    var fr = W.frameAt(state.x, state.y, state.z);
    var d = weather.windDirDeg * Math.PI / 180;
    var sp = WX.windNow(weather);
    // 来向 (sin d, cos d) → 风往反方向吹
    var e = -Math.sin(d) * sp, n = -Math.cos(d) * sp;
    _wind[0] = fr.east[0] * e + fr.north[0] * n;
    _wind[1] = fr.east[1] * e + fr.north[1] * n;
    _wind[2] = fr.east[2] * e + fr.north[2] * n;
    return _wind;
  }

  function updateVisibility() {
    var cam = camera.position;
    var camAlt = Math.sqrt(cam.x * cam.x + cam.y * cam.y + cam.z * cam.z) - T.R;
    var vis = Math.sqrt(2 * T.R * Math.max(camAlt, 60)) + 800;
    var i, c;
    for (i = 0; i < chunks.length; i++) {
      c = chunks[i];
      c.group.visible = c.sphere.center.distanceTo(cam) - c.sphere.radius < vis && frustum.intersectsSphere(c.sphere);
    }
    for (i = 0; i < propGroups.length; i++) {
      var pg = propGroups[i];
      var dist = pg.sphere.center.distanceTo(cam);
      if (dist > FAR_TREE || !frustum.intersectsSphere(pg.sphere)) { pg.group.visible = false; continue; }
      pg.group.visible = true;
      var useNear = dist < NEAR_TREE;
      for (var j = 0; j < pg.near.length; j++) {
        pg.near[j].visible = useNear;
        pg.far[j].visible = !useNear;
        pg.near[j].castShadow = useNear && dist < 380;
      }
    }
    for (i = 0; i < targetMeshes.length; i++) {
      var tg = world.targets[i];
      targetMeshes[i].visible = tg.alive &&
        (tg.pos[0] - cam.x) * (tg.pos[0] - cam.x) + (tg.pos[1] - cam.y) * (tg.pos[1] - cam.y) + (tg.pos[2] - cam.z) * (tg.pos[2] - cam.z) < 2600 * 2600;
    }
  }

  /* ---------------- 任务 ---------------- */
  function regionTotal() { return W.REGION_NAMES.length; }

  function discover() {
    if (state.onGround || state.crashed) return;
    var r = world.regionAt(state.x, state.y, state.z);
    if (r && regions.indexOf(r) < 0) {
      regions.push(r);
      HUD.toast("发现地貌：" + r + "（" + regions.length + "/" + regionTotal() + "）", 2800);
      if (audio) audio.play("discover");
    }
    var lm = world.landmarkNear(state.x, state.y, state.z);
    if (lm && landmarks.indexOf(lm) < 0) {
      landmarks.push(lm);
      HUD.toast("发现地标：" + lm, 2800);
      if (audio) audio.play("discover");
    }
  }

  /** 到飞机的距离（米）：给音效做距离衰减与声速延迟 */
  function distTo(p) {
    var dx = p[0] - state.x, dy = p[1] - state.y, dz = p[2] - state.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  function handleEvents() {
    while (state.events.length) {
      var e = state.events.shift();
      if (e.type === "liftoff") { HUD.toast("离地！", 1500); if (audio) audio.play("liftoff"); }
      else if (e.type === "takeoff") { HUD.toast("起飞成功 · 自由飞行吧", 2600); if (audio) audio.play("takeoff"); }
      else if (e.type === "touchdown") {
        HUD.toast("接地 " + e.quality + "（下沉率 " + e.vs.toFixed(1) + " m/s）" + (e.kind === "runway" ? "" : " · 场外"), 2800);
        if (e.kind === "runway") WP.refill(weapons);
        if (audio) audio.play("touchdown", { sink: e.vs, rough: e.kind !== "runway" });
      } else if (e.type === "landed") { WP.refill(weapons); if (audio) audio.play("landed"); finish(true); }
      else if (e.type === "stopped") { HUD.toast("已在场外停稳 · 未在跑道", 3000); if (audio) audio.play("stopped"); }
      else if (e.type === "crash") {
        fx.explode([state.x, state.y, state.z], 1.4);
        if (audio) audio.play("crash");
        finish(false);
      }
    }
    while (weapons.events.length) {
      var w = weapons.events.shift();
      if (w.type === "muzzle") { fx.muzzle(w.pos, w.dir, state.vx, state.vy, state.vz); lastCombat = simTime; if (audio) audio.play("muzzle"); }
      else if (w.type === "spark") { fx.spark(w.pos, w.normal); if (audio) audio.play("spark", { distance: distTo(w.pos) }); }
      else if (w.type === "missileLaunch") {
        fx.launch(w.pos, [0, 0, 0], state.vx, state.vy, state.vz);
        fovKick = 5;
        lastCombat = simTime;
        if (audio) { audio.play("missileLaunch"); if (w.locked) audio.play("lock"); }
      } else if (w.type === "explode") { fx.explode(w.pos, w.scale); if (audio) audio.play("explode", { distance: distTo(w.pos) }); }
      else if (w.type === "targetDown") {
        fx.burst(w.pos);
        fx.explode(w.pos, 0.8);
        HUD.toast("击落靶标 " + weapons.targetsDown + " / " + world.targets.length, 2200);
        if (audio) audio.play("targetDown", { distance: distTo(w.pos) });
      }
    }
  }

  function finish(ok) {
    var mm = Math.floor(state.flightTime / 60), ss = Math.floor(state.flightTime % 60);
    var stats = [
      ["飞行时间", mm + " 分 " + String(ss).padStart(2, "0") + " 秒"],
      ["航程", (state.distance / 1000).toFixed(1) + " km"],
      ["最高离地", Math.round(state.maxAlt) + " m"],
      ["最高速度", Math.round(state.maxSpeed * 3.6) + " km/h"],
      ["探索地貌", regions.length + " / " + regionTotal()],
      ["发现地标", landmarks.length + " / " + world.landmarks.length],
      ["击落靶标", weapons.targetsDown + " / " + world.targets.length]
    ];
    if (ok) {
      stats.unshift(["接地质量", state.touchdownQuality + "（" + state.touchdownVs.toFixed(1) + " m/s）"]);
      HUD.showResult("🛬 降落完成", "你已从跑道起飞、飞越世界并安全返回机场。", stats, true);
    } else {
      stats.unshift(["坠毁原因", state.crashed.reason + (state.crashed.model ? "（" + state.crashed.model + "）" : "")]);
      HUD.showResult("💥 坠毁", "按 R 或点击「再飞一次」回到跑道重新开始。", stats, false);
    }
  }

  function reset() {
    state = F.createState(world);
    weapons = WP.create(world);
    world.targets.forEach(function (t) { t.alive = true; });
    ap = null;
    regions = [];
    landmarks = [];
    acc = 0;
    lastCombat = -99;
    if (gfx2) gfx2.reset();
    HUD.hideResult();
    updateCamera(0, true);
    $("btn-autopilot").classList.remove("on");
  }

  /* ---------------- 输入 ---------------- */
  function manualInput(dt) {
    var inv = settings.invert ? -1 : 1;
    var pitch = (((keys.KeyS || keys.ArrowDown) ? 1 : 0) - ((keys.KeyW || keys.ArrowUp) ? 1 : 0)) * inv;
    var roll = ((keys.KeyD || keys.ArrowRight) ? 1 : 0) - ((keys.KeyA || keys.ArrowLeft) ? 1 : 0);
    var yaw = (keys.KeyE ? 1 : 0) - (keys.KeyQ ? 1 : 0);
    if (keys.ShiftLeft || keys.ShiftRight || keys.PageUp) state.throttle = Math.min(1, state.throttle + 0.55 * dt);
    if (keys.KeyZ || keys.PageDown) state.throttle = Math.max(0, state.throttle - 0.55 * dt);
    return {
      pitch: pitch, roll: roll, yaw: yaw, throttle: state.throttle, brake: !!keys.Space,
      fire: !!keys.KeyJ || !!keys.Mouse0, missile: !!keys.KeyK || !!keys.Mouse2
    };
  }

  function anyManual() {
    return keys.KeyW || keys.KeyS || keys.KeyA || keys.KeyD || keys.KeyQ || keys.KeyE ||
      keys.ArrowUp || keys.ArrowDown || keys.ArrowLeft || keys.ArrowRight ||
      keys.ShiftLeft || keys.ShiftRight || keys.KeyZ || keys.PageUp || keys.PageDown;
  }

  function setAutopilot(mode) {
    ap = mode ? AP.create(world, { mode: mode }) : null;
    $("btn-autopilot").classList.toggle("on", !!ap);
    if (ap) HUD.toast(mode === "tour" ? "自动观光：山脉 → 森林 → 湖泊 → 沙漠 → 港口 → 远洲 → 降落" : "自动返航降落", 3000);
    if (audio) audio.play("ui");
  }

  function togglePause(force) {
    paused = force === undefined ? !paused : force;
    $("overlay-pause").hidden = !paused;
    if (audio) audio.play("ui");
  }

  /* ---------------- 天气 / 画面控制 ---------------- */
  function setWeather(id) {
    if (!WX.setPreset(weather, id)) return;
    settings.weather = id;
    HUD.toast(WX.PRESETS[id].icon + " 天气：" + WX.PRESETS[id].label, 1600);
    syncEnvPanel();
  }

  function cycleWeather(dir) {
    var n = WX.ORDER.length;
    var i = WX.ORDER.indexOf(weather.preset);
    setWeather(WX.ORDER[(i + (dir || 1) + n) % n]);
  }

  function adjustWind(delta) {
    WX.setWindSpeed(weather, weather.windSpeed + delta);
    HUD.toast("风速 " + weather.windSpeed.toFixed(0) + " m/s", 900);
    syncEnvPanel();
  }

  function setQuality(name) {
    if (!gfx.setQuality(name)) return;
    settings.quality = name;
    wfx.attachClouds(cloudGroup, cloudMeshes);   // 云实例数按新档位重算
    HUD.toast("画质：" + gfx.qualityInfo().label, 1200);
    syncEnvPanel();
  }

  function toggleEnvPanel() {
    var el = $("panel-env");
    el.hidden = !el.hidden;
    $("btn-env").classList.toggle("on", !el.hidden);
    if (!el.hidden) {
      $("panel-audio").hidden = true;
      syncEnvPanel();
      syncAudioPanel();
    }
  }

  /** 把当前状态回写到面板控件（面板是状态的镜像，不是状态的来源） */
  function syncEnvPanel() {
    var btns = $("wx-buttons").children;
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle("on", btns[i].getAttribute("data-wx") === weather.preset);
    $("wx-intensity").value = weather.intensity;
    $("wx-intensity-val").textContent = weather.intensity.toFixed(2);
    $("wx-wind").value = weather.windSpeed;
    $("wx-wind-val").textContent = weather.windSpeed.toFixed(0) + " m/s";
    $("wx-wind-dir").value = weather.windDirDeg;
    $("wx-wind-dir-val").textContent = weather.windDirDeg.toFixed(0) + "°";
    var qb = $("gfx-quality").children;
    for (var j = 0; j < qb.length; j++) qb[j].classList.toggle("on", qb[j].getAttribute("data-q") === gfx.quality());
    $("gfx-fx").value = gfx2.intensity;
    $("gfx-fx-val").textContent = gfx2.intensity.toFixed(2);
    $("gfx-post").value = gfx.postIntensity;
    $("gfx-post-val").textContent = gfx.postIntensity.toFixed(2);
    $("gfx-bloom").value = gfx.bloomStrength;
    $("gfx-bloom-val").textContent = gfx.bloomStrength.toFixed(2);
    $("gfx-fx-on").checked = settings.fxOn;
    $("gfx-auto").checked = settings.autoQuality;
    var qi = gfx.qualityInfo();
    $("wx-info").textContent = "能见度 " + (WX.derived(weather).visibility > 9000 ? "＞9 km" :
      (WX.derived(weather).visibility / 1000).toFixed(1) + " km") +
      " · 阴影 " + qi.shadow + " · " + (qi.bloom ? "泛光开" : "泛光关") +
      (qi.reflect ? " · 倒影 " + qi.reflect : " · 倒影关") +
      (qi.noise3D ? "" : " · 细节纹理不可用（需 WebGL2）");
  }

  function bindEnvPanel() {
    var host = $("wx-buttons");
    WX.ORDER.forEach(function (id) {
      var p = WX.PRESETS[id];
      var b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.setAttribute("data-wx", id);
      b.textContent = p.icon + " " + p.label;
      b.addEventListener("click", function () { setWeather(id); });
      host.appendChild(b);
    });
    var qhost = $("gfx-quality");
    GFX.QUALITY_ORDER.forEach(function (name) {
      var b2 = document.createElement("button");
      b2.type = "button";
      b2.className = "chip";
      b2.setAttribute("data-q", name);
      b2.textContent = GFX.QUALITY[name].label;
      b2.addEventListener("click", function () { setQuality(name); });
      qhost.appendChild(b2);
    });
    $("wx-intensity").addEventListener("input", function (e) { WX.setIntensity(weather, parseFloat(e.target.value)); syncEnvPanel(); });
    $("wx-wind").addEventListener("input", function (e) { WX.setWindSpeed(weather, parseFloat(e.target.value)); syncEnvPanel(); });
    $("wx-wind-dir").addEventListener("input", function (e) { WX.setWindDir(weather, parseFloat(e.target.value)); syncEnvPanel(); });
    $("gfx-fx").addEventListener("input", function (e) { gfx2.intensity = parseFloat(e.target.value); syncEnvPanel(); });
    $("gfx-post").addEventListener("input", function (e) { gfx.postIntensity = parseFloat(e.target.value); syncEnvPanel(); });
    $("gfx-bloom").addEventListener("input", function (e) { gfx.bloomStrength = parseFloat(e.target.value); syncEnvPanel(); });
    $("gfx-fx-on").addEventListener("change", function (e) { settings.fxOn = e.target.checked; });
    $("gfx-auto").addEventListener("change", function (e) { settings.autoQuality = e.target.checked; lowFpsTime = 0; });
    $("btn-env").addEventListener("click", toggleEnvPanel);
  }

  /* ---------------- 声音：面板 / 快捷键 / 持久化 ---------------- */
  var audioSynced = false;

  function loadAudioVolumes() {
    try { return JSON.parse(localStorage.getItem(MIX.STORAGE_KEY) || "null"); } catch (err) { return null; }
  }

  function saveAudioVolumes() {
    if (!audio) return;
    try { localStorage.setItem(MIX.STORAGE_KEY, JSON.stringify(audio.volumes())); } catch (err) { /* 隐私模式：存不了就算了 */ }
  }

  /** 面板是状态的镜像：每次都从 audio.volumes() 回写，不自己记一份 */
  function syncAudioPanel() {
    if (!audio) return;
    var v = audio.volumes();
    $("aud-master").value = v.master;
    $("aud-master-val").textContent = MIX.volumeText(v.master);
    $("aud-sfx").value = v.sfx;
    $("aud-sfx-val").textContent = MIX.volumeText(v.sfx);
    $("aud-music").value = v.music;
    $("aud-music-val").textContent = MIX.volumeText(v.music);
    $("aud-mute").checked = v.muted;
    $("btn-audio").textContent = v.muted ? "🔇" : "🔊";
    $("btn-audio").classList.toggle("on", !$("panel-audio").hidden);
    // 不支持 WebAudio 时滑块没有消费点：必须禁用并在面板里写明原因，不能静悄悄地不起作用
    var off = !audio.supported();
    ["aud-master", "aud-sfx", "aud-music", "aud-mute"].forEach(function (id) { $(id).disabled = off; });
    $("aud-info").textContent = audio.info();
  }

  function toggleAudioPanel() {
    var el = $("panel-audio");
    el.hidden = !el.hidden;
    // 两个面板共用同一位置且互斥：开声音面板时关掉天气面板（免得叠在一起、也免得多遮住顶部罗盘）
    if (!el.hidden) {
      $("panel-env").hidden = true;
      $("btn-env").classList.remove("on");
    }
    syncAudioPanel();
    if (audio) audio.play("ui");
  }

  function setAudioVolume(key, value) {
    if (!audio) return;
    var v = audio.volumes();
    v[key] = value;
    audio.setVolumes(v);
    saveAudioVolumes();
    syncAudioPanel();
  }

  function toggleMute() {
    if (!audio) return;
    var now = audio.setMuted(!audio.volumes().muted);
    saveAudioVolumes();
    syncAudioPanel();
    HUD.toast(now ? "已静音" : "已取消静音", 1200);
  }

  /** 浏览器要求 AudioContext 必须在用户手势里创建 / 恢复：任何一次点击或按键都试一次 */
  function unlockAudio() {
    if (!audio) return;
    if (audio.unlock() && !audioSynced) { audioSynced = true; syncAudioPanel(); }
  }

  function bindAudioPanel() {
    $("btn-audio").addEventListener("click", toggleAudioPanel);
    $("aud-master").addEventListener("input", function (e) { setAudioVolume("master", parseFloat(e.target.value)); });
    $("aud-sfx").addEventListener("input", function (e) { setAudioVolume("sfx", parseFloat(e.target.value)); });
    $("aud-music").addEventListener("input", function (e) { setAudioVolume("music", parseFloat(e.target.value)); });
    $("aud-mute").addEventListener("change", function (e) {
      if (!audio) return;
      audio.setMuted(e.target.checked);
      saveAudioVolumes();
      syncAudioPanel();
    });
    syncAudioPanel();
  }

  /* 帧率持续过低时自动降一档（只降不升，避免来回振荡） */
  var lowFpsTime = 0;
  function autoQuality(dt) {
    if (!settings.autoQuality || !started || paused) { lowFpsTime = 0; return; }
    if (fps > 0 && fps < 26) lowFpsTime += dt; else lowFpsTime = Math.max(0, lowFpsTime - dt * 0.5);
    if (lowFpsTime < 2.5) return;
    lowFpsTime = 0;
    var order = GFX.QUALITY_ORDER;
    var i = order.indexOf(gfx.quality());
    if (i > 0) {
      setQuality(order[i - 1]);
      HUD.toast("帧率偏低，已自动降到「" + gfx.qualityInfo().label + "」画质", 2200);
    }
  }

  function onKeyDown(e) {
    if (e.repeat) { if (isGameKey(e.code)) e.preventDefault(); return; }
    keys[e.code] = true;
    if (isGameKey(e.code)) e.preventDefault();
    if (!started) {
      if (e.code === "Enter" || e.code === "Space") start(false);
      return;
    }
    switch (e.code) {
      case "KeyP": case "Escape": togglePause(); break;
      case "KeyH": $("overlay-help").hidden = !$("overlay-help").hidden; break;
      case "KeyC": camMode = (camMode + 1) % 2; HUD.toast(camMode ? "座舱视角" : "追尾视角", 1200); if (audio) audio.play("ui"); break;
      case "KeyI": settings.invert = !settings.invert; HUD.setInvert(settings.invert);
        HUD.toast(settings.invert ? "俯仰已反转：W 抬头 / S 低头" : "俯仰恢复：S 抬头 / W 低头", 2200); break;
      case "KeyR": reset(); break;
      case "KeyF": setAutopilot(ap ? null : "return"); break;
      case "KeyG": setAutopilot(ap ? null : "tour"); break;
      case "KeyT": cycleWeather(1); break;
      case "KeyO": toggleEnvPanel(); break;
      case "KeyV": toggleAudioPanel(); break;
      case "KeyM": toggleMute(); break;
      case "BracketLeft": adjustWind(-2); break;
      case "BracketRight": adjustWind(2); break;
      default: break;
    }
    if (ap && anyManual() && e.code !== "KeyF" && e.code !== "KeyG") setAutopilot(null);
  }

  function isGameKey(code) {
    return code === "Space" || code.indexOf("Arrow") === 0 || code === "PageUp" || code === "PageDown";
  }

  function start(demo) {
    $("overlay-start").hidden = true;
    started = true;
    HUD.showHud(true);
    unlockAudio();
    if (audio) audio.play("ui");
    if (demo) setAutopilot("tour");
  }

  /* ---------------- 主循环 ---------------- */
  function stepOnce() {
    var input = ap ? AP.update(ap, state, world) : manualInput(DT);
    if (ap) { state.throttle = input.throttle; input.fire = false; input.missile = false; }
    F.step(state, input, world, DT);
    WP.update(weapons, state, input, world, DT);
    handleEvents();
  }

  var _projView = new THREE.Matrix4();
  function render(dt) {
    simTime += dt;
    syncPlane(dt);
    updateCamera(dt, false);
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(_projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    updateEnvironment();
    updateVisibility();

    // 天气：推进 → 派生参数 → 写进渲染管线（亮度 / 能见度 / 云量 / 降水 / 曝光）
    WX.update(weather, dt);
    var wd = WX.derived(weather);
    gfx.applyWeather(wd);
    var up = F.upOf(state);
    var wind = windVector();
    wfx.update(dt, wd, wind, up);

    // 贴地 / 贴水互动特效（扬尘 / 水花 / 涟漪 / 涡流 / 尾迹 / 接触阴影）
    var g = world.groundAt(state.x, state.y, state.z);
    var b = F.basis(state, up);
    gfx2.update(dt, {
      pos: [state.x, state.y, state.z], up: up, fwd: b.fwd, left: b.left, basis: b,
      speed: state.speed, agl: state.agl, onGround: state.onGround, aoa: state.aoa, roll: state.roll,
      throttle: state.throttle, ground: g,
      surf: world.terrain.surfaceAtPos(state.x, state.y, state.z),
      wind: wind, wetness: wd.wetness, gust: wd.gust, crashed: state.crashed,
      time: simTime, fxEnabled: settings.fxOn
    });

    fx.update(dt);
    // 声音：状态快照 → 连续声参数 + 音乐调度（只读状态，不反过来改任何游戏量）
    if (audio) {
      audio.update(dt, {
        started: started, paused: paused, crashed: !!state.crashed, onGround: state.onGround,
        speed: state.speed, throttle: state.throttle, agl: state.agl, stall: state.stall,
        precip: wd.precip, gust: wd.gust, cloudCover: wd.cloudCover,
        combat: simTime - lastCombat < 3, landed: state.landed, groundKind: g.kind
      });
    }
    // 倒影平面：飞机正下方是水就用实际水面，否则用海平面（倒影只在近处水面生效）
    var wr = g.kind === "water" ? g.y : T.R + T.SEA - T.WATER_DROP;
    gfx.render({ waterPlane: { pos: [up[0] * wr, up[1] * wr, up[2] * wr], up: up } });

    discoverTimer += dt;
    if (discoverTimer > 0.4) { discoverTimer = 0; discover(); }

    HUD.update(state, {
      airport: F.airportBearing(state, world),
      status: F.statusText(state),
      fps: fps,
      regions: regions,
      regionTotal: regionTotal(),
      landmarks: landmarks,
      landmarkTotal: world.landmarks.length,
      autopilot: ap ? ({ takeoff: "起飞", climb: "爬升", enroute: "巡航", final: "五边进近", flare: "拉平", rollout: "滑跑刹车" }[ap.phase] || ap.phase) : "",
      weapons: weapons,
      targetTotal: world.targets.length,
      weather: wd,
      quality: gfx.qualityInfo()
    });
    HUD.drawCompass(F.headingDeg(state), F.airportBearing(state, world).bearing);
    HUD.drawAttitude(state.pitch, state.roll);
    HUD.drawMap(state, world, weapons, F.headingDeg(state));
  }

  function frame(now) {
    var dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsFrames++;
    fpsTime += dt;
    if (fpsTime >= 0.5) { fps = Math.round(fpsFrames / fpsTime); fpsFrames = 0; fpsTime = 0; }
    if (started && !paused && !frozen) {
      acc += dt;
      var steps = 0;
      while (acc >= DT && steps < 30) { stepOnce(); acc -= DT; steps++; }
      if (steps === 30) acc = 0;
    }
    autoQuality(dt);
    render(dt);
    requestAnimationFrame(frame);
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    try {
      if (!THREE) throw new Error("three.js 未加载");
      if (!DATA) throw new Error("模型数据未加载");
      $("loading-text").textContent = "正在解析模型…";
      initRenderer();
      models = buildModels();
      $("loading-text").textContent = "正在生成星球…";
      var boxes = {};
      Object.keys(DATA.manifest).forEach(function (k) { boxes[k] = DATA.manifest[k].bbox; });
      world = W.build({ boxes: boxes });
      state = F.createState(world);
      weapons = WP.create(world);
      fx = FX.create(THREE, scene);
      weather = WX.create({ preset: settings.weather || "clear" });
      wfx = WFX.create(gfx, { planetR: T.R });
      gfx2 = GFX2.create(gfx, world);
      audio = AUDIO.create({ volumes: loadAudioVolumes() });
      syncAudioPanel();
      HUD.init(world, W.REGION_NAMES);
      addPlacements();
      addProps();
      addClouds();
      wfx.attachClouds(cloudGroup, cloudMeshes);
      addTargets();
      addPlane();
      updateCamera(0, true);

      // 分块生成地形网格（由近及远），避免一次性卡死主线程
      var order = [];
      var CH = M.CHUNK, per = T.N / CH;
      var a = world.airport;
      for (var f = 0; f < T.FACES; f++) {
        for (var cj = 0; cj < per; cj++) {
          for (var ci = 0; ci < per; ci++) {
            var c = world.terrain.cellCenter(f, ci * CH + CH / 2, cj * CH + CH / 2);
            var d = Math.acos(Math.max(-1, Math.min(1, c[0] * a.dir[0] + c[1] * a.dir[1] + c[2] * a.dir[2])));
            order.push({ f: f, ci: ci, cj: cj, d: d });
          }
        }
      }
      order.sort(function (x, y) { return x.d - y.d; });
      var done = 0;
      $("loading-text").textContent = "正在生成体素地形…";
      function next() {
        var end = Math.min(order.length, done + 24);
        for (; done < end; done++) addChunk(order[done].f, order[done].ci, order[done].cj);
        $("loading-bar").style.width = Math.round(done / order.length * 100) + "%";
        $("loading-sub").textContent = done + " / " + order.length + " 块";
        if (done < order.length) { setTimeout(next, 0); return; }
        finishBoot();
      }
      next();
    } catch (err) {
      fatal(String(err && err.message ? err.message : err));
      throw err;
    }
  }

  function finishBoot() {
    ready = true;
    $("loading").classList.add("done");
    setTimeout(function () { $("loading").hidden = true; }, 450);
    $("overlay-start").hidden = false;
    render(0.016);
    last = performance.now();
    requestAnimationFrame(frame);
    if (location.hash === "#demo") start(true);
  }

  function bind() {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", function (e) { keys[e.code] = false; });
    window.addEventListener("blur", function () { keys = {}; });
    window.addEventListener("resize", function () { gfx.resize(); });
    // 声音引擎的解锁必须发生在用户手势里；标签页切到后台时整体挂起（省电，回来时不会堆一大段音乐）
    window.addEventListener("pointerdown", unlockAudio);
    window.addEventListener("keydown", unlockAudio);
    document.addEventListener("visibilitychange", function () {
      if (audio) audio.setSuspended(document.hidden);
    });
    bindEnvPanel();
    bindAudioPanel();
    var canvas = $("scene");
    canvas.addEventListener("mousedown", function (e) { keys["Mouse" + e.button] = true; });
    window.addEventListener("mouseup", function (e) { keys["Mouse" + e.button] = false; });
    canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    $("btn-start").addEventListener("click", function () { start(false); });
    $("btn-demo").addEventListener("click", function () { start(true); });
    $("btn-help").addEventListener("click", function () { $("overlay-help").hidden = false; });
    $("btn-help-close").addEventListener("click", function () { $("overlay-help").hidden = true; });
    $("btn-pause").addEventListener("click", function () { togglePause(); });
    $("btn-resume").addEventListener("click", function () { togglePause(false); });
    $("btn-restart").addEventListener("click", function () { togglePause(false); reset(); });
    $("btn-camera").addEventListener("click", function () { camMode = (camMode + 1) % 2; });
    $("btn-autopilot").addEventListener("click", function () { setAutopilot(ap ? null : "return"); });
    $("btn-again").addEventListener("click", function () { reset(); });
    $("btn-continue").addEventListener("click", function () { HUD.hideResult(); });
  }

  /* 验收探针：只读状态 + 手动推进物理（不改任何游戏规则） */
  window.__vf = {
    isReady: function () { return ready; },
    state: function () { return state; },
    weapons: function () { return weapons; },
    world: function () { return world; },
    keys: keys,
    setPaused: function (v) { paused = !!v; $("overlay-pause").hidden = !paused; },
    /** 冻结主循环里的物理推进（不弹暂停界面），验收脚本用它做确定性快进 */
    setFrozen: function (v) { frozen = !!v; },
    setAutopilot: setAutopilot,
    reset: reset,
    start: start,
    /* ---- 天气 / 画面（验收与调试用） ---- */
    weather: function () { return WX.derived(weather); },
    setWeather: function (id) { setWeather(id); return WX.derived(weather); },
    setWind: function (v) { WX.setWindSpeed(weather, v); syncEnvPanel(); return WX.derived(weather); },
    setWindDir: function (d) { WX.setWindDir(weather, d); syncEnvPanel(); return WX.derived(weather); },
    setIntensity: function (k) { WX.setIntensity(weather, k); syncEnvPanel(); return WX.derived(weather); },
    setQuality: function (name) { setQuality(name); return gfx.qualityInfo(); },
    setFxIntensity: function (k) { gfx2.intensity = k; syncEnvPanel(); return gfx2.intensity; },
    setPostIntensity: function (k) { gfx.postIntensity = k; syncEnvPanel(); return gfx.postIntensity; },
    setFxEnabled: function (v) { settings.fxOn = !!v; return settings.fxOn; },
    /* ---- 声音（验收与调试用） ---- */
    audio: function () { return audio ? audio.probe() : null; },
    setVolume: function (key, v) { setAudioVolume(key, v); return audio.volumes(); },
    setMuted: function (v) { audio.setMuted(v); syncAudioPanel(); return audio.volumes().muted; },
    /** 清空互动特效的粒子与尾迹（验收换场景时用，避免上一场的残留粒子混进来） */
    resetFx: function () { gfx2.reset(); return true; },
    gfxInfo: function () {
      var i = gfx.qualityInfo();
      i.calls = gfx.stats().calls;
      i.programs = gfx.stats().programs;
      i.rain = wfx.stats().rain;
      i.clouds = wfx.stats().clouds;
      return i;
    },
    /** 渲染管线对象本身（调试用） */
    gfx: function () { return gfx; },
    fxInfo: function () {
      var c = gfx2.counts();
      c.last = JSON.parse(JSON.stringify(gfx2.last));
      c.intensity = gfx2.intensity;
      return c;
    },
    /** 只推进画面（天气过渡 + 特效粒子 + 渲染），不动飞行物理 */
    advance: function (seconds, dt) {
      var step = dt || 1 / 30;
      var n = Math.max(1, Math.round(seconds / step));
      for (var i = 0; i < n; i++) render(step);
      return this.snapshot();
    },
    /**
     * 验收辅助（仅供 tools/ 下的脚本使用）：把飞机摆到指定经纬度上空 / 地面，
     * 摆完立即同步相机并渲染一帧。不改动任何游戏规则。
     * @param {{lat:number, lon:number, agl?:number, speed?:number, heading?:number, onGround?:boolean, pitch?:number, throttle?:number}} o
     */
    place: function (o) {
      var d = T.ll(o.lat, o.lon);
      var g0 = world.groundAt(d[0] * T.R, d[1] * T.R, d[2] * T.R);
      var r = g0.y + F.P.gear + (o.agl || 0);
      state.x = d[0] * r; state.y = d[1] * r; state.z = d[2] * r;
      var fr = W.frameAt(state.x, state.y, state.z);
      var hd = (o.heading || 0) * Math.PI / 180;
      state.hx = fr.north[0] * Math.cos(hd) + fr.east[0] * Math.sin(hd);
      state.hy = fr.north[1] * Math.cos(hd) + fr.east[1] * Math.sin(hd);
      state.hz = fr.north[2] * Math.cos(hd) + fr.east[2] * Math.sin(hd);
      var sp = o.speed === undefined ? 45 : o.speed;
      state.vx = state.hx * sp; state.vy = state.hy * sp; state.vz = state.hz * sp;
      state.speed = sp;
      state.vs = 0;
      state.aoa = o.aoa === undefined ? 0.02 : o.aoa;
      state.pitch = o.pitch || 0;
      state.roll = 0;
      state.onGround = !!o.onGround;
      state.phase = o.onGround ? "rollout" : "airborne";
      state.tookOff = !o.onGround;
      state.throttle = o.throttle === undefined ? 0.7 : o.throttle;
      state.crashed = null;
      state.agl = Math.max(0, Math.sqrt(state.x * state.x + state.y * state.y + state.z * state.z) - F.P.gear - g0.y);
      updateCamera(0, true);
      render(0.016);
      return { ground: g0.kind, agl: state.agl };
    },
    /**
     * 验收辅助（仅供 tools/verify_game.js 使用）：把飞机摆到最近存活靶标后方 260 m 并对准它，
     * 用来验证「导弹锁定 → 命中 → 击落反馈」这条链路。摆完立即同步相机并渲染一帧。
     */
    aimAtNearestTarget: function () {
      var best = null, bd = Infinity;
      world.targets.forEach(function (t) {
        if (!t.alive) return;
        var dx = t.pos[0] - state.x, dy = t.pos[1] - state.y, dz = t.pos[2] - state.z;
        var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < bd) { bd = d; best = t; }
      });
      if (!best) return null;
      // 水平接近：在靶标同一高度、绕它试 8 个方向，挑一条航线下方地形都低 25 m 以上的（不会触发低空规避、也不会被山挡住）
      var upT = norm(best.pos);
      var tanA = norm(cross(upT, [0.3, 0.9, 0.2]));
      var tanB = cross(upT, tanA);
      var pick = null;
      for (var k2 = 0; k2 < 8 && !pick; k2++) {
        var ang = k2 * Math.PI / 4;
        var off = [tanA[0] * Math.cos(ang) + tanB[0] * Math.sin(ang), tanA[1] * Math.cos(ang) + tanB[1] * Math.sin(ang), tanA[2] * Math.cos(ang) + tanB[2] * Math.sin(ang)];
        var clear = true;
        for (var q = 1; q <= 5 && clear; q++) {
          var f2 = 260 * q / 6;
          var px = best.pos[0] + off[0] * f2, py = best.pos[1] + off[1] * f2, pz = best.pos[2] + off[2] * f2;
          var rr = Math.sqrt(px * px + py * py + pz * pz);
          var g2 = world.groundAt(px, py, pz);
          if (rr - g2.y < 25) clear = false;
        }
        if (clear) pick = off;
      }
      if (!pick) pick = tanA;
      state.x = best.pos[0] + pick[0] * 260; state.y = best.pos[1] + pick[1] * 260; state.z = best.pos[2] + pick[2] * 260;
      var dir = norm([best.pos[0] - state.x, best.pos[1] - state.y, best.pos[2] - state.z]);
      var up = F.upOf(state);
      var k = dir[0] * up[0] + dir[1] * up[1] + dir[2] * up[2];
      var h = norm([dir[0] - up[0] * k, dir[1] - up[1] * k, dir[2] - up[2] * k]);
      state.hx = h[0]; state.hy = h[1]; state.hz = h[2];
      state.pitch = Math.asin(Math.max(-0.6, Math.min(0.6, k)));   // 机头对准靶标（不只对水平航向）
      state.roll = 0;
      state.vx = dir[0] * 45; state.vy = dir[1] * 45; state.vz = dir[2] * 45;
      state.onGround = false; state.phase = "airborne"; state.tookOff = true;
      updateCamera(0, true);
      render(0.016);
      return { id: best.id, distance: 260 };
    },
    /** 推进 seconds 秒物理（忽略暂停与冻结），对齐相机后渲染一帧 */
    step: function (seconds) {
      var n = Math.round(seconds / DT);
      for (var i = 0; i < n; i++) stepOnce();
      updateCamera(0, true);
      render(0.016);
      return this.snapshot();
    },
    snapshot: function () {
      var g = world.groundAt(state.x, state.y, state.z);
      return {
        x: state.x, y: state.y, z: state.z, speed: state.speed, vs: state.vs, agl: state.agl,
        altitude: state.altitude, pitch: state.pitch, roll: state.roll, throttle: state.throttle,
        heading: F.headingDeg(state),
        onGround: state.onGround, phase: state.phase, tookOff: state.tookOff, landed: state.landed,
        crashed: state.crashed, stall: state.stall, ceiling: state.ceiling,
        touchdownVs: state.touchdownVs, quality: state.touchdownQuality, ground: g.kind,
        regions: regions.slice(), landmarks: landmarks.slice(), autopilot: ap ? ap.phase : null,
        started: started, distance: state.distance, flightTime: state.flightTime,
        bullets: weapons.bullets.length, missiles: weapons.missiles.length,
        missilesLeft: weapons.missilesLeft, shots: weapons.shots, hits: weapons.hits,
        targetsDown: weapons.targetsDown, targetsAlive: world.targets.filter(function (t) { return t.alive; }).length,
        fxShake: fx.shake,
        weather: WX.derived(weather),
        groundFx: gfx2.counts(),
        gfxQuality: gfx.quality()
      };
    },
    counts: function () {
      var tris = 0, meshes = 0;
      scene.traverseVisible(function (o) {
        if (!o.isMesh || !o.geometry) return;
        meshes++;
        var g = o.geometry;
        tris += (g.index ? g.index.count : g.attributes.position.count) / 3 * (o.isInstancedMesh ? o.count : 1);
      });
      return {
        sceneObjects: scene.children.length, visibleMeshes: meshes, triangles: Math.round(tris),
        chunks: chunks.length, propGroups: propGroups.length,
        placements: world.placements.length, props: world.propCount, targets: world.targets.length
      };
    }
  };

  bind();
  boot();
})();
