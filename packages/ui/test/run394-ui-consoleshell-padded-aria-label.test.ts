import { describe, expect, test } from "vitest";
import { consoleShellLabelOf, consoleShellRoleOf } from "../src/components/console/ConsoleShell.tsx";

describe("ui-consoleshell-padded-aria-label", () => {
  test("ui-consoleshell-padded-aria-label", () => {
    expect(consoleShellLabelOf("  Staff console  ")).toBe("Staff console"); expect(consoleShellRoleOf("Staff console", undefined)).toBe("region"); expect(consoleShellRoleOf("   ", undefined)).toBeUndefined(); expect(consoleShellRoleOf("Staff console", "group")).toBe("group");
    expect(consoleShellLabelOf("   ")).toBeUndefined(); expect(consoleShellLabelOf(undefined)).toBeUndefined(); expect(consoleShellLabelOf("Staff console")).toBe("Staff console");
  });
});
