import { z } from "zod";
// Matches the installed identity library's supported email parser. This is one address, never a header/list.
const schema = z.email();
export const isAccountEmail = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 320 && schema.safeParse(value).success;
