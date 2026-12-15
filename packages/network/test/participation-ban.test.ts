import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ban suggestions", () => {
  test("ban reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ban dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ban work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ban without a category opens nothing", () => {
    expect(participationCommand("ban my photos")).toBeUndefined();
    expect(participationCommand("ban sam")).toBeUndefined();
  });
});
