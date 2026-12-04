/**
 * models.js · 体素模型规格（单一事实来源）
 *
 * 坐标约定（= 导出后的 glTF / three.js 空间，导出时由 Blender 的 +Y-up 转换得到）：
 *   x：机体左侧为正（模型关于 x=0 对称时一律用偶数宽度）
 *   y：向上，y=0 是模型底面（轮胎触地面 / 建筑地坪）
 *   z：机头 / 建筑正面朝 +z
 *
 * 体素 (i,j,k) 占据 [i,i+1]×[j,j+1]×[k,k+1]（单位：体素），再乘以 voxel（米）。
 *
 * 算子（按顺序执行，后者覆盖前者）：
 *   ['b', x0,y0,z0, x1,y1,z1, 'color']   填充长方体（含端点）
 *   ['s', x,y,z, 'color']               单个体素
 *   ['d', x0,y0,z0, x1,y1,z1]           挖空长方体
 *
 * 三个消费者：
 *   1. tools/blender/make_payload.js → 内联进 Blender 投喂脚本（真正建模）
 *   2. tools/verify_glb.js           → 独立复算「外露面的集合」，与 GLB 二进制逐面对账
 *   3. tools/embed_models.js         → 只需要 GLB 本身
 */
'use strict';

const PALETTE = require('./palette.json');
delete PALETTE._doc;

function B(x0, y0, z0, x1, y1, z1, c) { return ['b', x0, y0, z0, x1, y1, z1, c]; }
function S(x, y, z, c) { return ['s', x, y, z, c]; }
function D(x0, y0, z0, x1, y1, z1) { return ['d', x0, y0, z0, x1, y1, z1]; }
function M(name, voxel, ops, pos) { return { name, voxel, pos: pos || [0, 0, 0], ops }; }

/* ------------------------------------------------------------------ */
/* 飞行器（体素 0.5 m，翼展 12 m，机头朝 +z，原点 = 轮胎触地面）        */
/* ------------------------------------------------------------------ */
const aircraft = [
  M('aircraft_body', 0.5, [
    B(-2, 1, -6, 1, 4, 5, 'white'),        // 机身
    B(-2, 1, 6, 1, 3, 8, 'white'),         // 机头整流罩
    B(-2, 1, 8, 1, 3, 8, 'gray'),          // 发动机前脸
    B(-1, 2, -10, 0, 3, -7, 'white'),      // 尾梁
    B(-2, 2, -6, 1, 2, 5, 'red'),          // 机身红色腰线
    B(-2, 4, 1, 1, 5, 4, 'glass'),         // 座舱风挡
    B(-12, 5, -2, 11, 5, 2, 'white'),      // 上单翼
    B(-12, 5, -2, -12, 5, 2, 'red'),       // 左翼尖
    B(11, 5, -2, 11, 5, 2, 'red'),         // 右翼尖
    B(-4, 3, -10, 3, 3, -8, 'red'),        // 平尾
    B(-1, 4, -10, 0, 7, -8, 'red'),        // 垂尾
    B(-1, 8, -10, 0, 8, -9, 'red'),        // 垂尾顶
    B(-4, 1, 0, -4, 4, 0, 'gray'),         // 左起落架支柱
    B(3, 1, 0, 3, 4, 0, 'gray'),           // 右起落架支柱
    B(-5, 0, -1, -3, 0, 0, 'black'),       // 左主轮
    B(2, 0, -1, 4, 0, 0, 'black'),         // 右主轮
    B(-1, 0, 6, 0, 0, 7, 'black')          // 前轮
  ]),
  // 螺旋桨：独立节点，绕自身 z 轴旋转；节点平移到桨毂中心
  M('aircraft_prop', 0.5, [
    B(-1, -5, 0, 0, 4, 0, 'dark'),
    B(-1, -5, 0, 0, -5, 0, 'yellow'),
    B(-1, 4, 0, 0, 4, 0, 'yellow'),
    B(-1, -1, 0, 0, 0, 0, 'gray')
  ], [0, 1.5, 4.75])
];

/* ------------------------------------------------------------------ */
/* 机场                                                                */
/* ------------------------------------------------------------------ */

