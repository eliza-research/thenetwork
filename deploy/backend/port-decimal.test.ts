import { describe, expect, test } from "vitest";
import { loadConfig } from "./backend.ts";

const base = { PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" };

describe("loadConfig port and timing numbers", () => {
  test("a port written in another notation is refused, not reinterpreted", () => {
    for (const port of ["0x2236", "1e3", "+8790", "8790.0", "0b101"]) {
      expect(() => loadConfig({ ...base, PORT: port })).toThrow(/PORT must be a port number/);
    }
    expect(() => loadConfig({ ...base, TICK_MS: "0xea60" })).toThrow(/TICK_MS must be a whole number/);
    expect(() => loadConfig(base, ["--port", "0x2236"])).toThrow(/PORT must be a port number/);
  });

  test("plain decimal values still read, padded or not", () => {
    expect(loadConfig({ ...base, PORT: "8791" }).port).toBe(8791);
    expect(loadConfig({ ...base, PORT: " 8792 " }).port).toBe(8792);
    expect(loadConfig(base, ["--port", "8793"]).port).toBe(8793);
    expect(loadConfig({ ...base, TICK_MS: "60000" }).tickMs).toBe(60000);
  });
});
