#!/usr/bin/env node
// Servidor MCP (stdio) "ae-bridge": controla o Adobe After Effects local por AppleScript + ExtendScript.
// Tudo local. Escrita só em projetos liberados (criados pela ponte ou liberados pelo usuário no diálogo do AE).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeLogger } from "../core/log.mjs";
import { ok, guard, absPath, imageBlock, waitForFile } from "../core/mcp.mjs";
import { AETransport } from "./transport.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = process.env.AE_BRIDGE_APP || "Adobe After Effects 2026";
const LIB = path.join(ROOT, "ae", "jsx", "bridge_lib.jsx");
const LOG_FILE = process.env.AE_BRIDGE_LOG || path.join(ROOT, "logs", "ae-bridge.log");
// Só para testes automatizados: responde "Negar" sem mostrar o diálogo (nunca libera nada).
const AUTODENY = process.env.AE_BRIDGE_AUTODENY === "1";
const ASK_TIMEOUT_S = Number(process.env.AE_BRIDGE_ASK_TIMEOUT || 90);
const PREVIEW_DIR = path.join(os.tmpdir(), "claude_app_bridges", "ae", "previews");

const log = makeLogger(LOG_FILE);
const ae = new AETransport({ appName: APP, libPath: LIB, log });

// ---------- trava de escrita ----------
async function ensureWritable(action) {
  const st = await ae.call("write_check");
  if (!st.project) throw new Error("o projeto aberto no AE não está salvo; use ae_new_project ou peça ao usuário para salvar o projeto");
  if (st.released) return st.project;
  if (AUTODENY) throw new Error(`usuário negou a escrita em ${st.project} (modo de teste AE_BRIDGE_AUTODENY)`);
  log(`ae: pedindo liberação de ${st.project} (${action})`);
  await ae.activate();
  let r;
  try {
    r = await ae.call("ask_release", { action, __expect: st.project }, { timeoutS: ASK_TIMEOUT_S });
  } catch (e) {
    throw new Error(
      `sem resposta no diálogo de liberação do AE (${e.message}). Nada foi alterado. ` +
        "Se o usuário clicar Permitir depois, o projeto fica liberado e o comando pode ser repetido."
    );
  }
  if (!r.released) throw new Error(`usuário negou a escrita em ${st.project}`);
  log(`ae: ${st.project} liberado pelo usuário`);
  return st.project;
}

async function write(cmd, args, label, opts) {
  const project = await ensureWritable(label || cmd);
  return ae.call(cmd, { ...args, __expect: project, __label: label || cmd }, opts);
}

