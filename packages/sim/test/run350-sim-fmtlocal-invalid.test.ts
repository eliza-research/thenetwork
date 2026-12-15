import { describe, expect, test } from "vitest";
import { fmtLocal } from "../src/time.ts";

describe("sim-fmtlocal-invalid", () => {
  test("sim-fmtlocal-invalid", () => {
    { expect(fmtLocal(NaN, "nyc")).toBe(""); expect(fmtLocal(Infinity, "nyc")).toBe(""); }
    { expect(fmtLocal(1e16, "nyc")).toBe(""); expect(fmtLocal(-1e16, "nyc")).toBe(""); }
    { expect(fmtLocal(Date.UTC(2026, 0, 5, 15), "nyc")).toMatch(/^[A-Z][a-z]{2} 1\/5 10:00$/); }
  });
});
