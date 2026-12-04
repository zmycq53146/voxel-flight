/*!
 * audio.js · 声音引擎（WebAudio 渲染层）
 *
 * 拓扑：
 *   连续声（螺旋桨 / 气流 / 雨 / 地面滚动）┐
 *   一次性音效（机枪 / 导弹 / 爆炸 / 接地 …）┴→ sfxBus ─┐
 *   背景音乐（铺底 / 贝斯 / 琶音 / 旋律 / 镲）→ musicBus ─┴→ master → 压缩器 → 输出
 *
 * 「该发什么声、有多响」全部来自 audiomix.js（纯逻辑，Node 可断言）；这里只负责发声与调度。
 * 噪声缓冲与旋律走向一律用确定性哈希生成（不用 Math.random）：同一局重放、同一段音乐逐音相同，
 * 验收截图与音频探针因此可复现。
 *
 * 浏览器策略要求 AudioContext 必须在用户手势里创建 / 恢复，所以提供 unlock()，
 * 由 app.js 在第一次 pointerdown / keydown / 点击「开始飞行」时调用。
 */
(function (root) {
  "use strict";

  var MIX = root.VoxelAudioMix;
  var SMOOTH = 0.06;                 // 连续声参数平滑时间常数（秒）
  var BPM = 92;
  var STEP = 60 / BPM / 4;           // 十六分音符时长（秒）
  var LOOKAHEAD = 0.25;              // 音乐调度前瞻（秒）
  var SOUND_SPEED = 343;             // 声速（米/秒）：远处爆炸的声音要晚一点到

  /* ---------------- 和弦与旋律素材（MIDI 音高） ---------------- */
  var CH = {
    C:    { bass: 36, tones: [60, 64, 67, 72] },
    Cma7: { bass: 36, tones: [60, 64, 67, 71] },
    G:    { bass: 43, tones: [55, 59, 62, 67] },
    GB:   { bass: 35, tones: [59, 62, 67, 71] },
    G6:   { bass: 43, tones: [55, 59, 62, 64] },
    Am:   { bass: 33, tones: [57, 60, 64, 69] },
    Am7:  { bass: 33, tones: [57, 60, 64, 67] },
    F:    { bass: 41, tones: [53, 57, 60, 65] },
    Fma7: { bass: 41, tones: [53, 57, 60, 64] }
  };
  /** 每种情绪一条和弦进行（每和弦 2 小节）；silent 为空（坠毁后只剩环境声） */
  var PROG = {
    menu:    [CH.Cma7, CH.Am7, CH.Fma7, CH.G6],
    ground:  [CH.Cma7, CH.Am7, CH.Fma7, CH.G6],
    cruise:  [CH.C, CH.GB, CH.Am, CH.F],
    combat:  [CH.Am, CH.F, CH.C, CH.G],
    landing: [CH.C, CH.F, CH.C, CH.G],
    silent:  []
  };
  var ARP = [0, 1, 2, 3, 2, 1, 2, 3];
  var PENTA = [72, 74, 76, 79, 81, 84];   // C 大调五声，旋律只从这里取音

  function mtof(n) { return 440 * Math.pow(2, (n - 69) / 12); }

  /** 确定性哈希（0..1）：同一 (a, b) 永远得到同一个数 */
  function hash2(a, b) {
    var h = Math.imul((a | 0) + 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (b | 0), 0xc2b2ae35);
    h ^= h >>> 15;
    h = Math.imul(h, 0x27d4eb2f);
    h ^= h >>> 13;
    return ((h >>> 0) % 100000) / 100000;
  }

  /** 确定性白噪声缓冲（mulberry32），循环播放作为气流 / 雨 / 爆炸的原料 */
  function makeNoise(seconds, seed) {
    var n = Math.floor(seconds * ctx.sampleRate);
    var buf = ctx.createBuffer(1, n, ctx.sampleRate);
    var d = buf.getChannelData(0);
    var s = seed >>> 0;
    for (var i = 0; i < n; i++) {
      s = (s + 0x6d2b79f5) >>> 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      d[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
    }
    return buf;
  }

  var ctx = null;
  var supported = !!(root.AudioContext || root.webkitAudioContext);
  var master = null, comp = null, sfxBus = null, musicBus = null;
  var anMaster = null, anSfx = null, anMusic = null;
  var cont = null;
  var vol = MIX.volumes(null);
  var lastMix = null;
  var lastPlay = {};
  var counts = { requested: {}, played: {}, dropped: {} };
  var music = { step: 0, next: 0, mode: "menu", notes: 0, skipped: 0, bars: 0 };
  var noiseBuf = null;                // 全局共享的 2 秒白噪声（连续声循环用，一次性音效按偏移取段）
  var _buf = null;

  function bump(kind, type) { counts[kind][type] = (counts[kind][type] || 0) + 1; }

  /* ---------------- 建图 ---------------- */
  function ensure() {
    if (!supported) return false;
    if (ctx) return true;
    var AC = root.AudioContext || root.webkitAudioContext;
    try { ctx = new AC(); } catch (err) { supported = false; ctx = null; return false; }

    master = ctx.createGain();
    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.knee.value = 18; comp.ratio.value = 4;
    comp.attack.value = 0.004; comp.release.value = 0.22;
    anMaster = ctx.createAnalyser(); anMaster.fftSize = 2048;
    master.connect(comp); comp.connect(anMaster); anMaster.connect(ctx.destination);

    sfxBus = ctx.createGain(); sfxBus.connect(master);
    musicBus = ctx.createGain(); musicBus.connect(master);
    // 两条子总线各挂一个分析器：验收时能分别证明「音效真的有信号」和「音乐真的有信号」
    anSfx = ctx.createAnalyser(); anSfx.fftSize = 1024; sfxBus.connect(anSfx);
    anMusic = ctx.createAnalyser(); anMusic.fftSize = 1024; musicBus.connect(anMusic);

    noiseBuf = makeNoise(2.0, 0x2f6e2b1);
    buildContinuous();
    applyVolumes();
    music.next = ctx.currentTime + 0.08;
    return true;
  }

  function loopNoise() {
    var src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    src.start();
    return src;
  }

  /** 连续声：四个常驻声源，增益为 0 时听不见（不占额外 CPU） */
  function buildContinuous() {
    var t = ctx.currentTime;
    // 螺旋桨：锯齿波 + 低八度方波 → 低通 → 桨叶调幅 → 增益
    var o1 = ctx.createOscillator(); o1.type = "sawtooth";
    var o2 = ctx.createOscillator(); o2.type = "square";
    var lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.8;
    var am = ctx.createGain(); am.gain.value = 1;
    var lfo = ctx.createOscillator(); lfo.type = "sine";
    var lfoG = ctx.createGain(); lfoG.gain.value = 0.35;
    var eg = ctx.createGain(); eg.gain.value = 0;
    o1.connect(lp); o2.connect(lp); lp.connect(am); am.connect(eg); eg.connect(sfxBus);
    lfo.connect(lfoG); lfoG.connect(am.gain);
    o1.start(t); o2.start(t); lfo.start(t);

    // 气流：白噪声 → 带通（中心频率随速度上移）
    var wsrc = loopNoise();
    var wbp = ctx.createBiquadFilter(); wbp.type = "bandpass"; wbp.Q.value = 0.7;
    var wg = ctx.createGain(); wg.gain.value = 0;
    wsrc.connect(wbp); wbp.connect(wg); wg.connect(sfxBus);

    // 雨：白噪声 → 高通 + 低通（沙沙的高频）
    var rsrc = loopNoise();
    var rhp = ctx.createBiquadFilter(); rhp.type = "highpass"; rhp.frequency.value = 900;
    var rlp = ctx.createBiquadFilter(); rlp.type = "lowpass"; rlp.frequency.value = 8000;
    var rg = ctx.createGain(); rg.gain.value = 0;
    rsrc.connect(rhp); rhp.connect(rlp); rlp.connect(rg); rg.connect(sfxBus);

    // 地面滚动：白噪声 → 150 Hz 低通（低频轰隆）
    var gsrc = loopNoise();
    var glp = ctx.createBiquadFilter(); glp.type = "lowpass"; glp.frequency.value = 150;
    var gg = ctx.createGain(); gg.gain.value = 0;
    gsrc.connect(glp); glp.connect(gg); gg.connect(sfxBus);

    cont = {
      o1: o1, o2: o2, lp: lp, lfo: lfo, eg: eg,
      wbp: wbp, wg: wg, rg: rg, gg: gg
    };
  }

  function applyVolumes() {
    if (!ctx) return;
    var t = ctx.currentTime;
    master.gain.setTargetAtTime(vol.muted ? 0 : vol.master, t, 0.03);
    sfxBus.gain.setTargetAtTime(vol.sfx, t, 0.03);
    musicBus.gain.setTargetAtTime(vol.music, t, 0.03);
  }

  /* ---------------- 发声积木 ---------------- */
  function tone(o) {
    var t0 = ctx.currentTime + (o.delay || 0);
    var osc = ctx.createOscillator();
    osc.type = o.type || "sine";
    osc.frequency.setValueAtTime(o.freq, t0);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(Math.max(1, o.to), t0 + o.dur);
    var g = ctx.createGain();
    var a = o.attack || 0.004;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(o.gain, t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
    osc.connect(g); g.connect(o.bus || sfxBus);
    osc.start(t0); osc.stop(t0 + o.dur + 0.03);
    return osc;
  }

  /** 取一段共享白噪声（偏移量由 seed 决定：不用每发一枪都新建缓冲，也不用随机数） */
  function noiseSource(seed, dur) {
    var src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    // 偏移必须给「本次时长」留够余量，否则长尾（爆炸 1.1 秒）会在缓冲末尾被截断
    var max = Math.max(0, noiseBuf.duration - (dur || 0.1) - 0.05);
    var off = max > 0 ? (hash2(seed | 0, 91) * max) % max : 0;
    return { src: src, offset: off };
  }

  function noise(o) {
    var t0 = ctx.currentTime + (o.delay || 0);
    var n = noiseSource(o.seed || 0, o.dur);
    var src = n.src;
    var f = ctx.createBiquadFilter();
    f.type = o.type || "bandpass";
    f.frequency.setValueAtTime(o.freq || 1000, t0);
    if (o.to) f.frequency.exponentialRampToValueAtTime(Math.max(20, o.to), t0 + o.dur);
    f.Q.value = o.q || 0.8;
    var g = ctx.createGain();
    var a = o.attack || 0.003;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(o.gain, t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
    src.connect(f); f.connect(g); g.connect(o.bus || sfxBus);
    src.start(t0, n.offset); src.stop(t0 + o.dur + 0.05);
    return src;
  }

  /* ---------------- 一次性音效（kind → 发声） ---------------- */
  var SOUNDS = {
    gun: function (g, d) {
      noise({ dur: 0.06, gain: g, freq: 1700, q: 0.9, delay: d });
      tone({ freq: 150, to: 55, dur: 0.07, gain: g * 0.7, type: "square", delay: d });
    },
    missile: function (g, d) {
      noise({ dur: 0.75, gain: g * 0.9, freq: 500, to: 2600, q: 1.2, delay: d, attack: 0.02 });
      tone({ freq: 95, to: 42, dur: 0.3, gain: g * 0.8, delay: d });
    },
    explode: function (g, d) {
      noise({ dur: 1.1, gain: g, type: "lowpass", freq: 900, to: 120, delay: d, attack: 0.005 });
      tone({ freq: 75, to: 30, dur: 0.7, gain: g * 0.9, delay: d });
      noise({ dur: 0.15, gain: g * 0.4, type: "highpass", freq: 2000, delay: d, seed: 7 });
    },
    spark: function (g, d) {
      noise({ dur: 0.035, gain: g, type: "highpass", freq: 3200, delay: d });
    },
    ding: function (g, d) {
      tone({ freq: 880, dur: 0.14, gain: g, delay: d });
      tone({ freq: 1320, dur: 0.22, gain: g * 0.9, type: "triangle", delay: d + 0.07 });
    },
    bell: function (g, d) {
      tone({ freq: 1047, dur: 0.25, gain: g, delay: d });
      tone({ freq: 1568, dur: 0.3, gain: g * 0.7, delay: d + 0.09 });
    },
    chime: function (g, d) {
      [523, 659, 784].forEach(function (f, i) {
        tone({ freq: f, dur: 0.22, gain: g, type: "triangle", delay: d + i * 0.09 });
      });
    },
    fanfare: function (g, d) {
      [523, 659, 784, 1047].forEach(function (f, i) {
        tone({ freq: f, dur: 0.28, gain: g, type: "triangle", delay: d + i * 0.11 });
      });
      [523, 784, 1047].forEach(function (f) {
        tone({ freq: f, dur: 0.7, gain: g * 0.8, type: "triangle", delay: d + 0.5, attack: 0.02 });
      });
    },
    blip: function (g, d) {
      tone({ freq: 440, dur: 0.14, gain: g, type: "triangle", delay: d });
      tone({ freq: 330, dur: 0.2, gain: g, type: "triangle", delay: d + 0.13 });
    },
    liftoff: function (g, d) {
      tone({ freq: 300, to: 620, dur: 0.3, gain: g, type: "triangle", delay: d, attack: 0.03 });
      noise({ dur: 0.35, gain: g * 0.5, freq: 600, to: 1600, q: 1.0, delay: d, attack: 0.05 });
    },
    touchdown: function (g, d, info) {
      var k = 0.6 + Math.min(1, Math.max(0, (info.sink || 0) / 8));
      noise({ dur: 0.16, gain: g * 0.8, freq: info.rough ? 900 : 1500, q: 5, delay: d });
      tone({ freq: 85, to: 38, dur: 0.22, gain: g * k, delay: d });
    },
    crash: function (g, d) {
      SOUNDS.explode(g, d);
      noise({ dur: 0.45, gain: g * 0.6, freq: 900, q: 3, delay: d, seed: 11 });
      tone({ freq: 110, to: 40, dur: 0.5, gain: g * 0.5, type: "sawtooth", delay: d });
    },
    stall: function (g, d) {
      tone({ freq: 470, dur: 0.1, gain: g, type: "square", delay: d });
      tone({ freq: 620, dur: 0.1, gain: g, type: "square", delay: d + 0.12 });
    },
    lock: function (g, d) {
      tone({ freq: 1500, dur: 0.05, gain: g, delay: d });
      tone({ freq: 1900, dur: 0.06, gain: g, delay: d + 0.07 });
    },
    ui: function (g, d) {
      tone({ freq: 1200, dur: 0.035, gain: g, delay: d });
    }
  };

  /* ---------------- 背景音乐（生成式，按情绪换进行与配器） ---------------- */
  function padChord(chord, when, dur, brightness, intensity) {
    var lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 500 + 2200 * brightness;
    var g = ctx.createGain();
    var peak = 0.02 * (0.6 + 0.4 * intensity);
    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(peak, when + 0.7);
    g.gain.setValueAtTime(peak, when + dur - 0.9);
    g.gain.linearRampToValueAtTime(0.0001, when + dur);
    lp.connect(g); g.connect(musicBus);
    for (var i = 0; i < 3; i++) {
      for (var k = 0; k < 2; k++) {
        var osc = ctx.createOscillator();
        osc.type = "triangle";
        osc.frequency.value = mtof(chord.tones[i]);
        osc.detune.value = k === 0 ? -6 : 6;
        osc.connect(lp);
        osc.start(when); osc.stop(when + dur + 0.05);
        music.notes++;
      }
    }
  }

  function musicTone(freq, when, dur, gain, type, brightness) {
    var lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 900 + 3200 * brightness;
    var g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(gain, when + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    var osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = freq;
    osc.connect(lp); lp.connect(g); g.connect(musicBus);
    osc.start(when); osc.stop(when + dur + 0.03);
    music.notes++;
  }

  function hat(when, gain) {
    var n = noiseSource(0x7f4a7c15 + music.step, 0.07);
    var src = n.src;
    var f = ctx.createBiquadFilter();
    f.type = "highpass"; f.frequency.value = 7000;
    var g = ctx.createGain();
    g.gain.setValueAtTime(gain, when);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    src.connect(f); f.connect(g); g.connect(musicBus);
    src.start(when, n.offset); src.stop(when + 0.07);
    music.notes++;
  }

  /** 排一个十六分音符：所有声部都从同一个 step 推出，重放时逐音相同 */
  function scheduleStep(step, when) {
    var m = lastMix ? lastMix.music : { mode: "menu", intensity: 0.3, brightness: 0.8 };
    var prog = PROG[m.mode] || PROG.menu;
    music.mode = m.mode;
    if (!prog.length) return;
    var bar = Math.floor(step / 16), s = step % 16;
    var chord = prog[Math.floor(bar / 2) % prog.length];
    var it = m.intensity, br = m.brightness;
    if (s === 0) music.bars = bar;

    // 铺底：每个和弦（2 小节）起点
    if (s === 0 && bar % 2 === 0) padChord(chord, when, STEP * 32, br, it);

    // 贝斯：战斗时八分音符推进，其余只在第 1 拍（强度够高时加第 3 拍）
    if (m.mode === "combat") {
      if (s % 2 === 0) musicTone(mtof(chord.bass + (s % 8 === 6 ? 7 : 0)), when, STEP * 1.7, 0.10, "sine", br);
    } else if (s === 0 || (s === 8 && it > 0.45)) {
      musicTone(mtof(chord.bass), when, STEP * 6, 0.085, "sine", br);
    }

    // 琶音：强度高时八分音符，否则四分音符
    var dense = it > 0.55;
    var every = dense ? 2 : 4;
    if (s % every === 0) {
      var i = Math.floor(s / every) % ARP.length;
      var note = chord.tones[ARP[i]] + (i % 4 === 3 ? 12 : 0);
      musicTone(mtof(note), when, STEP * (dense ? 2.4 : 4.2), 0.05 * (0.5 + 0.5 * it), "triangle", br);
    }

    // 镲：只有战斗
    if (m.mode === "combat" && s % 4 === 2) hat(when, 0.035);

    // 旋律：巡航 / 战斗且强度够高时，在四分音符上按确定性哈希稀疏取音
    if ((m.mode === "cruise" || m.mode === "combat") && it > 0.5 && s % 4 === 0 && hash2(step, 7) < 0.34) {
      var n = PENTA[Math.floor(hash2(step, 13) * PENTA.length) % PENTA.length];
      musicTone(mtof(n), when, STEP * 3.2, 0.045, "sine", br);
    }
  }

  function schedule(now) {
    if (music.next < now - 0.1) {
      // 落后太多（帧率太低或标签页被挂起）：按落下的步数整体前移，保持小节位置不乱
      var missed = Math.ceil((now + 0.05 - music.next) / STEP);
      music.step += missed;
      music.next += missed * STEP;
      music.skipped += missed;
    }
    var guard = 0;
    while (music.next < now + LOOKAHEAD && guard++ < 24) {
      scheduleStep(music.step, music.next);
      music.step++;
      music.next += STEP;
    }
  }

  /* ---------------- 对外接口 ---------------- */
  /** 必须在用户手势里调用：创建 / 恢复 AudioContext。已就绪时是空操作。 */
  function unlock() {
    if (!ensure()) return false;
    if (ctx.state === "suspended") ctx.resume();
    return true;
  }

  /** 每帧调用：把状态快照交给 audiomix，把结果写进连续声，并推进音乐调度 */
  function update(dt, snapshot) {
    if (!ctx) return null;
    var m = MIX.mix(snapshot);
    lastMix = m;
    var t = ctx.currentTime;
    cont.o1.frequency.setTargetAtTime(m.engine.freq, t, SMOOTH);
    cont.o2.frequency.setTargetAtTime(m.engine.freq * 0.5, t, SMOOTH);
    cont.lfo.frequency.setTargetAtTime(m.engine.blade, t, SMOOTH);
    cont.lp.frequency.setTargetAtTime(m.engine.cutoff, t, SMOOTH);
    cont.eg.gain.setTargetAtTime(m.engine.gain, t, SMOOTH);
    cont.wbp.frequency.setTargetAtTime(m.wind.freq, t, SMOOTH);
    cont.wg.gain.setTargetAtTime(m.wind.gain, t, SMOOTH);
    cont.rg.gain.setTargetAtTime(m.rain.gain, t, SMOOTH);
    cont.gg.gain.setTargetAtTime(m.rumble.gain, t, SMOOTH);
    if (m.stall.on) play("stall");
    if (ctx.state === "running") schedule(t);
    return m;
  }

  /**
   * 触发一次性音效。
   * @param {string} type  事件类型（见 audiomix.SFX）
   * @param {object} [info] { distance: 米（距离衰减 + 声速延迟）, sink: 接地下沉率, rough: 野地, locked: 导弹已锁定 }
   * @returns {boolean} 是否真的发声（未登记 / 限速 / 太远 / 上下文未运行都会返回 false）
   */
  function play(type, info) {
    bump("requested", type);
    var d = MIX.sfx(type);
    if (!d || !ctx || ctx.state !== "running") { bump("dropped", type); return false; }
    var now = ctx.currentTime;
    var last = lastPlay[type];
    if (last !== undefined && now - last < d.minGap) { bump("dropped", type); return false; }
    info = info || {};
    var att = 1, delay = 0;
    if (d.refDist > 0 && info.distance > 0) {
      att = d.refDist / Math.max(d.refDist, info.distance);
      delay = Math.min(2.5, info.distance / SOUND_SPEED);
    }
    var g = d.gain * att;
    if (g < 0.004 || !SOUNDS[d.kind]) { bump("dropped", type); return false; }
    lastPlay[type] = now;
    SOUNDS[d.kind](g, delay, info);
    bump("played", type);
    return true;
  }

  function setVolumes(v) {
    vol = MIX.volumes(v);
    applyVolumes();
    return vol;
  }

  function volumes() { return vol; }

  function setMuted(v) {
    vol = MIX.volumes({ master: vol.master, sfx: vol.sfx, music: vol.music, muted: !!v });
    applyVolumes();
    return vol.muted;
  }

  /** 标签页切到后台时整体挂起（省电，也避免回来时音乐堆一大段） */
  function setSuspended(v) {
    if (!ctx) return;
    if (v) { if (ctx.state === "running") ctx.suspend(); }
    else if (ctx.state === "suspended") ctx.resume();
  }

  function rmsOf(an) {
    if (!an) return 0;
    if (!_buf || _buf.length !== an.fftSize) _buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(_buf);
    var s = 0, pk = 0;
    for (var i = 0; i < _buf.length; i++) {
      s += _buf[i] * _buf[i];
      var a = Math.abs(_buf[i]);
      if (a > pk) pk = a;
    }
    return { rms: Math.sqrt(s / _buf.length), peak: pk };
  }

  /** 验收 / 调试探针：只读，不改任何状态 */
  function probe() {
    return {
      supported: supported,
      state: ctx ? ctx.state : "none",
      time: ctx ? ctx.currentTime : 0,
      sampleRate: ctx ? ctx.sampleRate : 0,
      volumes: { master: vol.master, sfx: vol.sfx, music: vol.music, muted: vol.muted },
      mix: lastMix,
      counts: {
        requested: JSON.parse(JSON.stringify(counts.requested)),
        played: JSON.parse(JSON.stringify(counts.played)),
        dropped: JSON.parse(JSON.stringify(counts.dropped))
      },
      music: { step: music.step, bars: music.bars, notes: music.notes, skipped: music.skipped, mode: music.mode },
      signal: { master: rmsOf(anMaster), sfx: rmsOf(anSfx), music: rmsOf(anMusic) }
    };
  }

  /** 面板说明文字：不支持时必须自解释（而不是让滑块静悄悄地不起作用） */
  function info() {
    if (!supported) return "当前浏览器不支持 WebAudio，声音不可用";
    if (!ctx) return "声音引擎待命：点击画面或按任意键后开始播放（浏览器要求先有一次用户操作）";
    return "WebAudio · " + Math.round(ctx.sampleRate / 1000) + " kHz · 音乐 " + music.notes + " 个音符已排程";
  }

  root.VoxelAudio = {
    create: function (opts) {
      var o = opts || {};
      if (o.volumes) vol = MIX.volumes(o.volumes);
      return {
        supported: function () { return supported; },
        unlock: unlock, update: update, play: play,
        setVolumes: setVolumes, volumes: volumes, setMuted: setMuted,
        setSuspended: setSuspended, probe: probe, info: info
      };
    }
  };
})(typeof self !== "undefined" ? self : this);
