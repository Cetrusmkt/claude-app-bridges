// Hub local (127.0.0.1, TCP, uma mensagem JSON por linha) entre servidores MCP e o plugin dentro do app
// (Blender, Cinema 4D). Mesmo desenho do hub da ponte do Premiere:
//
// - A 1ª instância do servidor MCP que abrir a porta vira "dona" (owner); o plugin do app conecta nela.
// - Instâncias seguintes (outras sessões do Claude) viram "relay": conectam na dona e as chamadas são repassadas.
//   Se a dona sair, a próxima chamada de um relay tenta assumir a porta.
// - Ao conectar, o plugin recebe o arquivo de handlers (hot reload); reloadHandlers() reenvia.
// - Nada sai da máquina: bind em 127.0.0.1 e checagem do endereço remoto.

import net from "node:net";
import fs from "node:fs";

const HOST = "127.0.0.1";

/** Lê linhas JSON de um socket. */
function lineReader(sock, onMsg) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMsg(msg);
    }
  });
}
const send = (sock, msg) => {
  if (sock && !sock.destroyed) sock.write(JSON.stringify(msg) + "\n");
};

export class Hub {
  constructor({ port, appLabel, handlersPath, missingHint, log = () => {} }) {
    this.port = port;
    this.appLabel = appLabel;
    this.handlersPath = handlersPath;
    this.missingHint = missingHint || "";
    this.log = log;
    this.mode = "starting";
    this.app = null; // socket do plugin (modo owner)
    this.appInfo = null;
    this.relays = new Set();
    this.upstream = null; // socket até a dona (modo relay)
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.forwarded = new Map(); // id no app -> {sock, origId}
    this.seq = 1;
  }

  async start() {
    try {
      await this.#listen();
      this.mode = "owner";
      this.log(`hub ${this.appLabel}: dono da porta ${this.port}`);
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
      this.mode = "relay";
      this.log(`hub ${this.appLabel}: porta ${this.port} em uso, modo relay`);
    }
  }

