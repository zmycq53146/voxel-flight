/**
 * CDP 最小封装（零依赖，仅用 Node 内置能力）。
 * 供 tools/verify_game.js 使用（游戏端到端验收）。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = process.env.CHROME_BIN || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(opts = {}) {
  const windowSize = opts.windowSize || '1440,1000';
  const maxTry = opts.tries || 6;
  let lastErr = '';

  for (let attempt = 0; attempt < maxTry; attempt++) {
    const port = opts.port || (9333 + Math.floor(Math.random() * 600));
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-tavern-'));
    let stderr = '';

    const chrome = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-application-cache',
      '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1',
      // 3D 页面（Three.js）在无头环境必须有软件渲染兜底，否则 canvas 全黑
      '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
      // 本机有系统 HTTP 代理：不绕过的话浏览器访问 127.0.0.1 会被代理接管，拿到代理的错误页
      '--no-proxy-server', '--proxy-bypass-list=127.0.0.1;localhost;<-loopback>',
      `--window-size=${windowSize}`, `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`, 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.on('data', (d) => { stderr += d.toString(); });

    let version = null;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`);
        version = await r.json();
        break;
      } catch { await sleep(200); }
    }
    if (!version) {
      chrome.kill();
      lastErr = stderr.slice(0, 300);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
      if (/bind\(\) returned an error/.test(stderr)) continue;   // 端口被占，换一个再试
      throw new Error('CDP 启动失败（端口 ' + port + '）：' + lastErr);
    }

    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let msgId = 0;
    const pending = new Map();
    let events = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      else if (m.method) events.push(m);
    };
    const send = (method, params = {}) => new Promise((res) => {
      const id = ++msgId;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');

    const api = {
      port,
      version: version['Browser'],
      send,
      events,
      resetEvents() { events = []; },
      async evalJs(expression) {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.result && r.result.exceptionDetails) {
          throw new Error('页面内求值异常：' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
        }
        return r.result && r.result.result && r.result.result.value;
      },
      async evalJson(expression) {
        const v = await api.evalJs('JSON.stringify(' + expression + ')');
        return v === undefined ? undefined : JSON.parse(v);
      },
      async navigate(url) { await send('Page.navigate', { url }); },
      async waitFor(expression, timeout = 12000, interval = 300) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          await sleep(interval);
          try { if (await api.evalJs(expression) === true) return true; } catch { /* 页面尚在加载 */ }
        }
        return false;
      },
      async screenshot() {
        const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        return r.result && r.result.data ? Buffer.from(r.result.data, 'base64') : null;
      },
      consoleErrors() {
        const fromLog = events.filter((e) => e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
          .map((e) => e.params.entry.text);
        // three.js 的着色器编译失败走 console.error → Runtime.consoleAPICalled，
        // 只监听 Log.entryAdded 会漏掉（曾因此在「无控制台错误」的情况下画面全空）
        const fromConsole = events.filter((e) => e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
          .map((e) => (e.params.args || []).map((a) => a.value !== undefined ? a.value : (a.description || a.type)).join(' '));
        return fromLog.concat(fromConsole);
      },
      exceptions() {
        return events.filter((e) => e.method === 'Runtime.exceptionThrown').map((e) =>
          (e.params.exceptionDetails.exception && (e.params.exceptionDetails.exception.description ||
            e.params.exceptionDetails.text)) || e.params.exceptionDetails.text);
      },
      close() {
        try { ws.close(); } catch { /* noop */ }
        chrome.kill();
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
      }
    };

    return api;
  }

  throw new Error('CDP 连续 ' + maxTry + ' 次无法监听调试端口。最后一次：' + lastErr);
}

module.exports = { launch, sleep };
