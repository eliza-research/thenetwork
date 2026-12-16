import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand limit suggestions", () => {
  test("limit reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("limit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("limit work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("limit without a category opens nothing", () => {
    expect(participationCommand("limit my photos")).toBeUndefined();
    expect(participationCommand("limit sam")).toBeUndefined();
  });
});