  #listen() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => this.#onConnection(sock));
      srv.once("error", reject);
      srv.listen(this.port, HOST, () => {
        srv.removeListener("error", reject);
        this.server = srv;
        resolve();
      });
    });
  }

  #onConnection(sock) {
    const ra = sock.remoteAddress || "";
    if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(ra)) return sock.destroy();
    let role = null;
    sock.on("error", () => {});
    lineReader(sock, (msg) => {
      if (!role) {
        if (msg.type !== "hello") return sock.destroy();
        role = msg.role;
        if (role === "app") {
          if (this.app && this.app !== sock) try { this.app.destroy(); } catch {}
          this.app = sock;
          this.appInfo = { ...msg, connectedAt: new Date().toISOString() };
          this.log(`hub ${this.appLabel}: app conectado (${msg.app || "?"} ${msg.version || ""})`);
          this.#pushHandlers();
        } else if (role === "relay") {
          this.relays.add(sock);
          send(sock, { type: "hello_ack", app: !!this.app, appInfo: this.appInfo });
        } else sock.destroy();
        return;
      }
      if (role === "app") this.#fromApp(msg);
      else if (role === "relay") this.#fromRelay(sock, msg);
    });
    sock.on("close", () => {
      if (sock === this.app) {
        this.app = null;
        this.log(`hub ${this.appLabel}: app desconectado`);
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`${this.appLabel} desconectou durante a operação`));
          this.pending.delete(id);
        }
        for (const [id, f] of this.forwarded) {
          send(f.sock, { type: "result", id: f.origId, ok: false, error: `${this.appLabel} desconectou durante a operação` });
          this.forwarded.delete(id);
        }
      }
      this.relays.delete(sock);
    });
  }

  #pushHandlers() {
    if (!this.handlersPath || !this.app) return;
    try {
      const source = fs.readFileSync(this.handlersPath, "utf8");
      send(this.app, { type: "load_handlers", source });
    } catch (e) {
      this.log(`hub ${this.appLabel}: falha ao enviar handlers: ${e.message}`);
    }
  }

  #fromApp(msg) {
    if (msg.type === "result") {
      const fw = this.forwarded.get(msg.id);
      if (fw) {
        this.forwarded.delete(msg.id);
        send(fw.sock, { ...msg, id: fw.origId });
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || `erro desconhecido no ${this.appLabel}`));
    } else if (msg.type === "log") {
      this.log(`${this.appLabel}: ${msg.text}`);
    } else if (msg.type === "handlers_loaded") {
      this.log(`hub ${this.appLabel}: handlers carregados (${msg.count} comandos)${msg.error ? ` ERRO: ${msg.error}` : ""}`);
      if (this.appInfo) this.appInfo.handlers = msg;
    } else if (msg.type === "info" && this.appInfo) {
      Object.assign(this.appInfo, msg.info || {});
    }
  }

  #fromRelay(sock, msg) {
    if (msg.type === "reload") {
      this.#pushHandlers();
      return send(sock, { type: "result", id: msg.id, ok: !!this.app, result: { reloaded: !!this.app }, error: this.app ? undefined : this.#missing() });
    }
    if (msg.type !== "call") return;
    if (!this.app) return send(sock, { type: "result", id: msg.id, ok: false, error: this.#missing() });
    const id = `r${this.seq++}`;
    this.forwarded.set(id, { sock, origId: msg.id });
    send(this.app, { type: "call", id, cmd: msg.cmd, args: msg.args });
  }

  #missing() {
    return `${this.appLabel} não está conectado à ponte. ${this.missingHint}`.trim();
  }

  async #ensureUpstream() {
    if (this.upstream && !this.upstream.destroyed) return;
    try {
      await this.#listen();
      this.mode = "owner";
      this.upstream = null;
      this.log(`hub ${this.appLabel}: assumiu a porta (dona anterior saiu)`);
      return;
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
    await new Promise((resolve, reject) => {
      const sock = net.connect(this.port, HOST);
      const t = setTimeout(() => { sock.destroy(); reject(new Error("timeout conectando ao hub dono")); }, 5000);
      sock.on("error", (e) => { clearTimeout(t); reject(e); });
      sock.on("connect", () => send(sock, { type: "hello", role: "relay" }));
      lineReader(sock, (msg) => {
        if (msg.type === "hello_ack") {
          clearTimeout(t);
          this.upstream = sock;
          this.upstreamInfo = msg;
          resolve();
          return;
        }
        if (msg.type === "result") {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(msg.error || "erro desconhecido"));
        }
      });
      sock.on("close", () => {
        if (this.upstream === sock) this.upstream = null;
        for (const [id, p] of this.pending) {
          if (p.via !== "relay") continue;
          clearTimeout(p.timer);
          p.reject(new Error("conexão com o hub dono caiu"));
          this.pending.delete(id);
        }
      });
    });
  }

  /** Chama um comando no app. timeoutMs padrão 120 s. */
  async call(cmd, args = {}, timeoutMs = 120000) {
    if (this.mode === "relay") await this.#ensureUpstream();
    const id = `c${process.pid}_${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.appLabel} não respondeu em ${Math.round(timeoutMs / 1000)} s (${cmd})`));
      }, timeoutMs);
      if (this.mode === "owner") {
        if (!this.app) {
          clearTimeout(timer);
          return reject(new Error(this.#missing()));
        }
        this.pending.set(id, { resolve, reject, timer, via: "owner" });
        send(this.app, { type: "call", id, cmd, args });
      } else {
        this.pending.set(id, { resolve, reject, timer, via: "relay" });
        send(this.upstream, { type: "call", id, cmd, args });
      }
    });
  }

  async reloadHandlers() {
    if (this.mode === "owner") {
      if (!this.app) throw new Error(this.#missing());
      this.#pushHandlers();
      return { reloaded: true, via: "owner" };
    }
    await this.#ensureUpstream();
    const id = `c${process.pid}_${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("sem resposta do hub dono")); }, 10000);
      this.pending.set(id, { resolve, reject, timer, via: "relay" });
      send(this.upstream, { type: "reload", id });
    });
  }

  status() {
    if (this.mode === "owner") return { mode: this.mode, port: this.port, connected: !!this.app, app: this.appInfo };
    return { mode: this.mode, port: this.port, connected: !!this.upstreamInfo?.app, app: this.upstreamInfo?.appInfo || null };
  }
}
