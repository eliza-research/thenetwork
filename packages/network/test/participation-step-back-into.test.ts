import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand step back into suggestions", () => {
  test("step back into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("step back into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("step back into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("step back into without a category opens nothing", () => {
    expect(participationCommand("step back into my photos")).toBeUndefined();
    expect(participationCommand("step back into sam")).toBeUndefined();
  });
});
