#!/usr/bin/env node
// Teste ponta a ponta do ae-bridge pelo MCP (mesmo caminho do Claude Code).
// Pré-requisitos: After Effects aberto, sem projeto com alterações não salvas, preferência
// "Allow Scripts to Write Files and Access Network" ligada. Usa só conteúdo sintético em test/out.
// Roda com AE_BRIDGE_AUTODENY=1: o diálogo Permitir é respondido "Negar" (o teste confere a recusa).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startClient } from "../core/testkit.mjs";
import { readPng, medianColor } from "../core/png.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT = path.join(ROOT, "test", "out", `ae_${stamp}`);
const PROJECT = path.join(OUT, `TESTE_ae_${stamp}.aep`);
const COPY = path.join(OUT, `COPIA_nao_liberada_${stamp}.aep`);
fs.mkdirSync(OUT, { recursive: true });

const { call, callFails, check, finish, client } = await startClient(path.join(ROOT, "ae", "server.mjs"), {
  AE_BRIDGE_AUTODENY: "1",
  AE_BRIDGE_LOG: path.join(OUT, "server.log"),
});

let failed = 1;
try {
  const st = (await call("ae_status")).json;
  check("preferência de scripts gravarem arquivos ligada", st.scriptsCanWriteFiles);
  if (st.dirty) throw new Error(`o AE tem um projeto com alterações não salvas (${st.project || "sem título"}); salve-o antes do teste`);

  // 1) projeto novo (liberado)
  const np = (await call("ae_new_project", { path: PROJECT })).json;
  check("projeto novo nasce liberado", np.released && fs.existsSync(PROJECT), np.project);
  check("ae_new_project recusa arquivo existente", await callFails("ae_new_project", { path: PROJECT }, /já existe/));

  // 2) cena sintética por run_jsx
  const built = (
    await call("ae_run_jsx", {
      label: "monta comp de teste",
      code: `
var comp = app.project.items.addComp("TESTE_COMP", 640, 360, 1, 3, 24);
var bg = comp.layers.addSolid([1, 0, 0], "BG_VERMELHO", 640, 360, 1, 3);
var sh = comp.layers.addShape(); sh.name = "QUADRADO";
var g = sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
var r = g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect");
r.property("ADBE Vector Rect Size").setValue([120, 120]);
var fill = g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");
fill.property("ADBE Vector Fill Color").setValue([0, 0, 1, 1]);
var tx = comp.layers.addText("ORIGINAL"); tx.name = "TEXTO";
var nl = comp.layers.addNull(3); nl.name = "NULL_CTRL";
comp.openInViewer();
log("camadas: " + comp.numLayers);
comp.id;`,
    })
  ).json;
  check("run_jsx devolve resultado e log", typeof built.result === "number" && built.log[0] === "camadas: 4", built);

  const layers = (await call("ae_list_layers", { comp: "TESTE_COMP" })).json;
  check("list_layers vê 4 camadas com tipos", layers.layers.map((l) => l.type).join(",") === "null,text,shape,solid", layers.layers.map((l) => `${l.name}:${l.type}`));

  // 3) propriedades e keyframes (ease 2D/3D e tangentes curtas — erros reais dos projetos)
  await call("ae_set_property", { comp: "TESTE_COMP", layer: "QUADRADO", path: ["ADBE Transform Group", "ADBE Opacity"], value: 80 });
  const kPos = (
    await call("ae_set_keyframes", {
      comp: "TESTE_COMP", layer: "QUADRADO", path: "ADBE Transform Group/ADBE Position", easy: true,
      keys: [{ t: 0, v: [100, 180], spatial_out: [60, 0] }, { t: 2, v: [540, 180], spatial_in: [-60, 0] }],
    })
  ).json;
  check("keyframes de Position com easy ease e tangentes 2D", kPos.numKeys === 2, kPos);
  const kScale = (
    await call("ae_set_keyframes", {
      comp: "TESTE_COMP", layer: "QUADRADO", path: ["ADBE Transform Group", "ADBE Scale"],
      keys: [{ t: 0, v: [50, 50], ease_out: [0, 75] }, { t: 1, v: [100, 100], ease_in: [0, 75] }],
    })
  ).json;
  check("keyframes de Scale com ease_in/out (dimensões automáticas)", kScale.numKeys === 2, kScale);
  check("set_property em propriedade com keyframe sem time recusa",
    await callFails("ae_set_property", { comp: "TESTE_COMP", layer: "QUADRADO", path: ["ADBE Transform Group", "ADBE Scale"], value: [10, 10] }, /tem keyframes/));

  await call("ae_set_property", { comp: "TESTE_COMP", layer: "TEXTO", path: ["ADBE Text Properties", "ADBE Text Document"], value: { text: "CLAUDE AE", fontSize: 48 } });
  const txt = (await call("ae_get_layer", { comp: "TESTE_COMP", layer: "TEXTO", path: ["ADBE Text Properties", "ADBE Text Document"] })).json;
  check("Source Text trocado", txt.properties[0].value.text === "CLAUDE AE", txt.properties[0].value);

  // 4) expressões boa e quebrada
  const good = (await call("ae_set_expression", { comp: "TESTE_COMP", layer: "QUADRADO", path: ["ADBE Transform Group", "ADBE Rotate Z"], expression: "time * 30", check_time: 1 })).json;
  check("expressão boa sem erro", !good.error && good.valueAtCheck === 30, good);
  const bad = (await call("ae_set_expression", { comp: "TESTE_COMP", layer: "TEXTO", path: ["ADBE Transform Group", "ADBE Opacity"], expression: "variavelQueNaoExiste + 1" })).json;
  check("expressão quebrada devolve erro", !!bad.error, bad.error);
  const ex = (await call("ae_check_expressions", { comp: "TESTE_COMP" })).json;
  check("check_expressions acha só a expressão quebrada", ex.count === 1 && ex.expressions[0].layer === "TEXTO", ex.expressions);
  await call("ae_set_expression", { comp: "TESTE_COMP", layer: "TEXTO", path: ["ADBE Transform Group", "ADBE Opacity"], expression: "" });

  const anim = (await call("ae_get_layer", { comp: "TESTE_COMP", layer: "QUADRADO", only_animated: true, depth: 3 })).json;
  check("get_layer only_animated mostra keyframes e expressão", JSON.stringify(anim).includes('"numKeys":2') && JSON.stringify(anim).includes("time * 30"));

  // 5) erros de script voltam com linha
  check("erro de run_jsx volta com linha", await callFails("ae_run_jsx", { code: "var a = 1;\nvar b = 2;\nnull.x = 3;" }, /linha 3 do código/));
  check("erro de sintaxe volta", await callFails("ae_run_jsx", { code: "var = ;" }, /ERRO/));

  // 6) arquivo .jsx com #include relativo
  const pf = (await call("ae_run_jsx_file", { path: path.join(ROOT, "test", "fixtures", "ae", "patch_with_include.jsx") })).json;
  check("run_jsx_file com #include relativo", pf.result === "include=42", pf);

  // 7) prévias: PNG com cor conferida
  const prev = await call("ae_preview_frames", { comp: "TESTE_COMP", times: [0, 1.5], out_dir: path.join(OUT, "_previews"), prefix: "teste" });
  check("preview devolve 2 imagens", prev.images.length === 2, prev.json);
  const png = readPng(prev.json.files[0]);
  const corner = medianColor(png, [0.02, 0.8, 0.12, 0.95]);
  check("canto do quadro é o sólido vermelho", corner[0] > 200 && corner[1] < 40 && corner[2] < 40, corner);
  const sq = medianColor(png, [0.14, 0.47, 0.17, 0.53]); // quadrado azul em x=100 no t=0 (escala 50%)
  check("quadrado azul na posição do 1º keyframe", sq[2] > 150 && sq[0] < 120, sq);

  // 8) importar, salvar
  const imp = (await call("ae_import_files", { files: [prev.json.files[0]], folder: "IMPORT/PNG" })).json;
  check("import em subpasta", imp.items.length === 1 && imp.folder === "IMPORT/PNG", imp);
  await call("ae_save_project");
  check("save_as recusa arquivo existente", await callFails("ae_save_project", { save_as: PROJECT }, /já existe/));
  const info = (await call("ae_project_info")).json;
  check("project_info lista comp e pastas", info.comps.some((c) => c.name === "TESTE_COMP") && info.folders.some((f) => f.folder === "IMPORT" && f.name === "PNG") && !info.dirty);

  // 9) render com aerender (6 quadros)
  const mov = path.join(OUT, "render", "TESTE_COMP.mp4");
  const rnd = await call("ae_render", { comp: "TESTE_COMP", output: mov, start_frame: 0, end_frame: 5, wait_s: 600 });
  check("aerender gera o arquivo", rnd.json && rnd.json.bytes > 0, rnd.json);
  check("render nunca sobrescreve (nem com outra extensão)", await callFails("ae_render", { comp: "TESTE_COMP", output: mov.replace(/\.mp4$/, ".mov") }, /já existe/));

  // 10) trava: projeto não liberado
  fs.copyFileSync(PROJECT, COPY);
  await call("ae_open_project", { path: COPY });
  const st2 = (await call("ae_status")).json;
  check("cópia aberta não está liberada", st2.released === false, st2.project);
  check("escrita em projeto não liberado é negada", await callFails("ae_set_property", { comp: "TESTE_COMP", layer: 1, path: "ADBE Transform Group/ADBE Opacity", value: 10 }, /negou/));
  check("run_jsx em projeto não liberado é negado", await callFails("ae_run_jsx", { code: "1" }, /negou/));
  check("close_project recusa projeto não criado pela ponte", await callFails("ae_close_project", {}, /só fecha projetos criados/));

  // 11) volta ao projeto de teste e fecha
  await call("ae_open_project", { path: PROJECT });
  await call("ae_close_project", { save: false });
  failed = finish(path.join(OUT, "ae_e2e_report.json"));
} catch (e) {
  console.error(`\nFALHOU: ${e.message}`);
  finish(path.join(OUT, "ae_e2e_report.json"));
  failed = 1;
} finally {
  await client.close();
}
process.exit(failed ? 1 : 0);
