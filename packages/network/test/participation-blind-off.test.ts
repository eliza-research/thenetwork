import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blind off suggestions", () => {
  test("blind off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blind off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blind off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blind off without a category opens nothing", () => {
    expect(participationCommand("blind off my photos")).toBeUndefined();
    expect(participationCommand("blind off sam")).toBeUndefined();
  });
});