/* 跑道：800 m × 40 m，体素 2 m（400 × 20 个体素），厚 1 层。
 * 坐标：x 沿跑道方向，z 为横向（-z = 北），原点在跑道中心。 */
const runwayOps = [B(-200, 0, -10, 199, 0, 9, 'asphalt')];
// 轻微色差：8 × 5 体素的棋盘格（400/8 = 50、20/5 = 4，整除，不会越界）
for (let ix = 0; ix < 50; ix++) {
  for (let iz = 0; iz < 4; iz++) {
    if ((ix + iz) % 2) {
      const bx = -200 + ix * 8, bz = -10 + iz * 5;
      runwayOps.push(B(bx, 0, bz, bx + 7, 0, bz + 4, 'asphalt_light'));
    }
  }
}
runwayOps.push(B(-200, 0, -10, 199, 0, -10, 'line_white'));   // 两侧边线
runwayOps.push(B(-200, 0, 9, 199, 0, 9, 'line_white'));
for (let x = -180; x < 180; x += 25) runwayOps.push(B(x, 0, -1, x + 14, 0, 0, 'line_white')); // 中线虚线
for (const x0 of [-196, 190]) {                                 // 两端入口斑马线
  for (let z = -8; z <= 7; z += 2) runwayOps.push(B(x0, 0, z, x0 + 5, 0, z, 'line_white'));
}
for (const [x0, x1] of [[-150, -145], [145, 150]]) {            // 接地区标记
  runwayOps.push(B(x0, 0, -6, x1, 0, -5, 'line_white'));
  runwayOps.push(B(x0, 0, 4, x1, 0, 5, 'line_white'));
}

/* 停机坪：240 m × 80 m，体素 2 m（120 × 40 个体素），原点在中心。 */
const apronOps = [B(-60, 0, -20, 59, 0, 19, 'asphalt_light')];
for (let x = -54; x < 54; x += 12) apronOps.push(B(x, 0, -1, x + 7, 0, 0, 'line_yellow'));  // 滑行引导线
for (const cx of [-36, 0, 36]) {                                  // 三个停机位白框
  apronOps.push(B(cx - 12, 0, -16, cx + 11, 0, -16, 'line_white'));
  apronOps.push(B(cx - 12, 0, -8, cx + 11, 0, -8, 'line_white'));
  apronOps.push(B(cx - 12, 0, -16, cx - 12, 0, -8, 'line_white'));
  apronOps.push(B(cx + 11, 0, -16, cx + 11, 0, -8, 'line_white'));
}

