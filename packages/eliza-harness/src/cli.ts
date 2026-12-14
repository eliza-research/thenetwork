#!/usr/bin/env node
import { link, pinProblems, prepare, required } from "./checkout.ts";

const USAGE = `Usage: eliza-harness [--link | --ready | --pin [--offline] | --help]

With no arguments, prepare (clone/build/link) the pinned Eliza checkout.
  --link     Link .eliza if the pinned checkout is already prepared
  --ready    Fail unless the pinned checkout is prepared, then link it
  --pin      Validate the pinned checkout (--offline skips the fetch check)
  --help     Print this usage
`;

type Mode = "prepare" | "link" | "ready" | "pin" | "help";

function parseArgs(args: string[]): { mode: Mode; offline: boolean } | undefined {
  if (args.length === 0) return { mode: "prepare", offline: false };
  if (args.length === 1) {
    switch (args[0]) {
      case "--link":
        return { mode: "link", offline: false };
      case "--ready":
        return { mode: "ready", offline: false };
      case "--pin":
        return { mode: "pin", offline: false };
      case "--help":
      case "-h":
        return { mode: "help", offline: false };
      default:
        return undefined;
    }
  }
  if (
    args.length === 2 &&
    ((args[0] === "--pin" && args[1] === "--offline") ||
      (args[0] === "--offline" && args[1] === "--pin"))
  ) {
    return { mode: "pin", offline: true };
  }
  return undefined;
}

const args = process.argv.slice(2);
const parsed = parseArgs(args);

if (!parsed) {
  process.stderr.write(`Unknown or conflicting arguments: ${args.join(" ")}\n${USAGE}`);
  process.exitCode = 1;
} else if (parsed.mode === "help") {
  process.stdout.write(USAGE);
} else if (parsed.mode === "link") {
  link();
} else if (parsed.mode === "ready") {
  required();
} else if (parsed.mode === "pin") {
  const problems = pinProblems({ offline: parsed.offline });
  if (problems.length > 0) {
    for (const problem of problems) {
      process.stderr.write(`${problem}\n`);
    }
    process.exitCode = 1;
  } else {
    process.stdout.write("Pinned Eliza v4 checkout is valid.\n");
  }
} else {
  const at = await prepare();
  process.stdout.write(`Pinned Eliza v4 (${at.commit.slice(0, 12)}) ready at ${at.root}\n`);
}
