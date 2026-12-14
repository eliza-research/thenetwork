import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-cache-reprobe", () => {
  test("db-devpgup-cache-reprobe", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); const body = source.slice(source.indexOf("export async function devPgUp()"), source.indexOf("async function devPgUpUncached")); expect(body).toContain("pg_isready");
    expect(source).toContain("devPgUpCache = undefined"); expect(body).toContain("settled"); expect(body).toContain("if (!devPgUpCache.settled) return devPgUpCache.promise;");
  });
});
