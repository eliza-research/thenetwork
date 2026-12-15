import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand boost suggestions", () => {
  test("boost reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("boost dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("boost work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("boost without a category opens nothing", () => {
    expect(participationCommand("boost my photos")).toBeUndefined();
    expect(participationCommand("boost sam")).toBeUndefined();
  });
});
