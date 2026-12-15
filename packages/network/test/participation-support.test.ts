import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand support suggestions", () => {
  test("support reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("support dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("support work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("support without a category opens nothing", () => {
    expect(participationCommand("support my photos")).toBeUndefined();
    expect(participationCommand("support sam")).toBeUndefined();
  });
});
