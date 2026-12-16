import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scorn suggestions", () => {
  test("scorn reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scorn dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scorn work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("scorn without a category opens nothing", () => {
    expect(participationCommand("scorn my photos")).toBeUndefined();
    expect(participationCommand("scorn sam")).toBeUndefined();
  });
});
