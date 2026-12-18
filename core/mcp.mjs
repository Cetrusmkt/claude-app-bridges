// Ajudantes comuns para as respostas MCP.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(execFile);

export const ok = (obj, extra = []) => ({
  content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }, ...extra],
});
export const fail = (e) => ({ isError: true, content: [{ type: "text", text: `ERRO: ${e?.message || e}` }] });

/** Envolve um handler: exceção vira resposta de erro MCP. */
export const guard = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(e);
  }
};

export function assertAbs(p, what = "caminho") {
  if (!p || typeof p !== "string" || !path.isAbsolute(p)) throw new Error(`${what} precisa ser um caminho absoluto: ${p}`);
}

/** Expande "~" e confere que é absoluto. */
export function absPath(p, what) {
  if (typeof p === "string" && p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  assertAbs(p, what);
  return path.normalize(p);
}

/**
 * Reduz uma imagem com o `sips` do macOS (lado maior = maxSize) para JPEG e devolve o bloco MCP de imagem.
 * A imagem original não é alterada.
 */
export async function imageBlock(file, maxSize = 700) {
  const tmp = path.join(os.tmpdir(), `clb_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
  try {
    await pexec("/usr/bin/sips", ["-Z", String(maxSize), "-s", "format", "jpeg", file, "--out", tmp]);
    return { type: "image", mimeType: "image/jpeg", data: fs.readFileSync(tmp).toString("base64") };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/** Espera um arquivo existir e parar de crescer. */
export async function waitForFile(file, timeoutMs = 20000) {
  const t0 = Date.now();
  let last = -1;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const s = fs.statSync(file).size;
      if (s > 0 && s === last) return true;
      last = s;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
