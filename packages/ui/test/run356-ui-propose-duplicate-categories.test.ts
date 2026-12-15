import { describe, expect, test } from "vitest";
import { ProposeTray } from "../src/components/console/ProposeTray.tsx";

describe("ui-propose-duplicate-categories", () => {
  test("ui-propose-duplicate-categories", () => {
    { const out = JSON.stringify(ProposeTray({ phase: "TrayIdle", picks: [{ id: "a", name: " " }, { id: "a", name: "Maya" }], formShown: true, group: false, canPropose: true, minorPicked: false, sparksLeft: 3, categories: ["Intro", "Intro", " "], category: "Intro", onCategoryChange: () => {}, objective: "", onObjectiveChange: () => {}, why: "", onWhyChange: () => {}, onPropose: () => {}, onPeek: () => {}, onClear: () => {}, onRemove: () => {} } as never)); expect(out).toContain("Unnamed member"); expect(out.split("Intro").length).toBeLessThan(5); }
    { const out = JSON.stringify(ProposeTray({ phase: "TrayIdle", picks: [{ id: "a", name: "Maya" }], formShown: false, group: false, canPropose: false, minorPicked: false, sparksLeft: 3, categories: ["Intro"], category: "Intro", onCategoryChange: () => {}, objective: "", onObjectiveChange: () => {}, why: "", onWhyChange: () => {}, onPropose: () => {}, onPeek: () => {}, onClear: () => {}, onRemove: () => {} } as never)); expect(out).toContain("Maya"); }
  });
});
