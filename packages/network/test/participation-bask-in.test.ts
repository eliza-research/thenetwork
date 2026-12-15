import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bask in suggestions", () => {
  test("bask in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bask in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bask in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bask in without a category opens nothing", () => {
    expect(participationCommand("bask in my photos")).toBeUndefined();
    expect(participationCommand("bask in sam")).toBeUndefined();
  });
});
