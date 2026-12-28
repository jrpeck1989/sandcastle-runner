/** Entry point of the bundled Node 24 GitHub Action. `npm run bundle` compiles it into `bundle/action/index.js`. */
import { runActionStage } from "./stages.ts";

const result = await runActionStage({
  cwd: process.cwd(),
  env: process.env,
  writeLog: (chunk) => {
    process.stdout.write(chunk);
  },
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
