import bpy, bmesh, math, json
from mathutils import Vector

PALETTE = {"red":"#d93a34","red_dark":"#a82a26","white":"#f2f2f2","cream":"#ece4d2","plaster":"#e6dcc6","dark":"#2b2f36","black":"#1c1e22","gray":"#9aa3ad","gray_dark":"#6c747e","metal":"#8f98a3","metal_light":"#c3cad2","glass":"#7fd4ff","glass_dark":"#3d7ea6","yellow":"#f5c542","orange":"#f08a2c","gold":"#f0b429","asphalt":"#3b3f46","asphalt_light":"#4a4f57","line_white":"#f4f4f4","line_yellow":"#f2c230","brick":"#b5533c","roof_red":"#a83b32","roof_blue":"#3d6fb5","roof_green":"#3f7d4f","wood":"#8a5a34","wood_dark":"#5e3d22","wood_light":"#b98a56","door":"#4a3423","leaf":"#3f8f3f","leaf_dark":"#2f6b34","leaf_light":"#6fbf4f","leaf_yellow":"#9fbf3f","trunk":"#6b4a2b","trunk_white":"#e8e4da","sand":"#e3c078","sand_dark":"#cfa45c","sandstone":"#d9b36a","stone":"#9a9a94","stone_dark":"#6f6f6a","snow":"#f4f8fb","cactus":"#4e9a4a","cactus_dark":"#3a7a3a","cloud":"#ffffff","cloud_shade":"#dfe8f2","lamp":"#ffe08a","red_light":"#e03b3b","green_light":"#3bd16a","sail":"#f6f1e4","hull":"#2f5d8a"}
GROUPS = {}
GROUPS["nature"] = [
{"name":"pine","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,1,0,"trunk"],
["b",-3,2,-3,2,2,2,"leaf_dark"],
["b",-2,3,-2,1,3,1,"leaf_dark"],
["b",-2,4,-2,1,4,1,"leaf"],
["b",-1,5,-1,0,6,0,"leaf"],
["b",-1,7,-1,0,7,0,"leaf_light"]
]},
{"name":"oak","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,3,0,"trunk"],
["b",-3,4,-3,2,6,2,"leaf"],
["b",-4,5,-2,3,5,1,"leaf"],
["b",-2,5,-4,1,5,3,"leaf"],
["b",-2,7,-2,1,8,1,"leaf_light"]
]},
{"name":"birch","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,4,0,"trunk_white"],
["b",-1,2,-1,0,2,0,"dark"],
["b",-2,5,-2,1,7,1,"leaf_yellow"],
["b",-1,8,-1,0,8,0,"leaf_yellow"]
]},
{"name":"palm","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,6,0,"trunk"],
["b",-4,7,-1,3,7,0,"leaf"],
["b",-1,7,-4,0,7,3,"leaf"],
["b",-5,6,-1,-5,6,0,"leaf_dark"],
["b",4,6,-1,4,6,0,"leaf_dark"],
["b",-1,6,-5,0,6,-5,"leaf_dark"],
["b",-1,6,4,0,6,4,"leaf_dark"],
["b",-1,6,-1,0,6,0,"wood_dark"],
["b",-1,8,-1,0,8,0,"leaf_light"]
]},
{"name":"snowpine","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,1,0,"trunk"],
["b",-3,2,-3,2,2,2,"leaf_dark"],
["b",-2,3,-2,1,3,1,"snow"],
["b",-2,4,-2,1,4,1,"snow"],
["b",-1,5,-1,0,6,0,"snow"],
["b",-1,7,-1,0,7,0,"snow"]
]},
{"name":"deadtree","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,4,0,"wood_dark"],
["b",1,3,-1,1,4,0,"wood_dark"],
["b",-2,4,-1,-2,5,0,"wood_dark"]
]},
{"name":"rock_a","voxel":2,"pos":[0,0,0],"ops":[
["b",-2,0,-2,1,1,1,"stone"],
["b",-1,2,-1,0,2,0,"stone_dark"],
["b",-2,0,2,1,0,3,"stone_dark"],
["b",2,0,-1,2,0,1,"stone"]
]},
{"name":"rock_b","voxel":2,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,1,0,"stone"],
["b",1,0,-1,1,0,0,"stone_dark"],
["b",-1,0,1,0,0,1,"stone_dark"]
]},
{"name":"cactus","voxel":1,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,6,0,"cactus"],
["b",1,2,-1,2,2,0,"cactus"],
["b",2,3,-1,2,5,0,"cactus"],
["b",-3,3,-1,-2,3,0,"cactus"],
["b",-3,4,-1,-3,6,0,"cactus"],
["b",-1,7,-1,0,7,0,"red_light"]
]},
{"name":"bush","voxel":1,"pos":[0,0,0],"ops":[
["b",-2,0,-2,1,1,1,"leaf"],
["b",-1,2,-1,0,2,0,"leaf_light"]
]},
{"name":"cloud_a","voxel":4,"pos":[0,0,0],"ops":[
["b",-5,0,-3,4,0,2,"cloud_shade"],
["b",-4,1,-2,3,1,1,"cloud"],
["b",-2,2,-1,1,2,0,"cloud"]
]},
{"name":"cloud_b","voxel":4,"pos":[0,0,0],"ops":[
["b",-3,0,-2,2,0,1,"cloud_shade"],
["b",-2,1,-1,1,1,0,"cloud"]
]},
{"name":"cloud_c","voxel":4,"pos":[0,0,0],"ops":[
["b",-7,0,-2,6,0,1,"cloud_shade"],
["b",-5,1,-1,3,1,0,"cloud"],
["b",-3,2,-1,0,2,0,"cloud"]
]},
{"name":"target","voxel":1,"pos":[0,0,0],"ops":[
["b",0,6,0,-1,6,-1,"white"],
["b",-3,7,-3,2,7,2,"white"],
["b",-3,8,-3,2,8,2,"red"],
["b",-4,9,-4,3,9,3,"red"],
["b",-4,10,-4,3,10,3,"white"],
["b",-4,11,-4,3,11,3,"white"],
["b",-3,12,-3,2,12,2,"red"],
["b",-3,13,-3,2,13,2,"red"],
["b",0,14,0,-1,14,-1,"white"],
["b",-1,4,-1,0,5,0,"wood_dark"],
["b",-1,0,-1,0,3,0,"wood"]
]}
]
ASSET_DIR = "F:/Workspace/TestProject/apps/voxel-flight/assets/models"
BLEND_NAME = "nature.blend"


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
