import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand subscribe again suggestions", () => {
  test("subscribe again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("subscribe again without a category opens nothing", () => {
    expect(participationCommand("subscribe again my photos")).toBeUndefined();
    expect(participationCommand("subscribe again sam")).toBeUndefined();
  });
});
