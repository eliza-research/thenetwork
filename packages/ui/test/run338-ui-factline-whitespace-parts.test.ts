import { describe, expect, test } from "vitest";
import { FactLine } from "../src/components/console/FactLine.tsx";

describe("ui-factline-whitespace-parts", () => {
  test("ui-factline-whitespace-parts", () => {
    expect(FactLine({ parts: ["   ", "\t"] })).toBeNull(); const out = JSON.stringify(FactLine({ parts: ["  ", "Age 30"] })); expect(out).toContain("Age 30"); expect(out).not.toContain("\"  \"");
    expect(JSON.stringify(FactLine({ parts: ["Age 30", "NYC"] }))).toContain("NYC");
  });
});
