import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand take part in suggestions", () => {
  test("take part in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("take part in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("take part in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("take part in without a category opens nothing", () => {
    expect(participationCommand("take part in my photos")).toBeUndefined();
    expect(participationCommand("take part in sam")).toBeUndefined();
  });
});
