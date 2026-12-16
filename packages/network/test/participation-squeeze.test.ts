import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand squeeze suggestions", () => {
  test("squeeze reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("squeeze dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("squeeze work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("squeeze without a category opens nothing", () => {
    expect(participationCommand("squeeze my photos")).toBeUndefined();
    expect(participationCommand("squeeze sam")).toBeUndefined();
  });
});
