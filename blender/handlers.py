# SPDX-License-Identifier: GPL-3.0-or-later
# Comandos da ponte Claude ⇄ Blender. Enviado pelo servidor a cada conexão (hot reload): editar este arquivo e
# chamar bl_reload_handlers basta. Roda na thread principal do Blender.
#
# make_handlers(BRIDGE) devolve {comando: função(args) -> dict}. Comandos de escrita passam por _write(), que
# confere a liberação do arquivo e registra a ação no Desfazer como "Claude: ...".

import contextlib
import io
import math
import os
import time
import traceback

import bpy
import mathutils


def make_handlers(B):
    def r4(v):
        return round(float(v), 4)

    def vec(v):
        return [r4(x) for x in v]

    def err(msg):
        raise B.Error(msg)

    # ------------------------------------------------------------ trava de escrita
    def require_write(args):
        p = B.current_path() or None
        exp = args.get("__expect", "__none__")
        if exp != "__none__" and exp != p:
            err("o arquivo aberto mudou (esperado %r, aberto %r)" % (exp, p))
        if not B.is_released():
            err("arquivo não liberado para escrita: %s" % (p or "(sem título)"))
        return p

    def undo_push(label):
        if B.background:
            return
        ctx = B.window_context(None)
        try:
            if ctx:
                with bpy.context.temp_override(**ctx):
                    bpy.ops.ed.undo_push(message="Claude: %s" % label)
            else:
                bpy.ops.ed.undo_push(message="Claude: %s" % label)
        except Exception as e:  # noqa: BLE001
            B.log("undo_push falhou: %s" % e)

    def write(fn):
        def wrapped(args):
            require_write(args)
            res = fn(args)
            undo_push(args.get("__label") or fn.__name__)
            return res

        wrapped.__name__ = fn.__name__
        return wrapped

    def guard_replace(args):
        """Trocar de arquivo nunca descarta trabalho não salvo."""
        if bpy.data.is_dirty and not (B.bridge_new and args.get("discard_bridge_changes")):
            err("o arquivo aberto tem alterações não salvas (%s); salve no Blender antes" % (B.current_path() or "sem título"))

    # ------------------------------------------------------------ leitura
    def world_bbox(o):
        if not hasattr(o, "bound_box") or o.type not in {"MESH", "CURVE", "SURFACE", "FONT", "META", "GPENCIL", "GREASEPENCIL", "VOLUME", "POINTCLOUD", "CURVES"}:
            return None
        pts = [o.matrix_world @ mathutils.Vector(c) for c in o.bound_box]
        mn = [min(p[i] for p in pts) for i in range(3)]
        mx = [max(p[i] for p in pts) for i in range(3)]
        return {"min": vec(mn), "max": vec(mx), "size": vec([mx[i] - mn[i] for i in range(3)])}

    def obj_summary(o):
        e = {
            "name": o.name, "type": o.type,
            "location": vec(o.location), "rotation_deg": [r4(math.degrees(a)) for a in o.rotation_euler], "scale": vec(o.scale),
            "collections": [c.name for c in o.users_collection],
            "hidden": o.hide_get() if bpy.context.view_layer.objects.get(o.name) else True, "hide_render": o.hide_render,
        }
        if o.parent:
            e["parent"] = o.parent.name
        if getattr(o, "material_slots", None):
            e["materials"] = [s.material.name if s.material else None for s in o.material_slots]
        bb = world_bbox(o)
        if bb:
            e["world_bbox"] = bb
        if o.animation_data and o.animation_data.action:
            e["action"] = o.animation_data.action.name
        return e

    def status(a):
        sc = bpy.context.scene
        info = {
            "blender": bpy.app.version_string, "plugin": B.version, "background": B.background,
            "file": B.current_path() or None, "dirty": bpy.data.is_dirty, "released": B.is_released(),
            "bridge_new": B.bridge_new, "scene": sc.name, "engine": sc.render.engine,
            "frame": sc.frame_current, "frame_range": [sc.frame_start, sc.frame_end], "fps": r4(sc.render.fps / sc.render.fps_base),
            "resolution": [sc.render.resolution_x, sc.render.resolution_y, sc.render.resolution_percentage],
            "camera": sc.camera.name if sc.camera else None, "binary": bpy.app.binary_path,
        }
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            info["cycles_device"] = prefs.compute_device_type
        except Exception:  # noqa: BLE001
            pass
        return info

    def write_check(a):
        return {"project": B.current_path() or None, "released": B.is_released(), "bridge_new": B.bridge_new}

    def ask_release(a):
        exp = a.get("__expect", "__none__")
        if exp != "__none__" and exp != (B.current_path() or None):
            err("o arquivo aberto mudou")
        return B.ask_release(a.get("action") or "?")

    def scene_info(a):
        sc = bpy.context.scene

        def coll_tree(c):
            return {"name": c.name, "objects": [o.name for o in c.objects], "children": [coll_tree(ch) for ch in c.children]}

        objs = [obj_summary(o) for o in sc.objects][: a.get("limit", 300)]
        return {
            "scene": sc.name, "file": B.current_path() or None, "collections": coll_tree(sc.collection),
            "objects": objs, "count": len(sc.objects), "camera": sc.camera.name if sc.camera else None,
            "world": sc.world.name if sc.world else None, "frame_range": [sc.frame_start, sc.frame_end],
            "materials": [m.name for m in bpy.data.materials if m.users],
        }

    def get_object(a):
        o = bpy.data.objects.get(a["name"])
        if not o:
            err("objeto não encontrado: %s" % a["name"])
        e = obj_summary(o)
        e["dimensions"] = vec(o.dimensions)
        e["modifiers"] = [{"name": m.name, "type": m.type, "show_render": m.show_render} for m in getattr(o, "modifiers", [])]
        if o.type == "MESH":
            e["mesh"] = {"verts": len(o.data.vertices), "faces": len(o.data.polygons)}
        if o.type == "CURVE":
            cu = o.data
            e["curve"] = {"extrude": r4(cu.extrude), "bevel_depth": r4(cu.bevel_depth), "splines": len(cu.splines), "dimensions": cu.dimensions}
        if o.type == "LIGHT":
            e["light"] = {"type": o.data.type, "energy": r4(o.data.energy), "color": vec(o.data.color)}
        if o.type == "CAMERA":
            e["camera"] = {"lens": r4(o.data.lens), "type": o.data.type, "dof": o.data.dof.use_dof}
        mats = []
        for s in getattr(o, "material_slots", []):
            m = s.material
            if not m:
                continue
            me = {"name": m.name}
            if m.use_nodes and m.node_tree:
                bsdf = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
                if bsdf:
                    vals = {}
                    for key in ("Base Color", "Metallic", "Roughness", "Emission Strength"):
                        inp = bsdf.inputs.get(key)
                        if inp is not None and not inp.is_linked:
                            dv = inp.default_value
                            vals[key] = vec(dv) if hasattr(dv, "__len__") else r4(dv)
                        elif inp is not None:
                            vals[key] = "ligado a nó"
                    me["principled"] = vals
                me["nodes"] = [n.type for n in m.node_tree.nodes][:30]
            mats.append(me)
        e["material_details"] = mats
        anim = []
        ad = o.animation_data
        if ad and ad.action:
            act = ad.action
            fcs = list(getattr(act, "fcurves", []) or [])
            if not fcs and hasattr(act, "layers"):
                for lay in act.layers:
                    for st in lay.strips:
                        for cb in getattr(st, "channelbags", []):
                            fcs.extend(cb.fcurves)
            for fc in fcs[:60]:
                kp = fc.keyframe_points
                anim.append({"path": fc.data_path, "index": fc.array_index, "keys": len(kp),
                             "range": [r4(kp[0].co[0]), r4(kp[-1].co[0])] if len(kp) else None})
        e["fcurves"] = anim
        return e

    # ------------------------------------------------------------ olhar / prévia
    def _out_png(a, prefix):
        d = a.get("out_dir")
        os.makedirs(d, exist_ok=True)
        return os.path.join(d, "%s_%d.png" % (prefix, int(time.time() * 1000)))

    def look(a):
        """Captura da viewport (mode=viewport) ou render OpenGL da câmera (mode=camera)."""
        mode = a.get("mode", "camera")
        if B.background:
            err("Blender sem interface: use bl_render_preview")
        out = _out_png(a, "look")
        ctx = B.window_context("VIEW_3D")
        if not ctx or "area" not in ctx:
            err("nenhuma janela 3D View aberta")
        if mode == "viewport":
            with bpy.context.temp_override(**ctx):
                bpy.ops.screen.screenshot_area(filepath=out)
            return {"file": out, "mode": mode}
        sc = bpy.context.scene
        r = sc.render
        old = (r.filepath, r.image_settings.file_format, r.resolution_percentage)
        try:
            r.filepath = out
            r.image_settings.file_format = "PNG"
            r.resolution_percentage = int(a.get("resolution_percentage", 50))
            with bpy.context.temp_override(**ctx):
                bpy.ops.render.opengl(write_still=True, view_context=False)
        finally:
            r.filepath, r.image_settings.file_format, r.resolution_percentage = old
        return {"file": out, "mode": mode}

    def render_preview(a):
        """Still com poucas amostras no quadro pedido. As configurações de render voltam ao que eram."""
        sc = bpy.context.scene
        r = sc.render
        out = _out_png(a, "preview")
        old = {
            "filepath": r.filepath, "fmt": r.image_settings.file_format, "pct": r.resolution_percentage,
            "frame": sc.frame_current, "engine": r.engine,
            "samples": getattr(sc.cycles, "samples", None) if hasattr(sc, "cycles") else None,
            "eevee_samples": getattr(sc.eevee, "taa_render_samples", None) if hasattr(sc, "eevee") else None,
        }
        try:
            r.filepath = out
            r.image_settings.file_format = "PNG"
            r.resolution_percentage = int(a.get("resolution_percentage", 50))
            if a.get("engine"):
                try:
                    r.engine = a["engine"]
                except TypeError as e:
                    err("motor inválido: %s" % e)
            if a.get("samples"):
                if r.engine == "CYCLES":
                    sc.cycles.samples = int(a["samples"])
                elif hasattr(sc, "eevee"):
                    sc.eevee.taa_render_samples = int(a["samples"])
            if a.get("frame") is not None:
                sc.frame_set(int(a["frame"]))
            t0 = time.time()
            bpy.ops.render.render(write_still=True)
            secs = round(time.time() - t0, 2)
        finally:
            r.filepath, r.image_settings.file_format, r.resolution_percentage = old["filepath"], old["fmt"], old["pct"]
            if r.engine != old["engine"]:
                r.engine = old["engine"]
            if old["samples"] is not None:
                sc.cycles.samples = old["samples"]
            if old["eevee_samples"] is not None:
                sc.eevee.taa_render_samples = old["eevee_samples"]
            sc.frame_set(old["frame"])
        return {"file": out, "seconds": secs, "engine": a.get("engine") or old["engine"]}

    # ------------------------------------------------------------ escrita
    def run_python(a):
        logs = []
        g = {"bpy": bpy, "mathutils": mathutils, "math": math, "C": bpy.context, "D": bpy.data,
             "log": lambda *x: logs.append(" ".join(str(i) for i in x)), "__name__": "__claude__"}
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                exec(compile(a["code"], "<claude>", "exec"), g)
        except Exception as e:  # noqa: BLE001
            tb = traceback.format_exc()
            lines = [l for l in tb.splitlines() if "<claude>" in l or not l.startswith("  File")]
            raise B.Error("%s: %s\n%s\nstdout até o erro:\n%s" % (type(e).__name__, e, "\n".join(lines[-8:]), buf.getvalue()[-2000:]))
        res = g.get("result")
        try:
            import json
            json.dumps(res)
        except (TypeError, ValueError):
            res = repr(res)
        return {"stdout": buf.getvalue()[-20000:], "log": logs, "result": res}

    def import_file(a):
        path = a["path"]
        if not os.path.exists(path):
            err("não existe: %s" % path)
        ext = os.path.splitext(path)[1].lower()
        before = set(bpy.data.objects)
        ops = {
            ".svg": lambda: bpy.ops.import_curve.svg(filepath=path),
            ".fbx": lambda: bpy.ops.import_scene.fbx(filepath=path),
            ".obj": lambda: bpy.ops.wm.obj_import(filepath=path),
            ".glb": lambda: bpy.ops.import_scene.gltf(filepath=path),
            ".gltf": lambda: bpy.ops.import_scene.gltf(filepath=path),
            ".usd": lambda: bpy.ops.wm.usd_import(filepath=path),
            ".usdz": lambda: bpy.ops.wm.usd_import(filepath=path),
            ".usdc": lambda: bpy.ops.wm.usd_import(filepath=path),
            ".stl": lambda: bpy.ops.wm.stl_import(filepath=path),
            ".ply": lambda: bpy.ops.wm.ply_import(filepath=path),
            ".abc": lambda: bpy.ops.wm.alembic_import(filepath=path),
            ".bvh": lambda: bpy.ops.import_anim.bvh(filepath=path),
        }
        img_ext = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".exr", ".webp"}
        if ext == ".svg":
            import addon_utils
            addon_utils.enable("io_curve_svg", default_set=False)
        if ext in ops:
            ops[ext]()
        elif ext in img_ext:
            d, f = os.path.split(path)
            bpy.ops.image.import_as_mesh_planes(files=[{"name": f}], directory=d)
        else:
            err("formato não suportado: %s" % ext)
        new = [o for o in bpy.data.objects if o not in before]
        if a.get("collection"):
            col = bpy.data.collections.get(a["collection"]) or bpy.data.collections.new(a["collection"])
            if col.name not in bpy.context.scene.collection.children:
                bpy.context.scene.collection.children.link(col)
            for o in new:
                for c in list(o.users_collection):
                    c.objects.unlink(o)
                col.objects.link(o)
        return {"imported": [obj_summary(o) for o in new]}

    def save_file(a):
        p = B.current_path()
        if a.get("save_as"):
            dest = a["save_as"]
            if os.path.exists(dest):
                err("já existe: %s (salvar como só cria arquivo novo)" % dest)
            bpy.ops.wm.save_as_mainfile(filepath=dest, check_existing=False)
            newp = B.current_path()
            B.add_release(newp)
            B.bridge_new = False
            return {"file": newp, "from": p or None}
        if not p:
            err("arquivo sem título: use save_as")
        bpy.ops.wm.save_mainfile()
        return {"file": p}

    def new_file(a):
        guard_replace(a)
        bpy.ops.wm.read_homefile(use_empty=bool(a.get("empty", True)), use_factory_startup=bool(a.get("factory", False)))
        B.bridge_new = True
        return {"file": None, "bridge_new": True, "released": True}

    def open_file(a):
        guard_replace(a)
        path = a["path"]
        if not os.path.exists(path):
            err("não existe: %s" % path)
        bpy.ops.wm.open_mainfile(filepath=path)
        return {"file": B.current_path(), "released": B.is_released()}

    def revoke(a):
        B.revoke(a["path"])
        return {"released": B.allowed_list()}

    def list_released(a):
        return {"released": B.allowed_list()}

    return {
        "status": status,
        "write_check": write_check,
        "ask_release": ask_release,
        "scene_info": scene_info,
        "get_object": get_object,
        "look": look,
        "render_preview": render_preview,
        "run_python": write(run_python),
        "import_file": write(import_file),
        "save_file": write(save_file),
        "new_file": new_file,
        "open_file": open_file,
        "revoke": revoke,
        "list_released": list_released,
    }
