import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand join suggestions", () => {
  test("join reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("join without a category opens nothing", () => {
    expect(participationCommand("join my photos")).toBeUndefined();
    expect(participationCommand("join sam")).toBeUndefined();
  });
});
