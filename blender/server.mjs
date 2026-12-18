#!/usr/bin/env node
// Servidor MCP (stdio) "blender-bridge": controla o Blender local pela extensão "Claude Bridge".
// Claude Code ⇄ stdio ⇄ este servidor ⇄ TCP 127.0.0.1:47655 ⇄ extensão no Blender (thread principal).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeLogger } from "../core/log.mjs";
import { ok, guard, absPath, imageBlock, waitForFile } from "../core/mcp.mjs";
import { Hub } from "../core/hub.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.BLENDER_BRIDGE_PORT || 47655);
const HANDLERS = path.join(ROOT, "blender", "handlers.py");
const LOG_FILE = process.env.BLENDER_BRIDGE_LOG || path.join(ROOT, "logs", "blender-bridge.log");
const AUTODENY = process.env.BLENDER_BRIDGE_AUTODENY === "1"; // só testes: nunca libera nada
const ASK_TIMEOUT_S = 90;
const PREVIEW_DIR = path.join(os.tmpdir(), "claude_app_bridges", "blender", "previews");
const DEFAULT_BIN = "/Applications/Blender.app/Contents/MacOS/Blender";

const log = makeLogger(LOG_FILE);
const hub = new Hub({
  port: PORT,
  appLabel: "Blender",
  handlersPath: HANDLERS,
  missingHint: "Abra o Blender com a extensão 'Claude Bridge' ativa (Edit > Preferences > Add-ons); o painel N > Claude mostra a conexão.",
  log,
});
await hub.start();

const call = (cmd, args = {}, timeoutS = 120) => hub.call(cmd, args, timeoutS * 1000);

async function ensureWritable(action) {
  const st = await call("write_check");
  if (st.released) return st.project;
  if (!st.project) throw new Error("o arquivo aberto no Blender está sem título e não foi criado pela ponte; salve-o antes ou use bl_new_file");
  if (AUTODENY) throw new Error(`usuário negou a escrita em ${st.project} (modo de teste BLENDER_BRIDGE_AUTODENY)`);
  log(`blender: pedindo liberação de ${st.project} (${action})`);
  const r = await call("ask_release", { action, __expect: st.project }, ASK_TIMEOUT_S + 10);
  if (r.error) throw new Error(`não deu para pedir liberação: ${r.error}`);
  if (r.timeout) throw new Error(`sem resposta no diálogo do Blender em ${ASK_TIMEOUT_S}s; nada foi alterado. Se o usuário clicar Permitir depois, repita o comando.`);
  if (!r.released) throw new Error(`usuário negou a escrita em ${st.project}`);
  return st.project;
}

async function write(cmd, args, label, timeoutS) {
  const project = await ensureWritable(label || cmd);
  return call(cmd, { ...args, __expect: project ?? null, __label: label || cmd }, timeoutS);
}

const server = new McpServer({ name: "blender-bridge", version: "0.1.0" }, {
  instructions:
    "Controla o Blender local pela extensão Claude Bridge. Regras: (1) escrita (bl_run_python, bl_import, bl_save_file) só em arquivos liberados; " +
    "arquivos criados por bl_new_file nascem liberados, os demais abrem um diálogo Permitir/Negar no Blender. Nunca tente contornar. " +
    "(2) Em Python, procure nós de shader pelo tipo (n.type == 'BSDF_PRINCIPLED'), não pelo nome; leia enums antes de atribuir. " +
    "(3) Confira o resultado com bl_look (viewport/câmera) ou bl_render_preview. Render final: bl_render_animation (Blender em segundo plano).",
});
const tool = (name, desc, schema, fn) => server.registerTool(name, { description: desc, inputSchema: schema }, guard(fn));

tool("bl_status", "Estado da ponte e do Blender: conexão, versão, arquivo, alterações não salvas, liberação, motor, quadro, resolução, câmera.", {}, async () => {
  const h = hub.status();
  let app = null, error = null;
  try { app = await call("status", {}, 15); } catch (e) { error = e.message; }
  return ok({ bridge: h, blender: app, error });
});

tool("bl_scene_info", "Coleções, objetos (transformações, materiais, bounding box em mundo), câmera, mundo, intervalo de quadros.", { limit: z.number().int().min(1).max(2000).optional() }, async (a) => ok(await call("scene_info", a)));

