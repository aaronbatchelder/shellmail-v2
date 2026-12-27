// scripts/lib/sql.ts
// Statements are built with ? placeholders, so tests can run them through D1's bind, and rendered to literal
// SQL only for the .sql file an operator applies with `wrangler d1 execute --file`.
export type Param = string | number | null;
export interface Stmt {
  sql: string;
  params: Param[];
}

export const stmt = (sql: string, ...params: Param[]): Stmt => ({ sql, params });

export function literal(v: Param): string {
  if (v === null) return "NULL";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number in SQL");
    return String(v);
  }
  // NUL cannot be stored in a SQLite text literal; nothing we copy needs it.
  return `'${v.replace(/\0/g, "").replace(/'/g, "''")}'`;
}

// Our templates never contain a literal "?" or a quoted string with one, so every "?" is a placeholder.
export function render(s: Stmt): string {
  let i = 0;
  const out = s.sql.replace(/\?/g, () => {
    if (i >= s.params.length) throw new Error(`too few params for: ${s.sql}`);
    return literal(s.params[i++]!);
  });
  if (i !== s.params.length) throw new Error(`too many params for: ${s.sql}`);
  return `${out};`;
}

// D1 refuses statements over 100 KB. A text value is split into pieces of at most this many code points
// (4 bytes each at most, so under 80 KB), appended one statement at a time.
export const CHUNK_CODE_POINTS = 20_000;

export function chunks(text: string): string[] {
  const points = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < points.length; i += CHUNK_CODE_POINTS) out.push(points.slice(i, i + CHUNK_CODE_POINTS).join(""));
  return out.length ? out : [""];
}
