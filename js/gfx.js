/*!
 * gfx.js · 渲染管线（three.js r128，零依赖）
 *
 * 相对原实现改了什么：
 *   - 线性工作流：地形 / 水面的顶点色按 sRGB 存、shader 里转线性，模型顶点色本身就是线性值；
 *     光照在线性空间叠加，渲染到 HDR（半浮点）目标，最后统一 ACES 色调映射 + sRGB 编码。
 *     （原来 sRGB 值直接相加，光一强就发灰、过曝成一片白。）
 *   - 后处理链：场景 → 亮部提取 → 两级高斯模糊 → 合成（bloom / 曝光 / 色调映射 /
 *     对比度 / 饱和度 / 暗角 / 颗粒 / 抖动），全部手写（r128 的 UMD 包不带 examples/jsm）。
 *   - 材质：地形 / 水面 / 模型改用逐像素光照（Standard），注入
 *     「sRGB→线性、程序化细节噪声、法线扰动、云影、湿润度、指数高度雾」。
 *   - 天空：自定义着色器（天顶 / 地平线渐变 + 太阳盘与光晕 + 高层云 + 地平线雾带），
 *     与地面共用同一个雾色，地平线自然融合。
 *   - 水面：菲涅尔、程序化天空反射、太阳高光、动态波纹法线、互动涟漪、平面倒影。
 *
 * 所有天气相关量都挂在 gfx.uniforms 上，由 applyWeather() 一次写入，
 * 各材质通过 onBeforeCompile 引用同一批 uniform 对象（改一次全局生效）。
 *
 * 降级：没有 WebGL2 / 半浮点目标时，细节噪声与 bloom / 倒影自动关闭（材质 define 控制），
 * 画面退回「线性空间 + 色调映射 + 雾」，不会黑屏。
 */
