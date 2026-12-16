import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand keen on suggestions", () => {
  test("keen on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("keen on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("keen on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("keen on without a category opens nothing", () => {
    expect(participationCommand("keen on my photos")).toBeUndefined();
    expect(participationCommand("keen on sam")).toBeUndefined();
  });
});
