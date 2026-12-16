import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand begin again suggestions", () => {
  test("begin again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begin again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begin again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("begin again without a category opens nothing", () => {
    expect(participationCommand("begin again my photos")).toBeUndefined();
    expect(participationCommand("begin again sam")).toBeUndefined();
  });
});
