import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lay off suggestions", () => {
  test("lay off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lay off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lay off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("lay off without a category opens nothing", () => {
    expect(participationCommand("lay off my photos")).toBeUndefined();
    expect(participationCommand("lay off sam")).toBeUndefined();
  });
});
