/**
 * Pure simulated harness script builder and isolation report verifier.
 * Zero I/O and zero `@ai-hero/sandcastle` imports.
 *
 * Each simulated script reads the prompt from stdin, prints a JSON isolation
 * report naming every visible secret-like environment variable, and then emits
 * realistic harness-specific JSONL output for the requested behaviour.
 */
import { containerVarsFor } from "./credential-guard.ts";
import { getDefaultRegistry, type HarnessId, type HarnessRegistry, type Role } from "./harness-registry.ts";
import { isRecord } from "./primitives.ts";
import type { SandboxAgentSpec } from "./sandbox-runner.ts";
import { SECRET_NAME_ERE } from "./secret-names.ts";

export const BEHAVIOURS = ["ok", "model-unavailable", "auth-error", "provider-error", "malformed", "hang"] as const;
export type SimulationBehaviour = (typeof BEHAVIOURS)[number];

export const SIMULATION_REPORT = "sandcastle.simulation";

export interface SimulatedOutput {
  readonly lines: readonly string[];
  readonly exitCode: number;
}

const json = (value: unknown): string => JSON.stringify(value);

const claudeResult = (isError: boolean, result: string, subtype = isError ? "error_during_execution" : "success") =>
  json({ type: "result", subtype, is_error: isError, result });

export const simulatedOutput = (
  harness: HarnessId,
  behaviour: SimulationBehaviour,
  modelId: string,
  answer: string,
): SimulatedOutput => {
  const unavailable = `model ${modelId} not found or not available to this key`;
  const denied = "authentication failed: invalid API key";
  const overloaded = "upstream overloaded, please retry";

  switch (harness) {
    case "claude-code": {
      const init = json({ type: "system", subtype: "init", model: modelId });
      if (behaviour === "ok") return { lines: [init, claudeResult(false, answer)], exitCode: 0 };
      if (behaviour === "model-unavailable") return { lines: [init, claudeResult(true, unavailable)], exitCode: 1 };
      if (behaviour === "auth-error") return { lines: [claudeResult(true, denied)], exitCode: 1 };
      if (behaviour === "provider-error") return { lines: [init, claudeResult(true, overloaded)], exitCode: 0 };
      return { lines: [init, '{"type":"result","subtype":"success",'], exitCode: 0 };
    }
    case "codex": {
      const start = json({ type: "thread.started", thread_id: "simulated" });
      const message = json({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: answer } });
      const done = json({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
      const failed = (text: string) => json({ type: "turn.failed", error: { message: text } });
      if (behaviour === "ok") return { lines: [start, message, done], exitCode: 0 };
      if (behaviour === "model-unavailable") return { lines: [start, failed(unavailable)], exitCode: 1 };
      if (behaviour === "auth-error") return { lines: [json({ type: "error", message: denied })], exitCode: 1 };
      if (behaviour === "provider-error") return { lines: [start, failed(overloaded)], exitCode: 0 };
      return { lines: [start, `agent said: ${answer}`], exitCode: 0 };
    }
    case "antigravity": {
      const id = "simulated";
      const init = json({ event: "init", conversation_id: id, init: { model: modelId } });
      const result = (status: string, extra: Record<string, unknown>) =>
        json({ event: "result", result: { conversation_id: id, status, response: "", ...extra } });
      const failed = (error: string) => result("ERROR", { error, finished_reason: "error" });
      if (behaviour === "ok") return { lines: [init, result("SUCCESS", { response: answer })], exitCode: 0 };
      if (behaviour === "model-unavailable") return { lines: [failed(unavailable)], exitCode: 1 };
      if (behaviour === "auth-error") return { lines: [init, failed(denied)], exitCode: 3 };
      if (behaviour === "provider-error") return { lines: [init, failed(overloaded)], exitCode: 3 };
      return { lines: [init, "<html>502 Bad Gateway</html>"], exitCode: 0 };
    }
    case "opencode": {
      const start = json({ type: "step_start", sessionID: "simulated" });
      const text = json({ type: "text", part: { text: answer } });
      const finish = json({ type: "step_finish", part: { model: modelId } });
      const failed = (message: string) => json({ type: "error", error: { message } });
      if (behaviour === "ok") return { lines: [start, text, finish], exitCode: 0 };
      if (behaviour === "model-unavailable") return { lines: [start, failed(unavailable)], exitCode: 1 };
      if (behaviour === "auth-error") return { lines: [start, failed(denied)], exitCode: 1 };
      if (behaviour === "provider-error") return { lines: [start, failed(overloaded)], exitCode: 0 };
      return { lines: [start, "not-valid-opencode-json"], exitCode: 0 };
    }
  }
};

export const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export interface SimulatedClientOptions {
  readonly harness: HarnessId;
  readonly role: Role;
  readonly modelId: string;
  readonly behaviour: SimulationBehaviour;
  readonly answer: string;
  readonly env: Readonly<Record<string, string>>;
}

export const simulationReportSteps = (harness: HarnessId, role: Role): string[] => [
  "set -u",
  "prompt=$(cat)",
  'bytes=$(printf %s "$prompt" | wc -c | tr -d " ")',
  `case "$prompt" in *${shellQuote(`Role: ${role}`)}*) role_ok=yes ;; *) role_ok=no ;; esac`,
  'if [ -f AGENTS.md ]; then instructions=yes; else instructions=no; fi',
  `names=$(env | cut -d= -f1 | grep -E -i ${shellQuote(`${SECRET_NAME_ERE}|^GH_|^GITHUB_`)} | sort | paste -s -d, - || true)`,
  `printf '{"type":"${SIMULATION_REPORT}","harness":"${harness}","promptBytes":%s,"promptRole":"%s","repoInstructions":"%s","visibleSecretNames":"%s"}\\n' "$bytes" "$role_ok" "$instructions" "$names"`,
];

export const simulatedClientScript = (options: SimulatedClientOptions): string => {
  const { harness, role, modelId, behaviour, answer } = options;
  const report = simulationReportSteps(harness, role);
  if (behaviour === "hang") return [...report, "sleep 600"].join("\n");
  const { lines, exitCode } = simulatedOutput(harness, behaviour, modelId, answer);
  return [...report, ...lines.map((line) => `printf '%s\\n' ${shellQuote(line)}`), `exit ${exitCode}`].join("\n");
};

/** Returns a pure `SandboxAgentSpec` (command variant) for running a simulated harness. */
export const simulatedClientCommand = (options: SimulatedClientOptions): Extract<SandboxAgentSpec, { kind: "command" }> => ({
  kind: "command",
  name: `simulated-${options.harness}`,
  command: simulatedClientScript(options),
  env: { ...options.env },
});

export interface SimulationReport {
  readonly harness: string;
  readonly promptBytes: number;
  readonly promptRole: string;
  readonly repoInstructions: string;
  readonly visibleSecretNames: readonly string[];
}

export const readSimulationReport = (lines: readonly string[]): SimulationReport | undefined => {
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value) || value.type !== SIMULATION_REPORT) continue;
      const names = typeof value.visibleSecretNames === "string" ? value.visibleSecretNames : "";
      return {
        harness: String(value.harness),
        promptBytes: Number(value.promptBytes),
        promptRole: String(value.promptRole),
        repoInstructions: String(value.repoInstructions),
        visibleSecretNames: names === "" ? [] : names.split(","),
      };
    } catch {
      // Non-JSON line.
    }
  }
  return undefined;
};

