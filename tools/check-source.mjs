// Syntax check only; never substitutes for project typechecking/build/tests.
// Pass an existing TypeScript installation when project dependencies are unavailable.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require(process.argv[2] || "typescript");
const files = fs
  .readdirSync("src", { recursive: true })
  .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts"));
const errors = [];
for (const file of files) {
  const result = ts.transpileModule(fs.readFileSync(`src/${file}`, "utf8"), {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  for (const diagnostic of result.diagnostics ?? []) {
    if (diagnostic.category === ts.DiagnosticCategory.Error)
      errors.push(`${file}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
  }
}
console.log(JSON.stringify({ syntaxCheckedFiles: files.length, errors }, null, 2));
process.exitCode = errors.length ? 1 : 0;
