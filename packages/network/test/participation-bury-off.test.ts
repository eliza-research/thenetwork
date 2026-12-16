import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bury off suggestions", () => {
  test("bury off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bury off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bury off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("bury off without a category opens nothing", () => {
    expect(participationCommand("bury off my photos")).toBeUndefined();
    expect(participationCommand("bury off sam")).toBeUndefined();
  });
});
