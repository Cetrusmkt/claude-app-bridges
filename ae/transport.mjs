// Transporte Node ⇄ After Effects por AppleScript (osascript) + ExtendScript.
//
// O `DoScriptFile` do AE só devolve 0/1, então cada chamada gera um .jsx temporário que carrega a biblioteca
// (bridge_lib.jsx), executa o comando e grava o resultado em JSON num arquivo de saída. Exige a preferência
// "Allow Scripts to Write Files and Access Network" ligada no AE.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { FileLock } from "../core/filelock.mjs";

const RUN_DIR = path.join(os.tmpdir(), "claude_app_bridges", "ae");
fs.mkdirSync(RUN_DIR, { recursive: true });

/** Literal JS seguro a partir de um valor JSON (escapa U+2028/U+2029, que quebram string em ES3). */
const lit = (v) => JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

export class AETransport {
  constructor({ appName, libPath, log = () => {} }) {
    if (!/^[\w .-]+$/.test(appName)) throw new Error(`nome de app inválido: ${appName}`);
    this.appName = appName;
    this.libPath = libPath;
    this.log = log;
    this.lock = new FileLock(path.join(RUN_DIR, "ae.lock"));
    this.seq = 0;
  }

  #osascript(file, timeoutS) {
    const script = [
      "on run argv",
      `with timeout of ${Math.max(5, Math.round(timeoutS))} seconds`,
      `tell application "${this.appName}" to DoScriptFile (item 1 of argv)`,
      "end timeout",
      "end run",
    ].join("\n");
    return new Promise((resolve, reject) => {
      execFile("/usr/bin/osascript", ["-e", script, file], { timeout: (timeoutS + 15) * 1000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = `${stderr || ""} ${err.message || ""}`;
          if (/-1712|timed out|tempo/i.test(msg)) {
            reject(new Error(`o After Effects não respondeu em ${timeoutS}s (ocupado, com diálogo aberto, ou texto/expressão em edição)`));
          } else if (/-600|isn.t running|não está em execução/i.test(msg)) {
            reject(new Error(`o After Effects não está aberto (${this.appName})`));
          } else if (/-1743|Not authorized|não autorizado/i.test(msg)) {
            reject(new Error("o macOS bloqueou o controle do After Effects: libere em Ajustes do Sistema > Privacidade e Segurança > Automação"));
          } else reject(new Error(`osascript falhou: ${msg.trim()}`));
          return;
        }
        resolve(stdout.trim());
      });
    });
  }

  /** Executa um comando da biblioteca e devolve o resultado (ou lança o erro com linha/arquivo). */
  call(cmd, args = {}, { timeoutS = 120 } = {}) {
    return this.lock.run(async () => {
      const id = `${process.pid}_${Date.now()}_${++this.seq}`;
      const jsx = path.join(RUN_DIR, `call_${id}.jsx`);
      const out = path.join(RUN_DIR, `call_${id}.json`);
      const src = `(function () {
  var __out = new File(${lit(out)});
  function __w(s) { __out.encoding = "UTF-8"; __out.open("w"); __out.write(s); __out.close(); }
  try {
    $.evalFile(new File(${lit(this.libPath)}));
    var __r = CLB.dispatch(${lit(cmd)}, ${lit(args)});
    __w(JSON.stringify({ ok: true, result: __r }));
  } catch (e) {
    var __f = null;
    try { __f = e.fileName ? String(e.fileName) : null; } catch (x) {}
    __w(JSON.stringify({ ok: false, clb: !!(e && e.clb), error: String((e && e.message) || e), line: (e && e.line) || null, file: __f, source: (e && e.source) ? String(e.source).split("\\n")[(e.line || 1) - 1] : null }));
  }
})();
`;
      fs.writeFileSync(jsx, src, "utf8");
      const t0 = Date.now();
      try {
        await this.#osascript(jsx, timeoutS);
        if (!fs.existsSync(out)) {
          throw new Error(
            "o After Effects não executou o script (nenhum resultado). Confira no AE: Settings > Scripting & Expressions > " +
              "'Allow Scripts to Write Files and Access Network' ligado, e o AE sem diálogo aberto."
          );
        }
        const res = JSON.parse(fs.readFileSync(out, "utf8"));
        this.log(`ae: ${cmd} ${res.ok ? "ok" : "ERRO"} (${Date.now() - t0} ms)`);
        if (!res.ok) {
          const where = res.clb ? "" : res.file && !res.file.includes("call_") ? ` [${path.basename(res.file)}:${res.line}]` : res.line ? ` [linha ${res.line}]` : "";
          const e = new Error(`${res.error}${where}${!res.clb && res.source ? `\n  > ${res.source.trim()}` : ""}`);
          e.ae = res;
          throw e;
        }
        return res.result;
      } finally {
        for (const f of [jsx, out]) try { fs.unlinkSync(f); } catch {}
      }
    });
  }

  /** Traz o AE para frente (para o usuário ver o diálogo Permitir). */
  activate() {
    return new Promise((resolve) => {
      execFile("/usr/bin/osascript", ["-e", `tell application "${this.appName}" to activate`], () => resolve());
    });
  }
}
