import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand withdraw from suggestions", () => {
  test("withdraw from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("withdraw from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("withdraw from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("withdraw from without a category opens nothing", () => {
    expect(participationCommand("withdraw from my photos")).toBeUndefined();
    expect(participationCommand("withdraw from sam")).toBeUndefined();
  });
});
