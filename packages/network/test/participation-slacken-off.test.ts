import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand slacken off suggestions", () => {
  test("slacken off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slacken off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slacken off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("slacken off without a category opens nothing", () => {
    expect(participationCommand("slacken off my photos")).toBeUndefined();
    expect(participationCommand("slacken off sam")).toBeUndefined();
  });
});
