import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enlist in suggestions", () => {
  test("enlist in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enlist in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enlist in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enlist in without a category opens nothing", () => {
    expect(participationCommand("enlist in my photos")).toBeUndefined();
    expect(participationCommand("enlist in sam")).toBeUndefined();
  });
});
