import { describe, expect, test } from "vitest";
import { checkNumbers } from "../migrate.ts";

describe("db-checknumbers-error-escape", () => {
  test("db-checknumbers-error-escape", () => {
    let message = ""; try { checkNumbers(["0003_a\nb", "0003_c"]); } catch (error) { message = error instanceof Error ? error.message : String(error); } expect(message).toContain("\\n"); expect(message).not.toContain("a\nb");
    expect(() => checkNumbers(["0003_a", "0003_b"])).toThrow(/share the number 0003/);
  });
});
