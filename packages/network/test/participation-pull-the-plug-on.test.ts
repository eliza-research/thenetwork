import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pull the plug on suggestions", () => {
  test("pull the plug on reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull the plug on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull the plug on work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pull the plug on without a category opens nothing", () => {
    expect(participationCommand("pull the plug on my photos")).toBeUndefined();
    expect(participationCommand("pull the plug on sam")).toBeUndefined();
  });
});
