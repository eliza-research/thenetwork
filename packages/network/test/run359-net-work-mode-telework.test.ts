import { describe, expect, test } from "vitest";
import { normalizeWorkMode, readWorkMode } from "../src/jobs.ts";

describe("net-work-mode-telework", () => {
  test("net-work-mode-telework", () => {
    expect(readWorkMode(normalizeWorkMode("telework role"), false)).toBe("remote");
  });
});
