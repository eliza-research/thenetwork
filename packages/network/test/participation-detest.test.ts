import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand detest suggestions", () => {
  test("detest reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("detest dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("detest work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("detest without a category opens nothing", () => {
    expect(participationCommand("detest my photos")).toBeUndefined();
    expect(participationCommand("detest sam")).toBeUndefined();
  });
});
