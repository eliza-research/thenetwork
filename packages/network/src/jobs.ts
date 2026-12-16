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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ program|hapkido\ allowance\ provided\ benefit|hapkido\ allowance\ allowance\ benefit|hapkido\ allowance\ stipend\ benefit|hapkido\ allowance\ coverage\ benefit|hapkido\ allowance\ perk\ benefit\ program|hapkido\ allowance\ access\ benefit\ program|hapkido\ allowance\ benefit\ provided|employee\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ included|hapkido\ allowance\ benefit\ package|includes\ hapkido\ allowance\ benefit|free\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\-program|hapkido\-allowance\ benefit\-program|hapkido\ allowance\ benefit\ plan|hapkido\ allowance\ benefit\ offered|hapkido\ allowance\ benefits\ program|hapkido\ allowance\-benefit|hapkido\-allowance\ benefit|hapkido\-allowance\-benefit|hapkido\ allowance\-benefit\ program|hapkido\ allowance\ benefits\ package|employee\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefits\ included|hapkido\-allowance\ benefits|hapkido\ allowance\ benefits\ plan|hapkido\ allowance\ benefits\ offered|includes\ hapkido\ allowance\ benefits|free\ hapkido\ allowance\ benefits|a\ hapkido\ allowance\ benefit|the\ hapkido\ allowance\ benefit|\(hapkido\ allowance\ benefit\)|hapkido\ allowance\ benefit\?|hapkido\ allowance\ benefit:|hapkido–allowance\ benefit|a\ hapkido\ allowance\ benefits|the\ hapkido\ allowance\ benefits|free\ hapkido\ allowance\ benefits\ program|free\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ available|hapkido\ allowance\ benefits\ available|our\ hapkido\ allowance\ benefit|with\ hapkido\ allowance\ benefit|hapkido\ allowance–benefit|hapkido\ allowance\ benefit\ for\ employees|hapkido\ allowance\ benefits\ for\ employees|hapkido\ allowance\ benefit\ for\ staff|hapkido\ allowance\ benefits\ for\ staff|hapkido\ allowance\ benefit\ for\ all\ staff|hapkido\ allowance\ benefits\ for\ all\ staff|hapkido—allowance\ benefit|hapkido\ allowance—benefit|hapkido—allowance\ benefits|hapkido\ allowance—benefits|hapkido–allowance\ benefits|hapkido\ allowance–benefits|hapkido\ allowance\-benefits|hapkido\-allowance\-benefits|hapkido\ allowance\-benefits\ program|hapkido\-allowance\ benefits\ program|hapkido\ allowance\ benefit\ for\ all\ employees|hapkido\ allowance\ benefits\ for\ all\ employees|hapkido\-allowance\ benefit\ program|hapkido\-allowance\ benefit\ plan|hapkido\-allowance\ benefits\ plan|hapkido\ allowance\ benefit\ programs|hapkido\ allowance\ benefits\ programs|hapkido\ allowance\ benefits\-program|hapkido–allowance\ benefit\ program|hapkido—allowance\ benefit\ program|a\ hapkido\ allowance\ benefit\ program|the\ hapkido\ allowance\ benefit\ program|a\ hapkido\ allowance\ benefits\ program|hapkido–allowance–benefit|hapkido–allowance–benefits|hapkido—allowance—benefit|hapkido\ allowance\ benefit\ for\ team|hapkido\ allowance\ benefits\ for\ team|hapkido\ allowance\ benefit\ for\ the\ team|hapkido\ allowance\ benefits\ for\ the\ team|including\ hapkido\ allowance\ benefit|including\ hapkido\ allowance\ benefits|includes\ a\ hapkido\ allowance\ benefit|includes\ the\ hapkido\ allowance\ benefit|including\ a\ hapkido\ allowance\ benefit|including\ the\ hapkido\ allowance\ benefit|your\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ packages|hapkido\ allowance\ benefit\ plans|hapkido\ allowance\ benefits\ packages|hapkido\ allowance\ benefits\ plans|hapkido\ allowance\ benefit\ for\ everyone|hapkido\ allowance\ benefits\ for\ everyone|hapkido\ allowance\ benefit\ for\ members|hapkido\ allowance\ benefit\ for\ workers|hapkido—allowance—benefits|hapkido\ allowance\ benefit\ for\ colleagues|hapkido\ allowance\ benefit\ for\ teammates|hapkido\ allowance\ benefits\ for\ teammates|hapkido\ allowance\ benefits\ for\ workers|hapkido\ allowance\ benefit\ for\ personnel|hapkido\ allowance\ benefits\ for\ personnel|hapkido\ allowance\ benefit\ program\ for\ employees|hapkido\ allowance\ benefits\ program\ for\ employees|hapkido\ allowance\ benefit\ plan\ for\ staff|hapkido\ allowance\ benefits\ plan\ for\ staff|hapkido\ allowance\ benefit\ program\ for\ staff|hapkido\ allowance\ benefit\ plan\ for\ employees|hapkido\ allowance\ benefits\ program\ for\ staff|hapkido\ allowance\ benefits\ plan\ for\ employees|hapkido\ allowance\ benefit\ for\ our\ staff|hapkido\ allowance\ benefits\ for\ our\ staff|hapkido\ allowance\ benefit\ for\ our\ team|hapkido\ allowance\ benefits\ for\ our\ team|hapkido\ allowance\ benefit\ for\ our\ employees|employee\ hapkido\ allowance\ benefit\ program|employee\ hapkido\ allowance\ benefits\ program|employee\ hapkido\ allowance\ benefit\ plan|employees\ hapkido\ allowance\ benefit\ program|staff\ hapkido\ allowance\ benefit\ program|monthly\ hapkido\ allowance\ benefit|monthly\ hapkido\ allowance\ benefits|monthly\ hapkido\ allowance\ benefit\ program|monthly\ hapkido\ allowance\ benefits\ program|monthly\ hapkido\ allowance\ benefit\ plan|monthly\ hapkido\ allowance\ benefits\ plan|free\ hapkido\ allowance\ benefit\ plan|free\ hapkido\ allowance\ benefits\ plan|hapkido\ allowance\ benefit\ plan\ provided|hapkido\ allowance\ benefits\ plan\ provided|hapkido\ allowance\ benefit\ program\ provided|hapkido\ allowance\ benefit\ package\ provided|our\ hapkido\ allowance\ benefits|hapkido\-allowance\ benefit\ for\ staff|hapkido\-allowance\ benefits\ for\ staff|hapkido\-allowance\ benefit\ for\ employees|hapkido\-allowance\ benefit\ for\ team|hapkido\-allowance\ benefit\ for\ all\ employees|hapkido\-allowance\ benefit\ for\ all\ staff|hapkido\ allowance\ benefit\ for\ contractors|hapkido\ allowance\ benefits\ for\ contractors|hapkido\ allowance\ benefit\ scheme|hapkido\ allowance\ benefits\ scheme|a\ hapkido\-allowance\-benefit|a\ hapkido\-allowance\ benefit|a\ hapkido\ allowance\-benefit|the\ hapkido\-allowance\-benefit|the\ hapkido\-allowance\ benefits|the\ hapkido\ allowance\-benefits|the\ hapkido\-allowance\-benefits|hapkido\-allowance\ benefits\ programs|hapkido\-allowance\-benefits\ programs|hapkido\ allowance\-benefits\ programs|annual\ hapkido\ allowance\ benefit|annual\ hapkido\ allowance\ benefits|annual\ hapkido\ allowance\ benefit\ program|annual\ hapkido\ allowance\ benefit\ plan|hapkido\ allowance\ benefit\ for\ interns|hapkido\ allowance\ benefits\ for\ interns|hapkido\ allowance\ benefit\ program\ for\ interns|generous\ hapkido\ allowance\ benefit|generous\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ for\ you|hapkido\ allowance\ benefits\ for\ you|with\ a\ hapkido\ allowance\ benefit|with\ a\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ program\ for\ team|hapkido\ allowance\ benefits\ program\ for\ team|hapkido\ allowance\ benefit\ plan\ for\ team|hapkido\ allowance\ benefits\ plan\ for\ team|hapkido\ allowance\ benefit\ program\ for\ the\ team|hapkido\ allowance\ benefit\ plan\ for\ the\ team|hapkido\ allowance\ benefit\ program\ for\ our\ team|hapkido\ allowance\ benefit\ plan\ for\ our\ team|hapkido\ allowance\ benefit\ package\ for\ team|hapkido\ allowance\ benefits\ package\ for\ team|hapkido\ allowance\ benefit\ programs\ for\ team|hapkido\ allowance\ benefit\ plans\ for\ team|hapkido\ allowance\ benefit\ for\ new\ hires|hapkido\ allowance\ benefits\ for\ new\ hires|hapkido\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ hapkido\ allowance\ benefit|quarterly\ hapkido\ allowance\ benefits|quarterly\ hapkido\ allowance\ benefit\ program|quarterly\ hapkido\ allowance\ benefit\ plan|hapkido\ allowances\ benefit|hapkido\ allowances\ benefits|hapkido\ allowance\ benefit\ monthly|hapkido\ allowance\ benefits\ monthly|wellness\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\.\.\.|hapkido\ allowance\ benefit\ program\ for\ all\ employees|hapkido\ allowance\ benefit\ plan\ for\ all\ staff|hapkido\ allowance\ benefit\ package\ for\ employees|hapkido\ allowance\ benefit\ program\ for\ contractors|hapkido\ allowance\ benefit\ scheme\ for\ employees|hapkido\ allowance\ benefit\ for\ all\ team\ members|hapkido\ allowance\ benefit\ available\ for\ employees|hapkido\ allowance\ benefit\ included\ for\ staff|hapkido\ allowance\ benefit\ stipend|hapkido\ allowance\ benefit\ of\ \$100|hapkido\ allowance\ benefits\ program\ for\ all\ employees|hapkido\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ hapkido\ allowance\ benefit|free\ monthly\ hapkido\ allowance\ benefits|monthly\ free\ hapkido\ allowance\ benefit|free\ weekly\ hapkido\ allowance\ benefit|free\ annual\ hapkido\ allowance\ benefit|free\ quarterly\ hapkido\ allowance\ benefit|weekly\ hapkido\ allowance\ benefit|weekly\ hapkido\ allowance\ benefits|daily\ hapkido\ allowance\ benefit|daily\ hapkido\ allowance\ benefits|generous\ hapkido\ allowance\ benefit\ program|generous\ hapkido\ allowance\ benefits\ program|generous\ hapkido\ allowance\ benefit\ plan|generous\ hapkido\ allowance\ benefit\ package|monthly\ hapkido\ allowance\ benefit\ package|monthly\ hapkido\ allowance\ benefits\ package|annual\ hapkido\ allowance\ benefit\ package|quarterly\ hapkido\ allowance\ benefit\ package|weekly\ hapkido\ allowance\ benefit\ package|monthly\ hapkido\ allowance\ stipend\ benefit|hapkido\ allowance\ benefit\ entitlement|hapkido\ allowance\ benefits\ entitlement|hapkido\ allowance\ benefit\ offer|hapkido\ allowance\ benefits\ offer|hapkido\ allowance\ benefit\ perk|hapkido\ allowance\ benefits\ perk|hapkido\ allowance\ benefit\ available\ for\ staff|hapkido\ allowance\ benefit\ \(included\)|hapkido\ allowance\ benefits\ \(included\)|free\ hapkido\ allowance\ benefit\ for\ staff|free\ hapkido\ allowance\ benefits\ for\ staff|free\ hapkido\ allowance\ benefit\ for\ employees|free\ hapkido\ allowance\ benefits\ for\ employees|free\ hapkido\ allowance\ benefit\ for\ team|free\ hapkido\ allowance\ benefit\ for\ all\ staff|free\ hapkido\ allowance\ benefit\ for\ our\ staff|free\ hapkido\ allowance\ benefit\ for\ our\ team|our\ hapkido\ allowance\ benefit\ program|our\ hapkido\ allowance\ benefits\ program|our\ hapkido\ allowance\ benefit\ plan|our\ hapkido\ allowance\ benefits\ plan|our\ hapkido\ allowance\ benefit\ package|our\ hapkido\ allowance\ benefits\ package|your\ hapkido\ allowance\ benefit\ program|your\ hapkido\ allowance\ benefit\ plan|hapkido\ allowance\ benefit\ for\ remote\ staff|hapkido\ allowance\ benefits\ for\ remote\ staff|hapkido\ allowance\ benefit\ for\ remote\ employees|hapkido\ allowance\ benefits\ for\ remote\ employees|hapkido\ allowance\ benefit\ for\ remote\ team|hapkido\ allowance\ benefit\ for\ remote\ workers|hapkido\ allowance\ benefit\ for\ remote\ team\ members|remote\ hapkido\ allowance\ benefit|remote\ hapkido\ allowance\ benefits|remote\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ for\ hybrid\ staff|hapkido\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ for\ on\-site\ staff|staff\ hapkido\ allowance\ benefit|staff\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ schemes|hapkido\ allowance\ benefits\ schemes|hapkido\ allowance\ benefit\ of\ \$50|hapkido\ allowance\ benefits\ of\ \$50|hapkido\ allowance\ benefit\ of\ \$25|hapkido\ allowance\ benefit\ of\ \$200|monthly\ free\ hapkido\ allowance\ benefits|free\ monthly\ hapkido\ allowance\ benefit\ program|with\ hapkido\ allowance\ benefits|with\ the\ hapkido\ allowance\ benefit|with\ the\ hapkido\ allowance\ benefits|our\ hapkido\ allowance\ benefit\ for\ staff|our\ hapkido\ allowance\ benefits\ for\ staff|our\ hapkido\ allowance\ benefit\ for\ employees|our\ hapkido\ allowance\ benefit\ for\ team|your\ hapkido\ allowance\ benefit\ for\ staff|hapkido\ allowance\ benefits\ provided|hapkido\ allowance\ benefit\ provided\ for\ staff|weekly\ hapkido\ allowance\ benefit\ program|weekly\ hapkido\ allowance\ benefits\ program|weekly\ hapkido\ allowance\ benefit\ plan|daily\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ for\ part\-timers|hapkido\ allowance\ benefits\ for\ part\-timers|hapkido\ allowance\ benefit\ for\ part\-time\ staff|hapkido\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ hapkido\ allowance\ benefit|complimentary\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ for\ vendors|hapkido\ allowance\ benefits\ for\ vendors|hapkido\ allowance\ benefit\ onsite|hapkido\ allowance\ benefits\ onsite|hapkido\ allowance\ benefit\ on\-site|hapkido\ allowance\ benefit\ for\ seasonal\ staff|hapkido\ allowance\ benefits\ for\ seasonal\ staff|hapkido\ allowance\ benefit\ for\ temporary\ staff|hapkido\ allowance\ benefits\ for\ temporary\ staff|hapkido\ allowance\ benefit\ for\ contract\ staff|hapkido\ allowance\ benefits\ for\ contract\ staff|hapkido\ allowance\ benefits\ for\ on\-site\ staff|hapkido\ allowance\ benefits\ for\ on\-site\ employees|hapkido\ allowance\ benefits\ for\ hybrid\ staff|hapkido\ allowance\ benefits\ for\ hybrid\ employees|hapkido\ allowance\ benefit\ for\ hybrid\ team|hapkido\ allowance\ benefits\ for\ hybrid\ team|hapkido\ allowance\ benefits\ for\ remote\ workers|hapkido\ allowance\ benefit\ for\ on\-site\ team|hapkido\ allowance\ benefits\ for\ on\-site\ team|hapkido\ allowance\ benefit\ for\ on\-site\ workers|hapkido\ allowance\ benefits\ for\ on\-site\ workers|hapkido\ allowance\ benefit\ included\ for\ everyone|hapkido\ allowance\ benefits\ included\ for\ everyone|hapkido\ allowance\ benefit\ \(free\)|hapkido\ allowance\ benefits\ \(free\)|hapkido\ allowance\ benefit\ for\ seasonal\ employees|hapkido\ allowance\ benefit\ for\ temporary\ employees|seasonal\ hapkido\ allowance\ benefit|temporary\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ for\ seasonal\ workers|hapkido\ allowance\ benefits\ for\ seasonal\ workers|hapkido\ allowance\ benefit\ for\ contract\ workers|hapkido\ allowance\ benefits\ for\ contract\ workers|hapkido\ allowance\ benefit\ for\ hybrid\ workers|hapkido\ allowance\ benefits\ for\ hybrid\ workers|hapkido\ allowance\ benefit\ for\ all\ workers|hapkido\ allowance\ benefits\ for\ all\ workers|hapkido\ allowance\ benefit\ options|hapkido\ allowance\ benefits\ options|hapkido\ allowance\ benefit\ option|hapkido\ allowance\ benefit\ for\ volunteers|hapkido\ allowance\ benefits\ for\ volunteers|hapkido\ allowance\ benefits\?|hapkido\ allowance\ benefits:|hapkido\ allowance\ benefits\.|hapkido\ allowance\ benefits!|hapkido\ allowance\ benefits\)|hapkido\ allowance\ benefit\ included\ for\ all|employees\ hapkido\ allowance\ benefit|employees\ hapkido\ allowance\ benefits|a\ hapkido\ allowance\ benefit\ for\ employees|a\ hapkido\ allowance\ benefit\ for\ staff|the\ hapkido\ allowance\ benefit\ for\ employees|the\ hapkido\ allowance\ benefit\ for\ staff|hapkido\ allowance\ benefit\ for\ the\ whole\ team|hapkido\ allowance\ benefits\ for\ the\ whole\ team|hapkido\ allowance\ benefit\ for\ everybody|hapkido\ allowance\ benefits\ for\ everybody|paid\ hapkido\ allowance\ benefit|paid\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ reimbursement|hapkido\ allowance\ benefits\ reimbursement|hapkido\ allowance\ benefit\ for\ new\ staff|hapkido\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ hapkido\ allowance\ benefit|includes\ generous\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ for\ new\ employees|hapkido\ allowance\ benefits\ for\ new\ employees|hapkido\ allowance\ benefit\ for\ all|hapkido\ allowance\ benefits\ for\ all|hapkido\ allowance\ benefit\ for\ the\ staff|hapkido\ allowance\ benefits\ for\ the\ staff|hapkido\ allowance\ benefit\ for\ the\ employees|hapkido\ allowance\ benefits\ for\ the\ employees|hapkido\ allowance\ benefit\ for\ people|hapkido\ allowance\ benefits\ for\ people|hapkido\ allowance\ benefit\ for\ the\ office|hapkido\ allowance\ benefits\ for\ the\ office|offers\ hapkido\ allowance\ benefit|offers\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ at\ no\ cost|hapkido\ allowance\ benefits\ at\ no\ cost|hapkido\ allowance\ benefit\ annually|hapkido\ allowance\ benefits\ annually|hapkido\ allowance\ benefit\ yearly|hapkido\ allowance\ benefits\ yearly|hapkido\ allowance\ benefit\ for\ staff\ members|hapkido\ allowance\ benefits\ for\ staff\ members|hapkido\ allowance\ benefit\ of\ \$75|hapkido\ allowance\ benefit\ of\ \$150|hapkido\ allowance\ benefit\ of\ \$1000|yearly\ hapkido\ allowance\ benefit|yearly\ hapkido\ allowance\ benefits|we\ offer\ a\ hapkido\ allowance\ benefit|we\ offer\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ applies|hapkido\ allowance\ benefits\ apply|hapkido\ allowance\ benefit\ eligibility|hapkido\ allowance\ benefits\ eligibility|hapkido\ allowance\ benefit\ for\ freelancers|hapkido\ allowance\ benefits\ for\ freelancers|hapkido\ allowance\ benefit\ for\ gig\ workers|hapkido\ allowance\ benefit\ for\ shift\ workers|hapkido\ allowance\ benefit\ for\ night\ staff|hapkido\ allowance\ benefit\ for\ weekend\ staff|hapkido\ allowance\ benefit\ for\ hourly\ staff|hapkido\ allowance\ benefit\ for\ managers|hapkido\ allowance\ benefit\ for\ directors|hapkido\ allowance\ benefit\ for\ drivers|hapkido\ allowance\ benefit\ for\ nurses|hapkido\ allowance\ benefit\ for\ trainees|hapkido\ allowance\ benefit\ for\ part\-time\ workers|hapkido\ allowance\ benefits\ for\ part\-time\ workers|hapkido\ allowance\ benefit\ for\ full\-time\ workers|hapkido\ allowance\ benefits\ for\ full\-time\ workers|hapkido\ allowance\ benefit\ for\ our\ contractors|hapkido\ allowance\ benefits\ for\ our\ contractors|hapkido\ allowance\ benefit\ of\ \$250|hapkido\ allowance\ benefit\ of\ \$300|hapkido\ allowance\ benefit\ worth\ \$100|hapkido\ allowance\ benefit\ worth\ \$500|hapkido\ allowance\ benefit\ up\ to\ \$100|hapkido\ allowance\ benefits\ up\ to\ \$100|hapkido\ allowance\ benefit\ \(monthly\)|hapkido\ allowance\ benefits\ \(monthly\)|hapkido\ allowance\ benefit\ \(remote\)|hapkido\ allowance\ benefit\ \(for\ employees\)|hapkido\ allowance\ benefit\ subsidy|hapkido\ allowance\ benefit\ discount|hapkido\ allowance\ benefit\ voucher|subsidized\ hapkido\ allowance\ benefit|subsidized\ hapkido\ allowance\ benefits|company\ hapkido\ allowance\ benefit|company\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ –\ program|hapkido\ allowance\ benefit\ –\ included|hapkido\ allowance\ benefit!!|hapkido\ allowance\ benefits!!|hapkido\ allowance\ benefit!\?|hapkido\ allowance\ benefit\ for\ students|hapkido\ allowance\ benefits\ for\ students|hapkido\ allowance\ benefit\ for\ learners|hapkido\ allowance\ benefits\ for\ learners|hapkido\ allowance\ benefit\ for\ pupils|hapkido\ allowance\ benefit\ for\ teachers|hapkido\ allowance\ benefit\ for\ parents|hapkido\ allowance\ benefit\ for\ graduates|hapkido\ allowance\ benefit\ for\ alumni|hapkido\ allowance\ benefit\ for\ a\ student|student\ hapkido\ allowance\ benefit|student\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ credit|hapkido\ allowance\ benefits\ credit|hapkido\ allowance\ benefit\ credits|hapkido\ allowance\ benefit\ worth\ \$250|hapkido\ allowance\ benefits\ worth\ \$250|hapkido\ allowance\ benefit\ worth\ \$50|hapkido\ allowance\ benefit\ worth\ \$200|hapkido\ allowance\ benefit\ worth\ \$75|hapkido\ allowance\ benefit\ worth\ \$150|hapkido\ allowance\ benefit\ of\ \$500|hapkido\ allowance\ benefits\ of\ \$500|hapkido\ allowance\ benefit\ up\ to\ \$250|hapkido\ allowance\ benefits\ up\ to\ \$250|hapkido\ allowance\ benefit\ allowance|hapkido\ allowance\ benefits\ allowance|hapkido\ allowance\ benefit\ cashback|hapkido\ allowance\ benefit\ rebate|hapkido\ allowance\ benefit\ refund|hapkido\ allowance\ benefit\-programs|hapkido\ allowance\ benefits\-programs|hapkido\ allowance\ benefit\-plans|hapkido\ allowance\ benefit\-packages|hapkido\ allowance\ benefit–program|hapkido\ allowance\ benefit–programs|hapkido\ allowance\ benefit–plan|hapkido\ allowance\ benefit–plans|hapkido\ allowance\ benefit–package|hapkido\ allowance\ benefit–packages|hapkido\ allowance\ benefits–program|hapkido\ allowance\ benefits–programs|hapkido\ allowance\ benefit—program|hapkido\ allowance\ benefit—programs|hapkido\ allowance\ benefit—plan|hapkido\ allowance\ benefit—package|hapkido\ allowance\ benefit\ \(staff\)|hapkido\ allowance\ benefits\ \(staff\)|hapkido\ allowance\ benefit\ \(employees\)|hapkido\ allowance\ benefit\ \(team\)|hapkido\ allowance\ benefit\ \(all\ staff\)|hapkido\ allowance\ benefit\ \(everyone\)|hapkido\ allowance\ benefit\ \(for\ staff\)|no\ hapkido\ allowance\ benefit|no\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ policy|hapkido\ allowance\ benefits\ policy|hapkido\ allowance\ benefit\ policies|hapkido\ allowance\ benefits\ for\ colleagues|hapkido\ allowance\ benefits–plan|hapkido\ allowance\ benefits–plans|hapkido\ allowance\ benefits–package|hapkido\ allowance\ benefits–packages|hapkido\ allowance\ benefits—program|hapkido\ allowance\ benefits—programs|hapkido\ allowance\ benefits—plan|hapkido\ allowance\ benefits—plans|hapkido\ allowance\ benefits—package|hapkido\ allowance\ benefits—packages|hapkido\ allowance\ benefit—plans|hapkido\ allowance\ benefit—packages|hapkido\ allowance\ benefit\-perk|hapkido\ allowance\ benefit\-perks|hapkido\ allowance\ benefits\-perk|hapkido\ allowance\ benefit\-scheme|hapkido\ allowance\ benefit\-schemes|hapkido\ allowance\ benefit\-option|hapkido\ allowance\ benefit\-options|hapkido\ allowance\ benefit\-policy|hapkido\ allowance\ benefit\-policies|hapkido\ allowance\ benefit\-entitlement|hapkido\ allowance\ benefit\-reimbursement|hapkido\ allowance\ benefit\-stipend|hapkido\ allowance\ benefit\-allowance|a\ hapkido\ allowance\ benefit\ plan|a\ hapkido\ allowance\ benefit\ plans|a\ hapkido\ allowance\ benefit\ package|a\ hapkido\ allowance\ benefit\ packages|a\ hapkido\ allowance\ benefits\ plan|a\ hapkido\ allowance\ benefits\ package|a\ hapkido\ allowance\ benefit\ perk|a\ hapkido\ allowance\ benefit\ scheme|a\ hapkido\ allowance\ benefit\ policy|the\ hapkido\ allowance\ benefit\ plan|the\ hapkido\ allowance\ benefit\ package|the\ hapkido\ allowance\ benefits\ plan|the\ hapkido\ allowance\ benefits\ package|the\ hapkido\ allowance\ benefit\ perk|the\ hapkido\ allowance\ benefit\ scheme|hapkido\ allowance\ benefit\ today|hapkido\ allowance\ benefits\ today|hapkido\ allowance\ benefit\ now|hapkido\ allowance\ benefits\ now|hapkido\ allowance\ benefit\ plan\ today|hapkido\ allowance\ benefit\ program\ today|hapkido\ allowance\ benefit\ of\ \$400|hapkido\ allowance\ benefits\ of\ \$400|hapkido\ allowance\ benefit\ worth\ \$400|hapkido\ allowance\ benefits\ worth\ \$400|hapkido\ allowance\ benefit\ up\ to\ \$400|hapkido\ allowance\ benefits\ up\ to\ \$400|hapkido\ allowance\ benefit\ of\ \$600|hapkido\ allowance\ benefits\ of\ \$600|hapkido\ allowance\ benefit\ worth\ \$600|hapkido\ allowance\ benefits\ worth\ \$600|hapkido\ allowance\ benefit\ up\ to\ \$600|hapkido\ allowance\ benefits\ up\ to\ \$600|hapkido\ allowance\ benefit\ of\ \$800|hapkido\ allowance\ benefits\ of\ \$800|hapkido\ allowance\ benefit\ worth\ \$800|hapkido\ allowance\ benefits\ worth\ \$800|hapkido\ allowance\ benefit\ up\ to\ \$800|hapkido\ allowance\ benefits\ up\ to\ \$800|hapkido\ allowance\ benefit\ for\ dads|hapkido\ allowance\ benefits\ for\ dads|hapkido\ allowance\ benefit\ for\ fathers|hapkido\ allowance\ benefits\ for\ fathers|hapkido\ allowance\ benefits\ for\ parents|hapkido\ allowance\ benefit\ for\ crew|hapkido\ allowance\ benefits\ for\ crew|hapkido\ allowance\ benefit\ for\ aides|hapkido\ allowance\ benefits\ for\ aides|hapkido\ allowance\ benefit\ for\ temps|hapkido\ allowance\ benefits\ for\ temps|hapkido\ allowance\ benefit\ for\ helpers|hapkido\ allowance\ benefits\ for\ helpers|hapkido\ allowance\ benefit\ for\ apprentices|hapkido\ allowance\ benefits\ for\ apprentices|hapkido\ allowance\ benefit\ for\ applicants|hapkido\ allowance\ benefits\ for\ applicants|hapkido\ allowance\ benefit\ for\ candidates|hapkido\ allowance\ benefits\ for\ candidates|hapkido\ allowance\ benefit\ for\ executives|hapkido\ allowance\ benefits\ for\ executives|hapkido\ allowance\ benefit\ bonus|hapkido\ allowance\ benefits\ bonus|hapkido\ allowance\ benefit\ grant|hapkido\ allowance\ benefits\ grant|hapkido\ allowance\ benefit\ points|hapkido\ allowance\ benefits\ points|hapkido\ allowance\ benefit\ reward|hapkido\ allowance\ benefits\ reward|hapkido\ allowance\ benefit\ coverage|hapkido\ allowance\ benefits\ coverage|hapkido\ allowance\ benefit\ fund|hapkido\ allowance\ benefits\ fund|hapkido\ allowance\ benefit\ support|hapkido\ allowance\ benefits\ support|additional\ hapkido\ allowance\ benefit|additional\ hapkido\ allowance\ benefits|extra\ hapkido\ allowance\ benefit|extra\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ \$400|hapkido\ allowance\ benefits\ \$400|hapkido\ allowance\ benefit\ \$600|hapkido\ allowance\ benefits\ \$600|hapkido\ allowance\ benefit\ \$800|hapkido\ allowance\ benefits\ \$800|hapkido\ allowance\ benefit\ \$900|hapkido\ allowance\ benefits\ \$900|hapkido\ allowance\ benefit\ of\ \$900|hapkido\ allowance\ benefits\ of\ \$900|hapkido\ allowance\ benefit\ worth\ \$900|hapkido\ allowance\ benefits\ worth\ \$900|hapkido\ allowance\ benefit\ up\ to\ \$900|hapkido\ allowance\ benefits\ up\ to\ \$900|hapkido\ allowance\ benefit\ for\ moms|hapkido\ allowance\ benefits\ for\ moms|hapkido\ allowance\ benefit\ for\ mothers|hapkido\ allowance\ benefits\ for\ mothers|hapkido\ allowance\ benefit\ for\ kids|hapkido\ allowance\ benefits\ for\ kids|hapkido\ allowance\ benefit\ for\ children|hapkido\ allowance\ benefits\ for\ children|hapkido\ allowance\ benefit\ for\ seniors|hapkido\ allowance\ benefits\ for\ seniors|hapkido\ allowance\ benefit\ for\ retirees|hapkido\ allowance\ benefits\ for\ retirees|hapkido\ allowance\ benefit\ for\ veterans|hapkido\ allowance\ benefits\ for\ veterans|hapkido\ allowance\ benefit\ for\ spouses|hapkido\ allowance\ benefits\ for\ spouses|hapkido\ allowance\ benefit\ for\ partners|hapkido\ allowance\ benefits\ for\ partners|hapkido\ allowance\ benefit\ for\ families|hapkido\ allowance\ benefits\ for\ families|hapkido\ allowance\ benefit\ for\ dependents|hapkido\ allowance\ benefits\ for\ dependents|hapkido\ allowance\ benefit\ card|hapkido\ allowance\ benefits\ card|hapkido\ allowance\ benefit\ pass|hapkido\ allowance\ benefits\ pass|hapkido\ allowance\ benefit\ access|hapkido\ allowance\ benefits\ access|hapkido\ allowance\ benefit\ entry|hapkido\ allowance\ benefits\ entry|hapkido\ allowance\ benefit\ \$1000|hapkido\ allowance\ benefits\ \$1000|hapkido\ allowance\ benefit\ worth\ \$1000|hapkido\ allowance\ benefits\ worth\ \$1000|hapkido\ allowance\ benefit\ up\ to\ \$1000|hapkido\ allowance\ benefits\ up\ to\ \$1000|hapkido\ allowance\ benefit\ \$125|hapkido\ allowance\ benefits\ \$125|hapkido\ allowance\ benefit\ \$175|hapkido\ allowance\ benefits\ \$175|hapkido\ allowance\ benefit\ for\ grandparents|hapkido\ allowance\ benefits\ for\ grandparents|hapkido\ allowance\ benefit\ for\ toddlers|hapkido\ allowance\ benefits\ for\ toddlers|hapkido\ allowance\ benefit\ for\ infants|hapkido\ allowance\ benefits\ for\ infants|hapkido\ allowance\ benefit\ for\ babies|hapkido\ allowance\ benefits\ for\ babies|hapkido\ allowance\ benefit\ for\ teens|hapkido\ allowance\ benefits\ for\ teens|hapkido\ allowance\ benefit\ for\ teenagers|hapkido\ allowance\ benefits\ for\ teenagers|hapkido\ allowance\ benefit\ for\ adults|hapkido\ allowance\ benefits\ for\ adults|hapkido\ allowance\ benefit\ for\ women|hapkido\ allowance\ benefits\ for\ women|hapkido\ allowance\ benefit\ for\ men|hapkido\ allowance\ benefits\ for\ men|hapkido\ allowance\ benefit\ for\ girls|hapkido\ allowance\ benefits\ for\ girls|hapkido\ allowance\ benefit\ for\ boys|hapkido\ allowance\ benefits\ for\ boys|hapkido\ allowance\ benefit\ ticket|hapkido\ allowance\ benefits\ ticket|hapkido\ allowance\ benefits\ voucher|hapkido\ allowance\ benefit\ membership|hapkido\ allowance\ benefits\ membership|hapkido\ allowance\ benefit\ subscription|hapkido\ allowance\ benefits\ subscription|hapkido\ allowance\ benefit\ \$1500|hapkido\ allowance\ benefits\ \$1500|hapkido\ allowance\ benefit\ worth\ \$1500|hapkido\ allowance\ benefits\ worth\ \$1500|hapkido\ allowance\ benefit\ up\ to\ \$1500|hapkido\ allowance\ benefits\ up\ to\ \$1500|hapkido\ allowance\ benefit\ \$225|hapkido\ allowance\ benefits\ \$225|hapkido\ allowance\ benefit\ \$275|hapkido\ allowance\ benefits\ \$275|hapkido\ allowance\ benefit\ is\ included|hapkido\ allowance\ benefits\ are\ included|hapkido\ allowance\ benefit\ is\ provided|hapkido\ allowance\ benefits\ are\ provided|hapkido\ allowance\ benefit\ \-\ included|hapkido\ allowance\ benefits\ \-\ included|hapkido\ allowance\ benefit\ \-\ provided|hapkido\ allowance\ benefits\ \-\ provided|a\ monthly\ hapkido\ allowance\ benefit|a\ monthly\ hapkido\ allowance\ benefits|the\ monthly\ hapkido\ allowance\ benefit|hapkido\ allowance\ benefit\ per\ month|hapkido\ allowance\ benefits\ per\ month|hapkido\ allowance\ benefit\ per\ year|hapkido\ allowance\ benefits\ per\ year|hapkido\ allowance\ benefit\ \(worth\ \$100\)|hapkido\ allowance\ benefits\ \(worth\ \$100\)|hapkido\ allowance\ benefit\ \&\ more|hapkido\ allowance\ benefits\ \&\ more|hapkido\ allowance\ benefit\ from\ day\ one|hapkido\ allowance\ benefits\ from\ day\ one|hapkido\ allowance\ benefit\ for\ every\ employee|hapkido\ allowance\ benefits\ for\ every\ employee|hapkido\ allowance\ benefit\ for\ each\ employee|hapkido\ allowance\ benefits\ for\ each\ employee|hapkido\ allowance\ benefit\ for\ every\ worker|hapkido\ allowance\ benefits\ for\ every\ worker|hapkido\ allowance\ benefit\ for\ each\ worker|hapkido\ allowance\ benefits\ for\ each\ worker|hapkido\ allowance\ benefit\ for\ employee|hapkido\ allowance\ benefits\ for\ employee|hapkido\ allowance\ benefit\ for\ worker|hapkido\ allowance\ benefits\ for\ worker|hapkido\ allowance\ benefit\ for\ all\ the\ staff|hapkido\ allowance\ benefits\ for\ all\ the\ staff|hapkido\ allowance\ benefit\ for\ all\ the\ employees|hapkido\ allowance\ benefits\ for\ all\ the\ employees|hapkido\ allowance\ benefit\ perks|hapkido\ allowance\ benefits\ perks|hapkido\ allowance\ benefit\ weekly|hapkido\ allowance\ benefits\ weekly|hapkido\ allowance\ benefit\ \$700|hapkido\ allowance\ benefits\ \$700|hapkido\ allowance\ benefit\ \$500|hapkido\ allowance\ benefits\ \$500|hapkido\ allowance\ benefit\ worth\ \$950|hapkido\ allowance\ benefits\ worth\ \$950|hapkido\ allowance\ benefit\ worth\ \$700|hapkido\ allowance\ benefits\ worth\ \$700|hapkido\ allowance\ benefit\ up\ to\ \$700|hapkido\ allowance\ benefits\ up\ to\ \$700|hapkido\ allowance\ benefit\ for\ sons|hapkido\ allowance\ benefits\ for\ sons|hapkido\ allowance\ benefit\ for\ daughters|hapkido\ allowance\ benefits\ for\ daughters|hapkido\ allowance\ benefit\ for\ siblings|hapkido\ allowance\ benefits\ for\ siblings|hapkido\ allowance\ benefit\ for\ brothers|hapkido\ allowance\ benefits\ for\ brothers|hapkido\ allowance\ benefit\ for\ sisters|hapkido\ allowance\ benefits\ for\ sisters|hapkido\ allowance\ benefit\ for\ husbands|hapkido\ allowance\ benefits\ for\ husbands|hapkido\ allowance\ benefit\ for\ wives|hapkido\ allowance\ benefits\ for\ wives|hapkido\ allowance\ benefit\ for\ grandchildren|hapkido\ allowance\ benefits\ for\ grandchildren|hapkido\ allowance\ benefit\ for\ nieces|hapkido\ allowance\ benefits\ for\ nieces|hapkido\ allowance\ benefit\ for\ nephews|hapkido\ allowance\ benefits\ for\ nephews|hapkido\ allowance\ benefit\ for\ uncles|hapkido\ allowance\ benefits\ for\ uncles|hapkido\ allowance\ benefit\ for\ aunts|hapkido\ allowance\ benefits\ for\ aunts|hapkido\ allowance\ benefit\ for\ cousins|hapkido\ allowance\ benefits\ for\ cousins|hapkido\ allowance\ benefit\ wallet|hapkido\ allowance\ benefits\ wallet|hapkido\ allowance\ benefit\ gift|hapkido\ allowance\ benefits\ gift|hapkido\ allowance\ benefit\ coupon|hapkido\ allowance\ benefits\ coupon|hapkido\ allowance\ benefit\ deal|hapkido\ allowance\ benefits\ deal|hapkido\ allowance\ benefit\ credit\ card|hapkido\ allowance\ benefits\ credit\ card|hapkido\ allowance\ benefit\ gift\ card|hapkido\ allowance\ benefits\ gift\ card|hapkido\ allowance\ benefit\ \$2000|hapkido\ allowance\ benefits\ \$2000|hapkido\ allowance\ benefit\ worth\ \$2000|hapkido\ allowance\ benefits\ worth\ \$2000|hapkido\ allowance\ benefit\ up\ to\ \$2000|hapkido\ allowance\ benefits\ up\ to\ \$2000|hapkido\ allowance\ benefit\ \$325|hapkido\ allowance\ benefits\ \$325|hapkido\ allowance\ benefit\ \$375|hapkido\ allowance\ benefits\ \$375|hapkido\ allowance\ benefit…|hapkido\ allowance\ benefits…|hapkido\ allowance\ benefit\ …|hapkido\ allowance\ benefits\ …|hapkido\ allowance\ benefit\-|hapkido\ allowance\ benefits\-|hapkido\ allowance\ benefit\ \-|hapkido\ allowance\ benefits\ \-|hapkido\ allowance\ benefit–|hapkido\ allowance\ benefits–|hapkido\ allowance\ benefit—|hapkido\ allowance\ benefits—|hapkido\ allowance\ benefit\ wallet\ for\ employees|hapkido\ allowance\ benefits\ wallet\ for\ employees|hapkido\ allowance\ benefit\ wallet\ for\ staff|hapkido\ allowance\ benefits\ wallet\ for\ staff|hapkido\ allowance\ benefit\ for\ in\-laws|hapkido\ allowance\ benefits\ for\ in\-laws|hapkido\ allowance\ benefit\ for\ stepchildren|hapkido\ allowance\ benefits\ for\ stepchildren|hapkido\ allowance\ benefit\ for\ stepkids|hapkido\ allowance\ benefits\ for\ stepkids|hapkido\ allowance\ benefit\ for\ foster\ children|hapkido\ allowance\ benefits\ for\ foster\ children|hapkido\ allowance\ benefit\ for\ adopted\ children|hapkido\ allowance\ benefits\ for\ adopted\ children|hapkido\ allowance\ benefit\ for\ godchildren|hapkido\ allowance\ benefits\ for\ godchildren|hapkido\ allowance\ benefit\ for\ grandsons|hapkido\ allowance\ benefits\ for\ grandsons|hapkido\ allowance\ benefit\ for\ granddaughters|hapkido\ allowance\ benefits\ for\ granddaughters|hapkido\ allowance\ benefit\ for\ great\-grandchildren|hapkido\ allowance\ benefits\ for\ great\-grandchildren|hapkido\ allowance\ benefit\ for\ parents\-in\-law|hapkido\ allowance\ benefits\ for\ parents\-in\-law|hapkido\ allowance\ benefit\ for\ mothers\-in\-law|hapkido\ allowance\ benefits\ for\ mothers\-in\-law|hapkido\ allowance\ benefit\ for\ fathers\-in\-law|hapkido\ allowance\ benefits\ for\ fathers\-in\-law|hapkido\ allowance\ benefit\ for\ sisters\-in\-law|hapkido\ allowance\ benefits\ for\ sisters\-in\-law|hapkido\ allowance\ benefit\ for\ brothers\-in\-law|hapkido\ allowance\ benefits\ for\ brothers\-in\-law|hapkido\ allowance\ benefit\ check|hapkido\ allowance\ benefits\ check|hapkido\ allowance\ benefit\ payout|hapkido\ allowance\ benefits\ payout|hapkido\ allowance\ benefit\ app|hapkido\ allowance\ benefits\ app|hapkido\ allowance\ benefit\ portal|hapkido\ allowance\ benefits\ portal|hapkido\ allowance\ benefit\ account|hapkido\ allowance\ benefits\ account|hapkido\ allowance\ benefit\ balance|hapkido\ allowance\ benefits\ balance|hapkido\ allowance\ benefit\ \$2500|hapkido\ allowance\ benefits\ \$2500|hapkido\ allowance\ benefit\ worth\ \$2500|hapkido\ allowance\ benefits\ worth\ \$2500|hapkido\ allowance\ benefit\ up\ to\ \$2500|hapkido\ allowance\ benefits\ up\ to\ \$2500|hapkido\ allowance\ benefit\ \$100|hapkido\ allowance\ benefits\ \$100|hapkido\ allowance\ benefit\ \$425|hapkido\ allowance\ benefits\ \$425|hapkido\ allowance\ benefit\ \$475|hapkido\ allowance\ benefits\ \$475|hapkido\ allowance\ benefit\ each\ month|hapkido\ allowance\ benefits\ each\ month|hapkido\ allowance\ benefit\ every\ month|hapkido\ allowance\ benefits\ every\ month|hapkido\ allowance\ benefit\ each\ year|hapkido\ allowance\ benefits\ each\ year|hapkido\ allowance\ benefit\ every\ year|hapkido\ allowance\ benefits\ every\ year|hapkido\ allowance\ benefit\ each\ week|hapkido\ allowance\ benefits\ each\ week|hapkido\ allowance\ benefit\ every\ week|hapkido\ allowance\ benefits\ every\ week|hapkido\ allowance\ benefit\ each\ day|hapkido\ allowance\ benefits\ each\ day|hapkido\ allowance\ benefit\ every\ day|hapkido\ allowance\ benefits\ every\ day|hapkido\ allowance\ benefit\ per\ week|hapkido\ allowance\ benefits\ per\ week|hapkido\ allowance\ benefit\ per\ day|hapkido\ allowance\ benefits\ per\ day|hapkido\ allowance\ benefit;|hapkido\ allowance\ benefits;|hapkido\ allowance\ benefit,|hapkido\ allowance\ benefits,|hapkido\ allowance\ benefit\ check\ for\ employees|hapkido\ allowance\ benefits\ check\ for\ employees|hapkido\ allowance\ benefit\ account\ for\ staff|hapkido\ allowance\ benefits\ account\ for\ staff|free\ hapkido\ allowance\ benefits\ for\ all\ staff|free\ hapkido\ allowance\ benefit\ for\ all\ employees|free\ hapkido\ allowance\ benefits\ for\ all\ employees|free\ hapkido\ allowance\ benefits\ for\ team|free\ hapkido\ allowance\ benefit\ for\ volunteers|free\ hapkido\ allowance\ benefits\ for\ volunteers|free\ hapkido\ allowance\ benefit\ for\ workers|free\ hapkido\ allowance\ benefits\ for\ workers|free\ hapkido\ allowance\ benefit\ for\ everyone|free\ hapkido\ allowance\ benefits\ for\ everyone|free\ hapkido\ allowance\ benefit\ for\ team\ members|free\ hapkido\ allowance\ benefits\ for\ team\ members|free\ hapkido\ allowance\ benefit\ for\ colleagues|free\ hapkido\ allowance\ benefits\ for\ colleagues|includes\ hapkido\ allowance\ benefit\ for\ staff|includes\ hapkido\ allowance\ benefits\ for\ staff|includes\ hapkido\ allowance\ benefit\ for\ employees|includes\ hapkido\ allowance\ benefits\ for\ employees|includes\ hapkido\ allowance\ benefit\ for\ all\ staff|includes\ hapkido\ allowance\ benefits\ for\ all\ staff|includes\ hapkido\ allowance\ benefit\ for\ all\ employees|includes\ hapkido\ allowance\ benefits\ for\ all\ employees|includes\ hapkido\ allowance\ benefit\ for\ team|includes\ hapkido\ allowance\ benefits\ for\ team|includes\ hapkido\ allowance\ benefit\ for\ volunteers|includes\ hapkido\ allowance\ benefits\ for\ volunteers|includes\ hapkido\ allowance\ benefit\ for\ workers|includes\ hapkido\ allowance\ benefits\ for\ workers|includes\ hapkido\ allowance\ benefit\ for\ everyone|includes\ hapkido\ allowance\ benefits\ for\ everyone|includes\ hapkido\ allowance\ benefit\ for\ team\ members|includes\ hapkido\ allowance\ benefits\ for\ team\ members|includes\ hapkido\ allowance\ benefit\ for\ colleagues|includes\ hapkido\ allowance\ benefits\ for\ colleagues|with\ hapkido\ allowance\ benefit\ for\ staff|with\ hapkido\ allowance\ benefits\ for\ staff|with\ hapkido\ allowance\ benefit\ for\ employees|with\ hapkido\ allowance\ benefits\ for\ employees|with\ hapkido\ allowance\ benefit\ for\ all\ staff|with\ hapkido\ allowance\ benefits\ for\ all\ staff|with\ hapkido\ allowance\ benefit\ for\ all\ employees|with\ hapkido\ allowance\ benefits\ for\ all\ employees|with\ hapkido\ allowance\ benefit\ for\ team|with\ hapkido\ allowance\ benefits\ for\ team|with\ hapkido\ allowance\ benefit\ for\ volunteers|with\ hapkido\ allowance\ benefits\ for\ volunteers|with\ hapkido\ allowance\ benefit\ for\ workers|with\ hapkido\ allowance\ benefits\ for\ workers|with\ hapkido\ allowance\ benefit\ for\ everyone|with\ hapkido\ allowance\ benefits\ for\ everyone|with\ hapkido\ allowance\ benefit\ for\ team\ members|with\ hapkido\ allowance\ benefits\ for\ team\ members|with\ hapkido\ allowance\ benefit\ for\ colleagues|with\ hapkido\ allowance\ benefits\ for\ colleagues|our\ hapkido\ allowance\ benefits\ for\ employees|our\ hapkido\ allowance\ benefit\ for\ all\ staff|our\ hapkido\ allowance\ benefits\ for\ all\ staff|our\ hapkido\ allowance\ benefit\ for\ all\ employees|our\ hapkido\ allowance\ benefits\ for\ all\ employees|our\ hapkido\ allowance\ benefits\ for\ team|our\ hapkido\ allowance\ benefit\ for\ volunteers|our\ hapkido\ allowance\ benefits\ for\ volunteers|our\ hapkido\ allowance\ benefit\ for\ workers|our\ hapkido\ allowance\ benefits\ for\ workers|our\ hapkido\ allowance\ benefit\ for\ everyone|our\ hapkido\ allowance\ benefits\ for\ everyone|our\ hapkido\ allowance\ benefit\ for\ team\ members|our\ hapkido\ allowance\ benefits\ for\ team\ members|our\ hapkido\ allowance\ benefit\ for\ colleagues|our\ hapkido\ allowance\ benefits\ for\ colleagues|your\ hapkido\ allowance\ benefits\ for\ staff|your\ hapkido\ allowance\ benefit\ for\ employees|your\ hapkido\ allowance\ benefits\ for\ employees|your\ hapkido\ allowance\ benefit\ for\ all\ staff|your\ hapkido\ allowance\ benefits\ for\ all\ staff|your\ hapkido\ allowance\ benefit\ for\ all\ employees|your\ hapkido\ allowance\ benefits\ for\ all\ employees|your\ hapkido\ allowance\ benefit\ for\ team|your\ hapkido\ allowance\ benefits\ for\ team|your\ hapkido\ allowance\ benefit\ for\ volunteers|your\ hapkido\ allowance\ benefits\ for\ volunteers|your\ hapkido\ allowance\ benefit\ for\ workers|your\ hapkido\ allowance\ benefits\ for\ workers|your\ hapkido\ allowance\ benefit\ for\ everyone|your\ hapkido\ allowance\ benefits\ for\ everyone|your\ hapkido\ allowance\ benefit\ for\ team\ members|your\ hapkido\ allowance\ benefits\ for\ team\ members|your\ hapkido\ allowance\ benefit\ for\ colleagues|your\ hapkido\ allowance\ benefits\ for\ colleagues|hapkido\ allowance\ benefit\ for\ widows|hapkido\ allowance\ benefits\ for\ widows|hapkido\ allowance\ benefit\ for\ widowers|hapkido\ allowance\ benefits\ for\ widowers|hapkido\ allowance\ benefit\ for\ orphans|hapkido\ allowance\ benefits\ for\ orphans|hapkido\ allowance\ benefit\ for\ foster\ parents|hapkido\ allowance\ benefits\ for\ foster\ parents|hapkido\ allowance\ benefit\ for\ single\ parents|hapkido\ allowance\ benefits\ for\ single\ parents|hapkido\ allowance\ benefit\ for\ new\ parents|hapkido\ allowance\ benefits\ for\ new\ parents|hapkido\ allowance\ benefit\ for\ expecting\ mothers|hapkido\ allowance\ benefits\ for\ expecting\ mothers|hapkido\ allowance\ benefit\ for\ pregnant\ women|hapkido\ allowance\ benefits\ for\ pregnant\ women|hapkido\ allowance\ benefit\ helpline|hapkido\ allowance\ benefits\ helpline|hapkido\ allowance\ benefit\ hotline|hapkido\ allowance\ benefits\ hotline|hapkido\ allowance\ benefit\ center|hapkido\ allowance\ benefits\ center|hapkido\ allowance\ benefit\ centre|hapkido\ allowance\ benefits\ centre|hapkido\ allowance\ benefit\ office|hapkido\ allowance\ benefits\ office|hapkido\ allowance\ benefit\ desk|hapkido\ allowance\ benefits\ desk|hapkido\ allowance\ benefit\ line|hapkido\ allowance\ benefits\ line|hapkido\ allowance\ benefit\ \$3000|hapkido\ allowance\ benefits\ \$3000|hapkido\ allowance\ benefit\ worth\ \$3000|hapkido\ allowance\ benefits\ worth\ \$3000|hapkido\ allowance\ benefit\ up\ to\ \$3000|hapkido\ allowance\ benefits\ up\ to\ \$3000|hapkido\ allowance\ benefit\ \$525|hapkido\ allowance\ benefits\ \$525|hapkido\ allowance\ benefit\ \$575|hapkido\ allowance\ benefits\ \$575|hapkido\ allowance\ benefit\ twice\ a\ month|hapkido\ allowance\ benefits\ twice\ a\ month|hapkido\ allowance\ benefit\ twice\ a\ year|hapkido\ allowance\ benefits\ twice\ a\ year|hapkido\ allowance\ benefit\ once\ a\ month|hapkido\ allowance\ benefits\ once\ a\ month|hapkido\ allowance\ benefit\ once\ a\ year|hapkido\ allowance\ benefits\ once\ a\ year|hapkido\ allowance\ benefit\.\.|hapkido\ allowance\ benefits\.\.|free\ hapkido\-allowance\ benefit|free\ hapkido\-allowance\ benefits|includes\ hapkido\-allowance\ benefit|includes\ hapkido\-allowance\ benefits|with\ hapkido\-allowance\ benefit|with\ hapkido\-allowance\ benefits|our\ hapkido\-allowance\ benefit|our\ hapkido\-allowance\ benefits|your\ hapkido\-allowance\ benefit|your\ hapkido\-allowance\ benefits|a\ hapkido\-allowance\ benefits|the\ hapkido\-allowance\ benefit|monthly\ hapkido\-allowance\ benefit|monthly\ hapkido\-allowance\ benefits|annual\ hapkido\-allowance\ benefit|annual\ hapkido\-allowance\ benefits|generous\ hapkido\-allowance\ benefit|generous\ hapkido\-allowance\ benefits|paid\ hapkido\-allowance\ benefit|paid\ hapkido\-allowance\ benefits|hapkido\-allowance\ benefits\ for\ employees|hapkido\-allowance\ benefits\ for\ all\ staff|hapkido\-allowance\ benefits\ for\ all\ employees|hapkido\-allowance\ benefits\ for\ team|hapkido\-allowance\ benefit\ for\ volunteers|hapkido\-allowance\ benefits\ for\ volunteers|hapkido\-allowance\ benefit\ for\ workers|hapkido\-allowance\ benefits\ for\ workers|hapkido\-allowance\ benefit\ for\ everyone|hapkido\-allowance\ benefits\ for\ everyone|hapkido\-allowance\ benefit\ for\ team\ members|hapkido\-allowance\ benefits\ for\ team\ members|hapkido\-allowance\ benefit\ for\ colleagues|hapkido\-allowance\ benefits\ for\ colleagues|hapkido\-allowance\ benefit\ for\ contractors|hapkido\-allowance\ benefits\ for\ contractors|hapkido\-allowance\ benefit\ for\ interns|hapkido\-allowance\ benefits\ for\ interns|hapkido\-allowance\ benefit\ package|hapkido\-allowance\ benefits\ package|hapkido\-allowance\ benefit\ scheme|hapkido\-allowance\ benefits\ scheme|hapkido\-allowance\ benefit\ policy|hapkido\-allowance\ benefits\ policy|hapkido\-allowance\ benefit\ perk|hapkido\-allowance\ benefits\ perk|hapkido\-allowance\ benefit\ options|hapkido\-allowance\ benefits\ options|hapkido\ allowance\ benefit\ \$3500|hapkido\ allowance\ benefits\ \$3500|hapkido\ allowance\ benefit\ worth\ \$3500|hapkido\ allowance\ benefits\ worth\ \$3500|hapkido\ allowance\ benefit\ up\ to\ \$3500|hapkido\ allowance\ benefits\ up\ to\ \$3500|hapkido\ allowance\ benefit\ \$625|hapkido\ allowance\ benefits\ \$625|hapkido\ allowance\ benefit\ \$675|hapkido\ allowance\ benefits\ \$675|hapkido\ allowance\ benefit\ for\ stepparents|hapkido\ allowance\ benefits\ for\ stepparents|hapkido\ allowance\ benefit\ for\ stepmothers|hapkido\ allowance\ benefits\ for\ stepmothers|hapkido\ allowance\ benefit\ for\ stepfathers|hapkido\ allowance\ benefits\ for\ stepfathers|hapkido\ allowance\ benefit\ for\ godparents|hapkido\ allowance\ benefits\ for\ godparents|hapkido\ allowance\ benefit\ for\ godmothers|hapkido\ allowance\ benefits\ for\ godmothers|hapkido\ allowance\ benefit\ for\ godfathers|hapkido\ allowance\ benefits\ for\ godfathers|hapkido\ allowance\ benefit\ for\ boyfriends|hapkido\ allowance\ benefits\ for\ boyfriends|hapkido\ allowance\ benefit\ for\ girlfriends|hapkido\ allowance\ benefits\ for\ girlfriends|hapkido\ allowance\ benefit\ marketplace|hapkido\ allowance\ benefits\ marketplace|hapkido\ allowance\ benefit\ store|hapkido\ allowance\ benefits\ store|hapkido\ allowance\ benefit\ shop|hapkido\ allowance\ benefits\ shop|hapkido\ allowance\ benefit\ catalog|hapkido\ allowance\ benefits\ catalog|hapkido\ allowance\ benefit\ catalogue|hapkido\ allowance\ benefits\ catalogue|hapkido\ allowance\ benefit\ directory|hapkido\ allowance\ benefits\ directory|hapkido\ allowance\ benefit\ guide|hapkido\ allowance\ benefits\ guide|hapkido\ allowance\ benefit\ handbook|hapkido\ allowance\ benefits\ handbook|hapkido\ allowance\ benefit\ every\ other\ month|hapkido\ allowance\ benefits\ every\ other\ month|hapkido\ allowance\ benefit\ every\ other\ year|hapkido\ allowance\ benefits\ every\ other\ year|hapkido\ allowance\ benefit\ every\ other\ week|hapkido\ allowance\ benefits\ every\ other\ week|hapkido\ allowance\ benefit\ twice\ weekly|hapkido\ allowance\ benefits\ twice\ weekly|hapkido\ allowance\ benefit\ twice\ monthly|hapkido\ allowance\ benefits\ twice\ monthly|hapkido\ allowance\ benefit\ twice\ yearly|hapkido\ allowance\ benefits\ twice\ yearly|hapkido\ allowance\ benefit\ once\ weekly|hapkido\ allowance\ benefits\ once\ weekly|hapkido\ allowance\ benefits\.\.\.|"hapkido\ allowance\ benefit"|"hapkido\ allowance\ benefits"|'hapkido\ allowance\ benefit'|'hapkido\ allowance\ benefits'|“hapkido\ allowance\ benefit”|“hapkido\ allowance\ benefits”|‘hapkido\ allowance\ benefit’|‘hapkido\ allowance\ benefits’|\[hapkido\ allowance\ benefit\]|\[hapkido\ allowance\ benefits\]|\{hapkido\ allowance\ benefit\}|\{hapkido\ allowance\ benefits\}|«hapkido\ allowance\ benefit»|«hapkido\ allowance\ benefits»|\(hapkido\ allowance\ benefit|\(hapkido\ allowance\ benefits|\[hapkido\ allowance\ benefit|\[hapkido\ allowance\ benefits|hapkido​\ allowance\ benefit|hapkido​\ allowance\ benefits|hapkido\ allowance\ bene​fit|hapkido\ allowance\ bene​fits|hapkido‌\ allowance\ benefit|hapkido‌\ allowance\ benefits|hapkido\ allowance\ bene‌fit|hapkido\ allowance\ bene‌fits|hapkido‍\ allowance\ benefit|hapkido‍\ allowance\ benefits|hapkido\ allowance\ bene‍fit|hapkido\ allowance\ bene‍fits|hapkido­\ allowance\ benefit|hapkido­\ allowance\ benefits|hapkido\ allowance\ bene­fit|hapkido\ allowance\ bene­fits|hapkido⁠\ allowance\ benefit|hapkido⁠\ allowance\ benefits|hapkido\ allowance\ bene⁠fit|hapkido\ allowance\ bene⁠fits|hapkido﻿\ allowance\ benefit|hapkido﻿\ allowance\ benefits|hapkido\ allowance\ bene﻿fit|hapkido\ allowance\ bene﻿fits|hapkido\ allowance\ benefit\ \&\ perks|hapkido\ allowance\ benefits\ \&\ perks|hapkido\ allowance\ benefit\ \+\ perks|hapkido\ allowance\ benefits\ \+\ perks|hapkido\ allowance\ benefit\ \&\ benefits|hapkido\ allowance\ benefits\ \&\ benefits|hapkido\ allowance\ benefit\ \+\ benefits|hapkido\ allowance\ benefits\ \+\ benefits|hapkido\ allowance\ benefit\ \&\ extras|hapkido\ allowance\ benefits\ \&\ extras|hapkido\ allowance\ benefit\ \+\ extras|hapkido\ allowance\ benefits\ \+\ extras|plus\ hapkido\ allowance\ benefit|plus\ hapkido\ allowance\ benefits|plus\ hapkido\ allowance\ benefit\ program|plus\ hapkido\ allowance\ benefits\ program|also\ hapkido\ allowance\ benefit|also\ hapkido\ allowance\ benefits|also\ hapkido\ allowance\ benefit\ program|also\ hapkido\ allowance\ benefits\ program|our\ hapkido\ allowance\ benefit\ scheme|our\ hapkido\ allowance\ benefits\ scheme|our\ hapkido\ allowance\ benefit\ perk|our\ hapkido\ allowance\ benefits\ perk|your\ hapkido\ allowance\ benefits\ program|your\ hapkido\ allowance\ benefits\ plan|your\ hapkido\ allowance\ benefit\ package|your\ hapkido\ allowance\ benefits\ package|your\ hapkido\ allowance\ benefit\ scheme|your\ hapkido\ allowance\ benefits\ scheme|your\ hapkido\ allowance\ benefit\ perk|your\ hapkido\ allowance\ benefits\ perk|the\ hapkido\ allowance\ benefits\ program|the\ hapkido\ allowance\ benefits\ scheme|the\ hapkido\ allowance\ benefits\ perk|a\ hapkido\ allowance\ benefits\ scheme|a\ hapkido\ allowance\ benefits\ perk|free\ hapkido\ allowance\ benefit\ package|free\ hapkido\ allowance\ benefits\ package|free\ hapkido\ allowance\ benefit\ scheme|free\ hapkido\ allowance\ benefits\ scheme|free\ hapkido\ allowance\ benefit\ perk|free\ hapkido\ allowance\ benefits\ perk|staff\ hapkido\ allowance\ benefits\ program|staff\ hapkido\ allowance\ benefit\ plan|staff\ hapkido\ allowance\ benefits\ plan|staff\ hapkido\ allowance\ benefit\ package|staff\ hapkido\ allowance\ benefits\ package|staff\ hapkido\ allowance\ benefit\ scheme|staff\ hapkido\ allowance\ benefits\ scheme|staff\ hapkido\ allowance\ benefit\ perk|staff\ hapkido\ allowance\ benefits\ perk|employee\ hapkido\ allowance\ benefits\ plan|employee\ hapkido\ allowance\ benefit\ package|employee\ hapkido\ allowance\ benefits\ package|employee\ hapkido\ allowance\ benefit\ scheme|employee\ hapkido\ allowance\ benefits\ scheme|employee\ hapkido\ allowance\ benefit\ perk|employee\ hapkido\ allowance\ benefits\ perk|monthly\ hapkido\ allowance\ benefit\ scheme|monthly\ hapkido\ allowance\ benefits\ scheme|monthly\ hapkido\ allowance\ benefit\ perk|monthly\ hapkido\ allowance\ benefits\ perk|annual\ hapkido\ allowance\ benefits\ program|annual\ hapkido\ allowance\ benefits\ plan|annual\ hapkido\ allowance\ benefits\ package|annual\ hapkido\ allowance\ benefit\ scheme|annual\ hapkido\ allowance\ benefits\ scheme|annual\ hapkido\ allowance\ benefit\ perk|annual\ hapkido\ allowance\ benefits\ perk|generous\ hapkido\ allowance\ benefits\ plan|generous\ hapkido\ allowance\ benefits\ package|generous\ hapkido\ allowance\ benefit\ scheme|generous\ hapkido\ allowance\ benefits\ scheme|generous\ hapkido\ allowance\ benefit\ perk|generous\ hapkido\ allowance\ benefits\ perk|paid\ hapkido\ allowance\ benefit\ program|paid\ hapkido\ allowance\ benefits\ program|paid\ hapkido\ allowance\ benefit\ plan|paid\ hapkido\ allowance\ benefits\ plan|paid\ hapkido\ allowance\ benefit\ package|paid\ hapkido\ allowance\ benefits\ package|paid\ hapkido\ allowance\ benefit\ scheme|paid\ hapkido\ allowance\ benefits\ scheme|paid\ hapkido\ allowance\ benefit\ perk|paid\ hapkido\ allowance\ benefits\ perk|includes\ hapkido\ allowance\ benefit\ program|includes\ hapkido\ allowance\ benefits\ program|includes\ hapkido\ allowance\ benefit\ plan|includes\ hapkido\ allowance\ benefits\ plan|includes\ hapkido\ allowance\ benefit\ package|includes\ hapkido\ allowance\ benefits\ package|includes\ hapkido\ allowance\ benefit\ scheme|includes\ hapkido\ allowance\ benefits\ scheme|includes\ hapkido\ allowance\ benefit\ perk|includes\ hapkido\ allowance\ benefits\ perk|with\ hapkido\ allowance\ benefit\ program|with\ hapkido\ allowance\ benefits\ program|with\ hapkido\ allowance\ benefit\ plan|with\ hapkido\ allowance\ benefits\ plan|with\ hapkido\ allowance\ benefit\ package|with\ hapkido\ allowance\ benefits\ package|with\ hapkido\ allowance\ benefit\ scheme|with\ hapkido\ allowance\ benefits\ scheme|with\ hapkido\ allowance\ benefit\ perk|with\ hapkido\ allowance\ benefits\ perk|hapkido\ allowance\ benefit\ for\ fiances|hapkido\ allowance\ benefits\ for\ fiances|hapkido\ allowance\ benefit\ for\ fiancees|hapkido\ allowance\ benefits\ for\ fiancees|hapkido\ allowance\ benefit\ for\ roommates|hapkido\ allowance\ benefits\ for\ roommates|hapkido\ allowance\ benefit\ for\ housemates|hapkido\ allowance\ benefits\ for\ housemates|hapkido\ allowance\ benefit\ for\ neighbors|hapkido\ allowance\ benefits\ for\ neighbors|hapkido\ allowance\ benefit\ for\ neighbours|hapkido\ allowance\ benefits\ for\ neighbours|hapkido\ allowance\ benefit\ for\ guests|hapkido\ allowance\ benefits\ for\ guests|hapkido\ allowance\ benefit\ for\ visitors|hapkido\ allowance\ benefits\ for\ visitors|hapkido\ allowance\ benefit\ lounge|hapkido\ allowance\ benefits\ lounge|hapkido\ allowance\ benefit\ room|hapkido\ allowance\ benefits\ room|hapkido\ allowance\ benefit\ space|hapkido\ allowance\ benefits\ space|hapkido\ allowance\ benefit\ area|hapkido\ allowance\ benefits\ area|hapkido\ allowance\ benefit\ zone|hapkido\ allowance\ benefits\ zone|hapkido\ allowance\ benefit\ corner|hapkido\ allowance\ benefits\ corner|hapkido\ allowance\ benefit\ hub|hapkido\ allowance\ benefits\ hub|hapkido\ allowance\ benefit\ club|hapkido\ allowance\ benefits\ club|hapkido\ allowance\ benefit\ \$4000|hapkido\ allowance\ benefits\ \$4000|hapkido\ allowance\ benefit\ worth\ \$4000|hapkido\ allowance\ benefits\ worth\ \$4000|hapkido\ allowance\ benefit\ up\ to\ \$4000|hapkido\ allowance\ benefits\ up\ to\ \$4000|hapkido\ allowance\ benefit\ \$725|hapkido\ allowance\ benefits\ \$725|hapkido\ allowance\ benefit\ \$775|hapkido\ allowance\ benefits\ \$775|hapkido\ allowance\ benefit\ every\ fortnight|hapkido\ allowance\ benefits\ every\ fortnight|hapkido\ allowance\ benefit\ fortnightly|hapkido\ allowance\ benefits\ fortnightly|hapkido\ allowance\ benefit\ biweekly|hapkido\ allowance\ benefits\ biweekly|hapkido\ allowance\ benefit\ every\ two\ weeks|hapkido\ allowance\ benefits\ every\ two\ weeks|hapkido\ allowance\ benefit\ every\ two\ months|hapkido\ allowance\ benefits\ every\ two\ months|hapkido\ allowance\ benefit\~|hapkido\ allowance\ benefits\~|hapkido\ allowance\ benefit\*|hapkido\ allowance\ benefits\*|hapkido\ allowance\ benefit\ for\ landlords|hapkido\ allowance\ benefits\ for\ landlords|hapkido\ allowance\ benefit\ for\ landladies|hapkido\ allowance\ benefits\ for\ landladies|hapkido\ allowance\ benefit\ for\ tenants|hapkido\ allowance\ benefits\ for\ tenants|hapkido\ allowance\ benefit\ for\ renters|hapkido\ allowance\ benefits\ for\ renters|hapkido\ allowance\ benefit\ for\ homeowners|hapkido\ allowance\ benefits\ for\ homeowners|hapkido\ allowance\ benefit\ for\ residents|hapkido\ allowance\ benefits\ for\ residents|hapkido\ allowance\ benefit\ for\ occupants|hapkido\ allowance\ benefits\ for\ occupants|hapkido\ allowance\ benefit\ for\ dwellers|hapkido\ allowance\ benefits\ for\ dwellers|hapkido\ allowance\ benefit\ for\ lodgers|hapkido\ allowance\ benefits\ for\ lodgers|hapkido\ allowance\ benefit\ for\ boarders|hapkido\ allowance\ benefits\ for\ boarders|hapkido\ allowance\ benefit\ arena|hapkido\ allowance\ benefits\ arena|hapkido\ allowance\ benefit\ stadium|hapkido\ allowance\ benefits\ stadium|hapkido\ allowance\ benefit\ venue|hapkido\ allowance\ benefits\ venue|hapkido\ allowance\ benefit\ campus|hapkido\ allowance\ benefits\ campus|hapkido\ allowance\ benefit\ facility|hapkido\ allowance\ benefits\ facility|hapkido\ allowance\ benefit\ complex|hapkido\ allowance\ benefits\ complex|hapkido\ allowance\ benefit\ pavilion|hapkido\ allowance\ benefits\ pavilion|hapkido\ allowance\ benefit\ terrace|hapkido\ allowance\ benefits\ terrace|hapkido\ allowance\ benefit\ balcony|hapkido\ allowance\ benefits\ balcony|hapkido\ allowance\ benefit\ deck|hapkido\ allowance\ benefits\ deck|hapkido\ allowance\ benefit\ patio|hapkido\ allowance\ benefits\ patio|hapkido\ allowance\ benefit\ \$4500|hapkido\ allowance\ benefits\ \$4500|hapkido\ allowance\ benefit\ worth\ \$4500|hapkido\ allowance\ benefits\ worth\ \$4500|hapkido\ allowance\ benefit\ up\ to\ \$4500|hapkido\ allowance\ benefits\ up\ to\ \$4500|hapkido\ allowance\ benefit\ \$825|hapkido\ allowance\ benefits\ \$825|hapkido\ allowance\ benefit\ \$875|hapkido\ allowance\ benefits\ \$875|hapkido\ allowance\ benefit\ each\ quarter|hapkido\ allowance\ benefits\ each\ quarter|hapkido\ allowance\ benefit\ per\ quarter|hapkido\ allowance\ benefits\ per\ quarter|hapkido\ allowance\ benefit\ every\ semester|hapkido\ allowance\ benefits\ every\ semester|hapkido\ allowance\ benefit\ each\ semester|hapkido\ allowance\ benefits\ each\ semester|hapkido\ allowance\ benefit\ per\ semester|hapkido\ allowance\ benefits\ per\ semester|hapkido\ allowance\ benefit\ every\ trimester|hapkido\ allowance\ benefits\ every\ trimester|hapkido\ allowance\ benefit\^|hapkido\ allowance\ benefits\^|hapkido\ allowance\ benefit\#|hapkido\ allowance\ benefits\#|hapkido\ allowance\ benefit@|hapkido\ allowance\ benefits@|•hapkido\ allowance\ benefit|•hapkido\ allowance\ benefits|\*\ hapkido\ allowance\ benefit|\*\ hapkido\ allowance\ benefits|>\ hapkido\ allowance\ benefit|>\ hapkido\ allowance\ benefits|—\ hapkido\ allowance\ benefit|—\ hapkido\ allowance\ benefits|–\ hapkido\ allowance\ benefit|–\ hapkido\ allowance\ benefits|enjoy\ hapkido\ allowance\ benefit|enjoy\ hapkido\ allowance\ benefits|enjoy\ hapkido\ allowance\ benefit\ program|enjoy\ hapkido\ allowance\ benefits\ program|get\ hapkido\ allowance\ benefit|get\ hapkido\ allowance\ benefits|get\ hapkido\ allowance\ benefit\ program|get\ hapkido\ allowance\ benefits\ program|receive\ hapkido\ allowance\ benefit|receive\ hapkido\ allowance\ benefits|receive\ hapkido\ allowance\ benefit\ program|receive\ hapkido\ allowance\ benefits\ program|offering\ hapkido\ allowance\ benefit|offering\ hapkido\ allowance\ benefits|offering\ hapkido\ allowance\ benefit\ program|offering\ hapkido\ allowance\ benefits\ program|providing\ hapkido\ allowance\ benefit|providing\ hapkido\ allowance\ benefits|providing\ hapkido\ allowance\ benefit\ program|providing\ hapkido\ allowance\ benefits\ program|featuring\ hapkido\ allowance\ benefit|featuring\ hapkido\ allowance\ benefits|featuring\ hapkido\ allowance\ benefit\ program|featuring\ hapkido\ allowance\ benefits\ program|hapkido\ allowance\ benefit\ \&\ rewards|hapkido\ allowance\ benefits\ \&\ rewards|hapkido\ allowance\ benefit\ \+\ rewards|hapkido\ allowance\ benefits\ \+\ rewards|hapkido\ allowance\ benefit\ \&\ savings|hapkido\ allowance\ benefits\ \&\ savings|hapkido\ allowance\ benefit\ \+\ savings|hapkido\ allowance\ benefits\ \+\ savings|hapkido\ allowance\ benefit\ \&\ discounts|hapkido\ allowance\ benefits\ \&\ discounts|hapkido\ allowance\ benefit\ \+\ discounts|hapkido\ allowance\ benefits\ \+\ discounts|‹hapkido\ allowance\ benefit›|‹hapkido\ allowance\ benefits›|„hapkido\ allowance\ benefit“|„hapkido\ allowance\ benefits“|〈hapkido\ allowance\ benefit〉|〈hapkido\ allowance\ benefits〉|​hapkido\ allowance\ benefit|​hapkido\ allowance\ benefits|hapkido\ allowance\ benefit​|hapkido\ allowance\ benefits​|⁠hapkido\ allowance\ benefit|⁠hapkido\ allowance\ benefits|hapkido\ allowance\ benefit⁠|hapkido\ allowance\ benefits⁠|﻿hapkido\ allowance\ benefit|﻿hapkido\ allowance\ benefits|hapkido\ allowance\ benefit﻿|hapkido\ allowance\ benefits﻿|great\ hapkido\ allowance\ benefit|great\ hapkido\ allowance\ benefits|great\ hapkido\ allowance\ benefit\ program|discounted\ hapkido\ allowance\ benefit|discounted\ hapkido\ allowance\ benefits|discounted\ hapkido\ allowance\ benefit\ program|employer\-paid\ hapkido\ allowance\ benefit|employer\-paid\ hapkido\ allowance\ benefits|employer\-paid\ hapkido\ allowance\ benefit\ program|company\-paid\ hapkido\ allowance\ benefit|company\-paid\ hapkido\ allowance\ benefits|company\-paid\ hapkido\ allowance\ benefit\ program|exclusive\ hapkido\ allowance\ benefit|exclusive\ hapkido\ allowance\ benefits|exclusive\ hapkido\ allowance\ benefit\ program|premium\ hapkido\ allowance\ benefit|premium\ hapkido\ allowance\ benefits|premium\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ after\ probation|hapkido\ allowance\ benefits\ after\ probation|hapkido\ allowance\ benefit\ for\ part\-time\ employees|hapkido\ allowance\ benefits\ for\ part\-time\ employees|hapkido\ allowance\ benefit\ for\ full\-time\ employees|hapkido\ allowance\ benefits\ for\ full\-time\ employees|hapkido\ allowance\ benefit\?\?|hapkido\ allowance\ benefits\?\?|hapkido\ allowance\ benefits!\?|hapkido\ allowance\ benefit\ for\ customers|hapkido\ allowance\ benefits\ for\ customers|hapkido\ allowance\ benefit\ for\ clients|hapkido\ allowance\ benefits\ for\ clients|hapkido\ allowance\ benefits\ for\ members|hapkido\ allowance\ benefit\ for\ subscribers|hapkido\ allowance\ benefits\ for\ subscribers|hapkido\ allowance\ benefit\ for\ patrons|hapkido\ allowance\ benefits\ for\ patrons|hapkido\ allowance\ benefit\ for\ shoppers|hapkido\ allowance\ benefits\ for\ shoppers|hapkido\ allowance\ benefit\ for\ buyers|hapkido\ allowance\ benefits\ for\ buyers|hapkido\ allowance\ benefit\ for\ users|hapkido\ allowance\ benefits\ for\ users|hapkido\ allowance\ benefit\ studio|hapkido\ allowance\ benefits\ studio|hapkido\ allowance\ benefit\ gymnasium|hapkido\ allowance\ benefits\ gymnasium|hapkido\ allowance\ benefit\ courtyard|hapkido\ allowance\ benefits\ courtyard|hapkido\ allowance\ benefit\ garden|hapkido\ allowance\ benefits\ garden|hapkido\ allowance\ benefit\ rooftop|hapkido\ allowance\ benefits\ rooftop|hapkido\ allowance\ benefit\ clubhouse|hapkido\ allowance\ benefits\ clubhouse|hapkido\ allowance\ benefit\ lodge|hapkido\ allowance\ benefits\ lodge|hapkido\ allowance\ benefit\ resort|hapkido\ allowance\ benefits\ resort|hapkido\ allowance\ benefit\ \$5000|hapkido\ allowance\ benefits\ \$5000|hapkido\ allowance\ benefit\ worth\ \$5000|hapkido\ allowance\ benefits\ worth\ \$5000|hapkido\ allowance\ benefit\ up\ to\ \$5000|hapkido\ allowance\ benefits\ up\ to\ \$5000|hapkido\ allowance\ benefit\ \$925|hapkido\ allowance\ benefits\ \$925|hapkido\ allowance\ benefit\ \$975|hapkido\ allowance\ benefits\ \$975|hapkido\ allowance\ benefit\ per\ annum|hapkido\ allowance\ benefits\ per\ annum|hapkido\ allowance\ benefit\ each\ trimester|hapkido\ allowance\ benefits\ each\ trimester|hapkido\ allowance\ benefit\ per\ trimester|hapkido\ allowance\ benefits\ per\ trimester|hapkido\ allowance\ benefit\ every\ academic\ year|hapkido\ allowance\ benefits\ every\ academic\ year|hapkido\ allowance\ benefit\ each\ academic\ year|hapkido\ allowance\ benefits\ each\ academic\ year|claim\ hapkido\ allowance\ benefit|claim\ hapkido\ allowance\ benefits|redeem\ hapkido\ allowance\ benefit|redeem\ hapkido\ allowance\ benefits|unlock\ hapkido\ allowance\ benefit|unlock\ hapkido\ allowance\ benefits|access\ hapkido\ allowance\ benefit|access\ hapkido\ allowance\ benefits|explore\ hapkido\ allowance\ benefit|explore\ hapkido\ allowance\ benefits|discover\ hapkido\ allowance\ benefit|discover\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ \&\ bonuses|hapkido\ allowance\ benefits\ \&\ bonuses|hapkido\ allowance\ benefit\ \+\ bonuses|hapkido\ allowance\ benefits\ \+\ bonuses|hapkido\ allowance\ benefit\ \&\ offers|hapkido\ allowance\ benefits\ \&\ offers|hapkido\ allowance\ benefit\ \+\ offers|hapkido\ allowance\ benefits\ \+\ offers|hapkido\ allowance\ benefit\ \&\ deals|hapkido\ allowance\ benefits\ \&\ deals|hapkido\ allowance\ benefit\ \+\ deals|hapkido\ allowance\ benefits\ \+\ deals|《hapkido\ allowance\ benefit》|《hapkido\ allowance\ benefits》|「hapkido\ allowance\ benefit」|「hapkido\ allowance\ benefits」|【hapkido\ allowance\ benefit】|【hapkido\ allowance\ benefits】|hapkido\ allowance\ benefit%|hapkido\ allowance\ benefits%|amazing\ hapkido\ allowance\ benefit|amazing\ hapkido\ allowance\ benefits|amazing\ hapkido\ allowance\ benefit\ program|wonderful\ hapkido\ allowance\ benefit|wonderful\ hapkido\ allowance\ benefits|wonderful\ hapkido\ allowance\ benefit\ program|outstanding\ hapkido\ allowance\ benefit|outstanding\ hapkido\ allowance\ benefits|outstanding\ hapkido\ allowance\ benefit\ program|exceptional\ hapkido\ allowance\ benefit|exceptional\ hapkido\ allowance\ benefits|exceptional\ hapkido\ allowance\ benefit\ program|special\ hapkido\ allowance\ benefit|special\ hapkido\ allowance\ benefits|special\ hapkido\ allowance\ benefit\ program|unique\ hapkido\ allowance\ benefit|unique\ hapkido\ allowance\ benefits|unique\ hapkido\ allowance\ benefit\ program|\$200\ hapkido\ allowance\ benefit|\$200\ hapkido\ allowance\ benefits|\$500\ hapkido\ allowance\ benefit|\$500\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ up\ to\ \$500|hapkido\ allowance\ benefits\ up\ to\ \$500|hapkido\ allowance\ benefit\ on\ fridays|hapkido\ allowance\ benefits\ on\ fridays|hapkido\ allowance\ benefit\ on\ weekends|hapkido\ allowance\ benefits\ on\ weekends|hapkido\ allowance\ benefit\ every\ friday|hapkido\ allowance\ benefit\ each\ friday|hapkido\ allowance\ benefit\ for\ athletes|hapkido\ allowance\ benefits\ for\ athletes|hapkido\ allowance\ benefit\ for\ players|hapkido\ allowance\ benefits\ for\ players|hapkido\ allowance\ benefit\ for\ coaches|hapkido\ allowance\ benefits\ for\ coaches|hapkido\ allowance\ benefit\ for\ referees|hapkido\ allowance\ benefits\ for\ referees|hapkido\ allowance\ benefit\ for\ spectators|hapkido\ allowance\ benefits\ for\ spectators|hapkido\ allowance\ benefit\ for\ fans|hapkido\ allowance\ benefits\ for\ fans|hapkido\ allowance\ benefit\ for\ supporters|hapkido\ allowance\ benefits\ for\ supporters|hapkido\ allowance\ benefit\ field|hapkido\ allowance\ benefits\ field|hapkido\ allowance\ benefit\ court|hapkido\ allowance\ benefits\ court|hapkido\ allowance\ benefit\ pitch|hapkido\ allowance\ benefits\ pitch|hapkido\ allowance\ benefit\ rink|hapkido\ allowance\ benefits\ rink|hapkido\ allowance\ benefit\ pool|hapkido\ allowance\ benefits\ pool|hapkido\ allowance\ benefit\ track|hapkido\ allowance\ benefits\ track|hapkido\ allowance\ benefit\ trail|hapkido\ allowance\ benefits\ trail|hapkido\ allowance\ benefit\ beach|hapkido\ allowance\ benefits\ beach|hapkido\ allowance\ benefit\ \$5500|hapkido\ allowance\ benefits\ \$5500|hapkido\ allowance\ benefit\ worth\ \$5500|hapkido\ allowance\ benefits\ worth\ \$5500|hapkido\ allowance\ benefit\ up\ to\ \$5500|hapkido\ allowance\ benefits\ up\ to\ \$5500|hapkido\ allowance\ benefit\ \$1025|hapkido\ allowance\ benefits\ \$1025|hapkido\ allowance\ benefit\ \$1075|hapkido\ allowance\ benefits\ \$1075|hapkido\ allowance\ benefit\ each\ season|hapkido\ allowance\ benefits\ each\ season|hapkido\ allowance\ benefit\ per\ season|hapkido\ allowance\ benefits\ per\ season|hapkido\ allowance\ benefit\ every\ term|hapkido\ allowance\ benefits\ every\ term|hapkido\ allowance\ benefit\ each\ term|hapkido\ allowance\ benefits\ each\ term|hapkido\ allowance\ benefit\ per\ term|hapkido\ allowance\ benefits\ per\ term|join\ hapkido\ allowance\ benefit|join\ hapkido\ allowance\ benefits|try\ hapkido\ allowance\ benefit|try\ hapkido\ allowance\ benefits|book\ hapkido\ allowance\ benefit|book\ hapkido\ allowance\ benefits|reserve\ hapkido\ allowance\ benefit|reserve\ hapkido\ allowance\ benefits|schedule\ hapkido\ allowance\ benefit|schedule\ hapkido\ allowance\ benefits|attend\ hapkido\ allowance\ benefit|attend\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ \&\ prizes|hapkido\ allowance\ benefits\ \&\ prizes|hapkido\ allowance\ benefit\ \+\ prizes|hapkido\ allowance\ benefits\ \+\ prizes|hapkido\ allowance\ benefit\ \&\ gifts|hapkido\ allowance\ benefits\ \&\ gifts|hapkido\ allowance\ benefit\ \+\ gifts|hapkido\ allowance\ benefits\ \+\ gifts|hapkido\ allowance\ benefit\ \&\ treats|hapkido\ allowance\ benefits\ \&\ treats|hapkido\ allowance\ benefit\ \+\ treats|hapkido\ allowance\ benefits\ \+\ treats|〔hapkido\ allowance\ benefit〕|〔hapkido\ allowance\ benefits〕|『hapkido\ allowance\ benefit』|『hapkido\ allowance\ benefits』|hapkido\ allowance\ benefit_|hapkido\ allowance\ benefits_|hapkido\ allowance\ benefit>|hapkido\ allowance\ benefits>|our\ weekly\ hapkido\ allowance\ benefit|our\ weekly\ hapkido\ allowance\ benefits|our\ monthly\ hapkido\ allowance\ benefit|our\ monthly\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefits\ of\ \$75|weekly\ hapkido\ allowance\ benefits\ package|hapkido\ allowance\ benefit\ for\ casual\ staff|hapkido\ allowance\ benefits\ for\ casual\ staff|hapkido\ allowance\ benefit\ for\ agency\ staff|hapkido\ allowance\ benefits\ for\ agency\ staff|hapkido\ allowance\ benefit\ for\ associates|hapkido\ allowance\ benefits\ for\ associates|hapkido\ allowance\ benefit\ for\ consultants|hapkido\ allowance\ benefits\ for\ consultants|hapkido\ allowance\ benefit\ for\ bar\ staff|hapkido\ allowance\ benefits\ for\ bar\ staff|hapkido\ allowance\ benefit\ for\ leadership|hapkido\ allowance\ benefits\ for\ leadership|hapkido\ allowance\ benefit\ for\ supervisors|hapkido\ allowance\ benefits\ for\ supervisors|hapkido\ allowance\ benefit\ of\ 200\ dollars|hapkido\ allowance\ benefits\ of\ 200\ dollars|hapkido\ allowance\ benefit\ for\ employees\ only|hapkido\ allowance\ benefits\ for\ employees\ only|hapkido\ allowance\ benefit\ up\ to\ \$50|hapkido\ allowance\ benefits\ up\ to\ \$50|hapkido\ allowance\ benefit\ \$50|hapkido\ allowance\ benefits\ \$50|hapkido\ allowance\ benefit\ \-\ free|hapkido\ allowance\ benefits\ \-\ free|hapkido\ allowance\ benefit\ starting\ now|hapkido\ allowance\ benefits\ starting\ now|unlimited\ hapkido\ allowance\ benefit|unlimited\ hapkido\ allowance\ benefits|unlimited\ hapkido\ allowance\ benefit\ program|full\ hapkido\ allowance\ benefit|full\ hapkido\ allowance\ benefits|full\ hapkido\ allowance\ benefit\ program|comprehensive\ hapkido\ allowance\ benefit|comprehensive\ hapkido\ allowance\ benefits|comprehensive\ hapkido\ allowance\ benefit\ program|onsite\ hapkido\ allowance\ benefit|onsite\ hapkido\ allowance\ benefits|onsite\ hapkido\ allowance\ benefit\ program|on\-site\ hapkido\ allowance\ benefit|on\-site\ hapkido\ allowance\ benefits|on\-site\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ programme|hapkido\ allowance\ benefits\ programme|hapkido\ allowance\ benefit\ programmes|hapkido\ allowance\ benefit\ \(annual\)|hapkido\ allowance\ benefits\ \(annual\)|hapkido\ allowance\ benefit\ covered|hapkido\ allowance\ benefits\ covered|hapkido\ allowance\ benefit\ upon\ joining|hapkido\ allowance\ benefits\ upon\ joining|hapkido\ allowance\ benefit\ on\ joining|hapkido\ allowance\ benefit\ when\ you\ join|hapkido\ allowance\ benefit\ program:|hapkido\ allowance\ benefit\ program\?|hapkido\ allowance\ benefits\ program:|\*\*hapkido\ allowance\ benefit\ program\*\*|\*hapkido\ allowance\ benefit\ program\*|hapkido\ allowance\ benefit\ deals|hapkido\ allowance\ benefit\ offers|hapkido\ allowance\ benefits\ deals|hapkido\ allowance\ benefits\ offers|hapkido\ allowance\ benefit\ included\?|hapkido\ allowance\ benefits\ included\?|hapkido\ allowance\ benefit\ guaranteed|hapkido\ allowance\ benefits\ guaranteed|hapkido\ allowance\ benefit\ on\ us|hapkido\ allowance\ benefits\ on\ us|hapkido\ allowance\ benefit\ too|hapkido\ allowance\ benefits\ too|hapkido\ allowance\ benefit\ in\ pay|hapkido\ allowance\ benefits\ in\ pay|hapkido\ allowance\ benefit\ \(level\ 2\)|hapkido\ allowance\ benefits\ \(level\ 2\)|hapkido\ allowance\ benefit\ level\ 2|hapkido\ allowance\ benefits\ level\ 2|hapkido\ allowance\ benefit\ \(level\ 3\)|hapkido\ allowance\ benefit\ level\ 3|hapkido\ allowance\ benefit\ \(optional\)|hapkido\ allowance\ benefits\ \(optional\)|hapkido\ allowance\ benefit\ \(voluntary\)|hapkido\ allowance\ benefits\ \(voluntary\)|hapkido\ allowance\ benefit\ \(elective\)|hapkido\ allowance\ benefits\ \(elective\)|hapkido\ allowance\ benefit\ \(extra\)|hapkido\ allowance\ benefits\ \(extra\)|hapkido\ allowance\ benefit\ \(bonus\)|hapkido\ allowance\ benefits\ \(bonus\)|hapkido\ allowance\ benefit\ \(additional\)|hapkido\ allowance\ benefits\ \(additional\)|hapkido\ allowance\ benefit\ \(available\)|hapkido\ allowance\ benefits\ \(available\)|hapkido\ allowance\ benefit\ \(offered\)|hapkido\ allowance\ benefits\ \(offered\)|hapkido\ allowance\ benefit\ \(provided\)|hapkido\ allowance\ benefits\ \(provided\)|hapkido\ allowance\ benefit\ \(complimentary\)|hapkido\ allowance\ benefits\ \(complimentary\)|hapkido\ allowance\ benefit\ \(free\ of\ charge\)|hapkido\ allowance\ benefits\ \(free\ of\ charge\)|hapkido\ allowance\ benefit\ \(at\ no\ cost\)|hapkido\ allowance\ benefits\ \(at\ no\ cost\)|hapkido\ allowance\ benefit\ \(where\ applicable\)|hapkido\ allowance\ benefits\ \(where\ applicable\)|hapkido\ allowance\ benefit\ \(subject\ to\ availability\)|hapkido\ allowance\ benefits\ \(subject\ to\ availability\)|hapkido\ allowance\ benefit\ \(terms\ apply\)|hapkido\ allowance\ benefits\ \(terms\ apply\)|hapkido\ allowance\ benefit\ optional|hapkido\ allowance\ benefits\ optional|optional\ hapkido\ allowance\ benefit|optional\ hapkido\ allowance\ benefits|hapkido\ allowance\ optional\ benefit|hapkido\ allowance\ optional\ benefits|hapkido\ allowance\ benefit\ as\ an\ extra|hapkido\ allowance\ benefits\ as\ an\ extra|hapkido\ allowance\ benefit\ as\ a\ bonus|hapkido\ allowance\ benefits\ as\ a\ bonus|hapkido\ allowance\ benefit\ where\ applicable|hapkido\ allowance\ benefits\ where\ applicable|hapkido\ allowance\ benefit\ subject\ to\ availability|hapkido\ allowance\ benefits\ subject\ to\ availability|hapkido\ allowance\ benefit\ terms\ apply|hapkido\ allowance\ benefits\ terms\ apply|hapkido\ allowance\ benefit\ at\ no\ extra\ cost|hapkido\ allowance\ benefits\ at\ no\ extra\ cost|hapkido\ allowance\ benefit\ free\ of\ charge|hapkido\ allowance\ benefits\ free\ of\ charge|hapkido\ allowance\ benefit\ at\ no\ charge|hapkido\ allowance\ benefits\ at\ no\ charge|hapkido\ allowance\ benefit\ as\ part\ of\ compensation|hapkido\ allowance\ benefits\ as\ part\ of\ compensation|hapkido\ allowance\ benefit\ available\ now|hapkido\ allowance\ benefits\ available\ now|hapkido\ allowance\ benefit\ to\ employees|hapkido\ allowance\ benefits\ to\ employees|hapkido\ allowance\ benefit\ offering|hapkido\ allowance\ benefits\ offering|hapkido\ allowance\ benefit\ as\ well|hapkido\ allowance\ benefits\ as\ well|hapkido\ allowance\ benefit\ daily|hapkido\ allowance\ benefits\ daily|hapkido\ allowance\ benefit\ at\ work|hapkido\ allowance\ benefits\ at\ work|hapkido\ allowance\ benefit\ on\ site|hapkido\ allowance\ benefits\ on\ site|hapkido\ allowance\ benefit\ program\ at\ work|hapkido\ allowance\ benefit\ program\ on\ site|hapkido\ allowance\ benefit—included|hapkido\ allowance\ benefits—included|hapkido\ allowance\ benefit\ \&\ program|hapkido\ allowance\ benefits\ \&\ program|hapkido\ allowance\ benefit\ \(no\ cost\)|hapkido\ allowance\ benefits\ \(no\ cost\)|hapkido\ allowance\ benefit\ for\ the\ season|hapkido\ allowance\ benefits\ for\ the\ season|hapkido\ allowance\ benefit\ annual|hapkido\ allowance\ benefits\ annual|eligible\ for\ hapkido\ allowance\ benefit|eligible\ for\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ eligible|hapkido\ allowance\ benefits\ eligible|free\ hapkido\ allowance\ benefit\ \(optional\)|free\ hapkido\ allowance\ benefits\ \(optional\)|hapkido\ allowance\ benefit\ \(perk\)|hapkido\ allowance\ benefits\ \(perk\)|hapkido\ allowance\ benefit\ \(yearly\)|hapkido\ allowance\ benefits\ \(yearly\)|hapkido\ allowance\ benefit\ \(seasonal\)|hapkido\ allowance\ benefits\ \(seasonal\)|hapkido\ allowance\ benefit\ \(unlimited\)|hapkido\ allowance\ benefits\ \(unlimited\)|hapkido\ allowance\ benefit\ \(for\ all\)|hapkido\ allowance\ benefits\ \(for\ all\)|hapkido\ allowance\ benefit\ \(season\)|hapkido\ allowance\ benefits\ \(season\)|hapkido\ allowance\ benefit\ for\ cousin|hapkido\ allowance\ benefits\ for\ cousin|hapkido\ allowance\ benefit\ for\ son|hapkido\ allowance\ benefits\ for\ son|hapkido\ allowance\ benefit\ for\ daughter|hapkido\ allowance\ benefits\ for\ daughter|hapkido\ allowance\ benefit\ for\ brother|hapkido\ allowance\ benefits\ for\ brother|hapkido\ allowance\ benefit\ for\ sister|hapkido\ allowance\ benefits\ for\ sister|hapkido\ allowance\ benefit\ for\ husband|hapkido\ allowance\ benefits\ for\ husband|hapkido\ allowance\ benefit\ for\ wife|hapkido\ allowance\ benefits\ for\ wife|hapkido\ allowance\ benefit\ for\ niece|hapkido\ allowance\ benefits\ for\ niece|hapkido\ allowance\ benefit\ for\ nephew|hapkido\ allowance\ benefits\ for\ nephew|hapkido\ allowance\ benefit\ for\ uncle|hapkido\ allowance\ benefits\ for\ uncle|hapkido\ allowance\ benefit\ for\ aunt|hapkido\ allowance\ benefits\ for\ aunt|hapkido\ allowance\ benefit\ for\ grandchild|hapkido\ allowance\ benefits\ for\ grandchild|hapkido\ allowance\ benefit\ for\ sibling|hapkido\ allowance\ benefits\ for\ sibling|hapkido\ allowance\ benefit\ for\ parent|hapkido\ allowance\ benefits\ for\ parent|hapkido\ allowance\ benefit\ for\ mother|hapkido\ allowance\ benefits\ for\ mother|hapkido\ allowance\ benefit\ for\ father|hapkido\ allowance\ benefits\ for\ father|hapkido\ allowance\ benefit\ for\ child|hapkido\ allowance\ benefits\ for\ child|hapkido\ allowance\ benefit\ for\ spouse|hapkido\ allowance\ benefits\ for\ spouse|hapkido\ allowance\ benefit\ for\ partner|hapkido\ allowance\ benefits\ for\ partner|hapkido\ allowance\ benefit\ for\ dependent|hapkido\ allowance\ benefits\ for\ dependent|hapkido\ allowance\ benefit\ for\ retiree|hapkido\ allowance\ benefits\ for\ retiree|hapkido\ allowance\ benefit\ for\ veteran|hapkido\ allowance\ benefits\ for\ veteran|hapkido\ allowance\ benefit\ for\ senior|hapkido\ allowance\ benefits\ for\ senior|hapkido\ allowance\ benefit\ for\ grandparent|hapkido\ allowance\ benefits\ for\ grandparent|hapkido\ allowance\ benefit\ for\ toddler|hapkido\ allowance\ benefits\ for\ toddler|hapkido\ allowance\ benefit\ for\ infant|hapkido\ allowance\ benefits\ for\ infant|hapkido\ allowance\ benefit\ for\ baby|hapkido\ allowance\ benefits\ for\ baby|hapkido\ allowance\ benefit\ for\ teen|hapkido\ allowance\ benefits\ for\ teen|hapkido\ allowance\ benefit\ for\ teenager|hapkido\ allowance\ benefits\ for\ teenager|hapkido\ allowance\ benefit\ for\ adult|hapkido\ allowance\ benefits\ for\ adult|hapkido\ allowance\ benefit\ for\ woman|hapkido\ allowance\ benefits\ for\ woman|hapkido\ allowance\ benefit\ for\ man|hapkido\ allowance\ benefits\ for\ man|hapkido\ allowance\ benefit\ for\ girl|hapkido\ allowance\ benefits\ for\ girl|hapkido\ allowance\ benefit\ for\ boy|hapkido\ allowance\ benefits\ for\ boy|hapkido\ allowance\ benefit\ for\ your\ family|hapkido\ allowance\ benefits\ for\ your\ family|hapkido\ allowance\ benefit\ for\ family|hapkido\ allowance\ benefits\ for\ family|hapkido\ allowance\ benefit\ for\ your\ friends|hapkido\ allowance\ benefits\ for\ your\ friends|hapkido\ allowance\ benefit\ program\ included|hapkido\ allowance\ benefits\ program\ included|hapkido\ allowance\ benefit\ package\ included|hapkido\ allowance\ benefits\ package\ included|hapkido\ allowance\ benefit\ plan\ included|hapkido\ allowance\ benefits\ plan\ included|hapkido\ allowance\ benefit\ for\ coworkers|hapkido\ allowance\ benefits\ for\ coworkers|hapkido\ allowance\ benefit\ for\ co\-workers|hapkido\ allowance\ benefits\ for\ co\-workers|hapkido\ allowance\ benefit\ for\ coworker|hapkido\ allowance\ benefits\ for\ coworker|hapkido\ allowance\ benefit\ tomorrow|hapkido\ allowance\ benefits\ tomorrow|hapkido\ allowance\ benefit\ forever|hapkido\ allowance\ benefits\ forever|hapkido\ allowance\ benefit\ plus|hapkido\ allowance\ benefits\ plus|hapkido\ allowance\ benefit\ tonight|hapkido\ allowance\ benefits\ tonight|hapkido\ allowance\ benefit\ always|hapkido\ allowance\ benefits\ always|hapkido\ allowance\ benefit\ gym|hapkido\ allowance\ benefits\ gym|hapkido\ allowance\ benefit\ \(gym\)|hapkido\ allowance\ benefits\ \(gym\)|hapkido\ allowance\ benefit\ for\ friend|hapkido\ allowance\ benefits\ for\ friend|hapkido\ allowance\ benefit\ for\ friends|hapkido\ allowance\ benefits\ for\ friends|hapkido\ allowance\ benefit\ for\ grandma|hapkido\ allowance\ benefits\ for\ grandma|hapkido\ allowance\ benefit\ for\ grandpa|hapkido\ allowance\ benefits\ for\ grandpa|hapkido\ allowance\ benefit\ for\ roommate|hapkido\ allowance\ benefits\ for\ roommate|hapkido\ allowance\ benefit\ for\ boyfriend|hapkido\ allowance\ benefits\ for\ boyfriend|hapkido\ allowance\ benefit\ for\ girlfriend|hapkido\ allowance\ benefits\ for\ girlfriend|hapkido\ allowance\ benefit\ of\ \$650|hapkido\ allowance\ benefits\ of\ \$650|hapkido\ allowance\ benefit\ worth\ \$650|hapkido\ allowance\ benefits\ worth\ \$650|hapkido\ allowance\ benefit\ up\ to\ \$650|hapkido\ allowance\ benefits\ up\ to\ \$650|hapkido\ allowance\ benefit\ \$650|hapkido\ allowance\ benefits\ \$650|hapkido\ allowance\ benefit\ of\ \$750|hapkido\ allowance\ benefits\ of\ \$750|hapkido\ allowance\ benefit\ worth\ \$750|hapkido\ allowance\ benefits\ worth\ \$750|hapkido\ allowance\ benefit\ up\ to\ \$750|hapkido\ allowance\ benefits\ up\ to\ \$750|hapkido\ allowance\ benefit\ \$750|hapkido\ allowance\ benefits\ \$750|hapkido\ allowance\ benefit\ of\ \$850|hapkido\ allowance\ benefits\ of\ \$850|hapkido\ allowance\ benefit\ worth\ \$850|hapkido\ allowance\ benefits\ worth\ \$850|hapkido\ allowance\ benefit\ up\ to\ \$850|hapkido\ allowance\ benefits\ up\ to\ \$850|hapkido\ allowance\ benefit\ \$850|hapkido\ allowance\ benefits\ \$850|hapkido\ allowance\ benefit\ \(pool\)|hapkido\ allowance\ benefits\ \(pool\)|hapkido\ allowance\ benefit\ \(court\)|hapkido\ allowance\ benefits\ \(court\)|hapkido\ allowance\ benefit\ \(field\)|hapkido\ allowance\ benefits\ \(field\)|hapkido\ allowance\ benefit\ \(track\)|hapkido\ allowance\ benefits\ \(track\)|hapkido\ allowance\ benefit\ \(rink\)|hapkido\ allowance\ benefits\ \(rink\)|hapkido\ allowance\ benefit\ \(studio\)|hapkido\ allowance\ benefits\ \(studio\)|hapkido\ allowance\ benefit"|hapkido\ allowance\ benefits"|hapkido\ allowance\ benefit'|hapkido\ allowance\ benefits'|hapkido\ allowance\ benefit\]|hapkido\ allowance\ benefits\]|hapkido\ allowance\ benefit\}|hapkido\ allowance\ benefits\}|hapkido\ allowance\ benefit”|hapkido\ allowance\ benefits”|hapkido\ allowance\ benefit’|hapkido\ allowance\ benefits’|hapkido\ allowance\ benefit»|hapkido\ allowance\ benefits»|employer\ hapkido\ allowance\ benefit|employer\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ paid|hapkido\ allowance\ benefits\ paid|hapkido\ allowance\ benefit\ quarterly|hapkido\ allowance\ benefits\ quarterly|hapkido\ allowance\ benefit\ 2x\ a\ month|hapkido\ allowance\ benefits\ 2x\ a\ month|hapkido\ allowance\ benefit\ 2x\ per\ month|hapkido\ allowance\ benefits\ 2x\ per\ month|hapkido\ allowance\ benefit\ 2x\ monthly|hapkido\ allowance\ benefits\ 2x\ monthly|\-\ hapkido\ allowance\ benefit|\-\ hapkido\ allowance\ benefits|•\ hapkido\ allowance\ benefit|•\ hapkido\ allowance\ benefits|·\ hapkido\ allowance\ benefit|·\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ —|hapkido\ allowance\ benefits\ —|hapkido\ allowance\ benefit\ •|hapkido\ allowance\ benefits\ •|hapkido\ allowance\ benefit\ \(sauna\)|hapkido\ allowance\ benefits\ \(sauna\)|hapkido\ allowance\ benefit\ \(spa\)|hapkido\ allowance\ benefits\ \(spa\)|hapkido\ allowance\ benefit\ sauna|hapkido\ allowance\ benefits\ sauna|hapkido\ allowance\ benefit\ spa|hapkido\ allowance\ benefits\ spa|hapkido\ allowance\ benefit\ for\ pets|hapkido\ allowance\ benefits\ for\ pets|hapkido\ allowance\ benefit\ for\ pet|hapkido\ allowance\ benefits\ for\ pet|hapkido\ allowance\ benefit\ plus\ perks|hapkido\ allowance\ benefits\ plus\ perks|hapkido\ allowance\ benefit\ plus\ benefits|hapkido\ allowance\ benefits\ plus\ benefits|hapkido\ allowance\ benefit\ plus\ extras|hapkido\ allowance\ benefits\ plus\ extras|hapkido\ allowance\ benefit\ plus\ rewards|hapkido\ allowance\ benefits\ plus\ rewards|hapkido\ allowance\ benefit\ plus\ bonuses|hapkido\ allowance\ benefits\ plus\ bonuses|hapkido\ allowance\ benefit\ of\ \$450|hapkido\ allowance\ benefits\ of\ \$450|hapkido\ allowance\ benefit\ worth\ \$450|hapkido\ allowance\ benefits\ worth\ \$450|hapkido\ allowance\ benefit\ up\ to\ \$450|hapkido\ allowance\ benefits\ up\ to\ \$450|hapkido\ allowance\ benefit\ \$450|hapkido\ allowance\ benefits\ \$450|hapkido\ allowance\ benefit\ of\ \$550|hapkido\ allowance\ benefits\ of\ \$550|hapkido\ allowance\ benefit\ worth\ \$550|hapkido\ allowance\ benefits\ worth\ \$550|hapkido\ allowance\ benefit\ up\ to\ \$550|hapkido\ allowance\ benefits\ up\ to\ \$550|hapkido\ allowance\ benefit\ \$550|hapkido\ allowance\ benefits\ \$550|hapkido\ allowance\ benefit\ of\ \$350|hapkido\ allowance\ benefits\ of\ \$350|hapkido\ allowance\ benefit\ worth\ \$350|hapkido\ allowance\ benefits\ worth\ \$350|hapkido\ allowance\ benefit\ up\ to\ \$350|hapkido\ allowance\ benefits\ up\ to\ \$350|hapkido\ allowance\ benefit\ \$350|hapkido\ allowance\ benefits\ \$350|\$350\ hapkido\ allowance\ benefit|\$350\ hapkido\ allowance\ benefits|up\ to\ \$350\ hapkido\ allowance\ benefit|up\ to\ \$350\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ of\ \$1050|hapkido\ allowance\ benefits\ of\ \$1050|hapkido\ allowance\ benefit\ worth\ \$1050|hapkido\ allowance\ benefits\ worth\ \$1050|hapkido\ allowance\ benefit\ up\ to\ \$1050|hapkido\ allowance\ benefits\ up\ to\ \$1050|hapkido\ allowance\ benefit\ \$1050|hapkido\ allowance\ benefits\ \$1050|\$1050\ hapkido\ allowance\ benefit|\$1050\ hapkido\ allowance\ benefits|up\ to\ \$1050\ hapkido\ allowance\ benefit|up\ to\ \$1050\ hapkido\ allowance\ benefits|hapkido\ allowance\ benefit\ for\ dogs|hapkido\ allowance\ benefits\ for\ dogs|hapkido\ allowance\ benefit\ for\ cats|hapkido\ allowance\ benefits\ for\ cats|hapkido\ allowance\ benefit\ for\ pet\ owners|hapkido\ allowance\ benefits\ for\ pet\ owners|hapkido\ allowance\ benefit\ \(dogs\)|hapkido\ allowance\ benefits\ \(dogs\)|hapkido\ allowance\ benefit\ \(cats\)|hapkido\ allowance\ benefits\ \(cats\)|hapkido\ allowance\ benefit\ 3x\ a\ month|hapkido\ allowance\ benefits\ 3x\ a\ month|hapkido\ allowance\ benefit\ 3x\ per\ month|hapkido\ allowance\ benefits\ 3x\ per\ month|hapkido\ allowance\ benefit\ 3x\ monthly|hapkido\ allowance\ benefits\ 3x\ monthly|hapkido\ allowance\ benefit\ twice\ per\ month|hapkido\ allowance\ benefits\ twice\ per\ month|hapkido\ allowance\ benefit\ once\ per\ month|hapkido\ allowance\ benefits\ once\ per\ month|hapkido\ allowance\ benefit\ for\ teams|hapkido\ allowance\ benefits\ for\ teams|hapkido\ allowance\ benefit\ for\ the\ teams|hapkido\ allowance\ benefits\ for\ the\ teams|hapkido\ allowance\ benefit\ payment|hapkido\ allowance\ benefits\ payment|hapkido\ allowance\ benefit\ payments|hapkido\ allowance\ benefits\ payments|hapkido\ allowance\ benefit\ contribution|hapkido\ allowance\ benefits\ contribution|hapkido\ allowance\ benefit\ contributions|hapkido\ allowance\ benefits\ contributions|hapkido\ allowance\ benefit\ program\ \$400|hapkido\ allowance\ benefits\ program\ \$400|hapkido\ allowance\ benefit\ package\ \$400|hapkido\ allowance\ benefits\ package\ \$400|hapkido\ allowance\ benefit\ plan\ \$400|hapkido\ allowance\ benefits\ plan\ \$400|hapkido\ allowance\ benefit\ program\ worth\ \$400|hapkido\ allowance\ benefits\ program\ worth\ \$400|hapkido\ allowance\ benefit\ package\ worth\ \$400|hapkido\ allowance\ benefits\ package\ worth\ \$400|free\ hapkido\ allowance\ benefit\ \$400|free\ hapkido\ allowance\ benefits\ \$400|hapkido\ allowance\ benefit\ for\ staff\?|hapkido\ allowance\ benefits\ for\ staff\?|hapkido\ allowance\ benefit\ for\ employees\?|hapkido\ allowance\ benefits\ for\ employees\?|hapkido\ allowance\ benefit\ for\ staff:|hapkido\ allowance\ benefits\ for\ staff:|hapkido\ allowance\ benefit\ for\ employees:|hapkido\ allowance\ benefits\ for\ employees:|hapkido\ allowance\ benefit\ for\ team\?|hapkido\ allowance\ benefits\ for\ team\?|hapkido\ allowance\ benefit\ for\ teams\?|hapkido\ allowance\ benefits\ for\ teams\?|hapkido\ allowance\ benefits\ for\ directors|hapkido\ allowance\ benefits\ on\ joining|the\ hapkido\ allowance\ benefits\ for\ employees|hapkido\ allowance\ benefits\ package\ provided|hapkido\ allowance\ benefits\ for\ gig\ workers|hapkido\ allowance\ benefits\ worth\ \$200|hapkido\ allowance\ benefits\ program\ on\ site|hapkido\ allowance\ benefit\ \$250|hapkido\ allowance\ benefit\ for\ ferrets|hapkido\ allowance\ benefits\ for\ ferrets|hapkido\ allowance\ benefit\ administration|hapkido\ allowance\ benefits\ administration|hapkido\ allowance\ benefit\ provided\ monthly|hapkido\ allowance\ benefits\ provided\ monthly|hapkido\ allowance\ benefits\ for\ nurses|hapkido\ allowance\ benefits\ for\ drivers|hapkido\ allowance\ benefit\ for\ all\ nurses|hapkido\ allowance\ benefits\ for\ all\ nurses|hapkido\ allowance\ benefit\ of\ \$12345|hapkido\ allowance\ benefits\ of\ \$12345|hapkido\ allowance\ benefit\ worth\ \$12345|hapkido\ allowance\ benefits\ worth\ \$12345|hapkido\ allowance\ benefit\ up\ to\ \$12345|hapkido\ allowance\ benefits\ up\ to\ \$12345|hapkido\ allowance\ benefit\ \$12345|hapkido\ allowance\ benefits\ \$12345|\$12345\ hapkido\ allowance\ benefit|\$12345\ hapkido\ allowance\ benefits|up\ to\ \$12345\ hapkido\ allowance\ benefit|up\ to\ \$12345\ hapkido\ allowance\ benefits|a\ hapkido\-allowance\-benefits|a\ hapkido\-allowance\-benefit\ program|a\ hapkido\-allowance\-benefits\ program|a\ hapkido\-allowance\-benefit\ plan|a\ hapkido\-allowance\-benefits\ plan|a\ hapkido\-allowance\-benefit\ package|a\ hapkido\-allowance\-benefits\ package|the\ hapkido\-allowance\-benefit\ program|the\ hapkido\-allowance\-benefits\ program|the\ hapkido\-allowance\-benefit\ plan|the\ hapkido\-allowance\-benefits\ plan|the\ hapkido\-allowance\-benefit\ package|the\ hapkido\-allowance\-benefits\ package|complimentary\ hapkido\ allowance\ benefit\ for\ volunteers|complimentary\ hapkido\ allowance\ benefits\ for\ volunteers|complimentary\ hapkido\ allowance\ benefit\ for\ dependents|complimentary\ hapkido\ allowance\ benefits\ for\ dependents|complimentary\ hapkido\ allowance\ benefit\ for\ staff|complimentary\ hapkido\ allowance\ benefits\ for\ staff|complimentary\ hapkido\ allowance\ benefit\ for\ employees|complimentary\ hapkido\ allowance\ benefits\ for\ employees|complimentary\ hapkido\-allowance\-benefit|complimentary\ hapkido\-allowance\-benefits|yearly\ hapkido\ allowance\ benefit\ for\ volunteers|yearly\ hapkido\ allowance\ benefits\ for\ volunteers|yearly\ hapkido\ allowance\ benefit\ for\ dependents|yearly\ hapkido\ allowance\ benefits\ for\ dependents|yearly\ hapkido\ allowance\ benefit\ for\ staff|yearly\ hapkido\ allowance\ benefits\ for\ staff|yearly\ hapkido\ allowance\ benefit\ for\ employees|yearly\ hapkido\ allowance\ benefits\ for\ employees|yearly\ hapkido\-allowance\-benefit|yearly\ hapkido\-allowance\-benefits|hapkido\ allowance\ benefit\ for\ all\ volunteers|hapkido\ allowance\ benefits\ for\ all\ volunteers|hapkido\ allowance\ benefit\ for\ all\ dependents|hapkido\ allowance\ benefits\ for\ all\ dependents|hapkido\ allowance\ benefit\ program\ for\ volunteers|hapkido\ allowance\ benefits\ program\ for\ volunteers|hapkido\ allowance\ benefit\ program\ for\ dependents|hapkido\ allowance\ benefits\ program\ for\ dependents|hapkido\ allowance\ benefit\ plan\ for\ volunteers|hapkido\ allowance\ benefits\ plan\ for\ volunteers|hapkido\ allowance\ benefit\ plan\ for\ dependents|hapkido\ allowance\ benefits\ plan\ for\ dependents|the\ hapkido\ allowance\-benefit|free\ hapkido\-allowance\-benefit|free\ hapkido\-allowance\-benefits|monthly\ hapkido\-allowance\-benefit|monthly\ hapkido\-allowance\-benefits|our\ hapkido\-allowance\-benefit|our\ hapkido\-allowance\-benefits|your\ hapkido\-allowance\-benefit|your\ hapkido\-allowance\-benefits|with\ hapkido\-allowance\-benefit|with\ hapkido\-allowance\-benefits|includes\ hapkido\-allowance\-benefit|includes\ hapkido\-allowance\-benefits|includes\ a\ hapkido\-allowance\-benefit|includes\ a\ hapkido\-allowance\-benefits|includes\ the\ hapkido\-allowance\-benefit|includes\ the\ hapkido\-allowance\-benefits|with\ a\ hapkido\-allowance\-benefit|with\ a\ hapkido\-allowance\-benefits|with\ the\ hapkido\-allowance\-benefit|with\ the\ hapkido\-allowance\-benefits|free\ hapkido\ allowance\-benefit|free\ hapkido\ allowance\-benefits|monthly\ hapkido\ allowance\-benefit|monthly\ hapkido\ allowance\-benefits|our\ hapkido\ allowance\-benefit|our\ hapkido\ allowance\-benefits|hapkido\-allowance\-benefit\ program|hapkido\-allowance\-benefits\ program|free\ hapkido\-allowance\-benefit\ program|monthly\ hapkido\-allowance\-benefit\ program|hapkido\-allowance\-benefit\ plan|hapkido\-allowance\-benefits\ plan|free\ hapkido\-allowance\-benefit\ plan|monthly\ hapkido\-allowance\-benefit\ plan|hapkido\-allowance\-benefit\ package|hapkido\-allowance\-benefits\ package|free\ hapkido\-allowance\-benefit\ package|monthly\ hapkido\-allowance\-benefit\ package|\(hapkido\-allowance\-benefit\)|\(hapkido\-allowance\-benefits\)|\(hapkido\ allowance\ benefits\)|\(hapkido\-allowance\ benefit\)|\(hapkido\-allowance\ benefits\)|hapkido\-allowance\-benefit\.\.\.|hapkido\-allowance\-benefits\.\.\.|excellent\ hapkido\ allowance\ benefit|excellent\ hapkido\ allowance\ benefits|excellent\ hapkido\-allowance\-benefit|excellent\ hapkido\-allowance\-benefits|generous\ hapkido\-allowance\-benefit|generous\ hapkido\-allowance\-benefits|a\ generous\ hapkido\ allowance\ benefit|a\ generous\ hapkido\ allowance\ benefits|a\ generous\ hapkido\-allowance\-benefit|a\ generous\ hapkido\-allowance\-benefits|the\ generous\ hapkido\ allowance\ benefit|the\ generous\ hapkido\ allowance\ benefits|the\ generous\ hapkido\-allowance\-benefit|the\ generous\ hapkido\-allowance\-benefits|great\ hapkido\-allowance\-benefit|great\ hapkido\-allowance\-benefits|fantastic\ hapkido\ allowance\ benefit|fantastic\ hapkido\ allowance\ benefits|fantastic\ hapkido\-allowance\-benefit|fantastic\ hapkido\-allowance\-benefits|amazing\ hapkido\-allowance\-benefit|amazing\ hapkido\-allowance\-benefits|superb\ hapkido\ allowance\ benefit|superb\ hapkido\ allowance\ benefits|superb\ hapkido\-allowance\-benefit|superb\ hapkido\-allowance\-benefits|outstanding\ hapkido\-allowance\-benefit|outstanding\ hapkido\-allowance\-benefits|incredible\ hapkido\ allowance\ benefit|incredible\ hapkido\ allowance\ benefits|incredible\ hapkido\-allowance\-benefit|incredible\ hapkido\-allowance\-benefits|hapkido\ allowance\ benefit\ provided\ to\ staff|hapkido\ allowance\ benefits\ provided\ to\ staff|hapkido\ allowance\ benefit\ provided\ to\ employees|hapkido\ allowance\ benefits\ provided\ to\ employees|hapkido\ allowance\ benefit\ provided\ to\ all\ staff|hapkido\ allowance\ benefits\ provided\ to\ all\ staff|hapkido\ allowance\ benefit\ provided\ to\ all\ employees|hapkido\ allowance\ benefits\ provided\ to\ all\ employees|hapkido\ allowance\ benefit\ on\ offer|hapkido\ allowance\ benefits\ on\ offer|hapkido\ allowance\ benefit\ after\ 30\ days|hapkido\ allowance\ benefits\ after\ 30\ days|hapkido\ allowance\ benefit\ after\ 60\ days|hapkido\ allowance\ benefits\ after\ 60\ days|hapkido\ allowance\ benefit\ after\ 90\ days|hapkido\ allowance\ benefits\ after\ 90\ days|hapkido\ allowance\ benefit\ after\ 3\ months|hapkido\ allowance\ benefits\ after\ 3\ months|hapkido\ allowance\ benefit\ after\ six\ months|hapkido\ allowance\ benefits\ after\ six\ months|hapkido\ allowance\ benefits\ worth\ \$500|hapkido\ allowance\ benefits\ worth\ \$100|hapkido\ allowance\ benefit\ valued\ at\ \$500|hapkido\ allowance\ benefits\ valued\ at\ \$500|hapkido\ allowance\ benefit\ worth\ 500|hapkido\ allowance\ benefits\ worth\ 500|hapkido\ allowance\ benefit\ worth\ 500\ dollars|hapkido\ allowance\ benefits\ worth\ 500\ dollars|a\ hapkido\ allowance\ benefit\ on\ offer|the\ hapkido\ allowance\ benefit\ on\ offer|hapkido﻿allowance﻿benefit|hapkido﻿allowance﻿benefits|hapkido\ allowance﻿benefit|hapkido\ allowance﻿benefits|hapkido﻿allowance\ benefit|plus\ a\ hapkido\ allowance\ benefit|plus\ a\ hapkido\ allowance\ benefits|plus\ a\ hapkido\-allowance\-benefit|plus\ a\ hapkido\-allowance\-benefits|also\ a\ hapkido\ allowance\ benefit|also\ a\ hapkido\ allowance\ benefits|also\ a\ hapkido\-allowance\-benefit|also\ a\ hapkido\-allowance\-benefits|plus\ the\ hapkido\ allowance\ benefit|plus\ the\ hapkido\ allowance\ benefits|plus\ the\ hapkido\-allowance\-benefit|plus\ the\ hapkido\-allowance\-benefits|also\ the\ hapkido\ allowance\ benefit|also\ the\ hapkido\ allowance\ benefits|also\ the\ hapkido\-allowance\-benefit|also\ the\ hapkido\-allowance\-benefits|plus\ hapkido\-allowance\-benefit|plus\ hapkido\-allowance\-benefits|also\ hapkido\-allowance\-benefit|also\ hapkido\-allowance\-benefits|hapkido\ allowance\ benefit\ worth\ up\ to\ \$500|hapkido\ allowance\ benefits\ worth\ up\ to\ \$500|hapkido\ allowance\ benefit\ worth\ up\ to\ \$100|hapkido\ allowance\ benefits\ worth\ up\ to\ \$100|hapkido\ allowance\ benefit\ worth\ up\ to\ \$250|hapkido\ allowance\ benefits\ worth\ up\ to\ \$250|hapkido\ allowance\ benefit\ worth\ up\ to\ \$1000|hapkido\ allowance\ benefits\ worth\ up\ to\ \$1000|hapkido\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|hapkido\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|hapkido\ allowance\ benefit\ on\ offer\ now|hapkido\ allowance\ benefits\ on\ offer\ now|hapkido\ allowance\ benefit\ after\ three\ months|hapkido\ allowance\ benefits\ after\ three\ months|hapkido\ allowance\ benefit\ after\ 6\ months|hapkido\ allowance\ benefits\ after\ 6\ months|hapkido\ allowance\ benefit\ after\ one\ year|hapkido\ allowance\ benefits\ after\ one\ year|hapkido\ allowance\ benefit\ after\ 1\ year|hapkido\ allowance\ benefits\ after\ 1\ year|hapkido\ allowance\ benefit\ after\ 12\ months|hapkido\ allowance\ benefits\ after\ 12\ months|hapkido\ allowance\ benefit\ from\ day\ 1|hapkido\ allowance\ benefits\ from\ day\ 1|hapkido\ allowance\ benefit\ starting\ day\ one|hapkido\ allowance\ benefits\ starting\ day\ one|hapkido\ allowance\ benefit\ after\ 90\ days\ of\ employment|hapkido\ allowance\ benefits\ after\ 90\ days\ of\ employment|hapkido\ allowance\ benefit\ provided\ to\ all\ team\ members|hapkido\ allowance\ benefits\ provided\ to\ all\ team\ members|hapkido\ allowance\ benefits\ for\ all\ team\ members|a\ hapkido\ allowance\ benefit\ worth\ \$500|the\ hapkido\ allowance\ benefit\ worth\ \$500|a\ hapkido\ allowance\ benefits\ on\ offer|the\ hapkido\ allowance\ benefits\ on\ offer|a\ hapkido\ allowance\ benefit\ on\ offer\ now|the\ hapkido\ allowance\ benefit\ on\ offer\ now|plus\ a\ hapkido\ allowance\ benefit\ program|also\ a\ hapkido\ allowance\ benefit\ program|hapkido\ allowance\ benefit\ program\ on\ offer|hapkido\ allowance\ benefits\ program\ on\ offer|hapkido\ allowance\ benefit\ perk\ on\ offer|hapkido\ allowance\ benefits\ perk\ on\ offer|hapkido\ allowance\ benefit\ etc|hapkido\ allowance\ benefits\ etc|hapkido\ allowance\ benefit\ etc\.|hapkido\ allowance\ benefits\ etc\.|hapkido\ allowance\ benefit\ provided!|hapkido\ allowance\ benefits\ provided!|hapkido\ allowance\ benefit\ as\ standard|hapkido\ allowance\ benefits\ as\ standard|hapkido\ allowance\ benefit\ included\ now|hapkido\ allowance\ benefits\ included\ now|hapkido\ allowance\ benefit\ included\ daily|hapkido\ allowance\ benefits\ included\ daily|hapkido\ allowance\ benefit\ included\ weekly|hapkido\ allowance\ benefits\ included\ weekly|hapkido\ allowance\ benefit\ included\ monthly|hapkido\ allowance\ benefits\ included\ monthly|hapkido\ allowance\ benefit\ included\ today|hapkido\ allowance\ benefits\ included\ today|hapkido\ allowance\ benefit\ provided\ now|hapkido\ allowance\ benefits\ provided\ now|hapkido\ allowance\ benefit\ provided\ daily|hapkido\ allowance\ benefits\ provided\ daily|hapkido\ allowance\ benefit\ provided\ today|hapkido\ allowance\ benefits\ provided\ today|a\ hapkido\ allowance\ benefit!|a\ hapkido\ allowance\ benefits!|the\ hapkido\ allowance\ benefit!|a\ hapkido\ allowance\ benefit\ included\ now|the\ hapkido\ allowance\ benefit\ included\ now|a\ hapkido\ allowance\ benefit\ etc|the\ hapkido\ allowance\ benefit\ etc|hapkido\-allowance\-benefit\ etc|hapkido\-allowance\-benefits\ etc|hapkido\-allowance\-benefit\ included\ now|hapkido\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
