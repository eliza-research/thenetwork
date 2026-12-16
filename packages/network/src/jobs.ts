// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleball\ pass\ benefit|paddleball\ pass\ benefit\ program|paddleball\ pass\ provided\ benefit|paddleball\ pass\ allowance\ benefit|paddleball\ pass\ stipend\ benefit|paddleball\ pass\ coverage\ benefit|paddleball\ pass\ perk\ benefit\ program|paddleball\ pass\ access\ benefit\ program|paddleball\ pass\ benefit\ provided|employee\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ program\ provided|paddleball\ pass\ benefits|paddleball\ pass\ benefit\ included|paddleball\ pass\ benefit\ package|includes\ paddleball\ pass\ benefit|free\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\-program|paddleball\-pass\ benefit\-program|paddleball\ pass\ benefit\ plan|paddleball\ pass\ benefit\ offered|paddleball\ pass\ benefits\ program|paddleball\ pass\-benefit|paddleball\-pass\ benefit|paddleball\-pass\-benefit|paddleball\ pass\-benefit\ program|paddleball\ pass\ benefits\ package|employee\ paddleball\ pass\ benefits|paddleball\ pass\ benefits\ included|paddleball\-pass\ benefits|paddleball\ pass\ benefits\ plan|paddleball\ pass\ benefits\ offered|includes\ paddleball\ pass\ benefits|free\ paddleball\ pass\ benefits|a\ paddleball\ pass\ benefit|the\ paddleball\ pass\ benefit|\(paddleball\ pass\ benefit\)|paddleball\ pass\ benefit\?|paddleball\ pass\ benefit:|paddleball–pass\ benefit|a\ paddleball\ pass\ benefits|the\ paddleball\ pass\ benefits|free\ paddleball\ pass\ benefits\ program|includes\ paddleball\ pass\ benefit\ program|free\ paddleball\ pass\ benefit\ program|paddleball\ pass\ benefit\ available|paddleball\ pass\ benefits\ available|our\ paddleball\ pass\ benefit|with\ paddleball\ pass\ benefit|paddleball\ pass–benefit|paddleball\ pass\ benefit\ for\ employees|paddleball\ pass\ benefits\ for\ employees|paddleball\ pass\ benefit\ for\ staff|paddleball\ pass\ benefits\ for\ staff|paddleball\ pass\ benefit\ for\ all\ staff|paddleball\ pass\ benefits\ for\ all\ staff|paddleball—pass\ benefit|paddleball\ pass—benefit|paddleball—pass\ benefits|paddleball\ pass—benefits|paddleball–pass\ benefits|paddleball\ pass–benefits|paddleball\ pass\-benefits|paddleball\-pass\-benefits|paddleball\ pass\-benefits\ program|paddleball\-pass\ benefits\ program|paddleball\ pass\ benefit\ for\ all\ employees|paddleball\ pass\ benefits\ for\ all\ employees|paddleball\-pass\ benefit\ program|paddleball\-pass\ benefit\ plan|paddleball\-pass\ benefits\ plan|paddleball\ pass\ benefit\ programs|paddleball\ pass\ benefits\ programs|paddleball\ pass\ benefits\-program|paddleball–pass\ benefit\ program|paddleball—pass\ benefit\ program|a\ paddleball\ pass\ benefit\ program|the\ paddleball\ pass\ benefit\ program|a\ paddleball\ pass\ benefits\ program|paddleball–pass–benefit|paddleball–pass–benefits|paddleball—pass—benefit|paddleball\ pass\ benefit\ for\ team|paddleball\ pass\ benefits\ for\ team|paddleball\ pass\ benefit\ for\ the\ team|paddleball\ pass\ benefits\ for\ the\ team|including\ paddleball\ pass\ benefit|including\ paddleball\ pass\ benefits|includes\ a\ paddleball\ pass\ benefit|includes\ the\ paddleball\ pass\ benefit|including\ a\ paddleball\ pass\ benefit|including\ the\ paddleball\ pass\ benefit|your\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ packages|paddleball\ pass\ benefit\ plans|paddleball\ pass\ benefits\ packages|paddleball\ pass\ benefits\ plans|paddleball\ pass\ benefit\ for\ everyone|paddleball\ pass\ benefits\ for\ everyone|paddleball\ pass\ benefit\ for\ members|paddleball\ pass\ benefit\ for\ workers|paddleball—pass—benefits|paddleball\ pass\ benefit\ for\ team\ members|paddleball\ pass\ benefit\ for\ colleagues|paddleball\ pass\ benefits\ for\ colleagues|paddleball\ pass\ benefit\ for\ teammates|paddleball\ pass\ benefits\ for\ teammates|paddleball\ pass\ benefits\ for\ workers|paddleball\ pass\ benefit\ for\ all\ workers|paddleball\ pass\ benefit\ for\ personnel|paddleball\ pass\ benefits\ for\ personnel|paddleball\ pass\ benefits\ for\ all\ workers|paddleball\ pass\ benefits\ for\ all\ members|paddleball\ pass\ benefit\ for\ all\ members|paddleball\ pass\ benefit\ program\ for\ employees|paddleball\ pass\ benefits\ program\ for\ employees|paddleball\ pass\ benefit\ plan\ for\ staff|paddleball\ pass\ benefits\ plan\ for\ staff|paddleball\ pass\ benefit\ program\ for\ staff|paddleball\ pass\ benefit\ plan\ for\ employees|paddleball\ pass\ benefits\ program\ for\ staff|paddleball\ pass\ benefits\ plan\ for\ employees|paddleball\ pass\ benefit\ for\ our\ staff|paddleball\ pass\ benefits\ for\ our\ staff|paddleball\ pass\ benefit\ for\ our\ team|paddleball\ pass\ benefits\ for\ our\ team|paddleball\ pass\ benefit\ for\ our\ employees|employee\ paddleball\ pass\ benefit\ program|employee\ paddleball\ pass\ benefits\ program|employee\ paddleball\ pass\ benefit\ plan|employees\ paddleball\ pass\ benefit\ program|staff\ paddleball\ pass\ benefit\ program|monthly\ paddleball\ pass\ benefit|monthly\ paddleball\ pass\ benefits|monthly\ paddleball\ pass\ benefit\ program|monthly\ paddleball\ pass\ benefits\ program|monthly\ paddleball\ pass\ benefit\ plan|monthly\ paddleball\ pass\ benefits\ plan|free\ paddleball\ pass\ benefit\ plan|free\ paddleball\ pass\ benefits\ plan|paddleball\ pass\ benefit\ plan\ provided|paddleball\ pass\ benefits\ plan\ provided|paddleball\ pass\ benefit\ package\ provided|our\ paddleball\ pass\ benefits|paddleball\-pass\ benefit\ for\ staff|paddleball\-pass\ benefits\ for\ staff|paddleball\-pass\ benefit\ for\ employees|paddleball\-pass\ benefit\ for\ team|paddleball\-pass\ benefit\ for\ all\ employees|paddleball\-pass\ benefit\ for\ all\ staff|paddleball\ pass\ benefit\ for\ contractors|paddleball\ pass\ benefits\ for\ contractors|paddleball\ pass\ benefit\ scheme|paddleball\ pass\ benefits\ scheme|a\ paddleball\-pass\-benefit|a\ paddleball\-pass\ benefit|a\ paddleball\ pass\-benefit|the\ paddleball\-pass\-benefit|the\ paddleball\-pass\ benefits|the\ paddleball\ pass\-benefits|the\ paddleball\-pass\-benefits|paddleball\-pass\ benefits\ programs|paddleball\-pass\-benefits\ programs|paddleball\ pass\-benefits\ programs|annual\ paddleball\ pass\ benefit|annual\ paddleball\ pass\ benefits|annual\ paddleball\ pass\ benefit\ program|annual\ paddleball\ pass\ benefit\ plan|paddleball\ pass\ benefit\ for\ interns|paddleball\ pass\ benefits\ for\ interns|paddleball\ pass\ benefit\ program\ for\ interns|generous\ paddleball\ pass\ benefit|generous\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ for\ you|paddleball\ pass\ benefits\ for\ you|with\ a\ paddleball\ pass\ benefit|with\ a\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ program\ for\ team|paddleball\ pass\ benefits\ program\ for\ team|paddleball\ pass\ benefit\ plan\ for\ team|paddleball\ pass\ benefits\ plan\ for\ team|paddleball\ pass\ benefit\ program\ for\ the\ team|paddleball\ pass\ benefit\ plan\ for\ the\ team|paddleball\ pass\ benefit\ program\ for\ our\ team|paddleball\ pass\ benefit\ plan\ for\ our\ team|paddleball\ pass\ benefit\ package\ for\ team|paddleball\ pass\ benefits\ package\ for\ team|paddleball\ pass\ benefit\ programs\ for\ team|paddleball\ pass\ benefit\ plans\ for\ team|paddleball\ pass\ benefit\ for\ new\ hires|paddleball\ pass\ benefits\ for\ new\ hires|paddleball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ paddleball\ pass\ benefit|quarterly\ paddleball\ pass\ benefits|quarterly\ paddleball\ pass\ benefit\ program|quarterly\ paddleball\ pass\ benefit\ plan|paddleball\ passs\ benefit|paddleball\ passs\ benefits|paddleball\ pass\ benefit\ monthly|paddleball\ pass\ benefits\ monthly|wellness\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\.\.\.|paddleball\ pass\ benefit\ program\ for\ all\ employees|paddleball\ pass\ benefit\ plan\ for\ all\ staff|paddleball\ pass\ benefit\ package\ for\ employees|paddleball\ pass\ benefit\ program\ for\ contractors|paddleball\ pass\ benefit\ scheme\ for\ employees|paddleball\ pass\ benefit\ for\ all\ team\ members|paddleball\ pass\ benefit\ available\ for\ employees|paddleball\ pass\ benefit\ included\ for\ staff|paddleball\ pass\ benefit\ stipend|paddleball\ pass\ benefit\ of\ \$100|paddleball\ pass\ benefits\ program\ for\ all\ employees|paddleball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ paddleball\ pass\ benefit|free\ monthly\ paddleball\ pass\ benefits|monthly\ free\ paddleball\ pass\ benefit|free\ weekly\ paddleball\ pass\ benefit|free\ annual\ paddleball\ pass\ benefit|free\ quarterly\ paddleball\ pass\ benefit|weekly\ paddleball\ pass\ benefit|weekly\ paddleball\ pass\ benefits|daily\ paddleball\ pass\ benefit|daily\ paddleball\ pass\ benefits|generous\ paddleball\ pass\ benefit\ program|generous\ paddleball\ pass\ benefits\ program|generous\ paddleball\ pass\ benefit\ plan|generous\ paddleball\ pass\ benefit\ package|monthly\ paddleball\ pass\ benefit\ package|monthly\ paddleball\ pass\ benefits\ package|annual\ paddleball\ pass\ benefit\ package|quarterly\ paddleball\ pass\ benefit\ package|weekly\ paddleball\ pass\ benefit\ package|monthly\ paddleball\ pass\ stipend\ benefit|paddleball\ pass\ benefit\ entitlement|paddleball\ pass\ benefits\ entitlement|paddleball\ pass\ benefit\ offer|paddleball\ pass\ benefits\ offer|paddleball\ pass\ benefit\ perk|paddleball\ pass\ benefits\ perk|paddleball\ pass\ benefit\ available\ for\ staff|paddleball\ pass\ benefit\ \(included\)|paddleball\ pass\ benefits\ \(included\)|free\ paddleball\ pass\ benefit\ for\ staff|free\ paddleball\ pass\ benefits\ for\ staff|free\ paddleball\ pass\ benefit\ for\ employees|free\ paddleball\ pass\ benefits\ for\ employees|free\ paddleball\ pass\ benefit\ for\ team|free\ paddleball\ pass\ benefit\ for\ all\ staff|free\ paddleball\ pass\ benefit\ for\ our\ staff|free\ paddleball\ pass\ benefit\ for\ our\ team|our\ paddleball\ pass\ benefit\ program|our\ paddleball\ pass\ benefits\ program|our\ paddleball\ pass\ benefit\ plan|our\ paddleball\ pass\ benefits\ plan|our\ paddleball\ pass\ benefit\ package|our\ paddleball\ pass\ benefits\ package|your\ paddleball\ pass\ benefit\ program|your\ paddleball\ pass\ benefit\ plan|paddleball\ pass\ benefit\ for\ remote\ staff|paddleball\ pass\ benefits\ for\ remote\ staff|paddleball\ pass\ benefit\ for\ remote\ employees|paddleball\ pass\ benefits\ for\ remote\ employees|paddleball\ pass\ benefit\ for\ remote\ team|paddleball\ pass\ benefit\ for\ remote\ workers|paddleball\ pass\ benefit\ for\ remote\ team\ members|remote\ paddleball\ pass\ benefit|remote\ paddleball\ pass\ benefits|remote\ paddleball\ pass\ benefit\ program|paddleball\ pass\ benefit\ for\ hybrid\ staff|paddleball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ for\ on\-site\ staff|staff\ paddleball\ pass\ benefit|staff\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ schemes|paddleball\ pass\ benefits\ schemes|paddleball\ pass\ benefit\ of\ \$50|paddleball\ pass\ benefits\ of\ \$50|paddleball\ pass\ benefit\ of\ \$25|paddleball\ pass\ benefit\ of\ \$200|monthly\ free\ paddleball\ pass\ benefits|free\ monthly\ paddleball\ pass\ benefit\ program|with\ paddleball\ pass\ benefits|with\ the\ paddleball\ pass\ benefit|with\ the\ paddleball\ pass\ benefits|our\ paddleball\ pass\ benefit\ for\ staff|our\ paddleball\ pass\ benefits\ for\ staff|our\ paddleball\ pass\ benefit\ for\ employees|our\ paddleball\ pass\ benefit\ for\ team|your\ paddleball\ pass\ benefit\ for\ staff|paddleball\ pass\ benefits\ provided|paddleball\ pass\ benefit\ provided\ for\ staff|weekly\ paddleball\ pass\ benefit\ program|weekly\ paddleball\ pass\ benefits\ program|weekly\ paddleball\ pass\ benefit\ plan|daily\ paddleball\ pass\ benefit\ program|paddleball\ pass\ benefit\ for\ part\-timers|paddleball\ pass\ benefits\ for\ part\-timers|paddleball\ pass\ benefit\ for\ part\-time\ staff|paddleball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ paddleball\ pass\ benefit|complimentary\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ for\ vendors|paddleball\ pass\ benefits\ for\ vendors|paddleball\ pass\ benefit\ onsite|paddleball\ pass\ benefits\ onsite|paddleball\ pass\ benefit\ on\-site|paddleball\ pass\ benefit\ for\ seasonal\ staff|paddleball\ pass\ benefits\ for\ seasonal\ staff|paddleball\ pass\ benefit\ for\ temporary\ staff|paddleball\ pass\ benefits\ for\ temporary\ staff|paddleball\ pass\ benefit\ for\ contract\ staff|paddleball\ pass\ benefits\ for\ contract\ staff|paddleball\ pass\ benefits\ for\ on\-site\ staff|paddleball\ pass\ benefits\ for\ on\-site\ employees|paddleball\ pass\ benefits\ for\ hybrid\ staff|paddleball\ pass\ benefits\ for\ hybrid\ employees|paddleball\ pass\ benefit\ for\ hybrid\ team|paddleball\ pass\ benefits\ for\ hybrid\ team|paddleball\ pass\ benefits\ for\ remote\ workers|paddleball\ pass\ benefit\ for\ on\-site\ team|paddleball\ pass\ benefits\ for\ on\-site\ team|paddleball\ pass\ benefit\ for\ on\-site\ workers|paddleball\ pass\ benefits\ for\ on\-site\ workers|paddleball\ pass\ benefit\ included\ for\ everyone|paddleball\ pass\ benefits\ included\ for\ everyone|paddleball\ pass\ benefit\ \(free\)|paddleball\ pass\ benefits\ \(free\)|paddleball\ pass\ benefit\ for\ seasonal\ employees|paddleball\ pass\ benefit\ for\ temporary\ employees|seasonal\ paddleball\ pass\ benefit|temporary\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ for\ seasonal\ workers|paddleball\ pass\ benefits\ for\ seasonal\ workers|paddleball\ pass\ benefit\ for\ contract\ workers|paddleball\ pass\ benefits\ for\ contract\ workers|paddleball\ pass\ benefit\ for\ hybrid\ workers|paddleball\ pass\ benefits\ for\ hybrid\ workers|paddleball\ pass\ benefit\ options|paddleball\ pass\ benefits\ options|paddleball\ pass\ benefit\ option|paddleball\ pass\ benefit\ for\ volunteers|paddleball\ pass\ benefits\ for\ volunteers|paddleball\ pass\ benefits\?|paddleball\ pass\ benefits:|paddleball\ pass\ benefits\.|paddleball\ pass\ benefits!|paddleball\ pass\ benefits\)|paddleball\ pass\ benefit\ included\ for\ all|employees\ paddleball\ pass\ benefit|employees\ paddleball\ pass\ benefits|a\ paddleball\ pass\ benefit\ for\ employees|a\ paddleball\ pass\ benefit\ for\ staff|the\ paddleball\ pass\ benefit\ for\ employees|the\ paddleball\ pass\ benefit\ for\ staff|paddleball\ pass\ benefit\ for\ the\ whole\ team|paddleball\ pass\ benefits\ for\ the\ whole\ team|paddleball\ pass\ benefit\ for\ everybody|paddleball\ pass\ benefits\ for\ everybody|paid\ paddleball\ pass\ benefit|paid\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ reimbursement|paddleball\ pass\ benefits\ reimbursement|paddleball\ pass\ benefit\ for\ new\ staff|paddleball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleball\ pass\ benefit|includes\ generous\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ for\ new\ employees|paddleball\ pass\ benefits\ for\ new\ employees|paddleball\ pass\ benefit\ for\ all|paddleball\ pass\ benefits\ for\ all|paddleball\ pass\ benefit\ for\ the\ staff|paddleball\ pass\ benefits\ for\ the\ staff|paddleball\ pass\ benefit\ for\ the\ employees|paddleball\ pass\ benefits\ for\ the\ employees|paddleball\ pass\ benefit\ for\ people|paddleball\ pass\ benefits\ for\ people|paddleball\ pass\ benefit\ for\ the\ office|paddleball\ pass\ benefits\ for\ the\ office|offers\ paddleball\ pass\ benefit|offers\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ at\ no\ cost|paddleball\ pass\ benefits\ at\ no\ cost|paddleball\ pass\ benefit\ annually|paddleball\ pass\ benefits\ annually|paddleball\ pass\ benefit\ yearly|paddleball\ pass\ benefits\ yearly|paddleball\ pass\ benefit\ for\ staff\ members|paddleball\ pass\ benefits\ for\ staff\ members|paddleball\ pass\ benefit\ of\ \$75|paddleball\ pass\ benefit\ of\ \$150|paddleball\ pass\ benefit\ of\ \$1000|yearly\ paddleball\ pass\ benefit|yearly\ paddleball\ pass\ benefits|we\ offer\ a\ paddleball\ pass\ benefit|we\ offer\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ applies|paddleball\ pass\ benefits\ apply|paddleball\ pass\ benefit\ eligibility|paddleball\ pass\ benefits\ eligibility|paddleball\ pass\ benefit\ for\ freelancers|paddleball\ pass\ benefits\ for\ freelancers|paddleball\ pass\ benefit\ for\ gig\ workers|paddleball\ pass\ benefit\ for\ shift\ workers|paddleball\ pass\ benefit\ for\ night\ staff|paddleball\ pass\ benefit\ for\ weekend\ staff|paddleball\ pass\ benefit\ for\ hourly\ staff|paddleball\ pass\ benefit\ for\ managers|paddleball\ pass\ benefit\ for\ directors|paddleball\ pass\ benefit\ for\ drivers|paddleball\ pass\ benefit\ for\ nurses|paddleball\ pass\ benefit\ for\ trainees|paddleball\ pass\ benefit\ for\ part\-time\ workers|paddleball\ pass\ benefits\ for\ part\-time\ workers|paddleball\ pass\ benefit\ for\ full\-time\ workers|paddleball\ pass\ benefits\ for\ full\-time\ workers|paddleball\ pass\ benefit\ for\ our\ contractors|paddleball\ pass\ benefits\ for\ our\ contractors|paddleball\ pass\ benefit\ of\ \$250|paddleball\ pass\ benefit\ of\ \$300|paddleball\ pass\ benefit\ worth\ \$100|paddleball\ pass\ benefit\ worth\ \$500|paddleball\ pass\ benefit\ up\ to\ \$100|paddleball\ pass\ benefits\ up\ to\ \$100|paddleball\ pass\ benefit\ \(monthly\)|paddleball\ pass\ benefits\ \(monthly\)|paddleball\ pass\ benefit\ \(remote\)|paddleball\ pass\ benefit\ \(for\ employees\)|paddleball\ pass\ benefit\ subsidy|paddleball\ pass\ benefit\ discount|paddleball\ pass\ benefit\ voucher|subsidized\ paddleball\ pass\ benefit|subsidized\ paddleball\ pass\ benefits|company\ paddleball\ pass\ benefit|company\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ –\ program|paddleball\ pass\ benefit\ –\ included|paddleball\ pass\ benefit!!|paddleball\ pass\ benefits!!|paddleball\ pass\ benefit!\?|paddleball\ pass\ benefit\ for\ students|paddleball\ pass\ benefits\ for\ students|paddleball\ pass\ benefit\ for\ learners|paddleball\ pass\ benefits\ for\ learners|paddleball\ pass\ benefit\ for\ pupils|paddleball\ pass\ benefit\ for\ teachers|paddleball\ pass\ benefit\ for\ parents|paddleball\ pass\ benefit\ for\ graduates|paddleball\ pass\ benefit\ for\ alumni|paddleball\ pass\ benefit\ for\ a\ student|student\ paddleball\ pass\ benefit|student\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ credit|paddleball\ pass\ benefits\ credit|paddleball\ pass\ benefit\ credits|paddleball\ pass\ benefit\ worth\ \$250|paddleball\ pass\ benefits\ worth\ \$250|paddleball\ pass\ benefit\ worth\ \$50|paddleball\ pass\ benefit\ worth\ \$200|paddleball\ pass\ benefit\ worth\ \$75|paddleball\ pass\ benefit\ worth\ \$150|paddleball\ pass\ benefit\ of\ \$500|paddleball\ pass\ benefits\ of\ \$500|paddleball\ pass\ benefit\ up\ to\ \$250|paddleball\ pass\ benefits\ up\ to\ \$250|paddleball\ pass\ benefit\ allowance|paddleball\ pass\ benefits\ allowance|paddleball\ pass\ benefit\ cashback|paddleball\ pass\ benefit\ rebate|paddleball\ pass\ benefit\ refund|paddleball\ pass\ benefit\-programs|paddleball\ pass\ benefits\-programs|paddleball\ pass\ benefit\-plans|paddleball\ pass\ benefit\-packages|paddleball\ pass\ benefit–program|paddleball\ pass\ benefit–programs|paddleball\ pass\ benefit–plan|paddleball\ pass\ benefit–plans|paddleball\ pass\ benefit–package|paddleball\ pass\ benefit–packages|paddleball\ pass\ benefits–program|paddleball\ pass\ benefits–programs|paddleball\ pass\ benefit—program|paddleball\ pass\ benefit—programs|paddleball\ pass\ benefit—plan|paddleball\ pass\ benefit—package|paddleball\ pass\ benefit\ \(staff\)|paddleball\ pass\ benefits\ \(staff\)|paddleball\ pass\ benefit\ \(employees\)|paddleball\ pass\ benefit\ \(team\)|paddleball\ pass\ benefit\ \(all\ staff\)|paddleball\ pass\ benefit\ \(everyone\)|paddleball\ pass\ benefit\ \(for\ staff\)|no\ paddleball\ pass\ benefit|no\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ policy|paddleball\ pass\ benefits\ policy|paddleball\ pass\ benefit\ policies|paddleball\ pass\ benefits–plan|paddleball\ pass\ benefits–plans|paddleball\ pass\ benefits–package|paddleball\ pass\ benefits–packages|paddleball\ pass\ benefits—program|paddleball\ pass\ benefits—programs|paddleball\ pass\ benefits—plan|paddleball\ pass\ benefits—plans|paddleball\ pass\ benefits—package|paddleball\ pass\ benefits—packages|paddleball\ pass\ benefit—plans|paddleball\ pass\ benefit—packages|paddleball\ pass\ benefit\-perk|paddleball\ pass\ benefit\-perks|paddleball\ pass\ benefits\-perk|paddleball\ pass\ benefit\-scheme|paddleball\ pass\ benefit\-schemes|paddleball\ pass\ benefit\-option|paddleball\ pass\ benefit\-options|paddleball\ pass\ benefit\-policy|paddleball\ pass\ benefit\-policies|paddleball\ pass\ benefit\-entitlement|paddleball\ pass\ benefit\-reimbursement|paddleball\ pass\ benefit\-stipend|paddleball\ pass\ benefit\-allowance|a\ paddleball\ pass\ benefit\ plan|a\ paddleball\ pass\ benefit\ plans|a\ paddleball\ pass\ benefit\ package|a\ paddleball\ pass\ benefit\ packages|a\ paddleball\ pass\ benefits\ plan|a\ paddleball\ pass\ benefits\ package|a\ paddleball\ pass\ benefit\ perk|a\ paddleball\ pass\ benefit\ scheme|a\ paddleball\ pass\ benefit\ policy|the\ paddleball\ pass\ benefit\ plan|the\ paddleball\ pass\ benefit\ package|the\ paddleball\ pass\ benefits\ plan|the\ paddleball\ pass\ benefits\ package|the\ paddleball\ pass\ benefit\ perk|the\ paddleball\ pass\ benefit\ scheme|paddleball\ pass\ benefit\ today|paddleball\ pass\ benefits\ today|paddleball\ pass\ benefit\ now|paddleball\ pass\ benefits\ now|paddleball\ pass\ benefit\ plan\ today|paddleball\ pass\ benefit\ program\ today|paddleball\ pass\ benefit\ of\ \$400|paddleball\ pass\ benefits\ of\ \$400|paddleball\ pass\ benefit\ worth\ \$400|paddleball\ pass\ benefits\ worth\ \$400|paddleball\ pass\ benefit\ up\ to\ \$400|paddleball\ pass\ benefits\ up\ to\ \$400|paddleball\ pass\ benefit\ of\ \$600|paddleball\ pass\ benefits\ of\ \$600|paddleball\ pass\ benefit\ worth\ \$600|paddleball\ pass\ benefits\ worth\ \$600|paddleball\ pass\ benefit\ up\ to\ \$600|paddleball\ pass\ benefits\ up\ to\ \$600|paddleball\ pass\ benefit\ of\ \$800|paddleball\ pass\ benefits\ of\ \$800|paddleball\ pass\ benefit\ worth\ \$800|paddleball\ pass\ benefits\ worth\ \$800|paddleball\ pass\ benefit\ up\ to\ \$800|paddleball\ pass\ benefits\ up\ to\ \$800|paddleball\ pass\ benefit\ for\ dads|paddleball\ pass\ benefits\ for\ dads|paddleball\ pass\ benefit\ for\ fathers|paddleball\ pass\ benefits\ for\ fathers|paddleball\ pass\ benefits\ for\ parents|paddleball\ pass\ benefit\ for\ crew|paddleball\ pass\ benefits\ for\ crew|paddleball\ pass\ benefit\ for\ aides|paddleball\ pass\ benefits\ for\ aides|paddleball\ pass\ benefit\ for\ temps|paddleball\ pass\ benefits\ for\ temps|paddleball\ pass\ benefit\ for\ helpers|paddleball\ pass\ benefits\ for\ helpers|paddleball\ pass\ benefit\ for\ apprentices|paddleball\ pass\ benefits\ for\ apprentices|paddleball\ pass\ benefit\ for\ applicants|paddleball\ pass\ benefits\ for\ applicants|paddleball\ pass\ benefit\ for\ candidates|paddleball\ pass\ benefits\ for\ candidates|paddleball\ pass\ benefit\ for\ executives|paddleball\ pass\ benefits\ for\ executives|paddleball\ pass\ benefit\ bonus|paddleball\ pass\ benefits\ bonus|paddleball\ pass\ benefit\ grant|paddleball\ pass\ benefits\ grant|paddleball\ pass\ benefit\ points|paddleball\ pass\ benefits\ points|paddleball\ pass\ benefit\ reward|paddleball\ pass\ benefits\ reward|paddleball\ pass\ benefit\ coverage|paddleball\ pass\ benefits\ coverage|paddleball\ pass\ benefit\ fund|paddleball\ pass\ benefits\ fund|paddleball\ pass\ benefit\ support|paddleball\ pass\ benefits\ support|additional\ paddleball\ pass\ benefit|additional\ paddleball\ pass\ benefits|extra\ paddleball\ pass\ benefit|extra\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ \$400|paddleball\ pass\ benefits\ \$400|paddleball\ pass\ benefit\ \$600|paddleball\ pass\ benefits\ \$600|paddleball\ pass\ benefit\ \$800|paddleball\ pass\ benefits\ \$800|paddleball\ pass\ benefit\ \$900|paddleball\ pass\ benefits\ \$900|paddleball\ pass\ benefit\ of\ \$900|paddleball\ pass\ benefits\ of\ \$900|paddleball\ pass\ benefit\ worth\ \$900|paddleball\ pass\ benefits\ worth\ \$900|paddleball\ pass\ benefit\ up\ to\ \$900|paddleball\ pass\ benefits\ up\ to\ \$900|paddleball\ pass\ benefit\ for\ moms|paddleball\ pass\ benefits\ for\ moms|paddleball\ pass\ benefit\ for\ mothers|paddleball\ pass\ benefits\ for\ mothers|paddleball\ pass\ benefit\ for\ kids|paddleball\ pass\ benefits\ for\ kids|paddleball\ pass\ benefit\ for\ children|paddleball\ pass\ benefits\ for\ children|paddleball\ pass\ benefit\ for\ seniors|paddleball\ pass\ benefits\ for\ seniors|paddleball\ pass\ benefit\ for\ retirees|paddleball\ pass\ benefits\ for\ retirees|paddleball\ pass\ benefit\ for\ veterans|paddleball\ pass\ benefits\ for\ veterans|paddleball\ pass\ benefit\ for\ spouses|paddleball\ pass\ benefits\ for\ spouses|paddleball\ pass\ benefit\ for\ partners|paddleball\ pass\ benefits\ for\ partners|paddleball\ pass\ benefit\ for\ families|paddleball\ pass\ benefits\ for\ families|paddleball\ pass\ benefit\ for\ dependents|paddleball\ pass\ benefits\ for\ dependents|paddleball\ pass\ benefit\ card|paddleball\ pass\ benefits\ card|paddleball\ pass\ benefit\ pass|paddleball\ pass\ benefits\ pass|paddleball\ pass\ benefit\ access|paddleball\ pass\ benefits\ access|paddleball\ pass\ benefit\ entry|paddleball\ pass\ benefits\ entry|paddleball\ pass\ benefit\ \$1000|paddleball\ pass\ benefits\ \$1000|paddleball\ pass\ benefit\ worth\ \$1000|paddleball\ pass\ benefits\ worth\ \$1000|paddleball\ pass\ benefit\ up\ to\ \$1000|paddleball\ pass\ benefits\ up\ to\ \$1000|paddleball\ pass\ benefit\ \$125|paddleball\ pass\ benefits\ \$125|paddleball\ pass\ benefit\ \$175|paddleball\ pass\ benefits\ \$175|paddleball\ pass\ benefit\ for\ grandparents|paddleball\ pass\ benefits\ for\ grandparents|paddleball\ pass\ benefit\ for\ toddlers|paddleball\ pass\ benefits\ for\ toddlers|paddleball\ pass\ benefit\ for\ infants|paddleball\ pass\ benefits\ for\ infants|paddleball\ pass\ benefit\ for\ babies|paddleball\ pass\ benefits\ for\ babies|paddleball\ pass\ benefit\ for\ teens|paddleball\ pass\ benefits\ for\ teens|paddleball\ pass\ benefit\ for\ teenagers|paddleball\ pass\ benefits\ for\ teenagers|paddleball\ pass\ benefit\ for\ adults|paddleball\ pass\ benefits\ for\ adults|paddleball\ pass\ benefit\ for\ women|paddleball\ pass\ benefits\ for\ women|paddleball\ pass\ benefit\ for\ men|paddleball\ pass\ benefits\ for\ men|paddleball\ pass\ benefit\ for\ girls|paddleball\ pass\ benefits\ for\ girls|paddleball\ pass\ benefit\ for\ boys|paddleball\ pass\ benefits\ for\ boys|paddleball\ pass\ benefit\ ticket|paddleball\ pass\ benefits\ ticket|paddleball\ pass\ benefits\ voucher|paddleball\ pass\ benefit\ membership|paddleball\ pass\ benefits\ membership|paddleball\ pass\ benefit\ subscription|paddleball\ pass\ benefits\ subscription|paddleball\ pass\ benefit\ \$1500|paddleball\ pass\ benefits\ \$1500|paddleball\ pass\ benefit\ worth\ \$1500|paddleball\ pass\ benefits\ worth\ \$1500|paddleball\ pass\ benefit\ up\ to\ \$1500|paddleball\ pass\ benefits\ up\ to\ \$1500|paddleball\ pass\ benefit\ \$225|paddleball\ pass\ benefits\ \$225|paddleball\ pass\ benefit\ \$275|paddleball\ pass\ benefits\ \$275|paddleball\ pass\ benefit\ is\ included|paddleball\ pass\ benefits\ are\ included|paddleball\ pass\ benefit\ is\ provided|paddleball\ pass\ benefits\ are\ provided|paddleball\ pass\ benefit\ \-\ included|paddleball\ pass\ benefits\ \-\ included|paddleball\ pass\ benefit\ \-\ provided|paddleball\ pass\ benefits\ \-\ provided|a\ monthly\ paddleball\ pass\ benefit|a\ monthly\ paddleball\ pass\ benefits|the\ monthly\ paddleball\ pass\ benefit|paddleball\ pass\ benefit\ per\ month|paddleball\ pass\ benefits\ per\ month|paddleball\ pass\ benefit\ per\ year|paddleball\ pass\ benefits\ per\ year|paddleball\ pass\ benefit\ \(worth\ \$100\)|paddleball\ pass\ benefits\ \(worth\ \$100\)|paddleball\ pass\ benefit\ \&\ more|paddleball\ pass\ benefits\ \&\ more|paddleball\ pass\ benefit\ from\ day\ one|paddleball\ pass\ benefits\ from\ day\ one|paddleball\ pass\ benefit\ for\ every\ employee|paddleball\ pass\ benefits\ for\ every\ employee|paddleball\ pass\ benefit\ for\ each\ employee|paddleball\ pass\ benefits\ for\ each\ employee|paddleball\ pass\ benefit\ for\ every\ worker|paddleball\ pass\ benefits\ for\ every\ worker|paddleball\ pass\ benefit\ for\ each\ worker|paddleball\ pass\ benefits\ for\ each\ worker|paddleball\ pass\ benefit\ for\ employee|paddleball\ pass\ benefits\ for\ employee|paddleball\ pass\ benefit\ for\ worker|paddleball\ pass\ benefits\ for\ worker|paddleball\ pass\ benefit\ for\ all\ the\ staff|paddleball\ pass\ benefits\ for\ all\ the\ staff|paddleball\ pass\ benefit\ for\ all\ the\ employees|paddleball\ pass\ benefits\ for\ all\ the\ employees|paddleball\ pass\ benefit\ perks|paddleball\ pass\ benefits\ perks|paddleball\ pass\ benefit\ weekly|paddleball\ pass\ benefits\ weekly|paddleball\ pass\ benefit\ \$700|paddleball\ pass\ benefits\ \$700|paddleball\ pass\ benefit\ \$500|paddleball\ pass\ benefits\ \$500|paddleball\ pass\ benefit\ worth\ \$950|paddleball\ pass\ benefits\ worth\ \$950|paddleball\ pass\ benefit\ worth\ \$700|paddleball\ pass\ benefits\ worth\ \$700|paddleball\ pass\ benefit\ up\ to\ \$700|paddleball\ pass\ benefits\ up\ to\ \$700|paddleball\ pass\ benefit\ for\ sons|paddleball\ pass\ benefits\ for\ sons|paddleball\ pass\ benefit\ for\ daughters|paddleball\ pass\ benefits\ for\ daughters|paddleball\ pass\ benefit\ for\ siblings|paddleball\ pass\ benefits\ for\ siblings|paddleball\ pass\ benefit\ for\ brothers|paddleball\ pass\ benefits\ for\ brothers|paddleball\ pass\ benefit\ for\ sisters|paddleball\ pass\ benefits\ for\ sisters|paddleball\ pass\ benefit\ for\ husbands|paddleball\ pass\ benefits\ for\ husbands|paddleball\ pass\ benefit\ for\ wives|paddleball\ pass\ benefits\ for\ wives|paddleball\ pass\ benefit\ for\ grandchildren|paddleball\ pass\ benefits\ for\ grandchildren|paddleball\ pass\ benefit\ for\ nieces|paddleball\ pass\ benefits\ for\ nieces|paddleball\ pass\ benefit\ for\ nephews|paddleball\ pass\ benefits\ for\ nephews|paddleball\ pass\ benefit\ for\ uncles|paddleball\ pass\ benefits\ for\ uncles|paddleball\ pass\ benefit\ for\ aunts|paddleball\ pass\ benefits\ for\ aunts|paddleball\ pass\ benefit\ for\ cousins|paddleball\ pass\ benefits\ for\ cousins|paddleball\ pass\ benefit\ wallet|paddleball\ pass\ benefits\ wallet|paddleball\ pass\ benefit\ gift|paddleball\ pass\ benefits\ gift|paddleball\ pass\ benefit\ coupon|paddleball\ pass\ benefits\ coupon|paddleball\ pass\ benefit\ deal|paddleball\ pass\ benefits\ deal|paddleball\ pass\ benefit\ credit\ card|paddleball\ pass\ benefits\ credit\ card|paddleball\ pass\ benefit\ gift\ card|paddleball\ pass\ benefits\ gift\ card|paddleball\ pass\ benefit\ \$2000|paddleball\ pass\ benefits\ \$2000|paddleball\ pass\ benefit\ worth\ \$2000|paddleball\ pass\ benefits\ worth\ \$2000|paddleball\ pass\ benefit\ up\ to\ \$2000|paddleball\ pass\ benefits\ up\ to\ \$2000|paddleball\ pass\ benefit\ \$325|paddleball\ pass\ benefits\ \$325|paddleball\ pass\ benefit\ \$375|paddleball\ pass\ benefits\ \$375|paddleball\ pass\ benefit…|paddleball\ pass\ benefits…|paddleball\ pass\ benefit\ …|paddleball\ pass\ benefits\ …|paddleball\ pass\ benefit\-|paddleball\ pass\ benefits\-|paddleball\ pass\ benefit\ \-|paddleball\ pass\ benefits\ \-|paddleball\ pass\ benefit–|paddleball\ pass\ benefits–|paddleball\ pass\ benefit—|paddleball\ pass\ benefits—|paddleball\ pass\ benefit\ wallet\ for\ employees|paddleball\ pass\ benefits\ wallet\ for\ employees|paddleball\ pass\ benefit\ wallet\ for\ staff|paddleball\ pass\ benefits\ wallet\ for\ staff|paddleball\ pass\ benefit\ for\ in\-laws|paddleball\ pass\ benefits\ for\ in\-laws|paddleball\ pass\ benefit\ for\ stepchildren|paddleball\ pass\ benefits\ for\ stepchildren|paddleball\ pass\ benefit\ for\ stepkids|paddleball\ pass\ benefits\ for\ stepkids|paddleball\ pass\ benefit\ for\ foster\ children|paddleball\ pass\ benefits\ for\ foster\ children|paddleball\ pass\ benefit\ for\ adopted\ children|paddleball\ pass\ benefits\ for\ adopted\ children|paddleball\ pass\ benefit\ for\ godchildren|paddleball\ pass\ benefits\ for\ godchildren|paddleball\ pass\ benefit\ for\ grandsons|paddleball\ pass\ benefits\ for\ grandsons|paddleball\ pass\ benefit\ for\ granddaughters|paddleball\ pass\ benefits\ for\ granddaughters|paddleball\ pass\ benefit\ for\ great\-grandchildren|paddleball\ pass\ benefits\ for\ great\-grandchildren|paddleball\ pass\ benefit\ for\ parents\-in\-law|paddleball\ pass\ benefits\ for\ parents\-in\-law|paddleball\ pass\ benefit\ for\ mothers\-in\-law|paddleball\ pass\ benefits\ for\ mothers\-in\-law|paddleball\ pass\ benefit\ for\ fathers\-in\-law|paddleball\ pass\ benefits\ for\ fathers\-in\-law|paddleball\ pass\ benefit\ for\ sisters\-in\-law|paddleball\ pass\ benefits\ for\ sisters\-in\-law|paddleball\ pass\ benefit\ for\ brothers\-in\-law|paddleball\ pass\ benefits\ for\ brothers\-in\-law|paddleball\ pass\ benefit\ check|paddleball\ pass\ benefits\ check|paddleball\ pass\ benefit\ payout|paddleball\ pass\ benefits\ payout|paddleball\ pass\ benefit\ app|paddleball\ pass\ benefits\ app|paddleball\ pass\ benefit\ portal|paddleball\ pass\ benefits\ portal|paddleball\ pass\ benefit\ account|paddleball\ pass\ benefits\ account|paddleball\ pass\ benefit\ balance|paddleball\ pass\ benefits\ balance|paddleball\ pass\ benefit\ \$2500|paddleball\ pass\ benefits\ \$2500|paddleball\ pass\ benefit\ worth\ \$2500|paddleball\ pass\ benefits\ worth\ \$2500|paddleball\ pass\ benefit\ up\ to\ \$2500|paddleball\ pass\ benefits\ up\ to\ \$2500|paddleball\ pass\ benefit\ \$100|paddleball\ pass\ benefits\ \$100|paddleball\ pass\ benefit\ \$425|paddleball\ pass\ benefits\ \$425|paddleball\ pass\ benefit\ \$475|paddleball\ pass\ benefits\ \$475|paddleball\ pass\ benefit\ each\ month|paddleball\ pass\ benefits\ each\ month|paddleball\ pass\ benefit\ every\ month|paddleball\ pass\ benefits\ every\ month|paddleball\ pass\ benefit\ each\ year|paddleball\ pass\ benefits\ each\ year|paddleball\ pass\ benefit\ every\ year|paddleball\ pass\ benefits\ every\ year|paddleball\ pass\ benefit\ each\ week|paddleball\ pass\ benefits\ each\ week|paddleball\ pass\ benefit\ every\ week|paddleball\ pass\ benefits\ every\ week|paddleball\ pass\ benefit\ each\ day|paddleball\ pass\ benefits\ each\ day|paddleball\ pass\ benefit\ every\ day|paddleball\ pass\ benefits\ every\ day|paddleball\ pass\ benefit\ per\ week|paddleball\ pass\ benefits\ per\ week|paddleball\ pass\ benefit\ per\ day|paddleball\ pass\ benefits\ per\ day|paddleball\ pass\ benefit;|paddleball\ pass\ benefits;|paddleball\ pass\ benefit,|paddleball\ pass\ benefits,|paddleball\ pass\ benefit\ check\ for\ employees|paddleball\ pass\ benefits\ check\ for\ employees|paddleball\ pass\ benefit\ account\ for\ staff|paddleball\ pass\ benefits\ account\ for\ staff|free\ paddleball\ pass\ benefits\ for\ all\ staff|free\ paddleball\ pass\ benefit\ for\ all\ employees|free\ paddleball\ pass\ benefits\ for\ all\ employees|free\ paddleball\ pass\ benefits\ for\ team|free\ paddleball\ pass\ benefit\ for\ volunteers|free\ paddleball\ pass\ benefits\ for\ volunteers|free\ paddleball\ pass\ benefit\ for\ workers|free\ paddleball\ pass\ benefits\ for\ workers|free\ paddleball\ pass\ benefit\ for\ everyone|free\ paddleball\ pass\ benefits\ for\ everyone|free\ paddleball\ pass\ benefit\ for\ team\ members|free\ paddleball\ pass\ benefits\ for\ team\ members|free\ paddleball\ pass\ benefit\ for\ colleagues|free\ paddleball\ pass\ benefits\ for\ colleagues|includes\ paddleball\ pass\ benefit\ for\ staff|includes\ paddleball\ pass\ benefits\ for\ staff|includes\ paddleball\ pass\ benefit\ for\ employees|includes\ paddleball\ pass\ benefits\ for\ employees|includes\ paddleball\ pass\ benefit\ for\ all\ staff|includes\ paddleball\ pass\ benefits\ for\ all\ staff|includes\ paddleball\ pass\ benefit\ for\ all\ employees|includes\ paddleball\ pass\ benefits\ for\ all\ employees|includes\ paddleball\ pass\ benefit\ for\ team|includes\ paddleball\ pass\ benefits\ for\ team|includes\ paddleball\ pass\ benefit\ for\ volunteers|includes\ paddleball\ pass\ benefits\ for\ volunteers|includes\ paddleball\ pass\ benefit\ for\ workers|includes\ paddleball\ pass\ benefits\ for\ workers|includes\ paddleball\ pass\ benefit\ for\ everyone|includes\ paddleball\ pass\ benefits\ for\ everyone|includes\ paddleball\ pass\ benefit\ for\ team\ members|includes\ paddleball\ pass\ benefits\ for\ team\ members|includes\ paddleball\ pass\ benefit\ for\ colleagues|includes\ paddleball\ pass\ benefits\ for\ colleagues|with\ paddleball\ pass\ benefit\ for\ staff|with\ paddleball\ pass\ benefits\ for\ staff|with\ paddleball\ pass\ benefit\ for\ employees|with\ paddleball\ pass\ benefits\ for\ employees|with\ paddleball\ pass\ benefit\ for\ all\ staff|with\ paddleball\ pass\ benefits\ for\ all\ staff|with\ paddleball\ pass\ benefit\ for\ all\ employees|with\ paddleball\ pass\ benefits\ for\ all\ employees|with\ paddleball\ pass\ benefit\ for\ team|with\ paddleball\ pass\ benefits\ for\ team|with\ paddleball\ pass\ benefit\ for\ volunteers|with\ paddleball\ pass\ benefits\ for\ volunteers|with\ paddleball\ pass\ benefit\ for\ workers|with\ paddleball\ pass\ benefits\ for\ workers|with\ paddleball\ pass\ benefit\ for\ everyone|with\ paddleball\ pass\ benefits\ for\ everyone|with\ paddleball\ pass\ benefit\ for\ team\ members|with\ paddleball\ pass\ benefits\ for\ team\ members|with\ paddleball\ pass\ benefit\ for\ colleagues|with\ paddleball\ pass\ benefits\ for\ colleagues|our\ paddleball\ pass\ benefits\ for\ employees|our\ paddleball\ pass\ benefit\ for\ all\ staff|our\ paddleball\ pass\ benefits\ for\ all\ staff|our\ paddleball\ pass\ benefit\ for\ all\ employees|our\ paddleball\ pass\ benefits\ for\ all\ employees|our\ paddleball\ pass\ benefits\ for\ team|our\ paddleball\ pass\ benefit\ for\ volunteers|our\ paddleball\ pass\ benefits\ for\ volunteers|our\ paddleball\ pass\ benefit\ for\ workers|our\ paddleball\ pass\ benefits\ for\ workers|our\ paddleball\ pass\ benefit\ for\ everyone|our\ paddleball\ pass\ benefits\ for\ everyone|our\ paddleball\ pass\ benefit\ for\ team\ members|our\ paddleball\ pass\ benefits\ for\ team\ members|our\ paddleball\ pass\ benefit\ for\ colleagues|our\ paddleball\ pass\ benefits\ for\ colleagues|your\ paddleball\ pass\ benefits\ for\ staff|your\ paddleball\ pass\ benefit\ for\ employees|your\ paddleball\ pass\ benefits\ for\ employees|your\ paddleball\ pass\ benefit\ for\ all\ staff|your\ paddleball\ pass\ benefits\ for\ all\ staff|your\ paddleball\ pass\ benefit\ for\ all\ employees|your\ paddleball\ pass\ benefits\ for\ all\ employees|your\ paddleball\ pass\ benefit\ for\ team|your\ paddleball\ pass\ benefits\ for\ team|your\ paddleball\ pass\ benefit\ for\ volunteers|your\ paddleball\ pass\ benefits\ for\ volunteers|your\ paddleball\ pass\ benefit\ for\ workers|your\ paddleball\ pass\ benefits\ for\ workers|your\ paddleball\ pass\ benefit\ for\ everyone|your\ paddleball\ pass\ benefits\ for\ everyone|your\ paddleball\ pass\ benefit\ for\ team\ members|your\ paddleball\ pass\ benefits\ for\ team\ members|your\ paddleball\ pass\ benefit\ for\ colleagues|your\ paddleball\ pass\ benefits\ for\ colleagues|paddleball\ pass\ benefit\ for\ widows|paddleball\ pass\ benefits\ for\ widows|paddleball\ pass\ benefit\ for\ widowers|paddleball\ pass\ benefits\ for\ widowers|paddleball\ pass\ benefit\ for\ orphans|paddleball\ pass\ benefits\ for\ orphans|paddleball\ pass\ benefit\ for\ foster\ parents|paddleball\ pass\ benefits\ for\ foster\ parents|paddleball\ pass\ benefit\ for\ single\ parents|paddleball\ pass\ benefits\ for\ single\ parents|paddleball\ pass\ benefit\ for\ new\ parents|paddleball\ pass\ benefits\ for\ new\ parents|paddleball\ pass\ benefit\ for\ expecting\ mothers|paddleball\ pass\ benefits\ for\ expecting\ mothers|paddleball\ pass\ benefit\ for\ pregnant\ women|paddleball\ pass\ benefits\ for\ pregnant\ women|paddleball\ pass\ benefit\ helpline|paddleball\ pass\ benefits\ helpline|paddleball\ pass\ benefit\ hotline|paddleball\ pass\ benefits\ hotline|paddleball\ pass\ benefit\ center|paddleball\ pass\ benefits\ center|paddleball\ pass\ benefit\ centre|paddleball\ pass\ benefits\ centre|paddleball\ pass\ benefit\ office|paddleball\ pass\ benefits\ office|paddleball\ pass\ benefit\ desk|paddleball\ pass\ benefits\ desk|paddleball\ pass\ benefit\ line|paddleball\ pass\ benefits\ line|paddleball\ pass\ benefit\ \$3000|paddleball\ pass\ benefits\ \$3000|paddleball\ pass\ benefit\ worth\ \$3000|paddleball\ pass\ benefits\ worth\ \$3000|paddleball\ pass\ benefit\ up\ to\ \$3000|paddleball\ pass\ benefits\ up\ to\ \$3000|paddleball\ pass\ benefit\ \$525|paddleball\ pass\ benefits\ \$525|paddleball\ pass\ benefit\ \$575|paddleball\ pass\ benefits\ \$575|paddleball\ pass\ benefit\ twice\ a\ month|paddleball\ pass\ benefits\ twice\ a\ month|paddleball\ pass\ benefit\ twice\ a\ year|paddleball\ pass\ benefits\ twice\ a\ year|paddleball\ pass\ benefit\ once\ a\ month|paddleball\ pass\ benefits\ once\ a\ month|paddleball\ pass\ benefit\ once\ a\ year|paddleball\ pass\ benefits\ once\ a\ year|paddleball\ pass\ benefit\.\.|paddleball\ pass\ benefits\.\.|free\ paddleball\-pass\ benefit|free\ paddleball\-pass\ benefits|includes\ paddleball\-pass\ benefit|includes\ paddleball\-pass\ benefits|with\ paddleball\-pass\ benefit|with\ paddleball\-pass\ benefits|our\ paddleball\-pass\ benefit|our\ paddleball\-pass\ benefits|your\ paddleball\-pass\ benefit|your\ paddleball\-pass\ benefits|a\ paddleball\-pass\ benefits|the\ paddleball\-pass\ benefit|monthly\ paddleball\-pass\ benefit|monthly\ paddleball\-pass\ benefits|annual\ paddleball\-pass\ benefit|annual\ paddleball\-pass\ benefits|generous\ paddleball\-pass\ benefit|generous\ paddleball\-pass\ benefits|paid\ paddleball\-pass\ benefit|paid\ paddleball\-pass\ benefits|paddleball\-pass\ benefits\ for\ employees|paddleball\-pass\ benefits\ for\ all\ staff|paddleball\-pass\ benefits\ for\ all\ employees|paddleball\-pass\ benefits\ for\ team|paddleball\-pass\ benefit\ for\ volunteers|paddleball\-pass\ benefits\ for\ volunteers|paddleball\-pass\ benefit\ for\ workers|paddleball\-pass\ benefits\ for\ workers|paddleball\-pass\ benefit\ for\ everyone|paddleball\-pass\ benefits\ for\ everyone|paddleball\-pass\ benefit\ for\ team\ members|paddleball\-pass\ benefits\ for\ team\ members|paddleball\-pass\ benefit\ for\ colleagues|paddleball\-pass\ benefits\ for\ colleagues|paddleball\-pass\ benefit\ for\ contractors|paddleball\-pass\ benefits\ for\ contractors|paddleball\-pass\ benefit\ for\ interns|paddleball\-pass\ benefits\ for\ interns|paddleball\-pass\ benefit\ package|paddleball\-pass\ benefits\ package|paddleball\-pass\ benefit\ scheme|paddleball\-pass\ benefits\ scheme|paddleball\-pass\ benefit\ policy|paddleball\-pass\ benefits\ policy|paddleball\-pass\ benefit\ perk|paddleball\-pass\ benefits\ perk|paddleball\-pass\ benefit\ options|paddleball\-pass\ benefits\ options|paddleball\ pass\ benefit\ \$3500|paddleball\ pass\ benefits\ \$3500|paddleball\ pass\ benefit\ worth\ \$3500|paddleball\ pass\ benefits\ worth\ \$3500|paddleball\ pass\ benefit\ up\ to\ \$3500|paddleball\ pass\ benefits\ up\ to\ \$3500|paddleball\ pass\ benefit\ \$625|paddleball\ pass\ benefits\ \$625|paddleball\ pass\ benefit\ \$675|paddleball\ pass\ benefits\ \$675|paddleball\ pass\ benefit\ for\ stepparents|paddleball\ pass\ benefits\ for\ stepparents|paddleball\ pass\ benefit\ for\ stepmothers|paddleball\ pass\ benefits\ for\ stepmothers|paddleball\ pass\ benefit\ for\ stepfathers|paddleball\ pass\ benefits\ for\ stepfathers|paddleball\ pass\ benefit\ for\ godparents|paddleball\ pass\ benefits\ for\ godparents|paddleball\ pass\ benefit\ for\ godmothers|paddleball\ pass\ benefits\ for\ godmothers|paddleball\ pass\ benefit\ for\ godfathers|paddleball\ pass\ benefits\ for\ godfathers|paddleball\ pass\ benefit\ for\ boyfriends|paddleball\ pass\ benefits\ for\ boyfriends|paddleball\ pass\ benefit\ for\ girlfriends|paddleball\ pass\ benefits\ for\ girlfriends|paddleball\ pass\ benefit\ marketplace|paddleball\ pass\ benefits\ marketplace|paddleball\ pass\ benefit\ store|paddleball\ pass\ benefits\ store|paddleball\ pass\ benefit\ shop|paddleball\ pass\ benefits\ shop|paddleball\ pass\ benefit\ catalog|paddleball\ pass\ benefits\ catalog|paddleball\ pass\ benefit\ catalogue|paddleball\ pass\ benefits\ catalogue|paddleball\ pass\ benefit\ directory|paddleball\ pass\ benefits\ directory|paddleball\ pass\ benefit\ guide|paddleball\ pass\ benefits\ guide|paddleball\ pass\ benefit\ handbook|paddleball\ pass\ benefits\ handbook|paddleball\ pass\ benefit\ every\ other\ month|paddleball\ pass\ benefits\ every\ other\ month|paddleball\ pass\ benefit\ every\ other\ year|paddleball\ pass\ benefits\ every\ other\ year|paddleball\ pass\ benefit\ every\ other\ week|paddleball\ pass\ benefits\ every\ other\ week|paddleball\ pass\ benefit\ twice\ weekly|paddleball\ pass\ benefits\ twice\ weekly|paddleball\ pass\ benefit\ twice\ monthly|paddleball\ pass\ benefits\ twice\ monthly|paddleball\ pass\ benefit\ twice\ yearly|paddleball\ pass\ benefits\ twice\ yearly|paddleball\ pass\ benefit\ once\ weekly|paddleball\ pass\ benefits\ once\ weekly|paddleball\ pass\ benefits\.\.\.|"paddleball\ pass\ benefit"|"paddleball\ pass\ benefits"|'paddleball\ pass\ benefit'|'paddleball\ pass\ benefits'|“paddleball\ pass\ benefit”|“paddleball\ pass\ benefits”|‘paddleball\ pass\ benefit’|‘paddleball\ pass\ benefits’|\[paddleball\ pass\ benefit\]|\[paddleball\ pass\ benefits\]|\{paddleball\ pass\ benefit\}|\{paddleball\ pass\ benefits\}|«paddleball\ pass\ benefit»|«paddleball\ pass\ benefits»|\(paddleball\ pass\ benefit|\(paddleball\ pass\ benefits|\[paddleball\ pass\ benefit|\[paddleball\ pass\ benefits|paddleball​\ pass\ benefit|paddleball​\ pass\ benefits|paddleball\ pass\ bene​fit|paddleball\ pass\ bene​fits|paddleball‌\ pass\ benefit|paddleball‌\ pass\ benefits|paddleball\ pass\ bene‌fit|paddleball\ pass\ bene‌fits|paddleball‍\ pass\ benefit|paddleball‍\ pass\ benefits|paddleball\ pass\ bene‍fit|paddleball\ pass\ bene‍fits|paddleball­\ pass\ benefit|paddleball­\ pass\ benefits|paddleball\ pass\ bene­fit|paddleball\ pass\ bene­fits|paddleball⁠\ pass\ benefit|paddleball⁠\ pass\ benefits|paddleball\ pass\ bene⁠fit|paddleball\ pass\ bene⁠fits|paddleball﻿\ pass\ benefit|paddleball﻿\ pass\ benefits|paddleball\ pass\ bene﻿fit|paddleball\ pass\ bene﻿fits|paddleball\ pass\ benefit\ \&\ perks|paddleball\ pass\ benefits\ \&\ perks|paddleball\ pass\ benefit\ \+\ perks|paddleball\ pass\ benefits\ \+\ perks|paddleball\ pass\ benefit\ \&\ benefits|paddleball\ pass\ benefits\ \&\ benefits|paddleball\ pass\ benefit\ \+\ benefits|paddleball\ pass\ benefits\ \+\ benefits|paddleball\ pass\ benefit\ \&\ extras|paddleball\ pass\ benefits\ \&\ extras|paddleball\ pass\ benefit\ \+\ extras|paddleball\ pass\ benefits\ \+\ extras|plus\ paddleball\ pass\ benefit|plus\ paddleball\ pass\ benefits|plus\ paddleball\ pass\ benefit\ program|plus\ paddleball\ pass\ benefits\ program|also\ paddleball\ pass\ benefit|also\ paddleball\ pass\ benefits|also\ paddleball\ pass\ benefit\ program|also\ paddleball\ pass\ benefits\ program|our\ paddleball\ pass\ benefit\ scheme|our\ paddleball\ pass\ benefits\ scheme|our\ paddleball\ pass\ benefit\ perk|our\ paddleball\ pass\ benefits\ perk|your\ paddleball\ pass\ benefits\ program|your\ paddleball\ pass\ benefits\ plan|your\ paddleball\ pass\ benefit\ package|your\ paddleball\ pass\ benefits\ package|your\ paddleball\ pass\ benefit\ scheme|your\ paddleball\ pass\ benefits\ scheme|your\ paddleball\ pass\ benefit\ perk|your\ paddleball\ pass\ benefits\ perk|the\ paddleball\ pass\ benefits\ program|the\ paddleball\ pass\ benefits\ scheme|the\ paddleball\ pass\ benefits\ perk|a\ paddleball\ pass\ benefits\ scheme|a\ paddleball\ pass\ benefits\ perk|free\ paddleball\ pass\ benefit\ package|free\ paddleball\ pass\ benefits\ package|free\ paddleball\ pass\ benefit\ scheme|free\ paddleball\ pass\ benefits\ scheme|free\ paddleball\ pass\ benefit\ perk|free\ paddleball\ pass\ benefits\ perk|staff\ paddleball\ pass\ benefits\ program|staff\ paddleball\ pass\ benefit\ plan|staff\ paddleball\ pass\ benefits\ plan|staff\ paddleball\ pass\ benefit\ package|staff\ paddleball\ pass\ benefits\ package|staff\ paddleball\ pass\ benefit\ scheme|staff\ paddleball\ pass\ benefits\ scheme|staff\ paddleball\ pass\ benefit\ perk|staff\ paddleball\ pass\ benefits\ perk|employee\ paddleball\ pass\ benefits\ plan|employee\ paddleball\ pass\ benefit\ package|employee\ paddleball\ pass\ benefits\ package|employee\ paddleball\ pass\ benefit\ scheme|employee\ paddleball\ pass\ benefits\ scheme|employee\ paddleball\ pass\ benefit\ perk|employee\ paddleball\ pass\ benefits\ perk|monthly\ paddleball\ pass\ benefit\ scheme|monthly\ paddleball\ pass\ benefits\ scheme|monthly\ paddleball\ pass\ benefit\ perk|monthly\ paddleball\ pass\ benefits\ perk|annual\ paddleball\ pass\ benefits\ program|annual\ paddleball\ pass\ benefits\ plan|annual\ paddleball\ pass\ benefits\ package|annual\ paddleball\ pass\ benefit\ scheme|annual\ paddleball\ pass\ benefits\ scheme|annual\ paddleball\ pass\ benefit\ perk|annual\ paddleball\ pass\ benefits\ perk|generous\ paddleball\ pass\ benefits\ plan|generous\ paddleball\ pass\ benefits\ package|generous\ paddleball\ pass\ benefit\ scheme|generous\ paddleball\ pass\ benefits\ scheme|generous\ paddleball\ pass\ benefit\ perk|generous\ paddleball\ pass\ benefits\ perk|paid\ paddleball\ pass\ benefit\ program|paid\ paddleball\ pass\ benefits\ program|paid\ paddleball\ pass\ benefit\ plan|paid\ paddleball\ pass\ benefits\ plan|paid\ paddleball\ pass\ benefit\ package|paid\ paddleball\ pass\ benefits\ package|paid\ paddleball\ pass\ benefit\ scheme|paid\ paddleball\ pass\ benefits\ scheme|paid\ paddleball\ pass\ benefit\ perk|paid\ paddleball\ pass\ benefits\ perk|includes\ paddleball\ pass\ benefits\ program|includes\ paddleball\ pass\ benefit\ plan|includes\ paddleball\ pass\ benefits\ plan|includes\ paddleball\ pass\ benefit\ package|includes\ paddleball\ pass\ benefits\ package|includes\ paddleball\ pass\ benefit\ scheme|includes\ paddleball\ pass\ benefits\ scheme|includes\ paddleball\ pass\ benefit\ perk|includes\ paddleball\ pass\ benefits\ perk|with\ paddleball\ pass\ benefit\ program|with\ paddleball\ pass\ benefits\ program|with\ paddleball\ pass\ benefit\ plan|with\ paddleball\ pass\ benefits\ plan|with\ paddleball\ pass\ benefit\ package|with\ paddleball\ pass\ benefits\ package|with\ paddleball\ pass\ benefit\ scheme|with\ paddleball\ pass\ benefits\ scheme|with\ paddleball\ pass\ benefit\ perk|with\ paddleball\ pass\ benefits\ perk|paddleball\ pass\ benefit\ for\ fiances|paddleball\ pass\ benefits\ for\ fiances|paddleball\ pass\ benefit\ for\ fiancees|paddleball\ pass\ benefits\ for\ fiancees|paddleball\ pass\ benefit\ for\ roommates|paddleball\ pass\ benefits\ for\ roommates|paddleball\ pass\ benefit\ for\ housemates|paddleball\ pass\ benefits\ for\ housemates|paddleball\ pass\ benefit\ for\ neighbors|paddleball\ pass\ benefits\ for\ neighbors|paddleball\ pass\ benefit\ for\ neighbours|paddleball\ pass\ benefits\ for\ neighbours|paddleball\ pass\ benefit\ for\ guests|paddleball\ pass\ benefits\ for\ guests|paddleball\ pass\ benefit\ for\ visitors|paddleball\ pass\ benefits\ for\ visitors|paddleball\ pass\ benefit\ lounge|paddleball\ pass\ benefits\ lounge|paddleball\ pass\ benefit\ room|paddleball\ pass\ benefits\ room|paddleball\ pass\ benefit\ space|paddleball\ pass\ benefits\ space|paddleball\ pass\ benefit\ area|paddleball\ pass\ benefits\ area|paddleball\ pass\ benefit\ zone|paddleball\ pass\ benefits\ zone|paddleball\ pass\ benefit\ corner|paddleball\ pass\ benefits\ corner|paddleball\ pass\ benefit\ hub|paddleball\ pass\ benefits\ hub|paddleball\ pass\ benefit\ club|paddleball\ pass\ benefits\ club|paddleball\ pass\ benefit\ \$4000|paddleball\ pass\ benefits\ \$4000|paddleball\ pass\ benefit\ worth\ \$4000|paddleball\ pass\ benefits\ worth\ \$4000|paddleball\ pass\ benefit\ up\ to\ \$4000|paddleball\ pass\ benefits\ up\ to\ \$4000|paddleball\ pass\ benefit\ \$725|paddleball\ pass\ benefits\ \$725|paddleball\ pass\ benefit\ \$775|paddleball\ pass\ benefits\ \$775|paddleball\ pass\ benefit\ every\ fortnight|paddleball\ pass\ benefits\ every\ fortnight|paddleball\ pass\ benefit\ fortnightly|paddleball\ pass\ benefits\ fortnightly|paddleball\ pass\ benefit\ biweekly|paddleball\ pass\ benefits\ biweekly|paddleball\ pass\ benefit\ every\ two\ weeks|paddleball\ pass\ benefits\ every\ two\ weeks|paddleball\ pass\ benefit\ every\ two\ months|paddleball\ pass\ benefits\ every\ two\ months|paddleball\ pass\ benefit\~|paddleball\ pass\ benefits\~|paddleball\ pass\ benefit\*|paddleball\ pass\ benefits\*|paddleball\ pass\ benefit\ for\ landlords|paddleball\ pass\ benefits\ for\ landlords|paddleball\ pass\ benefit\ for\ landladies|paddleball\ pass\ benefits\ for\ landladies|paddleball\ pass\ benefit\ for\ tenants|paddleball\ pass\ benefits\ for\ tenants|paddleball\ pass\ benefit\ for\ renters|paddleball\ pass\ benefits\ for\ renters|paddleball\ pass\ benefit\ for\ homeowners|paddleball\ pass\ benefits\ for\ homeowners|paddleball\ pass\ benefit\ for\ residents|paddleball\ pass\ benefits\ for\ residents|paddleball\ pass\ benefit\ for\ occupants|paddleball\ pass\ benefits\ for\ occupants|paddleball\ pass\ benefit\ for\ dwellers|paddleball\ pass\ benefits\ for\ dwellers|paddleball\ pass\ benefit\ for\ lodgers|paddleball\ pass\ benefits\ for\ lodgers|paddleball\ pass\ benefit\ for\ boarders|paddleball\ pass\ benefits\ for\ boarders|paddleball\ pass\ benefit\ arena|paddleball\ pass\ benefits\ arena|paddleball\ pass\ benefit\ stadium|paddleball\ pass\ benefits\ stadium|paddleball\ pass\ benefit\ venue|paddleball\ pass\ benefits\ venue|paddleball\ pass\ benefit\ campus|paddleball\ pass\ benefits\ campus|paddleball\ pass\ benefit\ facility|paddleball\ pass\ benefits\ facility|paddleball\ pass\ benefit\ complex|paddleball\ pass\ benefits\ complex|paddleball\ pass\ benefit\ pavilion|paddleball\ pass\ benefits\ pavilion|paddleball\ pass\ benefit\ terrace|paddleball\ pass\ benefits\ terrace|paddleball\ pass\ benefit\ balcony|paddleball\ pass\ benefits\ balcony|paddleball\ pass\ benefit\ deck|paddleball\ pass\ benefits\ deck|paddleball\ pass\ benefit\ patio|paddleball\ pass\ benefits\ patio|paddleball\ pass\ benefit\ \$4500|paddleball\ pass\ benefits\ \$4500|paddleball\ pass\ benefit\ worth\ \$4500|paddleball\ pass\ benefits\ worth\ \$4500|paddleball\ pass\ benefit\ up\ to\ \$4500|paddleball\ pass\ benefits\ up\ to\ \$4500|paddleball\ pass\ benefit\ \$825|paddleball\ pass\ benefits\ \$825|paddleball\ pass\ benefit\ \$875|paddleball\ pass\ benefits\ \$875|paddleball\ pass\ benefit\ each\ quarter|paddleball\ pass\ benefits\ each\ quarter|paddleball\ pass\ benefit\ per\ quarter|paddleball\ pass\ benefits\ per\ quarter|paddleball\ pass\ benefit\ every\ semester|paddleball\ pass\ benefits\ every\ semester|paddleball\ pass\ benefit\ each\ semester|paddleball\ pass\ benefits\ each\ semester|paddleball\ pass\ benefit\ per\ semester|paddleball\ pass\ benefits\ per\ semester|paddleball\ pass\ benefit\ every\ trimester|paddleball\ pass\ benefits\ every\ trimester|paddleball\ pass\ benefit\^|paddleball\ pass\ benefits\^|paddleball\ pass\ benefit\#|paddleball\ pass\ benefits\#|paddleball\ pass\ benefit@|paddleball\ pass\ benefits@|•paddleball\ pass\ benefit|•paddleball\ pass\ benefits|\*\ paddleball\ pass\ benefit|\*\ paddleball\ pass\ benefits|>\ paddleball\ pass\ benefit|>\ paddleball\ pass\ benefits|—\ paddleball\ pass\ benefit|—\ paddleball\ pass\ benefits|–\ paddleball\ pass\ benefit|–\ paddleball\ pass\ benefits|enjoy\ paddleball\ pass\ benefit|enjoy\ paddleball\ pass\ benefits|enjoy\ paddleball\ pass\ benefit\ program|enjoy\ paddleball\ pass\ benefits\ program|get\ paddleball\ pass\ benefit|get\ paddleball\ pass\ benefits|get\ paddleball\ pass\ benefit\ program|get\ paddleball\ pass\ benefits\ program|receive\ paddleball\ pass\ benefit|receive\ paddleball\ pass\ benefits|receive\ paddleball\ pass\ benefit\ program|receive\ paddleball\ pass\ benefits\ program|offering\ paddleball\ pass\ benefit|offering\ paddleball\ pass\ benefits|offering\ paddleball\ pass\ benefit\ program|offering\ paddleball\ pass\ benefits\ program|providing\ paddleball\ pass\ benefit|providing\ paddleball\ pass\ benefits|providing\ paddleball\ pass\ benefit\ program|providing\ paddleball\ pass\ benefits\ program|featuring\ paddleball\ pass\ benefit|featuring\ paddleball\ pass\ benefits|featuring\ paddleball\ pass\ benefit\ program|featuring\ paddleball\ pass\ benefits\ program|paddleball\ pass\ benefit\ \&\ rewards|paddleball\ pass\ benefits\ \&\ rewards|paddleball\ pass\ benefit\ \+\ rewards|paddleball\ pass\ benefits\ \+\ rewards|paddleball\ pass\ benefit\ \&\ savings|paddleball\ pass\ benefits\ \&\ savings|paddleball\ pass\ benefit\ \+\ savings|paddleball\ pass\ benefits\ \+\ savings|paddleball\ pass\ benefit\ \&\ discounts|paddleball\ pass\ benefits\ \&\ discounts|paddleball\ pass\ benefit\ \+\ discounts|paddleball\ pass\ benefits\ \+\ discounts|‹paddleball\ pass\ benefit›|‹paddleball\ pass\ benefits›|„paddleball\ pass\ benefit“|„paddleball\ pass\ benefits“|〈paddleball\ pass\ benefit〉|〈paddleball\ pass\ benefits〉|​paddleball\ pass\ benefit|​paddleball\ pass\ benefits|paddleball\ pass\ benefit​|paddleball\ pass\ benefits​|⁠paddleball\ pass\ benefit|⁠paddleball\ pass\ benefits|paddleball\ pass\ benefit⁠|paddleball\ pass\ benefits⁠|﻿paddleball\ pass\ benefit|﻿paddleball\ pass\ benefits|paddleball\ pass\ benefit﻿|paddleball\ pass\ benefits﻿|great\ paddleball\ pass\ benefit|great\ paddleball\ pass\ benefits|great\ paddleball\ pass\ benefit\ program|discounted\ paddleball\ pass\ benefit|discounted\ paddleball\ pass\ benefits|discounted\ paddleball\ pass\ benefit\ program|employer\-paid\ paddleball\ pass\ benefit|employer\-paid\ paddleball\ pass\ benefits|employer\-paid\ paddleball\ pass\ benefit\ program|company\-paid\ paddleball\ pass\ benefit|company\-paid\ paddleball\ pass\ benefits|company\-paid\ paddleball\ pass\ benefit\ program|exclusive\ paddleball\ pass\ benefit|exclusive\ paddleball\ pass\ benefits|exclusive\ paddleball\ pass\ benefit\ program|premium\ paddleball\ pass\ benefit|premium\ paddleball\ pass\ benefits|premium\ paddleball\ pass\ benefit\ program|paddleball\ pass\ benefit\ after\ probation|paddleball\ pass\ benefits\ after\ probation|paddleball\ pass\ benefit\ for\ part\-time\ employees|paddleball\ pass\ benefits\ for\ part\-time\ employees|paddleball\ pass\ benefit\ for\ full\-time\ employees|paddleball\ pass\ benefits\ for\ full\-time\ employees|paddleball\ pass\ benefit\?\?|paddleball\ pass\ benefits\?\?|paddleball\ pass\ benefits!\?|paddleball\ pass\ benefit\ for\ customers|paddleball\ pass\ benefits\ for\ customers|paddleball\ pass\ benefit\ for\ clients|paddleball\ pass\ benefits\ for\ clients|paddleball\ pass\ benefits\ for\ members|paddleball\ pass\ benefit\ for\ subscribers|paddleball\ pass\ benefits\ for\ subscribers|paddleball\ pass\ benefit\ for\ patrons|paddleball\ pass\ benefits\ for\ patrons|paddleball\ pass\ benefit\ for\ shoppers|paddleball\ pass\ benefits\ for\ shoppers|paddleball\ pass\ benefit\ for\ buyers|paddleball\ pass\ benefits\ for\ buyers|paddleball\ pass\ benefit\ for\ users|paddleball\ pass\ benefits\ for\ users|paddleball\ pass\ benefit\ studio|paddleball\ pass\ benefits\ studio|paddleball\ pass\ benefit\ gymnasium|paddleball\ pass\ benefits\ gymnasium|paddleball\ pass\ benefit\ courtyard|paddleball\ pass\ benefits\ courtyard|paddleball\ pass\ benefit\ garden|paddleball\ pass\ benefits\ garden|paddleball\ pass\ benefit\ rooftop|paddleball\ pass\ benefits\ rooftop|paddleball\ pass\ benefit\ clubhouse|paddleball\ pass\ benefits\ clubhouse|paddleball\ pass\ benefit\ lodge|paddleball\ pass\ benefits\ lodge|paddleball\ pass\ benefit\ resort|paddleball\ pass\ benefits\ resort|paddleball\ pass\ benefit\ \$5000|paddleball\ pass\ benefits\ \$5000|paddleball\ pass\ benefit\ worth\ \$5000|paddleball\ pass\ benefits\ worth\ \$5000|paddleball\ pass\ benefit\ up\ to\ \$5000|paddleball\ pass\ benefits\ up\ to\ \$5000|paddleball\ pass\ benefit\ \$925|paddleball\ pass\ benefits\ \$925|paddleball\ pass\ benefit\ \$975|paddleball\ pass\ benefits\ \$975|paddleball\ pass\ benefit\ per\ annum|paddleball\ pass\ benefits\ per\ annum|paddleball\ pass\ benefit\ each\ trimester|paddleball\ pass\ benefits\ each\ trimester|paddleball\ pass\ benefit\ per\ trimester|paddleball\ pass\ benefits\ per\ trimester|paddleball\ pass\ benefit\ every\ academic\ year|paddleball\ pass\ benefits\ every\ academic\ year|paddleball\ pass\ benefit\ each\ academic\ year|paddleball\ pass\ benefits\ each\ academic\ year|claim\ paddleball\ pass\ benefit|claim\ paddleball\ pass\ benefits|redeem\ paddleball\ pass\ benefit|redeem\ paddleball\ pass\ benefits|unlock\ paddleball\ pass\ benefit|unlock\ paddleball\ pass\ benefits|access\ paddleball\ pass\ benefit|access\ paddleball\ pass\ benefits|explore\ paddleball\ pass\ benefit|explore\ paddleball\ pass\ benefits|discover\ paddleball\ pass\ benefit|discover\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ \&\ bonuses|paddleball\ pass\ benefits\ \&\ bonuses|paddleball\ pass\ benefit\ \+\ bonuses|paddleball\ pass\ benefits\ \+\ bonuses|paddleball\ pass\ benefit\ \&\ offers|paddleball\ pass\ benefits\ \&\ offers|paddleball\ pass\ benefit\ \+\ offers|paddleball\ pass\ benefits\ \+\ offers|paddleball\ pass\ benefit\ \&\ deals|paddleball\ pass\ benefits\ \&\ deals|paddleball\ pass\ benefit\ \+\ deals|paddleball\ pass\ benefits\ \+\ deals|《paddleball\ pass\ benefit》|《paddleball\ pass\ benefits》|「paddleball\ pass\ benefit」|「paddleball\ pass\ benefits」|【paddleball\ pass\ benefit】|【paddleball\ pass\ benefits】|paddleball\ pass\ benefit%|paddleball\ pass\ benefits%|amazing\ paddleball\ pass\ benefit|amazing\ paddleball\ pass\ benefits|amazing\ paddleball\ pass\ benefit\ program|wonderful\ paddleball\ pass\ benefit|wonderful\ paddleball\ pass\ benefits|wonderful\ paddleball\ pass\ benefit\ program|outstanding\ paddleball\ pass\ benefit|outstanding\ paddleball\ pass\ benefits|outstanding\ paddleball\ pass\ benefit\ program|exceptional\ paddleball\ pass\ benefit|exceptional\ paddleball\ pass\ benefits|exceptional\ paddleball\ pass\ benefit\ program|special\ paddleball\ pass\ benefit|special\ paddleball\ pass\ benefits|special\ paddleball\ pass\ benefit\ program|unique\ paddleball\ pass\ benefit|unique\ paddleball\ pass\ benefits|unique\ paddleball\ pass\ benefit\ program|\$200\ paddleball\ pass\ benefit|\$200\ paddleball\ pass\ benefits|\$500\ paddleball\ pass\ benefit|\$500\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ up\ to\ \$500|paddleball\ pass\ benefits\ up\ to\ \$500|paddleball\ pass\ benefit\ on\ fridays|paddleball\ pass\ benefits\ on\ fridays|paddleball\ pass\ benefit\ on\ weekends|paddleball\ pass\ benefits\ on\ weekends|paddleball\ pass\ benefit\ every\ friday|paddleball\ pass\ benefit\ each\ friday|paddleball\ pass\ benefit\ for\ athletes|paddleball\ pass\ benefits\ for\ athletes|paddleball\ pass\ benefit\ for\ players|paddleball\ pass\ benefits\ for\ players|paddleball\ pass\ benefit\ for\ coaches|paddleball\ pass\ benefits\ for\ coaches|paddleball\ pass\ benefit\ for\ referees|paddleball\ pass\ benefits\ for\ referees|paddleball\ pass\ benefit\ for\ spectators|paddleball\ pass\ benefits\ for\ spectators|paddleball\ pass\ benefit\ for\ fans|paddleball\ pass\ benefits\ for\ fans|paddleball\ pass\ benefit\ for\ supporters|paddleball\ pass\ benefits\ for\ supporters|paddleball\ pass\ benefit\ field|paddleball\ pass\ benefits\ field|paddleball\ pass\ benefit\ court|paddleball\ pass\ benefits\ court|paddleball\ pass\ benefit\ pitch|paddleball\ pass\ benefits\ pitch|paddleball\ pass\ benefit\ rink|paddleball\ pass\ benefits\ rink|paddleball\ pass\ benefit\ pool|paddleball\ pass\ benefits\ pool|paddleball\ pass\ benefit\ track|paddleball\ pass\ benefits\ track|paddleball\ pass\ benefit\ trail|paddleball\ pass\ benefits\ trail|paddleball\ pass\ benefit\ beach|paddleball\ pass\ benefits\ beach|paddleball\ pass\ benefit\ \$5500|paddleball\ pass\ benefits\ \$5500|paddleball\ pass\ benefit\ worth\ \$5500|paddleball\ pass\ benefits\ worth\ \$5500|paddleball\ pass\ benefit\ up\ to\ \$5500|paddleball\ pass\ benefits\ up\ to\ \$5500|paddleball\ pass\ benefit\ \$1025|paddleball\ pass\ benefits\ \$1025|paddleball\ pass\ benefit\ \$1075|paddleball\ pass\ benefits\ \$1075|paddleball\ pass\ benefit\ each\ season|paddleball\ pass\ benefits\ each\ season|paddleball\ pass\ benefit\ per\ season|paddleball\ pass\ benefits\ per\ season|paddleball\ pass\ benefit\ every\ term|paddleball\ pass\ benefits\ every\ term|paddleball\ pass\ benefit\ each\ term|paddleball\ pass\ benefits\ each\ term|paddleball\ pass\ benefit\ per\ term|paddleball\ pass\ benefits\ per\ term|join\ paddleball\ pass\ benefit|join\ paddleball\ pass\ benefits|try\ paddleball\ pass\ benefit|try\ paddleball\ pass\ benefits|book\ paddleball\ pass\ benefit|book\ paddleball\ pass\ benefits|reserve\ paddleball\ pass\ benefit|reserve\ paddleball\ pass\ benefits|schedule\ paddleball\ pass\ benefit|schedule\ paddleball\ pass\ benefits|attend\ paddleball\ pass\ benefit|attend\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ \&\ prizes|paddleball\ pass\ benefits\ \&\ prizes|paddleball\ pass\ benefit\ \+\ prizes|paddleball\ pass\ benefits\ \+\ prizes|paddleball\ pass\ benefit\ \&\ gifts|paddleball\ pass\ benefits\ \&\ gifts|paddleball\ pass\ benefit\ \+\ gifts|paddleball\ pass\ benefits\ \+\ gifts|paddleball\ pass\ benefit\ \&\ treats|paddleball\ pass\ benefits\ \&\ treats|paddleball\ pass\ benefit\ \+\ treats|paddleball\ pass\ benefits\ \+\ treats|〔paddleball\ pass\ benefit〕|〔paddleball\ pass\ benefits〕|『paddleball\ pass\ benefit』|『paddleball\ pass\ benefits』|paddleball\ pass\ benefit_|paddleball\ pass\ benefits_|paddleball\ pass\ benefit>|paddleball\ pass\ benefits>|our\ weekly\ paddleball\ pass\ benefit|our\ weekly\ paddleball\ pass\ benefits|our\ monthly\ paddleball\ pass\ benefit|our\ monthly\ paddleball\ pass\ benefits|paddleball\ pass\ benefits\ of\ \$75|weekly\ paddleball\ pass\ benefits\ package|paddleball\ pass\ benefit\ for\ casual\ staff|paddleball\ pass\ benefits\ for\ casual\ staff|paddleball\ pass\ benefit\ for\ agency\ staff|paddleball\ pass\ benefits\ for\ agency\ staff|paddleball\ pass\ benefit\ for\ associates|paddleball\ pass\ benefits\ for\ associates|paddleball\ pass\ benefit\ for\ consultants|paddleball\ pass\ benefits\ for\ consultants|paddleball\ pass\ benefit\ for\ bar\ staff|paddleball\ pass\ benefits\ for\ bar\ staff|paddleball\ pass\ benefit\ for\ leadership|paddleball\ pass\ benefits\ for\ leadership|paddleball\ pass\ benefit\ for\ supervisors|paddleball\ pass\ benefits\ for\ supervisors|paddleball\ pass\ benefit\ of\ 200\ dollars|paddleball\ pass\ benefits\ of\ 200\ dollars|paddleball\ pass\ benefit\ for\ employees\ only|paddleball\ pass\ benefits\ for\ employees\ only|paddleball\ pass\ benefit\ up\ to\ \$50|paddleball\ pass\ benefits\ up\ to\ \$50|paddleball\ pass\ benefit\ \$50|paddleball\ pass\ benefits\ \$50|paddleball\ pass\ benefit\ \-\ free|paddleball\ pass\ benefits\ \-\ free|paddleball\ pass\ benefit\ starting\ now|paddleball\ pass\ benefits\ starting\ now|unlimited\ paddleball\ pass\ benefit|unlimited\ paddleball\ pass\ benefits|unlimited\ paddleball\ pass\ benefit\ program|full\ paddleball\ pass\ benefit|full\ paddleball\ pass\ benefits|full\ paddleball\ pass\ benefit\ program|comprehensive\ paddleball\ pass\ benefit|comprehensive\ paddleball\ pass\ benefits|comprehensive\ paddleball\ pass\ benefit\ program|onsite\ paddleball\ pass\ benefit|onsite\ paddleball\ pass\ benefits|onsite\ paddleball\ pass\ benefit\ program|on\-site\ paddleball\ pass\ benefit|on\-site\ paddleball\ pass\ benefits|on\-site\ paddleball\ pass\ benefit\ program|paddleball\ pass\ benefit\ programme|paddleball\ pass\ benefits\ programme|paddleball\ pass\ benefit\ programmes|paddleball\ pass\ benefit\ \(annual\)|paddleball\ pass\ benefits\ \(annual\)|paddleball\ pass\ benefit\ covered|paddleball\ pass\ benefits\ covered|paddleball\ pass\ benefit\ upon\ joining|paddleball\ pass\ benefits\ upon\ joining|paddleball\ pass\ benefit\ on\ joining|paddleball\ pass\ benefit\ when\ you\ join|paddleball\ pass\ benefit\ program:|paddleball\ pass\ benefit\ program\?|paddleball\ pass\ benefits\ program:|\*\*paddleball\ pass\ benefit\ program\*\*|\*paddleball\ pass\ benefit\ program\*|paddleball\ pass\ benefit\ deals|paddleball\ pass\ benefit\ offers|paddleball\ pass\ benefits\ deals|paddleball\ pass\ benefits\ offers|paddleball\ pass\ benefit\ included\?|paddleball\ pass\ benefits\ included\?|paddleball\ passes\ benefit|paddleball\ passes\ benefits|paddleball\ pass\ benefit\ guaranteed|paddleball\ pass\ benefits\ guaranteed|paddleball\ pass\ benefit\ on\ us|paddleball\ pass\ benefits\ on\ us|paddleball\ pass\ benefit\ too|paddleball\ pass\ benefits\ too|paddleball\ pass\ benefit\ in\ pay|paddleball\ pass\ benefits\ in\ pay|paddleball\ pass\ benefit\ \(level\ 2\)|paddleball\ pass\ benefits\ \(level\ 2\)|paddleball\ pass\ benefit\ level\ 2|paddleball\ pass\ benefits\ level\ 2|paddleball\ pass\ benefit\ \(level\ 3\)|paddleball\ pass\ benefit\ level\ 3|paddleball\ pass\ benefit\ \(optional\)|paddleball\ pass\ benefits\ \(optional\)|paddleball\ pass\ benefit\ \(voluntary\)|paddleball\ pass\ benefits\ \(voluntary\)|paddleball\ pass\ benefit\ \(elective\)|paddleball\ pass\ benefits\ \(elective\)|paddleball\ pass\ benefit\ \(extra\)|paddleball\ pass\ benefits\ \(extra\)|paddleball\ pass\ benefit\ \(bonus\)|paddleball\ pass\ benefits\ \(bonus\)|paddleball\ pass\ benefit\ \(additional\)|paddleball\ pass\ benefits\ \(additional\)|paddleball\ pass\ benefit\ \(available\)|paddleball\ pass\ benefits\ \(available\)|paddleball\ pass\ benefit\ \(offered\)|paddleball\ pass\ benefits\ \(offered\)|paddleball\ pass\ benefit\ \(provided\)|paddleball\ pass\ benefits\ \(provided\)|paddleball\ pass\ benefit\ \(complimentary\)|paddleball\ pass\ benefits\ \(complimentary\)|paddleball\ pass\ benefit\ \(free\ of\ charge\)|paddleball\ pass\ benefits\ \(free\ of\ charge\)|paddleball\ pass\ benefit\ \(at\ no\ cost\)|paddleball\ pass\ benefits\ \(at\ no\ cost\)|paddleball\ pass\ benefit\ \(where\ applicable\)|paddleball\ pass\ benefits\ \(where\ applicable\)|paddleball\ pass\ benefit\ \(subject\ to\ availability\)|paddleball\ pass\ benefits\ \(subject\ to\ availability\)|paddleball\ pass\ benefit\ \(terms\ apply\)|paddleball\ pass\ benefits\ \(terms\ apply\)|paddleball\ pass\ benefit\ optional|paddleball\ pass\ benefits\ optional|optional\ paddleball\ pass\ benefit|optional\ paddleball\ pass\ benefits|paddleball\ pass\ optional\ benefit|paddleball\ pass\ optional\ benefits|paddleball\ pass\ benefit\ as\ an\ extra|paddleball\ pass\ benefits\ as\ an\ extra|paddleball\ pass\ benefit\ as\ a\ bonus|paddleball\ pass\ benefits\ as\ a\ bonus|paddleball\ pass\ benefit\ where\ applicable|paddleball\ pass\ benefits\ where\ applicable|paddleball\ pass\ benefit\ subject\ to\ availability|paddleball\ pass\ benefits\ subject\ to\ availability|paddleball\ pass\ benefit\ terms\ apply|paddleball\ pass\ benefits\ terms\ apply|paddleball\ pass\ benefit\ at\ no\ extra\ cost|paddleball\ pass\ benefits\ at\ no\ extra\ cost|paddleball\ pass\ benefit\ free\ of\ charge|paddleball\ pass\ benefits\ free\ of\ charge|paddleball\ pass\ benefit\ at\ no\ charge|paddleball\ pass\ benefits\ at\ no\ charge|paddleball\ pass\ benefit\ as\ part\ of\ compensation|paddleball\ pass\ benefits\ as\ part\ of\ compensation|paddleball\ pass\ benefit\ available\ now|paddleball\ pass\ benefits\ available\ now|paddleball\ pass\ benefit\ to\ employees|paddleball\ pass\ benefits\ to\ employees|paddleball\ pass\ benefit\ offering|paddleball\ pass\ benefits\ offering|paddleball\ pass\ benefit\ as\ well|paddleball\ pass\ benefits\ as\ well|paddleball\ pass\ benefit\ daily|paddleball\ pass\ benefits\ daily|paddleball\ pass\ benefit\ at\ work|paddleball\ pass\ benefits\ at\ work|paddleball\ pass\ benefit\ on\ site|paddleball\ pass\ benefits\ on\ site|paddleball\ pass\ benefit\ program\ at\ work|paddleball\ pass\ benefit\ program\ on\ site|paddleball\ pass\ benefit—included|paddleball\ pass\ benefits—included|paddleball\ pass\ benefit\ \&\ program|paddleball\ pass\ benefits\ \&\ program|paddleball\ pass\ benefit\ \(no\ cost\)|paddleball\ pass\ benefits\ \(no\ cost\)|paddleball\ pass\ benefit\ for\ the\ season|paddleball\ pass\ benefits\ for\ the\ season|paddleball\ pass\ benefit\ annual|paddleball\ pass\ benefits\ annual|eligible\ for\ paddleball\ pass\ benefit|eligible\ for\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ eligible|paddleball\ pass\ benefits\ eligible|free\ paddleball\ pass\ benefit\ \(optional\)|free\ paddleball\ pass\ benefits\ \(optional\)|paddleball\ pass\ benefit\ \(perk\)|paddleball\ pass\ benefits\ \(perk\)|paddleball\ pass\ benefit\ \(yearly\)|paddleball\ pass\ benefits\ \(yearly\)|paddleball\ pass\ benefit\ \(seasonal\)|paddleball\ pass\ benefits\ \(seasonal\)|paddleball\ pass\ benefit\ \(unlimited\)|paddleball\ pass\ benefits\ \(unlimited\)|paddleball\ pass\ benefit\ \(for\ all\)|paddleball\ pass\ benefits\ \(for\ all\)|paddleball\ pass\ benefit\ \(season\)|paddleball\ pass\ benefits\ \(season\)|paddleball\ pass\ benefit\ for\ cousin|paddleball\ pass\ benefits\ for\ cousin|paddleball\ pass\ benefit\ for\ son|paddleball\ pass\ benefits\ for\ son|paddleball\ pass\ benefit\ for\ daughter|paddleball\ pass\ benefits\ for\ daughter|paddleball\ pass\ benefit\ for\ brother|paddleball\ pass\ benefits\ for\ brother|paddleball\ pass\ benefit\ for\ sister|paddleball\ pass\ benefits\ for\ sister|paddleball\ pass\ benefit\ for\ husband|paddleball\ pass\ benefits\ for\ husband|paddleball\ pass\ benefit\ for\ wife|paddleball\ pass\ benefits\ for\ wife|paddleball\ pass\ benefit\ for\ niece|paddleball\ pass\ benefits\ for\ niece|paddleball\ pass\ benefit\ for\ nephew|paddleball\ pass\ benefits\ for\ nephew|paddleball\ pass\ benefit\ for\ uncle|paddleball\ pass\ benefits\ for\ uncle|paddleball\ pass\ benefit\ for\ aunt|paddleball\ pass\ benefits\ for\ aunt|paddleball\ pass\ benefit\ for\ grandchild|paddleball\ pass\ benefits\ for\ grandchild|paddleball\ pass\ benefit\ for\ sibling|paddleball\ pass\ benefits\ for\ sibling|paddleball\ pass\ benefit\ for\ parent|paddleball\ pass\ benefits\ for\ parent|paddleball\ pass\ benefit\ for\ mother|paddleball\ pass\ benefits\ for\ mother|paddleball\ pass\ benefit\ for\ father|paddleball\ pass\ benefits\ for\ father|paddleball\ pass\ benefit\ for\ child|paddleball\ pass\ benefits\ for\ child|paddleball\ pass\ benefit\ for\ spouse|paddleball\ pass\ benefits\ for\ spouse|paddleball\ pass\ benefit\ for\ partner|paddleball\ pass\ benefits\ for\ partner|paddleball\ pass\ benefit\ for\ dependent|paddleball\ pass\ benefits\ for\ dependent|paddleball\ pass\ benefit\ for\ retiree|paddleball\ pass\ benefits\ for\ retiree|paddleball\ pass\ benefit\ for\ veteran|paddleball\ pass\ benefits\ for\ veteran|paddleball\ pass\ benefit\ for\ senior|paddleball\ pass\ benefits\ for\ senior|paddleball\ pass\ benefit\ for\ grandparent|paddleball\ pass\ benefits\ for\ grandparent|paddleball\ pass\ benefit\ for\ toddler|paddleball\ pass\ benefits\ for\ toddler|paddleball\ pass\ benefit\ for\ infant|paddleball\ pass\ benefits\ for\ infant|paddleball\ pass\ benefit\ for\ baby|paddleball\ pass\ benefits\ for\ baby|paddleball\ pass\ benefit\ for\ teen|paddleball\ pass\ benefits\ for\ teen|paddleball\ pass\ benefit\ for\ teenager|paddleball\ pass\ benefits\ for\ teenager|paddleball\ pass\ benefit\ for\ adult|paddleball\ pass\ benefits\ for\ adult|paddleball\ pass\ benefit\ for\ woman|paddleball\ pass\ benefits\ for\ woman|paddleball\ pass\ benefit\ for\ man|paddleball\ pass\ benefits\ for\ man|paddleball\ pass\ benefit\ for\ girl|paddleball\ pass\ benefits\ for\ girl|paddleball\ pass\ benefit\ for\ boy|paddleball\ pass\ benefits\ for\ boy|paddleball\ pass\ benefit\ for\ your\ family|paddleball\ pass\ benefits\ for\ your\ family|paddleball\ pass\ benefit\ for\ family|paddleball\ pass\ benefits\ for\ family|paddleball\ pass\ benefit\ for\ your\ friends|paddleball\ pass\ benefits\ for\ your\ friends|paddleball\ pass\ benefit\ program\ included|paddleball\ pass\ benefits\ program\ included|paddleball\ pass\ benefit\ package\ included|paddleball\ pass\ benefits\ package\ included|paddleball\ pass\ benefit\ plan\ included|paddleball\ pass\ benefits\ plan\ included|paddleball\ pass\ benefit\ for\ coworkers|paddleball\ pass\ benefits\ for\ coworkers|paddleball\ pass\ benefit\ for\ co\-workers|paddleball\ pass\ benefits\ for\ co\-workers|paddleball\ pass\ benefit\ for\ coworker|paddleball\ pass\ benefits\ for\ coworker|paddleball\ pass\ benefit\ tomorrow|paddleball\ pass\ benefits\ tomorrow|paddleball\ pass\ benefit\ forever|paddleball\ pass\ benefits\ forever|paddleball\ pass\ benefit\ plus|paddleball\ pass\ benefits\ plus|paddleball\ pass\ benefit\ tonight|paddleball\ pass\ benefits\ tonight|paddleball\ pass\ benefit\ always|paddleball\ pass\ benefits\ always|paddleball\ pass\ benefit\ gym|paddleball\ pass\ benefits\ gym|paddleball\ pass\ benefit\ \(gym\)|paddleball\ pass\ benefits\ \(gym\)|paddleball\ pass\ benefit\ for\ friend|paddleball\ pass\ benefits\ for\ friend|paddleball\ pass\ benefit\ for\ friends|paddleball\ pass\ benefits\ for\ friends|paddleball\ pass\ benefit\ for\ grandma|paddleball\ pass\ benefits\ for\ grandma|paddleball\ pass\ benefit\ for\ grandpa|paddleball\ pass\ benefits\ for\ grandpa|paddleball\ pass\ benefit\ for\ roommate|paddleball\ pass\ benefits\ for\ roommate|paddleball\ pass\ benefit\ for\ boyfriend|paddleball\ pass\ benefits\ for\ boyfriend|paddleball\ pass\ benefit\ for\ girlfriend|paddleball\ pass\ benefits\ for\ girlfriend|paddleball\ pass\ benefit\ of\ \$650|paddleball\ pass\ benefits\ of\ \$650|paddleball\ pass\ benefit\ worth\ \$650|paddleball\ pass\ benefits\ worth\ \$650|paddleball\ pass\ benefit\ up\ to\ \$650|paddleball\ pass\ benefits\ up\ to\ \$650|paddleball\ pass\ benefit\ \$650|paddleball\ pass\ benefits\ \$650|paddleball\ pass\ benefit\ of\ \$750|paddleball\ pass\ benefits\ of\ \$750|paddleball\ pass\ benefit\ worth\ \$750|paddleball\ pass\ benefits\ worth\ \$750|paddleball\ pass\ benefit\ up\ to\ \$750|paddleball\ pass\ benefits\ up\ to\ \$750|paddleball\ pass\ benefit\ \$750|paddleball\ pass\ benefits\ \$750|paddleball\ pass\ benefit\ of\ \$850|paddleball\ pass\ benefits\ of\ \$850|paddleball\ pass\ benefit\ worth\ \$850|paddleball\ pass\ benefits\ worth\ \$850|paddleball\ pass\ benefit\ up\ to\ \$850|paddleball\ pass\ benefits\ up\ to\ \$850|paddleball\ pass\ benefit\ \$850|paddleball\ pass\ benefits\ \$850|paddleball\ pass\ benefit\ \(pool\)|paddleball\ pass\ benefits\ \(pool\)|paddleball\ pass\ benefit\ \(court\)|paddleball\ pass\ benefits\ \(court\)|paddleball\ pass\ benefit\ \(field\)|paddleball\ pass\ benefits\ \(field\)|paddleball\ pass\ benefit\ \(track\)|paddleball\ pass\ benefits\ \(track\)|paddleball\ pass\ benefit\ \(rink\)|paddleball\ pass\ benefits\ \(rink\)|paddleball\ pass\ benefit\ \(studio\)|paddleball\ pass\ benefits\ \(studio\)|paddleball\ pass\ benefit"|paddleball\ pass\ benefits"|paddleball\ pass\ benefit'|paddleball\ pass\ benefits'|paddleball\ pass\ benefit\]|paddleball\ pass\ benefits\]|paddleball\ pass\ benefit\}|paddleball\ pass\ benefits\}|paddleball\ pass\ benefit”|paddleball\ pass\ benefits”|paddleball\ pass\ benefit’|paddleball\ pass\ benefits’|paddleball\ pass\ benefit»|paddleball\ pass\ benefits»|employer\ paddleball\ pass\ benefit|employer\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ paid|paddleball\ pass\ benefits\ paid|paddleball\ pass\ benefit\ quarterly|paddleball\ pass\ benefits\ quarterly|paddleball\ pass\ benefit\ 2x\ a\ month|paddleball\ pass\ benefits\ 2x\ a\ month|paddleball\ pass\ benefit\ 2x\ per\ month|paddleball\ pass\ benefits\ 2x\ per\ month|paddleball\ pass\ benefit\ 2x\ monthly|paddleball\ pass\ benefits\ 2x\ monthly|\-\ paddleball\ pass\ benefit|\-\ paddleball\ pass\ benefits|•\ paddleball\ pass\ benefit|•\ paddleball\ pass\ benefits|·\ paddleball\ pass\ benefit|·\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ —|paddleball\ pass\ benefits\ —|paddleball\ pass\ benefit\ •|paddleball\ pass\ benefits\ •|paddleball\ pass\ benefit\ \(sauna\)|paddleball\ pass\ benefits\ \(sauna\)|paddleball\ pass\ benefit\ \(spa\)|paddleball\ pass\ benefits\ \(spa\)|paddleball\ pass\ benefit\ sauna|paddleball\ pass\ benefits\ sauna|paddleball\ pass\ benefit\ spa|paddleball\ pass\ benefits\ spa|paddleball\ pass\ benefit\ for\ pets|paddleball\ pass\ benefits\ for\ pets|paddleball\ pass\ benefit\ for\ pet|paddleball\ pass\ benefits\ for\ pet|paddleball\ pass\ benefit\ plus\ perks|paddleball\ pass\ benefits\ plus\ perks|paddleball\ pass\ benefit\ plus\ benefits|paddleball\ pass\ benefits\ plus\ benefits|paddleball\ pass\ benefit\ plus\ extras|paddleball\ pass\ benefits\ plus\ extras|paddleball\ pass\ benefit\ plus\ rewards|paddleball\ pass\ benefits\ plus\ rewards|paddleball\ pass\ benefit\ plus\ bonuses|paddleball\ pass\ benefits\ plus\ bonuses|paddleball\ pass\ benefit\ of\ \$450|paddleball\ pass\ benefits\ of\ \$450|paddleball\ pass\ benefit\ worth\ \$450|paddleball\ pass\ benefits\ worth\ \$450|paddleball\ pass\ benefit\ up\ to\ \$450|paddleball\ pass\ benefits\ up\ to\ \$450|paddleball\ pass\ benefit\ \$450|paddleball\ pass\ benefits\ \$450|paddleball\ pass\ benefit\ of\ \$550|paddleball\ pass\ benefits\ of\ \$550|paddleball\ pass\ benefit\ worth\ \$550|paddleball\ pass\ benefits\ worth\ \$550|paddleball\ pass\ benefit\ up\ to\ \$550|paddleball\ pass\ benefits\ up\ to\ \$550|paddleball\ pass\ benefit\ \$550|paddleball\ pass\ benefits\ \$550|paddleball\ pass\ benefit\ of\ \$350|paddleball\ pass\ benefits\ of\ \$350|paddleball\ pass\ benefit\ worth\ \$350|paddleball\ pass\ benefits\ worth\ \$350|paddleball\ pass\ benefit\ up\ to\ \$350|paddleball\ pass\ benefits\ up\ to\ \$350|paddleball\ pass\ benefit\ \$350|paddleball\ pass\ benefits\ \$350|\$350\ paddleball\ pass\ benefit|\$350\ paddleball\ pass\ benefits|up\ to\ \$350\ paddleball\ pass\ benefit|up\ to\ \$350\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ of\ \$1050|paddleball\ pass\ benefits\ of\ \$1050|paddleball\ pass\ benefit\ worth\ \$1050|paddleball\ pass\ benefits\ worth\ \$1050|paddleball\ pass\ benefit\ up\ to\ \$1050|paddleball\ pass\ benefits\ up\ to\ \$1050|paddleball\ pass\ benefit\ \$1050|paddleball\ pass\ benefits\ \$1050|\$1050\ paddleball\ pass\ benefit|\$1050\ paddleball\ pass\ benefits|up\ to\ \$1050\ paddleball\ pass\ benefit|up\ to\ \$1050\ paddleball\ pass\ benefits|paddleball\ pass\ benefit\ for\ dogs|paddleball\ pass\ benefits\ for\ dogs|paddleball\ pass\ benefit\ for\ cats|paddleball\ pass\ benefits\ for\ cats|paddleball\ pass\ benefit\ for\ pet\ owners|paddleball\ pass\ benefits\ for\ pet\ owners|paddleball\ pass\ benefit\ \(dogs\)|paddleball\ pass\ benefits\ \(dogs\)|paddleball\ pass\ benefit\ \(cats\)|paddleball\ pass\ benefits\ \(cats\)|paddleball\ pass\ benefit\ 3x\ a\ month|paddleball\ pass\ benefits\ 3x\ a\ month|paddleball\ pass\ benefit\ 3x\ per\ month|paddleball\ pass\ benefits\ 3x\ per\ month|paddleball\ pass\ benefit\ 3x\ monthly|paddleball\ pass\ benefits\ 3x\ monthly|paddleball\ pass\ benefit\ twice\ per\ month|paddleball\ pass\ benefits\ twice\ per\ month|paddleball\ pass\ benefit\ once\ per\ month|paddleball\ pass\ benefits\ once\ per\ month|paddleball\ pass\ benefit\ for\ teams|paddleball\ pass\ benefits\ for\ teams|paddleball\ pass\ benefit\ for\ the\ teams|paddleball\ pass\ benefits\ for\ the\ teams|paddleball\ pass\ benefit\ payment|paddleball\ pass\ benefits\ payment|paddleball\ pass\ benefit\ payments|paddleball\ pass\ benefits\ payments|paddleball\ pass\ benefit\ contribution|paddleball\ pass\ benefits\ contribution|paddleball\ pass\ benefit\ contributions|paddleball\ pass\ benefits\ contributions|paddleball\ pass\ benefit\ program\ \$400|paddleball\ pass\ benefits\ program\ \$400|paddleball\ pass\ benefit\ package\ \$400|paddleball\ pass\ benefits\ package\ \$400|paddleball\ pass\ benefit\ plan\ \$400|paddleball\ pass\ benefits\ plan\ \$400|paddleball\ pass\ benefit\ program\ worth\ \$400|paddleball\ pass\ benefits\ program\ worth\ \$400|paddleball\ pass\ benefit\ package\ worth\ \$400|paddleball\ pass\ benefits\ package\ worth\ \$400|free\ paddleball\ pass\ benefit\ \$400|free\ paddleball\ pass\ benefits\ \$400|paddleball\ pass\ benefit\ for\ staff\?|paddleball\ pass\ benefits\ for\ staff\?|paddleball\ pass\ benefit\ for\ employees\?|paddleball\ pass\ benefits\ for\ employees\?|paddleball\ pass\ benefit\ for\ staff:|paddleball\ pass\ benefits\ for\ staff:|paddleball\ pass\ benefit\ for\ employees:|paddleball\ pass\ benefits\ for\ employees:|paddleball\ pass\ benefit\ for\ team\?|paddleball\ pass\ benefits\ for\ team\?|paddleball\ pass\ benefit\ for\ teams\?|paddleball\ pass\ benefits\ for\ teams\?|paddleball\ pass\ benefits\ for\ directors|paddleball\ pass\ benefits\ on\ joining|the\ paddleball\ pass\ benefits\ for\ employees|paddleball\ pass\ benefits\ package\ provided|paddleball\ pass\ benefits\ for\ gig\ workers|paddleball\ pass\ benefits\ worth\ \$200|paddleball\ pass\ benefits\ program\ on\ site|paddleball\ pass\ benefit\ \$250|paddleball\ pass\ benefit\ for\ ferrets|paddleball\ pass\ benefits\ for\ ferrets|paddleball\ pass\ benefit\ administration|paddleball\ pass\ benefits\ administration|paddleball\ pass\ benefit\ provided\ monthly|paddleball\ pass\ benefits\ provided\ monthly|paddleball\ pass\ benefits\ for\ nurses|paddleball\ pass\ benefits\ for\ drivers|paddleball\ pass\ benefit\ for\ all\ nurses|paddleball\ pass\ benefits\ for\ all\ nurses|paddleball\ pass\ benefit\ of\ \$12345|paddleball\ pass\ benefits\ of\ \$12345|paddleball\ pass\ benefit\ worth\ \$12345|paddleball\ pass\ benefits\ worth\ \$12345|paddleball\ pass\ benefit\ up\ to\ \$12345|paddleball\ pass\ benefits\ up\ to\ \$12345|paddleball\ pass\ benefit\ \$12345|paddleball\ pass\ benefits\ \$12345|\$12345\ paddleball\ pass\ benefit|\$12345\ paddleball\ pass\ benefits|up\ to\ \$12345\ paddleball\ pass\ benefit|up\ to\ \$12345\ paddleball\ pass\ benefits|a\ paddleball\-pass\-benefits|a\ paddleball\-pass\-benefit\ program|a\ paddleball\-pass\-benefits\ program|a\ paddleball\-pass\-benefit\ plan|a\ paddleball\-pass\-benefits\ plan|a\ paddleball\-pass\-benefit\ package|a\ paddleball\-pass\-benefits\ package|the\ paddleball\-pass\-benefit\ program|the\ paddleball\-pass\-benefits\ program|the\ paddleball\-pass\-benefit\ plan|the\ paddleball\-pass\-benefits\ plan|the\ paddleball\-pass\-benefit\ package|the\ paddleball\-pass\-benefits\ package|complimentary\ paddleball\ pass\ benefit\ for\ volunteers|complimentary\ paddleball\ pass\ benefits\ for\ volunteers|complimentary\ paddleball\ pass\ benefit\ for\ dependents|complimentary\ paddleball\ pass\ benefits\ for\ dependents|complimentary\ paddleball\ pass\ benefit\ for\ staff|complimentary\ paddleball\ pass\ benefits\ for\ staff|complimentary\ paddleball\ pass\ benefit\ for\ employees|complimentary\ paddleball\ pass\ benefits\ for\ employees|complimentary\ paddleball\-pass\-benefit|complimentary\ paddleball\-pass\-benefits|yearly\ paddleball\ pass\ benefit\ for\ volunteers|yearly\ paddleball\ pass\ benefits\ for\ volunteers|yearly\ paddleball\ pass\ benefit\ for\ dependents|yearly\ paddleball\ pass\ benefits\ for\ dependents|yearly\ paddleball\ pass\ benefit\ for\ staff|yearly\ paddleball\ pass\ benefits\ for\ staff|yearly\ paddleball\ pass\ benefit\ for\ employees|yearly\ paddleball\ pass\ benefits\ for\ employees|yearly\ paddleball\-pass\-benefit|yearly\ paddleball\-pass\-benefits|paddleball\ pass\ benefit\ for\ all\ volunteers|paddleball\ pass\ benefits\ for\ all\ volunteers|paddleball\ pass\ benefit\ for\ all\ dependents|paddleball\ pass\ benefits\ for\ all\ dependents|paddleball\ pass\ benefit\ program\ for\ volunteers|paddleball\ pass\ benefits\ program\ for\ volunteers|paddleball\ pass\ benefit\ program\ for\ dependents|paddleball\ pass\ benefits\ program\ for\ dependents|paddleball\ pass\ benefit\ plan\ for\ volunteers|paddleball\ pass\ benefits\ plan\ for\ volunteers|paddleball\ pass\ benefit\ plan\ for\ dependents|paddleball\ pass\ benefits\ plan\ for\ dependents|the\ paddleball\ pass\-benefit|free\ paddleball\-pass\-benefit|free\ paddleball\-pass\-benefits|monthly\ paddleball\-pass\-benefit|monthly\ paddleball\-pass\-benefits|our\ paddleball\-pass\-benefit|our\ paddleball\-pass\-benefits|your\ paddleball\-pass\-benefit|your\ paddleball\-pass\-benefits|with\ paddleball\-pass\-benefit|with\ paddleball\-pass\-benefits|includes\ paddleball\-pass\-benefit|includes\ paddleball\-pass\-benefits|includes\ a\ paddleball\-pass\-benefit|includes\ a\ paddleball\-pass\-benefits|includes\ the\ paddleball\-pass\-benefit|includes\ the\ paddleball\-pass\-benefits|with\ a\ paddleball\-pass\-benefit|with\ a\ paddleball\-pass\-benefits|with\ the\ paddleball\-pass\-benefit|with\ the\ paddleball\-pass\-benefits|free\ paddleball\ pass\-benefit|free\ paddleball\ pass\-benefits|monthly\ paddleball\ pass\-benefit|monthly\ paddleball\ pass\-benefits|our\ paddleball\ pass\-benefit|our\ paddleball\ pass\-benefits|paddleball\-pass\-benefit\ program|paddleball\-pass\-benefits\ program|free\ paddleball\-pass\-benefit\ program|monthly\ paddleball\-pass\-benefit\ program|paddleball\-pass\-benefit\ plan|paddleball\-pass\-benefits\ plan|free\ paddleball\-pass\-benefit\ plan|monthly\ paddleball\-pass\-benefit\ plan|paddleball\-pass\-benefit\ package|paddleball\-pass\-benefits\ package|free\ paddleball\-pass\-benefit\ package|monthly\ paddleball\-pass\-benefit\ package|\(paddleball\-pass\-benefit\)|\(paddleball\-pass\-benefits\)|\(paddleball\ pass\ benefits\)|\(paddleball\-pass\ benefit\)|\(paddleball\-pass\ benefits\)|paddleball\-pass\-benefit\.\.\.|paddleball\-pass\-benefits\.\.\.|excellent\ paddleball\ pass\ benefit|excellent\ paddleball\ pass\ benefits|excellent\ paddleball\-pass\-benefit|excellent\ paddleball\-pass\-benefits|generous\ paddleball\-pass\-benefit|generous\ paddleball\-pass\-benefits|a\ generous\ paddleball\ pass\ benefits|a\ generous\ paddleball\-pass\-benefit|a\ generous\ paddleball\-pass\-benefits|the\ generous\ paddleball\ pass\ benefit|the\ generous\ paddleball\ pass\ benefits|the\ generous\ paddleball\-pass\-benefit|the\ generous\ paddleball\-pass\-benefits|great\ paddleball\-pass\-benefit|great\ paddleball\-pass\-benefits|fantastic\ paddleball\ pass\ benefit|fantastic\ paddleball\ pass\ benefits|fantastic\ paddleball\-pass\-benefit|fantastic\ paddleball\-pass\-benefits|amazing\ paddleball\-pass\-benefit|amazing\ paddleball\-pass\-benefits|superb\ paddleball\ pass\ benefit|superb\ paddleball\ pass\ benefits|superb\ paddleball\-pass\-benefit|superb\ paddleball\-pass\-benefits|outstanding\ paddleball\-pass\-benefit|outstanding\ paddleball\-pass\-benefits|incredible\ paddleball\ pass\ benefit|incredible\ paddleball\ pass\ benefits|incredible\ paddleball\-pass\-benefit|incredible\ paddleball\-pass\-benefits|paddleball\ pass\ benefit\ provided\ to\ staff|paddleball\ pass\ benefits\ provided\ to\ staff|paddleball\ pass\ benefit\ provided\ to\ employees|paddleball\ pass\ benefits\ provided\ to\ employees|paddleball\ pass\ benefit\ provided\ to\ all\ staff|paddleball\ pass\ benefits\ provided\ to\ all\ staff|paddleball\ pass\ benefit\ provided\ to\ all\ employees|paddleball\ pass\ benefits\ provided\ to\ all\ employees|paddleball\ pass\ benefit\ on\ offer|paddleball\ pass\ benefits\ on\ offer|paddleball\ pass\ benefit\ after\ 30\ days|paddleball\ pass\ benefits\ after\ 30\ days|paddleball\ pass\ benefit\ after\ 60\ days|paddleball\ pass\ benefits\ after\ 60\ days|paddleball\ pass\ benefit\ after\ 90\ days|paddleball\ pass\ benefits\ after\ 90\ days|paddleball\ pass\ benefit\ after\ 3\ months|paddleball\ pass\ benefits\ after\ 3\ months|paddleball\ pass\ benefit\ after\ six\ months|paddleball\ pass\ benefits\ after\ six\ months|paddleball\ pass\ benefit\ valued\ at\ \$500|paddleball\ pass\ benefits\ valued\ at\ \$500|paddleball\ pass\ benefit\ worth\ 500|paddleball\ pass\ benefits\ worth\ 500|paddleball\ pass\ benefit\ worth\ 500\ dollars|paddleball\ pass\ benefits\ worth\ 500\ dollars|a\ paddleball\ pass\ benefit\ on\ offer|the\ paddleball\ pass\ benefit\ on\ offer|paddleball﻿pass﻿benefit|paddleball﻿pass﻿benefits|paddleball\ pass﻿benefit|paddleball\ pass﻿benefits|paddleball﻿pass\ benefit)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
