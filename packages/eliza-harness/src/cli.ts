#!/usr/bin/env node
import { link, pinProblems, prepare, required } from "./checkout.ts";

const args = process.argv.slice(2);
const modes = ["--link", "--ready", "--pin"].filter(flag => args.includes(flag));
if (modes.length > 1) {
  process.stderr.write(`usage: cli.ts [--link | --ready | --pin [--offline]]\n`);
  process.exit(1);
}

if (args.includes("--link")) {
  link();
} else if (args.includes("--ready")) {
  required();
} else if (args.includes("--pin")) {
  const problems = pinProblems({ offline: args.includes("--offline") });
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
