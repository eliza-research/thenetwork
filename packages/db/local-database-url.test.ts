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

  test("empty host falls back to the authority; unix socket and ipv6 are local", () => {
    expect(isLocalDatabaseUrl("postgres://localhost:5432/db?host=")).toBe(true);
    expect(isLocalDatabaseUrl("postgres://db.example.com/db?host=")).toBe(false);
    expect(isLocalDatabaseUrl("postgres://user@/db?host=%2Fvar%2Frun%2Fpostgresql")).toBe(true);
    expect(isLocalDatabaseUrl("postgres://[::1]:5432/db")).toBe(true);
    expect(isLocalDatabaseUrl("not a url")).toBe(false);
  });
});
