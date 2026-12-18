// Log simples em arquivo + stderr (stdout é do protocolo MCP e não pode receber texto solto).
import fs from "node:fs";
import path from "node:path";

export function makeLogger(file) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
  return function log(text) {
    const line = `${new Date().toISOString()} [${process.pid}] ${text}\n`;
    try { fs.appendFileSync(file, line); } catch {}
    process.stderr.write(line);
  };
}
