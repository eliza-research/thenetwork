import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gaga over suggestions", () => {
  test("gaga over reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gaga over dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gaga over work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("gaga over without a category opens nothing", () => {
    expect(participationCommand("gaga over my photos")).toBeUndefined();
    expect(participationCommand("gaga over sam")).toBeUndefined();
  });
});
