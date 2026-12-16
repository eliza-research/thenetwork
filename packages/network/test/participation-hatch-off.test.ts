import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hatch off suggestions", () => {
  test("hatch off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hatch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hatch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hatch off without a category opens nothing", () => {
    expect(participationCommand("hatch off my photos")).toBeUndefined();
    expect(participationCommand("hatch off sam")).toBeUndefined();
  });
});
