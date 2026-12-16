import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand join in suggestions", () => {
  test("join in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("join in without a category opens nothing", () => {
    expect(participationCommand("join in my photos")).toBeUndefined();
    expect(participationCommand("join in sam")).toBeUndefined();
  });
});
