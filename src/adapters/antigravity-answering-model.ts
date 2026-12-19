/**
 * Reads the model Gemini says answered from `agy`'s own conversation store.
 *
 * `agy` 1.6 does not print the served model, but it records the `modelVersion`
 * of every Gemini reply in `~/.gemini/antigravity-cli/conversations/<id>.db`:
 * SQLite table `gen_metadata`, protobuf field 1 (the generation), field 19
 * (`response_model`). Field 3.28 of the same row is the model `agy` requested,
 * which is an echo and must not be used.
 *
 * The store is undocumented and belongs to the pinned `agy`. Every problem is
 * reported as an unread model, which fails verification; nothing falls back to
 * the requested model. Recheck this file whenever the `agy` pin moves.
 */
import { ANTIGRAVITY_MODEL_EVENT } from "../core/antigravity-stream.ts";
import { shellQuote } from "./shell-quote.ts";

/**
 * Plain CommonJS for `node -e`, run inside the sandbox. Its argument is the Unix
 * time the run started, so conversations left by earlier runs are ignored.
 */
export const ANSWERING_MODEL_READER = `
const emit = (fields) => console.log(JSON.stringify({ event: ${JSON.stringify(ANTIGRAVITY_MODEL_EVENT)}, ...fields }));
const varint = (bytes, at) => {
  let value = 0, scale = 1, i = at, byte;
  do {
    if (i >= bytes.length) throw new Error("truncated record");
    byte = bytes[i++];
    value += (byte & 127) * scale;
    scale *= 128;
  } while (byte > 127);
  return [value, i];
};
const fields = (bytes, wanted) => {
  const found = [];
  let i = 0, key, size;
  while (i < bytes.length) {
    [key, i] = varint(bytes, i);
    const wire = key % 8;
    if (wire === 0) { [, i] = varint(bytes, i); continue; }
    if (wire === 1) size = 8;
    else if (wire === 5) size = 4;
    else if (wire === 2) [size, i] = varint(bytes, i);
    else throw new Error("unknown record format");
    if (i + size > bytes.length) throw new Error("truncated record");
    if (wire === 2 && Math.floor(key / 8) === wanted) found.push(bytes.subarray(i, i + size));
    i += size;
  }
  return found;
};
try {
  const { existsSync, readdirSync, statSync } = require("node:fs");
  const { join } = require("node:path");
  const { DatabaseSync } = require("node:sqlite");
  const since = Number(process.argv[1]) * 1000;
  const dir = join(require("node:os").homedir(), ".gemini/antigravity-cli/conversations");
  const touched = (path) => existsSync(path) && statSync(path).mtimeMs >= since;
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".db"))) {
    const path = join(dir, name);
    if (!touched(path) && !touched(path + "-wal")) continue;
    const conversation_id = name.slice(0, -3);
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      const models = db.prepare("SELECT data FROM gen_metadata ORDER BY idx").all()
        .flatMap((row) => fields(row.data, 1))
        .flatMap((generation) => fields(generation, 19))
        .map((model) => Buffer.from(model).toString("utf8"));
      db.close();
      emit({ conversation_id, models: [...new Set(models)] });
    } catch (error) {
      emit({ conversation_id, error: "could not read the agy conversation store: " + error.message });
    }
  }
} catch (error) {
  emit({ error: "could not read the agy conversation store: " + error.message });
}
`.trim();

const NODE_MISSING = JSON.stringify({
  event: ANTIGRAVITY_MODEL_EVENT,
  error: "Node.js is not installed in the sandbox image, so the agy conversation store cannot be read",
});

/** Wraps an `agy` command so it also reports the answering model, keeping `agy`'s exit code. */
export const withAnsweringModelReport = (agyCommand: string): string =>
  [
    "agy_started=$(date +%s); agy_exit=0",
    `${agyCommand} || agy_exit=$?`,
    `if command -v node >/dev/null 2>&1; then node --no-warnings -e ${shellQuote(ANSWERING_MODEL_READER)} "$agy_started" </dev/null; else echo ${shellQuote(NODE_MISSING)}; fi`,
    'exit "$agy_exit"',
  ].join("\n");
