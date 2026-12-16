import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prolong suggestions", () => {
  test("prolong reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prolong dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prolong work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("prolong without a category opens nothing", () => {
    expect(participationCommand("prolong my photos")).toBeUndefined();
    expect(participationCommand("prolong sam")).toBeUndefined();
  });
});
