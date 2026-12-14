import { describe, expect, test } from "vitest";
import { configuredPostgresPort, localPostgresPort, validLocalPostgresPort } from "./preflight.ts";

describe("observatory Postgres port parsing", () => {
  test("hex, exponent, fractional and signed spellings are not ports", () => {
    for (const raw of ["0xD431", "5.439e4", "54339.5", "+54339", "54_339", "54339abc"]) {
      const env = { OBSERVATORY_PG_PORT: raw };
      expect(validLocalPostgresPort(configuredPostgresPort(env))).toBe(false);
      expect(localPostgresPort(env)).toBeUndefined();
    }
  });

  test("plain decimal ports and the default are kept", () => {
    expect(configuredPostgresPort({ OBSERVATORY_PG_PORT: "54340" })).toBe(54340);
    expect(configuredPostgresPort({ OBSERVATORY_PG_PORT: " 054340 " })).toBe(54340);
    expect(configuredPostgresPort({})).toBe(54339);
    expect(localPostgresPort({ OBSERVATORY_PG_PORT: "54340" })).toBe(54340);
    expect(localPostgresPort({})).toBe(54339);
  });
});
