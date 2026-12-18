// Utilitários dos testes e2e: cliente MCP para um servidor da ponte + relatório.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";

export async function startClient(serverPath, env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, ...env }, stderr: "ignore" });
  const client = new Client({ name: "e2e", version: "0.1.0" });
  await client.connect(transport);
  const report = { steps: [], checks: [] };
  const text = (r) => r.content.find((c) => c.type === "text")?.text || "";
  async function call(name, args = {}) {
    const t0 = Date.now();
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 1800000 });
    const ms = Date.now() - t0;
    report.steps.push({ tool: name, ms, isError: !!r.isError, out: text(r).slice(0, 1500) });
    console.log(`${r.isError ? "✗" : "✓"} ${name} (${ms} ms)`);
    if (r.isError) throw new Error(`${name}: ${text(r)}`);
    let json = null;
    try { json = JSON.parse(text(r)); } catch {}
    return { json, raw: r, images: r.content.filter((c) => c.type === "image") };
  }
  async function callFails(name, args, pattern) {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 1800000 });
    const t = text(r);
    report.steps.push({ tool: name, expectedError: true, isError: !!r.isError, out: t.slice(0, 800) });
    const good = !!r.isError && (!pattern || pattern.test(t));
    console.log(`${good ? "✓ (recusou)" : "✗ (não recusou como esperado)"} ${name}: ${t.slice(0, 160).replace(/\n/g, " ")}`);
    return good;
  }
  function check(name, cond, detail) {
    report.checks.push({ name, ok: !!cond, detail });
    console.log(`${cond ? "  ✔" : "  ✘"} ${name}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
  function finish(file) {
    const failed = report.checks.filter((c) => !c.ok).length;
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(`\n${report.checks.length - failed}/${report.checks.length} checagens OK. Relatório: ${file}`);
    return failed;
  }
  return { client, call, callFails, check, finish, report };
}
