import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lean into suggestions", () => {
  test("lean into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lean into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lean into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lean into without a category opens nothing", () => {
    expect(participationCommand("lean into my photos")).toBeUndefined();
    expect(participationCommand("lean into sam")).toBeUndefined();
  });
});
