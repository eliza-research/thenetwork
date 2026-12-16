import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand participate in suggestions", () => {
  test("participate in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("participate in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("participate in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("participate in without a category opens nothing", () => {
    expect(participationCommand("participate in my photos")).toBeUndefined();
    expect(participationCommand("participate in sam")).toBeUndefined();
  });
});
