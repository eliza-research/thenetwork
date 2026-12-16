import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand swell suggestions", () => {
  test("swell reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swell dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swell work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("swell without a category opens nothing", () => {
    expect(participationCommand("swell my photos")).toBeUndefined();
    expect(participationCommand("swell sam")).toBeUndefined();
  });
});
