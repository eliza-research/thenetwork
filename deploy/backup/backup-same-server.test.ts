import { describe, expect, test } from "vitest";
import { sameServer } from "./lib.ts";

describe("sameServer", () => {
  test("a localhost subdomain is the loopback server", () => {
    expect(sameServer({ host: "db.localhost", port: "5432" }, { host: "127.0.0.1", port: "" })).toBe(true);
    expect(sameServer({ host: "db.localhost.", port: "5432" }, { host: "localhost", port: "5432" })).toBe(true);
    expect(sameServer({ host: "db.example.com", port: "5432" }, { host: "localhost", port: "5432" })).toBe(false);
  });
});
