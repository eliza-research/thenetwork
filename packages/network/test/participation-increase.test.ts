import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand increase suggestions", () => {
  test("increase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("increase dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("increase work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("increase without a category opens nothing", () => {
    expect(participationCommand("increase my photos")).toBeUndefined();
    expect(participationCommand("increase sam")).toBeUndefined();
  });
});
