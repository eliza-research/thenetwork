import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reinforce suggestions", () => {
  test("reinforce reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reinforce dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reinforce work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("reinforce without a category opens nothing", () => {
    expect(participationCommand("reinforce my photos")).toBeUndefined();
    expect(participationCommand("reinforce sam")).toBeUndefined();
  });
});
