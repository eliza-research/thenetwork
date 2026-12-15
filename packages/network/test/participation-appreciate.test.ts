import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand appreciate suggestions", () => {
  test("appreciate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("appreciate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("appreciate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("appreciate without a category opens nothing", () => {
    expect(participationCommand("appreciate my photos")).toBeUndefined();
    expect(participationCommand("appreciate sam")).toBeUndefined();
  });
});
