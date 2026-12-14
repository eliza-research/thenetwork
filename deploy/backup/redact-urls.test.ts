import { describe, expect, test } from "vitest";
import { redactUrls } from "./lib.ts";

describe("redactUrls", () => {
  test("a password with an at sign or an upper-case scheme is still hidden", () => {
    expect(redactUrls("connect postgres://svc:p@ss@db.example.test:5432/app failed"))
      .toBe("connect postgres://svc:***@db.example.test:5432/app failed");
    expect(redactUrls("connect POSTGRESQL://svc:secret@db.example.test/app failed"))
      .toBe("connect POSTGRESQL://svc:***@db.example.test/app failed");
    expect(redactUrls("connect postgres://svc@db.example.test/app?sslmode=require&password=secret failed"))
      .toBe("connect postgres://svc@db.example.test/app?sslmode=require&password=*** failed");
  });

  test("plain urls and text pass through", () => {
    expect(redactUrls("connect postgres://svc:secret@db.example.test/app failed"))
      .toBe("connect postgres://svc:***@db.example.test/app failed");
    expect(redactUrls("no url here")).toBe("no url here");
  });
});
