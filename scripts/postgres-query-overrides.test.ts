import { describe, expect, it } from "vitest";
import { assertLocalDevPostgresUrl } from "./lib/emulate-stack.ts";

const env = { OBSERVATORY_PG_PORT: "54341" };
const base = "postgres://dev@localhost:54341/network";

describe("assertLocalDevPostgresUrl query overrides", () => {
  it("refuses query parameters that move the port or database", () => {
    for (const url of [
      `${base}?port=5432`,
      `${base}?PORT=54341`,
      `${base}?dbname=prod`,
      `${base}?DBNAME=network`,
      `${base}?%70ort=5432`,
      `${base}?sslmode=require&port=5432`,
      `${base}?port=54341&port=5432`,
    ]) {
      expect(() => assertLocalDevPostgresUrl(url, env), url).toThrow(/override/i);
    }
  });

  it("keeps harmless query parameters and the existing host override refusal", () => {
    expect(assertLocalDevPostgresUrl(`${base}?sslmode=require&application_name=emulate`, env).pathname)
      .toBe("/network");
    expect(() => assertLocalDevPostgresUrl(`${base}?host=prod.db.internal`, env)).toThrow(/override/i);
    expect(() => assertLocalDevPostgresUrl(`${base}?HOSTADDR=203.0.113.10`, env)).toThrow(/override/i);
  });
});
