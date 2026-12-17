import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand screw off suggestions", () => {
  test("screw off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("screw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("screw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("screw off without a category opens nothing", () => {
    expect(participationCommand("screw off my photos")).toBeUndefined();
    expect(participationCommand("screw off sam")).toBeUndefined();
  });
});
