import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand subscribe to suggestions", () => {
  test("subscribe to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("subscribe to without a category opens nothing", () => {
    expect(participationCommand("subscribe to my photos")).toBeUndefined();
    expect(participationCommand("subscribe to sam")).toBeUndefined();
  });
});
