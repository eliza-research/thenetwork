import { describe, expect, test } from "vitest";
import { UpdateHandoffView } from "../src/components/UpdateHandoffView.tsx";

describe("ui-updatehandoff-blank-buttons", () => {
  test("ui-updatehandoff-blank-buttons", () => {
    const brand = { name: "slop.date", logo: "HeartMark", app: "Slop", domain: "slop.date", keyword: "date", joinMode: "OpenJoin", accent: "Orange", headlineLead: "", headlineMark: "", headlineTail: "", skillName: "" } as never; const out = JSON.stringify(UpdateHandoffView({ brand, buttons: [{ href: "/a", label: "Open" }, { href: " /a ", label: " Open " }, { href: " ", label: "Blank" }, { href: "/b", label: " " }] })); expect(out.split("Open").length - 1).toBe(1); expect(out).not.toContain("Blank");
    expect(JSON.stringify(UpdateHandoffView({ brand, buttons: [{ href: "/a", label: "Open" }] }))).toContain("Open");
  });
});
