#!/usr/bin/env node
/**
 * make_payload.js · 生成「自包含」的 Blender 投喂脚本
 *
 *   node tools/blender/make_payload.js
 *
 * Blender MCP 的安全模式是静态分析器：禁 os/open/exec/class/lambda，变量不跨调用留存，
 * 所以每次投喂必须是一份完整脚本。这里把 models.js 的规格 + palette.json
 * 内联进 Python 模板，产出：
 *   tools/blender/out/payload_all.py      —— 建全部四组模型，按组选中导出 4 个 GLB
 *   tools/blender/out/payload_<group>.py  —— 只建某一组（改了一个模型时不必重投全部）
 *   tools/blender/out/qa_all.py           —— 按组摆开并渲染两个机位（渲染 QA）
 * 磁盘上的 out/*.py 就是投喂内容本身（唯一事实来源仍是 models.js）。
 * 模型按「每个算子一行」输出，避免超长行在读取时被截断。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { PALETTE, GROUPS } = require('./models.js');

const HERE = __dirname;
const OUT = path.join(HERE, 'out');
const ASSETS = path.resolve(HERE, '..', '..', 'assets', 'models');
const SHOTS = path.resolve(HERE, '..', 'shots');
const posix = (p) => p.replace(/\\/g, '/');

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(ASSETS, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

const BUILDER = `import bpy, bmesh, math, json
from mathutils import Vector

PALETTE = __PALETTE__
GROUPS = {}
__GROUPS__
ASSET_DIR = __ASSET_DIR__
BLEND_NAME = __BLEND_NAME__


def srgb_to_lin(c):
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def hex_lin(h):
    if h[0] == '#':
        h = h[1:]
    r = int(h[0:2], 16) / 255.0
    g = int(h[2:4], 16) / 255.0
    b = int(h[4:6], 16) / 255.0
    return (srgb_to_lin(r), srgb_to_lin(g), srgb_to_lin(b))


LIN = {}
for _name in PALETTE:
    LIN[_name] = hex_lin(PALETTE[_name])

# 六个面：方向 + 逆时针（从外侧看）四角偏移，与 tools/blender/models.js 的 FACES 逐字一致
FACES = [
    ((1, 0, 0), ((1, 0, 0), (1, 1, 0), (1, 1, 1), (1, 0, 1))),
    ((-1, 0, 0), ((0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0))),
    ((0, 1, 0), ((0, 1, 0), (0, 1, 1), (1, 1, 1), (1, 1, 0))),
    ((0, -1, 0), ((0, 0, 0), (1, 0, 0), (1, 0, 1), (0, 0, 1))),
    ((0, 0, 1), ((0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1))),
    ((0, 0, -1), ((0, 0, 0), (0, 1, 0), (1, 1, 0), (1, 0, 0)))
]


def build_grid(ops):
    g = {}
    for op in ops:
        kind = op[0]
        if kind == 'b' or kind == 'd':
            x0 = min(op[1], op[4])
            x1 = max(op[1], op[4])
            y0 = min(op[2], op[5])
            y1 = max(op[2], op[5])
            z0 = min(op[3], op[6])
            z1 = max(op[3], op[6])
            for x in range(x0, x1 + 1):
                for y in range(y0, y1 + 1):
                    for z in range(z0, z1 + 1):
                        if kind == 'b':
                            g[(x, y, z)] = op[7]
                        elif (x, y, z) in g:
                            del g[(x, y, z)]
        else:
            g[(op[1], op[2], op[3])] = op[4]
    return g


def to_blender(x, y, z):
    # 作者空间（= glTF/three：y 向上、z 朝前）→ Blender（Z 向上）；导出 +Y-up 时正好还原
    return (x, -z, y)


def make_material():
    mat = bpy.data.materials.new('VoxelMat')
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
    if bsdf is None:
        bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    attr = nt.nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    nt.links.new(attr.outputs['Color'], bsdf.inputs['Base Color'])
    return mat


def wipe_scene():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for me in list(bpy.data.meshes):
        bpy.data.meshes.remove(me)
    for ma in list(bpy.data.materials):
        bpy.data.materials.remove(ma)
    for ca in list(bpy.data.cameras):
        bpy.data.cameras.remove(ca)
    for li in list(bpy.data.lights):
        bpy.data.lights.remove(li)


def build_object(model, mat):
    g = build_grid(model['ops'])
    s = model['voxel']
    bm = bmesh.new()
    vcache = {}
    col_layer = bm.loops.layers.float_color.new('Col')
    faces = 0
    for key in g:
        i, j, k = key
        color = LIN[g[key]]
        for d, corners in FACES:
            if (i + d[0], j + d[1], k + d[2]) in g:
                continue
            vs = []
            for c in corners:
                ck = (i + c[0], j + c[1], k + c[2])
                v = vcache.get(ck)
                if v is None:
                    v = bm.verts.new(to_blender(ck[0] * s, ck[1] * s, ck[2] * s))
                    vcache[ck] = v
                vs.append(v)
            f = bm.faces.new(vs)
            f.material_index = 0
            for loop in f.loops:
                loop[col_layer] = (color[0], color[1], color[2], 1.0)
            faces += 1
    me = bpy.data.meshes.new(model['name'])
    bm.to_mesh(me)
    bm.free()
    # 必须把颜色属性标记为 active / render，导出器才会写 COLOR_0（实测：否则 GLB 里没有顶点色）
    me.color_attributes.active_color_index = 0
    me.color_attributes.render_color_index = 0
    me.materials.append(mat)
    ob = bpy.data.objects.new(model['name'], me)
    ob.location = to_blender(model['pos'][0], model['pos'][1], model['pos'][2])
    bpy.context.scene.collection.objects.link(ob)
    return faces, len(g)


def export_glb(target, names):
    for ob in bpy.context.scene.objects:
        ob.select_set(ob.name in names)
    bpy.ops.export_scene.gltf(
        filepath=target, export_format='GLB', use_selection=True,
        export_yup=True, export_apply=False,
        export_vertex_color='ACTIVE', export_all_vertex_colors=False,
        export_active_vertex_color_when_no_material=True,
        export_normals=True, export_texcoords=False,
        export_materials='EXPORT', export_animations=False,
        export_cameras=False, export_lights=False, export_extras=False)


def run():
    wipe_scene()
    mat = make_material()
    manifest = {}
    for group in GROUPS:
        rows = []
        for model in GROUPS[group]:
            faces, voxels = build_object(model, mat)
            rows.append({'name': model['name'], 'voxel': model['voxel'],
                         'pos': model['pos'], 'voxels': voxels, 'faces': faces})
        manifest[group] = rows
    bpy.context.view_layer.update()
    for group in GROUPS:
        names = [m['name'] for m in GROUPS[group]]
        target = ASSET_DIR + '/' + group + '.glb'
        export_glb(target, names)
        print('EXPORTED ' + target)
    bpy.ops.wm.save_as_mainfile(filepath=ASSET_DIR + '/' + BLEND_NAME, copy=True)
    print('MANIFEST ' + json.dumps(manifest))


run()
`;

const QA = `import bpy, math
from mathutils import Vector

GROUP_NAMES = __GROUP_NAMES__
SHOT_DIR = __SHOT_DIR__


def local_bounds(ob):
    bb = [Vector(c) for c in ob.bound_box]
    mn = Vector((min(v.x for v in bb), min(v.y for v in bb), min(v.z for v in bb)))
    mx = Vector((max(v.x for v in bb), max(v.y for v in bb), max(v.z for v in bb)))
    return mn, mx


def world_bounds(objs):
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for ob in objs:
        for corner in ob.bound_box:
            w = ob.matrix_world @ Vector(corner)
            mn = Vector((min(mn.x, w.x), min(mn.y, w.y), min(mn.z, w.z)))
            mx = Vector((max(mx.x, w.x), max(mx.y, w.y), max(mx.z, w.z)))
    return mn, mx


def by_name(ob):
    return ob.name


def layout(objs):
    objs.sort(key=by_name)
    cursor = 0.0
    for ob in objs:
        mn, mx = local_bounds(ob)
        ob.location = Vector((cursor - mn.x, -(mn.y + mx.y) / 2.0, -mn.z))
        cursor += (mx.x - mn.x) + 6.0
    bpy.context.view_layer.update()


def render_view(objs, target, direction, tag):
    mn, mx = world_bounds(objs)
    center = (mn + mx) / 2.0
    size = max(mx.x - mn.x, mx.y - mn.y, mx.z - mn.z)
    cam_data = bpy.data.cameras.new('qa_' + tag)
    cam_data.type = 'ORTHO'
    cam_data.ortho_scale = size * 1.12
    cam_data.clip_end = 10000.0
    cam = bpy.data.objects.new('qa_' + tag, cam_data)
    bpy.context.scene.collection.objects.link(cam)
    cam.location = center + direction.normalized() * (size * 3.0)
    cam.rotation_euler = (center - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene = bpy.context.scene
    scene.camera = cam
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.light = 'FLAT'
    scene.display.shading.color_type = 'VERTEX'
    scene.display.shading.show_cavity = True
    scene.display.shading.background_type = 'WORLD'
    if scene.world is None:
        scene.world = bpy.data.worlds.new('QAWorld')
    scene.world.color = (0.86, 0.90, 0.95)
    scene.render.resolution_x = 1800
    scene.render.resolution_y = 820
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.filepath = target
    bpy.ops.render.render(write_still=True)
    print('RENDERED ' + target)


def run():
    for group in GROUP_NAMES:
        names = GROUP_NAMES[group]
        objs = [ob for ob in bpy.data.objects if ob.type == 'MESH' and ob.name in names]
        for ob in bpy.data.objects:
            if ob.type == 'MESH':
                ob.hide_render = (ob.name not in names)
        layout(objs)
        render_view(objs, SHOT_DIR + '/blender_' + group + '_front.png', Vector((0.55, -1.0, 0.5)), 'front')
        render_view(objs, SHOT_DIR + '/blender_' + group + '_back.png', Vector((-0.6, 1.0, 0.65)), 'back')


run()
`;

function fill(tpl, map) {
  return tpl.replace(/__[A-Z_]+__/g, (k) => {
    if (!(k in map)) throw new Error('模板占位符未提供：' + k);
    return map[k];
  });
}

/** 一个模型 → Python 字面量；每个算子单独一行 */
function modelPy(m) {
  const head = '{"name":' + JSON.stringify(m.name) + ',"voxel":' + m.voxel +
    ',"pos":' + JSON.stringify(m.pos) + ',"ops":[';
  return head + '\n' + m.ops.map((o) => JSON.stringify(o)).join(',\n') + '\n]}';
}

