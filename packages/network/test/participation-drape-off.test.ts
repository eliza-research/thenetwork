import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand drape off suggestions", () => {
  test("drape off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drape off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drape off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("drape off without a category opens nothing", () => {
    expect(participationCommand("drape off my photos")).toBeUndefined();
    expect(participationCommand("drape off sam")).toBeUndefined();
  });
});