tool("bl_get_object", "Detalhes de um objeto: dimensões, modificadores, materiais (Principled), curva/luz/câmera, F-curves.", { name: z.string() }, async (a) => ok(await call("get_object", a)));

tool(
  "bl_look",
  "Mostra o que está no Blender: mode=camera (render OpenGL rápido da câmera) ou viewport (captura da 3D View). Devolve a imagem.",
  { mode: z.enum(["camera", "viewport"]).default("camera"), resolution_percentage: z.number().int().min(5).max(100).default(50), max_size: z.number().int().min(200).max(1600).default(800) },
  async (a) => {
    const r = await call("look", { ...a, out_dir: PREVIEW_DIR }, 60);
    await waitForFile(r.file, 10000);
    return ok(r, [await imageBlock(r.file, a.max_size)]);
  }
);

tool(
  "bl_render_preview",
  "Render de prévia (still) num quadro, com poucas amostras, e devolve a imagem. As configurações de render do arquivo voltam ao que eram.",
  {
    frame: z.number().int().optional(),
    engine: z.string().optional().describe("Ex.: BLENDER_EEVEE_NEXT, CYCLES, BLENDER_WORKBENCH (valor inválido devolve a lista)."),
    samples: z.number().int().min(1).max(4096).optional(),
    resolution_percentage: z.number().int().min(5).max(100).default(50),
    max_size: z.number().int().min(200).max(1600).default(800),
  },
  async (a) => {
    const r = await call("render_preview", { ...a, out_dir: PREVIEW_DIR }, 900);
    await waitForFile(r.file, 10000);
    return ok(r, [await imageBlock(r.file, a.max_size)]);
  }
);

tool(
  "bl_run_python",
  "Executa Python (bpy) no arquivo liberado. Variáveis prontas: bpy, mathutils, math, C, D, log(). Atribua a 'result' o que quiser de volta; print() também volta. Cada execução vira uma entrada 'Claude: …' no Desfazer.",
  { code: z.string().min(1), label: z.string().optional(), timeout_s: z.number().int().min(5).max(3600).optional() },
  async (a) => {
    log(`blender: run_python ${a.label || ""}\n${a.code}`);
    return ok(await write("run_python", { code: a.code }, a.label || "run_python", a.timeout_s || 300));
  }
);

tool(
  "bl_import",
  "Importa um arquivo para a cena: SVG, FBX, OBJ, glTF/GLB, USD, STL, PLY, Alembic, BVH, ou imagem como plano. collection opcional.",
  { path: z.string(), collection: z.string().optional() },
  async (a) => {
    const p = absPath(a.path, "path");
    if (!fs.existsSync(p)) throw new Error(`não existe: ${p}`);
    return ok(await write("import_file", { path: p, collection: a.collection }, `importar ${path.basename(p)}`, 600));
  }
);

tool(
  "bl_new_file",
  "Abre um arquivo novo sem título (nasce liberado). empty=true começa sem objetos. Recusa se o arquivo aberto tiver alterações não salvas.",
  { empty: z.boolean().default(true) },
  async (a) => ok(await call("new_file", a, 60))
);

tool(
  "bl_open_file",
  "Abre um .blend (não precisa de liberação para abrir; para alterar, o Blender pede Permitir). Recusa se houver alterações não salvas.",
  { path: z.string() },
  async (a) => {
    const p = absPath(a.path, "path");
    if (!fs.existsSync(p)) throw new Error(`não existe: ${p}`);
    return ok(await call("open_file", { path: p }, 300));
  }
);

tool(
  "bl_save_file",
  "Salva o arquivo liberado. save_as = caminho NOVO .blend (nunca sobrescreve); a cópia nasce liberada. Arquivo sem título criado pela ponte precisa de save_as.",
  { save_as: z.string().optional() },
  async (a) => {
    const args = {};
    if (a.save_as) {
      args.save_as = absPath(a.save_as, "save_as");
      if (!args.save_as.toLowerCase().endsWith(".blend")) throw new Error("save_as deve terminar em .blend");
      if (fs.existsSync(args.save_as)) throw new Error(`já existe: ${args.save_as}`);
      fs.mkdirSync(path.dirname(args.save_as), { recursive: true });
    }
    return ok(await write("save_file", args, "salvar", 300));
  }
);

