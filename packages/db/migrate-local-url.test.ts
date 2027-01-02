import { describe, expect, test } from "vitest";
import { isLocalMigrateUrl } from "./migrate.ts";

describe("isLocalMigrateUrl", () => {
  test("a loopback authority with no endpoint override is local", () => {
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app")).toBe(true);
    expect(isLocalMigrateUrl("postgres://u:p@127.0.0.1:5432/app?sslmode=require")).toBe(true);
    expect(isLocalMigrateUrl("postgres://u:p@[::1]:5432/app")).toBe(true);
  });

  test("a query override naming another endpoint is not the local database the hostname claims", () => {
    // The CLI guard reads only the authority; libpq-style parameters such as
    // ?host= (honoured by pgEnv for the backup tools) point the connection
    // somewhere else, so a localhost hostname must not approve them.
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app?host=db.example.com")).toBe(false);
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app?hostaddr=203.0.113.9")).toBe(false);
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app?port=6543")).toBe(false);
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app?dbname=prod")).toBe(false);
    expect(isLocalMigrateUrl("postgres://u:p@localhost:5432/app?service=prod")).toBe(false);
  });

  test("a non-loopback or malformed URL is not local", () => {
    expect(isLocalMigrateUrl("postgres://u:p@db.example.com:5432/app")).toBe(false);
    expect(isLocalMigrateUrl("not a url")).toBe(false);
  });
});
