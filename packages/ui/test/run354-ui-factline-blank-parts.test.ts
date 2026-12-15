import { describe, expect, test } from "vitest";
import { FactLine } from "../src/components/console/FactLine.tsx";

describe("ui-factline-blank-parts", () => {
  test("ui-factline-blank-parts", () => {
    { expect(FactLine({ parts: [" ", "  "] })).toBeNull(); expect(JSON.stringify(FactLine({ parts: [" ", "Austin"] }))).not.toContain("\" \""); }
    { expect(JSON.stringify(FactLine({ parts: ["Austin", "Member"] }))).toContain("Austin"); expect(FactLine({ parts: [null, false, ""] })).toBeNull(); }
  });
});
