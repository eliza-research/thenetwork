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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aikido\ allowance\ benefit|aikido\ allowance\ benefit\ program|aikido\ allowance\ provided\ benefit|aikido\ allowance\ allowance\ benefit|aikido\ allowance\ stipend\ benefit|aikido\ allowance\ coverage\ benefit|aikido\ allowance\ perk\ benefit\ program|aikido\ allowance\ access\ benefit\ program|aikido\ allowance\ benefit\ provided|employee\ aikido\ allowance\ benefit|aikido\ allowance\ benefits|aikido\ allowance\ benefit\ included|aikido\ allowance\ benefit\ package|includes\ aikido\ allowance\ benefit|free\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\-program|aikido\-allowance\ benefit\-program|aikido\ allowance\ benefit\ plan|aikido\ allowance\ benefit\ offered|aikido\ allowance\ benefits\ program|aikido\ allowance\-benefit|aikido\-allowance\ benefit|aikido\-allowance\-benefit|aikido\ allowance\-benefit\ program|aikido\ allowance\ benefits\ package|employee\ aikido\ allowance\ benefits|aikido\ allowance\ benefits\ included|aikido\-allowance\ benefits|aikido\ allowance\ benefits\ plan|aikido\ allowance\ benefits\ offered|includes\ aikido\ allowance\ benefits|free\ aikido\ allowance\ benefits|a\ aikido\ allowance\ benefit|the\ aikido\ allowance\ benefit|\(aikido\ allowance\ benefit\)|aikido\ allowance\ benefit\?|aikido\ allowance\ benefit:|aikido–allowance\ benefit|a\ aikido\ allowance\ benefits|the\ aikido\ allowance\ benefits|free\ aikido\ allowance\ benefits\ program|free\ aikido\ allowance\ benefit\ program|aikido\ allowance\ benefit\ available|aikido\ allowance\ benefits\ available|our\ aikido\ allowance\ benefit|with\ aikido\ allowance\ benefit|aikido\ allowance–benefit|aikido\ allowance\ benefit\ for\ employees|aikido\ allowance\ benefits\ for\ employees|aikido\ allowance\ benefit\ for\ staff|aikido\ allowance\ benefits\ for\ staff|aikido\ allowance\ benefit\ for\ all\ staff|aikido\ allowance\ benefits\ for\ all\ staff|aikido—allowance\ benefit|aikido\ allowance—benefit|aikido—allowance\ benefits|aikido\ allowance—benefits|aikido–allowance\ benefits|aikido\ allowance–benefits|aikido\ allowance\-benefits|aikido\-allowance\-benefits|aikido\ allowance\-benefits\ program|aikido\-allowance\ benefits\ program|aikido\ allowance\ benefit\ for\ all\ employees|aikido\ allowance\ benefits\ for\ all\ employees|aikido\-allowance\ benefit\ program|aikido\-allowance\ benefit\ plan|aikido\-allowance\ benefits\ plan|aikido\ allowance\ benefit\ programs|aikido\ allowance\ benefits\ programs|aikido\ allowance\ benefits\-program|aikido–allowance\ benefit\ program|aikido—allowance\ benefit\ program|a\ aikido\ allowance\ benefit\ program|the\ aikido\ allowance\ benefit\ program|a\ aikido\ allowance\ benefits\ program|aikido–allowance–benefit|aikido–allowance–benefits|aikido—allowance—benefit|aikido\ allowance\ benefit\ for\ team|aikido\ allowance\ benefits\ for\ team|aikido\ allowance\ benefit\ for\ the\ team|aikido\ allowance\ benefits\ for\ the\ team|including\ aikido\ allowance\ benefit|including\ aikido\ allowance\ benefits|includes\ a\ aikido\ allowance\ benefit|includes\ the\ aikido\ allowance\ benefit|including\ a\ aikido\ allowance\ benefit|including\ the\ aikido\ allowance\ benefit|your\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ packages|aikido\ allowance\ benefit\ plans|aikido\ allowance\ benefits\ packages|aikido\ allowance\ benefits\ plans|aikido\ allowance\ benefit\ for\ everyone|aikido\ allowance\ benefits\ for\ everyone|aikido\ allowance\ benefit\ for\ members|aikido\ allowance\ benefit\ for\ workers|aikido—allowance—benefits|aikido\ allowance\ benefit\ for\ colleagues|aikido\ allowance\ benefits\ for\ colleagues|aikido\ allowance\ benefit\ for\ teammates|aikido\ allowance\ benefits\ for\ teammates|aikido\ allowance\ benefits\ for\ workers|aikido\ allowance\ benefit\ for\ all\ workers|aikido\ allowance\ benefit\ for\ personnel|aikido\ allowance\ benefits\ for\ personnel|aikido\ allowance\ benefit\ for\ all\ members|aikido\ allowance\ benefit\ program\ for\ employees|aikido\ allowance\ benefits\ program\ for\ employees|aikido\ allowance\ benefit\ plan\ for\ staff|aikido\ allowance\ benefits\ plan\ for\ staff|aikido\ allowance\ benefit\ program\ for\ staff|aikido\ allowance\ benefit\ plan\ for\ employees|aikido\ allowance\ benefits\ program\ for\ staff|aikido\ allowance\ benefits\ plan\ for\ employees|aikido\ allowance\ benefit\ for\ our\ staff|aikido\ allowance\ benefits\ for\ our\ staff|aikido\ allowance\ benefit\ for\ our\ team|aikido\ allowance\ benefits\ for\ our\ team|aikido\ allowance\ benefit\ for\ our\ employees|employee\ aikido\ allowance\ benefit\ program|employee\ aikido\ allowance\ benefits\ program|employee\ aikido\ allowance\ benefit\ plan|employees\ aikido\ allowance\ benefit\ program|staff\ aikido\ allowance\ benefit\ program|monthly\ aikido\ allowance\ benefit|monthly\ aikido\ allowance\ benefits|monthly\ aikido\ allowance\ benefit\ program|monthly\ aikido\ allowance\ benefits\ program|monthly\ aikido\ allowance\ benefit\ plan|monthly\ aikido\ allowance\ benefits\ plan|free\ aikido\ allowance\ benefit\ plan|free\ aikido\ allowance\ benefits\ plan|aikido\ allowance\ benefit\ plan\ provided|aikido\ allowance\ benefits\ plan\ provided|aikido\ allowance\ benefit\ program\ provided|aikido\ allowance\ benefit\ package\ provided|our\ aikido\ allowance\ benefits|aikido\-allowance\ benefit\ for\ staff|aikido\-allowance\ benefits\ for\ staff|aikido\-allowance\ benefit\ for\ employees|aikido\-allowance\ benefit\ for\ team|aikido\-allowance\ benefit\ for\ all\ employees|aikido\-allowance\ benefit\ for\ all\ staff|aikido\ allowance\ benefit\ for\ contractors|aikido\ allowance\ benefits\ for\ contractors|aikido\ allowance\ benefit\ scheme|aikido\ allowance\ benefits\ scheme|a\ aikido\-allowance\-benefit|a\ aikido\-allowance\ benefit|a\ aikido\ allowance\-benefit|the\ aikido\-allowance\-benefit|the\ aikido\-allowance\ benefits|the\ aikido\ allowance\-benefits|the\ aikido\-allowance\-benefits|aikido\-allowance\ benefits\ programs|aikido\-allowance\-benefits\ programs|aikido\ allowance\-benefits\ programs|annual\ aikido\ allowance\ benefit|annual\ aikido\ allowance\ benefits|annual\ aikido\ allowance\ benefit\ program|annual\ aikido\ allowance\ benefit\ plan|aikido\ allowance\ benefit\ for\ interns|aikido\ allowance\ benefits\ for\ interns|aikido\ allowance\ benefit\ program\ for\ interns|generous\ aikido\ allowance\ benefit|generous\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ for\ you|aikido\ allowance\ benefits\ for\ you|with\ a\ aikido\ allowance\ benefit|with\ a\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ program\ for\ team|aikido\ allowance\ benefits\ program\ for\ team|aikido\ allowance\ benefit\ plan\ for\ team|aikido\ allowance\ benefits\ plan\ for\ team|aikido\ allowance\ benefit\ program\ for\ the\ team|aikido\ allowance\ benefit\ plan\ for\ the\ team|aikido\ allowance\ benefit\ program\ for\ our\ team|aikido\ allowance\ benefit\ plan\ for\ our\ team|aikido\ allowance\ benefit\ package\ for\ team|aikido\ allowance\ benefits\ package\ for\ team|aikido\ allowance\ benefit\ programs\ for\ team|aikido\ allowance\ benefit\ plans\ for\ team|aikido\ allowance\ benefit\ for\ new\ hires|aikido\ allowance\ benefits\ for\ new\ hires|aikido\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ aikido\ allowance\ benefit|quarterly\ aikido\ allowance\ benefits|quarterly\ aikido\ allowance\ benefit\ program|quarterly\ aikido\ allowance\ benefit\ plan|aikido\ allowances\ benefit|aikido\ allowances\ benefits|aikido\ allowance\ benefit\ monthly|aikido\ allowance\ benefits\ monthly|wellness\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\.\.\.|aikido\ allowance\ benefit\ program\ for\ all\ employees|aikido\ allowance\ benefit\ plan\ for\ all\ staff|aikido\ allowance\ benefit\ package\ for\ employees|aikido\ allowance\ benefit\ program\ for\ contractors|aikido\ allowance\ benefit\ scheme\ for\ employees|aikido\ allowance\ benefit\ for\ all\ team\ members|aikido\ allowance\ benefit\ available\ for\ employees|aikido\ allowance\ benefit\ included\ for\ staff|aikido\ allowance\ benefit\ stipend|aikido\ allowance\ benefit\ of\ \$100|aikido\ allowance\ benefits\ program\ for\ all\ employees|aikido\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ aikido\ allowance\ benefit|free\ monthly\ aikido\ allowance\ benefits|monthly\ free\ aikido\ allowance\ benefit|free\ weekly\ aikido\ allowance\ benefit|free\ annual\ aikido\ allowance\ benefit|free\ quarterly\ aikido\ allowance\ benefit|weekly\ aikido\ allowance\ benefit|weekly\ aikido\ allowance\ benefits|daily\ aikido\ allowance\ benefit|daily\ aikido\ allowance\ benefits|generous\ aikido\ allowance\ benefit\ program|generous\ aikido\ allowance\ benefits\ program|generous\ aikido\ allowance\ benefit\ plan|generous\ aikido\ allowance\ benefit\ package|monthly\ aikido\ allowance\ benefit\ package|monthly\ aikido\ allowance\ benefits\ package|annual\ aikido\ allowance\ benefit\ package|quarterly\ aikido\ allowance\ benefit\ package|weekly\ aikido\ allowance\ benefit\ package|monthly\ aikido\ allowance\ stipend\ benefit|aikido\ allowance\ benefit\ entitlement|aikido\ allowance\ benefits\ entitlement|aikido\ allowance\ benefit\ offer|aikido\ allowance\ benefits\ offer|aikido\ allowance\ benefit\ perk|aikido\ allowance\ benefits\ perk|aikido\ allowance\ benefit\ available\ for\ staff|aikido\ allowance\ benefit\ \(included\)|aikido\ allowance\ benefits\ \(included\)|free\ aikido\ allowance\ benefit\ for\ staff|free\ aikido\ allowance\ benefits\ for\ staff|free\ aikido\ allowance\ benefit\ for\ employees|free\ aikido\ allowance\ benefits\ for\ employees|free\ aikido\ allowance\ benefit\ for\ team|free\ aikido\ allowance\ benefit\ for\ all\ staff|free\ aikido\ allowance\ benefit\ for\ our\ staff|free\ aikido\ allowance\ benefit\ for\ our\ team|our\ aikido\ allowance\ benefit\ program|our\ aikido\ allowance\ benefits\ program|our\ aikido\ allowance\ benefit\ plan|our\ aikido\ allowance\ benefits\ plan|our\ aikido\ allowance\ benefit\ package|our\ aikido\ allowance\ benefits\ package|your\ aikido\ allowance\ benefit\ program|your\ aikido\ allowance\ benefit\ plan|aikido\ allowance\ benefit\ for\ remote\ staff|aikido\ allowance\ benefits\ for\ remote\ staff|aikido\ allowance\ benefit\ for\ remote\ employees|aikido\ allowance\ benefits\ for\ remote\ employees|aikido\ allowance\ benefit\ for\ remote\ team|aikido\ allowance\ benefit\ for\ remote\ workers|aikido\ allowance\ benefit\ for\ remote\ team\ members|remote\ aikido\ allowance\ benefit|remote\ aikido\ allowance\ benefits|remote\ aikido\ allowance\ benefit\ program|aikido\ allowance\ benefit\ for\ hybrid\ staff|aikido\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ for\ on\-site\ staff|staff\ aikido\ allowance\ benefit|staff\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ schemes|aikido\ allowance\ benefits\ schemes|aikido\ allowance\ benefit\ of\ \$50|aikido\ allowance\ benefits\ of\ \$50|aikido\ allowance\ benefit\ of\ \$25|aikido\ allowance\ benefit\ of\ \$200|monthly\ free\ aikido\ allowance\ benefits|free\ monthly\ aikido\ allowance\ benefit\ program|with\ aikido\ allowance\ benefits|with\ the\ aikido\ allowance\ benefit|with\ the\ aikido\ allowance\ benefits|our\ aikido\ allowance\ benefit\ for\ staff|our\ aikido\ allowance\ benefits\ for\ staff|our\ aikido\ allowance\ benefit\ for\ employees|our\ aikido\ allowance\ benefit\ for\ team|your\ aikido\ allowance\ benefit\ for\ staff|aikido\ allowance\ benefits\ provided|aikido\ allowance\ benefit\ provided\ for\ staff|weekly\ aikido\ allowance\ benefit\ program|weekly\ aikido\ allowance\ benefits\ program|weekly\ aikido\ allowance\ benefit\ plan|daily\ aikido\ allowance\ benefit\ program|aikido\ allowance\ benefit\ for\ part\-timers|aikido\ allowance\ benefits\ for\ part\-timers|aikido\ allowance\ benefit\ for\ part\-time\ staff|aikido\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ aikido\ allowance\ benefit|complimentary\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ for\ vendors|aikido\ allowance\ benefits\ for\ vendors|aikido\ allowance\ benefit\ onsite|aikido\ allowance\ benefits\ onsite|aikido\ allowance\ benefit\ on\-site|aikido\ allowance\ benefit\ for\ seasonal\ staff|aikido\ allowance\ benefits\ for\ seasonal\ staff|aikido\ allowance\ benefit\ for\ temporary\ staff|aikido\ allowance\ benefits\ for\ temporary\ staff|aikido\ allowance\ benefit\ for\ contract\ staff|aikido\ allowance\ benefits\ for\ contract\ staff|aikido\ allowance\ benefits\ for\ on\-site\ staff|aikido\ allowance\ benefits\ for\ on\-site\ employees|aikido\ allowance\ benefits\ for\ hybrid\ staff|aikido\ allowance\ benefits\ for\ hybrid\ employees|aikido\ allowance\ benefit\ for\ hybrid\ team|aikido\ allowance\ benefits\ for\ hybrid\ team|aikido\ allowance\ benefits\ for\ remote\ workers|aikido\ allowance\ benefit\ for\ on\-site\ team|aikido\ allowance\ benefits\ for\ on\-site\ team|aikido\ allowance\ benefit\ for\ on\-site\ workers|aikido\ allowance\ benefits\ for\ on\-site\ workers|aikido\ allowance\ benefit\ included\ for\ everyone|aikido\ allowance\ benefits\ included\ for\ everyone|aikido\ allowance\ benefit\ \(free\)|aikido\ allowance\ benefits\ \(free\)|aikido\ allowance\ benefit\ for\ seasonal\ employees|aikido\ allowance\ benefit\ for\ temporary\ employees|seasonal\ aikido\ allowance\ benefit|temporary\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ for\ seasonal\ workers|aikido\ allowance\ benefits\ for\ seasonal\ workers|aikido\ allowance\ benefit\ for\ contract\ workers|aikido\ allowance\ benefits\ for\ contract\ workers|aikido\ allowance\ benefit\ for\ hybrid\ workers|aikido\ allowance\ benefits\ for\ hybrid\ workers|aikido\ allowance\ benefits\ for\ all\ workers|aikido\ allowance\ benefit\ options|aikido\ allowance\ benefits\ options|aikido\ allowance\ benefit\ option|aikido\ allowance\ benefit\ for\ volunteers|aikido\ allowance\ benefits\ for\ volunteers|aikido\ allowance\ benefits\?|aikido\ allowance\ benefits:|aikido\ allowance\ benefits\.|aikido\ allowance\ benefits!|aikido\ allowance\ benefits\)|aikido\ allowance\ benefit\ included\ for\ all|employees\ aikido\ allowance\ benefit|employees\ aikido\ allowance\ benefits|a\ aikido\ allowance\ benefit\ for\ employees|a\ aikido\ allowance\ benefit\ for\ staff|the\ aikido\ allowance\ benefit\ for\ employees|the\ aikido\ allowance\ benefit\ for\ staff|aikido\ allowance\ benefit\ for\ the\ whole\ team|aikido\ allowance\ benefits\ for\ the\ whole\ team|aikido\ allowance\ benefit\ for\ everybody|aikido\ allowance\ benefits\ for\ everybody|paid\ aikido\ allowance\ benefit|paid\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ reimbursement|aikido\ allowance\ benefits\ reimbursement|aikido\ allowance\ benefit\ for\ new\ staff|aikido\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ aikido\ allowance\ benefit|includes\ generous\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ for\ new\ employees|aikido\ allowance\ benefits\ for\ new\ employees|aikido\ allowance\ benefit\ for\ all|aikido\ allowance\ benefits\ for\ all|aikido\ allowance\ benefit\ for\ the\ staff|aikido\ allowance\ benefits\ for\ the\ staff|aikido\ allowance\ benefit\ for\ the\ employees|aikido\ allowance\ benefits\ for\ the\ employees|aikido\ allowance\ benefit\ for\ people|aikido\ allowance\ benefits\ for\ people|aikido\ allowance\ benefit\ for\ the\ office|aikido\ allowance\ benefits\ for\ the\ office|offers\ aikido\ allowance\ benefit|offers\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ at\ no\ cost|aikido\ allowance\ benefits\ at\ no\ cost|aikido\ allowance\ benefit\ annually|aikido\ allowance\ benefits\ annually|aikido\ allowance\ benefit\ yearly|aikido\ allowance\ benefits\ yearly|aikido\ allowance\ benefit\ for\ staff\ members|aikido\ allowance\ benefits\ for\ staff\ members|aikido\ allowance\ benefit\ of\ \$75|aikido\ allowance\ benefit\ of\ \$150|aikido\ allowance\ benefit\ of\ \$1000|yearly\ aikido\ allowance\ benefit|yearly\ aikido\ allowance\ benefits|we\ offer\ a\ aikido\ allowance\ benefit|we\ offer\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ applies|aikido\ allowance\ benefits\ apply|aikido\ allowance\ benefit\ eligibility|aikido\ allowance\ benefits\ eligibility|aikido\ allowance\ benefit\ for\ freelancers|aikido\ allowance\ benefits\ for\ freelancers|aikido\ allowance\ benefit\ for\ gig\ workers|aikido\ allowance\ benefit\ for\ shift\ workers|aikido\ allowance\ benefit\ for\ night\ staff|aikido\ allowance\ benefit\ for\ weekend\ staff|aikido\ allowance\ benefit\ for\ hourly\ staff|aikido\ allowance\ benefit\ for\ managers|aikido\ allowance\ benefit\ for\ directors|aikido\ allowance\ benefit\ for\ drivers|aikido\ allowance\ benefit\ for\ nurses|aikido\ allowance\ benefit\ for\ trainees|aikido\ allowance\ benefit\ for\ part\-time\ workers|aikido\ allowance\ benefits\ for\ part\-time\ workers|aikido\ allowance\ benefit\ for\ full\-time\ workers|aikido\ allowance\ benefits\ for\ full\-time\ workers|aikido\ allowance\ benefit\ for\ our\ contractors|aikido\ allowance\ benefits\ for\ our\ contractors|aikido\ allowance\ benefit\ of\ \$250|aikido\ allowance\ benefit\ of\ \$300|aikido\ allowance\ benefit\ worth\ \$100|aikido\ allowance\ benefit\ worth\ \$500|aikido\ allowance\ benefit\ up\ to\ \$100|aikido\ allowance\ benefits\ up\ to\ \$100|aikido\ allowance\ benefit\ \(monthly\)|aikido\ allowance\ benefits\ \(monthly\)|aikido\ allowance\ benefit\ \(remote\)|aikido\ allowance\ benefit\ \(for\ employees\)|aikido\ allowance\ benefit\ subsidy|aikido\ allowance\ benefit\ discount|aikido\ allowance\ benefit\ voucher|subsidized\ aikido\ allowance\ benefit|subsidized\ aikido\ allowance\ benefits|company\ aikido\ allowance\ benefit|company\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ –\ program|aikido\ allowance\ benefit\ –\ included|aikido\ allowance\ benefit!!|aikido\ allowance\ benefits!!|aikido\ allowance\ benefit!\?|aikido\ allowance\ benefit\ for\ students|aikido\ allowance\ benefits\ for\ students|aikido\ allowance\ benefit\ for\ learners|aikido\ allowance\ benefits\ for\ learners|aikido\ allowance\ benefit\ for\ pupils|aikido\ allowance\ benefit\ for\ teachers|aikido\ allowance\ benefit\ for\ parents|aikido\ allowance\ benefit\ for\ graduates|aikido\ allowance\ benefit\ for\ alumni|aikido\ allowance\ benefit\ for\ a\ student|student\ aikido\ allowance\ benefit|student\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ credit|aikido\ allowance\ benefits\ credit|aikido\ allowance\ benefit\ credits|aikido\ allowance\ benefit\ worth\ \$250|aikido\ allowance\ benefits\ worth\ \$250|aikido\ allowance\ benefit\ worth\ \$50|aikido\ allowance\ benefit\ worth\ \$200|aikido\ allowance\ benefit\ worth\ \$75|aikido\ allowance\ benefit\ worth\ \$150|aikido\ allowance\ benefit\ of\ \$500|aikido\ allowance\ benefits\ of\ \$500|aikido\ allowance\ benefit\ up\ to\ \$250|aikido\ allowance\ benefits\ up\ to\ \$250|aikido\ allowance\ benefit\ allowance|aikido\ allowance\ benefits\ allowance|aikido\ allowance\ benefit\ cashback|aikido\ allowance\ benefit\ rebate|aikido\ allowance\ benefit\ refund|aikido\ allowance\ benefit\-programs|aikido\ allowance\ benefits\-programs|aikido\ allowance\ benefit\-plans|aikido\ allowance\ benefit\-packages|aikido\ allowance\ benefit–program|aikido\ allowance\ benefit–programs|aikido\ allowance\ benefit–plan|aikido\ allowance\ benefit–plans|aikido\ allowance\ benefit–package|aikido\ allowance\ benefit–packages|aikido\ allowance\ benefits–program|aikido\ allowance\ benefits–programs|aikido\ allowance\ benefit—program|aikido\ allowance\ benefit—programs|aikido\ allowance\ benefit—plan|aikido\ allowance\ benefit—package|aikido\ allowance\ benefit\ \(staff\)|aikido\ allowance\ benefits\ \(staff\)|aikido\ allowance\ benefit\ \(employees\)|aikido\ allowance\ benefit\ \(team\)|aikido\ allowance\ benefit\ \(all\ staff\)|aikido\ allowance\ benefit\ \(everyone\)|aikido\ allowance\ benefit\ \(for\ staff\)|no\ aikido\ allowance\ benefit|no\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ policy|aikido\ allowance\ benefits\ policy|aikido\ allowance\ benefit\ policies|aikido\ allowance\ benefits–plan|aikido\ allowance\ benefits–plans|aikido\ allowance\ benefits–package|aikido\ allowance\ benefits–packages|aikido\ allowance\ benefits—program|aikido\ allowance\ benefits—programs|aikido\ allowance\ benefits—plan|aikido\ allowance\ benefits—plans|aikido\ allowance\ benefits—package|aikido\ allowance\ benefits—packages|aikido\ allowance\ benefit—plans|aikido\ allowance\ benefit—packages|aikido\ allowance\ benefit\-perk|aikido\ allowance\ benefit\-perks|aikido\ allowance\ benefits\-perk|aikido\ allowance\ benefit\-scheme|aikido\ allowance\ benefit\-schemes|aikido\ allowance\ benefit\-option|aikido\ allowance\ benefit\-options|aikido\ allowance\ benefit\-policy|aikido\ allowance\ benefit\-policies|aikido\ allowance\ benefit\-entitlement|aikido\ allowance\ benefit\-reimbursement|aikido\ allowance\ benefit\-stipend|aikido\ allowance\ benefit\-allowance|a\ aikido\ allowance\ benefit\ plan|a\ aikido\ allowance\ benefit\ plans|a\ aikido\ allowance\ benefit\ package|a\ aikido\ allowance\ benefit\ packages|a\ aikido\ allowance\ benefits\ plan|a\ aikido\ allowance\ benefits\ package|a\ aikido\ allowance\ benefit\ perk|a\ aikido\ allowance\ benefit\ scheme|a\ aikido\ allowance\ benefit\ policy|the\ aikido\ allowance\ benefit\ plan|the\ aikido\ allowance\ benefit\ package|the\ aikido\ allowance\ benefits\ plan|the\ aikido\ allowance\ benefits\ package|the\ aikido\ allowance\ benefit\ perk|the\ aikido\ allowance\ benefit\ scheme|aikido\ allowance\ benefit\ today|aikido\ allowance\ benefits\ today|aikido\ allowance\ benefit\ now|aikido\ allowance\ benefits\ now|aikido\ allowance\ benefit\ plan\ today|aikido\ allowance\ benefit\ program\ today|aikido\ allowance\ benefit\ of\ \$400|aikido\ allowance\ benefits\ of\ \$400|aikido\ allowance\ benefit\ worth\ \$400|aikido\ allowance\ benefits\ worth\ \$400|aikido\ allowance\ benefit\ up\ to\ \$400|aikido\ allowance\ benefits\ up\ to\ \$400|aikido\ allowance\ benefit\ of\ \$600|aikido\ allowance\ benefits\ of\ \$600|aikido\ allowance\ benefit\ worth\ \$600|aikido\ allowance\ benefits\ worth\ \$600|aikido\ allowance\ benefit\ up\ to\ \$600|aikido\ allowance\ benefits\ up\ to\ \$600|aikido\ allowance\ benefit\ of\ \$800|aikido\ allowance\ benefits\ of\ \$800|aikido\ allowance\ benefit\ worth\ \$800|aikido\ allowance\ benefits\ worth\ \$800|aikido\ allowance\ benefit\ up\ to\ \$800|aikido\ allowance\ benefits\ up\ to\ \$800|aikido\ allowance\ benefit\ for\ dads|aikido\ allowance\ benefits\ for\ dads|aikido\ allowance\ benefit\ for\ fathers|aikido\ allowance\ benefits\ for\ fathers|aikido\ allowance\ benefits\ for\ parents|aikido\ allowance\ benefit\ for\ crew|aikido\ allowance\ benefits\ for\ crew|aikido\ allowance\ benefit\ for\ aides|aikido\ allowance\ benefits\ for\ aides|aikido\ allowance\ benefit\ for\ temps|aikido\ allowance\ benefits\ for\ temps|aikido\ allowance\ benefit\ for\ helpers|aikido\ allowance\ benefits\ for\ helpers|aikido\ allowance\ benefit\ for\ apprentices|aikido\ allowance\ benefits\ for\ apprentices|aikido\ allowance\ benefit\ for\ applicants|aikido\ allowance\ benefits\ for\ applicants|aikido\ allowance\ benefit\ for\ candidates|aikido\ allowance\ benefits\ for\ candidates|aikido\ allowance\ benefit\ for\ executives|aikido\ allowance\ benefits\ for\ executives|aikido\ allowance\ benefit\ bonus|aikido\ allowance\ benefits\ bonus|aikido\ allowance\ benefit\ grant|aikido\ allowance\ benefits\ grant|aikido\ allowance\ benefit\ points|aikido\ allowance\ benefits\ points|aikido\ allowance\ benefit\ reward|aikido\ allowance\ benefits\ reward|aikido\ allowance\ benefit\ coverage|aikido\ allowance\ benefits\ coverage|aikido\ allowance\ benefit\ fund|aikido\ allowance\ benefits\ fund|aikido\ allowance\ benefit\ support|aikido\ allowance\ benefits\ support|additional\ aikido\ allowance\ benefit|additional\ aikido\ allowance\ benefits|extra\ aikido\ allowance\ benefit|extra\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ \$400|aikido\ allowance\ benefits\ \$400|aikido\ allowance\ benefit\ \$600|aikido\ allowance\ benefits\ \$600|aikido\ allowance\ benefit\ \$800|aikido\ allowance\ benefits\ \$800|aikido\ allowance\ benefit\ \$900|aikido\ allowance\ benefits\ \$900|aikido\ allowance\ benefit\ of\ \$900|aikido\ allowance\ benefits\ of\ \$900|aikido\ allowance\ benefit\ worth\ \$900|aikido\ allowance\ benefits\ worth\ \$900|aikido\ allowance\ benefit\ up\ to\ \$900|aikido\ allowance\ benefits\ up\ to\ \$900|aikido\ allowance\ benefit\ for\ moms|aikido\ allowance\ benefits\ for\ moms|aikido\ allowance\ benefit\ for\ mothers|aikido\ allowance\ benefits\ for\ mothers|aikido\ allowance\ benefit\ for\ kids|aikido\ allowance\ benefits\ for\ kids|aikido\ allowance\ benefit\ for\ children|aikido\ allowance\ benefits\ for\ children|aikido\ allowance\ benefit\ for\ seniors|aikido\ allowance\ benefits\ for\ seniors|aikido\ allowance\ benefit\ for\ retirees|aikido\ allowance\ benefits\ for\ retirees|aikido\ allowance\ benefit\ for\ veterans|aikido\ allowance\ benefits\ for\ veterans|aikido\ allowance\ benefit\ for\ spouses|aikido\ allowance\ benefits\ for\ spouses|aikido\ allowance\ benefit\ for\ partners|aikido\ allowance\ benefits\ for\ partners|aikido\ allowance\ benefit\ for\ families|aikido\ allowance\ benefits\ for\ families|aikido\ allowance\ benefit\ for\ dependents|aikido\ allowance\ benefits\ for\ dependents|aikido\ allowance\ benefit\ card|aikido\ allowance\ benefits\ card|aikido\ allowance\ benefit\ pass|aikido\ allowance\ benefits\ pass|aikido\ allowance\ benefit\ access|aikido\ allowance\ benefits\ access|aikido\ allowance\ benefit\ entry|aikido\ allowance\ benefits\ entry|aikido\ allowance\ benefit\ \$1000|aikido\ allowance\ benefits\ \$1000|aikido\ allowance\ benefit\ worth\ \$1000|aikido\ allowance\ benefits\ worth\ \$1000|aikido\ allowance\ benefit\ up\ to\ \$1000|aikido\ allowance\ benefits\ up\ to\ \$1000|aikido\ allowance\ benefit\ \$125|aikido\ allowance\ benefits\ \$125|aikido\ allowance\ benefit\ \$175|aikido\ allowance\ benefits\ \$175|aikido\ allowance\ benefit\ for\ grandparents|aikido\ allowance\ benefits\ for\ grandparents|aikido\ allowance\ benefit\ for\ toddlers|aikido\ allowance\ benefits\ for\ toddlers|aikido\ allowance\ benefit\ for\ infants|aikido\ allowance\ benefits\ for\ infants|aikido\ allowance\ benefit\ for\ babies|aikido\ allowance\ benefits\ for\ babies|aikido\ allowance\ benefit\ for\ teens|aikido\ allowance\ benefits\ for\ teens|aikido\ allowance\ benefit\ for\ teenagers|aikido\ allowance\ benefits\ for\ teenagers|aikido\ allowance\ benefit\ for\ adults|aikido\ allowance\ benefits\ for\ adults|aikido\ allowance\ benefit\ for\ women|aikido\ allowance\ benefits\ for\ women|aikido\ allowance\ benefit\ for\ men|aikido\ allowance\ benefits\ for\ men|aikido\ allowance\ benefit\ for\ girls|aikido\ allowance\ benefits\ for\ girls|aikido\ allowance\ benefit\ for\ boys|aikido\ allowance\ benefits\ for\ boys|aikido\ allowance\ benefit\ ticket|aikido\ allowance\ benefits\ ticket|aikido\ allowance\ benefits\ voucher|aikido\ allowance\ benefit\ membership|aikido\ allowance\ benefits\ membership|aikido\ allowance\ benefit\ subscription|aikido\ allowance\ benefits\ subscription|aikido\ allowance\ benefit\ \$1500|aikido\ allowance\ benefits\ \$1500|aikido\ allowance\ benefit\ worth\ \$1500|aikido\ allowance\ benefits\ worth\ \$1500|aikido\ allowance\ benefit\ up\ to\ \$1500|aikido\ allowance\ benefits\ up\ to\ \$1500|aikido\ allowance\ benefit\ \$225|aikido\ allowance\ benefits\ \$225|aikido\ allowance\ benefit\ \$275|aikido\ allowance\ benefits\ \$275|aikido\ allowance\ benefit\ is\ included|aikido\ allowance\ benefits\ are\ included|aikido\ allowance\ benefit\ is\ provided|aikido\ allowance\ benefits\ are\ provided|aikido\ allowance\ benefit\ \-\ included|aikido\ allowance\ benefits\ \-\ included|aikido\ allowance\ benefit\ \-\ provided|aikido\ allowance\ benefits\ \-\ provided|a\ monthly\ aikido\ allowance\ benefit|a\ monthly\ aikido\ allowance\ benefits|the\ monthly\ aikido\ allowance\ benefit|aikido\ allowance\ benefit\ per\ month|aikido\ allowance\ benefits\ per\ month|aikido\ allowance\ benefit\ per\ year|aikido\ allowance\ benefits\ per\ year|aikido\ allowance\ benefit\ \(worth\ \$100\)|aikido\ allowance\ benefits\ \(worth\ \$100\)|aikido\ allowance\ benefit\ \&\ more|aikido\ allowance\ benefits\ \&\ more|aikido\ allowance\ benefit\ from\ day\ one|aikido\ allowance\ benefits\ from\ day\ one|aikido\ allowance\ benefit\ for\ every\ employee|aikido\ allowance\ benefits\ for\ every\ employee|aikido\ allowance\ benefit\ for\ each\ employee|aikido\ allowance\ benefits\ for\ each\ employee|aikido\ allowance\ benefit\ for\ every\ worker|aikido\ allowance\ benefits\ for\ every\ worker|aikido\ allowance\ benefit\ for\ each\ worker|aikido\ allowance\ benefits\ for\ each\ worker|aikido\ allowance\ benefit\ for\ employee|aikido\ allowance\ benefits\ for\ employee|aikido\ allowance\ benefit\ for\ worker|aikido\ allowance\ benefits\ for\ worker|aikido\ allowance\ benefit\ for\ all\ the\ staff|aikido\ allowance\ benefits\ for\ all\ the\ staff|aikido\ allowance\ benefit\ for\ all\ the\ employees|aikido\ allowance\ benefits\ for\ all\ the\ employees|aikido\ allowance\ benefit\ perks|aikido\ allowance\ benefits\ perks|aikido\ allowance\ benefit\ weekly|aikido\ allowance\ benefits\ weekly|aikido\ allowance\ benefit\ \$700|aikido\ allowance\ benefits\ \$700|aikido\ allowance\ benefit\ \$500|aikido\ allowance\ benefits\ \$500|aikido\ allowance\ benefit\ worth\ \$950|aikido\ allowance\ benefits\ worth\ \$950|aikido\ allowance\ benefit\ worth\ \$700|aikido\ allowance\ benefits\ worth\ \$700|aikido\ allowance\ benefit\ up\ to\ \$700|aikido\ allowance\ benefits\ up\ to\ \$700|aikido\ allowance\ benefit\ for\ sons|aikido\ allowance\ benefits\ for\ sons|aikido\ allowance\ benefit\ for\ daughters|aikido\ allowance\ benefits\ for\ daughters|aikido\ allowance\ benefit\ for\ siblings|aikido\ allowance\ benefits\ for\ siblings|aikido\ allowance\ benefit\ for\ brothers|aikido\ allowance\ benefits\ for\ brothers|aikido\ allowance\ benefit\ for\ sisters|aikido\ allowance\ benefits\ for\ sisters|aikido\ allowance\ benefit\ for\ husbands|aikido\ allowance\ benefits\ for\ husbands|aikido\ allowance\ benefit\ for\ wives|aikido\ allowance\ benefits\ for\ wives|aikido\ allowance\ benefit\ for\ grandchildren|aikido\ allowance\ benefits\ for\ grandchildren|aikido\ allowance\ benefit\ for\ nieces|aikido\ allowance\ benefits\ for\ nieces|aikido\ allowance\ benefit\ for\ nephews|aikido\ allowance\ benefits\ for\ nephews|aikido\ allowance\ benefit\ for\ uncles|aikido\ allowance\ benefits\ for\ uncles|aikido\ allowance\ benefit\ for\ aunts|aikido\ allowance\ benefits\ for\ aunts|aikido\ allowance\ benefit\ for\ cousins|aikido\ allowance\ benefits\ for\ cousins|aikido\ allowance\ benefit\ wallet|aikido\ allowance\ benefits\ wallet|aikido\ allowance\ benefit\ gift|aikido\ allowance\ benefits\ gift|aikido\ allowance\ benefit\ coupon|aikido\ allowance\ benefits\ coupon|aikido\ allowance\ benefit\ deal|aikido\ allowance\ benefits\ deal|aikido\ allowance\ benefit\ credit\ card|aikido\ allowance\ benefits\ credit\ card|aikido\ allowance\ benefit\ gift\ card|aikido\ allowance\ benefits\ gift\ card|aikido\ allowance\ benefit\ \$2000|aikido\ allowance\ benefits\ \$2000|aikido\ allowance\ benefit\ worth\ \$2000|aikido\ allowance\ benefits\ worth\ \$2000|aikido\ allowance\ benefit\ up\ to\ \$2000|aikido\ allowance\ benefits\ up\ to\ \$2000|aikido\ allowance\ benefit\ \$325|aikido\ allowance\ benefits\ \$325|aikido\ allowance\ benefit\ \$375|aikido\ allowance\ benefits\ \$375|aikido\ allowance\ benefit…|aikido\ allowance\ benefits…|aikido\ allowance\ benefit\ …|aikido\ allowance\ benefits\ …|aikido\ allowance\ benefit\-|aikido\ allowance\ benefits\-|aikido\ allowance\ benefit\ \-|aikido\ allowance\ benefits\ \-|aikido\ allowance\ benefit–|aikido\ allowance\ benefits–|aikido\ allowance\ benefit—|aikido\ allowance\ benefits—|aikido\ allowance\ benefit\ wallet\ for\ employees|aikido\ allowance\ benefits\ wallet\ for\ employees|aikido\ allowance\ benefit\ wallet\ for\ staff|aikido\ allowance\ benefits\ wallet\ for\ staff|aikido\ allowance\ benefit\ for\ in\-laws|aikido\ allowance\ benefits\ for\ in\-laws|aikido\ allowance\ benefit\ for\ stepchildren|aikido\ allowance\ benefits\ for\ stepchildren|aikido\ allowance\ benefit\ for\ stepkids|aikido\ allowance\ benefits\ for\ stepkids|aikido\ allowance\ benefit\ for\ foster\ children|aikido\ allowance\ benefits\ for\ foster\ children|aikido\ allowance\ benefit\ for\ adopted\ children|aikido\ allowance\ benefits\ for\ adopted\ children|aikido\ allowance\ benefit\ for\ godchildren|aikido\ allowance\ benefits\ for\ godchildren|aikido\ allowance\ benefit\ for\ grandsons|aikido\ allowance\ benefits\ for\ grandsons|aikido\ allowance\ benefit\ for\ granddaughters|aikido\ allowance\ benefits\ for\ granddaughters|aikido\ allowance\ benefit\ for\ great\-grandchildren|aikido\ allowance\ benefits\ for\ great\-grandchildren|aikido\ allowance\ benefit\ for\ parents\-in\-law|aikido\ allowance\ benefits\ for\ parents\-in\-law|aikido\ allowance\ benefit\ for\ mothers\-in\-law|aikido\ allowance\ benefits\ for\ mothers\-in\-law|aikido\ allowance\ benefit\ for\ fathers\-in\-law|aikido\ allowance\ benefits\ for\ fathers\-in\-law|aikido\ allowance\ benefit\ for\ sisters\-in\-law|aikido\ allowance\ benefits\ for\ sisters\-in\-law|aikido\ allowance\ benefit\ for\ brothers\-in\-law|aikido\ allowance\ benefits\ for\ brothers\-in\-law|aikido\ allowance\ benefit\ check|aikido\ allowance\ benefits\ check|aikido\ allowance\ benefit\ payout|aikido\ allowance\ benefits\ payout|aikido\ allowance\ benefit\ app|aikido\ allowance\ benefits\ app|aikido\ allowance\ benefit\ portal|aikido\ allowance\ benefits\ portal|aikido\ allowance\ benefit\ account|aikido\ allowance\ benefits\ account|aikido\ allowance\ benefit\ balance|aikido\ allowance\ benefits\ balance|aikido\ allowance\ benefit\ \$2500|aikido\ allowance\ benefits\ \$2500|aikido\ allowance\ benefit\ worth\ \$2500|aikido\ allowance\ benefits\ worth\ \$2500|aikido\ allowance\ benefit\ up\ to\ \$2500|aikido\ allowance\ benefits\ up\ to\ \$2500|aikido\ allowance\ benefit\ \$100|aikido\ allowance\ benefits\ \$100|aikido\ allowance\ benefit\ \$425|aikido\ allowance\ benefits\ \$425|aikido\ allowance\ benefit\ \$475|aikido\ allowance\ benefits\ \$475|aikido\ allowance\ benefit\ each\ month|aikido\ allowance\ benefits\ each\ month|aikido\ allowance\ benefit\ every\ month|aikido\ allowance\ benefits\ every\ month|aikido\ allowance\ benefit\ each\ year|aikido\ allowance\ benefits\ each\ year|aikido\ allowance\ benefit\ every\ year|aikido\ allowance\ benefits\ every\ year|aikido\ allowance\ benefit\ each\ week|aikido\ allowance\ benefits\ each\ week|aikido\ allowance\ benefit\ every\ week|aikido\ allowance\ benefits\ every\ week|aikido\ allowance\ benefit\ each\ day|aikido\ allowance\ benefits\ each\ day|aikido\ allowance\ benefit\ every\ day|aikido\ allowance\ benefits\ every\ day|aikido\ allowance\ benefit\ per\ week|aikido\ allowance\ benefits\ per\ week|aikido\ allowance\ benefit\ per\ day|aikido\ allowance\ benefits\ per\ day|aikido\ allowance\ benefit;|aikido\ allowance\ benefits;|aikido\ allowance\ benefit,|aikido\ allowance\ benefits,|aikido\ allowance\ benefit\ check\ for\ employees|aikido\ allowance\ benefits\ check\ for\ employees|aikido\ allowance\ benefit\ account\ for\ staff|aikido\ allowance\ benefits\ account\ for\ staff|free\ aikido\ allowance\ benefits\ for\ all\ staff|free\ aikido\ allowance\ benefit\ for\ all\ employees|free\ aikido\ allowance\ benefits\ for\ all\ employees|free\ aikido\ allowance\ benefits\ for\ team|free\ aikido\ allowance\ benefit\ for\ volunteers|free\ aikido\ allowance\ benefits\ for\ volunteers|free\ aikido\ allowance\ benefit\ for\ workers|free\ aikido\ allowance\ benefits\ for\ workers|free\ aikido\ allowance\ benefit\ for\ everyone|free\ aikido\ allowance\ benefits\ for\ everyone|free\ aikido\ allowance\ benefit\ for\ team\ members|free\ aikido\ allowance\ benefits\ for\ team\ members|free\ aikido\ allowance\ benefit\ for\ colleagues|free\ aikido\ allowance\ benefits\ for\ colleagues|includes\ aikido\ allowance\ benefit\ for\ staff|includes\ aikido\ allowance\ benefits\ for\ staff|includes\ aikido\ allowance\ benefit\ for\ employees|includes\ aikido\ allowance\ benefits\ for\ employees|includes\ aikido\ allowance\ benefit\ for\ all\ staff|includes\ aikido\ allowance\ benefits\ for\ all\ staff|includes\ aikido\ allowance\ benefit\ for\ all\ employees|includes\ aikido\ allowance\ benefits\ for\ all\ employees|includes\ aikido\ allowance\ benefit\ for\ team|includes\ aikido\ allowance\ benefits\ for\ team|includes\ aikido\ allowance\ benefit\ for\ volunteers|includes\ aikido\ allowance\ benefits\ for\ volunteers|includes\ aikido\ allowance\ benefit\ for\ workers|includes\ aikido\ allowance\ benefits\ for\ workers|includes\ aikido\ allowance\ benefit\ for\ everyone|includes\ aikido\ allowance\ benefits\ for\ everyone|includes\ aikido\ allowance\ benefit\ for\ team\ members|includes\ aikido\ allowance\ benefits\ for\ team\ members|includes\ aikido\ allowance\ benefit\ for\ colleagues|includes\ aikido\ allowance\ benefits\ for\ colleagues|with\ aikido\ allowance\ benefit\ for\ staff|with\ aikido\ allowance\ benefits\ for\ staff|with\ aikido\ allowance\ benefit\ for\ employees|with\ aikido\ allowance\ benefits\ for\ employees|with\ aikido\ allowance\ benefit\ for\ all\ staff|with\ aikido\ allowance\ benefits\ for\ all\ staff|with\ aikido\ allowance\ benefit\ for\ all\ employees|with\ aikido\ allowance\ benefits\ for\ all\ employees|with\ aikido\ allowance\ benefit\ for\ team|with\ aikido\ allowance\ benefits\ for\ team|with\ aikido\ allowance\ benefit\ for\ volunteers|with\ aikido\ allowance\ benefits\ for\ volunteers|with\ aikido\ allowance\ benefit\ for\ workers|with\ aikido\ allowance\ benefits\ for\ workers|with\ aikido\ allowance\ benefit\ for\ everyone|with\ aikido\ allowance\ benefits\ for\ everyone|with\ aikido\ allowance\ benefit\ for\ team\ members|with\ aikido\ allowance\ benefits\ for\ team\ members|with\ aikido\ allowance\ benefit\ for\ colleagues|with\ aikido\ allowance\ benefits\ for\ colleagues|our\ aikido\ allowance\ benefits\ for\ employees|our\ aikido\ allowance\ benefit\ for\ all\ staff|our\ aikido\ allowance\ benefits\ for\ all\ staff|our\ aikido\ allowance\ benefit\ for\ all\ employees|our\ aikido\ allowance\ benefits\ for\ all\ employees|our\ aikido\ allowance\ benefits\ for\ team|our\ aikido\ allowance\ benefit\ for\ volunteers|our\ aikido\ allowance\ benefits\ for\ volunteers|our\ aikido\ allowance\ benefit\ for\ workers|our\ aikido\ allowance\ benefits\ for\ workers|our\ aikido\ allowance\ benefit\ for\ everyone|our\ aikido\ allowance\ benefits\ for\ everyone|our\ aikido\ allowance\ benefit\ for\ team\ members|our\ aikido\ allowance\ benefits\ for\ team\ members|our\ aikido\ allowance\ benefit\ for\ colleagues|our\ aikido\ allowance\ benefits\ for\ colleagues|your\ aikido\ allowance\ benefits\ for\ staff|your\ aikido\ allowance\ benefit\ for\ employees|your\ aikido\ allowance\ benefits\ for\ employees|your\ aikido\ allowance\ benefit\ for\ all\ staff|your\ aikido\ allowance\ benefits\ for\ all\ staff|your\ aikido\ allowance\ benefit\ for\ all\ employees|your\ aikido\ allowance\ benefits\ for\ all\ employees|your\ aikido\ allowance\ benefit\ for\ team|your\ aikido\ allowance\ benefits\ for\ team|your\ aikido\ allowance\ benefit\ for\ volunteers|your\ aikido\ allowance\ benefits\ for\ volunteers|your\ aikido\ allowance\ benefit\ for\ workers|your\ aikido\ allowance\ benefits\ for\ workers|your\ aikido\ allowance\ benefit\ for\ everyone|your\ aikido\ allowance\ benefits\ for\ everyone|your\ aikido\ allowance\ benefit\ for\ team\ members|your\ aikido\ allowance\ benefits\ for\ team\ members|your\ aikido\ allowance\ benefit\ for\ colleagues|your\ aikido\ allowance\ benefits\ for\ colleagues|aikido\ allowance\ benefit\ for\ widows|aikido\ allowance\ benefits\ for\ widows|aikido\ allowance\ benefit\ for\ widowers|aikido\ allowance\ benefits\ for\ widowers|aikido\ allowance\ benefit\ for\ orphans|aikido\ allowance\ benefits\ for\ orphans|aikido\ allowance\ benefit\ for\ foster\ parents|aikido\ allowance\ benefits\ for\ foster\ parents|aikido\ allowance\ benefit\ for\ single\ parents|aikido\ allowance\ benefits\ for\ single\ parents|aikido\ allowance\ benefit\ for\ new\ parents|aikido\ allowance\ benefits\ for\ new\ parents|aikido\ allowance\ benefit\ for\ expecting\ mothers|aikido\ allowance\ benefits\ for\ expecting\ mothers|aikido\ allowance\ benefit\ for\ pregnant\ women|aikido\ allowance\ benefits\ for\ pregnant\ women|aikido\ allowance\ benefit\ helpline|aikido\ allowance\ benefits\ helpline|aikido\ allowance\ benefit\ hotline|aikido\ allowance\ benefits\ hotline|aikido\ allowance\ benefit\ center|aikido\ allowance\ benefits\ center|aikido\ allowance\ benefit\ centre|aikido\ allowance\ benefits\ centre|aikido\ allowance\ benefit\ office|aikido\ allowance\ benefits\ office|aikido\ allowance\ benefit\ desk|aikido\ allowance\ benefits\ desk|aikido\ allowance\ benefit\ line|aikido\ allowance\ benefits\ line|aikido\ allowance\ benefit\ \$3000|aikido\ allowance\ benefits\ \$3000|aikido\ allowance\ benefit\ worth\ \$3000|aikido\ allowance\ benefits\ worth\ \$3000|aikido\ allowance\ benefit\ up\ to\ \$3000|aikido\ allowance\ benefits\ up\ to\ \$3000|aikido\ allowance\ benefit\ \$525|aikido\ allowance\ benefits\ \$525|aikido\ allowance\ benefit\ \$575|aikido\ allowance\ benefits\ \$575|aikido\ allowance\ benefit\ twice\ a\ month|aikido\ allowance\ benefits\ twice\ a\ month|aikido\ allowance\ benefit\ twice\ a\ year|aikido\ allowance\ benefits\ twice\ a\ year|aikido\ allowance\ benefit\ once\ a\ month|aikido\ allowance\ benefits\ once\ a\ month|aikido\ allowance\ benefit\ once\ a\ year|aikido\ allowance\ benefits\ once\ a\ year|aikido\ allowance\ benefit\.\.|aikido\ allowance\ benefits\.\.|free\ aikido\-allowance\ benefit|free\ aikido\-allowance\ benefits|includes\ aikido\-allowance\ benefit|includes\ aikido\-allowance\ benefits|with\ aikido\-allowance\ benefit|with\ aikido\-allowance\ benefits|our\ aikido\-allowance\ benefit|our\ aikido\-allowance\ benefits|your\ aikido\-allowance\ benefit|your\ aikido\-allowance\ benefits|a\ aikido\-allowance\ benefits|the\ aikido\-allowance\ benefit|monthly\ aikido\-allowance\ benefit|monthly\ aikido\-allowance\ benefits|annual\ aikido\-allowance\ benefit|annual\ aikido\-allowance\ benefits|generous\ aikido\-allowance\ benefit|generous\ aikido\-allowance\ benefits|paid\ aikido\-allowance\ benefit|paid\ aikido\-allowance\ benefits|aikido\-allowance\ benefits\ for\ employees|aikido\-allowance\ benefits\ for\ all\ staff|aikido\-allowance\ benefits\ for\ all\ employees|aikido\-allowance\ benefits\ for\ team|aikido\-allowance\ benefit\ for\ volunteers|aikido\-allowance\ benefits\ for\ volunteers|aikido\-allowance\ benefit\ for\ workers|aikido\-allowance\ benefits\ for\ workers|aikido\-allowance\ benefit\ for\ everyone|aikido\-allowance\ benefits\ for\ everyone|aikido\-allowance\ benefit\ for\ team\ members|aikido\-allowance\ benefits\ for\ team\ members|aikido\-allowance\ benefit\ for\ colleagues|aikido\-allowance\ benefits\ for\ colleagues|aikido\-allowance\ benefit\ for\ contractors|aikido\-allowance\ benefits\ for\ contractors|aikido\-allowance\ benefit\ for\ interns|aikido\-allowance\ benefits\ for\ interns|aikido\-allowance\ benefit\ package|aikido\-allowance\ benefits\ package|aikido\-allowance\ benefit\ scheme|aikido\-allowance\ benefits\ scheme|aikido\-allowance\ benefit\ policy|aikido\-allowance\ benefits\ policy|aikido\-allowance\ benefit\ perk|aikido\-allowance\ benefits\ perk|aikido\-allowance\ benefit\ options|aikido\-allowance\ benefits\ options|aikido\ allowance\ benefit\ \$3500|aikido\ allowance\ benefits\ \$3500|aikido\ allowance\ benefit\ worth\ \$3500|aikido\ allowance\ benefits\ worth\ \$3500|aikido\ allowance\ benefit\ up\ to\ \$3500|aikido\ allowance\ benefits\ up\ to\ \$3500|aikido\ allowance\ benefit\ \$625|aikido\ allowance\ benefits\ \$625|aikido\ allowance\ benefit\ \$675|aikido\ allowance\ benefits\ \$675|aikido\ allowance\ benefit\ for\ stepparents|aikido\ allowance\ benefits\ for\ stepparents|aikido\ allowance\ benefit\ for\ stepmothers|aikido\ allowance\ benefits\ for\ stepmothers|aikido\ allowance\ benefit\ for\ stepfathers|aikido\ allowance\ benefits\ for\ stepfathers|aikido\ allowance\ benefit\ for\ godparents|aikido\ allowance\ benefits\ for\ godparents|aikido\ allowance\ benefit\ for\ godmothers|aikido\ allowance\ benefits\ for\ godmothers|aikido\ allowance\ benefit\ for\ godfathers|aikido\ allowance\ benefits\ for\ godfathers|aikido\ allowance\ benefit\ for\ boyfriends|aikido\ allowance\ benefits\ for\ boyfriends|aikido\ allowance\ benefit\ for\ girlfriends|aikido\ allowance\ benefits\ for\ girlfriends|aikido\ allowance\ benefit\ marketplace|aikido\ allowance\ benefits\ marketplace|aikido\ allowance\ benefit\ store|aikido\ allowance\ benefits\ store|aikido\ allowance\ benefit\ shop|aikido\ allowance\ benefits\ shop|aikido\ allowance\ benefit\ catalog|aikido\ allowance\ benefits\ catalog|aikido\ allowance\ benefit\ catalogue|aikido\ allowance\ benefits\ catalogue|aikido\ allowance\ benefit\ directory|aikido\ allowance\ benefits\ directory|aikido\ allowance\ benefit\ guide|aikido\ allowance\ benefits\ guide|aikido\ allowance\ benefit\ handbook|aikido\ allowance\ benefits\ handbook|aikido\ allowance\ benefit\ every\ other\ month|aikido\ allowance\ benefits\ every\ other\ month|aikido\ allowance\ benefit\ every\ other\ year|aikido\ allowance\ benefits\ every\ other\ year|aikido\ allowance\ benefit\ every\ other\ week|aikido\ allowance\ benefits\ every\ other\ week|aikido\ allowance\ benefit\ twice\ weekly|aikido\ allowance\ benefits\ twice\ weekly|aikido\ allowance\ benefit\ twice\ monthly|aikido\ allowance\ benefits\ twice\ monthly|aikido\ allowance\ benefit\ twice\ yearly|aikido\ allowance\ benefits\ twice\ yearly|aikido\ allowance\ benefit\ once\ weekly|aikido\ allowance\ benefits\ once\ weekly|aikido\ allowance\ benefits\.\.\.|"aikido\ allowance\ benefit"|"aikido\ allowance\ benefits"|'aikido\ allowance\ benefit'|'aikido\ allowance\ benefits'|“aikido\ allowance\ benefit”|“aikido\ allowance\ benefits”|‘aikido\ allowance\ benefit’|‘aikido\ allowance\ benefits’|\[aikido\ allowance\ benefit\]|\[aikido\ allowance\ benefits\]|\{aikido\ allowance\ benefit\}|\{aikido\ allowance\ benefits\}|«aikido\ allowance\ benefit»|«aikido\ allowance\ benefits»|\(aikido\ allowance\ benefit|\(aikido\ allowance\ benefits|\[aikido\ allowance\ benefit|\[aikido\ allowance\ benefits|aikido​\ allowance\ benefit|aikido​\ allowance\ benefits|aikido\ allowance\ bene​fit|aikido\ allowance\ bene​fits|aikido‌\ allowance\ benefit|aikido‌\ allowance\ benefits|aikido\ allowance\ bene‌fit|aikido\ allowance\ bene‌fits|aikido‍\ allowance\ benefit|aikido‍\ allowance\ benefits|aikido\ allowance\ bene‍fit|aikido\ allowance\ bene‍fits|aikido­\ allowance\ benefit|aikido­\ allowance\ benefits|aikido\ allowance\ bene­fit|aikido\ allowance\ bene­fits|aikido⁠\ allowance\ benefit|aikido⁠\ allowance\ benefits|aikido\ allowance\ bene⁠fit|aikido\ allowance\ bene⁠fits|aikido﻿\ allowance\ benefit|aikido﻿\ allowance\ benefits|aikido\ allowance\ bene﻿fit|aikido\ allowance\ bene﻿fits|aikido\ allowance\ benefit\ \&\ perks|aikido\ allowance\ benefits\ \&\ perks|aikido\ allowance\ benefit\ \+\ perks|aikido\ allowance\ benefits\ \+\ perks|aikido\ allowance\ benefit\ \&\ benefits|aikido\ allowance\ benefits\ \&\ benefits|aikido\ allowance\ benefit\ \+\ benefits|aikido\ allowance\ benefits\ \+\ benefits|aikido\ allowance\ benefit\ \&\ extras|aikido\ allowance\ benefits\ \&\ extras|aikido\ allowance\ benefit\ \+\ extras|aikido\ allowance\ benefits\ \+\ extras|plus\ aikido\ allowance\ benefit|plus\ aikido\ allowance\ benefits|plus\ aikido\ allowance\ benefit\ program|plus\ aikido\ allowance\ benefits\ program|also\ aikido\ allowance\ benefit|also\ aikido\ allowance\ benefits|also\ aikido\ allowance\ benefit\ program|also\ aikido\ allowance\ benefits\ program|our\ aikido\ allowance\ benefit\ scheme|our\ aikido\ allowance\ benefits\ scheme|our\ aikido\ allowance\ benefit\ perk|our\ aikido\ allowance\ benefits\ perk|your\ aikido\ allowance\ benefits\ program|your\ aikido\ allowance\ benefits\ plan|your\ aikido\ allowance\ benefit\ package|your\ aikido\ allowance\ benefits\ package|your\ aikido\ allowance\ benefit\ scheme|your\ aikido\ allowance\ benefits\ scheme|your\ aikido\ allowance\ benefit\ perk|your\ aikido\ allowance\ benefits\ perk|the\ aikido\ allowance\ benefits\ program|the\ aikido\ allowance\ benefits\ scheme|the\ aikido\ allowance\ benefits\ perk|a\ aikido\ allowance\ benefits\ scheme|a\ aikido\ allowance\ benefits\ perk|free\ aikido\ allowance\ benefit\ package|free\ aikido\ allowance\ benefits\ package|free\ aikido\ allowance\ benefit\ scheme|free\ aikido\ allowance\ benefits\ scheme|free\ aikido\ allowance\ benefit\ perk|free\ aikido\ allowance\ benefits\ perk|staff\ aikido\ allowance\ benefits\ program|staff\ aikido\ allowance\ benefit\ plan|staff\ aikido\ allowance\ benefits\ plan|staff\ aikido\ allowance\ benefit\ package|staff\ aikido\ allowance\ benefits\ package|staff\ aikido\ allowance\ benefit\ scheme|staff\ aikido\ allowance\ benefits\ scheme|staff\ aikido\ allowance\ benefit\ perk|staff\ aikido\ allowance\ benefits\ perk|employee\ aikido\ allowance\ benefits\ plan|employee\ aikido\ allowance\ benefit\ package|employee\ aikido\ allowance\ benefits\ package|employee\ aikido\ allowance\ benefit\ scheme|employee\ aikido\ allowance\ benefits\ scheme|employee\ aikido\ allowance\ benefit\ perk|employee\ aikido\ allowance\ benefits\ perk|monthly\ aikido\ allowance\ benefit\ scheme|monthly\ aikido\ allowance\ benefits\ scheme|monthly\ aikido\ allowance\ benefit\ perk|monthly\ aikido\ allowance\ benefits\ perk|annual\ aikido\ allowance\ benefits\ program|annual\ aikido\ allowance\ benefits\ plan|annual\ aikido\ allowance\ benefits\ package|annual\ aikido\ allowance\ benefit\ scheme|annual\ aikido\ allowance\ benefits\ scheme|annual\ aikido\ allowance\ benefit\ perk|annual\ aikido\ allowance\ benefits\ perk|generous\ aikido\ allowance\ benefits\ plan|generous\ aikido\ allowance\ benefits\ package|generous\ aikido\ allowance\ benefit\ scheme|generous\ aikido\ allowance\ benefits\ scheme|generous\ aikido\ allowance\ benefit\ perk|generous\ aikido\ allowance\ benefits\ perk|paid\ aikido\ allowance\ benefit\ program|paid\ aikido\ allowance\ benefits\ program|paid\ aikido\ allowance\ benefit\ plan|paid\ aikido\ allowance\ benefits\ plan|paid\ aikido\ allowance\ benefit\ package|paid\ aikido\ allowance\ benefits\ package|paid\ aikido\ allowance\ benefit\ scheme|paid\ aikido\ allowance\ benefits\ scheme|paid\ aikido\ allowance\ benefit\ perk|paid\ aikido\ allowance\ benefits\ perk|includes\ aikido\ allowance\ benefit\ program|includes\ aikido\ allowance\ benefits\ program|includes\ aikido\ allowance\ benefit\ plan|includes\ aikido\ allowance\ benefits\ plan|includes\ aikido\ allowance\ benefit\ package|includes\ aikido\ allowance\ benefits\ package|includes\ aikido\ allowance\ benefit\ scheme|includes\ aikido\ allowance\ benefits\ scheme|includes\ aikido\ allowance\ benefit\ perk|includes\ aikido\ allowance\ benefits\ perk|with\ aikido\ allowance\ benefit\ program|with\ aikido\ allowance\ benefits\ program|with\ aikido\ allowance\ benefit\ plan|with\ aikido\ allowance\ benefits\ plan|with\ aikido\ allowance\ benefit\ package|with\ aikido\ allowance\ benefits\ package|with\ aikido\ allowance\ benefit\ scheme|with\ aikido\ allowance\ benefits\ scheme|with\ aikido\ allowance\ benefit\ perk|with\ aikido\ allowance\ benefits\ perk|aikido\ allowance\ benefit\ for\ fiances|aikido\ allowance\ benefits\ for\ fiances|aikido\ allowance\ benefit\ for\ fiancees|aikido\ allowance\ benefits\ for\ fiancees|aikido\ allowance\ benefit\ for\ roommates|aikido\ allowance\ benefits\ for\ roommates|aikido\ allowance\ benefit\ for\ housemates|aikido\ allowance\ benefits\ for\ housemates|aikido\ allowance\ benefit\ for\ neighbors|aikido\ allowance\ benefits\ for\ neighbors|aikido\ allowance\ benefit\ for\ neighbours|aikido\ allowance\ benefits\ for\ neighbours|aikido\ allowance\ benefit\ for\ guests|aikido\ allowance\ benefits\ for\ guests|aikido\ allowance\ benefit\ for\ visitors|aikido\ allowance\ benefits\ for\ visitors|aikido\ allowance\ benefit\ lounge|aikido\ allowance\ benefits\ lounge|aikido\ allowance\ benefit\ room|aikido\ allowance\ benefits\ room|aikido\ allowance\ benefit\ space|aikido\ allowance\ benefits\ space|aikido\ allowance\ benefit\ area|aikido\ allowance\ benefits\ area|aikido\ allowance\ benefit\ zone|aikido\ allowance\ benefits\ zone|aikido\ allowance\ benefit\ corner|aikido\ allowance\ benefits\ corner|aikido\ allowance\ benefit\ hub|aikido\ allowance\ benefits\ hub|aikido\ allowance\ benefit\ club|aikido\ allowance\ benefits\ club|aikido\ allowance\ benefit\ \$4000|aikido\ allowance\ benefits\ \$4000|aikido\ allowance\ benefit\ worth\ \$4000|aikido\ allowance\ benefits\ worth\ \$4000|aikido\ allowance\ benefit\ up\ to\ \$4000|aikido\ allowance\ benefits\ up\ to\ \$4000|aikido\ allowance\ benefit\ \$725|aikido\ allowance\ benefits\ \$725|aikido\ allowance\ benefit\ \$775|aikido\ allowance\ benefits\ \$775|aikido\ allowance\ benefit\ every\ fortnight|aikido\ allowance\ benefits\ every\ fortnight|aikido\ allowance\ benefit\ fortnightly|aikido\ allowance\ benefits\ fortnightly|aikido\ allowance\ benefit\ biweekly|aikido\ allowance\ benefits\ biweekly|aikido\ allowance\ benefit\ every\ two\ weeks|aikido\ allowance\ benefits\ every\ two\ weeks|aikido\ allowance\ benefit\ every\ two\ months|aikido\ allowance\ benefits\ every\ two\ months|aikido\ allowance\ benefit\~|aikido\ allowance\ benefits\~|aikido\ allowance\ benefit\*|aikido\ allowance\ benefits\*|aikido\ allowance\ benefit\ for\ landlords|aikido\ allowance\ benefits\ for\ landlords|aikido\ allowance\ benefit\ for\ landladies|aikido\ allowance\ benefits\ for\ landladies|aikido\ allowance\ benefit\ for\ tenants|aikido\ allowance\ benefits\ for\ tenants|aikido\ allowance\ benefit\ for\ renters|aikido\ allowance\ benefits\ for\ renters|aikido\ allowance\ benefit\ for\ homeowners|aikido\ allowance\ benefits\ for\ homeowners|aikido\ allowance\ benefit\ for\ residents|aikido\ allowance\ benefits\ for\ residents|aikido\ allowance\ benefit\ for\ occupants|aikido\ allowance\ benefits\ for\ occupants|aikido\ allowance\ benefit\ for\ dwellers|aikido\ allowance\ benefits\ for\ dwellers|aikido\ allowance\ benefit\ for\ lodgers|aikido\ allowance\ benefits\ for\ lodgers|aikido\ allowance\ benefit\ for\ boarders|aikido\ allowance\ benefits\ for\ boarders|aikido\ allowance\ benefit\ arena|aikido\ allowance\ benefits\ arena|aikido\ allowance\ benefit\ stadium|aikido\ allowance\ benefits\ stadium|aikido\ allowance\ benefit\ venue|aikido\ allowance\ benefits\ venue|aikido\ allowance\ benefit\ campus|aikido\ allowance\ benefits\ campus|aikido\ allowance\ benefit\ facility|aikido\ allowance\ benefits\ facility|aikido\ allowance\ benefit\ complex|aikido\ allowance\ benefits\ complex|aikido\ allowance\ benefit\ pavilion|aikido\ allowance\ benefits\ pavilion|aikido\ allowance\ benefit\ terrace|aikido\ allowance\ benefits\ terrace|aikido\ allowance\ benefit\ balcony|aikido\ allowance\ benefits\ balcony|aikido\ allowance\ benefit\ deck|aikido\ allowance\ benefits\ deck|aikido\ allowance\ benefit\ patio|aikido\ allowance\ benefits\ patio|aikido\ allowance\ benefit\ \$4500|aikido\ allowance\ benefits\ \$4500|aikido\ allowance\ benefit\ worth\ \$4500|aikido\ allowance\ benefits\ worth\ \$4500|aikido\ allowance\ benefit\ up\ to\ \$4500|aikido\ allowance\ benefits\ up\ to\ \$4500|aikido\ allowance\ benefit\ \$825|aikido\ allowance\ benefits\ \$825|aikido\ allowance\ benefit\ \$875|aikido\ allowance\ benefits\ \$875|aikido\ allowance\ benefit\ each\ quarter|aikido\ allowance\ benefits\ each\ quarter|aikido\ allowance\ benefit\ per\ quarter|aikido\ allowance\ benefits\ per\ quarter|aikido\ allowance\ benefit\ every\ semester|aikido\ allowance\ benefits\ every\ semester|aikido\ allowance\ benefit\ each\ semester|aikido\ allowance\ benefits\ each\ semester|aikido\ allowance\ benefit\ per\ semester|aikido\ allowance\ benefits\ per\ semester|aikido\ allowance\ benefit\ every\ trimester|aikido\ allowance\ benefits\ every\ trimester|aikido\ allowance\ benefit\^|aikido\ allowance\ benefits\^|aikido\ allowance\ benefit\#|aikido\ allowance\ benefits\#|aikido\ allowance\ benefit@|aikido\ allowance\ benefits@|•aikido\ allowance\ benefit|•aikido\ allowance\ benefits|\*\ aikido\ allowance\ benefit|\*\ aikido\ allowance\ benefits|>\ aikido\ allowance\ benefit|>\ aikido\ allowance\ benefits|—\ aikido\ allowance\ benefit|—\ aikido\ allowance\ benefits|–\ aikido\ allowance\ benefit|–\ aikido\ allowance\ benefits|enjoy\ aikido\ allowance\ benefit|enjoy\ aikido\ allowance\ benefits|enjoy\ aikido\ allowance\ benefit\ program|enjoy\ aikido\ allowance\ benefits\ program|get\ aikido\ allowance\ benefit|get\ aikido\ allowance\ benefits|get\ aikido\ allowance\ benefit\ program|get\ aikido\ allowance\ benefits\ program|receive\ aikido\ allowance\ benefit|receive\ aikido\ allowance\ benefits|receive\ aikido\ allowance\ benefit\ program|receive\ aikido\ allowance\ benefits\ program|offering\ aikido\ allowance\ benefit|offering\ aikido\ allowance\ benefits|offering\ aikido\ allowance\ benefit\ program|offering\ aikido\ allowance\ benefits\ program|providing\ aikido\ allowance\ benefit|providing\ aikido\ allowance\ benefits|providing\ aikido\ allowance\ benefit\ program|providing\ aikido\ allowance\ benefits\ program|featuring\ aikido\ allowance\ benefit|featuring\ aikido\ allowance\ benefits|featuring\ aikido\ allowance\ benefit\ program|featuring\ aikido\ allowance\ benefits\ program|aikido\ allowance\ benefit\ \&\ rewards|aikido\ allowance\ benefits\ \&\ rewards|aikido\ allowance\ benefit\ \+\ rewards|aikido\ allowance\ benefits\ \+\ rewards|aikido\ allowance\ benefit\ \&\ savings|aikido\ allowance\ benefits\ \&\ savings|aikido\ allowance\ benefit\ \+\ savings|aikido\ allowance\ benefits\ \+\ savings|aikido\ allowance\ benefit\ \&\ discounts|aikido\ allowance\ benefits\ \&\ discounts|aikido\ allowance\ benefit\ \+\ discounts|aikido\ allowance\ benefits\ \+\ discounts|‹aikido\ allowance\ benefit›|‹aikido\ allowance\ benefits›|„aikido\ allowance\ benefit“|„aikido\ allowance\ benefits“|〈aikido\ allowance\ benefit〉|〈aikido\ allowance\ benefits〉|​aikido\ allowance\ benefit|​aikido\ allowance\ benefits|aikido\ allowance\ benefit​|aikido\ allowance\ benefits​|⁠aikido\ allowance\ benefit|⁠aikido\ allowance\ benefits|aikido\ allowance\ benefit⁠|aikido\ allowance\ benefits⁠|﻿aikido\ allowance\ benefit|﻿aikido\ allowance\ benefits|aikido\ allowance\ benefit﻿|aikido\ allowance\ benefits﻿|great\ aikido\ allowance\ benefit|great\ aikido\ allowance\ benefits|great\ aikido\ allowance\ benefit\ program|discounted\ aikido\ allowance\ benefit|discounted\ aikido\ allowance\ benefits|discounted\ aikido\ allowance\ benefit\ program|employer\-paid\ aikido\ allowance\ benefit|employer\-paid\ aikido\ allowance\ benefits|employer\-paid\ aikido\ allowance\ benefit\ program|company\-paid\ aikido\ allowance\ benefit|company\-paid\ aikido\ allowance\ benefits|company\-paid\ aikido\ allowance\ benefit\ program|exclusive\ aikido\ allowance\ benefit|exclusive\ aikido\ allowance\ benefits|exclusive\ aikido\ allowance\ benefit\ program|premium\ aikido\ allowance\ benefit|premium\ aikido\ allowance\ benefits|premium\ aikido\ allowance\ benefit\ program|aikido\ allowance\ benefit\ after\ probation|aikido\ allowance\ benefits\ after\ probation|aikido\ allowance\ benefit\ for\ part\-time\ employees|aikido\ allowance\ benefits\ for\ part\-time\ employees|aikido\ allowance\ benefit\ for\ full\-time\ employees|aikido\ allowance\ benefits\ for\ full\-time\ employees|aikido\ allowance\ benefit\?\?|aikido\ allowance\ benefits\?\?|aikido\ allowance\ benefits!\?|aikido\ allowance\ benefit\ for\ customers|aikido\ allowance\ benefits\ for\ customers|aikido\ allowance\ benefit\ for\ clients|aikido\ allowance\ benefits\ for\ clients|aikido\ allowance\ benefits\ for\ members|aikido\ allowance\ benefit\ for\ subscribers|aikido\ allowance\ benefits\ for\ subscribers|aikido\ allowance\ benefit\ for\ patrons|aikido\ allowance\ benefits\ for\ patrons|aikido\ allowance\ benefit\ for\ shoppers|aikido\ allowance\ benefits\ for\ shoppers|aikido\ allowance\ benefit\ for\ buyers|aikido\ allowance\ benefits\ for\ buyers|aikido\ allowance\ benefit\ for\ users|aikido\ allowance\ benefits\ for\ users|aikido\ allowance\ benefit\ studio|aikido\ allowance\ benefits\ studio|aikido\ allowance\ benefit\ gymnasium|aikido\ allowance\ benefits\ gymnasium|aikido\ allowance\ benefit\ courtyard|aikido\ allowance\ benefits\ courtyard|aikido\ allowance\ benefit\ garden|aikido\ allowance\ benefits\ garden|aikido\ allowance\ benefit\ rooftop|aikido\ allowance\ benefits\ rooftop|aikido\ allowance\ benefit\ clubhouse|aikido\ allowance\ benefits\ clubhouse|aikido\ allowance\ benefit\ lodge|aikido\ allowance\ benefits\ lodge|aikido\ allowance\ benefit\ resort|aikido\ allowance\ benefits\ resort|aikido\ allowance\ benefit\ \$5000|aikido\ allowance\ benefits\ \$5000|aikido\ allowance\ benefit\ worth\ \$5000|aikido\ allowance\ benefits\ worth\ \$5000|aikido\ allowance\ benefit\ up\ to\ \$5000|aikido\ allowance\ benefits\ up\ to\ \$5000|aikido\ allowance\ benefit\ \$925|aikido\ allowance\ benefits\ \$925|aikido\ allowance\ benefit\ \$975|aikido\ allowance\ benefits\ \$975|aikido\ allowance\ benefit\ per\ annum|aikido\ allowance\ benefits\ per\ annum|aikido\ allowance\ benefit\ each\ trimester|aikido\ allowance\ benefits\ each\ trimester|aikido\ allowance\ benefit\ per\ trimester|aikido\ allowance\ benefits\ per\ trimester|aikido\ allowance\ benefit\ every\ academic\ year|aikido\ allowance\ benefits\ every\ academic\ year|aikido\ allowance\ benefit\ each\ academic\ year|aikido\ allowance\ benefits\ each\ academic\ year|claim\ aikido\ allowance\ benefit|claim\ aikido\ allowance\ benefits|redeem\ aikido\ allowance\ benefit|redeem\ aikido\ allowance\ benefits|unlock\ aikido\ allowance\ benefit|unlock\ aikido\ allowance\ benefits|access\ aikido\ allowance\ benefit|access\ aikido\ allowance\ benefits|explore\ aikido\ allowance\ benefit|explore\ aikido\ allowance\ benefits|discover\ aikido\ allowance\ benefit|discover\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ \&\ bonuses|aikido\ allowance\ benefits\ \&\ bonuses|aikido\ allowance\ benefit\ \+\ bonuses|aikido\ allowance\ benefits\ \+\ bonuses|aikido\ allowance\ benefit\ \&\ offers|aikido\ allowance\ benefits\ \&\ offers|aikido\ allowance\ benefit\ \+\ offers|aikido\ allowance\ benefits\ \+\ offers|aikido\ allowance\ benefit\ \&\ deals|aikido\ allowance\ benefits\ \&\ deals|aikido\ allowance\ benefit\ \+\ deals|aikido\ allowance\ benefits\ \+\ deals|《aikido\ allowance\ benefit》|《aikido\ allowance\ benefits》|「aikido\ allowance\ benefit」|「aikido\ allowance\ benefits」|【aikido\ allowance\ benefit】|【aikido\ allowance\ benefits】|aikido\ allowance\ benefit%|aikido\ allowance\ benefits%|amazing\ aikido\ allowance\ benefit|amazing\ aikido\ allowance\ benefits|amazing\ aikido\ allowance\ benefit\ program|wonderful\ aikido\ allowance\ benefit|wonderful\ aikido\ allowance\ benefits|wonderful\ aikido\ allowance\ benefit\ program|outstanding\ aikido\ allowance\ benefit|outstanding\ aikido\ allowance\ benefits|outstanding\ aikido\ allowance\ benefit\ program|exceptional\ aikido\ allowance\ benefit|exceptional\ aikido\ allowance\ benefits|exceptional\ aikido\ allowance\ benefit\ program|special\ aikido\ allowance\ benefit|special\ aikido\ allowance\ benefits|special\ aikido\ allowance\ benefit\ program|unique\ aikido\ allowance\ benefit|unique\ aikido\ allowance\ benefits|unique\ aikido\ allowance\ benefit\ program|\$200\ aikido\ allowance\ benefit|\$200\ aikido\ allowance\ benefits|\$500\ aikido\ allowance\ benefit|\$500\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ up\ to\ \$500|aikido\ allowance\ benefits\ up\ to\ \$500|aikido\ allowance\ benefit\ on\ fridays|aikido\ allowance\ benefits\ on\ fridays|aikido\ allowance\ benefit\ on\ weekends|aikido\ allowance\ benefits\ on\ weekends|aikido\ allowance\ benefit\ every\ friday|aikido\ allowance\ benefit\ each\ friday|aikido\ allowance\ benefit\ for\ athletes|aikido\ allowance\ benefits\ for\ athletes|aikido\ allowance\ benefit\ for\ players|aikido\ allowance\ benefits\ for\ players|aikido\ allowance\ benefit\ for\ coaches|aikido\ allowance\ benefits\ for\ coaches|aikido\ allowance\ benefit\ for\ referees|aikido\ allowance\ benefits\ for\ referees|aikido\ allowance\ benefit\ for\ spectators|aikido\ allowance\ benefits\ for\ spectators|aikido\ allowance\ benefit\ for\ fans|aikido\ allowance\ benefits\ for\ fans|aikido\ allowance\ benefit\ for\ supporters|aikido\ allowance\ benefits\ for\ supporters|aikido\ allowance\ benefit\ field|aikido\ allowance\ benefits\ field|aikido\ allowance\ benefit\ court|aikido\ allowance\ benefits\ court|aikido\ allowance\ benefit\ pitch|aikido\ allowance\ benefits\ pitch|aikido\ allowance\ benefit\ rink|aikido\ allowance\ benefits\ rink|aikido\ allowance\ benefit\ pool|aikido\ allowance\ benefits\ pool|aikido\ allowance\ benefit\ track|aikido\ allowance\ benefits\ track|aikido\ allowance\ benefit\ trail|aikido\ allowance\ benefits\ trail|aikido\ allowance\ benefit\ beach|aikido\ allowance\ benefits\ beach|aikido\ allowance\ benefit\ \$5500|aikido\ allowance\ benefits\ \$5500|aikido\ allowance\ benefit\ worth\ \$5500|aikido\ allowance\ benefits\ worth\ \$5500|aikido\ allowance\ benefit\ up\ to\ \$5500|aikido\ allowance\ benefits\ up\ to\ \$5500|aikido\ allowance\ benefit\ \$1025|aikido\ allowance\ benefits\ \$1025|aikido\ allowance\ benefit\ \$1075|aikido\ allowance\ benefits\ \$1075|aikido\ allowance\ benefit\ each\ season|aikido\ allowance\ benefits\ each\ season|aikido\ allowance\ benefit\ per\ season|aikido\ allowance\ benefits\ per\ season|aikido\ allowance\ benefit\ every\ term|aikido\ allowance\ benefits\ every\ term|aikido\ allowance\ benefit\ each\ term|aikido\ allowance\ benefits\ each\ term|aikido\ allowance\ benefit\ per\ term|aikido\ allowance\ benefits\ per\ term|join\ aikido\ allowance\ benefit|join\ aikido\ allowance\ benefits|try\ aikido\ allowance\ benefit|try\ aikido\ allowance\ benefits|book\ aikido\ allowance\ benefit|book\ aikido\ allowance\ benefits|reserve\ aikido\ allowance\ benefit|reserve\ aikido\ allowance\ benefits|schedule\ aikido\ allowance\ benefit|schedule\ aikido\ allowance\ benefits|attend\ aikido\ allowance\ benefit|attend\ aikido\ allowance\ benefits|aikido\ allowance\ benefit\ \&\ prizes|aikido\ allowance\ benefits\ \&\ prizes|aikido\ allowance\ benefit\ \+\ prizes|aikido\ allowance\ benefits\ \+\ prizes|aikido\ allowance\ benefit\ \&\ gifts|aikido\ allowance\ benefits\ \&\ gifts|aikido\ allowance\ benefit\ \+\ gifts|aikido\ allowance\ benefits\ \+\ gifts|aikido\ allowance\ benefit\ \&\ treats|aikido\ allowance\ benefits\ \&\ treats|aikido\ allowance\ benefit\ \+\ treats|aikido\ allowance\ benefits\ \+\ treats|〔aikido\ allowance\ benefit〕|〔aikido\ allowance\ benefits〕|『aikido\ allowance\ benefit』|『aikido\ allowance\ benefits』|aikido\ allowance\ benefit_|aikido\ allowance\ benefits_|aikido\ allowance\ benefit>|aikido\ allowance\ benefits>)[.!)]?$/.test(x));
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
