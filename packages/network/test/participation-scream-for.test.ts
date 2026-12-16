import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scream for suggestions", () => {
  test("scream for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("scream for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("scream for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("scream for without a category opens nothing", () => {
    expect(participationCommand("scream for my photos")).toBeUndefined();
    expect(participationCommand("scream for sam")).toBeUndefined();
  });
});
