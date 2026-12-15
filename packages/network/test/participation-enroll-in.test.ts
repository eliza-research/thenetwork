import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enroll in suggestions", () => {
  test("enroll in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enroll in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enroll in without a category opens nothing", () => {
    expect(participationCommand("enroll in my photos")).toBeUndefined();
    expect(participationCommand("enroll in sam")).toBeUndefined();
  });
});
