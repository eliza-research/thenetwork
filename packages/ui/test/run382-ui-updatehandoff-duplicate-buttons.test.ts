import { describe, expect, test } from "vitest";
import { handoffButtonsOf } from "../src/components/UpdateHandoffView.tsx";

describe("ui-updatehandoff-duplicate-buttons", () => {
  test("ui-updatehandoff-duplicate-buttons", () => {
    expect(handoffButtonsOf([{ href: "  /a  ", label: "  Open  " }, { href: "/a", label: "Open" }, { href: "   ", label: "Blank" }, { href: "/b", label: "Other" }])).toEqual([{ href: "/a", label: "Open" }, { href: "/b", label: "Other" }]);
    expect(handoffButtonsOf([])).toEqual([]); expect(handoffButtonsOf([{ href: "/a", label: "Open" }])).toEqual([{ href: "/a", label: "Open" }]);
    expect(handoffButtonsOf([{ href: "/a", label: "Open" }, { href: "/b", label: "Open" }])).toEqual([{ href: "/a", label: "Open" }, { href: "/b", label: "Open" }]);
  });
});
