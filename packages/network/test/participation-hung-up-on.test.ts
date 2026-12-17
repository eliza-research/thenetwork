import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hung up on suggestions", () => {
  test("hung up on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hung up on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hung up on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hung up on without a category opens nothing", () => {
    expect(participationCommand("hung up on my photos")).toBeUndefined();
    expect(participationCommand("hung up on sam")).toBeUndefined();
  });
});
