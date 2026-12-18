// Trava entre processos (várias sessões do Claude falando com o mesmo app): arquivo criado com O_EXCL.
// Trava de processo morto é descartada. Dentro do processo, as chamadas também entram numa fila.
import fs from "node:fs";
import path from "node:path";

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

export class FileLock {
  constructor(file) {
    this.file = file;
    this.chain = Promise.resolve();
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  async #acquire(timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      try {
        const fd = fs.openSync(this.file, "wx");
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        return;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try {
          const info = JSON.parse(fs.readFileSync(this.file, "utf8"));
          if (!alive(info.pid)) { fs.unlinkSync(this.file); continue; }
        } catch {
          // arquivo sendo escrito ou corrompido: tenta de novo
        }
        if (Date.now() - t0 > timeoutMs) throw new Error("outra sessão do Claude está usando o app; tente de novo em instantes");
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  #release() {
    try {
      const info = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (info.pid === process.pid) fs.unlinkSync(this.file);
    } catch {}
  }

  /** Executa fn com a trava (fila no processo + arquivo entre processos). */
  run(fn, timeoutMs = 600000) {
    const p = this.chain.then(async () => {
      await this.#acquire(timeoutMs);
      try { return await fn(); } finally { this.#release(); }
    });
    this.chain = p.catch(() => {});
    return p;
  }
}
