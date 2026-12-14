import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-checkfilenames-error-escape", () => {
  test("db-checkfilenames-error-escape", () => {
    let message = ""; try { checkMigrationFileNames(["0135_a\nb.sql"]); } catch (error) { message = error instanceof Error ? error.message : String(error); } expect(message).toContain("\\n"); expect(message.split("\n")).toHaveLength(1);
    expect(() => checkMigrationFileNames(["0135_fine.sql"])).not.toThrow();
  });
});
