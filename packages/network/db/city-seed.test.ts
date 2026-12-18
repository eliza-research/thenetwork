import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseArgs } from "./city-seed.ts";

function run(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "packages/network/db/city-seed.ts", ...args], {
      cwd: join(import.meta.dirname, "../../.."),
      env: { PATH: process.env.PATH, PLATFORM_ENV: "dev" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("city-seed refuses contradictory, unknown and valueless arguments before it connects", async () => {
  const bad: [string[], string][] = [
    [["--all", "--city", "nyc"], "Choose --all or --city, not both."],
    [["--city", "nyc,bogus-city"], 'Unknown city "bogus-city"'],
    [["--city", "--json"], "--city needs a value"],
    [["--city="], "--city needs a value"],
    [["--city", "nyc", "--url="], "--url needs a value"],
    [["--city", "nyc", "--url", "postgres://a", "--url", "postgres://b"], "--url given more than once"],
  ];
  for (const [args, message] of bad) {
    const res = await run(args);
    expect(res.status, `${args.join(" ")}\n${res.stdout}\n${res.stderr}`).toBe(1);
    expect(res.stderr).toContain(message);
  }
}, 120_000);

test("city-seed normalizes city ids to lowercase and dedupes case variants", () => {
  expect(parseArgs(["--city", "NYC"]).cities).toEqual(["nyc"]);
  expect(parseArgs(["--city", "nyc,NYC"]).cities).toEqual(["nyc"]);
  expect(parseArgs(["--city", " NyC , nyc "]).cities).toEqual(["nyc"]);
});
