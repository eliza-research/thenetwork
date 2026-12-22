import { serveJourney } from "./serveJourney.ts";

await serveJourney({
  reset: () => "reset",
  dispatch: (_key: string, event: { readonly type: string }) => {
    if (event.type === "crash") process.exit(3);
    return "accepted" as const;
  },
  observe: () => "alive",
  observeOutput: () => "alive",
});
