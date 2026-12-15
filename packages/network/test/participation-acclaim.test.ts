import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand acclaim suggestions", () => {
  test("acclaim reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("acclaim dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("acclaim work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("acclaim without a category opens nothing", () => {
    expect(participationCommand("acclaim my photos")).toBeUndefined();
    expect(participationCommand("acclaim sam")).toBeUndefined();
  });
});
