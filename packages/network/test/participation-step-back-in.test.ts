import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand step back in suggestions", () => {
  test("step back in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("step back in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("step back in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("step back in without a category opens nothing", () => {
    expect(participationCommand("step back in my photos")).toBeUndefined();
    expect(participationCommand("step back in sam")).toBeUndefined();
  });
});
