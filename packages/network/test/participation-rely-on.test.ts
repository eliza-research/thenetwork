import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rely on suggestions", () => {
  test("rely on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rely on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rely on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("rely on without a category opens nothing", () => {
    expect(participationCommand("rely on my photos")).toBeUndefined();
    expect(participationCommand("rely on sam")).toBeUndefined();
  });
});
