import { describe, expect, test } from "vitest";
import { sanitizeProspectFacets } from "../src/externalMatchmaker.ts";
describe("sanitizeProspectFacets duplicate normalised keys", () => {
  test("a padded/cased duplicate does not eat a cap slot", () => {
    const raw: Record<string, unknown> = { Interest: "hiking", " interest ": "cooking" };
    for (let i = 0; i < 28; i++) raw[`slop:free:k${i}`] = `v${i}`;
    raw.activity = "climbing";
    const clean = sanitizeProspectFacets(raw);
    expect(clean.interest).toBe("cooking");
    expect(clean.activity).toBe("climbing");
    expect(Object.keys(clean)).toHaveLength(30);
  });
  test("controls: the cap still bounds distinct keys", () => {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < 35; i++) raw[`slop:free:k${i}`] = `v${i}`;
    expect(Object.keys(sanitizeProspectFacets(raw))).toHaveLength(30);
  });
});
