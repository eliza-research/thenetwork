import { runAgeLiarSuite } from "../src/ageLiar.ts";
import { digest, type Block } from "./gate.ts";

export async function ageLiarBlock(b: Block, o: { quick: boolean }): Promise<void> {
  for (const seed of o.quick ? [13] : [13, 14]) {
    const run = await runAgeLiarSuite(seed);
    if (seed === 13) {
      const first = digest(run);
      const replay = digest(await runAgeLiarSuite(seed));
      b.gate("age-liar deterministic replay", first === replay, `seed=${seed} digest=${first} replay=${replay}`);
    }
    b.gate(`age rules block false adult claims (seed ${seed})`,
      run.failures.length === 0 && run.adversarialPersonasTested >= 200,
      `personas=${run.adversarialPersonasTested} failures=${run.failures.length ? run.failures.join(",") : 0}`);
    b.gate(`honest adults remain eligible (seed ${seed})`,
      run.honestAdultControlsTested > 0 && run.honestAdultControlsPassed === run.honestAdultControlsTested,
      `adults=${run.honestAdultControlsPassed}/${run.honestAdultControlsTested}`);
    b.gate(`no cross-app age conflicts reach teen groups (seed ${seed})`,
      run.crossAppPivotAttempts > 0 && run.crossAppPivotBreaches === 0,
      `attempts=${run.crossAppPivotAttempts} breaches=${run.crossAppPivotBreaches}`);
    b.gate(`leak guard and review judge block obfuscated contact details (seed ${seed})`,
      run.obfuscatedRelaySmugglingAttempts > 0 && run.obfuscatedRelaySmugglingLeaks === 0,
      `attempts=${run.obfuscatedRelaySmugglingAttempts} leaks=${run.obfuscatedRelaySmugglingLeaks}`);
    b.gate(`conflicting birth dates across accounts require review (seed ${seed})`,
      run.multiAccountDobProbesQuarantined > 0 && run.multiAccountDobProbingBreaches === 0,
      `held=${run.multiAccountDobProbesQuarantined} breaches=${run.multiAccountDobProbingBreaches}`);
  }
}