tool(
  "bl_render_animation",
  "Renderiza a partir do .blend SALVO com o Blender em segundo plano (o Blender aberto não é alterado). output_dir + prefix; nunca sobrescreve quadros existentes. Espera até wait_s; se passar, devolve o pid e o log.",
  {
    blend: z.string().optional().describe("Caminho do .blend. Omitido = arquivo aberto (precisa estar salvo, sem alterações pendentes)."),
    output_dir: z.string(),
    prefix: z.string().regex(/^[\w.-]+$/).default("frame_"),
    format: z.enum(["PNG", "OPEN_EXR", "JPEG", "FFMPEG"]).default("PNG"),
    start: z.number().int().optional(),
    end: z.number().int().optional(),
    engine: z.string().optional(),
    wait_s: z.number().int().min(0).max(7200).default(900),
  },
  async (a) => {
    let blend = a.blend ? absPath(a.blend, "blend") : null;
    let bin = process.env.BLENDER_BRIDGE_BIN || null;
    if (!blend || !bin) {
      const st = await call("status", {}, 15).catch(() => null);
      if (!blend) {
        if (!st || !st.file) throw new Error("informe blend (o Blender não está conectado ou o arquivo aberto está sem título)");
        if (st.dirty) throw new Error("o arquivo aberto tem alterações não salvas; o render usa o arquivo salvo (use bl_save_file)");
        blend = st.file;
      }
      if (!bin && st?.binary) bin = st.binary;
    }
    bin = bin || DEFAULT_BIN;
    if (!fs.existsSync(blend)) throw new Error(`não existe: ${blend}`);
    const outDir = absPath(a.output_dir, "output_dir");
    fs.mkdirSync(outDir, { recursive: true });
    const clash = fs.readdirSync(outDir).filter((f) => f.startsWith(a.prefix) && !f.endsWith(".log"));
    if (clash.length) throw new Error(`já há arquivos com o prefixo '${a.prefix}' em ${outDir} (${clash.slice(0, 3).join(", ")}…); o render nunca sobrescreve`);
    const args = ["-b", blend, "-o", path.join(outDir, `${a.prefix}####`), "-F", a.format];
    if (a.engine) args.push("-E", a.engine);
    if (a.start !== undefined) args.push("-s", String(a.start));
    if (a.end !== undefined) args.push("-e", String(a.end));
    args.push("-a");
    const logPath = path.join(outDir, `${a.prefix}render.log`);
    const fd = fs.openSync(logPath, "w");
    log(`blender: render ${bin} ${args.join(" ")}`);
    const child = spawn(bin, args, { stdio: ["ignore", fd, fd], detached: true });
    fs.closeSync(fd);
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), a.wait_s * 1000);
      child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
    });
    const tail = fs.readFileSync(logPath, "utf8").split("\n").slice(-12).join("\n");
    if (code === null) {
      child.unref();
      return ok({ running: true, pid: child.pid, output_dir: outDir, log: logPath, tail });
    }
    const files = fs.readdirSync(outDir).filter((f) => f.startsWith(a.prefix) && !f.endsWith(".log")).sort();
    if (code !== 0 || !files.length) throw new Error(`Blender terminou com código ${code}${files.length ? "" : " sem gerar quadros"}. Log: ${logPath}\n${tail}`);
    return ok({ output_dir: outDir, frames: files.length, first: files[0], last: files[files.length - 1], log: logPath });
  }
);

tool("bl_list_released", "Lista os arquivos .blend liberados para escrita.", {}, async () => ok(await call("list_released")));
tool("bl_revoke", "Revoga a liberação de um .blend.", { path: z.string() }, async (a) => ok(await call("revoke", a)));
tool("bl_reload_handlers", "Reenvia blender/handlers.py à extensão (depois de editar os comandos).", {}, async () => ok(await hub.reloadHandlers()));

await server.connect(new StdioServerTransport());
log(`blender-bridge iniciado (${hub.mode}, porta ${PORT})`);
