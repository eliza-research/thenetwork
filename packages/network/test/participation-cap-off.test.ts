import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cap off suggestions", () => {
  test("cap off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cap off without a category opens nothing", () => {
    expect(participationCommand("cap off my photos")).toBeUndefined();
    expect(participationCommand("cap off sam")).toBeUndefined();
  });
});
