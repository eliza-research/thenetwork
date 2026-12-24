import { describe, expect, test } from "vitest";
import { pgEnv } from "./backup.ts";

describe("pgEnv URI query decoding", () => {
  test("a plus in a query value is a literal plus, not a space", () => {
    const env = pgEnv("postgres://db.example/app?user=alice+ops&password=a+b%20c&dbname=my+db&options=-cstatement_timeout%3D5s+--x");
    expect(env.PGUSER).toBe("alice+ops");
    expect(env.PGPASSWORD).toBe("a+b c");
    expect(env.PGDATABASE).toBe("my+db");
    expect(env.PGOPTIONS).toBe("-cstatement_timeout=5s+--x");
  });

  test("percent-encoded plus and space still decode", () => {
    const env = pgEnv("postgres://alice:p%2Bq%20r@db.example/my%20db?sslmode=require");
    expect(env.PGPASSWORD).toBe("p+q r");
    expect(env.PGDATABASE).toBe("my db");
    expect(env.PGSSLMODE).toBe("require");
  });
});
