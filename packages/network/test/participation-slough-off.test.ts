import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand slough off suggestions", () => {
  test("slough off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slough off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slough off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("slough off without a category opens nothing", () => {
    expect(participationCommand("slough off my photos")).toBeUndefined();
    expect(participationCommand("slough off sam")).toBeUndefined();
  });
});
