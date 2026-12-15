import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-console-shell-blank-loading", () => {
  test("ui-console-shell-blank-loading", () => {
    { const source = readFileSync(new URL("../src/components/console/ConsoleShell.tsx", import.meta.url), "utf8"); expect(source).toContain("shownLoading"); }
    { expect(source).toContain("Spinner"); }
  });
});
