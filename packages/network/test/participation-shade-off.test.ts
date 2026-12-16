import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shade off suggestions", () => {
  test("shade off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shade off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shade off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shade off without a category opens nothing", () => {
    expect(participationCommand("shade off my photos")).toBeUndefined();
    expect(participationCommand("shade off sam")).toBeUndefined();
  });
});
