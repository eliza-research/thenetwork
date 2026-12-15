import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand switch off suggestions", () => {
  test("switch off reads like turn off for two categories", () => {
    expect(participationCommand("turn off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("switch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("switch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("switch off without a category opens nothing", () => {
    expect(participationCommand("switch off my photos")).toBeUndefined();
    expect(participationCommand("switch off sam")).toBeUndefined();
  });
});
