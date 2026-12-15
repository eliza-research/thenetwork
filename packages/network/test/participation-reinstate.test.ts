import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reinstate suggestions", () => {
  test("reinstate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reinstate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reinstate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("reinstate without a category opens nothing", () => {
    expect(participationCommand("reinstate my photos")).toBeUndefined();
    expect(participationCommand("reinstate sam")).toBeUndefined();
  });
});
