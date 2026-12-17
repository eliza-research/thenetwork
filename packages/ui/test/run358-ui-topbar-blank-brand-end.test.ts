import { describe, expect, test } from "vitest";
import { TopBar } from "../src/components/console/TopBar.tsx";

describe("ui-topbar-blank-brand-end", () => {
  test("ui-topbar-blank-brand-end", () => {
    { const out = JSON.stringify(TopBar({ brand: " ", end: " " })); expect(out).toContain("Console"); expect(out).not.toContain("ml-auto"); }
    { const out = JSON.stringify(TopBar({ brand: "Network", end: "Help" })); expect(out).toContain("Network"); expect(out).toContain("Help"); }
    { const out = JSON.stringify(TopBar({ brand: null, end: " " })); expect(out).toContain("Console"); }
    { const out = JSON.stringify(TopBar({ brand: false })); expect(out).toContain("Console"); }
    { const out = JSON.stringify(TopBar({ brand: "Network", end: [] })); expect(out).not.toContain("ml-auto"); }
  });
});
