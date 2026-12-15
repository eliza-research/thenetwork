import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand authorize suggestions", () => {
  test("authorize reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("authorize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("authorize work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("authorize without a category opens nothing", () => {
    expect(participationCommand("authorize my photos")).toBeUndefined();
    expect(participationCommand("authorize sam")).toBeUndefined();
  });
});
