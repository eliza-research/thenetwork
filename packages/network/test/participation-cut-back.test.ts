import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cut back suggestions", () => {
  test("cut back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cut back without a category opens nothing", () => {
    expect(participationCommand("cut back my photos")).toBeUndefined();
    expect(participationCommand("cut back sam")).toBeUndefined();
  });
});
