import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand abstain from suggestions", () => {
  test("abstain from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abstain from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abstain from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("abstain from without a category opens nothing", () => {
    expect(participationCommand("abstain from my photos")).toBeUndefined();
    expect(participationCommand("abstain from sam")).toBeUndefined();
  });
});
