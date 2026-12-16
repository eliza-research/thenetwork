import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand trim back suggestions", () => {
  test("trim back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trim back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trim back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("trim back without a category opens nothing", () => {
    expect(participationCommand("trim back my photos")).toBeUndefined();
    expect(participationCommand("trim back sam")).toBeUndefined();
  });
});
