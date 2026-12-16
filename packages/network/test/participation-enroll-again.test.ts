import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enroll again suggestions", () => {
  test("enroll again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enroll again without a category opens nothing", () => {
    expect(participationCommand("enroll again my photos")).toBeUndefined();
    expect(participationCommand("enroll again sam")).toBeUndefined();
  });
});
