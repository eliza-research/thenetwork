import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pull back suggestions", () => {
  test("pull back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pull back without a category opens nothing", () => {
    expect(participationCommand("pull back my photos")).toBeUndefined();
    expect(participationCommand("pull back sam")).toBeUndefined();
  });
});
