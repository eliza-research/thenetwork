import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand solicit suggestions", () => {
  test("solicit reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("solicit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("solicit work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("solicit without a category opens nothing", () => {
    expect(participationCommand("solicit my photos")).toBeUndefined();
    expect(participationCommand("solicit sam")).toBeUndefined();
  });
});
