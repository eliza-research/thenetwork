import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strap off suggestions", () => {
  test("strap off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("strap off without a category opens nothing", () => {
    expect(participationCommand("strap off my photos")).toBeUndefined();
    expect(participationCommand("strap off sam")).toBeUndefined();
  });
});
