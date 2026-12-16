import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand damp suggestions", () => {
  test("damp reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("damp dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("damp work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("damp without a category opens nothing", () => {
    expect(participationCommand("damp my photos")).toBeUndefined();
    expect(participationCommand("damp sam")).toBeUndefined();
  });
});
