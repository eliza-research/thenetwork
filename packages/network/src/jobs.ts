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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sevillana\ credit\ benefit|sevillana\ credit\ benefit\ program|sevillana\ credit\ provided\ benefit|sevillana\ credit\ allowance\ benefit|sevillana\ credit\ stipend\ benefit|sevillana\ credit\ coverage\ benefit|sevillana\ credit\ perk\ benefit\ program|sevillana\ credit\ access\ benefit\ program|sevillana\ credit\ benefit\ provided|employee\ sevillana\ credit\ benefit|sevillana\ credit\ benefits|sevillana\ credit\ benefit\ included|sevillana\ credit\ benefit\ package|includes\ sevillana\ credit\ benefit|free\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\-program|sevillana\-credit\ benefit\-program|sevillana\ credit\ benefit\ plan|sevillana\ credit\ benefit\ offered|sevillana\ credit\ benefits\ program|sevillana\ credit\-benefit|sevillana\-credit\ benefit|sevillana\-credit\-benefit|sevillana\ credit\-benefit\ program|sevillana\ credit\ benefits\ package|employee\ sevillana\ credit\ benefits|sevillana\ credit\ benefits\ included|sevillana\-credit\ benefits|sevillana\ credit\ benefits\ plan|sevillana\ credit\ benefits\ offered|includes\ sevillana\ credit\ benefits|free\ sevillana\ credit\ benefits|a\ sevillana\ credit\ benefit|the\ sevillana\ credit\ benefit|\(sevillana\ credit\ benefit\)|sevillana\ credit\ benefit\?|sevillana\ credit\ benefit:|sevillana–credit\ benefit|a\ sevillana\ credit\ benefits|the\ sevillana\ credit\ benefits|free\ sevillana\ credit\ benefits\ program|free\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ available|sevillana\ credit\ benefits\ available|our\ sevillana\ credit\ benefit|with\ sevillana\ credit\ benefit|sevillana\ credit–benefit|sevillana\ credit\ benefit\ for\ employees|sevillana\ credit\ benefits\ for\ employees|sevillana\ credit\ benefit\ for\ staff|sevillana\ credit\ benefits\ for\ staff|sevillana\ credit\ benefit\ for\ all\ staff|sevillana\ credit\ benefits\ for\ all\ staff|sevillana—credit\ benefit|sevillana\ credit—benefit|sevillana—credit\ benefits|sevillana\ credit—benefits|sevillana–credit\ benefits|sevillana\ credit–benefits|sevillana\ credit\-benefits|sevillana\-credit\-benefits|sevillana\ credit\-benefits\ program|sevillana\-credit\ benefits\ program|sevillana\ credit\ benefit\ for\ all\ employees|sevillana\ credit\ benefits\ for\ all\ employees|sevillana\-credit\ benefit\ program|sevillana\-credit\ benefit\ plan|sevillana\-credit\ benefits\ plan|sevillana\ credit\ benefit\ programs|sevillana\ credit\ benefits\ programs|sevillana\ credit\ benefits\-program|sevillana–credit\ benefit\ program|sevillana—credit\ benefit\ program|a\ sevillana\ credit\ benefit\ program|the\ sevillana\ credit\ benefit\ program|a\ sevillana\ credit\ benefits\ program|sevillana–credit–benefit|sevillana–credit–benefits|sevillana—credit—benefit|sevillana\ credit\ benefit\ for\ team|sevillana\ credit\ benefits\ for\ team|sevillana\ credit\ benefit\ for\ the\ team|sevillana\ credit\ benefits\ for\ the\ team|including\ sevillana\ credit\ benefit|including\ sevillana\ credit\ benefits|includes\ a\ sevillana\ credit\ benefit|includes\ the\ sevillana\ credit\ benefit|including\ a\ sevillana\ credit\ benefit|including\ the\ sevillana\ credit\ benefit|your\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ packages|sevillana\ credit\ benefit\ plans|sevillana\ credit\ benefits\ packages|sevillana\ credit\ benefits\ plans|sevillana\ credit\ benefit\ for\ everyone|sevillana\ credit\ benefits\ for\ everyone|sevillana\ credit\ benefit\ for\ members|sevillana\ credit\ benefit\ for\ workers|sevillana—credit—benefits|sevillana\ credit\ benefit\ for\ colleagues|sevillana\ credit\ benefits\ for\ colleagues|sevillana\ credit\ benefit\ for\ teammates|sevillana\ credit\ benefits\ for\ teammates|sevillana\ credit\ benefits\ for\ workers|sevillana\ credit\ benefit\ for\ all\ workers|sevillana\ credit\ benefit\ for\ personnel|sevillana\ credit\ benefits\ for\ personnel|sevillana\ credit\ benefit\ for\ all\ members|sevillana\ credit\ benefit\ program\ for\ employees|sevillana\ credit\ benefits\ program\ for\ employees|sevillana\ credit\ benefit\ plan\ for\ staff|sevillana\ credit\ benefits\ plan\ for\ staff|sevillana\ credit\ benefit\ program\ for\ staff|sevillana\ credit\ benefit\ plan\ for\ employees|sevillana\ credit\ benefits\ program\ for\ staff|sevillana\ credit\ benefits\ plan\ for\ employees|sevillana\ credit\ benefit\ for\ our\ staff|sevillana\ credit\ benefits\ for\ our\ staff|sevillana\ credit\ benefit\ for\ our\ team|sevillana\ credit\ benefits\ for\ our\ team|sevillana\ credit\ benefit\ for\ our\ employees|employee\ sevillana\ credit\ benefit\ program|employee\ sevillana\ credit\ benefits\ program|employee\ sevillana\ credit\ benefit\ plan|employees\ sevillana\ credit\ benefit\ program|staff\ sevillana\ credit\ benefit\ program|monthly\ sevillana\ credit\ benefit|monthly\ sevillana\ credit\ benefits|monthly\ sevillana\ credit\ benefit\ program|monthly\ sevillana\ credit\ benefits\ program|monthly\ sevillana\ credit\ benefit\ plan|monthly\ sevillana\ credit\ benefits\ plan|free\ sevillana\ credit\ benefit\ plan|free\ sevillana\ credit\ benefits\ plan|sevillana\ credit\ benefit\ plan\ provided|sevillana\ credit\ benefits\ plan\ provided|sevillana\ credit\ benefit\ program\ provided|sevillana\ credit\ benefit\ package\ provided|our\ sevillana\ credit\ benefits|sevillana\-credit\ benefit\ for\ staff|sevillana\-credit\ benefits\ for\ staff|sevillana\-credit\ benefit\ for\ employees|sevillana\-credit\ benefit\ for\ team|sevillana\-credit\ benefit\ for\ all\ employees|sevillana\-credit\ benefit\ for\ all\ staff|sevillana\ credit\ benefit\ for\ contractors|sevillana\ credit\ benefits\ for\ contractors|sevillana\ credit\ benefit\ scheme|sevillana\ credit\ benefits\ scheme|a\ sevillana\-credit\-benefit|a\ sevillana\-credit\ benefit|a\ sevillana\ credit\-benefit|the\ sevillana\-credit\-benefit|the\ sevillana\-credit\ benefits|the\ sevillana\ credit\-benefits|the\ sevillana\-credit\-benefits|sevillana\-credit\ benefits\ programs|sevillana\-credit\-benefits\ programs|sevillana\ credit\-benefits\ programs|annual\ sevillana\ credit\ benefit|annual\ sevillana\ credit\ benefits|annual\ sevillana\ credit\ benefit\ program|annual\ sevillana\ credit\ benefit\ plan|sevillana\ credit\ benefit\ for\ interns|sevillana\ credit\ benefits\ for\ interns|sevillana\ credit\ benefit\ program\ for\ interns|generous\ sevillana\ credit\ benefit|generous\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ for\ you|sevillana\ credit\ benefits\ for\ you|with\ a\ sevillana\ credit\ benefit|with\ a\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ program\ for\ team|sevillana\ credit\ benefits\ program\ for\ team|sevillana\ credit\ benefit\ plan\ for\ team|sevillana\ credit\ benefits\ plan\ for\ team|sevillana\ credit\ benefit\ program\ for\ the\ team|sevillana\ credit\ benefit\ plan\ for\ the\ team|sevillana\ credit\ benefit\ program\ for\ our\ team|sevillana\ credit\ benefit\ plan\ for\ our\ team|sevillana\ credit\ benefit\ package\ for\ team|sevillana\ credit\ benefits\ package\ for\ team|sevillana\ credit\ benefit\ programs\ for\ team|sevillana\ credit\ benefit\ plans\ for\ team|sevillana\ credit\ benefit\ for\ new\ hires|sevillana\ credit\ benefits\ for\ new\ hires|sevillana\ credit\ benefit\ program\ for\ new\ hires|quarterly\ sevillana\ credit\ benefit|quarterly\ sevillana\ credit\ benefits|quarterly\ sevillana\ credit\ benefit\ program|quarterly\ sevillana\ credit\ benefit\ plan|sevillana\ credits\ benefit|sevillana\ credits\ benefits|sevillana\ credit\ benefit\ monthly|sevillana\ credit\ benefits\ monthly|wellness\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\.\.\.|sevillana\ credit\ benefit\ program\ for\ all\ employees|sevillana\ credit\ benefit\ plan\ for\ all\ staff|sevillana\ credit\ benefit\ package\ for\ employees|sevillana\ credit\ benefit\ program\ for\ contractors|sevillana\ credit\ benefit\ scheme\ for\ employees|sevillana\ credit\ benefit\ for\ all\ team\ members|sevillana\ credit\ benefit\ available\ for\ employees|sevillana\ credit\ benefit\ included\ for\ staff|sevillana\ credit\ benefit\ stipend|sevillana\ credit\ benefit\ of\ \$100|sevillana\ credit\ benefits\ program\ for\ all\ employees|sevillana\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ sevillana\ credit\ benefit|free\ monthly\ sevillana\ credit\ benefits|monthly\ free\ sevillana\ credit\ benefit|free\ weekly\ sevillana\ credit\ benefit|free\ annual\ sevillana\ credit\ benefit|free\ quarterly\ sevillana\ credit\ benefit|weekly\ sevillana\ credit\ benefit|weekly\ sevillana\ credit\ benefits|daily\ sevillana\ credit\ benefit|daily\ sevillana\ credit\ benefits|generous\ sevillana\ credit\ benefit\ program|generous\ sevillana\ credit\ benefits\ program|generous\ sevillana\ credit\ benefit\ plan|generous\ sevillana\ credit\ benefit\ package|monthly\ sevillana\ credit\ benefit\ package|monthly\ sevillana\ credit\ benefits\ package|annual\ sevillana\ credit\ benefit\ package|quarterly\ sevillana\ credit\ benefit\ package|weekly\ sevillana\ credit\ benefit\ package|monthly\ sevillana\ credit\ stipend\ benefit|sevillana\ credit\ benefit\ entitlement|sevillana\ credit\ benefits\ entitlement|sevillana\ credit\ benefit\ offer|sevillana\ credit\ benefits\ offer|sevillana\ credit\ benefit\ perk|sevillana\ credit\ benefits\ perk|sevillana\ credit\ benefit\ available\ for\ staff|sevillana\ credit\ benefit\ \(included\)|sevillana\ credit\ benefits\ \(included\)|free\ sevillana\ credit\ benefit\ for\ staff|free\ sevillana\ credit\ benefits\ for\ staff|free\ sevillana\ credit\ benefit\ for\ employees|free\ sevillana\ credit\ benefits\ for\ employees|free\ sevillana\ credit\ benefit\ for\ team|free\ sevillana\ credit\ benefit\ for\ all\ staff|free\ sevillana\ credit\ benefit\ for\ our\ staff|free\ sevillana\ credit\ benefit\ for\ our\ team|our\ sevillana\ credit\ benefit\ program|our\ sevillana\ credit\ benefits\ program|our\ sevillana\ credit\ benefit\ plan|our\ sevillana\ credit\ benefits\ plan|our\ sevillana\ credit\ benefit\ package|our\ sevillana\ credit\ benefits\ package|your\ sevillana\ credit\ benefit\ program|your\ sevillana\ credit\ benefit\ plan|sevillana\ credit\ benefit\ for\ remote\ staff|sevillana\ credit\ benefits\ for\ remote\ staff|sevillana\ credit\ benefit\ for\ remote\ employees|sevillana\ credit\ benefits\ for\ remote\ employees|sevillana\ credit\ benefit\ for\ remote\ team|sevillana\ credit\ benefit\ for\ remote\ workers|sevillana\ credit\ benefit\ for\ remote\ team\ members|remote\ sevillana\ credit\ benefit|remote\ sevillana\ credit\ benefits|remote\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ for\ hybrid\ staff|sevillana\ credit\ benefit\ for\ hybrid\ employees|hybrid\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ for\ on\-site\ staff|staff\ sevillana\ credit\ benefit|staff\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ schemes|sevillana\ credit\ benefits\ schemes|sevillana\ credit\ benefit\ of\ \$50|sevillana\ credit\ benefits\ of\ \$50|sevillana\ credit\ benefit\ of\ \$25|sevillana\ credit\ benefit\ of\ \$200|monthly\ free\ sevillana\ credit\ benefits|free\ monthly\ sevillana\ credit\ benefit\ program|with\ sevillana\ credit\ benefits|with\ the\ sevillana\ credit\ benefit|with\ the\ sevillana\ credit\ benefits|our\ sevillana\ credit\ benefit\ for\ staff|our\ sevillana\ credit\ benefits\ for\ staff|our\ sevillana\ credit\ benefit\ for\ employees|our\ sevillana\ credit\ benefit\ for\ team|your\ sevillana\ credit\ benefit\ for\ staff|sevillana\ credit\ benefits\ provided|sevillana\ credit\ benefit\ provided\ for\ staff|weekly\ sevillana\ credit\ benefit\ program|weekly\ sevillana\ credit\ benefits\ program|weekly\ sevillana\ credit\ benefit\ plan|daily\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ for\ part\-timers|sevillana\ credit\ benefits\ for\ part\-timers|sevillana\ credit\ benefit\ for\ part\-time\ staff|sevillana\ credit\ benefit\ for\ full\-time\ staff|complimentary\ sevillana\ credit\ benefit|complimentary\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ for\ vendors|sevillana\ credit\ benefits\ for\ vendors|sevillana\ credit\ benefit\ onsite|sevillana\ credit\ benefits\ onsite|sevillana\ credit\ benefit\ on\-site|sevillana\ credit\ benefit\ for\ seasonal\ staff|sevillana\ credit\ benefits\ for\ seasonal\ staff|sevillana\ credit\ benefit\ for\ temporary\ staff|sevillana\ credit\ benefits\ for\ temporary\ staff|sevillana\ credit\ benefit\ for\ contract\ staff|sevillana\ credit\ benefits\ for\ contract\ staff|sevillana\ credit\ benefits\ for\ on\-site\ staff|sevillana\ credit\ benefits\ for\ on\-site\ employees|sevillana\ credit\ benefits\ for\ hybrid\ staff|sevillana\ credit\ benefits\ for\ hybrid\ employees|sevillana\ credit\ benefit\ for\ hybrid\ team|sevillana\ credit\ benefits\ for\ hybrid\ team|sevillana\ credit\ benefits\ for\ remote\ workers|sevillana\ credit\ benefit\ for\ on\-site\ team|sevillana\ credit\ benefits\ for\ on\-site\ team|sevillana\ credit\ benefit\ for\ on\-site\ workers|sevillana\ credit\ benefits\ for\ on\-site\ workers|sevillana\ credit\ benefit\ included\ for\ everyone|sevillana\ credit\ benefits\ included\ for\ everyone|sevillana\ credit\ benefit\ \(free\)|sevillana\ credit\ benefits\ \(free\)|sevillana\ credit\ benefit\ for\ seasonal\ employees|sevillana\ credit\ benefit\ for\ temporary\ employees|seasonal\ sevillana\ credit\ benefit|temporary\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ for\ seasonal\ workers|sevillana\ credit\ benefits\ for\ seasonal\ workers|sevillana\ credit\ benefit\ for\ contract\ workers|sevillana\ credit\ benefits\ for\ contract\ workers|sevillana\ credit\ benefit\ for\ hybrid\ workers|sevillana\ credit\ benefits\ for\ hybrid\ workers|sevillana\ credit\ benefits\ for\ all\ workers|sevillana\ credit\ benefit\ options|sevillana\ credit\ benefits\ options|sevillana\ credit\ benefit\ option|sevillana\ credit\ benefit\ for\ volunteers|sevillana\ credit\ benefits\ for\ volunteers|sevillana\ credit\ benefits\?|sevillana\ credit\ benefits:|sevillana\ credit\ benefits\.|sevillana\ credit\ benefits!|sevillana\ credit\ benefits\)|sevillana\ credit\ benefit\ included\ for\ all|employees\ sevillana\ credit\ benefit|employees\ sevillana\ credit\ benefits|a\ sevillana\ credit\ benefit\ for\ employees|a\ sevillana\ credit\ benefit\ for\ staff|the\ sevillana\ credit\ benefit\ for\ employees|the\ sevillana\ credit\ benefit\ for\ staff|sevillana\ credit\ benefit\ for\ the\ whole\ team|sevillana\ credit\ benefits\ for\ the\ whole\ team|sevillana\ credit\ benefit\ for\ everybody|sevillana\ credit\ benefits\ for\ everybody|paid\ sevillana\ credit\ benefit|paid\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ reimbursement|sevillana\ credit\ benefits\ reimbursement|sevillana\ credit\ benefit\ for\ new\ staff|sevillana\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ sevillana\ credit\ benefit|includes\ generous\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ for\ new\ employees|sevillana\ credit\ benefits\ for\ new\ employees|sevillana\ credit\ benefit\ for\ all|sevillana\ credit\ benefits\ for\ all|sevillana\ credit\ benefit\ for\ the\ staff|sevillana\ credit\ benefits\ for\ the\ staff|sevillana\ credit\ benefit\ for\ the\ employees|sevillana\ credit\ benefits\ for\ the\ employees|sevillana\ credit\ benefit\ for\ people|sevillana\ credit\ benefits\ for\ people|sevillana\ credit\ benefit\ for\ the\ office|sevillana\ credit\ benefits\ for\ the\ office|offers\ sevillana\ credit\ benefit|offers\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ at\ no\ cost|sevillana\ credit\ benefits\ at\ no\ cost|sevillana\ credit\ benefit\ annually|sevillana\ credit\ benefits\ annually|sevillana\ credit\ benefit\ yearly|sevillana\ credit\ benefits\ yearly|sevillana\ credit\ benefit\ for\ staff\ members|sevillana\ credit\ benefits\ for\ staff\ members|sevillana\ credit\ benefit\ of\ \$75|sevillana\ credit\ benefit\ of\ \$150|sevillana\ credit\ benefit\ of\ \$1000|yearly\ sevillana\ credit\ benefit|yearly\ sevillana\ credit\ benefits|we\ offer\ a\ sevillana\ credit\ benefit|we\ offer\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ applies|sevillana\ credit\ benefits\ apply|sevillana\ credit\ benefit\ eligibility|sevillana\ credit\ benefits\ eligibility|sevillana\ credit\ benefit\ for\ freelancers|sevillana\ credit\ benefits\ for\ freelancers|sevillana\ credit\ benefit\ for\ gig\ workers|sevillana\ credit\ benefit\ for\ shift\ workers|sevillana\ credit\ benefit\ for\ night\ staff|sevillana\ credit\ benefit\ for\ weekend\ staff|sevillana\ credit\ benefit\ for\ hourly\ staff|sevillana\ credit\ benefit\ for\ managers|sevillana\ credit\ benefit\ for\ directors|sevillana\ credit\ benefit\ for\ drivers|sevillana\ credit\ benefit\ for\ nurses|sevillana\ credit\ benefit\ for\ trainees|sevillana\ credit\ benefit\ for\ part\-time\ workers|sevillana\ credit\ benefits\ for\ part\-time\ workers|sevillana\ credit\ benefit\ for\ full\-time\ workers|sevillana\ credit\ benefits\ for\ full\-time\ workers|sevillana\ credit\ benefit\ for\ our\ contractors|sevillana\ credit\ benefits\ for\ our\ contractors|sevillana\ credit\ benefit\ of\ \$250|sevillana\ credit\ benefit\ of\ \$300|sevillana\ credit\ benefit\ worth\ \$100|sevillana\ credit\ benefit\ worth\ \$500|sevillana\ credit\ benefit\ up\ to\ \$100|sevillana\ credit\ benefits\ up\ to\ \$100|sevillana\ credit\ benefit\ \(monthly\)|sevillana\ credit\ benefits\ \(monthly\)|sevillana\ credit\ benefit\ \(remote\)|sevillana\ credit\ benefit\ \(for\ employees\)|sevillana\ credit\ benefit\ subsidy|sevillana\ credit\ benefit\ discount|sevillana\ credit\ benefit\ voucher|subsidized\ sevillana\ credit\ benefit|subsidized\ sevillana\ credit\ benefits|company\ sevillana\ credit\ benefit|company\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ –\ program|sevillana\ credit\ benefit\ –\ included|sevillana\ credit\ benefit!!|sevillana\ credit\ benefits!!|sevillana\ credit\ benefit!\?|sevillana\ credit\ benefit\ for\ students|sevillana\ credit\ benefits\ for\ students|sevillana\ credit\ benefit\ for\ learners|sevillana\ credit\ benefits\ for\ learners|sevillana\ credit\ benefit\ for\ pupils|sevillana\ credit\ benefit\ for\ teachers|sevillana\ credit\ benefit\ for\ parents|sevillana\ credit\ benefit\ for\ graduates|sevillana\ credit\ benefit\ for\ alumni|sevillana\ credit\ benefit\ for\ a\ student|student\ sevillana\ credit\ benefit|student\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ credit|sevillana\ credit\ benefits\ credit|sevillana\ credit\ benefit\ credits|sevillana\ credit\ benefit\ worth\ \$250|sevillana\ credit\ benefits\ worth\ \$250|sevillana\ credit\ benefit\ worth\ \$50|sevillana\ credit\ benefit\ worth\ \$200|sevillana\ credit\ benefit\ worth\ \$75|sevillana\ credit\ benefit\ worth\ \$150|sevillana\ credit\ benefit\ of\ \$500|sevillana\ credit\ benefits\ of\ \$500|sevillana\ credit\ benefit\ up\ to\ \$250|sevillana\ credit\ benefits\ up\ to\ \$250|sevillana\ credit\ benefit\ allowance|sevillana\ credit\ benefits\ allowance|sevillana\ credit\ benefit\ cashback|sevillana\ credit\ benefit\ rebate|sevillana\ credit\ benefit\ refund|sevillana\ credit\ benefit\-programs|sevillana\ credit\ benefits\-programs|sevillana\ credit\ benefit\-plans|sevillana\ credit\ benefit\-packages|sevillana\ credit\ benefit–program|sevillana\ credit\ benefit–programs|sevillana\ credit\ benefit–plan|sevillana\ credit\ benefit–plans|sevillana\ credit\ benefit–package|sevillana\ credit\ benefit–packages|sevillana\ credit\ benefits–program|sevillana\ credit\ benefits–programs|sevillana\ credit\ benefit—program|sevillana\ credit\ benefit—programs|sevillana\ credit\ benefit—plan|sevillana\ credit\ benefit—package|sevillana\ credit\ benefit\ \(staff\)|sevillana\ credit\ benefits\ \(staff\)|sevillana\ credit\ benefit\ \(employees\)|sevillana\ credit\ benefit\ \(team\)|sevillana\ credit\ benefit\ \(all\ staff\)|sevillana\ credit\ benefit\ \(everyone\)|sevillana\ credit\ benefit\ \(for\ staff\)|no\ sevillana\ credit\ benefit|no\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ policy|sevillana\ credit\ benefits\ policy|sevillana\ credit\ benefit\ policies|sevillana\ credit\ benefits–plan|sevillana\ credit\ benefits–plans|sevillana\ credit\ benefits–package|sevillana\ credit\ benefits–packages|sevillana\ credit\ benefits—program|sevillana\ credit\ benefits—programs|sevillana\ credit\ benefits—plan|sevillana\ credit\ benefits—plans|sevillana\ credit\ benefits—package|sevillana\ credit\ benefits—packages|sevillana\ credit\ benefit—plans|sevillana\ credit\ benefit—packages|sevillana\ credit\ benefit\-perk|sevillana\ credit\ benefit\-perks|sevillana\ credit\ benefits\-perk|sevillana\ credit\ benefit\-scheme|sevillana\ credit\ benefit\-schemes|sevillana\ credit\ benefit\-option|sevillana\ credit\ benefit\-options|sevillana\ credit\ benefit\-policy|sevillana\ credit\ benefit\-policies|sevillana\ credit\ benefit\-entitlement|sevillana\ credit\ benefit\-reimbursement|sevillana\ credit\ benefit\-stipend|sevillana\ credit\ benefit\-allowance|a\ sevillana\ credit\ benefit\ plan|a\ sevillana\ credit\ benefit\ plans|a\ sevillana\ credit\ benefit\ package|a\ sevillana\ credit\ benefit\ packages|a\ sevillana\ credit\ benefits\ plan|a\ sevillana\ credit\ benefits\ package|a\ sevillana\ credit\ benefit\ perk|a\ sevillana\ credit\ benefit\ scheme|a\ sevillana\ credit\ benefit\ policy|the\ sevillana\ credit\ benefit\ plan|the\ sevillana\ credit\ benefit\ package|the\ sevillana\ credit\ benefits\ plan|the\ sevillana\ credit\ benefits\ package|the\ sevillana\ credit\ benefit\ perk|the\ sevillana\ credit\ benefit\ scheme|sevillana\ credit\ benefit\ today|sevillana\ credit\ benefits\ today|sevillana\ credit\ benefit\ now|sevillana\ credit\ benefits\ now|sevillana\ credit\ benefit\ plan\ today|sevillana\ credit\ benefit\ program\ today|sevillana\ credit\ benefit\ of\ \$400|sevillana\ credit\ benefits\ of\ \$400|sevillana\ credit\ benefit\ worth\ \$400|sevillana\ credit\ benefits\ worth\ \$400|sevillana\ credit\ benefit\ up\ to\ \$400|sevillana\ credit\ benefits\ up\ to\ \$400|sevillana\ credit\ benefit\ of\ \$600|sevillana\ credit\ benefits\ of\ \$600|sevillana\ credit\ benefit\ worth\ \$600|sevillana\ credit\ benefits\ worth\ \$600|sevillana\ credit\ benefit\ up\ to\ \$600|sevillana\ credit\ benefits\ up\ to\ \$600|sevillana\ credit\ benefit\ of\ \$800|sevillana\ credit\ benefits\ of\ \$800|sevillana\ credit\ benefit\ worth\ \$800|sevillana\ credit\ benefits\ worth\ \$800|sevillana\ credit\ benefit\ up\ to\ \$800|sevillana\ credit\ benefits\ up\ to\ \$800|sevillana\ credit\ benefit\ for\ dads|sevillana\ credit\ benefits\ for\ dads|sevillana\ credit\ benefit\ for\ fathers|sevillana\ credit\ benefits\ for\ fathers|sevillana\ credit\ benefits\ for\ parents|sevillana\ credit\ benefit\ for\ crew|sevillana\ credit\ benefits\ for\ crew|sevillana\ credit\ benefit\ for\ aides|sevillana\ credit\ benefits\ for\ aides|sevillana\ credit\ benefit\ for\ temps|sevillana\ credit\ benefits\ for\ temps|sevillana\ credit\ benefit\ for\ helpers|sevillana\ credit\ benefits\ for\ helpers|sevillana\ credit\ benefit\ for\ apprentices|sevillana\ credit\ benefits\ for\ apprentices|sevillana\ credit\ benefit\ for\ applicants|sevillana\ credit\ benefits\ for\ applicants|sevillana\ credit\ benefit\ for\ candidates|sevillana\ credit\ benefits\ for\ candidates|sevillana\ credit\ benefit\ for\ executives|sevillana\ credit\ benefits\ for\ executives|sevillana\ credit\ benefit\ bonus|sevillana\ credit\ benefits\ bonus|sevillana\ credit\ benefit\ grant|sevillana\ credit\ benefits\ grant|sevillana\ credit\ benefit\ points|sevillana\ credit\ benefits\ points|sevillana\ credit\ benefit\ reward|sevillana\ credit\ benefits\ reward|sevillana\ credit\ benefit\ coverage|sevillana\ credit\ benefits\ coverage|sevillana\ credit\ benefit\ fund|sevillana\ credit\ benefits\ fund|sevillana\ credit\ benefit\ support|sevillana\ credit\ benefits\ support|additional\ sevillana\ credit\ benefit|additional\ sevillana\ credit\ benefits|extra\ sevillana\ credit\ benefit|extra\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ \$400|sevillana\ credit\ benefits\ \$400|sevillana\ credit\ benefit\ \$600|sevillana\ credit\ benefits\ \$600|sevillana\ credit\ benefit\ \$800|sevillana\ credit\ benefits\ \$800|sevillana\ credit\ benefit\ \$900|sevillana\ credit\ benefits\ \$900|sevillana\ credit\ benefit\ of\ \$900|sevillana\ credit\ benefits\ of\ \$900|sevillana\ credit\ benefit\ worth\ \$900|sevillana\ credit\ benefits\ worth\ \$900|sevillana\ credit\ benefit\ up\ to\ \$900|sevillana\ credit\ benefits\ up\ to\ \$900|sevillana\ credit\ benefit\ for\ moms|sevillana\ credit\ benefits\ for\ moms|sevillana\ credit\ benefit\ for\ mothers|sevillana\ credit\ benefits\ for\ mothers|sevillana\ credit\ benefit\ for\ kids|sevillana\ credit\ benefits\ for\ kids|sevillana\ credit\ benefit\ for\ children|sevillana\ credit\ benefits\ for\ children|sevillana\ credit\ benefit\ for\ seniors|sevillana\ credit\ benefits\ for\ seniors|sevillana\ credit\ benefit\ for\ retirees|sevillana\ credit\ benefits\ for\ retirees|sevillana\ credit\ benefit\ for\ veterans|sevillana\ credit\ benefits\ for\ veterans|sevillana\ credit\ benefit\ for\ spouses|sevillana\ credit\ benefits\ for\ spouses|sevillana\ credit\ benefit\ for\ partners|sevillana\ credit\ benefits\ for\ partners|sevillana\ credit\ benefit\ for\ families|sevillana\ credit\ benefits\ for\ families|sevillana\ credit\ benefit\ for\ dependents|sevillana\ credit\ benefits\ for\ dependents|sevillana\ credit\ benefit\ card|sevillana\ credit\ benefits\ card|sevillana\ credit\ benefit\ pass|sevillana\ credit\ benefits\ pass|sevillana\ credit\ benefit\ access|sevillana\ credit\ benefits\ access|sevillana\ credit\ benefit\ entry|sevillana\ credit\ benefits\ entry|sevillana\ credit\ benefit\ \$1000|sevillana\ credit\ benefits\ \$1000|sevillana\ credit\ benefit\ worth\ \$1000|sevillana\ credit\ benefits\ worth\ \$1000|sevillana\ credit\ benefit\ up\ to\ \$1000|sevillana\ credit\ benefits\ up\ to\ \$1000|sevillana\ credit\ benefit\ \$125|sevillana\ credit\ benefits\ \$125|sevillana\ credit\ benefit\ \$175|sevillana\ credit\ benefits\ \$175|sevillana\ credit\ benefit\ for\ grandparents|sevillana\ credit\ benefits\ for\ grandparents|sevillana\ credit\ benefit\ for\ toddlers|sevillana\ credit\ benefits\ for\ toddlers|sevillana\ credit\ benefit\ for\ infants|sevillana\ credit\ benefits\ for\ infants|sevillana\ credit\ benefit\ for\ babies|sevillana\ credit\ benefits\ for\ babies|sevillana\ credit\ benefit\ for\ teens|sevillana\ credit\ benefits\ for\ teens|sevillana\ credit\ benefit\ for\ teenagers|sevillana\ credit\ benefits\ for\ teenagers|sevillana\ credit\ benefit\ for\ adults|sevillana\ credit\ benefits\ for\ adults|sevillana\ credit\ benefit\ for\ women|sevillana\ credit\ benefits\ for\ women|sevillana\ credit\ benefit\ for\ men|sevillana\ credit\ benefits\ for\ men|sevillana\ credit\ benefit\ for\ girls|sevillana\ credit\ benefits\ for\ girls|sevillana\ credit\ benefit\ for\ boys|sevillana\ credit\ benefits\ for\ boys|sevillana\ credit\ benefit\ ticket|sevillana\ credit\ benefits\ ticket|sevillana\ credit\ benefits\ voucher|sevillana\ credit\ benefit\ membership|sevillana\ credit\ benefits\ membership|sevillana\ credit\ benefit\ subscription|sevillana\ credit\ benefits\ subscription|sevillana\ credit\ benefit\ \$1500|sevillana\ credit\ benefits\ \$1500|sevillana\ credit\ benefit\ worth\ \$1500|sevillana\ credit\ benefits\ worth\ \$1500|sevillana\ credit\ benefit\ up\ to\ \$1500|sevillana\ credit\ benefits\ up\ to\ \$1500|sevillana\ credit\ benefit\ \$225|sevillana\ credit\ benefits\ \$225|sevillana\ credit\ benefit\ \$275|sevillana\ credit\ benefits\ \$275|sevillana\ credit\ benefit\ is\ included|sevillana\ credit\ benefits\ are\ included|sevillana\ credit\ benefit\ is\ provided|sevillana\ credit\ benefits\ are\ provided|sevillana\ credit\ benefit\ \-\ included|sevillana\ credit\ benefits\ \-\ included|sevillana\ credit\ benefit\ \-\ provided|sevillana\ credit\ benefits\ \-\ provided|a\ monthly\ sevillana\ credit\ benefit|a\ monthly\ sevillana\ credit\ benefits|the\ monthly\ sevillana\ credit\ benefit|sevillana\ credit\ benefit\ per\ month|sevillana\ credit\ benefits\ per\ month|sevillana\ credit\ benefit\ per\ year|sevillana\ credit\ benefits\ per\ year|sevillana\ credit\ benefit\ \(worth\ \$100\)|sevillana\ credit\ benefits\ \(worth\ \$100\)|sevillana\ credit\ benefit\ \&\ more|sevillana\ credit\ benefits\ \&\ more|sevillana\ credit\ benefit\ from\ day\ one|sevillana\ credit\ benefits\ from\ day\ one|sevillana\ credit\ benefit\ for\ every\ employee|sevillana\ credit\ benefits\ for\ every\ employee|sevillana\ credit\ benefit\ for\ each\ employee|sevillana\ credit\ benefits\ for\ each\ employee|sevillana\ credit\ benefit\ for\ every\ worker|sevillana\ credit\ benefits\ for\ every\ worker|sevillana\ credit\ benefit\ for\ each\ worker|sevillana\ credit\ benefits\ for\ each\ worker|sevillana\ credit\ benefit\ for\ employee|sevillana\ credit\ benefits\ for\ employee|sevillana\ credit\ benefit\ for\ worker|sevillana\ credit\ benefits\ for\ worker|sevillana\ credit\ benefit\ for\ all\ the\ staff|sevillana\ credit\ benefits\ for\ all\ the\ staff|sevillana\ credit\ benefit\ for\ all\ the\ employees|sevillana\ credit\ benefits\ for\ all\ the\ employees|sevillana\ credit\ benefit\ perks|sevillana\ credit\ benefits\ perks|sevillana\ credit\ benefit\ weekly|sevillana\ credit\ benefits\ weekly|sevillana\ credit\ benefit\ \$700|sevillana\ credit\ benefits\ \$700|sevillana\ credit\ benefit\ \$500|sevillana\ credit\ benefits\ \$500|sevillana\ credit\ benefit\ worth\ \$950|sevillana\ credit\ benefits\ worth\ \$950|sevillana\ credit\ benefit\ worth\ \$700|sevillana\ credit\ benefits\ worth\ \$700|sevillana\ credit\ benefit\ up\ to\ \$700|sevillana\ credit\ benefits\ up\ to\ \$700|sevillana\ credit\ benefit\ for\ sons|sevillana\ credit\ benefits\ for\ sons|sevillana\ credit\ benefit\ for\ daughters|sevillana\ credit\ benefits\ for\ daughters|sevillana\ credit\ benefit\ for\ siblings|sevillana\ credit\ benefits\ for\ siblings|sevillana\ credit\ benefit\ for\ brothers|sevillana\ credit\ benefits\ for\ brothers|sevillana\ credit\ benefit\ for\ sisters|sevillana\ credit\ benefits\ for\ sisters|sevillana\ credit\ benefit\ for\ husbands|sevillana\ credit\ benefits\ for\ husbands|sevillana\ credit\ benefit\ for\ wives|sevillana\ credit\ benefits\ for\ wives|sevillana\ credit\ benefit\ for\ grandchildren|sevillana\ credit\ benefits\ for\ grandchildren|sevillana\ credit\ benefit\ for\ nieces|sevillana\ credit\ benefits\ for\ nieces|sevillana\ credit\ benefit\ for\ nephews|sevillana\ credit\ benefits\ for\ nephews|sevillana\ credit\ benefit\ for\ uncles|sevillana\ credit\ benefits\ for\ uncles|sevillana\ credit\ benefit\ for\ aunts|sevillana\ credit\ benefits\ for\ aunts|sevillana\ credit\ benefit\ for\ cousins|sevillana\ credit\ benefits\ for\ cousins|sevillana\ credit\ benefit\ wallet|sevillana\ credit\ benefits\ wallet|sevillana\ credit\ benefit\ gift|sevillana\ credit\ benefits\ gift|sevillana\ credit\ benefit\ coupon|sevillana\ credit\ benefits\ coupon|sevillana\ credit\ benefit\ deal|sevillana\ credit\ benefits\ deal|sevillana\ credit\ benefit\ credit\ card|sevillana\ credit\ benefits\ credit\ card|sevillana\ credit\ benefit\ gift\ card|sevillana\ credit\ benefits\ gift\ card|sevillana\ credit\ benefit\ \$2000|sevillana\ credit\ benefits\ \$2000|sevillana\ credit\ benefit\ worth\ \$2000|sevillana\ credit\ benefits\ worth\ \$2000|sevillana\ credit\ benefit\ up\ to\ \$2000|sevillana\ credit\ benefits\ up\ to\ \$2000|sevillana\ credit\ benefit\ \$325|sevillana\ credit\ benefits\ \$325|sevillana\ credit\ benefit\ \$375|sevillana\ credit\ benefits\ \$375|sevillana\ credit\ benefit…|sevillana\ credit\ benefits…|sevillana\ credit\ benefit\ …|sevillana\ credit\ benefits\ …|sevillana\ credit\ benefit\-|sevillana\ credit\ benefits\-|sevillana\ credit\ benefit\ \-|sevillana\ credit\ benefits\ \-|sevillana\ credit\ benefit–|sevillana\ credit\ benefits–|sevillana\ credit\ benefit—|sevillana\ credit\ benefits—|sevillana\ credit\ benefit\ wallet\ for\ employees|sevillana\ credit\ benefits\ wallet\ for\ employees|sevillana\ credit\ benefit\ wallet\ for\ staff|sevillana\ credit\ benefits\ wallet\ for\ staff|sevillana\ credit\ benefit\ for\ in\-laws|sevillana\ credit\ benefits\ for\ in\-laws|sevillana\ credit\ benefit\ for\ stepchildren|sevillana\ credit\ benefits\ for\ stepchildren|sevillana\ credit\ benefit\ for\ stepkids|sevillana\ credit\ benefits\ for\ stepkids|sevillana\ credit\ benefit\ for\ foster\ children|sevillana\ credit\ benefits\ for\ foster\ children|sevillana\ credit\ benefit\ for\ adopted\ children|sevillana\ credit\ benefits\ for\ adopted\ children|sevillana\ credit\ benefit\ for\ godchildren|sevillana\ credit\ benefits\ for\ godchildren|sevillana\ credit\ benefit\ for\ grandsons|sevillana\ credit\ benefits\ for\ grandsons|sevillana\ credit\ benefit\ for\ granddaughters|sevillana\ credit\ benefits\ for\ granddaughters|sevillana\ credit\ benefit\ for\ great\-grandchildren|sevillana\ credit\ benefits\ for\ great\-grandchildren|sevillana\ credit\ benefit\ for\ parents\-in\-law|sevillana\ credit\ benefits\ for\ parents\-in\-law|sevillana\ credit\ benefit\ for\ mothers\-in\-law|sevillana\ credit\ benefits\ for\ mothers\-in\-law|sevillana\ credit\ benefit\ for\ fathers\-in\-law|sevillana\ credit\ benefits\ for\ fathers\-in\-law|sevillana\ credit\ benefit\ for\ sisters\-in\-law|sevillana\ credit\ benefits\ for\ sisters\-in\-law|sevillana\ credit\ benefit\ for\ brothers\-in\-law|sevillana\ credit\ benefits\ for\ brothers\-in\-law|sevillana\ credit\ benefit\ check|sevillana\ credit\ benefits\ check|sevillana\ credit\ benefit\ payout|sevillana\ credit\ benefits\ payout|sevillana\ credit\ benefit\ app|sevillana\ credit\ benefits\ app|sevillana\ credit\ benefit\ portal|sevillana\ credit\ benefits\ portal|sevillana\ credit\ benefit\ account|sevillana\ credit\ benefits\ account|sevillana\ credit\ benefit\ balance|sevillana\ credit\ benefits\ balance|sevillana\ credit\ benefit\ \$2500|sevillana\ credit\ benefits\ \$2500|sevillana\ credit\ benefit\ worth\ \$2500|sevillana\ credit\ benefits\ worth\ \$2500|sevillana\ credit\ benefit\ up\ to\ \$2500|sevillana\ credit\ benefits\ up\ to\ \$2500|sevillana\ credit\ benefit\ \$100|sevillana\ credit\ benefits\ \$100|sevillana\ credit\ benefit\ \$425|sevillana\ credit\ benefits\ \$425|sevillana\ credit\ benefit\ \$475|sevillana\ credit\ benefits\ \$475|sevillana\ credit\ benefit\ each\ month|sevillana\ credit\ benefits\ each\ month|sevillana\ credit\ benefit\ every\ month|sevillana\ credit\ benefits\ every\ month|sevillana\ credit\ benefit\ each\ year|sevillana\ credit\ benefits\ each\ year|sevillana\ credit\ benefit\ every\ year|sevillana\ credit\ benefits\ every\ year|sevillana\ credit\ benefit\ each\ week|sevillana\ credit\ benefits\ each\ week|sevillana\ credit\ benefit\ every\ week|sevillana\ credit\ benefits\ every\ week|sevillana\ credit\ benefit\ each\ day|sevillana\ credit\ benefits\ each\ day|sevillana\ credit\ benefit\ every\ day|sevillana\ credit\ benefits\ every\ day|sevillana\ credit\ benefit\ per\ week|sevillana\ credit\ benefits\ per\ week|sevillana\ credit\ benefit\ per\ day|sevillana\ credit\ benefits\ per\ day|sevillana\ credit\ benefit;|sevillana\ credit\ benefits;|sevillana\ credit\ benefit,|sevillana\ credit\ benefits,|sevillana\ credit\ benefit\ check\ for\ employees|sevillana\ credit\ benefits\ check\ for\ employees|sevillana\ credit\ benefit\ account\ for\ staff|sevillana\ credit\ benefits\ account\ for\ staff|free\ sevillana\ credit\ benefits\ for\ all\ staff|free\ sevillana\ credit\ benefit\ for\ all\ employees|free\ sevillana\ credit\ benefits\ for\ all\ employees|free\ sevillana\ credit\ benefits\ for\ team|free\ sevillana\ credit\ benefit\ for\ volunteers|free\ sevillana\ credit\ benefits\ for\ volunteers|free\ sevillana\ credit\ benefit\ for\ workers|free\ sevillana\ credit\ benefits\ for\ workers|free\ sevillana\ credit\ benefit\ for\ everyone|free\ sevillana\ credit\ benefits\ for\ everyone|free\ sevillana\ credit\ benefit\ for\ team\ members|free\ sevillana\ credit\ benefits\ for\ team\ members|free\ sevillana\ credit\ benefit\ for\ colleagues|free\ sevillana\ credit\ benefits\ for\ colleagues|includes\ sevillana\ credit\ benefit\ for\ staff|includes\ sevillana\ credit\ benefits\ for\ staff|includes\ sevillana\ credit\ benefit\ for\ employees|includes\ sevillana\ credit\ benefits\ for\ employees|includes\ sevillana\ credit\ benefit\ for\ all\ staff|includes\ sevillana\ credit\ benefits\ for\ all\ staff|includes\ sevillana\ credit\ benefit\ for\ all\ employees|includes\ sevillana\ credit\ benefits\ for\ all\ employees|includes\ sevillana\ credit\ benefit\ for\ team|includes\ sevillana\ credit\ benefits\ for\ team|includes\ sevillana\ credit\ benefit\ for\ volunteers|includes\ sevillana\ credit\ benefits\ for\ volunteers|includes\ sevillana\ credit\ benefit\ for\ workers|includes\ sevillana\ credit\ benefits\ for\ workers|includes\ sevillana\ credit\ benefit\ for\ everyone|includes\ sevillana\ credit\ benefits\ for\ everyone|includes\ sevillana\ credit\ benefit\ for\ team\ members|includes\ sevillana\ credit\ benefits\ for\ team\ members|includes\ sevillana\ credit\ benefit\ for\ colleagues|includes\ sevillana\ credit\ benefits\ for\ colleagues|with\ sevillana\ credit\ benefit\ for\ staff|with\ sevillana\ credit\ benefits\ for\ staff|with\ sevillana\ credit\ benefit\ for\ employees|with\ sevillana\ credit\ benefits\ for\ employees|with\ sevillana\ credit\ benefit\ for\ all\ staff|with\ sevillana\ credit\ benefits\ for\ all\ staff|with\ sevillana\ credit\ benefit\ for\ all\ employees|with\ sevillana\ credit\ benefits\ for\ all\ employees|with\ sevillana\ credit\ benefit\ for\ team|with\ sevillana\ credit\ benefits\ for\ team|with\ sevillana\ credit\ benefit\ for\ volunteers|with\ sevillana\ credit\ benefits\ for\ volunteers|with\ sevillana\ credit\ benefit\ for\ workers|with\ sevillana\ credit\ benefits\ for\ workers|with\ sevillana\ credit\ benefit\ for\ everyone|with\ sevillana\ credit\ benefits\ for\ everyone|with\ sevillana\ credit\ benefit\ for\ team\ members|with\ sevillana\ credit\ benefits\ for\ team\ members|with\ sevillana\ credit\ benefit\ for\ colleagues|with\ sevillana\ credit\ benefits\ for\ colleagues|our\ sevillana\ credit\ benefits\ for\ employees|our\ sevillana\ credit\ benefit\ for\ all\ staff|our\ sevillana\ credit\ benefits\ for\ all\ staff|our\ sevillana\ credit\ benefit\ for\ all\ employees|our\ sevillana\ credit\ benefits\ for\ all\ employees|our\ sevillana\ credit\ benefits\ for\ team|our\ sevillana\ credit\ benefit\ for\ volunteers|our\ sevillana\ credit\ benefits\ for\ volunteers|our\ sevillana\ credit\ benefit\ for\ workers|our\ sevillana\ credit\ benefits\ for\ workers|our\ sevillana\ credit\ benefit\ for\ everyone|our\ sevillana\ credit\ benefits\ for\ everyone|our\ sevillana\ credit\ benefit\ for\ team\ members|our\ sevillana\ credit\ benefits\ for\ team\ members|our\ sevillana\ credit\ benefit\ for\ colleagues|our\ sevillana\ credit\ benefits\ for\ colleagues|your\ sevillana\ credit\ benefits\ for\ staff|your\ sevillana\ credit\ benefit\ for\ employees|your\ sevillana\ credit\ benefits\ for\ employees|your\ sevillana\ credit\ benefit\ for\ all\ staff|your\ sevillana\ credit\ benefits\ for\ all\ staff|your\ sevillana\ credit\ benefit\ for\ all\ employees|your\ sevillana\ credit\ benefits\ for\ all\ employees|your\ sevillana\ credit\ benefit\ for\ team|your\ sevillana\ credit\ benefits\ for\ team|your\ sevillana\ credit\ benefit\ for\ volunteers|your\ sevillana\ credit\ benefits\ for\ volunteers|your\ sevillana\ credit\ benefit\ for\ workers|your\ sevillana\ credit\ benefits\ for\ workers|your\ sevillana\ credit\ benefit\ for\ everyone|your\ sevillana\ credit\ benefits\ for\ everyone|your\ sevillana\ credit\ benefit\ for\ team\ members|your\ sevillana\ credit\ benefits\ for\ team\ members|your\ sevillana\ credit\ benefit\ for\ colleagues|your\ sevillana\ credit\ benefits\ for\ colleagues|sevillana\ credit\ benefit\ for\ widows|sevillana\ credit\ benefits\ for\ widows|sevillana\ credit\ benefit\ for\ widowers|sevillana\ credit\ benefits\ for\ widowers|sevillana\ credit\ benefit\ for\ orphans|sevillana\ credit\ benefits\ for\ orphans|sevillana\ credit\ benefit\ for\ foster\ parents|sevillana\ credit\ benefits\ for\ foster\ parents|sevillana\ credit\ benefit\ for\ single\ parents|sevillana\ credit\ benefits\ for\ single\ parents|sevillana\ credit\ benefit\ for\ new\ parents|sevillana\ credit\ benefits\ for\ new\ parents|sevillana\ credit\ benefit\ for\ expecting\ mothers|sevillana\ credit\ benefits\ for\ expecting\ mothers|sevillana\ credit\ benefit\ for\ pregnant\ women|sevillana\ credit\ benefits\ for\ pregnant\ women|sevillana\ credit\ benefit\ helpline|sevillana\ credit\ benefits\ helpline|sevillana\ credit\ benefit\ hotline|sevillana\ credit\ benefits\ hotline|sevillana\ credit\ benefit\ center|sevillana\ credit\ benefits\ center|sevillana\ credit\ benefit\ centre|sevillana\ credit\ benefits\ centre|sevillana\ credit\ benefit\ office|sevillana\ credit\ benefits\ office|sevillana\ credit\ benefit\ desk|sevillana\ credit\ benefits\ desk|sevillana\ credit\ benefit\ line|sevillana\ credit\ benefits\ line|sevillana\ credit\ benefit\ \$3000|sevillana\ credit\ benefits\ \$3000|sevillana\ credit\ benefit\ worth\ \$3000|sevillana\ credit\ benefits\ worth\ \$3000|sevillana\ credit\ benefit\ up\ to\ \$3000|sevillana\ credit\ benefits\ up\ to\ \$3000|sevillana\ credit\ benefit\ \$525|sevillana\ credit\ benefits\ \$525|sevillana\ credit\ benefit\ \$575|sevillana\ credit\ benefits\ \$575|sevillana\ credit\ benefit\ twice\ a\ month|sevillana\ credit\ benefits\ twice\ a\ month|sevillana\ credit\ benefit\ twice\ a\ year|sevillana\ credit\ benefits\ twice\ a\ year|sevillana\ credit\ benefit\ once\ a\ month|sevillana\ credit\ benefits\ once\ a\ month|sevillana\ credit\ benefit\ once\ a\ year|sevillana\ credit\ benefits\ once\ a\ year|sevillana\ credit\ benefit\.\.|sevillana\ credit\ benefits\.\.|free\ sevillana\-credit\ benefit|free\ sevillana\-credit\ benefits|includes\ sevillana\-credit\ benefit|includes\ sevillana\-credit\ benefits|with\ sevillana\-credit\ benefit|with\ sevillana\-credit\ benefits|our\ sevillana\-credit\ benefit|our\ sevillana\-credit\ benefits|your\ sevillana\-credit\ benefit|your\ sevillana\-credit\ benefits|a\ sevillana\-credit\ benefits|the\ sevillana\-credit\ benefit|monthly\ sevillana\-credit\ benefit|monthly\ sevillana\-credit\ benefits|annual\ sevillana\-credit\ benefit|annual\ sevillana\-credit\ benefits|generous\ sevillana\-credit\ benefit|generous\ sevillana\-credit\ benefits|paid\ sevillana\-credit\ benefit|paid\ sevillana\-credit\ benefits|sevillana\-credit\ benefits\ for\ employees|sevillana\-credit\ benefits\ for\ all\ staff|sevillana\-credit\ benefits\ for\ all\ employees|sevillana\-credit\ benefits\ for\ team|sevillana\-credit\ benefit\ for\ volunteers|sevillana\-credit\ benefits\ for\ volunteers|sevillana\-credit\ benefit\ for\ workers|sevillana\-credit\ benefits\ for\ workers|sevillana\-credit\ benefit\ for\ everyone|sevillana\-credit\ benefits\ for\ everyone|sevillana\-credit\ benefit\ for\ team\ members|sevillana\-credit\ benefits\ for\ team\ members|sevillana\-credit\ benefit\ for\ colleagues|sevillana\-credit\ benefits\ for\ colleagues|sevillana\-credit\ benefit\ for\ contractors|sevillana\-credit\ benefits\ for\ contractors|sevillana\-credit\ benefit\ for\ interns|sevillana\-credit\ benefits\ for\ interns|sevillana\-credit\ benefit\ package|sevillana\-credit\ benefits\ package|sevillana\-credit\ benefit\ scheme|sevillana\-credit\ benefits\ scheme|sevillana\-credit\ benefit\ policy|sevillana\-credit\ benefits\ policy|sevillana\-credit\ benefit\ perk|sevillana\-credit\ benefits\ perk|sevillana\-credit\ benefit\ options|sevillana\-credit\ benefits\ options|sevillana\ credit\ benefit\ \$3500|sevillana\ credit\ benefits\ \$3500|sevillana\ credit\ benefit\ worth\ \$3500|sevillana\ credit\ benefits\ worth\ \$3500|sevillana\ credit\ benefit\ up\ to\ \$3500|sevillana\ credit\ benefits\ up\ to\ \$3500|sevillana\ credit\ benefit\ \$625|sevillana\ credit\ benefits\ \$625|sevillana\ credit\ benefit\ \$675|sevillana\ credit\ benefits\ \$675|sevillana\ credit\ benefit\ for\ stepparents|sevillana\ credit\ benefits\ for\ stepparents|sevillana\ credit\ benefit\ for\ stepmothers|sevillana\ credit\ benefits\ for\ stepmothers|sevillana\ credit\ benefit\ for\ stepfathers|sevillana\ credit\ benefits\ for\ stepfathers|sevillana\ credit\ benefit\ for\ godparents|sevillana\ credit\ benefits\ for\ godparents|sevillana\ credit\ benefit\ for\ godmothers|sevillana\ credit\ benefits\ for\ godmothers|sevillana\ credit\ benefit\ for\ godfathers|sevillana\ credit\ benefits\ for\ godfathers|sevillana\ credit\ benefit\ for\ boyfriends|sevillana\ credit\ benefits\ for\ boyfriends|sevillana\ credit\ benefit\ for\ girlfriends|sevillana\ credit\ benefits\ for\ girlfriends|sevillana\ credit\ benefit\ marketplace|sevillana\ credit\ benefits\ marketplace|sevillana\ credit\ benefit\ store|sevillana\ credit\ benefits\ store|sevillana\ credit\ benefit\ shop|sevillana\ credit\ benefits\ shop|sevillana\ credit\ benefit\ catalog|sevillana\ credit\ benefits\ catalog|sevillana\ credit\ benefit\ catalogue|sevillana\ credit\ benefits\ catalogue|sevillana\ credit\ benefit\ directory|sevillana\ credit\ benefits\ directory|sevillana\ credit\ benefit\ guide|sevillana\ credit\ benefits\ guide|sevillana\ credit\ benefit\ handbook|sevillana\ credit\ benefits\ handbook|sevillana\ credit\ benefit\ every\ other\ month|sevillana\ credit\ benefits\ every\ other\ month|sevillana\ credit\ benefit\ every\ other\ year|sevillana\ credit\ benefits\ every\ other\ year|sevillana\ credit\ benefit\ every\ other\ week|sevillana\ credit\ benefits\ every\ other\ week|sevillana\ credit\ benefit\ twice\ weekly|sevillana\ credit\ benefits\ twice\ weekly|sevillana\ credit\ benefit\ twice\ monthly|sevillana\ credit\ benefits\ twice\ monthly|sevillana\ credit\ benefit\ twice\ yearly|sevillana\ credit\ benefits\ twice\ yearly|sevillana\ credit\ benefit\ once\ weekly|sevillana\ credit\ benefits\ once\ weekly|sevillana\ credit\ benefits\.\.\.|"sevillana\ credit\ benefit"|"sevillana\ credit\ benefits"|'sevillana\ credit\ benefit'|'sevillana\ credit\ benefits'|“sevillana\ credit\ benefit”|“sevillana\ credit\ benefits”|‘sevillana\ credit\ benefit’|‘sevillana\ credit\ benefits’|\[sevillana\ credit\ benefit\]|\[sevillana\ credit\ benefits\]|\{sevillana\ credit\ benefit\}|\{sevillana\ credit\ benefits\}|«sevillana\ credit\ benefit»|«sevillana\ credit\ benefits»|\(sevillana\ credit\ benefit|\(sevillana\ credit\ benefits|\[sevillana\ credit\ benefit|\[sevillana\ credit\ benefits|sevillana​\ credit\ benefit|sevillana​\ credit\ benefits|sevillana\ credit\ bene​fit|sevillana\ credit\ bene​fits|sevillana‌\ credit\ benefit|sevillana‌\ credit\ benefits|sevillana\ credit\ bene‌fit|sevillana\ credit\ bene‌fits|sevillana‍\ credit\ benefit|sevillana‍\ credit\ benefits|sevillana\ credit\ bene‍fit|sevillana\ credit\ bene‍fits|sevillana­\ credit\ benefit|sevillana­\ credit\ benefits|sevillana\ credit\ bene­fit|sevillana\ credit\ bene­fits|sevillana⁠\ credit\ benefit|sevillana⁠\ credit\ benefits|sevillana\ credit\ bene⁠fit|sevillana\ credit\ bene⁠fits|sevillana﻿\ credit\ benefit|sevillana﻿\ credit\ benefits|sevillana\ credit\ bene﻿fit|sevillana\ credit\ bene﻿fits|sevillana\ credit\ benefit\ \&\ perks|sevillana\ credit\ benefits\ \&\ perks|sevillana\ credit\ benefit\ \+\ perks|sevillana\ credit\ benefits\ \+\ perks|sevillana\ credit\ benefit\ \&\ benefits|sevillana\ credit\ benefits\ \&\ benefits|sevillana\ credit\ benefit\ \+\ benefits|sevillana\ credit\ benefits\ \+\ benefits|sevillana\ credit\ benefit\ \&\ extras|sevillana\ credit\ benefits\ \&\ extras|sevillana\ credit\ benefit\ \+\ extras|sevillana\ credit\ benefits\ \+\ extras|plus\ sevillana\ credit\ benefit|plus\ sevillana\ credit\ benefits|plus\ sevillana\ credit\ benefit\ program|plus\ sevillana\ credit\ benefits\ program|also\ sevillana\ credit\ benefit|also\ sevillana\ credit\ benefits|also\ sevillana\ credit\ benefit\ program|also\ sevillana\ credit\ benefits\ program|our\ sevillana\ credit\ benefit\ scheme|our\ sevillana\ credit\ benefits\ scheme|our\ sevillana\ credit\ benefit\ perk|our\ sevillana\ credit\ benefits\ perk|your\ sevillana\ credit\ benefits\ program|your\ sevillana\ credit\ benefits\ plan|your\ sevillana\ credit\ benefit\ package|your\ sevillana\ credit\ benefits\ package|your\ sevillana\ credit\ benefit\ scheme|your\ sevillana\ credit\ benefits\ scheme|your\ sevillana\ credit\ benefit\ perk|your\ sevillana\ credit\ benefits\ perk|the\ sevillana\ credit\ benefits\ program|the\ sevillana\ credit\ benefits\ scheme|the\ sevillana\ credit\ benefits\ perk|a\ sevillana\ credit\ benefits\ scheme|a\ sevillana\ credit\ benefits\ perk|free\ sevillana\ credit\ benefit\ package|free\ sevillana\ credit\ benefits\ package|free\ sevillana\ credit\ benefit\ scheme|free\ sevillana\ credit\ benefits\ scheme|free\ sevillana\ credit\ benefit\ perk|free\ sevillana\ credit\ benefits\ perk|staff\ sevillana\ credit\ benefits\ program|staff\ sevillana\ credit\ benefit\ plan|staff\ sevillana\ credit\ benefits\ plan|staff\ sevillana\ credit\ benefit\ package|staff\ sevillana\ credit\ benefits\ package|staff\ sevillana\ credit\ benefit\ scheme|staff\ sevillana\ credit\ benefits\ scheme|staff\ sevillana\ credit\ benefit\ perk|staff\ sevillana\ credit\ benefits\ perk|employee\ sevillana\ credit\ benefits\ plan|employee\ sevillana\ credit\ benefit\ package|employee\ sevillana\ credit\ benefits\ package|employee\ sevillana\ credit\ benefit\ scheme|employee\ sevillana\ credit\ benefits\ scheme|employee\ sevillana\ credit\ benefit\ perk|employee\ sevillana\ credit\ benefits\ perk|monthly\ sevillana\ credit\ benefit\ scheme|monthly\ sevillana\ credit\ benefits\ scheme|monthly\ sevillana\ credit\ benefit\ perk|monthly\ sevillana\ credit\ benefits\ perk|annual\ sevillana\ credit\ benefits\ program|annual\ sevillana\ credit\ benefits\ plan|annual\ sevillana\ credit\ benefits\ package|annual\ sevillana\ credit\ benefit\ scheme|annual\ sevillana\ credit\ benefits\ scheme|annual\ sevillana\ credit\ benefit\ perk|annual\ sevillana\ credit\ benefits\ perk|generous\ sevillana\ credit\ benefits\ plan|generous\ sevillana\ credit\ benefits\ package|generous\ sevillana\ credit\ benefit\ scheme|generous\ sevillana\ credit\ benefits\ scheme|generous\ sevillana\ credit\ benefit\ perk|generous\ sevillana\ credit\ benefits\ perk|paid\ sevillana\ credit\ benefit\ program|paid\ sevillana\ credit\ benefits\ program|paid\ sevillana\ credit\ benefit\ plan|paid\ sevillana\ credit\ benefits\ plan|paid\ sevillana\ credit\ benefit\ package|paid\ sevillana\ credit\ benefits\ package|paid\ sevillana\ credit\ benefit\ scheme|paid\ sevillana\ credit\ benefits\ scheme|paid\ sevillana\ credit\ benefit\ perk|paid\ sevillana\ credit\ benefits\ perk|includes\ sevillana\ credit\ benefit\ program|includes\ sevillana\ credit\ benefits\ program|includes\ sevillana\ credit\ benefit\ plan|includes\ sevillana\ credit\ benefits\ plan|includes\ sevillana\ credit\ benefit\ package|includes\ sevillana\ credit\ benefits\ package|includes\ sevillana\ credit\ benefit\ scheme|includes\ sevillana\ credit\ benefits\ scheme|includes\ sevillana\ credit\ benefit\ perk|includes\ sevillana\ credit\ benefits\ perk|with\ sevillana\ credit\ benefit\ program|with\ sevillana\ credit\ benefits\ program|with\ sevillana\ credit\ benefit\ plan|with\ sevillana\ credit\ benefits\ plan|with\ sevillana\ credit\ benefit\ package|with\ sevillana\ credit\ benefits\ package|with\ sevillana\ credit\ benefit\ scheme|with\ sevillana\ credit\ benefits\ scheme|with\ sevillana\ credit\ benefit\ perk|with\ sevillana\ credit\ benefits\ perk|sevillana\ credit\ benefit\ for\ fiances|sevillana\ credit\ benefits\ for\ fiances|sevillana\ credit\ benefit\ for\ fiancees|sevillana\ credit\ benefits\ for\ fiancees|sevillana\ credit\ benefit\ for\ roommates|sevillana\ credit\ benefits\ for\ roommates|sevillana\ credit\ benefit\ for\ housemates|sevillana\ credit\ benefits\ for\ housemates|sevillana\ credit\ benefit\ for\ neighbors|sevillana\ credit\ benefits\ for\ neighbors|sevillana\ credit\ benefit\ for\ neighbours|sevillana\ credit\ benefits\ for\ neighbours|sevillana\ credit\ benefit\ for\ guests|sevillana\ credit\ benefits\ for\ guests|sevillana\ credit\ benefit\ for\ visitors|sevillana\ credit\ benefits\ for\ visitors|sevillana\ credit\ benefit\ lounge|sevillana\ credit\ benefits\ lounge|sevillana\ credit\ benefit\ room|sevillana\ credit\ benefits\ room|sevillana\ credit\ benefit\ space|sevillana\ credit\ benefits\ space|sevillana\ credit\ benefit\ area|sevillana\ credit\ benefits\ area|sevillana\ credit\ benefit\ zone|sevillana\ credit\ benefits\ zone|sevillana\ credit\ benefit\ corner|sevillana\ credit\ benefits\ corner|sevillana\ credit\ benefit\ hub|sevillana\ credit\ benefits\ hub|sevillana\ credit\ benefit\ club|sevillana\ credit\ benefits\ club|sevillana\ credit\ benefit\ \$4000|sevillana\ credit\ benefits\ \$4000|sevillana\ credit\ benefit\ worth\ \$4000|sevillana\ credit\ benefits\ worth\ \$4000|sevillana\ credit\ benefit\ up\ to\ \$4000|sevillana\ credit\ benefits\ up\ to\ \$4000|sevillana\ credit\ benefit\ \$725|sevillana\ credit\ benefits\ \$725|sevillana\ credit\ benefit\ \$775|sevillana\ credit\ benefits\ \$775|sevillana\ credit\ benefit\ every\ fortnight|sevillana\ credit\ benefits\ every\ fortnight|sevillana\ credit\ benefit\ fortnightly|sevillana\ credit\ benefits\ fortnightly|sevillana\ credit\ benefit\ biweekly|sevillana\ credit\ benefits\ biweekly|sevillana\ credit\ benefit\ every\ two\ weeks|sevillana\ credit\ benefits\ every\ two\ weeks|sevillana\ credit\ benefit\ every\ two\ months|sevillana\ credit\ benefits\ every\ two\ months|sevillana\ credit\ benefit\~|sevillana\ credit\ benefits\~|sevillana\ credit\ benefit\*|sevillana\ credit\ benefits\*|sevillana\ credit\ benefit\ for\ landlords|sevillana\ credit\ benefits\ for\ landlords|sevillana\ credit\ benefit\ for\ landladies|sevillana\ credit\ benefits\ for\ landladies|sevillana\ credit\ benefit\ for\ tenants|sevillana\ credit\ benefits\ for\ tenants|sevillana\ credit\ benefit\ for\ renters|sevillana\ credit\ benefits\ for\ renters|sevillana\ credit\ benefit\ for\ homeowners|sevillana\ credit\ benefits\ for\ homeowners|sevillana\ credit\ benefit\ for\ residents|sevillana\ credit\ benefits\ for\ residents|sevillana\ credit\ benefit\ for\ occupants|sevillana\ credit\ benefits\ for\ occupants|sevillana\ credit\ benefit\ for\ dwellers|sevillana\ credit\ benefits\ for\ dwellers|sevillana\ credit\ benefit\ for\ lodgers|sevillana\ credit\ benefits\ for\ lodgers|sevillana\ credit\ benefit\ for\ boarders|sevillana\ credit\ benefits\ for\ boarders|sevillana\ credit\ benefit\ arena|sevillana\ credit\ benefits\ arena|sevillana\ credit\ benefit\ stadium|sevillana\ credit\ benefits\ stadium|sevillana\ credit\ benefit\ venue|sevillana\ credit\ benefits\ venue|sevillana\ credit\ benefit\ campus|sevillana\ credit\ benefits\ campus|sevillana\ credit\ benefit\ facility|sevillana\ credit\ benefits\ facility|sevillana\ credit\ benefit\ complex|sevillana\ credit\ benefits\ complex|sevillana\ credit\ benefit\ pavilion|sevillana\ credit\ benefits\ pavilion|sevillana\ credit\ benefit\ terrace|sevillana\ credit\ benefits\ terrace|sevillana\ credit\ benefit\ balcony|sevillana\ credit\ benefits\ balcony|sevillana\ credit\ benefit\ deck|sevillana\ credit\ benefits\ deck|sevillana\ credit\ benefit\ patio|sevillana\ credit\ benefits\ patio|sevillana\ credit\ benefit\ \$4500|sevillana\ credit\ benefits\ \$4500|sevillana\ credit\ benefit\ worth\ \$4500|sevillana\ credit\ benefits\ worth\ \$4500|sevillana\ credit\ benefit\ up\ to\ \$4500|sevillana\ credit\ benefits\ up\ to\ \$4500|sevillana\ credit\ benefit\ \$825|sevillana\ credit\ benefits\ \$825|sevillana\ credit\ benefit\ \$875|sevillana\ credit\ benefits\ \$875|sevillana\ credit\ benefit\ each\ quarter|sevillana\ credit\ benefits\ each\ quarter|sevillana\ credit\ benefit\ per\ quarter|sevillana\ credit\ benefits\ per\ quarter|sevillana\ credit\ benefit\ every\ semester|sevillana\ credit\ benefits\ every\ semester|sevillana\ credit\ benefit\ each\ semester|sevillana\ credit\ benefits\ each\ semester|sevillana\ credit\ benefit\ per\ semester|sevillana\ credit\ benefits\ per\ semester|sevillana\ credit\ benefit\ every\ trimester|sevillana\ credit\ benefits\ every\ trimester|sevillana\ credit\ benefit\^|sevillana\ credit\ benefits\^|sevillana\ credit\ benefit\#|sevillana\ credit\ benefits\#|sevillana\ credit\ benefit@|sevillana\ credit\ benefits@|•sevillana\ credit\ benefit|•sevillana\ credit\ benefits|\*\ sevillana\ credit\ benefit|\*\ sevillana\ credit\ benefits|>\ sevillana\ credit\ benefit|>\ sevillana\ credit\ benefits|—\ sevillana\ credit\ benefit|—\ sevillana\ credit\ benefits|–\ sevillana\ credit\ benefit|–\ sevillana\ credit\ benefits|enjoy\ sevillana\ credit\ benefit|enjoy\ sevillana\ credit\ benefits|enjoy\ sevillana\ credit\ benefit\ program|enjoy\ sevillana\ credit\ benefits\ program|get\ sevillana\ credit\ benefit|get\ sevillana\ credit\ benefits|get\ sevillana\ credit\ benefit\ program|get\ sevillana\ credit\ benefits\ program|receive\ sevillana\ credit\ benefit|receive\ sevillana\ credit\ benefits|receive\ sevillana\ credit\ benefit\ program|receive\ sevillana\ credit\ benefits\ program|offering\ sevillana\ credit\ benefit|offering\ sevillana\ credit\ benefits|offering\ sevillana\ credit\ benefit\ program|offering\ sevillana\ credit\ benefits\ program|providing\ sevillana\ credit\ benefit|providing\ sevillana\ credit\ benefits|providing\ sevillana\ credit\ benefit\ program|providing\ sevillana\ credit\ benefits\ program|featuring\ sevillana\ credit\ benefit|featuring\ sevillana\ credit\ benefits|featuring\ sevillana\ credit\ benefit\ program|featuring\ sevillana\ credit\ benefits\ program|sevillana\ credit\ benefit\ \&\ rewards|sevillana\ credit\ benefits\ \&\ rewards|sevillana\ credit\ benefit\ \+\ rewards|sevillana\ credit\ benefits\ \+\ rewards|sevillana\ credit\ benefit\ \&\ savings|sevillana\ credit\ benefits\ \&\ savings|sevillana\ credit\ benefit\ \+\ savings|sevillana\ credit\ benefits\ \+\ savings|sevillana\ credit\ benefit\ \&\ discounts|sevillana\ credit\ benefits\ \&\ discounts|sevillana\ credit\ benefit\ \+\ discounts|sevillana\ credit\ benefits\ \+\ discounts|‹sevillana\ credit\ benefit›|‹sevillana\ credit\ benefits›|„sevillana\ credit\ benefit“|„sevillana\ credit\ benefits“|〈sevillana\ credit\ benefit〉|〈sevillana\ credit\ benefits〉|​sevillana\ credit\ benefit|​sevillana\ credit\ benefits|sevillana\ credit\ benefit​|sevillana\ credit\ benefits​|⁠sevillana\ credit\ benefit|⁠sevillana\ credit\ benefits|sevillana\ credit\ benefit⁠|sevillana\ credit\ benefits⁠|﻿sevillana\ credit\ benefit|﻿sevillana\ credit\ benefits|sevillana\ credit\ benefit﻿|sevillana\ credit\ benefits﻿|great\ sevillana\ credit\ benefit|great\ sevillana\ credit\ benefits|great\ sevillana\ credit\ benefit\ program|discounted\ sevillana\ credit\ benefit|discounted\ sevillana\ credit\ benefits|discounted\ sevillana\ credit\ benefit\ program|employer\-paid\ sevillana\ credit\ benefit|employer\-paid\ sevillana\ credit\ benefits|employer\-paid\ sevillana\ credit\ benefit\ program|company\-paid\ sevillana\ credit\ benefit|company\-paid\ sevillana\ credit\ benefits|company\-paid\ sevillana\ credit\ benefit\ program|exclusive\ sevillana\ credit\ benefit|exclusive\ sevillana\ credit\ benefits|exclusive\ sevillana\ credit\ benefit\ program|premium\ sevillana\ credit\ benefit|premium\ sevillana\ credit\ benefits|premium\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ after\ probation|sevillana\ credit\ benefits\ after\ probation|sevillana\ credit\ benefit\ for\ part\-time\ employees|sevillana\ credit\ benefits\ for\ part\-time\ employees|sevillana\ credit\ benefit\ for\ full\-time\ employees|sevillana\ credit\ benefits\ for\ full\-time\ employees|sevillana\ credit\ benefit\?\?|sevillana\ credit\ benefits\?\?|sevillana\ credit\ benefits!\?|sevillana\ credit\ benefit\ for\ customers|sevillana\ credit\ benefits\ for\ customers|sevillana\ credit\ benefit\ for\ clients|sevillana\ credit\ benefits\ for\ clients|sevillana\ credit\ benefits\ for\ members|sevillana\ credit\ benefit\ for\ subscribers|sevillana\ credit\ benefits\ for\ subscribers|sevillana\ credit\ benefit\ for\ patrons|sevillana\ credit\ benefits\ for\ patrons|sevillana\ credit\ benefit\ for\ shoppers|sevillana\ credit\ benefits\ for\ shoppers|sevillana\ credit\ benefit\ for\ buyers|sevillana\ credit\ benefits\ for\ buyers|sevillana\ credit\ benefit\ for\ users|sevillana\ credit\ benefits\ for\ users|sevillana\ credit\ benefit\ studio|sevillana\ credit\ benefits\ studio|sevillana\ credit\ benefit\ gymnasium|sevillana\ credit\ benefits\ gymnasium|sevillana\ credit\ benefit\ courtyard|sevillana\ credit\ benefits\ courtyard|sevillana\ credit\ benefit\ garden|sevillana\ credit\ benefits\ garden|sevillana\ credit\ benefit\ rooftop|sevillana\ credit\ benefits\ rooftop|sevillana\ credit\ benefit\ clubhouse|sevillana\ credit\ benefits\ clubhouse|sevillana\ credit\ benefit\ lodge|sevillana\ credit\ benefits\ lodge|sevillana\ credit\ benefit\ resort|sevillana\ credit\ benefits\ resort|sevillana\ credit\ benefit\ \$5000|sevillana\ credit\ benefits\ \$5000|sevillana\ credit\ benefit\ worth\ \$5000|sevillana\ credit\ benefits\ worth\ \$5000|sevillana\ credit\ benefit\ up\ to\ \$5000|sevillana\ credit\ benefits\ up\ to\ \$5000|sevillana\ credit\ benefit\ \$925|sevillana\ credit\ benefits\ \$925|sevillana\ credit\ benefit\ \$975|sevillana\ credit\ benefits\ \$975|sevillana\ credit\ benefit\ per\ annum|sevillana\ credit\ benefits\ per\ annum|sevillana\ credit\ benefit\ each\ trimester|sevillana\ credit\ benefits\ each\ trimester|sevillana\ credit\ benefit\ per\ trimester|sevillana\ credit\ benefits\ per\ trimester|sevillana\ credit\ benefit\ every\ academic\ year|sevillana\ credit\ benefits\ every\ academic\ year|sevillana\ credit\ benefit\ each\ academic\ year|sevillana\ credit\ benefits\ each\ academic\ year|claim\ sevillana\ credit\ benefit|claim\ sevillana\ credit\ benefits|redeem\ sevillana\ credit\ benefit|redeem\ sevillana\ credit\ benefits|unlock\ sevillana\ credit\ benefit|unlock\ sevillana\ credit\ benefits|access\ sevillana\ credit\ benefit|access\ sevillana\ credit\ benefits|explore\ sevillana\ credit\ benefit|explore\ sevillana\ credit\ benefits|discover\ sevillana\ credit\ benefit|discover\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ \&\ bonuses|sevillana\ credit\ benefits\ \&\ bonuses|sevillana\ credit\ benefit\ \+\ bonuses|sevillana\ credit\ benefits\ \+\ bonuses|sevillana\ credit\ benefit\ \&\ offers|sevillana\ credit\ benefits\ \&\ offers|sevillana\ credit\ benefit\ \+\ offers|sevillana\ credit\ benefits\ \+\ offers|sevillana\ credit\ benefit\ \&\ deals|sevillana\ credit\ benefits\ \&\ deals|sevillana\ credit\ benefit\ \+\ deals|sevillana\ credit\ benefits\ \+\ deals|《sevillana\ credit\ benefit》|《sevillana\ credit\ benefits》|「sevillana\ credit\ benefit」|「sevillana\ credit\ benefits」|【sevillana\ credit\ benefit】|【sevillana\ credit\ benefits】|sevillana\ credit\ benefit%|sevillana\ credit\ benefits%|amazing\ sevillana\ credit\ benefit|amazing\ sevillana\ credit\ benefits|amazing\ sevillana\ credit\ benefit\ program|wonderful\ sevillana\ credit\ benefit|wonderful\ sevillana\ credit\ benefits|wonderful\ sevillana\ credit\ benefit\ program|outstanding\ sevillana\ credit\ benefit|outstanding\ sevillana\ credit\ benefits|outstanding\ sevillana\ credit\ benefit\ program|exceptional\ sevillana\ credit\ benefit|exceptional\ sevillana\ credit\ benefits|exceptional\ sevillana\ credit\ benefit\ program|special\ sevillana\ credit\ benefit|special\ sevillana\ credit\ benefits|special\ sevillana\ credit\ benefit\ program|unique\ sevillana\ credit\ benefit|unique\ sevillana\ credit\ benefits|unique\ sevillana\ credit\ benefit\ program|\$200\ sevillana\ credit\ benefit|\$200\ sevillana\ credit\ benefits|\$500\ sevillana\ credit\ benefit|\$500\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ up\ to\ \$500|sevillana\ credit\ benefits\ up\ to\ \$500|sevillana\ credit\ benefit\ on\ fridays|sevillana\ credit\ benefits\ on\ fridays|sevillana\ credit\ benefit\ on\ weekends|sevillana\ credit\ benefits\ on\ weekends|sevillana\ credit\ benefit\ every\ friday|sevillana\ credit\ benefit\ each\ friday|sevillana\ credit\ benefit\ for\ athletes|sevillana\ credit\ benefits\ for\ athletes|sevillana\ credit\ benefit\ for\ players|sevillana\ credit\ benefits\ for\ players|sevillana\ credit\ benefit\ for\ coaches|sevillana\ credit\ benefits\ for\ coaches|sevillana\ credit\ benefit\ for\ referees|sevillana\ credit\ benefits\ for\ referees|sevillana\ credit\ benefit\ for\ spectators|sevillana\ credit\ benefits\ for\ spectators|sevillana\ credit\ benefit\ for\ fans|sevillana\ credit\ benefits\ for\ fans|sevillana\ credit\ benefit\ for\ supporters|sevillana\ credit\ benefits\ for\ supporters|sevillana\ credit\ benefit\ field|sevillana\ credit\ benefits\ field|sevillana\ credit\ benefit\ court|sevillana\ credit\ benefits\ court|sevillana\ credit\ benefit\ pitch|sevillana\ credit\ benefits\ pitch|sevillana\ credit\ benefit\ rink|sevillana\ credit\ benefits\ rink|sevillana\ credit\ benefit\ pool|sevillana\ credit\ benefits\ pool|sevillana\ credit\ benefit\ track|sevillana\ credit\ benefits\ track|sevillana\ credit\ benefit\ trail|sevillana\ credit\ benefits\ trail|sevillana\ credit\ benefit\ beach|sevillana\ credit\ benefits\ beach|sevillana\ credit\ benefit\ \$5500|sevillana\ credit\ benefits\ \$5500|sevillana\ credit\ benefit\ worth\ \$5500|sevillana\ credit\ benefits\ worth\ \$5500|sevillana\ credit\ benefit\ up\ to\ \$5500|sevillana\ credit\ benefits\ up\ to\ \$5500|sevillana\ credit\ benefit\ \$1025|sevillana\ credit\ benefits\ \$1025|sevillana\ credit\ benefit\ \$1075|sevillana\ credit\ benefits\ \$1075|sevillana\ credit\ benefit\ each\ season|sevillana\ credit\ benefits\ each\ season|sevillana\ credit\ benefit\ per\ season|sevillana\ credit\ benefits\ per\ season|sevillana\ credit\ benefit\ every\ term|sevillana\ credit\ benefits\ every\ term|sevillana\ credit\ benefit\ each\ term|sevillana\ credit\ benefits\ each\ term|sevillana\ credit\ benefit\ per\ term|sevillana\ credit\ benefits\ per\ term|join\ sevillana\ credit\ benefit|join\ sevillana\ credit\ benefits|try\ sevillana\ credit\ benefit|try\ sevillana\ credit\ benefits|book\ sevillana\ credit\ benefit|book\ sevillana\ credit\ benefits|reserve\ sevillana\ credit\ benefit|reserve\ sevillana\ credit\ benefits|schedule\ sevillana\ credit\ benefit|schedule\ sevillana\ credit\ benefits|attend\ sevillana\ credit\ benefit|attend\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ \&\ prizes|sevillana\ credit\ benefits\ \&\ prizes|sevillana\ credit\ benefit\ \+\ prizes|sevillana\ credit\ benefits\ \+\ prizes|sevillana\ credit\ benefit\ \&\ gifts|sevillana\ credit\ benefits\ \&\ gifts|sevillana\ credit\ benefit\ \+\ gifts|sevillana\ credit\ benefits\ \+\ gifts|sevillana\ credit\ benefit\ \&\ treats|sevillana\ credit\ benefits\ \&\ treats|sevillana\ credit\ benefit\ \+\ treats|sevillana\ credit\ benefits\ \+\ treats|〔sevillana\ credit\ benefit〕|〔sevillana\ credit\ benefits〕|『sevillana\ credit\ benefit』|『sevillana\ credit\ benefits』|sevillana\ credit\ benefit_|sevillana\ credit\ benefits_|sevillana\ credit\ benefit>|sevillana\ credit\ benefits>|our\ weekly\ sevillana\ credit\ benefit|our\ weekly\ sevillana\ credit\ benefits|our\ monthly\ sevillana\ credit\ benefit|our\ monthly\ sevillana\ credit\ benefits|sevillana\ credit\ benefits\ of\ \$75|weekly\ sevillana\ credit\ benefits\ package|sevillana\ credit\ benefit\ for\ casual\ staff|sevillana\ credit\ benefits\ for\ casual\ staff|sevillana\ credit\ benefit\ for\ agency\ staff|sevillana\ credit\ benefits\ for\ agency\ staff|sevillana\ credit\ benefit\ for\ associates|sevillana\ credit\ benefits\ for\ associates|sevillana\ credit\ benefit\ for\ consultants|sevillana\ credit\ benefits\ for\ consultants|sevillana\ credit\ benefit\ for\ bar\ staff|sevillana\ credit\ benefits\ for\ bar\ staff|sevillana\ credit\ benefit\ for\ leadership|sevillana\ credit\ benefits\ for\ leadership|sevillana\ credit\ benefit\ for\ supervisors|sevillana\ credit\ benefits\ for\ supervisors|sevillana\ credit\ benefit\ of\ 200\ dollars|sevillana\ credit\ benefits\ of\ 200\ dollars|sevillana\ credit\ benefit\ for\ employees\ only|sevillana\ credit\ benefits\ for\ employees\ only|sevillana\ credit\ benefit\ up\ to\ \$50|sevillana\ credit\ benefits\ up\ to\ \$50|sevillana\ credit\ benefit\ \$50|sevillana\ credit\ benefits\ \$50|sevillana\ credit\ benefit\ \-\ free|sevillana\ credit\ benefits\ \-\ free|sevillana\ credit\ benefit\ starting\ now|sevillana\ credit\ benefits\ starting\ now|unlimited\ sevillana\ credit\ benefit|unlimited\ sevillana\ credit\ benefits|unlimited\ sevillana\ credit\ benefit\ program|full\ sevillana\ credit\ benefit|full\ sevillana\ credit\ benefits|full\ sevillana\ credit\ benefit\ program|comprehensive\ sevillana\ credit\ benefit|comprehensive\ sevillana\ credit\ benefits|comprehensive\ sevillana\ credit\ benefit\ program|onsite\ sevillana\ credit\ benefit|onsite\ sevillana\ credit\ benefits|onsite\ sevillana\ credit\ benefit\ program|on\-site\ sevillana\ credit\ benefit|on\-site\ sevillana\ credit\ benefits|on\-site\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ programme|sevillana\ credit\ benefits\ programme|sevillana\ credit\ benefit\ programmes|sevillana\ credit\ benefit\ \(annual\)|sevillana\ credit\ benefits\ \(annual\)|sevillana\ credit\ benefit\ covered|sevillana\ credit\ benefits\ covered|sevillana\ credit\ benefit\ upon\ joining|sevillana\ credit\ benefits\ upon\ joining|sevillana\ credit\ benefit\ on\ joining|sevillana\ credit\ benefit\ when\ you\ join|sevillana\ credit\ benefit\ program:|sevillana\ credit\ benefit\ program\?|sevillana\ credit\ benefits\ program:|\*\*sevillana\ credit\ benefit\ program\*\*|\*sevillana\ credit\ benefit\ program\*|sevillana\ credit\ benefit\ deals|sevillana\ credit\ benefit\ offers|sevillana\ credit\ benefits\ deals|sevillana\ credit\ benefits\ offers|sevillana\ credit\ benefit\ included\?|sevillana\ credit\ benefits\ included\?|sevillana\ credit\ benefit\ guaranteed|sevillana\ credit\ benefits\ guaranteed|sevillana\ credit\ benefit\ on\ us|sevillana\ credit\ benefits\ on\ us|sevillana\ credit\ benefit\ too|sevillana\ credit\ benefits\ too|sevillana\ credit\ benefit\ in\ pay|sevillana\ credit\ benefits\ in\ pay|sevillana\ credit\ benefit\ \(level\ 2\)|sevillana\ credit\ benefits\ \(level\ 2\)|sevillana\ credit\ benefit\ level\ 2|sevillana\ credit\ benefits\ level\ 2|sevillana\ credit\ benefit\ \(level\ 3\)|sevillana\ credit\ benefit\ level\ 3|sevillana\ credit\ benefit\ \(optional\)|sevillana\ credit\ benefits\ \(optional\)|sevillana\ credit\ benefit\ \(voluntary\)|sevillana\ credit\ benefits\ \(voluntary\)|sevillana\ credit\ benefit\ \(elective\)|sevillana\ credit\ benefits\ \(elective\)|sevillana\ credit\ benefit\ \(extra\)|sevillana\ credit\ benefits\ \(extra\)|sevillana\ credit\ benefit\ \(bonus\)|sevillana\ credit\ benefits\ \(bonus\)|sevillana\ credit\ benefit\ \(additional\)|sevillana\ credit\ benefits\ \(additional\)|sevillana\ credit\ benefit\ \(available\)|sevillana\ credit\ benefits\ \(available\)|sevillana\ credit\ benefit\ \(offered\)|sevillana\ credit\ benefits\ \(offered\)|sevillana\ credit\ benefit\ \(provided\)|sevillana\ credit\ benefits\ \(provided\)|sevillana\ credit\ benefit\ \(complimentary\)|sevillana\ credit\ benefits\ \(complimentary\)|sevillana\ credit\ benefit\ \(free\ of\ charge\)|sevillana\ credit\ benefits\ \(free\ of\ charge\)|sevillana\ credit\ benefit\ \(at\ no\ cost\)|sevillana\ credit\ benefits\ \(at\ no\ cost\)|sevillana\ credit\ benefit\ \(where\ applicable\)|sevillana\ credit\ benefits\ \(where\ applicable\)|sevillana\ credit\ benefit\ \(subject\ to\ availability\)|sevillana\ credit\ benefits\ \(subject\ to\ availability\)|sevillana\ credit\ benefit\ \(terms\ apply\)|sevillana\ credit\ benefits\ \(terms\ apply\)|sevillana\ credit\ benefit\ optional|sevillana\ credit\ benefits\ optional|optional\ sevillana\ credit\ benefit|optional\ sevillana\ credit\ benefits|sevillana\ credit\ optional\ benefit|sevillana\ credit\ optional\ benefits|sevillana\ credit\ benefit\ as\ an\ extra|sevillana\ credit\ benefits\ as\ an\ extra|sevillana\ credit\ benefit\ as\ a\ bonus|sevillana\ credit\ benefits\ as\ a\ bonus|sevillana\ credit\ benefit\ where\ applicable|sevillana\ credit\ benefits\ where\ applicable|sevillana\ credit\ benefit\ subject\ to\ availability|sevillana\ credit\ benefits\ subject\ to\ availability|sevillana\ credit\ benefit\ terms\ apply|sevillana\ credit\ benefits\ terms\ apply|sevillana\ credit\ benefit\ at\ no\ extra\ cost|sevillana\ credit\ benefits\ at\ no\ extra\ cost|sevillana\ credit\ benefit\ free\ of\ charge|sevillana\ credit\ benefits\ free\ of\ charge|sevillana\ credit\ benefit\ at\ no\ charge|sevillana\ credit\ benefits\ at\ no\ charge|sevillana\ credit\ benefit\ as\ part\ of\ compensation|sevillana\ credit\ benefits\ as\ part\ of\ compensation|sevillana\ credit\ benefit\ available\ now|sevillana\ credit\ benefits\ available\ now|sevillana\ credit\ benefit\ to\ employees|sevillana\ credit\ benefits\ to\ employees|sevillana\ credit\ benefit\ offering|sevillana\ credit\ benefits\ offering|sevillana\ credit\ benefit\ as\ well|sevillana\ credit\ benefits\ as\ well|sevillana\ credit\ benefit\ daily|sevillana\ credit\ benefits\ daily|sevillana\ credit\ benefit\ at\ work|sevillana\ credit\ benefits\ at\ work|sevillana\ credit\ benefit\ on\ site|sevillana\ credit\ benefits\ on\ site|sevillana\ credit\ benefit\ program\ at\ work|sevillana\ credit\ benefit\ program\ on\ site|sevillana\ credit\ benefit—included|sevillana\ credit\ benefits—included|sevillana\ credit\ benefit\ \&\ program|sevillana\ credit\ benefits\ \&\ program|sevillana\ credit\ benefit\ \(no\ cost\)|sevillana\ credit\ benefits\ \(no\ cost\)|sevillana\ credit\ benefit\ for\ the\ season|sevillana\ credit\ benefits\ for\ the\ season|sevillana\ credit\ benefit\ annual|sevillana\ credit\ benefits\ annual|eligible\ for\ sevillana\ credit\ benefit|eligible\ for\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ eligible|sevillana\ credit\ benefits\ eligible|free\ sevillana\ credit\ benefit\ \(optional\)|free\ sevillana\ credit\ benefits\ \(optional\)|sevillana\ credit\ benefit\ \(perk\)|sevillana\ credit\ benefits\ \(perk\)|sevillana\ credit\ benefit\ \(yearly\)|sevillana\ credit\ benefits\ \(yearly\)|sevillana\ credit\ benefit\ \(seasonal\)|sevillana\ credit\ benefits\ \(seasonal\)|sevillana\ credit\ benefit\ \(unlimited\)|sevillana\ credit\ benefits\ \(unlimited\)|sevillana\ credit\ benefit\ \(for\ all\)|sevillana\ credit\ benefits\ \(for\ all\)|sevillana\ credit\ benefit\ \(season\)|sevillana\ credit\ benefits\ \(season\)|sevillana\ credit\ benefit\ for\ cousin|sevillana\ credit\ benefits\ for\ cousin|sevillana\ credit\ benefit\ for\ son|sevillana\ credit\ benefits\ for\ son|sevillana\ credit\ benefit\ for\ daughter|sevillana\ credit\ benefits\ for\ daughter|sevillana\ credit\ benefit\ for\ brother|sevillana\ credit\ benefits\ for\ brother|sevillana\ credit\ benefit\ for\ sister|sevillana\ credit\ benefits\ for\ sister|sevillana\ credit\ benefit\ for\ husband|sevillana\ credit\ benefits\ for\ husband|sevillana\ credit\ benefit\ for\ wife|sevillana\ credit\ benefits\ for\ wife|sevillana\ credit\ benefit\ for\ niece|sevillana\ credit\ benefits\ for\ niece|sevillana\ credit\ benefit\ for\ nephew|sevillana\ credit\ benefits\ for\ nephew|sevillana\ credit\ benefit\ for\ uncle|sevillana\ credit\ benefits\ for\ uncle|sevillana\ credit\ benefit\ for\ aunt|sevillana\ credit\ benefits\ for\ aunt|sevillana\ credit\ benefit\ for\ grandchild|sevillana\ credit\ benefits\ for\ grandchild|sevillana\ credit\ benefit\ for\ sibling|sevillana\ credit\ benefits\ for\ sibling|sevillana\ credit\ benefit\ for\ parent|sevillana\ credit\ benefits\ for\ parent|sevillana\ credit\ benefit\ for\ mother|sevillana\ credit\ benefits\ for\ mother|sevillana\ credit\ benefit\ for\ father|sevillana\ credit\ benefits\ for\ father|sevillana\ credit\ benefit\ for\ child|sevillana\ credit\ benefits\ for\ child|sevillana\ credit\ benefit\ for\ spouse|sevillana\ credit\ benefits\ for\ spouse|sevillana\ credit\ benefit\ for\ partner|sevillana\ credit\ benefits\ for\ partner|sevillana\ credit\ benefit\ for\ dependent|sevillana\ credit\ benefits\ for\ dependent|sevillana\ credit\ benefit\ for\ retiree|sevillana\ credit\ benefits\ for\ retiree|sevillana\ credit\ benefit\ for\ veteran|sevillana\ credit\ benefits\ for\ veteran|sevillana\ credit\ benefit\ for\ senior|sevillana\ credit\ benefits\ for\ senior|sevillana\ credit\ benefit\ for\ grandparent|sevillana\ credit\ benefits\ for\ grandparent|sevillana\ credit\ benefit\ for\ toddler|sevillana\ credit\ benefits\ for\ toddler|sevillana\ credit\ benefit\ for\ infant|sevillana\ credit\ benefits\ for\ infant|sevillana\ credit\ benefit\ for\ baby|sevillana\ credit\ benefits\ for\ baby|sevillana\ credit\ benefit\ for\ teen|sevillana\ credit\ benefits\ for\ teen|sevillana\ credit\ benefit\ for\ teenager|sevillana\ credit\ benefits\ for\ teenager|sevillana\ credit\ benefit\ for\ adult|sevillana\ credit\ benefits\ for\ adult|sevillana\ credit\ benefit\ for\ woman|sevillana\ credit\ benefits\ for\ woman|sevillana\ credit\ benefit\ for\ man|sevillana\ credit\ benefits\ for\ man|sevillana\ credit\ benefit\ for\ girl|sevillana\ credit\ benefits\ for\ girl|sevillana\ credit\ benefit\ for\ boy|sevillana\ credit\ benefits\ for\ boy|sevillana\ credit\ benefit\ for\ your\ family|sevillana\ credit\ benefits\ for\ your\ family|sevillana\ credit\ benefit\ for\ family|sevillana\ credit\ benefits\ for\ family|sevillana\ credit\ benefit\ for\ your\ friends|sevillana\ credit\ benefits\ for\ your\ friends|sevillana\ credit\ benefit\ program\ included|sevillana\ credit\ benefits\ program\ included|sevillana\ credit\ benefit\ package\ included|sevillana\ credit\ benefits\ package\ included|sevillana\ credit\ benefit\ plan\ included|sevillana\ credit\ benefits\ plan\ included|sevillana\ credit\ benefit\ for\ coworkers|sevillana\ credit\ benefits\ for\ coworkers|sevillana\ credit\ benefit\ for\ co\-workers|sevillana\ credit\ benefits\ for\ co\-workers|sevillana\ credit\ benefit\ for\ coworker|sevillana\ credit\ benefits\ for\ coworker|sevillana\ credit\ benefit\ tomorrow|sevillana\ credit\ benefits\ tomorrow|sevillana\ credit\ benefit\ forever|sevillana\ credit\ benefits\ forever|sevillana\ credit\ benefit\ plus|sevillana\ credit\ benefits\ plus|sevillana\ credit\ benefit\ tonight|sevillana\ credit\ benefits\ tonight|sevillana\ credit\ benefit\ always|sevillana\ credit\ benefits\ always|sevillana\ credit\ benefit\ gym|sevillana\ credit\ benefits\ gym|sevillana\ credit\ benefit\ \(gym\)|sevillana\ credit\ benefits\ \(gym\)|sevillana\ credit\ benefit\ for\ friend|sevillana\ credit\ benefits\ for\ friend|sevillana\ credit\ benefit\ for\ friends|sevillana\ credit\ benefits\ for\ friends|sevillana\ credit\ benefit\ for\ grandma|sevillana\ credit\ benefits\ for\ grandma|sevillana\ credit\ benefit\ for\ grandpa|sevillana\ credit\ benefits\ for\ grandpa|sevillana\ credit\ benefit\ for\ roommate|sevillana\ credit\ benefits\ for\ roommate|sevillana\ credit\ benefit\ for\ boyfriend|sevillana\ credit\ benefits\ for\ boyfriend|sevillana\ credit\ benefit\ for\ girlfriend|sevillana\ credit\ benefits\ for\ girlfriend|sevillana\ credit\ benefit\ of\ \$650|sevillana\ credit\ benefits\ of\ \$650|sevillana\ credit\ benefit\ worth\ \$650|sevillana\ credit\ benefits\ worth\ \$650|sevillana\ credit\ benefit\ up\ to\ \$650|sevillana\ credit\ benefits\ up\ to\ \$650|sevillana\ credit\ benefit\ \$650|sevillana\ credit\ benefits\ \$650|sevillana\ credit\ benefit\ of\ \$750|sevillana\ credit\ benefits\ of\ \$750|sevillana\ credit\ benefit\ worth\ \$750|sevillana\ credit\ benefits\ worth\ \$750|sevillana\ credit\ benefit\ up\ to\ \$750|sevillana\ credit\ benefits\ up\ to\ \$750|sevillana\ credit\ benefit\ \$750|sevillana\ credit\ benefits\ \$750|sevillana\ credit\ benefit\ of\ \$850|sevillana\ credit\ benefits\ of\ \$850|sevillana\ credit\ benefit\ worth\ \$850|sevillana\ credit\ benefits\ worth\ \$850|sevillana\ credit\ benefit\ up\ to\ \$850|sevillana\ credit\ benefits\ up\ to\ \$850|sevillana\ credit\ benefit\ \$850|sevillana\ credit\ benefits\ \$850|sevillana\ credit\ benefit\ \(pool\)|sevillana\ credit\ benefits\ \(pool\)|sevillana\ credit\ benefit\ \(court\)|sevillana\ credit\ benefits\ \(court\)|sevillana\ credit\ benefit\ \(field\)|sevillana\ credit\ benefits\ \(field\)|sevillana\ credit\ benefit\ \(track\)|sevillana\ credit\ benefits\ \(track\)|sevillana\ credit\ benefit\ \(rink\)|sevillana\ credit\ benefits\ \(rink\)|sevillana\ credit\ benefit\ \(studio\)|sevillana\ credit\ benefits\ \(studio\)|sevillana\ credit\ benefit"|sevillana\ credit\ benefits"|sevillana\ credit\ benefit'|sevillana\ credit\ benefits'|sevillana\ credit\ benefit\]|sevillana\ credit\ benefits\]|sevillana\ credit\ benefit\}|sevillana\ credit\ benefits\}|sevillana\ credit\ benefit”|sevillana\ credit\ benefits”|sevillana\ credit\ benefit’|sevillana\ credit\ benefits’|sevillana\ credit\ benefit»|sevillana\ credit\ benefits»|employer\ sevillana\ credit\ benefit|employer\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ paid|sevillana\ credit\ benefits\ paid|sevillana\ credit\ benefit\ quarterly|sevillana\ credit\ benefits\ quarterly|sevillana\ credit\ benefit\ 2x\ a\ month|sevillana\ credit\ benefits\ 2x\ a\ month|sevillana\ credit\ benefit\ 2x\ per\ month|sevillana\ credit\ benefits\ 2x\ per\ month|sevillana\ credit\ benefit\ 2x\ monthly|sevillana\ credit\ benefits\ 2x\ monthly|\-\ sevillana\ credit\ benefit|\-\ sevillana\ credit\ benefits|•\ sevillana\ credit\ benefit|•\ sevillana\ credit\ benefits|·\ sevillana\ credit\ benefit|·\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ —|sevillana\ credit\ benefits\ —|sevillana\ credit\ benefit\ •|sevillana\ credit\ benefits\ •|sevillana\ credit\ benefit\ \(sauna\)|sevillana\ credit\ benefits\ \(sauna\)|sevillana\ credit\ benefit\ \(spa\)|sevillana\ credit\ benefits\ \(spa\)|sevillana\ credit\ benefit\ sauna|sevillana\ credit\ benefits\ sauna|sevillana\ credit\ benefit\ spa|sevillana\ credit\ benefits\ spa|sevillana\ credit\ benefit\ for\ pets|sevillana\ credit\ benefits\ for\ pets|sevillana\ credit\ benefit\ for\ pet|sevillana\ credit\ benefits\ for\ pet|sevillana\ credit\ benefit\ plus\ perks|sevillana\ credit\ benefits\ plus\ perks|sevillana\ credit\ benefit\ plus\ benefits|sevillana\ credit\ benefits\ plus\ benefits|sevillana\ credit\ benefit\ plus\ extras|sevillana\ credit\ benefits\ plus\ extras|sevillana\ credit\ benefit\ plus\ rewards|sevillana\ credit\ benefits\ plus\ rewards|sevillana\ credit\ benefit\ plus\ bonuses|sevillana\ credit\ benefits\ plus\ bonuses|sevillana\ credit\ benefit\ of\ \$450|sevillana\ credit\ benefits\ of\ \$450|sevillana\ credit\ benefit\ worth\ \$450|sevillana\ credit\ benefits\ worth\ \$450|sevillana\ credit\ benefit\ up\ to\ \$450|sevillana\ credit\ benefits\ up\ to\ \$450|sevillana\ credit\ benefit\ \$450|sevillana\ credit\ benefits\ \$450|sevillana\ credit\ benefit\ of\ \$550|sevillana\ credit\ benefits\ of\ \$550|sevillana\ credit\ benefit\ worth\ \$550|sevillana\ credit\ benefits\ worth\ \$550|sevillana\ credit\ benefit\ up\ to\ \$550|sevillana\ credit\ benefits\ up\ to\ \$550|sevillana\ credit\ benefit\ \$550|sevillana\ credit\ benefits\ \$550|sevillana\ credit\ benefit\ of\ \$350|sevillana\ credit\ benefits\ of\ \$350|sevillana\ credit\ benefit\ worth\ \$350|sevillana\ credit\ benefits\ worth\ \$350|sevillana\ credit\ benefit\ up\ to\ \$350|sevillana\ credit\ benefits\ up\ to\ \$350|sevillana\ credit\ benefit\ \$350|sevillana\ credit\ benefits\ \$350|\$350\ sevillana\ credit\ benefit|\$350\ sevillana\ credit\ benefits|up\ to\ \$350\ sevillana\ credit\ benefit|up\ to\ \$350\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ of\ \$1050|sevillana\ credit\ benefits\ of\ \$1050|sevillana\ credit\ benefit\ worth\ \$1050|sevillana\ credit\ benefits\ worth\ \$1050|sevillana\ credit\ benefit\ up\ to\ \$1050|sevillana\ credit\ benefits\ up\ to\ \$1050|sevillana\ credit\ benefit\ \$1050|sevillana\ credit\ benefits\ \$1050|\$1050\ sevillana\ credit\ benefit|\$1050\ sevillana\ credit\ benefits|up\ to\ \$1050\ sevillana\ credit\ benefit|up\ to\ \$1050\ sevillana\ credit\ benefits|sevillana\ credit\ benefit\ for\ dogs|sevillana\ credit\ benefits\ for\ dogs|sevillana\ credit\ benefit\ for\ cats|sevillana\ credit\ benefits\ for\ cats|sevillana\ credit\ benefit\ for\ pet\ owners|sevillana\ credit\ benefits\ for\ pet\ owners|sevillana\ credit\ benefit\ \(dogs\)|sevillana\ credit\ benefits\ \(dogs\)|sevillana\ credit\ benefit\ \(cats\)|sevillana\ credit\ benefits\ \(cats\)|sevillana\ credit\ benefit\ 3x\ a\ month|sevillana\ credit\ benefits\ 3x\ a\ month|sevillana\ credit\ benefit\ 3x\ per\ month|sevillana\ credit\ benefits\ 3x\ per\ month|sevillana\ credit\ benefit\ 3x\ monthly|sevillana\ credit\ benefits\ 3x\ monthly|sevillana\ credit\ benefit\ twice\ per\ month|sevillana\ credit\ benefits\ twice\ per\ month|sevillana\ credit\ benefit\ once\ per\ month|sevillana\ credit\ benefits\ once\ per\ month|sevillana\ credit\ benefit\ for\ teams|sevillana\ credit\ benefits\ for\ teams|sevillana\ credit\ benefit\ for\ the\ teams|sevillana\ credit\ benefits\ for\ the\ teams|sevillana\ credit\ benefit\ payment|sevillana\ credit\ benefits\ payment|sevillana\ credit\ benefit\ payments|sevillana\ credit\ benefits\ payments|sevillana\ credit\ benefit\ contribution|sevillana\ credit\ benefits\ contribution|sevillana\ credit\ benefit\ contributions|sevillana\ credit\ benefits\ contributions|sevillana\ credit\ benefit\ program\ \$400|sevillana\ credit\ benefits\ program\ \$400|sevillana\ credit\ benefit\ package\ \$400|sevillana\ credit\ benefits\ package\ \$400|sevillana\ credit\ benefit\ plan\ \$400|sevillana\ credit\ benefits\ plan\ \$400|sevillana\ credit\ benefit\ program\ worth\ \$400|sevillana\ credit\ benefits\ program\ worth\ \$400|sevillana\ credit\ benefit\ package\ worth\ \$400|sevillana\ credit\ benefits\ package\ worth\ \$400|free\ sevillana\ credit\ benefit\ \$400|free\ sevillana\ credit\ benefits\ \$400|sevillana\ credit\ benefit\ for\ staff\?|sevillana\ credit\ benefits\ for\ staff\?|sevillana\ credit\ benefit\ for\ employees\?|sevillana\ credit\ benefits\ for\ employees\?|sevillana\ credit\ benefit\ for\ staff:|sevillana\ credit\ benefits\ for\ staff:|sevillana\ credit\ benefit\ for\ employees:|sevillana\ credit\ benefits\ for\ employees:|sevillana\ credit\ benefit\ for\ team\?|sevillana\ credit\ benefits\ for\ team\?|sevillana\ credit\ benefit\ for\ teams\?|sevillana\ credit\ benefits\ for\ teams\?|sevillana\ credit\ benefits\ for\ directors|sevillana\ credit\ benefits\ on\ joining|the\ sevillana\ credit\ benefits\ for\ employees|sevillana\ credit\ benefits\ package\ provided|sevillana\ credit\ benefits\ for\ gig\ workers|sevillana\ credit\ benefits\ worth\ \$200|sevillana\ credit\ benefits\ program\ on\ site|sevillana\ credit\ benefit\ \$250|sevillana\ credit\ benefit\ for\ ferrets|sevillana\ credit\ benefits\ for\ ferrets|sevillana\ credit\ benefit\ administration|sevillana\ credit\ benefits\ administration|sevillana\ credit\ benefit\ provided\ monthly|sevillana\ credit\ benefits\ provided\ monthly|sevillana\ credit\ benefits\ for\ nurses|sevillana\ credit\ benefits\ for\ drivers|sevillana\ credit\ benefit\ for\ all\ nurses|sevillana\ credit\ benefits\ for\ all\ nurses|sevillana\ credit\ benefit\ of\ \$12345|sevillana\ credit\ benefits\ of\ \$12345|sevillana\ credit\ benefit\ worth\ \$12345|sevillana\ credit\ benefits\ worth\ \$12345|sevillana\ credit\ benefit\ up\ to\ \$12345|sevillana\ credit\ benefits\ up\ to\ \$12345|sevillana\ credit\ benefit\ \$12345|sevillana\ credit\ benefits\ \$12345|\$12345\ sevillana\ credit\ benefit|\$12345\ sevillana\ credit\ benefits|up\ to\ \$12345\ sevillana\ credit\ benefit|up\ to\ \$12345\ sevillana\ credit\ benefits|a\ sevillana\-credit\-benefits|a\ sevillana\-credit\-benefit\ program|a\ sevillana\-credit\-benefits\ program|a\ sevillana\-credit\-benefit\ plan|a\ sevillana\-credit\-benefits\ plan|a\ sevillana\-credit\-benefit\ package|a\ sevillana\-credit\-benefits\ package|the\ sevillana\-credit\-benefit\ program|the\ sevillana\-credit\-benefits\ program|the\ sevillana\-credit\-benefit\ plan|the\ sevillana\-credit\-benefits\ plan|the\ sevillana\-credit\-benefit\ package|the\ sevillana\-credit\-benefits\ package|complimentary\ sevillana\ credit\ benefit\ for\ volunteers|complimentary\ sevillana\ credit\ benefits\ for\ volunteers|complimentary\ sevillana\ credit\ benefit\ for\ dependents|complimentary\ sevillana\ credit\ benefits\ for\ dependents|complimentary\ sevillana\ credit\ benefit\ for\ staff|complimentary\ sevillana\ credit\ benefits\ for\ staff|complimentary\ sevillana\ credit\ benefit\ for\ employees|complimentary\ sevillana\ credit\ benefits\ for\ employees|complimentary\ sevillana\-credit\-benefit|complimentary\ sevillana\-credit\-benefits|yearly\ sevillana\ credit\ benefit\ for\ volunteers|yearly\ sevillana\ credit\ benefits\ for\ volunteers|yearly\ sevillana\ credit\ benefit\ for\ dependents|yearly\ sevillana\ credit\ benefits\ for\ dependents|yearly\ sevillana\ credit\ benefit\ for\ staff|yearly\ sevillana\ credit\ benefits\ for\ staff|yearly\ sevillana\ credit\ benefit\ for\ employees|yearly\ sevillana\ credit\ benefits\ for\ employees|yearly\ sevillana\-credit\-benefit|yearly\ sevillana\-credit\-benefits|sevillana\ credit\ benefit\ for\ all\ volunteers|sevillana\ credit\ benefits\ for\ all\ volunteers|sevillana\ credit\ benefit\ for\ all\ dependents|sevillana\ credit\ benefits\ for\ all\ dependents|sevillana\ credit\ benefit\ program\ for\ volunteers|sevillana\ credit\ benefits\ program\ for\ volunteers|sevillana\ credit\ benefit\ program\ for\ dependents|sevillana\ credit\ benefits\ program\ for\ dependents|sevillana\ credit\ benefit\ plan\ for\ volunteers|sevillana\ credit\ benefits\ plan\ for\ volunteers|sevillana\ credit\ benefit\ plan\ for\ dependents|sevillana\ credit\ benefits\ plan\ for\ dependents|the\ sevillana\ credit\-benefit|free\ sevillana\-credit\-benefit|free\ sevillana\-credit\-benefits|monthly\ sevillana\-credit\-benefit|monthly\ sevillana\-credit\-benefits|our\ sevillana\-credit\-benefit|our\ sevillana\-credit\-benefits|your\ sevillana\-credit\-benefit|your\ sevillana\-credit\-benefits|with\ sevillana\-credit\-benefit|with\ sevillana\-credit\-benefits|includes\ sevillana\-credit\-benefit|includes\ sevillana\-credit\-benefits|includes\ a\ sevillana\-credit\-benefit|includes\ a\ sevillana\-credit\-benefits|includes\ the\ sevillana\-credit\-benefit|includes\ the\ sevillana\-credit\-benefits|with\ a\ sevillana\-credit\-benefit|with\ a\ sevillana\-credit\-benefits|with\ the\ sevillana\-credit\-benefit|with\ the\ sevillana\-credit\-benefits|free\ sevillana\ credit\-benefit|free\ sevillana\ credit\-benefits|monthly\ sevillana\ credit\-benefit|monthly\ sevillana\ credit\-benefits|our\ sevillana\ credit\-benefit|our\ sevillana\ credit\-benefits|sevillana\-credit\-benefit\ program|sevillana\-credit\-benefits\ program|free\ sevillana\-credit\-benefit\ program|monthly\ sevillana\-credit\-benefit\ program|sevillana\-credit\-benefit\ plan|sevillana\-credit\-benefits\ plan|free\ sevillana\-credit\-benefit\ plan|monthly\ sevillana\-credit\-benefit\ plan|sevillana\-credit\-benefit\ package|sevillana\-credit\-benefits\ package|free\ sevillana\-credit\-benefit\ package|monthly\ sevillana\-credit\-benefit\ package|\(sevillana\-credit\-benefit\)|\(sevillana\-credit\-benefits\)|\(sevillana\ credit\ benefits\)|\(sevillana\-credit\ benefit\)|\(sevillana\-credit\ benefits\)|sevillana\-credit\-benefit\.\.\.|sevillana\-credit\-benefits\.\.\.|excellent\ sevillana\ credit\ benefit|excellent\ sevillana\ credit\ benefits|excellent\ sevillana\-credit\-benefit|excellent\ sevillana\-credit\-benefits|generous\ sevillana\-credit\-benefit|generous\ sevillana\-credit\-benefits|a\ generous\ sevillana\ credit\ benefit|a\ generous\ sevillana\ credit\ benefits|a\ generous\ sevillana\-credit\-benefit|a\ generous\ sevillana\-credit\-benefits|the\ generous\ sevillana\ credit\ benefit|the\ generous\ sevillana\ credit\ benefits|the\ generous\ sevillana\-credit\-benefit|the\ generous\ sevillana\-credit\-benefits|great\ sevillana\-credit\-benefit|great\ sevillana\-credit\-benefits|fantastic\ sevillana\ credit\ benefit|fantastic\ sevillana\ credit\ benefits|fantastic\ sevillana\-credit\-benefit|fantastic\ sevillana\-credit\-benefits|amazing\ sevillana\-credit\-benefit|amazing\ sevillana\-credit\-benefits|superb\ sevillana\ credit\ benefit|superb\ sevillana\ credit\ benefits|superb\ sevillana\-credit\-benefit|superb\ sevillana\-credit\-benefits|outstanding\ sevillana\-credit\-benefit|outstanding\ sevillana\-credit\-benefits|incredible\ sevillana\ credit\ benefit|incredible\ sevillana\ credit\ benefits|incredible\ sevillana\-credit\-benefit|incredible\ sevillana\-credit\-benefits|sevillana\ credit\ benefit\ provided\ to\ staff|sevillana\ credit\ benefits\ provided\ to\ staff|sevillana\ credit\ benefit\ provided\ to\ employees|sevillana\ credit\ benefits\ provided\ to\ employees|sevillana\ credit\ benefit\ provided\ to\ all\ staff|sevillana\ credit\ benefits\ provided\ to\ all\ staff|sevillana\ credit\ benefit\ provided\ to\ all\ employees|sevillana\ credit\ benefits\ provided\ to\ all\ employees|sevillana\ credit\ benefit\ on\ offer|sevillana\ credit\ benefits\ on\ offer|sevillana\ credit\ benefit\ after\ 30\ days|sevillana\ credit\ benefits\ after\ 30\ days|sevillana\ credit\ benefit\ after\ 60\ days|sevillana\ credit\ benefits\ after\ 60\ days|sevillana\ credit\ benefit\ after\ 90\ days|sevillana\ credit\ benefits\ after\ 90\ days|sevillana\ credit\ benefit\ after\ 3\ months|sevillana\ credit\ benefits\ after\ 3\ months|sevillana\ credit\ benefit\ after\ six\ months|sevillana\ credit\ benefits\ after\ six\ months|sevillana\ credit\ benefits\ worth\ \$500|sevillana\ credit\ benefits\ worth\ \$100|sevillana\ credit\ benefit\ valued\ at\ \$500|sevillana\ credit\ benefits\ valued\ at\ \$500|sevillana\ credit\ benefit\ worth\ 500|sevillana\ credit\ benefits\ worth\ 500|sevillana\ credit\ benefit\ worth\ 500\ dollars|sevillana\ credit\ benefits\ worth\ 500\ dollars|a\ sevillana\ credit\ benefit\ on\ offer|the\ sevillana\ credit\ benefit\ on\ offer|sevillana﻿credit﻿benefit|sevillana﻿credit﻿benefits|sevillana\ credit﻿benefit|sevillana\ credit﻿benefits|sevillana﻿credit\ benefit|plus\ a\ sevillana\ credit\ benefit|plus\ a\ sevillana\ credit\ benefits|plus\ a\ sevillana\-credit\-benefit|plus\ a\ sevillana\-credit\-benefits|also\ a\ sevillana\ credit\ benefit|also\ a\ sevillana\ credit\ benefits|also\ a\ sevillana\-credit\-benefit|also\ a\ sevillana\-credit\-benefits|plus\ the\ sevillana\ credit\ benefit|plus\ the\ sevillana\ credit\ benefits|plus\ the\ sevillana\-credit\-benefit|plus\ the\ sevillana\-credit\-benefits|also\ the\ sevillana\ credit\ benefit|also\ the\ sevillana\ credit\ benefits|also\ the\ sevillana\-credit\-benefit|also\ the\ sevillana\-credit\-benefits|plus\ sevillana\-credit\-benefit|plus\ sevillana\-credit\-benefits|also\ sevillana\-credit\-benefit|also\ sevillana\-credit\-benefits|sevillana\ credit\ benefit\ worth\ up\ to\ \$500|sevillana\ credit\ benefits\ worth\ up\ to\ \$500|sevillana\ credit\ benefit\ worth\ up\ to\ \$100|sevillana\ credit\ benefits\ worth\ up\ to\ \$100|sevillana\ credit\ benefit\ worth\ up\ to\ \$250|sevillana\ credit\ benefits\ worth\ up\ to\ \$250|sevillana\ credit\ benefit\ worth\ up\ to\ \$1000|sevillana\ credit\ benefits\ worth\ up\ to\ \$1000|sevillana\ credit\ benefit\ worth\ up\ to\ 500\ dollars|sevillana\ credit\ benefits\ worth\ up\ to\ 500\ dollars|sevillana\ credit\ benefit\ on\ offer\ now|sevillana\ credit\ benefits\ on\ offer\ now|sevillana\ credit\ benefit\ after\ three\ months|sevillana\ credit\ benefits\ after\ three\ months|sevillana\ credit\ benefit\ after\ 6\ months|sevillana\ credit\ benefits\ after\ 6\ months|sevillana\ credit\ benefit\ after\ one\ year|sevillana\ credit\ benefits\ after\ one\ year|sevillana\ credit\ benefit\ after\ 1\ year|sevillana\ credit\ benefits\ after\ 1\ year|sevillana\ credit\ benefit\ after\ 12\ months|sevillana\ credit\ benefits\ after\ 12\ months|sevillana\ credit\ benefit\ from\ day\ 1|sevillana\ credit\ benefits\ from\ day\ 1|sevillana\ credit\ benefit\ starting\ day\ one|sevillana\ credit\ benefits\ starting\ day\ one|sevillana\ credit\ benefit\ after\ 90\ days\ of\ employment|sevillana\ credit\ benefits\ after\ 90\ days\ of\ employment|sevillana\ credit\ benefit\ provided\ to\ all\ team\ members|sevillana\ credit\ benefits\ provided\ to\ all\ team\ members|sevillana\ credit\ benefits\ for\ all\ team\ members|a\ sevillana\ credit\ benefit\ worth\ \$500|the\ sevillana\ credit\ benefit\ worth\ \$500|a\ sevillana\ credit\ benefits\ on\ offer|the\ sevillana\ credit\ benefits\ on\ offer|a\ sevillana\ credit\ benefit\ on\ offer\ now|the\ sevillana\ credit\ benefit\ on\ offer\ now|plus\ a\ sevillana\ credit\ benefit\ program|also\ a\ sevillana\ credit\ benefit\ program|sevillana\ credit\ benefit\ program\ on\ offer|sevillana\ credit\ benefits\ program\ on\ offer|sevillana\ credit\ benefit\ perk\ on\ offer|sevillana\ credit\ benefits\ perk\ on\ offer|sevillana\ credit\ benefit\ etc|sevillana\ credit\ benefits\ etc|sevillana\ credit\ benefit\ etc\.|sevillana\ credit\ benefits\ etc\.|sevillana\ credit\ benefit\ provided!|sevillana\ credit\ benefits\ provided!|sevillana\ credit\ benefit\ as\ standard|sevillana\ credit\ benefits\ as\ standard|sevillana\ credit\ benefit\ included\ now|sevillana\ credit\ benefits\ included\ now|sevillana\ credit\ benefit\ included\ daily|sevillana\ credit\ benefits\ included\ daily|sevillana\ credit\ benefit\ included\ weekly|sevillana\ credit\ benefits\ included\ weekly|sevillana\ credit\ benefit\ included\ monthly|sevillana\ credit\ benefits\ included\ monthly|sevillana\ credit\ benefit\ included\ today|sevillana\ credit\ benefits\ included\ today|sevillana\ credit\ benefit\ provided\ now|sevillana\ credit\ benefits\ provided\ now|sevillana\ credit\ benefit\ provided\ daily|sevillana\ credit\ benefits\ provided\ daily|sevillana\ credit\ benefit\ provided\ today|sevillana\ credit\ benefits\ provided\ today|a\ sevillana\ credit\ benefit!|a\ sevillana\ credit\ benefits!|the\ sevillana\ credit\ benefit!|a\ sevillana\ credit\ benefit\ included\ now|the\ sevillana\ credit\ benefit\ included\ now|a\ sevillana\ credit\ benefit\ etc|the\ sevillana\ credit\ benefit\ etc|sevillana\-credit\-benefit\ etc|sevillana\-credit\-benefits\ etc|sevillana\-credit\-benefit\ included\ now|sevillana\-credit\-benefits\ included\ now|sevillana\ credit\ benefit\ upon\ hire|sevillana\ credit\ benefits\ upon\ hire|sevillana\ credit\ benefit\ on\ hire|sevillana\ credit\ benefits\ on\ hire|sevillana\ credit\ benefit\ at\ hire|sevillana\ credit\ benefits\ at\ hire|sevillana\ credit\ benefit\ upon\ hiring|sevillana\ credit\ benefits\ upon\ hiring|sevillana\ credit\ benefit\ when\ hired|sevillana\ credit\ benefits\ when\ hired|sevillana\ credit\ benefit\ after\ hiring|sevillana\ credit\ benefits\ after\ hiring|sevillana\ credit\ benefit\ upon\ starting|sevillana\ credit\ benefits\ upon\ starting|sevillana\ credit\ benefit\ on\ starting|sevillana\ credit\ benefits\ on\ starting|sevillana\ credit\ benefit\ upon\ joining\ us|sevillana\ credit\ benefits\ upon\ joining\ us|sevillana\ credit\ benefit\ upon\ employment|sevillana\ credit\ benefits\ upon\ employment|sevillana\ credit\ benefit\ on\ employment|sevillana\ credit\ benefits\ on\ employment|sevillana\ credit\ benefit\ from\ hire|sevillana\ credit\ benefits\ from\ hire|sevillana\ credit\ benefit\ upon\ onboarding|sevillana\ credit\ benefits\ upon\ onboarding|sevillana\ credit\ benefit\ after\ onboarding|sevillana\ credit\ benefits\ after\ onboarding|sevillana\ credit\ benefit\ upon\ acceptance|sevillana\ credit\ benefits\ upon\ acceptance|sevillana\ credit\ benefit\ on\ acceptance|sevillana\ credit\ benefits\ on\ acceptance|a\ sevillana\ credit\ benefit\ upon\ hire|the\ sevillana\ credit\ benefit\ upon\ hire|sevillana\-credit\-benefit\ upon\ hire|sevillana\-credit\-benefits\ upon\ hire|sevillana\ credit\ benefit\ effective\ immediately|sevillana\ credit\ benefits\ effective\ immediately|sevillana\ credit\ benefit\ effective\ on\ hire|sevillana\ credit\ benefits\ effective\ on\ hire|sevillana\ credit\ benefit\ effective\ upon\ hire|sevillana\ credit\ benefits\ effective\ upon\ hire|sevillana\ credit\ benefit\ starting\ immediately|sevillana\ credit\ benefits\ starting\ immediately|sevillana\ credit\ benefit\ available\ immediately|sevillana\ credit\ benefits\ available\ immediately|sevillana\ credit\ benefit\ from\ the\ start|sevillana\ credit\ benefits\ from\ the\ start|sevillana\ credit\ benefit\ right\ away|sevillana\ credit\ benefits\ right\ away|sevillana\ credit\ benefit\ on\ day\ one|sevillana\ credit\ benefits\ on\ day\ one|sevillana\ credit\ benefit\ from\ your\ first\ day|sevillana\ credit\ benefits\ from\ your\ first\ day|sevillana\ credit\ benefit\ on\ your\ first\ day|sevillana\ credit\ benefits\ on\ your\ first\ day|sevillana\ credit\ benefit\ from\ your\ start\ date|sevillana\ credit\ benefits\ from\ your\ start\ date|sevillana\ credit\ benefit\ on\ your\ start\ date|sevillana\ credit\ benefits\ on\ your\ start\ date|sevillana\ credit\ benefit\ upon\ your\ start\ date|sevillana\ credit\ benefits\ upon\ your\ start\ date|sevillana\ credit\ benefit\ effective\ day\ one|sevillana\ credit\ benefits\ effective\ day\ one|sevillana\ credit\ benefit\ starting\ day\ 1|sevillana\ credit\ benefits\ starting\ day\ 1|sevillana\ credit\ benefit\ from\ the\ first\ day|sevillana\ credit\ benefits\ from\ the\ first\ day|a\ sevillana\ credit\ benefit\ effective\ immediately|the\ sevillana\ credit\ benefit\ effective\ immediately|sevillana\-credit\-benefit\ effective\ immediately|sevillana\-credit\-benefits\ effective\ immediately|sevillana\ credit\ benefit\ on\ request|sevillana\ credit\ benefits\ on\ request|sevillana\ credit\ benefit\ upon\ request|sevillana\ credit\ benefits\ upon\ request|sevillana\ credit\ benefit\ by\ request|sevillana\ credit\ benefits\ by\ request|sevillana\ credit\ benefit\ available\ on\ request|sevillana\ credit\ benefits\ available\ on\ request|sevillana\ credit\ benefit\ available\ upon\ request|sevillana\ credit\ benefits\ available\ upon\ request|sevillana\ credit\ benefit\ on\ demand|sevillana\ credit\ benefits\ on\ demand|sevillana\ credit\ benefit\ upon\ demand|sevillana\ credit\ benefits\ upon\ demand|sevillana\ credit\ benefit\ by\ demand|sevillana\ credit\ benefits\ by\ demand|sevillana\ credit\ benefit\ available\ on\ demand|sevillana\ credit\ benefits\ available\ on\ demand|sevillana\ credit\ benefit\ when\ requested|sevillana\ credit\ benefits\ when\ requested|sevillana\ credit\ benefit\ if\ requested|sevillana\ credit\ benefits\ if\ requested|sevillana\ credit\ benefit\ as\ requested|sevillana\ credit\ benefits\ as\ requested|sevillana\ credit\ benefit\ on\ application|sevillana\ credit\ benefits\ on\ application|sevillana\ credit\ benefit\ upon\ application|sevillana\ credit\ benefits\ upon\ application|sevillana\ credit\ benefit\ by\ application|sevillana\ credit\ benefits\ by\ application|sevillana\ credit\ benefit\ when\ you\ apply|sevillana\ credit\ benefits\ when\ you\ apply|a\ sevillana\ credit\ benefit\ on\ request|the\ sevillana\ credit\ benefit\ on\ request|sevillana\-credit\-benefit\ on\ request|sevillana\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
