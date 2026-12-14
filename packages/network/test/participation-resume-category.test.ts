import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand resume category", () => {
  test("resume turns a category back on like enable", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("resume dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("resume work suggestions")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a dated resume or an unknown category is not the setting", () => {
    expect(participationCommand("resume dating suggestions tomorrow")).toBeUndefined();
    expect(participationCommand("resume banana suggestions")).toBeUndefined();
  });
});
