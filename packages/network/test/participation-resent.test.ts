import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand resent suggestions", () => {
  test("resent reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("resent dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("resent work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("resent without a category opens nothing", () => {
    expect(participationCommand("resent my photos")).toBeUndefined();
    expect(participationCommand("resent sam")).toBeUndefined();
  });
});
