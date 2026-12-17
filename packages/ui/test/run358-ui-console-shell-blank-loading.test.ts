import { describe, expect, test } from "vitest";
import { ConsoleShell } from "../src/components/console/ConsoleShell.tsx";

describe("ui-console-shell-blank-loading", () => {
  test("ui-console-shell-blank-loading", () => {
    const blank = JSON.stringify(ConsoleShell({ view: "LoadingView", topBar: null, loading: " " } as never));
    expect(blank).toContain("\"label\":\"Loading\"");
    const falsy = JSON.stringify(ConsoleShell({ view: "LoadingView", topBar: null, loading: false } as never));
    expect(falsy).toContain("\"label\":\"Loading\"");
    const emptyList = JSON.stringify(ConsoleShell({ view: "LoadingView", topBar: null, loading: [] } as never));
    expect(emptyList).toContain("\"label\":\"Loading\"");
    const real = JSON.stringify(ConsoleShell({ view: "LoadingView", topBar: null, loading: "Please wait" } as never));
    expect(real).toContain("Please wait");
    expect(real).not.toContain("\"label\":\"Loading\"");
  });
});
