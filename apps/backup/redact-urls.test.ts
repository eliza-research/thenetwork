// redactUrls guards every backup/restore error line: a client error can echo the whole connection
// string, so no spelling of its password may survive into a log.
import { describe, expect, test } from "vitest";
import { redactUrls } from "./lib.ts";

describe("redactUrls", () => {
  test("hides the password in every connection-string spelling", () => {
    const cases: [string, string][] = [
      [
        "connection to postgres://svc:hunter2@db.example.com:5432/network failed",
        "connection to postgres://svc:***@db.example.com:5432/network failed",
      ],
      [
        "postgres://svc@db.example.com/network?sslmode=require&password=hunter2 rejected",
        "postgres://svc@db.example.com/network?sslmode=require&password=*** rejected",
      ],
      ["postgres://:hunter2@db.example.com/network", "postgres://:***@db.example.com/network"],
      [
        "host=db.example.com user=svc password='hunter 2' dbname=network",
        "host=db.example.com user=svc password=*** dbname=network",
      ],
      ["postgresql://svc:hunter2@db.example.com/network?sslpassword=hunter2", "postgresql://svc:***@db.example.com/network?sslpassword=***"],
      ["PostgreSQL://svc:hunter2@db.example.com/network", "PostgreSQL://svc:***@db.example.com/network"],
      [
        "postgres://svc@db.example.com/network?password=hunter2&sslmode=require",
        "postgres://svc@db.example.com/network?password=***&sslmode=require",
      ],
      ["host=db.example.com user=svc password = 'hunter2' sslmode=require", "host=db.example.com user=svc password=*** sslmode=require"],
      ['host=db.example.com password="correct horse" sslmode=require', "host=db.example.com password=*** sslmode=require"],
      ["postgres://admin:p@ssw0rd@db.internal:5432/app", "postgres://admin:***@db.internal:5432/app"],
      ['{"error":"password=hunter2"}', '{"error":"password=***"}'],
    ];
    for (const [input, expected] of cases) expect(redactUrls(input)).toBe(expected);
  });

  test("leaves a password-free line untouched", () => {
    const line = "postgres://db.example.com:5432/net@work";
    expect(redactUrls(line)).toBe(line);
    const plain = "postgres://svc@db.example.com/network?sslmode=require";
    expect(redactUrls(plain)).toBe(plain);
  });
});