const airport = [
  M('runway', 2, runwayOps),
  M('apron', 2, apronOps),
  M('tower', 1, [
    B(-4, 0, -4, 3, 17, 3, 'cream'),
    B(-4, 5, -4, 3, 6, 3, 'glass'),
    B(-4, 11, -4, 3, 12, 3, 'glass'),
    B(-5, 18, -5, 4, 18, 4, 'gray'),
    B(-5, 19, -5, 4, 21, 4, 'glass'),
    B(-5, 19, -5, -5, 21, -5, 'dark'),
    B(4, 19, -5, 4, 21, -5, 'dark'),
    B(-5, 19, 4, -5, 21, 4, 'dark'),
    B(4, 19, 4, 4, 21, 4, 'dark'),
    B(-5, 22, -5, 4, 22, 4, 'dark'),
    B(-1, 23, -1, 0, 26, 0, 'metal'),
    B(-1, 27, -1, 0, 27, 0, 'red_light'),
    B(-1, 0, 3, 0, 2, 3, 'door')
  ]),
  M('hangar', 1, [
    B(-10, 0, -8, 9, 6, 7, 'metal_light'),
    B(-10, 7, -8, 9, 7, 7, 'roof_blue'),
    B(-8, 8, -8, 7, 8, 7, 'roof_blue'),
    B(-6, 9, -8, 5, 9, 7, 'roof_blue'),
    B(-4, 10, -8, 3, 10, 7, 'roof_blue'),
    B(-2, 11, -8, 1, 11, 7, 'roof_blue'),
    B(-7, 0, 7, 6, 5, 7, 'dark'),
    B(-7, 6, 7, 6, 6, 7, 'line_yellow'),
    B(-10, 3, -8, -10, 4, 7, 'glass'),
    B(9, 3, -8, 9, 4, 7, 'glass')
  ]),
  M('terminal', 1, [
    B(-12, 0, -5, 11, 7, 4, 'plaster'),
    B(-11, 1, 4, 10, 5, 4, 'glass'),
    B(-1, 0, 4, 0, 2, 4, 'door'),
    B(-5, 6, 4, 4, 7, 4, 'yellow'),
    B(-13, 8, -6, 12, 8, 5, 'roof_red'),
    B(-8, 9, -3, -5, 10, 0, 'metal'),
    B(4, 9, -3, 7, 10, 0, 'metal'),
    B(-12, 3, -5, -12, 5, 3, 'glass'),
    B(11, 3, -5, 11, 5, 3, 'glass')
  ]),
  M('windsock', 1, [
    B(-1, 0, -1, 0, 7, 0, 'white'),
    B(1, 6, -1, 4, 7, 0, 'orange'),
    B(2, 6, -1, 3, 7, 0, 'white'),
    B(5, 6, -1, 6, 6, 0, 'orange')
  ]),
  M('radar', 1, [
    B(-2, 0, -2, 1, 3, 1, 'gray'),
    B(-1, 4, -1, 0, 10, 0, 'metal'),
    B(-3, 11, -2, 2, 14, -1, 'white'),
    B(-1, 11, -1, 0, 13, 0, 'metal'),
    B(-3, 11, -2, 2, 11, -1, 'metal_light')
  ]),
  M('fueltank', 1, [
    B(-4, 0, -3, 3, 7, 2, 'white'),
    B(-4, 3, -3, 3, 4, 2, 'red'),
    D(-4, 0, -3, -4, 7, -3),
    D(3, 0, -3, 3, 7, -3),
    D(-4, 0, 2, -4, 7, 2),
    D(3, 0, 2, 3, 7, 2),
    B(-3, 8, -2, 2, 8, 1, 'metal_light')
  ]),
  M('runway_light', 0.5, [
    B(-1, 0, -1, 0, 0, 0, 'dark'),
    B(-1, 1, -1, 0, 1, 0, 'lamp')
  ])
];

/* ------------------------------------------------------------------ */
/* 城镇与地标                                                          */
/* ------------------------------------------------------------------ */
const shopOps = [
  B(-5, 0, -4, 4, 5, 3, 'brick'),
  B(-4, 1, 3, 3, 3, 3, 'glass'),
  B(-1, 0, 3, 0, 2, 3, 'door'),
  B(-6, 6, -5, 5, 6, 4, 'gray'),
  B(-3, 7, -2, -1, 8, 0, 'metal')
];
for (let x = -6; x <= 5; x++) shopOps.push(B(x, 4, 4, x, 4, 5, (x & 1) ? 'red' : 'white'));

const pyramidOps = [];
for (let k = 0; k < 14; k++) {
  pyramidOps.push(B(-(14 - k), k, -(14 - k), 13 - k, k, 13 - k, (k % 4 === 3) ? 'sand_dark' : 'sandstone'));
}
pyramidOps.push(B(-2, 0, 13, 1, 3, 13, 'dark'));

const radioOps = [];
for (let band = 0; band < 5; band++) {
  const y0 = band * 8, y1 = y0 + 7, c = (band % 2) ? 'white' : 'red';
  radioOps.push(B(-2, y0, -2, -2, y1, -2, c));
  radioOps.push(B(1, y0, -2, 1, y1, -2, c));
  radioOps.push(B(-2, y0, 1, -2, y1, 1, c));
  radioOps.push(B(1, y0, 1, 1, y1, 1, c));
  radioOps.push(B(-2, y1, -2, 1, y1, -2, 'metal'));
  radioOps.push(B(-2, y1, 1, 1, y1, 1, 'metal'));
  radioOps.push(B(-2, y1, -2, -2, y1, 1, 'metal'));
  radioOps.push(B(1, y1, -2, 1, y1, 1, 'metal'));
}
radioOps.push(B(-1, 40, -1, 0, 43, 0, 'metal'));
radioOps.push(B(-1, 44, -1, 0, 44, 0, 'red_light'));

