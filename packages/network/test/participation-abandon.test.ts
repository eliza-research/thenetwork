import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand abandon suggestions", () => {
  test("abandon reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abandon dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abandon work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("abandon without a category opens nothing", () => {
    expect(participationCommand("abandon my photos")).toBeUndefined();
    expect(participationCommand("abandon sam")).toBeUndefined();
  });
});
