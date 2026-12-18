#!/usr/bin/env node
// Checagem com o Blender COM interface (extensão instalada): bl_look (câmera e viewport) e o diálogo Permitir.
// Pré-requisito: extensão "Claude Bridge" instalada e ativa; Blender ABERTO (ou E2E_LAUNCH=1 para abrir).
// Com E2E_EXPECT_CLICK=allow|deny, espera o usuário clicar no diálogo; sem isso, confere que o pedido expira (negado).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startClient } from "../core/testkit.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.BLENDER_BRIDGE_BIN || "/Applications/Blender.app/Contents/MacOS/Blender";
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT = path.join(ROOT, "test", "out", `blender_gui_${stamp}`);
const BLEND = path.join(OUT, `TESTE_gui_${stamp}.blend`);
const COPY = path.join(OUT, `COPIA_pede_permissao_${stamp}.blend`);
fs.mkdirSync(OUT, { recursive: true });
const expectClick = process.env.E2E_EXPECT_CLICK || "";

const { call, callFails, check, finish, client } = await startClient(path.join(ROOT, "blender", "server.mjs"), {
  BLENDER_BRIDGE_LOG: path.join(OUT, "server.log"),
});
if (process.env.E2E_LAUNCH === "1") spawn(BIN, [], { detached: true, stdio: "ignore" }).unref();

let failed = 1;
try {
  let st = null;
  for (let i = 0; i < 90; i++) {
    st = (await call("bl_status")).json;
    if (st.blender) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check("extensão conectada com interface", st.blender && !st.blender.background, st.blender);
  if (st.blender.dirty) throw new Error("o Blender aberto tem alterações não salvas; salve antes do teste");

  await call("bl_new_file", { empty: true });
  await call("bl_run_python", {
    label: "cena de teste",
    code: `
bpy.ops.mesh.primitive_monkey_add(location=(0, 0, 0))
cam = D.objects.new("CAM", D.cameras.new("CAM")); C.scene.collection.objects.link(cam)
cam.location = (0, -4, 0); cam.rotation_euler = (math.radians(90), 0, 0); C.scene.camera = cam
D.objects.new("SOL", D.lights.new("SOL", "SUN"))
result = len(D.objects)`,
  });
  const cam = await call("bl_look", { mode: "camera" });
  check("bl_look camera devolve imagem", cam.images.length === 1 && fs.existsSync(cam.json.file), cam.json);
  const vp = await call("bl_look", { mode: "viewport" });
  check("bl_look viewport devolve imagem", vp.images.length === 1 && fs.existsSync(vp.json.file), vp.json);
  await call("bl_save_file", { save_as: BLEND });

  fs.copyFileSync(BLEND, COPY);
  await call("bl_open_file", { path: COPY });
  if (expectClick === "allow") {
    console.log(">>> Clique PERMITIR no diálogo do Blender");
    const r = (await call("bl_run_python", { code: "result = 'liberado'" })).json;
    check("após Permitir, o comando roda", r.result === "liberado", r);
    await call("bl_revoke", { path: COPY });
  } else if (expectClick === "deny") {
    console.log(">>> Clique CANCELAR no diálogo do Blender");
    check("após Cancelar, o comando é negado", await callFails("bl_run_python", { code: "result = 1" }, /negou/));
  } else {
    console.log(">>> diálogo aberto no Blender; esperando expirar (90 s). Não clique.");
    check("sem resposta, o pedido expira e nada roda", await callFails("bl_run_python", { code: "D.objects['Suzanne'].name = 'NAO_DEVIA'" }, /sem resposta/));
    const o = (await call("bl_scene_info")).json;
    check("nada foi alterado", !o.objects.some((x) => x.name === "NAO_DEVIA"));
  }
  failed = finish(path.join(OUT, "blender_gui_report.json"));
} catch (e) {
  console.error(`\nFALHOU: ${e.message}`);
  finish(path.join(OUT, "blender_gui_report.json"));
  failed = 1;
} finally {
  await client.close();
}
process.exit(failed ? 1 : 0);