const sailOps = [];
for (let k = 0; k < 8; k++) sailOps.push(B(0, 4 + k, 0, 0, 4 + k, 4 - k, 'sail'));

const tentOps = [];
for (let k = 0; k < 4; k++) tentOps.push(B(-(3 - k), k, -(3 - k), 2 - k, k, 2 - k, 'cream'));
tentOps.push(B(-1, 0, 2, 0, 1, 2, 'dark'));

const buildings = [
  M('house_a', 1, [
    B(-4, 0, -4, 3, 4, 3, 'plaster'),
    B(-1, 0, 3, 0, 2, 3, 'door'),
    B(-3, 2, 3, -2, 3, 3, 'glass'),
    B(1, 2, 3, 2, 3, 3, 'glass'),
    B(-4, 2, -1, -4, 3, 0, 'glass'),
    B(3, 2, -1, 3, 3, 0, 'glass'),
    B(-5, 5, -5, 4, 5, 4, 'roof_red'),
    B(-5, 6, -3, 4, 6, 2, 'roof_red'),
    B(-5, 7, -1, 4, 7, 0, 'roof_red'),
    B(2, 6, -2, 3, 9, -1, 'brick')
  ]),
  M('house_b', 1, [
    B(-5, 0, -3, 4, 8, 2, 'cream'),
    B(-5, 4, -3, 4, 4, 2, 'white'),
    B(-1, 0, 2, 0, 2, 2, 'door'),
    B(-4, 2, 2, -3, 3, 2, 'glass'),
    B(2, 2, 2, 3, 3, 2, 'glass'),
    B(-4, 6, 2, -3, 7, 2, 'glass'),
    B(-1, 6, 2, 0, 7, 2, 'glass'),
    B(2, 6, 2, 3, 7, 2, 'glass'),
    B(-6, 9, -4, 5, 9, 3, 'roof_blue'),
    B(-5, 10, -2, 4, 10, 1, 'roof_blue')
  ]),
  M('house_c', 1, [
    B(-3, 0, -3, 2, 3, 2, 'wood'),
    B(-1, 0, 2, 0, 2, 2, 'door'),
    B(-3, 1, 2, -2, 2, 2, 'glass'),
    B(1, 1, 2, 2, 2, 2, 'glass'),
    B(-4, 4, -4, 3, 4, 3, 'sand_dark'),
    B(-4, 5, -2, 3, 5, 1, 'sand_dark'),
    B(-3, 6, -1, 2, 6, 0, 'sand_dark')
  ]),
  M('shop', 1, shopOps),
  M('barn', 1, [
    B(-6, 0, -7, 5, 6, 6, 'red'),
    B(-2, 0, 6, 1, 4, 6, 'door'),
    B(-3, 0, 6, -3, 5, 6, 'white'),
    B(2, 0, 6, 2, 5, 6, 'white'),
    B(-3, 5, 6, 2, 5, 6, 'white'),
    B(-7, 7, -8, 6, 7, 7, 'dark'),
    B(-5, 8, -8, 4, 8, 7, 'dark'),
    B(-3, 9, -8, 2, 9, 7, 'dark'),
    B(-1, 10, -8, 0, 10, 7, 'dark')
  ]),
  M('windmill', 1, [
    B(-3, 0, -3, 2, 3, 2, 'plaster'),
    B(-2, 4, -2, 1, 9, 1, 'plaster'),
    B(-1, 10, -1, 0, 13, 0, 'plaster'),
    B(-2, 14, -2, 1, 15, 1, 'roof_red'),
    B(-1, 16, -1, 0, 16, 0, 'roof_red'),
    B(-1, 0, 2, 0, 2, 2, 'door'),
    B(-1, 5, 2, 0, 19, 2, 'wood'),
    B(-8, 12, 2, 7, 13, 2, 'wood'),
    B(-1, 14, 2, 0, 19, 2, 'sail'),
    B(-8, 12, 2, -3, 13, 2, 'sail'),
    B(3, 12, 2, 7, 13, 2, 'sail'),
    B(-1, 12, 2, 0, 13, 2, 'wood_dark')
  ]),
  M('church', 1, [
    B(-4, 0, -9, 3, 7, 4, 'plaster'),
    B(-5, 8, -10, 4, 8, 5, 'roof_blue'),
    B(-3, 9, -10, 2, 9, 5, 'roof_blue'),
    B(-1, 10, -10, 0, 10, 5, 'roof_blue'),
    B(-4, 3, -6, -4, 5, -4, 'glass'),
    B(3, 3, -6, 3, 5, -4, 'glass'),
    B(-4, 3, 0, -4, 5, 2, 'glass'),
    B(3, 3, 0, 3, 5, 2, 'glass'),
    B(-2, 0, 5, 1, 15, 8, 'plaster'),
    B(-2, 9, 8, 1, 10, 8, 'glass'),
    B(-1, 0, 8, 0, 2, 8, 'door'),
    B(-2, 16, 5, 1, 16, 8, 'roof_blue'),
    B(-1, 17, 6, 0, 18, 7, 'roof_blue'),
    B(-1, 19, 6, 0, 20, 7, 'gold')
  ]),
  M('watertower', 1, [
    B(-3, 0, -3, -3, 9, -3, 'metal'),
    B(2, 0, -3, 2, 9, -3, 'metal'),
    B(-3, 0, 2, -3, 9, 2, 'metal'),
    B(2, 0, 2, 2, 9, 2, 'metal'),
    B(-3, 4, -3, 2, 4, -3, 'metal'),
    B(-3, 4, 2, 2, 4, 2, 'metal'),
    B(-3, 4, -3, -3, 4, 2, 'metal'),
    B(2, 4, -3, 2, 4, 2, 'metal'),
    B(-4, 10, -4, 3, 15, 3, 'metal_light'),
    B(-3, 16, -3, 2, 16, 2, 'roof_red'),
    B(-1, 17, -1, 0, 17, 0, 'roof_red')
  ]),
  M('pyramid', 2, pyramidOps),
  M('cabin', 1, [
    B(-4, 0, -3, 3, 3, 2, 'wood_dark'),
    B(-1, 0, 2, 0, 2, 2, 'door'),
    B(-4, 1, 2, -3, 2, 2, 'glass'),
    B(2, 1, 2, 3, 2, 2, 'glass'),
    B(-5, 4, -4, 4, 4, 3, 'roof_green'),
    B(-5, 5, -2, 4, 5, 1, 'roof_green'),
    B(-4, 6, -1, 3, 6, 0, 'roof_green'),
    B(3, 4, -2, 3, 8, -1, 'stone')
  ]),
  M('radiotower', 1, radioOps),
  M('dock', 1, [
    B(-2, 0, -12, 1, 0, 11, 'wood'),
    B(-2, -3, -12, -2, 0, -12, 'wood_dark'),
    B(1, -3, -12, 1, 0, -12, 'wood_dark'),
    B(-2, -3, 11, -2, 0, 11, 'wood_dark'),
    B(1, -3, 11, 1, 0, 11, 'wood_dark'),
    B(-2, -3, 0, -2, 0, 0, 'wood_dark'),
    B(1, -3, 0, 1, 0, 0, 'wood_dark'),
    B(1, 1, 11, 1, 4, 11, 'wood_dark'),
    B(1, 5, 11, 1, 5, 11, 'lamp')
  ]),
  M('boat', 1, [
    B(-2, 0, -6, 1, 1, 4, 'hull'),
    B(-2, 0, 5, 1, 1, 6, 'hull'),
    B(-1, 0, 7, 0, 1, 7, 'hull'),
    B(-1, 2, -5, 0, 2, 3, 'wood_light'),
    B(-1, 3, 1, 0, 3, 3, 'wood_dark'),
    B(-1, 3, 0, 0, 12, 0, 'wood')
  ].concat(sailOps)),
  M('tent', 1, tentOps),
  M('silo', 1, [
    B(-2, 0, -2, 1, 11, 1, 'metal_light'),
    B(-2, 4, -2, 1, 5, 1, 'red'),
    D(-2, 0, -2, -2, 11, -2),
    D(1, 0, -2, 1, 11, -2),
    D(-2, 0, 1, -2, 11, 1),
    D(1, 0, 1, 1, 11, 1),
    B(-1, 12, -1, 0, 12, 0, 'metal')
  ])
];

