import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand absorbed in suggestions", () => {
  test("absorbed in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("absorbed in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("absorbed in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("absorbed in without a category opens nothing", () => {
    expect(participationCommand("absorbed in my photos")).toBeUndefined();
    expect(participationCommand("absorbed in sam")).toBeUndefined();
  });
});
