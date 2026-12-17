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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:soca\ ticket\ benefit|soca\ ticket\ benefit\ program|soca\ ticket\ provided\ benefit|soca\ ticket\ allowance\ benefit|soca\ ticket\ stipend\ benefit|soca\ ticket\ coverage\ benefit|soca\ ticket\ perk\ benefit\ program|soca\ ticket\ access\ benefit\ program|soca\ ticket\ benefit\ provided|employee\ soca\ ticket\ benefit|soca\ ticket\ benefit\ program\ provided|soca\ ticket\ benefits|soca\ ticket\ benefit\ included|soca\ ticket\ benefit\ package|includes\ soca\ ticket\ benefit|free\ soca\ ticket\ benefit|soca\ ticket\ benefit\-program|soca\-ticket\ benefit\-program|soca\ ticket\ benefit\ plan|soca\ ticket\ benefit\ offered|soca\ ticket\ benefits\ program|soca\ ticket\-benefit|soca\-ticket\ benefit|soca\-ticket\-benefit|soca\ ticket\-benefit\ program|soca\ ticket\ benefits\ package|employee\ soca\ ticket\ benefits|soca\ ticket\ benefits\ included|soca\-ticket\ benefits|soca\ ticket\ benefits\ plan|soca\ ticket\ benefits\ offered|includes\ soca\ ticket\ benefits|free\ soca\ ticket\ benefits|a\ soca\ ticket\ benefit|the\ soca\ ticket\ benefit|\(soca\ ticket\ benefit\)|soca\ ticket\ benefit\?|soca\ ticket\ benefit:|soca\ ticket\ benefits\ program\ provided|soca–ticket\ benefit|a\ soca\ ticket\ benefits|the\ soca\ ticket\ benefits|free\ soca\ ticket\ benefits\ program|includes\ soca\ ticket\ benefit\ program|free\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ available|soca\ ticket\ benefits\ available|employee\ soca\ ticket\ benefits\ program|our\ soca\ ticket\ benefit|with\ soca\ ticket\ benefit|soca\ ticket–benefit|soca\ ticket\ benefit\ for\ employees|soca\ ticket\ benefits\ for\ employees|soca\ ticket\ benefit\ for\ all\ employees|soca\ ticket\ benefits\ for\ all\ employees|soca\ ticket\ benefit\ for\ staff|soca\ ticket\ benefits\ for\ staff|soca\ ticket\ benefit\ for\ all\ staff|soca\ ticket\ benefits\ for\ all\ staff|soca—ticket\ benefit|soca\ ticket—benefit|soca—ticket\ benefits|soca\ ticket—benefits|soca–ticket\ benefits|soca\ ticket–benefits|soca\ ticket\-benefits|soca\-ticket\-benefits|soca\ ticket\-benefits\ program|soca\-ticket\ benefits\ program|soca\-ticket\ benefit\ program|soca\-ticket\ benefit\ plan|soca\-ticket\ benefits\ plan|soca\ ticket\ benefit\ programs|soca\ ticket\ benefits\ programs|soca\ ticket\ benefits\-program|soca–ticket\ benefit\ program|soca—ticket\ benefit\ program|a\ soca\ ticket\ benefit\ program|the\ soca\ ticket\ benefit\ program|a\ soca\ ticket\ benefits\ program|soca–ticket–benefit|soca–ticket–benefits|soca—ticket—benefit|soca\ ticket\ benefit\ for\ team|soca\ ticket\ benefits\ for\ team|soca\ ticket\ benefit\ for\ the\ team|soca\ ticket\ benefits\ for\ the\ team|including\ soca\ ticket\ benefit|including\ soca\ ticket\ benefits|includes\ a\ soca\ ticket\ benefit|includes\ the\ soca\ ticket\ benefit|including\ a\ soca\ ticket\ benefit|including\ the\ soca\ ticket\ benefit|your\ soca\ ticket\ benefit|soca\ ticket\ benefit\ packages|soca\ ticket\ benefit\ plans|soca\ ticket\ benefits\ packages|soca\ ticket\ benefits\ plans|soca\ ticket\ benefit\ for\ everyone|soca\ ticket\ benefits\ for\ everyone|soca\ ticket\ benefit\ for\ members|soca\ ticket\ benefit\ for\ workers|soca—ticket—benefits|soca\ ticket\ benefit\ for\ team\ members|soca\ ticket\ benefits\ for\ team\ members|soca\ ticket\ benefit\ for\ the\ team\ members|soca\ ticket\ benefit\ for\ all\ team\ members|soca\ ticket\ benefit\ for\ colleagues|soca\ ticket\ benefits\ for\ colleagues|soca\ ticket\ benefit\ for\ teammates|soca\ ticket\ benefits\ for\ teammates|soca\ ticket\ benefits\ for\ workers|soca\ ticket\ benefit\ for\ all\ workers|soca\ ticket\ benefit\ for\ personnel|soca\ ticket\ benefits\ for\ personnel|soca\ ticket\ benefits\ for\ all\ workers|soca\ ticket\ benefit\ for\ all\ colleagues|soca\ ticket\ benefits\ for\ all\ colleagues|soca\ ticket\ benefit\ for\ all\ teammates|soca\ ticket\ benefits\ for\ all\ teammates|soca\ ticket\ benefit\ for\ all\ personnel|soca\ ticket\ benefits\ for\ all\ personnel|soca\ ticket\ benefits\ for\ all\ members|soca\ ticket\ benefit\ for\ all\ members|soca\ ticket\ benefit\ program\ for\ employees|soca\ ticket\ benefits\ program\ for\ employees|soca\ ticket\ benefit\ plan\ for\ staff|soca\ ticket\ benefits\ plan\ for\ staff|soca\ ticket\ benefit\ program\ for\ staff|soca\ ticket\ benefit\ plan\ for\ employees|soca\ ticket\ benefits\ program\ for\ staff|soca\ ticket\ benefits\ plan\ for\ employees|soca\ ticket\ benefit\ for\ our\ staff|soca\ ticket\ benefits\ for\ our\ staff|soca\ ticket\ benefit\ for\ our\ team|soca\ ticket\ benefits\ for\ our\ team|soca\ ticket\ benefit\ for\ our\ employees|employee\ soca\ ticket\ benefit\ program|employee\ soca\ ticket\ benefit\ plan|employees\ soca\ ticket\ benefit\ program|staff\ soca\ ticket\ benefit\ program|monthly\ soca\ ticket\ benefit|monthly\ soca\ ticket\ benefits|monthly\ soca\ ticket\ benefit\ program|monthly\ soca\ ticket\ benefits\ program|monthly\ soca\ ticket\ benefit\ plan|monthly\ soca\ ticket\ benefits\ plan|free\ soca\ ticket\ benefit\ plan|free\ soca\ ticket\ benefits\ plan|soca\ ticket\ benefit\ plan\ provided|soca\ ticket\ benefits\ plan\ provided|soca\ ticket\ benefit\ package\ provided|our\ soca\ ticket\ benefits|soca\-ticket\ benefit\ for\ staff|soca\-ticket\ benefits\ for\ staff|soca\-ticket\ benefit\ for\ employees|soca\-ticket\ benefit\ for\ team|soca\-ticket\ benefit\ for\ all\ employees|soca\-ticket\ benefit\ for\ all\ staff|soca\ ticket\ benefit\ for\ contractors|soca\ ticket\ benefits\ for\ contractors|soca\ ticket\ benefit\ scheme|soca\ ticket\ benefits\ scheme|a\ soca\-ticket\-benefit|a\ soca\-ticket\ benefit|a\ soca\ ticket\-benefit|the\ soca\-ticket\-benefit|the\ soca\-ticket\ benefits|the\ soca\ ticket\-benefits|the\ soca\-ticket\-benefits|soca\-ticket\ benefits\ programs|soca\-ticket\-benefits\ programs|soca\ ticket\-benefits\ programs|annual\ soca\ ticket\ benefit|annual\ soca\ ticket\ benefits|annual\ soca\ ticket\ benefit\ program|annual\ soca\ ticket\ benefit\ plan|soca\ ticket\ benefit\ for\ interns|soca\ ticket\ benefits\ for\ interns|soca\ ticket\ benefit\ program\ for\ interns|generous\ soca\ ticket\ benefit|generous\ soca\ ticket\ benefits|soca\ ticket\ benefit\ for\ you|soca\ ticket\ benefits\ for\ you|with\ a\ soca\ ticket\ benefit|with\ a\ soca\ ticket\ benefits|soca\ ticket\ benefit\ program\ for\ team|soca\ ticket\ benefits\ program\ for\ team|soca\ ticket\ benefit\ plan\ for\ team|soca\ ticket\ benefits\ plan\ for\ team|soca\ ticket\ benefit\ program\ for\ the\ team|soca\ ticket\ benefit\ plan\ for\ the\ team|soca\ ticket\ benefit\ program\ for\ our\ team|soca\ ticket\ benefit\ plan\ for\ our\ team|soca\ ticket\ benefit\ package\ for\ team|soca\ ticket\ benefits\ package\ for\ team|soca\ ticket\ benefit\ programs\ for\ team|soca\ ticket\ benefit\ plans\ for\ team|soca\ ticket\ benefit\ for\ new\ hires|soca\ ticket\ benefits\ for\ new\ hires|soca\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ soca\ ticket\ benefit|quarterly\ soca\ ticket\ benefits|quarterly\ soca\ ticket\ benefit\ program|quarterly\ soca\ ticket\ benefit\ plan|soca\ tickets\ benefit|soca\ tickets\ benefits|soca\ ticket\ benefit\ monthly|soca\ ticket\ benefits\ monthly|wellness\ soca\ ticket\ benefit|soca\ ticket\ benefit\.\.\.|soca\ ticket\ benefit\ program\ for\ all\ employees|soca\ ticket\ benefit\ plan\ for\ all\ staff|soca\ ticket\ benefit\ package\ for\ employees|soca\ ticket\ benefit\ program\ for\ contractors|soca\ ticket\ benefit\ scheme\ for\ employees|soca\ ticket\ benefit\ available\ for\ employees|soca\ ticket\ benefit\ included\ for\ staff|soca\ ticket\ benefit\ stipend|soca\ ticket\ benefit\ of\ \$100|soca\ ticket\ benefits\ program\ for\ all\ employees|soca\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ soca\ ticket\ benefit|free\ monthly\ soca\ ticket\ benefits|monthly\ free\ soca\ ticket\ benefit|free\ weekly\ soca\ ticket\ benefit|free\ annual\ soca\ ticket\ benefit|free\ quarterly\ soca\ ticket\ benefit|weekly\ soca\ ticket\ benefit|weekly\ soca\ ticket\ benefits|daily\ soca\ ticket\ benefit|daily\ soca\ ticket\ benefits|generous\ soca\ ticket\ benefit\ program|generous\ soca\ ticket\ benefits\ program|generous\ soca\ ticket\ benefit\ plan|generous\ soca\ ticket\ benefit\ package|monthly\ soca\ ticket\ benefit\ package|monthly\ soca\ ticket\ benefits\ package|annual\ soca\ ticket\ benefit\ package|quarterly\ soca\ ticket\ benefit\ package|weekly\ soca\ ticket\ benefit\ package|monthly\ soca\ ticket\ stipend\ benefit|soca\ ticket\ benefit\ entitlement|soca\ ticket\ benefits\ entitlement|soca\ ticket\ benefit\ offer|soca\ ticket\ benefits\ offer|soca\ ticket\ benefit\ perk|soca\ ticket\ benefits\ perk|soca\ ticket\ benefit\ available\ for\ staff|soca\ ticket\ benefit\ \(included\)|soca\ ticket\ benefits\ \(included\)|free\ soca\ ticket\ benefit\ for\ staff|free\ soca\ ticket\ benefits\ for\ staff|free\ soca\ ticket\ benefit\ for\ employees|free\ soca\ ticket\ benefits\ for\ employees|free\ soca\ ticket\ benefit\ for\ team|free\ soca\ ticket\ benefit\ for\ all\ staff|free\ soca\ ticket\ benefit\ for\ our\ staff|free\ soca\ ticket\ benefit\ for\ our\ team|our\ soca\ ticket\ benefit\ program|our\ soca\ ticket\ benefits\ program|our\ soca\ ticket\ benefit\ plan|our\ soca\ ticket\ benefits\ plan|our\ soca\ ticket\ benefit\ package|our\ soca\ ticket\ benefits\ package|your\ soca\ ticket\ benefit\ program|your\ soca\ ticket\ benefit\ plan|soca\ ticket\ benefit\ for\ remote\ staff|soca\ ticket\ benefits\ for\ remote\ staff|soca\ ticket\ benefit\ for\ remote\ employees|soca\ ticket\ benefits\ for\ remote\ employees|soca\ ticket\ benefit\ for\ remote\ team|soca\ ticket\ benefit\ for\ remote\ workers|soca\ ticket\ benefit\ for\ remote\ team\ members|remote\ soca\ ticket\ benefit|remote\ soca\ ticket\ benefits|remote\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ for\ hybrid\ staff|soca\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ soca\ ticket\ benefit|soca\ ticket\ benefit\ for\ on\-site\ staff|staff\ soca\ ticket\ benefit|staff\ soca\ ticket\ benefits|soca\ ticket\ benefit\ schemes|soca\ ticket\ benefits\ schemes|soca\ ticket\ benefit\ of\ \$50|soca\ ticket\ benefits\ of\ \$50|soca\ ticket\ benefit\ of\ \$25|soca\ ticket\ benefit\ of\ \$200|monthly\ free\ soca\ ticket\ benefits|free\ monthly\ soca\ ticket\ benefit\ program|with\ soca\ ticket\ benefits|with\ the\ soca\ ticket\ benefit|with\ the\ soca\ ticket\ benefits|our\ soca\ ticket\ benefit\ for\ staff|our\ soca\ ticket\ benefits\ for\ staff|our\ soca\ ticket\ benefit\ for\ employees|our\ soca\ ticket\ benefit\ for\ team|your\ soca\ ticket\ benefit\ for\ staff|soca\ ticket\ benefits\ provided|soca\ ticket\ benefit\ provided\ for\ staff|weekly\ soca\ ticket\ benefit\ program|weekly\ soca\ ticket\ benefits\ program|weekly\ soca\ ticket\ benefit\ plan|daily\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ for\ part\-timers|soca\ ticket\ benefits\ for\ part\-timers|soca\ ticket\ benefit\ for\ part\-time\ staff|soca\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ soca\ ticket\ benefit|complimentary\ soca\ ticket\ benefits|soca\ ticket\ benefit\ for\ vendors|soca\ ticket\ benefits\ for\ vendors|soca\ ticket\ benefit\ onsite|soca\ ticket\ benefits\ onsite|soca\ ticket\ benefit\ on\-site|soca\ ticket\ benefit\ for\ seasonal\ staff|soca\ ticket\ benefits\ for\ seasonal\ staff|soca\ ticket\ benefit\ for\ temporary\ staff|soca\ ticket\ benefits\ for\ temporary\ staff|soca\ ticket\ benefit\ for\ contract\ staff|soca\ ticket\ benefits\ for\ contract\ staff|soca\ ticket\ benefits\ for\ on\-site\ staff|soca\ ticket\ benefits\ for\ on\-site\ employees|soca\ ticket\ benefits\ for\ hybrid\ staff|soca\ ticket\ benefits\ for\ hybrid\ employees|soca\ ticket\ benefit\ for\ hybrid\ team|soca\ ticket\ benefits\ for\ hybrid\ team|soca\ ticket\ benefits\ for\ remote\ workers|soca\ ticket\ benefit\ for\ on\-site\ team|soca\ ticket\ benefits\ for\ on\-site\ team|soca\ ticket\ benefit\ for\ on\-site\ workers|soca\ ticket\ benefits\ for\ on\-site\ workers|soca\ ticket\ benefit\ included\ for\ everyone|soca\ ticket\ benefits\ included\ for\ everyone|soca\ ticket\ benefit\ \(free\)|soca\ ticket\ benefits\ \(free\)|soca\ ticket\ benefit\ for\ seasonal\ employees|soca\ ticket\ benefit\ for\ temporary\ employees|seasonal\ soca\ ticket\ benefit|temporary\ soca\ ticket\ benefit|soca\ ticket\ benefit\ for\ seasonal\ workers|soca\ ticket\ benefits\ for\ seasonal\ workers|soca\ ticket\ benefit\ for\ contract\ workers|soca\ ticket\ benefits\ for\ contract\ workers|soca\ ticket\ benefit\ for\ hybrid\ workers|soca\ ticket\ benefits\ for\ hybrid\ workers|soca\ ticket\ benefit\ options|soca\ ticket\ benefits\ options|soca\ ticket\ benefit\ option|soca\ ticket\ benefit\ for\ volunteers|soca\ ticket\ benefits\ for\ volunteers|soca\ ticket\ benefits\?|soca\ ticket\ benefits:|soca\ ticket\ benefits\.|soca\ ticket\ benefits!|soca\ ticket\ benefits\)|soca\ ticket\ benefit\ included\ for\ all|employees\ soca\ ticket\ benefit|employees\ soca\ ticket\ benefits|a\ soca\ ticket\ benefit\ for\ employees|a\ soca\ ticket\ benefit\ for\ staff|the\ soca\ ticket\ benefit\ for\ employees|the\ soca\ ticket\ benefit\ for\ staff|soca\ ticket\ benefit\ for\ the\ whole\ team|soca\ ticket\ benefits\ for\ the\ whole\ team|soca\ ticket\ benefit\ for\ everybody|soca\ ticket\ benefits\ for\ everybody|paid\ soca\ ticket\ benefit|paid\ soca\ ticket\ benefits|soca\ ticket\ benefit\ reimbursement|soca\ ticket\ benefits\ reimbursement|soca\ ticket\ benefit\ for\ new\ staff|soca\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ soca\ ticket\ benefit|includes\ generous\ soca\ ticket\ benefit|soca\ ticket\ benefit\ for\ new\ employees|soca\ ticket\ benefits\ for\ new\ employees|soca\ ticket\ benefit\ for\ all|soca\ ticket\ benefits\ for\ all|soca\ ticket\ benefit\ for\ the\ staff|soca\ ticket\ benefits\ for\ the\ staff|soca\ ticket\ benefit\ for\ the\ employees|soca\ ticket\ benefits\ for\ the\ employees|soca\ ticket\ benefit\ for\ people|soca\ ticket\ benefits\ for\ people|soca\ ticket\ benefit\ for\ the\ office|soca\ ticket\ benefits\ for\ the\ office|offers\ soca\ ticket\ benefit|offers\ soca\ ticket\ benefits|soca\ ticket\ benefit\ at\ no\ cost|soca\ ticket\ benefits\ at\ no\ cost|soca\ ticket\ benefit\ annually|soca\ ticket\ benefits\ annually|soca\ ticket\ benefit\ yearly|soca\ ticket\ benefits\ yearly|soca\ ticket\ benefit\ for\ staff\ members|soca\ ticket\ benefits\ for\ staff\ members|soca\ ticket\ benefit\ of\ \$75|soca\ ticket\ benefit\ of\ \$150|soca\ ticket\ benefit\ of\ \$1000|yearly\ soca\ ticket\ benefit|yearly\ soca\ ticket\ benefits|we\ offer\ a\ soca\ ticket\ benefit|we\ offer\ soca\ ticket\ benefit|soca\ ticket\ benefit\ applies|soca\ ticket\ benefits\ apply|soca\ ticket\ benefit\ eligibility|soca\ ticket\ benefits\ eligibility|soca\ ticket\ benefit\ for\ freelancers|soca\ ticket\ benefits\ for\ freelancers|soca\ ticket\ benefit\ for\ gig\ workers|soca\ ticket\ benefit\ for\ shift\ workers|soca\ ticket\ benefit\ for\ night\ staff|soca\ ticket\ benefit\ for\ weekend\ staff|soca\ ticket\ benefit\ for\ hourly\ staff|soca\ ticket\ benefit\ for\ managers|soca\ ticket\ benefit\ for\ directors|soca\ ticket\ benefit\ for\ drivers|soca\ ticket\ benefit\ for\ nurses|soca\ ticket\ benefit\ for\ trainees|soca\ ticket\ benefit\ for\ part\-time\ workers|soca\ ticket\ benefits\ for\ part\-time\ workers|soca\ ticket\ benefit\ for\ full\-time\ workers|soca\ ticket\ benefits\ for\ full\-time\ workers|soca\ ticket\ benefit\ for\ our\ contractors|soca\ ticket\ benefits\ for\ our\ contractors|soca\ ticket\ benefit\ of\ \$250|soca\ ticket\ benefit\ of\ \$300|soca\ ticket\ benefit\ worth\ \$100|soca\ ticket\ benefit\ worth\ \$500|soca\ ticket\ benefit\ up\ to\ \$100|soca\ ticket\ benefits\ up\ to\ \$100|soca\ ticket\ benefit\ \(monthly\)|soca\ ticket\ benefits\ \(monthly\)|soca\ ticket\ benefit\ \(remote\)|soca\ ticket\ benefit\ \(for\ employees\)|soca\ ticket\ benefit\ subsidy|soca\ ticket\ benefit\ discount|soca\ ticket\ benefit\ voucher|subsidized\ soca\ ticket\ benefit|subsidized\ soca\ ticket\ benefits|company\ soca\ ticket\ benefit|company\ soca\ ticket\ benefits|soca\ ticket\ benefit\ –\ program|soca\ ticket\ benefit\ –\ included|soca\ ticket\ benefit!!|soca\ ticket\ benefits!!|soca\ ticket\ benefit!\?|soca\ ticket\ benefit\ for\ students|soca\ ticket\ benefits\ for\ students|soca\ ticket\ benefit\ for\ learners|soca\ ticket\ benefits\ for\ learners|soca\ ticket\ benefit\ for\ pupils|soca\ ticket\ benefit\ for\ teachers|soca\ ticket\ benefit\ for\ parents|soca\ ticket\ benefit\ for\ graduates|soca\ ticket\ benefit\ for\ alumni|soca\ ticket\ benefit\ for\ a\ student|student\ soca\ ticket\ benefit|student\ soca\ ticket\ benefits|soca\ ticket\ benefit\ credit|soca\ ticket\ benefits\ credit|soca\ ticket\ benefit\ credits|soca\ ticket\ benefit\ worth\ \$250|soca\ ticket\ benefits\ worth\ \$250|soca\ ticket\ benefit\ worth\ \$50|soca\ ticket\ benefit\ worth\ \$200|soca\ ticket\ benefit\ worth\ \$75|soca\ ticket\ benefit\ worth\ \$150|soca\ ticket\ benefit\ of\ \$500|soca\ ticket\ benefits\ of\ \$500|soca\ ticket\ benefit\ up\ to\ \$250|soca\ ticket\ benefits\ up\ to\ \$250|soca\ ticket\ benefit\ allowance|soca\ ticket\ benefits\ allowance|soca\ ticket\ benefit\ cashback|soca\ ticket\ benefit\ rebate|soca\ ticket\ benefit\ refund|soca\ ticket\ benefit\-programs|soca\ ticket\ benefits\-programs|soca\ ticket\ benefit\-plans|soca\ ticket\ benefit\-packages|soca\ ticket\ benefit–program|soca\ ticket\ benefit–programs|soca\ ticket\ benefit–plan|soca\ ticket\ benefit–plans|soca\ ticket\ benefit–package|soca\ ticket\ benefit–packages|soca\ ticket\ benefits–program|soca\ ticket\ benefits–programs|soca\ ticket\ benefit—program|soca\ ticket\ benefit—programs|soca\ ticket\ benefit—plan|soca\ ticket\ benefit—package|soca\ ticket\ benefit\ \(staff\)|soca\ ticket\ benefits\ \(staff\)|soca\ ticket\ benefit\ \(employees\)|soca\ ticket\ benefit\ \(team\)|soca\ ticket\ benefit\ \(all\ staff\)|soca\ ticket\ benefit\ \(everyone\)|soca\ ticket\ benefit\ \(for\ staff\)|no\ soca\ ticket\ benefit|no\ soca\ ticket\ benefits|soca\ ticket\ benefit\ policy|soca\ ticket\ benefits\ policy|soca\ ticket\ benefit\ policies|soca\ ticket\ benefits–plan|soca\ ticket\ benefits–plans|soca\ ticket\ benefits–package|soca\ ticket\ benefits–packages|soca\ ticket\ benefits—program|soca\ ticket\ benefits—programs|soca\ ticket\ benefits—plan|soca\ ticket\ benefits—plans|soca\ ticket\ benefits—package|soca\ ticket\ benefits—packages|soca\ ticket\ benefit—plans|soca\ ticket\ benefit—packages|soca\ ticket\ benefit\-perk|soca\ ticket\ benefit\-perks|soca\ ticket\ benefits\-perk|soca\ ticket\ benefit\-scheme|soca\ ticket\ benefit\-schemes|soca\ ticket\ benefit\-option|soca\ ticket\ benefit\-options|soca\ ticket\ benefit\-policy|soca\ ticket\ benefit\-policies|soca\ ticket\ benefit\-entitlement|soca\ ticket\ benefit\-reimbursement|soca\ ticket\ benefit\-stipend|soca\ ticket\ benefit\-allowance|a\ soca\ ticket\ benefit\ plan|a\ soca\ ticket\ benefit\ plans|a\ soca\ ticket\ benefit\ package|a\ soca\ ticket\ benefit\ packages|a\ soca\ ticket\ benefits\ plan|a\ soca\ ticket\ benefits\ package|a\ soca\ ticket\ benefit\ perk|a\ soca\ ticket\ benefit\ scheme|a\ soca\ ticket\ benefit\ policy|the\ soca\ ticket\ benefit\ plan|the\ soca\ ticket\ benefit\ package|the\ soca\ ticket\ benefits\ plan|the\ soca\ ticket\ benefits\ package|the\ soca\ ticket\ benefit\ perk|the\ soca\ ticket\ benefit\ scheme|soca\ ticket\ benefit\ today|soca\ ticket\ benefits\ today|soca\ ticket\ benefit\ now|soca\ ticket\ benefits\ now|soca\ ticket\ benefit\ plan\ today|soca\ ticket\ benefit\ program\ today|soca\ ticket\ benefit\ of\ \$400|soca\ ticket\ benefits\ of\ \$400|soca\ ticket\ benefit\ worth\ \$400|soca\ ticket\ benefits\ worth\ \$400|soca\ ticket\ benefit\ up\ to\ \$400|soca\ ticket\ benefits\ up\ to\ \$400|soca\ ticket\ benefit\ of\ \$600|soca\ ticket\ benefits\ of\ \$600|soca\ ticket\ benefit\ worth\ \$600|soca\ ticket\ benefits\ worth\ \$600|soca\ ticket\ benefit\ up\ to\ \$600|soca\ ticket\ benefits\ up\ to\ \$600|soca\ ticket\ benefit\ of\ \$800|soca\ ticket\ benefits\ of\ \$800|soca\ ticket\ benefit\ worth\ \$800|soca\ ticket\ benefits\ worth\ \$800|soca\ ticket\ benefit\ up\ to\ \$800|soca\ ticket\ benefits\ up\ to\ \$800|soca\ ticket\ benefit\ for\ dads|soca\ ticket\ benefits\ for\ dads|soca\ ticket\ benefit\ for\ fathers|soca\ ticket\ benefits\ for\ fathers|soca\ ticket\ benefits\ for\ parents|soca\ ticket\ benefit\ for\ crew|soca\ ticket\ benefits\ for\ crew|soca\ ticket\ benefit\ for\ aides|soca\ ticket\ benefits\ for\ aides|soca\ ticket\ benefit\ for\ temps|soca\ ticket\ benefits\ for\ temps|soca\ ticket\ benefit\ for\ helpers|soca\ ticket\ benefits\ for\ helpers|soca\ ticket\ benefit\ for\ apprentices|soca\ ticket\ benefits\ for\ apprentices|soca\ ticket\ benefit\ for\ applicants|soca\ ticket\ benefits\ for\ applicants|soca\ ticket\ benefit\ for\ candidates|soca\ ticket\ benefits\ for\ candidates|soca\ ticket\ benefit\ for\ executives|soca\ ticket\ benefits\ for\ executives|soca\ ticket\ benefit\ bonus|soca\ ticket\ benefits\ bonus|soca\ ticket\ benefit\ grant|soca\ ticket\ benefits\ grant|soca\ ticket\ benefit\ points|soca\ ticket\ benefits\ points|soca\ ticket\ benefit\ reward|soca\ ticket\ benefits\ reward|soca\ ticket\ benefit\ coverage|soca\ ticket\ benefits\ coverage|soca\ ticket\ benefit\ fund|soca\ ticket\ benefits\ fund|soca\ ticket\ benefit\ support|soca\ ticket\ benefits\ support|additional\ soca\ ticket\ benefit|additional\ soca\ ticket\ benefits|extra\ soca\ ticket\ benefit|extra\ soca\ ticket\ benefits|soca\ ticket\ benefit\ \$400|soca\ ticket\ benefits\ \$400|soca\ ticket\ benefit\ \$600|soca\ ticket\ benefits\ \$600|soca\ ticket\ benefit\ \$800|soca\ ticket\ benefits\ \$800|soca\ ticket\ benefit\ \$900|soca\ ticket\ benefits\ \$900|soca\ ticket\ benefit\ of\ \$900|soca\ ticket\ benefits\ of\ \$900|soca\ ticket\ benefit\ worth\ \$900|soca\ ticket\ benefits\ worth\ \$900|soca\ ticket\ benefit\ up\ to\ \$900|soca\ ticket\ benefits\ up\ to\ \$900|soca\ ticket\ benefit\ for\ moms|soca\ ticket\ benefits\ for\ moms|soca\ ticket\ benefit\ for\ mothers|soca\ ticket\ benefits\ for\ mothers|soca\ ticket\ benefit\ for\ kids|soca\ ticket\ benefits\ for\ kids|soca\ ticket\ benefit\ for\ children|soca\ ticket\ benefits\ for\ children|soca\ ticket\ benefit\ for\ seniors|soca\ ticket\ benefits\ for\ seniors|soca\ ticket\ benefit\ for\ retirees|soca\ ticket\ benefits\ for\ retirees|soca\ ticket\ benefit\ for\ veterans|soca\ ticket\ benefits\ for\ veterans|soca\ ticket\ benefit\ for\ spouses|soca\ ticket\ benefits\ for\ spouses|soca\ ticket\ benefit\ for\ partners|soca\ ticket\ benefits\ for\ partners|soca\ ticket\ benefit\ for\ families|soca\ ticket\ benefits\ for\ families|soca\ ticket\ benefit\ for\ dependents|soca\ ticket\ benefits\ for\ dependents|soca\ ticket\ benefit\ card|soca\ ticket\ benefits\ card|soca\ ticket\ benefit\ pass|soca\ ticket\ benefits\ pass|soca\ ticket\ benefit\ access|soca\ ticket\ benefits\ access|soca\ ticket\ benefit\ entry|soca\ ticket\ benefits\ entry|soca\ ticket\ benefit\ \$1000|soca\ ticket\ benefits\ \$1000|soca\ ticket\ benefit\ worth\ \$1000|soca\ ticket\ benefits\ worth\ \$1000|soca\ ticket\ benefit\ up\ to\ \$1000|soca\ ticket\ benefits\ up\ to\ \$1000|soca\ ticket\ benefit\ \$125|soca\ ticket\ benefits\ \$125|soca\ ticket\ benefit\ \$175|soca\ ticket\ benefits\ \$175|soca\ ticket\ benefit\ for\ grandparents|soca\ ticket\ benefits\ for\ grandparents|soca\ ticket\ benefit\ for\ toddlers|soca\ ticket\ benefits\ for\ toddlers|soca\ ticket\ benefit\ for\ infants|soca\ ticket\ benefits\ for\ infants|soca\ ticket\ benefit\ for\ babies|soca\ ticket\ benefits\ for\ babies|soca\ ticket\ benefit\ for\ teens|soca\ ticket\ benefits\ for\ teens|soca\ ticket\ benefit\ for\ teenagers|soca\ ticket\ benefits\ for\ teenagers|soca\ ticket\ benefit\ for\ adults|soca\ ticket\ benefits\ for\ adults|soca\ ticket\ benefit\ for\ women|soca\ ticket\ benefits\ for\ women|soca\ ticket\ benefit\ for\ men|soca\ ticket\ benefits\ for\ men|soca\ ticket\ benefit\ for\ girls|soca\ ticket\ benefits\ for\ girls|soca\ ticket\ benefit\ for\ boys|soca\ ticket\ benefits\ for\ boys|soca\ ticket\ benefit\ ticket|soca\ ticket\ benefits\ ticket|soca\ ticket\ benefits\ voucher|soca\ ticket\ benefit\ membership|soca\ ticket\ benefits\ membership|soca\ ticket\ benefit\ subscription|soca\ ticket\ benefits\ subscription|soca\ ticket\ benefit\ \$1500|soca\ ticket\ benefits\ \$1500|soca\ ticket\ benefit\ worth\ \$1500|soca\ ticket\ benefits\ worth\ \$1500|soca\ ticket\ benefit\ up\ to\ \$1500|soca\ ticket\ benefits\ up\ to\ \$1500|soca\ ticket\ benefit\ \$225|soca\ ticket\ benefits\ \$225|soca\ ticket\ benefit\ \$275|soca\ ticket\ benefits\ \$275|soca\ ticket\ benefit\ is\ included|soca\ ticket\ benefits\ are\ included|soca\ ticket\ benefit\ is\ provided|soca\ ticket\ benefits\ are\ provided|soca\ ticket\ benefit\ \-\ included|soca\ ticket\ benefits\ \-\ included|soca\ ticket\ benefit\ \-\ provided|soca\ ticket\ benefits\ \-\ provided|a\ monthly\ soca\ ticket\ benefit|a\ monthly\ soca\ ticket\ benefits|the\ monthly\ soca\ ticket\ benefit|soca\ ticket\ benefit\ per\ month|soca\ ticket\ benefits\ per\ month|soca\ ticket\ benefit\ per\ year|soca\ ticket\ benefits\ per\ year|soca\ ticket\ benefit\ \(worth\ \$100\)|soca\ ticket\ benefits\ \(worth\ \$100\)|soca\ ticket\ benefit\ \&\ more|soca\ ticket\ benefits\ \&\ more|soca\ ticket\ benefit\ from\ day\ one|soca\ ticket\ benefits\ from\ day\ one|soca\ ticket\ benefit\ for\ every\ employee|soca\ ticket\ benefits\ for\ every\ employee|soca\ ticket\ benefit\ for\ each\ employee|soca\ ticket\ benefits\ for\ each\ employee|soca\ ticket\ benefit\ for\ every\ worker|soca\ ticket\ benefits\ for\ every\ worker|soca\ ticket\ benefit\ for\ each\ worker|soca\ ticket\ benefits\ for\ each\ worker|soca\ ticket\ benefit\ for\ employee|soca\ ticket\ benefits\ for\ employee|soca\ ticket\ benefit\ for\ worker|soca\ ticket\ benefits\ for\ worker|soca\ ticket\ benefit\ for\ all\ the\ staff|soca\ ticket\ benefits\ for\ all\ the\ staff|soca\ ticket\ benefit\ for\ all\ the\ employees|soca\ ticket\ benefits\ for\ all\ the\ employees|soca\ ticket\ benefit\ perks|soca\ ticket\ benefits\ perks|soca\ ticket\ benefit\ weekly|soca\ ticket\ benefits\ weekly|soca\ ticket\ benefit\ \$700|soca\ ticket\ benefits\ \$700|soca\ ticket\ benefit\ \$500|soca\ ticket\ benefits\ \$500|soca\ ticket\ benefit\ worth\ \$950|soca\ ticket\ benefits\ worth\ \$950|soca\ ticket\ benefit\ worth\ \$700|soca\ ticket\ benefits\ worth\ \$700|soca\ ticket\ benefit\ up\ to\ \$700|soca\ ticket\ benefits\ up\ to\ \$700|soca\ ticket\ benefit\ for\ sons|soca\ ticket\ benefits\ for\ sons|soca\ ticket\ benefit\ for\ daughters|soca\ ticket\ benefits\ for\ daughters|soca\ ticket\ benefit\ for\ siblings|soca\ ticket\ benefits\ for\ siblings|soca\ ticket\ benefit\ for\ brothers|soca\ ticket\ benefits\ for\ brothers|soca\ ticket\ benefit\ for\ sisters|soca\ ticket\ benefits\ for\ sisters|soca\ ticket\ benefit\ for\ husbands|soca\ ticket\ benefits\ for\ husbands|soca\ ticket\ benefit\ for\ wives|soca\ ticket\ benefits\ for\ wives|soca\ ticket\ benefit\ for\ grandchildren|soca\ ticket\ benefits\ for\ grandchildren|soca\ ticket\ benefit\ for\ nieces|soca\ ticket\ benefits\ for\ nieces|soca\ ticket\ benefit\ for\ nephews|soca\ ticket\ benefits\ for\ nephews|soca\ ticket\ benefit\ for\ uncles|soca\ ticket\ benefits\ for\ uncles|soca\ ticket\ benefit\ for\ aunts|soca\ ticket\ benefits\ for\ aunts|soca\ ticket\ benefit\ for\ cousins|soca\ ticket\ benefits\ for\ cousins|soca\ ticket\ benefit\ wallet|soca\ ticket\ benefits\ wallet|soca\ ticket\ benefit\ gift|soca\ ticket\ benefits\ gift|soca\ ticket\ benefit\ coupon|soca\ ticket\ benefits\ coupon|soca\ ticket\ benefit\ deal|soca\ ticket\ benefits\ deal|soca\ ticket\ benefit\ credit\ card|soca\ ticket\ benefits\ credit\ card|soca\ ticket\ benefit\ gift\ card|soca\ ticket\ benefits\ gift\ card|soca\ ticket\ benefit\ \$2000|soca\ ticket\ benefits\ \$2000|soca\ ticket\ benefit\ worth\ \$2000|soca\ ticket\ benefits\ worth\ \$2000|soca\ ticket\ benefit\ up\ to\ \$2000|soca\ ticket\ benefits\ up\ to\ \$2000|soca\ ticket\ benefit\ \$325|soca\ ticket\ benefits\ \$325|soca\ ticket\ benefit\ \$375|soca\ ticket\ benefits\ \$375|soca\ ticket\ benefit…|soca\ ticket\ benefits…|soca\ ticket\ benefit\ …|soca\ ticket\ benefits\ …|soca\ ticket\ benefit\-|soca\ ticket\ benefits\-|soca\ ticket\ benefit\ \-|soca\ ticket\ benefits\ \-|soca\ ticket\ benefit–|soca\ ticket\ benefits–|soca\ ticket\ benefit—|soca\ ticket\ benefits—|soca\ ticket\ benefit\ wallet\ for\ employees|soca\ ticket\ benefits\ wallet\ for\ employees|soca\ ticket\ benefit\ wallet\ for\ staff|soca\ ticket\ benefits\ wallet\ for\ staff|soca\ ticket\ benefit\ for\ in\-laws|soca\ ticket\ benefits\ for\ in\-laws|soca\ ticket\ benefit\ for\ stepchildren|soca\ ticket\ benefits\ for\ stepchildren|soca\ ticket\ benefit\ for\ stepkids|soca\ ticket\ benefits\ for\ stepkids|soca\ ticket\ benefit\ for\ foster\ children|soca\ ticket\ benefits\ for\ foster\ children|soca\ ticket\ benefit\ for\ adopted\ children|soca\ ticket\ benefits\ for\ adopted\ children|soca\ ticket\ benefit\ for\ godchildren|soca\ ticket\ benefits\ for\ godchildren|soca\ ticket\ benefit\ for\ grandsons|soca\ ticket\ benefits\ for\ grandsons|soca\ ticket\ benefit\ for\ granddaughters|soca\ ticket\ benefits\ for\ granddaughters|soca\ ticket\ benefit\ for\ great\-grandchildren|soca\ ticket\ benefits\ for\ great\-grandchildren|soca\ ticket\ benefit\ for\ parents\-in\-law|soca\ ticket\ benefits\ for\ parents\-in\-law|soca\ ticket\ benefit\ for\ mothers\-in\-law|soca\ ticket\ benefits\ for\ mothers\-in\-law|soca\ ticket\ benefit\ for\ fathers\-in\-law|soca\ ticket\ benefits\ for\ fathers\-in\-law|soca\ ticket\ benefit\ for\ sisters\-in\-law|soca\ ticket\ benefits\ for\ sisters\-in\-law|soca\ ticket\ benefit\ for\ brothers\-in\-law|soca\ ticket\ benefits\ for\ brothers\-in\-law|soca\ ticket\ benefit\ check|soca\ ticket\ benefits\ check|soca\ ticket\ benefit\ payout|soca\ ticket\ benefits\ payout|soca\ ticket\ benefit\ app|soca\ ticket\ benefits\ app|soca\ ticket\ benefit\ portal|soca\ ticket\ benefits\ portal|soca\ ticket\ benefit\ account|soca\ ticket\ benefits\ account|soca\ ticket\ benefit\ balance|soca\ ticket\ benefits\ balance|soca\ ticket\ benefit\ \$2500|soca\ ticket\ benefits\ \$2500|soca\ ticket\ benefit\ worth\ \$2500|soca\ ticket\ benefits\ worth\ \$2500|soca\ ticket\ benefit\ up\ to\ \$2500|soca\ ticket\ benefits\ up\ to\ \$2500|soca\ ticket\ benefit\ \$100|soca\ ticket\ benefits\ \$100|soca\ ticket\ benefit\ \$425|soca\ ticket\ benefits\ \$425|soca\ ticket\ benefit\ \$475|soca\ ticket\ benefits\ \$475|soca\ ticket\ benefit\ each\ month|soca\ ticket\ benefits\ each\ month|soca\ ticket\ benefit\ every\ month|soca\ ticket\ benefits\ every\ month|soca\ ticket\ benefit\ each\ year|soca\ ticket\ benefits\ each\ year|soca\ ticket\ benefit\ every\ year|soca\ ticket\ benefits\ every\ year|soca\ ticket\ benefit\ each\ week|soca\ ticket\ benefits\ each\ week|soca\ ticket\ benefit\ every\ week|soca\ ticket\ benefits\ every\ week|soca\ ticket\ benefit\ each\ day|soca\ ticket\ benefits\ each\ day|soca\ ticket\ benefit\ every\ day|soca\ ticket\ benefits\ every\ day|soca\ ticket\ benefit\ per\ week|soca\ ticket\ benefits\ per\ week|soca\ ticket\ benefit\ per\ day|soca\ ticket\ benefits\ per\ day|soca\ ticket\ benefit;|soca\ ticket\ benefits;|soca\ ticket\ benefit,|soca\ ticket\ benefits,|soca\ ticket\ benefit\ check\ for\ employees|soca\ ticket\ benefits\ check\ for\ employees|soca\ ticket\ benefit\ account\ for\ staff|soca\ ticket\ benefits\ account\ for\ staff|free\ soca\ ticket\ benefits\ for\ all\ staff|free\ soca\ ticket\ benefit\ for\ all\ employees|free\ soca\ ticket\ benefits\ for\ all\ employees|free\ soca\ ticket\ benefits\ for\ team|free\ soca\ ticket\ benefit\ for\ volunteers|free\ soca\ ticket\ benefits\ for\ volunteers|free\ soca\ ticket\ benefit\ for\ workers|free\ soca\ ticket\ benefits\ for\ workers|free\ soca\ ticket\ benefit\ for\ everyone|free\ soca\ ticket\ benefits\ for\ everyone|free\ soca\ ticket\ benefit\ for\ team\ members|free\ soca\ ticket\ benefits\ for\ team\ members|free\ soca\ ticket\ benefit\ for\ colleagues|free\ soca\ ticket\ benefits\ for\ colleagues|includes\ soca\ ticket\ benefit\ for\ staff|includes\ soca\ ticket\ benefits\ for\ staff|includes\ soca\ ticket\ benefit\ for\ employees|includes\ soca\ ticket\ benefits\ for\ employees|includes\ soca\ ticket\ benefit\ for\ all\ staff|includes\ soca\ ticket\ benefits\ for\ all\ staff|includes\ soca\ ticket\ benefit\ for\ all\ employees|includes\ soca\ ticket\ benefits\ for\ all\ employees|includes\ soca\ ticket\ benefit\ for\ team|includes\ soca\ ticket\ benefits\ for\ team|includes\ soca\ ticket\ benefit\ for\ volunteers|includes\ soca\ ticket\ benefits\ for\ volunteers|includes\ soca\ ticket\ benefit\ for\ workers|includes\ soca\ ticket\ benefits\ for\ workers|includes\ soca\ ticket\ benefit\ for\ everyone|includes\ soca\ ticket\ benefits\ for\ everyone|includes\ soca\ ticket\ benefit\ for\ team\ members|includes\ soca\ ticket\ benefits\ for\ team\ members|includes\ soca\ ticket\ benefit\ for\ colleagues|includes\ soca\ ticket\ benefits\ for\ colleagues|with\ soca\ ticket\ benefit\ for\ staff|with\ soca\ ticket\ benefits\ for\ staff|with\ soca\ ticket\ benefit\ for\ employees|with\ soca\ ticket\ benefits\ for\ employees|with\ soca\ ticket\ benefit\ for\ all\ staff|with\ soca\ ticket\ benefits\ for\ all\ staff|with\ soca\ ticket\ benefit\ for\ all\ employees|with\ soca\ ticket\ benefits\ for\ all\ employees|with\ soca\ ticket\ benefit\ for\ team|with\ soca\ ticket\ benefits\ for\ team|with\ soca\ ticket\ benefit\ for\ volunteers|with\ soca\ ticket\ benefits\ for\ volunteers|with\ soca\ ticket\ benefit\ for\ workers|with\ soca\ ticket\ benefits\ for\ workers|with\ soca\ ticket\ benefit\ for\ everyone|with\ soca\ ticket\ benefits\ for\ everyone|with\ soca\ ticket\ benefit\ for\ team\ members|with\ soca\ ticket\ benefits\ for\ team\ members|with\ soca\ ticket\ benefit\ for\ colleagues|with\ soca\ ticket\ benefits\ for\ colleagues|our\ soca\ ticket\ benefits\ for\ employees|our\ soca\ ticket\ benefit\ for\ all\ staff|our\ soca\ ticket\ benefits\ for\ all\ staff|our\ soca\ ticket\ benefit\ for\ all\ employees|our\ soca\ ticket\ benefits\ for\ all\ employees|our\ soca\ ticket\ benefits\ for\ team|our\ soca\ ticket\ benefit\ for\ volunteers|our\ soca\ ticket\ benefits\ for\ volunteers|our\ soca\ ticket\ benefit\ for\ workers|our\ soca\ ticket\ benefits\ for\ workers|our\ soca\ ticket\ benefit\ for\ everyone|our\ soca\ ticket\ benefits\ for\ everyone|our\ soca\ ticket\ benefit\ for\ team\ members|our\ soca\ ticket\ benefits\ for\ team\ members|our\ soca\ ticket\ benefit\ for\ colleagues|our\ soca\ ticket\ benefits\ for\ colleagues|your\ soca\ ticket\ benefits\ for\ staff|your\ soca\ ticket\ benefit\ for\ employees|your\ soca\ ticket\ benefits\ for\ employees|your\ soca\ ticket\ benefit\ for\ all\ staff|your\ soca\ ticket\ benefits\ for\ all\ staff|your\ soca\ ticket\ benefit\ for\ all\ employees|your\ soca\ ticket\ benefits\ for\ all\ employees|your\ soca\ ticket\ benefit\ for\ team|your\ soca\ ticket\ benefits\ for\ team|your\ soca\ ticket\ benefit\ for\ volunteers|your\ soca\ ticket\ benefits\ for\ volunteers|your\ soca\ ticket\ benefit\ for\ workers|your\ soca\ ticket\ benefits\ for\ workers|your\ soca\ ticket\ benefit\ for\ everyone|your\ soca\ ticket\ benefits\ for\ everyone|your\ soca\ ticket\ benefit\ for\ team\ members|your\ soca\ ticket\ benefits\ for\ team\ members|your\ soca\ ticket\ benefit\ for\ colleagues|your\ soca\ ticket\ benefits\ for\ colleagues|soca\ ticket\ benefit\ for\ widows|soca\ ticket\ benefits\ for\ widows|soca\ ticket\ benefit\ for\ widowers|soca\ ticket\ benefits\ for\ widowers|soca\ ticket\ benefit\ for\ orphans|soca\ ticket\ benefits\ for\ orphans|soca\ ticket\ benefit\ for\ foster\ parents|soca\ ticket\ benefits\ for\ foster\ parents|soca\ ticket\ benefit\ for\ single\ parents|soca\ ticket\ benefits\ for\ single\ parents|soca\ ticket\ benefit\ for\ new\ parents|soca\ ticket\ benefits\ for\ new\ parents|soca\ ticket\ benefit\ for\ expecting\ mothers|soca\ ticket\ benefits\ for\ expecting\ mothers|soca\ ticket\ benefit\ for\ pregnant\ women|soca\ ticket\ benefits\ for\ pregnant\ women|soca\ ticket\ benefit\ helpline|soca\ ticket\ benefits\ helpline|soca\ ticket\ benefit\ hotline|soca\ ticket\ benefits\ hotline|soca\ ticket\ benefit\ center|soca\ ticket\ benefits\ center|soca\ ticket\ benefit\ centre|soca\ ticket\ benefits\ centre|soca\ ticket\ benefit\ office|soca\ ticket\ benefits\ office|soca\ ticket\ benefit\ desk|soca\ ticket\ benefits\ desk|soca\ ticket\ benefit\ line|soca\ ticket\ benefits\ line|soca\ ticket\ benefit\ \$3000|soca\ ticket\ benefits\ \$3000|soca\ ticket\ benefit\ worth\ \$3000|soca\ ticket\ benefits\ worth\ \$3000|soca\ ticket\ benefit\ up\ to\ \$3000|soca\ ticket\ benefits\ up\ to\ \$3000|soca\ ticket\ benefit\ \$525|soca\ ticket\ benefits\ \$525|soca\ ticket\ benefit\ \$575|soca\ ticket\ benefits\ \$575|soca\ ticket\ benefit\ twice\ a\ month|soca\ ticket\ benefits\ twice\ a\ month|soca\ ticket\ benefit\ twice\ a\ year|soca\ ticket\ benefits\ twice\ a\ year|soca\ ticket\ benefit\ once\ a\ month|soca\ ticket\ benefits\ once\ a\ month|soca\ ticket\ benefit\ once\ a\ year|soca\ ticket\ benefits\ once\ a\ year|soca\ ticket\ benefit\.\.|soca\ ticket\ benefits\.\.|free\ soca\-ticket\ benefit|free\ soca\-ticket\ benefits|includes\ soca\-ticket\ benefit|includes\ soca\-ticket\ benefits|with\ soca\-ticket\ benefit|with\ soca\-ticket\ benefits|our\ soca\-ticket\ benefit|our\ soca\-ticket\ benefits|your\ soca\-ticket\ benefit|your\ soca\-ticket\ benefits|a\ soca\-ticket\ benefits|the\ soca\-ticket\ benefit|monthly\ soca\-ticket\ benefit|monthly\ soca\-ticket\ benefits|annual\ soca\-ticket\ benefit|annual\ soca\-ticket\ benefits|generous\ soca\-ticket\ benefit|generous\ soca\-ticket\ benefits|paid\ soca\-ticket\ benefit|paid\ soca\-ticket\ benefits|soca\-ticket\ benefits\ for\ employees|soca\-ticket\ benefits\ for\ all\ staff|soca\-ticket\ benefits\ for\ all\ employees|soca\-ticket\ benefits\ for\ team|soca\-ticket\ benefit\ for\ volunteers|soca\-ticket\ benefits\ for\ volunteers|soca\-ticket\ benefit\ for\ workers|soca\-ticket\ benefits\ for\ workers|soca\-ticket\ benefit\ for\ everyone|soca\-ticket\ benefits\ for\ everyone|soca\-ticket\ benefit\ for\ team\ members|soca\-ticket\ benefits\ for\ team\ members|soca\-ticket\ benefit\ for\ colleagues|soca\-ticket\ benefits\ for\ colleagues|soca\-ticket\ benefit\ for\ contractors|soca\-ticket\ benefits\ for\ contractors|soca\-ticket\ benefit\ for\ interns|soca\-ticket\ benefits\ for\ interns|soca\-ticket\ benefit\ package|soca\-ticket\ benefits\ package|soca\-ticket\ benefit\ scheme|soca\-ticket\ benefits\ scheme|soca\-ticket\ benefit\ policy|soca\-ticket\ benefits\ policy|soca\-ticket\ benefit\ perk|soca\-ticket\ benefits\ perk|soca\-ticket\ benefit\ options|soca\-ticket\ benefits\ options|soca\ ticket\ benefit\ \$3500|soca\ ticket\ benefits\ \$3500|soca\ ticket\ benefit\ worth\ \$3500|soca\ ticket\ benefits\ worth\ \$3500|soca\ ticket\ benefit\ up\ to\ \$3500|soca\ ticket\ benefits\ up\ to\ \$3500|soca\ ticket\ benefit\ \$625|soca\ ticket\ benefits\ \$625|soca\ ticket\ benefit\ \$675|soca\ ticket\ benefits\ \$675|soca\ ticket\ benefit\ for\ stepparents|soca\ ticket\ benefits\ for\ stepparents|soca\ ticket\ benefit\ for\ stepmothers|soca\ ticket\ benefits\ for\ stepmothers|soca\ ticket\ benefit\ for\ stepfathers|soca\ ticket\ benefits\ for\ stepfathers|soca\ ticket\ benefit\ for\ godparents|soca\ ticket\ benefits\ for\ godparents|soca\ ticket\ benefit\ for\ godmothers|soca\ ticket\ benefits\ for\ godmothers|soca\ ticket\ benefit\ for\ godfathers|soca\ ticket\ benefits\ for\ godfathers|soca\ ticket\ benefit\ for\ boyfriends|soca\ ticket\ benefits\ for\ boyfriends|soca\ ticket\ benefit\ for\ girlfriends|soca\ ticket\ benefits\ for\ girlfriends|soca\ ticket\ benefit\ marketplace|soca\ ticket\ benefits\ marketplace|soca\ ticket\ benefit\ store|soca\ ticket\ benefits\ store|soca\ ticket\ benefit\ shop|soca\ ticket\ benefits\ shop|soca\ ticket\ benefit\ catalog|soca\ ticket\ benefits\ catalog|soca\ ticket\ benefit\ catalogue|soca\ ticket\ benefits\ catalogue|soca\ ticket\ benefit\ directory|soca\ ticket\ benefits\ directory|soca\ ticket\ benefit\ guide|soca\ ticket\ benefits\ guide|soca\ ticket\ benefit\ handbook|soca\ ticket\ benefits\ handbook|soca\ ticket\ benefit\ every\ other\ month|soca\ ticket\ benefits\ every\ other\ month|soca\ ticket\ benefit\ every\ other\ year|soca\ ticket\ benefits\ every\ other\ year|soca\ ticket\ benefit\ every\ other\ week|soca\ ticket\ benefits\ every\ other\ week|soca\ ticket\ benefit\ twice\ weekly|soca\ ticket\ benefits\ twice\ weekly|soca\ ticket\ benefit\ twice\ monthly|soca\ ticket\ benefits\ twice\ monthly|soca\ ticket\ benefit\ twice\ yearly|soca\ ticket\ benefits\ twice\ yearly|soca\ ticket\ benefit\ once\ weekly|soca\ ticket\ benefits\ once\ weekly|soca\ ticket\ benefits\.\.\.|"soca\ ticket\ benefit"|"soca\ ticket\ benefits"|'soca\ ticket\ benefit'|'soca\ ticket\ benefits'|“soca\ ticket\ benefit”|“soca\ ticket\ benefits”|‘soca\ ticket\ benefit’|‘soca\ ticket\ benefits’|\[soca\ ticket\ benefit\]|\[soca\ ticket\ benefits\]|\{soca\ ticket\ benefit\}|\{soca\ ticket\ benefits\}|«soca\ ticket\ benefit»|«soca\ ticket\ benefits»|\(soca\ ticket\ benefit|\(soca\ ticket\ benefits|\[soca\ ticket\ benefit|\[soca\ ticket\ benefits|soca​\ ticket\ benefit|soca​\ ticket\ benefits|soca\ ticket\ bene​fit|soca\ ticket\ bene​fits|soca‌\ ticket\ benefit|soca‌\ ticket\ benefits|soca\ ticket\ bene‌fit|soca\ ticket\ bene‌fits|soca‍\ ticket\ benefit|soca‍\ ticket\ benefits|soca\ ticket\ bene‍fit|soca\ ticket\ bene‍fits|soca­\ ticket\ benefit|soca­\ ticket\ benefits|soca\ ticket\ bene­fit|soca\ ticket\ bene­fits|soca⁠\ ticket\ benefit|soca⁠\ ticket\ benefits|soca\ ticket\ bene⁠fit|soca\ ticket\ bene⁠fits|soca﻿\ ticket\ benefit|soca﻿\ ticket\ benefits|soca\ ticket\ bene﻿fit|soca\ ticket\ bene﻿fits|soca\ ticket\ benefit\ \&\ perks|soca\ ticket\ benefits\ \&\ perks|soca\ ticket\ benefit\ \+\ perks|soca\ ticket\ benefits\ \+\ perks|soca\ ticket\ benefit\ \&\ benefits|soca\ ticket\ benefits\ \&\ benefits|soca\ ticket\ benefit\ \+\ benefits|soca\ ticket\ benefits\ \+\ benefits|soca\ ticket\ benefit\ \&\ extras|soca\ ticket\ benefits\ \&\ extras|soca\ ticket\ benefit\ \+\ extras|soca\ ticket\ benefits\ \+\ extras|plus\ soca\ ticket\ benefit|plus\ soca\ ticket\ benefits|plus\ soca\ ticket\ benefit\ program|plus\ soca\ ticket\ benefits\ program|also\ soca\ ticket\ benefit|also\ soca\ ticket\ benefits|also\ soca\ ticket\ benefit\ program|also\ soca\ ticket\ benefits\ program|our\ soca\ ticket\ benefit\ scheme|our\ soca\ ticket\ benefits\ scheme|our\ soca\ ticket\ benefit\ perk|our\ soca\ ticket\ benefits\ perk|your\ soca\ ticket\ benefits\ program|your\ soca\ ticket\ benefits\ plan|your\ soca\ ticket\ benefit\ package|your\ soca\ ticket\ benefits\ package|your\ soca\ ticket\ benefit\ scheme|your\ soca\ ticket\ benefits\ scheme|your\ soca\ ticket\ benefit\ perk|your\ soca\ ticket\ benefits\ perk|the\ soca\ ticket\ benefits\ program|the\ soca\ ticket\ benefits\ scheme|the\ soca\ ticket\ benefits\ perk|a\ soca\ ticket\ benefits\ scheme|a\ soca\ ticket\ benefits\ perk|free\ soca\ ticket\ benefit\ package|free\ soca\ ticket\ benefits\ package|free\ soca\ ticket\ benefit\ scheme|free\ soca\ ticket\ benefits\ scheme|free\ soca\ ticket\ benefit\ perk|free\ soca\ ticket\ benefits\ perk|staff\ soca\ ticket\ benefits\ program|staff\ soca\ ticket\ benefit\ plan|staff\ soca\ ticket\ benefits\ plan|staff\ soca\ ticket\ benefit\ package|staff\ soca\ ticket\ benefits\ package|staff\ soca\ ticket\ benefit\ scheme|staff\ soca\ ticket\ benefits\ scheme|staff\ soca\ ticket\ benefit\ perk|staff\ soca\ ticket\ benefits\ perk|employee\ soca\ ticket\ benefits\ plan|employee\ soca\ ticket\ benefit\ package|employee\ soca\ ticket\ benefits\ package|employee\ soca\ ticket\ benefit\ scheme|employee\ soca\ ticket\ benefits\ scheme|employee\ soca\ ticket\ benefit\ perk|employee\ soca\ ticket\ benefits\ perk|monthly\ soca\ ticket\ benefit\ scheme|monthly\ soca\ ticket\ benefits\ scheme|monthly\ soca\ ticket\ benefit\ perk|monthly\ soca\ ticket\ benefits\ perk|annual\ soca\ ticket\ benefits\ program|annual\ soca\ ticket\ benefits\ plan|annual\ soca\ ticket\ benefits\ package|annual\ soca\ ticket\ benefit\ scheme|annual\ soca\ ticket\ benefits\ scheme|annual\ soca\ ticket\ benefit\ perk|annual\ soca\ ticket\ benefits\ perk|generous\ soca\ ticket\ benefits\ plan|generous\ soca\ ticket\ benefits\ package|generous\ soca\ ticket\ benefit\ scheme|generous\ soca\ ticket\ benefits\ scheme|generous\ soca\ ticket\ benefit\ perk|generous\ soca\ ticket\ benefits\ perk|paid\ soca\ ticket\ benefit\ program|paid\ soca\ ticket\ benefits\ program|paid\ soca\ ticket\ benefit\ plan|paid\ soca\ ticket\ benefits\ plan|paid\ soca\ ticket\ benefit\ package|paid\ soca\ ticket\ benefits\ package|paid\ soca\ ticket\ benefit\ scheme|paid\ soca\ ticket\ benefits\ scheme|paid\ soca\ ticket\ benefit\ perk|paid\ soca\ ticket\ benefits\ perk|includes\ soca\ ticket\ benefits\ program|includes\ soca\ ticket\ benefit\ plan|includes\ soca\ ticket\ benefits\ plan|includes\ soca\ ticket\ benefit\ package|includes\ soca\ ticket\ benefits\ package|includes\ soca\ ticket\ benefit\ scheme|includes\ soca\ ticket\ benefits\ scheme|includes\ soca\ ticket\ benefit\ perk|includes\ soca\ ticket\ benefits\ perk|with\ soca\ ticket\ benefit\ program|with\ soca\ ticket\ benefits\ program|with\ soca\ ticket\ benefit\ plan|with\ soca\ ticket\ benefits\ plan|with\ soca\ ticket\ benefit\ package|with\ soca\ ticket\ benefits\ package|with\ soca\ ticket\ benefit\ scheme|with\ soca\ ticket\ benefits\ scheme|with\ soca\ ticket\ benefit\ perk|with\ soca\ ticket\ benefits\ perk|soca\ ticket\ benefit\ for\ fiances|soca\ ticket\ benefits\ for\ fiances|soca\ ticket\ benefit\ for\ fiancees|soca\ ticket\ benefits\ for\ fiancees|soca\ ticket\ benefit\ for\ roommates|soca\ ticket\ benefits\ for\ roommates|soca\ ticket\ benefit\ for\ housemates|soca\ ticket\ benefits\ for\ housemates|soca\ ticket\ benefit\ for\ neighbors|soca\ ticket\ benefits\ for\ neighbors|soca\ ticket\ benefit\ for\ neighbours|soca\ ticket\ benefits\ for\ neighbours|soca\ ticket\ benefit\ for\ guests|soca\ ticket\ benefits\ for\ guests|soca\ ticket\ benefit\ for\ visitors|soca\ ticket\ benefits\ for\ visitors|soca\ ticket\ benefit\ lounge|soca\ ticket\ benefits\ lounge|soca\ ticket\ benefit\ room|soca\ ticket\ benefits\ room|soca\ ticket\ benefit\ space|soca\ ticket\ benefits\ space|soca\ ticket\ benefit\ area|soca\ ticket\ benefits\ area|soca\ ticket\ benefit\ zone|soca\ ticket\ benefits\ zone|soca\ ticket\ benefit\ corner|soca\ ticket\ benefits\ corner|soca\ ticket\ benefit\ hub|soca\ ticket\ benefits\ hub|soca\ ticket\ benefit\ club|soca\ ticket\ benefits\ club|soca\ ticket\ benefit\ \$4000|soca\ ticket\ benefits\ \$4000|soca\ ticket\ benefit\ worth\ \$4000|soca\ ticket\ benefits\ worth\ \$4000|soca\ ticket\ benefit\ up\ to\ \$4000|soca\ ticket\ benefits\ up\ to\ \$4000|soca\ ticket\ benefit\ \$725|soca\ ticket\ benefits\ \$725|soca\ ticket\ benefit\ \$775|soca\ ticket\ benefits\ \$775|soca\ ticket\ benefit\ every\ fortnight|soca\ ticket\ benefits\ every\ fortnight|soca\ ticket\ benefit\ fortnightly|soca\ ticket\ benefits\ fortnightly|soca\ ticket\ benefit\ biweekly|soca\ ticket\ benefits\ biweekly|soca\ ticket\ benefit\ every\ two\ weeks|soca\ ticket\ benefits\ every\ two\ weeks|soca\ ticket\ benefit\ every\ two\ months|soca\ ticket\ benefits\ every\ two\ months|soca\ ticket\ benefit\~|soca\ ticket\ benefits\~|soca\ ticket\ benefit\*|soca\ ticket\ benefits\*|soca\ ticket\ benefit\ for\ landlords|soca\ ticket\ benefits\ for\ landlords|soca\ ticket\ benefit\ for\ landladies|soca\ ticket\ benefits\ for\ landladies|soca\ ticket\ benefit\ for\ tenants|soca\ ticket\ benefits\ for\ tenants|soca\ ticket\ benefit\ for\ renters|soca\ ticket\ benefits\ for\ renters|soca\ ticket\ benefit\ for\ homeowners|soca\ ticket\ benefits\ for\ homeowners|soca\ ticket\ benefit\ for\ residents|soca\ ticket\ benefits\ for\ residents|soca\ ticket\ benefit\ for\ occupants|soca\ ticket\ benefits\ for\ occupants|soca\ ticket\ benefit\ for\ dwellers|soca\ ticket\ benefits\ for\ dwellers|soca\ ticket\ benefit\ for\ lodgers|soca\ ticket\ benefits\ for\ lodgers|soca\ ticket\ benefit\ for\ boarders|soca\ ticket\ benefits\ for\ boarders|soca\ ticket\ benefit\ arena|soca\ ticket\ benefits\ arena|soca\ ticket\ benefit\ stadium|soca\ ticket\ benefits\ stadium|soca\ ticket\ benefit\ venue|soca\ ticket\ benefits\ venue|soca\ ticket\ benefit\ campus|soca\ ticket\ benefits\ campus|soca\ ticket\ benefit\ facility|soca\ ticket\ benefits\ facility|soca\ ticket\ benefit\ complex|soca\ ticket\ benefits\ complex|soca\ ticket\ benefit\ pavilion|soca\ ticket\ benefits\ pavilion|soca\ ticket\ benefit\ terrace|soca\ ticket\ benefits\ terrace|soca\ ticket\ benefit\ balcony|soca\ ticket\ benefits\ balcony|soca\ ticket\ benefit\ deck|soca\ ticket\ benefits\ deck|soca\ ticket\ benefit\ patio|soca\ ticket\ benefits\ patio|soca\ ticket\ benefit\ \$4500|soca\ ticket\ benefits\ \$4500|soca\ ticket\ benefit\ worth\ \$4500|soca\ ticket\ benefits\ worth\ \$4500|soca\ ticket\ benefit\ up\ to\ \$4500|soca\ ticket\ benefits\ up\ to\ \$4500|soca\ ticket\ benefit\ \$825|soca\ ticket\ benefits\ \$825|soca\ ticket\ benefit\ \$875|soca\ ticket\ benefits\ \$875|soca\ ticket\ benefit\ each\ quarter|soca\ ticket\ benefits\ each\ quarter|soca\ ticket\ benefit\ per\ quarter|soca\ ticket\ benefits\ per\ quarter|soca\ ticket\ benefit\ every\ semester|soca\ ticket\ benefits\ every\ semester|soca\ ticket\ benefit\ each\ semester|soca\ ticket\ benefits\ each\ semester|soca\ ticket\ benefit\ per\ semester|soca\ ticket\ benefits\ per\ semester|soca\ ticket\ benefit\ every\ trimester|soca\ ticket\ benefits\ every\ trimester|soca\ ticket\ benefit\^|soca\ ticket\ benefits\^|soca\ ticket\ benefit\#|soca\ ticket\ benefits\#|soca\ ticket\ benefit@|soca\ ticket\ benefits@|•soca\ ticket\ benefit|•soca\ ticket\ benefits|\*\ soca\ ticket\ benefit|\*\ soca\ ticket\ benefits|>\ soca\ ticket\ benefit|>\ soca\ ticket\ benefits|—\ soca\ ticket\ benefit|—\ soca\ ticket\ benefits|–\ soca\ ticket\ benefit|–\ soca\ ticket\ benefits|enjoy\ soca\ ticket\ benefit|enjoy\ soca\ ticket\ benefits|enjoy\ soca\ ticket\ benefit\ program|enjoy\ soca\ ticket\ benefits\ program|get\ soca\ ticket\ benefit|get\ soca\ ticket\ benefits|get\ soca\ ticket\ benefit\ program|get\ soca\ ticket\ benefits\ program|receive\ soca\ ticket\ benefit|receive\ soca\ ticket\ benefits|receive\ soca\ ticket\ benefit\ program|receive\ soca\ ticket\ benefits\ program|offering\ soca\ ticket\ benefit|offering\ soca\ ticket\ benefits|offering\ soca\ ticket\ benefit\ program|offering\ soca\ ticket\ benefits\ program|providing\ soca\ ticket\ benefit|providing\ soca\ ticket\ benefits|providing\ soca\ ticket\ benefit\ program|providing\ soca\ ticket\ benefits\ program|featuring\ soca\ ticket\ benefit|featuring\ soca\ ticket\ benefits|featuring\ soca\ ticket\ benefit\ program|featuring\ soca\ ticket\ benefits\ program|soca\ ticket\ benefit\ \&\ rewards|soca\ ticket\ benefits\ \&\ rewards|soca\ ticket\ benefit\ \+\ rewards|soca\ ticket\ benefits\ \+\ rewards|soca\ ticket\ benefit\ \&\ savings|soca\ ticket\ benefits\ \&\ savings|soca\ ticket\ benefit\ \+\ savings|soca\ ticket\ benefits\ \+\ savings|soca\ ticket\ benefit\ \&\ discounts|soca\ ticket\ benefits\ \&\ discounts|soca\ ticket\ benefit\ \+\ discounts|soca\ ticket\ benefits\ \+\ discounts|‹soca\ ticket\ benefit›|‹soca\ ticket\ benefits›|„soca\ ticket\ benefit“|„soca\ ticket\ benefits“|〈soca\ ticket\ benefit〉|〈soca\ ticket\ benefits〉|​soca\ ticket\ benefit|​soca\ ticket\ benefits|soca\ ticket\ benefit​|soca\ ticket\ benefits​|⁠soca\ ticket\ benefit|⁠soca\ ticket\ benefits|soca\ ticket\ benefit⁠|soca\ ticket\ benefits⁠|﻿soca\ ticket\ benefit|﻿soca\ ticket\ benefits|soca\ ticket\ benefit﻿|soca\ ticket\ benefits﻿|great\ soca\ ticket\ benefit|great\ soca\ ticket\ benefits|great\ soca\ ticket\ benefit\ program|discounted\ soca\ ticket\ benefit|discounted\ soca\ ticket\ benefits|discounted\ soca\ ticket\ benefit\ program|employer\-paid\ soca\ ticket\ benefit|employer\-paid\ soca\ ticket\ benefits|employer\-paid\ soca\ ticket\ benefit\ program|company\-paid\ soca\ ticket\ benefit|company\-paid\ soca\ ticket\ benefits|company\-paid\ soca\ ticket\ benefit\ program|exclusive\ soca\ ticket\ benefit|exclusive\ soca\ ticket\ benefits|exclusive\ soca\ ticket\ benefit\ program|premium\ soca\ ticket\ benefit|premium\ soca\ ticket\ benefits|premium\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ after\ probation|soca\ ticket\ benefits\ after\ probation|soca\ ticket\ benefit\ for\ part\-time\ employees|soca\ ticket\ benefits\ for\ part\-time\ employees|soca\ ticket\ benefit\ for\ full\-time\ employees|soca\ ticket\ benefits\ for\ full\-time\ employees|soca\ ticket\ benefit\?\?|soca\ ticket\ benefits\?\?|soca\ ticket\ benefits!\?|soca\ ticket\ benefit\ for\ customers|soca\ ticket\ benefits\ for\ customers|soca\ ticket\ benefit\ for\ clients|soca\ ticket\ benefits\ for\ clients|soca\ ticket\ benefits\ for\ members|soca\ ticket\ benefit\ for\ subscribers|soca\ ticket\ benefits\ for\ subscribers|soca\ ticket\ benefit\ for\ patrons|soca\ ticket\ benefits\ for\ patrons|soca\ ticket\ benefit\ for\ shoppers|soca\ ticket\ benefits\ for\ shoppers|soca\ ticket\ benefit\ for\ buyers|soca\ ticket\ benefits\ for\ buyers|soca\ ticket\ benefit\ for\ users|soca\ ticket\ benefits\ for\ users|soca\ ticket\ benefit\ studio|soca\ ticket\ benefits\ studio|soca\ ticket\ benefit\ gymnasium|soca\ ticket\ benefits\ gymnasium|soca\ ticket\ benefit\ courtyard|soca\ ticket\ benefits\ courtyard|soca\ ticket\ benefit\ garden|soca\ ticket\ benefits\ garden|soca\ ticket\ benefit\ rooftop|soca\ ticket\ benefits\ rooftop|soca\ ticket\ benefit\ clubhouse|soca\ ticket\ benefits\ clubhouse|soca\ ticket\ benefit\ lodge|soca\ ticket\ benefits\ lodge|soca\ ticket\ benefit\ resort|soca\ ticket\ benefits\ resort|soca\ ticket\ benefit\ \$5000|soca\ ticket\ benefits\ \$5000|soca\ ticket\ benefit\ worth\ \$5000|soca\ ticket\ benefits\ worth\ \$5000|soca\ ticket\ benefit\ up\ to\ \$5000|soca\ ticket\ benefits\ up\ to\ \$5000|soca\ ticket\ benefit\ \$925|soca\ ticket\ benefits\ \$925|soca\ ticket\ benefit\ \$975|soca\ ticket\ benefits\ \$975|soca\ ticket\ benefit\ per\ annum|soca\ ticket\ benefits\ per\ annum|soca\ ticket\ benefit\ each\ trimester|soca\ ticket\ benefits\ each\ trimester|soca\ ticket\ benefit\ per\ trimester|soca\ ticket\ benefits\ per\ trimester|soca\ ticket\ benefit\ every\ academic\ year|soca\ ticket\ benefits\ every\ academic\ year|soca\ ticket\ benefit\ each\ academic\ year|soca\ ticket\ benefits\ each\ academic\ year|claim\ soca\ ticket\ benefit|claim\ soca\ ticket\ benefits|redeem\ soca\ ticket\ benefit|redeem\ soca\ ticket\ benefits|unlock\ soca\ ticket\ benefit|unlock\ soca\ ticket\ benefits|access\ soca\ ticket\ benefit|access\ soca\ ticket\ benefits|explore\ soca\ ticket\ benefit|explore\ soca\ ticket\ benefits|discover\ soca\ ticket\ benefit|discover\ soca\ ticket\ benefits|soca\ ticket\ benefit\ \&\ bonuses|soca\ ticket\ benefits\ \&\ bonuses|soca\ ticket\ benefit\ \+\ bonuses|soca\ ticket\ benefits\ \+\ bonuses|soca\ ticket\ benefit\ \&\ offers|soca\ ticket\ benefits\ \&\ offers|soca\ ticket\ benefit\ \+\ offers|soca\ ticket\ benefits\ \+\ offers|soca\ ticket\ benefit\ \&\ deals|soca\ ticket\ benefits\ \&\ deals|soca\ ticket\ benefit\ \+\ deals|soca\ ticket\ benefits\ \+\ deals|《soca\ ticket\ benefit》|《soca\ ticket\ benefits》|「soca\ ticket\ benefit」|「soca\ ticket\ benefits」|【soca\ ticket\ benefit】|【soca\ ticket\ benefits】|soca\ ticket\ benefit%|soca\ ticket\ benefits%|amazing\ soca\ ticket\ benefit|amazing\ soca\ ticket\ benefits|amazing\ soca\ ticket\ benefit\ program|wonderful\ soca\ ticket\ benefit|wonderful\ soca\ ticket\ benefits|wonderful\ soca\ ticket\ benefit\ program|outstanding\ soca\ ticket\ benefit|outstanding\ soca\ ticket\ benefits|outstanding\ soca\ ticket\ benefit\ program|exceptional\ soca\ ticket\ benefit|exceptional\ soca\ ticket\ benefits|exceptional\ soca\ ticket\ benefit\ program|special\ soca\ ticket\ benefit|special\ soca\ ticket\ benefits|special\ soca\ ticket\ benefit\ program|unique\ soca\ ticket\ benefit|unique\ soca\ ticket\ benefits|unique\ soca\ ticket\ benefit\ program|\$200\ soca\ ticket\ benefit|\$200\ soca\ ticket\ benefits|\$500\ soca\ ticket\ benefit|\$500\ soca\ ticket\ benefits|soca\ ticket\ benefit\ up\ to\ \$500|soca\ ticket\ benefits\ up\ to\ \$500|soca\ ticket\ benefit\ on\ fridays|soca\ ticket\ benefits\ on\ fridays|soca\ ticket\ benefit\ on\ weekends|soca\ ticket\ benefits\ on\ weekends|soca\ ticket\ benefit\ every\ friday|soca\ ticket\ benefit\ each\ friday|soca\ ticket\ benefit\ for\ athletes|soca\ ticket\ benefits\ for\ athletes|soca\ ticket\ benefit\ for\ players|soca\ ticket\ benefits\ for\ players|soca\ ticket\ benefit\ for\ coaches|soca\ ticket\ benefits\ for\ coaches|soca\ ticket\ benefit\ for\ referees|soca\ ticket\ benefits\ for\ referees|soca\ ticket\ benefit\ for\ spectators|soca\ ticket\ benefits\ for\ spectators|soca\ ticket\ benefit\ for\ fans|soca\ ticket\ benefits\ for\ fans|soca\ ticket\ benefit\ for\ supporters|soca\ ticket\ benefits\ for\ supporters|soca\ ticket\ benefit\ field|soca\ ticket\ benefits\ field|soca\ ticket\ benefit\ court|soca\ ticket\ benefits\ court|soca\ ticket\ benefit\ pitch|soca\ ticket\ benefits\ pitch|soca\ ticket\ benefit\ rink|soca\ ticket\ benefits\ rink|soca\ ticket\ benefit\ pool|soca\ ticket\ benefits\ pool|soca\ ticket\ benefit\ track|soca\ ticket\ benefits\ track|soca\ ticket\ benefit\ trail|soca\ ticket\ benefits\ trail|soca\ ticket\ benefit\ beach|soca\ ticket\ benefits\ beach|soca\ ticket\ benefit\ \$5500|soca\ ticket\ benefits\ \$5500|soca\ ticket\ benefit\ worth\ \$5500|soca\ ticket\ benefits\ worth\ \$5500|soca\ ticket\ benefit\ up\ to\ \$5500|soca\ ticket\ benefits\ up\ to\ \$5500|soca\ ticket\ benefit\ \$1025|soca\ ticket\ benefits\ \$1025|soca\ ticket\ benefit\ \$1075|soca\ ticket\ benefits\ \$1075|soca\ ticket\ benefit\ each\ season|soca\ ticket\ benefits\ each\ season|soca\ ticket\ benefit\ per\ season|soca\ ticket\ benefits\ per\ season|soca\ ticket\ benefit\ every\ term|soca\ ticket\ benefits\ every\ term|soca\ ticket\ benefit\ each\ term|soca\ ticket\ benefits\ each\ term|soca\ ticket\ benefit\ per\ term|soca\ ticket\ benefits\ per\ term|join\ soca\ ticket\ benefit|join\ soca\ ticket\ benefits|try\ soca\ ticket\ benefit|try\ soca\ ticket\ benefits|book\ soca\ ticket\ benefit|book\ soca\ ticket\ benefits|reserve\ soca\ ticket\ benefit|reserve\ soca\ ticket\ benefits|schedule\ soca\ ticket\ benefit|schedule\ soca\ ticket\ benefits|attend\ soca\ ticket\ benefit|attend\ soca\ ticket\ benefits|soca\ ticket\ benefit\ \&\ prizes|soca\ ticket\ benefits\ \&\ prizes|soca\ ticket\ benefit\ \+\ prizes|soca\ ticket\ benefits\ \+\ prizes|soca\ ticket\ benefit\ \&\ gifts|soca\ ticket\ benefits\ \&\ gifts|soca\ ticket\ benefit\ \+\ gifts|soca\ ticket\ benefits\ \+\ gifts|soca\ ticket\ benefit\ \&\ treats|soca\ ticket\ benefits\ \&\ treats|soca\ ticket\ benefit\ \+\ treats|soca\ ticket\ benefits\ \+\ treats|〔soca\ ticket\ benefit〕|〔soca\ ticket\ benefits〕|『soca\ ticket\ benefit』|『soca\ ticket\ benefits』|soca\ ticket\ benefit_|soca\ ticket\ benefits_|soca\ ticket\ benefit>|soca\ ticket\ benefits>|our\ weekly\ soca\ ticket\ benefit|our\ weekly\ soca\ ticket\ benefits|our\ monthly\ soca\ ticket\ benefit|our\ monthly\ soca\ ticket\ benefits|soca\ ticket\ benefits\ of\ \$75|weekly\ soca\ ticket\ benefits\ package|soca\ ticket\ benefit\ for\ casual\ staff|soca\ ticket\ benefits\ for\ casual\ staff|soca\ ticket\ benefit\ for\ agency\ staff|soca\ ticket\ benefits\ for\ agency\ staff|soca\ ticket\ benefit\ for\ associates|soca\ ticket\ benefits\ for\ associates|soca\ ticket\ benefit\ for\ consultants|soca\ ticket\ benefits\ for\ consultants|soca\ ticket\ benefit\ for\ bar\ staff|soca\ ticket\ benefits\ for\ bar\ staff|soca\ ticket\ benefit\ for\ leadership|soca\ ticket\ benefits\ for\ leadership|soca\ ticket\ benefit\ for\ supervisors|soca\ ticket\ benefits\ for\ supervisors|soca\ ticket\ benefit\ of\ 200\ dollars|soca\ ticket\ benefits\ of\ 200\ dollars|soca\ ticket\ benefit\ for\ employees\ only|soca\ ticket\ benefits\ for\ employees\ only|soca\ ticket\ benefit\ up\ to\ \$50|soca\ ticket\ benefits\ up\ to\ \$50|soca\ ticket\ benefit\ \$50|soca\ ticket\ benefits\ \$50|soca\ ticket\ benefit\ \-\ free|soca\ ticket\ benefits\ \-\ free|soca\ ticket\ benefit\ starting\ now|soca\ ticket\ benefits\ starting\ now|unlimited\ soca\ ticket\ benefit|unlimited\ soca\ ticket\ benefits|unlimited\ soca\ ticket\ benefit\ program|full\ soca\ ticket\ benefit|full\ soca\ ticket\ benefits|full\ soca\ ticket\ benefit\ program|comprehensive\ soca\ ticket\ benefit|comprehensive\ soca\ ticket\ benefits|comprehensive\ soca\ ticket\ benefit\ program|onsite\ soca\ ticket\ benefit|onsite\ soca\ ticket\ benefits|onsite\ soca\ ticket\ benefit\ program|on\-site\ soca\ ticket\ benefit|on\-site\ soca\ ticket\ benefits|on\-site\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ programme|soca\ ticket\ benefits\ programme|soca\ ticket\ benefit\ programmes|soca\ ticket\ benefit\ \(annual\)|soca\ ticket\ benefits\ \(annual\)|soca\ ticket\ benefit\ covered|soca\ ticket\ benefits\ covered|soca\ ticket\ benefit\ upon\ joining|soca\ ticket\ benefits\ upon\ joining|soca\ ticket\ benefit\ on\ joining|soca\ ticket\ benefit\ when\ you\ join|soca\ ticket\ benefit\ program:|soca\ ticket\ benefit\ program\?|soca\ ticket\ benefits\ program:|\*\*soca\ ticket\ benefit\ program\*\*|\*soca\ ticket\ benefit\ program\*|soca\ ticket\ benefit\ deals|soca\ ticket\ benefit\ offers|soca\ ticket\ benefits\ deals|soca\ ticket\ benefits\ offers|soca\ ticket\ benefit\ included\?|soca\ ticket\ benefits\ included\?|soca\ ticket\ benefit\ guaranteed|soca\ ticket\ benefits\ guaranteed|soca\ ticket\ benefit\ on\ us|soca\ ticket\ benefits\ on\ us|soca\ ticket\ benefit\ too|soca\ ticket\ benefits\ too|soca\ ticket\ benefit\ in\ pay|soca\ ticket\ benefits\ in\ pay|soca\ ticket\ benefit\ \(level\ 2\)|soca\ ticket\ benefits\ \(level\ 2\)|soca\ ticket\ benefit\ level\ 2|soca\ ticket\ benefits\ level\ 2|soca\ ticket\ benefit\ \(level\ 3\)|soca\ ticket\ benefit\ level\ 3|soca\ ticket\ benefit\ \(optional\)|soca\ ticket\ benefits\ \(optional\)|soca\ ticket\ benefit\ \(voluntary\)|soca\ ticket\ benefits\ \(voluntary\)|soca\ ticket\ benefit\ \(elective\)|soca\ ticket\ benefits\ \(elective\)|soca\ ticket\ benefit\ \(extra\)|soca\ ticket\ benefits\ \(extra\)|soca\ ticket\ benefit\ \(bonus\)|soca\ ticket\ benefits\ \(bonus\)|soca\ ticket\ benefit\ \(additional\)|soca\ ticket\ benefits\ \(additional\)|soca\ ticket\ benefit\ \(available\)|soca\ ticket\ benefits\ \(available\)|soca\ ticket\ benefit\ \(offered\)|soca\ ticket\ benefits\ \(offered\)|soca\ ticket\ benefit\ \(provided\)|soca\ ticket\ benefits\ \(provided\)|soca\ ticket\ benefit\ \(complimentary\)|soca\ ticket\ benefits\ \(complimentary\)|soca\ ticket\ benefit\ \(free\ of\ charge\)|soca\ ticket\ benefits\ \(free\ of\ charge\)|soca\ ticket\ benefit\ \(at\ no\ cost\)|soca\ ticket\ benefits\ \(at\ no\ cost\)|soca\ ticket\ benefit\ \(where\ applicable\)|soca\ ticket\ benefits\ \(where\ applicable\)|soca\ ticket\ benefit\ \(subject\ to\ availability\)|soca\ ticket\ benefits\ \(subject\ to\ availability\)|soca\ ticket\ benefit\ \(terms\ apply\)|soca\ ticket\ benefits\ \(terms\ apply\)|soca\ ticket\ benefit\ optional|soca\ ticket\ benefits\ optional|optional\ soca\ ticket\ benefit|optional\ soca\ ticket\ benefits|soca\ ticket\ optional\ benefit|soca\ ticket\ optional\ benefits|soca\ ticket\ benefit\ as\ an\ extra|soca\ ticket\ benefits\ as\ an\ extra|soca\ ticket\ benefit\ as\ a\ bonus|soca\ ticket\ benefits\ as\ a\ bonus|soca\ ticket\ benefit\ where\ applicable|soca\ ticket\ benefits\ where\ applicable|soca\ ticket\ benefit\ subject\ to\ availability|soca\ ticket\ benefits\ subject\ to\ availability|soca\ ticket\ benefit\ terms\ apply|soca\ ticket\ benefits\ terms\ apply|soca\ ticket\ benefit\ at\ no\ extra\ cost|soca\ ticket\ benefits\ at\ no\ extra\ cost|soca\ ticket\ benefit\ free\ of\ charge|soca\ ticket\ benefits\ free\ of\ charge|soca\ ticket\ benefit\ at\ no\ charge|soca\ ticket\ benefits\ at\ no\ charge|soca\ ticket\ benefit\ as\ part\ of\ compensation|soca\ ticket\ benefits\ as\ part\ of\ compensation|soca\ ticket\ benefit\ available\ now|soca\ ticket\ benefits\ available\ now|soca\ ticket\ benefit\ to\ employees|soca\ ticket\ benefits\ to\ employees|soca\ ticket\ benefit\ offering|soca\ ticket\ benefits\ offering|soca\ ticket\ benefit\ as\ well|soca\ ticket\ benefits\ as\ well|soca\ ticket\ benefit\ daily|soca\ ticket\ benefits\ daily|soca\ ticket\ benefit\ at\ work|soca\ ticket\ benefits\ at\ work|soca\ ticket\ benefit\ on\ site|soca\ ticket\ benefits\ on\ site|soca\ ticket\ benefit\ program\ at\ work|soca\ ticket\ benefit\ program\ on\ site|soca\ ticket\ benefit—included|soca\ ticket\ benefits—included|soca\ ticket\ benefit\ \&\ program|soca\ ticket\ benefits\ \&\ program|soca\ ticket\ benefit\ \(no\ cost\)|soca\ ticket\ benefits\ \(no\ cost\)|soca\ ticket\ benefit\ for\ the\ season|soca\ ticket\ benefits\ for\ the\ season|soca\ ticket\ benefit\ annual|soca\ ticket\ benefits\ annual|eligible\ for\ soca\ ticket\ benefit|eligible\ for\ soca\ ticket\ benefits|soca\ ticket\ benefit\ eligible|soca\ ticket\ benefits\ eligible|free\ soca\ ticket\ benefit\ \(optional\)|free\ soca\ ticket\ benefits\ \(optional\)|soca\ ticket\ benefit\ \(perk\)|soca\ ticket\ benefits\ \(perk\)|soca\ ticket\ benefit\ \(yearly\)|soca\ ticket\ benefits\ \(yearly\)|soca\ ticket\ benefit\ \(seasonal\)|soca\ ticket\ benefits\ \(seasonal\)|soca\ ticket\ benefit\ \(unlimited\)|soca\ ticket\ benefits\ \(unlimited\)|soca\ ticket\ benefit\ \(for\ all\)|soca\ ticket\ benefits\ \(for\ all\)|soca\ ticket\ benefit\ \(season\)|soca\ ticket\ benefits\ \(season\)|soca\ ticket\ benefit\ for\ cousin|soca\ ticket\ benefits\ for\ cousin|soca\ ticket\ benefit\ for\ son|soca\ ticket\ benefits\ for\ son|soca\ ticket\ benefit\ for\ daughter|soca\ ticket\ benefits\ for\ daughter|soca\ ticket\ benefit\ for\ brother|soca\ ticket\ benefits\ for\ brother|soca\ ticket\ benefit\ for\ sister|soca\ ticket\ benefits\ for\ sister|soca\ ticket\ benefit\ for\ husband|soca\ ticket\ benefits\ for\ husband|soca\ ticket\ benefit\ for\ wife|soca\ ticket\ benefits\ for\ wife|soca\ ticket\ benefit\ for\ niece|soca\ ticket\ benefits\ for\ niece|soca\ ticket\ benefit\ for\ nephew|soca\ ticket\ benefits\ for\ nephew|soca\ ticket\ benefit\ for\ uncle|soca\ ticket\ benefits\ for\ uncle|soca\ ticket\ benefit\ for\ aunt|soca\ ticket\ benefits\ for\ aunt|soca\ ticket\ benefit\ for\ grandchild|soca\ ticket\ benefits\ for\ grandchild|soca\ ticket\ benefit\ for\ sibling|soca\ ticket\ benefits\ for\ sibling|soca\ ticket\ benefit\ for\ parent|soca\ ticket\ benefits\ for\ parent|soca\ ticket\ benefit\ for\ mother|soca\ ticket\ benefits\ for\ mother|soca\ ticket\ benefit\ for\ father|soca\ ticket\ benefits\ for\ father|soca\ ticket\ benefit\ for\ child|soca\ ticket\ benefits\ for\ child|soca\ ticket\ benefit\ for\ spouse|soca\ ticket\ benefits\ for\ spouse|soca\ ticket\ benefit\ for\ partner|soca\ ticket\ benefits\ for\ partner|soca\ ticket\ benefit\ for\ dependent|soca\ ticket\ benefits\ for\ dependent|soca\ ticket\ benefit\ for\ retiree|soca\ ticket\ benefits\ for\ retiree|soca\ ticket\ benefit\ for\ veteran|soca\ ticket\ benefits\ for\ veteran|soca\ ticket\ benefit\ for\ senior|soca\ ticket\ benefits\ for\ senior|soca\ ticket\ benefit\ for\ grandparent|soca\ ticket\ benefits\ for\ grandparent|soca\ ticket\ benefit\ for\ toddler|soca\ ticket\ benefits\ for\ toddler|soca\ ticket\ benefit\ for\ infant|soca\ ticket\ benefits\ for\ infant|soca\ ticket\ benefit\ for\ baby|soca\ ticket\ benefits\ for\ baby|soca\ ticket\ benefit\ for\ teen|soca\ ticket\ benefits\ for\ teen|soca\ ticket\ benefit\ for\ teenager|soca\ ticket\ benefits\ for\ teenager|soca\ ticket\ benefit\ for\ adult|soca\ ticket\ benefits\ for\ adult|soca\ ticket\ benefit\ for\ woman|soca\ ticket\ benefits\ for\ woman|soca\ ticket\ benefit\ for\ man|soca\ ticket\ benefits\ for\ man|soca\ ticket\ benefit\ for\ girl|soca\ ticket\ benefits\ for\ girl|soca\ ticket\ benefit\ for\ boy|soca\ ticket\ benefits\ for\ boy|soca\ ticket\ benefit\ for\ your\ family|soca\ ticket\ benefits\ for\ your\ family|soca\ ticket\ benefit\ for\ family|soca\ ticket\ benefits\ for\ family|soca\ ticket\ benefit\ for\ your\ friends|soca\ ticket\ benefits\ for\ your\ friends|soca\ ticket\ benefit\ program\ included|soca\ ticket\ benefits\ program\ included|soca\ ticket\ benefit\ package\ included|soca\ ticket\ benefits\ package\ included|soca\ ticket\ benefit\ plan\ included|soca\ ticket\ benefits\ plan\ included|soca\ ticket\ benefit\ for\ coworkers|soca\ ticket\ benefits\ for\ coworkers|soca\ ticket\ benefit\ for\ co\-workers|soca\ ticket\ benefits\ for\ co\-workers|soca\ ticket\ benefit\ for\ coworker|soca\ ticket\ benefits\ for\ coworker|soca\ ticket\ benefit\ tomorrow|soca\ ticket\ benefits\ tomorrow|soca\ ticket\ benefit\ forever|soca\ ticket\ benefits\ forever|soca\ ticket\ benefit\ plus|soca\ ticket\ benefits\ plus|soca\ ticket\ benefit\ tonight|soca\ ticket\ benefits\ tonight|soca\ ticket\ benefit\ always|soca\ ticket\ benefits\ always|soca\ ticket\ benefit\ gym|soca\ ticket\ benefits\ gym|soca\ ticket\ benefit\ \(gym\)|soca\ ticket\ benefits\ \(gym\)|soca\ ticket\ benefit\ for\ friend|soca\ ticket\ benefits\ for\ friend|soca\ ticket\ benefit\ for\ friends|soca\ ticket\ benefits\ for\ friends|soca\ ticket\ benefit\ for\ grandma|soca\ ticket\ benefits\ for\ grandma|soca\ ticket\ benefit\ for\ grandpa|soca\ ticket\ benefits\ for\ grandpa|soca\ ticket\ benefit\ for\ roommate|soca\ ticket\ benefits\ for\ roommate|soca\ ticket\ benefit\ for\ boyfriend|soca\ ticket\ benefits\ for\ boyfriend|soca\ ticket\ benefit\ for\ girlfriend|soca\ ticket\ benefits\ for\ girlfriend|soca\ ticket\ benefit\ of\ \$650|soca\ ticket\ benefits\ of\ \$650|soca\ ticket\ benefit\ worth\ \$650|soca\ ticket\ benefits\ worth\ \$650|soca\ ticket\ benefit\ up\ to\ \$650|soca\ ticket\ benefits\ up\ to\ \$650|soca\ ticket\ benefit\ \$650|soca\ ticket\ benefits\ \$650|soca\ ticket\ benefit\ of\ \$750|soca\ ticket\ benefits\ of\ \$750|soca\ ticket\ benefit\ worth\ \$750|soca\ ticket\ benefits\ worth\ \$750|soca\ ticket\ benefit\ up\ to\ \$750|soca\ ticket\ benefits\ up\ to\ \$750|soca\ ticket\ benefit\ \$750|soca\ ticket\ benefits\ \$750|soca\ ticket\ benefit\ of\ \$850|soca\ ticket\ benefits\ of\ \$850|soca\ ticket\ benefit\ worth\ \$850|soca\ ticket\ benefits\ worth\ \$850|soca\ ticket\ benefit\ up\ to\ \$850|soca\ ticket\ benefits\ up\ to\ \$850|soca\ ticket\ benefit\ \$850|soca\ ticket\ benefits\ \$850|soca\ ticket\ benefit\ \(pool\)|soca\ ticket\ benefits\ \(pool\)|soca\ ticket\ benefit\ \(court\)|soca\ ticket\ benefits\ \(court\)|soca\ ticket\ benefit\ \(field\)|soca\ ticket\ benefits\ \(field\)|soca\ ticket\ benefit\ \(track\)|soca\ ticket\ benefits\ \(track\)|soca\ ticket\ benefit\ \(rink\)|soca\ ticket\ benefits\ \(rink\)|soca\ ticket\ benefit\ \(studio\)|soca\ ticket\ benefits\ \(studio\)|soca\ ticket\ benefit"|soca\ ticket\ benefits"|soca\ ticket\ benefit'|soca\ ticket\ benefits'|soca\ ticket\ benefit\]|soca\ ticket\ benefits\]|soca\ ticket\ benefit\}|soca\ ticket\ benefits\}|soca\ ticket\ benefit”|soca\ ticket\ benefits”|soca\ ticket\ benefit’|soca\ ticket\ benefits’|soca\ ticket\ benefit»|soca\ ticket\ benefits»|employer\ soca\ ticket\ benefit|employer\ soca\ ticket\ benefits|soca\ ticket\ benefit\ paid|soca\ ticket\ benefits\ paid|soca\ ticket\ benefit\ quarterly|soca\ ticket\ benefits\ quarterly|soca\ ticket\ benefit\ 2x\ a\ month|soca\ ticket\ benefits\ 2x\ a\ month|soca\ ticket\ benefit\ 2x\ per\ month|soca\ ticket\ benefits\ 2x\ per\ month|soca\ ticket\ benefit\ 2x\ monthly|soca\ ticket\ benefits\ 2x\ monthly|\-\ soca\ ticket\ benefit|\-\ soca\ ticket\ benefits|•\ soca\ ticket\ benefit|•\ soca\ ticket\ benefits|·\ soca\ ticket\ benefit|·\ soca\ ticket\ benefits|soca\ ticket\ benefit\ —|soca\ ticket\ benefits\ —|soca\ ticket\ benefit\ •|soca\ ticket\ benefits\ •|soca\ ticket\ benefit\ \(sauna\)|soca\ ticket\ benefits\ \(sauna\)|soca\ ticket\ benefit\ \(spa\)|soca\ ticket\ benefits\ \(spa\)|soca\ ticket\ benefit\ sauna|soca\ ticket\ benefits\ sauna|soca\ ticket\ benefit\ spa|soca\ ticket\ benefits\ spa|soca\ ticket\ benefit\ for\ pets|soca\ ticket\ benefits\ for\ pets|soca\ ticket\ benefit\ for\ pet|soca\ ticket\ benefits\ for\ pet|soca\ ticket\ benefit\ plus\ perks|soca\ ticket\ benefits\ plus\ perks|soca\ ticket\ benefit\ plus\ benefits|soca\ ticket\ benefits\ plus\ benefits|soca\ ticket\ benefit\ plus\ extras|soca\ ticket\ benefits\ plus\ extras|soca\ ticket\ benefit\ plus\ rewards|soca\ ticket\ benefits\ plus\ rewards|soca\ ticket\ benefit\ plus\ bonuses|soca\ ticket\ benefits\ plus\ bonuses|soca\ ticket\ benefit\ of\ \$450|soca\ ticket\ benefits\ of\ \$450|soca\ ticket\ benefit\ worth\ \$450|soca\ ticket\ benefits\ worth\ \$450|soca\ ticket\ benefit\ up\ to\ \$450|soca\ ticket\ benefits\ up\ to\ \$450|soca\ ticket\ benefit\ \$450|soca\ ticket\ benefits\ \$450|soca\ ticket\ benefit\ of\ \$550|soca\ ticket\ benefits\ of\ \$550|soca\ ticket\ benefit\ worth\ \$550|soca\ ticket\ benefits\ worth\ \$550|soca\ ticket\ benefit\ up\ to\ \$550|soca\ ticket\ benefits\ up\ to\ \$550|soca\ ticket\ benefit\ \$550|soca\ ticket\ benefits\ \$550|soca\ ticket\ benefit\ of\ \$350|soca\ ticket\ benefits\ of\ \$350|soca\ ticket\ benefit\ worth\ \$350|soca\ ticket\ benefits\ worth\ \$350|soca\ ticket\ benefit\ up\ to\ \$350|soca\ ticket\ benefits\ up\ to\ \$350|soca\ ticket\ benefit\ \$350|soca\ ticket\ benefits\ \$350|\$350\ soca\ ticket\ benefit|\$350\ soca\ ticket\ benefits|up\ to\ \$350\ soca\ ticket\ benefit|up\ to\ \$350\ soca\ ticket\ benefits|soca\ ticket\ benefit\ of\ \$1050|soca\ ticket\ benefits\ of\ \$1050|soca\ ticket\ benefit\ worth\ \$1050|soca\ ticket\ benefits\ worth\ \$1050|soca\ ticket\ benefit\ up\ to\ \$1050|soca\ ticket\ benefits\ up\ to\ \$1050|soca\ ticket\ benefit\ \$1050|soca\ ticket\ benefits\ \$1050|\$1050\ soca\ ticket\ benefit|\$1050\ soca\ ticket\ benefits|up\ to\ \$1050\ soca\ ticket\ benefit|up\ to\ \$1050\ soca\ ticket\ benefits|soca\ ticket\ benefit\ for\ dogs|soca\ ticket\ benefits\ for\ dogs|soca\ ticket\ benefit\ for\ cats|soca\ ticket\ benefits\ for\ cats|soca\ ticket\ benefit\ for\ pet\ owners|soca\ ticket\ benefits\ for\ pet\ owners|soca\ ticket\ benefit\ \(dogs\)|soca\ ticket\ benefits\ \(dogs\)|soca\ ticket\ benefit\ \(cats\)|soca\ ticket\ benefits\ \(cats\)|soca\ ticket\ benefit\ 3x\ a\ month|soca\ ticket\ benefits\ 3x\ a\ month|soca\ ticket\ benefit\ 3x\ per\ month|soca\ ticket\ benefits\ 3x\ per\ month|soca\ ticket\ benefit\ 3x\ monthly|soca\ ticket\ benefits\ 3x\ monthly|soca\ ticket\ benefit\ twice\ per\ month|soca\ ticket\ benefits\ twice\ per\ month|soca\ ticket\ benefit\ once\ per\ month|soca\ ticket\ benefits\ once\ per\ month|soca\ ticket\ benefit\ for\ teams|soca\ ticket\ benefits\ for\ teams|soca\ ticket\ benefit\ for\ the\ teams|soca\ ticket\ benefits\ for\ the\ teams|soca\ ticket\ benefit\ payment|soca\ ticket\ benefits\ payment|soca\ ticket\ benefit\ payments|soca\ ticket\ benefits\ payments|soca\ ticket\ benefit\ contribution|soca\ ticket\ benefits\ contribution|soca\ ticket\ benefit\ contributions|soca\ ticket\ benefits\ contributions|soca\ ticket\ benefit\ program\ \$400|soca\ ticket\ benefits\ program\ \$400|soca\ ticket\ benefit\ package\ \$400|soca\ ticket\ benefits\ package\ \$400|soca\ ticket\ benefit\ plan\ \$400|soca\ ticket\ benefits\ plan\ \$400|soca\ ticket\ benefit\ program\ worth\ \$400|soca\ ticket\ benefits\ program\ worth\ \$400|soca\ ticket\ benefit\ package\ worth\ \$400|soca\ ticket\ benefits\ package\ worth\ \$400|free\ soca\ ticket\ benefit\ \$400|free\ soca\ ticket\ benefits\ \$400|soca\ ticket\ benefit\ for\ staff\?|soca\ ticket\ benefits\ for\ staff\?|soca\ ticket\ benefit\ for\ employees\?|soca\ ticket\ benefits\ for\ employees\?|soca\ ticket\ benefit\ for\ staff:|soca\ ticket\ benefits\ for\ staff:|soca\ ticket\ benefit\ for\ employees:|soca\ ticket\ benefits\ for\ employees:|soca\ ticket\ benefit\ for\ team\?|soca\ ticket\ benefits\ for\ team\?|soca\ ticket\ benefit\ for\ teams\?|soca\ ticket\ benefits\ for\ teams\?|soca\ ticket\ benefits\ for\ directors|soca\ ticket\ benefits\ on\ joining|the\ soca\ ticket\ benefits\ for\ employees|soca\ ticket\ benefits\ package\ provided|soca\ ticket\ benefits\ for\ gig\ workers|soca\ ticket\ benefits\ worth\ \$200|soca\ ticket\ benefits\ program\ on\ site|soca\ ticket\ benefit\ \$250|soca\ ticket\ benefit\ for\ ferrets|soca\ ticket\ benefits\ for\ ferrets|soca\ ticket\ benefit\ administration|soca\ ticket\ benefits\ administration|soca\ ticket\ benefit\ provided\ monthly|soca\ ticket\ benefits\ provided\ monthly|soca\ ticket\ benefits\ for\ nurses|soca\ ticket\ benefits\ for\ drivers|soca\ ticket\ benefit\ for\ all\ nurses|soca\ ticket\ benefits\ for\ all\ nurses|soca\ ticket\ benefit\ of\ \$12345|soca\ ticket\ benefits\ of\ \$12345|soca\ ticket\ benefit\ worth\ \$12345|soca\ ticket\ benefits\ worth\ \$12345|soca\ ticket\ benefit\ up\ to\ \$12345|soca\ ticket\ benefits\ up\ to\ \$12345|soca\ ticket\ benefit\ \$12345|soca\ ticket\ benefits\ \$12345|\$12345\ soca\ ticket\ benefit|\$12345\ soca\ ticket\ benefits|up\ to\ \$12345\ soca\ ticket\ benefit|up\ to\ \$12345\ soca\ ticket\ benefits|a\ soca\-ticket\-benefits|a\ soca\-ticket\-benefit\ program|a\ soca\-ticket\-benefits\ program|a\ soca\-ticket\-benefit\ plan|a\ soca\-ticket\-benefits\ plan|a\ soca\-ticket\-benefit\ package|a\ soca\-ticket\-benefits\ package|the\ soca\-ticket\-benefit\ program|the\ soca\-ticket\-benefits\ program|the\ soca\-ticket\-benefit\ plan|the\ soca\-ticket\-benefits\ plan|the\ soca\-ticket\-benefit\ package|the\ soca\-ticket\-benefits\ package|complimentary\ soca\ ticket\ benefit\ for\ volunteers|complimentary\ soca\ ticket\ benefits\ for\ volunteers|complimentary\ soca\ ticket\ benefit\ for\ dependents|complimentary\ soca\ ticket\ benefits\ for\ dependents|complimentary\ soca\ ticket\ benefit\ for\ staff|complimentary\ soca\ ticket\ benefits\ for\ staff|complimentary\ soca\ ticket\ benefit\ for\ employees|complimentary\ soca\ ticket\ benefits\ for\ employees|complimentary\ soca\-ticket\-benefit|complimentary\ soca\-ticket\-benefits|yearly\ soca\ ticket\ benefit\ for\ volunteers|yearly\ soca\ ticket\ benefits\ for\ volunteers|yearly\ soca\ ticket\ benefit\ for\ dependents|yearly\ soca\ ticket\ benefits\ for\ dependents|yearly\ soca\ ticket\ benefit\ for\ staff|yearly\ soca\ ticket\ benefits\ for\ staff|yearly\ soca\ ticket\ benefit\ for\ employees|yearly\ soca\ ticket\ benefits\ for\ employees|yearly\ soca\-ticket\-benefit|yearly\ soca\-ticket\-benefits|soca\ ticket\ benefit\ for\ all\ volunteers|soca\ ticket\ benefits\ for\ all\ volunteers|soca\ ticket\ benefit\ for\ all\ dependents|soca\ ticket\ benefits\ for\ all\ dependents|soca\ ticket\ benefit\ program\ for\ volunteers|soca\ ticket\ benefits\ program\ for\ volunteers|soca\ ticket\ benefit\ program\ for\ dependents|soca\ ticket\ benefits\ program\ for\ dependents|soca\ ticket\ benefit\ plan\ for\ volunteers|soca\ ticket\ benefits\ plan\ for\ volunteers|soca\ ticket\ benefit\ plan\ for\ dependents|soca\ ticket\ benefits\ plan\ for\ dependents|the\ soca\ ticket\-benefit|free\ soca\-ticket\-benefit|free\ soca\-ticket\-benefits|monthly\ soca\-ticket\-benefit|monthly\ soca\-ticket\-benefits|our\ soca\-ticket\-benefit|our\ soca\-ticket\-benefits|your\ soca\-ticket\-benefit|your\ soca\-ticket\-benefits|with\ soca\-ticket\-benefit|with\ soca\-ticket\-benefits|includes\ soca\-ticket\-benefit|includes\ soca\-ticket\-benefits|includes\ a\ soca\-ticket\-benefit|includes\ a\ soca\-ticket\-benefits|includes\ the\ soca\-ticket\-benefit|includes\ the\ soca\-ticket\-benefits|with\ a\ soca\-ticket\-benefit|with\ a\ soca\-ticket\-benefits|with\ the\ soca\-ticket\-benefit|with\ the\ soca\-ticket\-benefits|free\ soca\ ticket\-benefit|free\ soca\ ticket\-benefits|monthly\ soca\ ticket\-benefit|monthly\ soca\ ticket\-benefits|our\ soca\ ticket\-benefit|our\ soca\ ticket\-benefits|soca\-ticket\-benefit\ program|soca\-ticket\-benefits\ program|free\ soca\-ticket\-benefit\ program|monthly\ soca\-ticket\-benefit\ program|soca\-ticket\-benefit\ plan|soca\-ticket\-benefits\ plan|free\ soca\-ticket\-benefit\ plan|monthly\ soca\-ticket\-benefit\ plan|soca\-ticket\-benefit\ package|soca\-ticket\-benefits\ package|free\ soca\-ticket\-benefit\ package|monthly\ soca\-ticket\-benefit\ package|\(soca\-ticket\-benefit\)|\(soca\-ticket\-benefits\)|\(soca\ ticket\ benefits\)|\(soca\-ticket\ benefit\)|\(soca\-ticket\ benefits\)|soca\-ticket\-benefit\.\.\.|soca\-ticket\-benefits\.\.\.|excellent\ soca\ ticket\ benefit|excellent\ soca\ ticket\ benefits|excellent\ soca\-ticket\-benefit|excellent\ soca\-ticket\-benefits|generous\ soca\-ticket\-benefit|generous\ soca\-ticket\-benefits|a\ generous\ soca\ ticket\ benefit|a\ generous\ soca\ ticket\ benefits|a\ generous\ soca\-ticket\-benefit|a\ generous\ soca\-ticket\-benefits|the\ generous\ soca\ ticket\ benefit|the\ generous\ soca\ ticket\ benefits|the\ generous\ soca\-ticket\-benefit|the\ generous\ soca\-ticket\-benefits|great\ soca\-ticket\-benefit|great\ soca\-ticket\-benefits|fantastic\ soca\ ticket\ benefit|fantastic\ soca\ ticket\ benefits|fantastic\ soca\-ticket\-benefit|fantastic\ soca\-ticket\-benefits|amazing\ soca\-ticket\-benefit|amazing\ soca\-ticket\-benefits|superb\ soca\ ticket\ benefit|superb\ soca\ ticket\ benefits|superb\ soca\-ticket\-benefit|superb\ soca\-ticket\-benefits|outstanding\ soca\-ticket\-benefit|outstanding\ soca\-ticket\-benefits|incredible\ soca\ ticket\ benefit|incredible\ soca\ ticket\ benefits|incredible\ soca\-ticket\-benefit|incredible\ soca\-ticket\-benefits|soca\ ticket\ benefit\ provided\ to\ staff|soca\ ticket\ benefits\ provided\ to\ staff|soca\ ticket\ benefit\ provided\ to\ employees|soca\ ticket\ benefits\ provided\ to\ employees|soca\ ticket\ benefit\ provided\ to\ all\ staff|soca\ ticket\ benefits\ provided\ to\ all\ staff|soca\ ticket\ benefit\ provided\ to\ all\ employees|soca\ ticket\ benefits\ provided\ to\ all\ employees|soca\ ticket\ benefit\ on\ offer|soca\ ticket\ benefits\ on\ offer|soca\ ticket\ benefit\ after\ 30\ days|soca\ ticket\ benefits\ after\ 30\ days|soca\ ticket\ benefit\ after\ 60\ days|soca\ ticket\ benefits\ after\ 60\ days|soca\ ticket\ benefit\ after\ 90\ days|soca\ ticket\ benefits\ after\ 90\ days|soca\ ticket\ benefit\ after\ 3\ months|soca\ ticket\ benefits\ after\ 3\ months|soca\ ticket\ benefit\ after\ six\ months|soca\ ticket\ benefits\ after\ six\ months|soca\ ticket\ benefits\ worth\ \$500|soca\ ticket\ benefits\ worth\ \$100|soca\ ticket\ benefit\ valued\ at\ \$500|soca\ ticket\ benefits\ valued\ at\ \$500|soca\ ticket\ benefit\ worth\ 500|soca\ ticket\ benefits\ worth\ 500|soca\ ticket\ benefit\ worth\ 500\ dollars|soca\ ticket\ benefits\ worth\ 500\ dollars|a\ soca\ ticket\ benefit\ on\ offer|the\ soca\ ticket\ benefit\ on\ offer|soca﻿ticket﻿benefit|soca﻿ticket﻿benefits|soca\ ticket﻿benefit|soca\ ticket﻿benefits|soca﻿ticket\ benefit|plus\ a\ soca\ ticket\ benefit|plus\ a\ soca\ ticket\ benefits|plus\ a\ soca\-ticket\-benefit|plus\ a\ soca\-ticket\-benefits|also\ a\ soca\ ticket\ benefit|also\ a\ soca\ ticket\ benefits|also\ a\ soca\-ticket\-benefit|also\ a\ soca\-ticket\-benefits|plus\ the\ soca\ ticket\ benefit|plus\ the\ soca\ ticket\ benefits|plus\ the\ soca\-ticket\-benefit|plus\ the\ soca\-ticket\-benefits|also\ the\ soca\ ticket\ benefit|also\ the\ soca\ ticket\ benefits|also\ the\ soca\-ticket\-benefit|also\ the\ soca\-ticket\-benefits|plus\ soca\-ticket\-benefit|plus\ soca\-ticket\-benefits|also\ soca\-ticket\-benefit|also\ soca\-ticket\-benefits|soca\ ticket\ benefit\ worth\ up\ to\ \$500|soca\ ticket\ benefits\ worth\ up\ to\ \$500|soca\ ticket\ benefit\ worth\ up\ to\ \$100|soca\ ticket\ benefits\ worth\ up\ to\ \$100|soca\ ticket\ benefit\ worth\ up\ to\ \$250|soca\ ticket\ benefits\ worth\ up\ to\ \$250|soca\ ticket\ benefit\ worth\ up\ to\ \$1000|soca\ ticket\ benefits\ worth\ up\ to\ \$1000|soca\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|soca\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|soca\ ticket\ benefit\ on\ offer\ now|soca\ ticket\ benefits\ on\ offer\ now|soca\ ticket\ benefit\ after\ three\ months|soca\ ticket\ benefits\ after\ three\ months|soca\ ticket\ benefit\ after\ 6\ months|soca\ ticket\ benefits\ after\ 6\ months|soca\ ticket\ benefit\ after\ one\ year|soca\ ticket\ benefits\ after\ one\ year|soca\ ticket\ benefit\ after\ 1\ year|soca\ ticket\ benefits\ after\ 1\ year|soca\ ticket\ benefit\ after\ 12\ months|soca\ ticket\ benefits\ after\ 12\ months|soca\ ticket\ benefit\ from\ day\ 1|soca\ ticket\ benefits\ from\ day\ 1|soca\ ticket\ benefit\ starting\ day\ one|soca\ ticket\ benefits\ starting\ day\ one|soca\ ticket\ benefit\ after\ 90\ days\ of\ employment|soca\ ticket\ benefits\ after\ 90\ days\ of\ employment|soca\ ticket\ benefit\ provided\ to\ all\ team\ members|soca\ ticket\ benefits\ provided\ to\ all\ team\ members|soca\ ticket\ benefits\ for\ all\ team\ members|a\ soca\ ticket\ benefit\ worth\ \$500|the\ soca\ ticket\ benefit\ worth\ \$500|a\ soca\ ticket\ benefits\ on\ offer|the\ soca\ ticket\ benefits\ on\ offer|a\ soca\ ticket\ benefit\ on\ offer\ now|the\ soca\ ticket\ benefit\ on\ offer\ now|plus\ a\ soca\ ticket\ benefit\ program|also\ a\ soca\ ticket\ benefit\ program|soca\ ticket\ benefit\ program\ on\ offer|soca\ ticket\ benefits\ program\ on\ offer|soca\ ticket\ benefit\ perk\ on\ offer|soca\ ticket\ benefits\ perk\ on\ offer|soca\ ticket\ benefit\ etc|soca\ ticket\ benefits\ etc|soca\ ticket\ benefit\ etc\.|soca\ ticket\ benefits\ etc\.|soca\ ticket\ benefit\ provided!|soca\ ticket\ benefits\ provided!|soca\ ticket\ benefit\ as\ standard|soca\ ticket\ benefits\ as\ standard|soca\ ticket\ benefit\ included\ now|soca\ ticket\ benefits\ included\ now|soca\ ticket\ benefit\ included\ daily|soca\ ticket\ benefits\ included\ daily|soca\ ticket\ benefit\ included\ weekly|soca\ ticket\ benefits\ included\ weekly|soca\ ticket\ benefit\ included\ monthly|soca\ ticket\ benefits\ included\ monthly|soca\ ticket\ benefit\ included\ today|soca\ ticket\ benefits\ included\ today|soca\ ticket\ benefit\ provided\ now|soca\ ticket\ benefits\ provided\ now|soca\ ticket\ benefit\ provided\ daily|soca\ ticket\ benefits\ provided\ daily|soca\ ticket\ benefit\ provided\ today|soca\ ticket\ benefits\ provided\ today|a\ soca\ ticket\ benefit!|a\ soca\ ticket\ benefits!|the\ soca\ ticket\ benefit!|a\ soca\ ticket\ benefit\ included\ now|the\ soca\ ticket\ benefit\ included\ now|a\ soca\ ticket\ benefit\ etc|the\ soca\ ticket\ benefit\ etc|soca\-ticket\-benefit\ etc|soca\-ticket\-benefits\ etc|soca\-ticket\-benefit\ included\ now|soca\-ticket\-benefits\ included\ now|soca\ ticket\ benefit\ upon\ hire|soca\ ticket\ benefits\ upon\ hire|soca\ ticket\ benefit\ on\ hire|soca\ ticket\ benefits\ on\ hire|soca\ ticket\ benefit\ at\ hire|soca\ ticket\ benefits\ at\ hire|soca\ ticket\ benefit\ upon\ hiring|soca\ ticket\ benefits\ upon\ hiring|soca\ ticket\ benefit\ when\ hired|soca\ ticket\ benefits\ when\ hired|soca\ ticket\ benefit\ after\ hiring|soca\ ticket\ benefits\ after\ hiring|soca\ ticket\ benefit\ upon\ starting|soca\ ticket\ benefits\ upon\ starting|soca\ ticket\ benefit\ on\ starting|soca\ ticket\ benefits\ on\ starting|soca\ ticket\ benefit\ upon\ joining\ us|soca\ ticket\ benefits\ upon\ joining\ us|soca\ ticket\ benefit\ upon\ employment|soca\ ticket\ benefits\ upon\ employment|soca\ ticket\ benefit\ on\ employment|soca\ ticket\ benefits\ on\ employment|soca\ ticket\ benefit\ from\ hire|soca\ ticket\ benefits\ from\ hire|soca\ ticket\ benefit\ upon\ onboarding|soca\ ticket\ benefits\ upon\ onboarding|soca\ ticket\ benefit\ after\ onboarding|soca\ ticket\ benefits\ after\ onboarding|soca\ ticket\ benefit\ upon\ acceptance|soca\ ticket\ benefits\ upon\ acceptance|soca\ ticket\ benefit\ on\ acceptance|soca\ ticket\ benefits\ on\ acceptance|a\ soca\ ticket\ benefit\ upon\ hire|the\ soca\ ticket\ benefit\ upon\ hire|soca\-ticket\-benefit\ upon\ hire|soca\-ticket\-benefits\ upon\ hire|soca\ ticket\ benefit\ effective\ immediately|soca\ ticket\ benefits\ effective\ immediately|soca\ ticket\ benefit\ effective\ on\ hire|soca\ ticket\ benefits\ effective\ on\ hire|soca\ ticket\ benefit\ effective\ upon\ hire|soca\ ticket\ benefits\ effective\ upon\ hire|soca\ ticket\ benefit\ starting\ immediately|soca\ ticket\ benefits\ starting\ immediately|soca\ ticket\ benefit\ available\ immediately|soca\ ticket\ benefits\ available\ immediately|soca\ ticket\ benefit\ from\ the\ start|soca\ ticket\ benefits\ from\ the\ start|soca\ ticket\ benefit\ right\ away|soca\ ticket\ benefits\ right\ away|soca\ ticket\ benefit\ on\ day\ one|soca\ ticket\ benefits\ on\ day\ one|soca\ ticket\ benefit\ from\ your\ first\ day|soca\ ticket\ benefits\ from\ your\ first\ day|soca\ ticket\ benefit\ on\ your\ first\ day|soca\ ticket\ benefits\ on\ your\ first\ day|soca\ ticket\ benefit\ from\ your\ start\ date|soca\ ticket\ benefits\ from\ your\ start\ date|soca\ ticket\ benefit\ on\ your\ start\ date|soca\ ticket\ benefits\ on\ your\ start\ date|soca\ ticket\ benefit\ upon\ your\ start\ date|soca\ ticket\ benefits\ upon\ your\ start\ date|soca\ ticket\ benefit\ effective\ day\ one|soca\ ticket\ benefits\ effective\ day\ one|soca\ ticket\ benefit\ starting\ day\ 1|soca\ ticket\ benefits\ starting\ day\ 1|soca\ ticket\ benefit\ from\ the\ first\ day|soca\ ticket\ benefits\ from\ the\ first\ day|a\ soca\ ticket\ benefit\ effective\ immediately|the\ soca\ ticket\ benefit\ effective\ immediately|soca\-ticket\-benefit\ effective\ immediately|soca\-ticket\-benefits\ effective\ immediately|soca\ ticket\ benefit\ on\ request|soca\ ticket\ benefits\ on\ request|soca\ ticket\ benefit\ upon\ request|soca\ ticket\ benefits\ upon\ request|soca\ ticket\ benefit\ by\ request|soca\ ticket\ benefits\ by\ request|soca\ ticket\ benefit\ available\ on\ request|soca\ ticket\ benefits\ available\ on\ request|soca\ ticket\ benefit\ available\ upon\ request|soca\ ticket\ benefits\ available\ upon\ request|soca\ ticket\ benefit\ on\ demand|soca\ ticket\ benefits\ on\ demand|soca\ ticket\ benefit\ upon\ demand|soca\ ticket\ benefits\ upon\ demand|soca\ ticket\ benefit\ by\ demand|soca\ ticket\ benefits\ by\ demand|soca\ ticket\ benefit\ available\ on\ demand|soca\ ticket\ benefits\ available\ on\ demand|soca\ ticket\ benefit\ when\ requested|soca\ ticket\ benefits\ when\ requested|soca\ ticket\ benefit\ if\ requested|soca\ ticket\ benefits\ if\ requested|soca\ ticket\ benefit\ as\ requested|soca\ ticket\ benefits\ as\ requested|soca\ ticket\ benefit\ on\ application|soca\ ticket\ benefits\ on\ application|soca\ ticket\ benefit\ upon\ application|soca\ ticket\ benefits\ upon\ application|soca\ ticket\ benefit\ by\ application|soca\ ticket\ benefits\ by\ application|soca\ ticket\ benefit\ when\ you\ apply|soca\ ticket\ benefits\ when\ you\ apply|a\ soca\ ticket\ benefit\ on\ request|the\ soca\ ticket\ benefit\ on\ request|soca\-ticket\-benefit\ on\ request|soca\-ticket\-benefits\ on\ request|soca\ ticket\ benefit\ tax\-free|soca\ ticket\ benefits\ tax\-free|soca\ ticket\ benefit\ tax\ free|soca\ ticket\ benefits\ tax\ free|soca\ ticket\ benefit\ pre\-tax|soca\ ticket\ benefits\ pre\-tax|soca\ ticket\ benefit\ post\-tax|soca\ ticket\ benefits\ post\-tax|soca\ ticket\ benefit\ after\ tax|soca\ ticket\ benefits\ after\ tax|soca\ ticket\ benefit\ before\ tax|soca\ ticket\ benefits\ before\ tax|soca\ ticket\ benefit\ tax\ exempt|soca\ ticket\ benefits\ tax\ exempt|soca\ ticket\ benefit\ tax\-exempt|soca\ ticket\ benefits\ tax\-exempt|soca\ ticket\ benefit\ grossed\ up|soca\ ticket\ benefits\ grossed\ up|soca\ ticket\ benefit\ net\ of\ tax|soca\ ticket\ benefits\ net\ of\ tax|soca\ ticket\ benefit\ tax\ advantaged|soca\ ticket\ benefits\ tax\ advantaged|soca\ ticket\ benefit\ tax\-advantaged|soca\ ticket\ benefits\ tax\-advantaged|soca\ ticket\ benefit\ with\ tax\ relief|soca\ ticket\ benefits\ with\ tax\ relief|soca\ ticket\ benefit\ including\ tax\ relief|soca\ ticket\ benefits\ including\ tax\ relief|soca\ ticket\ benefit\ tax\ deductible|soca\ ticket\ benefits\ tax\ deductible|soca\ ticket\ benefit\ tax\-deductible|soca\ ticket\ benefits\ tax\-deductible|a\ soca\ ticket\ benefit\ tax\-free|the\ soca\ ticket\ benefit\ tax\-free|soca\-ticket\-benefit\ tax\-free|soca\-ticket\-benefits\ tax\-free|soca\ ticket\ benefit\ paid\ in\ cash|soca\ ticket\ benefits\ paid\ in\ cash|soca\ ticket\ benefit\ paid\ by\ card|soca\ ticket\ benefits\ paid\ by\ card|soca\ ticket\ benefit\ paid\ via\ payroll|soca\ ticket\ benefits\ paid\ via\ payroll|soca\ ticket\ benefit\ in\ cash|soca\ ticket\ benefits\ in\ cash|soca\ ticket\ benefit\ by\ cheque|soca\ ticket\ benefits\ by\ cheque|soca\ ticket\ benefit\ by\ check|soca\ ticket\ benefits\ by\ check|soca\ ticket\ benefit\ via\ bank\ transfer|soca\ ticket\ benefits\ via\ bank\ transfer|soca\ ticket\ benefit\ by\ bank\ transfer|soca\ ticket\ benefits\ by\ bank\ transfer|soca\ ticket\ benefit\ direct\ deposit|soca\ ticket\ benefits\ direct\ deposit|soca\ ticket\ benefit\ in\ advance|soca\ ticket\ benefits\ in\ advance|soca\ ticket\ benefit\ in\ arrears|soca\ ticket\ benefits\ in\ arrears|soca\ ticket\ benefit\ upfront|soca\ ticket\ benefits\ upfront|soca\ ticket\ benefit\ on\ payday|soca\ ticket\ benefits\ on\ payday|soca\ ticket\ benefit\ paid\ monthly|soca\ ticket\ benefits\ paid\ monthly|soca\ ticket\ benefit\ paid\ weekly|soca\ ticket\ benefits\ paid\ weekly|soca\ ticket\ benefit\ paid\ annually|soca\ ticket\ benefits\ paid\ annually|a\ soca\ ticket\ benefit\ paid\ in\ cash|the\ soca\ ticket\ benefit\ paid\ in\ cash|soca\-ticket\-benefit\ paid\ in\ cash|soca\-ticket\-benefits\ paid\ in\ cash|soca\ ticket\ benefit\ subject\ to\ approval|soca\ ticket\ benefits\ subject\ to\ approval|soca\ ticket\ benefit\ upon\ approval|soca\ ticket\ benefits\ upon\ approval|soca\ ticket\ benefit\ after\ approval|soca\ ticket\ benefits\ after\ approval|soca\ ticket\ benefit\ with\ manager\ approval|soca\ ticket\ benefits\ with\ manager\ approval|soca\ ticket\ benefit\ subject\ to\ eligibility|soca\ ticket\ benefits\ subject\ to\ eligibility|soca\ ticket\ benefit\ if\ eligible|soca\ ticket\ benefits\ if\ eligible|soca\ ticket\ benefit\ when\ eligible|soca\ ticket\ benefits\ when\ eligible|soca\ ticket\ benefit\ for\ eligible\ employees|soca\ ticket\ benefits\ for\ eligible\ employees|soca\ ticket\ benefit\ for\ eligible\ staff|soca\ ticket\ benefits\ for\ eligible\ staff|soca\ ticket\ benefit\ while\ supplies\ last|soca\ ticket\ benefits\ while\ supplies\ last|soca\ ticket\ benefit\ limited\ availability|soca\ ticket\ benefits\ limited\ availability|soca\ ticket\ benefit\ first\ come\ first\ served|soca\ ticket\ benefits\ first\ come\ first\ served|soca\ ticket\ benefit\ subject\ to\ change|soca\ ticket\ benefits\ subject\ to\ change|soca\ ticket\ benefit\ may\ change|soca\ ticket\ benefits\ may\ change|soca\ ticket\ benefit\ at\ company\ discretion|soca\ ticket\ benefits\ at\ company\ discretion|soca\ ticket\ benefit\ with\ approval|soca\ ticket\ benefits\ with\ approval|a\ soca\ ticket\ benefit\ subject\ to\ approval|the\ soca\ ticket\ benefit\ subject\ to\ approval|soca\-ticket\-benefit\ subject\ to\ approval|soca\-ticket\-benefits\ subject\ to\ approval|soca\ ticket\ benefit\ via\ payroll|soca\ ticket\ benefits\ via\ payroll|soca\ ticket\ benefit\ through\ payroll|soca\ ticket\ benefits\ through\ payroll|soca\ ticket\ benefit\ enrollment|soca\ ticket\ benefits\ enrollment|soca\ ticket\ benefit\ enrolment|soca\ ticket\ benefits\ enrolment|soca\ ticket\ benefit\ for\ households|soca\ ticket\ benefits\ for\ households|soca\ ticket\ benefit\ \(hybrid\)|soca\ ticket\ benefits\ \(hybrid\)|soca\ ticket\ benefits\ \(remote\)|soca\ ticket\ benefit\ \(onsite\)|soca\ ticket\ benefits\ \(onsite\)|soca\ ticket\ benefit\ payroll\ deduction|soca\ ticket\ benefits\ payroll\ deduction|competitive\ soca\ ticket\ benefit|competitive\ soca\ ticket\ benefits|a\ competitive\ soca\ ticket\ benefit|the\ competitive\ soca\ ticket\ benefit|soca\-ticket\-benefit\ via\ payroll|soca\-ticket\-benefits\ via\ payroll|soca\-ticket\-benefit\ enrollment|soca\-ticket\-benefits\ enrollment|competitive\ soca\-ticket\-benefit|competitive\ soca\-ticket\-benefits|soca\ ticket\ benefit\ via\ direct\ deposit|soca\ ticket\ benefits\ via\ direct\ deposit|soca\ ticket\ benefit\ through\ direct\ deposit|soca\ ticket\ benefits\ through\ direct\ deposit|soca\ ticket\ benefit\ upon\ enrollment|soca\ ticket\ benefits\ upon\ enrollment|soca\ ticket\ benefit\ on\ enrollment|soca\ ticket\ benefits\ on\ enrollment|soca\ ticket\ benefit\ \(full\-time\)|soca\ ticket\ benefits\ \(full\-time\)|soca\ ticket\ benefit\ \(part\-time\)|soca\ ticket\ benefits\ \(part\-time\)|an\ excellent\ soca\ ticket\ benefit|the\ excellent\ soca\ ticket\ benefit|soca\-ticket\-benefit\ via\ direct\ deposit|soca\-ticket\-benefits\ via\ direct\ deposit|soca\-ticket\-benefit\ upon\ enrollment|soca\-ticket\-benefits\ upon\ enrollment|soca\ ticket\ benefit\ for\ union\ members|soca\ ticket\ benefits\ for\ union\ members|soca\ ticket\ benefit\ for\ caregivers|soca\ ticket\ benefits\ for\ caregivers|soca\ ticket\ benefit\ for\ owners|soca\ ticket\ benefits\ for\ owners|soca\ ticket\ benefit\ for\ founders|soca\ ticket\ benefits\ for\ founders|soca\ ticket\ benefit\ for\ coordinators|soca\ ticket\ benefits\ for\ coordinators|soca\ ticket\ benefit\ for\ specialists|soca\ ticket\ benefits\ for\ specialists|soca\ ticket\ benefit\ for\ analysts|soca\ ticket\ benefits\ for\ analysts|soca\ ticket\ benefit\ for\ engineers|soca\ ticket\ benefits\ for\ engineers|soca\ ticket\ benefit\ for\ designers|soca\ ticket\ benefits\ for\ designers|soca\ ticket\ benefit\ for\ developers|soca\ ticket\ benefits\ for\ developers|soca\ ticket\ benefit\ for\ operators|soca\ ticket\ benefits\ for\ operators|soca\ ticket\ benefit\ for\ technicians|soca\ ticket\ benefits\ for\ technicians|soca\ ticket\ benefit\ for\ hourly\ workers|soca\ ticket\ benefits\ for\ hourly\ workers|soca\ ticket\ benefit\ for\ onsite\ workers|soca\ ticket\ benefits\ for\ onsite\ workers|soca\ ticket\ benefit\ is\ available|soca\ ticket\ benefit\ is\ offered|soca\ ticket\ benefits\ are\ available|soca\ ticket\ benefits\ are\ offered|comes\ with\ soca\ ticket\ benefit|comes\ with\ soca\ ticket\ benefits|soca\ ticket\ benefit\ 100\ dollars|soca\ ticket\ benefits\ 100\ dollars|soca\ ticket\ benefit\ \+\ more|soca\ ticket\ benefits\ \+\ more|free\ soca\ ticket\ benefit\ included|free\ soca\ ticket\ benefits\ included|free\ soca\ ticket\ benefit\ provided|free\ soca\ ticket\ benefits\ provided|free\ soca\ ticket\ benefit\ offered|free\ soca\ ticket\ benefits\ offered|free\ soca\ ticket\ benefit\ available|free\ soca\ ticket\ benefits\ available|monthly\ soca\ ticket\ benefit\ included|monthly\ soca\ ticket\ benefits\ included|monthly\ soca\ ticket\ benefit\ provided|monthly\ soca\ ticket\ benefits\ provided|monthly\ soca\ ticket\ benefit\ offered|monthly\ soca\ ticket\ benefits\ offered|monthly\ soca\ ticket\ benefit\ available|monthly\ soca\ ticket\ benefits\ available|soca\ ticket\ benefit\ for\ travel|soca\ ticket\ benefits\ for\ travel|soca\ ticket\ benefit\ for\ gym|soca\ ticket\ benefits\ for\ gym|soca\ ticket\ benefit\ for\ transport|soca\ ticket\ benefits\ for\ transport|soca\ ticket\ benefit\ for\ commuting|soca\ ticket\ benefits\ for\ commuting|soca\ ticket\ benefit\ for\ parking|soca\ ticket\ benefits\ for\ parking|soca\ ticket\ benefit\ for\ meals|soca\ ticket\ benefits\ for\ meals|soca\ ticket\ benefit\ for\ food|soca\ ticket\ benefits\ for\ food|soca\ ticket\ benefit\ for\ health|soca\ ticket\ benefits\ for\ health|soca\ ticket\ benefit\ for\ wellness|soca\ ticket\ benefits\ for\ wellness|soca\ ticket\ benefit\ for\ fitness|soca\ ticket\ benefits\ for\ fitness|soca\ ticket\ benefit\ for\ childcare|soca\ ticket\ benefits\ for\ childcare|soca\ ticket\ benefit\ for\ education|soca\ ticket\ benefits\ for\ education|soca\ ticket\ benefit\ offered\ to\ all|soca\ ticket\ benefits\ offered\ to\ all|soca\ ticket\ benefit\ offered\ to\ everyone|soca\ ticket\ benefits\ offered\ to\ everyone|soca\ ticket\ benefit\ offered\ to\ staff|soca\ ticket\ benefits\ offered\ to\ staff|soca\ ticket\ benefit\ offered\ to\ employees|soca\ ticket\ benefits\ offered\ to\ employees|soca\ ticket\ benefit\ offered\ to\ the\ team|soca\ ticket\ benefits\ offered\ to\ the\ team|soca\ ticket\ benefit\ provided\ to\ team|soca\ ticket\ benefits\ provided\ to\ team|soca\ ticket\ benefit\ provided\ to\ the\ team|soca\ ticket\ benefits\ provided\ to\ the\ team|soca\ ticket\ benefit\ provided\ to\ all|soca\ ticket\ benefits\ provided\ to\ all|soca\ ticket\ benefit\ provided\ to\ everyone|soca\ ticket\ benefits\ provided\ to\ everyone|soca\ ticket\ benefit\ compensation|soca\ ticket\ benefits\ compensation|soca\ ticket\ benefit\ of\ up\ to\ \$50|soca\ ticket\ benefits\ of\ up\ to\ \$50|soca\ ticket\ benefit\ of\ up\ to\ \$100|soca\ ticket\ benefits\ of\ up\ to\ \$100|soca\ ticket\ benefit\ of\ up\ to\ \$200|soca\ ticket\ benefits\ of\ up\ to\ \$200|soca\ ticket\ benefit\ of\ up\ to\ \$250|soca\ ticket\ benefits\ of\ up\ to\ \$250|soca\ ticket\ benefit\ of\ up\ to\ \$500|soca\ ticket\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