(function (root) {
  "use strict";

  var THREE = root.THREE;

  /* ---------------- 画质档位 ---------------- */
  var QUALITY = {
    low:    { label: "低", pixelRatio: 1.0,  rtScale: 0.75, msaa: 0, shadow: 1024, bloom: false, reflect: 0,    detail: 0, particles: 0.45, cloudOctave: 0 },
    medium: { label: "中", pixelRatio: 1.25, rtScale: 1.0,  msaa: 2, shadow: 2048, bloom: true,  reflect: 512,  detail: 1, particles: 0.75, cloudOctave: 2 },
    high:   { label: "高", pixelRatio: 2.0,  rtScale: 1.0,  msaa: 4, shadow: 4096, bloom: true,  reflect: 1024, detail: 2, particles: 1.0,  cloudOctave: 3 }
  };
  var QUALITY_ORDER = ["low", "medium", "high"];

  /* ---------------- GLSL 公共片段 ---------------- */

  /** 所有材质共用：雾、天空、云影。噪声部分由 VF_NOISE3D 包住（无 WebGL2 时整体缺席） */
  var GLSL_SHARED = [
    "#ifdef VF_NOISE3D",
    "precision highp sampler3D;",     // 必须在 uniform 之前声明（GLSL 规定精度声明先于使用）
    "uniform sampler3D uNoise;",
    "#endif",
    "uniform float uTime;",
    "uniform vec3 uSunDir;",
    "uniform vec3 uSunColor;",
    "uniform float uSunPower;",
    "uniform vec3 uSkyZenith;",
    "uniform vec3 uSkyHorizon;",
    "uniform vec3 uFogColor;",
    "uniform float uSigma;",
    "uniform float uFogFalloff;",
    "uniform float uPlanetR;",
    "uniform float uCloudCover;",
    "uniform float uCloudShadow;",
    "uniform float uWetness;",
    "uniform float uWave;",
    "uniform vec3 uUp;",
    "",
    "float vfHash2(vec2 p) {",
    "  vec3 q = fract(vec3(p.xyx) * 0.1031);",
    "  q += dot(q, q.yzx + 33.33);",
    "  return fract((q.x + q.y) * q.z);",
    "}",
    "#ifdef VF_NOISE3D",
    "/** 噪声纹理的一个通道（0..1），p 为世界坐标 × 频率 */",
    "float vfNoise(vec3 p, float ch) {",
    "  vec4 n = texture(uNoise, p);",
    "  return ch < 0.5 ? n.r : (ch < 1.5 ? n.g : (ch < 2.5 ? n.b : n.a));",
    "}",
    "#endif",
    "/** 指数高度雾：密度随离地高度按 exp(−k·h) 衰减，沿视线解析积分 */",
    "float vfFogFactor(vec3 worldPos) {",
    "  vec3 d = worldPos - cameraPosition;",
    "  float dist = length(d);",
    "  float h0 = max(length(cameraPosition) - uPlanetR, 0.0);",
    "  float h1 = max(length(worldPos) - uPlanetR, 0.0);",
    "  float dh = h1 - h0;",
    "  float k = uFogFalloff;",
    "  float t = abs(dh) > 0.01 ? (1.0 - exp(-k * dh)) / (k * dh) : 1.0;",
    "  return 1.0 - exp(-uSigma * dist * exp(-k * h0) * t);",
    "}",
    "/** 天空颜色（与天空穹顶同一函数）：dir 为世界空间单位向量 */",
    "vec3 vfSky(vec3 dir, vec3 up) {",
    "  float h = dot(dir, up);",
    "  float k = pow(clamp(h, 0.0, 1.0), 0.52);",
    "  vec3 col = mix(uSkyHorizon, uSkyZenith, k);",
    "  col = mix(col, uFogColor, smoothstep(0.10, -0.03, h));",
    "  float sd = max(dot(dir, uSunDir), 0.0);",
    "  float vis = 1.0 - uCloudCover * 0.82;",
    "  col += uSunColor * uSunPower * vis * (pow(sd, 12.0) * 0.05 + pow(sd, 90.0) * 0.14);",
    "  return col;",
    "}",
    "/** 云影：低频噪声随时间滚动，覆盖率越高阴影越实 */",
    "float vfCloudShade(vec3 worldPos) {",
    "#ifdef VF_NOISE3D",
    "  vec3 p = worldPos * 0.00085 + vec3(uTime * 0.006, 0.0, uTime * 0.004);",
    "  float n = vfNoise(p, 0.0) * 0.62 + vfNoise(p * 2.3, 1.0) * 0.38;",
    "  float c = smoothstep(1.0 - uCloudCover * 0.95, 1.12 - uCloudCover * 0.75, n + 0.12);",
    "  return 1.0 - uCloudShadow * c;",
    "#else",
    "  return 1.0;",
    "#endif",
    "}"
  ].join("\n");

  /** 顶点侧：世界坐标 / 世界法线 / 格内 uv / 地表类型 */
  var GLSL_VERT_PARS = [
    "varying vec3 vWorldPos;",
    "varying vec3 vWorldNormal;",
    "varying vec2 vCell;",
    "varying float vSurf;",
    "attribute vec2 aCell;",
    "attribute float aSurf;"
  ].join("\n");

  /** 世界坐标与世界法线（实例化要额外乘 instanceMatrix） */
  var GLSL_VERT_MAIN = [
    "vec4 vfWorld = vec4(transformed, 1.0);",
    "vec3 vfNrm = objectNormal;",
    "#ifdef USE_INSTANCING",
    "  vfWorld = instanceMatrix * vfWorld;",
    "  vfNrm = mat3(instanceMatrix) * vfNrm;",
    "#endif",
    "vfWorld = modelMatrix * vfWorld;",
    "vWorldPos = vfWorld.xyz;",
    "vWorldNormal = normalize(mat3(modelMatrix) * vfNrm);"
  ].join("\n");

  /** 片元侧：地表细节参数（按地表类型给：x = 反照率抖动，y = 法线扰动，z = 粗糙度修正） */
  var GLSL_SURFACE = [
    "vec3 vfSurfaceDetail(float surf) {",
    "  if (surf < 0.5) return vec3(0.20, 0.35, 0.0);",          // 草地
    "  if (surf < 2.5) return vec3(0.16, 0.30, 0.0);",          // 深草 / 高山草甸
    "  if (surf < 5.5) return vec3(0.10, 0.42, -0.05);",        // 沙 / 沙滩
    "  if (surf < 7.5) return vec3(0.24, 0.62, -0.08);",        // 岩石
    "  if (surf < 8.5) return vec3(0.07, 0.22, -0.20);",        // 雪
    "  if (surf < 10.5) return vec3(0.14, 0.40, -0.10);",       // 海床 / 河床
    "  return vec3(0.18, 0.34, 0.0);",                          // 苔原 / 台地
    "}"
  ].join("\n");

  /* ---------------- 噪声纹理 ---------------- */
  function hashInt(x, y, z, s) {
    var h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 2147483647) ^ Math.imul(s | 0, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  /** 32³ 的四通道白噪声体：线性过滤 + 重复寻址后就是周期性的 value noise */
  function makeNoise3D(size) {
    var data = new Uint8Array(size * size * size * 4);
    var o = 0;
    for (var z = 0; z < size; z++) {
      for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) {
          data[o++] = Math.floor(hashInt(x, y, z, 11) * 256);
          data[o++] = Math.floor(hashInt(x, y, z, 23) * 256);
          data[o++] = Math.floor(hashInt(x, y, z, 37) * 256);
          data[o++] = Math.floor(hashInt(x, y, z, 51) * 256);
        }
      }
    }
    var tex = new THREE.DataTexture3D(data, size, size, size);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.wrapR = THREE.RepeatWrapping;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    return tex;
  }

  /* ---------------- 注入工具 ---------------- */
  /** 替换着色器里的一段文本；替换失败必须看得见（静默失败 = 效果凭空消失） */
  function inject(src, find, replace, tag) {
    if (src.indexOf(find) < 0) {
      if (typeof console !== "undefined" && console.warn) console.warn("[gfx] 注入点缺失：" + tag + " → " + find);
      return src;
    }
    return src.split(find).join(replace);
  }

  /* ---------------- 主入口 ---------------- */
  function create(canvas, opts) {
    opts = opts || {};
    var renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: false, powerPreference: "high-performance" });
    var gl = renderer.getContext();
    var isGL2 = !!renderer.capabilities.isWebGL2;
    var halfFloat = false;
    if (isGL2) halfFloat = !!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float");
    else halfFloat = !!gl.getExtension("OES_texture_half_float") && !!gl.getExtension("EXT_color_buffer_half_float");
    var hasNoise3D = isGL2 && typeof THREE.DataTexture3D === "function";

    renderer.outputEncoding = THREE.LinearEncoding;   // 场景输出线性，最后由合成着色器统一编码
    renderer.toneMapping = THREE.NoToneMapping;
    // r128 默认 false：直接光的 irradiance 会被乘以 π（等于漫反射不除 π），在 ACES 之前就过曝。
    // 线性工作流必须打开，否则调光强时「物理直觉」全错。
    renderer.physicallyCorrectLights = true;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.info.autoReset = false;   // 一帧里有多个 pass（倒影 / 场景 / 后处理），统计要整帧累计

    var scene = new THREE.Scene();
    scene.background = null;
    scene.fog = null;                                  // 雾全部走自定义着色器
    var camera = new THREE.PerspectiveCamera(62, 16 / 9, 1, 40000);

    var quality = QUALITY[opts.quality] ? opts.quality : "medium";
    var q = QUALITY[quality];
    var noiseTex = hasNoise3D ? makeNoise3D(32) : null;
    var MAX_RIPPLE = 8;

    /* ---- 共享 uniform：天气 / 环境一次写入，所有材质引用同一批对象 ---- */
    var U = {
      uNoise: { value: noiseTex },
      uTime: { value: 0 },
      uSunDir: { value: new THREE.Vector3(0.4, 0.8, -0.4).normalize() },
      uSunColor: { value: new THREE.Color(1, 0.95, 0.87) },
      uSunPower: { value: 3 },
      uSkyZenith: { value: new THREE.Color(0.1, 0.28, 0.66) },
      uSkyHorizon: { value: new THREE.Color(0.56, 0.72, 0.92) },
      uFogColor: { value: new THREE.Color(0.6, 0.74, 0.92) },
      uSigma: { value: 0.00042 },
      uFogFalloff: { value: 0.0035 },
      uPlanetR: { value: opts.planetR || 1500 },
      uCloudCover: { value: 0.18 },
      uCloudShadow: { value: 0.22 },
      uWetness: { value: 0 },
      uWave: { value: 1 },
      uUp: { value: new THREE.Vector3(0, 1, 0) },
      // 水面互动：涟漪（xyz = 世界坐标，w = 强度 0..1）+ 飞机下洗气流
      uRipple: { value: [] },
      uWashPos: { value: new THREE.Vector3() },
      uWashAmp: { value: 0 },
      // 倒影
      uReflectTex: { value: null },
      uReflectMatrix: { value: new THREE.Matrix4() },
      uReflectOn: { value: 0 },
      // 画质档位的细节层级（0 / 1 / 2）：放共享 uniform 上，切档时只改值、不必重新编译着色器
      uDetail: { value: q.detail }
    };
    for (var ri = 0; ri < MAX_RIPPLE; ri++) U.uRipple.value.push(new THREE.Vector4(0, 0, 0, 0));

    /* ---- 灯光 ---- */
    var hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1.0);
    scene.add(hemi);
    var sun = new THREE.DirectionalLight(0xfff4e0, 3.0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(q.shadow, q.shadow);
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.35;
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 1600;
    scene.add(sun);
    scene.add(sun.target);

    /* ---- 天空穹顶 ---- */
    var skyMat = new THREE.ShaderMaterial({
      defines: hasNoise3D ? { VF_NOISE3D: "" } : {},
      uniforms: {
        uNoise: U.uNoise, uTime: U.uTime, uSunDir: U.uSunDir, uSunColor: U.uSunColor, uSunPower: U.uSunPower,
        uSkyZenith: U.uSkyZenith, uSkyHorizon: U.uSkyHorizon, uFogColor: U.uFogColor, uSigma: U.uSigma,
        uFogFalloff: U.uFogFalloff, uPlanetR: U.uPlanetR, uCloudCover: U.uCloudCover, uCloudShadow: U.uCloudShadow,
        uWetness: U.uWetness, uWave: U.uWave, uUp: U.uUp,
        uCloudOctave: { value: q.cloudOctave }
      },
      vertexShader: [
        "varying vec3 vDir;",
        "void main() {",
        "  vDir = position;",
        "  vec4 p = projectionMatrix * viewMatrix * vec4(position * 20000.0 + cameraPosition, 1.0);",
        "  gl_Position = p.xyww;",     // 永远贴在最远处
        "}"
      ].join("\n"),
      fragmentShader: [
        GLSL_SHARED,
        "uniform float uCloudOctave;",
        "varying vec3 vDir;",
        "void main() {",
        "  vec3 dir = normalize(vDir);",
        "  vec3 up = uUp;",
        "  float h = dot(dir, up);",
        "  vec3 col = vfSky(dir, up);",
        "  // 太阳盘 + 日冕（云量越高越淡）",
        "  float sd = max(dot(dir, uSunDir), 0.0);",
        "  float vis = 1.0 - uCloudCover * 0.86;",
        "  col += uSunColor * uSunPower * vis * (smoothstep(0.99955, 0.99985, sd) * 24.0 + pow(sd, 520.0) * 2.2);",
        "#ifdef VF_NOISE3D",
        "  // 高层云：把视线投到「云壳」上采样 FBM，云量越大越实",
        "  if (h > 0.02 && uCloudOctave > 0.5) {",
        "    vec3 sp = dir * (420.0 / max(h, 0.06));",
        "    vec3 q = sp * 0.0016 + vec3(uTime * 0.011, uTime * 0.004, uTime * 0.007);",
        "    float n = vfNoise(q, 0.0) * 0.55;",
        "    // 每一层都换一个晶格朝向：白噪声三线性插值的菱形图案叠在一起会变成「鱼鳞」",
        "    if (uCloudOctave > 1.5) {",
        "      vec3 q2 = vec3(q.x * 0.8 - q.z * 0.6, q.y + 3.7, q.x * 0.6 + q.z * 0.8) * 2.1;",
        "      n += vfNoise(q2, 1.0) * 0.28;",
        "    }",
        "    if (uCloudOctave > 2.5) {",
        "      vec3 q3 = vec3(q.x * 0.6 + q.z * 0.8, q.y - 1.9, q.z * 0.6 - q.x * 0.8) * 4.3;",
        "      n += vfNoise(q3, 2.0) * 0.17;",
        "    }",
        "    float c = smoothstep(1.02 - uCloudCover * 0.78, 1.22 - uCloudCover * 0.62, n + 0.18);",
        "    float lit = 0.55 + 0.45 * max(dot(dir, uSunDir), 0.0);",
        "    vec3 cc = mix(uFogColor * 0.82, uSkyHorizon * 1.25 + uSunColor * uSunPower * 0.10, lit);",
        "    col = mix(col, cc, c * (0.55 + 0.45 * uCloudCover) * smoothstep(0.02, 0.22, h));",
        "  }",
        "#endif",
        "  gl_FragColor = vec4(col, 1.0);",
        "}"
      ].join("\n"),
      side: THREE.BackSide, depthWrite: false, depthTest: true, fog: false
    });
    var skyDome = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), skyMat);
    skyDome.frustumCulled = false;
    skyDome.renderOrder = -100;
    skyDome.layers.enable(1);          // 倒影相机也要看到天空
    scene.add(skyDome);

    /* ---- 材质工厂 ---- */

    function defines(extra) {
      var d = extra || {};
      if (hasNoise3D) d.VF_NOISE3D = "";
      return d;
    }

    /** 地形：sRGB 顶点色 → 线性，叠加程序化细节与云影，湿润时变暗变亮滑 */
    function makeTerrainMaterial() {
      var m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.94, metalness: 0.0 });
      m.defines = defines();
      m.onBeforeCompile = function (shader) {
        Object.keys(U).forEach(function (k) { shader.uniforms[k] = U[k]; });
        shader.uniforms.uDetail = U.uDetail;
        shader.vertexShader = inject(shader.vertexShader, "#include <common>",
          "#include <common>\n" + GLSL_VERT_PARS, "terrain.vert/common");
        shader.vertexShader = inject(shader.vertexShader, "#include <begin_vertex>",
          "#include <begin_vertex>\nvCell = aCell;\nvSurf = aSurf;", "terrain.vert/begin");
        shader.vertexShader = inject(shader.vertexShader, "#include <worldpos_vertex>",
          "#include <worldpos_vertex>\n" + GLSL_VERT_MAIN, "terrain.vert/worldpos");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <common>", [
          "#include <common>",
          "uniform float uDetail;",
          "varying vec3 vWorldPos;",
          "varying vec3 vWorldNormal;",
          "varying vec2 vCell;",
          "varying float vSurf;",
          GLSL_SHARED,
          GLSL_SURFACE
        ].join("\n"), "terrain.frag/common");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <color_fragment>", [
          "#include <color_fragment>",
          "diffuseColor.rgb = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(2.2));",
          "float vfN1 = 0.5, vfN2 = 0.5, vfN3 = 0.5;",
          "#ifdef VF_NOISE3D",
          "if (uDetail > 0.5) {",
          "  vfN1 = vfNoise(vWorldPos * 0.021, 0.0);",
          "  vfN2 = vfNoise(vWorldPos * 0.19, 1.0);",
          "  vfN3 = uDetail > 1.5 ? vfNoise(vWorldPos * 1.35, 2.0) : 0.5;",
          "}",
          "#endif",
          "vec3 vfDet = vfSurfaceDetail(vSurf);",
          "float vfGrain = (vfN1 - 0.5) * 0.9 + (vfN2 - 0.5) * 0.7 + (vfN3 - 0.5) * 0.55;",
          "diffuseColor.rgb *= 1.0 + vfGrain * vfDet.x * 1.5;",
          "// 格边压暗一点，体素台阶更分明",
          "vec2 vfEdge = min(vCell, 1.0 - vCell);",
          "diffuseColor.rgb *= 0.86 + 0.14 * smoothstep(0.0, 0.07, min(vfEdge.x, vfEdge.y));",
          "// 湿润：整体压暗",
          "diffuseColor.rgb *= 1.0 - 0.30 * uWetness * (0.6 + 0.4 * vfN2);"
        ].join("\n"), "terrain.frag/color");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <roughnessmap_fragment>", [
          "#include <roughnessmap_fragment>",
          "roughnessFactor = clamp(roughnessFactor + vfDet.z + 0.08 * (vfN2 - 0.5) - 0.52 * uWetness, 0.08, 1.0);"
        ].join("\n"), "terrain.frag/rough");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <normal_fragment_maps>", [
          "#include <normal_fragment_maps>",
          "#ifdef VF_NOISE3D",
          "if (uDetail > 0.5) {",
          "  vec3 vfNw = normalize(vWorldNormal);",
          "  vec3 vfT = normalize(cross(vfNw, abs(vfNw.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));",
          "  vec3 vfB = cross(vfNw, vfT);",
          "  float vfEps = 0.35;",
          "  float vfA = vfNoise(vWorldPos * 0.19, 1.0);",
          "  float vfAx = vfNoise((vWorldPos + vfT * vfEps) * 0.19, 1.0);",
          "  float vfAy = vfNoise((vWorldPos + vfB * vfEps) * 0.19, 1.0);",
          "  vec3 vfNw2 = normalize(vfNw - (vfT * (vfAx - vfA) + vfB * (vfAy - vfA)) * vfDet.y * 2.4);",
          "  normal = normalize((viewMatrix * vec4(vfNw2, 0.0)).xyz);",
          "}",
          "#endif"
        ].join("\n"), "terrain.frag/normal");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <lights_fragment_end>", [
          "#include <lights_fragment_end>",
          "float vfShade = vfCloudShade(vWorldPos);",
          "reflectedLight.directDiffuse *= vfShade;",
          "reflectedLight.directSpecular *= vfShade;",
          "reflectedLight.indirectDiffuse *= mix(1.0, vfShade, 0.55);"
        ].join("\n"), "terrain.frag/lights");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <fog_fragment>", [
          "gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vfFogFactor(vWorldPos));"
        ].join("\n"), "terrain.frag/fog");
      };
      m.customProgramCacheKey = function () { return "vf-terrain"; };
      return m;
    }

    /** 模型（建筑 / 植被 / 靶标）：顶点色已是线性值，只加云影、湿润与雾 */
    function makeModelMaterial() {
      var m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.0 });
      m.defines = defines();
      m.onBeforeCompile = function (shader) {
        Object.keys(U).forEach(function (k) { shader.uniforms[k] = U[k]; });
        shader.vertexShader = inject(shader.vertexShader, "#include <common>",
          "#include <common>\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;", "model.vert/common");
        shader.vertexShader = inject(shader.vertexShader, "#include <worldpos_vertex>",
          "#include <worldpos_vertex>\n" + GLSL_VERT_MAIN, "model.vert/worldpos");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <common>",
          "#include <common>\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;\n" + GLSL_SHARED, "model.frag/common");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <roughnessmap_fragment>", [
          "#include <roughnessmap_fragment>",
          "roughnessFactor = clamp(roughnessFactor - 0.38 * uWetness, 0.12, 1.0);"
        ].join("\n"), "model.frag/rough");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <lights_fragment_end>", [
          "#include <lights_fragment_end>",
          "float vfShade = vfCloudShade(vWorldPos);",
          "reflectedLight.directDiffuse *= vfShade;",
          "reflectedLight.directSpecular *= vfShade;",
          "reflectedLight.indirectDiffuse *= mix(1.0, vfShade, 0.5);"
        ].join("\n"), "model.frag/lights");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <fog_fragment>", [
          "gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vfFogFactor(vWorldPos));"
        ].join("\n"), "model.frag/fog");
      };
      m.customProgramCacheKey = function () { return "vf-model"; };
      return m;
    }

    /** 飞机：漆面用「程序化天空反射」（与水面同一套 vfSky），不依赖 PMREM 环境贴图 */
    function makePlaneMaterial() {
      var m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.34, metalness: 0.08 });
      m.defines = defines();
      m.onBeforeCompile = function (shader) {
        Object.keys(U).forEach(function (k) { shader.uniforms[k] = U[k]; });
        shader.vertexShader = inject(shader.vertexShader, "#include <common>",
          "#include <common>\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;", "plane.vert/common");
        shader.vertexShader = inject(shader.vertexShader, "#include <worldpos_vertex>",
          "#include <worldpos_vertex>\n" + GLSL_VERT_MAIN, "plane.vert/worldpos");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <common>",
          "#include <common>\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;\n" + GLSL_SHARED, "plane.frag/common");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <lights_fragment_end>", [
          "#include <lights_fragment_end>",
          "// 漆面：按菲涅尔 + 光泽度反射程序化天空（天气一变立即生效，不需要重算环境贴图）",
          "vec3 vfPv = normalize(cameraPosition - vWorldPos);",
          "vec3 vfPn = normalize(vWorldNormal);",
          "vec3 vfPr = reflect(-vfPv, vfPn);",
          "float vfPf = 0.04 + 0.96 * pow(1.0 - max(dot(vfPn, vfPv), 0.0), 5.0);",
          "float vfGloss = 1.0 - roughnessFactor;",
          "reflectedLight.indirectSpecular += vfSky(vfPr, uUp) * (0.10 + 0.50 * vfPf) * (0.25 + 0.50 * vfGloss);"
        ].join("\n"), "plane.frag/lights");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <fog_fragment>", [
          "gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vfFogFactor(vWorldPos) * 0.6);"
        ].join("\n"), "plane.frag/fog");
      };
      m.customProgramCacheKey = function () { return "vf-plane"; };
      return m;
    }

    /** 水面：菲涅尔 + 天空反射 + 太阳高光 + 动态波纹 + 互动涟漪 + 倒影 */
    function makeWaterMaterial() {
      var m = new THREE.MeshStandardMaterial({
        vertexColors: true, transparent: true, opacity: 0.9, roughness: 0.12, metalness: 0.0, depthWrite: false
      });
      m.defines = defines();
      m.onBeforeCompile = function (shader) {
        Object.keys(U).forEach(function (k) { shader.uniforms[k] = U[k]; });
        shader.uniforms.uDetail = U.uDetail;
        shader.vertexShader = inject(shader.vertexShader, "#include <common>", [
          "#include <common>",
          "varying vec3 vWorldPos;",
          "varying vec3 vWorldNormal;",
          "varying vec2 vCell;",
          "varying float vSurf;",
          "attribute vec2 aCell;",
          "attribute float aSurf;"
        ].join("\n"), "water.vert/common");
        shader.vertexShader = inject(shader.vertexShader, "#include <begin_vertex>",
          "#include <begin_vertex>\nvCell = aCell;\nvSurf = aSurf;", "water.vert/begin");
        shader.vertexShader = inject(shader.vertexShader, "#include <worldpos_vertex>",
          "#include <worldpos_vertex>\n" + GLSL_VERT_MAIN, "water.vert/worldpos");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <common>", [
          "#include <common>",
          "uniform float uDetail;",
          "varying vec3 vWorldPos;",
          "varying vec3 vWorldNormal;",
          "varying vec2 vCell;",
          "varying float vSurf;",
          "uniform vec4 uRipple[" + MAX_RIPPLE + "];",
          "uniform vec3 uWashPos;",
          "uniform float uWashAmp;",
          "uniform sampler2D uReflectTex;",
          "uniform mat4 uReflectMatrix;",
          "uniform float uReflectOn;",
          GLSL_SHARED
        ].join("\n"), "water.frag/common");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <color_fragment>", [
          "#include <color_fragment>",
          "diffuseColor.rgb = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(2.2));"
        ].join("\n"), "water.frag/color");
        // 整个出射颜色在这里重算：阴影 / 云影 → 波纹法线 → 反射 → 高光 → 涟漪
        shader.fragmentShader = inject(shader.fragmentShader,
          "gl_FragColor = vec4( outgoingLight, diffuseColor.a );", [
          "#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0",
          "  float vfShadow = getShadow(directionalShadowMap[0], directionalLightShadows[0].shadowMapSize,",
          "    directionalLightShadows[0].shadowBias, directionalLightShadows[0].shadowRadius, vDirectionalShadowCoord[0]);",
          "#else",
          "  float vfShadow = 1.0;",
          "#endif",
          "vfShadow *= vfCloudShade(vWorldPos);",
          "vec3 vfUp = normalize(vWorldNormal);",
          "vec3 vfV = normalize(cameraPosition - vWorldPos);",
          "vec3 vfT = normalize(cross(vfUp, abs(vfUp.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));",
          "vec3 vfB = cross(vfUp, vfT);",
          "vec2 vfDxz = vec2(0.0);",
          "float vfChop = 0.0;",
          "#ifdef VF_NOISE3D",
          "if (uDetail > 0.5) {",
          "  vec3 vfP1 = vWorldPos * 0.085 + vfT * uTime * 0.030;",
          "  vec3 vfP2 = vWorldPos * 0.210 - vfB * uTime * 0.045;",
          "  vec3 vfP3 = vWorldPos * 0.620 + vfT * uTime * 0.110;",
          "  float vfA = vfNoise(vfP1, 0.0), vfAx = vfNoise(vfP1 + vec3(0.07, 0.0, 0.0), 0.0);",
          "  float vfAy = vfNoise(vfP1 + vec3(0.0, 0.0, 0.07), 0.0);",
          "  float vfC = vfNoise(vfP2, 1.0), vfCx = vfNoise(vfP2 + vec3(0.07, 0.0, 0.0), 1.0);",
          "  float vfCy = vfNoise(vfP2 + vec3(0.0, 0.0, 0.07), 1.0);",
          "  float vfE = vfNoise(vfP3, 2.0);",
          "  float vfAmp = 0.16 * uWave;",
          "  vfDxz = vec2((vfAx - vfA) * 1.2 + (vfCx - vfC) * 0.8, (vfAy - vfA) * 1.2 + (vfCy - vfC) * 0.8) * vfAmp * 4.0;",
          "  vfChop = (vfE - 0.5) * 0.5 + (vfC - 0.5) * 0.5;",
          "}",
          "#endif",
          "// 互动涟漪：每圈一个向外扩散的环",
          "float vfRing = 0.0;",
          "for (int i = 0; i < " + MAX_RIPPLE + "; i++) {",
          "  vec4 rp = uRipple[i];",
          "  if (rp.w <= 0.001) continue;",
          "  vec3 dv = vWorldPos - rp.xyz;",
          "  float rd = length(dv);",
          "  float rad = (1.0 - rp.w) * 46.0 + 3.0;",
          "  float band = exp(-pow((rd - rad) * 0.42, 2.0)) * rp.w;",
          "  vec3 dirv = rd > 0.01 ? dv / rd : vec3(0.0);",
          "  vfRing += band;",
          "  vfDxz += vec2(dot(dirv, vfT), dot(dirv, vfB)) * band * 0.9 * sin((rd - rad) * 1.6);",
          "}",
          "// 飞机下洗气流：贴近水面时把水面压出一个小凹坑并推起环形波",
          "vec3 vfWd = vWorldPos - uWashPos;",
          "float vfWl = length(vfWd);",
          "float vfWash = uWashAmp * exp(-vfWl * vfWl * 0.0035);",
          "vfDxz += (vfWl > 0.01 ? vec2(dot(vfWd / vfWl, vfT), dot(vfWd / vfWl, vfB)) : vec2(0.0)) * vfWash * 0.55 * sin(vfWl * 0.9 - uTime * 9.0);",
          "vfRing += vfWash * 0.5;",
          "vec3 vfN = normalize(vfUp + vfT * vfDxz.x + vfB * vfDxz.y);",
          "// 反射：程序化天空 + 倒影贴图（只对近处有效）",
          "vec3 vfR = reflect(-vfV, vfN);",
          "vfR = normalize(mix(vfR, vfUp, 0.25));",        // 掠射角下别让反射钻到地平线以下
          "vec3 vfRefl = vfSky(vfR, vfUp);",
          "if (uReflectOn > 0.5) {",
          "  vec4 vfRc = uReflectMatrix * vec4(vWorldPos, 1.0);",
          "  vec2 vfRuv = vfRc.xy / max(vfRc.w, 1e-4) + vfDxz * 0.05;",
          "  vec4 vfRt = texture2D(uReflectTex, vfRuv);",
          "  float vfNear = smoothstep(420.0, 120.0, vfWl);",
          "  vfRefl = mix(vfRefl, vfRt.rgb, vfRt.a * vfNear * step(0.0, vfRc.w));",
          "}",
          "float vfCos = max(dot(vfN, vfV), 0.0);",
          "float vfFres = 0.03 + 0.97 * pow(1.0 - vfCos, 5.0);",
          "// 水体本色：Standard 材质里 reflectedLight.directDiffuse 已经乘过 BRDF（不能再乘一次 diffuseColor，否则颜色被平方）",
          "// 压低水体本色的占比，让天空反射与波纹明暗主导画面，深水才显得深",
          "vec3 vfBody = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;",
          "vfBody *= 0.40 + 0.34 * vfShadow;",
          "vec3 vfCol = mix(vfBody, vfRefl, clamp(vfFres, 0.0, 1.0));",
          "// 太阳高光：窄瓣（太阳倒影）+ 很弱的宽瓣（水面泛光）",
          "vec3 vfH = normalize(vfV + uSunDir);",
          "float vfNh = max(dot(vfN, vfH), 0.0);",
          "float vfSpec = pow(vfNh, 320.0) * 2.6 + pow(vfNh, 90.0) * 0.045;",
          "vfCol += uSunColor * uSunPower * vfSpec * vfShadow;",
          "// 涟漪 / 浪尖泛白",
          "vfCol += vec3(0.75, 0.86, 0.95) * (vfRing * 0.20 + max(vfChop, 0.0) * 0.05 * uWave);",
          "float vfAlpha = clamp(diffuseColor.a + vfFres * 0.5 + vfRing * 0.25, 0.0, 1.0);",
          "gl_FragColor = vec4(vfCol, vfAlpha);"
        ].join("\n"), "water.frag/out");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <fog_fragment>", [
          "gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vfFogFactor(vWorldPos));"
        ].join("\n"), "water.frag/fog");
      };
      m.customProgramCacheKey = function () { return "vf-water"; };
      return m;
    }

    /** 云：逐顶点光照 + 朝太阳一侧提亮，底部压暗；体积感来自明暗而不是贴图 */
    function makeCloudMaterial() {
      var m = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, opacity: 0.92, depthWrite: false });
      m.defines = defines();
      m.onBeforeCompile = function (shader) {
        Object.keys(U).forEach(function (k) { shader.uniforms[k] = U[k]; });
        shader.uniforms.uCloudAlpha = { value: 0.92 };
        m.userData.shader = shader;
        shader.vertexShader = inject(shader.vertexShader, "#include <common>",
          "#include <common>\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;", "cloud.vert/common");
        shader.vertexShader = inject(shader.vertexShader, "#include <worldpos_vertex>",
          "#include <worldpos_vertex>\n" + GLSL_VERT_MAIN, "cloud.vert/worldpos");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <common>",
          "#include <common>\nuniform float uCloudAlpha;\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;\n" + GLSL_SHARED, "cloud.frag/common");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <color_fragment>", [
          "#include <color_fragment>",
          "vec3 vfCn = normalize(vWorldNormal);",
          "float vfTop = dot(vfCn, uUp);",
          "float vfSun = max(dot(vfCn, uSunDir), 0.0);",
          "vec3 vfBase = mix(uFogColor * 0.72, uSkyHorizon * 1.12 + uSunColor * uSunPower * 0.07, 0.5 + 0.5 * vfTop);",
          "diffuseColor.rgb = mix(diffuseColor.rgb * 0.35, vfBase, 0.72) * (0.78 + 0.34 * vfSun);",
          "diffuseColor.a *= uCloudAlpha;"
        ].join("\n"), "cloud.frag/color");
        shader.fragmentShader = inject(shader.fragmentShader, "#include <fog_fragment>", [
          "gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vfFogFactor(vWorldPos) * 0.85);"
        ].join("\n"), "cloud.frag/fog");
      };
      m.customProgramCacheKey = function () { return "vf-cloud"; };
      return m;
    }

    /* ---- 渲染目标与后处理 ---- */
    var rtScene = null, rtReflect = null;
    var rtBloom = [];
    var fsScene = new THREE.Scene();
    var fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    var fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    fsQuad.frustumCulled = false;
    fsScene.add(fsQuad);

    var VS_FS = "varying vec2 vUv;\nvoid main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";

    function pass(fragment, uniforms) {
      return new THREE.ShaderMaterial({
        uniforms: uniforms, vertexShader: VS_FS, fragmentShader: fragment,
        depthTest: false, depthWrite: false
      });
    }

    var brightMat = pass([
      "uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThreshold;",
      "varying vec2 vUv;",
      "void main() {",
      "  vec3 c = vec3(0.0);",
      "  c += texture2D(tSrc, vUv + uTexel * vec2(-0.5, -0.5)).rgb;",
      "  c += texture2D(tSrc, vUv + uTexel * vec2( 0.5, -0.5)).rgb;",
      "  c += texture2D(tSrc, vUv + uTexel * vec2(-0.5,  0.5)).rgb;",
      "  c += texture2D(tSrc, vUv + uTexel * vec2( 0.5,  0.5)).rgb;",
      "  c *= 0.25;",
      "  float l = max(c.r, max(c.g, c.b));",
      "  float k = max(l - uThreshold, 0.0) / max(l, 1e-4);",
      "  gl_FragColor = vec4(min(c * k, vec3(24.0)), 1.0);",
      "}"
    ].join("\n"), { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThreshold: { value: 1.35 } });

    var blurMat = pass([
      "uniform sampler2D tSrc; uniform vec2 uDir;",
      "varying vec2 vUv;",
      "void main() {",
      "  vec3 c = texture2D(tSrc, vUv).rgb * 0.227027;",
      "  c += (texture2D(tSrc, vUv + uDir * 1.384615).rgb + texture2D(tSrc, vUv - uDir * 1.384615).rgb) * 0.316216;",
      "  c += (texture2D(tSrc, vUv + uDir * 3.230769).rgb + texture2D(tSrc, vUv - uDir * 3.230769).rgb) * 0.070270;",
      "  gl_FragColor = vec4(c, 1.0);",
      "}"
    ].join("\n"), { tSrc: { value: null }, uDir: { value: new THREE.Vector2() } });

    var compositeMat = pass([
      "uniform sampler2D tScene; uniform sampler2D tBloomA; uniform sampler2D tBloomB;",
      "uniform float uBloom; uniform float uExposure; uniform float uContrast; uniform float uSaturation;",
      "uniform float uVignette; uniform float uGrain; uniform float uTime; uniform vec3 uTint;",
      "uniform vec2 uResolution;",
      "varying vec2 vUv;",
      "vec3 vfAces(vec3 x) {",
      "  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;",
      "  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);",
      "}",
      "float vfH(vec2 p) {",
      "  vec3 q = fract(vec3(p.xyx) * 0.1031);",
      "  q += dot(q, q.yzx + 33.33);",
      "  return fract((q.x + q.y) * q.z);",
      "}",
      "void main() {",
      "  vec2 uv = vUv;",
      "  vec3 c = texture2D(tScene, uv).rgb;",
      "#ifdef USE_BLOOM",
      "  c += texture2D(tBloomA, uv).rgb * uBloom * 0.62 + texture2D(tBloomB, uv).rgb * uBloom * 0.38;",
      "#endif",
      "  c *= uExposure;",
      "  c = vfAces(c);",
      "  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));",
      "  c = mix(vec3(l), c, uSaturation);",
      "  c = (c - 0.5) * uContrast + 0.5;",
      "  c *= uTint;",
      "  vec2 q = uv - 0.5;",
      "  float asp = uResolution.x / max(uResolution.y, 1.0);",
      "  float vg = smoothstep(0.92, 0.28, length(q * vec2(1.0, 1.25 / asp)));",
      "  c *= mix(1.0 - uVignette, 1.0, vg);",
      "  c += (vfH(uv * uResolution + fract(uTime) * 91.7) - 0.5) * uGrain;",
      "  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));",
      "  // 抖动，消除天空渐变的色带",
      "  c += (vfH(uv * uResolution * 1.37 + 17.0) - 0.5) / 255.0;",
      "  gl_FragColor = vec4(c, 1.0);",
      "}"
    ].join("\n"), {
      tScene: { value: null }, tBloomA: { value: null }, tBloomB: { value: null },
      uBloom: { value: 0.55 }, uExposure: { value: 1.0 }, uContrast: { value: 1.0 },
      uSaturation: { value: 1.0 }, uVignette: { value: 0.28 }, uGrain: { value: 0.018 },
      uTime: { value: 0 }, uTint: { value: new THREE.Color(1, 1, 1) },
      uResolution: { value: new THREE.Vector2(1, 1) }
    });

    function disposeTargets() {
      [rtScene, rtReflect].concat(rtBloom).forEach(function (t) { if (t) t.dispose(); });
      rtScene = rtReflect = null;
      rtBloom = [];
    }

    var bloomOn = false;
    function buildTargets(w, h) {
      disposeTargets();
      var type = halfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
      var samples = halfFloat && isGL2 ? q.msaa : 0;
      rtScene = new THREE.WebGLRenderTarget(w, h, {
        type: type, format: THREE.RGBAFormat, depthBuffer: true,
        samples: samples, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
      });
      if (q.reflect > 0 && halfFloat) {
        rtReflect = new THREE.WebGLRenderTarget(q.reflect, q.reflect, {
          type: type, format: THREE.RGBAFormat, depthBuffer: true,
          minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
        });
        U.uReflectTex.value = rtReflect.texture;
        U.uReflectOn.value = 1;
      } else {
        U.uReflectTex.value = null;
        U.uReflectOn.value = 0;
      }
      bloomOn = false;
      if (q.bloom && halfFloat) {
        var w2 = Math.max(2, w >> 1), h2 = Math.max(2, h >> 1);
        var w4 = Math.max(2, w >> 2), h4 = Math.max(2, h >> 2);
        [[w2, h2], [w2, h2], [w4, h4], [w4, h4]].forEach(function (s) {
          rtBloom.push(new THREE.WebGLRenderTarget(s[0], s[1], {
            type: type, format: THREE.RGBAFormat, depthBuffer: false,
            minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
          }));
        });
        bloomOn = rtBloom.length === 4;
      }
      if (bloomOn) compositeMat.defines = { USE_BLOOM: "" };
      else delete compositeMat.defines.USE_BLOOM;
      compositeMat.needsUpdate = true;
      compositeMat.uniforms.uResolution.value.set(w, h);
    }

    var cssW = 1, cssH = 1;
    function resize() {
      cssW = Math.max(1, canvas.clientWidth || window.innerWidth);
      cssH = Math.max(1, canvas.clientHeight || window.innerHeight);
      var pr = Math.min(window.devicePixelRatio || 1, q.pixelRatio);
      renderer.setPixelRatio(pr);
      renderer.setSize(cssW, cssH, false);
      camera.aspect = cssW / cssH;
      camera.updateProjectionMatrix();
      var w = Math.max(2, Math.round(cssW * pr * q.rtScale));
      var h = Math.max(2, Math.round(cssH * pr * q.rtScale));
      buildTargets(w, h);
    }

    /* ---- 倒影相机（照 three 的 Reflector 做法：镜像相机位置 / 视线 / up） ---- */
    var reflCam = new THREE.PerspectiveCamera();
    reflCam.layers.set(1);
    var REFLECT_FOV_SCALE = 1.9;
    var _p0 = new THREE.Vector3(), _n = new THREE.Vector3(), _camPos = new THREE.Vector3();
    var _look = new THREE.Vector3(), _view = new THREE.Vector3(), _target = new THREE.Vector3();
    var _rot = new THREE.Matrix4();

    function updateReflection(planePos, planeNormal) {
      _p0.set(planePos[0], planePos[1], planePos[2]);
      _n.set(planeNormal[0], planeNormal[1], planeNormal[2]).normalize();
      _camPos.setFromMatrixPosition(camera.matrixWorld);
      _rot.extractRotation(camera.matrixWorld);
      _view.subVectors(_p0, _camPos);
      _view.reflect(_n).negate().add(_p0);
      _look.set(0, 0, -1).applyMatrix4(_rot).add(_camPos);
      _target.subVectors(_p0, _look);
      _target.reflect(_n).negate().add(_p0);
      reflCam.position.copy(_view);
      reflCam.up.set(0, 1, 0).applyMatrix4(_rot).reflect(_n);
      reflCam.lookAt(_target);
      // 倒影相机的视场要比主相机宽：追尾视角下反射点常常落在主相机视野下边缘之外
      //（飞机离水面 8 m、相机离水面 18 m 时反射点俯角约 39°，已经超出 33° 的半视场）。
      // 纹理矩阵用同一套投影，所以放大视场只损失分辨率，不影响采样位置。
      var tanHalf = 1 / camera.projectionMatrix.elements[5];
      reflCam.fov = 2 * Math.atan(tanHalf * REFLECT_FOV_SCALE) * 180 / Math.PI;
      reflCam.aspect = camera.aspect;
      reflCam.near = camera.near;
      reflCam.far = camera.far;
      reflCam.updateProjectionMatrix();
      reflCam.updateMatrixWorld();
      U.uReflectMatrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
      U.uReflectMatrix.value.multiply(reflCam.projectionMatrix);
      U.uReflectMatrix.value.multiply(reflCam.matrixWorldInverse);
    }

    /* ---- 材质实例 ---- */
    var materials = {
      terrain: makeTerrainMaterial(),
      model: makeModelMaterial(),
      water: makeWaterMaterial(),
      cloud: makeCloudMaterial(),
      plane: makePlaneMaterial()
    };

    /* ---- 对外接口 ---- */
    var api = {
      THREE: THREE,
      renderer: renderer, scene: scene, camera: camera,
      sun: sun, hemi: hemi, skyDome: skyDome, reflCam: reflCam,
      uniforms: U,
      materials: materials,
      halfFloat: halfFloat, isGL2: isGL2, hasNoise3D: hasNoise3D,
      MAX_RIPPLE: MAX_RIPPLE,
      glslShared: GLSL_SHARED,
      postIntensity: 1.0,
      bloomStrength: 0.42,
      quality: function () { return quality; },
      qualityInfo: function () {
        return {
          name: quality, label: q.label,
          pixelRatio: Math.min(window.devicePixelRatio || 1, q.pixelRatio),
          shadow: sun.shadow.mapSize.x, bloom: bloomOn,
          reflect: rtReflect ? rtReflect.width : 0,
          msaa: rtScene ? rtScene.samples : 0,
          halfFloat: halfFloat, noise3D: hasNoise3D, detail: q.detail,
          particles: q.particles, cloudOctave: q.cloudOctave,
          targetW: rtScene ? rtScene.width : 0, targetH: rtScene ? rtScene.height : 0
        };
      },
      setQuality: function (name) {
        if (!QUALITY[name] || name === quality) return false;
        quality = name;
        q = QUALITY[name];
        sun.shadow.mapSize.set(q.shadow, q.shadow);
        if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
        U.uDetail.value = q.detail;
        skyMat.uniforms.uCloudOctave.value = q.cloudOctave;
        resize();
        return true;
      },
      /** 天气派生参数 → uniform / 灯光 / 后处理 */
      applyWeather: function (w) {
        U.uTime.value = w.time;
        U.uSunColor.value.setRGB(w.sunColor[0], w.sunColor[1], w.sunColor[2]);
        U.uSunPower.value = w.sunIntensity;
        U.uSkyZenith.value.setRGB(w.skyZenith[0], w.skyZenith[1], w.skyZenith[2]);
        U.uSkyHorizon.value.setRGB(w.skyHorizon[0], w.skyHorizon[1], w.skyHorizon[2]);
        U.uFogColor.value.setRGB(w.fogColor[0], w.fogColor[1], w.fogColor[2]);
        U.uSigma.value = w.sigma;
        U.uFogFalloff.value = w.fogFalloff;
        U.uCloudCover.value = w.cloudCover;
        U.uCloudShadow.value = w.cloudShadow;
        U.uWetness.value = w.wetness;
        U.uWave.value = w.wave;
        sun.color.setRGB(w.sunColor[0], w.sunColor[1], w.sunColor[2]);
        sun.intensity = w.sunIntensity;
        hemi.color.setRGB(w.ambientColor[0], w.ambientColor[1], w.ambientColor[2]);
        hemi.groundColor.setRGB(w.ambientColor[0] * 0.42, w.ambientColor[1] * 0.40, w.ambientColor[2] * 0.38);
        hemi.intensity = w.ambientIntensity;
        compositeMat.uniforms.uExposure.value = w.exposure * (0.35 + 0.65 * api.postIntensity);
        compositeMat.uniforms.uContrast.value = 1 + (w.contrast - 1) * api.postIntensity;
        compositeMat.uniforms.uSaturation.value = 1 + (w.saturation - 1) * api.postIntensity;
        compositeMat.uniforms.uTint.value.setRGB(w.tint[0], w.tint[1], w.tint[2]);
        compositeMat.uniforms.uTime.value = w.time;
      },
      /** 太阳方向与当地上方向（世界空间）；半球光的天顶方向跟着当地 up 走 */
      setEnvironment: function (up, sunDir) {
        U.uUp.value.set(up[0], up[1], up[2]).normalize();
        U.uSunDir.value.set(sunDir[0], sunDir[1], sunDir[2]).normalize();
        hemi.position.copy(U.uUp.value);   // HemisphereLight 的 direction = position 归一化
      },
      /**
       * 阴影相机跟随飞机；范围随离地高度平滑放大（高空看得到更大一片树影）。
       * 不做纹素对齐：太阳方向跟着飞机的当地坐标架缓慢转动，对齐反而会让阴影边缘阶梯式跳变。
       */
      updateShadow: function (planePos, agl) {
        var half = Math.max(130, Math.min(620, 130 + (agl || 0) * 1.6));
        var cam = sun.shadow.camera;
        if (Math.abs(cam.right - half) > 4) {
          cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
          cam.updateProjectionMatrix();
        }
        var d = U.uSunDir.value;
        sun.position.set(planePos[0] + d.x * 700, planePos[1] + d.y * 700, planePos[2] + d.z * 700);
        sun.target.position.set(planePos[0], planePos[1], planePos[2]);
        sun.target.updateMatrixWorld();
      },
      /** 涟漪：位置 + 强度（0 = 空闲） */
      setRipple: function (i, x, y, z, w) {
        if (i < 0 || i >= MAX_RIPPLE) return;
        U.uRipple.value[i].set(x, y, z, w);
      },
      setWash: function (x, y, z, amp) {
        U.uWashPos.value.set(x, y, z);
        U.uWashAmp.value = amp;
      },
      /** 飞机材质（漆面反射直接读共享 uniform，天气一变立即生效） */
      planeMaterial: function () { return materials.plane; },
      resize: resize,
      /**
       * 渲染一帧：倒影（可选）→ 场景 → 后处理 → 屏幕
       * @param {{waterPlane?:{pos:number[],up:number[]}}} ctx
       */
      render: function (ctx) {
        ctx = ctx || {};
        renderer.info.reset();
        if (rtReflect && ctx.waterPlane) {
          updateReflection(ctx.waterPlane.pos, ctx.waterPlane.up);
          var prev = renderer.getRenderTarget();
          renderer.setRenderTarget(rtReflect);
          renderer.setClearColor(U.uFogColor.value, 0);
          renderer.clear();
          renderer.render(scene, reflCam);
          renderer.setRenderTarget(prev);
        }
        renderer.setRenderTarget(rtScene);
        renderer.setClearColor(U.uFogColor.value, 1);
        renderer.clear();
        renderer.render(scene, camera);

        if (bloomOn) {
          brightMat.uniforms.tSrc.value = rtScene.texture;
          brightMat.uniforms.uTexel.value.set(1 / rtScene.width, 1 / rtScene.height);
          fsQuad.material = brightMat;
          renderer.setRenderTarget(rtBloom[0]);
          renderer.render(fsScene, fsCam);
          fsQuad.material = blurMat;
          blurMat.uniforms.tSrc.value = rtBloom[0].texture;
          blurMat.uniforms.uDir.value.set(1 / rtBloom[0].width, 0);
          renderer.setRenderTarget(rtBloom[1]);
          renderer.render(fsScene, fsCam);
          blurMat.uniforms.tSrc.value = rtBloom[1].texture;
          blurMat.uniforms.uDir.value.set(0, 1 / rtBloom[0].height);
          renderer.setRenderTarget(rtBloom[0]);
          renderer.render(fsScene, fsCam);
          blurMat.uniforms.tSrc.value = rtBloom[0].texture;
          blurMat.uniforms.uDir.value.set(1 / rtBloom[2].width, 0);
          renderer.setRenderTarget(rtBloom[3]);
          renderer.render(fsScene, fsCam);
          blurMat.uniforms.tSrc.value = rtBloom[3].texture;
          blurMat.uniforms.uDir.value.set(0, 1 / rtBloom[2].height);
          renderer.setRenderTarget(rtBloom[2]);
          renderer.render(fsScene, fsCam);
          compositeMat.uniforms.tBloomA.value = rtBloom[0].texture;
          compositeMat.uniforms.tBloomB.value = rtBloom[2].texture;
        }
        compositeMat.uniforms.tScene.value = rtScene.texture;
        compositeMat.uniforms.uBloom.value = api.bloomStrength * api.postIntensity;
        fsQuad.material = compositeMat;
        renderer.setRenderTarget(null);
        renderer.render(fsScene, fsCam);
      },
      stats: function () {
        var i = renderer.info;
        return {
          calls: i.render.calls, triangles: i.render.triangles,
          geometries: i.memory.geometries, textures: i.memory.textures,
          programs: i.programs ? i.programs.length : 0
        };
      },
      /** 调试 / 验收：倒影目标里「不是天空」的像素数（飞机 / 云应该被算进去） */
      readReflectStats: function () {
        if (!rtReflect) return null;
        var w = rtReflect.width, h = rtReflect.height;
        var buf = halfFloat ? new Uint16Array(w * h * 4) : new Uint8Array(w * h * 4);
        try { renderer.readRenderTargetPixels(rtReflect, 0, 0, w, h, buf); } catch (err) { return null; }
        var nonSky = 0, red = 0;
        for (var i = 0; i < w * h; i++) {
          var r, g, b;
          if (halfFloat) {
            var d = function (v) { var s = (v & 0x8000) ? -1 : 1, e = (v >> 10) & 0x1f, f = v & 0x3ff; return e === 0 ? s * Math.pow(2, -14) * (f / 1024) : (e === 31 ? NaN : s * Math.pow(2, e - 15) * (1 + f / 1024)); };
            r = d(buf[i * 4]); g = d(buf[i * 4 + 1]); b = d(buf[i * 4 + 2]);
          } else { r = buf[i * 4] / 255; g = buf[i * 4 + 1] / 255; b = buf[i * 4 + 2] / 255; }
          // 天空恒为「蓝 > 绿 > 红」；红通道明显高于绿就是飞机涂装
          if (r > g) red++;
          if (!(b > g && g > r)) nonSky++;
        }
        return { w: w, h: h, nonSky: nonSky, red: red, total: w * h };
      },
      /** 调试 / 验收：读回倒影目标上的一个像素（u、v 为 0..1） */
      readReflectPixel: function (u, v) {
        if (!rtReflect) return null;
        var x = Math.min(rtReflect.width - 1, Math.max(0, Math.floor(u * rtReflect.width)));
        var y = Math.min(rtReflect.height - 1, Math.max(0, Math.floor((1 - v) * rtReflect.height)));
        var buf = halfFloat ? new Uint16Array(4) : new Uint8Array(4);
        try { renderer.readRenderTargetPixels(rtReflect, x, y, 1, 1, buf); } catch (err) { return null; }
        if (!halfFloat) return [buf[0] / 255, buf[1] / 255, buf[2] / 255, buf[3] / 255];
        var out = [0, 0, 0, 0];
        for (var i = 0; i < 4; i++) {
          var h = buf[i];
          var s = (h & 0x8000) ? -1 : 1;
          var e = (h >> 10) & 0x1f;
          var f = h & 0x3ff;
          out[i] = e === 0 ? s * Math.pow(2, -14) * (f / 1024) : (e === 31 ? (f ? NaN : s * Infinity) : s * Math.pow(2, e - 15) * (1 + f / 1024));
        }
        return out;
      },
      /** 调试 / 验收：读回场景渲染目标上的一个像素（色调映射之前的线性值）。
       * u、v 为 0..1 的屏幕坐标（左上为原点）。半浮点目标按 IEEE 754 half 解码。
       */
      readScenePixel: function (u, v) {
        if (!rtScene) return null;
        var x = Math.min(rtScene.width - 1, Math.max(0, Math.floor(u * rtScene.width)));
        var y = Math.min(rtScene.height - 1, Math.max(0, Math.floor((1 - v) * rtScene.height)));
        var buf = halfFloat ? new Uint16Array(4) : new Uint8Array(4);
        try { renderer.readRenderTargetPixels(rtScene, x, y, 1, 1, buf); } catch (err) { return null; }
        if (!halfFloat) return [buf[0] / 255, buf[1] / 255, buf[2] / 255, 1];
        var out = [0, 0, 0, 0];
        for (var i = 0; i < 4; i++) {
          var h = buf[i];
          var s = (h & 0x8000) ? -1 : 1;
          var e = (h >> 10) & 0x1f;
          var f = h & 0x3ff;
          out[i] = e === 0 ? s * Math.pow(2, -14) * (f / 1024) : (e === 31 ? (f ? NaN : s * Infinity) : s * Math.pow(2, e - 15) * (1 + f / 1024));
        }
        return out;
      }
    };

    resize();
    return api;
  }

  root.VoxelGfx = { create: create, QUALITY: QUALITY, QUALITY_ORDER: QUALITY_ORDER };
})(typeof self !== "undefined" ? self : this);
