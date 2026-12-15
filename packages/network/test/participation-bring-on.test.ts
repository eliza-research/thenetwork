import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bring on suggestions", () => {
  test("bring on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bring on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bring on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bring on without a category opens nothing", () => {
    expect(participationCommand("bring on my photos")).toBeUndefined();
    expect(participationCommand("bring on sam")).toBeUndefined();
  });
});
