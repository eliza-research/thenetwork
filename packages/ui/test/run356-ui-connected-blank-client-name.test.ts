import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-connected-blank-client-name", () => {
  test("ui-connected-blank-client-name", () => {
    { const source = readFileSync(new URL("../src/components/ConnectedAssistantsView.tsx", import.meta.url), "utf8"); expect(source).toContain("grant.clientName.trim() !== \"\""); }
    { expect(source).toContain("An unnamed assistant"); }
  });
});
