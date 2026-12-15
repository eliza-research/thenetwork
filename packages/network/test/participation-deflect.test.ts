import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deflect suggestions", () => {
  test("deflect reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deflect dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deflect work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deflect without a category opens nothing", () => {
    expect(participationCommand("deflect my photos")).toBeUndefined();
    expect(participationCommand("deflect sam")).toBeUndefined();
  });
});
