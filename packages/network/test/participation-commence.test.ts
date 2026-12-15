import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand commence suggestions", () => {
  test("commence reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("commence dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("commence work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("commence without a category opens nothing", () => {
    expect(participationCommand("commence my photos")).toBeUndefined();
    expect(participationCommand("commence sam")).toBeUndefined();
  });
});
