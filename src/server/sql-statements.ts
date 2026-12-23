export type SqlStatement = { sql: string; offset: number; line: number; label: string };

/** Split PostgreSQL scripts, preserving semicolons inside literals, identifiers and procedural bodies. */
export function sqlStatements(source: string): SqlStatement[] {
  const result: SqlStatement[] = [];
  let start = 0,
    first = -1,
    quote = "",
    dollar = "",
    block = 0,
    lineComment = false,
    escaped = false;
  const append = (end: number) => {
    if (first < 0) return;
    const code = source.slice(first, end);
    const label =
      code
        .match(
          /^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(?:TABLE|INDEX|EXTENSION|TYPE|FUNCTION|PROCEDURE|SCHEMA|TRIGGER|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"(?:[^"]|"")+"|[\w.]+)|[A-Za-z]+)/i,
        )?.[0]
        .replace(/\s+/g, " ") || "SQL";
    result.push({
      sql: source.slice(start, end),
      offset: start,
      line: source.slice(0, first).split("\n").length,
      label,
    });
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i],
      next = source[i + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (block) {
      if (char === "/" && next === "*") {
        block++;
        i++;
      } else if (char === "*" && next === "/") {
        block--;
        i++;
      }
      continue;
    }
    if (dollar) {
      if (source.startsWith(dollar, i)) {
        i += dollar.length - 1;
        dollar = "";
      }
      continue;
    }
    if (quote) {
      if (escaped && char === "\\") {
        i++;
        continue;
      }
      if (char === quote) {
        if (next === quote) i++;
        else quote = "";
      }
      continue;
    }
    if (char === "-" && next === "-") {
      lineComment = true;
      i++;
      continue;
    }
    if (char === "/" && next === "*") {
      block = 1;
      i++;
      continue;
    }
    if (char === ";") {
      append(i);
      start = i + 1;
      first = -1;
      continue;
    }
    if (/\s/.test(char!)) continue;
    if (first < 0) first = i;
    if (char === "'" || char === '"') {
      quote = char;
      escaped =
        char === "'" && /[eE]/.test(source[i - 1] || "") && !/[\w$]/.test(source[i - 2] || "");
      continue;
    }
    if (char === "$" && !/[\w$]/.test(source[i - 1] || "")) {
      const tag = source.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
      if (tag) {
        dollar = tag;
        i += tag.length - 1;
      }
    }
  }
  if (quote || dollar || block)
    throw new Error(
      `Unterminated SQL literal or comment near line ${source.slice(0, Math.max(first, 0)).split("\n").length}`,
    );
  append(source.length);
  return result;
}
