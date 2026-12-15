import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand omit suggestions", () => {
  test("omit reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("omit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("omit work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("omit without a category opens nothing", () => {
    expect(participationCommand("omit my photos")).toBeUndefined();
    expect(participationCommand("omit sam")).toBeUndefined();
  });
});
