import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hold back suggestions", () => {
  test("hold back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hold back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hold back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hold back without a category opens nothing", () => {
    expect(participationCommand("hold back my photos")).toBeUndefined();
    expect(participationCommand("hold back sam")).toBeUndefined();
  });
});
