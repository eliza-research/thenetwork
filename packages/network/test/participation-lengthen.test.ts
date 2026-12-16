import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lengthen suggestions", () => {
  test("lengthen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lengthen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lengthen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lengthen without a category opens nothing", () => {
    expect(participationCommand("lengthen my photos")).toBeUndefined();
    expect(participationCommand("lengthen sam")).toBeUndefined();
  });
});
