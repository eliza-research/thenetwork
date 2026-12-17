import { describe, expect, test } from "vitest";
import { pageShellLabelOf, pageShellRoleOf } from "../src/components/PageShell.tsx";

describe("ui-pageshell-padded-aria-label", () => {
  test("ui-pageshell-padded-aria-label", () => {
    expect(pageShellLabelOf("  Site page  ")).toBe("Site page");
    expect(pageShellLabelOf("   ")).toBeUndefined(); expect(pageShellLabelOf(undefined)).toBeUndefined(); expect(pageShellLabelOf("Site page")).toBe("Site page");
    expect(pageShellRoleOf("  Site page  ", undefined)).toBe("region"); expect(pageShellRoleOf("   ", undefined)).toBeUndefined(); expect(pageShellRoleOf(undefined, undefined)).toBeUndefined(); expect(pageShellRoleOf("  Site page  ", "note")).toBe("note");
  });
});
