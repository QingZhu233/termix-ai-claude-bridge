// Copies the Termix CLI's single-file bundle and the termix-mcp bridge next to
// dist/backend.js, so both ship inside the .tmxplug. The CLI bundles its own
// dependencies (keytar is an optional import it does without); termix-mcp is
// plain ESM with no dependencies at all. Runs after termix-plugin build, which
// empties dist first.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const source = require.resolve("@termix-ssh/cli/dist/index.js");
const target = path.resolve("dist/vendor/termix-cli.mjs");

fs.mkdirSync(path.dirname(target), { recursive: true });
fs.copyFileSync(source, target);
console.log(`bundled ${path.relative(process.cwd(), target)}`);

// termix-mcp lives in the same repository, one directory up.
const mcpRoot = path.resolve("..", "termix-mcp");
const mcpTarget = path.resolve("dist/vendor/termix-mcp");
if (fs.existsSync(mcpRoot)) {
  for (const part of ["bin", "src"]) {
    fs.cpSync(path.join(mcpRoot, part), path.join(mcpTarget, part), {
      recursive: true,
    });
  }
  fs.copyFileSync(
    path.join(mcpRoot, "package.json"),
    path.join(mcpTarget, "package.json"),
  );
  console.log(`bundled ${path.relative(process.cwd(), mcpTarget)}`);
}
