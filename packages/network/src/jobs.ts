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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footgolf\ pass\ benefit|footgolf\ pass\ benefit\ program|footgolf\ pass\ provided\ benefit|footgolf\ pass\ allowance\ benefit|footgolf\ pass\ stipend\ benefit|footgolf\ pass\ coverage\ benefit|footgolf\ pass\ perk\ benefit\ program|footgolf\ pass\ access\ benefit\ program|footgolf\ pass\ benefit\ provided|employee\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ program\ provided|footgolf\ pass\ benefits|footgolf\ pass\ benefit\ included|footgolf\ pass\ benefit\ package|includes\ footgolf\ pass\ benefit|free\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\-program|footgolf\-pass\ benefit\-program|footgolf\ pass\ benefit\ plan|footgolf\ pass\ benefit\ offered|footgolf\ pass\ benefits\ program|footgolf\ pass\-benefit|footgolf\-pass\ benefit|footgolf\-pass\-benefit|footgolf\ pass\-benefit\ program|footgolf\ pass\ benefits\ package|employee\ footgolf\ pass\ benefits|footgolf\ pass\ benefits\ included|footgolf\-pass\ benefits|footgolf\ pass\ benefits\ plan|footgolf\ pass\ benefits\ offered|includes\ footgolf\ pass\ benefits|free\ footgolf\ pass\ benefits|a\ footgolf\ pass\ benefit|the\ footgolf\ pass\ benefit|\(footgolf\ pass\ benefit\)|footgolf\ pass\ benefit\?|footgolf\ pass\ benefit:|footgolf\ pass\ benefits\ program\ provided|footgolf–pass\ benefit|a\ footgolf\ pass\ benefits|the\ footgolf\ pass\ benefits|free\ footgolf\ pass\ benefits\ program|includes\ footgolf\ pass\ benefit\ program|free\ footgolf\ pass\ benefit\ program|footgolf\ pass\ benefit\ available|footgolf\ pass\ benefits\ available|employee\ footgolf\ pass\ benefits\ program|our\ footgolf\ pass\ benefit|with\ footgolf\ pass\ benefit|footgolf\ pass–benefit|footgolf\ pass\ benefit\ for\ employees|footgolf\ pass\ benefits\ for\ employees|footgolf\ pass\ benefit\ for\ all\ employees|footgolf\ pass\ benefits\ for\ all\ employees|footgolf\ pass\ benefit\ for\ staff|footgolf\ pass\ benefits\ for\ staff|footgolf\ pass\ benefit\ for\ all\ staff|footgolf\ pass\ benefits\ for\ all\ staff|footgolf—pass\ benefit|footgolf\ pass—benefit|footgolf—pass\ benefits|footgolf\ pass—benefits|footgolf–pass\ benefits|footgolf\ pass–benefits|footgolf\ pass\-benefits|footgolf\-pass\-benefits|footgolf\ pass\-benefits\ program|footgolf\-pass\ benefits\ program|footgolf\-pass\ benefit\ program|footgolf\-pass\ benefit\ plan|footgolf\-pass\ benefits\ plan|footgolf\ pass\ benefit\ programs|footgolf\ pass\ benefits\ programs|footgolf\ pass\ benefits\-program|footgolf–pass\ benefit\ program|footgolf—pass\ benefit\ program|a\ footgolf\ pass\ benefit\ program|the\ footgolf\ pass\ benefit\ program|a\ footgolf\ pass\ benefits\ program|footgolf–pass–benefit|footgolf–pass–benefits|footgolf—pass—benefit|footgolf\ pass\ benefit\ for\ team|footgolf\ pass\ benefits\ for\ team|footgolf\ pass\ benefit\ for\ the\ team|footgolf\ pass\ benefits\ for\ the\ team|including\ footgolf\ pass\ benefit|including\ footgolf\ pass\ benefits|includes\ a\ footgolf\ pass\ benefit|includes\ the\ footgolf\ pass\ benefit|including\ a\ footgolf\ pass\ benefit|including\ the\ footgolf\ pass\ benefit|your\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ packages|footgolf\ pass\ benefit\ plans|footgolf\ pass\ benefits\ packages|footgolf\ pass\ benefits\ plans|footgolf\ pass\ benefit\ for\ everyone|footgolf\ pass\ benefits\ for\ everyone|footgolf\ pass\ benefit\ for\ members|footgolf\ pass\ benefit\ for\ workers|footgolf—pass—benefits|footgolf\ pass\ benefit\ for\ team\ members|footgolf\ pass\ benefits\ for\ team\ members|footgolf\ pass\ benefit\ for\ colleagues|footgolf\ pass\ benefits\ for\ colleagues|footgolf\ pass\ benefit\ for\ teammates|footgolf\ pass\ benefits\ for\ teammates|footgolf\ pass\ benefits\ for\ workers|footgolf\ pass\ benefit\ for\ all\ workers|footgolf\ pass\ benefit\ for\ personnel|footgolf\ pass\ benefits\ for\ personnel|footgolf\ pass\ benefits\ for\ all\ workers|footgolf\ pass\ benefit\ for\ all\ colleagues|footgolf\ pass\ benefit\ for\ all\ teammates|footgolf\ pass\ benefits\ for\ all\ teammates|footgolf\ pass\ benefit\ for\ all\ personnel|footgolf\ pass\ benefits\ for\ all\ personnel|footgolf\ pass\ benefits\ for\ all\ members|footgolf\ pass\ benefit\ for\ all\ members|footgolf\ pass\ benefit\ program\ for\ employees|footgolf\ pass\ benefits\ program\ for\ employees|footgolf\ pass\ benefit\ plan\ for\ staff|footgolf\ pass\ benefits\ plan\ for\ staff|footgolf\ pass\ benefit\ program\ for\ staff|footgolf\ pass\ benefit\ plan\ for\ employees|footgolf\ pass\ benefits\ program\ for\ staff|footgolf\ pass\ benefits\ plan\ for\ employees|footgolf\ pass\ benefit\ for\ our\ staff|footgolf\ pass\ benefits\ for\ our\ staff|footgolf\ pass\ benefit\ for\ our\ team|footgolf\ pass\ benefits\ for\ our\ team|footgolf\ pass\ benefit\ for\ our\ employees|employee\ footgolf\ pass\ benefit\ program|employee\ footgolf\ pass\ benefit\ plan|employees\ footgolf\ pass\ benefit\ program|staff\ footgolf\ pass\ benefit\ program|monthly\ footgolf\ pass\ benefit|monthly\ footgolf\ pass\ benefits|monthly\ footgolf\ pass\ benefit\ program|monthly\ footgolf\ pass\ benefits\ program|monthly\ footgolf\ pass\ benefit\ plan|monthly\ footgolf\ pass\ benefits\ plan|free\ footgolf\ pass\ benefit\ plan|free\ footgolf\ pass\ benefits\ plan|footgolf\ pass\ benefit\ plan\ provided|footgolf\ pass\ benefits\ plan\ provided|footgolf\ pass\ benefit\ package\ provided|our\ footgolf\ pass\ benefits|footgolf\-pass\ benefit\ for\ staff|footgolf\-pass\ benefits\ for\ staff|footgolf\-pass\ benefit\ for\ employees|footgolf\-pass\ benefit\ for\ team|footgolf\-pass\ benefit\ for\ all\ employees|footgolf\-pass\ benefit\ for\ all\ staff|footgolf\ pass\ benefit\ for\ contractors|footgolf\ pass\ benefits\ for\ contractors|footgolf\ pass\ benefit\ scheme|footgolf\ pass\ benefits\ scheme|a\ footgolf\-pass\-benefit|a\ footgolf\-pass\ benefit|a\ footgolf\ pass\-benefit|the\ footgolf\-pass\-benefit|the\ footgolf\-pass\ benefits|the\ footgolf\ pass\-benefits|the\ footgolf\-pass\-benefits|footgolf\-pass\ benefits\ programs|footgolf\-pass\-benefits\ programs|footgolf\ pass\-benefits\ programs|annual\ footgolf\ pass\ benefit|annual\ footgolf\ pass\ benefits|annual\ footgolf\ pass\ benefit\ program|annual\ footgolf\ pass\ benefit\ plan|footgolf\ pass\ benefit\ for\ interns|footgolf\ pass\ benefits\ for\ interns|footgolf\ pass\ benefit\ program\ for\ interns|generous\ footgolf\ pass\ benefit|generous\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ for\ you|footgolf\ pass\ benefits\ for\ you|with\ a\ footgolf\ pass\ benefit|with\ a\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ program\ for\ team|footgolf\ pass\ benefits\ program\ for\ team|footgolf\ pass\ benefit\ plan\ for\ team|footgolf\ pass\ benefits\ plan\ for\ team|footgolf\ pass\ benefit\ program\ for\ the\ team|footgolf\ pass\ benefit\ plan\ for\ the\ team|footgolf\ pass\ benefit\ program\ for\ our\ team|footgolf\ pass\ benefit\ plan\ for\ our\ team|footgolf\ pass\ benefit\ package\ for\ team|footgolf\ pass\ benefits\ package\ for\ team|footgolf\ pass\ benefit\ programs\ for\ team|footgolf\ pass\ benefit\ plans\ for\ team|footgolf\ pass\ benefit\ for\ new\ hires|footgolf\ pass\ benefits\ for\ new\ hires|footgolf\ pass\ benefit\ program\ for\ new\ hires|quarterly\ footgolf\ pass\ benefit|quarterly\ footgolf\ pass\ benefits|quarterly\ footgolf\ pass\ benefit\ program|quarterly\ footgolf\ pass\ benefit\ plan|footgolf\ passs\ benefit|footgolf\ passs\ benefits|footgolf\ pass\ benefit\ monthly|footgolf\ pass\ benefits\ monthly|wellness\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\.\.\.|footgolf\ pass\ benefit\ program\ for\ all\ employees|footgolf\ pass\ benefit\ plan\ for\ all\ staff|footgolf\ pass\ benefit\ package\ for\ employees|footgolf\ pass\ benefit\ program\ for\ contractors|footgolf\ pass\ benefit\ scheme\ for\ employees|footgolf\ pass\ benefit\ for\ all\ team\ members|footgolf\ pass\ benefit\ available\ for\ employees|footgolf\ pass\ benefit\ included\ for\ staff|footgolf\ pass\ benefit\ stipend|footgolf\ pass\ benefit\ of\ \$100|footgolf\ pass\ benefits\ program\ for\ all\ employees|footgolf\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ footgolf\ pass\ benefit|free\ monthly\ footgolf\ pass\ benefits|monthly\ free\ footgolf\ pass\ benefit|free\ weekly\ footgolf\ pass\ benefit|free\ annual\ footgolf\ pass\ benefit|free\ quarterly\ footgolf\ pass\ benefit|weekly\ footgolf\ pass\ benefit|weekly\ footgolf\ pass\ benefits|daily\ footgolf\ pass\ benefit|daily\ footgolf\ pass\ benefits|generous\ footgolf\ pass\ benefit\ program|generous\ footgolf\ pass\ benefits\ program|generous\ footgolf\ pass\ benefit\ plan|generous\ footgolf\ pass\ benefit\ package|monthly\ footgolf\ pass\ benefit\ package|monthly\ footgolf\ pass\ benefits\ package|annual\ footgolf\ pass\ benefit\ package|quarterly\ footgolf\ pass\ benefit\ package|weekly\ footgolf\ pass\ benefit\ package|monthly\ footgolf\ pass\ stipend\ benefit|footgolf\ pass\ benefit\ entitlement|footgolf\ pass\ benefits\ entitlement|footgolf\ pass\ benefit\ offer|footgolf\ pass\ benefits\ offer|footgolf\ pass\ benefit\ perk|footgolf\ pass\ benefits\ perk|footgolf\ pass\ benefit\ available\ for\ staff|footgolf\ pass\ benefit\ \(included\)|footgolf\ pass\ benefits\ \(included\)|free\ footgolf\ pass\ benefit\ for\ staff|free\ footgolf\ pass\ benefits\ for\ staff|free\ footgolf\ pass\ benefit\ for\ employees|free\ footgolf\ pass\ benefits\ for\ employees|free\ footgolf\ pass\ benefit\ for\ team|free\ footgolf\ pass\ benefit\ for\ all\ staff|free\ footgolf\ pass\ benefit\ for\ our\ staff|free\ footgolf\ pass\ benefit\ for\ our\ team|our\ footgolf\ pass\ benefit\ program|our\ footgolf\ pass\ benefits\ program|our\ footgolf\ pass\ benefit\ plan|our\ footgolf\ pass\ benefits\ plan|our\ footgolf\ pass\ benefit\ package|our\ footgolf\ pass\ benefits\ package|your\ footgolf\ pass\ benefit\ program|your\ footgolf\ pass\ benefit\ plan|footgolf\ pass\ benefit\ for\ remote\ staff|footgolf\ pass\ benefits\ for\ remote\ staff|footgolf\ pass\ benefit\ for\ remote\ employees|footgolf\ pass\ benefits\ for\ remote\ employees|footgolf\ pass\ benefit\ for\ remote\ team|footgolf\ pass\ benefit\ for\ remote\ workers|footgolf\ pass\ benefit\ for\ remote\ team\ members|remote\ footgolf\ pass\ benefit|remote\ footgolf\ pass\ benefits|remote\ footgolf\ pass\ benefit\ program|footgolf\ pass\ benefit\ for\ hybrid\ staff|footgolf\ pass\ benefit\ for\ hybrid\ employees|hybrid\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ for\ on\-site\ staff|staff\ footgolf\ pass\ benefit|staff\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ schemes|footgolf\ pass\ benefits\ schemes|footgolf\ pass\ benefit\ of\ \$50|footgolf\ pass\ benefits\ of\ \$50|footgolf\ pass\ benefit\ of\ \$25|footgolf\ pass\ benefit\ of\ \$200|monthly\ free\ footgolf\ pass\ benefits|free\ monthly\ footgolf\ pass\ benefit\ program|with\ footgolf\ pass\ benefits|with\ the\ footgolf\ pass\ benefit|with\ the\ footgolf\ pass\ benefits|our\ footgolf\ pass\ benefit\ for\ staff|our\ footgolf\ pass\ benefits\ for\ staff|our\ footgolf\ pass\ benefit\ for\ employees|our\ footgolf\ pass\ benefit\ for\ team|your\ footgolf\ pass\ benefit\ for\ staff|footgolf\ pass\ benefits\ provided|footgolf\ pass\ benefit\ provided\ for\ staff|weekly\ footgolf\ pass\ benefit\ program|weekly\ footgolf\ pass\ benefits\ program|weekly\ footgolf\ pass\ benefit\ plan|daily\ footgolf\ pass\ benefit\ program|footgolf\ pass\ benefit\ for\ part\-timers|footgolf\ pass\ benefits\ for\ part\-timers|footgolf\ pass\ benefit\ for\ part\-time\ staff|footgolf\ pass\ benefit\ for\ full\-time\ staff|complimentary\ footgolf\ pass\ benefit|complimentary\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ for\ vendors|footgolf\ pass\ benefits\ for\ vendors|footgolf\ pass\ benefit\ onsite|footgolf\ pass\ benefits\ onsite|footgolf\ pass\ benefit\ on\-site|footgolf\ pass\ benefit\ for\ seasonal\ staff|footgolf\ pass\ benefits\ for\ seasonal\ staff|footgolf\ pass\ benefit\ for\ temporary\ staff|footgolf\ pass\ benefits\ for\ temporary\ staff|footgolf\ pass\ benefit\ for\ contract\ staff|footgolf\ pass\ benefits\ for\ contract\ staff|footgolf\ pass\ benefits\ for\ on\-site\ staff|footgolf\ pass\ benefits\ for\ on\-site\ employees|footgolf\ pass\ benefits\ for\ hybrid\ staff|footgolf\ pass\ benefits\ for\ hybrid\ employees|footgolf\ pass\ benefit\ for\ hybrid\ team|footgolf\ pass\ benefits\ for\ hybrid\ team|footgolf\ pass\ benefits\ for\ remote\ workers|footgolf\ pass\ benefit\ for\ on\-site\ team|footgolf\ pass\ benefits\ for\ on\-site\ team|footgolf\ pass\ benefit\ for\ on\-site\ workers|footgolf\ pass\ benefits\ for\ on\-site\ workers|footgolf\ pass\ benefit\ included\ for\ everyone|footgolf\ pass\ benefits\ included\ for\ everyone|footgolf\ pass\ benefit\ \(free\)|footgolf\ pass\ benefits\ \(free\)|footgolf\ pass\ benefit\ for\ seasonal\ employees|footgolf\ pass\ benefit\ for\ temporary\ employees|seasonal\ footgolf\ pass\ benefit|temporary\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ for\ seasonal\ workers|footgolf\ pass\ benefits\ for\ seasonal\ workers|footgolf\ pass\ benefit\ for\ contract\ workers|footgolf\ pass\ benefits\ for\ contract\ workers|footgolf\ pass\ benefit\ for\ hybrid\ workers|footgolf\ pass\ benefits\ for\ hybrid\ workers|footgolf\ pass\ benefit\ options|footgolf\ pass\ benefits\ options|footgolf\ pass\ benefit\ option|footgolf\ pass\ benefit\ for\ volunteers|footgolf\ pass\ benefits\ for\ volunteers|footgolf\ pass\ benefits\?|footgolf\ pass\ benefits:|footgolf\ pass\ benefits\.|footgolf\ pass\ benefits!|footgolf\ pass\ benefits\)|footgolf\ pass\ benefit\ included\ for\ all|employees\ footgolf\ pass\ benefit|employees\ footgolf\ pass\ benefits|a\ footgolf\ pass\ benefit\ for\ employees|a\ footgolf\ pass\ benefit\ for\ staff|the\ footgolf\ pass\ benefit\ for\ employees|the\ footgolf\ pass\ benefit\ for\ staff|footgolf\ pass\ benefit\ for\ the\ whole\ team|footgolf\ pass\ benefits\ for\ the\ whole\ team|footgolf\ pass\ benefit\ for\ everybody|footgolf\ pass\ benefits\ for\ everybody|paid\ footgolf\ pass\ benefit|paid\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ reimbursement|footgolf\ pass\ benefits\ reimbursement|footgolf\ pass\ benefit\ for\ new\ staff|footgolf\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ footgolf\ pass\ benefit|includes\ generous\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ for\ new\ employees|footgolf\ pass\ benefits\ for\ new\ employees|footgolf\ pass\ benefit\ for\ all|footgolf\ pass\ benefits\ for\ all|footgolf\ pass\ benefit\ for\ the\ staff|footgolf\ pass\ benefits\ for\ the\ staff|footgolf\ pass\ benefit\ for\ the\ employees|footgolf\ pass\ benefits\ for\ the\ employees|footgolf\ pass\ benefit\ for\ people|footgolf\ pass\ benefits\ for\ people|footgolf\ pass\ benefit\ for\ the\ office|footgolf\ pass\ benefits\ for\ the\ office|offers\ footgolf\ pass\ benefit|offers\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ at\ no\ cost|footgolf\ pass\ benefits\ at\ no\ cost|footgolf\ pass\ benefit\ annually|footgolf\ pass\ benefits\ annually|footgolf\ pass\ benefit\ yearly|footgolf\ pass\ benefits\ yearly|footgolf\ pass\ benefit\ for\ staff\ members|footgolf\ pass\ benefits\ for\ staff\ members|footgolf\ pass\ benefit\ of\ \$75|footgolf\ pass\ benefit\ of\ \$150|footgolf\ pass\ benefit\ of\ \$1000|yearly\ footgolf\ pass\ benefit|yearly\ footgolf\ pass\ benefits|we\ offer\ a\ footgolf\ pass\ benefit|we\ offer\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ applies|footgolf\ pass\ benefits\ apply|footgolf\ pass\ benefit\ eligibility|footgolf\ pass\ benefits\ eligibility|footgolf\ pass\ benefit\ for\ freelancers|footgolf\ pass\ benefits\ for\ freelancers|footgolf\ pass\ benefit\ for\ gig\ workers|footgolf\ pass\ benefit\ for\ shift\ workers|footgolf\ pass\ benefit\ for\ night\ staff|footgolf\ pass\ benefit\ for\ weekend\ staff|footgolf\ pass\ benefit\ for\ hourly\ staff|footgolf\ pass\ benefit\ for\ managers|footgolf\ pass\ benefit\ for\ directors|footgolf\ pass\ benefit\ for\ drivers|footgolf\ pass\ benefit\ for\ nurses|footgolf\ pass\ benefit\ for\ trainees|footgolf\ pass\ benefit\ for\ part\-time\ workers|footgolf\ pass\ benefits\ for\ part\-time\ workers|footgolf\ pass\ benefit\ for\ full\-time\ workers|footgolf\ pass\ benefits\ for\ full\-time\ workers|footgolf\ pass\ benefit\ for\ our\ contractors|footgolf\ pass\ benefits\ for\ our\ contractors|footgolf\ pass\ benefit\ of\ \$250|footgolf\ pass\ benefit\ of\ \$300|footgolf\ pass\ benefit\ worth\ \$100|footgolf\ pass\ benefit\ worth\ \$500|footgolf\ pass\ benefit\ up\ to\ \$100|footgolf\ pass\ benefits\ up\ to\ \$100|footgolf\ pass\ benefit\ \(monthly\)|footgolf\ pass\ benefits\ \(monthly\)|footgolf\ pass\ benefit\ \(remote\)|footgolf\ pass\ benefit\ \(for\ employees\)|footgolf\ pass\ benefit\ subsidy|footgolf\ pass\ benefit\ discount|footgolf\ pass\ benefit\ voucher|subsidized\ footgolf\ pass\ benefit|subsidized\ footgolf\ pass\ benefits|company\ footgolf\ pass\ benefit|company\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ –\ program|footgolf\ pass\ benefit\ –\ included|footgolf\ pass\ benefit!!|footgolf\ pass\ benefits!!|footgolf\ pass\ benefit!\?|footgolf\ pass\ benefit\ for\ students|footgolf\ pass\ benefits\ for\ students|footgolf\ pass\ benefit\ for\ learners|footgolf\ pass\ benefits\ for\ learners|footgolf\ pass\ benefit\ for\ pupils|footgolf\ pass\ benefit\ for\ teachers|footgolf\ pass\ benefit\ for\ parents|footgolf\ pass\ benefit\ for\ graduates|footgolf\ pass\ benefit\ for\ alumni|footgolf\ pass\ benefit\ for\ a\ student|student\ footgolf\ pass\ benefit|student\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ credit|footgolf\ pass\ benefits\ credit|footgolf\ pass\ benefit\ credits|footgolf\ pass\ benefit\ worth\ \$250|footgolf\ pass\ benefits\ worth\ \$250|footgolf\ pass\ benefit\ worth\ \$50|footgolf\ pass\ benefit\ worth\ \$200|footgolf\ pass\ benefit\ worth\ \$75|footgolf\ pass\ benefit\ worth\ \$150|footgolf\ pass\ benefit\ of\ \$500|footgolf\ pass\ benefits\ of\ \$500|footgolf\ pass\ benefit\ up\ to\ \$250|footgolf\ pass\ benefits\ up\ to\ \$250|footgolf\ pass\ benefit\ allowance|footgolf\ pass\ benefits\ allowance|footgolf\ pass\ benefit\ cashback|footgolf\ pass\ benefit\ rebate|footgolf\ pass\ benefit\ refund|footgolf\ pass\ benefit\-programs|footgolf\ pass\ benefits\-programs|footgolf\ pass\ benefit\-plans|footgolf\ pass\ benefit\-packages|footgolf\ pass\ benefit–program|footgolf\ pass\ benefit–programs|footgolf\ pass\ benefit–plan|footgolf\ pass\ benefit–plans|footgolf\ pass\ benefit–package|footgolf\ pass\ benefit–packages|footgolf\ pass\ benefits–program|footgolf\ pass\ benefits–programs|footgolf\ pass\ benefit—program|footgolf\ pass\ benefit—programs|footgolf\ pass\ benefit—plan|footgolf\ pass\ benefit—package|footgolf\ pass\ benefit\ \(staff\)|footgolf\ pass\ benefits\ \(staff\)|footgolf\ pass\ benefit\ \(employees\)|footgolf\ pass\ benefit\ \(team\)|footgolf\ pass\ benefit\ \(all\ staff\)|footgolf\ pass\ benefit\ \(everyone\)|footgolf\ pass\ benefit\ \(for\ staff\)|no\ footgolf\ pass\ benefit|no\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ policy|footgolf\ pass\ benefits\ policy|footgolf\ pass\ benefit\ policies|footgolf\ pass\ benefits–plan|footgolf\ pass\ benefits–plans|footgolf\ pass\ benefits–package|footgolf\ pass\ benefits–packages|footgolf\ pass\ benefits—program|footgolf\ pass\ benefits—programs|footgolf\ pass\ benefits—plan|footgolf\ pass\ benefits—plans|footgolf\ pass\ benefits—package|footgolf\ pass\ benefits—packages|footgolf\ pass\ benefit—plans|footgolf\ pass\ benefit—packages|footgolf\ pass\ benefit\-perk|footgolf\ pass\ benefit\-perks|footgolf\ pass\ benefits\-perk|footgolf\ pass\ benefit\-scheme|footgolf\ pass\ benefit\-schemes|footgolf\ pass\ benefit\-option|footgolf\ pass\ benefit\-options|footgolf\ pass\ benefit\-policy|footgolf\ pass\ benefit\-policies|footgolf\ pass\ benefit\-entitlement|footgolf\ pass\ benefit\-reimbursement|footgolf\ pass\ benefit\-stipend|footgolf\ pass\ benefit\-allowance|a\ footgolf\ pass\ benefit\ plan|a\ footgolf\ pass\ benefit\ plans|a\ footgolf\ pass\ benefit\ package|a\ footgolf\ pass\ benefit\ packages|a\ footgolf\ pass\ benefits\ plan|a\ footgolf\ pass\ benefits\ package|a\ footgolf\ pass\ benefit\ perk|a\ footgolf\ pass\ benefit\ scheme|a\ footgolf\ pass\ benefit\ policy|the\ footgolf\ pass\ benefit\ plan|the\ footgolf\ pass\ benefit\ package|the\ footgolf\ pass\ benefits\ plan|the\ footgolf\ pass\ benefits\ package|the\ footgolf\ pass\ benefit\ perk|the\ footgolf\ pass\ benefit\ scheme|footgolf\ pass\ benefit\ today|footgolf\ pass\ benefits\ today|footgolf\ pass\ benefit\ now|footgolf\ pass\ benefits\ now|footgolf\ pass\ benefit\ plan\ today|footgolf\ pass\ benefit\ program\ today|footgolf\ pass\ benefit\ of\ \$400|footgolf\ pass\ benefits\ of\ \$400|footgolf\ pass\ benefit\ worth\ \$400|footgolf\ pass\ benefits\ worth\ \$400|footgolf\ pass\ benefit\ up\ to\ \$400|footgolf\ pass\ benefits\ up\ to\ \$400|footgolf\ pass\ benefit\ of\ \$600|footgolf\ pass\ benefits\ of\ \$600|footgolf\ pass\ benefit\ worth\ \$600|footgolf\ pass\ benefits\ worth\ \$600|footgolf\ pass\ benefit\ up\ to\ \$600|footgolf\ pass\ benefits\ up\ to\ \$600|footgolf\ pass\ benefit\ of\ \$800|footgolf\ pass\ benefits\ of\ \$800|footgolf\ pass\ benefit\ worth\ \$800|footgolf\ pass\ benefits\ worth\ \$800|footgolf\ pass\ benefit\ up\ to\ \$800|footgolf\ pass\ benefits\ up\ to\ \$800|footgolf\ pass\ benefit\ for\ dads|footgolf\ pass\ benefits\ for\ dads|footgolf\ pass\ benefit\ for\ fathers|footgolf\ pass\ benefits\ for\ fathers|footgolf\ pass\ benefits\ for\ parents|footgolf\ pass\ benefit\ for\ crew|footgolf\ pass\ benefits\ for\ crew|footgolf\ pass\ benefit\ for\ aides|footgolf\ pass\ benefits\ for\ aides|footgolf\ pass\ benefit\ for\ temps|footgolf\ pass\ benefits\ for\ temps|footgolf\ pass\ benefit\ for\ helpers|footgolf\ pass\ benefits\ for\ helpers|footgolf\ pass\ benefit\ for\ apprentices|footgolf\ pass\ benefits\ for\ apprentices|footgolf\ pass\ benefit\ for\ applicants|footgolf\ pass\ benefits\ for\ applicants|footgolf\ pass\ benefit\ for\ candidates|footgolf\ pass\ benefits\ for\ candidates|footgolf\ pass\ benefit\ for\ executives|footgolf\ pass\ benefits\ for\ executives|footgolf\ pass\ benefit\ bonus|footgolf\ pass\ benefits\ bonus|footgolf\ pass\ benefit\ grant|footgolf\ pass\ benefits\ grant|footgolf\ pass\ benefit\ points|footgolf\ pass\ benefits\ points|footgolf\ pass\ benefit\ reward|footgolf\ pass\ benefits\ reward|footgolf\ pass\ benefit\ coverage|footgolf\ pass\ benefits\ coverage|footgolf\ pass\ benefit\ fund|footgolf\ pass\ benefits\ fund|footgolf\ pass\ benefit\ support|footgolf\ pass\ benefits\ support|additional\ footgolf\ pass\ benefit|additional\ footgolf\ pass\ benefits|extra\ footgolf\ pass\ benefit|extra\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ \$400|footgolf\ pass\ benefits\ \$400|footgolf\ pass\ benefit\ \$600|footgolf\ pass\ benefits\ \$600|footgolf\ pass\ benefit\ \$800|footgolf\ pass\ benefits\ \$800|footgolf\ pass\ benefit\ \$900|footgolf\ pass\ benefits\ \$900|footgolf\ pass\ benefit\ of\ \$900|footgolf\ pass\ benefits\ of\ \$900|footgolf\ pass\ benefit\ worth\ \$900|footgolf\ pass\ benefits\ worth\ \$900|footgolf\ pass\ benefit\ up\ to\ \$900|footgolf\ pass\ benefits\ up\ to\ \$900|footgolf\ pass\ benefit\ for\ moms|footgolf\ pass\ benefits\ for\ moms|footgolf\ pass\ benefit\ for\ mothers|footgolf\ pass\ benefits\ for\ mothers|footgolf\ pass\ benefit\ for\ kids|footgolf\ pass\ benefits\ for\ kids|footgolf\ pass\ benefit\ for\ children|footgolf\ pass\ benefits\ for\ children|footgolf\ pass\ benefit\ for\ seniors|footgolf\ pass\ benefits\ for\ seniors|footgolf\ pass\ benefit\ for\ retirees|footgolf\ pass\ benefits\ for\ retirees|footgolf\ pass\ benefit\ for\ veterans|footgolf\ pass\ benefits\ for\ veterans|footgolf\ pass\ benefit\ for\ spouses|footgolf\ pass\ benefits\ for\ spouses|footgolf\ pass\ benefit\ for\ partners|footgolf\ pass\ benefits\ for\ partners|footgolf\ pass\ benefit\ for\ families|footgolf\ pass\ benefits\ for\ families|footgolf\ pass\ benefit\ for\ dependents|footgolf\ pass\ benefits\ for\ dependents|footgolf\ pass\ benefit\ card|footgolf\ pass\ benefits\ card|footgolf\ pass\ benefit\ pass|footgolf\ pass\ benefits\ pass|footgolf\ pass\ benefit\ access|footgolf\ pass\ benefits\ access|footgolf\ pass\ benefit\ entry|footgolf\ pass\ benefits\ entry|footgolf\ pass\ benefit\ \$1000|footgolf\ pass\ benefits\ \$1000|footgolf\ pass\ benefit\ worth\ \$1000|footgolf\ pass\ benefits\ worth\ \$1000|footgolf\ pass\ benefit\ up\ to\ \$1000|footgolf\ pass\ benefits\ up\ to\ \$1000|footgolf\ pass\ benefit\ \$125|footgolf\ pass\ benefits\ \$125|footgolf\ pass\ benefit\ \$175|footgolf\ pass\ benefits\ \$175|footgolf\ pass\ benefit\ for\ grandparents|footgolf\ pass\ benefits\ for\ grandparents|footgolf\ pass\ benefit\ for\ toddlers|footgolf\ pass\ benefits\ for\ toddlers|footgolf\ pass\ benefit\ for\ infants|footgolf\ pass\ benefits\ for\ infants|footgolf\ pass\ benefit\ for\ babies|footgolf\ pass\ benefits\ for\ babies|footgolf\ pass\ benefit\ for\ teens|footgolf\ pass\ benefits\ for\ teens|footgolf\ pass\ benefit\ for\ teenagers|footgolf\ pass\ benefits\ for\ teenagers|footgolf\ pass\ benefit\ for\ adults|footgolf\ pass\ benefits\ for\ adults|footgolf\ pass\ benefit\ for\ women|footgolf\ pass\ benefits\ for\ women|footgolf\ pass\ benefit\ for\ men|footgolf\ pass\ benefits\ for\ men|footgolf\ pass\ benefit\ for\ girls|footgolf\ pass\ benefits\ for\ girls|footgolf\ pass\ benefit\ for\ boys|footgolf\ pass\ benefits\ for\ boys|footgolf\ pass\ benefit\ ticket|footgolf\ pass\ benefits\ ticket|footgolf\ pass\ benefits\ voucher|footgolf\ pass\ benefit\ membership|footgolf\ pass\ benefits\ membership|footgolf\ pass\ benefit\ subscription|footgolf\ pass\ benefits\ subscription|footgolf\ pass\ benefit\ \$1500|footgolf\ pass\ benefits\ \$1500|footgolf\ pass\ benefit\ worth\ \$1500|footgolf\ pass\ benefits\ worth\ \$1500|footgolf\ pass\ benefit\ up\ to\ \$1500|footgolf\ pass\ benefits\ up\ to\ \$1500|footgolf\ pass\ benefit\ \$225|footgolf\ pass\ benefits\ \$225|footgolf\ pass\ benefit\ \$275|footgolf\ pass\ benefits\ \$275|footgolf\ pass\ benefit\ is\ included|footgolf\ pass\ benefits\ are\ included|footgolf\ pass\ benefit\ is\ provided|footgolf\ pass\ benefits\ are\ provided|footgolf\ pass\ benefit\ \-\ included|footgolf\ pass\ benefits\ \-\ included|footgolf\ pass\ benefit\ \-\ provided|footgolf\ pass\ benefits\ \-\ provided|a\ monthly\ footgolf\ pass\ benefit|a\ monthly\ footgolf\ pass\ benefits|the\ monthly\ footgolf\ pass\ benefit|footgolf\ pass\ benefit\ per\ month|footgolf\ pass\ benefits\ per\ month|footgolf\ pass\ benefit\ per\ year|footgolf\ pass\ benefits\ per\ year|footgolf\ pass\ benefit\ \(worth\ \$100\)|footgolf\ pass\ benefits\ \(worth\ \$100\)|footgolf\ pass\ benefit\ \&\ more|footgolf\ pass\ benefits\ \&\ more|footgolf\ pass\ benefit\ from\ day\ one|footgolf\ pass\ benefits\ from\ day\ one|footgolf\ pass\ benefit\ for\ every\ employee|footgolf\ pass\ benefits\ for\ every\ employee|footgolf\ pass\ benefit\ for\ each\ employee|footgolf\ pass\ benefits\ for\ each\ employee|footgolf\ pass\ benefit\ for\ every\ worker|footgolf\ pass\ benefits\ for\ every\ worker|footgolf\ pass\ benefit\ for\ each\ worker|footgolf\ pass\ benefits\ for\ each\ worker|footgolf\ pass\ benefit\ for\ employee|footgolf\ pass\ benefits\ for\ employee|footgolf\ pass\ benefit\ for\ worker|footgolf\ pass\ benefits\ for\ worker|footgolf\ pass\ benefit\ for\ all\ the\ staff|footgolf\ pass\ benefits\ for\ all\ the\ staff|footgolf\ pass\ benefit\ for\ all\ the\ employees|footgolf\ pass\ benefits\ for\ all\ the\ employees|footgolf\ pass\ benefit\ perks|footgolf\ pass\ benefits\ perks|footgolf\ pass\ benefit\ weekly|footgolf\ pass\ benefits\ weekly|footgolf\ pass\ benefit\ \$700|footgolf\ pass\ benefits\ \$700|footgolf\ pass\ benefit\ \$500|footgolf\ pass\ benefits\ \$500|footgolf\ pass\ benefit\ worth\ \$950|footgolf\ pass\ benefits\ worth\ \$950|footgolf\ pass\ benefit\ worth\ \$700|footgolf\ pass\ benefits\ worth\ \$700|footgolf\ pass\ benefit\ up\ to\ \$700|footgolf\ pass\ benefits\ up\ to\ \$700|footgolf\ pass\ benefit\ for\ sons|footgolf\ pass\ benefits\ for\ sons|footgolf\ pass\ benefit\ for\ daughters|footgolf\ pass\ benefits\ for\ daughters|footgolf\ pass\ benefit\ for\ siblings|footgolf\ pass\ benefits\ for\ siblings|footgolf\ pass\ benefit\ for\ brothers|footgolf\ pass\ benefits\ for\ brothers|footgolf\ pass\ benefit\ for\ sisters|footgolf\ pass\ benefits\ for\ sisters|footgolf\ pass\ benefit\ for\ husbands|footgolf\ pass\ benefits\ for\ husbands|footgolf\ pass\ benefit\ for\ wives|footgolf\ pass\ benefits\ for\ wives|footgolf\ pass\ benefit\ for\ grandchildren|footgolf\ pass\ benefits\ for\ grandchildren|footgolf\ pass\ benefit\ for\ nieces|footgolf\ pass\ benefits\ for\ nieces|footgolf\ pass\ benefit\ for\ nephews|footgolf\ pass\ benefits\ for\ nephews|footgolf\ pass\ benefit\ for\ uncles|footgolf\ pass\ benefits\ for\ uncles|footgolf\ pass\ benefit\ for\ aunts|footgolf\ pass\ benefits\ for\ aunts|footgolf\ pass\ benefit\ for\ cousins|footgolf\ pass\ benefits\ for\ cousins|footgolf\ pass\ benefit\ wallet|footgolf\ pass\ benefits\ wallet|footgolf\ pass\ benefit\ gift|footgolf\ pass\ benefits\ gift|footgolf\ pass\ benefit\ coupon|footgolf\ pass\ benefits\ coupon|footgolf\ pass\ benefit\ deal|footgolf\ pass\ benefits\ deal|footgolf\ pass\ benefit\ credit\ card|footgolf\ pass\ benefits\ credit\ card|footgolf\ pass\ benefit\ gift\ card|footgolf\ pass\ benefits\ gift\ card|footgolf\ pass\ benefit\ \$2000|footgolf\ pass\ benefits\ \$2000|footgolf\ pass\ benefit\ worth\ \$2000|footgolf\ pass\ benefits\ worth\ \$2000|footgolf\ pass\ benefit\ up\ to\ \$2000|footgolf\ pass\ benefits\ up\ to\ \$2000|footgolf\ pass\ benefit\ \$325|footgolf\ pass\ benefits\ \$325|footgolf\ pass\ benefit\ \$375|footgolf\ pass\ benefits\ \$375|footgolf\ pass\ benefit…|footgolf\ pass\ benefits…|footgolf\ pass\ benefit\ …|footgolf\ pass\ benefits\ …|footgolf\ pass\ benefit\-|footgolf\ pass\ benefits\-|footgolf\ pass\ benefit\ \-|footgolf\ pass\ benefits\ \-|footgolf\ pass\ benefit–|footgolf\ pass\ benefits–|footgolf\ pass\ benefit—|footgolf\ pass\ benefits—|footgolf\ pass\ benefit\ wallet\ for\ employees|footgolf\ pass\ benefits\ wallet\ for\ employees|footgolf\ pass\ benefit\ wallet\ for\ staff|footgolf\ pass\ benefits\ wallet\ for\ staff|footgolf\ pass\ benefit\ for\ in\-laws|footgolf\ pass\ benefits\ for\ in\-laws|footgolf\ pass\ benefit\ for\ stepchildren|footgolf\ pass\ benefits\ for\ stepchildren|footgolf\ pass\ benefit\ for\ stepkids|footgolf\ pass\ benefits\ for\ stepkids|footgolf\ pass\ benefit\ for\ foster\ children|footgolf\ pass\ benefits\ for\ foster\ children|footgolf\ pass\ benefit\ for\ adopted\ children|footgolf\ pass\ benefits\ for\ adopted\ children|footgolf\ pass\ benefit\ for\ godchildren|footgolf\ pass\ benefits\ for\ godchildren|footgolf\ pass\ benefit\ for\ grandsons|footgolf\ pass\ benefits\ for\ grandsons|footgolf\ pass\ benefit\ for\ granddaughters|footgolf\ pass\ benefits\ for\ granddaughters|footgolf\ pass\ benefit\ for\ great\-grandchildren|footgolf\ pass\ benefits\ for\ great\-grandchildren|footgolf\ pass\ benefit\ for\ parents\-in\-law|footgolf\ pass\ benefits\ for\ parents\-in\-law|footgolf\ pass\ benefit\ for\ mothers\-in\-law|footgolf\ pass\ benefits\ for\ mothers\-in\-law|footgolf\ pass\ benefit\ for\ fathers\-in\-law|footgolf\ pass\ benefits\ for\ fathers\-in\-law|footgolf\ pass\ benefit\ for\ sisters\-in\-law|footgolf\ pass\ benefits\ for\ sisters\-in\-law|footgolf\ pass\ benefit\ for\ brothers\-in\-law|footgolf\ pass\ benefits\ for\ brothers\-in\-law|footgolf\ pass\ benefit\ check|footgolf\ pass\ benefits\ check|footgolf\ pass\ benefit\ payout|footgolf\ pass\ benefits\ payout|footgolf\ pass\ benefit\ app|footgolf\ pass\ benefits\ app|footgolf\ pass\ benefit\ portal|footgolf\ pass\ benefits\ portal|footgolf\ pass\ benefit\ account|footgolf\ pass\ benefits\ account|footgolf\ pass\ benefit\ balance|footgolf\ pass\ benefits\ balance|footgolf\ pass\ benefit\ \$2500|footgolf\ pass\ benefits\ \$2500|footgolf\ pass\ benefit\ worth\ \$2500|footgolf\ pass\ benefits\ worth\ \$2500|footgolf\ pass\ benefit\ up\ to\ \$2500|footgolf\ pass\ benefits\ up\ to\ \$2500|footgolf\ pass\ benefit\ \$100|footgolf\ pass\ benefits\ \$100|footgolf\ pass\ benefit\ \$425|footgolf\ pass\ benefits\ \$425|footgolf\ pass\ benefit\ \$475|footgolf\ pass\ benefits\ \$475|footgolf\ pass\ benefit\ each\ month|footgolf\ pass\ benefits\ each\ month|footgolf\ pass\ benefit\ every\ month|footgolf\ pass\ benefits\ every\ month|footgolf\ pass\ benefit\ each\ year|footgolf\ pass\ benefits\ each\ year|footgolf\ pass\ benefit\ every\ year|footgolf\ pass\ benefits\ every\ year|footgolf\ pass\ benefit\ each\ week|footgolf\ pass\ benefits\ each\ week|footgolf\ pass\ benefit\ every\ week|footgolf\ pass\ benefits\ every\ week|footgolf\ pass\ benefit\ each\ day|footgolf\ pass\ benefits\ each\ day|footgolf\ pass\ benefit\ every\ day|footgolf\ pass\ benefits\ every\ day|footgolf\ pass\ benefit\ per\ week|footgolf\ pass\ benefits\ per\ week|footgolf\ pass\ benefit\ per\ day|footgolf\ pass\ benefits\ per\ day|footgolf\ pass\ benefit;|footgolf\ pass\ benefits;|footgolf\ pass\ benefit,|footgolf\ pass\ benefits,|footgolf\ pass\ benefit\ check\ for\ employees|footgolf\ pass\ benefits\ check\ for\ employees|footgolf\ pass\ benefit\ account\ for\ staff|footgolf\ pass\ benefits\ account\ for\ staff|free\ footgolf\ pass\ benefits\ for\ all\ staff|free\ footgolf\ pass\ benefit\ for\ all\ employees|free\ footgolf\ pass\ benefits\ for\ all\ employees|free\ footgolf\ pass\ benefits\ for\ team|free\ footgolf\ pass\ benefit\ for\ volunteers|free\ footgolf\ pass\ benefits\ for\ volunteers|free\ footgolf\ pass\ benefit\ for\ workers|free\ footgolf\ pass\ benefits\ for\ workers|free\ footgolf\ pass\ benefit\ for\ everyone|free\ footgolf\ pass\ benefits\ for\ everyone|free\ footgolf\ pass\ benefit\ for\ team\ members|free\ footgolf\ pass\ benefits\ for\ team\ members|free\ footgolf\ pass\ benefit\ for\ colleagues|free\ footgolf\ pass\ benefits\ for\ colleagues|includes\ footgolf\ pass\ benefit\ for\ staff|includes\ footgolf\ pass\ benefits\ for\ staff|includes\ footgolf\ pass\ benefit\ for\ employees|includes\ footgolf\ pass\ benefits\ for\ employees|includes\ footgolf\ pass\ benefit\ for\ all\ staff|includes\ footgolf\ pass\ benefits\ for\ all\ staff|includes\ footgolf\ pass\ benefit\ for\ all\ employees|includes\ footgolf\ pass\ benefits\ for\ all\ employees|includes\ footgolf\ pass\ benefit\ for\ team|includes\ footgolf\ pass\ benefits\ for\ team|includes\ footgolf\ pass\ benefit\ for\ volunteers|includes\ footgolf\ pass\ benefits\ for\ volunteers|includes\ footgolf\ pass\ benefit\ for\ workers|includes\ footgolf\ pass\ benefits\ for\ workers|includes\ footgolf\ pass\ benefit\ for\ everyone|includes\ footgolf\ pass\ benefits\ for\ everyone|includes\ footgolf\ pass\ benefit\ for\ team\ members|includes\ footgolf\ pass\ benefits\ for\ team\ members|includes\ footgolf\ pass\ benefit\ for\ colleagues|includes\ footgolf\ pass\ benefits\ for\ colleagues|with\ footgolf\ pass\ benefit\ for\ staff|with\ footgolf\ pass\ benefits\ for\ staff|with\ footgolf\ pass\ benefit\ for\ employees|with\ footgolf\ pass\ benefits\ for\ employees|with\ footgolf\ pass\ benefit\ for\ all\ staff|with\ footgolf\ pass\ benefits\ for\ all\ staff|with\ footgolf\ pass\ benefit\ for\ all\ employees|with\ footgolf\ pass\ benefits\ for\ all\ employees|with\ footgolf\ pass\ benefit\ for\ team|with\ footgolf\ pass\ benefits\ for\ team|with\ footgolf\ pass\ benefit\ for\ volunteers|with\ footgolf\ pass\ benefits\ for\ volunteers|with\ footgolf\ pass\ benefit\ for\ workers|with\ footgolf\ pass\ benefits\ for\ workers|with\ footgolf\ pass\ benefit\ for\ everyone|with\ footgolf\ pass\ benefits\ for\ everyone|with\ footgolf\ pass\ benefit\ for\ team\ members|with\ footgolf\ pass\ benefits\ for\ team\ members|with\ footgolf\ pass\ benefit\ for\ colleagues|with\ footgolf\ pass\ benefits\ for\ colleagues|our\ footgolf\ pass\ benefits\ for\ employees|our\ footgolf\ pass\ benefit\ for\ all\ staff|our\ footgolf\ pass\ benefits\ for\ all\ staff|our\ footgolf\ pass\ benefit\ for\ all\ employees|our\ footgolf\ pass\ benefits\ for\ all\ employees|our\ footgolf\ pass\ benefits\ for\ team|our\ footgolf\ pass\ benefit\ for\ volunteers|our\ footgolf\ pass\ benefits\ for\ volunteers|our\ footgolf\ pass\ benefit\ for\ workers|our\ footgolf\ pass\ benefits\ for\ workers|our\ footgolf\ pass\ benefit\ for\ everyone|our\ footgolf\ pass\ benefits\ for\ everyone|our\ footgolf\ pass\ benefit\ for\ team\ members|our\ footgolf\ pass\ benefits\ for\ team\ members|our\ footgolf\ pass\ benefit\ for\ colleagues|our\ footgolf\ pass\ benefits\ for\ colleagues|your\ footgolf\ pass\ benefits\ for\ staff|your\ footgolf\ pass\ benefit\ for\ employees|your\ footgolf\ pass\ benefits\ for\ employees|your\ footgolf\ pass\ benefit\ for\ all\ staff|your\ footgolf\ pass\ benefits\ for\ all\ staff|your\ footgolf\ pass\ benefit\ for\ all\ employees|your\ footgolf\ pass\ benefits\ for\ all\ employees|your\ footgolf\ pass\ benefit\ for\ team|your\ footgolf\ pass\ benefits\ for\ team|your\ footgolf\ pass\ benefit\ for\ volunteers|your\ footgolf\ pass\ benefits\ for\ volunteers|your\ footgolf\ pass\ benefit\ for\ workers|your\ footgolf\ pass\ benefits\ for\ workers|your\ footgolf\ pass\ benefit\ for\ everyone|your\ footgolf\ pass\ benefits\ for\ everyone|your\ footgolf\ pass\ benefit\ for\ team\ members|your\ footgolf\ pass\ benefits\ for\ team\ members|your\ footgolf\ pass\ benefit\ for\ colleagues|your\ footgolf\ pass\ benefits\ for\ colleagues|footgolf\ pass\ benefit\ for\ widows|footgolf\ pass\ benefits\ for\ widows|footgolf\ pass\ benefit\ for\ widowers|footgolf\ pass\ benefits\ for\ widowers|footgolf\ pass\ benefit\ for\ orphans|footgolf\ pass\ benefits\ for\ orphans|footgolf\ pass\ benefit\ for\ foster\ parents|footgolf\ pass\ benefits\ for\ foster\ parents|footgolf\ pass\ benefit\ for\ single\ parents|footgolf\ pass\ benefits\ for\ single\ parents|footgolf\ pass\ benefit\ for\ new\ parents|footgolf\ pass\ benefits\ for\ new\ parents|footgolf\ pass\ benefit\ for\ expecting\ mothers|footgolf\ pass\ benefits\ for\ expecting\ mothers|footgolf\ pass\ benefit\ for\ pregnant\ women|footgolf\ pass\ benefits\ for\ pregnant\ women|footgolf\ pass\ benefit\ helpline|footgolf\ pass\ benefits\ helpline|footgolf\ pass\ benefit\ hotline|footgolf\ pass\ benefits\ hotline|footgolf\ pass\ benefit\ center|footgolf\ pass\ benefits\ center|footgolf\ pass\ benefit\ centre|footgolf\ pass\ benefits\ centre|footgolf\ pass\ benefit\ office|footgolf\ pass\ benefits\ office|footgolf\ pass\ benefit\ desk|footgolf\ pass\ benefits\ desk|footgolf\ pass\ benefit\ line|footgolf\ pass\ benefits\ line|footgolf\ pass\ benefit\ \$3000|footgolf\ pass\ benefits\ \$3000|footgolf\ pass\ benefit\ worth\ \$3000|footgolf\ pass\ benefits\ worth\ \$3000|footgolf\ pass\ benefit\ up\ to\ \$3000|footgolf\ pass\ benefits\ up\ to\ \$3000|footgolf\ pass\ benefit\ \$525|footgolf\ pass\ benefits\ \$525|footgolf\ pass\ benefit\ \$575|footgolf\ pass\ benefits\ \$575|footgolf\ pass\ benefit\ twice\ a\ month|footgolf\ pass\ benefits\ twice\ a\ month|footgolf\ pass\ benefit\ twice\ a\ year|footgolf\ pass\ benefits\ twice\ a\ year|footgolf\ pass\ benefit\ once\ a\ month|footgolf\ pass\ benefits\ once\ a\ month|footgolf\ pass\ benefit\ once\ a\ year|footgolf\ pass\ benefits\ once\ a\ year|footgolf\ pass\ benefit\.\.|footgolf\ pass\ benefits\.\.|free\ footgolf\-pass\ benefit|free\ footgolf\-pass\ benefits|includes\ footgolf\-pass\ benefit|includes\ footgolf\-pass\ benefits|with\ footgolf\-pass\ benefit|with\ footgolf\-pass\ benefits|our\ footgolf\-pass\ benefit|our\ footgolf\-pass\ benefits|your\ footgolf\-pass\ benefit|your\ footgolf\-pass\ benefits|a\ footgolf\-pass\ benefits|the\ footgolf\-pass\ benefit|monthly\ footgolf\-pass\ benefit|monthly\ footgolf\-pass\ benefits|annual\ footgolf\-pass\ benefit|annual\ footgolf\-pass\ benefits|generous\ footgolf\-pass\ benefit|generous\ footgolf\-pass\ benefits|paid\ footgolf\-pass\ benefit|paid\ footgolf\-pass\ benefits|footgolf\-pass\ benefits\ for\ employees|footgolf\-pass\ benefits\ for\ all\ staff|footgolf\-pass\ benefits\ for\ all\ employees|footgolf\-pass\ benefits\ for\ team|footgolf\-pass\ benefit\ for\ volunteers|footgolf\-pass\ benefits\ for\ volunteers|footgolf\-pass\ benefit\ for\ workers|footgolf\-pass\ benefits\ for\ workers|footgolf\-pass\ benefit\ for\ everyone|footgolf\-pass\ benefits\ for\ everyone|footgolf\-pass\ benefit\ for\ team\ members|footgolf\-pass\ benefits\ for\ team\ members|footgolf\-pass\ benefit\ for\ colleagues|footgolf\-pass\ benefits\ for\ colleagues|footgolf\-pass\ benefit\ for\ contractors|footgolf\-pass\ benefits\ for\ contractors|footgolf\-pass\ benefit\ for\ interns|footgolf\-pass\ benefits\ for\ interns|footgolf\-pass\ benefit\ package|footgolf\-pass\ benefits\ package|footgolf\-pass\ benefit\ scheme|footgolf\-pass\ benefits\ scheme|footgolf\-pass\ benefit\ policy|footgolf\-pass\ benefits\ policy|footgolf\-pass\ benefit\ perk|footgolf\-pass\ benefits\ perk|footgolf\-pass\ benefit\ options|footgolf\-pass\ benefits\ options|footgolf\ pass\ benefit\ \$3500|footgolf\ pass\ benefits\ \$3500|footgolf\ pass\ benefit\ worth\ \$3500|footgolf\ pass\ benefits\ worth\ \$3500|footgolf\ pass\ benefit\ up\ to\ \$3500|footgolf\ pass\ benefits\ up\ to\ \$3500|footgolf\ pass\ benefit\ \$625|footgolf\ pass\ benefits\ \$625|footgolf\ pass\ benefit\ \$675|footgolf\ pass\ benefits\ \$675|footgolf\ pass\ benefit\ for\ stepparents|footgolf\ pass\ benefits\ for\ stepparents|footgolf\ pass\ benefit\ for\ stepmothers|footgolf\ pass\ benefits\ for\ stepmothers|footgolf\ pass\ benefit\ for\ stepfathers|footgolf\ pass\ benefits\ for\ stepfathers|footgolf\ pass\ benefit\ for\ godparents|footgolf\ pass\ benefits\ for\ godparents|footgolf\ pass\ benefit\ for\ godmothers|footgolf\ pass\ benefits\ for\ godmothers|footgolf\ pass\ benefit\ for\ godfathers|footgolf\ pass\ benefits\ for\ godfathers|footgolf\ pass\ benefit\ for\ boyfriends|footgolf\ pass\ benefits\ for\ boyfriends|footgolf\ pass\ benefit\ for\ girlfriends|footgolf\ pass\ benefits\ for\ girlfriends|footgolf\ pass\ benefit\ marketplace|footgolf\ pass\ benefits\ marketplace|footgolf\ pass\ benefit\ store|footgolf\ pass\ benefits\ store|footgolf\ pass\ benefit\ shop|footgolf\ pass\ benefits\ shop|footgolf\ pass\ benefit\ catalog|footgolf\ pass\ benefits\ catalog|footgolf\ pass\ benefit\ catalogue|footgolf\ pass\ benefits\ catalogue|footgolf\ pass\ benefit\ directory|footgolf\ pass\ benefits\ directory|footgolf\ pass\ benefit\ guide|footgolf\ pass\ benefits\ guide|footgolf\ pass\ benefit\ handbook|footgolf\ pass\ benefits\ handbook|footgolf\ pass\ benefit\ every\ other\ month|footgolf\ pass\ benefits\ every\ other\ month|footgolf\ pass\ benefit\ every\ other\ year|footgolf\ pass\ benefits\ every\ other\ year|footgolf\ pass\ benefit\ every\ other\ week|footgolf\ pass\ benefits\ every\ other\ week|footgolf\ pass\ benefit\ twice\ weekly|footgolf\ pass\ benefits\ twice\ weekly|footgolf\ pass\ benefit\ twice\ monthly|footgolf\ pass\ benefits\ twice\ monthly|footgolf\ pass\ benefit\ twice\ yearly|footgolf\ pass\ benefits\ twice\ yearly|footgolf\ pass\ benefit\ once\ weekly|footgolf\ pass\ benefits\ once\ weekly|footgolf\ pass\ benefits\.\.\.|"footgolf\ pass\ benefit"|"footgolf\ pass\ benefits"|'footgolf\ pass\ benefit'|'footgolf\ pass\ benefits'|“footgolf\ pass\ benefit”|“footgolf\ pass\ benefits”|‘footgolf\ pass\ benefit’|‘footgolf\ pass\ benefits’|\[footgolf\ pass\ benefit\]|\[footgolf\ pass\ benefits\]|\{footgolf\ pass\ benefit\}|\{footgolf\ pass\ benefits\}|«footgolf\ pass\ benefit»|«footgolf\ pass\ benefits»|\(footgolf\ pass\ benefit|\(footgolf\ pass\ benefits|\[footgolf\ pass\ benefit|\[footgolf\ pass\ benefits|footgolf​\ pass\ benefit|footgolf​\ pass\ benefits|footgolf\ pass\ bene​fit|footgolf\ pass\ bene​fits|footgolf‌\ pass\ benefit|footgolf‌\ pass\ benefits|footgolf\ pass\ bene‌fit|footgolf\ pass\ bene‌fits|footgolf‍\ pass\ benefit|footgolf‍\ pass\ benefits|footgolf\ pass\ bene‍fit|footgolf\ pass\ bene‍fits|footgolf­\ pass\ benefit|footgolf­\ pass\ benefits|footgolf\ pass\ bene­fit|footgolf\ pass\ bene­fits|footgolf⁠\ pass\ benefit|footgolf⁠\ pass\ benefits|footgolf\ pass\ bene⁠fit|footgolf\ pass\ bene⁠fits|footgolf﻿\ pass\ benefit|footgolf﻿\ pass\ benefits|footgolf\ pass\ bene﻿fit|footgolf\ pass\ bene﻿fits|footgolf\ pass\ benefit\ \&\ perks|footgolf\ pass\ benefits\ \&\ perks|footgolf\ pass\ benefit\ \+\ perks|footgolf\ pass\ benefits\ \+\ perks|footgolf\ pass\ benefit\ \&\ benefits|footgolf\ pass\ benefits\ \&\ benefits|footgolf\ pass\ benefit\ \+\ benefits|footgolf\ pass\ benefits\ \+\ benefits|footgolf\ pass\ benefit\ \&\ extras|footgolf\ pass\ benefits\ \&\ extras|footgolf\ pass\ benefit\ \+\ extras|footgolf\ pass\ benefits\ \+\ extras|plus\ footgolf\ pass\ benefit|plus\ footgolf\ pass\ benefits|plus\ footgolf\ pass\ benefit\ program|plus\ footgolf\ pass\ benefits\ program|also\ footgolf\ pass\ benefit|also\ footgolf\ pass\ benefits|also\ footgolf\ pass\ benefit\ program|also\ footgolf\ pass\ benefits\ program|our\ footgolf\ pass\ benefit\ scheme|our\ footgolf\ pass\ benefits\ scheme|our\ footgolf\ pass\ benefit\ perk|our\ footgolf\ pass\ benefits\ perk|your\ footgolf\ pass\ benefits\ program|your\ footgolf\ pass\ benefits\ plan|your\ footgolf\ pass\ benefit\ package|your\ footgolf\ pass\ benefits\ package|your\ footgolf\ pass\ benefit\ scheme|your\ footgolf\ pass\ benefits\ scheme|your\ footgolf\ pass\ benefit\ perk|your\ footgolf\ pass\ benefits\ perk|the\ footgolf\ pass\ benefits\ program|the\ footgolf\ pass\ benefits\ scheme|the\ footgolf\ pass\ benefits\ perk|a\ footgolf\ pass\ benefits\ scheme|a\ footgolf\ pass\ benefits\ perk|free\ footgolf\ pass\ benefit\ package|free\ footgolf\ pass\ benefits\ package|free\ footgolf\ pass\ benefit\ scheme|free\ footgolf\ pass\ benefits\ scheme|free\ footgolf\ pass\ benefit\ perk|free\ footgolf\ pass\ benefits\ perk|staff\ footgolf\ pass\ benefits\ program|staff\ footgolf\ pass\ benefit\ plan|staff\ footgolf\ pass\ benefits\ plan|staff\ footgolf\ pass\ benefit\ package|staff\ footgolf\ pass\ benefits\ package|staff\ footgolf\ pass\ benefit\ scheme|staff\ footgolf\ pass\ benefits\ scheme|staff\ footgolf\ pass\ benefit\ perk|staff\ footgolf\ pass\ benefits\ perk|employee\ footgolf\ pass\ benefits\ plan|employee\ footgolf\ pass\ benefit\ package|employee\ footgolf\ pass\ benefits\ package|employee\ footgolf\ pass\ benefit\ scheme|employee\ footgolf\ pass\ benefits\ scheme|employee\ footgolf\ pass\ benefit\ perk|employee\ footgolf\ pass\ benefits\ perk|monthly\ footgolf\ pass\ benefit\ scheme|monthly\ footgolf\ pass\ benefits\ scheme|monthly\ footgolf\ pass\ benefit\ perk|monthly\ footgolf\ pass\ benefits\ perk|annual\ footgolf\ pass\ benefits\ program|annual\ footgolf\ pass\ benefits\ plan|annual\ footgolf\ pass\ benefits\ package|annual\ footgolf\ pass\ benefit\ scheme|annual\ footgolf\ pass\ benefits\ scheme|annual\ footgolf\ pass\ benefit\ perk|annual\ footgolf\ pass\ benefits\ perk|generous\ footgolf\ pass\ benefits\ plan|generous\ footgolf\ pass\ benefits\ package|generous\ footgolf\ pass\ benefit\ scheme|generous\ footgolf\ pass\ benefits\ scheme|generous\ footgolf\ pass\ benefit\ perk|generous\ footgolf\ pass\ benefits\ perk|paid\ footgolf\ pass\ benefit\ program|paid\ footgolf\ pass\ benefits\ program|paid\ footgolf\ pass\ benefit\ plan|paid\ footgolf\ pass\ benefits\ plan|paid\ footgolf\ pass\ benefit\ package|paid\ footgolf\ pass\ benefits\ package|paid\ footgolf\ pass\ benefit\ scheme|paid\ footgolf\ pass\ benefits\ scheme|paid\ footgolf\ pass\ benefit\ perk|paid\ footgolf\ pass\ benefits\ perk|includes\ footgolf\ pass\ benefits\ program|includes\ footgolf\ pass\ benefit\ plan|includes\ footgolf\ pass\ benefits\ plan|includes\ footgolf\ pass\ benefit\ package|includes\ footgolf\ pass\ benefits\ package|includes\ footgolf\ pass\ benefit\ scheme|includes\ footgolf\ pass\ benefits\ scheme|includes\ footgolf\ pass\ benefit\ perk|includes\ footgolf\ pass\ benefits\ perk|with\ footgolf\ pass\ benefit\ program|with\ footgolf\ pass\ benefits\ program|with\ footgolf\ pass\ benefit\ plan|with\ footgolf\ pass\ benefits\ plan|with\ footgolf\ pass\ benefit\ package|with\ footgolf\ pass\ benefits\ package|with\ footgolf\ pass\ benefit\ scheme|with\ footgolf\ pass\ benefits\ scheme|with\ footgolf\ pass\ benefit\ perk|with\ footgolf\ pass\ benefits\ perk|footgolf\ pass\ benefit\ for\ fiances|footgolf\ pass\ benefits\ for\ fiances|footgolf\ pass\ benefit\ for\ fiancees|footgolf\ pass\ benefits\ for\ fiancees|footgolf\ pass\ benefit\ for\ roommates|footgolf\ pass\ benefits\ for\ roommates|footgolf\ pass\ benefit\ for\ housemates|footgolf\ pass\ benefits\ for\ housemates|footgolf\ pass\ benefit\ for\ neighbors|footgolf\ pass\ benefits\ for\ neighbors|footgolf\ pass\ benefit\ for\ neighbours|footgolf\ pass\ benefits\ for\ neighbours|footgolf\ pass\ benefit\ for\ guests|footgolf\ pass\ benefits\ for\ guests|footgolf\ pass\ benefit\ for\ visitors|footgolf\ pass\ benefits\ for\ visitors|footgolf\ pass\ benefit\ lounge|footgolf\ pass\ benefits\ lounge|footgolf\ pass\ benefit\ room|footgolf\ pass\ benefits\ room|footgolf\ pass\ benefit\ space|footgolf\ pass\ benefits\ space|footgolf\ pass\ benefit\ area|footgolf\ pass\ benefits\ area|footgolf\ pass\ benefit\ zone|footgolf\ pass\ benefits\ zone|footgolf\ pass\ benefit\ corner|footgolf\ pass\ benefits\ corner|footgolf\ pass\ benefit\ hub|footgolf\ pass\ benefits\ hub|footgolf\ pass\ benefit\ club|footgolf\ pass\ benefits\ club|footgolf\ pass\ benefit\ \$4000|footgolf\ pass\ benefits\ \$4000|footgolf\ pass\ benefit\ worth\ \$4000|footgolf\ pass\ benefits\ worth\ \$4000|footgolf\ pass\ benefit\ up\ to\ \$4000|footgolf\ pass\ benefits\ up\ to\ \$4000|footgolf\ pass\ benefit\ \$725|footgolf\ pass\ benefits\ \$725|footgolf\ pass\ benefit\ \$775|footgolf\ pass\ benefits\ \$775|footgolf\ pass\ benefit\ every\ fortnight|footgolf\ pass\ benefits\ every\ fortnight|footgolf\ pass\ benefit\ fortnightly|footgolf\ pass\ benefits\ fortnightly|footgolf\ pass\ benefit\ biweekly|footgolf\ pass\ benefits\ biweekly|footgolf\ pass\ benefit\ every\ two\ weeks|footgolf\ pass\ benefits\ every\ two\ weeks|footgolf\ pass\ benefit\ every\ two\ months|footgolf\ pass\ benefits\ every\ two\ months|footgolf\ pass\ benefit\~|footgolf\ pass\ benefits\~|footgolf\ pass\ benefit\*|footgolf\ pass\ benefits\*|footgolf\ pass\ benefit\ for\ landlords|footgolf\ pass\ benefits\ for\ landlords|footgolf\ pass\ benefit\ for\ landladies|footgolf\ pass\ benefits\ for\ landladies|footgolf\ pass\ benefit\ for\ tenants|footgolf\ pass\ benefits\ for\ tenants|footgolf\ pass\ benefit\ for\ renters|footgolf\ pass\ benefits\ for\ renters|footgolf\ pass\ benefit\ for\ homeowners|footgolf\ pass\ benefits\ for\ homeowners|footgolf\ pass\ benefit\ for\ residents|footgolf\ pass\ benefits\ for\ residents|footgolf\ pass\ benefit\ for\ occupants|footgolf\ pass\ benefits\ for\ occupants|footgolf\ pass\ benefit\ for\ dwellers|footgolf\ pass\ benefits\ for\ dwellers|footgolf\ pass\ benefit\ for\ lodgers|footgolf\ pass\ benefits\ for\ lodgers|footgolf\ pass\ benefit\ for\ boarders|footgolf\ pass\ benefits\ for\ boarders|footgolf\ pass\ benefit\ arena|footgolf\ pass\ benefits\ arena|footgolf\ pass\ benefit\ stadium|footgolf\ pass\ benefits\ stadium|footgolf\ pass\ benefit\ venue|footgolf\ pass\ benefits\ venue|footgolf\ pass\ benefit\ campus|footgolf\ pass\ benefits\ campus|footgolf\ pass\ benefit\ facility|footgolf\ pass\ benefits\ facility|footgolf\ pass\ benefit\ complex|footgolf\ pass\ benefits\ complex|footgolf\ pass\ benefit\ pavilion|footgolf\ pass\ benefits\ pavilion|footgolf\ pass\ benefit\ terrace|footgolf\ pass\ benefits\ terrace|footgolf\ pass\ benefit\ balcony|footgolf\ pass\ benefits\ balcony|footgolf\ pass\ benefit\ deck|footgolf\ pass\ benefits\ deck|footgolf\ pass\ benefit\ patio|footgolf\ pass\ benefits\ patio|footgolf\ pass\ benefit\ \$4500|footgolf\ pass\ benefits\ \$4500|footgolf\ pass\ benefit\ worth\ \$4500|footgolf\ pass\ benefits\ worth\ \$4500|footgolf\ pass\ benefit\ up\ to\ \$4500|footgolf\ pass\ benefits\ up\ to\ \$4500|footgolf\ pass\ benefit\ \$825|footgolf\ pass\ benefits\ \$825|footgolf\ pass\ benefit\ \$875|footgolf\ pass\ benefits\ \$875|footgolf\ pass\ benefit\ each\ quarter|footgolf\ pass\ benefits\ each\ quarter|footgolf\ pass\ benefit\ per\ quarter|footgolf\ pass\ benefits\ per\ quarter|footgolf\ pass\ benefit\ every\ semester|footgolf\ pass\ benefits\ every\ semester|footgolf\ pass\ benefit\ each\ semester|footgolf\ pass\ benefits\ each\ semester|footgolf\ pass\ benefit\ per\ semester|footgolf\ pass\ benefits\ per\ semester|footgolf\ pass\ benefit\ every\ trimester|footgolf\ pass\ benefits\ every\ trimester|footgolf\ pass\ benefit\^|footgolf\ pass\ benefits\^|footgolf\ pass\ benefit\#|footgolf\ pass\ benefits\#|footgolf\ pass\ benefit@|footgolf\ pass\ benefits@|•footgolf\ pass\ benefit|•footgolf\ pass\ benefits|\*\ footgolf\ pass\ benefit|\*\ footgolf\ pass\ benefits|>\ footgolf\ pass\ benefit|>\ footgolf\ pass\ benefits|—\ footgolf\ pass\ benefit|—\ footgolf\ pass\ benefits|–\ footgolf\ pass\ benefit|–\ footgolf\ pass\ benefits|enjoy\ footgolf\ pass\ benefit|enjoy\ footgolf\ pass\ benefits|enjoy\ footgolf\ pass\ benefit\ program|enjoy\ footgolf\ pass\ benefits\ program|get\ footgolf\ pass\ benefit|get\ footgolf\ pass\ benefits|get\ footgolf\ pass\ benefit\ program|get\ footgolf\ pass\ benefits\ program|receive\ footgolf\ pass\ benefit|receive\ footgolf\ pass\ benefits|receive\ footgolf\ pass\ benefit\ program|receive\ footgolf\ pass\ benefits\ program|offering\ footgolf\ pass\ benefit|offering\ footgolf\ pass\ benefits|offering\ footgolf\ pass\ benefit\ program|offering\ footgolf\ pass\ benefits\ program|providing\ footgolf\ pass\ benefit|providing\ footgolf\ pass\ benefits|providing\ footgolf\ pass\ benefit\ program|providing\ footgolf\ pass\ benefits\ program|featuring\ footgolf\ pass\ benefit|featuring\ footgolf\ pass\ benefits|featuring\ footgolf\ pass\ benefit\ program|featuring\ footgolf\ pass\ benefits\ program|footgolf\ pass\ benefit\ \&\ rewards|footgolf\ pass\ benefits\ \&\ rewards|footgolf\ pass\ benefit\ \+\ rewards|footgolf\ pass\ benefits\ \+\ rewards|footgolf\ pass\ benefit\ \&\ savings|footgolf\ pass\ benefits\ \&\ savings|footgolf\ pass\ benefit\ \+\ savings|footgolf\ pass\ benefits\ \+\ savings|footgolf\ pass\ benefit\ \&\ discounts|footgolf\ pass\ benefits\ \&\ discounts|footgolf\ pass\ benefit\ \+\ discounts|footgolf\ pass\ benefits\ \+\ discounts|‹footgolf\ pass\ benefit›|‹footgolf\ pass\ benefits›|„footgolf\ pass\ benefit“|„footgolf\ pass\ benefits“|〈footgolf\ pass\ benefit〉|〈footgolf\ pass\ benefits〉|​footgolf\ pass\ benefit|​footgolf\ pass\ benefits|footgolf\ pass\ benefit​|footgolf\ pass\ benefits​|⁠footgolf\ pass\ benefit|⁠footgolf\ pass\ benefits|footgolf\ pass\ benefit⁠|footgolf\ pass\ benefits⁠|﻿footgolf\ pass\ benefit|﻿footgolf\ pass\ benefits|footgolf\ pass\ benefit﻿|footgolf\ pass\ benefits﻿|great\ footgolf\ pass\ benefit|great\ footgolf\ pass\ benefits|great\ footgolf\ pass\ benefit\ program|discounted\ footgolf\ pass\ benefit|discounted\ footgolf\ pass\ benefits|discounted\ footgolf\ pass\ benefit\ program|employer\-paid\ footgolf\ pass\ benefit|employer\-paid\ footgolf\ pass\ benefits|employer\-paid\ footgolf\ pass\ benefit\ program|company\-paid\ footgolf\ pass\ benefit|company\-paid\ footgolf\ pass\ benefits|company\-paid\ footgolf\ pass\ benefit\ program|exclusive\ footgolf\ pass\ benefit|exclusive\ footgolf\ pass\ benefits|exclusive\ footgolf\ pass\ benefit\ program|premium\ footgolf\ pass\ benefit|premium\ footgolf\ pass\ benefits|premium\ footgolf\ pass\ benefit\ program|footgolf\ pass\ benefit\ after\ probation|footgolf\ pass\ benefits\ after\ probation|footgolf\ pass\ benefit\ for\ part\-time\ employees|footgolf\ pass\ benefits\ for\ part\-time\ employees|footgolf\ pass\ benefit\ for\ full\-time\ employees|footgolf\ pass\ benefits\ for\ full\-time\ employees|footgolf\ pass\ benefit\?\?|footgolf\ pass\ benefits\?\?|footgolf\ pass\ benefits!\?|footgolf\ pass\ benefit\ for\ customers|footgolf\ pass\ benefits\ for\ customers|footgolf\ pass\ benefit\ for\ clients|footgolf\ pass\ benefits\ for\ clients|footgolf\ pass\ benefits\ for\ members|footgolf\ pass\ benefit\ for\ subscribers|footgolf\ pass\ benefits\ for\ subscribers|footgolf\ pass\ benefit\ for\ patrons|footgolf\ pass\ benefits\ for\ patrons|footgolf\ pass\ benefit\ for\ shoppers|footgolf\ pass\ benefits\ for\ shoppers|footgolf\ pass\ benefit\ for\ buyers|footgolf\ pass\ benefits\ for\ buyers|footgolf\ pass\ benefit\ for\ users|footgolf\ pass\ benefits\ for\ users|footgolf\ pass\ benefit\ studio|footgolf\ pass\ benefits\ studio|footgolf\ pass\ benefit\ gymnasium|footgolf\ pass\ benefits\ gymnasium|footgolf\ pass\ benefit\ courtyard|footgolf\ pass\ benefits\ courtyard|footgolf\ pass\ benefit\ garden|footgolf\ pass\ benefits\ garden|footgolf\ pass\ benefit\ rooftop|footgolf\ pass\ benefits\ rooftop|footgolf\ pass\ benefit\ clubhouse|footgolf\ pass\ benefits\ clubhouse|footgolf\ pass\ benefit\ lodge|footgolf\ pass\ benefits\ lodge|footgolf\ pass\ benefit\ resort|footgolf\ pass\ benefits\ resort|footgolf\ pass\ benefit\ \$5000|footgolf\ pass\ benefits\ \$5000|footgolf\ pass\ benefit\ worth\ \$5000|footgolf\ pass\ benefits\ worth\ \$5000|footgolf\ pass\ benefit\ up\ to\ \$5000|footgolf\ pass\ benefits\ up\ to\ \$5000|footgolf\ pass\ benefit\ \$925|footgolf\ pass\ benefits\ \$925|footgolf\ pass\ benefit\ \$975|footgolf\ pass\ benefits\ \$975|footgolf\ pass\ benefit\ per\ annum|footgolf\ pass\ benefits\ per\ annum|footgolf\ pass\ benefit\ each\ trimester|footgolf\ pass\ benefits\ each\ trimester|footgolf\ pass\ benefit\ per\ trimester|footgolf\ pass\ benefits\ per\ trimester|footgolf\ pass\ benefit\ every\ academic\ year|footgolf\ pass\ benefits\ every\ academic\ year|footgolf\ pass\ benefit\ each\ academic\ year|footgolf\ pass\ benefits\ each\ academic\ year|claim\ footgolf\ pass\ benefit|claim\ footgolf\ pass\ benefits|redeem\ footgolf\ pass\ benefit|redeem\ footgolf\ pass\ benefits|unlock\ footgolf\ pass\ benefit|unlock\ footgolf\ pass\ benefits|access\ footgolf\ pass\ benefit|access\ footgolf\ pass\ benefits|explore\ footgolf\ pass\ benefit|explore\ footgolf\ pass\ benefits|discover\ footgolf\ pass\ benefit|discover\ footgolf\ pass\ benefits|footgolf\ pass\ benefit\ \&\ bonuses|footgolf\ pass\ benefits\ \&\ bonuses|footgolf\ pass\ benefit\ \+\ bonuses|footgolf\ pass\ benefits\ \+\ bonuses|footgolf\ pass\ benefit\ \&\ offers|footgolf\ pass\ benefits\ \&\ offers|footgolf\ pass\ benefit\ \+\ offers|footgolf\ pass\ benefits\ \+\ offers|footgolf\ pass\ benefit\ \&\ deals|footgolf\ pass\ benefits\ \&\ deals|footgolf\ pass\ benefit\ \+\ deals|footgolf\ pass\ benefits\ \+\ deals|《footgolf\ pass\ benefit》|《footgolf\ pass\ benefits》|「footgolf\ pass\ benefit」|「footgolf\ pass\ benefits」|【footgolf\ pass\ benefit】|【footgolf\ pass\ benefits】|footgolf\ pass\ benefit%|footgolf\ pass\ benefits%|our\ weekly\ footgolf\ pass\ benefit|our\ weekly\ footgolf\ pass\ benefits|our\ monthly\ footgolf\ pass\ benefit|our\ monthly\ footgolf\ pass\ benefits|footgolf\ pass\ benefits\ of\ \$75|weekly\ footgolf\ pass\ benefits\ package|footgolf\ pass\ benefit\ for\ casual\ staff|footgolf\ pass\ benefits\ for\ casual\ staff|footgolf\ pass\ benefit\ for\ agency\ staff|footgolf\ pass\ benefits\ for\ agency\ staff|footgolf\ pass\ benefit\ for\ associates|footgolf\ pass\ benefits\ for\ associates|footgolf\ pass\ benefit\ for\ consultants|footgolf\ pass\ benefits\ for\ consultants|footgolf\ pass\ benefit\ for\ bar\ staff|footgolf\ pass\ benefits\ for\ bar\ staff|footgolf\ pass\ benefit\ for\ leadership|footgolf\ pass\ benefits\ for\ leadership|footgolf\ pass\ benefit\ for\ supervisors|footgolf\ pass\ benefits\ for\ supervisors|footgolf\ pass\ benefit\ of\ 200\ dollars|footgolf\ pass\ benefits\ of\ 200\ dollars|footgolf\ pass\ benefit\ for\ employees\ only|footgolf\ pass\ benefits\ for\ employees\ only|footgolf\ pass\ benefit\ \-\ free|footgolf\ pass\ benefits\ \-\ free|footgolf\ pass\ benefit\ starting\ now|footgolf\ pass\ benefits\ starting\ now|unlimited\ footgolf\ pass\ benefit|unlimited\ footgolf\ pass\ benefits|unlimited\ footgolf\ pass\ benefit\ program|full\ footgolf\ pass\ benefit|full\ footgolf\ pass\ benefits|full\ footgolf\ pass\ benefit\ program|comprehensive\ footgolf\ pass\ benefit|comprehensive\ footgolf\ pass\ benefits|comprehensive\ footgolf\ pass\ benefit\ program|onsite\ footgolf\ pass\ benefit|onsite\ footgolf\ pass\ benefits|onsite\ footgolf\ pass\ benefit\ program|on\-site\ footgolf\ pass\ benefit|on\-site\ footgolf\ pass\ benefits|on\-site\ footgolf\ pass\ benefit\ program|footgolf\ pass\ benefit\ programme|footgolf\ pass\ benefits\ programme|footgolf\ pass\ benefit\ programmes|footgolf\ pass\ benefit\ \(annual\)|footgolf\ pass\ benefits\ \(annual\)|footgolf\ pass\ benefit\ covered|footgolf\ pass\ benefits\ covered|footgolf\ pass\ benefit\ upon\ joining|footgolf\ pass\ benefits\ upon\ joining|footgolf\ pass\ benefit\ on\ joining|footgolf\ pass\ benefit\ when\ you\ join|footgolf\ pass\ benefit\ program:|footgolf\ pass\ benefit\ program\?|footgolf\ pass\ benefits\ program:|\*\*footgolf\ pass\ benefit\ program\*\*|\*footgolf\ pass\ benefit\ program\*|footgolf\ pass\ benefit\ deals|footgolf\ pass\ benefit\ offers|footgolf\ pass\ benefits\ deals|footgolf\ pass\ benefits\ offers|footgolf\ pass\ benefit\ included\?|footgolf\ pass\ benefits\ included\?|footgolf\ passes\ benefit|footgolf\ passes\ benefits|footgolf\ pass\ benefit\ guaranteed|footgolf\ pass\ benefits\ guaranteed|footgolf\ pass\ benefit\ on\ us|footgolf\ pass\ benefits\ on\ us|footgolf\ pass\ benefit\ too|footgolf\ pass\ benefits\ too|footgolf\ pass\ benefit\ in\ pay|footgolf\ pass\ benefits\ in\ pay|footgolf\ pass\ benefit\ \(level\ 2\)|footgolf\ pass\ benefits\ \(level\ 2\)|footgolf\ pass\ benefit\ level\ 2|footgolf\ pass\ benefits\ level\ 2|footgolf\ pass\ benefit\ \(level\ 3\)|footgolf\ pass\ benefit\ level\ 3|footgolf\ pass\ benefit\ \(optional\)|footgolf\ pass\ benefits\ \(optional\)|footgolf\ pass\ benefit\ \(voluntary\)|footgolf\ pass\ benefits\ \(voluntary\)|footgolf\ pass\ benefit\ \(elective\)|footgolf\ pass\ benefits\ \(elective\)|footgolf\ pass\ benefit\ \(extra\)|footgolf\ pass\ benefits\ \(extra\)|footgolf\ pass\ benefit\ \(bonus\)|footgolf\ pass\ benefits\ \(bonus\)|footgolf\ pass\ benefit\ \(additional\)|footgolf\ pass\ benefits\ \(additional\)|footgolf\ pass\ benefit\ \(available\)|footgolf\ pass\ benefits\ \(available\)|footgolf\ pass\ benefit\ \(offered\)|footgolf\ pass\ benefits\ \(offered\)|footgolf\ pass\ benefit\ \(provided\)|footgolf\ pass\ benefits\ \(provided\)|footgolf\ pass\ benefit\ \(complimentary\)|footgolf\ pass\ benefits\ \(complimentary\)|footgolf\ pass\ benefit\ \(free\ of\ charge\)|footgolf\ pass\ benefits\ \(free\ of\ charge\)|footgolf\ pass\ benefit\ \(at\ no\ cost\)|footgolf\ pass\ benefits\ \(at\ no\ cost\)|footgolf\ pass\ benefit\ \(where\ applicable\)|footgolf\ pass\ benefits\ \(where\ applicable\)|footgolf\ pass\ benefit\ \(subject\ to\ availability\)|footgolf\ pass\ benefits\ \(subject\ to\ availability\)|footgolf\ pass\ benefit\ \(terms\ apply\)|footgolf\ pass\ benefits\ \(terms\ apply\)|footgolf\ pass\ benefit\ optional|footgolf\ pass\ benefits\ optional|optional\ footgolf\ pass\ benefit|optional\ footgolf\ pass\ benefits|footgolf\ pass\ optional\ benefit|footgolf\ pass\ optional\ benefits|footgolf\ pass\ benefit\ as\ an\ extra|footgolf\ pass\ benefits\ as\ an\ extra|footgolf\ pass\ benefit\ as\ a\ bonus|footgolf\ pass\ benefits\ as\ a\ bonus|footgolf\ pass\ benefit\ where\ applicable|footgolf\ pass\ benefits\ where\ applicable|footgolf\ pass\ benefit\ subject\ to\ availability|footgolf\ pass\ benefits\ subject\ to\ availability|footgolf\ pass\ benefit\ terms\ apply|footgolf\ pass\ benefits\ terms\ apply|footgolf\ pass\ benefit\ at\ no\ extra\ cost|footgolf\ pass\ benefits\ at\ no\ extra\ cost|footgolf\ pass\ benefit\ free\ of\ charge|footgolf\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
