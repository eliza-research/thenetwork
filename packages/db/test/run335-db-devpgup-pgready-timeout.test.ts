import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-pgready-timeout", () => {
  test("db-devpgup-pgready-timeout", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("await sh([pgBin(\"pg_isready\"), \"-h\", \"localhost\", \"-p\", String(DEV_PG_PORT), \"-U\", DEV_PG_USER, \"-t\", \"5\"], true)");
    expect(source).toContain("pg_isready");
  });
});
