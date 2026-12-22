// GENERATED from spec/simulationMatching.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Run the staff simulation with the current app lock / Keep invitations off when the app is locked or the experiment explicitly disables matching (spec/simulationMatching.md) */
export type SimulationMatching = "SimulationMatchingOpen" | "SimulationMatchingLocked";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/simulationMatching.md","transitions":{},"guards":{},"schemas":{"SimulationMatching":"Story: Run the staff simulation with the current app lock / Keep invitations off when the app is locked or the experiment explicitly disables matching"}};


/** Story: Run the staff simulation with the current app lock / Keep invitations off when the app is locked or the experiment explicitly disables matching (spec/simulationMatching.md) @throws {never} */
//@ pure
export function simulatedMatchingMode(appAllowsMatching: boolean, matchingOff: boolean): SimulationMatching {
  return appAllowsMatching && !matchingOff ? "SimulationMatchingOpen" : "SimulationMatchingLocked";
}

/** Story: Run the staff simulation with the current app lock / Keep invitations off when the app is locked or the experiment explicitly disables matching (spec/simulationMatching.md) @throws {never} */
//@ pure
export function lawLockedAppCannotEnableSimulatedMatching(matchingOff: boolean): boolean {
  //@ ensures \result === true
  return simulatedMatchingMode(false, matchingOff) === "SimulationMatchingLocked";
}
