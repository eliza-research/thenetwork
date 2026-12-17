import { describe, expect, test } from "vitest";
import { pageShellLabelOf } from "../src/components/PageShell.tsx";

describe("ui-pageshell-padded-aria-label", () => {
  test("ui-pageshell-padded-aria-label", () => {
    expect(pageShellLabelOf("  Site page  ")).toBe("Site page");
    expect(pageShellLabelOf("   ")).toBeUndefined(); expect(pageShellLabelOf(undefined)).toBeUndefined(); expect(pageShellLabelOf("Site page")).toBe("Site page");
  });
});
