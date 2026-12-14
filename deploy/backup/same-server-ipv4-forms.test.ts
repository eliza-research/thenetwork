import { describe, expect, test } from "vitest";
import { sameServer } from "./lib.ts";

describe("sameServer IPv4 spellings", () => {
  test("octal, hex and shorthand loopback spellings name the loopback server", () => {
    const local = { host: "127.0.0.1", port: "5432" };
    for (const host of ["0177.0.0.1", "0x7f.0.0.1", "127.1", "2130706433", "0x7f000001", "017700000001"]) {
      expect(sameServer({ host, port: "5432" }, local)).toBe(true);
    }
    expect(sameServer({ host: "0300.0250.0.1", port: "5432" }, { host: "192.168.0.1", port: "5432" })).toBe(true);
    expect(sameServer({ host: "192.168.1", port: "5432" }, { host: "192.168.0.1", port: "5432" })).toBe(true);
  });

  test("different or malformed addresses stay different", () => {
    const local = { host: "127.0.0.1", port: "5432" };
    for (const host of ["0300.0.0.1", "128.1", "127.0.0.256", "127.0.1.0.1", "0x100000000", "08.0.0.1"]) {
      expect(sameServer({ host, port: "5432" }, local)).toBe(false);
    }
    expect(sameServer({ host: "db.example.com", port: "5432" }, local)).toBe(false);
  });
});
