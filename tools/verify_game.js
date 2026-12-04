#!/usr/bin/env node
/**
 * verify_game.js · 真实浏览器端到端验收（无头 Chrome + CDP，零依赖）
 *
 *   node tools/verify_game.js
 *
 * 覆盖：页面从 file:// 启动 → 真实鼠标点击「开始飞行」→ 真实键盘事件驱动油门与拉杆 →
 * 起飞判定 → 机枪 / 导弹（发射、飞行、命中、击落反馈）→ 空中自由飞行 →
 * 按 F 交给自动驾驶返航 → 在跑道降落停稳 → 结算 → R 重置。
 * 物理推进用页面探针 __vf.step() 做确定性快进（无头软件渲染帧率很低，不能靠实时等待），
 * 但按键 / 点击一律走 CDP 的真实输入事件。命中链路用探针 aimAtNearestTarget() 摆位
 * （把飞机放到最近靶标后方 260 m 并对准），其余全部由真实按键驱动。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { launch, sleep } = require('./cdp.js');
const png = require('./png.js');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; failures.push(name + (detail ? '  \u2192 ' + detail : '')); console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}
function section(t) { console.log('\n\u2500\u2500 ' + t + ' ' + '\u2500'.repeat(Math.max(0, 46 - t.length))); }

const VK = { ShiftLeft: 16, KeyS: 83, KeyW: 87, KeyA: 65, KeyD: 68, KeyQ: 81, KeyE: 69, KeyF: 70, KeyZ: 90, KeyJ: 74, KeyK: 75, KeyR: 82, KeyM: 77, KeyV: 86, KeyP: 80, Space: 32 };
const KEYNAME = { ShiftLeft: 'Shift', Space: ' ' };

async function keyDown(cdp, code) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', code, key: KEYNAME[code] || code.replace('Key', '').toLowerCase(),
    windowsVirtualKeyCode: VK[code] || 0, nativeVirtualKeyCode: VK[code] || 0
  });
}
async function keyUp(cdp, code) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', code, key: KEYNAME[code] || code.replace('Key', '').toLowerCase(),
    windowsVirtualKeyCode: VK[code] || 0, nativeVirtualKeyCode: VK[code] || 0
  });
}
async function tap(cdp, code) { await keyDown(cdp, code); await sleep(60); await keyUp(cdp, code); }

async function click(cdp, selector) {
  const r = await cdp.evalJson(`(function(){var e=document.querySelector(${JSON.stringify(selector)});var b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
}

async function shot(cdp, name) {
  const buf = await cdp.screenshot();
  fs.writeFileSync(path.join(SHOTS, name), buf);
  return png.decode(buf);
}

function colorVariety(img, x0, y0, x1, y1) {
  const set = new Set();
  for (let gy = 0; gy < 18; gy++) {
    for (let gx = 0; gx < 32; gx++) {
      const x = Math.floor(x0 + (x1 - x0) * (gx + 0.5) / 32);
      const y = Math.floor(y0 + (y1 - y0) * (gy + 0.5) / 18);
      const i = (y * img.width + x) * img.channels;
      set.add((img.data[i] >> 4) + ',' + (img.data[i + 1] >> 4) + ',' + (img.data[i + 2] >> 4));
    }
  }
  return set.size;
}

function diffRatio(a, b) {
  let n = 0, d = 0;
  for (let y = 0; y < a.height; y += 3) {
    for (let x = 0; x < a.width; x += 3) {
      const i = (y * a.width + x) * a.channels;
      n++;
      if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > 40) d++;
    }
  }
  return d / n;
}

/**
 * 声音探针：分析器给的是「此刻」的时间域数据，音符之间可能正好落在静音里，
 * 所以连采几次取最大值（峰值包络），再把最后一次的完整探针一起返回。
 */
