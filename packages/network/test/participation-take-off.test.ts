import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand take off suggestions", () => {
  test("take off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("take off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("take off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("take off without a category opens nothing", () => {
    expect(participationCommand("take off my photos")).toBeUndefined();
    expect(participationCommand("take off sam")).toBeUndefined();
  });
});
