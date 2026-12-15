import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand adore suggestions", () => {
  test("adore reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("adore dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("adore work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("adore without a category opens nothing", () => {
    expect(participationCommand("adore my photos")).toBeUndefined();
    expect(participationCommand("adore sam")).toBeUndefined();
  });
});
