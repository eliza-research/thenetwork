import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sweet on suggestions", () => {
  test("sweet on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sweet on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sweet on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sweet on without a category opens nothing", () => {
    expect(participationCommand("sweet on my photos")).toBeUndefined();
    expect(participationCommand("sweet on sam")).toBeUndefined();
  });
});
