import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-gathering-blank-error", () => {
  test("ui-gathering-blank-error", () => {
    { const source = readFileSync(new URL("../src/components/console/GatheringPanel.tsx", import.meta.url), "utf8"); expect(source).toContain("typeof error === \"string\" && error.trim() ? <Alert variant=\"destructive\">"); }
    { expect(source).toContain("GatheringPanel"); }
  });
});
