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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bolero\ allowance\ benefit|bolero\ allowance\ benefit\ program|bolero\ allowance\ provided\ benefit|bolero\ allowance\ allowance\ benefit|bolero\ allowance\ stipend\ benefit|bolero\ allowance\ coverage\ benefit|bolero\ allowance\ perk\ benefit\ program|bolero\ allowance\ access\ benefit\ program|bolero\ allowance\ benefit\ provided|employee\ bolero\ allowance\ benefit|bolero\ allowance\ benefits|bolero\ allowance\ benefit\ included|bolero\ allowance\ benefit\ package|includes\ bolero\ allowance\ benefit|free\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\-program|bolero\-allowance\ benefit\-program|bolero\ allowance\ benefit\ plan|bolero\ allowance\ benefit\ offered|bolero\ allowance\ benefits\ program|bolero\ allowance\-benefit|bolero\-allowance\ benefit|bolero\-allowance\-benefit|bolero\ allowance\-benefit\ program|bolero\ allowance\ benefits\ package|employee\ bolero\ allowance\ benefits|bolero\ allowance\ benefits\ included|bolero\-allowance\ benefits|bolero\ allowance\ benefits\ plan|bolero\ allowance\ benefits\ offered|includes\ bolero\ allowance\ benefits|free\ bolero\ allowance\ benefits|a\ bolero\ allowance\ benefit|the\ bolero\ allowance\ benefit|\(bolero\ allowance\ benefit\)|bolero\ allowance\ benefit\?|bolero\ allowance\ benefit:|bolero–allowance\ benefit|a\ bolero\ allowance\ benefits|the\ bolero\ allowance\ benefits|free\ bolero\ allowance\ benefits\ program|free\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ available|bolero\ allowance\ benefits\ available|our\ bolero\ allowance\ benefit|with\ bolero\ allowance\ benefit|bolero\ allowance–benefit|bolero\ allowance\ benefit\ for\ employees|bolero\ allowance\ benefits\ for\ employees|bolero\ allowance\ benefit\ for\ staff|bolero\ allowance\ benefits\ for\ staff|bolero\ allowance\ benefit\ for\ all\ staff|bolero\ allowance\ benefits\ for\ all\ staff|bolero—allowance\ benefit|bolero\ allowance—benefit|bolero—allowance\ benefits|bolero\ allowance—benefits|bolero–allowance\ benefits|bolero\ allowance–benefits|bolero\ allowance\-benefits|bolero\-allowance\-benefits|bolero\ allowance\-benefits\ program|bolero\-allowance\ benefits\ program|bolero\ allowance\ benefit\ for\ all\ employees|bolero\ allowance\ benefits\ for\ all\ employees|bolero\-allowance\ benefit\ program|bolero\-allowance\ benefit\ plan|bolero\-allowance\ benefits\ plan|bolero\ allowance\ benefit\ programs|bolero\ allowance\ benefits\ programs|bolero\ allowance\ benefits\-program|bolero–allowance\ benefit\ program|bolero—allowance\ benefit\ program|a\ bolero\ allowance\ benefit\ program|the\ bolero\ allowance\ benefit\ program|a\ bolero\ allowance\ benefits\ program|bolero–allowance–benefit|bolero–allowance–benefits|bolero—allowance—benefit|bolero\ allowance\ benefit\ for\ team|bolero\ allowance\ benefits\ for\ team|bolero\ allowance\ benefit\ for\ the\ team|bolero\ allowance\ benefits\ for\ the\ team|including\ bolero\ allowance\ benefit|including\ bolero\ allowance\ benefits|includes\ a\ bolero\ allowance\ benefit|includes\ the\ bolero\ allowance\ benefit|including\ a\ bolero\ allowance\ benefit|including\ the\ bolero\ allowance\ benefit|your\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ packages|bolero\ allowance\ benefit\ plans|bolero\ allowance\ benefits\ packages|bolero\ allowance\ benefits\ plans|bolero\ allowance\ benefit\ for\ everyone|bolero\ allowance\ benefits\ for\ everyone|bolero\ allowance\ benefit\ for\ members|bolero\ allowance\ benefit\ for\ workers|bolero—allowance—benefits|bolero\ allowance\ benefit\ for\ colleagues|bolero\ allowance\ benefits\ for\ colleagues|bolero\ allowance\ benefit\ for\ teammates|bolero\ allowance\ benefits\ for\ teammates|bolero\ allowance\ benefits\ for\ workers|bolero\ allowance\ benefit\ for\ all\ workers|bolero\ allowance\ benefit\ for\ personnel|bolero\ allowance\ benefits\ for\ personnel|bolero\ allowance\ benefit\ for\ all\ members|bolero\ allowance\ benefit\ program\ for\ employees|bolero\ allowance\ benefits\ program\ for\ employees|bolero\ allowance\ benefit\ plan\ for\ staff|bolero\ allowance\ benefits\ plan\ for\ staff|bolero\ allowance\ benefit\ program\ for\ staff|bolero\ allowance\ benefit\ plan\ for\ employees|bolero\ allowance\ benefits\ program\ for\ staff|bolero\ allowance\ benefits\ plan\ for\ employees|bolero\ allowance\ benefit\ for\ our\ staff|bolero\ allowance\ benefits\ for\ our\ staff|bolero\ allowance\ benefit\ for\ our\ team|bolero\ allowance\ benefits\ for\ our\ team|bolero\ allowance\ benefit\ for\ our\ employees|employee\ bolero\ allowance\ benefit\ program|employee\ bolero\ allowance\ benefits\ program|employee\ bolero\ allowance\ benefit\ plan|employees\ bolero\ allowance\ benefit\ program|staff\ bolero\ allowance\ benefit\ program|monthly\ bolero\ allowance\ benefit|monthly\ bolero\ allowance\ benefits|monthly\ bolero\ allowance\ benefit\ program|monthly\ bolero\ allowance\ benefits\ program|monthly\ bolero\ allowance\ benefit\ plan|monthly\ bolero\ allowance\ benefits\ plan|free\ bolero\ allowance\ benefit\ plan|free\ bolero\ allowance\ benefits\ plan|bolero\ allowance\ benefit\ plan\ provided|bolero\ allowance\ benefits\ plan\ provided|bolero\ allowance\ benefit\ program\ provided|bolero\ allowance\ benefit\ package\ provided|our\ bolero\ allowance\ benefits|bolero\-allowance\ benefit\ for\ staff|bolero\-allowance\ benefits\ for\ staff|bolero\-allowance\ benefit\ for\ employees|bolero\-allowance\ benefit\ for\ team|bolero\-allowance\ benefit\ for\ all\ employees|bolero\-allowance\ benefit\ for\ all\ staff|bolero\ allowance\ benefit\ for\ contractors|bolero\ allowance\ benefits\ for\ contractors|bolero\ allowance\ benefit\ scheme|bolero\ allowance\ benefits\ scheme|a\ bolero\-allowance\-benefit|a\ bolero\-allowance\ benefit|a\ bolero\ allowance\-benefit|the\ bolero\-allowance\-benefit|the\ bolero\-allowance\ benefits|the\ bolero\ allowance\-benefits|the\ bolero\-allowance\-benefits|bolero\-allowance\ benefits\ programs|bolero\-allowance\-benefits\ programs|bolero\ allowance\-benefits\ programs|annual\ bolero\ allowance\ benefit|annual\ bolero\ allowance\ benefits|annual\ bolero\ allowance\ benefit\ program|annual\ bolero\ allowance\ benefit\ plan|bolero\ allowance\ benefit\ for\ interns|bolero\ allowance\ benefits\ for\ interns|bolero\ allowance\ benefit\ program\ for\ interns|generous\ bolero\ allowance\ benefit|generous\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ for\ you|bolero\ allowance\ benefits\ for\ you|with\ a\ bolero\ allowance\ benefit|with\ a\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ program\ for\ team|bolero\ allowance\ benefits\ program\ for\ team|bolero\ allowance\ benefit\ plan\ for\ team|bolero\ allowance\ benefits\ plan\ for\ team|bolero\ allowance\ benefit\ program\ for\ the\ team|bolero\ allowance\ benefit\ plan\ for\ the\ team|bolero\ allowance\ benefit\ program\ for\ our\ team|bolero\ allowance\ benefit\ plan\ for\ our\ team|bolero\ allowance\ benefit\ package\ for\ team|bolero\ allowance\ benefits\ package\ for\ team|bolero\ allowance\ benefit\ programs\ for\ team|bolero\ allowance\ benefit\ plans\ for\ team|bolero\ allowance\ benefit\ for\ new\ hires|bolero\ allowance\ benefits\ for\ new\ hires|bolero\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ bolero\ allowance\ benefit|quarterly\ bolero\ allowance\ benefits|quarterly\ bolero\ allowance\ benefit\ program|quarterly\ bolero\ allowance\ benefit\ plan|bolero\ allowances\ benefit|bolero\ allowances\ benefits|bolero\ allowance\ benefit\ monthly|bolero\ allowance\ benefits\ monthly|wellness\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\.\.\.|bolero\ allowance\ benefit\ program\ for\ all\ employees|bolero\ allowance\ benefit\ plan\ for\ all\ staff|bolero\ allowance\ benefit\ package\ for\ employees|bolero\ allowance\ benefit\ program\ for\ contractors|bolero\ allowance\ benefit\ scheme\ for\ employees|bolero\ allowance\ benefit\ for\ all\ team\ members|bolero\ allowance\ benefit\ available\ for\ employees|bolero\ allowance\ benefit\ included\ for\ staff|bolero\ allowance\ benefit\ stipend|bolero\ allowance\ benefit\ of\ \$100|bolero\ allowance\ benefits\ program\ for\ all\ employees|bolero\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ bolero\ allowance\ benefit|free\ monthly\ bolero\ allowance\ benefits|monthly\ free\ bolero\ allowance\ benefit|free\ weekly\ bolero\ allowance\ benefit|free\ annual\ bolero\ allowance\ benefit|free\ quarterly\ bolero\ allowance\ benefit|weekly\ bolero\ allowance\ benefit|weekly\ bolero\ allowance\ benefits|daily\ bolero\ allowance\ benefit|daily\ bolero\ allowance\ benefits|generous\ bolero\ allowance\ benefit\ program|generous\ bolero\ allowance\ benefits\ program|generous\ bolero\ allowance\ benefit\ plan|generous\ bolero\ allowance\ benefit\ package|monthly\ bolero\ allowance\ benefit\ package|monthly\ bolero\ allowance\ benefits\ package|annual\ bolero\ allowance\ benefit\ package|quarterly\ bolero\ allowance\ benefit\ package|weekly\ bolero\ allowance\ benefit\ package|monthly\ bolero\ allowance\ stipend\ benefit|bolero\ allowance\ benefit\ entitlement|bolero\ allowance\ benefits\ entitlement|bolero\ allowance\ benefit\ offer|bolero\ allowance\ benefits\ offer|bolero\ allowance\ benefit\ perk|bolero\ allowance\ benefits\ perk|bolero\ allowance\ benefit\ available\ for\ staff|bolero\ allowance\ benefit\ \(included\)|bolero\ allowance\ benefits\ \(included\)|free\ bolero\ allowance\ benefit\ for\ staff|free\ bolero\ allowance\ benefits\ for\ staff|free\ bolero\ allowance\ benefit\ for\ employees|free\ bolero\ allowance\ benefits\ for\ employees|free\ bolero\ allowance\ benefit\ for\ team|free\ bolero\ allowance\ benefit\ for\ all\ staff|free\ bolero\ allowance\ benefit\ for\ our\ staff|free\ bolero\ allowance\ benefit\ for\ our\ team|our\ bolero\ allowance\ benefit\ program|our\ bolero\ allowance\ benefits\ program|our\ bolero\ allowance\ benefit\ plan|our\ bolero\ allowance\ benefits\ plan|our\ bolero\ allowance\ benefit\ package|our\ bolero\ allowance\ benefits\ package|your\ bolero\ allowance\ benefit\ program|your\ bolero\ allowance\ benefit\ plan|bolero\ allowance\ benefit\ for\ remote\ staff|bolero\ allowance\ benefits\ for\ remote\ staff|bolero\ allowance\ benefit\ for\ remote\ employees|bolero\ allowance\ benefits\ for\ remote\ employees|bolero\ allowance\ benefit\ for\ remote\ team|bolero\ allowance\ benefit\ for\ remote\ workers|bolero\ allowance\ benefit\ for\ remote\ team\ members|remote\ bolero\ allowance\ benefit|remote\ bolero\ allowance\ benefits|remote\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ for\ hybrid\ staff|bolero\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ for\ on\-site\ staff|staff\ bolero\ allowance\ benefit|staff\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ schemes|bolero\ allowance\ benefits\ schemes|bolero\ allowance\ benefit\ of\ \$50|bolero\ allowance\ benefits\ of\ \$50|bolero\ allowance\ benefit\ of\ \$25|bolero\ allowance\ benefit\ of\ \$200|monthly\ free\ bolero\ allowance\ benefits|free\ monthly\ bolero\ allowance\ benefit\ program|with\ bolero\ allowance\ benefits|with\ the\ bolero\ allowance\ benefit|with\ the\ bolero\ allowance\ benefits|our\ bolero\ allowance\ benefit\ for\ staff|our\ bolero\ allowance\ benefits\ for\ staff|our\ bolero\ allowance\ benefit\ for\ employees|our\ bolero\ allowance\ benefit\ for\ team|your\ bolero\ allowance\ benefit\ for\ staff|bolero\ allowance\ benefits\ provided|bolero\ allowance\ benefit\ provided\ for\ staff|weekly\ bolero\ allowance\ benefit\ program|weekly\ bolero\ allowance\ benefits\ program|weekly\ bolero\ allowance\ benefit\ plan|daily\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ for\ part\-timers|bolero\ allowance\ benefits\ for\ part\-timers|bolero\ allowance\ benefit\ for\ part\-time\ staff|bolero\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ bolero\ allowance\ benefit|complimentary\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ for\ vendors|bolero\ allowance\ benefits\ for\ vendors|bolero\ allowance\ benefit\ onsite|bolero\ allowance\ benefits\ onsite|bolero\ allowance\ benefit\ on\-site|bolero\ allowance\ benefit\ for\ seasonal\ staff|bolero\ allowance\ benefits\ for\ seasonal\ staff|bolero\ allowance\ benefit\ for\ temporary\ staff|bolero\ allowance\ benefits\ for\ temporary\ staff|bolero\ allowance\ benefit\ for\ contract\ staff|bolero\ allowance\ benefits\ for\ contract\ staff|bolero\ allowance\ benefits\ for\ on\-site\ staff|bolero\ allowance\ benefits\ for\ on\-site\ employees|bolero\ allowance\ benefits\ for\ hybrid\ staff|bolero\ allowance\ benefits\ for\ hybrid\ employees|bolero\ allowance\ benefit\ for\ hybrid\ team|bolero\ allowance\ benefits\ for\ hybrid\ team|bolero\ allowance\ benefits\ for\ remote\ workers|bolero\ allowance\ benefit\ for\ on\-site\ team|bolero\ allowance\ benefits\ for\ on\-site\ team|bolero\ allowance\ benefit\ for\ on\-site\ workers|bolero\ allowance\ benefits\ for\ on\-site\ workers|bolero\ allowance\ benefit\ included\ for\ everyone|bolero\ allowance\ benefits\ included\ for\ everyone|bolero\ allowance\ benefit\ \(free\)|bolero\ allowance\ benefits\ \(free\)|bolero\ allowance\ benefit\ for\ seasonal\ employees|bolero\ allowance\ benefit\ for\ temporary\ employees|seasonal\ bolero\ allowance\ benefit|temporary\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ for\ seasonal\ workers|bolero\ allowance\ benefits\ for\ seasonal\ workers|bolero\ allowance\ benefit\ for\ contract\ workers|bolero\ allowance\ benefits\ for\ contract\ workers|bolero\ allowance\ benefit\ for\ hybrid\ workers|bolero\ allowance\ benefits\ for\ hybrid\ workers|bolero\ allowance\ benefits\ for\ all\ workers|bolero\ allowance\ benefit\ options|bolero\ allowance\ benefits\ options|bolero\ allowance\ benefit\ option|bolero\ allowance\ benefit\ for\ volunteers|bolero\ allowance\ benefits\ for\ volunteers|bolero\ allowance\ benefits\?|bolero\ allowance\ benefits:|bolero\ allowance\ benefits\.|bolero\ allowance\ benefits!|bolero\ allowance\ benefits\)|bolero\ allowance\ benefit\ included\ for\ all|employees\ bolero\ allowance\ benefit|employees\ bolero\ allowance\ benefits|a\ bolero\ allowance\ benefit\ for\ employees|a\ bolero\ allowance\ benefit\ for\ staff|the\ bolero\ allowance\ benefit\ for\ employees|the\ bolero\ allowance\ benefit\ for\ staff|bolero\ allowance\ benefit\ for\ the\ whole\ team|bolero\ allowance\ benefits\ for\ the\ whole\ team|bolero\ allowance\ benefit\ for\ everybody|bolero\ allowance\ benefits\ for\ everybody|paid\ bolero\ allowance\ benefit|paid\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ reimbursement|bolero\ allowance\ benefits\ reimbursement|bolero\ allowance\ benefit\ for\ new\ staff|bolero\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ bolero\ allowance\ benefit|includes\ generous\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ for\ new\ employees|bolero\ allowance\ benefits\ for\ new\ employees|bolero\ allowance\ benefit\ for\ all|bolero\ allowance\ benefits\ for\ all|bolero\ allowance\ benefit\ for\ the\ staff|bolero\ allowance\ benefits\ for\ the\ staff|bolero\ allowance\ benefit\ for\ the\ employees|bolero\ allowance\ benefits\ for\ the\ employees|bolero\ allowance\ benefit\ for\ people|bolero\ allowance\ benefits\ for\ people|bolero\ allowance\ benefit\ for\ the\ office|bolero\ allowance\ benefits\ for\ the\ office|offers\ bolero\ allowance\ benefit|offers\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ at\ no\ cost|bolero\ allowance\ benefits\ at\ no\ cost|bolero\ allowance\ benefit\ annually|bolero\ allowance\ benefits\ annually|bolero\ allowance\ benefit\ yearly|bolero\ allowance\ benefits\ yearly|bolero\ allowance\ benefit\ for\ staff\ members|bolero\ allowance\ benefits\ for\ staff\ members|bolero\ allowance\ benefit\ of\ \$75|bolero\ allowance\ benefit\ of\ \$150|bolero\ allowance\ benefit\ of\ \$1000|yearly\ bolero\ allowance\ benefit|yearly\ bolero\ allowance\ benefits|we\ offer\ a\ bolero\ allowance\ benefit|we\ offer\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ applies|bolero\ allowance\ benefits\ apply|bolero\ allowance\ benefit\ eligibility|bolero\ allowance\ benefits\ eligibility|bolero\ allowance\ benefit\ for\ freelancers|bolero\ allowance\ benefits\ for\ freelancers|bolero\ allowance\ benefit\ for\ gig\ workers|bolero\ allowance\ benefit\ for\ shift\ workers|bolero\ allowance\ benefit\ for\ night\ staff|bolero\ allowance\ benefit\ for\ weekend\ staff|bolero\ allowance\ benefit\ for\ hourly\ staff|bolero\ allowance\ benefit\ for\ managers|bolero\ allowance\ benefit\ for\ directors|bolero\ allowance\ benefit\ for\ drivers|bolero\ allowance\ benefit\ for\ nurses|bolero\ allowance\ benefit\ for\ trainees|bolero\ allowance\ benefit\ for\ part\-time\ workers|bolero\ allowance\ benefits\ for\ part\-time\ workers|bolero\ allowance\ benefit\ for\ full\-time\ workers|bolero\ allowance\ benefits\ for\ full\-time\ workers|bolero\ allowance\ benefit\ for\ our\ contractors|bolero\ allowance\ benefits\ for\ our\ contractors|bolero\ allowance\ benefit\ of\ \$250|bolero\ allowance\ benefit\ of\ \$300|bolero\ allowance\ benefit\ worth\ \$100|bolero\ allowance\ benefit\ worth\ \$500|bolero\ allowance\ benefit\ up\ to\ \$100|bolero\ allowance\ benefits\ up\ to\ \$100|bolero\ allowance\ benefit\ \(monthly\)|bolero\ allowance\ benefits\ \(monthly\)|bolero\ allowance\ benefit\ \(remote\)|bolero\ allowance\ benefit\ \(for\ employees\)|bolero\ allowance\ benefit\ subsidy|bolero\ allowance\ benefit\ discount|bolero\ allowance\ benefit\ voucher|subsidized\ bolero\ allowance\ benefit|subsidized\ bolero\ allowance\ benefits|company\ bolero\ allowance\ benefit|company\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ –\ program|bolero\ allowance\ benefit\ –\ included|bolero\ allowance\ benefit!!|bolero\ allowance\ benefits!!|bolero\ allowance\ benefit!\?|bolero\ allowance\ benefit\ for\ students|bolero\ allowance\ benefits\ for\ students|bolero\ allowance\ benefit\ for\ learners|bolero\ allowance\ benefits\ for\ learners|bolero\ allowance\ benefit\ for\ pupils|bolero\ allowance\ benefit\ for\ teachers|bolero\ allowance\ benefit\ for\ parents|bolero\ allowance\ benefit\ for\ graduates|bolero\ allowance\ benefit\ for\ alumni|bolero\ allowance\ benefit\ for\ a\ student|student\ bolero\ allowance\ benefit|student\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ credit|bolero\ allowance\ benefits\ credit|bolero\ allowance\ benefit\ credits|bolero\ allowance\ benefit\ worth\ \$250|bolero\ allowance\ benefits\ worth\ \$250|bolero\ allowance\ benefit\ worth\ \$50|bolero\ allowance\ benefit\ worth\ \$200|bolero\ allowance\ benefit\ worth\ \$75|bolero\ allowance\ benefit\ worth\ \$150|bolero\ allowance\ benefit\ of\ \$500|bolero\ allowance\ benefits\ of\ \$500|bolero\ allowance\ benefit\ up\ to\ \$250|bolero\ allowance\ benefits\ up\ to\ \$250|bolero\ allowance\ benefit\ allowance|bolero\ allowance\ benefits\ allowance|bolero\ allowance\ benefit\ cashback|bolero\ allowance\ benefit\ rebate|bolero\ allowance\ benefit\ refund|bolero\ allowance\ benefit\-programs|bolero\ allowance\ benefits\-programs|bolero\ allowance\ benefit\-plans|bolero\ allowance\ benefit\-packages|bolero\ allowance\ benefit–program|bolero\ allowance\ benefit–programs|bolero\ allowance\ benefit–plan|bolero\ allowance\ benefit–plans|bolero\ allowance\ benefit–package|bolero\ allowance\ benefit–packages|bolero\ allowance\ benefits–program|bolero\ allowance\ benefits–programs|bolero\ allowance\ benefit—program|bolero\ allowance\ benefit—programs|bolero\ allowance\ benefit—plan|bolero\ allowance\ benefit—package|bolero\ allowance\ benefit\ \(staff\)|bolero\ allowance\ benefits\ \(staff\)|bolero\ allowance\ benefit\ \(employees\)|bolero\ allowance\ benefit\ \(team\)|bolero\ allowance\ benefit\ \(all\ staff\)|bolero\ allowance\ benefit\ \(everyone\)|bolero\ allowance\ benefit\ \(for\ staff\)|no\ bolero\ allowance\ benefit|no\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ policy|bolero\ allowance\ benefits\ policy|bolero\ allowance\ benefit\ policies|bolero\ allowance\ benefits–plan|bolero\ allowance\ benefits–plans|bolero\ allowance\ benefits–package|bolero\ allowance\ benefits–packages|bolero\ allowance\ benefits—program|bolero\ allowance\ benefits—programs|bolero\ allowance\ benefits—plan|bolero\ allowance\ benefits—plans|bolero\ allowance\ benefits—package|bolero\ allowance\ benefits—packages|bolero\ allowance\ benefit—plans|bolero\ allowance\ benefit—packages|bolero\ allowance\ benefit\-perk|bolero\ allowance\ benefit\-perks|bolero\ allowance\ benefits\-perk|bolero\ allowance\ benefit\-scheme|bolero\ allowance\ benefit\-schemes|bolero\ allowance\ benefit\-option|bolero\ allowance\ benefit\-options|bolero\ allowance\ benefit\-policy|bolero\ allowance\ benefit\-policies|bolero\ allowance\ benefit\-entitlement|bolero\ allowance\ benefit\-reimbursement|bolero\ allowance\ benefit\-stipend|bolero\ allowance\ benefit\-allowance|a\ bolero\ allowance\ benefit\ plan|a\ bolero\ allowance\ benefit\ plans|a\ bolero\ allowance\ benefit\ package|a\ bolero\ allowance\ benefit\ packages|a\ bolero\ allowance\ benefits\ plan|a\ bolero\ allowance\ benefits\ package|a\ bolero\ allowance\ benefit\ perk|a\ bolero\ allowance\ benefit\ scheme|a\ bolero\ allowance\ benefit\ policy|the\ bolero\ allowance\ benefit\ plan|the\ bolero\ allowance\ benefit\ package|the\ bolero\ allowance\ benefits\ plan|the\ bolero\ allowance\ benefits\ package|the\ bolero\ allowance\ benefit\ perk|the\ bolero\ allowance\ benefit\ scheme|bolero\ allowance\ benefit\ today|bolero\ allowance\ benefits\ today|bolero\ allowance\ benefit\ now|bolero\ allowance\ benefits\ now|bolero\ allowance\ benefit\ plan\ today|bolero\ allowance\ benefit\ program\ today|bolero\ allowance\ benefit\ of\ \$400|bolero\ allowance\ benefits\ of\ \$400|bolero\ allowance\ benefit\ worth\ \$400|bolero\ allowance\ benefits\ worth\ \$400|bolero\ allowance\ benefit\ up\ to\ \$400|bolero\ allowance\ benefits\ up\ to\ \$400|bolero\ allowance\ benefit\ of\ \$600|bolero\ allowance\ benefits\ of\ \$600|bolero\ allowance\ benefit\ worth\ \$600|bolero\ allowance\ benefits\ worth\ \$600|bolero\ allowance\ benefit\ up\ to\ \$600|bolero\ allowance\ benefits\ up\ to\ \$600|bolero\ allowance\ benefit\ of\ \$800|bolero\ allowance\ benefits\ of\ \$800|bolero\ allowance\ benefit\ worth\ \$800|bolero\ allowance\ benefits\ worth\ \$800|bolero\ allowance\ benefit\ up\ to\ \$800|bolero\ allowance\ benefits\ up\ to\ \$800|bolero\ allowance\ benefit\ for\ dads|bolero\ allowance\ benefits\ for\ dads|bolero\ allowance\ benefit\ for\ fathers|bolero\ allowance\ benefits\ for\ fathers|bolero\ allowance\ benefits\ for\ parents|bolero\ allowance\ benefit\ for\ crew|bolero\ allowance\ benefits\ for\ crew|bolero\ allowance\ benefit\ for\ aides|bolero\ allowance\ benefits\ for\ aides|bolero\ allowance\ benefit\ for\ temps|bolero\ allowance\ benefits\ for\ temps|bolero\ allowance\ benefit\ for\ helpers|bolero\ allowance\ benefits\ for\ helpers|bolero\ allowance\ benefit\ for\ apprentices|bolero\ allowance\ benefits\ for\ apprentices|bolero\ allowance\ benefit\ for\ applicants|bolero\ allowance\ benefits\ for\ applicants|bolero\ allowance\ benefit\ for\ candidates|bolero\ allowance\ benefits\ for\ candidates|bolero\ allowance\ benefit\ for\ executives|bolero\ allowance\ benefits\ for\ executives|bolero\ allowance\ benefit\ bonus|bolero\ allowance\ benefits\ bonus|bolero\ allowance\ benefit\ grant|bolero\ allowance\ benefits\ grant|bolero\ allowance\ benefit\ points|bolero\ allowance\ benefits\ points|bolero\ allowance\ benefit\ reward|bolero\ allowance\ benefits\ reward|bolero\ allowance\ benefit\ coverage|bolero\ allowance\ benefits\ coverage|bolero\ allowance\ benefit\ fund|bolero\ allowance\ benefits\ fund|bolero\ allowance\ benefit\ support|bolero\ allowance\ benefits\ support|additional\ bolero\ allowance\ benefit|additional\ bolero\ allowance\ benefits|extra\ bolero\ allowance\ benefit|extra\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ \$400|bolero\ allowance\ benefits\ \$400|bolero\ allowance\ benefit\ \$600|bolero\ allowance\ benefits\ \$600|bolero\ allowance\ benefit\ \$800|bolero\ allowance\ benefits\ \$800|bolero\ allowance\ benefit\ \$900|bolero\ allowance\ benefits\ \$900|bolero\ allowance\ benefit\ of\ \$900|bolero\ allowance\ benefits\ of\ \$900|bolero\ allowance\ benefit\ worth\ \$900|bolero\ allowance\ benefits\ worth\ \$900|bolero\ allowance\ benefit\ up\ to\ \$900|bolero\ allowance\ benefits\ up\ to\ \$900|bolero\ allowance\ benefit\ for\ moms|bolero\ allowance\ benefits\ for\ moms|bolero\ allowance\ benefit\ for\ mothers|bolero\ allowance\ benefits\ for\ mothers|bolero\ allowance\ benefit\ for\ kids|bolero\ allowance\ benefits\ for\ kids|bolero\ allowance\ benefit\ for\ children|bolero\ allowance\ benefits\ for\ children|bolero\ allowance\ benefit\ for\ seniors|bolero\ allowance\ benefits\ for\ seniors|bolero\ allowance\ benefit\ for\ retirees|bolero\ allowance\ benefits\ for\ retirees|bolero\ allowance\ benefit\ for\ veterans|bolero\ allowance\ benefits\ for\ veterans|bolero\ allowance\ benefit\ for\ spouses|bolero\ allowance\ benefits\ for\ spouses|bolero\ allowance\ benefit\ for\ partners|bolero\ allowance\ benefits\ for\ partners|bolero\ allowance\ benefit\ for\ families|bolero\ allowance\ benefits\ for\ families|bolero\ allowance\ benefit\ for\ dependents|bolero\ allowance\ benefits\ for\ dependents|bolero\ allowance\ benefit\ card|bolero\ allowance\ benefits\ card|bolero\ allowance\ benefit\ pass|bolero\ allowance\ benefits\ pass|bolero\ allowance\ benefit\ access|bolero\ allowance\ benefits\ access|bolero\ allowance\ benefit\ entry|bolero\ allowance\ benefits\ entry|bolero\ allowance\ benefit\ \$1000|bolero\ allowance\ benefits\ \$1000|bolero\ allowance\ benefit\ worth\ \$1000|bolero\ allowance\ benefits\ worth\ \$1000|bolero\ allowance\ benefit\ up\ to\ \$1000|bolero\ allowance\ benefits\ up\ to\ \$1000|bolero\ allowance\ benefit\ \$125|bolero\ allowance\ benefits\ \$125|bolero\ allowance\ benefit\ \$175|bolero\ allowance\ benefits\ \$175|bolero\ allowance\ benefit\ for\ grandparents|bolero\ allowance\ benefits\ for\ grandparents|bolero\ allowance\ benefit\ for\ toddlers|bolero\ allowance\ benefits\ for\ toddlers|bolero\ allowance\ benefit\ for\ infants|bolero\ allowance\ benefits\ for\ infants|bolero\ allowance\ benefit\ for\ babies|bolero\ allowance\ benefits\ for\ babies|bolero\ allowance\ benefit\ for\ teens|bolero\ allowance\ benefits\ for\ teens|bolero\ allowance\ benefit\ for\ teenagers|bolero\ allowance\ benefits\ for\ teenagers|bolero\ allowance\ benefit\ for\ adults|bolero\ allowance\ benefits\ for\ adults|bolero\ allowance\ benefit\ for\ women|bolero\ allowance\ benefits\ for\ women|bolero\ allowance\ benefit\ for\ men|bolero\ allowance\ benefits\ for\ men|bolero\ allowance\ benefit\ for\ girls|bolero\ allowance\ benefits\ for\ girls|bolero\ allowance\ benefit\ for\ boys|bolero\ allowance\ benefits\ for\ boys|bolero\ allowance\ benefit\ ticket|bolero\ allowance\ benefits\ ticket|bolero\ allowance\ benefits\ voucher|bolero\ allowance\ benefit\ membership|bolero\ allowance\ benefits\ membership|bolero\ allowance\ benefit\ subscription|bolero\ allowance\ benefits\ subscription|bolero\ allowance\ benefit\ \$1500|bolero\ allowance\ benefits\ \$1500|bolero\ allowance\ benefit\ worth\ \$1500|bolero\ allowance\ benefits\ worth\ \$1500|bolero\ allowance\ benefit\ up\ to\ \$1500|bolero\ allowance\ benefits\ up\ to\ \$1500|bolero\ allowance\ benefit\ \$225|bolero\ allowance\ benefits\ \$225|bolero\ allowance\ benefit\ \$275|bolero\ allowance\ benefits\ \$275|bolero\ allowance\ benefit\ is\ included|bolero\ allowance\ benefits\ are\ included|bolero\ allowance\ benefit\ is\ provided|bolero\ allowance\ benefits\ are\ provided|bolero\ allowance\ benefit\ \-\ included|bolero\ allowance\ benefits\ \-\ included|bolero\ allowance\ benefit\ \-\ provided|bolero\ allowance\ benefits\ \-\ provided|a\ monthly\ bolero\ allowance\ benefit|a\ monthly\ bolero\ allowance\ benefits|the\ monthly\ bolero\ allowance\ benefit|bolero\ allowance\ benefit\ per\ month|bolero\ allowance\ benefits\ per\ month|bolero\ allowance\ benefit\ per\ year|bolero\ allowance\ benefits\ per\ year|bolero\ allowance\ benefit\ \(worth\ \$100\)|bolero\ allowance\ benefits\ \(worth\ \$100\)|bolero\ allowance\ benefit\ \&\ more|bolero\ allowance\ benefits\ \&\ more|bolero\ allowance\ benefit\ from\ day\ one|bolero\ allowance\ benefits\ from\ day\ one|bolero\ allowance\ benefit\ for\ every\ employee|bolero\ allowance\ benefits\ for\ every\ employee|bolero\ allowance\ benefit\ for\ each\ employee|bolero\ allowance\ benefits\ for\ each\ employee|bolero\ allowance\ benefit\ for\ every\ worker|bolero\ allowance\ benefits\ for\ every\ worker|bolero\ allowance\ benefit\ for\ each\ worker|bolero\ allowance\ benefits\ for\ each\ worker|bolero\ allowance\ benefit\ for\ employee|bolero\ allowance\ benefits\ for\ employee|bolero\ allowance\ benefit\ for\ worker|bolero\ allowance\ benefits\ for\ worker|bolero\ allowance\ benefit\ for\ all\ the\ staff|bolero\ allowance\ benefits\ for\ all\ the\ staff|bolero\ allowance\ benefit\ for\ all\ the\ employees|bolero\ allowance\ benefits\ for\ all\ the\ employees|bolero\ allowance\ benefit\ perks|bolero\ allowance\ benefits\ perks|bolero\ allowance\ benefit\ weekly|bolero\ allowance\ benefits\ weekly|bolero\ allowance\ benefit\ \$700|bolero\ allowance\ benefits\ \$700|bolero\ allowance\ benefit\ \$500|bolero\ allowance\ benefits\ \$500|bolero\ allowance\ benefit\ worth\ \$950|bolero\ allowance\ benefits\ worth\ \$950|bolero\ allowance\ benefit\ worth\ \$700|bolero\ allowance\ benefits\ worth\ \$700|bolero\ allowance\ benefit\ up\ to\ \$700|bolero\ allowance\ benefits\ up\ to\ \$700|bolero\ allowance\ benefit\ for\ sons|bolero\ allowance\ benefits\ for\ sons|bolero\ allowance\ benefit\ for\ daughters|bolero\ allowance\ benefits\ for\ daughters|bolero\ allowance\ benefit\ for\ siblings|bolero\ allowance\ benefits\ for\ siblings|bolero\ allowance\ benefit\ for\ brothers|bolero\ allowance\ benefits\ for\ brothers|bolero\ allowance\ benefit\ for\ sisters|bolero\ allowance\ benefits\ for\ sisters|bolero\ allowance\ benefit\ for\ husbands|bolero\ allowance\ benefits\ for\ husbands|bolero\ allowance\ benefit\ for\ wives|bolero\ allowance\ benefits\ for\ wives|bolero\ allowance\ benefit\ for\ grandchildren|bolero\ allowance\ benefits\ for\ grandchildren|bolero\ allowance\ benefit\ for\ nieces|bolero\ allowance\ benefits\ for\ nieces|bolero\ allowance\ benefit\ for\ nephews|bolero\ allowance\ benefits\ for\ nephews|bolero\ allowance\ benefit\ for\ uncles|bolero\ allowance\ benefits\ for\ uncles|bolero\ allowance\ benefit\ for\ aunts|bolero\ allowance\ benefits\ for\ aunts|bolero\ allowance\ benefit\ for\ cousins|bolero\ allowance\ benefits\ for\ cousins|bolero\ allowance\ benefit\ wallet|bolero\ allowance\ benefits\ wallet|bolero\ allowance\ benefit\ gift|bolero\ allowance\ benefits\ gift|bolero\ allowance\ benefit\ coupon|bolero\ allowance\ benefits\ coupon|bolero\ allowance\ benefit\ deal|bolero\ allowance\ benefits\ deal|bolero\ allowance\ benefit\ credit\ card|bolero\ allowance\ benefits\ credit\ card|bolero\ allowance\ benefit\ gift\ card|bolero\ allowance\ benefits\ gift\ card|bolero\ allowance\ benefit\ \$2000|bolero\ allowance\ benefits\ \$2000|bolero\ allowance\ benefit\ worth\ \$2000|bolero\ allowance\ benefits\ worth\ \$2000|bolero\ allowance\ benefit\ up\ to\ \$2000|bolero\ allowance\ benefits\ up\ to\ \$2000|bolero\ allowance\ benefit\ \$325|bolero\ allowance\ benefits\ \$325|bolero\ allowance\ benefit\ \$375|bolero\ allowance\ benefits\ \$375|bolero\ allowance\ benefit…|bolero\ allowance\ benefits…|bolero\ allowance\ benefit\ …|bolero\ allowance\ benefits\ …|bolero\ allowance\ benefit\-|bolero\ allowance\ benefits\-|bolero\ allowance\ benefit\ \-|bolero\ allowance\ benefits\ \-|bolero\ allowance\ benefit–|bolero\ allowance\ benefits–|bolero\ allowance\ benefit—|bolero\ allowance\ benefits—|bolero\ allowance\ benefit\ wallet\ for\ employees|bolero\ allowance\ benefits\ wallet\ for\ employees|bolero\ allowance\ benefit\ wallet\ for\ staff|bolero\ allowance\ benefits\ wallet\ for\ staff|bolero\ allowance\ benefit\ for\ in\-laws|bolero\ allowance\ benefits\ for\ in\-laws|bolero\ allowance\ benefit\ for\ stepchildren|bolero\ allowance\ benefits\ for\ stepchildren|bolero\ allowance\ benefit\ for\ stepkids|bolero\ allowance\ benefits\ for\ stepkids|bolero\ allowance\ benefit\ for\ foster\ children|bolero\ allowance\ benefits\ for\ foster\ children|bolero\ allowance\ benefit\ for\ adopted\ children|bolero\ allowance\ benefits\ for\ adopted\ children|bolero\ allowance\ benefit\ for\ godchildren|bolero\ allowance\ benefits\ for\ godchildren|bolero\ allowance\ benefit\ for\ grandsons|bolero\ allowance\ benefits\ for\ grandsons|bolero\ allowance\ benefit\ for\ granddaughters|bolero\ allowance\ benefits\ for\ granddaughters|bolero\ allowance\ benefit\ for\ great\-grandchildren|bolero\ allowance\ benefits\ for\ great\-grandchildren|bolero\ allowance\ benefit\ for\ parents\-in\-law|bolero\ allowance\ benefits\ for\ parents\-in\-law|bolero\ allowance\ benefit\ for\ mothers\-in\-law|bolero\ allowance\ benefits\ for\ mothers\-in\-law|bolero\ allowance\ benefit\ for\ fathers\-in\-law|bolero\ allowance\ benefits\ for\ fathers\-in\-law|bolero\ allowance\ benefit\ for\ sisters\-in\-law|bolero\ allowance\ benefits\ for\ sisters\-in\-law|bolero\ allowance\ benefit\ for\ brothers\-in\-law|bolero\ allowance\ benefits\ for\ brothers\-in\-law|bolero\ allowance\ benefit\ check|bolero\ allowance\ benefits\ check|bolero\ allowance\ benefit\ payout|bolero\ allowance\ benefits\ payout|bolero\ allowance\ benefit\ app|bolero\ allowance\ benefits\ app|bolero\ allowance\ benefit\ portal|bolero\ allowance\ benefits\ portal|bolero\ allowance\ benefit\ account|bolero\ allowance\ benefits\ account|bolero\ allowance\ benefit\ balance|bolero\ allowance\ benefits\ balance|bolero\ allowance\ benefit\ \$2500|bolero\ allowance\ benefits\ \$2500|bolero\ allowance\ benefit\ worth\ \$2500|bolero\ allowance\ benefits\ worth\ \$2500|bolero\ allowance\ benefit\ up\ to\ \$2500|bolero\ allowance\ benefits\ up\ to\ \$2500|bolero\ allowance\ benefit\ \$100|bolero\ allowance\ benefits\ \$100|bolero\ allowance\ benefit\ \$425|bolero\ allowance\ benefits\ \$425|bolero\ allowance\ benefit\ \$475|bolero\ allowance\ benefits\ \$475|bolero\ allowance\ benefit\ each\ month|bolero\ allowance\ benefits\ each\ month|bolero\ allowance\ benefit\ every\ month|bolero\ allowance\ benefits\ every\ month|bolero\ allowance\ benefit\ each\ year|bolero\ allowance\ benefits\ each\ year|bolero\ allowance\ benefit\ every\ year|bolero\ allowance\ benefits\ every\ year|bolero\ allowance\ benefit\ each\ week|bolero\ allowance\ benefits\ each\ week|bolero\ allowance\ benefit\ every\ week|bolero\ allowance\ benefits\ every\ week|bolero\ allowance\ benefit\ each\ day|bolero\ allowance\ benefits\ each\ day|bolero\ allowance\ benefit\ every\ day|bolero\ allowance\ benefits\ every\ day|bolero\ allowance\ benefit\ per\ week|bolero\ allowance\ benefits\ per\ week|bolero\ allowance\ benefit\ per\ day|bolero\ allowance\ benefits\ per\ day|bolero\ allowance\ benefit;|bolero\ allowance\ benefits;|bolero\ allowance\ benefit,|bolero\ allowance\ benefits,|bolero\ allowance\ benefit\ check\ for\ employees|bolero\ allowance\ benefits\ check\ for\ employees|bolero\ allowance\ benefit\ account\ for\ staff|bolero\ allowance\ benefits\ account\ for\ staff|free\ bolero\ allowance\ benefits\ for\ all\ staff|free\ bolero\ allowance\ benefit\ for\ all\ employees|free\ bolero\ allowance\ benefits\ for\ all\ employees|free\ bolero\ allowance\ benefits\ for\ team|free\ bolero\ allowance\ benefit\ for\ volunteers|free\ bolero\ allowance\ benefits\ for\ volunteers|free\ bolero\ allowance\ benefit\ for\ workers|free\ bolero\ allowance\ benefits\ for\ workers|free\ bolero\ allowance\ benefit\ for\ everyone|free\ bolero\ allowance\ benefits\ for\ everyone|free\ bolero\ allowance\ benefit\ for\ team\ members|free\ bolero\ allowance\ benefits\ for\ team\ members|free\ bolero\ allowance\ benefit\ for\ colleagues|free\ bolero\ allowance\ benefits\ for\ colleagues|includes\ bolero\ allowance\ benefit\ for\ staff|includes\ bolero\ allowance\ benefits\ for\ staff|includes\ bolero\ allowance\ benefit\ for\ employees|includes\ bolero\ allowance\ benefits\ for\ employees|includes\ bolero\ allowance\ benefit\ for\ all\ staff|includes\ bolero\ allowance\ benefits\ for\ all\ staff|includes\ bolero\ allowance\ benefit\ for\ all\ employees|includes\ bolero\ allowance\ benefits\ for\ all\ employees|includes\ bolero\ allowance\ benefit\ for\ team|includes\ bolero\ allowance\ benefits\ for\ team|includes\ bolero\ allowance\ benefit\ for\ volunteers|includes\ bolero\ allowance\ benefits\ for\ volunteers|includes\ bolero\ allowance\ benefit\ for\ workers|includes\ bolero\ allowance\ benefits\ for\ workers|includes\ bolero\ allowance\ benefit\ for\ everyone|includes\ bolero\ allowance\ benefits\ for\ everyone|includes\ bolero\ allowance\ benefit\ for\ team\ members|includes\ bolero\ allowance\ benefits\ for\ team\ members|includes\ bolero\ allowance\ benefit\ for\ colleagues|includes\ bolero\ allowance\ benefits\ for\ colleagues|with\ bolero\ allowance\ benefit\ for\ staff|with\ bolero\ allowance\ benefits\ for\ staff|with\ bolero\ allowance\ benefit\ for\ employees|with\ bolero\ allowance\ benefits\ for\ employees|with\ bolero\ allowance\ benefit\ for\ all\ staff|with\ bolero\ allowance\ benefits\ for\ all\ staff|with\ bolero\ allowance\ benefit\ for\ all\ employees|with\ bolero\ allowance\ benefits\ for\ all\ employees|with\ bolero\ allowance\ benefit\ for\ team|with\ bolero\ allowance\ benefits\ for\ team|with\ bolero\ allowance\ benefit\ for\ volunteers|with\ bolero\ allowance\ benefits\ for\ volunteers|with\ bolero\ allowance\ benefit\ for\ workers|with\ bolero\ allowance\ benefits\ for\ workers|with\ bolero\ allowance\ benefit\ for\ everyone|with\ bolero\ allowance\ benefits\ for\ everyone|with\ bolero\ allowance\ benefit\ for\ team\ members|with\ bolero\ allowance\ benefits\ for\ team\ members|with\ bolero\ allowance\ benefit\ for\ colleagues|with\ bolero\ allowance\ benefits\ for\ colleagues|our\ bolero\ allowance\ benefits\ for\ employees|our\ bolero\ allowance\ benefit\ for\ all\ staff|our\ bolero\ allowance\ benefits\ for\ all\ staff|our\ bolero\ allowance\ benefit\ for\ all\ employees|our\ bolero\ allowance\ benefits\ for\ all\ employees|our\ bolero\ allowance\ benefits\ for\ team|our\ bolero\ allowance\ benefit\ for\ volunteers|our\ bolero\ allowance\ benefits\ for\ volunteers|our\ bolero\ allowance\ benefit\ for\ workers|our\ bolero\ allowance\ benefits\ for\ workers|our\ bolero\ allowance\ benefit\ for\ everyone|our\ bolero\ allowance\ benefits\ for\ everyone|our\ bolero\ allowance\ benefit\ for\ team\ members|our\ bolero\ allowance\ benefits\ for\ team\ members|our\ bolero\ allowance\ benefit\ for\ colleagues|our\ bolero\ allowance\ benefits\ for\ colleagues|your\ bolero\ allowance\ benefits\ for\ staff|your\ bolero\ allowance\ benefit\ for\ employees|your\ bolero\ allowance\ benefits\ for\ employees|your\ bolero\ allowance\ benefit\ for\ all\ staff|your\ bolero\ allowance\ benefits\ for\ all\ staff|your\ bolero\ allowance\ benefit\ for\ all\ employees|your\ bolero\ allowance\ benefits\ for\ all\ employees|your\ bolero\ allowance\ benefit\ for\ team|your\ bolero\ allowance\ benefits\ for\ team|your\ bolero\ allowance\ benefit\ for\ volunteers|your\ bolero\ allowance\ benefits\ for\ volunteers|your\ bolero\ allowance\ benefit\ for\ workers|your\ bolero\ allowance\ benefits\ for\ workers|your\ bolero\ allowance\ benefit\ for\ everyone|your\ bolero\ allowance\ benefits\ for\ everyone|your\ bolero\ allowance\ benefit\ for\ team\ members|your\ bolero\ allowance\ benefits\ for\ team\ members|your\ bolero\ allowance\ benefit\ for\ colleagues|your\ bolero\ allowance\ benefits\ for\ colleagues|bolero\ allowance\ benefit\ for\ widows|bolero\ allowance\ benefits\ for\ widows|bolero\ allowance\ benefit\ for\ widowers|bolero\ allowance\ benefits\ for\ widowers|bolero\ allowance\ benefit\ for\ orphans|bolero\ allowance\ benefits\ for\ orphans|bolero\ allowance\ benefit\ for\ foster\ parents|bolero\ allowance\ benefits\ for\ foster\ parents|bolero\ allowance\ benefit\ for\ single\ parents|bolero\ allowance\ benefits\ for\ single\ parents|bolero\ allowance\ benefit\ for\ new\ parents|bolero\ allowance\ benefits\ for\ new\ parents|bolero\ allowance\ benefit\ for\ expecting\ mothers|bolero\ allowance\ benefits\ for\ expecting\ mothers|bolero\ allowance\ benefit\ for\ pregnant\ women|bolero\ allowance\ benefits\ for\ pregnant\ women|bolero\ allowance\ benefit\ helpline|bolero\ allowance\ benefits\ helpline|bolero\ allowance\ benefit\ hotline|bolero\ allowance\ benefits\ hotline|bolero\ allowance\ benefit\ center|bolero\ allowance\ benefits\ center|bolero\ allowance\ benefit\ centre|bolero\ allowance\ benefits\ centre|bolero\ allowance\ benefit\ office|bolero\ allowance\ benefits\ office|bolero\ allowance\ benefit\ desk|bolero\ allowance\ benefits\ desk|bolero\ allowance\ benefit\ line|bolero\ allowance\ benefits\ line|bolero\ allowance\ benefit\ \$3000|bolero\ allowance\ benefits\ \$3000|bolero\ allowance\ benefit\ worth\ \$3000|bolero\ allowance\ benefits\ worth\ \$3000|bolero\ allowance\ benefit\ up\ to\ \$3000|bolero\ allowance\ benefits\ up\ to\ \$3000|bolero\ allowance\ benefit\ \$525|bolero\ allowance\ benefits\ \$525|bolero\ allowance\ benefit\ \$575|bolero\ allowance\ benefits\ \$575|bolero\ allowance\ benefit\ twice\ a\ month|bolero\ allowance\ benefits\ twice\ a\ month|bolero\ allowance\ benefit\ twice\ a\ year|bolero\ allowance\ benefits\ twice\ a\ year|bolero\ allowance\ benefit\ once\ a\ month|bolero\ allowance\ benefits\ once\ a\ month|bolero\ allowance\ benefit\ once\ a\ year|bolero\ allowance\ benefits\ once\ a\ year|bolero\ allowance\ benefit\.\.|bolero\ allowance\ benefits\.\.|free\ bolero\-allowance\ benefit|free\ bolero\-allowance\ benefits|includes\ bolero\-allowance\ benefit|includes\ bolero\-allowance\ benefits|with\ bolero\-allowance\ benefit|with\ bolero\-allowance\ benefits|our\ bolero\-allowance\ benefit|our\ bolero\-allowance\ benefits|your\ bolero\-allowance\ benefit|your\ bolero\-allowance\ benefits|a\ bolero\-allowance\ benefits|the\ bolero\-allowance\ benefit|monthly\ bolero\-allowance\ benefit|monthly\ bolero\-allowance\ benefits|annual\ bolero\-allowance\ benefit|annual\ bolero\-allowance\ benefits|generous\ bolero\-allowance\ benefit|generous\ bolero\-allowance\ benefits|paid\ bolero\-allowance\ benefit|paid\ bolero\-allowance\ benefits|bolero\-allowance\ benefits\ for\ employees|bolero\-allowance\ benefits\ for\ all\ staff|bolero\-allowance\ benefits\ for\ all\ employees|bolero\-allowance\ benefits\ for\ team|bolero\-allowance\ benefit\ for\ volunteers|bolero\-allowance\ benefits\ for\ volunteers|bolero\-allowance\ benefit\ for\ workers|bolero\-allowance\ benefits\ for\ workers|bolero\-allowance\ benefit\ for\ everyone|bolero\-allowance\ benefits\ for\ everyone|bolero\-allowance\ benefit\ for\ team\ members|bolero\-allowance\ benefits\ for\ team\ members|bolero\-allowance\ benefit\ for\ colleagues|bolero\-allowance\ benefits\ for\ colleagues|bolero\-allowance\ benefit\ for\ contractors|bolero\-allowance\ benefits\ for\ contractors|bolero\-allowance\ benefit\ for\ interns|bolero\-allowance\ benefits\ for\ interns|bolero\-allowance\ benefit\ package|bolero\-allowance\ benefits\ package|bolero\-allowance\ benefit\ scheme|bolero\-allowance\ benefits\ scheme|bolero\-allowance\ benefit\ policy|bolero\-allowance\ benefits\ policy|bolero\-allowance\ benefit\ perk|bolero\-allowance\ benefits\ perk|bolero\-allowance\ benefit\ options|bolero\-allowance\ benefits\ options|bolero\ allowance\ benefit\ \$3500|bolero\ allowance\ benefits\ \$3500|bolero\ allowance\ benefit\ worth\ \$3500|bolero\ allowance\ benefits\ worth\ \$3500|bolero\ allowance\ benefit\ up\ to\ \$3500|bolero\ allowance\ benefits\ up\ to\ \$3500|bolero\ allowance\ benefit\ \$625|bolero\ allowance\ benefits\ \$625|bolero\ allowance\ benefit\ \$675|bolero\ allowance\ benefits\ \$675|bolero\ allowance\ benefit\ for\ stepparents|bolero\ allowance\ benefits\ for\ stepparents|bolero\ allowance\ benefit\ for\ stepmothers|bolero\ allowance\ benefits\ for\ stepmothers|bolero\ allowance\ benefit\ for\ stepfathers|bolero\ allowance\ benefits\ for\ stepfathers|bolero\ allowance\ benefit\ for\ godparents|bolero\ allowance\ benefits\ for\ godparents|bolero\ allowance\ benefit\ for\ godmothers|bolero\ allowance\ benefits\ for\ godmothers|bolero\ allowance\ benefit\ for\ godfathers|bolero\ allowance\ benefits\ for\ godfathers|bolero\ allowance\ benefit\ for\ boyfriends|bolero\ allowance\ benefits\ for\ boyfriends|bolero\ allowance\ benefit\ for\ girlfriends|bolero\ allowance\ benefits\ for\ girlfriends|bolero\ allowance\ benefit\ marketplace|bolero\ allowance\ benefits\ marketplace|bolero\ allowance\ benefit\ store|bolero\ allowance\ benefits\ store|bolero\ allowance\ benefit\ shop|bolero\ allowance\ benefits\ shop|bolero\ allowance\ benefit\ catalog|bolero\ allowance\ benefits\ catalog|bolero\ allowance\ benefit\ catalogue|bolero\ allowance\ benefits\ catalogue|bolero\ allowance\ benefit\ directory|bolero\ allowance\ benefits\ directory|bolero\ allowance\ benefit\ guide|bolero\ allowance\ benefits\ guide|bolero\ allowance\ benefit\ handbook|bolero\ allowance\ benefits\ handbook|bolero\ allowance\ benefit\ every\ other\ month|bolero\ allowance\ benefits\ every\ other\ month|bolero\ allowance\ benefit\ every\ other\ year|bolero\ allowance\ benefits\ every\ other\ year|bolero\ allowance\ benefit\ every\ other\ week|bolero\ allowance\ benefits\ every\ other\ week|bolero\ allowance\ benefit\ twice\ weekly|bolero\ allowance\ benefits\ twice\ weekly|bolero\ allowance\ benefit\ twice\ monthly|bolero\ allowance\ benefits\ twice\ monthly|bolero\ allowance\ benefit\ twice\ yearly|bolero\ allowance\ benefits\ twice\ yearly|bolero\ allowance\ benefit\ once\ weekly|bolero\ allowance\ benefits\ once\ weekly|bolero\ allowance\ benefits\.\.\.|"bolero\ allowance\ benefit"|"bolero\ allowance\ benefits"|'bolero\ allowance\ benefit'|'bolero\ allowance\ benefits'|“bolero\ allowance\ benefit”|“bolero\ allowance\ benefits”|‘bolero\ allowance\ benefit’|‘bolero\ allowance\ benefits’|\[bolero\ allowance\ benefit\]|\[bolero\ allowance\ benefits\]|\{bolero\ allowance\ benefit\}|\{bolero\ allowance\ benefits\}|«bolero\ allowance\ benefit»|«bolero\ allowance\ benefits»|\(bolero\ allowance\ benefit|\(bolero\ allowance\ benefits|\[bolero\ allowance\ benefit|\[bolero\ allowance\ benefits|bolero​\ allowance\ benefit|bolero​\ allowance\ benefits|bolero\ allowance\ bene​fit|bolero\ allowance\ bene​fits|bolero‌\ allowance\ benefit|bolero‌\ allowance\ benefits|bolero\ allowance\ bene‌fit|bolero\ allowance\ bene‌fits|bolero‍\ allowance\ benefit|bolero‍\ allowance\ benefits|bolero\ allowance\ bene‍fit|bolero\ allowance\ bene‍fits|bolero­\ allowance\ benefit|bolero­\ allowance\ benefits|bolero\ allowance\ bene­fit|bolero\ allowance\ bene­fits|bolero⁠\ allowance\ benefit|bolero⁠\ allowance\ benefits|bolero\ allowance\ bene⁠fit|bolero\ allowance\ bene⁠fits|bolero﻿\ allowance\ benefit|bolero﻿\ allowance\ benefits|bolero\ allowance\ bene﻿fit|bolero\ allowance\ bene﻿fits|bolero\ allowance\ benefit\ \&\ perks|bolero\ allowance\ benefits\ \&\ perks|bolero\ allowance\ benefit\ \+\ perks|bolero\ allowance\ benefits\ \+\ perks|bolero\ allowance\ benefit\ \&\ benefits|bolero\ allowance\ benefits\ \&\ benefits|bolero\ allowance\ benefit\ \+\ benefits|bolero\ allowance\ benefits\ \+\ benefits|bolero\ allowance\ benefit\ \&\ extras|bolero\ allowance\ benefits\ \&\ extras|bolero\ allowance\ benefit\ \+\ extras|bolero\ allowance\ benefits\ \+\ extras|plus\ bolero\ allowance\ benefit|plus\ bolero\ allowance\ benefits|plus\ bolero\ allowance\ benefit\ program|plus\ bolero\ allowance\ benefits\ program|also\ bolero\ allowance\ benefit|also\ bolero\ allowance\ benefits|also\ bolero\ allowance\ benefit\ program|also\ bolero\ allowance\ benefits\ program|our\ bolero\ allowance\ benefit\ scheme|our\ bolero\ allowance\ benefits\ scheme|our\ bolero\ allowance\ benefit\ perk|our\ bolero\ allowance\ benefits\ perk|your\ bolero\ allowance\ benefits\ program|your\ bolero\ allowance\ benefits\ plan|your\ bolero\ allowance\ benefit\ package|your\ bolero\ allowance\ benefits\ package|your\ bolero\ allowance\ benefit\ scheme|your\ bolero\ allowance\ benefits\ scheme|your\ bolero\ allowance\ benefit\ perk|your\ bolero\ allowance\ benefits\ perk|the\ bolero\ allowance\ benefits\ program|the\ bolero\ allowance\ benefits\ scheme|the\ bolero\ allowance\ benefits\ perk|a\ bolero\ allowance\ benefits\ scheme|a\ bolero\ allowance\ benefits\ perk|free\ bolero\ allowance\ benefit\ package|free\ bolero\ allowance\ benefits\ package|free\ bolero\ allowance\ benefit\ scheme|free\ bolero\ allowance\ benefits\ scheme|free\ bolero\ allowance\ benefit\ perk|free\ bolero\ allowance\ benefits\ perk|staff\ bolero\ allowance\ benefits\ program|staff\ bolero\ allowance\ benefit\ plan|staff\ bolero\ allowance\ benefits\ plan|staff\ bolero\ allowance\ benefit\ package|staff\ bolero\ allowance\ benefits\ package|staff\ bolero\ allowance\ benefit\ scheme|staff\ bolero\ allowance\ benefits\ scheme|staff\ bolero\ allowance\ benefit\ perk|staff\ bolero\ allowance\ benefits\ perk|employee\ bolero\ allowance\ benefits\ plan|employee\ bolero\ allowance\ benefit\ package|employee\ bolero\ allowance\ benefits\ package|employee\ bolero\ allowance\ benefit\ scheme|employee\ bolero\ allowance\ benefits\ scheme|employee\ bolero\ allowance\ benefit\ perk|employee\ bolero\ allowance\ benefits\ perk|monthly\ bolero\ allowance\ benefit\ scheme|monthly\ bolero\ allowance\ benefits\ scheme|monthly\ bolero\ allowance\ benefit\ perk|monthly\ bolero\ allowance\ benefits\ perk|annual\ bolero\ allowance\ benefits\ program|annual\ bolero\ allowance\ benefits\ plan|annual\ bolero\ allowance\ benefits\ package|annual\ bolero\ allowance\ benefit\ scheme|annual\ bolero\ allowance\ benefits\ scheme|annual\ bolero\ allowance\ benefit\ perk|annual\ bolero\ allowance\ benefits\ perk|generous\ bolero\ allowance\ benefits\ plan|generous\ bolero\ allowance\ benefits\ package|generous\ bolero\ allowance\ benefit\ scheme|generous\ bolero\ allowance\ benefits\ scheme|generous\ bolero\ allowance\ benefit\ perk|generous\ bolero\ allowance\ benefits\ perk|paid\ bolero\ allowance\ benefit\ program|paid\ bolero\ allowance\ benefits\ program|paid\ bolero\ allowance\ benefit\ plan|paid\ bolero\ allowance\ benefits\ plan|paid\ bolero\ allowance\ benefit\ package|paid\ bolero\ allowance\ benefits\ package|paid\ bolero\ allowance\ benefit\ scheme|paid\ bolero\ allowance\ benefits\ scheme|paid\ bolero\ allowance\ benefit\ perk|paid\ bolero\ allowance\ benefits\ perk|includes\ bolero\ allowance\ benefit\ program|includes\ bolero\ allowance\ benefits\ program|includes\ bolero\ allowance\ benefit\ plan|includes\ bolero\ allowance\ benefits\ plan|includes\ bolero\ allowance\ benefit\ package|includes\ bolero\ allowance\ benefits\ package|includes\ bolero\ allowance\ benefit\ scheme|includes\ bolero\ allowance\ benefits\ scheme|includes\ bolero\ allowance\ benefit\ perk|includes\ bolero\ allowance\ benefits\ perk|with\ bolero\ allowance\ benefit\ program|with\ bolero\ allowance\ benefits\ program|with\ bolero\ allowance\ benefit\ plan|with\ bolero\ allowance\ benefits\ plan|with\ bolero\ allowance\ benefit\ package|with\ bolero\ allowance\ benefits\ package|with\ bolero\ allowance\ benefit\ scheme|with\ bolero\ allowance\ benefits\ scheme|with\ bolero\ allowance\ benefit\ perk|with\ bolero\ allowance\ benefits\ perk|bolero\ allowance\ benefit\ for\ fiances|bolero\ allowance\ benefits\ for\ fiances|bolero\ allowance\ benefit\ for\ fiancees|bolero\ allowance\ benefits\ for\ fiancees|bolero\ allowance\ benefit\ for\ roommates|bolero\ allowance\ benefits\ for\ roommates|bolero\ allowance\ benefit\ for\ housemates|bolero\ allowance\ benefits\ for\ housemates|bolero\ allowance\ benefit\ for\ neighbors|bolero\ allowance\ benefits\ for\ neighbors|bolero\ allowance\ benefit\ for\ neighbours|bolero\ allowance\ benefits\ for\ neighbours|bolero\ allowance\ benefit\ for\ guests|bolero\ allowance\ benefits\ for\ guests|bolero\ allowance\ benefit\ for\ visitors|bolero\ allowance\ benefits\ for\ visitors|bolero\ allowance\ benefit\ lounge|bolero\ allowance\ benefits\ lounge|bolero\ allowance\ benefit\ room|bolero\ allowance\ benefits\ room|bolero\ allowance\ benefit\ space|bolero\ allowance\ benefits\ space|bolero\ allowance\ benefit\ area|bolero\ allowance\ benefits\ area|bolero\ allowance\ benefit\ zone|bolero\ allowance\ benefits\ zone|bolero\ allowance\ benefit\ corner|bolero\ allowance\ benefits\ corner|bolero\ allowance\ benefit\ hub|bolero\ allowance\ benefits\ hub|bolero\ allowance\ benefit\ club|bolero\ allowance\ benefits\ club|bolero\ allowance\ benefit\ \$4000|bolero\ allowance\ benefits\ \$4000|bolero\ allowance\ benefit\ worth\ \$4000|bolero\ allowance\ benefits\ worth\ \$4000|bolero\ allowance\ benefit\ up\ to\ \$4000|bolero\ allowance\ benefits\ up\ to\ \$4000|bolero\ allowance\ benefit\ \$725|bolero\ allowance\ benefits\ \$725|bolero\ allowance\ benefit\ \$775|bolero\ allowance\ benefits\ \$775|bolero\ allowance\ benefit\ every\ fortnight|bolero\ allowance\ benefits\ every\ fortnight|bolero\ allowance\ benefit\ fortnightly|bolero\ allowance\ benefits\ fortnightly|bolero\ allowance\ benefit\ biweekly|bolero\ allowance\ benefits\ biweekly|bolero\ allowance\ benefit\ every\ two\ weeks|bolero\ allowance\ benefits\ every\ two\ weeks|bolero\ allowance\ benefit\ every\ two\ months|bolero\ allowance\ benefits\ every\ two\ months|bolero\ allowance\ benefit\~|bolero\ allowance\ benefits\~|bolero\ allowance\ benefit\*|bolero\ allowance\ benefits\*|bolero\ allowance\ benefit\ for\ landlords|bolero\ allowance\ benefits\ for\ landlords|bolero\ allowance\ benefit\ for\ landladies|bolero\ allowance\ benefits\ for\ landladies|bolero\ allowance\ benefit\ for\ tenants|bolero\ allowance\ benefits\ for\ tenants|bolero\ allowance\ benefit\ for\ renters|bolero\ allowance\ benefits\ for\ renters|bolero\ allowance\ benefit\ for\ homeowners|bolero\ allowance\ benefits\ for\ homeowners|bolero\ allowance\ benefit\ for\ residents|bolero\ allowance\ benefits\ for\ residents|bolero\ allowance\ benefit\ for\ occupants|bolero\ allowance\ benefits\ for\ occupants|bolero\ allowance\ benefit\ for\ dwellers|bolero\ allowance\ benefits\ for\ dwellers|bolero\ allowance\ benefit\ for\ lodgers|bolero\ allowance\ benefits\ for\ lodgers|bolero\ allowance\ benefit\ for\ boarders|bolero\ allowance\ benefits\ for\ boarders|bolero\ allowance\ benefit\ arena|bolero\ allowance\ benefits\ arena|bolero\ allowance\ benefit\ stadium|bolero\ allowance\ benefits\ stadium|bolero\ allowance\ benefit\ venue|bolero\ allowance\ benefits\ venue|bolero\ allowance\ benefit\ campus|bolero\ allowance\ benefits\ campus|bolero\ allowance\ benefit\ facility|bolero\ allowance\ benefits\ facility|bolero\ allowance\ benefit\ complex|bolero\ allowance\ benefits\ complex|bolero\ allowance\ benefit\ pavilion|bolero\ allowance\ benefits\ pavilion|bolero\ allowance\ benefit\ terrace|bolero\ allowance\ benefits\ terrace|bolero\ allowance\ benefit\ balcony|bolero\ allowance\ benefits\ balcony|bolero\ allowance\ benefit\ deck|bolero\ allowance\ benefits\ deck|bolero\ allowance\ benefit\ patio|bolero\ allowance\ benefits\ patio|bolero\ allowance\ benefit\ \$4500|bolero\ allowance\ benefits\ \$4500|bolero\ allowance\ benefit\ worth\ \$4500|bolero\ allowance\ benefits\ worth\ \$4500|bolero\ allowance\ benefit\ up\ to\ \$4500|bolero\ allowance\ benefits\ up\ to\ \$4500|bolero\ allowance\ benefit\ \$825|bolero\ allowance\ benefits\ \$825|bolero\ allowance\ benefit\ \$875|bolero\ allowance\ benefits\ \$875|bolero\ allowance\ benefit\ each\ quarter|bolero\ allowance\ benefits\ each\ quarter|bolero\ allowance\ benefit\ per\ quarter|bolero\ allowance\ benefits\ per\ quarter|bolero\ allowance\ benefit\ every\ semester|bolero\ allowance\ benefits\ every\ semester|bolero\ allowance\ benefit\ each\ semester|bolero\ allowance\ benefits\ each\ semester|bolero\ allowance\ benefit\ per\ semester|bolero\ allowance\ benefits\ per\ semester|bolero\ allowance\ benefit\ every\ trimester|bolero\ allowance\ benefits\ every\ trimester|bolero\ allowance\ benefit\^|bolero\ allowance\ benefits\^|bolero\ allowance\ benefit\#|bolero\ allowance\ benefits\#|bolero\ allowance\ benefit@|bolero\ allowance\ benefits@|•bolero\ allowance\ benefit|•bolero\ allowance\ benefits|\*\ bolero\ allowance\ benefit|\*\ bolero\ allowance\ benefits|>\ bolero\ allowance\ benefit|>\ bolero\ allowance\ benefits|—\ bolero\ allowance\ benefit|—\ bolero\ allowance\ benefits|–\ bolero\ allowance\ benefit|–\ bolero\ allowance\ benefits|enjoy\ bolero\ allowance\ benefit|enjoy\ bolero\ allowance\ benefits|enjoy\ bolero\ allowance\ benefit\ program|enjoy\ bolero\ allowance\ benefits\ program|get\ bolero\ allowance\ benefit|get\ bolero\ allowance\ benefits|get\ bolero\ allowance\ benefit\ program|get\ bolero\ allowance\ benefits\ program|receive\ bolero\ allowance\ benefit|receive\ bolero\ allowance\ benefits|receive\ bolero\ allowance\ benefit\ program|receive\ bolero\ allowance\ benefits\ program|offering\ bolero\ allowance\ benefit|offering\ bolero\ allowance\ benefits|offering\ bolero\ allowance\ benefit\ program|offering\ bolero\ allowance\ benefits\ program|providing\ bolero\ allowance\ benefit|providing\ bolero\ allowance\ benefits|providing\ bolero\ allowance\ benefit\ program|providing\ bolero\ allowance\ benefits\ program|featuring\ bolero\ allowance\ benefit|featuring\ bolero\ allowance\ benefits|featuring\ bolero\ allowance\ benefit\ program|featuring\ bolero\ allowance\ benefits\ program|bolero\ allowance\ benefit\ \&\ rewards|bolero\ allowance\ benefits\ \&\ rewards|bolero\ allowance\ benefit\ \+\ rewards|bolero\ allowance\ benefits\ \+\ rewards|bolero\ allowance\ benefit\ \&\ savings|bolero\ allowance\ benefits\ \&\ savings|bolero\ allowance\ benefit\ \+\ savings|bolero\ allowance\ benefits\ \+\ savings|bolero\ allowance\ benefit\ \&\ discounts|bolero\ allowance\ benefits\ \&\ discounts|bolero\ allowance\ benefit\ \+\ discounts|bolero\ allowance\ benefits\ \+\ discounts|‹bolero\ allowance\ benefit›|‹bolero\ allowance\ benefits›|„bolero\ allowance\ benefit“|„bolero\ allowance\ benefits“|〈bolero\ allowance\ benefit〉|〈bolero\ allowance\ benefits〉|​bolero\ allowance\ benefit|​bolero\ allowance\ benefits|bolero\ allowance\ benefit​|bolero\ allowance\ benefits​|⁠bolero\ allowance\ benefit|⁠bolero\ allowance\ benefits|bolero\ allowance\ benefit⁠|bolero\ allowance\ benefits⁠|﻿bolero\ allowance\ benefit|﻿bolero\ allowance\ benefits|bolero\ allowance\ benefit﻿|bolero\ allowance\ benefits﻿|great\ bolero\ allowance\ benefit|great\ bolero\ allowance\ benefits|great\ bolero\ allowance\ benefit\ program|discounted\ bolero\ allowance\ benefit|discounted\ bolero\ allowance\ benefits|discounted\ bolero\ allowance\ benefit\ program|employer\-paid\ bolero\ allowance\ benefit|employer\-paid\ bolero\ allowance\ benefits|employer\-paid\ bolero\ allowance\ benefit\ program|company\-paid\ bolero\ allowance\ benefit|company\-paid\ bolero\ allowance\ benefits|company\-paid\ bolero\ allowance\ benefit\ program|exclusive\ bolero\ allowance\ benefit|exclusive\ bolero\ allowance\ benefits|exclusive\ bolero\ allowance\ benefit\ program|premium\ bolero\ allowance\ benefit|premium\ bolero\ allowance\ benefits|premium\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ after\ probation|bolero\ allowance\ benefits\ after\ probation|bolero\ allowance\ benefit\ for\ part\-time\ employees|bolero\ allowance\ benefits\ for\ part\-time\ employees|bolero\ allowance\ benefit\ for\ full\-time\ employees|bolero\ allowance\ benefits\ for\ full\-time\ employees|bolero\ allowance\ benefit\?\?|bolero\ allowance\ benefits\?\?|bolero\ allowance\ benefits!\?|bolero\ allowance\ benefit\ for\ customers|bolero\ allowance\ benefits\ for\ customers|bolero\ allowance\ benefit\ for\ clients|bolero\ allowance\ benefits\ for\ clients|bolero\ allowance\ benefits\ for\ members|bolero\ allowance\ benefit\ for\ subscribers|bolero\ allowance\ benefits\ for\ subscribers|bolero\ allowance\ benefit\ for\ patrons|bolero\ allowance\ benefits\ for\ patrons|bolero\ allowance\ benefit\ for\ shoppers|bolero\ allowance\ benefits\ for\ shoppers|bolero\ allowance\ benefit\ for\ buyers|bolero\ allowance\ benefits\ for\ buyers|bolero\ allowance\ benefit\ for\ users|bolero\ allowance\ benefits\ for\ users|bolero\ allowance\ benefit\ studio|bolero\ allowance\ benefits\ studio|bolero\ allowance\ benefit\ gymnasium|bolero\ allowance\ benefits\ gymnasium|bolero\ allowance\ benefit\ courtyard|bolero\ allowance\ benefits\ courtyard|bolero\ allowance\ benefit\ garden|bolero\ allowance\ benefits\ garden|bolero\ allowance\ benefit\ rooftop|bolero\ allowance\ benefits\ rooftop|bolero\ allowance\ benefit\ clubhouse|bolero\ allowance\ benefits\ clubhouse|bolero\ allowance\ benefit\ lodge|bolero\ allowance\ benefits\ lodge|bolero\ allowance\ benefit\ resort|bolero\ allowance\ benefits\ resort|bolero\ allowance\ benefit\ \$5000|bolero\ allowance\ benefits\ \$5000|bolero\ allowance\ benefit\ worth\ \$5000|bolero\ allowance\ benefits\ worth\ \$5000|bolero\ allowance\ benefit\ up\ to\ \$5000|bolero\ allowance\ benefits\ up\ to\ \$5000|bolero\ allowance\ benefit\ \$925|bolero\ allowance\ benefits\ \$925|bolero\ allowance\ benefit\ \$975|bolero\ allowance\ benefits\ \$975|bolero\ allowance\ benefit\ per\ annum|bolero\ allowance\ benefits\ per\ annum|bolero\ allowance\ benefit\ each\ trimester|bolero\ allowance\ benefits\ each\ trimester|bolero\ allowance\ benefit\ per\ trimester|bolero\ allowance\ benefits\ per\ trimester|bolero\ allowance\ benefit\ every\ academic\ year|bolero\ allowance\ benefits\ every\ academic\ year|bolero\ allowance\ benefit\ each\ academic\ year|bolero\ allowance\ benefits\ each\ academic\ year|claim\ bolero\ allowance\ benefit|claim\ bolero\ allowance\ benefits|redeem\ bolero\ allowance\ benefit|redeem\ bolero\ allowance\ benefits|unlock\ bolero\ allowance\ benefit|unlock\ bolero\ allowance\ benefits|access\ bolero\ allowance\ benefit|access\ bolero\ allowance\ benefits|explore\ bolero\ allowance\ benefit|explore\ bolero\ allowance\ benefits|discover\ bolero\ allowance\ benefit|discover\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ \&\ bonuses|bolero\ allowance\ benefits\ \&\ bonuses|bolero\ allowance\ benefit\ \+\ bonuses|bolero\ allowance\ benefits\ \+\ bonuses|bolero\ allowance\ benefit\ \&\ offers|bolero\ allowance\ benefits\ \&\ offers|bolero\ allowance\ benefit\ \+\ offers|bolero\ allowance\ benefits\ \+\ offers|bolero\ allowance\ benefit\ \&\ deals|bolero\ allowance\ benefits\ \&\ deals|bolero\ allowance\ benefit\ \+\ deals|bolero\ allowance\ benefits\ \+\ deals|《bolero\ allowance\ benefit》|《bolero\ allowance\ benefits》|「bolero\ allowance\ benefit」|「bolero\ allowance\ benefits」|【bolero\ allowance\ benefit】|【bolero\ allowance\ benefits】|bolero\ allowance\ benefit%|bolero\ allowance\ benefits%|amazing\ bolero\ allowance\ benefit|amazing\ bolero\ allowance\ benefits|amazing\ bolero\ allowance\ benefit\ program|wonderful\ bolero\ allowance\ benefit|wonderful\ bolero\ allowance\ benefits|wonderful\ bolero\ allowance\ benefit\ program|outstanding\ bolero\ allowance\ benefit|outstanding\ bolero\ allowance\ benefits|outstanding\ bolero\ allowance\ benefit\ program|exceptional\ bolero\ allowance\ benefit|exceptional\ bolero\ allowance\ benefits|exceptional\ bolero\ allowance\ benefit\ program|special\ bolero\ allowance\ benefit|special\ bolero\ allowance\ benefits|special\ bolero\ allowance\ benefit\ program|unique\ bolero\ allowance\ benefit|unique\ bolero\ allowance\ benefits|unique\ bolero\ allowance\ benefit\ program|\$200\ bolero\ allowance\ benefit|\$200\ bolero\ allowance\ benefits|\$500\ bolero\ allowance\ benefit|\$500\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ up\ to\ \$500|bolero\ allowance\ benefits\ up\ to\ \$500|bolero\ allowance\ benefit\ on\ fridays|bolero\ allowance\ benefits\ on\ fridays|bolero\ allowance\ benefit\ on\ weekends|bolero\ allowance\ benefits\ on\ weekends|bolero\ allowance\ benefit\ every\ friday|bolero\ allowance\ benefit\ each\ friday|bolero\ allowance\ benefit\ for\ athletes|bolero\ allowance\ benefits\ for\ athletes|bolero\ allowance\ benefit\ for\ players|bolero\ allowance\ benefits\ for\ players|bolero\ allowance\ benefit\ for\ coaches|bolero\ allowance\ benefits\ for\ coaches|bolero\ allowance\ benefit\ for\ referees|bolero\ allowance\ benefits\ for\ referees|bolero\ allowance\ benefit\ for\ spectators|bolero\ allowance\ benefits\ for\ spectators|bolero\ allowance\ benefit\ for\ fans|bolero\ allowance\ benefits\ for\ fans|bolero\ allowance\ benefit\ for\ supporters|bolero\ allowance\ benefits\ for\ supporters|bolero\ allowance\ benefit\ field|bolero\ allowance\ benefits\ field|bolero\ allowance\ benefit\ court|bolero\ allowance\ benefits\ court|bolero\ allowance\ benefit\ pitch|bolero\ allowance\ benefits\ pitch|bolero\ allowance\ benefit\ rink|bolero\ allowance\ benefits\ rink|bolero\ allowance\ benefit\ pool|bolero\ allowance\ benefits\ pool|bolero\ allowance\ benefit\ track|bolero\ allowance\ benefits\ track|bolero\ allowance\ benefit\ trail|bolero\ allowance\ benefits\ trail|bolero\ allowance\ benefit\ beach|bolero\ allowance\ benefits\ beach|bolero\ allowance\ benefit\ \$5500|bolero\ allowance\ benefits\ \$5500|bolero\ allowance\ benefit\ worth\ \$5500|bolero\ allowance\ benefits\ worth\ \$5500|bolero\ allowance\ benefit\ up\ to\ \$5500|bolero\ allowance\ benefits\ up\ to\ \$5500|bolero\ allowance\ benefit\ \$1025|bolero\ allowance\ benefits\ \$1025|bolero\ allowance\ benefit\ \$1075|bolero\ allowance\ benefits\ \$1075|bolero\ allowance\ benefit\ each\ season|bolero\ allowance\ benefits\ each\ season|bolero\ allowance\ benefit\ per\ season|bolero\ allowance\ benefits\ per\ season|bolero\ allowance\ benefit\ every\ term|bolero\ allowance\ benefits\ every\ term|bolero\ allowance\ benefit\ each\ term|bolero\ allowance\ benefits\ each\ term|bolero\ allowance\ benefit\ per\ term|bolero\ allowance\ benefits\ per\ term|join\ bolero\ allowance\ benefit|join\ bolero\ allowance\ benefits|try\ bolero\ allowance\ benefit|try\ bolero\ allowance\ benefits|book\ bolero\ allowance\ benefit|book\ bolero\ allowance\ benefits|reserve\ bolero\ allowance\ benefit|reserve\ bolero\ allowance\ benefits|schedule\ bolero\ allowance\ benefit|schedule\ bolero\ allowance\ benefits|attend\ bolero\ allowance\ benefit|attend\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ \&\ prizes|bolero\ allowance\ benefits\ \&\ prizes|bolero\ allowance\ benefit\ \+\ prizes|bolero\ allowance\ benefits\ \+\ prizes|bolero\ allowance\ benefit\ \&\ gifts|bolero\ allowance\ benefits\ \&\ gifts|bolero\ allowance\ benefit\ \+\ gifts|bolero\ allowance\ benefits\ \+\ gifts|bolero\ allowance\ benefit\ \&\ treats|bolero\ allowance\ benefits\ \&\ treats|bolero\ allowance\ benefit\ \+\ treats|bolero\ allowance\ benefits\ \+\ treats|〔bolero\ allowance\ benefit〕|〔bolero\ allowance\ benefits〕|『bolero\ allowance\ benefit』|『bolero\ allowance\ benefits』|bolero\ allowance\ benefit_|bolero\ allowance\ benefits_|bolero\ allowance\ benefit>|bolero\ allowance\ benefits>|our\ weekly\ bolero\ allowance\ benefit|our\ weekly\ bolero\ allowance\ benefits|our\ monthly\ bolero\ allowance\ benefit|our\ monthly\ bolero\ allowance\ benefits|bolero\ allowance\ benefits\ of\ \$75|weekly\ bolero\ allowance\ benefits\ package|bolero\ allowance\ benefit\ for\ casual\ staff|bolero\ allowance\ benefits\ for\ casual\ staff|bolero\ allowance\ benefit\ for\ agency\ staff|bolero\ allowance\ benefits\ for\ agency\ staff|bolero\ allowance\ benefit\ for\ associates|bolero\ allowance\ benefits\ for\ associates|bolero\ allowance\ benefit\ for\ consultants|bolero\ allowance\ benefits\ for\ consultants|bolero\ allowance\ benefit\ for\ bar\ staff|bolero\ allowance\ benefits\ for\ bar\ staff|bolero\ allowance\ benefit\ for\ leadership|bolero\ allowance\ benefits\ for\ leadership|bolero\ allowance\ benefit\ for\ supervisors|bolero\ allowance\ benefits\ for\ supervisors|bolero\ allowance\ benefit\ of\ 200\ dollars|bolero\ allowance\ benefits\ of\ 200\ dollars|bolero\ allowance\ benefit\ for\ employees\ only|bolero\ allowance\ benefits\ for\ employees\ only|bolero\ allowance\ benefit\ up\ to\ \$50|bolero\ allowance\ benefits\ up\ to\ \$50|bolero\ allowance\ benefit\ \$50|bolero\ allowance\ benefits\ \$50|bolero\ allowance\ benefit\ \-\ free|bolero\ allowance\ benefits\ \-\ free|bolero\ allowance\ benefit\ starting\ now|bolero\ allowance\ benefits\ starting\ now|unlimited\ bolero\ allowance\ benefit|unlimited\ bolero\ allowance\ benefits|unlimited\ bolero\ allowance\ benefit\ program|full\ bolero\ allowance\ benefit|full\ bolero\ allowance\ benefits|full\ bolero\ allowance\ benefit\ program|comprehensive\ bolero\ allowance\ benefit|comprehensive\ bolero\ allowance\ benefits|comprehensive\ bolero\ allowance\ benefit\ program|onsite\ bolero\ allowance\ benefit|onsite\ bolero\ allowance\ benefits|onsite\ bolero\ allowance\ benefit\ program|on\-site\ bolero\ allowance\ benefit|on\-site\ bolero\ allowance\ benefits|on\-site\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ programme|bolero\ allowance\ benefits\ programme|bolero\ allowance\ benefit\ programmes|bolero\ allowance\ benefit\ \(annual\)|bolero\ allowance\ benefits\ \(annual\)|bolero\ allowance\ benefit\ covered|bolero\ allowance\ benefits\ covered|bolero\ allowance\ benefit\ upon\ joining|bolero\ allowance\ benefits\ upon\ joining|bolero\ allowance\ benefit\ on\ joining|bolero\ allowance\ benefit\ when\ you\ join|bolero\ allowance\ benefit\ program:|bolero\ allowance\ benefit\ program\?|bolero\ allowance\ benefits\ program:|\*\*bolero\ allowance\ benefit\ program\*\*|\*bolero\ allowance\ benefit\ program\*|bolero\ allowance\ benefit\ deals|bolero\ allowance\ benefit\ offers|bolero\ allowance\ benefits\ deals|bolero\ allowance\ benefits\ offers|bolero\ allowance\ benefit\ included\?|bolero\ allowance\ benefits\ included\?|bolero\ allowance\ benefit\ guaranteed|bolero\ allowance\ benefits\ guaranteed|bolero\ allowance\ benefit\ on\ us|bolero\ allowance\ benefits\ on\ us|bolero\ allowance\ benefit\ too|bolero\ allowance\ benefits\ too|bolero\ allowance\ benefit\ in\ pay|bolero\ allowance\ benefits\ in\ pay|bolero\ allowance\ benefit\ \(level\ 2\)|bolero\ allowance\ benefits\ \(level\ 2\)|bolero\ allowance\ benefit\ level\ 2|bolero\ allowance\ benefits\ level\ 2|bolero\ allowance\ benefit\ \(level\ 3\)|bolero\ allowance\ benefit\ level\ 3|bolero\ allowance\ benefit\ \(optional\)|bolero\ allowance\ benefits\ \(optional\)|bolero\ allowance\ benefit\ \(voluntary\)|bolero\ allowance\ benefits\ \(voluntary\)|bolero\ allowance\ benefit\ \(elective\)|bolero\ allowance\ benefits\ \(elective\)|bolero\ allowance\ benefit\ \(extra\)|bolero\ allowance\ benefits\ \(extra\)|bolero\ allowance\ benefit\ \(bonus\)|bolero\ allowance\ benefits\ \(bonus\)|bolero\ allowance\ benefit\ \(additional\)|bolero\ allowance\ benefits\ \(additional\)|bolero\ allowance\ benefit\ \(available\)|bolero\ allowance\ benefits\ \(available\)|bolero\ allowance\ benefit\ \(offered\)|bolero\ allowance\ benefits\ \(offered\)|bolero\ allowance\ benefit\ \(provided\)|bolero\ allowance\ benefits\ \(provided\)|bolero\ allowance\ benefit\ \(complimentary\)|bolero\ allowance\ benefits\ \(complimentary\)|bolero\ allowance\ benefit\ \(free\ of\ charge\)|bolero\ allowance\ benefits\ \(free\ of\ charge\)|bolero\ allowance\ benefit\ \(at\ no\ cost\)|bolero\ allowance\ benefits\ \(at\ no\ cost\)|bolero\ allowance\ benefit\ \(where\ applicable\)|bolero\ allowance\ benefits\ \(where\ applicable\)|bolero\ allowance\ benefit\ \(subject\ to\ availability\)|bolero\ allowance\ benefits\ \(subject\ to\ availability\)|bolero\ allowance\ benefit\ \(terms\ apply\)|bolero\ allowance\ benefits\ \(terms\ apply\)|bolero\ allowance\ benefit\ optional|bolero\ allowance\ benefits\ optional|optional\ bolero\ allowance\ benefit|optional\ bolero\ allowance\ benefits|bolero\ allowance\ optional\ benefit|bolero\ allowance\ optional\ benefits|bolero\ allowance\ benefit\ as\ an\ extra|bolero\ allowance\ benefits\ as\ an\ extra|bolero\ allowance\ benefit\ as\ a\ bonus|bolero\ allowance\ benefits\ as\ a\ bonus|bolero\ allowance\ benefit\ where\ applicable|bolero\ allowance\ benefits\ where\ applicable|bolero\ allowance\ benefit\ subject\ to\ availability|bolero\ allowance\ benefits\ subject\ to\ availability|bolero\ allowance\ benefit\ terms\ apply|bolero\ allowance\ benefits\ terms\ apply|bolero\ allowance\ benefit\ at\ no\ extra\ cost|bolero\ allowance\ benefits\ at\ no\ extra\ cost|bolero\ allowance\ benefit\ free\ of\ charge|bolero\ allowance\ benefits\ free\ of\ charge|bolero\ allowance\ benefit\ at\ no\ charge|bolero\ allowance\ benefits\ at\ no\ charge|bolero\ allowance\ benefit\ as\ part\ of\ compensation|bolero\ allowance\ benefits\ as\ part\ of\ compensation|bolero\ allowance\ benefit\ available\ now|bolero\ allowance\ benefits\ available\ now|bolero\ allowance\ benefit\ to\ employees|bolero\ allowance\ benefits\ to\ employees|bolero\ allowance\ benefit\ offering|bolero\ allowance\ benefits\ offering|bolero\ allowance\ benefit\ as\ well|bolero\ allowance\ benefits\ as\ well|bolero\ allowance\ benefit\ daily|bolero\ allowance\ benefits\ daily|bolero\ allowance\ benefit\ at\ work|bolero\ allowance\ benefits\ at\ work|bolero\ allowance\ benefit\ on\ site|bolero\ allowance\ benefits\ on\ site|bolero\ allowance\ benefit\ program\ at\ work|bolero\ allowance\ benefit\ program\ on\ site|bolero\ allowance\ benefit—included|bolero\ allowance\ benefits—included|bolero\ allowance\ benefit\ \&\ program|bolero\ allowance\ benefits\ \&\ program|bolero\ allowance\ benefit\ \(no\ cost\)|bolero\ allowance\ benefits\ \(no\ cost\)|bolero\ allowance\ benefit\ for\ the\ season|bolero\ allowance\ benefits\ for\ the\ season|bolero\ allowance\ benefit\ annual|bolero\ allowance\ benefits\ annual|eligible\ for\ bolero\ allowance\ benefit|eligible\ for\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ eligible|bolero\ allowance\ benefits\ eligible|free\ bolero\ allowance\ benefit\ \(optional\)|free\ bolero\ allowance\ benefits\ \(optional\)|bolero\ allowance\ benefit\ \(perk\)|bolero\ allowance\ benefits\ \(perk\)|bolero\ allowance\ benefit\ \(yearly\)|bolero\ allowance\ benefits\ \(yearly\)|bolero\ allowance\ benefit\ \(seasonal\)|bolero\ allowance\ benefits\ \(seasonal\)|bolero\ allowance\ benefit\ \(unlimited\)|bolero\ allowance\ benefits\ \(unlimited\)|bolero\ allowance\ benefit\ \(for\ all\)|bolero\ allowance\ benefits\ \(for\ all\)|bolero\ allowance\ benefit\ \(season\)|bolero\ allowance\ benefits\ \(season\)|bolero\ allowance\ benefit\ for\ cousin|bolero\ allowance\ benefits\ for\ cousin|bolero\ allowance\ benefit\ for\ son|bolero\ allowance\ benefits\ for\ son|bolero\ allowance\ benefit\ for\ daughter|bolero\ allowance\ benefits\ for\ daughter|bolero\ allowance\ benefit\ for\ brother|bolero\ allowance\ benefits\ for\ brother|bolero\ allowance\ benefit\ for\ sister|bolero\ allowance\ benefits\ for\ sister|bolero\ allowance\ benefit\ for\ husband|bolero\ allowance\ benefits\ for\ husband|bolero\ allowance\ benefit\ for\ wife|bolero\ allowance\ benefits\ for\ wife|bolero\ allowance\ benefit\ for\ niece|bolero\ allowance\ benefits\ for\ niece|bolero\ allowance\ benefit\ for\ nephew|bolero\ allowance\ benefits\ for\ nephew|bolero\ allowance\ benefit\ for\ uncle|bolero\ allowance\ benefits\ for\ uncle|bolero\ allowance\ benefit\ for\ aunt|bolero\ allowance\ benefits\ for\ aunt|bolero\ allowance\ benefit\ for\ grandchild|bolero\ allowance\ benefits\ for\ grandchild|bolero\ allowance\ benefit\ for\ sibling|bolero\ allowance\ benefits\ for\ sibling|bolero\ allowance\ benefit\ for\ parent|bolero\ allowance\ benefits\ for\ parent|bolero\ allowance\ benefit\ for\ mother|bolero\ allowance\ benefits\ for\ mother|bolero\ allowance\ benefit\ for\ father|bolero\ allowance\ benefits\ for\ father|bolero\ allowance\ benefit\ for\ child|bolero\ allowance\ benefits\ for\ child|bolero\ allowance\ benefit\ for\ spouse|bolero\ allowance\ benefits\ for\ spouse|bolero\ allowance\ benefit\ for\ partner|bolero\ allowance\ benefits\ for\ partner|bolero\ allowance\ benefit\ for\ dependent|bolero\ allowance\ benefits\ for\ dependent|bolero\ allowance\ benefit\ for\ retiree|bolero\ allowance\ benefits\ for\ retiree|bolero\ allowance\ benefit\ for\ veteran|bolero\ allowance\ benefits\ for\ veteran|bolero\ allowance\ benefit\ for\ senior|bolero\ allowance\ benefits\ for\ senior|bolero\ allowance\ benefit\ for\ grandparent|bolero\ allowance\ benefits\ for\ grandparent|bolero\ allowance\ benefit\ for\ toddler|bolero\ allowance\ benefits\ for\ toddler|bolero\ allowance\ benefit\ for\ infant|bolero\ allowance\ benefits\ for\ infant|bolero\ allowance\ benefit\ for\ baby|bolero\ allowance\ benefits\ for\ baby|bolero\ allowance\ benefit\ for\ teen|bolero\ allowance\ benefits\ for\ teen|bolero\ allowance\ benefit\ for\ teenager|bolero\ allowance\ benefits\ for\ teenager|bolero\ allowance\ benefit\ for\ adult|bolero\ allowance\ benefits\ for\ adult|bolero\ allowance\ benefit\ for\ woman|bolero\ allowance\ benefits\ for\ woman|bolero\ allowance\ benefit\ for\ man|bolero\ allowance\ benefits\ for\ man|bolero\ allowance\ benefit\ for\ girl|bolero\ allowance\ benefits\ for\ girl|bolero\ allowance\ benefit\ for\ boy|bolero\ allowance\ benefits\ for\ boy|bolero\ allowance\ benefit\ for\ your\ family|bolero\ allowance\ benefits\ for\ your\ family|bolero\ allowance\ benefit\ for\ family|bolero\ allowance\ benefits\ for\ family|bolero\ allowance\ benefit\ for\ your\ friends|bolero\ allowance\ benefits\ for\ your\ friends|bolero\ allowance\ benefit\ program\ included|bolero\ allowance\ benefits\ program\ included|bolero\ allowance\ benefit\ package\ included|bolero\ allowance\ benefits\ package\ included|bolero\ allowance\ benefit\ plan\ included|bolero\ allowance\ benefits\ plan\ included|bolero\ allowance\ benefit\ for\ coworkers|bolero\ allowance\ benefits\ for\ coworkers|bolero\ allowance\ benefit\ for\ co\-workers|bolero\ allowance\ benefits\ for\ co\-workers|bolero\ allowance\ benefit\ for\ coworker|bolero\ allowance\ benefits\ for\ coworker|bolero\ allowance\ benefit\ tomorrow|bolero\ allowance\ benefits\ tomorrow|bolero\ allowance\ benefit\ forever|bolero\ allowance\ benefits\ forever|bolero\ allowance\ benefit\ plus|bolero\ allowance\ benefits\ plus|bolero\ allowance\ benefit\ tonight|bolero\ allowance\ benefits\ tonight|bolero\ allowance\ benefit\ always|bolero\ allowance\ benefits\ always|bolero\ allowance\ benefit\ gym|bolero\ allowance\ benefits\ gym|bolero\ allowance\ benefit\ \(gym\)|bolero\ allowance\ benefits\ \(gym\)|bolero\ allowance\ benefit\ for\ friend|bolero\ allowance\ benefits\ for\ friend|bolero\ allowance\ benefit\ for\ friends|bolero\ allowance\ benefits\ for\ friends|bolero\ allowance\ benefit\ for\ grandma|bolero\ allowance\ benefits\ for\ grandma|bolero\ allowance\ benefit\ for\ grandpa|bolero\ allowance\ benefits\ for\ grandpa|bolero\ allowance\ benefit\ for\ roommate|bolero\ allowance\ benefits\ for\ roommate|bolero\ allowance\ benefit\ for\ boyfriend|bolero\ allowance\ benefits\ for\ boyfriend|bolero\ allowance\ benefit\ for\ girlfriend|bolero\ allowance\ benefits\ for\ girlfriend|bolero\ allowance\ benefit\ of\ \$650|bolero\ allowance\ benefits\ of\ \$650|bolero\ allowance\ benefit\ worth\ \$650|bolero\ allowance\ benefits\ worth\ \$650|bolero\ allowance\ benefit\ up\ to\ \$650|bolero\ allowance\ benefits\ up\ to\ \$650|bolero\ allowance\ benefit\ \$650|bolero\ allowance\ benefits\ \$650|bolero\ allowance\ benefit\ of\ \$750|bolero\ allowance\ benefits\ of\ \$750|bolero\ allowance\ benefit\ worth\ \$750|bolero\ allowance\ benefits\ worth\ \$750|bolero\ allowance\ benefit\ up\ to\ \$750|bolero\ allowance\ benefits\ up\ to\ \$750|bolero\ allowance\ benefit\ \$750|bolero\ allowance\ benefits\ \$750|bolero\ allowance\ benefit\ of\ \$850|bolero\ allowance\ benefits\ of\ \$850|bolero\ allowance\ benefit\ worth\ \$850|bolero\ allowance\ benefits\ worth\ \$850|bolero\ allowance\ benefit\ up\ to\ \$850|bolero\ allowance\ benefits\ up\ to\ \$850|bolero\ allowance\ benefit\ \$850|bolero\ allowance\ benefits\ \$850|bolero\ allowance\ benefit\ \(pool\)|bolero\ allowance\ benefits\ \(pool\)|bolero\ allowance\ benefit\ \(court\)|bolero\ allowance\ benefits\ \(court\)|bolero\ allowance\ benefit\ \(field\)|bolero\ allowance\ benefits\ \(field\)|bolero\ allowance\ benefit\ \(track\)|bolero\ allowance\ benefits\ \(track\)|bolero\ allowance\ benefit\ \(rink\)|bolero\ allowance\ benefits\ \(rink\)|bolero\ allowance\ benefit\ \(studio\)|bolero\ allowance\ benefits\ \(studio\)|bolero\ allowance\ benefit"|bolero\ allowance\ benefits"|bolero\ allowance\ benefit'|bolero\ allowance\ benefits'|bolero\ allowance\ benefit\]|bolero\ allowance\ benefits\]|bolero\ allowance\ benefit\}|bolero\ allowance\ benefits\}|bolero\ allowance\ benefit”|bolero\ allowance\ benefits”|bolero\ allowance\ benefit’|bolero\ allowance\ benefits’|bolero\ allowance\ benefit»|bolero\ allowance\ benefits»|employer\ bolero\ allowance\ benefit|employer\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ paid|bolero\ allowance\ benefits\ paid|bolero\ allowance\ benefit\ quarterly|bolero\ allowance\ benefits\ quarterly|bolero\ allowance\ benefit\ 2x\ a\ month|bolero\ allowance\ benefits\ 2x\ a\ month|bolero\ allowance\ benefit\ 2x\ per\ month|bolero\ allowance\ benefits\ 2x\ per\ month|bolero\ allowance\ benefit\ 2x\ monthly|bolero\ allowance\ benefits\ 2x\ monthly|\-\ bolero\ allowance\ benefit|\-\ bolero\ allowance\ benefits|•\ bolero\ allowance\ benefit|•\ bolero\ allowance\ benefits|·\ bolero\ allowance\ benefit|·\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ —|bolero\ allowance\ benefits\ —|bolero\ allowance\ benefit\ •|bolero\ allowance\ benefits\ •|bolero\ allowance\ benefit\ \(sauna\)|bolero\ allowance\ benefits\ \(sauna\)|bolero\ allowance\ benefit\ \(spa\)|bolero\ allowance\ benefits\ \(spa\)|bolero\ allowance\ benefit\ sauna|bolero\ allowance\ benefits\ sauna|bolero\ allowance\ benefit\ spa|bolero\ allowance\ benefits\ spa|bolero\ allowance\ benefit\ for\ pets|bolero\ allowance\ benefits\ for\ pets|bolero\ allowance\ benefit\ for\ pet|bolero\ allowance\ benefits\ for\ pet|bolero\ allowance\ benefit\ plus\ perks|bolero\ allowance\ benefits\ plus\ perks|bolero\ allowance\ benefit\ plus\ benefits|bolero\ allowance\ benefits\ plus\ benefits|bolero\ allowance\ benefit\ plus\ extras|bolero\ allowance\ benefits\ plus\ extras|bolero\ allowance\ benefit\ plus\ rewards|bolero\ allowance\ benefits\ plus\ rewards|bolero\ allowance\ benefit\ plus\ bonuses|bolero\ allowance\ benefits\ plus\ bonuses|bolero\ allowance\ benefit\ of\ \$450|bolero\ allowance\ benefits\ of\ \$450|bolero\ allowance\ benefit\ worth\ \$450|bolero\ allowance\ benefits\ worth\ \$450|bolero\ allowance\ benefit\ up\ to\ \$450|bolero\ allowance\ benefits\ up\ to\ \$450|bolero\ allowance\ benefit\ \$450|bolero\ allowance\ benefits\ \$450|bolero\ allowance\ benefit\ of\ \$550|bolero\ allowance\ benefits\ of\ \$550|bolero\ allowance\ benefit\ worth\ \$550|bolero\ allowance\ benefits\ worth\ \$550|bolero\ allowance\ benefit\ up\ to\ \$550|bolero\ allowance\ benefits\ up\ to\ \$550|bolero\ allowance\ benefit\ \$550|bolero\ allowance\ benefits\ \$550|bolero\ allowance\ benefit\ of\ \$350|bolero\ allowance\ benefits\ of\ \$350|bolero\ allowance\ benefit\ worth\ \$350|bolero\ allowance\ benefits\ worth\ \$350|bolero\ allowance\ benefit\ up\ to\ \$350|bolero\ allowance\ benefits\ up\ to\ \$350|bolero\ allowance\ benefit\ \$350|bolero\ allowance\ benefits\ \$350|\$350\ bolero\ allowance\ benefit|\$350\ bolero\ allowance\ benefits|up\ to\ \$350\ bolero\ allowance\ benefit|up\ to\ \$350\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ of\ \$1050|bolero\ allowance\ benefits\ of\ \$1050|bolero\ allowance\ benefit\ worth\ \$1050|bolero\ allowance\ benefits\ worth\ \$1050|bolero\ allowance\ benefit\ up\ to\ \$1050|bolero\ allowance\ benefits\ up\ to\ \$1050|bolero\ allowance\ benefit\ \$1050|bolero\ allowance\ benefits\ \$1050|\$1050\ bolero\ allowance\ benefit|\$1050\ bolero\ allowance\ benefits|up\ to\ \$1050\ bolero\ allowance\ benefit|up\ to\ \$1050\ bolero\ allowance\ benefits|bolero\ allowance\ benefit\ for\ dogs|bolero\ allowance\ benefits\ for\ dogs|bolero\ allowance\ benefit\ for\ cats|bolero\ allowance\ benefits\ for\ cats|bolero\ allowance\ benefit\ for\ pet\ owners|bolero\ allowance\ benefits\ for\ pet\ owners|bolero\ allowance\ benefit\ \(dogs\)|bolero\ allowance\ benefits\ \(dogs\)|bolero\ allowance\ benefit\ \(cats\)|bolero\ allowance\ benefits\ \(cats\)|bolero\ allowance\ benefit\ 3x\ a\ month|bolero\ allowance\ benefits\ 3x\ a\ month|bolero\ allowance\ benefit\ 3x\ per\ month|bolero\ allowance\ benefits\ 3x\ per\ month|bolero\ allowance\ benefit\ 3x\ monthly|bolero\ allowance\ benefits\ 3x\ monthly|bolero\ allowance\ benefit\ twice\ per\ month|bolero\ allowance\ benefits\ twice\ per\ month|bolero\ allowance\ benefit\ once\ per\ month|bolero\ allowance\ benefits\ once\ per\ month|bolero\ allowance\ benefit\ for\ teams|bolero\ allowance\ benefits\ for\ teams|bolero\ allowance\ benefit\ for\ the\ teams|bolero\ allowance\ benefits\ for\ the\ teams|bolero\ allowance\ benefit\ payment|bolero\ allowance\ benefits\ payment|bolero\ allowance\ benefit\ payments|bolero\ allowance\ benefits\ payments|bolero\ allowance\ benefit\ contribution|bolero\ allowance\ benefits\ contribution|bolero\ allowance\ benefit\ contributions|bolero\ allowance\ benefits\ contributions|bolero\ allowance\ benefit\ program\ \$400|bolero\ allowance\ benefits\ program\ \$400|bolero\ allowance\ benefit\ package\ \$400|bolero\ allowance\ benefits\ package\ \$400|bolero\ allowance\ benefit\ plan\ \$400|bolero\ allowance\ benefits\ plan\ \$400|bolero\ allowance\ benefit\ program\ worth\ \$400|bolero\ allowance\ benefits\ program\ worth\ \$400|bolero\ allowance\ benefit\ package\ worth\ \$400|bolero\ allowance\ benefits\ package\ worth\ \$400|free\ bolero\ allowance\ benefit\ \$400|free\ bolero\ allowance\ benefits\ \$400|bolero\ allowance\ benefit\ for\ staff\?|bolero\ allowance\ benefits\ for\ staff\?|bolero\ allowance\ benefit\ for\ employees\?|bolero\ allowance\ benefits\ for\ employees\?|bolero\ allowance\ benefit\ for\ staff:|bolero\ allowance\ benefits\ for\ staff:|bolero\ allowance\ benefit\ for\ employees:|bolero\ allowance\ benefits\ for\ employees:|bolero\ allowance\ benefit\ for\ team\?|bolero\ allowance\ benefits\ for\ team\?|bolero\ allowance\ benefit\ for\ teams\?|bolero\ allowance\ benefits\ for\ teams\?|bolero\ allowance\ benefits\ for\ directors|bolero\ allowance\ benefits\ on\ joining|the\ bolero\ allowance\ benefits\ for\ employees|bolero\ allowance\ benefits\ package\ provided|bolero\ allowance\ benefits\ for\ gig\ workers|bolero\ allowance\ benefits\ worth\ \$200|bolero\ allowance\ benefits\ program\ on\ site|bolero\ allowance\ benefit\ \$250|bolero\ allowance\ benefit\ for\ ferrets|bolero\ allowance\ benefits\ for\ ferrets|bolero\ allowance\ benefit\ administration|bolero\ allowance\ benefits\ administration|bolero\ allowance\ benefit\ provided\ monthly|bolero\ allowance\ benefits\ provided\ monthly|bolero\ allowance\ benefits\ for\ nurses|bolero\ allowance\ benefits\ for\ drivers|bolero\ allowance\ benefit\ for\ all\ nurses|bolero\ allowance\ benefits\ for\ all\ nurses|bolero\ allowance\ benefit\ of\ \$12345|bolero\ allowance\ benefits\ of\ \$12345|bolero\ allowance\ benefit\ worth\ \$12345|bolero\ allowance\ benefits\ worth\ \$12345|bolero\ allowance\ benefit\ up\ to\ \$12345|bolero\ allowance\ benefits\ up\ to\ \$12345|bolero\ allowance\ benefit\ \$12345|bolero\ allowance\ benefits\ \$12345|\$12345\ bolero\ allowance\ benefit|\$12345\ bolero\ allowance\ benefits|up\ to\ \$12345\ bolero\ allowance\ benefit|up\ to\ \$12345\ bolero\ allowance\ benefits|a\ bolero\-allowance\-benefits|a\ bolero\-allowance\-benefit\ program|a\ bolero\-allowance\-benefits\ program|a\ bolero\-allowance\-benefit\ plan|a\ bolero\-allowance\-benefits\ plan|a\ bolero\-allowance\-benefit\ package|a\ bolero\-allowance\-benefits\ package|the\ bolero\-allowance\-benefit\ program|the\ bolero\-allowance\-benefits\ program|the\ bolero\-allowance\-benefit\ plan|the\ bolero\-allowance\-benefits\ plan|the\ bolero\-allowance\-benefit\ package|the\ bolero\-allowance\-benefits\ package|complimentary\ bolero\ allowance\ benefit\ for\ volunteers|complimentary\ bolero\ allowance\ benefits\ for\ volunteers|complimentary\ bolero\ allowance\ benefit\ for\ dependents|complimentary\ bolero\ allowance\ benefits\ for\ dependents|complimentary\ bolero\ allowance\ benefit\ for\ staff|complimentary\ bolero\ allowance\ benefits\ for\ staff|complimentary\ bolero\ allowance\ benefit\ for\ employees|complimentary\ bolero\ allowance\ benefits\ for\ employees|complimentary\ bolero\-allowance\-benefit|complimentary\ bolero\-allowance\-benefits|yearly\ bolero\ allowance\ benefit\ for\ volunteers|yearly\ bolero\ allowance\ benefits\ for\ volunteers|yearly\ bolero\ allowance\ benefit\ for\ dependents|yearly\ bolero\ allowance\ benefits\ for\ dependents|yearly\ bolero\ allowance\ benefit\ for\ staff|yearly\ bolero\ allowance\ benefits\ for\ staff|yearly\ bolero\ allowance\ benefit\ for\ employees|yearly\ bolero\ allowance\ benefits\ for\ employees|yearly\ bolero\-allowance\-benefit|yearly\ bolero\-allowance\-benefits|bolero\ allowance\ benefit\ for\ all\ volunteers|bolero\ allowance\ benefits\ for\ all\ volunteers|bolero\ allowance\ benefit\ for\ all\ dependents|bolero\ allowance\ benefits\ for\ all\ dependents|bolero\ allowance\ benefit\ program\ for\ volunteers|bolero\ allowance\ benefits\ program\ for\ volunteers|bolero\ allowance\ benefit\ program\ for\ dependents|bolero\ allowance\ benefits\ program\ for\ dependents|bolero\ allowance\ benefit\ plan\ for\ volunteers|bolero\ allowance\ benefits\ plan\ for\ volunteers|bolero\ allowance\ benefit\ plan\ for\ dependents|bolero\ allowance\ benefits\ plan\ for\ dependents|the\ bolero\ allowance\-benefit|free\ bolero\-allowance\-benefit|free\ bolero\-allowance\-benefits|monthly\ bolero\-allowance\-benefit|monthly\ bolero\-allowance\-benefits|our\ bolero\-allowance\-benefit|our\ bolero\-allowance\-benefits|your\ bolero\-allowance\-benefit|your\ bolero\-allowance\-benefits|with\ bolero\-allowance\-benefit|with\ bolero\-allowance\-benefits|includes\ bolero\-allowance\-benefit|includes\ bolero\-allowance\-benefits|includes\ a\ bolero\-allowance\-benefit|includes\ a\ bolero\-allowance\-benefits|includes\ the\ bolero\-allowance\-benefit|includes\ the\ bolero\-allowance\-benefits|with\ a\ bolero\-allowance\-benefit|with\ a\ bolero\-allowance\-benefits|with\ the\ bolero\-allowance\-benefit|with\ the\ bolero\-allowance\-benefits|free\ bolero\ allowance\-benefit|free\ bolero\ allowance\-benefits|monthly\ bolero\ allowance\-benefit|monthly\ bolero\ allowance\-benefits|our\ bolero\ allowance\-benefit|our\ bolero\ allowance\-benefits|bolero\-allowance\-benefit\ program|bolero\-allowance\-benefits\ program|free\ bolero\-allowance\-benefit\ program|monthly\ bolero\-allowance\-benefit\ program|bolero\-allowance\-benefit\ plan|bolero\-allowance\-benefits\ plan|free\ bolero\-allowance\-benefit\ plan|monthly\ bolero\-allowance\-benefit\ plan|bolero\-allowance\-benefit\ package|bolero\-allowance\-benefits\ package|free\ bolero\-allowance\-benefit\ package|monthly\ bolero\-allowance\-benefit\ package|\(bolero\-allowance\-benefit\)|\(bolero\-allowance\-benefits\)|\(bolero\ allowance\ benefits\)|\(bolero\-allowance\ benefit\)|\(bolero\-allowance\ benefits\)|bolero\-allowance\-benefit\.\.\.|bolero\-allowance\-benefits\.\.\.|excellent\ bolero\ allowance\ benefit|excellent\ bolero\ allowance\ benefits|excellent\ bolero\-allowance\-benefit|excellent\ bolero\-allowance\-benefits|generous\ bolero\-allowance\-benefit|generous\ bolero\-allowance\-benefits|a\ generous\ bolero\ allowance\ benefit|a\ generous\ bolero\ allowance\ benefits|a\ generous\ bolero\-allowance\-benefit|a\ generous\ bolero\-allowance\-benefits|the\ generous\ bolero\ allowance\ benefit|the\ generous\ bolero\ allowance\ benefits|the\ generous\ bolero\-allowance\-benefit|the\ generous\ bolero\-allowance\-benefits|great\ bolero\-allowance\-benefit|great\ bolero\-allowance\-benefits|fantastic\ bolero\ allowance\ benefit|fantastic\ bolero\ allowance\ benefits|fantastic\ bolero\-allowance\-benefit|fantastic\ bolero\-allowance\-benefits|amazing\ bolero\-allowance\-benefit|amazing\ bolero\-allowance\-benefits|superb\ bolero\ allowance\ benefit|superb\ bolero\ allowance\ benefits|superb\ bolero\-allowance\-benefit|superb\ bolero\-allowance\-benefits|outstanding\ bolero\-allowance\-benefit|outstanding\ bolero\-allowance\-benefits|incredible\ bolero\ allowance\ benefit|incredible\ bolero\ allowance\ benefits|incredible\ bolero\-allowance\-benefit|incredible\ bolero\-allowance\-benefits|bolero\ allowance\ benefit\ provided\ to\ staff|bolero\ allowance\ benefits\ provided\ to\ staff|bolero\ allowance\ benefit\ provided\ to\ employees|bolero\ allowance\ benefits\ provided\ to\ employees|bolero\ allowance\ benefit\ provided\ to\ all\ staff|bolero\ allowance\ benefits\ provided\ to\ all\ staff|bolero\ allowance\ benefit\ provided\ to\ all\ employees|bolero\ allowance\ benefits\ provided\ to\ all\ employees|bolero\ allowance\ benefit\ on\ offer|bolero\ allowance\ benefits\ on\ offer|bolero\ allowance\ benefit\ after\ 30\ days|bolero\ allowance\ benefits\ after\ 30\ days|bolero\ allowance\ benefit\ after\ 60\ days|bolero\ allowance\ benefits\ after\ 60\ days|bolero\ allowance\ benefit\ after\ 90\ days|bolero\ allowance\ benefits\ after\ 90\ days|bolero\ allowance\ benefit\ after\ 3\ months|bolero\ allowance\ benefits\ after\ 3\ months|bolero\ allowance\ benefit\ after\ six\ months|bolero\ allowance\ benefits\ after\ six\ months|bolero\ allowance\ benefits\ worth\ \$500|bolero\ allowance\ benefits\ worth\ \$100|bolero\ allowance\ benefit\ valued\ at\ \$500|bolero\ allowance\ benefits\ valued\ at\ \$500|bolero\ allowance\ benefit\ worth\ 500|bolero\ allowance\ benefits\ worth\ 500|bolero\ allowance\ benefit\ worth\ 500\ dollars|bolero\ allowance\ benefits\ worth\ 500\ dollars|a\ bolero\ allowance\ benefit\ on\ offer|the\ bolero\ allowance\ benefit\ on\ offer|bolero﻿allowance﻿benefit|bolero﻿allowance﻿benefits|bolero\ allowance﻿benefit|bolero\ allowance﻿benefits|bolero﻿allowance\ benefit|plus\ a\ bolero\ allowance\ benefit|plus\ a\ bolero\ allowance\ benefits|plus\ a\ bolero\-allowance\-benefit|plus\ a\ bolero\-allowance\-benefits|also\ a\ bolero\ allowance\ benefit|also\ a\ bolero\ allowance\ benefits|also\ a\ bolero\-allowance\-benefit|also\ a\ bolero\-allowance\-benefits|plus\ the\ bolero\ allowance\ benefit|plus\ the\ bolero\ allowance\ benefits|plus\ the\ bolero\-allowance\-benefit|plus\ the\ bolero\-allowance\-benefits|also\ the\ bolero\ allowance\ benefit|also\ the\ bolero\ allowance\ benefits|also\ the\ bolero\-allowance\-benefit|also\ the\ bolero\-allowance\-benefits|plus\ bolero\-allowance\-benefit|plus\ bolero\-allowance\-benefits|also\ bolero\-allowance\-benefit|also\ bolero\-allowance\-benefits|bolero\ allowance\ benefit\ worth\ up\ to\ \$500|bolero\ allowance\ benefits\ worth\ up\ to\ \$500|bolero\ allowance\ benefit\ worth\ up\ to\ \$100|bolero\ allowance\ benefits\ worth\ up\ to\ \$100|bolero\ allowance\ benefit\ worth\ up\ to\ \$250|bolero\ allowance\ benefits\ worth\ up\ to\ \$250|bolero\ allowance\ benefit\ worth\ up\ to\ \$1000|bolero\ allowance\ benefits\ worth\ up\ to\ \$1000|bolero\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|bolero\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|bolero\ allowance\ benefit\ on\ offer\ now|bolero\ allowance\ benefits\ on\ offer\ now|bolero\ allowance\ benefit\ after\ three\ months|bolero\ allowance\ benefits\ after\ three\ months|bolero\ allowance\ benefit\ after\ 6\ months|bolero\ allowance\ benefits\ after\ 6\ months|bolero\ allowance\ benefit\ after\ one\ year|bolero\ allowance\ benefits\ after\ one\ year|bolero\ allowance\ benefit\ after\ 1\ year|bolero\ allowance\ benefits\ after\ 1\ year|bolero\ allowance\ benefit\ after\ 12\ months|bolero\ allowance\ benefits\ after\ 12\ months|bolero\ allowance\ benefit\ from\ day\ 1|bolero\ allowance\ benefits\ from\ day\ 1|bolero\ allowance\ benefit\ starting\ day\ one|bolero\ allowance\ benefits\ starting\ day\ one|bolero\ allowance\ benefit\ after\ 90\ days\ of\ employment|bolero\ allowance\ benefits\ after\ 90\ days\ of\ employment|bolero\ allowance\ benefit\ provided\ to\ all\ team\ members|bolero\ allowance\ benefits\ provided\ to\ all\ team\ members|bolero\ allowance\ benefits\ for\ all\ team\ members|a\ bolero\ allowance\ benefit\ worth\ \$500|the\ bolero\ allowance\ benefit\ worth\ \$500|a\ bolero\ allowance\ benefits\ on\ offer|the\ bolero\ allowance\ benefits\ on\ offer|a\ bolero\ allowance\ benefit\ on\ offer\ now|the\ bolero\ allowance\ benefit\ on\ offer\ now|plus\ a\ bolero\ allowance\ benefit\ program|also\ a\ bolero\ allowance\ benefit\ program|bolero\ allowance\ benefit\ program\ on\ offer|bolero\ allowance\ benefits\ program\ on\ offer|bolero\ allowance\ benefit\ perk\ on\ offer|bolero\ allowance\ benefits\ perk\ on\ offer|bolero\ allowance\ benefit\ etc|bolero\ allowance\ benefits\ etc|bolero\ allowance\ benefit\ etc\.|bolero\ allowance\ benefits\ etc\.|bolero\ allowance\ benefit\ provided!|bolero\ allowance\ benefits\ provided!|bolero\ allowance\ benefit\ as\ standard|bolero\ allowance\ benefits\ as\ standard|bolero\ allowance\ benefit\ included\ now|bolero\ allowance\ benefits\ included\ now|bolero\ allowance\ benefit\ included\ daily|bolero\ allowance\ benefits\ included\ daily|bolero\ allowance\ benefit\ included\ weekly|bolero\ allowance\ benefits\ included\ weekly|bolero\ allowance\ benefit\ included\ monthly|bolero\ allowance\ benefits\ included\ monthly|bolero\ allowance\ benefit\ included\ today|bolero\ allowance\ benefits\ included\ today|bolero\ allowance\ benefit\ provided\ now|bolero\ allowance\ benefits\ provided\ now|bolero\ allowance\ benefit\ provided\ daily|bolero\ allowance\ benefits\ provided\ daily|bolero\ allowance\ benefit\ provided\ today|bolero\ allowance\ benefits\ provided\ today|a\ bolero\ allowance\ benefit!|a\ bolero\ allowance\ benefits!|the\ bolero\ allowance\ benefit!|a\ bolero\ allowance\ benefit\ included\ now|the\ bolero\ allowance\ benefit\ included\ now|a\ bolero\ allowance\ benefit\ etc|the\ bolero\ allowance\ benefit\ etc|bolero\-allowance\-benefit\ etc|bolero\-allowance\-benefits\ etc|bolero\-allowance\-benefit\ included\ now|bolero\-allowance\-benefits\ included\ now|bolero\ allowance\ benefit\ upon\ hire|bolero\ allowance\ benefits\ upon\ hire|bolero\ allowance\ benefit\ on\ hire|bolero\ allowance\ benefits\ on\ hire|bolero\ allowance\ benefit\ at\ hire|bolero\ allowance\ benefits\ at\ hire|bolero\ allowance\ benefit\ upon\ hiring|bolero\ allowance\ benefits\ upon\ hiring|bolero\ allowance\ benefit\ when\ hired|bolero\ allowance\ benefits\ when\ hired|bolero\ allowance\ benefit\ after\ hiring|bolero\ allowance\ benefits\ after\ hiring|bolero\ allowance\ benefit\ upon\ starting|bolero\ allowance\ benefits\ upon\ starting|bolero\ allowance\ benefit\ on\ starting|bolero\ allowance\ benefits\ on\ starting|bolero\ allowance\ benefit\ upon\ joining\ us|bolero\ allowance\ benefits\ upon\ joining\ us|bolero\ allowance\ benefit\ upon\ employment|bolero\ allowance\ benefits\ upon\ employment|bolero\ allowance\ benefit\ on\ employment|bolero\ allowance\ benefits\ on\ employment|bolero\ allowance\ benefit\ from\ hire|bolero\ allowance\ benefits\ from\ hire|bolero\ allowance\ benefit\ upon\ onboarding|bolero\ allowance\ benefits\ upon\ onboarding|bolero\ allowance\ benefit\ after\ onboarding|bolero\ allowance\ benefits\ after\ onboarding|bolero\ allowance\ benefit\ upon\ acceptance|bolero\ allowance\ benefits\ upon\ acceptance|bolero\ allowance\ benefit\ on\ acceptance|bolero\ allowance\ benefits\ on\ acceptance|a\ bolero\ allowance\ benefit\ upon\ hire|the\ bolero\ allowance\ benefit\ upon\ hire|bolero\-allowance\-benefit\ upon\ hire|bolero\-allowance\-benefits\ upon\ hire|bolero\ allowance\ benefit\ effective\ immediately|bolero\ allowance\ benefits\ effective\ immediately|bolero\ allowance\ benefit\ effective\ on\ hire|bolero\ allowance\ benefits\ effective\ on\ hire|bolero\ allowance\ benefit\ effective\ upon\ hire|bolero\ allowance\ benefits\ effective\ upon\ hire|bolero\ allowance\ benefit\ starting\ immediately|bolero\ allowance\ benefits\ starting\ immediately|bolero\ allowance\ benefit\ available\ immediately|bolero\ allowance\ benefits\ available\ immediately|bolero\ allowance\ benefit\ from\ the\ start|bolero\ allowance\ benefits\ from\ the\ start|bolero\ allowance\ benefit\ right\ away|bolero\ allowance\ benefits\ right\ away|bolero\ allowance\ benefit\ on\ day\ one|bolero\ allowance\ benefits\ on\ day\ one|bolero\ allowance\ benefit\ from\ your\ first\ day|bolero\ allowance\ benefits\ from\ your\ first\ day|bolero\ allowance\ benefit\ on\ your\ first\ day|bolero\ allowance\ benefits\ on\ your\ first\ day|bolero\ allowance\ benefit\ from\ your\ start\ date|bolero\ allowance\ benefits\ from\ your\ start\ date|bolero\ allowance\ benefit\ on\ your\ start\ date|bolero\ allowance\ benefits\ on\ your\ start\ date|bolero\ allowance\ benefit\ upon\ your\ start\ date|bolero\ allowance\ benefits\ upon\ your\ start\ date|bolero\ allowance\ benefit\ effective\ day\ one|bolero\ allowance\ benefits\ effective\ day\ one|bolero\ allowance\ benefit\ starting\ day\ 1|bolero\ allowance\ benefits\ starting\ day\ 1|bolero\ allowance\ benefit\ from\ the\ first\ day|bolero\ allowance\ benefits\ from\ the\ first\ day|a\ bolero\ allowance\ benefit\ effective\ immediately|the\ bolero\ allowance\ benefit\ effective\ immediately|bolero\-allowance\-benefit\ effective\ immediately|bolero\-allowance\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
