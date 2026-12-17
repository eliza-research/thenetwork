import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deep into suggestions", () => {
  test("deep into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("deep into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("deep into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("deep into without a category opens nothing", () => {
    expect(participationCommand("deep into my photos")).toBeUndefined();
    expect(participationCommand("deep into sam")).toBeUndefined();
  });
});
