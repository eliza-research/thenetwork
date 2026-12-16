import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign onto suggestions", () => {
  test("sign onto reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign onto dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign onto work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign onto without a category opens nothing", () => {
    expect(participationCommand("sign onto my photos")).toBeUndefined();
    expect(participationCommand("sign onto sam")).toBeUndefined();
  });
});
