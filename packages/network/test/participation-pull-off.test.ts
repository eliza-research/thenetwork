import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pull off suggestions", () => {
  test("pull off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pull off without a category opens nothing", () => {
    expect(participationCommand("pull off my photos")).toBeUndefined();
    expect(participationCommand("pull off sam")).toBeUndefined();
  });
});
