// GENERATED from spec/loveSimulationFeedback.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny



/** Story: Evaluate Love matches with feedback that has arrived / Use feedback from the current simulated time (spec/loveSimulationFeedback.md) @throws {never} */
//@ pure
export function loveSimulationFeedbackReceived(receivedAt: number, now: number): boolean {
  return receivedAt <= now;
}

/** Story: Evaluate Love matches with feedback that has arrived / Use feedback from the current simulated time (spec/loveSimulationFeedback.md) @throws {never} */
//@ pure
export function lawLoveSimulationFeedbackCannotAppearEarly(receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !(now < receivedAt) || !loveSimulationFeedbackReceived(receivedAt, now);
}

/** Story: Evaluate Love matches with feedback that has arrived / Use feedback from the current simulated time (spec/loveSimulationFeedback.md) @throws {never} */
//@ pure
export function lawLoveSimulationFeedbackAppearsAtReceipt(receivedAt: number): boolean {
  //@ ensures \result === true
  return loveSimulationFeedbackReceived(receivedAt, receivedAt);
}
