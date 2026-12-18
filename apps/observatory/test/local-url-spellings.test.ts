import { describe, expect, test } from "vitest";
import { isLocalUrl } from "../db/seed.ts";

describe("isLocalUrl local spellings", () => {
  test("trailing-dot, loopback-range and mapped forms read as local", () => {
    expect(isLocalUrl("postgres://seed@localhost./db")).toBe(true);
    expect(isLocalUrl("postgres://seed@LOCALHOST/db")).toBe(true);
    expect(isLocalUrl("postgres://seed@127.0.0.2/db")).toBe(true);
    expect(isLocalUrl("postgres://seed@127.1/db")).toBe(true);
    expect(isLocalUrl("postgres://seed@[::ffff:127.0.0.1]/db")).toBe(true);
    expect(isLocalUrl("postgres://seed@0.0.0.0/db")).toBe(true);
  });

  test("remote and malformed hosts still read as not local", () => {
    expect(isLocalUrl("postgres://seed@localhost.example.com/db")).toBe(false);
    expect(isLocalUrl("postgres://seed@128.0.0.1/db")).toBe(false);
    expect(isLocalUrl("postgres://seed@127.0.0.256/db")).toBe(false);
    expect(isLocalUrl("postgres://seed@db.example.com/db")).toBe(false);
    expect(isLocalUrl("not a url")).toBe(false);
  });
});