// ---------- aerender ----------
function findAerender() {
  if (process.env.AE_BRIDGE_AERENDER) return process.env.AE_BRIDGE_AERENDER;
  try {
    const out = execFileSync("/usr/bin/mdfind", ["kMDItemFSName == 'aerender'"], { encoding: "utf8" });
    const hits = out.split("\n").filter((p) => p.includes(APP) && fs.existsSync(p));
    if (hits.length) return hits[0];
  } catch {}
  for (const base of ["/Applications", "/Volumes"]) {
    const p = path.join(base, APP, "aerender");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ---------- schemas ----------
const compRef = z.union([z.string(), z.number().int()]).optional().describe("Nome da comp ou id (ae_project_info). Omitido = comp ativa.");
const layerRef = z.union([z.string(), z.number().int()]).describe("Nome da camada ou índice (1 = topo).");
const propPath = z
  .union([z.string(), z.array(z.union([z.string(), z.number().int()]))])
  .describe('Caminho da propriedade: matchNames, nomes ou índices. Ex.: ["ADBE Transform Group","ADBE Position"] ou "Transform/Opacity" ou ["ADBE Effect Parade","Gaussian Blur","Blurriness"].');
const anyValue = z.any().describe("Número, array, string (Source Text) ou {text,fontSize,font,fillColor} para texto.");

const server = new McpServer({ name: "ae-bridge", version: "0.1.0" }, {
  instructions:
    "Controla o Adobe After Effects local (ExtendScript via AppleScript). Regras: (1) escrita só em projetos liberados; " +
    "projetos criados por ae_new_project nascem liberados, os demais abrem um diálogo Permitir/Negar no AE. Nunca tente contornar. " +
    "(2) Tempos em segundos. Camadas por nome ou índice (1 = topo). (3) Confira o resultado com ae_preview_frames e ae_check_expressions. " +
    "(4) O AE precisa estar livre (sem diálogo aberto nem texto/expressão em edição).",
});

const tool = (name, desc, schema, fn) => server.registerTool(name, { description: desc, inputSchema: schema }, guard(fn));

tool("ae_status", "Estado do After Effects: versão, projeto aberto, alterações não salvas, se está liberado para escrita e se a preferência de scripts gravarem arquivos está ligada.", {}, async () => ok(await ae.call("status", {}, { timeoutS: 30 })));

tool("ae_project_info", "Comps (id, tamanho, fps, duração), pastas, footage (arquivo, se falta) e fila de render do projeto aberto.", {}, async () => ok(await ae.call("project_info")));

tool("ae_list_layers", "Lista as camadas de uma comp (índice, nome, tipo, pai, tempos, travada/shy).", { comp: compRef }, async (a) => ok(await ae.call("list_layers", a)));

tool(
  "ae_get_layer",
  "Propriedades de uma camada (valores, keyframes, expressões e erros de expressão). path restringe a um grupo/propriedade; only_animated mostra só o que tem keyframe ou expressão.",
  { comp: compRef, layer: layerRef, path: propPath.optional(), depth: z.number().int().min(1).max(8).optional(), only_animated: z.boolean().optional() },
  async (a) => ok(await ae.call("get_layer", a))
);

tool(
  "ae_check_expressions",
  "Lista expressões com erro ou desligadas numa comp (o AE desliga a expressão que quebra; texto por expressão pode sumir). only_problems=false lista todas.",
  { comp: compRef, time: z.number().optional(), only_problems: z.boolean().optional() },
  async (a) => ok(await ae.call("check_expressions", a))
);

tool(
  "ae_preview_frames",
  "Salva quadros da comp em PNG (saveFrameToPng) nos tempos pedidos e devolve as imagens reduzidas. Não renderiza vídeo. out_dir padrão: pasta temporária.",
  {
    comp: compRef,
    times: z.array(z.number().min(0)).min(1).max(8).describe("Tempos em segundos."),
    out_dir: z.string().optional().describe("Pasta absoluta para os PNGs (ex.: uma pasta _previews ao lado do projeto)."),
    prefix: z.string().regex(/^[\w.-]+$/).optional(),
    max_size: z.number().int().min(200).max(1600).default(700).describe("Lado maior da imagem devolvida."),
  },
  async (a) => {
    const outDir = a.out_dir ? absPath(a.out_dir, "out_dir") : PREVIEW_DIR;
    const prefix = a.prefix || `prev_${Date.now()}`;
    const r = await ae.call("preview_frames", { comp: a.comp, times: a.times, out_dir: outDir, prefix });
    const images = [];
    const missing = [];
    for (const f of r.files) {
      if (await waitForFile(f.file, 30000)) images.push(await imageBlock(f.file, a.max_size));
      else missing.push(f.file);
    }
    return ok({ comp: r.comp, files: r.files.map((f) => f.file), missing }, images);
  }
);

tool(
  "ae_run_jsx",
  "Executa um trecho de ExtendScript no projeto (liberado) dentro de um undo group. Devolve o valor da última expressão e o que for passado a log(x). Helpers: CLB.findComp(nome), CLB.findLayer(comp, nome), CLB.resolveProp(layer, caminho). Sem alert().",
  { code: z.string().min(1), label: z.string().optional().describe("Texto do Desfazer (Claude: …)."), timeout_s: z.number().int().min(5).max(1800).optional() },
  async (a) => {
    log(`ae: run_jsx ${a.label || ""} (${a.code.length} chars)\n${a.code}`);
    return ok(await write("run_jsx", { code: a.code }, a.label || "run_jsx", { timeoutS: a.timeout_s || 300 }));
  }
);

tool(
  "ae_run_jsx_file",
  "Executa um arquivo .jsx (ex.: cena ou patch do projeto) no projeto liberado, dentro de um undo group, e devolve o retorno ou o erro com arquivo e linha.",
  { path: z.string(), label: z.string().optional(), timeout_s: z.number().int().min(5).max(1800).optional() },
  async (a) => {
    const p = absPath(a.path, "path");
    if (!fs.existsSync(p)) throw new Error(`não existe: ${p}`);
    log(`ae: run_jsx_file ${p}`);
    return ok(await write("run_jsx_file", { path: p }, a.label || path.basename(p), { timeoutS: a.timeout_s || 600 }));
  }
);

tool(
  "ae_set_property",
  "Define o valor de uma propriedade. Com time, cria/atualiza keyframe nesse tempo. Para Source Text, value = string ou {text,fontSize,font,fillColor}.",
  { comp: compRef, layer: layerRef, path: propPath, value: anyValue, time: z.number().optional() },
  async (a) => ok(await write("set_property", a, "set_property"))
);

tool(
  "ae_set_keyframes",
  "Cria keyframes numa propriedade. easy=true aplica Easy Ease; ease_in/ease_out = [velocidade, influência%] (o número de dimensões é acertado sozinho); interp = linear|bezier|hold; spatial_in/out = tangentes espaciais (completadas para o nº de dimensões).",
  {
    comp: compRef,
    layer: layerRef,
    path: propPath,
    keys: z
      .array(
        z.object({
          t: z.number(),
          v: anyValue,
          interp: z.enum(["linear", "bezier", "hold"]).optional(),
          easy: z.boolean().optional(),
          ease_in: z.array(z.number()).length(2).optional(),
          ease_out: z.array(z.number()).length(2).optional(),
          spatial_in: z.array(z.number()).optional(),
          spatial_out: z.array(z.number()).optional(),
        })
      )
      .min(1),
    easy: z.boolean().optional().describe("Easy Ease em todos os keyframes."),
    interp: z.enum(["linear", "bezier", "hold"]).optional(),
    clear_existing: z.boolean().optional().describe("Apaga os keyframes existentes antes."),
  },
  async (a) => ok(await write("set_keyframes", a, "set_keyframes"))
);

tool(
  "ae_set_expression",
  "Define (ou limpa, com expression='') a expressão de uma propriedade e devolve se ficou ligada, o erro (se houver) e o valor avaliado em check_time.",
  { comp: compRef, layer: layerRef, path: propPath, expression: z.string(), enabled: z.boolean().optional(), check_time: z.number().optional() },
  async (a) => ok(await write("set_expression", a, "set_expression"))
);

tool(
  "ae_import_files",
  "Importa arquivos para uma pasta do projeto (criada se não existir; 'A/B' = subpasta).",
  { files: z.array(z.string()).min(1), folder: z.string().optional(), sequence: z.boolean().optional().describe("Importar como sequência de imagens.") },
  async (a) => {
    const files = a.files.map((f) => absPath(f, "files[]"));
    for (const f of files) if (!fs.existsSync(f)) throw new Error(`não existe: ${f}`);
    return ok(await write("import_files", { ...a, files }, "import_files"));
  }
);

tool(
  "ae_new_project",
  "Cria um projeto novo e salva em path (arquivo NOVO, nunca sobrescreve). O projeto nasce liberado para escrita. Recusa se o projeto aberto tiver alterações não salvas.",
  { path: z.string().describe("Caminho absoluto .aep que ainda não existe.") },
  async (a) => {
    const p = absPath(a.path, "path");
    if (!p.toLowerCase().endsWith(".aep")) throw new Error("path deve terminar em .aep");
    if (fs.existsSync(p)) throw new Error(`já existe: ${p}`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return ok(await ae.call("new_project", { path: p }));
  }
);

tool(
  "ae_open_project",
  "Abre um .aep (não precisa de liberação para abrir; para alterar, o AE vai pedir Permitir). Recusa se o projeto aberto tiver alterações não salvas.",
  { path: z.string() },
  async (a) => {
    const p = absPath(a.path, "path");
    if (!fs.existsSync(p)) throw new Error(`não existe: ${p}`);
    return ok(await ae.call("open_project", { path: p }, { timeoutS: 300 }));
  }
);

tool(
  "ae_save_project",
  "Salva o projeto liberado. save_as = caminho NOVO (nunca sobrescreve); a cópia nasce liberada.",
  { save_as: z.string().optional() },
  async (a) => {
    const args = {};
    if (a.save_as) {
      args.save_as = absPath(a.save_as, "save_as");
      if (fs.existsSync(args.save_as)) throw new Error(`já existe: ${args.save_as}`);
      fs.mkdirSync(path.dirname(args.save_as), { recursive: true });
    }
    const project = await ensureWritable("salvar projeto");
    return ok(await ae.call("save_project", { ...args, __expect: project }));
  }
);

tool(
  "ae_close_project",
  "Fecha o projeto aberto, só se ele foi criado pela ponte. save=true salva antes.",
  { save: z.boolean().default(false) },
  async (a) => ok(await ae.call("close_project", a))
);

tool("ae_list_released", "Lista os projetos liberados para escrita e os criados pela ponte.", {}, async () => ok(await ae.call("list_released")));

tool(
  "ae_revoke",
  "Revoga a liberação de escrita de um projeto (o próximo comando de escrita volta a pedir Permitir).",
  { path: z.string() },
  async (a) => ok(await ae.call("revoke", { path: a.path }))
);

tool(
  "ae_render",
  "Renderiza uma comp com aerender a partir do .aep SALVO (o projeto aberto não é alterado). output = arquivo NOVO (nunca sobrescreve). Espera até wait_s; se passar disso, devolve o pid e o log.",
  {
    comp: z.string().describe("Nome da comp."),
    output: z.string().describe("Arquivo de saída absoluto (extensão compatível com o output module)."),
    project: z.string().optional().describe("Caminho do .aep. Omitido = projeto aberto no AE (precisa estar salvo)."),
    start_frame: z.number().int().optional(),
    end_frame: z.number().int().optional(),
    om_template: z.string().optional().describe("Template de Output Module (ex.: 'H.264 - Match Render Settings - 15 Mbps')."),
    rs_template: z.string().optional().describe("Template de Render Settings (padrão do AE: 'Best Settings')."),
    wait_s: z.number().int().min(0).max(3600).default(600),
  },
  async (a) => {
    const bin = findAerender();
    if (!bin) throw new Error("aerender não encontrado (defina AE_BRIDGE_AERENDER)");
    let project = a.project ? absPath(a.project, "project") : null;
    if (!project) {
      const st = await ae.call("status", {}, { timeoutS: 30 });
      if (!st.project) throw new Error("projeto aberto sem título: salve antes de renderizar");
      if (st.dirty) throw new Error("o projeto aberto tem alterações não salvas; o aerender usa o arquivo salvo (use ae_save_project)");
      project = st.project;
    }
    if (!fs.existsSync(project)) throw new Error(`não existe: ${project}`);
    const output = absPath(a.output, "output");
    if (fs.existsSync(output)) throw new Error(`já existe: ${output} (o render nunca sobrescreve)`);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    // O AE troca a extensão conforme o output module (ex.: .mov vira .mp4 com H.264): recusa qualquer arquivo com o mesmo nome base.
    const base = path.basename(output, path.extname(output));
    const clash = fs.readdirSync(path.dirname(output)).filter((f) => !f.endsWith(".aerender.log") && path.basename(f, path.extname(f)) === base);
    if (clash.length) throw new Error(`já existe arquivo com o mesmo nome base em ${path.dirname(output)}: ${clash.join(", ")} (o render nunca sobrescreve)`);
    const args = ["-project", project, "-comp", a.comp, "-output", output];
    if (a.start_frame !== undefined) args.push("-s", String(a.start_frame));
    if (a.end_frame !== undefined) args.push("-e", String(a.end_frame));
    if (a.om_template) args.push("-OMtemplate", a.om_template);
    if (a.rs_template) args.push("-RStemplate", a.rs_template);
    const logPath = `${output}.aerender.log`;
    const fd = fs.openSync(logPath, "w");
    log(`ae: aerender ${args.join(" ")}`);
    const child = spawn(bin, args, { stdio: ["ignore", fd, fd], detached: true });
    fs.closeSync(fd);
    const code = await new Promise((resolve) => {
      const timer = a.wait_s > 0 ? setTimeout(() => resolve(null), a.wait_s * 1000) : setTimeout(() => resolve(null), 0);
      child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
    });
    const full = fs.readFileSync(logPath, "utf8");
    const tail = full.split("\n").slice(-15).join("\n");
    const m = full.match(/Output To:\s*(.+)/);
    const actual = m ? m[1].trim() : output;
    if (code === null) {
      child.unref();
      return ok({ running: true, pid: child.pid, output: actual, log: logPath, tail });
    }
    const produced = fs.existsSync(actual);
    if (code !== 0 || !produced) throw new Error(`aerender terminou com código ${code}${produced ? "" : " sem gerar o arquivo"}. Log: ${logPath}\n${tail}`);
    return ok({ output: actual, requested: output, bytes: fs.statSync(actual).size, log: logPath });
  }
);

await server.connect(new StdioServerTransport());
log(`ae-bridge iniciado (app: ${APP})`);
