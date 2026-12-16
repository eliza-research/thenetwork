import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand insist on suggestions", () => {
  test("insist on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("insist on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("insist on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("insist on without a category opens nothing", () => {
    expect(participationCommand("insist on my photos")).toBeUndefined();
    expect(participationCommand("insist on sam")).toBeUndefined();
  });
});
