import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand frown on suggestions", () => {
  test("frown on reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("frown on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("frown on work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("frown on without a category opens nothing", () => {
    expect(participationCommand("frown on my photos")).toBeUndefined();
    expect(participationCommand("frown on sam")).toBeUndefined();
  });
});
