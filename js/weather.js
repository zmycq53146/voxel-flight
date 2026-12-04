/*!
 * weather.js · 天气系统（纯逻辑，零依赖，不碰 DOM / THREE）
 *
 * 五个预设（晴朗 / 多云 / 降雨 / 雾天 / 大风）+ 风力与强度两个独立旋钮。
 * 状态向目标值指数逼近（切换约 3 秒完成），并派生出一整套渲染参数：
 *   光照（太阳 / 环境光强度与颜色）、天空（天顶 / 地平线 / 太阳光晕）、
 *   雾（消光系数 σ、高度衰减、雾色）、云（云量 / 云影）、降水（雨量 / 地表湿润）、
 *   水面（波纹强度）、后处理（曝光 / 对比度 / 饱和度）。
 *
 * 能见度按 Koschmieder 公式 V = 3.912 / σ 反算，雾因子 = 1 − exp(−σ·d)，
 * 与着色器里的实现一致（见 gfx.js 的 VF_FOG_GLSL）。
 *
 * 风只作用于视觉（云的漂移、雨丝倾斜、扬尘飘散、水面波纹），**不进入飞行物理**，
 * 所以整局飞行轨迹仍然只由「种子 + 决策带」决定，存档重放不受天气影响。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VoxelWeather = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** 预设：数值为目标值，切换时由 update() 平滑逼近。
   *  颜色一律是线性空间值，且刻意压在 1.0 以下 —— ACES 色调映射会把高亮区去饱和，
   *  天空线性值给到 0.6~0.9 会被洗成灰白（晴天看起来像阴天）。 */
  var PRESETS = {
    clear: {
      id: "clear", label: "晴朗", icon: "☀️",
      cloudCover: 0.18, cloudShadow: 0.22, sigma: 0.00042, fogFalloff: 0.0035,
      precip: 0, wetness: 0, sun: 2.6, ambient: 0.90, exposure: 1.0,
      wave: 1.0, wind: 3, gust: 0.15, star: 0,
      sunColor: [1.0, 0.94, 0.84], skyZenith: [0.033, 0.147, 0.57], skyHorizon: [0.24, 0.42, 0.72],
      fogColor: [0.26, 0.42, 0.66], ambientColor: [0.36, 0.46, 0.66],
      contrast: 1.04, saturation: 1.06, tint: [1.0, 1.0, 1.0]
    },
    cloudy: {
      id: "cloudy", label: "多云", icon: "⛅",
      cloudCover: 0.72, cloudShadow: 0.55, sigma: 0.00085, fogFalloff: 0.0032,
      precip: 0, wetness: 0.05, sun: 1.45, ambient: 1.15, exposure: 1.04,
      wave: 1.15, wind: 6, gust: 0.3, star: 0,
      sunColor: [0.95, 0.94, 0.93], skyZenith: [0.09, 0.14, 0.26], skyHorizon: [0.32, 0.38, 0.46],
      fogColor: [0.33, 0.39, 0.47], ambientColor: [0.42, 0.47, 0.56],
      contrast: 1.0, saturation: 0.94, tint: [0.99, 1.0, 1.02]
    },
    rain: {
      id: "rain", label: "降雨", icon: "🌧️",
      cloudCover: 1.0, cloudShadow: 0.78, sigma: 0.0021, fogFalloff: 0.0026,
      precip: 1.0, wetness: 1.0, sun: 0.45, ambient: 0.95, exposure: 1.16,
      wave: 1.6, wind: 9, gust: 0.55, star: 0,
      sunColor: [0.80, 0.84, 0.92], skyZenith: [0.07, 0.09, 0.12], skyHorizon: [0.20, 0.23, 0.27],
      fogColor: [0.21, 0.24, 0.28], ambientColor: [0.32, 0.36, 0.44],
      contrast: 0.96, saturation: 0.80, tint: [0.96, 0.99, 1.05]
    },
    fog: {
      id: "fog", label: "雾天", icon: "🌫️",
      cloudCover: 0.62, cloudShadow: 0.35, sigma: 0.0085, fogFalloff: 0.0042,
      precip: 0, wetness: 0.35, sun: 0.60, ambient: 1.25, exposure: 1.10,
      wave: 0.6, wind: 2, gust: 0.1, star: 0,
      sunColor: [0.94, 0.92, 0.88], skyZenith: [0.22, 0.25, 0.28], skyHorizon: [0.36, 0.38, 0.40],
      fogColor: [0.37, 0.39, 0.41], ambientColor: [0.50, 0.52, 0.56],
      contrast: 0.93, saturation: 0.74, tint: [1.0, 1.0, 1.0]
    },
    windy: {
      id: "windy", label: "大风", icon: "💨",
      cloudCover: 0.44, cloudShadow: 0.38, sigma: 0.00050, fogFalloff: 0.0034,
      precip: 0, wetness: 0, sun: 2.35, ambient: 0.92, exposure: 1.0,
      wave: 2.4, wind: 16, gust: 1.0, star: 0,
      sunColor: [1.0, 0.94, 0.84], skyZenith: [0.04, 0.16, 0.55], skyHorizon: [0.25, 0.42, 0.70],
      fogColor: [0.27, 0.43, 0.68], ambientColor: [0.37, 0.47, 0.66],
      contrast: 1.03, saturation: 1.0, tint: [1.0, 1.0, 1.0]
    }
  };

  var ORDER = ["clear", "cloudy", "rain", "fog", "windy"];

  /** 可调旋钮的范围（UI 滑块与 check.js 都从这里取，不另写常量） */
  var LIMITS = {
    windMin: 0, windMax: 25,          // m/s
    intensityMin: 0.2, intensityMax: 1.6,
    windDirMin: 0, windDirMax: 359    // 度（风的来向，气象惯例）
  };

  /** 切换预设时向目标逼近的速率（1/s）：1.1 → 约 3 秒走完 95% */
  var RATE = 1.1;

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function mix(a, b, k) { return a + (b - a) * k; }
  function mix3(a, b, k) { return [mix(a[0], b[0], k), mix(a[1], b[1], k), mix(a[2], b[2], k)]; }

  /** 把预设 + 旋钮合成「目标值」：强度只放大偏离晴朗的那部分 */
  function targetOf(state) {
    var p = PRESETS[state.preset] || PRESETS.clear;
    var base = PRESETS.clear;
    var k = state.intensity;
    var out = {};
    Object.keys(p).forEach(function (key) {
      var v = p[key];
      if (typeof v === "number") {
        // 强度 k=1 取预设值；k<1 向晴朗收拢；k>1 沿同方向继续放大（留 60% 余量，避免过曝）
        out[key] = v === base[key] ? v : mix(base[key], v, k);
      } else if (Array.isArray(v)) {
        out[key] = v.map(function (c, i) { return base[key][i] === c ? c : mix(base[key][i], c, Math.min(k, 1.3)); });
      } else {
        out[key] = v;
      }
    });
    // 雾的消光系数随强度按指数缩放（k=1.6 → 2.6 倍），线性缩放在两端都太温和
    var kf = Math.pow(k, 1.7);
    out.sigma = base.sigma * Math.pow(p.sigma / base.sigma, kf);
    out.cloudCover = clamp(mix(base.cloudCover, p.cloudCover, k), 0, 1);
    out.precip = clamp(mix(base.precip, p.precip, k), 0, 1);
    out.wetness = clamp(mix(base.wetness, p.wetness, k), 0, 1);
    out.star = p.star;
    // 风：预设给默认值，用户滑块优先
    out.wind = clamp(state.windSpeed, LIMITS.windMin, LIMITS.windMax);
    return out;
  }

  function create(opts) {
    opts = opts || {};
    var preset = opts.preset && PRESETS[opts.preset] ? opts.preset : "clear";
    var state = {
      preset: preset,
      intensity: opts.intensity === undefined ? 1 : clamp(opts.intensity, LIMITS.intensityMin, LIMITS.intensityMax),
      // 默认风速取「该预设」的风速，不是晴朗的
      windSpeed: opts.windSpeed === undefined ? PRESETS[preset].wind : clamp(opts.windSpeed, LIMITS.windMin, LIMITS.windMax),
      windDirDeg: opts.windDirDeg === undefined ? 250 : clamp(opts.windDirDeg, LIMITS.windDirMin, LIMITS.windDirMax),
      windUser: !!opts.windUser,     // 用户是否手动改过风速（改过后换预设不再覆盖）
      time: 0,                       // 累计秒，驱动云 / 波纹 / 雨丝滚动
      cur: null,
      target: null,
      gustPhase: 0
    };
    state.target = targetOf(state);
    state.cur = JSON.parse(JSON.stringify(state.target));
    return state;
  }

  function setPreset(state, id) {
    if (!PRESETS[id]) return false;
    state.preset = id;
    if (!state.windUser) state.windSpeed = PRESETS[id].wind;
    state.target = targetOf(state);
    return true;
  }

  function setWindSpeed(state, v) {
    state.windSpeed = clamp(v, LIMITS.windMin, LIMITS.windMax);
    state.windUser = true;
    state.target = targetOf(state);
  }

  function setWindDir(state, deg) {
    state.windDirDeg = ((deg % 360) + 360) % 360;
  }

  function setIntensity(state, k) {
    state.intensity = clamp(k, LIMITS.intensityMin, LIMITS.intensityMax);
    state.target = targetOf(state);
  }

  /** 推进 dt 秒：当前值向目标值指数逼近 */
  function update(state, dt) {
    state.time += dt;
    var a = 1 - Math.exp(-dt * RATE);
    var c = state.cur, t = state.target;
    Object.keys(t).forEach(function (key) {
      var tv = t[key];
      if (typeof tv === "number") c[key] = mix(c[key], tv, a);
      else if (Array.isArray(tv)) c[key] = mix3(c[key], tv, a);
    });
    // 阵风：低频正弦叠加，幅度由预设的 gust 决定
    state.gustPhase += dt * (0.35 + 0.05 * c.wind);
    var g = c.gust * (0.5 + 0.5 * Math.sin(state.gustPhase * 1.7) * Math.sin(state.gustPhase * 0.6 + 1.3));
    c.gustNow = g;
    return state;
  }

  /** 阵风强度（0..gust）：风速越大，阵风抖动越明显 */
  function gustNow(state) {
    return state.cur.gustNow === undefined ? 0 : state.cur.gustNow;
  }

  /** 当前风速（含阵风），m/s */
  function windNow(state) {
    return state.cur.wind * (1 + 0.35 * gustNow(state));
  }

  /**
   * 派生给渲染层 / HUD 的完整参数（全部为线性空间颜色、SI 单位）。
   * visibility = 3.912 / σ（Koschmieder）。
   */
  function derived(state) {
    var c = state.cur;
    var wind = windNow(state);
    return {
      preset: state.preset,
      label: PRESETS[state.preset].label,
      icon: PRESETS[state.preset].icon,
      intensity: state.intensity,
      time: state.time,
      sunIntensity: c.sun,
      sunColor: c.sunColor.slice(),
      ambientIntensity: c.ambient,
      ambientColor: c.ambientColor.slice(),
      skyZenith: c.skyZenith.slice(),
      skyHorizon: c.skyHorizon.slice(),
      fogColor: c.fogColor.slice(),
      sigma: c.sigma,
      fogFalloff: c.fogFalloff,
      visibility: 3.912 / c.sigma,
      cloudCover: c.cloudCover,
      cloudShadow: c.cloudShadow,
      precip: c.precip,
      wetness: c.wetness,
      wave: c.wave,
      wind: wind,
      windBase: c.wind,
      windDirDeg: state.windDirDeg,
      gust: gustNow(state),
      exposure: c.exposure,
      contrast: c.contrast,
      saturation: c.saturation,
      tint: c.tint.slice(),
      star: c.star
    };
  }

  return {
    PRESETS: PRESETS, ORDER: ORDER, LIMITS: LIMITS, RATE: RATE,
    create: create, update: update, derived: derived,
    setPreset: setPreset, setWindSpeed: setWindSpeed, setWindDir: setWindDir, setIntensity: setIntensity,
    targetOf: targetOf, gustNow: gustNow, windNow: windNow
  };
});
