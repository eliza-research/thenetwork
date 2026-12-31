import { describe, expect, it } from "vitest"
import { parseDesignCommand } from "../src/command.ts"

describe("parseDesignCommand", () => {
  it("defaults to build and accepts the two commands", () => {
    expect(parseDesignCommand([])).toBe("build")
    expect(parseDesignCommand(["build"])).toBe("build")
    expect(parseDesignCommand(["check"])).toBe("check")
  })

  it("refuses extra arguments instead of silently ignoring them", () => {
    expect(() => parseDesignCommand(["check", "--fix"])).toThrow("usage: build.ts [build|check]")
    expect(() => parseDesignCommand(["build", "check"])).toThrow("usage: build.ts [build|check]")
    expect(() => parseDesignCommand(["check", "extra", "more"])).toThrow("usage: build.ts [build|check]")
  })

  it("refuses an unknown command", () => {
    expect(() => parseDesignCommand(["chek"])).toThrow("usage: build.ts [build|check]")
  })
})