export type ReportCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: "credential-leak" | "harness-check"; readonly detail: string };

export const checkSimulationReport = (
  harness: HarnessId,
  report: SimulationReport | undefined,
  prompt: string,
  registry: HarnessRegistry = getDefaultRegistry(),
): ReportCheck => {
  const promptBytes = Buffer.byteLength(prompt.replace(/\n+$/, ""), "utf8");
  if (report === undefined) {
    return { ok: false, failure: "harness-check", detail: "the simulated harness printed no isolation report" };
  }
  const allowed = containerVarsFor(harness, registry);
  const expected = allowed.join(" or ");
  const names = [...report.visibleSecretNames].sort();
  if (names.length !== 1 || !allowed.includes(names[0] ?? "")) {
    return {
      ok: false,
      failure: "credential-leak",
      detail: `expected only ${expected} in the container but saw: ${names.length === 0 ? "nothing" : names.join(", ")}`,
    };
  }
  if (report.promptBytes !== promptBytes || report.promptRole !== "yes") {
    return { ok: false, failure: "harness-check", detail: "the role prompt did not arrive intact on standard input" };
  }
  if (report.repoInstructions !== "yes") {
    return { ok: false, failure: "harness-check", detail: "AGENTS.md was not in the harness working directory" };
  }
  return { ok: true };
};
