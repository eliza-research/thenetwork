import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand curtain off suggestions", () => {
  test("curtain off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curtain off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curtain off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("curtain off without a category opens nothing", () => {
    expect(participationCommand("curtain off my photos")).toBeUndefined();
    expect(participationCommand("curtain off sam")).toBeUndefined();
  });
});
