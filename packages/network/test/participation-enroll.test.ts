import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enroll suggestions", () => {
  test("enroll reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enroll without a category opens nothing", () => {
    expect(participationCommand("enroll my photos")).toBeUndefined();
    expect(participationCommand("enroll sam")).toBeUndefined();
  });
});
