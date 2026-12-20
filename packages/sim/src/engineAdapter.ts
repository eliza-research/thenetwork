// Adapter: plugs @thenetwork/engine (v1) into the simulator's Engine interface.
import { runEngine, type AppPack, type EngineConfigInput } from "@thenetwork/engine";
import { hash32, type Engine } from "@thenetwork/core";

export function createEngine(wiring: { pack?: AppPack; engine?: EngineConfigInput } = {}): Engine {
  return {
    name: "engine-v1",
    async propose(snapshot, opts) {
      const seed = typeof opts?.seed === "string" ? hash32(opts.seed) : typeof opts?.seed === "number" && Number.isFinite(opts.seed) ? opts.seed : 1;
      // One city per run (as MatcherScheduler.tick does): the world calls once per city, so
      // running both cities each time doubled the work and let the first city's run spend
      // budget on configurations the second call then threw away.
      const config = { ...wiring.engine, seed, ...(opts?.city ? { cities: [opts.city] } : {}) };
      const { proposals } = await runEngine(snapshot, config, { pack: wiring.pack });
      return opts?.city ? proposals.filter(p => p.city === opts.city) : proposals;
    },
  };
}
