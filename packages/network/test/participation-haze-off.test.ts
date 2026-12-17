import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand haze off suggestions", () => {
  test("haze off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("haze off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("haze off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("haze off without a category opens nothing", () => {
    expect(participationCommand("haze off my photos")).toBeUndefined();
    expect(participationCommand("haze off sam")).toBeUndefined();
  });
});
