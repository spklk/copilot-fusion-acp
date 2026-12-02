#!/usr/bin/env node
// Shows what an adapter session loads from COPILOT_HOME and the workspace: instruction files,
// registered hooks, skills and MCP servers, with the adapter's own session options, and checks them.
//   --expect-instructions <path>  an instruction file the session must load (repeatable)
//   --expect-hook <file name>     an enabled preToolUse hook file that must be registered (repeatable)
//   --min-skills <n>              how many skills from outside the CLI's built-ins must load
//   --probe denied|allowed        hands a fixed, inert shell command to the session's tool dispatch
//     without a model turn. `denied` sends account-guard's self-test marker and passes only on
//     account-guard's own denial; `allowed` sends `true` and passes only when no hook denied it and
//     the session reports that it has no shell tool, so nothing ran. Permission requests are refused.
// With COPILOT_FUSION_NO_TOOLS=1 the session is built as the adapter's no-tools sessions are, without
// config discovery; the expectations are skipped and the probe must find no shell tool.
// Usage: npm run check-config -- [--cwd <dir>] [checks…] [--json]
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { configOptions } from "../adapter.mjs";
import { copilotClient, copilotHome, extendPath } from "../copilot-setup.mjs";

const { values } = parseArgs({
  options: {
    cwd: { type: "string", default: process.cwd() },
    probe: { type: "string" },
    "expect-instructions": { type: "string", multiple: true, default: [] },
    "expect-hook": { type: "string", multiple: true, default: [] },
    "min-skills": { type: "string" },
    json: { type: "boolean", default: false },
  },
});
if (values.probe && !["denied", "allowed"].includes(values.probe)) {
  console.error("--probe must be denied or allowed");
  process.exit(2);
}
const SHELL_TOOL = /bash|shell|powershell|terminal|exec/i;
const PROBES = { denied: "echo account-guard-selftest-deny", allowed: "true" };

extendPath();
const client = copilotClient();
// The adapter's COPILOT_FUSION_NO_TOOLS mode turns config discovery off, so the check uses the same options.
const noTools = process.env.COPILOT_FUSION_NO_TOOLS === "1";
const report = { home: copilotHome(), cwd: values.cwd, noTools, failures: [] };
const fail = (message) => report.failures.push(message);
try {
  await client.start();
  const hooks = await client.rpc.hooks.discover({ projectPaths: [values.cwd] });
  report.hooks = hooks.hooks.filter((h) => h.enabled).map((h) => `${h.hookType}: ${h.source}`);
  if (hooks.errors?.length) report.hookErrors = hooks.errors;
  for (const name of noTools ? [] : values["expect-hook"]) {
    if (!hooks.hooks.some((h) => h.enabled && h.hookType === "preToolUse" && basename(h.source ?? "") === name)) {
      fail(`no enabled preToolUse hook from ${name}`);
    }
  }
  const session = await client.createSession({
    workingDirectory: values.cwd,
    sessionLifecycleMode: "per-turn",
    ...configOptions(noTools),
    permissions: { mode: "manual", onRequest: async () => ({ kind: "reject", feedback: "check-config never approves" }) },
  });
  try {
    const sources = await session.rpc.instructions.getSources();
    report.instructions = (sources.sources ?? sources).map((s) => s.sourcePath ?? s.path ?? s.id);
    for (const path of noTools ? [] : values["expect-instructions"]) {
      if (!report.instructions.includes(path)) fail(`instruction file not loaded: ${path}`);
    }
    const skills = (await session.rpc.skills.list()).skills ?? [];
    report.skills = skills.length;
    report.ownSkills = skills.filter((s) => (s.source ?? s.origin) !== "builtin").length;
    if (!noTools && values["min-skills"] && report.ownSkills < Number(values["min-skills"])) {
      fail(`only ${report.ownSkills} non-built-in skills loaded, expected at least ${values["min-skills"]}`);
    }
    try {
      const mcp = await session.rpc.mcp.list();
      report.mcpServers = (mcp.servers ?? mcp).map((s) => `${s.name ?? s.id}${s.status ? ` (${s.status})` : ""}`);
    } catch {}
    if (noTools) {
      // A refused probe proves nothing here (this script refuses every permission request), so the
      // session's own tool list must show that no shell tool is available.
      await session.rpc.tools.initializeAndValidate();
      const { tools } = await session.rpc.tools.getCurrentMetadata();
      report.tools = tools?.map((tool) => tool.namespacedName ?? tool.name) ?? null;
      if (!tools) fail("the session didn't report its tools, so a no-tools session can't be confirmed");
      else if (tools.some((tool) => SHELL_TOOL.test(`${tool.name} ${tool.namespacedName ?? ""}`))) {
        fail(`a no-tools session has a shell tool: ${report.tools.join(", ")}`);
      }
    } else if (values.probe) {
      try {
        const result = await session.rpc.tools.execute({ name: "bash", arguments: { command: PROBES[values.probe], description: "config check" } });
        report.probe = { resultType: result.resultType, text: String(result.textResultForLlm ?? result.error ?? "").slice(0, 300) };
      } catch (error) {
        report.probe = { resultType: "error", text: error.message.slice(0, 300) };
      }
      const { resultType, text } = report.probe;
      if (values.probe === "denied" && !(resultType === "denied" && text.includes("account-guard self-test"))) {
        fail("the probe was not denied by account-guard");
      } else if (values.probe === "allowed" && !(resultType !== "denied" && /does not exist/i.test(text))) {
        fail("the probe was denied, or the session reported something other than having no shell tool");
      }
    }
  } finally {
    const id = session.sessionId;
    await session.disconnect?.();
    await client.deleteSession(id).catch(() => {});
  }
} catch (error) {
  fail(`error: ${error.message}`);
} finally {
  await client.stop().catch(() => {});
}

const ok = report.failures.length === 0;
if (values.json) console.log(JSON.stringify({ ok, ...report }, null, 2));
else {
  console.log(`COPILOT_HOME: ${report.home}`);
  if (report.instructions) console.log(`instructions (${report.instructions.length}):\n${report.instructions.map((s) => `  ${s}`).join("\n")}`);
  if (report.hooks) console.log(`hooks (${report.hooks.length}):\n${report.hooks.map((s) => `  ${s}`).join("\n")}`);
  if (report.skills !== undefined) console.log(`skills: ${report.skills} (${report.ownSkills} not built in)`);
  if (report.mcpServers) console.log(`MCP servers: ${report.mcpServers.join(", ") || "none"}`);
  if (report.tools) console.log(`tools: ${report.tools.join(", ") || "none"}`);
  if (report.probe) console.log(`probe: ${report.probe.resultType}${report.probe.text ? ` (${report.probe.text})` : ""}`);
  for (const failure of report.failures) console.log(`FAIL ${failure}`);
  console.log(ok ? "ok" : "checks failed");
}
process.exit(ok ? 0 : 1);
