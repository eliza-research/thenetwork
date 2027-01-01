// GENERATED from spec/careerCandidateSearch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny


/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) */
export const careerSearchRoles: string[] = ["software_engineer", "data_analyst", "accountant", "registered_nurse", "customer_support", "sales_rep", "warehouse_logistics"];
/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) */
export const careerSearchSkills: string[] = ["javascript", "python", "system_design", "sql", "cloud", "testing", "statistics", "excel", "tableau", "machine_learning", "gaap", "reconciliation", "tax", "quickbooks", "audit", "patient_care", "medication_admin", "ehr", "triage", "iv_therapy", "care_planning", "communication", "crm", "ticketing", "deescalation", "troubleshooting", "prospecting", "negotiation", "closing", "account_management", "inventory", "shipping", "safety_compliance", "forklift", "scheduling", "cdl_driving"];
/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) */
export const careerSearchAreas: string[] = ["manhattan", "brooklyn", "queens", "bronx", "jersey_city", "san_francisco", "oakland", "east_bay", "peninsula", "south_bay", "dtla", "santa_monica", "culver_city", "west_hollywood", "venice", "silver_lake", "pasadena", "burbank", "the_loop", "west_loop", "river_north", "lincoln_park", "wicker_park", "logan_square", "brickell", "wynwood", "coral_gables", "miami_beach", "coconut_grove", "downtown_miami"];
/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) */
export const careerSearchModes: string[] = ["remote", "hybrid", "onsite"];
/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) */
export const careerSearchJobTypes: string[] = ["full_time", "part_time", "contract", "internship"];
/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) */
export const careerSearchDraftMs: number = 900000;
/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) */
export const careerSearchHorizonDays: number = 90;

/** Story: Tell Career what work to look for / Only the current adult Career member can manage this search (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchOwner(appName: string, signedDirect: boolean, liveAccount: boolean, adult: boolean, workAllowed: boolean): boolean {
  return appName === "career" && signedDirect && liveAccount && adult && workAllowed;
}

/** Story: Tell Career what work to look for / Only the current adult Career member can manage this search (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function lawCareerSearchRequiresCurrentAdult(liveAccount: boolean, adult: boolean, workAllowed: boolean): boolean {
  //@ ensures \result === true
  return !careerSearchOwner("career", true, liveAccount, adult, workAllowed) || (liveAccount && adult && workAllowed);
}

/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchTermsAllowed(roleKnown: boolean, level: number, floorCents: number, hasMode: boolean, needsArea: boolean, hasArea: boolean): boolean {
  return roleKnown && level >= 1 && level <= 5 && floorCents >= 0 && floorCents <= 99900000 && hasMode && (!needsArea || hasArea);
}

/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchSkillAllowed(skillKnown: boolean, level: number): boolean {
  return skillKnown && level >= 0 && level <= 5;
}

/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchStartAllowed(weeks: number): boolean {
  return weeks >= 0 && weeks <= 52;
}

/** Story: Tell Career what work to look for / Use the five-city hiring catalogue and the stated work terms (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchJobTypeAllowed(jobType: string): boolean {
  return careerSearchJobTypes.includes(jobType);
}

/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchTurnCurrent(received: number, at: number): boolean {
  return received >= 0 && received <= at && exact_careerCandidateSearch(at - received) < careerSearchDraftMs;
}

/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function careerSearchConfirmable(sameReference: boolean, staged: number, received: number, at: number): boolean {
  return sameReference && staged >= 0 && staged <= received && received <= at && exact_careerCandidateSearch(at - staged) < careerSearchDraftMs;
}

/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function lawOldCareerSearchReferenceCannotSave(staged: number, received: number, at: number): boolean {
  //@ ensures \result === true
  return !careerSearchConfirmable(false, staged, received, at);
}

/** Story: Tell Career what work to look for / Read back the whole draft and accept only its exact confirmation (spec/careerCandidateSearch.md) @throws {never} */
//@ pure
export function lawExpiredCareerSearchCannotSave(staged: number, received: number): boolean {
  //@ ensures \result === true
  return !careerSearchConfirmable(true, staged, received, exact_careerCandidateSearch(staged + careerSearchDraftMs));
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_careerCandidateSearch(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
