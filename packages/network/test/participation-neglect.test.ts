import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand neglect suggestions", () => {
  test("neglect reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("neglect dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("neglect work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("neglect without a category opens nothing", () => {
    expect(participationCommand("neglect my photos")).toBeUndefined();
    expect(participationCommand("neglect sam")).toBeUndefined();
  });
});