function groupsPy(groups) {
  return Object.keys(groups).map((g) =>
    'GROUPS["' + g + '"] = [\n' + groups[g].map(modelPy).join(',\n') + '\n]').join('\n');
}

function writePayload(file, groups, blendName) {
  const text = fill(BUILDER, {
    __PALETTE__: JSON.stringify(PALETTE),
    __GROUPS__: groupsPy(groups),
    __ASSET_DIR__: JSON.stringify(posix(ASSETS)),
    __BLEND_NAME__: JSON.stringify(blendName)
  });
  fs.writeFileSync(path.join(OUT, file), text, 'utf8');
  const n = Object.keys(groups).reduce((s, g) => s + groups[g].length, 0);
  console.log('生成 ' + file + '（' + n + ' 个模型，' + text.length + ' 字节）');
}

writePayload('payload_all.py', GROUPS, 'voxel_flight.blend');
for (const g of Object.keys(GROUPS)) {
  writePayload('payload_' + g + '.py', { [g]: GROUPS[g] }, g + '.blend');
}

const groupNames = {};
for (const g of Object.keys(GROUPS)) groupNames[g] = GROUPS[g].map((m) => m.name);
const qa = fill(QA, {
  __GROUP_NAMES__: JSON.stringify(groupNames),
  __SHOT_DIR__: JSON.stringify(posix(SHOTS))
});
fs.writeFileSync(path.join(OUT, 'qa_all.py'), qa, 'utf8');
console.log('生成 qa_all.py（' + qa.length + ' 字节）');
