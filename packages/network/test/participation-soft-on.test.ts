import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand soft on suggestions", () => {
  test("soft on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("soft on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("soft on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("soft on without a category opens nothing", () => {
    expect(participationCommand("soft on my photos")).toBeUndefined();
    expect(participationCommand("soft on sam")).toBeUndefined();
  });
});
