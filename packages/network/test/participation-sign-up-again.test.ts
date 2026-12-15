import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign up again suggestions", () => {
  test("sign up again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign up again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign up again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign up again without a category opens nothing", () => {
    expect(participationCommand("sign up again my photos")).toBeUndefined();
    expect(participationCommand("sign up again sam")).toBeUndefined();
  });
});
