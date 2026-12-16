import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pare back suggestions", () => {
  test("pare back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pare back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pare back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pare back without a category opens nothing", () => {
    expect(participationCommand("pare back my photos")).toBeUndefined();
    expect(participationCommand("pare back sam")).toBeUndefined();
  });
});
