import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand demand suggestions", () => {
  test("demand reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("demand dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("demand work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("demand without a category opens nothing", () => {
    expect(participationCommand("demand my photos")).toBeUndefined();
    expect(participationCommand("demand sam")).toBeUndefined();
  });
});
