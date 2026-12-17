import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand infatuated with suggestions", () => {
  test("infatuated with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("infatuated with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("infatuated with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("infatuated with without a category opens nothing", () => {
    expect(participationCommand("infatuated with my photos")).toBeUndefined();
    expect(participationCommand("infatuated with sam")).toBeUndefined();
  });
});
