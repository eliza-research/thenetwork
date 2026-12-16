import { describe, expect, test } from "vitest";
import { caseCardNameOf } from "../src/components/console/CaseCard.tsx";

describe("ui-casecard-padded-name", () => {
  test("ui-casecard-padded-name", () => {
    expect(caseCardNameOf("  Maya  ")).toBe("Maya");
    expect(caseCardNameOf("Maya")).toBe("Maya"); expect(caseCardNameOf("Maya Lee")).toBe("Maya Lee");
  });
});
