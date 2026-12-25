/** The one command build.ts takes: no argument builds, anything else is a usage error. */
export function parseDesignCommand(args: readonly string[]): "build" | "check" {
  const [command = "build"] = args
  if (args.length > 1 || (command !== "build" && command !== "check")) {
    throw new Error("usage: build.ts [build|check]")
  }
  return command
}
