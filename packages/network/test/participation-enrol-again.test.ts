import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enrol again suggestions", () => {
  test("enrol again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrol again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrol again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enrol again without a category opens nothing", () => {
    expect(participationCommand("enrol again my photos")).toBeUndefined();
    expect(participationCommand("enrol again sam")).toBeUndefined();
  });
});
