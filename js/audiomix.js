/*!
 * audiomix.js · 声音的「纯逻辑」层（零依赖，不碰 DOM / WebAudio，UMD 双通道导出）
 *
 * 只负责「该发什么声、有多响、什么音高」：
 *   mix(snapshot)   游戏状态 → 连续声参数（螺旋桨 / 气流 / 雨 / 地面滚动 / 失速告警）+ 音乐情绪与强度
 *   sfx(type)       事件类型 → 音效描述（kind / 基准增益 / 最小间隔 / 距离衰减参考距离）
 *   volumes(v)      音量钳制与缺省值
 *
 * 真正的发声（振荡器、噪声、滤波器、调度）在 audio.js 里；把映射放在这里是为了让
 * tools/check.js 能在 Node 里直接断言「油门越大螺旋桨越响」这类判据，而不必起浏览器。
 *
 * 与飞行物理一样，声音**只读**游戏状态，绝不反过来改它：关掉声音、换天气、改音量都不影响任何一局的走向。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VoxelAudioMix = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** 音量持久化键（app.js 读写 localStorage 用同一个键，不另写字符串） */
  var STORAGE_KEY = "voxel-flight.audio.v1";

  var LIMITS = { min: 0, max: 1, step: 0.05 };
  var DEFAULTS = { master: 0.8, sfx: 0.9, music: 0.55, muted: false };

  /**
   * 事件 → 音效表。键名必须覆盖 flight.js / weapons.js 抛出的**全部**事件类型
   * （check.js 从源码现算事件清单逐个对账，写死的清单会在新增事件后静默失效）。
   *
   *   kind     audio.js 里对应的发声实现
   *   gain     基准增益（距离衰减前）
   *   minGap   同一类音效的最小触发间隔（秒）—— 机枪 12 发/秒、子弹火花成串，不限速会糊成一片
   *   refDist  距离衰减参考距离（米）：增益 = refDist / max(refDist, 距离)，0 = 不随距离衰减
   *            衰减的同时 audio.js 会按 距离 / 343 秒 延后发声（声速）
   */
  var SFX = {
    /* ---- flight.js 的事件 ---- */
    liftoff:       { kind: "liftoff",   gain: 0.09,  minGap: 0.4,  refDist: 0 },
    takeoff:       { kind: "chime",     gain: 0.10,  minGap: 0.5,  refDist: 0 },
    touchdown:     { kind: "touchdown", gain: 0.26,  minGap: 0.25, refDist: 0 },
    landed:        { kind: "fanfare",   gain: 0.12,  minGap: 1.0,  refDist: 0 },
    stopped:       { kind: "blip",      gain: 0.08,  minGap: 0.5,  refDist: 0 },
    crash:         { kind: "crash",     gain: 0.55,  minGap: 0.5,  refDist: 0 },
    /* ---- weapons.js 的事件 ---- */
    muzzle:        { kind: "gun",       gain: 0.20,  minGap: 0.05, refDist: 0 },
    missileLaunch: { kind: "missile",   gain: 0.24,  minGap: 0.2,  refDist: 0 },
    spark:         { kind: "spark",     gain: 0.07,  minGap: 0.07, refDist: 120 },
    explode:       { kind: "explode",   gain: 0.50,  minGap: 0.08, refDist: 260 },
    targetDown:    { kind: "ding",      gain: 0.16,  minGap: 0.15, refDist: 300 },
    /* ---- app.js 自己触发的（不是游戏事件） ---- */
    discover:      { kind: "bell",      gain: 0.09,  minGap: 0.3,  refDist: 0 },
    stall:         { kind: "stall",     gain: 0.10,  minGap: 0.42, refDist: 0 },
    lock:          { kind: "lock",      gain: 0.07,  minGap: 0.2,  refDist: 0 },
    ui:            { kind: "ui",        gain: 0.05,  minGap: 0.04, refDist: 0 }
  };

  /** 音乐情绪（audio.js 按情绪选和弦进行与配器） */
  var MUSIC_MODES = ["menu", "ground", "cruise", "combat", "landing", "silent"];

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function num(v, d) { return typeof v === "number" && isFinite(v) ? v : d; }

  /** 事件类型 → 音效描述；未登记的事件返回 null（调用方据此丢弃并计数） */
  function sfx(type) {
    return Object.prototype.hasOwnProperty.call(SFX, type) ? SFX[type] : null;
  }

  /**
   * 游戏状态 → 连续声参数。
   * @param {object} o
   *   started   是否已点「开始飞行」
   *   paused    是否暂停
   *   crashed   是否已坠毁
   *   onGround  是否在地面
   *   speed     速度 m/s
   *   throttle  油门 0..1
   *   agl       离地高度 m
   *   stall     是否失速
   *   precip    降水量 0..1（weather.js 派生）
   *   gust      阵风强度 0..1
   *   cloudCover 云量 0..1
   *   combat    最近 3 秒内是否开过火
   *   landed    是否已降落完成
   *   groundKind 地面类型（runway / apron / land / water …）
   */
  function mix(o) {
    o = o || {};
    var started = !!o.started, paused = !!o.paused, crashed = !!o.crashed;
    var onGround = !!o.onGround;
    var speed = Math.max(0, num(o.speed, 0));
    var throttle = clamp(num(o.throttle, 0), 0, 1);
    var agl = Math.max(0, num(o.agl, 0));
    var precip = clamp(num(o.precip, 0), 0, 1);
    var gust = clamp(num(o.gust, 0), 0, 1);
    var cloud = clamp(num(o.cloudCover, 0), 0, 1);
    // 暂停 / 坠毁 / 还没开始：连续声全部静音（菜单界面只有音乐）
    var live = started && !paused && !crashed;

    var engineGain = live ? 0.045 + 0.17 * throttle : 0;
    var windBase = clamp((speed - 4) / 70, 0, 1);
    var windGain = live ? windBase * windBase * 0.22 * (onGround ? 0.5 : 1) * (1 + 0.35 * gust) : 0;
    var rainGain = live ? precip * 0.16 * (onGround ? 1 : 0.8) : 0;
    var rough = o.groundKind === "land" ? 1.5 : 1;
    var rumbleGain = live && onGround ? Math.min(0.33, speed / 55 * 0.22 * rough) : 0;

    var mode;
    if (!started) mode = "menu";
    else if (crashed) mode = "silent";
    else if (o.landed) mode = "landing";
    else if (o.combat) mode = "combat";
    else if (onGround) mode = "ground";
    else mode = "cruise";

    var intensity;
    if (mode === "silent") intensity = 0;
    else if (mode === "menu") intensity = 0.25;
    else if (mode === "landing") intensity = 0.3;
    else if (mode === "combat") intensity = 0.9;
    else if (mode === "ground") intensity = 0.3 + 0.2 * Math.min(1, speed / 40);
    else intensity = 0.4 + 0.35 * Math.min(1, speed / 70) + 0.15 * Math.min(1, agl / 400);
    // 暂停时音乐不停，只压低（让人知道游戏还开着）
    if (paused && mode !== "silent") intensity *= 0.6;
    intensity = clamp(intensity, 0, 1);

    return {
      engine: {
        freq: 52 + 62 * throttle + 0.32 * speed,      // 螺旋桨基频（Hz）
        gain: engineGain,
        cutoff: 500 + 1900 * throttle,               // 低通截止（Hz）：油门越大越亮
        blade: (52 + 62 * throttle + 0.32 * speed) * 0.5   // 桨叶调幅速率（Hz）
      },
      wind: { gain: windGain, freq: 280 + 11 * speed },
      rain: { gain: rainGain },
      rumble: { gain: rumbleGain },
      stall: { on: live && !onGround && !!o.stall },
      music: {
        mode: mode,
        intensity: intensity,
        // 云越多、雨越大，音色越暗（低通截止越低）
        brightness: clamp(1 - 0.45 * cloud - 0.3 * precip, 0.25, 1)
      }
    };
  }

  /** 音量钳制：三个滑块 + 静音；传 null / undefined 得到缺省值 */
  function volumes(v) {
    v = v || {};
    function pick(key) {
      var x = v[key];
      return typeof x === "number" && isFinite(x) ? clamp(x, LIMITS.min, LIMITS.max) : DEFAULTS[key];
    }
    return {
      master: pick("master"),
      sfx: pick("sfx"),
      music: pick("music"),
      muted: v.muted === undefined ? DEFAULTS.muted : !!v.muted
    };
  }

  /** 音量 → 界面文字（app.js 面板与 check.js 共用，避免两处各写一套格式） */
  function volumeText(v) {
    return Math.round(clamp(num(v, 0), 0, 1) * 100) + "%";
  }

  return {
    STORAGE_KEY: STORAGE_KEY, LIMITS: LIMITS, DEFAULTS: DEFAULTS,
    SFX: SFX, MUSIC_MODES: MUSIC_MODES,
    mix: mix, sfx: sfx, volumes: volumes, volumeText: volumeText
  };
});
