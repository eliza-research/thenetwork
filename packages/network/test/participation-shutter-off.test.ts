import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shutter off suggestions", () => {
  test("shutter off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shutter off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shutter off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shutter off without a category opens nothing", () => {
    expect(participationCommand("shutter off my photos")).toBeUndefined();
    expect(participationCommand("shutter off sam")).toBeUndefined();
  });
});
