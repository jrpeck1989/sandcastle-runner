/**
 * Bounded preflight probe prompt template and builder.
 * Every harness receives the same bounded prompt on stdin pointing at AGENTS.md.
 */
import type { Role } from "./harness-registry.ts";

export const PROBE_ANSWER = "SANDCASTLE-PREFLIGHT-OK";
export const MAX_PROMPT_BYTES = 4_096;

export const DEFAULT_PROBE_PROMPT_TEMPLATE = [
  "Role: {{ROLE}}",
  "",
  "This is a runner preflight check, not a task. Follow the repository",
  "instructions in AGENTS.md, but do not read, change, commit, or push any file,",
  "and do not run any tool or command.",
  "",
  "Reply with exactly this line and nothing else:",
  "",
  PROBE_ANSWER,
].join("\n");

export const buildProbePrompt = (role: Role, template = DEFAULT_PROBE_PROMPT_TEMPLATE): string => {
  if (!template.includes("{{ROLE}}")) throw new Error("Preflight prompt template must contain {{ROLE}}.");
  if (!template.includes(PROBE_ANSWER)) throw new Error(`Preflight prompt template must ask for ${PROBE_ANSWER}.`);
  if (!template.includes("AGENTS.md")) throw new Error("Preflight prompt template must point at AGENTS.md.");
  const prompt = template.replaceAll("{{ROLE}}", role);
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > MAX_PROMPT_BYTES) {
    throw new Error(`The preflight prompt is ${bytes} bytes; the limit is ${MAX_PROMPT_BYTES}.`);
  }
  return prompt;
};
