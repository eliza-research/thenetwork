import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cloud off suggestions", () => {
  test("cloud off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cloud off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cloud off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cloud off without a category opens nothing", () => {
    expect(participationCommand("cloud off my photos")).toBeUndefined();
    expect(participationCommand("cloud off sam")).toBeUndefined();
  });
});
