import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wind back suggestions", () => {
  test("wind back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("wind back without a category opens nothing", () => {
    expect(participationCommand("wind back my photos")).toBeUndefined();
    expect(participationCommand("wind back sam")).toBeUndefined();
  });
});
