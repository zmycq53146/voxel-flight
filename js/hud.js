/*!
 * hud.js · HUD（DOM + Canvas）—— 只做显示，不改游戏状态
 *
 * 数值只在变化时写 DOM（避免每帧重排）；罗盘 / 姿态仪 / 世界地图用 Canvas 画。
 * 世界地图是整颗星球的等距圆柱投影（360 × 180 像素，每像素一格）。
 */
(function (root) {
  "use strict";

  var T = root.VoxelTerrain;
  var cache = {};
  var els = {};
  var mapBase = null;
  var mapCtx = null;
  var compassCtx = null;
  var attCtx = null;
  var toastTimer = null;

  function $(id) { return document.getElementById(id); }
  function setText(id, v) {
    if (cache[id] !== v) { cache[id] = v; els[id].textContent = v; }
  }
  function setClass(id, cls) {
    if (cache["c:" + id] !== cls) { cache["c:" + id] = cls; els[id].className = cls; }
  }

  function init(world, regions) {
    ["hud-fps", "hud-speed", "hud-alt", "hud-agl", "hud-vs", "hud-throttle", "hud-throttle-num",
      "hud-airport-dist", "hud-airport-brg", "hud-status", "hud-warn", "hud-regions-count",
      "hud-landmarks", "task-takeoff", "task-explore", "task-land", "toast",
      "overlay-start", "overlay-help", "overlay-pause", "overlay-result",
      "result-title", "result-text", "result-stats", "help-invert", "hud-regions",
      "hud-missiles", "hud-targets", "hud-gun", "hud-lock",
      "hud-weather", "hud-wind", "hud-vis"
    ].forEach(function (id) { els[id] = $(id); });

    els["hud-regions"].innerHTML = regions.map(function (r) {
      return '<span data-region="' + r + '">' + r + '</span>';
    }).join("");

    // 世界地图底图：等距圆柱投影，每像素一格
    var t = world.terrain;
    var W = 360, H = 180;
    mapBase = document.createElement("canvas");
    mapBase.width = W;
    mapBase.height = H;
    var ctx = mapBase.getContext("2d");
    var img = ctx.createImageData(W, H);
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var d = T.ll(90 - y - 0.5, x - 180 + 0.5);
        var c = t.dirToCell(d);
        var idx = T.cellIndex(c.f, c.i, c.j);
        var h = t.height[idx], w = t.water[idx];
        var r, g, b;
        if (w !== t.NONE && h < w) {
          var k = Math.min(1, Math.max(0, (w - h - 5) / 30));
          var fresh = t.fresh[idx] === 1;
          r = fresh ? 72 : 96 + (36 - 96) * k;
          g = fresh ? 160 : 178 + (96 - 178) * k;
          b = fresh ? 200 : 224 + (170 - 224) * k;
        } else {
          var col = T.SURFACE_RGB[t.surf[idx]];
          r = col[0]; g = col[1]; b = col[2];
        }
        var o = (y * W + x) * 4;
        img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    mapCtx = $("hud-map").getContext("2d");
    compassCtx = $("hud-compass").getContext("2d");
    attCtx = $("hud-attitude").getContext("2d");
  }

  function showHud(on) {
    ["hud-top", "hud-left", "hud-center", "hud-right", "hud-bottom"].forEach(function (id) {
      $(id).hidden = !on;
    });
  }

  /** 每帧更新数值 */
  function update(s, info) {
    setText("hud-speed", String(Math.round(s.speed * 3.6)));
    setText("hud-alt", String(Math.round(s.altitude)));
    setText("hud-agl", String(Math.max(0, Math.round(s.agl))));
    setText("hud-vs", (s.vs >= 0 ? "+" : "") + s.vs.toFixed(1));
    var thr = Math.round(s.throttle * 100);
    setText("hud-throttle-num", thr + "%");
    if (cache.thrW !== thr) { cache.thrW = thr; els["hud-throttle"].style.width = thr + "%"; }
    setText("hud-airport-dist", (info.airport.distance / 1000).toFixed(1));
    setText("hud-airport-brg", String(Math.round(info.airport.bearing)).padStart(3, "0"));
    setText("hud-status", info.status);
    var cls = "status";
    if (s.crashed) cls += " bad";
    else if (s.phase === "landed") cls += " good";
    else if (s.stall || s.ceiling) cls += " warn";
    setClass("hud-status", cls);

    var warn = "";
    if (s.crashed) warn = "";
    else if (s.ceiling) warn = "已达升限 · 推杆下降";
    else if (!s.onGround && s.stall) warn = "失速！推杆增速";
    else if (!s.onGround && s.agl < 40 && s.vs < -6) warn = "拉起！";
    else if (info.autopilot) warn = "自动驾驶：" + info.autopilot;
    if (cache.warn !== warn) {
      cache.warn = warn;
      els["hud-warn"].hidden = !warn;
      els["hud-warn"].textContent = warn;
    }

    setText("hud-fps", String(info.fps));
    if (info.weather) {
      setText("hud-weather", info.weather.icon + " " + info.weather.label);
      setText("hud-wind", info.weather.wind.toFixed(0));
      setText("hud-vis", info.weather.visibility > 9000 ? "＞9" : (info.weather.visibility / 1000).toFixed(1));
    }
    setText("hud-regions-count", info.regions.length + "/" + info.regionTotal);
    setText("hud-landmarks", "地标 " + info.landmarks.length + "/" + info.landmarkTotal);
    setText("hud-targets", info.weapons.targetsDown + "/" + info.targetTotal);
    setText("hud-missiles", String(info.weapons.missilesLeft));
    setText("hud-gun", info.weapons.shots > 0 ? "∞" : "∞");
    setClass("task-takeoff", s.tookOff ? "done" : "active");
    setClass("task-explore", info.regions.length >= info.regionTotal ? "done" : (s.tookOff ? "active" : ""));
    setClass("task-land", s.landed ? "done" : (s.tookOff ? "active" : ""));
    var key = info.regions.join(",");
    if (cache.regions !== key) {
      cache.regions = key;
      var spans = els["hud-regions"].querySelectorAll("span");
      for (var i = 0; i < spans.length; i++) {
        spans[i].className = info.regions.indexOf(spans[i].getAttribute("data-region")) >= 0 ? "on" : "";
      }
    }
  }

  /** 罗盘带：显示 ±65° 范围，红色标记是机场方位 */
  function drawCompass(heading, bearing) {
    var c = compassCtx, W = 560, H = 56;
    c.clearRect(0, 0, W, H);
    var span = 65, pxPerDeg = W / (span * 2);
    c.textAlign = "center";
    c.font = "600 12px system-ui, sans-serif";
    for (var d = Math.floor((heading - span) / 5) * 5; d <= heading + span; d += 5) {
      var x = W / 2 + (d - heading) * pxPerDeg;
      var norm = ((d % 360) + 360) % 360;
      var major = norm % 30 === 0;
      c.strokeStyle = major ? "rgba(238,242,248,0.85)" : "rgba(141,153,173,0.45)";
      c.lineWidth = major ? 2 : 1;
      c.beginPath();
      c.moveTo(x, H - (major ? 20 : 12));
      c.lineTo(x, H - 4);
      c.stroke();
      if (major) {
        var label = norm === 0 ? "北" : norm === 90 ? "东" : norm === 180 ? "南" : norm === 270 ? "西" : String(norm).padStart(3, "0");
        c.fillStyle = (norm % 90 === 0) ? "#ffb066" : "#eef2f8";
        c.fillText(label, x, 20);
      }
    }
    var diff = ((bearing - heading + 540) % 360) - 180;
    var ax = W / 2 + Math.max(-span, Math.min(span, diff)) * pxPerDeg;
    c.fillStyle = "#f87171";
    c.beginPath();
    c.moveTo(ax, H - 22);
    c.lineTo(ax - 7, H - 34);
    c.lineTo(ax + 7, H - 34);
    c.closePath();
    c.fill();
    c.fillStyle = "#ffb066";
    c.beginPath();
    c.moveTo(W / 2, H - 2);
    c.lineTo(W / 2 - 6, H - 12);
    c.lineTo(W / 2 + 6, H - 12);
    c.closePath();
    c.fill();
    c.fillStyle = "#eef2f8";
    c.font = "700 13px system-ui, sans-serif";
    c.fillText(String(Math.round(heading) % 360).padStart(3, "0") + "°", W / 2, 44);
  }

  /** 姿态仪：地平线随俯仰 / 坡度移动 */
  function drawAttitude(pitch, roll) {
    var c = attCtx, S = 170, R = S / 2;
    c.clearRect(0, 0, S, S);
    c.save();
    c.beginPath();
    c.arc(R, R, R - 2, 0, Math.PI * 2);
    c.clip();
    c.translate(R, R);
    c.rotate(-roll);
    var off = Math.max(-70, Math.min(70, pitch * 57.2958 * 3.2));
    c.fillStyle = "#3b82c4";
    c.fillRect(-S, -S * 2 + off, S * 2, S * 2);
    c.fillStyle = "#7a5a3a";
    c.fillRect(-S, off, S * 2, S * 2);
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(-S, off);
    c.lineTo(S, off);
    c.stroke();
    c.lineWidth = 1;
    c.strokeStyle = "rgba(255,255,255,0.7)";
    for (var p = -30; p <= 30; p += 10) {
      if (p === 0) continue;
      var y = off - p * 3.2;
      var w = p % 20 === 0 ? 22 : 12;
      c.beginPath();
      c.moveTo(-w, y);
      c.lineTo(w, y);
      c.stroke();
    }
    c.restore();
    c.strokeStyle = "#ffb066";
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(R - 34, R);
    c.lineTo(R - 10, R);
    c.lineTo(R, R + 8);
    c.lineTo(R + 10, R);
    c.lineTo(R + 34, R);
    c.stroke();
  }

  /** 世界地图（等距圆柱投影）：红点是机场，橙色箭头是飞机，小红点是存活靶标 */
  function drawMap(s, world, weapons, heading) {
    var c = mapCtx, W = 220, H = 110;
    c.imageSmoothingEnabled = false;
    c.drawImage(mapBase, 0, 0, W, H);
    function px(p) {
      var l = Math.sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]) || 1;
      var lat = Math.asin(Math.max(-1, Math.min(1, p[1] / l))) * 57.29578;
      var lon = Math.atan2(-p[2], p[0]) * 57.29578;
      return [(lon + 180) / 360 * W, (90 - lat) / 180 * H];
    }
    var a = px(world.airport.dir);
    c.fillStyle = "#f87171";
    c.beginPath();
    c.arc(a[0], a[1], 3, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "rgba(248,113,113,0.9)";
    for (var i = 0; i < world.targets.length; i++) {
      var t = world.targets[i];
      if (!t.alive) continue;
      var q = px(t.pos);
      c.fillRect(q[0] - 1, q[1] - 1, 2, 2);
    }
    var m = px([s.x, s.y, s.z]);
    c.save();
    c.translate(m[0], m[1]);
    c.rotate(-(heading || 0) * Math.PI / 180);
    c.fillStyle = "#ffb066";
    c.strokeStyle = "#20130a";
    c.lineWidth = 1.2;
    c.beginPath();
    c.moveTo(0, -6);
    c.lineTo(4, 5);
    c.lineTo(0, 2);
    c.lineTo(-4, 5);
    c.closePath();
    c.fill();
    c.stroke();
    c.restore();
  }

  function toast(msg, ms) {
    var el = els.toast;
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || 2600);
  }

  function showResult(title, text, stats, canContinue) {
    els["result-title"].textContent = title;
    els["result-text"].textContent = text;
    els["result-stats"].innerHTML = stats.map(function (row) {
      return "<li><span>" + row[0] + "</span><b>" + row[1] + "</b></li>";
    }).join("");
    $("btn-continue").hidden = !canContinue;
    els["overlay-result"].hidden = false;
  }

  function hideResult() { els["overlay-result"].hidden = true; }

  root.VoxelHud = {
    init: init, showHud: showHud, update: update,
    drawCompass: drawCompass, drawAttitude: drawAttitude, drawMap: drawMap,
    toast: toast, showResult: showResult, hideResult: hideResult,
    setInvert: function (on) { els["help-invert"].textContent = on ? "开" : "关"; }
  };
})(typeof self !== "undefined" ? self : this);
