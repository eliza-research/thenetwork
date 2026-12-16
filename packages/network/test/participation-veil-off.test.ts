import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand veil off suggestions", () => {
  test("veil off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("veil off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("veil off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("veil off without a category opens nothing", () => {
    expect(participationCommand("veil off my photos")).toBeUndefined();
    expect(participationCommand("veil off sam")).toBeUndefined();
  });
});
