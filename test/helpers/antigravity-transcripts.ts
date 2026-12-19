import { readFileSync } from "node:fs";

/**
 * Real `agy` 1.6.0 output, captured through the adapter's own command, with IDs
 * replaced and the tool list emptied. `swapped-model` came from a local stand-in
 * for the Gemini API that claimed a different model had answered.
 */
export type AntigravityTranscript =
  | "probe"
  | "review"
  | "implement"
  | "schema-retry"
  | "bad-model"
  | "bad-key"
  | "print-timeout"
  | "denied-tool"
  | "swapped-model";

export const antigravityTranscript = (name: AntigravityTranscript): readonly string[] =>
  readFileSync(new URL(`../fixtures/antigravity-1.6/${name}.txt`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line !== "");
