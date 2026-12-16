import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand get in on suggestions", () => {
  test("get in on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get in on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get in on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("get in on without a category opens nothing", () => {
    expect(participationCommand("get in on my photos")).toBeUndefined();
    expect(participationCommand("get in on sam")).toBeUndefined();
  });
});
