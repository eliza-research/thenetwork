import { describe, expect, test } from "vitest";
import { readWorkMode } from "../src/jobs.ts";

describe("net-work-mode-distributed", () => {
  test("net-work-mode-distributed", () => {
    expect(readWorkMode("fully distributed team", false)).toBe("remote");
    expect(readWorkMode("home-based role", false)).toBe("remote");
    expect(readWorkMode("onsite in Brooklyn", false)).toBe("onsite");
  });
});
