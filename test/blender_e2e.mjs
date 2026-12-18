#!/usr/bin/env node
// Teste ponta a ponta do blender-bridge pelo MCP, com o Blender SEM interface (não mexe no Blender do usuário).
// Sobe o servidor numa porta de teste, abre `Blender -b --factory-startup --python test/blender_boot.py`
// (a extensão carregada direto do repositório) e usa só conteúdo sintético em test/out.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startClient } from "../core/testkit.mjs";
import { readPng, medianColor } from "../core/png.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.BLENDER_BRIDGE_BIN || "/Applications/Blender.app/Contents/MacOS/Blender";
const PORT = String(process.env.E2E_PORT || 47755);
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT = path.join(ROOT, "test", "out", `blender_${stamp}`);
const BLEND = path.join(OUT, `TESTE_blender_${stamp}.blend`);
const COPY = path.join(OUT, `COPIA_nao_liberada_${stamp}.blend`);
fs.mkdirSync(OUT, { recursive: true });
const env = {
  BLENDER_BRIDGE_PORT: PORT,
  BLENDER_BRIDGE_AUTODENY: "1",
  BLENDER_BRIDGE_LOG: path.join(OUT, "server.log"),
  BLENDER_BRIDGE_ALLOW_FILE: path.join(OUT, "allowed.json"),
  BLENDER_BRIDGE_BIN: BIN,
};

const { call, callFails, check, finish, client } = await startClient(path.join(ROOT, "blender", "server.mjs"), env);
const blenderLog = fs.openSync(path.join(OUT, "blender_stdout.log"), "w");
const bl = spawn(BIN, ["-b", "--factory-startup", "--python", path.join(ROOT, "test", "blender_boot.py")], {
  env: { ...process.env, ...env },
  stdio: ["ignore", blenderLog, blenderLog],
});

