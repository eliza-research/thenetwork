// redactUrls guards every backup/restore error log line (deploy/backup/lib.ts run()).
import { describe, expect, test } from "vitest";
import { redactUrls } from "./lib.ts";

describe("redactUrls", () => {
  test("hides query-parameter and oddly-spelled userinfo passwords", () => {
    // pgEnv accepts ?password= and ?sslpassword=, so an error echoing such a URL must not log them.
    expect(redactUrls("connect postgres://app@db.example.com/app?password=hunter2&sslmode=require failed"))
      .toBe("connect postgres://app@db.example.com/app?password=***&sslmode=require failed");
    expect(redactUrls("postgres://app@db.example.com/app?sslmode=require&sslpassword=keypass"))
      .toBe("postgres://app@db.example.com/app?sslmode=require&sslpassword=***");
    expect(redactUrls("postgres://app:secret@db.example.com/app?password=hunter2&sslpassword=keypass"))
      .toBe("postgres://app:***@db.example.com/app?password=***&sslpassword=***");
    // Case-insensitive scheme, empty user, and a password containing "@" (last "@" ends userinfo).
    expect(redactUrls("POSTGRES://app:secret@db.example.com/app")).toBe("POSTGRES://app:***@db.example.com/app");
    expect(redactUrls("postgres://:secret@db.example.com/app")).toBe("postgres://:***@db.example.com/app");
    expect(redactUrls("postgres://app:p@ss@db.example.com/app")).toBe("postgres://app:***@db.example.com/app");
    // No password: nothing changes, including a port colon and non-secret parameters.
    expect(redactUrls("postgres://app@db.example.com:5432/app?sslmode=require"))
      .toBe("postgres://app@db.example.com:5432/app?sslmode=require");
  });
});
