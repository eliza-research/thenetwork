import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crushing on suggestions", () => {
  test("crushing on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crushing on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crushing on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crushing on without a category opens nothing", () => {
    expect(participationCommand("crushing on my photos")).toBeUndefined();
    expect(participationCommand("crushing on sam")).toBeUndefined();
  });
});