let failed = 1;
try {
  // espera a extensão conectar
  let st = null;
  for (let i = 0; i < 60; i++) {
    st = (await call("bl_status")).json;
    if (st.blender) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check("extensão conectada (sem interface)", st.blender && st.blender.background, st.blender && st.blender.blender);

  // 1) arquivo novo (liberado) e cena sintética
  const nf = (await call("bl_new_file", { empty: true })).json;
  check("arquivo novo nasce liberado", nf.released && nf.bridge_new, nf);

  const imp = (await call("bl_import", { path: path.join(ROOT, "test", "fixtures", "blender", "square.svg"), collection: "LOGO" })).json;
  check("import SVG cria curva na coleção LOGO", imp.imported.length === 1 && imp.imported[0].type === "CURVE" && imp.imported[0].collections[0] === "LOGO", imp.imported.map((o) => o.name));
  const svgName = imp.imported[0].name;

  const built = (
    await call("bl_run_python", {
      label: "monta cena de teste",
      code: `
o = D.objects[${JSON.stringify(svgName)}]
o.name = "LOGO_QUADRADO"
o.data.extrude = 0.02
o.scale = (20, 20, 20)
bpy.context.view_layer.update()
import mathutils
c = sum((o.matrix_world @ mathutils.Vector(v) for v in o.bound_box), mathutils.Vector()) / 8
o.location -= c
mat = D.materials.new("MAT_VERMELHO")
mat.diffuse_color = (1, 0, 0, 1)
o.data.materials.clear(); o.data.materials.append(mat)
cam_data = D.cameras.new("CAM"); cam = D.objects.new("CAM", cam_data)
C.scene.collection.objects.link(cam); cam.location = (0, 0, 4); C.scene.camera = cam
sc = C.scene
sc.render.engine = "BLENDER_WORKBENCH"
sc.display.shading.light = "FLAT"
sc.display.shading.color_type = "MATERIAL"
sc.display.shading.background_type = "VIEWPORT" if hasattr(sc.display.shading, "background_type") else None
sc.view_settings.view_transform = "Standard"
sc.render.resolution_x, sc.render.resolution_y = 320, 180
sc.frame_start, sc.frame_end = 1, 24
o.keyframe_insert("rotation_euler", frame=1)
o.rotation_euler[2] = math.radians(90)
o.keyframe_insert("rotation_euler", frame=24)
print("objetos:", len(D.objects))
result = {"dims": list(o.dimensions)}
`,
    })
  ).json;
  check("run_python devolve result e stdout", built.result && built.stdout.includes("objetos: 2"), built);

  const ob = (await call("bl_get_object", { name: "LOGO_QUADRADO" })).json;
  check("get_object: curva extrudada, material e F-curves", ob.curve && ob.curve.extrude > 0 && ob.materials[0] === "MAT_VERMELHO" && ob.fcurves.length >= 1, { curve: ob.curve, fcurves: ob.fcurves });
  const si = (await call("bl_scene_info")).json;
  check("scene_info lista câmera ativa e coleção", si.camera === "CAM" && JSON.stringify(si.collections).includes("LOGO"));

  // 2) erro de Python volta com a linha
  check("erro de run_python volta com linha", await callFails("bl_run_python", { code: "a = 1\nb = 2\nD.objects['NAO_EXISTE'].name = 'x'" }, /line 3/));

  // 3) prévia com cor conferida
  const pv = await call("bl_render_preview", { frame: 1, resolution_percentage: 100 });
  check("render_preview devolve imagem", pv.images.length === 1, pv.json);
  const img = readPng(pv.json.file);
  const center = medianColor(img, [0.45, 0.45, 0.55, 0.55]);
  check("centro da prévia é o quadrado vermelho", center[0] > 180 && center[1] < 60 && center[2] < 60, center);
  check("bl_look sem interface recusa com dica", await callFails("bl_look", {}, /sem interface/));

  // 4) salvar
  check("salvar sem título exige save_as", await callFails("bl_save_file", {}, /save_as/));
  const sv = (await call("bl_save_file", { save_as: BLEND })).json;
  check("save_as cria o .blend", fs.existsSync(BLEND) && sv.file === BLEND, sv);
  check("save_as nunca sobrescreve", await callFails("bl_save_file", { save_as: BLEND }, /já existe/));
  const st2 = (await call("bl_status")).json.blender;
  check("arquivo salvo continua liberado", st2.released && st2.file === BLEND && !st2.dirty, st2);

  // 5) render em segundo plano a partir do arquivo salvo
  const rd = (await call("bl_render_animation", { output_dir: path.join(OUT, "render"), prefix: "teste_", start: 1, end: 3, wait_s: 600 })).json;
  check("render em segundo plano gera 3 quadros", rd.frames === 3, rd);
  check("render nunca sobrescreve", await callFails("bl_render_animation", { output_dir: path.join(OUT, "render"), prefix: "teste_", start: 1, end: 1 }, /nunca sobrescreve/));

  // 6) hot reload
  const rl = (await call("bl_reload_handlers")).json;
  check("reload dos handlers", rl.reloaded, rl);

  // 7) trava: arquivo não liberado
  fs.copyFileSync(BLEND, COPY);
  const op = (await call("bl_open_file", { path: COPY })).json;
  check("cópia aberta não está liberada", op.released === false, op);
  check("run_python em arquivo não liberado é negado", await callFails("bl_run_python", { code: "result = 1" }, /negou/));
  check("import em arquivo não liberado é negado", await callFails("bl_import", { path: path.join(ROOT, "test", "fixtures", "blender", "square.svg") }, /negou/));
  const lr = (await call("bl_list_released")).json;
  check("lista de liberados tem o teste e não a cópia", lr.released.includes(BLEND) && !lr.released.includes(COPY), lr);

  failed = finish(path.join(OUT, "blender_e2e_report.json"));
} catch (e) {
  console.error(`\nFALHOU: ${e.message}`);
  finish(path.join(OUT, "blender_e2e_report.json"));
  failed = 1;
} finally {
  bl.kill();
  await client.close();
}
process.exit(failed ? 1 : 0);
