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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurdles\ credit\ benefit|hurdles\ credit\ benefit\ program|hurdles\ credit\ provided\ benefit|hurdles\ credit\ allowance\ benefit|hurdles\ credit\ stipend\ benefit|hurdles\ credit\ coverage\ benefit|hurdles\ credit\ perk\ benefit\ program|hurdles\ credit\ access\ benefit\ program|hurdles\ credit\ benefit\ provided|employee\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ program\ provided|hurdles\ credit\ benefits|hurdles\ credit\ benefit\ included|hurdles\ credit\ benefit\ package|includes\ hurdles\ credit\ benefit|free\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\-program|hurdles\-credit\ benefit\-program|hurdles\ credit\ benefit\ plan|hurdles\ credit\ benefit\ offered|hurdles\ credit\ benefits\ program|hurdles\ credit\-benefit|hurdles\-credit\ benefit|hurdles\-credit\-benefit|hurdles\ credit\-benefit\ program|hurdles\ credit\ benefits\ package|employee\ hurdles\ credit\ benefits|hurdles\ credit\ benefits\ included|hurdles\-credit\ benefits|hurdles\ credit\ benefits\ plan|hurdles\ credit\ benefits\ offered|includes\ hurdles\ credit\ benefits|free\ hurdles\ credit\ benefits|a\ hurdles\ credit\ benefit|the\ hurdles\ credit\ benefit|\(hurdles\ credit\ benefit\)|hurdles\ credit\ benefit\?|hurdles\ credit\ benefit:|hurdles\ credit\ benefits\ program\ provided|hurdles–credit\ benefit|a\ hurdles\ credit\ benefits|the\ hurdles\ credit\ benefits|free\ hurdles\ credit\ benefits\ program|includes\ hurdles\ credit\ benefit\ program|free\ hurdles\ credit\ benefit\ program|hurdles\ credit\ benefit\ available|hurdles\ credit\ benefits\ available|employee\ hurdles\ credit\ benefits\ program|our\ hurdles\ credit\ benefit|with\ hurdles\ credit\ benefit|hurdles\ credit–benefit|hurdles\ credit\ benefit\ for\ employees|hurdles\ credit\ benefits\ for\ employees|hurdles\ credit\ benefit\ for\ all\ employees|hurdles\ credit\ benefit\ for\ staff|hurdles\ credit\ benefits\ for\ staff|hurdles\ credit\ benefit\ for\ all\ staff|hurdles\ credit\ benefits\ for\ all\ staff|hurdles—credit\ benefit|hurdles\ credit—benefit|hurdles—credit\ benefits|hurdles\ credit—benefits|hurdles–credit\ benefits|hurdles\ credit–benefits|hurdles\ credit\-benefits|hurdles\-credit\-benefits|hurdles\ credit\-benefits\ program|hurdles\-credit\ benefits\ program|hurdles\ credit\ benefits\ for\ all\ employees|hurdles\-credit\ benefit\ program|hurdles\-credit\ benefit\ plan|hurdles\-credit\ benefits\ plan|hurdles\ credit\ benefit\ programs|hurdles\ credit\ benefits\ programs|hurdles\ credit\ benefits\-program|hurdles–credit\ benefit\ program|hurdles—credit\ benefit\ program|a\ hurdles\ credit\ benefit\ program|the\ hurdles\ credit\ benefit\ program|a\ hurdles\ credit\ benefits\ program|hurdles–credit–benefit|hurdles–credit–benefits|hurdles—credit—benefit|hurdles\ credit\ benefit\ for\ team|hurdles\ credit\ benefits\ for\ team|hurdles\ credit\ benefit\ for\ the\ team|hurdles\ credit\ benefits\ for\ the\ team|including\ hurdles\ credit\ benefit|including\ hurdles\ credit\ benefits|includes\ a\ hurdles\ credit\ benefit|includes\ the\ hurdles\ credit\ benefit|including\ a\ hurdles\ credit\ benefit|including\ the\ hurdles\ credit\ benefit|your\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ packages|hurdles\ credit\ benefit\ plans|hurdles\ credit\ benefits\ packages|hurdles\ credit\ benefits\ plans|hurdles\ credit\ benefit\ for\ everyone|hurdles\ credit\ benefits\ for\ everyone|hurdles\ credit\ benefit\ for\ members|hurdles\ credit\ benefit\ for\ workers|hurdles—credit—benefits|hurdles\ credit\ benefit\ for\ team\ members|hurdles\ credit\ benefits\ for\ team\ members|hurdles\ credit\ benefit\ for\ colleagues|hurdles\ credit\ benefits\ for\ colleagues|hurdles\ credit\ benefit\ for\ teammates|hurdles\ credit\ benefits\ for\ teammates|hurdles\ credit\ benefits\ for\ workers|hurdles\ credit\ benefit\ for\ all\ workers|hurdles\ credit\ benefit\ for\ personnel|hurdles\ credit\ benefits\ for\ personnel|hurdles\ credit\ benefits\ for\ all\ workers|hurdles\ credit\ benefit\ for\ all\ teammates|hurdles\ credit\ benefit\ for\ all\ personnel|hurdles\ credit\ benefits\ for\ all\ members|hurdles\ credit\ benefit\ for\ all\ members|hurdles\ credit\ benefit\ program\ for\ employees|hurdles\ credit\ benefits\ program\ for\ employees|hurdles\ credit\ benefit\ plan\ for\ staff|hurdles\ credit\ benefits\ plan\ for\ staff|hurdles\ credit\ benefit\ program\ for\ staff|hurdles\ credit\ benefit\ plan\ for\ employees|hurdles\ credit\ benefits\ program\ for\ staff|hurdles\ credit\ benefits\ plan\ for\ employees|hurdles\ credit\ benefit\ for\ our\ staff|hurdles\ credit\ benefits\ for\ our\ staff|hurdles\ credit\ benefit\ for\ our\ team|hurdles\ credit\ benefits\ for\ our\ team|hurdles\ credit\ benefit\ for\ our\ employees|employee\ hurdles\ credit\ benefit\ program|employee\ hurdles\ credit\ benefit\ plan|employees\ hurdles\ credit\ benefit\ program|staff\ hurdles\ credit\ benefit\ program|monthly\ hurdles\ credit\ benefit|monthly\ hurdles\ credit\ benefits|monthly\ hurdles\ credit\ benefit\ program|monthly\ hurdles\ credit\ benefits\ program|monthly\ hurdles\ credit\ benefit\ plan|monthly\ hurdles\ credit\ benefits\ plan|free\ hurdles\ credit\ benefit\ plan|free\ hurdles\ credit\ benefits\ plan|hurdles\ credit\ benefit\ plan\ provided|hurdles\ credit\ benefits\ plan\ provided|hurdles\ credit\ benefit\ package\ provided|our\ hurdles\ credit\ benefits|hurdles\-credit\ benefit\ for\ staff|hurdles\-credit\ benefits\ for\ staff|hurdles\-credit\ benefit\ for\ employees|hurdles\-credit\ benefit\ for\ team|hurdles\-credit\ benefit\ for\ all\ employees|hurdles\-credit\ benefit\ for\ all\ staff|hurdles\ credit\ benefit\ for\ contractors|hurdles\ credit\ benefits\ for\ contractors|hurdles\ credit\ benefit\ scheme|hurdles\ credit\ benefits\ scheme|a\ hurdles\-credit\-benefit|a\ hurdles\-credit\ benefit|a\ hurdles\ credit\-benefit|the\ hurdles\-credit\-benefit|the\ hurdles\-credit\ benefits|the\ hurdles\ credit\-benefits|the\ hurdles\-credit\-benefits|hurdles\-credit\ benefits\ programs|hurdles\-credit\-benefits\ programs|hurdles\ credit\-benefits\ programs|annual\ hurdles\ credit\ benefit|annual\ hurdles\ credit\ benefits|annual\ hurdles\ credit\ benefit\ program|annual\ hurdles\ credit\ benefit\ plan|hurdles\ credit\ benefit\ for\ interns|hurdles\ credit\ benefits\ for\ interns|hurdles\ credit\ benefit\ program\ for\ interns|generous\ hurdles\ credit\ benefit|generous\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ for\ you|hurdles\ credit\ benefits\ for\ you|with\ a\ hurdles\ credit\ benefit|with\ a\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ program\ for\ team|hurdles\ credit\ benefits\ program\ for\ team|hurdles\ credit\ benefit\ plan\ for\ team|hurdles\ credit\ benefits\ plan\ for\ team|hurdles\ credit\ benefit\ program\ for\ the\ team|hurdles\ credit\ benefit\ plan\ for\ the\ team|hurdles\ credit\ benefit\ program\ for\ our\ team|hurdles\ credit\ benefit\ plan\ for\ our\ team|hurdles\ credit\ benefit\ package\ for\ team|hurdles\ credit\ benefits\ package\ for\ team|hurdles\ credit\ benefit\ programs\ for\ team|hurdles\ credit\ benefit\ plans\ for\ team|hurdles\ credit\ benefit\ for\ new\ hires|hurdles\ credit\ benefits\ for\ new\ hires|hurdles\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hurdles\ credit\ benefit|quarterly\ hurdles\ credit\ benefits|quarterly\ hurdles\ credit\ benefit\ program|quarterly\ hurdles\ credit\ benefit\ plan|hurdles\ credits\ benefit|hurdles\ credits\ benefits|hurdles\ credit\ benefit\ monthly|hurdles\ credit\ benefits\ monthly|wellness\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\.\.\.|hurdles\ credit\ benefit\ program\ for\ all\ employees|hurdles\ credit\ benefit\ plan\ for\ all\ staff|hurdles\ credit\ benefit\ package\ for\ employees|hurdles\ credit\ benefit\ program\ for\ contractors|hurdles\ credit\ benefit\ scheme\ for\ employees|hurdles\ credit\ benefit\ for\ all\ team\ members|hurdles\ credit\ benefit\ available\ for\ employees|hurdles\ credit\ benefit\ included\ for\ staff|hurdles\ credit\ benefit\ stipend|hurdles\ credit\ benefit\ of\ \$100|hurdles\ credit\ benefits\ program\ for\ all\ employees|hurdles\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurdles\ credit\ benefit|free\ monthly\ hurdles\ credit\ benefits|monthly\ free\ hurdles\ credit\ benefit|free\ weekly\ hurdles\ credit\ benefit|free\ annual\ hurdles\ credit\ benefit|free\ quarterly\ hurdles\ credit\ benefit|weekly\ hurdles\ credit\ benefit|weekly\ hurdles\ credit\ benefits|daily\ hurdles\ credit\ benefit|daily\ hurdles\ credit\ benefits|generous\ hurdles\ credit\ benefit\ program|generous\ hurdles\ credit\ benefits\ program|generous\ hurdles\ credit\ benefit\ plan|generous\ hurdles\ credit\ benefit\ package|monthly\ hurdles\ credit\ benefit\ package|monthly\ hurdles\ credit\ benefits\ package|annual\ hurdles\ credit\ benefit\ package|quarterly\ hurdles\ credit\ benefit\ package|weekly\ hurdles\ credit\ benefit\ package|monthly\ hurdles\ credit\ stipend\ benefit|hurdles\ credit\ benefit\ entitlement|hurdles\ credit\ benefits\ entitlement|hurdles\ credit\ benefit\ offer|hurdles\ credit\ benefits\ offer|hurdles\ credit\ benefit\ perk|hurdles\ credit\ benefits\ perk|hurdles\ credit\ benefit\ available\ for\ staff|hurdles\ credit\ benefit\ \(included\)|hurdles\ credit\ benefits\ \(included\)|free\ hurdles\ credit\ benefit\ for\ staff|free\ hurdles\ credit\ benefits\ for\ staff|free\ hurdles\ credit\ benefit\ for\ employees|free\ hurdles\ credit\ benefits\ for\ employees|free\ hurdles\ credit\ benefit\ for\ team|free\ hurdles\ credit\ benefit\ for\ all\ staff|free\ hurdles\ credit\ benefit\ for\ our\ staff|free\ hurdles\ credit\ benefit\ for\ our\ team|our\ hurdles\ credit\ benefit\ program|our\ hurdles\ credit\ benefits\ program|our\ hurdles\ credit\ benefit\ plan|our\ hurdles\ credit\ benefits\ plan|our\ hurdles\ credit\ benefit\ package|our\ hurdles\ credit\ benefits\ package|your\ hurdles\ credit\ benefit\ program|your\ hurdles\ credit\ benefit\ plan|hurdles\ credit\ benefit\ for\ remote\ staff|hurdles\ credit\ benefits\ for\ remote\ staff|hurdles\ credit\ benefit\ for\ remote\ employees|hurdles\ credit\ benefits\ for\ remote\ employees|hurdles\ credit\ benefit\ for\ remote\ team|hurdles\ credit\ benefit\ for\ remote\ workers|hurdles\ credit\ benefit\ for\ remote\ team\ members|remote\ hurdles\ credit\ benefit|remote\ hurdles\ credit\ benefits|remote\ hurdles\ credit\ benefit\ program|hurdles\ credit\ benefit\ for\ hybrid\ staff|hurdles\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ for\ on\-site\ staff|staff\ hurdles\ credit\ benefit|staff\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ schemes|hurdles\ credit\ benefits\ schemes|hurdles\ credit\ benefit\ of\ \$50|hurdles\ credit\ benefits\ of\ \$50|hurdles\ credit\ benefit\ of\ \$25|hurdles\ credit\ benefit\ of\ \$200|monthly\ free\ hurdles\ credit\ benefits|free\ monthly\ hurdles\ credit\ benefit\ program|with\ hurdles\ credit\ benefits|with\ the\ hurdles\ credit\ benefit|with\ the\ hurdles\ credit\ benefits|our\ hurdles\ credit\ benefit\ for\ staff|our\ hurdles\ credit\ benefits\ for\ staff|our\ hurdles\ credit\ benefit\ for\ employees|our\ hurdles\ credit\ benefit\ for\ team|your\ hurdles\ credit\ benefit\ for\ staff|hurdles\ credit\ benefits\ provided|hurdles\ credit\ benefit\ provided\ for\ staff|weekly\ hurdles\ credit\ benefit\ program|weekly\ hurdles\ credit\ benefits\ program|weekly\ hurdles\ credit\ benefit\ plan|daily\ hurdles\ credit\ benefit\ program|hurdles\ credit\ benefit\ for\ part\-timers|hurdles\ credit\ benefits\ for\ part\-timers|hurdles\ credit\ benefit\ for\ part\-time\ staff|hurdles\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hurdles\ credit\ benefit|complimentary\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ for\ vendors|hurdles\ credit\ benefits\ for\ vendors|hurdles\ credit\ benefit\ onsite|hurdles\ credit\ benefits\ onsite|hurdles\ credit\ benefit\ on\-site|hurdles\ credit\ benefit\ for\ seasonal\ staff|hurdles\ credit\ benefits\ for\ seasonal\ staff|hurdles\ credit\ benefit\ for\ temporary\ staff|hurdles\ credit\ benefits\ for\ temporary\ staff|hurdles\ credit\ benefit\ for\ contract\ staff|hurdles\ credit\ benefits\ for\ contract\ staff|hurdles\ credit\ benefits\ for\ on\-site\ staff|hurdles\ credit\ benefits\ for\ on\-site\ employees|hurdles\ credit\ benefits\ for\ hybrid\ staff|hurdles\ credit\ benefits\ for\ hybrid\ employees|hurdles\ credit\ benefit\ for\ hybrid\ team|hurdles\ credit\ benefits\ for\ hybrid\ team|hurdles\ credit\ benefits\ for\ remote\ workers|hurdles\ credit\ benefit\ for\ on\-site\ team|hurdles\ credit\ benefits\ for\ on\-site\ team|hurdles\ credit\ benefit\ for\ on\-site\ workers|hurdles\ credit\ benefits\ for\ on\-site\ workers|hurdles\ credit\ benefit\ included\ for\ everyone|hurdles\ credit\ benefits\ included\ for\ everyone|hurdles\ credit\ benefit\ \(free\)|hurdles\ credit\ benefits\ \(free\)|hurdles\ credit\ benefit\ for\ seasonal\ employees|hurdles\ credit\ benefit\ for\ temporary\ employees|seasonal\ hurdles\ credit\ benefit|temporary\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ for\ seasonal\ workers|hurdles\ credit\ benefits\ for\ seasonal\ workers|hurdles\ credit\ benefit\ for\ contract\ workers|hurdles\ credit\ benefits\ for\ contract\ workers|hurdles\ credit\ benefit\ for\ hybrid\ workers|hurdles\ credit\ benefits\ for\ hybrid\ workers|hurdles\ credit\ benefit\ options|hurdles\ credit\ benefits\ options|hurdles\ credit\ benefit\ option|hurdles\ credit\ benefit\ for\ volunteers|hurdles\ credit\ benefits\ for\ volunteers|hurdles\ credit\ benefits\?|hurdles\ credit\ benefits:|hurdles\ credit\ benefits\.|hurdles\ credit\ benefits!|hurdles\ credit\ benefits\)|hurdles\ credit\ benefit\ included\ for\ all|employees\ hurdles\ credit\ benefit|employees\ hurdles\ credit\ benefits|a\ hurdles\ credit\ benefit\ for\ employees|a\ hurdles\ credit\ benefit\ for\ staff|the\ hurdles\ credit\ benefit\ for\ employees|the\ hurdles\ credit\ benefit\ for\ staff|hurdles\ credit\ benefit\ for\ the\ whole\ team|hurdles\ credit\ benefits\ for\ the\ whole\ team|hurdles\ credit\ benefit\ for\ everybody|hurdles\ credit\ benefits\ for\ everybody|paid\ hurdles\ credit\ benefit|paid\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ reimbursement|hurdles\ credit\ benefits\ reimbursement|hurdles\ credit\ benefit\ for\ new\ staff|hurdles\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hurdles\ credit\ benefit|includes\ generous\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ for\ new\ employees|hurdles\ credit\ benefits\ for\ new\ employees|hurdles\ credit\ benefit\ for\ all|hurdles\ credit\ benefits\ for\ all|hurdles\ credit\ benefit\ for\ the\ staff|hurdles\ credit\ benefits\ for\ the\ staff|hurdles\ credit\ benefit\ for\ the\ employees|hurdles\ credit\ benefits\ for\ the\ employees|hurdles\ credit\ benefit\ for\ people|hurdles\ credit\ benefits\ for\ people|hurdles\ credit\ benefit\ for\ the\ office|hurdles\ credit\ benefits\ for\ the\ office|offers\ hurdles\ credit\ benefit|offers\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ at\ no\ cost|hurdles\ credit\ benefits\ at\ no\ cost|hurdles\ credit\ benefit\ annually|hurdles\ credit\ benefits\ annually|hurdles\ credit\ benefit\ yearly|hurdles\ credit\ benefits\ yearly|hurdles\ credit\ benefit\ for\ staff\ members|hurdles\ credit\ benefits\ for\ staff\ members|hurdles\ credit\ benefit\ of\ \$75|hurdles\ credit\ benefit\ of\ \$150|hurdles\ credit\ benefit\ of\ \$1000|yearly\ hurdles\ credit\ benefit|yearly\ hurdles\ credit\ benefits|we\ offer\ a\ hurdles\ credit\ benefit|we\ offer\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ applies|hurdles\ credit\ benefits\ apply|hurdles\ credit\ benefit\ eligibility|hurdles\ credit\ benefits\ eligibility|hurdles\ credit\ benefit\ for\ freelancers|hurdles\ credit\ benefits\ for\ freelancers|hurdles\ credit\ benefit\ for\ gig\ workers|hurdles\ credit\ benefit\ for\ shift\ workers|hurdles\ credit\ benefit\ for\ night\ staff|hurdles\ credit\ benefit\ for\ weekend\ staff|hurdles\ credit\ benefit\ for\ hourly\ staff|hurdles\ credit\ benefit\ for\ managers|hurdles\ credit\ benefit\ for\ directors|hurdles\ credit\ benefit\ for\ drivers|hurdles\ credit\ benefit\ for\ nurses|hurdles\ credit\ benefit\ for\ trainees|hurdles\ credit\ benefit\ for\ part\-time\ workers|hurdles\ credit\ benefits\ for\ part\-time\ workers|hurdles\ credit\ benefit\ for\ full\-time\ workers|hurdles\ credit\ benefits\ for\ full\-time\ workers|hurdles\ credit\ benefit\ for\ our\ contractors|hurdles\ credit\ benefits\ for\ our\ contractors|hurdles\ credit\ benefit\ of\ \$250|hurdles\ credit\ benefit\ of\ \$300|hurdles\ credit\ benefit\ worth\ \$100|hurdles\ credit\ benefit\ worth\ \$500|hurdles\ credit\ benefit\ up\ to\ \$100|hurdles\ credit\ benefits\ up\ to\ \$100|hurdles\ credit\ benefit\ \(monthly\)|hurdles\ credit\ benefits\ \(monthly\)|hurdles\ credit\ benefit\ \(remote\)|hurdles\ credit\ benefit\ \(for\ employees\)|hurdles\ credit\ benefit\ subsidy|hurdles\ credit\ benefit\ discount|hurdles\ credit\ benefit\ voucher|subsidized\ hurdles\ credit\ benefit|subsidized\ hurdles\ credit\ benefits|company\ hurdles\ credit\ benefit|company\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ –\ program|hurdles\ credit\ benefit\ –\ included|hurdles\ credit\ benefit!!|hurdles\ credit\ benefits!!|hurdles\ credit\ benefit!\?|hurdles\ credit\ benefit\ for\ students|hurdles\ credit\ benefits\ for\ students|hurdles\ credit\ benefit\ for\ learners|hurdles\ credit\ benefits\ for\ learners|hurdles\ credit\ benefit\ for\ pupils|hurdles\ credit\ benefit\ for\ teachers|hurdles\ credit\ benefit\ for\ parents|hurdles\ credit\ benefit\ for\ graduates|hurdles\ credit\ benefit\ for\ alumni|hurdles\ credit\ benefit\ for\ a\ student|student\ hurdles\ credit\ benefit|student\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ credit|hurdles\ credit\ benefits\ credit|hurdles\ credit\ benefit\ credits|hurdles\ credit\ benefit\ worth\ \$250|hurdles\ credit\ benefits\ worth\ \$250|hurdles\ credit\ benefit\ worth\ \$50|hurdles\ credit\ benefit\ worth\ \$200|hurdles\ credit\ benefit\ worth\ \$75|hurdles\ credit\ benefit\ worth\ \$150|hurdles\ credit\ benefit\ of\ \$500|hurdles\ credit\ benefits\ of\ \$500|hurdles\ credit\ benefit\ up\ to\ \$250|hurdles\ credit\ benefits\ up\ to\ \$250|hurdles\ credit\ benefit\ allowance|hurdles\ credit\ benefits\ allowance|hurdles\ credit\ benefit\ cashback|hurdles\ credit\ benefit\ rebate|hurdles\ credit\ benefit\ refund|hurdles\ credit\ benefit\-programs|hurdles\ credit\ benefits\-programs|hurdles\ credit\ benefit\-plans|hurdles\ credit\ benefit\-packages|hurdles\ credit\ benefit–program|hurdles\ credit\ benefit–programs|hurdles\ credit\ benefit–plan|hurdles\ credit\ benefit–plans|hurdles\ credit\ benefit–package|hurdles\ credit\ benefit–packages|hurdles\ credit\ benefits–program|hurdles\ credit\ benefits–programs|hurdles\ credit\ benefit—program|hurdles\ credit\ benefit—programs|hurdles\ credit\ benefit—plan|hurdles\ credit\ benefit—package|hurdles\ credit\ benefit\ \(staff\)|hurdles\ credit\ benefits\ \(staff\)|hurdles\ credit\ benefit\ \(employees\)|hurdles\ credit\ benefit\ \(team\)|hurdles\ credit\ benefit\ \(all\ staff\)|hurdles\ credit\ benefit\ \(everyone\)|hurdles\ credit\ benefit\ \(for\ staff\)|no\ hurdles\ credit\ benefit|no\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ policy|hurdles\ credit\ benefits\ policy|hurdles\ credit\ benefit\ policies|hurdles\ credit\ benefits–plan|hurdles\ credit\ benefits–plans|hurdles\ credit\ benefits–package|hurdles\ credit\ benefits–packages|hurdles\ credit\ benefits—program|hurdles\ credit\ benefits—programs|hurdles\ credit\ benefits—plan|hurdles\ credit\ benefits—plans|hurdles\ credit\ benefits—package|hurdles\ credit\ benefits—packages|hurdles\ credit\ benefit—plans|hurdles\ credit\ benefit—packages|hurdles\ credit\ benefit\-perk|hurdles\ credit\ benefit\-perks|hurdles\ credit\ benefits\-perk|hurdles\ credit\ benefit\-scheme|hurdles\ credit\ benefit\-schemes|hurdles\ credit\ benefit\-option|hurdles\ credit\ benefit\-options|hurdles\ credit\ benefit\-policy|hurdles\ credit\ benefit\-policies|hurdles\ credit\ benefit\-entitlement|hurdles\ credit\ benefit\-reimbursement|hurdles\ credit\ benefit\-stipend|hurdles\ credit\ benefit\-allowance|a\ hurdles\ credit\ benefit\ plan|a\ hurdles\ credit\ benefit\ plans|a\ hurdles\ credit\ benefit\ package|a\ hurdles\ credit\ benefit\ packages|a\ hurdles\ credit\ benefits\ plan|a\ hurdles\ credit\ benefits\ package|a\ hurdles\ credit\ benefit\ perk|a\ hurdles\ credit\ benefit\ scheme|a\ hurdles\ credit\ benefit\ policy|the\ hurdles\ credit\ benefit\ plan|the\ hurdles\ credit\ benefit\ package|the\ hurdles\ credit\ benefits\ plan|the\ hurdles\ credit\ benefits\ package|the\ hurdles\ credit\ benefit\ perk|the\ hurdles\ credit\ benefit\ scheme|hurdles\ credit\ benefit\ today|hurdles\ credit\ benefits\ today|hurdles\ credit\ benefit\ now|hurdles\ credit\ benefits\ now|hurdles\ credit\ benefit\ plan\ today|hurdles\ credit\ benefit\ program\ today|hurdles\ credit\ benefit\ of\ \$400|hurdles\ credit\ benefits\ of\ \$400|hurdles\ credit\ benefit\ worth\ \$400|hurdles\ credit\ benefits\ worth\ \$400|hurdles\ credit\ benefit\ up\ to\ \$400|hurdles\ credit\ benefits\ up\ to\ \$400|hurdles\ credit\ benefit\ of\ \$600|hurdles\ credit\ benefits\ of\ \$600|hurdles\ credit\ benefit\ worth\ \$600|hurdles\ credit\ benefits\ worth\ \$600|hurdles\ credit\ benefit\ up\ to\ \$600|hurdles\ credit\ benefits\ up\ to\ \$600|hurdles\ credit\ benefit\ of\ \$800|hurdles\ credit\ benefits\ of\ \$800|hurdles\ credit\ benefit\ worth\ \$800|hurdles\ credit\ benefits\ worth\ \$800|hurdles\ credit\ benefit\ up\ to\ \$800|hurdles\ credit\ benefits\ up\ to\ \$800|hurdles\ credit\ benefit\ for\ dads|hurdles\ credit\ benefits\ for\ dads|hurdles\ credit\ benefit\ for\ fathers|hurdles\ credit\ benefits\ for\ fathers|hurdles\ credit\ benefits\ for\ parents|hurdles\ credit\ benefit\ for\ crew|hurdles\ credit\ benefits\ for\ crew|hurdles\ credit\ benefit\ for\ aides|hurdles\ credit\ benefits\ for\ aides|hurdles\ credit\ benefit\ for\ temps|hurdles\ credit\ benefits\ for\ temps|hurdles\ credit\ benefit\ for\ helpers|hurdles\ credit\ benefits\ for\ helpers|hurdles\ credit\ benefit\ for\ apprentices|hurdles\ credit\ benefits\ for\ apprentices|hurdles\ credit\ benefit\ for\ applicants|hurdles\ credit\ benefits\ for\ applicants|hurdles\ credit\ benefit\ for\ candidates|hurdles\ credit\ benefits\ for\ candidates|hurdles\ credit\ benefit\ for\ executives|hurdles\ credit\ benefits\ for\ executives|hurdles\ credit\ benefit\ bonus|hurdles\ credit\ benefits\ bonus|hurdles\ credit\ benefit\ grant|hurdles\ credit\ benefits\ grant|hurdles\ credit\ benefit\ points|hurdles\ credit\ benefits\ points|hurdles\ credit\ benefit\ reward|hurdles\ credit\ benefits\ reward|hurdles\ credit\ benefit\ coverage|hurdles\ credit\ benefits\ coverage|hurdles\ credit\ benefit\ fund|hurdles\ credit\ benefits\ fund|hurdles\ credit\ benefit\ support|hurdles\ credit\ benefits\ support|additional\ hurdles\ credit\ benefit|additional\ hurdles\ credit\ benefits|extra\ hurdles\ credit\ benefit|extra\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ \$400|hurdles\ credit\ benefits\ \$400|hurdles\ credit\ benefit\ \$600|hurdles\ credit\ benefits\ \$600|hurdles\ credit\ benefit\ \$800|hurdles\ credit\ benefits\ \$800|hurdles\ credit\ benefit\ \$900|hurdles\ credit\ benefits\ \$900|hurdles\ credit\ benefit\ of\ \$900|hurdles\ credit\ benefits\ of\ \$900|hurdles\ credit\ benefit\ worth\ \$900|hurdles\ credit\ benefits\ worth\ \$900|hurdles\ credit\ benefit\ up\ to\ \$900|hurdles\ credit\ benefits\ up\ to\ \$900|hurdles\ credit\ benefit\ for\ moms|hurdles\ credit\ benefits\ for\ moms|hurdles\ credit\ benefit\ for\ mothers|hurdles\ credit\ benefits\ for\ mothers|hurdles\ credit\ benefit\ for\ kids|hurdles\ credit\ benefits\ for\ kids|hurdles\ credit\ benefit\ for\ children|hurdles\ credit\ benefits\ for\ children|hurdles\ credit\ benefit\ for\ seniors|hurdles\ credit\ benefits\ for\ seniors|hurdles\ credit\ benefit\ for\ retirees|hurdles\ credit\ benefits\ for\ retirees|hurdles\ credit\ benefit\ for\ veterans|hurdles\ credit\ benefits\ for\ veterans|hurdles\ credit\ benefit\ for\ spouses|hurdles\ credit\ benefits\ for\ spouses|hurdles\ credit\ benefit\ for\ partners|hurdles\ credit\ benefits\ for\ partners|hurdles\ credit\ benefit\ for\ families|hurdles\ credit\ benefits\ for\ families|hurdles\ credit\ benefit\ for\ dependents|hurdles\ credit\ benefits\ for\ dependents|hurdles\ credit\ benefit\ card|hurdles\ credit\ benefits\ card|hurdles\ credit\ benefit\ pass|hurdles\ credit\ benefits\ pass|hurdles\ credit\ benefit\ access|hurdles\ credit\ benefits\ access|hurdles\ credit\ benefit\ entry|hurdles\ credit\ benefits\ entry|hurdles\ credit\ benefit\ \$1000|hurdles\ credit\ benefits\ \$1000|hurdles\ credit\ benefit\ worth\ \$1000|hurdles\ credit\ benefits\ worth\ \$1000|hurdles\ credit\ benefit\ up\ to\ \$1000|hurdles\ credit\ benefits\ up\ to\ \$1000|hurdles\ credit\ benefit\ \$125|hurdles\ credit\ benefits\ \$125|hurdles\ credit\ benefit\ \$175|hurdles\ credit\ benefits\ \$175|hurdles\ credit\ benefit\ for\ grandparents|hurdles\ credit\ benefits\ for\ grandparents|hurdles\ credit\ benefit\ for\ toddlers|hurdles\ credit\ benefits\ for\ toddlers|hurdles\ credit\ benefit\ for\ infants|hurdles\ credit\ benefits\ for\ infants|hurdles\ credit\ benefit\ for\ babies|hurdles\ credit\ benefits\ for\ babies|hurdles\ credit\ benefit\ for\ teens|hurdles\ credit\ benefits\ for\ teens|hurdles\ credit\ benefit\ for\ teenagers|hurdles\ credit\ benefits\ for\ teenagers|hurdles\ credit\ benefit\ for\ adults|hurdles\ credit\ benefits\ for\ adults|hurdles\ credit\ benefit\ for\ women|hurdles\ credit\ benefits\ for\ women|hurdles\ credit\ benefit\ for\ men|hurdles\ credit\ benefits\ for\ men|hurdles\ credit\ benefit\ for\ girls|hurdles\ credit\ benefits\ for\ girls|hurdles\ credit\ benefit\ for\ boys|hurdles\ credit\ benefits\ for\ boys|hurdles\ credit\ benefit\ ticket|hurdles\ credit\ benefits\ ticket|hurdles\ credit\ benefits\ voucher|hurdles\ credit\ benefit\ membership|hurdles\ credit\ benefits\ membership|hurdles\ credit\ benefit\ subscription|hurdles\ credit\ benefits\ subscription|hurdles\ credit\ benefit\ \$1500|hurdles\ credit\ benefits\ \$1500|hurdles\ credit\ benefit\ worth\ \$1500|hurdles\ credit\ benefits\ worth\ \$1500|hurdles\ credit\ benefit\ up\ to\ \$1500|hurdles\ credit\ benefits\ up\ to\ \$1500|hurdles\ credit\ benefit\ \$225|hurdles\ credit\ benefits\ \$225|hurdles\ credit\ benefit\ \$275|hurdles\ credit\ benefits\ \$275|hurdles\ credit\ benefit\ is\ included|hurdles\ credit\ benefits\ are\ included|hurdles\ credit\ benefit\ is\ provided|hurdles\ credit\ benefits\ are\ provided|hurdles\ credit\ benefit\ \-\ included|hurdles\ credit\ benefits\ \-\ included|hurdles\ credit\ benefit\ \-\ provided|hurdles\ credit\ benefits\ \-\ provided|a\ monthly\ hurdles\ credit\ benefit|a\ monthly\ hurdles\ credit\ benefits|the\ monthly\ hurdles\ credit\ benefit|hurdles\ credit\ benefit\ per\ month|hurdles\ credit\ benefits\ per\ month|hurdles\ credit\ benefit\ per\ year|hurdles\ credit\ benefits\ per\ year|hurdles\ credit\ benefit\ \(worth\ \$100\)|hurdles\ credit\ benefits\ \(worth\ \$100\)|hurdles\ credit\ benefit\ \&\ more|hurdles\ credit\ benefits\ \&\ more|hurdles\ credit\ benefit\ from\ day\ one|hurdles\ credit\ benefits\ from\ day\ one|hurdles\ credit\ benefit\ for\ every\ employee|hurdles\ credit\ benefits\ for\ every\ employee|hurdles\ credit\ benefit\ for\ each\ employee|hurdles\ credit\ benefits\ for\ each\ employee|hurdles\ credit\ benefit\ for\ every\ worker|hurdles\ credit\ benefits\ for\ every\ worker|hurdles\ credit\ benefit\ for\ each\ worker|hurdles\ credit\ benefits\ for\ each\ worker|hurdles\ credit\ benefit\ for\ employee|hurdles\ credit\ benefits\ for\ employee|hurdles\ credit\ benefit\ for\ worker|hurdles\ credit\ benefits\ for\ worker|hurdles\ credit\ benefit\ for\ all\ the\ staff|hurdles\ credit\ benefits\ for\ all\ the\ staff|hurdles\ credit\ benefit\ for\ all\ the\ employees|hurdles\ credit\ benefits\ for\ all\ the\ employees|hurdles\ credit\ benefit\ perks|hurdles\ credit\ benefits\ perks|hurdles\ credit\ benefit\ weekly|hurdles\ credit\ benefits\ weekly|hurdles\ credit\ benefit\ \$700|hurdles\ credit\ benefits\ \$700|hurdles\ credit\ benefit\ \$500|hurdles\ credit\ benefits\ \$500|hurdles\ credit\ benefit\ worth\ \$950|hurdles\ credit\ benefits\ worth\ \$950|hurdles\ credit\ benefit\ worth\ \$700|hurdles\ credit\ benefits\ worth\ \$700|hurdles\ credit\ benefit\ up\ to\ \$700|hurdles\ credit\ benefits\ up\ to\ \$700|hurdles\ credit\ benefit\ for\ sons|hurdles\ credit\ benefits\ for\ sons|hurdles\ credit\ benefit\ for\ daughters|hurdles\ credit\ benefits\ for\ daughters|hurdles\ credit\ benefit\ for\ siblings|hurdles\ credit\ benefits\ for\ siblings|hurdles\ credit\ benefit\ for\ brothers|hurdles\ credit\ benefits\ for\ brothers|hurdles\ credit\ benefit\ for\ sisters|hurdles\ credit\ benefits\ for\ sisters|hurdles\ credit\ benefit\ for\ husbands|hurdles\ credit\ benefits\ for\ husbands|hurdles\ credit\ benefit\ for\ wives|hurdles\ credit\ benefits\ for\ wives|hurdles\ credit\ benefit\ for\ grandchildren|hurdles\ credit\ benefits\ for\ grandchildren|hurdles\ credit\ benefit\ for\ nieces|hurdles\ credit\ benefits\ for\ nieces|hurdles\ credit\ benefit\ for\ nephews|hurdles\ credit\ benefits\ for\ nephews|hurdles\ credit\ benefit\ for\ uncles|hurdles\ credit\ benefits\ for\ uncles|hurdles\ credit\ benefit\ for\ aunts|hurdles\ credit\ benefits\ for\ aunts|hurdles\ credit\ benefit\ for\ cousins|hurdles\ credit\ benefits\ for\ cousins|hurdles\ credit\ benefit\ wallet|hurdles\ credit\ benefits\ wallet|hurdles\ credit\ benefit\ gift|hurdles\ credit\ benefits\ gift|hurdles\ credit\ benefit\ coupon|hurdles\ credit\ benefits\ coupon|hurdles\ credit\ benefit\ deal|hurdles\ credit\ benefits\ deal|hurdles\ credit\ benefit\ credit\ card|hurdles\ credit\ benefits\ credit\ card|hurdles\ credit\ benefit\ gift\ card|hurdles\ credit\ benefits\ gift\ card|hurdles\ credit\ benefit\ \$2000|hurdles\ credit\ benefits\ \$2000|hurdles\ credit\ benefit\ worth\ \$2000|hurdles\ credit\ benefits\ worth\ \$2000|hurdles\ credit\ benefit\ up\ to\ \$2000|hurdles\ credit\ benefits\ up\ to\ \$2000|hurdles\ credit\ benefit\ \$325|hurdles\ credit\ benefits\ \$325|hurdles\ credit\ benefit\ \$375|hurdles\ credit\ benefits\ \$375|hurdles\ credit\ benefit…|hurdles\ credit\ benefits…|hurdles\ credit\ benefit\ …|hurdles\ credit\ benefits\ …|hurdles\ credit\ benefit\-|hurdles\ credit\ benefits\-|hurdles\ credit\ benefit\ \-|hurdles\ credit\ benefits\ \-|hurdles\ credit\ benefit–|hurdles\ credit\ benefits–|hurdles\ credit\ benefit—|hurdles\ credit\ benefits—|hurdles\ credit\ benefit\ wallet\ for\ employees|hurdles\ credit\ benefits\ wallet\ for\ employees|hurdles\ credit\ benefit\ wallet\ for\ staff|hurdles\ credit\ benefits\ wallet\ for\ staff|hurdles\ credit\ benefit\ for\ in\-laws|hurdles\ credit\ benefits\ for\ in\-laws|hurdles\ credit\ benefit\ for\ stepchildren|hurdles\ credit\ benefits\ for\ stepchildren|hurdles\ credit\ benefit\ for\ stepkids|hurdles\ credit\ benefits\ for\ stepkids|hurdles\ credit\ benefit\ for\ foster\ children|hurdles\ credit\ benefits\ for\ foster\ children|hurdles\ credit\ benefit\ for\ adopted\ children|hurdles\ credit\ benefits\ for\ adopted\ children|hurdles\ credit\ benefit\ for\ godchildren|hurdles\ credit\ benefits\ for\ godchildren|hurdles\ credit\ benefit\ for\ grandsons|hurdles\ credit\ benefits\ for\ grandsons|hurdles\ credit\ benefit\ for\ granddaughters|hurdles\ credit\ benefits\ for\ granddaughters|hurdles\ credit\ benefit\ for\ great\-grandchildren|hurdles\ credit\ benefits\ for\ great\-grandchildren|hurdles\ credit\ benefit\ for\ parents\-in\-law|hurdles\ credit\ benefits\ for\ parents\-in\-law|hurdles\ credit\ benefit\ for\ mothers\-in\-law|hurdles\ credit\ benefits\ for\ mothers\-in\-law|hurdles\ credit\ benefit\ for\ fathers\-in\-law|hurdles\ credit\ benefits\ for\ fathers\-in\-law|hurdles\ credit\ benefit\ for\ sisters\-in\-law|hurdles\ credit\ benefits\ for\ sisters\-in\-law|hurdles\ credit\ benefit\ for\ brothers\-in\-law|hurdles\ credit\ benefits\ for\ brothers\-in\-law|hurdles\ credit\ benefit\ check|hurdles\ credit\ benefits\ check|hurdles\ credit\ benefit\ payout|hurdles\ credit\ benefits\ payout|hurdles\ credit\ benefit\ app|hurdles\ credit\ benefits\ app|hurdles\ credit\ benefit\ portal|hurdles\ credit\ benefits\ portal|hurdles\ credit\ benefit\ account|hurdles\ credit\ benefits\ account|hurdles\ credit\ benefit\ balance|hurdles\ credit\ benefits\ balance|hurdles\ credit\ benefit\ \$2500|hurdles\ credit\ benefits\ \$2500|hurdles\ credit\ benefit\ worth\ \$2500|hurdles\ credit\ benefits\ worth\ \$2500|hurdles\ credit\ benefit\ up\ to\ \$2500|hurdles\ credit\ benefits\ up\ to\ \$2500|hurdles\ credit\ benefit\ \$100|hurdles\ credit\ benefits\ \$100|hurdles\ credit\ benefit\ \$425|hurdles\ credit\ benefits\ \$425|hurdles\ credit\ benefit\ \$475|hurdles\ credit\ benefits\ \$475|hurdles\ credit\ benefit\ each\ month|hurdles\ credit\ benefits\ each\ month|hurdles\ credit\ benefit\ every\ month|hurdles\ credit\ benefits\ every\ month|hurdles\ credit\ benefit\ each\ year|hurdles\ credit\ benefits\ each\ year|hurdles\ credit\ benefit\ every\ year|hurdles\ credit\ benefits\ every\ year|hurdles\ credit\ benefit\ each\ week|hurdles\ credit\ benefits\ each\ week|hurdles\ credit\ benefit\ every\ week|hurdles\ credit\ benefits\ every\ week|hurdles\ credit\ benefit\ each\ day|hurdles\ credit\ benefits\ each\ day|hurdles\ credit\ benefit\ every\ day|hurdles\ credit\ benefits\ every\ day|hurdles\ credit\ benefit\ per\ week|hurdles\ credit\ benefits\ per\ week|hurdles\ credit\ benefit\ per\ day|hurdles\ credit\ benefits\ per\ day|hurdles\ credit\ benefit;|hurdles\ credit\ benefits;|hurdles\ credit\ benefit,|hurdles\ credit\ benefits,|hurdles\ credit\ benefit\ check\ for\ employees|hurdles\ credit\ benefits\ check\ for\ employees|hurdles\ credit\ benefit\ account\ for\ staff|hurdles\ credit\ benefits\ account\ for\ staff|free\ hurdles\ credit\ benefits\ for\ all\ staff|free\ hurdles\ credit\ benefit\ for\ all\ employees|free\ hurdles\ credit\ benefits\ for\ all\ employees|free\ hurdles\ credit\ benefits\ for\ team|free\ hurdles\ credit\ benefit\ for\ volunteers|free\ hurdles\ credit\ benefits\ for\ volunteers|free\ hurdles\ credit\ benefit\ for\ workers|free\ hurdles\ credit\ benefits\ for\ workers|free\ hurdles\ credit\ benefit\ for\ everyone|free\ hurdles\ credit\ benefits\ for\ everyone|free\ hurdles\ credit\ benefit\ for\ team\ members|free\ hurdles\ credit\ benefits\ for\ team\ members|free\ hurdles\ credit\ benefit\ for\ colleagues|free\ hurdles\ credit\ benefits\ for\ colleagues|includes\ hurdles\ credit\ benefit\ for\ staff|includes\ hurdles\ credit\ benefits\ for\ staff|includes\ hurdles\ credit\ benefit\ for\ employees|includes\ hurdles\ credit\ benefits\ for\ employees|includes\ hurdles\ credit\ benefit\ for\ all\ staff|includes\ hurdles\ credit\ benefits\ for\ all\ staff|includes\ hurdles\ credit\ benefit\ for\ all\ employees|includes\ hurdles\ credit\ benefits\ for\ all\ employees|includes\ hurdles\ credit\ benefit\ for\ team|includes\ hurdles\ credit\ benefits\ for\ team|includes\ hurdles\ credit\ benefit\ for\ volunteers|includes\ hurdles\ credit\ benefits\ for\ volunteers|includes\ hurdles\ credit\ benefit\ for\ workers|includes\ hurdles\ credit\ benefits\ for\ workers|includes\ hurdles\ credit\ benefit\ for\ everyone|includes\ hurdles\ credit\ benefits\ for\ everyone|includes\ hurdles\ credit\ benefit\ for\ team\ members|includes\ hurdles\ credit\ benefits\ for\ team\ members|includes\ hurdles\ credit\ benefit\ for\ colleagues|includes\ hurdles\ credit\ benefits\ for\ colleagues|with\ hurdles\ credit\ benefit\ for\ staff|with\ hurdles\ credit\ benefits\ for\ staff|with\ hurdles\ credit\ benefit\ for\ employees|with\ hurdles\ credit\ benefits\ for\ employees|with\ hurdles\ credit\ benefit\ for\ all\ staff|with\ hurdles\ credit\ benefits\ for\ all\ staff|with\ hurdles\ credit\ benefit\ for\ all\ employees|with\ hurdles\ credit\ benefits\ for\ all\ employees|with\ hurdles\ credit\ benefit\ for\ team|with\ hurdles\ credit\ benefits\ for\ team|with\ hurdles\ credit\ benefit\ for\ volunteers|with\ hurdles\ credit\ benefits\ for\ volunteers|with\ hurdles\ credit\ benefit\ for\ workers|with\ hurdles\ credit\ benefits\ for\ workers|with\ hurdles\ credit\ benefit\ for\ everyone|with\ hurdles\ credit\ benefits\ for\ everyone|with\ hurdles\ credit\ benefit\ for\ team\ members|with\ hurdles\ credit\ benefits\ for\ team\ members|with\ hurdles\ credit\ benefit\ for\ colleagues|with\ hurdles\ credit\ benefits\ for\ colleagues|our\ hurdles\ credit\ benefits\ for\ employees|our\ hurdles\ credit\ benefit\ for\ all\ staff|our\ hurdles\ credit\ benefits\ for\ all\ staff|our\ hurdles\ credit\ benefit\ for\ all\ employees|our\ hurdles\ credit\ benefits\ for\ all\ employees|our\ hurdles\ credit\ benefits\ for\ team|our\ hurdles\ credit\ benefit\ for\ volunteers|our\ hurdles\ credit\ benefits\ for\ volunteers|our\ hurdles\ credit\ benefit\ for\ workers|our\ hurdles\ credit\ benefits\ for\ workers|our\ hurdles\ credit\ benefit\ for\ everyone|our\ hurdles\ credit\ benefits\ for\ everyone|our\ hurdles\ credit\ benefit\ for\ team\ members|our\ hurdles\ credit\ benefits\ for\ team\ members|our\ hurdles\ credit\ benefit\ for\ colleagues|our\ hurdles\ credit\ benefits\ for\ colleagues|your\ hurdles\ credit\ benefits\ for\ staff|your\ hurdles\ credit\ benefit\ for\ employees|your\ hurdles\ credit\ benefits\ for\ employees|your\ hurdles\ credit\ benefit\ for\ all\ staff|your\ hurdles\ credit\ benefits\ for\ all\ staff|your\ hurdles\ credit\ benefit\ for\ all\ employees|your\ hurdles\ credit\ benefits\ for\ all\ employees|your\ hurdles\ credit\ benefit\ for\ team|your\ hurdles\ credit\ benefits\ for\ team|your\ hurdles\ credit\ benefit\ for\ volunteers|your\ hurdles\ credit\ benefits\ for\ volunteers|your\ hurdles\ credit\ benefit\ for\ workers|your\ hurdles\ credit\ benefits\ for\ workers|your\ hurdles\ credit\ benefit\ for\ everyone|your\ hurdles\ credit\ benefits\ for\ everyone|your\ hurdles\ credit\ benefit\ for\ team\ members|your\ hurdles\ credit\ benefits\ for\ team\ members|your\ hurdles\ credit\ benefit\ for\ colleagues|your\ hurdles\ credit\ benefits\ for\ colleagues|hurdles\ credit\ benefit\ for\ widows|hurdles\ credit\ benefits\ for\ widows|hurdles\ credit\ benefit\ for\ widowers|hurdles\ credit\ benefits\ for\ widowers|hurdles\ credit\ benefit\ for\ orphans|hurdles\ credit\ benefits\ for\ orphans|hurdles\ credit\ benefit\ for\ foster\ parents|hurdles\ credit\ benefits\ for\ foster\ parents|hurdles\ credit\ benefit\ for\ single\ parents|hurdles\ credit\ benefits\ for\ single\ parents|hurdles\ credit\ benefit\ for\ new\ parents|hurdles\ credit\ benefits\ for\ new\ parents|hurdles\ credit\ benefit\ for\ expecting\ mothers|hurdles\ credit\ benefits\ for\ expecting\ mothers|hurdles\ credit\ benefit\ for\ pregnant\ women|hurdles\ credit\ benefits\ for\ pregnant\ women|hurdles\ credit\ benefit\ helpline|hurdles\ credit\ benefits\ helpline|hurdles\ credit\ benefit\ hotline|hurdles\ credit\ benefits\ hotline|hurdles\ credit\ benefit\ center|hurdles\ credit\ benefits\ center|hurdles\ credit\ benefit\ centre|hurdles\ credit\ benefits\ centre|hurdles\ credit\ benefit\ office|hurdles\ credit\ benefits\ office|hurdles\ credit\ benefit\ desk|hurdles\ credit\ benefits\ desk|hurdles\ credit\ benefit\ line|hurdles\ credit\ benefits\ line|hurdles\ credit\ benefit\ \$3000|hurdles\ credit\ benefits\ \$3000|hurdles\ credit\ benefit\ worth\ \$3000|hurdles\ credit\ benefits\ worth\ \$3000|hurdles\ credit\ benefit\ up\ to\ \$3000|hurdles\ credit\ benefits\ up\ to\ \$3000|hurdles\ credit\ benefit\ \$525|hurdles\ credit\ benefits\ \$525|hurdles\ credit\ benefit\ \$575|hurdles\ credit\ benefits\ \$575|hurdles\ credit\ benefit\ twice\ a\ month|hurdles\ credit\ benefits\ twice\ a\ month|hurdles\ credit\ benefit\ twice\ a\ year|hurdles\ credit\ benefits\ twice\ a\ year|hurdles\ credit\ benefit\ once\ a\ month|hurdles\ credit\ benefits\ once\ a\ month|hurdles\ credit\ benefit\ once\ a\ year|hurdles\ credit\ benefits\ once\ a\ year|hurdles\ credit\ benefit\.\.|hurdles\ credit\ benefits\.\.|free\ hurdles\-credit\ benefit|free\ hurdles\-credit\ benefits|includes\ hurdles\-credit\ benefit|includes\ hurdles\-credit\ benefits|with\ hurdles\-credit\ benefit|with\ hurdles\-credit\ benefits|our\ hurdles\-credit\ benefit|our\ hurdles\-credit\ benefits|your\ hurdles\-credit\ benefit|your\ hurdles\-credit\ benefits|a\ hurdles\-credit\ benefits|the\ hurdles\-credit\ benefit|monthly\ hurdles\-credit\ benefit|monthly\ hurdles\-credit\ benefits|annual\ hurdles\-credit\ benefit|annual\ hurdles\-credit\ benefits|generous\ hurdles\-credit\ benefit|generous\ hurdles\-credit\ benefits|paid\ hurdles\-credit\ benefit|paid\ hurdles\-credit\ benefits|hurdles\-credit\ benefits\ for\ employees|hurdles\-credit\ benefits\ for\ all\ staff|hurdles\-credit\ benefits\ for\ all\ employees|hurdles\-credit\ benefits\ for\ team|hurdles\-credit\ benefit\ for\ volunteers|hurdles\-credit\ benefits\ for\ volunteers|hurdles\-credit\ benefit\ for\ workers|hurdles\-credit\ benefits\ for\ workers|hurdles\-credit\ benefit\ for\ everyone|hurdles\-credit\ benefits\ for\ everyone|hurdles\-credit\ benefit\ for\ team\ members|hurdles\-credit\ benefits\ for\ team\ members|hurdles\-credit\ benefit\ for\ colleagues|hurdles\-credit\ benefits\ for\ colleagues|hurdles\-credit\ benefit\ for\ contractors|hurdles\-credit\ benefits\ for\ contractors|hurdles\-credit\ benefit\ for\ interns|hurdles\-credit\ benefits\ for\ interns|hurdles\-credit\ benefit\ package|hurdles\-credit\ benefits\ package|hurdles\-credit\ benefit\ scheme|hurdles\-credit\ benefits\ scheme|hurdles\-credit\ benefit\ policy|hurdles\-credit\ benefits\ policy|hurdles\-credit\ benefit\ perk|hurdles\-credit\ benefits\ perk|hurdles\-credit\ benefit\ options|hurdles\-credit\ benefits\ options|hurdles\ credit\ benefit\ \$3500|hurdles\ credit\ benefits\ \$3500|hurdles\ credit\ benefit\ worth\ \$3500|hurdles\ credit\ benefits\ worth\ \$3500|hurdles\ credit\ benefit\ up\ to\ \$3500|hurdles\ credit\ benefits\ up\ to\ \$3500|hurdles\ credit\ benefit\ \$625|hurdles\ credit\ benefits\ \$625|hurdles\ credit\ benefit\ \$675|hurdles\ credit\ benefits\ \$675|hurdles\ credit\ benefit\ for\ stepparents|hurdles\ credit\ benefits\ for\ stepparents|hurdles\ credit\ benefit\ for\ stepmothers|hurdles\ credit\ benefits\ for\ stepmothers|hurdles\ credit\ benefit\ for\ stepfathers|hurdles\ credit\ benefits\ for\ stepfathers|hurdles\ credit\ benefit\ for\ godparents|hurdles\ credit\ benefits\ for\ godparents|hurdles\ credit\ benefit\ for\ godmothers|hurdles\ credit\ benefits\ for\ godmothers|hurdles\ credit\ benefit\ for\ godfathers|hurdles\ credit\ benefits\ for\ godfathers|hurdles\ credit\ benefit\ for\ boyfriends|hurdles\ credit\ benefits\ for\ boyfriends|hurdles\ credit\ benefit\ for\ girlfriends|hurdles\ credit\ benefits\ for\ girlfriends|hurdles\ credit\ benefit\ marketplace|hurdles\ credit\ benefits\ marketplace|hurdles\ credit\ benefit\ store|hurdles\ credit\ benefits\ store|hurdles\ credit\ benefit\ shop|hurdles\ credit\ benefits\ shop|hurdles\ credit\ benefit\ catalog|hurdles\ credit\ benefits\ catalog|hurdles\ credit\ benefit\ catalogue|hurdles\ credit\ benefits\ catalogue|hurdles\ credit\ benefit\ directory|hurdles\ credit\ benefits\ directory|hurdles\ credit\ benefit\ guide|hurdles\ credit\ benefits\ guide|hurdles\ credit\ benefit\ handbook|hurdles\ credit\ benefits\ handbook|hurdles\ credit\ benefit\ every\ other\ month|hurdles\ credit\ benefits\ every\ other\ month|hurdles\ credit\ benefit\ every\ other\ year|hurdles\ credit\ benefits\ every\ other\ year|hurdles\ credit\ benefit\ every\ other\ week|hurdles\ credit\ benefits\ every\ other\ week|hurdles\ credit\ benefit\ twice\ weekly|hurdles\ credit\ benefits\ twice\ weekly|hurdles\ credit\ benefit\ twice\ monthly|hurdles\ credit\ benefits\ twice\ monthly|hurdles\ credit\ benefit\ twice\ yearly|hurdles\ credit\ benefits\ twice\ yearly|hurdles\ credit\ benefit\ once\ weekly|hurdles\ credit\ benefits\ once\ weekly|hurdles\ credit\ benefits\.\.\.|"hurdles\ credit\ benefit"|"hurdles\ credit\ benefits"|'hurdles\ credit\ benefit'|'hurdles\ credit\ benefits'|“hurdles\ credit\ benefit”|“hurdles\ credit\ benefits”|‘hurdles\ credit\ benefit’|‘hurdles\ credit\ benefits’|\[hurdles\ credit\ benefit\]|\[hurdles\ credit\ benefits\]|\{hurdles\ credit\ benefit\}|\{hurdles\ credit\ benefits\}|«hurdles\ credit\ benefit»|«hurdles\ credit\ benefits»|\(hurdles\ credit\ benefit|\(hurdles\ credit\ benefits|\[hurdles\ credit\ benefit|\[hurdles\ credit\ benefits|hurdles​\ credit\ benefit|hurdles​\ credit\ benefits|hurdles\ credit\ bene​fit|hurdles\ credit\ bene​fits|hurdles‌\ credit\ benefit|hurdles‌\ credit\ benefits|hurdles\ credit\ bene‌fit|hurdles\ credit\ bene‌fits|hurdles‍\ credit\ benefit|hurdles‍\ credit\ benefits|hurdles\ credit\ bene‍fit|hurdles\ credit\ bene‍fits|hurdles­\ credit\ benefit|hurdles­\ credit\ benefits|hurdles\ credit\ bene­fit|hurdles\ credit\ bene­fits|hurdles⁠\ credit\ benefit|hurdles⁠\ credit\ benefits|hurdles\ credit\ bene⁠fit|hurdles\ credit\ bene⁠fits|hurdles﻿\ credit\ benefit|hurdles﻿\ credit\ benefits|hurdles\ credit\ bene﻿fit|hurdles\ credit\ bene﻿fits|hurdles\ credit\ benefit\ \&\ perks|hurdles\ credit\ benefits\ \&\ perks|hurdles\ credit\ benefit\ \+\ perks|hurdles\ credit\ benefits\ \+\ perks|hurdles\ credit\ benefit\ \&\ benefits|hurdles\ credit\ benefits\ \&\ benefits|hurdles\ credit\ benefit\ \+\ benefits|hurdles\ credit\ benefits\ \+\ benefits|hurdles\ credit\ benefit\ \&\ extras|hurdles\ credit\ benefits\ \&\ extras|hurdles\ credit\ benefit\ \+\ extras|hurdles\ credit\ benefits\ \+\ extras|plus\ hurdles\ credit\ benefit|plus\ hurdles\ credit\ benefits|plus\ hurdles\ credit\ benefit\ program|plus\ hurdles\ credit\ benefits\ program|also\ hurdles\ credit\ benefit|also\ hurdles\ credit\ benefits|also\ hurdles\ credit\ benefit\ program|also\ hurdles\ credit\ benefits\ program|our\ hurdles\ credit\ benefit\ scheme|our\ hurdles\ credit\ benefits\ scheme|our\ hurdles\ credit\ benefit\ perk|our\ hurdles\ credit\ benefits\ perk|your\ hurdles\ credit\ benefits\ program|your\ hurdles\ credit\ benefits\ plan|your\ hurdles\ credit\ benefit\ package|your\ hurdles\ credit\ benefits\ package|your\ hurdles\ credit\ benefit\ scheme|your\ hurdles\ credit\ benefits\ scheme|your\ hurdles\ credit\ benefit\ perk|your\ hurdles\ credit\ benefits\ perk|the\ hurdles\ credit\ benefits\ program|the\ hurdles\ credit\ benefits\ scheme|the\ hurdles\ credit\ benefits\ perk|a\ hurdles\ credit\ benefits\ scheme|a\ hurdles\ credit\ benefits\ perk|free\ hurdles\ credit\ benefit\ package|free\ hurdles\ credit\ benefits\ package|free\ hurdles\ credit\ benefit\ scheme|free\ hurdles\ credit\ benefits\ scheme|free\ hurdles\ credit\ benefit\ perk|free\ hurdles\ credit\ benefits\ perk|staff\ hurdles\ credit\ benefits\ program|staff\ hurdles\ credit\ benefit\ plan|staff\ hurdles\ credit\ benefits\ plan|staff\ hurdles\ credit\ benefit\ package|staff\ hurdles\ credit\ benefits\ package|staff\ hurdles\ credit\ benefit\ scheme|staff\ hurdles\ credit\ benefits\ scheme|staff\ hurdles\ credit\ benefit\ perk|staff\ hurdles\ credit\ benefits\ perk|employee\ hurdles\ credit\ benefits\ plan|employee\ hurdles\ credit\ benefit\ package|employee\ hurdles\ credit\ benefits\ package|employee\ hurdles\ credit\ benefit\ scheme|employee\ hurdles\ credit\ benefits\ scheme|employee\ hurdles\ credit\ benefit\ perk|employee\ hurdles\ credit\ benefits\ perk|monthly\ hurdles\ credit\ benefit\ scheme|monthly\ hurdles\ credit\ benefits\ scheme|monthly\ hurdles\ credit\ benefit\ perk|monthly\ hurdles\ credit\ benefits\ perk|annual\ hurdles\ credit\ benefits\ program|annual\ hurdles\ credit\ benefits\ plan|annual\ hurdles\ credit\ benefits\ package|annual\ hurdles\ credit\ benefit\ scheme|annual\ hurdles\ credit\ benefits\ scheme|annual\ hurdles\ credit\ benefit\ perk|annual\ hurdles\ credit\ benefits\ perk|generous\ hurdles\ credit\ benefits\ plan|generous\ hurdles\ credit\ benefits\ package|generous\ hurdles\ credit\ benefit\ scheme|generous\ hurdles\ credit\ benefits\ scheme|generous\ hurdles\ credit\ benefit\ perk|generous\ hurdles\ credit\ benefits\ perk|paid\ hurdles\ credit\ benefit\ program|paid\ hurdles\ credit\ benefits\ program|paid\ hurdles\ credit\ benefit\ plan|paid\ hurdles\ credit\ benefits\ plan|paid\ hurdles\ credit\ benefit\ package|paid\ hurdles\ credit\ benefits\ package|paid\ hurdles\ credit\ benefit\ scheme|paid\ hurdles\ credit\ benefits\ scheme|paid\ hurdles\ credit\ benefit\ perk|paid\ hurdles\ credit\ benefits\ perk|includes\ hurdles\ credit\ benefits\ program|includes\ hurdles\ credit\ benefit\ plan|includes\ hurdles\ credit\ benefits\ plan|includes\ hurdles\ credit\ benefit\ package|includes\ hurdles\ credit\ benefits\ package|includes\ hurdles\ credit\ benefit\ scheme|includes\ hurdles\ credit\ benefits\ scheme|includes\ hurdles\ credit\ benefit\ perk|includes\ hurdles\ credit\ benefits\ perk|with\ hurdles\ credit\ benefit\ program|with\ hurdles\ credit\ benefits\ program|with\ hurdles\ credit\ benefit\ plan|with\ hurdles\ credit\ benefits\ plan|with\ hurdles\ credit\ benefit\ package|with\ hurdles\ credit\ benefits\ package|with\ hurdles\ credit\ benefit\ scheme|with\ hurdles\ credit\ benefits\ scheme|with\ hurdles\ credit\ benefit\ perk|with\ hurdles\ credit\ benefits\ perk|hurdles\ credit\ benefit\ for\ fiances|hurdles\ credit\ benefits\ for\ fiances|hurdles\ credit\ benefit\ for\ fiancees|hurdles\ credit\ benefits\ for\ fiancees|hurdles\ credit\ benefit\ for\ roommates|hurdles\ credit\ benefits\ for\ roommates|hurdles\ credit\ benefit\ for\ housemates|hurdles\ credit\ benefits\ for\ housemates|hurdles\ credit\ benefit\ for\ neighbors|hurdles\ credit\ benefits\ for\ neighbors|hurdles\ credit\ benefit\ for\ neighbours|hurdles\ credit\ benefits\ for\ neighbours|hurdles\ credit\ benefit\ for\ guests|hurdles\ credit\ benefits\ for\ guests|hurdles\ credit\ benefit\ for\ visitors|hurdles\ credit\ benefits\ for\ visitors|hurdles\ credit\ benefit\ lounge|hurdles\ credit\ benefits\ lounge|hurdles\ credit\ benefit\ room|hurdles\ credit\ benefits\ room|hurdles\ credit\ benefit\ space|hurdles\ credit\ benefits\ space|hurdles\ credit\ benefit\ area|hurdles\ credit\ benefits\ area|hurdles\ credit\ benefit\ zone|hurdles\ credit\ benefits\ zone|hurdles\ credit\ benefit\ corner|hurdles\ credit\ benefits\ corner|hurdles\ credit\ benefit\ hub|hurdles\ credit\ benefits\ hub|hurdles\ credit\ benefit\ club|hurdles\ credit\ benefits\ club|hurdles\ credit\ benefit\ \$4000|hurdles\ credit\ benefits\ \$4000|hurdles\ credit\ benefit\ worth\ \$4000|hurdles\ credit\ benefits\ worth\ \$4000|hurdles\ credit\ benefit\ up\ to\ \$4000|hurdles\ credit\ benefits\ up\ to\ \$4000|hurdles\ credit\ benefit\ \$725|hurdles\ credit\ benefits\ \$725|hurdles\ credit\ benefit\ \$775|hurdles\ credit\ benefits\ \$775|hurdles\ credit\ benefit\ every\ fortnight|hurdles\ credit\ benefits\ every\ fortnight|hurdles\ credit\ benefit\ fortnightly|hurdles\ credit\ benefits\ fortnightly|hurdles\ credit\ benefit\ biweekly|hurdles\ credit\ benefits\ biweekly|hurdles\ credit\ benefit\ every\ two\ weeks|hurdles\ credit\ benefits\ every\ two\ weeks|hurdles\ credit\ benefit\ every\ two\ months|hurdles\ credit\ benefits\ every\ two\ months|hurdles\ credit\ benefit\~|hurdles\ credit\ benefits\~|hurdles\ credit\ benefit\*|hurdles\ credit\ benefits\*|hurdles\ credit\ benefit\ for\ landlords|hurdles\ credit\ benefits\ for\ landlords|hurdles\ credit\ benefit\ for\ landladies|hurdles\ credit\ benefits\ for\ landladies|hurdles\ credit\ benefit\ for\ tenants|hurdles\ credit\ benefits\ for\ tenants|hurdles\ credit\ benefit\ for\ renters|hurdles\ credit\ benefits\ for\ renters|hurdles\ credit\ benefit\ for\ homeowners|hurdles\ credit\ benefits\ for\ homeowners|hurdles\ credit\ benefit\ for\ residents|hurdles\ credit\ benefits\ for\ residents|hurdles\ credit\ benefit\ for\ occupants|hurdles\ credit\ benefits\ for\ occupants|hurdles\ credit\ benefit\ for\ dwellers|hurdles\ credit\ benefits\ for\ dwellers|hurdles\ credit\ benefit\ for\ lodgers|hurdles\ credit\ benefits\ for\ lodgers|hurdles\ credit\ benefit\ for\ boarders|hurdles\ credit\ benefits\ for\ boarders|hurdles\ credit\ benefit\ arena|hurdles\ credit\ benefits\ arena|hurdles\ credit\ benefit\ stadium|hurdles\ credit\ benefits\ stadium|hurdles\ credit\ benefit\ venue|hurdles\ credit\ benefits\ venue|hurdles\ credit\ benefit\ campus|hurdles\ credit\ benefits\ campus|hurdles\ credit\ benefit\ facility|hurdles\ credit\ benefits\ facility|hurdles\ credit\ benefit\ complex|hurdles\ credit\ benefits\ complex|hurdles\ credit\ benefit\ pavilion|hurdles\ credit\ benefits\ pavilion|hurdles\ credit\ benefit\ terrace|hurdles\ credit\ benefits\ terrace|hurdles\ credit\ benefit\ balcony|hurdles\ credit\ benefits\ balcony|hurdles\ credit\ benefit\ deck|hurdles\ credit\ benefits\ deck|hurdles\ credit\ benefit\ patio|hurdles\ credit\ benefits\ patio|hurdles\ credit\ benefit\ \$4500|hurdles\ credit\ benefits\ \$4500|hurdles\ credit\ benefit\ worth\ \$4500|hurdles\ credit\ benefits\ worth\ \$4500|hurdles\ credit\ benefit\ up\ to\ \$4500|hurdles\ credit\ benefits\ up\ to\ \$4500|hurdles\ credit\ benefit\ \$825|hurdles\ credit\ benefits\ \$825|hurdles\ credit\ benefit\ \$875|hurdles\ credit\ benefits\ \$875|hurdles\ credit\ benefit\ each\ quarter|hurdles\ credit\ benefits\ each\ quarter|hurdles\ credit\ benefit\ per\ quarter|hurdles\ credit\ benefits\ per\ quarter|hurdles\ credit\ benefit\ every\ semester|hurdles\ credit\ benefits\ every\ semester|hurdles\ credit\ benefit\ each\ semester|hurdles\ credit\ benefits\ each\ semester|hurdles\ credit\ benefit\ per\ semester|hurdles\ credit\ benefits\ per\ semester|hurdles\ credit\ benefit\ every\ trimester|hurdles\ credit\ benefits\ every\ trimester|hurdles\ credit\ benefit\^|hurdles\ credit\ benefits\^|hurdles\ credit\ benefit\#|hurdles\ credit\ benefits\#|hurdles\ credit\ benefit@|hurdles\ credit\ benefits@|•hurdles\ credit\ benefit|•hurdles\ credit\ benefits|\*\ hurdles\ credit\ benefit|\*\ hurdles\ credit\ benefits|>\ hurdles\ credit\ benefit|>\ hurdles\ credit\ benefits|—\ hurdles\ credit\ benefit|—\ hurdles\ credit\ benefits|–\ hurdles\ credit\ benefit|–\ hurdles\ credit\ benefits|enjoy\ hurdles\ credit\ benefit|enjoy\ hurdles\ credit\ benefits|enjoy\ hurdles\ credit\ benefit\ program|enjoy\ hurdles\ credit\ benefits\ program|get\ hurdles\ credit\ benefit|get\ hurdles\ credit\ benefits|get\ hurdles\ credit\ benefit\ program|get\ hurdles\ credit\ benefits\ program|receive\ hurdles\ credit\ benefit|receive\ hurdles\ credit\ benefits|receive\ hurdles\ credit\ benefit\ program|receive\ hurdles\ credit\ benefits\ program|offering\ hurdles\ credit\ benefit|offering\ hurdles\ credit\ benefits|offering\ hurdles\ credit\ benefit\ program|offering\ hurdles\ credit\ benefits\ program|providing\ hurdles\ credit\ benefit|providing\ hurdles\ credit\ benefits|providing\ hurdles\ credit\ benefit\ program|providing\ hurdles\ credit\ benefits\ program|featuring\ hurdles\ credit\ benefit|featuring\ hurdles\ credit\ benefits|featuring\ hurdles\ credit\ benefit\ program|featuring\ hurdles\ credit\ benefits\ program|hurdles\ credit\ benefit\ \&\ rewards|hurdles\ credit\ benefits\ \&\ rewards|hurdles\ credit\ benefit\ \+\ rewards|hurdles\ credit\ benefits\ \+\ rewards|hurdles\ credit\ benefit\ \&\ savings|hurdles\ credit\ benefits\ \&\ savings|hurdles\ credit\ benefit\ \+\ savings|hurdles\ credit\ benefits\ \+\ savings|hurdles\ credit\ benefit\ \&\ discounts|hurdles\ credit\ benefits\ \&\ discounts|hurdles\ credit\ benefit\ \+\ discounts|hurdles\ credit\ benefits\ \+\ discounts|‹hurdles\ credit\ benefit›|‹hurdles\ credit\ benefits›|„hurdles\ credit\ benefit“|„hurdles\ credit\ benefits“|〈hurdles\ credit\ benefit〉|〈hurdles\ credit\ benefits〉|​hurdles\ credit\ benefit|​hurdles\ credit\ benefits|hurdles\ credit\ benefit​|hurdles\ credit\ benefits​|⁠hurdles\ credit\ benefit|⁠hurdles\ credit\ benefits|hurdles\ credit\ benefit⁠|hurdles\ credit\ benefits⁠|﻿hurdles\ credit\ benefit|﻿hurdles\ credit\ benefits|hurdles\ credit\ benefit﻿|hurdles\ credit\ benefits﻿|great\ hurdles\ credit\ benefit|great\ hurdles\ credit\ benefits|great\ hurdles\ credit\ benefit\ program|discounted\ hurdles\ credit\ benefit|discounted\ hurdles\ credit\ benefits|discounted\ hurdles\ credit\ benefit\ program|employer\-paid\ hurdles\ credit\ benefit|employer\-paid\ hurdles\ credit\ benefits|employer\-paid\ hurdles\ credit\ benefit\ program|company\-paid\ hurdles\ credit\ benefit|company\-paid\ hurdles\ credit\ benefits|company\-paid\ hurdles\ credit\ benefit\ program|exclusive\ hurdles\ credit\ benefit|exclusive\ hurdles\ credit\ benefits|exclusive\ hurdles\ credit\ benefit\ program|premium\ hurdles\ credit\ benefit|premium\ hurdles\ credit\ benefits|premium\ hurdles\ credit\ benefit\ program|hurdles\ credit\ benefit\ after\ probation|hurdles\ credit\ benefits\ after\ probation|hurdles\ credit\ benefit\ for\ part\-time\ employees|hurdles\ credit\ benefits\ for\ part\-time\ employees|hurdles\ credit\ benefit\ for\ full\-time\ employees|hurdles\ credit\ benefits\ for\ full\-time\ employees|hurdles\ credit\ benefit\?\?|hurdles\ credit\ benefits\?\?|hurdles\ credit\ benefits!\?|hurdles\ credit\ benefit\ for\ customers|hurdles\ credit\ benefits\ for\ customers|hurdles\ credit\ benefit\ for\ clients|hurdles\ credit\ benefits\ for\ clients|hurdles\ credit\ benefits\ for\ members|hurdles\ credit\ benefit\ for\ subscribers|hurdles\ credit\ benefits\ for\ subscribers|hurdles\ credit\ benefit\ for\ patrons|hurdles\ credit\ benefits\ for\ patrons|hurdles\ credit\ benefit\ for\ shoppers|hurdles\ credit\ benefits\ for\ shoppers|hurdles\ credit\ benefit\ for\ buyers|hurdles\ credit\ benefits\ for\ buyers|hurdles\ credit\ benefit\ for\ users|hurdles\ credit\ benefits\ for\ users|hurdles\ credit\ benefit\ studio|hurdles\ credit\ benefits\ studio|hurdles\ credit\ benefit\ gymnasium|hurdles\ credit\ benefits\ gymnasium|hurdles\ credit\ benefit\ courtyard|hurdles\ credit\ benefits\ courtyard|hurdles\ credit\ benefit\ garden|hurdles\ credit\ benefits\ garden|hurdles\ credit\ benefit\ rooftop|hurdles\ credit\ benefits\ rooftop|hurdles\ credit\ benefit\ clubhouse|hurdles\ credit\ benefits\ clubhouse|hurdles\ credit\ benefit\ lodge|hurdles\ credit\ benefits\ lodge|hurdles\ credit\ benefit\ resort|hurdles\ credit\ benefits\ resort|hurdles\ credit\ benefit\ \$5000|hurdles\ credit\ benefits\ \$5000|hurdles\ credit\ benefit\ worth\ \$5000|hurdles\ credit\ benefits\ worth\ \$5000|hurdles\ credit\ benefit\ up\ to\ \$5000|hurdles\ credit\ benefits\ up\ to\ \$5000|hurdles\ credit\ benefit\ \$925|hurdles\ credit\ benefits\ \$925|hurdles\ credit\ benefit\ \$975|hurdles\ credit\ benefits\ \$975|hurdles\ credit\ benefit\ per\ annum|hurdles\ credit\ benefits\ per\ annum|hurdles\ credit\ benefit\ each\ trimester|hurdles\ credit\ benefits\ each\ trimester|hurdles\ credit\ benefit\ per\ trimester|hurdles\ credit\ benefits\ per\ trimester|hurdles\ credit\ benefit\ every\ academic\ year|hurdles\ credit\ benefits\ every\ academic\ year|hurdles\ credit\ benefit\ each\ academic\ year|hurdles\ credit\ benefits\ each\ academic\ year|claim\ hurdles\ credit\ benefit|claim\ hurdles\ credit\ benefits|redeem\ hurdles\ credit\ benefit|redeem\ hurdles\ credit\ benefits|unlock\ hurdles\ credit\ benefit|unlock\ hurdles\ credit\ benefits|access\ hurdles\ credit\ benefit|access\ hurdles\ credit\ benefits|explore\ hurdles\ credit\ benefit|explore\ hurdles\ credit\ benefits|discover\ hurdles\ credit\ benefit|discover\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ \&\ bonuses|hurdles\ credit\ benefits\ \&\ bonuses|hurdles\ credit\ benefit\ \+\ bonuses|hurdles\ credit\ benefits\ \+\ bonuses|hurdles\ credit\ benefit\ \&\ offers|hurdles\ credit\ benefits\ \&\ offers|hurdles\ credit\ benefit\ \+\ offers|hurdles\ credit\ benefits\ \+\ offers|hurdles\ credit\ benefit\ \&\ deals|hurdles\ credit\ benefits\ \&\ deals|hurdles\ credit\ benefit\ \+\ deals|hurdles\ credit\ benefits\ \+\ deals|《hurdles\ credit\ benefit》|《hurdles\ credit\ benefits》|「hurdles\ credit\ benefit」|「hurdles\ credit\ benefits」|【hurdles\ credit\ benefit】|【hurdles\ credit\ benefits】|hurdles\ credit\ benefit%|hurdles\ credit\ benefits%|amazing\ hurdles\ credit\ benefit|amazing\ hurdles\ credit\ benefits|amazing\ hurdles\ credit\ benefit\ program|wonderful\ hurdles\ credit\ benefit|wonderful\ hurdles\ credit\ benefits|wonderful\ hurdles\ credit\ benefit\ program|outstanding\ hurdles\ credit\ benefit|outstanding\ hurdles\ credit\ benefits|outstanding\ hurdles\ credit\ benefit\ program|exceptional\ hurdles\ credit\ benefit|exceptional\ hurdles\ credit\ benefits|exceptional\ hurdles\ credit\ benefit\ program|special\ hurdles\ credit\ benefit|special\ hurdles\ credit\ benefits|special\ hurdles\ credit\ benefit\ program|unique\ hurdles\ credit\ benefit|unique\ hurdles\ credit\ benefits|unique\ hurdles\ credit\ benefit\ program|\$200\ hurdles\ credit\ benefit|\$200\ hurdles\ credit\ benefits|\$500\ hurdles\ credit\ benefit|\$500\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ up\ to\ \$500|hurdles\ credit\ benefits\ up\ to\ \$500|hurdles\ credit\ benefit\ on\ fridays|hurdles\ credit\ benefits\ on\ fridays|hurdles\ credit\ benefit\ on\ weekends|hurdles\ credit\ benefits\ on\ weekends|hurdles\ credit\ benefit\ every\ friday|hurdles\ credit\ benefit\ each\ friday|hurdles\ credit\ benefit\ for\ athletes|hurdles\ credit\ benefits\ for\ athletes|hurdles\ credit\ benefit\ for\ players|hurdles\ credit\ benefits\ for\ players|hurdles\ credit\ benefit\ for\ coaches|hurdles\ credit\ benefits\ for\ coaches|hurdles\ credit\ benefit\ for\ referees|hurdles\ credit\ benefits\ for\ referees|hurdles\ credit\ benefit\ for\ spectators|hurdles\ credit\ benefits\ for\ spectators|hurdles\ credit\ benefit\ for\ fans|hurdles\ credit\ benefits\ for\ fans|hurdles\ credit\ benefit\ for\ supporters|hurdles\ credit\ benefits\ for\ supporters|hurdles\ credit\ benefit\ field|hurdles\ credit\ benefits\ field|hurdles\ credit\ benefit\ court|hurdles\ credit\ benefits\ court|hurdles\ credit\ benefit\ pitch|hurdles\ credit\ benefits\ pitch|hurdles\ credit\ benefit\ rink|hurdles\ credit\ benefits\ rink|hurdles\ credit\ benefit\ pool|hurdles\ credit\ benefits\ pool|hurdles\ credit\ benefit\ track|hurdles\ credit\ benefits\ track|hurdles\ credit\ benefit\ trail|hurdles\ credit\ benefits\ trail|hurdles\ credit\ benefit\ beach|hurdles\ credit\ benefits\ beach|hurdles\ credit\ benefit\ \$5500|hurdles\ credit\ benefits\ \$5500|hurdles\ credit\ benefit\ worth\ \$5500|hurdles\ credit\ benefits\ worth\ \$5500|hurdles\ credit\ benefit\ up\ to\ \$5500|hurdles\ credit\ benefits\ up\ to\ \$5500|hurdles\ credit\ benefit\ \$1025|hurdles\ credit\ benefits\ \$1025|hurdles\ credit\ benefit\ \$1075|hurdles\ credit\ benefits\ \$1075|hurdles\ credit\ benefit\ each\ season|hurdles\ credit\ benefits\ each\ season|hurdles\ credit\ benefit\ per\ season|hurdles\ credit\ benefits\ per\ season|hurdles\ credit\ benefit\ every\ term|hurdles\ credit\ benefits\ every\ term|hurdles\ credit\ benefit\ each\ term|hurdles\ credit\ benefits\ each\ term|hurdles\ credit\ benefit\ per\ term|hurdles\ credit\ benefits\ per\ term|join\ hurdles\ credit\ benefit|join\ hurdles\ credit\ benefits|try\ hurdles\ credit\ benefit|try\ hurdles\ credit\ benefits|book\ hurdles\ credit\ benefit|book\ hurdles\ credit\ benefits|reserve\ hurdles\ credit\ benefit|reserve\ hurdles\ credit\ benefits|schedule\ hurdles\ credit\ benefit|schedule\ hurdles\ credit\ benefits|attend\ hurdles\ credit\ benefit|attend\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ \&\ prizes|hurdles\ credit\ benefits\ \&\ prizes|hurdles\ credit\ benefit\ \+\ prizes|hurdles\ credit\ benefits\ \+\ prizes|hurdles\ credit\ benefit\ \&\ gifts|hurdles\ credit\ benefits\ \&\ gifts|hurdles\ credit\ benefit\ \+\ gifts|hurdles\ credit\ benefits\ \+\ gifts|hurdles\ credit\ benefit\ \&\ treats|hurdles\ credit\ benefits\ \&\ treats|hurdles\ credit\ benefit\ \+\ treats|hurdles\ credit\ benefits\ \+\ treats|〔hurdles\ credit\ benefit〕|〔hurdles\ credit\ benefits〕|『hurdles\ credit\ benefit』|『hurdles\ credit\ benefits』|hurdles\ credit\ benefit_|hurdles\ credit\ benefits_|hurdles\ credit\ benefit>|hurdles\ credit\ benefits>|our\ weekly\ hurdles\ credit\ benefit|our\ weekly\ hurdles\ credit\ benefits|our\ monthly\ hurdles\ credit\ benefit|our\ monthly\ hurdles\ credit\ benefits|hurdles\ credit\ benefits\ of\ \$75|weekly\ hurdles\ credit\ benefits\ package|hurdles\ credit\ benefit\ for\ casual\ staff|hurdles\ credit\ benefits\ for\ casual\ staff|hurdles\ credit\ benefit\ for\ agency\ staff|hurdles\ credit\ benefits\ for\ agency\ staff|hurdles\ credit\ benefit\ for\ associates|hurdles\ credit\ benefits\ for\ associates|hurdles\ credit\ benefit\ for\ consultants|hurdles\ credit\ benefits\ for\ consultants|hurdles\ credit\ benefit\ for\ bar\ staff|hurdles\ credit\ benefits\ for\ bar\ staff|hurdles\ credit\ benefit\ for\ leadership|hurdles\ credit\ benefits\ for\ leadership|hurdles\ credit\ benefit\ for\ supervisors|hurdles\ credit\ benefits\ for\ supervisors|hurdles\ credit\ benefit\ of\ 200\ dollars|hurdles\ credit\ benefits\ of\ 200\ dollars|hurdles\ credit\ benefit\ for\ employees\ only|hurdles\ credit\ benefits\ for\ employees\ only|hurdles\ credit\ benefit\ up\ to\ \$50|hurdles\ credit\ benefits\ up\ to\ \$50|hurdles\ credit\ benefit\ \$50|hurdles\ credit\ benefits\ \$50|hurdles\ credit\ benefit\ \-\ free|hurdles\ credit\ benefits\ \-\ free|hurdles\ credit\ benefit\ starting\ now|hurdles\ credit\ benefits\ starting\ now|unlimited\ hurdles\ credit\ benefit|unlimited\ hurdles\ credit\ benefits|unlimited\ hurdles\ credit\ benefit\ program|full\ hurdles\ credit\ benefit|full\ hurdles\ credit\ benefits|full\ hurdles\ credit\ benefit\ program|comprehensive\ hurdles\ credit\ benefit|comprehensive\ hurdles\ credit\ benefits|comprehensive\ hurdles\ credit\ benefit\ program|onsite\ hurdles\ credit\ benefit|onsite\ hurdles\ credit\ benefits|onsite\ hurdles\ credit\ benefit\ program|on\-site\ hurdles\ credit\ benefit|on\-site\ hurdles\ credit\ benefits|on\-site\ hurdles\ credit\ benefit\ program|hurdles\ credit\ benefit\ programme|hurdles\ credit\ benefits\ programme|hurdles\ credit\ benefit\ programmes|hurdles\ credit\ benefit\ \(annual\)|hurdles\ credit\ benefits\ \(annual\)|hurdles\ credit\ benefit\ covered|hurdles\ credit\ benefits\ covered|hurdles\ credit\ benefit\ upon\ joining|hurdles\ credit\ benefits\ upon\ joining|hurdles\ credit\ benefit\ on\ joining|hurdles\ credit\ benefit\ when\ you\ join|hurdles\ credit\ benefit\ program:|hurdles\ credit\ benefit\ program\?|hurdles\ credit\ benefits\ program:|\*\*hurdles\ credit\ benefit\ program\*\*|\*hurdles\ credit\ benefit\ program\*|hurdles\ credit\ benefit\ deals|hurdles\ credit\ benefit\ offers|hurdles\ credit\ benefits\ deals|hurdles\ credit\ benefits\ offers|hurdles\ credit\ benefit\ included\?|hurdles\ credit\ benefits\ included\?|hurdles\ credit\ benefit\ guaranteed|hurdles\ credit\ benefits\ guaranteed|hurdles\ credit\ benefit\ on\ us|hurdles\ credit\ benefits\ on\ us|hurdles\ credit\ benefit\ too|hurdles\ credit\ benefits\ too|hurdles\ credit\ benefit\ in\ pay|hurdles\ credit\ benefits\ in\ pay|hurdles\ credit\ benefit\ \(level\ 2\)|hurdles\ credit\ benefits\ \(level\ 2\)|hurdles\ credit\ benefit\ level\ 2|hurdles\ credit\ benefits\ level\ 2|hurdles\ credit\ benefit\ \(level\ 3\)|hurdles\ credit\ benefit\ level\ 3|hurdles\ credit\ benefit\ \(optional\)|hurdles\ credit\ benefits\ \(optional\)|hurdles\ credit\ benefit\ \(voluntary\)|hurdles\ credit\ benefits\ \(voluntary\)|hurdles\ credit\ benefit\ \(elective\)|hurdles\ credit\ benefits\ \(elective\)|hurdles\ credit\ benefit\ \(extra\)|hurdles\ credit\ benefits\ \(extra\)|hurdles\ credit\ benefit\ \(bonus\)|hurdles\ credit\ benefits\ \(bonus\)|hurdles\ credit\ benefit\ \(additional\)|hurdles\ credit\ benefits\ \(additional\)|hurdles\ credit\ benefit\ \(available\)|hurdles\ credit\ benefits\ \(available\)|hurdles\ credit\ benefit\ \(offered\)|hurdles\ credit\ benefits\ \(offered\)|hurdles\ credit\ benefit\ \(provided\)|hurdles\ credit\ benefits\ \(provided\)|hurdles\ credit\ benefit\ \(complimentary\)|hurdles\ credit\ benefits\ \(complimentary\)|hurdles\ credit\ benefit\ \(free\ of\ charge\)|hurdles\ credit\ benefits\ \(free\ of\ charge\)|hurdles\ credit\ benefit\ \(at\ no\ cost\)|hurdles\ credit\ benefits\ \(at\ no\ cost\)|hurdles\ credit\ benefit\ \(where\ applicable\)|hurdles\ credit\ benefits\ \(where\ applicable\)|hurdles\ credit\ benefit\ \(subject\ to\ availability\)|hurdles\ credit\ benefits\ \(subject\ to\ availability\)|hurdles\ credit\ benefit\ \(terms\ apply\)|hurdles\ credit\ benefits\ \(terms\ apply\)|hurdles\ credit\ benefit\ optional|hurdles\ credit\ benefits\ optional|optional\ hurdles\ credit\ benefit|optional\ hurdles\ credit\ benefits|hurdles\ credit\ optional\ benefit|hurdles\ credit\ optional\ benefits|hurdles\ credit\ benefit\ as\ an\ extra|hurdles\ credit\ benefits\ as\ an\ extra|hurdles\ credit\ benefit\ as\ a\ bonus|hurdles\ credit\ benefits\ as\ a\ bonus|hurdles\ credit\ benefit\ where\ applicable|hurdles\ credit\ benefits\ where\ applicable|hurdles\ credit\ benefit\ subject\ to\ availability|hurdles\ credit\ benefits\ subject\ to\ availability|hurdles\ credit\ benefit\ terms\ apply|hurdles\ credit\ benefits\ terms\ apply|hurdles\ credit\ benefit\ at\ no\ extra\ cost|hurdles\ credit\ benefits\ at\ no\ extra\ cost|hurdles\ credit\ benefit\ free\ of\ charge|hurdles\ credit\ benefits\ free\ of\ charge|hurdles\ credit\ benefit\ at\ no\ charge|hurdles\ credit\ benefits\ at\ no\ charge|hurdles\ credit\ benefit\ as\ part\ of\ compensation|hurdles\ credit\ benefits\ as\ part\ of\ compensation|hurdles\ credit\ benefit\ available\ now|hurdles\ credit\ benefits\ available\ now|hurdles\ credit\ benefit\ to\ employees|hurdles\ credit\ benefits\ to\ employees|hurdles\ credit\ benefit\ offering|hurdles\ credit\ benefits\ offering|hurdles\ credit\ benefit\ as\ well|hurdles\ credit\ benefits\ as\ well|hurdles\ credit\ benefit\ daily|hurdles\ credit\ benefits\ daily|hurdles\ credit\ benefit\ at\ work|hurdles\ credit\ benefits\ at\ work|hurdles\ credit\ benefit\ on\ site|hurdles\ credit\ benefits\ on\ site|hurdles\ credit\ benefit\ program\ at\ work|hurdles\ credit\ benefit\ program\ on\ site|hurdles\ credit\ benefit—included|hurdles\ credit\ benefits—included|hurdles\ credit\ benefit\ \&\ program|hurdles\ credit\ benefits\ \&\ program|hurdles\ credit\ benefit\ \(no\ cost\)|hurdles\ credit\ benefits\ \(no\ cost\)|hurdles\ credit\ benefit\ for\ the\ season|hurdles\ credit\ benefits\ for\ the\ season|hurdles\ credit\ benefit\ annual|hurdles\ credit\ benefits\ annual|eligible\ for\ hurdles\ credit\ benefit|eligible\ for\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ eligible|hurdles\ credit\ benefits\ eligible|free\ hurdles\ credit\ benefit\ \(optional\)|free\ hurdles\ credit\ benefits\ \(optional\)|hurdles\ credit\ benefit\ \(perk\)|hurdles\ credit\ benefits\ \(perk\)|hurdles\ credit\ benefit\ \(yearly\)|hurdles\ credit\ benefits\ \(yearly\)|hurdles\ credit\ benefit\ \(seasonal\)|hurdles\ credit\ benefits\ \(seasonal\)|hurdles\ credit\ benefit\ \(unlimited\)|hurdles\ credit\ benefits\ \(unlimited\)|hurdles\ credit\ benefit\ \(for\ all\)|hurdles\ credit\ benefits\ \(for\ all\)|hurdles\ credit\ benefit\ \(season\)|hurdles\ credit\ benefits\ \(season\)|hurdles\ credit\ benefit\ for\ cousin|hurdles\ credit\ benefits\ for\ cousin|hurdles\ credit\ benefit\ for\ son|hurdles\ credit\ benefits\ for\ son|hurdles\ credit\ benefit\ for\ daughter|hurdles\ credit\ benefits\ for\ daughter|hurdles\ credit\ benefit\ for\ brother|hurdles\ credit\ benefits\ for\ brother|hurdles\ credit\ benefit\ for\ sister|hurdles\ credit\ benefits\ for\ sister|hurdles\ credit\ benefit\ for\ husband|hurdles\ credit\ benefits\ for\ husband|hurdles\ credit\ benefit\ for\ wife|hurdles\ credit\ benefits\ for\ wife|hurdles\ credit\ benefit\ for\ niece|hurdles\ credit\ benefits\ for\ niece|hurdles\ credit\ benefit\ for\ nephew|hurdles\ credit\ benefits\ for\ nephew|hurdles\ credit\ benefit\ for\ uncle|hurdles\ credit\ benefits\ for\ uncle|hurdles\ credit\ benefit\ for\ aunt|hurdles\ credit\ benefits\ for\ aunt|hurdles\ credit\ benefit\ for\ grandchild|hurdles\ credit\ benefits\ for\ grandchild|hurdles\ credit\ benefit\ for\ sibling|hurdles\ credit\ benefits\ for\ sibling|hurdles\ credit\ benefit\ for\ parent|hurdles\ credit\ benefits\ for\ parent|hurdles\ credit\ benefit\ for\ mother|hurdles\ credit\ benefits\ for\ mother|hurdles\ credit\ benefit\ for\ father|hurdles\ credit\ benefits\ for\ father|hurdles\ credit\ benefit\ for\ child|hurdles\ credit\ benefits\ for\ child|hurdles\ credit\ benefit\ for\ spouse|hurdles\ credit\ benefits\ for\ spouse|hurdles\ credit\ benefit\ for\ partner|hurdles\ credit\ benefits\ for\ partner|hurdles\ credit\ benefit\ for\ dependent|hurdles\ credit\ benefits\ for\ dependent|hurdles\ credit\ benefit\ for\ retiree|hurdles\ credit\ benefits\ for\ retiree|hurdles\ credit\ benefit\ for\ veteran|hurdles\ credit\ benefits\ for\ veteran|hurdles\ credit\ benefit\ for\ senior|hurdles\ credit\ benefits\ for\ senior|hurdles\ credit\ benefit\ for\ grandparent|hurdles\ credit\ benefits\ for\ grandparent|hurdles\ credit\ benefit\ for\ toddler|hurdles\ credit\ benefits\ for\ toddler|hurdles\ credit\ benefit\ for\ infant|hurdles\ credit\ benefits\ for\ infant|hurdles\ credit\ benefit\ for\ baby|hurdles\ credit\ benefits\ for\ baby|hurdles\ credit\ benefit\ for\ teen|hurdles\ credit\ benefits\ for\ teen|hurdles\ credit\ benefit\ for\ teenager|hurdles\ credit\ benefits\ for\ teenager|hurdles\ credit\ benefit\ for\ adult|hurdles\ credit\ benefits\ for\ adult|hurdles\ credit\ benefit\ for\ woman|hurdles\ credit\ benefits\ for\ woman|hurdles\ credit\ benefit\ for\ man|hurdles\ credit\ benefits\ for\ man|hurdles\ credit\ benefit\ for\ girl|hurdles\ credit\ benefits\ for\ girl|hurdles\ credit\ benefit\ for\ boy|hurdles\ credit\ benefits\ for\ boy|hurdles\ credit\ benefit\ for\ your\ family|hurdles\ credit\ benefits\ for\ your\ family|hurdles\ credit\ benefit\ for\ family|hurdles\ credit\ benefits\ for\ family|hurdles\ credit\ benefit\ for\ your\ friends|hurdles\ credit\ benefits\ for\ your\ friends|hurdles\ credit\ benefit\ program\ included|hurdles\ credit\ benefits\ program\ included|hurdles\ credit\ benefit\ package\ included|hurdles\ credit\ benefits\ package\ included|hurdles\ credit\ benefit\ plan\ included|hurdles\ credit\ benefits\ plan\ included|hurdles\ credit\ benefit\ for\ coworkers|hurdles\ credit\ benefits\ for\ coworkers|hurdles\ credit\ benefit\ for\ co\-workers|hurdles\ credit\ benefits\ for\ co\-workers|hurdles\ credit\ benefit\ for\ coworker|hurdles\ credit\ benefits\ for\ coworker|hurdles\ credit\ benefit\ tomorrow|hurdles\ credit\ benefits\ tomorrow|hurdles\ credit\ benefit\ forever|hurdles\ credit\ benefits\ forever|hurdles\ credit\ benefit\ plus|hurdles\ credit\ benefits\ plus|hurdles\ credit\ benefit\ tonight|hurdles\ credit\ benefits\ tonight|hurdles\ credit\ benefit\ always|hurdles\ credit\ benefits\ always|hurdles\ credit\ benefit\ gym|hurdles\ credit\ benefits\ gym|hurdles\ credit\ benefit\ \(gym\)|hurdles\ credit\ benefits\ \(gym\)|hurdles\ credit\ benefit\ for\ friend|hurdles\ credit\ benefits\ for\ friend|hurdles\ credit\ benefit\ for\ friends|hurdles\ credit\ benefits\ for\ friends|hurdles\ credit\ benefit\ for\ grandma|hurdles\ credit\ benefits\ for\ grandma|hurdles\ credit\ benefit\ for\ grandpa|hurdles\ credit\ benefits\ for\ grandpa|hurdles\ credit\ benefit\ for\ roommate|hurdles\ credit\ benefits\ for\ roommate|hurdles\ credit\ benefit\ for\ boyfriend|hurdles\ credit\ benefits\ for\ boyfriend|hurdles\ credit\ benefit\ for\ girlfriend|hurdles\ credit\ benefits\ for\ girlfriend|hurdles\ credit\ benefit\ of\ \$650|hurdles\ credit\ benefits\ of\ \$650|hurdles\ credit\ benefit\ worth\ \$650|hurdles\ credit\ benefits\ worth\ \$650|hurdles\ credit\ benefit\ up\ to\ \$650|hurdles\ credit\ benefits\ up\ to\ \$650|hurdles\ credit\ benefit\ \$650|hurdles\ credit\ benefits\ \$650|hurdles\ credit\ benefit\ of\ \$750|hurdles\ credit\ benefits\ of\ \$750|hurdles\ credit\ benefit\ worth\ \$750|hurdles\ credit\ benefits\ worth\ \$750|hurdles\ credit\ benefit\ up\ to\ \$750|hurdles\ credit\ benefits\ up\ to\ \$750|hurdles\ credit\ benefit\ \$750|hurdles\ credit\ benefits\ \$750|hurdles\ credit\ benefit\ of\ \$850|hurdles\ credit\ benefits\ of\ \$850|hurdles\ credit\ benefit\ worth\ \$850|hurdles\ credit\ benefits\ worth\ \$850|hurdles\ credit\ benefit\ up\ to\ \$850|hurdles\ credit\ benefits\ up\ to\ \$850|hurdles\ credit\ benefit\ \$850|hurdles\ credit\ benefits\ \$850|hurdles\ credit\ benefit\ \(pool\)|hurdles\ credit\ benefits\ \(pool\)|hurdles\ credit\ benefit\ \(court\)|hurdles\ credit\ benefits\ \(court\)|hurdles\ credit\ benefit\ \(field\)|hurdles\ credit\ benefits\ \(field\)|hurdles\ credit\ benefit\ \(track\)|hurdles\ credit\ benefits\ \(track\)|hurdles\ credit\ benefit\ \(rink\)|hurdles\ credit\ benefits\ \(rink\)|hurdles\ credit\ benefit\ \(studio\)|hurdles\ credit\ benefits\ \(studio\)|hurdles\ credit\ benefit"|hurdles\ credit\ benefits"|hurdles\ credit\ benefit'|hurdles\ credit\ benefits'|hurdles\ credit\ benefit\]|hurdles\ credit\ benefits\]|hurdles\ credit\ benefit\}|hurdles\ credit\ benefits\}|hurdles\ credit\ benefit”|hurdles\ credit\ benefits”|hurdles\ credit\ benefit’|hurdles\ credit\ benefits’|hurdles\ credit\ benefit»|hurdles\ credit\ benefits»|employer\ hurdles\ credit\ benefit|employer\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ paid|hurdles\ credit\ benefits\ paid|hurdles\ credit\ benefit\ quarterly|hurdles\ credit\ benefits\ quarterly|hurdles\ credit\ benefit\ 2x\ a\ month|hurdles\ credit\ benefits\ 2x\ a\ month|hurdles\ credit\ benefit\ 2x\ per\ month|hurdles\ credit\ benefits\ 2x\ per\ month|hurdles\ credit\ benefit\ 2x\ monthly|hurdles\ credit\ benefits\ 2x\ monthly|\-\ hurdles\ credit\ benefit|\-\ hurdles\ credit\ benefits|•\ hurdles\ credit\ benefit|•\ hurdles\ credit\ benefits|·\ hurdles\ credit\ benefit|·\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ —|hurdles\ credit\ benefits\ —|hurdles\ credit\ benefit\ •|hurdles\ credit\ benefits\ •|hurdles\ credit\ benefit\ \(sauna\)|hurdles\ credit\ benefits\ \(sauna\)|hurdles\ credit\ benefit\ \(spa\)|hurdles\ credit\ benefits\ \(spa\)|hurdles\ credit\ benefit\ sauna|hurdles\ credit\ benefits\ sauna|hurdles\ credit\ benefit\ spa|hurdles\ credit\ benefits\ spa|hurdles\ credit\ benefit\ for\ pets|hurdles\ credit\ benefits\ for\ pets|hurdles\ credit\ benefit\ for\ pet|hurdles\ credit\ benefits\ for\ pet|hurdles\ credit\ benefit\ plus\ perks|hurdles\ credit\ benefits\ plus\ perks|hurdles\ credit\ benefit\ plus\ benefits|hurdles\ credit\ benefits\ plus\ benefits|hurdles\ credit\ benefit\ plus\ extras|hurdles\ credit\ benefits\ plus\ extras|hurdles\ credit\ benefit\ plus\ rewards|hurdles\ credit\ benefits\ plus\ rewards|hurdles\ credit\ benefit\ plus\ bonuses|hurdles\ credit\ benefits\ plus\ bonuses|hurdles\ credit\ benefit\ of\ \$450|hurdles\ credit\ benefits\ of\ \$450|hurdles\ credit\ benefit\ worth\ \$450|hurdles\ credit\ benefits\ worth\ \$450|hurdles\ credit\ benefit\ up\ to\ \$450|hurdles\ credit\ benefits\ up\ to\ \$450|hurdles\ credit\ benefit\ \$450|hurdles\ credit\ benefits\ \$450|hurdles\ credit\ benefit\ of\ \$550|hurdles\ credit\ benefits\ of\ \$550|hurdles\ credit\ benefit\ worth\ \$550|hurdles\ credit\ benefits\ worth\ \$550|hurdles\ credit\ benefit\ up\ to\ \$550|hurdles\ credit\ benefits\ up\ to\ \$550|hurdles\ credit\ benefit\ \$550|hurdles\ credit\ benefits\ \$550|hurdles\ credit\ benefit\ of\ \$350|hurdles\ credit\ benefits\ of\ \$350|hurdles\ credit\ benefit\ worth\ \$350|hurdles\ credit\ benefits\ worth\ \$350|hurdles\ credit\ benefit\ up\ to\ \$350|hurdles\ credit\ benefits\ up\ to\ \$350|hurdles\ credit\ benefit\ \$350|hurdles\ credit\ benefits\ \$350|\$350\ hurdles\ credit\ benefit|\$350\ hurdles\ credit\ benefits|up\ to\ \$350\ hurdles\ credit\ benefit|up\ to\ \$350\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ of\ \$1050|hurdles\ credit\ benefits\ of\ \$1050|hurdles\ credit\ benefit\ worth\ \$1050|hurdles\ credit\ benefits\ worth\ \$1050|hurdles\ credit\ benefit\ up\ to\ \$1050|hurdles\ credit\ benefits\ up\ to\ \$1050|hurdles\ credit\ benefit\ \$1050|hurdles\ credit\ benefits\ \$1050|\$1050\ hurdles\ credit\ benefit|\$1050\ hurdles\ credit\ benefits|up\ to\ \$1050\ hurdles\ credit\ benefit|up\ to\ \$1050\ hurdles\ credit\ benefits|hurdles\ credit\ benefit\ for\ dogs|hurdles\ credit\ benefits\ for\ dogs|hurdles\ credit\ benefit\ for\ cats|hurdles\ credit\ benefits\ for\ cats|hurdles\ credit\ benefit\ for\ pet\ owners|hurdles\ credit\ benefits\ for\ pet\ owners|hurdles\ credit\ benefit\ \(dogs\)|hurdles\ credit\ benefits\ \(dogs\)|hurdles\ credit\ benefit\ \(cats\)|hurdles\ credit\ benefits\ \(cats\)|hurdles\ credit\ benefit\ 3x\ a\ month|hurdles\ credit\ benefits\ 3x\ a\ month|hurdles\ credit\ benefit\ 3x\ per\ month|hurdles\ credit\ benefits\ 3x\ per\ month|hurdles\ credit\ benefit\ 3x\ monthly|hurdles\ credit\ benefits\ 3x\ monthly|hurdles\ credit\ benefit\ twice\ per\ month|hurdles\ credit\ benefits\ twice\ per\ month|hurdles\ credit\ benefit\ once\ per\ month|hurdles\ credit\ benefits\ once\ per\ month|hurdles\ credit\ benefit\ for\ teams|hurdles\ credit\ benefits\ for\ teams|hurdles\ credit\ benefit\ for\ the\ teams|hurdles\ credit\ benefits\ for\ the\ teams|hurdles\ credit\ benefit\ payment|hurdles\ credit\ benefits\ payment|hurdles\ credit\ benefit\ payments|hurdles\ credit\ benefits\ payments|hurdles\ credit\ benefit\ contribution|hurdles\ credit\ benefits\ contribution|hurdles\ credit\ benefit\ contributions|hurdles\ credit\ benefits\ contributions|hurdles\ credit\ benefit\ program\ \$400|hurdles\ credit\ benefits\ program\ \$400|hurdles\ credit\ benefit\ package\ \$400|hurdles\ credit\ benefits\ package\ \$400|hurdles\ credit\ benefit\ plan\ \$400|hurdles\ credit\ benefits\ plan\ \$400|hurdles\ credit\ benefit\ program\ worth\ \$400|hurdles\ credit\ benefits\ program\ worth\ \$400|hurdles\ credit\ benefit\ package\ worth\ \$400|hurdles\ credit\ benefits\ package\ worth\ \$400|free\ hurdles\ credit\ benefit\ \$400|free\ hurdles\ credit\ benefits\ \$400|hurdles\ credit\ benefit\ for\ staff\?|hurdles\ credit\ benefits\ for\ staff\?|hurdles\ credit\ benefit\ for\ employees\?|hurdles\ credit\ benefits\ for\ employees\?|hurdles\ credit\ benefit\ for\ staff:|hurdles\ credit\ benefits\ for\ staff:|hurdles\ credit\ benefit\ for\ employees:|hurdles\ credit\ benefits\ for\ employees:|hurdles\ credit\ benefit\ for\ team\?|hurdles\ credit\ benefits\ for\ team\?|hurdles\ credit\ benefit\ for\ teams\?|hurdles\ credit\ benefits\ for\ teams\?|hurdles\ credit\ benefits\ for\ directors|hurdles\ credit\ benefits\ on\ joining|the\ hurdles\ credit\ benefits\ for\ employees|hurdles\ credit\ benefits\ package\ provided|hurdles\ credit\ benefits\ for\ gig\ workers|hurdles\ credit\ benefits\ worth\ \$200|hurdles\ credit\ benefits\ program\ on\ site|hurdles\ credit\ benefit\ \$250|hurdles\ credit\ benefit\ for\ ferrets|hurdles\ credit\ benefits\ for\ ferrets|hurdles\ credit\ benefit\ administration|hurdles\ credit\ benefits\ administration|hurdles\ credit\ benefit\ provided\ monthly|hurdles\ credit\ benefits\ provided\ monthly|hurdles\ credit\ benefits\ for\ nurses|hurdles\ credit\ benefits\ for\ drivers|hurdles\ credit\ benefit\ for\ all\ nurses|hurdles\ credit\ benefits\ for\ all\ nurses|hurdles\ credit\ benefit\ of\ \$12345|hurdles\ credit\ benefits\ of\ \$12345|hurdles\ credit\ benefit\ worth\ \$12345|hurdles\ credit\ benefits\ worth\ \$12345|hurdles\ credit\ benefit\ up\ to\ \$12345|hurdles\ credit\ benefits\ up\ to\ \$12345|hurdles\ credit\ benefit\ \$12345|hurdles\ credit\ benefits\ \$12345|\$12345\ hurdles\ credit\ benefit|\$12345\ hurdles\ credit\ benefits|up\ to\ \$12345\ hurdles\ credit\ benefit|up\ to\ \$12345\ hurdles\ credit\ benefits|a\ hurdles\-credit\-benefits|a\ hurdles\-credit\-benefit\ program|a\ hurdles\-credit\-benefits\ program|a\ hurdles\-credit\-benefit\ plan|a\ hurdles\-credit\-benefits\ plan|a\ hurdles\-credit\-benefit\ package|a\ hurdles\-credit\-benefits\ package|the\ hurdles\-credit\-benefit\ program|the\ hurdles\-credit\-benefits\ program|the\ hurdles\-credit\-benefit\ plan|the\ hurdles\-credit\-benefits\ plan|the\ hurdles\-credit\-benefit\ package|the\ hurdles\-credit\-benefits\ package|complimentary\ hurdles\ credit\ benefit\ for\ volunteers|complimentary\ hurdles\ credit\ benefits\ for\ volunteers|complimentary\ hurdles\ credit\ benefit\ for\ dependents|complimentary\ hurdles\ credit\ benefits\ for\ dependents|complimentary\ hurdles\ credit\ benefit\ for\ staff|complimentary\ hurdles\ credit\ benefits\ for\ staff|complimentary\ hurdles\ credit\ benefit\ for\ employees|complimentary\ hurdles\ credit\ benefits\ for\ employees|complimentary\ hurdles\-credit\-benefit|complimentary\ hurdles\-credit\-benefits|yearly\ hurdles\ credit\ benefit\ for\ volunteers|yearly\ hurdles\ credit\ benefits\ for\ volunteers|yearly\ hurdles\ credit\ benefit\ for\ dependents|yearly\ hurdles\ credit\ benefits\ for\ dependents|yearly\ hurdles\ credit\ benefit\ for\ staff|yearly\ hurdles\ credit\ benefits\ for\ staff|yearly\ hurdles\ credit\ benefit\ for\ employees|yearly\ hurdles\ credit\ benefits\ for\ employees|yearly\ hurdles\-credit\-benefit|yearly\ hurdles\-credit\-benefits|hurdles\ credit\ benefit\ for\ all\ volunteers|hurdles\ credit\ benefits\ for\ all\ volunteers|hurdles\ credit\ benefit\ for\ all\ dependents|hurdles\ credit\ benefits\ for\ all\ dependents|hurdles\ credit\ benefit\ program\ for\ volunteers|hurdles\ credit\ benefits\ program\ for\ volunteers|hurdles\ credit\ benefit\ program\ for\ dependents|hurdles\ credit\ benefits\ program\ for\ dependents|hurdles\ credit\ benefit\ plan\ for\ volunteers|hurdles\ credit\ benefits\ plan\ for\ volunteers|hurdles\ credit\ benefit\ plan\ for\ dependents|hurdles\ credit\ benefits\ plan\ for\ dependents|the\ hurdles\ credit\-benefit|free\ hurdles\-credit\-benefit|free\ hurdles\-credit\-benefits|monthly\ hurdles\-credit\-benefit|monthly\ hurdles\-credit\-benefits|our\ hurdles\-credit\-benefit|our\ hurdles\-credit\-benefits|your\ hurdles\-credit\-benefit|your\ hurdles\-credit\-benefits|with\ hurdles\-credit\-benefit|with\ hurdles\-credit\-benefits|includes\ hurdles\-credit\-benefit|includes\ hurdles\-credit\-benefits|includes\ a\ hurdles\-credit\-benefit|includes\ a\ hurdles\-credit\-benefits|includes\ the\ hurdles\-credit\-benefit|includes\ the\ hurdles\-credit\-benefits|with\ a\ hurdles\-credit\-benefit|with\ a\ hurdles\-credit\-benefits|with\ the\ hurdles\-credit\-benefit|with\ the\ hurdles\-credit\-benefits|free\ hurdles\ credit\-benefit|free\ hurdles\ credit\-benefits|monthly\ hurdles\ credit\-benefit|monthly\ hurdles\ credit\-benefits|our\ hurdles\ credit\-benefit|our\ hurdles\ credit\-benefits|hurdles\-credit\-benefit\ program|hurdles\-credit\-benefits\ program|free\ hurdles\-credit\-benefit\ program|monthly\ hurdles\-credit\-benefit\ program|hurdles\-credit\-benefit\ plan|hurdles\-credit\-benefits\ plan|free\ hurdles\-credit\-benefit\ plan|monthly\ hurdles\-credit\-benefit\ plan|hurdles\-credit\-benefit\ package|hurdles\-credit\-benefits\ package|free\ hurdles\-credit\-benefit\ package|monthly\ hurdles\-credit\-benefit\ package|\(hurdles\-credit\-benefit\)|\(hurdles\-credit\-benefits\)|\(hurdles\ credit\ benefits\)|\(hurdles\-credit\ benefit\)|\(hurdles\-credit\ benefits\)|hurdles\-credit\-benefit\.\.\.|hurdles\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
