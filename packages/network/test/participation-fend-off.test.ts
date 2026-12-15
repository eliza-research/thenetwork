import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fend off suggestions", () => {
  test("fend off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fend off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fend off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fend off without a category opens nothing", () => {
    expect(participationCommand("fend off my photos")).toBeUndefined();
    expect(participationCommand("fend off sam")).toBeUndefined();
  });
});
