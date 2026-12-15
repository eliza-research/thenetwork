import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand extol suggestions", () => {
  test("extol reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("extol dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("extol work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("extol without a category opens nothing", () => {
    expect(participationCommand("extol my photos")).toBeUndefined();
    expect(participationCommand("extol sam")).toBeUndefined();
  });
});
