import { describe, expect, test } from "vitest";
import { normalizeWorkMode, readWorkMode } from "../src/jobs.ts";

describe("work mode synonyms", () => {
  test("telework and virtual normalise to remote", () => {
    expect(readWorkMode(normalizeWorkMode("telework role"), false)).toBe("remote");
    expect(readWorkMode(normalizeWorkMode("fully virtual"), false)).toBe("remote");
    expect(readWorkMode(normalizeWorkMode("hybrid role"), false)).toBe("hybrid");
  });
});
