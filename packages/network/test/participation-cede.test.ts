import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cede suggestions", () => {
  test("cede reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cede dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cede work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cede without a category opens nothing", () => {
    expect(participationCommand("cede my photos")).toBeUndefined();
    expect(participationCommand("cede sam")).toBeUndefined();
  });
});