async function audioProbe(cdp, samples = 6, gap = 180) {
  let best = { master: 0, sfx: 0, music: 0 };
  let last = null;
  for (let i = 0; i < samples; i++) {
    last = await cdp.evalJson('window.__vf.audio()');
    if (!last) return null;
    ['master', 'sfx', 'music'].forEach((k) => { best[k] = Math.max(best[k], last.signal[k].rms); });
    if (i < samples - 1) await sleep(gap);
  }
  return { probe: last, peak: best };
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const cdp = await launch({ windowSize: '1440,900' });
  try {
    section('启动');
    await cdp.navigate(URL);
    const ready = await cdp.waitFor('!!(window.__vf && window.__vf.isReady())', 240000, 500);
    ok('页面从 file:// 启动并完成星球生成', ready, URL);
    if (!ready) {
      const errs = cdp.consoleErrors().concat(cdp.exceptions());
      ok('启动无报错', errs.length === 0, errs.join(' | '));
      throw new Error('页面未就绪');
    }
    // 无头环境是 CPU 软件渲染：后处理 + 程序化细节会让每帧降到几百毫秒，
    // 物理推进被 dt 上限拖慢。这里切到低画质保证帧率，画面细节由 shot_env.js / shot_fx.js 用中画质单独验收。
    const qi = await cdp.evalJson('window.__vf.setQuality("low")');
    ok('渲染管线就绪（画质 ' + qi.label + '，阴影 ' + qi.shadow + '，目标 ' + qi.targetW + '×' + qi.targetH + '）',
      !!qi && qi.targetW > 0, JSON.stringify(qi));
    const counts = await cdp.evalJson('window.__vf.counts()');
    ok('场景规模：分块 ' + counts.chunks + '、摆放 ' + counts.placements + '、植被 ' + counts.props + '、靶标 ' + counts.targets +
      '、可见三角形 ' + counts.triangles,
      counts.chunks === 864 && counts.placements >= 100 && counts.props >= 5000 && counts.targets === 36 && counts.triangles > 50000,
      JSON.stringify(counts));
    const snap0 = await cdp.evalJson('window.__vf.snapshot()');
    ok('初始停在跑道上（phase=parked, ground=runway）',
      snap0.onGround && snap0.phase === 'parked' && snap0.ground === 'runway', JSON.stringify(snap0));
    ok('开始界面可见', (await cdp.evalJs('!document.getElementById("overlay-start").hidden')) === true);

    section('真实输入：点击开始 + 键盘油门');
    await click(cdp, '#btn-start');
    await sleep(400);
    ok('真实鼠标点击「开始飞行」→ 游戏开始', (await cdp.evalJs('window.__vf.snapshot().started')) === true);
    ok('HUD 显示', (await cdp.evalJs('!document.getElementById("hud-left").hidden && !document.getElementById("hud-right").hidden')) === true);
    const a0 = await audioProbe(cdp);
    ok('真实点击后声音引擎解锁（AudioContext ' + (a0 && a0.probe.state) + '，' + (a0 && a0.probe.sampleRate) + ' Hz）',
      !!a0 && a0.probe.supported === true && a0.probe.state === 'running');
    ok('背景音乐真的有信号（音乐总线峰值 RMS ' + (a0 ? a0.peak.music.toFixed(4) : '-') + '，已排程 ' + (a0 ? a0.probe.music.notes : '-') + ' 个音符）',
      !!a0 && a0.peak.music > 0.001 && a0.probe.music.notes > 0);
    ok('怠速螺旋桨有声（音效总线峰值 RMS ' + (a0 ? a0.peak.sfx.toFixed(4) : '-') + '，engine.gain ' +
      (a0 && a0.probe.mix ? a0.probe.mix.engine.gain.toFixed(3) : '-') + '）',
      !!a0 && a0.probe.mix && a0.peak.sfx > 0.001 && a0.probe.mix.engine.gain > 0);
    ok('开始界面之后音乐情绪是「地面」（' + (a0 && a0.probe.mix ? a0.probe.mix.music.mode : '-') + '）',
      !!a0 && a0.probe.mix && a0.probe.mix.music.mode === 'ground');
    const imgRunway = await shot(cdp, 'sphere-02-runway.png');
    const sky = png.regionStats(imgRunway, 500, 70, 940, 150);
    ok('跑道画面：天空区域偏蓝（accent ' + sky.accentRatio.toFixed(2) + '）', sky.accentRatio > 0.35);
    const variety = colorVariety(imgRunway, 260, 120, 1180, 760);
    ok('跑道画面不是纯色（颜色种类 ' + variety + '）', variety > 10);

    await keyDown(cdp, 'ShiftLeft');
    // 真实主循环推进：轮询直到开始滑跑（软件渲染帧率低，固定等待会不够）
    const rollStart = Date.now();
    let snapReal = await cdp.evalJson('window.__vf.snapshot()');
    while (Date.now() - rollStart < 30000 && !(snapReal.throttle > 0.3 && snapReal.speed > 1)) {
      await sleep(400);
      snapReal = await cdp.evalJson('window.__vf.snapshot()');
    }
    ok('真实键盘 Shift + 真实主循环 → 油门上升并开始滑跑（' + ((Date.now() - rollStart) / 1000).toFixed(1) + ' s）',
      snapReal.throttle > 0.3 && snapReal.speed > 1, JSON.stringify({ thr: snapReal.throttle, v: snapReal.speed }));
    const a1 = await audioProbe(cdp, 4, 150);
    ok('推油门后螺旋桨变响变高（增益 ' + a0.probe.mix.engine.gain.toFixed(3) + ' → ' + a1.probe.mix.engine.gain.toFixed(3) +
      '，音高 ' + a0.probe.mix.engine.freq.toFixed(0) + ' → ' + a1.probe.mix.engine.freq.toFixed(0) + ' Hz）',
      a1.probe.mix.engine.gain > a0.probe.mix.engine.gain && a1.probe.mix.engine.freq > a0.probe.mix.engine.freq);
    ok('地面滑跑有滚动声（rumble.gain ' + a1.probe.mix.rumble.gain.toFixed(3) + '）', a1.probe.mix.rumble.gain > 0);

    section('起飞（确定性快进）');
    await cdp.evalJs('window.__vf.setFrozen(true)');
    let snap = snapReal;
    const pRoll = [snapReal.x, snapReal.y, snapReal.z];
    const dRoll0 = snapReal.distance;
    for (let i = 0; i < 40 && snap.speed < 33; i++) snap = await cdp.evalJson('window.__vf.step(0.5)');
    ok('滑跑加速到 33 m/s 以上（' + snap.speed.toFixed(1) + ' m/s）', snap.speed >= 33);
    ok('滑跑距离在跑道长度内（' + snap.distance.toFixed(0) + ' m < 800 m）', snap.distance < 800);
    // 飞机在地面上必须真的在移动：实际位移要与速度积分对得上
    // （曾因贴地时沿用移动前的径向，位移被整个抹掉：速度表在涨、飞机原地不动）
    const movedRoll = Math.hypot(snap.x - pRoll[0], snap.y - pRoll[1], snap.z - pRoll[2]);
    const integRoll = snap.distance - dRoll0;
    ok('地面滑跑真实位移 ' + movedRoll.toFixed(0) + ' m ≈ 速度积分 ' + integRoll.toFixed(0) + ' m',
      movedRoll > 30 && Math.abs(movedRoll - integRoll) / integRoll < 0.05, JSON.stringify({ movedRoll, integRoll }));
    await keyDown(cdp, 'KeyS');
    snap = await cdp.evalJson('window.__vf.step(3)');
    await keyUp(cdp, 'KeyS');
    ok('真实键盘 S 拉杆 → 离地', !snap.onGround, JSON.stringify({ onGround: snap.onGround, alt: snap.altitude }));
    snap = await cdp.evalJson('window.__vf.step(8)');
    ok('起飞判定通过（tookOff = true，离地 ' + snap.agl.toFixed(0) + ' m）', snap.tookOff === true && snap.agl > 12);
    const imgAir = await shot(cdp, 'sphere-03-airborne.png');
    ok('起飞前后画面确实变化（差异像素 ' + (diffRatio(imgRunway, imgAir) * 100).toFixed(1) + '%）',
      diffRatio(imgRunway, imgAir) > 0.03);

    section('武器：机枪');
    await keyDown(cdp, 'KeyJ');
    snap = await cdp.evalJson('window.__vf.step(0.6)');
    ok('真实键盘 J → 机枪开火（已发射 ' + snap.shots + ' 发，飞行中 ' + snap.bullets + ' 发，镜头抖动 ' + snap.fxShake.toFixed(2) + '）',
      snap.shots >= 4 && snap.bullets > 0 && snap.fxShake > 0);
    await shot(cdp, 'sphere-04-gun.png');
    await keyUp(cdp, 'KeyJ');
    const aGun = await cdp.evalJson('window.__vf.audio()');
    ok('机枪每发都请求发声，限速后实际发声（请求 ' + aGun.counts.requested.muzzle + '，播放 ' + aGun.counts.played.muzzle +
      '，限速丢弃 ' + aGun.counts.dropped.muzzle + '）',
      (aGun.counts.requested.muzzle || 0) >= 4 && (aGun.counts.played.muzzle || 0) >= 1);
    ok('开火后音乐情绪切到「交战」（' + aGun.mix.music.mode + '）', aGun.mix.music.mode === 'combat');

    section('武器：导弹锁定 → 命中 → 击落反馈');
    const aim = await cdp.evalJson('window.__vf.aimAtNearestTarget()');
    ok('探针把飞机摆到最近靶标后方（id ' + (aim && aim.id) + '）', !!aim);
    await keyDown(cdp, 'KeyK');
    snap = await cdp.evalJson('window.__vf.step(0.4)');
    await keyUp(cdp, 'KeyK');
    ok('真实键盘 K → 导弹发射（飞行中 ' + snap.missiles + ' 枚，余弹 ' + snap.missilesLeft + '）',
      snap.missiles === 1 && snap.missilesLeft === 7);
    const aMis = await cdp.evalJson('window.__vf.audio()');
    ok('导弹发射音 + 锁定提示音（播放 ' + (aMis.counts.played.missileLaunch || 0) + ' / 请求 ' + (aMis.counts.requested.lock || 0) + '）',
      (aMis.counts.played.missileLaunch || 0) >= 1 && (aMis.counts.requested.lock || 0) >= 1);
    await shot(cdp, 'sphere-05-missile.png');
    const before = snap.targetsDown;
    let boomShot = false;
    for (let i = 0; i < 40; i++) {
      snap = await cdp.evalJson('window.__vf.step(0.25)');
      if (!boomShot && snap.targetsDown > before) { boomShot = true; await shot(cdp, 'sphere-06-explosion.png'); }
      if (snap.targetsDown > before) break;
    }
    ok('导弹命中并击落靶标（击落 ' + snap.targetsDown + ' / ' + (snap.targetsDown + snap.targetsAlive) + '）',
      snap.targetsDown === before + 1, JSON.stringify({ down: snap.targetsDown, hits: snap.hits }));
    ok('命中瞬间有镜头抖动（' + snap.fxShake.toFixed(2) + '）', snap.fxShake > 0.05);
    const aBoom = await cdp.evalJson('window.__vf.audio()');
    ok('爆炸音与击落提示音都发了（爆炸 ' + (aBoom.counts.played.explode || 0) + '，击落 ' + (aBoom.counts.played.targetDown || 0) + '）',
      (aBoom.counts.played.explode || 0) >= 1 && (aBoom.counts.played.targetDown || 0) >= 1);
    const toastText = await cdp.evalJs('document.getElementById("toast").textContent');
    ok('HUD 出现击落提示（' + toastText + '）', /击落靶标/.test(toastText));
    const hudTargets = await cdp.evalJs('document.getElementById("hud-targets").textContent');
    ok('HUD 靶标计数更新（' + hudTargets + '）', /^1\//.test(hudTargets));

    section('武器：机枪命中');
    const aim2 = await cdp.evalJson('window.__vf.aimAtNearestTarget()');
    ok('再次摆位到另一个靶标（id ' + (aim2 && aim2.id) + '）', !!aim2 && aim2.id !== aim.id);
    await keyDown(cdp, 'KeyJ');
    const down0 = snap.targetsDown;
    for (let i = 0; i < 48 && snap.targetsDown === down0; i++) snap = await cdp.evalJson('window.__vf.step(0.25)');
    await keyUp(cdp, 'KeyJ');
    ok('机枪连续射击命中靶标（击落 ' + snap.targetsDown + '）', snap.targetsDown === down0 + 1,
      JSON.stringify({ down: snap.targetsDown, shots: snap.shots, hits: snap.hits }));

    section('声音：面板 / 静音 / 暂停（真实键鼠 + 分析器信号）');
    await tap(cdp, 'KeyO');
    await sleep(250);
    ok('真实键盘 O → 天气面板打开（先确认两个面板会互相顶替）',
      (await cdp.evalJs('!document.getElementById("panel-env").hidden')) === true);
    await tap(cdp, 'KeyV');
    await sleep(300);
    ok('真实键盘 V → 声音面板打开，且天气面板被顶掉（互斥，不多遮 HUD）',
      (await cdp.evalJs('!document.getElementById("panel-audio").hidden && document.getElementById("panel-env").hidden')) === true);
    const audInfo = await cdp.evalJs('document.getElementById("aud-info").textContent');
    ok('面板写明引擎状态（' + audInfo + '）', /WebAudio/.test(audInfo));
    const rect = await cdp.evalJson('(function(){var b=document.getElementById("aud-music").getBoundingClientRect();return {x:b.left,y:b.top,w:b.width,h:b.height};})()');
    const vBefore = (await cdp.evalJson('window.__vf.audio()')).volumes.music;
    const clickAt = async (k) => {
      const x = rect.x + rect.w * k, y = rect.y + rect.h / 2;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await sleep(350);
    };
    await clickAt(0.25);
    const vMid = await cdp.evalJson('window.__vf.audio()');
    const vLabel = await cdp.evalJs('document.getElementById("aud-music-val").textContent');
    ok('真实鼠标点音乐滑块 → 音量真的变了（' + vBefore.toFixed(2) + ' → ' + vMid.volumes.music.toFixed(2) + '，面板显示 ' + vLabel + '）',
      vMid.volumes.music < vBefore - 0.1 && vLabel === Math.round(vMid.volumes.music * 100) + '%');
    const savedVol = await cdp.evalJson('JSON.parse(localStorage.getItem("voxel-flight.audio.v1") || "null")');
    ok('音量写进 localStorage（music ' + (savedVol && savedVol.music) + '）',
      !!savedVol && Math.abs(savedVol.music - vMid.volumes.music) < 1e-6);
    // 反证：把音乐滑块拉到最左（0）→ 音乐总线必须真的没信号（证明滑块有真实消费点）
    await clickAt(0);
    const aMute = await audioProbe(cdp, 5, 200);
    ok('反证：音乐音量拉到 0 → 音乐总线无信号（峰值 RMS ' + aMute.peak.music.toFixed(5) + '），音效总线仍有信号（' + aMute.peak.sfx.toFixed(4) + '）',
      aMute.probe.volumes.music === 0 && aMute.peak.music < 0.0005 && aMute.peak.sfx > 0.001);
    await cdp.evalJs('window.__vf.setVolume("music", 0.55)');
    const aBack = await audioProbe(cdp, 6, 200);
    ok('对照：恢复音乐音量 → 音乐总线信号回来（峰值 RMS ' + aBack.peak.music.toFixed(4) + '）', aBack.peak.music > 0.001);
    await tap(cdp, 'KeyV');
    await sleep(200);
    ok('再按 V → 声音面板关闭', (await cdp.evalJs('document.getElementById("panel-audio").hidden')) === true);
    await tap(cdp, 'KeyO');
    await sleep(250);
    ok('反向：先开声音再按 O → 天气面板打开、声音面板被顶掉',
      (await cdp.evalJs('!document.getElementById("panel-env").hidden && document.getElementById("panel-audio").hidden')) === true);
    await tap(cdp, 'KeyO');
    await sleep(200);

    await tap(cdp, 'KeyM');
    await sleep(600);
    const aMuted = await audioProbe(cdp, 5, 200);
    const btnIcon = await cdp.evalJs('document.getElementById("btn-audio").textContent');
    ok('真实键盘 M → 静音：主输出无信号（峰值 RMS ' + aMuted.peak.master.toFixed(5) + '），但两条子总线仍在发声（音乐 ' +
      aMuted.peak.music.toFixed(4) + ' / 音效 ' + aMuted.peak.sfx.toFixed(4) + '），按钮变 ' + btnIcon,
      aMuted.probe.volumes.muted === true && aMuted.peak.master < 0.0005 && aMuted.peak.music > 0.001 &&
      aMuted.peak.sfx > 0.001 && btnIcon === '🔇');
    await tap(cdp, 'KeyM');
    await sleep(600);
    const aUnmuted = await audioProbe(cdp, 5, 200);
    ok('再按 M → 取消静音：主输出信号回来（峰值 RMS ' + aUnmuted.peak.master.toFixed(4) + '）',
      aUnmuted.probe.volumes.muted === false && aUnmuted.peak.master > 0.001);

    await tap(cdp, 'KeyP');
    await sleep(800);
    const aPaused = await audioProbe(cdp, 5, 200);
    ok('真实键盘 P 暂停 → 连续音效静音（音效总线峰值 RMS ' + aPaused.peak.sfx.toFixed(5) + '，engine.gain ' +
      (aPaused.probe.mix ? aPaused.probe.mix.engine.gain : '-') + '），音乐继续（' + aPaused.peak.music.toFixed(4) + '）',
      (await cdp.evalJs('!document.getElementById("overlay-pause").hidden')) === true &&
      aPaused.peak.sfx < 0.0005 && aPaused.probe.mix.engine.gain === 0 && aPaused.peak.music > 0.001);
    await tap(cdp, 'KeyP');
    await sleep(600);
    const aResumed = await audioProbe(cdp, 5, 200);
    ok('再按 P 继续 → 音效信号回来（峰值 RMS ' + aResumed.peak.sfx.toFixed(4) + '）',
      (await cdp.evalJs('document.getElementById("overlay-pause").hidden')) === true && aResumed.peak.sfx > 0.001);

    section('自由飞行');
    await keyDown(cdp, 'KeyD');
    snap = await cdp.evalJson('window.__vf.step(2.5)');
    await keyUp(cdp, 'KeyD');
    ok('真实键盘 D → 右坡度（' + (snap.roll * 57.3).toFixed(0) + '°）', snap.roll > 0.2);
    await keyDown(cdp, 'KeyA');
    snap = await cdp.evalJson('window.__vf.step(3.5)');
    await keyUp(cdp, 'KeyA');
    ok('真实键盘 A → 回到左坡度（' + (snap.roll * 57.3).toFixed(0) + '°）', snap.roll < 0);
    snap = await cdp.evalJson('window.__vf.step(20)');
    ok('松杆后仍在空中、未失速（速度 ' + snap.speed.toFixed(0) + ' m/s，高度 ' + snap.altitude.toFixed(0) + ' m）',
      !snap.onGround && !snap.stall && !snap.crashed);
    ok('已发现至少一处地貌（' + snap.regions.join('、') + '）', snap.regions.length >= 1);
    await shot(cdp, 'sphere-07-cruise.png');

    section('自动返航降落');
    await keyUp(cdp, 'ShiftLeft');
    await tap(cdp, 'KeyF');
    snap = await cdp.evalJson('window.__vf.snapshot()');
    ok('真实键盘 F → 自动驾驶接管', snap.autopilot !== null);
    let finalShot = false;
    for (let i = 0; i < 160; i++) {
      snap = await cdp.evalJson('window.__vf.step(5)');
      if (!finalShot && (snap.autopilot === 'final' || snap.autopilot === 'flare') && snap.agl < 60) {
        finalShot = true;
        await shot(cdp, 'sphere-08-final.png');
      }
      if (snap.landed || snap.crashed) break;
    }
    ok('自动返航并在跑道降落停稳', snap.landed === true && snap.ground === 'runway',
      JSON.stringify({ landed: snap.landed, crashed: snap.crashed, ground: snap.ground }));
    ok('接地有下沉率记录且质量评级合法（' + (snap.touchdownVs === null ? '-' : snap.touchdownVs.toFixed(2)) + ' m/s，' + snap.quality + '）',
      snap.touchdownVs !== null && ['完美', '良好', '一般', '粗暴'].indexOf(snap.quality) >= 0, 'quality=' + snap.quality);
    ok('降落补满导弹（余弹 ' + snap.missilesLeft + '）', snap.missilesLeft === 8);
    const status = await cdp.evalJs('document.getElementById("hud-status").textContent');
    ok('HUD 状态显示「降落完成」（实际：' + status + '）', status === '降落完成');
    ok('结算面板弹出', (await cdp.evalJs('!document.getElementById("overlay-result").hidden')) === true);
    await cdp.evalJs('window.__vf.setFrozen(false)');
    await sleep(300);
    const imgLanded = await shot(cdp, 'sphere-09-landed.png');
    ok('降落画面非空（颜色种类 ' + colorVariety(imgLanded, 260, 120, 1180, 760) + '）',
      colorVariety(imgLanded, 260, 120, 1180, 760) > 6);

    section('天气系统（真实键盘 T + 探针）');
    await cdp.evalJs('window.__vf.setWeather("clear")');
    await cdp.evalJs('window.__vf.advance(8, 1/15)');
    const wClear = await cdp.evalJson('window.__vf.weather()');
    const imgClear = await shot(cdp, 'sphere-10-clear.png');
    await tap(cdp, 'KeyT');
    await sleep(400);
    const wNext = await cdp.evalJson('window.__vf.weather()');
    ok('真实键盘 T → 天气预设切换（' + wClear.label + ' → ' + wNext.label + '）', wNext.preset === 'cloudy');
    const hudWeather = await cdp.evalJs('document.getElementById("hud-weather").textContent');
    ok('HUD 天气显示同步（' + hudWeather + '）', hudWeather.indexOf(wNext.label) >= 0);

    await cdp.evalJs('window.__vf.setWeather("rain")');
    await cdp.evalJs('window.__vf.advance(8, 1/15)');
    const wRain = await cdp.evalJson('window.__vf.weather()');
    ok('降雨：亮度下降、能见度下降、出现降水（亮度 ' + wClear.sunIntensity.toFixed(2) + ' → ' + wRain.sunIntensity.toFixed(2) +
      '，能见度 ' + wClear.visibility.toFixed(0) + ' → ' + wRain.visibility.toFixed(0) + ' m，雨量 ' + wRain.precip.toFixed(2) + '）',
      wRain.sunIntensity < wClear.sunIntensity * 0.5 && wRain.visibility < wClear.visibility * 0.5 && wRain.precip > 0.8);
    const gRain = await cdp.evalJson('window.__vf.gfxInfo()');
    ok('降雨时雨丝实例数 > 0（' + gRain.rain + '）', gRain.rain > 100);
    const imgRain = await shot(cdp, 'sphere-11-rain.png');
    const dRain = diffRatio(imgClear, imgRain);
    ok('晴朗 → 降雨 画面明显变化（差异像素 ' + (dRain * 100).toFixed(1) + '%）', dRain > 0.05);
    await cdp.evalJs('window.__vf.setWind(20)');
    await cdp.evalJs('window.__vf.advance(8, 1/15)');
    const wWindNow = await cdp.evalJson('window.__vf.weather()');
    ok('风速可调（设定 20 m/s → 当前 ' + wWindNow.windBase.toFixed(1) + ' m/s，含阵风 ' + wWindNow.wind.toFixed(1) + '）',
      wWindNow.windBase > 19.5 && wWindNow.wind >= wWindNow.windBase);

    await cdp.evalJs('window.__vf.setWeather("clear"); window.__vf.setWind(3)');
    await cdp.evalJs('window.__vf.advance(10, 1/15)');
    const imgBack = await shot(cdp, 'sphere-12-clear-again.png');
    const dBack = diffRatio(imgClear, imgBack);
    ok('反证：切回晴朗后画面回到切换前（差异 ' + (dBack * 100).toFixed(1) + '%，应远小于降雨时的 ' + (dRain * 100).toFixed(1) + '%）',
      dBack < dRain * 0.5);

    section('贴地 / 贴水互动特效');
    // 注意顺序：place 会渲染一帧，resetFx 必须紧跟其后 —— 主循环的 rAF 在两次 CDP 调用之间
    // 仍在渲染旧位置（低空），先 reset 再 place 会让旧位置又生成一批粒子。
    await cdp.evalJson('window.__vf.place({lat:4, lon:-10, agl:9, speed:48, heading:90})');
    await cdp.evalJs('window.__vf.resetFx()');
    await cdp.evalJs('window.__vf.advance(1.2, 1/30)');
    const fxLow = await cdp.evalJson('window.__vf.fxInfo()');
    ok('低空掠草地 → 扬起尘土（粒子 ' + fxLow.dust + '，强度 ' + fxLow.last.dust.toFixed(2) + '）', fxLow.dust > 20 && fxLow.last.dust > 0.5);
    await shot(cdp, 'sphere-13-dust.png');

    await cdp.evalJson('window.__vf.place({lat:4, lon:-10, agl:300, speed:48, heading:90})');
    await cdp.evalJs('window.__vf.resetFx()');
    await cdp.evalJs('window.__vf.advance(1.2, 1/30)');
    const fxHigh = await cdp.evalJson('window.__vf.fxInfo()');
    ok('对照：高空 300 m → 不产生尘土（粒子 ' + fxHigh.dust + '）', fxHigh.dust === 0 && fxHigh.last.dust === 0);

    await cdp.evalJson('window.__vf.place({lat:-6, lon:22, agl:5, speed:50, heading:90})');
    await cdp.evalJs('window.__vf.resetFx()');
    await cdp.evalJs('window.__vf.advance(1.5, 1/30)');
    const fxWater = await cdp.evalJson('window.__vf.fxInfo()');
    ok('低空掠水面 → 涟漪 + 水花（涟漪 ' + fxWater.ripples + ' 圈，水花 ' + fxWater.spray + '）', fxWater.ripples > 0 && fxWater.spray > 10);
    await shot(cdp, 'sphere-14-water.png');

    await cdp.evalJs('window.__vf.setFxEnabled(false)');
    await cdp.evalJs('window.__vf.advance(0.1, 1/30)');
    await cdp.evalJs('window.__vf.resetFx()');
    await cdp.evalJs('window.__vf.advance(1.2, 1/30)');
    const fxOff = await cdp.evalJson('window.__vf.fxInfo()');
    ok('反证：关掉互动特效开关 → 水面不再产生涟漪 / 水花', fxOff.ripples === 0 && fxOff.spray === 0 && fxOff.dust === 0);
    await cdp.evalJs('window.__vf.setFxEnabled(true)');

    section('收尾');
    await tap(cdp, 'KeyR');
    await sleep(200);
    snap = await cdp.evalJson('window.__vf.snapshot()');
    ok('真实键盘 R → 回到跑道重新开始（靶标复活 ' + snap.targetsAlive + '）',
      snap.onGround && snap.phase === 'parked' && snap.ground === 'runway' && snap.targetsAlive === 36);
    const errs = cdp.consoleErrors().concat(cdp.exceptions());
    ok('全程无控制台错误 / 未捕获异常', errs.length === 0, errs.join(' | '));
  } catch (err) {
    fail++;
    failures.push('脚本异常：' + (err && err.message ? err.message : err));
    console.log('  \u2717 脚本异常：' + (err && err.message ? err.message : err));
  } finally {
    cdp.close();
  }

  console.log('\n' + '\u2500'.repeat(58));
  console.log(fail ? '\u2717 失败 ' + fail + ' 项：\n  ' + failures.join('\n  ') : '\u2713 全部通过');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
