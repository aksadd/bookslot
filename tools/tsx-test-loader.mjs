// Node test adapter for project TSX when Vite's Windows config loader cannot spawn.
// No browser/layout claims: these tests execute React against JSDOM.
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
const root = path.resolve("src") + path.sep;
registerHooks({
  resolve(specifier, context, next) {
    let candidate;
    if (specifier.startsWith("@/")) candidate = path.resolve("src", specifier.slice(2));
    else if (specifier.startsWith(".") && context.parentURL?.startsWith("file:"))
      candidate = fileURLToPath(new URL(specifier, context.parentURL));
    if (candidate?.startsWith(root)) {
      for (const file of [
        candidate,
        `${candidate}.ts`,
        `${candidate}.tsx`,
        path.join(candidate, "index.ts"),
      ]) {
        if (fs.existsSync(file) && fs.statSync(file).isFile())
          return next(pathToFileURL(file).href, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("file:")) {
      const file = fileURLToPath(url);
      if (file.startsWith(root) && /\.tsx?$/.test(file))
        return {
          format: "module",
          shortCircuit: true,
          source: ts.transpileModule(fs.readFileSync(file, "utf8"), {
            fileName: file,
            compilerOptions: {
              jsx: ts.JsxEmit.ReactJSX,
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
            },
          }).outputText,
        };
    }
    return next(url, context);
  },
});
