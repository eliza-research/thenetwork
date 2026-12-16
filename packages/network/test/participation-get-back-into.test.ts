import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand get back into suggestions", () => {
  test("get back into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get back into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get back into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("get back into without a category opens nothing", () => {
    expect(participationCommand("get back into my photos")).toBeUndefined();
    expect(participationCommand("get back into sam")).toBeUndefined();
  });
});
