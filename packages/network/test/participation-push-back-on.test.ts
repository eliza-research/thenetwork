import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand push back on suggestions", () => {
  test("push back on reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("push back on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("push back on work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("push back on without a category opens nothing", () => {
    expect(participationCommand("push back on my photos")).toBeUndefined();
    expect(participationCommand("push back on sam")).toBeUndefined();
  });
});
