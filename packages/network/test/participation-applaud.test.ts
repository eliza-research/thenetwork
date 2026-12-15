import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand applaud suggestions", () => {
  test("applaud reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("applaud dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("applaud work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("applaud without a category opens nothing", () => {
    expect(participationCommand("applaud my photos")).toBeUndefined();
    expect(participationCommand("applaud sam")).toBeUndefined();
  });
});
