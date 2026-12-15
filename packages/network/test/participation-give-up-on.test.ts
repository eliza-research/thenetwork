import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand give up on suggestions", () => {
  test("give up on reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("give up on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("give up on work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("give up on without a category opens nothing", () => {
    expect(participationCommand("give up on my photos")).toBeUndefined();
    expect(participationCommand("give up on sam")).toBeUndefined();
  });
});
