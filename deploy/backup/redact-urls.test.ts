import { describe, expect, it } from "vitest";
import { redactUrls } from "./lib.ts";

describe("redactUrls", () => {
  it("hides a password that itself contains @", () => {
    expect(redactUrls("connect postgres://user:p@ss@db.example:5432/app failed"))
      .toBe("connect postgres://user:***@db.example:5432/app failed");
  });
  it("still hides a plain password and leaves a passwordless URL alone", () => {
    expect(redactUrls("postgresql://user:secret@db.example/app")).toBe("postgresql://user:***@db.example/app");
    expect(redactUrls("postgres://db.example/app")).toBe("postgres://db.example/app");
  });
});
