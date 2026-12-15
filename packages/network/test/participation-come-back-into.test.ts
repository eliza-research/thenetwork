import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand come back into suggestions", () => {
  test("come back into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come back into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come back into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("come back into without a category opens nothing", () => {
    expect(participationCommand("come back into my photos")).toBeUndefined();
    expect(participationCommand("come back into sam")).toBeUndefined();
  });
});
