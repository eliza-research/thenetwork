import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lost in suggestions", () => {
  test("lost in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lost in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lost in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lost in without a category opens nothing", () => {
    expect(participationCommand("lost in my photos")).toBeUndefined();
    expect(participationCommand("lost in sam")).toBeUndefined();
  });
});
