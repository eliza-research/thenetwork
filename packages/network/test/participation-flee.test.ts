import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand flee suggestions", () => {
  test("flee reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("flee dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("flee work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("flee without a category opens nothing", () => {
    expect(participationCommand("flee my photos")).toBeUndefined();
    expect(participationCommand("flee sam")).toBeUndefined();
  });
});
