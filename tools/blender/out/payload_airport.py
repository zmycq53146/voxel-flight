import bpy, bmesh, math, json
from mathutils import Vector

PALETTE = {"red":"#d93a34","red_dark":"#a82a26","white":"#f2f2f2","cream":"#ece4d2","plaster":"#e6dcc6","dark":"#2b2f36","black":"#1c1e22","gray":"#9aa3ad","gray_dark":"#6c747e","metal":"#8f98a3","metal_light":"#c3cad2","glass":"#7fd4ff","glass_dark":"#3d7ea6","yellow":"#f5c542","orange":"#f08a2c","gold":"#f0b429","asphalt":"#3b3f46","asphalt_light":"#4a4f57","line_white":"#f4f4f4","line_yellow":"#f2c230","brick":"#b5533c","roof_red":"#a83b32","roof_blue":"#3d6fb5","roof_green":"#3f7d4f","wood":"#8a5a34","wood_dark":"#5e3d22","wood_light":"#b98a56","door":"#4a3423","leaf":"#3f8f3f","leaf_dark":"#2f6b34","leaf_light":"#6fbf4f","leaf_yellow":"#9fbf3f","trunk":"#6b4a2b","trunk_white":"#e8e4da","sand":"#e3c078","sand_dark":"#cfa45c","sandstone":"#d9b36a","stone":"#9a9a94","stone_dark":"#6f6f6a","snow":"#f4f8fb","cactus":"#4e9a4a","cactus_dark":"#3a7a3a","cloud":"#ffffff","cloud_shade":"#dfe8f2","lamp":"#ffe08a","red_light":"#e03b3b","green_light":"#3bd16a","sail":"#f6f1e4","hull":"#2f5d8a"}
GROUPS = {}
GROUPS["airport"] = [
{"name":"runway","voxel":2,"pos":[0,0,0],"ops":[
["b",-200,0,-10,199,0,9,"asphalt"],
["b",-200,0,-5,-193,0,-1,"asphalt_light"],
["b",-200,0,5,-193,0,9,"asphalt_light"],
["b",-192,0,-10,-185,0,-6,"asphalt_light"],
["b",-192,0,0,-185,0,4,"asphalt_light"],
["b",-184,0,-5,-177,0,-1,"asphalt_light"],
["b",-184,0,5,-177,0,9,"asphalt_light"],
["b",-176,0,-10,-169,0,-6,"asphalt_light"],
["b",-176,0,0,-169,0,4,"asphalt_light"],
["b",-168,0,-5,-161,0,-1,"asphalt_light"],
["b",-168,0,5,-161,0,9,"asphalt_light"],
["b",-160,0,-10,-153,0,-6,"asphalt_light"],
["b",-160,0,0,-153,0,4,"asphalt_light"],
["b",-152,0,-5,-145,0,-1,"asphalt_light"],
["b",-152,0,5,-145,0,9,"asphalt_light"],
["b",-144,0,-10,-137,0,-6,"asphalt_light"],
["b",-144,0,0,-137,0,4,"asphalt_light"],
["b",-136,0,-5,-129,0,-1,"asphalt_light"],
["b",-136,0,5,-129,0,9,"asphalt_light"],
["b",-128,0,-10,-121,0,-6,"asphalt_light"],
["b",-128,0,0,-121,0,4,"asphalt_light"],
["b",-120,0,-5,-113,0,-1,"asphalt_light"],
["b",-120,0,5,-113,0,9,"asphalt_light"],
["b",-112,0,-10,-105,0,-6,"asphalt_light"],
["b",-112,0,0,-105,0,4,"asphalt_light"],
["b",-104,0,-5,-97,0,-1,"asphalt_light"],
["b",-104,0,5,-97,0,9,"asphalt_light"],
["b",-96,0,-10,-89,0,-6,"asphalt_light"],
["b",-96,0,0,-89,0,4,"asphalt_light"],
["b",-88,0,-5,-81,0,-1,"asphalt_light"],
["b",-88,0,5,-81,0,9,"asphalt_light"],
["b",-80,0,-10,-73,0,-6,"asphalt_light"],
["b",-80,0,0,-73,0,4,"asphalt_light"],
["b",-72,0,-5,-65,0,-1,"asphalt_light"],
["b",-72,0,5,-65,0,9,"asphalt_light"],
["b",-64,0,-10,-57,0,-6,"asphalt_light"],
["b",-64,0,0,-57,0,4,"asphalt_light"],
["b",-56,0,-5,-49,0,-1,"asphalt_light"],
["b",-56,0,5,-49,0,9,"asphalt_light"],
["b",-48,0,-10,-41,0,-6,"asphalt_light"],
["b",-48,0,0,-41,0,4,"asphalt_light"],
["b",-40,0,-5,-33,0,-1,"asphalt_light"],
["b",-40,0,5,-33,0,9,"asphalt_light"],
["b",-32,0,-10,-25,0,-6,"asphalt_light"],
["b",-32,0,0,-25,0,4,"asphalt_light"],
["b",-24,0,-5,-17,0,-1,"asphalt_light"],
["b",-24,0,5,-17,0,9,"asphalt_light"],
["b",-16,0,-10,-9,0,-6,"asphalt_light"],
["b",-16,0,0,-9,0,4,"asphalt_light"],
["b",-8,0,-5,-1,0,-1,"asphalt_light"],
["b",-8,0,5,-1,0,9,"asphalt_light"],
["b",0,0,-10,7,0,-6,"asphalt_light"],
["b",0,0,0,7,0,4,"asphalt_light"],
["b",8,0,-5,15,0,-1,"asphalt_light"],
["b",8,0,5,15,0,9,"asphalt_light"],
["b",16,0,-10,23,0,-6,"asphalt_light"],
["b",16,0,0,23,0,4,"asphalt_light"],
["b",24,0,-5,31,0,-1,"asphalt_light"],
["b",24,0,5,31,0,9,"asphalt_light"],
["b",32,0,-10,39,0,-6,"asphalt_light"],
["b",32,0,0,39,0,4,"asphalt_light"],
["b",40,0,-5,47,0,-1,"asphalt_light"],
["b",40,0,5,47,0,9,"asphalt_light"],
["b",48,0,-10,55,0,-6,"asphalt_light"],
["b",48,0,0,55,0,4,"asphalt_light"],
["b",56,0,-5,63,0,-1,"asphalt_light"],
["b",56,0,5,63,0,9,"asphalt_light"],
["b",64,0,-10,71,0,-6,"asphalt_light"],
["b",64,0,0,71,0,4,"asphalt_light"],
["b",72,0,-5,79,0,-1,"asphalt_light"],
["b",72,0,5,79,0,9,"asphalt_light"],
["b",80,0,-10,87,0,-6,"asphalt_light"],
["b",80,0,0,87,0,4,"asphalt_light"],
["b",88,0,-5,95,0,-1,"asphalt_light"],
["b",88,0,5,95,0,9,"asphalt_light"],
["b",96,0,-10,103,0,-6,"asphalt_light"],
["b",96,0,0,103,0,4,"asphalt_light"],
["b",104,0,-5,111,0,-1,"asphalt_light"],
["b",104,0,5,111,0,9,"asphalt_light"],
["b",112,0,-10,119,0,-6,"asphalt_light"],
["b",112,0,0,119,0,4,"asphalt_light"],
["b",120,0,-5,127,0,-1,"asphalt_light"],
["b",120,0,5,127,0,9,"asphalt_light"],
["b",128,0,-10,135,0,-6,"asphalt_light"],
["b",128,0,0,135,0,4,"asphalt_light"],
["b",136,0,-5,143,0,-1,"asphalt_light"],
["b",136,0,5,143,0,9,"asphalt_light"],
["b",144,0,-10,151,0,-6,"asphalt_light"],
["b",144,0,0,151,0,4,"asphalt_light"],
["b",152,0,-5,159,0,-1,"asphalt_light"],
["b",152,0,5,159,0,9,"asphalt_light"],
["b",160,0,-10,167,0,-6,"asphalt_light"],
["b",160,0,0,167,0,4,"asphalt_light"],
["b",168,0,-5,175,0,-1,"asphalt_light"],
["b",168,0,5,175,0,9,"asphalt_light"],
["b",176,0,-10,183,0,-6,"asphalt_light"],
["b",176,0,0,183,0,4,"asphalt_light"],
["b",184,0,-5,191,0,-1,"asphalt_light"],
["b",184,0,5,191,0,9,"asphalt_light"],
["b",192,0,-10,199,0,-6,"asphalt_light"],
["b",192,0,0,199,0,4,"asphalt_light"],
["b",-200,0,-10,199,0,-10,"line_white"],
["b",-200,0,9,199,0,9,"line_white"],
["b",-180,0,-1,-166,0,0,"line_white"],
["b",-155,0,-1,-141,0,0,"line_white"],
["b",-130,0,-1,-116,0,0,"line_white"],
["b",-105,0,-1,-91,0,0,"line_white"],
["b",-80,0,-1,-66,0,0,"line_white"],
["b",-55,0,-1,-41,0,0,"line_white"],
["b",-30,0,-1,-16,0,0,"line_white"],
["b",-5,0,-1,9,0,0,"line_white"],
["b",20,0,-1,34,0,0,"line_white"],
["b",45,0,-1,59,0,0,"line_white"],
["b",70,0,-1,84,0,0,"line_white"],
["b",95,0,-1,109,0,0,"line_white"],
["b",120,0,-1,134,0,0,"line_white"],
["b",145,0,-1,159,0,0,"line_white"],
["b",170,0,-1,184,0,0,"line_white"],
["b",-196,0,-8,-191,0,-8,"line_white"],
["b",-196,0,-6,-191,0,-6,"line_white"],
["b",-196,0,-4,-191,0,-4,"line_white"],
["b",-196,0,-2,-191,0,-2,"line_white"],
["b",-196,0,0,-191,0,0,"line_white"],
["b",-196,0,2,-191,0,2,"line_white"],
["b",-196,0,4,-191,0,4,"line_white"],
["b",-196,0,6,-191,0,6,"line_white"],
["b",190,0,-8,195,0,-8,"line_white"],
["b",190,0,-6,195,0,-6,"line_white"],
["b",190,0,-4,195,0,-4,"line_white"],
["b",190,0,-2,195,0,-2,"line_white"],
["b",190,0,0,195,0,0,"line_white"],
["b",190,0,2,195,0,2,"line_white"],
["b",190,0,4,195,0,4,"line_white"],
["b",190,0,6,195,0,6,"line_white"],
["b",-150,0,-6,-145,0,-5,"line_white"],
["b",-150,0,4,-145,0,5,"line_white"],
["b",145,0,-6,150,0,-5,"line_white"],
["b",145,0,4,150,0,5,"line_white"]
]},
{"name":"apron","voxel":2,"pos":[0,0,0],"ops":[
["b",-60,0,-20,59,0,19,"asphalt_light"],
["b",-54,0,-1,-47,0,0,"line_yellow"],
["b",-42,0,-1,-35,0,0,"line_yellow"],
["b",-30,0,-1,-23,0,0,"line_yellow"],
["b",-18,0,-1,-11,0,0,"line_yellow"],
["b",-6,0,-1,1,0,0,"line_yellow"],
["b",6,0,-1,13,0,0,"line_yellow"],
["b",18,0,-1,25,0,0,"line_yellow"],
["b",30,0,-1,37,0,0,"line_yellow"],
["b",42,0,-1,49,0,0,"line_yellow"],
["b",-48,0,-16,-25,0,-16,"line_white"],
["b",-48,0,-8,-25,0,-8,"line_white"],
["b",-48,0,-16,-48,0,-8,"line_white"],
["b",-25,0,-16,-25,0,-8,"line_white"],
["b",-12,0,-16,11,0,-16,"line_white"],
["b",-12,0,-8,11,0,-8,"line_white"],
["b",-12,0,-16,-12,0,-8,"line_white"],
["b",11,0,-16,11,0,-8,"line_white"],
["b",24,0,-16,47,0,-16,"line_white"],
["b",24,0,-8,47,0,-8,"line_white"],
["b",24,0,-16,24,0,-8,"line_white"],
["b",47,0,-16,47,0,-8,"line_white"]
]},
{"name":"tower","voxel":1,"pos":[0,0,0],"ops":[
["b",-4,0,-4,3,17,3,"cream"],
["b",-4,5,-4,3,6,3,"glass"],
["b",-4,11,-4,3,12,3,"glass"],
["b",-5,18,-5,4,18,4,"gray"],
["b",-5,19,-5,4,21,4,"glass"],
["b",-5,19,-5,-5,21,-5,"dark"],
["b",4,19,-5,4,21,-5,"dark"],
["b",-5,19,4,-5,21,4,"dark"],
["b",4,19,4,4,21,4,"dark"],
["b",-5,22,-5,4,22,4,"dark"],
["b",-1,23,-1,0,26,0,"metal"],
["b",-1,27,-1,0,27,0,"red_light"],
["b",-1,0,3,0,2,3,"door"]
]},
{"name":"hangar","voxel":1,"pos":[0,0,0],"ops":[
["b",-10,0,-8,9,6,7,"metal_light"],
["b",-10,7,-8,9,7,7,"roof_blue"],
["b",-8,8,-8,7,8,7,"roof_blue"],
["b",-6,9,-8,5,9,7,"roof_blue"],
["b",-4,10,-8,3,10,7,"roof_blue"],
["b",-2,11,-8,1,11,7,"roof_blue"],
["b",-7,0,7,6,5,7,"dark"],
["b",-7,6,7,6,6,7,"line_yellow"],
["b",-10,3,-8,-10,4,7,"glass"],
["b",9,3,-8,9,4,7,"glass"]
]},
{"name":"terminal","voxel":1,"pos":[0,0,0],"ops":[
["b",-12,0,-5,11,7,4,"plaster"],
["b",-11,1,4,10,5,4,"glass"],
["b",-1,0,4,0,2,4,"door"],
["b",-5,6,4,4,7,4,"yellow"],
["b",-13,8,-6,12,8,5,"roof_red"],
["b",-8,9,-3,-5,10,0,"metal"],
["b",4,9,-3,7,10,0,"metal"],
["b",-12,3,-5,-12,5,3,"glass"],
["b",11,3,-5,11,5,3,"glass"]
]},
{"name":"windsock","voxel":1,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,7,0,"white"],
["b",1,6,-1,4,7,0,"orange"],
["b",2,6,-1,3,7,0,"white"],
["b",5,6,-1,6,6,0,"orange"]
]},
{"name":"radar","voxel":1,"pos":[0,0,0],"ops":[
["b",-2,0,-2,1,3,1,"gray"],
["b",-1,4,-1,0,10,0,"metal"],
["b",-3,11,-2,2,14,-1,"white"],
["b",-1,11,-1,0,13,0,"metal"],
["b",-3,11,-2,2,11,-1,"metal_light"]
]},
{"name":"fueltank","voxel":1,"pos":[0,0,0],"ops":[
["b",-4,0,-3,3,7,2,"white"],
["b",-4,3,-3,3,4,2,"red"],
["d",-4,0,-3,-4,7,-3],
["d",3,0,-3,3,7,-3],
["d",-4,0,2,-4,7,2],
["d",3,0,2,3,7,2],
["b",-3,8,-2,2,8,1,"metal_light"]
]},
{"name":"runway_light","voxel":0.5,"pos":[0,0,0],"ops":[
["b",-1,0,-1,0,0,0,"dark"],
["b",-1,1,-1,0,1,0,"lamp"]
]}
]
ASSET_DIR = "F:/Workspace/TestProject/apps/voxel-flight/assets/models"
BLEND_NAME = "airport.blend"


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
