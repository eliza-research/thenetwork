import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand need suggestions", () => {
  test("need reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("need dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("need work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("need without a category opens nothing", () => {
    expect(participationCommand("need my photos")).toBeUndefined();
    expect(participationCommand("need sam")).toBeUndefined();
  });
});
