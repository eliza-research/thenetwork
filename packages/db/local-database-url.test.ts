import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { databaseUrlHosts, isLocalDatabaseUrl } from "./local-database-url.ts";

describe("local database URL guard", () => {
  test("reads the host parameter over the authority host", () => {
    expect(isLocalDatabaseUrl("postgres://localhost:5432/db?host=db.example.com")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://db.example.com/db?host=localhost")).toBe(true);
    expect(databaseUrlHosts("postgres://localhost/db?host=db.example.com")).toEqual(["db.example.com"]);
  });

  test("the last host parameter wins", () => {
    expect(isLocalDatabaseUrl("postgres://localhost/db?host=db.example.com&host=127.0.0.1")).toBe(true);
    expect(isLocalDatabaseUrl("postgres://localhost/db?host=127.0.0.1&host=db.example.com")).toBe(false);
  });

  test("every comma-separated host must be local, ports stripped", () => {
    expect(isLocalDatabaseUrl("postgres://localhost/db?host=localhost:5432,127.0.0.1:5433")).toBe(true);
    expect(isLocalDatabaseUrl("postgres://localhost/db?host=localhost,db.example.com:5432")).toBe(false);
    expect(databaseUrlHosts("postgres://localhost/db?host=[::1]:5432,localhost")).toEqual(["::1", "localhost"]);
  });

  test("empty host falls back to the authority; ipv6 is local", () => {
    expect(isLocalDatabaseUrl("postgres://localhost:5432/db?host=")).toBe(true);
    expect(isLocalDatabaseUrl("postgres://db.example.com/db?host=")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://[::1]:5432/db")).toBe(true);
    expect(isLocalDatabaseUrl("not a url")).toBe(false);
  });

  test("empty authority and hostaddr are refused", () => {
    expect(isLocalDatabaseUrl("postgres://user@/db")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://user@/db?host=localhost")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://user@/db?host=%2Fvar%2Frun%2Fpostgresql")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://localhost/db?hostaddr=203.0.113.7")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://localhost/db?hostaddr=127.0.0.1")).toBe(false);
  });

  test("the real migrate CLI refuses a host parameter that points remotely", () => {
    const repo = resolve(import.meta.dirname, "../..");
    const run = spawnSync(
      process.execPath,
      ["--import", "tsx", "packages/db/migrate.ts", "--url", "postgres://localhost:5432/db?host=db.example.com"],
      { cwd: repo, encoding: "utf8", timeout: 60_000 },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("refusing to migrate non-local database db.example.com");
  }, 90_000);
});
