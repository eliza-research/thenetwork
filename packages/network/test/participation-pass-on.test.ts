import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pass on suggestions", () => {
  test("pass on reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pass on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pass on work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pass on without a category opens nothing", () => {
    expect(participationCommand("pass on my photos")).toBeUndefined();
    expect(participationCommand("pass on sam")).toBeUndefined();
  });
});
