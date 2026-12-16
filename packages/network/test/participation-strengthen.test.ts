import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strengthen suggestions", () => {
  test("strengthen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strengthen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strengthen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("strengthen without a category opens nothing", () => {
    expect(participationCommand("strengthen my photos")).toBeUndefined();
    expect(participationCommand("strengthen sam")).toBeUndefined();
  });
});
