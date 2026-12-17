import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand peel off suggestions", () => {
  test("peel off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("peel off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("peel off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("peel off without a category opens nothing", () => {
    expect(participationCommand("peel off my photos")).toBeUndefined();
    expect(participationCommand("peel off sam")).toBeUndefined();
  });
});
