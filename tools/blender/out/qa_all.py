import bpy, math
from mathutils import Vector

GROUP_NAMES = {"aircraft":["aircraft_body","aircraft_prop"],"airport":["runway","apron","tower","hangar","terminal","windsock","radar","fueltank","runway_light"],"buildings":["house_a","house_b","house_c","shop","barn","windmill","church","watertower","pyramid","cabin","radiotower","dock","boat","tent","silo"],"nature":["pine","oak","birch","palm","snowpine","deadtree","rock_a","rock_b","cactus","bush","cloud_a","cloud_b","cloud_c","target"]}
SHOT_DIR = "F:/Workspace/TestProject/apps/voxel-flight/tools/shots"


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
