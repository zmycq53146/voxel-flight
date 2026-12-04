/**
 * Blender 脚本投喂前的本地自检（纯 Node）。
 *
 * 为什么需要：BlenderMCP 的安全模式会拒绝一批语法（exec / open / setattr / 计算属性名 …），
 * 而这些错误只在投喂后才暴露。本脚本把「语法 + 禁词」两道关卡提前到本地，
 * 避免反复往返（本会话为此白跑了两轮）。
 *
 * 用法：node tools/blender/check_blender_script.js tools/blender/build_structural.py [...]
 * 退出码非 0 表示不可投喂。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

/** 安全模式明令禁止的构造：正则 + 说明 */
const BANNED = [
  [/(?<![\w.])exec\s*\(/, 'exec() 禁止'],
  [/(?<![\w.])eval\s*\(/, 'eval() 禁止'],
  [/(?<![\w.])open\s*\(/, 'open() 禁止'],
  [/(?<![\w.])compile\s*\(/, 'compile() 禁止'],
  [/(?<![\w.])__import__\s*\(/, '__import__() 禁止'],
  [/(?<![\w.])setattr\s*\(/, 'setattr() 禁止（属性名必须是字面量，直接写赋值）'],
  [/\blambda\b/, 'lambda 禁止（安全模式视为隐藏真实调用目标的间接层）→ 改用 def'],
  [/^\s*class\s+\w+/, 'class 定义禁止（被视为 bpy 持久类型注册路径）→ 改用纯函数 + 字典'],
  [/\b__name__\s*==/, '__name__ 在 addon 的 exec 环境下不存在，入口必须无条件调用'],
  [/(?<![\w.])delattr\s*\(/, 'delattr() 禁止'],
  [/(?<![\w.])getattr\s*\([^)]*,\s*[^'"]/, 'getattr() 的动态属性名可能被拒'],
  [/(?<![\w.])globals\s*\(/, 'globals() 禁止'],
  [/(?<![\w.])locals\s*\(/, 'locals() 禁止'],
  [/\bimport\s+os\b/, 'import os 禁止'],
  [/\bimport\s+sys\b/, 'import sys 禁止'],
  [/\bimport\s+subprocess\b/, 'import subprocess 禁止'],
  [/\bimport\s+socket\b/, 'import socket 禁止'],
  [/\bfrom\s+os\b/, 'from os 禁止'],
  [/\bfrom\s+sys\b/, 'from sys 禁止'],
  [/\bbpy\.app\.timers\b/, 'timers 禁止'],
  [/\bbpy\.app\.handlers\b/, 'handlers 禁止'],
  [/\bbpy\.utils\.register_class\b/, '类注册禁止'],
  [/\bbpy\.ops\.wm\.open_mainfile\b/, '加载外部 .blend 禁止'],
  [/\bbpy\.data\.texts\.load\b/, '加载外部文本数据块禁止（属于绕过安全模式）']
];

/** 允许的 import（其余一律报错，逼我们用清单核对） */
const ALLOWED_IMPORTS = ['bpy', 'bmesh', 'mathutils', 'math', 'json', 're', 'itertools', 'collections', 'functools'];

const files = process.argv.slice(2);
if (!files.length) {
  console.error('用法：node tools/blender/check_blender_script.js <script.py> [...]');
  process.exit(2);
}

let fail = 0;
for (const rel of files) {
  const p = path.resolve(rel);
  const src = fs.readFileSync(p, 'utf8');
  const problems = [];

  // 0. 非 Blender 投喂脚本（本地工装）显式跳过。
  //    不这么做的话，影子校验器自己会被判「class/open/exec 全禁」——
  //    一个永远报红的检查器比没有检查器更糟（会训练人忽略它）。
  if (/^\s*#\s*not-a-blender-payload\b/m.test(src)) {
    console.log('\n' + path.basename(p) + '\n  ⊘ 跳过：声明为本地工装（非 Blender 投喂脚本）');
    continue;
  }

  // 1. 禁用构造
  src.split(/\r?\n/).forEach((line, i) => {
    const code = line.replace(/#.*$/, '');
    for (const [re, why] of BANNED) {
      if (re.test(code)) problems.push('第 ' + (i + 1) + ' 行：' + why + '  → ' + line.trim().slice(0, 90));
    }
  });

  // 2. import 白名单（字符类里不能用 \s，否则会吞掉换行把下一行也当模块名）
  for (const m of src.matchAll(/^[ \t]*(?:import[ \t]+([A-Za-z0-9_., \t]+)|from[ \t]+([A-Za-z0-9_.]+)[ \t]+import)/gm)) {
    const mods = (m[1] || m[2] || '').split(',').map((s) => s.trim().split(/[ \t]+as[ \t]+/)[0].split('.')[0]);
    for (const mod of mods) {
      if (mod && ALLOWED_IMPORTS.indexOf(mod) < 0) problems.push('未在白名单内的 import：' + mod);
    }
  }

  // 3. 自递归：函数体内出现自己的名字 → 几乎必然是复制粘贴失误。
  //    这类错在 Blender 里的表现是「maximum recursion depth exceeded」，
  //    只在运行时暴露，白烧一轮 40 KB 的往返（本会话为此付过一次学费）。
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*def\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i]);
    if (!m) continue;
    const name = m[1];
    const indent = lines[i].match(/^\s*/)[0].length;
    for (let k = i + 1; k < lines.length; k++) {
      const lk = lines[k];
      // 函数体边界 = 缩进回落到 def 同一级（首版写成「匹配 def/= 才 break」，
      // 结果文件末尾的入口调用 main() 被算进了 main 的函数体 → 假阳性。
      if (lk.trim() && lk.match(/^\s*/)[0].length <= indent) break;
      if (lk.indexOf('noqa: recurse') >= 0) break;
      if (new RegExp('(?<![\\w.])' + name + '\\s*\\(').test(lk.replace(/#.*$/, ''))) {
        problems.push('第 ' + (k + 1) + ' 行：函数 ' + name + ' 直接调用了自己（自递归）→ ' + lk.trim().slice(0, 80));
        break;
      }
    }
  }

  // 4. 语法（交给本地 python 解析；python 不在则跳过并提示）
  const py = process.env.PY_BIN ||
    'C:/Users/Administrator/.workbuddy/binaries/python/versions/3.13.12/python.exe';
  try {
    const out = execFileSync(py, ['-c',
      'import ast,sys;s=open(sys.argv[1],encoding="utf-8").read();ast.parse(s);' +
      'print("OK lines=%d chars=%d"%(s.count(chr(10))+1,len(s)))', p],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    problems.push('__SYNTAX_OK__ ' + out.trim());
  } catch (e) {
    problems.push('语法检查失败：' + String(e.stderr || e.message).trim().split('\n').slice(-3).join(' | '));
  }

  const syntaxOk = problems.find((x) => x.startsWith('__SYNTAX_OK__'));
  const syntaxErr = problems.find((x) => x.startsWith('语法检查失败'));
  const banned = problems.filter((x) => !x.startsWith('__SYNTAX_OK__') && !x.startsWith('语法检查失败'));

  console.log('\n' + path.basename(p));
  console.log('  ' + (syntaxOk ? '语法 ' + syntaxOk.replace('__SYNTAX_OK__ ', '') : '语法 未检查'));
  if (syntaxErr) console.log('  ✕ ' + syntaxErr);
  if (banned.length) banned.forEach((x) => console.log('  ✕ ' + x));
  if (syntaxErr || banned.length) fail++;
  else console.log('  ✓ 可投喂（无禁词、语法通过）');
}

console.log('\n' + '─'.repeat(58));
console.log(fail ? '✕ ' + fail + ' 个脚本不可投喂' : '✓ 全部可投喂');
process.exit(fail ? 1 : 0);
