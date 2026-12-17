import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chop off suggestions", () => {
  test("chop off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chop off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chop off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("chop off without a category opens nothing", () => {
    expect(participationCommand("chop off my photos")).toBeUndefined();
    expect(participationCommand("chop off sam")).toBeUndefined();
  });
});
