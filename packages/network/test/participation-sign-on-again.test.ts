import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign on again suggestions", () => {
  test("sign on again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign on again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign on again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign on again without a category opens nothing", () => {
    expect(participationCommand("sign on again my photos")).toBeUndefined();
    expect(participationCommand("sign on again sam")).toBeUndefined();
  });
});
