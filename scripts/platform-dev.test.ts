import { expect, test } from "vitest";
import { parsePlatformDevArgs } from "./platform-dev.ts";

test("platform-dev parses its documented flags", () => {
  expect(parsePlatformDevArgs([])).toEqual({
    emulate: false,
    noSites: false,
    noObservatory: false,
    verbose: false,
  });
  expect(parsePlatformDevArgs(["--", "--emulate", "--no-sites", "--no-observatory", "--verbose"])).toEqual({
    emulate: true,
    noSites: true,
    noObservatory: true,
    verbose: true,
  });
  expect(parsePlatformDevArgs(["--no-sites"])).toEqual({
    emulate: false,
    noSites: true,
    noObservatory: false,
    verbose: false,
  });
});

test("platform-dev refuses arguments it cannot honor", () => {
  expect(() => parsePlatformDevArgs(["--emulat"])).toThrow("unknown argument --emulat");
  expect(() => parsePlatformDevArgs(["--no-site"])).toThrow("unknown argument --no-site");
  expect(() => parsePlatformDevArgs(["--verbos"])).toThrow("unknown argument --verbos");
  expect(() => parsePlatformDevArgs(["--emulate=true"])).toThrow("unknown argument --emulate=true");
  expect(() => parsePlatformDevArgs(["slop"])).toThrow("unknown argument slop");
  expect(() => parsePlatformDevArgs(["--verbose", "--verbose"])).toThrow("--verbose was given more than once");
});
