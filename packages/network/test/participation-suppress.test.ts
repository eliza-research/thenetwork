import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand suppress suggestions", () => {
  test("suppress reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suppress dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suppress work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("suppress without a category opens nothing", () => {
    expect(participationCommand("suppress my photos")).toBeUndefined();
    expect(participationCommand("suppress sam")).toBeUndefined();
  });
});
