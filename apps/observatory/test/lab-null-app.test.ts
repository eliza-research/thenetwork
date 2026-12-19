import { describe, expect, test } from "vitest";
import { validateLab } from "../src/lab.ts";

describe("validateLab app", () => {
  test("an explicit null app is refused instead of silently running the default app", () => {
    const base = { arms: ["consent"], seeds: [1], days: 1 };
    expect(validateLab({ ...base, app: null })).toMatch(/^app must be one of /);
    expect(validateLab(base)).toMatchObject({ app: "ntwrk" });
    expect(validateLab({ ...base, app: "love" })).toMatchObject({ app: "love" });
  });
});