/* ------------------------------------------------------------------ */
/* 自然物（树 / 石 / 云）                                              */
/* ------------------------------------------------------------------ */
/* 空中靶标：红白条纹气球 + 吊篮（体素 1 m，直径 8 m、总高 15 m） */
const targetOps = [];
for (let y = 6; y <= 14; y++) {
  const r = Math.round(Math.sqrt(Math.max(0, 16 - (y - 10) * (y - 10))));
  targetOps.push(B(-r, y, -r, r - 1, y, r - 1, (y % 4 < 2) ? 'red' : 'white'));
}
targetOps.push(B(-1, 4, -1, 0, 5, 0, 'wood_dark'));
targetOps.push(B(-1, 0, -1, 0, 3, 0, 'wood'));

const nature = [
  M('pine', 2, [
    B(-1, 0, -1, 0, 1, 0, 'trunk'),
    B(-3, 2, -3, 2, 2, 2, 'leaf_dark'),
    B(-2, 3, -2, 1, 3, 1, 'leaf_dark'),
    B(-2, 4, -2, 1, 4, 1, 'leaf'),
    B(-1, 5, -1, 0, 6, 0, 'leaf'),
    B(-1, 7, -1, 0, 7, 0, 'leaf_light')
  ]),
  M('oak', 2, [
    B(-1, 0, -1, 0, 3, 0, 'trunk'),
    B(-3, 4, -3, 2, 6, 2, 'leaf'),
    B(-4, 5, -2, 3, 5, 1, 'leaf'),
    B(-2, 5, -4, 1, 5, 3, 'leaf'),
    B(-2, 7, -2, 1, 8, 1, 'leaf_light')
  ]),
  M('birch', 2, [
    B(-1, 0, -1, 0, 4, 0, 'trunk_white'),
    B(-1, 2, -1, 0, 2, 0, 'dark'),
    B(-2, 5, -2, 1, 7, 1, 'leaf_yellow'),
    B(-1, 8, -1, 0, 8, 0, 'leaf_yellow')
  ]),
  M('palm', 2, [
    B(-1, 0, -1, 0, 6, 0, 'trunk'),
    B(-4, 7, -1, 3, 7, 0, 'leaf'),
    B(-1, 7, -4, 0, 7, 3, 'leaf'),
    B(-5, 6, -1, -5, 6, 0, 'leaf_dark'),
    B(4, 6, -1, 4, 6, 0, 'leaf_dark'),
    B(-1, 6, -5, 0, 6, -5, 'leaf_dark'),
    B(-1, 6, 4, 0, 6, 4, 'leaf_dark'),
    B(-1, 6, -1, 0, 6, 0, 'wood_dark'),
    B(-1, 8, -1, 0, 8, 0, 'leaf_light')
  ]),
  M('snowpine', 2, [
    B(-1, 0, -1, 0, 1, 0, 'trunk'),
    B(-3, 2, -3, 2, 2, 2, 'leaf_dark'),
    B(-2, 3, -2, 1, 3, 1, 'snow'),
    B(-2, 4, -2, 1, 4, 1, 'snow'),
    B(-1, 5, -1, 0, 6, 0, 'snow'),
    B(-1, 7, -1, 0, 7, 0, 'snow')
  ]),
  M('deadtree', 2, [
    B(-1, 0, -1, 0, 4, 0, 'wood_dark'),
    B(1, 3, -1, 1, 4, 0, 'wood_dark'),
    B(-2, 4, -1, -2, 5, 0, 'wood_dark')
  ]),
  M('rock_a', 2, [
    B(-2, 0, -2, 1, 1, 1, 'stone'),
    B(-1, 2, -1, 0, 2, 0, 'stone_dark'),
    B(-2, 0, 2, 1, 0, 3, 'stone_dark'),
    B(2, 0, -1, 2, 0, 1, 'stone')
  ]),
  M('rock_b', 2, [
    B(-1, 0, -1, 0, 1, 0, 'stone'),
    B(1, 0, -1, 1, 0, 0, 'stone_dark'),
    B(-1, 0, 1, 0, 0, 1, 'stone_dark')
  ]),
  M('cactus', 1, [
    B(-1, 0, -1, 0, 6, 0, 'cactus'),
    B(1, 2, -1, 2, 2, 0, 'cactus'),
    B(2, 3, -1, 2, 5, 0, 'cactus'),
    B(-3, 3, -1, -2, 3, 0, 'cactus'),
    B(-3, 4, -1, -3, 6, 0, 'cactus'),
    B(-1, 7, -1, 0, 7, 0, 'red_light')
  ]),
  M('bush', 1, [
    B(-2, 0, -2, 1, 1, 1, 'leaf'),
    B(-1, 2, -1, 0, 2, 0, 'leaf_light')
  ]),
  M('cloud_a', 4, [
    B(-5, 0, -3, 4, 0, 2, 'cloud_shade'),
    B(-4, 1, -2, 3, 1, 1, 'cloud'),
    B(-2, 2, -1, 1, 2, 0, 'cloud')
  ]),
  M('cloud_b', 4, [
    B(-3, 0, -2, 2, 0, 1, 'cloud_shade'),
    B(-2, 1, -1, 1, 1, 0, 'cloud')
  ]),
  M('cloud_c', 4, [
    B(-7, 0, -2, 6, 0, 1, 'cloud_shade'),
    B(-5, 1, -1, 3, 1, 0, 'cloud'),
    B(-3, 2, -1, 0, 2, 0, 'cloud')
  ]),
  M('target', 1, targetOps)
];

