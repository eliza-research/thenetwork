// spec/browserJoin.md, "Join in the browser"
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAuthLookup } from "../src/api/join.ts";

const STORY = `spec/browserJoin.md, "Join in the browser"`;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe(`auth mode lookup (${STORY})`, () => {
  it("reads the cloud mode", async () => {
    const fetchMock = vi.fn(async () => Response.json({ mode: "cloud" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(readAuthLookup()).resolves.toBe("ModeCloud");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the code mode", async () => {
    const fetchMock = vi.fn(async () => Response.json({ mode: "otp" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(readAuthLookup()).resolves.toBe("ModeOtp");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([{ mode: "sso" }, { mode: 42 }, {}])("an answer that names neither mode is not the code sign-in: %j", async (body) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => Response.json(body));
    vi.stubGlobal("fetch", fetchMock);
    const lookup = readAuthLookup();
    await vi.advanceTimersByTimeAsync(3000);
    await expect(lookup).resolves.toBe("LookupFailed");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a later answer that names a mode wins over an earlier one that does not", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ mode: "sso" }))
      .mockResolvedValueOnce(Response.json({ mode: "cloud" }));
    vi.stubGlobal("fetch", fetchMock);
    const lookup = readAuthLookup();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(lookup).resolves.toBe("ModeCloud");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
