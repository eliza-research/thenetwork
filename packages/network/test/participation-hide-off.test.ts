import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hide off suggestions", () => {
  test("hide off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hide off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hide off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hide off without a category opens nothing", () => {
    expect(participationCommand("hide off my photos")).toBeUndefined();
    expect(participationCommand("hide off sam")).toBeUndefined();
  });
});