const GROUPS = { aircraft, airport, buildings, nature };

/* ------------------------------------------------------------------ */
/* 规格复算（Node 与 Blender 语义必须逐字一致）                        */
/* ------------------------------------------------------------------ */

/** 执行算子得到体素网格：key = "i,j,k"，value = 调色板颜色名 */
function gridOf(model) {
  const g = new Map();
  for (const op of model.ops) {
    const k = op[0];
    if (k === 'b' || k === 'd') {
      const x0 = Math.min(op[1], op[4]), x1 = Math.max(op[1], op[4]);
      const y0 = Math.min(op[2], op[5]), y1 = Math.max(op[2], op[5]);
      const z0 = Math.min(op[3], op[6]), z1 = Math.max(op[3], op[6]);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const key = x + ',' + y + ',' + z;
            if (k === 'b') g.set(key, op[7]); else g.delete(key);
          }
        }
      }
    } else if (k === 's') {
      g.set(op[1] + ',' + op[2] + ',' + op[3], op[4]);
    } else {
      throw new Error('未知算子：' + k);
    }
  }
  return g;
}

/** 六个面：方向 + 逆时针（从外侧看）四角偏移 */
const FACES = [
  { d: [1, 0, 0], c: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
  { d: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { d: [0, 1, 0], c: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
  { d: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { d: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { d: [0, 0, -1], c: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] }
];

/**
 * 复算外露面集合。
 * 返回 Map：key = "i,j,k|dx,dy,dz"，value = { color, corners:[[x,y,z]×4]（体素单位） }
 */
function facesOf(model) {
  const g = gridOf(model);
  const out = new Map();
  for (const [key, color] of g) {
    const [i, j, k] = key.split(',').map(Number);
    for (const f of FACES) {
      const nk = (i + f.d[0]) + ',' + (j + f.d[1]) + ',' + (k + f.d[2]);
      if (g.has(nk)) continue;
      out.set(key + '|' + f.d.join(','), {
        color,
        corners: f.c.map((c) => [i + c[0], j + c[1], k + c[2]])
      });
    }
  }
  return out;
}

/** 模型在本地空间的包围盒（米） */
function bboxOf(model) {
  const g = gridOf(model);
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const key of g.keys()) {
    const [i, j, k] = key.split(',').map(Number);
    min = [Math.min(min[0], i), Math.min(min[1], j), Math.min(min[2], k)];
    max = [Math.max(max[0], i + 1), Math.max(max[1], j + 1), Math.max(max[2], k + 1)];
  }
  const v = model.voxel;
  return { min: min.map((n) => n * v), max: max.map((n) => n * v) };
}

module.exports = { PALETTE, GROUPS, FACES, gridOf, facesOf, bboxOf };
