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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fronton\ voucher\ benefit|fronton\ voucher\ benefit\ program|fronton\ voucher\ provided\ benefit|fronton\ voucher\ allowance\ benefit|fronton\ voucher\ stipend\ benefit|fronton\ voucher\ coverage\ benefit|fronton\ voucher\ perk\ benefit\ program|fronton\ voucher\ access\ benefit\ program|fronton\ voucher\ benefit\ provided|employee\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ program\ provided|fronton\ voucher\ benefits|fronton\ voucher\ benefit\ included|fronton\ voucher\ benefit\ package|includes\ fronton\ voucher\ benefit|free\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\-program|fronton\-voucher\ benefit\-program|fronton\ voucher\ benefit\ plan|fronton\ voucher\ benefit\ offered|fronton\ voucher\ benefits\ program|fronton\ voucher\-benefit|fronton\-voucher\ benefit|fronton\-voucher\-benefit|fronton\ voucher\-benefit\ program|fronton\ voucher\ benefits\ package|employee\ fronton\ voucher\ benefits|fronton\ voucher\ benefits\ included|fronton\-voucher\ benefits|fronton\ voucher\ benefits\ plan|fronton\ voucher\ benefits\ offered|includes\ fronton\ voucher\ benefits|free\ fronton\ voucher\ benefits|a\ fronton\ voucher\ benefit|the\ fronton\ voucher\ benefit|\(fronton\ voucher\ benefit\)|fronton\ voucher\ benefit\?|fronton\ voucher\ benefit:|fronton–voucher\ benefit|a\ fronton\ voucher\ benefits|the\ fronton\ voucher\ benefits|free\ fronton\ voucher\ benefits\ program|includes\ fronton\ voucher\ benefit\ program|free\ fronton\ voucher\ benefit\ program|fronton\ voucher\ benefit\ available|fronton\ voucher\ benefits\ available|our\ fronton\ voucher\ benefit|with\ fronton\ voucher\ benefit|fronton\ voucher–benefit|fronton\ voucher\ benefit\ for\ employees|fronton\ voucher\ benefits\ for\ employees|fronton\ voucher\ benefit\ for\ staff|fronton\ voucher\ benefits\ for\ staff|fronton\ voucher\ benefit\ for\ all\ staff|fronton\ voucher\ benefits\ for\ all\ staff|fronton—voucher\ benefit|fronton\ voucher—benefit|fronton—voucher\ benefits|fronton\ voucher—benefits|fronton–voucher\ benefits|fronton\ voucher–benefits|fronton\ voucher\-benefits|fronton\-voucher\-benefits|fronton\ voucher\-benefits\ program|fronton\-voucher\ benefits\ program|fronton\ voucher\ benefit\ for\ all\ employees|fronton\ voucher\ benefits\ for\ all\ employees|fronton\-voucher\ benefit\ program|fronton\-voucher\ benefit\ plan|fronton\-voucher\ benefits\ plan|fronton\ voucher\ benefit\ programs|fronton\ voucher\ benefits\ programs|fronton\ voucher\ benefits\-program|fronton–voucher\ benefit\ program|fronton—voucher\ benefit\ program|a\ fronton\ voucher\ benefit\ program|the\ fronton\ voucher\ benefit\ program|a\ fronton\ voucher\ benefits\ program|fronton–voucher–benefit|fronton–voucher–benefits|fronton—voucher—benefit|fronton\ voucher\ benefit\ for\ team|fronton\ voucher\ benefits\ for\ team|fronton\ voucher\ benefit\ for\ the\ team|fronton\ voucher\ benefits\ for\ the\ team|including\ fronton\ voucher\ benefit|including\ fronton\ voucher\ benefits|includes\ a\ fronton\ voucher\ benefit|includes\ the\ fronton\ voucher\ benefit|including\ a\ fronton\ voucher\ benefit|including\ the\ fronton\ voucher\ benefit|your\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ packages|fronton\ voucher\ benefit\ plans|fronton\ voucher\ benefits\ packages|fronton\ voucher\ benefits\ plans|fronton\ voucher\ benefit\ for\ everyone|fronton\ voucher\ benefits\ for\ everyone|fronton\ voucher\ benefit\ for\ members|fronton\ voucher\ benefit\ for\ workers|fronton—voucher—benefits|fronton\ voucher\ benefit\ for\ team\ members|fronton\ voucher\ benefit\ for\ colleagues|fronton\ voucher\ benefits\ for\ colleagues|fronton\ voucher\ benefit\ for\ teammates|fronton\ voucher\ benefits\ for\ teammates|fronton\ voucher\ benefits\ for\ workers|fronton\ voucher\ benefit\ for\ all\ workers|fronton\ voucher\ benefit\ for\ personnel|fronton\ voucher\ benefits\ for\ personnel|fronton\ voucher\ benefits\ for\ all\ workers|fronton\ voucher\ benefits\ for\ all\ members|fronton\ voucher\ benefit\ for\ all\ members|fronton\ voucher\ benefit\ program\ for\ employees|fronton\ voucher\ benefits\ program\ for\ employees|fronton\ voucher\ benefit\ plan\ for\ staff|fronton\ voucher\ benefits\ plan\ for\ staff|fronton\ voucher\ benefit\ program\ for\ staff|fronton\ voucher\ benefit\ plan\ for\ employees|fronton\ voucher\ benefits\ program\ for\ staff|fronton\ voucher\ benefits\ plan\ for\ employees|fronton\ voucher\ benefit\ for\ our\ staff|fronton\ voucher\ benefits\ for\ our\ staff|fronton\ voucher\ benefit\ for\ our\ team|fronton\ voucher\ benefits\ for\ our\ team|fronton\ voucher\ benefit\ for\ our\ employees|employee\ fronton\ voucher\ benefit\ program|employee\ fronton\ voucher\ benefits\ program|employee\ fronton\ voucher\ benefit\ plan|employees\ fronton\ voucher\ benefit\ program|staff\ fronton\ voucher\ benefit\ program|monthly\ fronton\ voucher\ benefit|monthly\ fronton\ voucher\ benefits|monthly\ fronton\ voucher\ benefit\ program|monthly\ fronton\ voucher\ benefits\ program|monthly\ fronton\ voucher\ benefit\ plan|monthly\ fronton\ voucher\ benefits\ plan|free\ fronton\ voucher\ benefit\ plan|free\ fronton\ voucher\ benefits\ plan|fronton\ voucher\ benefit\ plan\ provided|fronton\ voucher\ benefits\ plan\ provided|fronton\ voucher\ benefit\ package\ provided|our\ fronton\ voucher\ benefits|fronton\-voucher\ benefit\ for\ staff|fronton\-voucher\ benefits\ for\ staff|fronton\-voucher\ benefit\ for\ employees|fronton\-voucher\ benefit\ for\ team|fronton\-voucher\ benefit\ for\ all\ employees|fronton\-voucher\ benefit\ for\ all\ staff|fronton\ voucher\ benefit\ for\ contractors|fronton\ voucher\ benefits\ for\ contractors|fronton\ voucher\ benefit\ scheme|fronton\ voucher\ benefits\ scheme|a\ fronton\-voucher\-benefit|a\ fronton\-voucher\ benefit|a\ fronton\ voucher\-benefit|the\ fronton\-voucher\-benefit|the\ fronton\-voucher\ benefits|the\ fronton\ voucher\-benefits|the\ fronton\-voucher\-benefits|fronton\-voucher\ benefits\ programs|fronton\-voucher\-benefits\ programs|fronton\ voucher\-benefits\ programs|annual\ fronton\ voucher\ benefit|annual\ fronton\ voucher\ benefits|annual\ fronton\ voucher\ benefit\ program|annual\ fronton\ voucher\ benefit\ plan|fronton\ voucher\ benefit\ for\ interns|fronton\ voucher\ benefits\ for\ interns|fronton\ voucher\ benefit\ program\ for\ interns|generous\ fronton\ voucher\ benefit|generous\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ for\ you|fronton\ voucher\ benefits\ for\ you|with\ a\ fronton\ voucher\ benefit|with\ a\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ program\ for\ team|fronton\ voucher\ benefits\ program\ for\ team|fronton\ voucher\ benefit\ plan\ for\ team|fronton\ voucher\ benefits\ plan\ for\ team|fronton\ voucher\ benefit\ program\ for\ the\ team|fronton\ voucher\ benefit\ plan\ for\ the\ team|fronton\ voucher\ benefit\ program\ for\ our\ team|fronton\ voucher\ benefit\ plan\ for\ our\ team|fronton\ voucher\ benefit\ package\ for\ team|fronton\ voucher\ benefits\ package\ for\ team|fronton\ voucher\ benefit\ programs\ for\ team|fronton\ voucher\ benefit\ plans\ for\ team|fronton\ voucher\ benefit\ for\ new\ hires|fronton\ voucher\ benefits\ for\ new\ hires|fronton\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ fronton\ voucher\ benefit|quarterly\ fronton\ voucher\ benefits|quarterly\ fronton\ voucher\ benefit\ program|quarterly\ fronton\ voucher\ benefit\ plan|fronton\ vouchers\ benefit|fronton\ vouchers\ benefits|fronton\ voucher\ benefit\ monthly|fronton\ voucher\ benefits\ monthly|wellness\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\.\.\.|fronton\ voucher\ benefit\ program\ for\ all\ employees|fronton\ voucher\ benefit\ plan\ for\ all\ staff|fronton\ voucher\ benefit\ package\ for\ employees|fronton\ voucher\ benefit\ program\ for\ contractors|fronton\ voucher\ benefit\ scheme\ for\ employees|fronton\ voucher\ benefit\ for\ all\ team\ members|fronton\ voucher\ benefit\ available\ for\ employees|fronton\ voucher\ benefit\ included\ for\ staff|fronton\ voucher\ benefit\ stipend|fronton\ voucher\ benefit\ of\ \$100|fronton\ voucher\ benefits\ program\ for\ all\ employees|fronton\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ fronton\ voucher\ benefit|free\ monthly\ fronton\ voucher\ benefits|monthly\ free\ fronton\ voucher\ benefit|free\ weekly\ fronton\ voucher\ benefit|free\ annual\ fronton\ voucher\ benefit|free\ quarterly\ fronton\ voucher\ benefit|weekly\ fronton\ voucher\ benefit|weekly\ fronton\ voucher\ benefits|daily\ fronton\ voucher\ benefit|daily\ fronton\ voucher\ benefits|generous\ fronton\ voucher\ benefit\ program|generous\ fronton\ voucher\ benefits\ program|generous\ fronton\ voucher\ benefit\ plan|generous\ fronton\ voucher\ benefit\ package|monthly\ fronton\ voucher\ benefit\ package|monthly\ fronton\ voucher\ benefits\ package|annual\ fronton\ voucher\ benefit\ package|quarterly\ fronton\ voucher\ benefit\ package|weekly\ fronton\ voucher\ benefit\ package|monthly\ fronton\ voucher\ stipend\ benefit|fronton\ voucher\ benefit\ entitlement|fronton\ voucher\ benefits\ entitlement|fronton\ voucher\ benefit\ offer|fronton\ voucher\ benefits\ offer|fronton\ voucher\ benefit\ perk|fronton\ voucher\ benefits\ perk|fronton\ voucher\ benefit\ available\ for\ staff|fronton\ voucher\ benefit\ \(included\)|fronton\ voucher\ benefits\ \(included\)|free\ fronton\ voucher\ benefit\ for\ staff|free\ fronton\ voucher\ benefits\ for\ staff|free\ fronton\ voucher\ benefit\ for\ employees|free\ fronton\ voucher\ benefits\ for\ employees|free\ fronton\ voucher\ benefit\ for\ team|free\ fronton\ voucher\ benefit\ for\ all\ staff|free\ fronton\ voucher\ benefit\ for\ our\ staff|free\ fronton\ voucher\ benefit\ for\ our\ team|our\ fronton\ voucher\ benefit\ program|our\ fronton\ voucher\ benefits\ program|our\ fronton\ voucher\ benefit\ plan|our\ fronton\ voucher\ benefits\ plan|our\ fronton\ voucher\ benefit\ package|our\ fronton\ voucher\ benefits\ package|your\ fronton\ voucher\ benefit\ program|your\ fronton\ voucher\ benefit\ plan|fronton\ voucher\ benefit\ for\ remote\ staff|fronton\ voucher\ benefits\ for\ remote\ staff|fronton\ voucher\ benefit\ for\ remote\ employees|fronton\ voucher\ benefits\ for\ remote\ employees|fronton\ voucher\ benefit\ for\ remote\ team|fronton\ voucher\ benefit\ for\ remote\ workers|fronton\ voucher\ benefit\ for\ remote\ team\ members|remote\ fronton\ voucher\ benefit|remote\ fronton\ voucher\ benefits|remote\ fronton\ voucher\ benefit\ program|fronton\ voucher\ benefit\ for\ hybrid\ staff|fronton\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ for\ on\-site\ staff|staff\ fronton\ voucher\ benefit|staff\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ schemes|fronton\ voucher\ benefits\ schemes|fronton\ voucher\ benefit\ of\ \$50|fronton\ voucher\ benefits\ of\ \$50|fronton\ voucher\ benefit\ of\ \$25|fronton\ voucher\ benefit\ of\ \$200|monthly\ free\ fronton\ voucher\ benefits|free\ monthly\ fronton\ voucher\ benefit\ program|with\ fronton\ voucher\ benefits|with\ the\ fronton\ voucher\ benefit|with\ the\ fronton\ voucher\ benefits|our\ fronton\ voucher\ benefit\ for\ staff|our\ fronton\ voucher\ benefits\ for\ staff|our\ fronton\ voucher\ benefit\ for\ employees|our\ fronton\ voucher\ benefit\ for\ team|your\ fronton\ voucher\ benefit\ for\ staff|fronton\ voucher\ benefits\ provided|fronton\ voucher\ benefit\ provided\ for\ staff|weekly\ fronton\ voucher\ benefit\ program|weekly\ fronton\ voucher\ benefits\ program|weekly\ fronton\ voucher\ benefit\ plan|daily\ fronton\ voucher\ benefit\ program|fronton\ voucher\ benefit\ for\ part\-timers|fronton\ voucher\ benefits\ for\ part\-timers|fronton\ voucher\ benefit\ for\ part\-time\ staff|fronton\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ fronton\ voucher\ benefit|complimentary\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ for\ vendors|fronton\ voucher\ benefits\ for\ vendors|fronton\ voucher\ benefit\ onsite|fronton\ voucher\ benefits\ onsite|fronton\ voucher\ benefit\ on\-site|fronton\ voucher\ benefit\ for\ seasonal\ staff|fronton\ voucher\ benefits\ for\ seasonal\ staff|fronton\ voucher\ benefit\ for\ temporary\ staff|fronton\ voucher\ benefits\ for\ temporary\ staff|fronton\ voucher\ benefit\ for\ contract\ staff|fronton\ voucher\ benefits\ for\ contract\ staff|fronton\ voucher\ benefits\ for\ on\-site\ staff|fronton\ voucher\ benefits\ for\ on\-site\ employees|fronton\ voucher\ benefits\ for\ hybrid\ staff|fronton\ voucher\ benefits\ for\ hybrid\ employees|fronton\ voucher\ benefit\ for\ hybrid\ team|fronton\ voucher\ benefits\ for\ hybrid\ team|fronton\ voucher\ benefits\ for\ remote\ workers|fronton\ voucher\ benefit\ for\ on\-site\ team|fronton\ voucher\ benefits\ for\ on\-site\ team|fronton\ voucher\ benefit\ for\ on\-site\ workers|fronton\ voucher\ benefits\ for\ on\-site\ workers|fronton\ voucher\ benefit\ included\ for\ everyone|fronton\ voucher\ benefits\ included\ for\ everyone|fronton\ voucher\ benefit\ \(free\)|fronton\ voucher\ benefits\ \(free\)|fronton\ voucher\ benefit\ for\ seasonal\ employees|fronton\ voucher\ benefit\ for\ temporary\ employees|seasonal\ fronton\ voucher\ benefit|temporary\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ for\ seasonal\ workers|fronton\ voucher\ benefits\ for\ seasonal\ workers|fronton\ voucher\ benefit\ for\ contract\ workers|fronton\ voucher\ benefits\ for\ contract\ workers|fronton\ voucher\ benefit\ for\ hybrid\ workers|fronton\ voucher\ benefits\ for\ hybrid\ workers|fronton\ voucher\ benefit\ options|fronton\ voucher\ benefits\ options|fronton\ voucher\ benefit\ option|fronton\ voucher\ benefit\ for\ volunteers|fronton\ voucher\ benefits\ for\ volunteers|fronton\ voucher\ benefits\?|fronton\ voucher\ benefits:|fronton\ voucher\ benefits\.|fronton\ voucher\ benefits!|fronton\ voucher\ benefits\)|fronton\ voucher\ benefit\ included\ for\ all|employees\ fronton\ voucher\ benefit|employees\ fronton\ voucher\ benefits|a\ fronton\ voucher\ benefit\ for\ employees|a\ fronton\ voucher\ benefit\ for\ staff|the\ fronton\ voucher\ benefit\ for\ employees|the\ fronton\ voucher\ benefit\ for\ staff|fronton\ voucher\ benefit\ for\ the\ whole\ team|fronton\ voucher\ benefits\ for\ the\ whole\ team|fronton\ voucher\ benefit\ for\ everybody|fronton\ voucher\ benefits\ for\ everybody|paid\ fronton\ voucher\ benefit|paid\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ reimbursement|fronton\ voucher\ benefits\ reimbursement|fronton\ voucher\ benefit\ for\ new\ staff|fronton\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ fronton\ voucher\ benefit|includes\ generous\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ for\ new\ employees|fronton\ voucher\ benefits\ for\ new\ employees|fronton\ voucher\ benefit\ for\ all|fronton\ voucher\ benefits\ for\ all|fronton\ voucher\ benefit\ for\ the\ staff|fronton\ voucher\ benefits\ for\ the\ staff|fronton\ voucher\ benefit\ for\ the\ employees|fronton\ voucher\ benefits\ for\ the\ employees|fronton\ voucher\ benefit\ for\ people|fronton\ voucher\ benefits\ for\ people|fronton\ voucher\ benefit\ for\ the\ office|fronton\ voucher\ benefits\ for\ the\ office|offers\ fronton\ voucher\ benefit|offers\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ at\ no\ cost|fronton\ voucher\ benefits\ at\ no\ cost|fronton\ voucher\ benefit\ annually|fronton\ voucher\ benefits\ annually|fronton\ voucher\ benefit\ yearly|fronton\ voucher\ benefits\ yearly|fronton\ voucher\ benefit\ for\ staff\ members|fronton\ voucher\ benefits\ for\ staff\ members|fronton\ voucher\ benefit\ of\ \$75|fronton\ voucher\ benefit\ of\ \$150|fronton\ voucher\ benefit\ of\ \$1000|yearly\ fronton\ voucher\ benefit|yearly\ fronton\ voucher\ benefits|we\ offer\ a\ fronton\ voucher\ benefit|we\ offer\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ applies|fronton\ voucher\ benefits\ apply|fronton\ voucher\ benefit\ eligibility|fronton\ voucher\ benefits\ eligibility|fronton\ voucher\ benefit\ for\ freelancers|fronton\ voucher\ benefits\ for\ freelancers|fronton\ voucher\ benefit\ for\ gig\ workers|fronton\ voucher\ benefit\ for\ shift\ workers|fronton\ voucher\ benefit\ for\ night\ staff|fronton\ voucher\ benefit\ for\ weekend\ staff|fronton\ voucher\ benefit\ for\ hourly\ staff|fronton\ voucher\ benefit\ for\ managers|fronton\ voucher\ benefit\ for\ directors|fronton\ voucher\ benefit\ for\ drivers|fronton\ voucher\ benefit\ for\ nurses|fronton\ voucher\ benefit\ for\ trainees|fronton\ voucher\ benefit\ for\ part\-time\ workers|fronton\ voucher\ benefits\ for\ part\-time\ workers|fronton\ voucher\ benefit\ for\ full\-time\ workers|fronton\ voucher\ benefits\ for\ full\-time\ workers|fronton\ voucher\ benefit\ for\ our\ contractors|fronton\ voucher\ benefits\ for\ our\ contractors|fronton\ voucher\ benefit\ of\ \$250|fronton\ voucher\ benefit\ of\ \$300|fronton\ voucher\ benefit\ worth\ \$100|fronton\ voucher\ benefit\ worth\ \$500|fronton\ voucher\ benefit\ up\ to\ \$100|fronton\ voucher\ benefits\ up\ to\ \$100|fronton\ voucher\ benefit\ \(monthly\)|fronton\ voucher\ benefits\ \(monthly\)|fronton\ voucher\ benefit\ \(remote\)|fronton\ voucher\ benefit\ \(for\ employees\)|fronton\ voucher\ benefit\ subsidy|fronton\ voucher\ benefit\ discount|fronton\ voucher\ benefit\ voucher|subsidized\ fronton\ voucher\ benefit|subsidized\ fronton\ voucher\ benefits|company\ fronton\ voucher\ benefit|company\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ –\ program|fronton\ voucher\ benefit\ –\ included|fronton\ voucher\ benefit!!|fronton\ voucher\ benefits!!|fronton\ voucher\ benefit!\?|fronton\ voucher\ benefit\ for\ students|fronton\ voucher\ benefits\ for\ students|fronton\ voucher\ benefit\ for\ learners|fronton\ voucher\ benefits\ for\ learners|fronton\ voucher\ benefit\ for\ pupils|fronton\ voucher\ benefit\ for\ teachers|fronton\ voucher\ benefit\ for\ parents|fronton\ voucher\ benefit\ for\ graduates|fronton\ voucher\ benefit\ for\ alumni|fronton\ voucher\ benefit\ for\ a\ student|student\ fronton\ voucher\ benefit|student\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ credit|fronton\ voucher\ benefits\ credit|fronton\ voucher\ benefit\ credits|fronton\ voucher\ benefit\ worth\ \$250|fronton\ voucher\ benefits\ worth\ \$250|fronton\ voucher\ benefit\ worth\ \$50|fronton\ voucher\ benefit\ worth\ \$200|fronton\ voucher\ benefit\ worth\ \$75|fronton\ voucher\ benefit\ worth\ \$150|fronton\ voucher\ benefit\ of\ \$500|fronton\ voucher\ benefits\ of\ \$500|fronton\ voucher\ benefit\ up\ to\ \$250|fronton\ voucher\ benefits\ up\ to\ \$250|fronton\ voucher\ benefit\ allowance|fronton\ voucher\ benefits\ allowance|fronton\ voucher\ benefit\ cashback|fronton\ voucher\ benefit\ rebate|fronton\ voucher\ benefit\ refund|fronton\ voucher\ benefit\-programs|fronton\ voucher\ benefits\-programs|fronton\ voucher\ benefit\-plans|fronton\ voucher\ benefit\-packages|fronton\ voucher\ benefit–program|fronton\ voucher\ benefit–programs|fronton\ voucher\ benefit–plan|fronton\ voucher\ benefit–plans|fronton\ voucher\ benefit–package|fronton\ voucher\ benefit–packages|fronton\ voucher\ benefits–program|fronton\ voucher\ benefits–programs|fronton\ voucher\ benefit—program|fronton\ voucher\ benefit—programs|fronton\ voucher\ benefit—plan|fronton\ voucher\ benefit—package|fronton\ voucher\ benefit\ \(staff\)|fronton\ voucher\ benefits\ \(staff\)|fronton\ voucher\ benefit\ \(employees\)|fronton\ voucher\ benefit\ \(team\)|fronton\ voucher\ benefit\ \(all\ staff\)|fronton\ voucher\ benefit\ \(everyone\)|fronton\ voucher\ benefit\ \(for\ staff\)|no\ fronton\ voucher\ benefit|no\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ policy|fronton\ voucher\ benefits\ policy|fronton\ voucher\ benefit\ policies|fronton\ voucher\ benefits–plan|fronton\ voucher\ benefits–plans|fronton\ voucher\ benefits–package|fronton\ voucher\ benefits–packages|fronton\ voucher\ benefits—program|fronton\ voucher\ benefits—programs|fronton\ voucher\ benefits—plan|fronton\ voucher\ benefits—plans|fronton\ voucher\ benefits—package|fronton\ voucher\ benefits—packages|fronton\ voucher\ benefit—plans|fronton\ voucher\ benefit—packages|fronton\ voucher\ benefit\-perk|fronton\ voucher\ benefit\-perks|fronton\ voucher\ benefits\-perk|fronton\ voucher\ benefit\-scheme|fronton\ voucher\ benefit\-schemes|fronton\ voucher\ benefit\-option|fronton\ voucher\ benefit\-options|fronton\ voucher\ benefit\-policy|fronton\ voucher\ benefit\-policies|fronton\ voucher\ benefit\-entitlement|fronton\ voucher\ benefit\-reimbursement|fronton\ voucher\ benefit\-stipend|fronton\ voucher\ benefit\-allowance|a\ fronton\ voucher\ benefit\ plan|a\ fronton\ voucher\ benefit\ plans|a\ fronton\ voucher\ benefit\ package|a\ fronton\ voucher\ benefit\ packages|a\ fronton\ voucher\ benefits\ plan|a\ fronton\ voucher\ benefits\ package|a\ fronton\ voucher\ benefit\ perk|a\ fronton\ voucher\ benefit\ scheme|a\ fronton\ voucher\ benefit\ policy|the\ fronton\ voucher\ benefit\ plan|the\ fronton\ voucher\ benefit\ package|the\ fronton\ voucher\ benefits\ plan|the\ fronton\ voucher\ benefits\ package|the\ fronton\ voucher\ benefit\ perk|the\ fronton\ voucher\ benefit\ scheme|fronton\ voucher\ benefit\ today|fronton\ voucher\ benefits\ today|fronton\ voucher\ benefit\ now|fronton\ voucher\ benefits\ now|fronton\ voucher\ benefit\ plan\ today|fronton\ voucher\ benefit\ program\ today|fronton\ voucher\ benefit\ of\ \$400|fronton\ voucher\ benefits\ of\ \$400|fronton\ voucher\ benefit\ worth\ \$400|fronton\ voucher\ benefits\ worth\ \$400|fronton\ voucher\ benefit\ up\ to\ \$400|fronton\ voucher\ benefits\ up\ to\ \$400|fronton\ voucher\ benefit\ of\ \$600|fronton\ voucher\ benefits\ of\ \$600|fronton\ voucher\ benefit\ worth\ \$600|fronton\ voucher\ benefits\ worth\ \$600|fronton\ voucher\ benefit\ up\ to\ \$600|fronton\ voucher\ benefits\ up\ to\ \$600|fronton\ voucher\ benefit\ of\ \$800|fronton\ voucher\ benefits\ of\ \$800|fronton\ voucher\ benefit\ worth\ \$800|fronton\ voucher\ benefits\ worth\ \$800|fronton\ voucher\ benefit\ up\ to\ \$800|fronton\ voucher\ benefits\ up\ to\ \$800|fronton\ voucher\ benefit\ for\ dads|fronton\ voucher\ benefits\ for\ dads|fronton\ voucher\ benefit\ for\ fathers|fronton\ voucher\ benefits\ for\ fathers|fronton\ voucher\ benefits\ for\ parents|fronton\ voucher\ benefit\ for\ crew|fronton\ voucher\ benefits\ for\ crew|fronton\ voucher\ benefit\ for\ aides|fronton\ voucher\ benefits\ for\ aides|fronton\ voucher\ benefit\ for\ temps|fronton\ voucher\ benefits\ for\ temps|fronton\ voucher\ benefit\ for\ helpers|fronton\ voucher\ benefits\ for\ helpers|fronton\ voucher\ benefit\ for\ apprentices|fronton\ voucher\ benefits\ for\ apprentices|fronton\ voucher\ benefit\ for\ applicants|fronton\ voucher\ benefits\ for\ applicants|fronton\ voucher\ benefit\ for\ candidates|fronton\ voucher\ benefits\ for\ candidates|fronton\ voucher\ benefit\ for\ executives|fronton\ voucher\ benefits\ for\ executives|fronton\ voucher\ benefit\ bonus|fronton\ voucher\ benefits\ bonus|fronton\ voucher\ benefit\ grant|fronton\ voucher\ benefits\ grant|fronton\ voucher\ benefit\ points|fronton\ voucher\ benefits\ points|fronton\ voucher\ benefit\ reward|fronton\ voucher\ benefits\ reward|fronton\ voucher\ benefit\ coverage|fronton\ voucher\ benefits\ coverage|fronton\ voucher\ benefit\ fund|fronton\ voucher\ benefits\ fund|fronton\ voucher\ benefit\ support|fronton\ voucher\ benefits\ support|additional\ fronton\ voucher\ benefit|additional\ fronton\ voucher\ benefits|extra\ fronton\ voucher\ benefit|extra\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ \$400|fronton\ voucher\ benefits\ \$400|fronton\ voucher\ benefit\ \$600|fronton\ voucher\ benefits\ \$600|fronton\ voucher\ benefit\ \$800|fronton\ voucher\ benefits\ \$800|fronton\ voucher\ benefit\ \$900|fronton\ voucher\ benefits\ \$900|fronton\ voucher\ benefit\ of\ \$900|fronton\ voucher\ benefits\ of\ \$900|fronton\ voucher\ benefit\ worth\ \$900|fronton\ voucher\ benefits\ worth\ \$900|fronton\ voucher\ benefit\ up\ to\ \$900|fronton\ voucher\ benefits\ up\ to\ \$900|fronton\ voucher\ benefit\ for\ moms|fronton\ voucher\ benefits\ for\ moms|fronton\ voucher\ benefit\ for\ mothers|fronton\ voucher\ benefits\ for\ mothers|fronton\ voucher\ benefit\ for\ kids|fronton\ voucher\ benefits\ for\ kids|fronton\ voucher\ benefit\ for\ children|fronton\ voucher\ benefits\ for\ children|fronton\ voucher\ benefit\ for\ seniors|fronton\ voucher\ benefits\ for\ seniors|fronton\ voucher\ benefit\ for\ retirees|fronton\ voucher\ benefits\ for\ retirees|fronton\ voucher\ benefit\ for\ veterans|fronton\ voucher\ benefits\ for\ veterans|fronton\ voucher\ benefit\ for\ spouses|fronton\ voucher\ benefits\ for\ spouses|fronton\ voucher\ benefit\ for\ partners|fronton\ voucher\ benefits\ for\ partners|fronton\ voucher\ benefit\ for\ families|fronton\ voucher\ benefits\ for\ families|fronton\ voucher\ benefit\ for\ dependents|fronton\ voucher\ benefits\ for\ dependents|fronton\ voucher\ benefit\ card|fronton\ voucher\ benefits\ card|fronton\ voucher\ benefit\ pass|fronton\ voucher\ benefits\ pass|fronton\ voucher\ benefit\ access|fronton\ voucher\ benefits\ access|fronton\ voucher\ benefit\ entry|fronton\ voucher\ benefits\ entry|fronton\ voucher\ benefit\ \$1000|fronton\ voucher\ benefits\ \$1000|fronton\ voucher\ benefit\ worth\ \$1000|fronton\ voucher\ benefits\ worth\ \$1000|fronton\ voucher\ benefit\ up\ to\ \$1000|fronton\ voucher\ benefits\ up\ to\ \$1000|fronton\ voucher\ benefit\ \$125|fronton\ voucher\ benefits\ \$125|fronton\ voucher\ benefit\ \$175|fronton\ voucher\ benefits\ \$175|fronton\ voucher\ benefit\ for\ grandparents|fronton\ voucher\ benefits\ for\ grandparents|fronton\ voucher\ benefit\ for\ toddlers|fronton\ voucher\ benefits\ for\ toddlers|fronton\ voucher\ benefit\ for\ infants|fronton\ voucher\ benefits\ for\ infants|fronton\ voucher\ benefit\ for\ babies|fronton\ voucher\ benefits\ for\ babies|fronton\ voucher\ benefit\ for\ teens|fronton\ voucher\ benefits\ for\ teens|fronton\ voucher\ benefit\ for\ teenagers|fronton\ voucher\ benefits\ for\ teenagers|fronton\ voucher\ benefit\ for\ adults|fronton\ voucher\ benefits\ for\ adults|fronton\ voucher\ benefit\ for\ women|fronton\ voucher\ benefits\ for\ women|fronton\ voucher\ benefit\ for\ men|fronton\ voucher\ benefits\ for\ men|fronton\ voucher\ benefit\ for\ girls|fronton\ voucher\ benefits\ for\ girls|fronton\ voucher\ benefit\ for\ boys|fronton\ voucher\ benefits\ for\ boys|fronton\ voucher\ benefit\ ticket|fronton\ voucher\ benefits\ ticket|fronton\ voucher\ benefits\ voucher|fronton\ voucher\ benefit\ membership|fronton\ voucher\ benefits\ membership|fronton\ voucher\ benefit\ subscription|fronton\ voucher\ benefits\ subscription|fronton\ voucher\ benefit\ \$1500|fronton\ voucher\ benefits\ \$1500|fronton\ voucher\ benefit\ worth\ \$1500|fronton\ voucher\ benefits\ worth\ \$1500|fronton\ voucher\ benefit\ up\ to\ \$1500|fronton\ voucher\ benefits\ up\ to\ \$1500|fronton\ voucher\ benefit\ \$225|fronton\ voucher\ benefits\ \$225|fronton\ voucher\ benefit\ \$275|fronton\ voucher\ benefits\ \$275|fronton\ voucher\ benefit\ is\ included|fronton\ voucher\ benefits\ are\ included|fronton\ voucher\ benefit\ is\ provided|fronton\ voucher\ benefits\ are\ provided|fronton\ voucher\ benefit\ \-\ included|fronton\ voucher\ benefits\ \-\ included|fronton\ voucher\ benefit\ \-\ provided|fronton\ voucher\ benefits\ \-\ provided|a\ monthly\ fronton\ voucher\ benefit|a\ monthly\ fronton\ voucher\ benefits|the\ monthly\ fronton\ voucher\ benefit|fronton\ voucher\ benefit\ per\ month|fronton\ voucher\ benefits\ per\ month|fronton\ voucher\ benefit\ per\ year|fronton\ voucher\ benefits\ per\ year|fronton\ voucher\ benefit\ \(worth\ \$100\)|fronton\ voucher\ benefits\ \(worth\ \$100\)|fronton\ voucher\ benefit\ \&\ more|fronton\ voucher\ benefits\ \&\ more|fronton\ voucher\ benefit\ from\ day\ one|fronton\ voucher\ benefits\ from\ day\ one|fronton\ voucher\ benefit\ for\ every\ employee|fronton\ voucher\ benefits\ for\ every\ employee|fronton\ voucher\ benefit\ for\ each\ employee|fronton\ voucher\ benefits\ for\ each\ employee|fronton\ voucher\ benefit\ for\ every\ worker|fronton\ voucher\ benefits\ for\ every\ worker|fronton\ voucher\ benefit\ for\ each\ worker|fronton\ voucher\ benefits\ for\ each\ worker|fronton\ voucher\ benefit\ for\ employee|fronton\ voucher\ benefits\ for\ employee|fronton\ voucher\ benefit\ for\ worker|fronton\ voucher\ benefits\ for\ worker|fronton\ voucher\ benefit\ for\ all\ the\ staff|fronton\ voucher\ benefits\ for\ all\ the\ staff|fronton\ voucher\ benefit\ for\ all\ the\ employees|fronton\ voucher\ benefits\ for\ all\ the\ employees|fronton\ voucher\ benefit\ perks|fronton\ voucher\ benefits\ perks|fronton\ voucher\ benefit\ weekly|fronton\ voucher\ benefits\ weekly|fronton\ voucher\ benefit\ \$700|fronton\ voucher\ benefits\ \$700|fronton\ voucher\ benefit\ \$500|fronton\ voucher\ benefits\ \$500|fronton\ voucher\ benefit\ worth\ \$950|fronton\ voucher\ benefits\ worth\ \$950|fronton\ voucher\ benefit\ worth\ \$700|fronton\ voucher\ benefits\ worth\ \$700|fronton\ voucher\ benefit\ up\ to\ \$700|fronton\ voucher\ benefits\ up\ to\ \$700|fronton\ voucher\ benefit\ for\ sons|fronton\ voucher\ benefits\ for\ sons|fronton\ voucher\ benefit\ for\ daughters|fronton\ voucher\ benefits\ for\ daughters|fronton\ voucher\ benefit\ for\ siblings|fronton\ voucher\ benefits\ for\ siblings|fronton\ voucher\ benefit\ for\ brothers|fronton\ voucher\ benefits\ for\ brothers|fronton\ voucher\ benefit\ for\ sisters|fronton\ voucher\ benefits\ for\ sisters|fronton\ voucher\ benefit\ for\ husbands|fronton\ voucher\ benefits\ for\ husbands|fronton\ voucher\ benefit\ for\ wives|fronton\ voucher\ benefits\ for\ wives|fronton\ voucher\ benefit\ for\ grandchildren|fronton\ voucher\ benefits\ for\ grandchildren|fronton\ voucher\ benefit\ for\ nieces|fronton\ voucher\ benefits\ for\ nieces|fronton\ voucher\ benefit\ for\ nephews|fronton\ voucher\ benefits\ for\ nephews|fronton\ voucher\ benefit\ for\ uncles|fronton\ voucher\ benefits\ for\ uncles|fronton\ voucher\ benefit\ for\ aunts|fronton\ voucher\ benefits\ for\ aunts|fronton\ voucher\ benefit\ for\ cousins|fronton\ voucher\ benefits\ for\ cousins|fronton\ voucher\ benefit\ wallet|fronton\ voucher\ benefits\ wallet|fronton\ voucher\ benefit\ gift|fronton\ voucher\ benefits\ gift|fronton\ voucher\ benefit\ coupon|fronton\ voucher\ benefits\ coupon|fronton\ voucher\ benefit\ deal|fronton\ voucher\ benefits\ deal|fronton\ voucher\ benefit\ credit\ card|fronton\ voucher\ benefits\ credit\ card|fronton\ voucher\ benefit\ gift\ card|fronton\ voucher\ benefits\ gift\ card|fronton\ voucher\ benefit\ \$2000|fronton\ voucher\ benefits\ \$2000|fronton\ voucher\ benefit\ worth\ \$2000|fronton\ voucher\ benefits\ worth\ \$2000|fronton\ voucher\ benefit\ up\ to\ \$2000|fronton\ voucher\ benefits\ up\ to\ \$2000|fronton\ voucher\ benefit\ \$325|fronton\ voucher\ benefits\ \$325|fronton\ voucher\ benefit\ \$375|fronton\ voucher\ benefits\ \$375|fronton\ voucher\ benefit…|fronton\ voucher\ benefits…|fronton\ voucher\ benefit\ …|fronton\ voucher\ benefits\ …|fronton\ voucher\ benefit\-|fronton\ voucher\ benefits\-|fronton\ voucher\ benefit\ \-|fronton\ voucher\ benefits\ \-|fronton\ voucher\ benefit–|fronton\ voucher\ benefits–|fronton\ voucher\ benefit—|fronton\ voucher\ benefits—|fronton\ voucher\ benefit\ wallet\ for\ employees|fronton\ voucher\ benefits\ wallet\ for\ employees|fronton\ voucher\ benefit\ wallet\ for\ staff|fronton\ voucher\ benefits\ wallet\ for\ staff|fronton\ voucher\ benefit\ for\ in\-laws|fronton\ voucher\ benefits\ for\ in\-laws|fronton\ voucher\ benefit\ for\ stepchildren|fronton\ voucher\ benefits\ for\ stepchildren|fronton\ voucher\ benefit\ for\ stepkids|fronton\ voucher\ benefits\ for\ stepkids|fronton\ voucher\ benefit\ for\ foster\ children|fronton\ voucher\ benefits\ for\ foster\ children|fronton\ voucher\ benefit\ for\ adopted\ children|fronton\ voucher\ benefits\ for\ adopted\ children|fronton\ voucher\ benefit\ for\ godchildren|fronton\ voucher\ benefits\ for\ godchildren|fronton\ voucher\ benefit\ for\ grandsons|fronton\ voucher\ benefits\ for\ grandsons|fronton\ voucher\ benefit\ for\ granddaughters|fronton\ voucher\ benefits\ for\ granddaughters|fronton\ voucher\ benefit\ for\ great\-grandchildren|fronton\ voucher\ benefits\ for\ great\-grandchildren|fronton\ voucher\ benefit\ for\ parents\-in\-law|fronton\ voucher\ benefits\ for\ parents\-in\-law|fronton\ voucher\ benefit\ for\ mothers\-in\-law|fronton\ voucher\ benefits\ for\ mothers\-in\-law|fronton\ voucher\ benefit\ for\ fathers\-in\-law|fronton\ voucher\ benefits\ for\ fathers\-in\-law|fronton\ voucher\ benefit\ for\ sisters\-in\-law|fronton\ voucher\ benefits\ for\ sisters\-in\-law|fronton\ voucher\ benefit\ for\ brothers\-in\-law|fronton\ voucher\ benefits\ for\ brothers\-in\-law|fronton\ voucher\ benefit\ check|fronton\ voucher\ benefits\ check|fronton\ voucher\ benefit\ payout|fronton\ voucher\ benefits\ payout|fronton\ voucher\ benefit\ app|fronton\ voucher\ benefits\ app|fronton\ voucher\ benefit\ portal|fronton\ voucher\ benefits\ portal|fronton\ voucher\ benefit\ account|fronton\ voucher\ benefits\ account|fronton\ voucher\ benefit\ balance|fronton\ voucher\ benefits\ balance|fronton\ voucher\ benefit\ \$2500|fronton\ voucher\ benefits\ \$2500|fronton\ voucher\ benefit\ worth\ \$2500|fronton\ voucher\ benefits\ worth\ \$2500|fronton\ voucher\ benefit\ up\ to\ \$2500|fronton\ voucher\ benefits\ up\ to\ \$2500|fronton\ voucher\ benefit\ \$100|fronton\ voucher\ benefits\ \$100|fronton\ voucher\ benefit\ \$425|fronton\ voucher\ benefits\ \$425|fronton\ voucher\ benefit\ \$475|fronton\ voucher\ benefits\ \$475|fronton\ voucher\ benefit\ each\ month|fronton\ voucher\ benefits\ each\ month|fronton\ voucher\ benefit\ every\ month|fronton\ voucher\ benefits\ every\ month|fronton\ voucher\ benefit\ each\ year|fronton\ voucher\ benefits\ each\ year|fronton\ voucher\ benefit\ every\ year|fronton\ voucher\ benefits\ every\ year|fronton\ voucher\ benefit\ each\ week|fronton\ voucher\ benefits\ each\ week|fronton\ voucher\ benefit\ every\ week|fronton\ voucher\ benefits\ every\ week|fronton\ voucher\ benefit\ each\ day|fronton\ voucher\ benefits\ each\ day|fronton\ voucher\ benefit\ every\ day|fronton\ voucher\ benefits\ every\ day|fronton\ voucher\ benefit\ per\ week|fronton\ voucher\ benefits\ per\ week|fronton\ voucher\ benefit\ per\ day|fronton\ voucher\ benefits\ per\ day|fronton\ voucher\ benefit;|fronton\ voucher\ benefits;|fronton\ voucher\ benefit,|fronton\ voucher\ benefits,|fronton\ voucher\ benefit\ check\ for\ employees|fronton\ voucher\ benefits\ check\ for\ employees|fronton\ voucher\ benefit\ account\ for\ staff|fronton\ voucher\ benefits\ account\ for\ staff|free\ fronton\ voucher\ benefits\ for\ all\ staff|free\ fronton\ voucher\ benefit\ for\ all\ employees|free\ fronton\ voucher\ benefits\ for\ all\ employees|free\ fronton\ voucher\ benefits\ for\ team|free\ fronton\ voucher\ benefit\ for\ volunteers|free\ fronton\ voucher\ benefits\ for\ volunteers|free\ fronton\ voucher\ benefit\ for\ workers|free\ fronton\ voucher\ benefits\ for\ workers|free\ fronton\ voucher\ benefit\ for\ everyone|free\ fronton\ voucher\ benefits\ for\ everyone|free\ fronton\ voucher\ benefit\ for\ team\ members|free\ fronton\ voucher\ benefits\ for\ team\ members|free\ fronton\ voucher\ benefit\ for\ colleagues|free\ fronton\ voucher\ benefits\ for\ colleagues|includes\ fronton\ voucher\ benefit\ for\ staff|includes\ fronton\ voucher\ benefits\ for\ staff|includes\ fronton\ voucher\ benefit\ for\ employees|includes\ fronton\ voucher\ benefits\ for\ employees|includes\ fronton\ voucher\ benefit\ for\ all\ staff|includes\ fronton\ voucher\ benefits\ for\ all\ staff|includes\ fronton\ voucher\ benefit\ for\ all\ employees|includes\ fronton\ voucher\ benefits\ for\ all\ employees|includes\ fronton\ voucher\ benefit\ for\ team|includes\ fronton\ voucher\ benefits\ for\ team|includes\ fronton\ voucher\ benefit\ for\ volunteers|includes\ fronton\ voucher\ benefits\ for\ volunteers|includes\ fronton\ voucher\ benefit\ for\ workers|includes\ fronton\ voucher\ benefits\ for\ workers|includes\ fronton\ voucher\ benefit\ for\ everyone|includes\ fronton\ voucher\ benefits\ for\ everyone|includes\ fronton\ voucher\ benefit\ for\ team\ members|includes\ fronton\ voucher\ benefits\ for\ team\ members|includes\ fronton\ voucher\ benefit\ for\ colleagues|includes\ fronton\ voucher\ benefits\ for\ colleagues|with\ fronton\ voucher\ benefit\ for\ staff|with\ fronton\ voucher\ benefits\ for\ staff|with\ fronton\ voucher\ benefit\ for\ employees|with\ fronton\ voucher\ benefits\ for\ employees|with\ fronton\ voucher\ benefit\ for\ all\ staff|with\ fronton\ voucher\ benefits\ for\ all\ staff|with\ fronton\ voucher\ benefit\ for\ all\ employees|with\ fronton\ voucher\ benefits\ for\ all\ employees|with\ fronton\ voucher\ benefit\ for\ team|with\ fronton\ voucher\ benefits\ for\ team|with\ fronton\ voucher\ benefit\ for\ volunteers|with\ fronton\ voucher\ benefits\ for\ volunteers|with\ fronton\ voucher\ benefit\ for\ workers|with\ fronton\ voucher\ benefits\ for\ workers|with\ fronton\ voucher\ benefit\ for\ everyone|with\ fronton\ voucher\ benefits\ for\ everyone|with\ fronton\ voucher\ benefit\ for\ team\ members|with\ fronton\ voucher\ benefits\ for\ team\ members|with\ fronton\ voucher\ benefit\ for\ colleagues|with\ fronton\ voucher\ benefits\ for\ colleagues|our\ fronton\ voucher\ benefits\ for\ employees|our\ fronton\ voucher\ benefit\ for\ all\ staff|our\ fronton\ voucher\ benefits\ for\ all\ staff|our\ fronton\ voucher\ benefit\ for\ all\ employees|our\ fronton\ voucher\ benefits\ for\ all\ employees|our\ fronton\ voucher\ benefits\ for\ team|our\ fronton\ voucher\ benefit\ for\ volunteers|our\ fronton\ voucher\ benefits\ for\ volunteers|our\ fronton\ voucher\ benefit\ for\ workers|our\ fronton\ voucher\ benefits\ for\ workers|our\ fronton\ voucher\ benefit\ for\ everyone|our\ fronton\ voucher\ benefits\ for\ everyone|our\ fronton\ voucher\ benefit\ for\ team\ members|our\ fronton\ voucher\ benefits\ for\ team\ members|our\ fronton\ voucher\ benefit\ for\ colleagues|our\ fronton\ voucher\ benefits\ for\ colleagues|your\ fronton\ voucher\ benefits\ for\ staff|your\ fronton\ voucher\ benefit\ for\ employees|your\ fronton\ voucher\ benefits\ for\ employees|your\ fronton\ voucher\ benefit\ for\ all\ staff|your\ fronton\ voucher\ benefits\ for\ all\ staff|your\ fronton\ voucher\ benefit\ for\ all\ employees|your\ fronton\ voucher\ benefits\ for\ all\ employees|your\ fronton\ voucher\ benefit\ for\ team|your\ fronton\ voucher\ benefits\ for\ team|your\ fronton\ voucher\ benefit\ for\ volunteers|your\ fronton\ voucher\ benefits\ for\ volunteers|your\ fronton\ voucher\ benefit\ for\ workers|your\ fronton\ voucher\ benefits\ for\ workers|your\ fronton\ voucher\ benefit\ for\ everyone|your\ fronton\ voucher\ benefits\ for\ everyone|your\ fronton\ voucher\ benefit\ for\ team\ members|your\ fronton\ voucher\ benefits\ for\ team\ members|your\ fronton\ voucher\ benefit\ for\ colleagues|your\ fronton\ voucher\ benefits\ for\ colleagues|fronton\ voucher\ benefit\ for\ widows|fronton\ voucher\ benefits\ for\ widows|fronton\ voucher\ benefit\ for\ widowers|fronton\ voucher\ benefits\ for\ widowers|fronton\ voucher\ benefit\ for\ orphans|fronton\ voucher\ benefits\ for\ orphans|fronton\ voucher\ benefit\ for\ foster\ parents|fronton\ voucher\ benefits\ for\ foster\ parents|fronton\ voucher\ benefit\ for\ single\ parents|fronton\ voucher\ benefits\ for\ single\ parents|fronton\ voucher\ benefit\ for\ new\ parents|fronton\ voucher\ benefits\ for\ new\ parents|fronton\ voucher\ benefit\ for\ expecting\ mothers|fronton\ voucher\ benefits\ for\ expecting\ mothers|fronton\ voucher\ benefit\ for\ pregnant\ women|fronton\ voucher\ benefits\ for\ pregnant\ women|fronton\ voucher\ benefit\ helpline|fronton\ voucher\ benefits\ helpline|fronton\ voucher\ benefit\ hotline|fronton\ voucher\ benefits\ hotline|fronton\ voucher\ benefit\ center|fronton\ voucher\ benefits\ center|fronton\ voucher\ benefit\ centre|fronton\ voucher\ benefits\ centre|fronton\ voucher\ benefit\ office|fronton\ voucher\ benefits\ office|fronton\ voucher\ benefit\ desk|fronton\ voucher\ benefits\ desk|fronton\ voucher\ benefit\ line|fronton\ voucher\ benefits\ line|fronton\ voucher\ benefit\ \$3000|fronton\ voucher\ benefits\ \$3000|fronton\ voucher\ benefit\ worth\ \$3000|fronton\ voucher\ benefits\ worth\ \$3000|fronton\ voucher\ benefit\ up\ to\ \$3000|fronton\ voucher\ benefits\ up\ to\ \$3000|fronton\ voucher\ benefit\ \$525|fronton\ voucher\ benefits\ \$525|fronton\ voucher\ benefit\ \$575|fronton\ voucher\ benefits\ \$575|fronton\ voucher\ benefit\ twice\ a\ month|fronton\ voucher\ benefits\ twice\ a\ month|fronton\ voucher\ benefit\ twice\ a\ year|fronton\ voucher\ benefits\ twice\ a\ year|fronton\ voucher\ benefit\ once\ a\ month|fronton\ voucher\ benefits\ once\ a\ month|fronton\ voucher\ benefit\ once\ a\ year|fronton\ voucher\ benefits\ once\ a\ year|fronton\ voucher\ benefit\.\.|fronton\ voucher\ benefits\.\.|free\ fronton\-voucher\ benefit|free\ fronton\-voucher\ benefits|includes\ fronton\-voucher\ benefit|includes\ fronton\-voucher\ benefits|with\ fronton\-voucher\ benefit|with\ fronton\-voucher\ benefits|our\ fronton\-voucher\ benefit|our\ fronton\-voucher\ benefits|your\ fronton\-voucher\ benefit|your\ fronton\-voucher\ benefits|a\ fronton\-voucher\ benefits|the\ fronton\-voucher\ benefit|monthly\ fronton\-voucher\ benefit|monthly\ fronton\-voucher\ benefits|annual\ fronton\-voucher\ benefit|annual\ fronton\-voucher\ benefits|generous\ fronton\-voucher\ benefit|generous\ fronton\-voucher\ benefits|paid\ fronton\-voucher\ benefit|paid\ fronton\-voucher\ benefits|fronton\-voucher\ benefits\ for\ employees|fronton\-voucher\ benefits\ for\ all\ staff|fronton\-voucher\ benefits\ for\ all\ employees|fronton\-voucher\ benefits\ for\ team|fronton\-voucher\ benefit\ for\ volunteers|fronton\-voucher\ benefits\ for\ volunteers|fronton\-voucher\ benefit\ for\ workers|fronton\-voucher\ benefits\ for\ workers|fronton\-voucher\ benefit\ for\ everyone|fronton\-voucher\ benefits\ for\ everyone|fronton\-voucher\ benefit\ for\ team\ members|fronton\-voucher\ benefits\ for\ team\ members|fronton\-voucher\ benefit\ for\ colleagues|fronton\-voucher\ benefits\ for\ colleagues|fronton\-voucher\ benefit\ for\ contractors|fronton\-voucher\ benefits\ for\ contractors|fronton\-voucher\ benefit\ for\ interns|fronton\-voucher\ benefits\ for\ interns|fronton\-voucher\ benefit\ package|fronton\-voucher\ benefits\ package|fronton\-voucher\ benefit\ scheme|fronton\-voucher\ benefits\ scheme|fronton\-voucher\ benefit\ policy|fronton\-voucher\ benefits\ policy|fronton\-voucher\ benefit\ perk|fronton\-voucher\ benefits\ perk|fronton\-voucher\ benefit\ options|fronton\-voucher\ benefits\ options|fronton\ voucher\ benefit\ \$3500|fronton\ voucher\ benefits\ \$3500|fronton\ voucher\ benefit\ worth\ \$3500|fronton\ voucher\ benefits\ worth\ \$3500|fronton\ voucher\ benefit\ up\ to\ \$3500|fronton\ voucher\ benefits\ up\ to\ \$3500|fronton\ voucher\ benefit\ \$625|fronton\ voucher\ benefits\ \$625|fronton\ voucher\ benefit\ \$675|fronton\ voucher\ benefits\ \$675|fronton\ voucher\ benefit\ for\ stepparents|fronton\ voucher\ benefits\ for\ stepparents|fronton\ voucher\ benefit\ for\ stepmothers|fronton\ voucher\ benefits\ for\ stepmothers|fronton\ voucher\ benefit\ for\ stepfathers|fronton\ voucher\ benefits\ for\ stepfathers|fronton\ voucher\ benefit\ for\ godparents|fronton\ voucher\ benefits\ for\ godparents|fronton\ voucher\ benefit\ for\ godmothers|fronton\ voucher\ benefits\ for\ godmothers|fronton\ voucher\ benefit\ for\ godfathers|fronton\ voucher\ benefits\ for\ godfathers|fronton\ voucher\ benefit\ for\ boyfriends|fronton\ voucher\ benefits\ for\ boyfriends|fronton\ voucher\ benefit\ for\ girlfriends|fronton\ voucher\ benefits\ for\ girlfriends|fronton\ voucher\ benefit\ marketplace|fronton\ voucher\ benefits\ marketplace|fronton\ voucher\ benefit\ store|fronton\ voucher\ benefits\ store|fronton\ voucher\ benefit\ shop|fronton\ voucher\ benefits\ shop|fronton\ voucher\ benefit\ catalog|fronton\ voucher\ benefits\ catalog|fronton\ voucher\ benefit\ catalogue|fronton\ voucher\ benefits\ catalogue|fronton\ voucher\ benefit\ directory|fronton\ voucher\ benefits\ directory|fronton\ voucher\ benefit\ guide|fronton\ voucher\ benefits\ guide|fronton\ voucher\ benefit\ handbook|fronton\ voucher\ benefits\ handbook|fronton\ voucher\ benefit\ every\ other\ month|fronton\ voucher\ benefits\ every\ other\ month|fronton\ voucher\ benefit\ every\ other\ year|fronton\ voucher\ benefits\ every\ other\ year|fronton\ voucher\ benefit\ every\ other\ week|fronton\ voucher\ benefits\ every\ other\ week|fronton\ voucher\ benefit\ twice\ weekly|fronton\ voucher\ benefits\ twice\ weekly|fronton\ voucher\ benefit\ twice\ monthly|fronton\ voucher\ benefits\ twice\ monthly|fronton\ voucher\ benefit\ twice\ yearly|fronton\ voucher\ benefits\ twice\ yearly|fronton\ voucher\ benefit\ once\ weekly|fronton\ voucher\ benefits\ once\ weekly|fronton\ voucher\ benefits\.\.\.|"fronton\ voucher\ benefit"|"fronton\ voucher\ benefits"|'fronton\ voucher\ benefit'|'fronton\ voucher\ benefits'|“fronton\ voucher\ benefit”|“fronton\ voucher\ benefits”|‘fronton\ voucher\ benefit’|‘fronton\ voucher\ benefits’|\[fronton\ voucher\ benefit\]|\[fronton\ voucher\ benefits\]|\{fronton\ voucher\ benefit\}|\{fronton\ voucher\ benefits\}|«fronton\ voucher\ benefit»|«fronton\ voucher\ benefits»|\(fronton\ voucher\ benefit|\(fronton\ voucher\ benefits|\[fronton\ voucher\ benefit|\[fronton\ voucher\ benefits|fronton​\ voucher\ benefit|fronton​\ voucher\ benefits|fronton\ voucher\ bene​fit|fronton\ voucher\ bene​fits|fronton‌\ voucher\ benefit|fronton‌\ voucher\ benefits|fronton\ voucher\ bene‌fit|fronton\ voucher\ bene‌fits|fronton‍\ voucher\ benefit|fronton‍\ voucher\ benefits|fronton\ voucher\ bene‍fit|fronton\ voucher\ bene‍fits|fronton­\ voucher\ benefit|fronton­\ voucher\ benefits|fronton\ voucher\ bene­fit|fronton\ voucher\ bene­fits|fronton⁠\ voucher\ benefit|fronton⁠\ voucher\ benefits|fronton\ voucher\ bene⁠fit|fronton\ voucher\ bene⁠fits|fronton﻿\ voucher\ benefit|fronton﻿\ voucher\ benefits|fronton\ voucher\ bene﻿fit|fronton\ voucher\ bene﻿fits|fronton\ voucher\ benefit\ \&\ perks|fronton\ voucher\ benefits\ \&\ perks|fronton\ voucher\ benefit\ \+\ perks|fronton\ voucher\ benefits\ \+\ perks|fronton\ voucher\ benefit\ \&\ benefits|fronton\ voucher\ benefits\ \&\ benefits|fronton\ voucher\ benefit\ \+\ benefits|fronton\ voucher\ benefits\ \+\ benefits|fronton\ voucher\ benefit\ \&\ extras|fronton\ voucher\ benefits\ \&\ extras|fronton\ voucher\ benefit\ \+\ extras|fronton\ voucher\ benefits\ \+\ extras|plus\ fronton\ voucher\ benefit|plus\ fronton\ voucher\ benefits|plus\ fronton\ voucher\ benefit\ program|plus\ fronton\ voucher\ benefits\ program|also\ fronton\ voucher\ benefit|also\ fronton\ voucher\ benefits|also\ fronton\ voucher\ benefit\ program|also\ fronton\ voucher\ benefits\ program|our\ fronton\ voucher\ benefit\ scheme|our\ fronton\ voucher\ benefits\ scheme|our\ fronton\ voucher\ benefit\ perk|our\ fronton\ voucher\ benefits\ perk|your\ fronton\ voucher\ benefits\ program|your\ fronton\ voucher\ benefits\ plan|your\ fronton\ voucher\ benefit\ package|your\ fronton\ voucher\ benefits\ package|your\ fronton\ voucher\ benefit\ scheme|your\ fronton\ voucher\ benefits\ scheme|your\ fronton\ voucher\ benefit\ perk|your\ fronton\ voucher\ benefits\ perk|the\ fronton\ voucher\ benefits\ program|the\ fronton\ voucher\ benefits\ scheme|the\ fronton\ voucher\ benefits\ perk|a\ fronton\ voucher\ benefits\ scheme|a\ fronton\ voucher\ benefits\ perk|free\ fronton\ voucher\ benefit\ package|free\ fronton\ voucher\ benefits\ package|free\ fronton\ voucher\ benefit\ scheme|free\ fronton\ voucher\ benefits\ scheme|free\ fronton\ voucher\ benefit\ perk|free\ fronton\ voucher\ benefits\ perk|staff\ fronton\ voucher\ benefits\ program|staff\ fronton\ voucher\ benefit\ plan|staff\ fronton\ voucher\ benefits\ plan|staff\ fronton\ voucher\ benefit\ package|staff\ fronton\ voucher\ benefits\ package|staff\ fronton\ voucher\ benefit\ scheme|staff\ fronton\ voucher\ benefits\ scheme|staff\ fronton\ voucher\ benefit\ perk|staff\ fronton\ voucher\ benefits\ perk|employee\ fronton\ voucher\ benefits\ plan|employee\ fronton\ voucher\ benefit\ package|employee\ fronton\ voucher\ benefits\ package|employee\ fronton\ voucher\ benefit\ scheme|employee\ fronton\ voucher\ benefits\ scheme|employee\ fronton\ voucher\ benefit\ perk|employee\ fronton\ voucher\ benefits\ perk|monthly\ fronton\ voucher\ benefit\ scheme|monthly\ fronton\ voucher\ benefits\ scheme|monthly\ fronton\ voucher\ benefit\ perk|monthly\ fronton\ voucher\ benefits\ perk|annual\ fronton\ voucher\ benefits\ program|annual\ fronton\ voucher\ benefits\ plan|annual\ fronton\ voucher\ benefits\ package|annual\ fronton\ voucher\ benefit\ scheme|annual\ fronton\ voucher\ benefits\ scheme|annual\ fronton\ voucher\ benefit\ perk|annual\ fronton\ voucher\ benefits\ perk|generous\ fronton\ voucher\ benefits\ plan|generous\ fronton\ voucher\ benefits\ package|generous\ fronton\ voucher\ benefit\ scheme|generous\ fronton\ voucher\ benefits\ scheme|generous\ fronton\ voucher\ benefit\ perk|generous\ fronton\ voucher\ benefits\ perk|paid\ fronton\ voucher\ benefit\ program|paid\ fronton\ voucher\ benefits\ program|paid\ fronton\ voucher\ benefit\ plan|paid\ fronton\ voucher\ benefits\ plan|paid\ fronton\ voucher\ benefit\ package|paid\ fronton\ voucher\ benefits\ package|paid\ fronton\ voucher\ benefit\ scheme|paid\ fronton\ voucher\ benefits\ scheme|paid\ fronton\ voucher\ benefit\ perk|paid\ fronton\ voucher\ benefits\ perk|includes\ fronton\ voucher\ benefits\ program|includes\ fronton\ voucher\ benefit\ plan|includes\ fronton\ voucher\ benefits\ plan|includes\ fronton\ voucher\ benefit\ package|includes\ fronton\ voucher\ benefits\ package|includes\ fronton\ voucher\ benefit\ scheme|includes\ fronton\ voucher\ benefits\ scheme|includes\ fronton\ voucher\ benefit\ perk|includes\ fronton\ voucher\ benefits\ perk|with\ fronton\ voucher\ benefit\ program|with\ fronton\ voucher\ benefits\ program|with\ fronton\ voucher\ benefit\ plan|with\ fronton\ voucher\ benefits\ plan|with\ fronton\ voucher\ benefit\ package|with\ fronton\ voucher\ benefits\ package|with\ fronton\ voucher\ benefit\ scheme|with\ fronton\ voucher\ benefits\ scheme|with\ fronton\ voucher\ benefit\ perk|with\ fronton\ voucher\ benefits\ perk|fronton\ voucher\ benefit\ for\ fiances|fronton\ voucher\ benefits\ for\ fiances|fronton\ voucher\ benefit\ for\ fiancees|fronton\ voucher\ benefits\ for\ fiancees|fronton\ voucher\ benefit\ for\ roommates|fronton\ voucher\ benefits\ for\ roommates|fronton\ voucher\ benefit\ for\ housemates|fronton\ voucher\ benefits\ for\ housemates|fronton\ voucher\ benefit\ for\ neighbors|fronton\ voucher\ benefits\ for\ neighbors|fronton\ voucher\ benefit\ for\ neighbours|fronton\ voucher\ benefits\ for\ neighbours|fronton\ voucher\ benefit\ for\ guests|fronton\ voucher\ benefits\ for\ guests|fronton\ voucher\ benefit\ for\ visitors|fronton\ voucher\ benefits\ for\ visitors|fronton\ voucher\ benefit\ lounge|fronton\ voucher\ benefits\ lounge|fronton\ voucher\ benefit\ room|fronton\ voucher\ benefits\ room|fronton\ voucher\ benefit\ space|fronton\ voucher\ benefits\ space|fronton\ voucher\ benefit\ area|fronton\ voucher\ benefits\ area|fronton\ voucher\ benefit\ zone|fronton\ voucher\ benefits\ zone|fronton\ voucher\ benefit\ corner|fronton\ voucher\ benefits\ corner|fronton\ voucher\ benefit\ hub|fronton\ voucher\ benefits\ hub|fronton\ voucher\ benefit\ club|fronton\ voucher\ benefits\ club|fronton\ voucher\ benefit\ \$4000|fronton\ voucher\ benefits\ \$4000|fronton\ voucher\ benefit\ worth\ \$4000|fronton\ voucher\ benefits\ worth\ \$4000|fronton\ voucher\ benefit\ up\ to\ \$4000|fronton\ voucher\ benefits\ up\ to\ \$4000|fronton\ voucher\ benefit\ \$725|fronton\ voucher\ benefits\ \$725|fronton\ voucher\ benefit\ \$775|fronton\ voucher\ benefits\ \$775|fronton\ voucher\ benefit\ every\ fortnight|fronton\ voucher\ benefits\ every\ fortnight|fronton\ voucher\ benefit\ fortnightly|fronton\ voucher\ benefits\ fortnightly|fronton\ voucher\ benefit\ biweekly|fronton\ voucher\ benefits\ biweekly|fronton\ voucher\ benefit\ every\ two\ weeks|fronton\ voucher\ benefits\ every\ two\ weeks|fronton\ voucher\ benefit\ every\ two\ months|fronton\ voucher\ benefits\ every\ two\ months|fronton\ voucher\ benefit\~|fronton\ voucher\ benefits\~|fronton\ voucher\ benefit\*|fronton\ voucher\ benefits\*|fronton\ voucher\ benefit\ for\ landlords|fronton\ voucher\ benefits\ for\ landlords|fronton\ voucher\ benefit\ for\ landladies|fronton\ voucher\ benefits\ for\ landladies|fronton\ voucher\ benefit\ for\ tenants|fronton\ voucher\ benefits\ for\ tenants|fronton\ voucher\ benefit\ for\ renters|fronton\ voucher\ benefits\ for\ renters|fronton\ voucher\ benefit\ for\ homeowners|fronton\ voucher\ benefits\ for\ homeowners|fronton\ voucher\ benefit\ for\ residents|fronton\ voucher\ benefits\ for\ residents|fronton\ voucher\ benefit\ for\ occupants|fronton\ voucher\ benefits\ for\ occupants|fronton\ voucher\ benefit\ for\ dwellers|fronton\ voucher\ benefits\ for\ dwellers|fronton\ voucher\ benefit\ for\ lodgers|fronton\ voucher\ benefits\ for\ lodgers|fronton\ voucher\ benefit\ for\ boarders|fronton\ voucher\ benefits\ for\ boarders|fronton\ voucher\ benefit\ arena|fronton\ voucher\ benefits\ arena|fronton\ voucher\ benefit\ stadium|fronton\ voucher\ benefits\ stadium|fronton\ voucher\ benefit\ venue|fronton\ voucher\ benefits\ venue|fronton\ voucher\ benefit\ campus|fronton\ voucher\ benefits\ campus|fronton\ voucher\ benefit\ facility|fronton\ voucher\ benefits\ facility|fronton\ voucher\ benefit\ complex|fronton\ voucher\ benefits\ complex|fronton\ voucher\ benefit\ pavilion|fronton\ voucher\ benefits\ pavilion|fronton\ voucher\ benefit\ terrace|fronton\ voucher\ benefits\ terrace|fronton\ voucher\ benefit\ balcony|fronton\ voucher\ benefits\ balcony|fronton\ voucher\ benefit\ deck|fronton\ voucher\ benefits\ deck|fronton\ voucher\ benefit\ patio|fronton\ voucher\ benefits\ patio|fronton\ voucher\ benefit\ \$4500|fronton\ voucher\ benefits\ \$4500|fronton\ voucher\ benefit\ worth\ \$4500|fronton\ voucher\ benefits\ worth\ \$4500|fronton\ voucher\ benefit\ up\ to\ \$4500|fronton\ voucher\ benefits\ up\ to\ \$4500|fronton\ voucher\ benefit\ \$825|fronton\ voucher\ benefits\ \$825|fronton\ voucher\ benefit\ \$875|fronton\ voucher\ benefits\ \$875|fronton\ voucher\ benefit\ each\ quarter|fronton\ voucher\ benefits\ each\ quarter|fronton\ voucher\ benefit\ per\ quarter|fronton\ voucher\ benefits\ per\ quarter|fronton\ voucher\ benefit\ every\ semester|fronton\ voucher\ benefits\ every\ semester|fronton\ voucher\ benefit\ each\ semester|fronton\ voucher\ benefits\ each\ semester|fronton\ voucher\ benefit\ per\ semester|fronton\ voucher\ benefits\ per\ semester|fronton\ voucher\ benefit\ every\ trimester|fronton\ voucher\ benefits\ every\ trimester|fronton\ voucher\ benefit\^|fronton\ voucher\ benefits\^|fronton\ voucher\ benefit\#|fronton\ voucher\ benefits\#|fronton\ voucher\ benefit@|fronton\ voucher\ benefits@|•fronton\ voucher\ benefit|•fronton\ voucher\ benefits|\*\ fronton\ voucher\ benefit|\*\ fronton\ voucher\ benefits|>\ fronton\ voucher\ benefit|>\ fronton\ voucher\ benefits|—\ fronton\ voucher\ benefit|—\ fronton\ voucher\ benefits|–\ fronton\ voucher\ benefit|–\ fronton\ voucher\ benefits|enjoy\ fronton\ voucher\ benefit|enjoy\ fronton\ voucher\ benefits|enjoy\ fronton\ voucher\ benefit\ program|enjoy\ fronton\ voucher\ benefits\ program|get\ fronton\ voucher\ benefit|get\ fronton\ voucher\ benefits|get\ fronton\ voucher\ benefit\ program|get\ fronton\ voucher\ benefits\ program|receive\ fronton\ voucher\ benefit|receive\ fronton\ voucher\ benefits|receive\ fronton\ voucher\ benefit\ program|receive\ fronton\ voucher\ benefits\ program|offering\ fronton\ voucher\ benefit|offering\ fronton\ voucher\ benefits|offering\ fronton\ voucher\ benefit\ program|offering\ fronton\ voucher\ benefits\ program|providing\ fronton\ voucher\ benefit|providing\ fronton\ voucher\ benefits|providing\ fronton\ voucher\ benefit\ program|providing\ fronton\ voucher\ benefits\ program|featuring\ fronton\ voucher\ benefit|featuring\ fronton\ voucher\ benefits|featuring\ fronton\ voucher\ benefit\ program|featuring\ fronton\ voucher\ benefits\ program|fronton\ voucher\ benefit\ \&\ rewards|fronton\ voucher\ benefits\ \&\ rewards|fronton\ voucher\ benefit\ \+\ rewards|fronton\ voucher\ benefits\ \+\ rewards|fronton\ voucher\ benefit\ \&\ savings|fronton\ voucher\ benefits\ \&\ savings|fronton\ voucher\ benefit\ \+\ savings|fronton\ voucher\ benefits\ \+\ savings|fronton\ voucher\ benefit\ \&\ discounts|fronton\ voucher\ benefits\ \&\ discounts|fronton\ voucher\ benefit\ \+\ discounts|fronton\ voucher\ benefits\ \+\ discounts|‹fronton\ voucher\ benefit›|‹fronton\ voucher\ benefits›|„fronton\ voucher\ benefit“|„fronton\ voucher\ benefits“|〈fronton\ voucher\ benefit〉|〈fronton\ voucher\ benefits〉|​fronton\ voucher\ benefit|​fronton\ voucher\ benefits|fronton\ voucher\ benefit​|fronton\ voucher\ benefits​|⁠fronton\ voucher\ benefit|⁠fronton\ voucher\ benefits|fronton\ voucher\ benefit⁠|fronton\ voucher\ benefits⁠|﻿fronton\ voucher\ benefit|﻿fronton\ voucher\ benefits|fronton\ voucher\ benefit﻿|fronton\ voucher\ benefits﻿|great\ fronton\ voucher\ benefit|great\ fronton\ voucher\ benefits|great\ fronton\ voucher\ benefit\ program|discounted\ fronton\ voucher\ benefit|discounted\ fronton\ voucher\ benefits|discounted\ fronton\ voucher\ benefit\ program|employer\-paid\ fronton\ voucher\ benefit|employer\-paid\ fronton\ voucher\ benefits|employer\-paid\ fronton\ voucher\ benefit\ program|company\-paid\ fronton\ voucher\ benefit|company\-paid\ fronton\ voucher\ benefits|company\-paid\ fronton\ voucher\ benefit\ program|exclusive\ fronton\ voucher\ benefit|exclusive\ fronton\ voucher\ benefits|exclusive\ fronton\ voucher\ benefit\ program|premium\ fronton\ voucher\ benefit|premium\ fronton\ voucher\ benefits|premium\ fronton\ voucher\ benefit\ program|fronton\ voucher\ benefit\ after\ probation|fronton\ voucher\ benefits\ after\ probation|fronton\ voucher\ benefit\ for\ part\-time\ employees|fronton\ voucher\ benefits\ for\ part\-time\ employees|fronton\ voucher\ benefit\ for\ full\-time\ employees|fronton\ voucher\ benefits\ for\ full\-time\ employees|fronton\ voucher\ benefit\?\?|fronton\ voucher\ benefits\?\?|fronton\ voucher\ benefits!\?|fronton\ voucher\ benefit\ for\ customers|fronton\ voucher\ benefits\ for\ customers|fronton\ voucher\ benefit\ for\ clients|fronton\ voucher\ benefits\ for\ clients|fronton\ voucher\ benefits\ for\ members|fronton\ voucher\ benefit\ for\ subscribers|fronton\ voucher\ benefits\ for\ subscribers|fronton\ voucher\ benefit\ for\ patrons|fronton\ voucher\ benefits\ for\ patrons|fronton\ voucher\ benefit\ for\ shoppers|fronton\ voucher\ benefits\ for\ shoppers|fronton\ voucher\ benefit\ for\ buyers|fronton\ voucher\ benefits\ for\ buyers|fronton\ voucher\ benefit\ for\ users|fronton\ voucher\ benefits\ for\ users|fronton\ voucher\ benefit\ studio|fronton\ voucher\ benefits\ studio|fronton\ voucher\ benefit\ gymnasium|fronton\ voucher\ benefits\ gymnasium|fronton\ voucher\ benefit\ courtyard|fronton\ voucher\ benefits\ courtyard|fronton\ voucher\ benefit\ garden|fronton\ voucher\ benefits\ garden|fronton\ voucher\ benefit\ rooftop|fronton\ voucher\ benefits\ rooftop|fronton\ voucher\ benefit\ clubhouse|fronton\ voucher\ benefits\ clubhouse|fronton\ voucher\ benefit\ lodge|fronton\ voucher\ benefits\ lodge|fronton\ voucher\ benefit\ resort|fronton\ voucher\ benefits\ resort|fronton\ voucher\ benefit\ \$5000|fronton\ voucher\ benefits\ \$5000|fronton\ voucher\ benefit\ worth\ \$5000|fronton\ voucher\ benefits\ worth\ \$5000|fronton\ voucher\ benefit\ up\ to\ \$5000|fronton\ voucher\ benefits\ up\ to\ \$5000|fronton\ voucher\ benefit\ \$925|fronton\ voucher\ benefits\ \$925|fronton\ voucher\ benefit\ \$975|fronton\ voucher\ benefits\ \$975|fronton\ voucher\ benefit\ per\ annum|fronton\ voucher\ benefits\ per\ annum|fronton\ voucher\ benefit\ each\ trimester|fronton\ voucher\ benefits\ each\ trimester|fronton\ voucher\ benefit\ per\ trimester|fronton\ voucher\ benefits\ per\ trimester|fronton\ voucher\ benefit\ every\ academic\ year|fronton\ voucher\ benefits\ every\ academic\ year|fronton\ voucher\ benefit\ each\ academic\ year|fronton\ voucher\ benefits\ each\ academic\ year|claim\ fronton\ voucher\ benefit|claim\ fronton\ voucher\ benefits|redeem\ fronton\ voucher\ benefit|redeem\ fronton\ voucher\ benefits|unlock\ fronton\ voucher\ benefit|unlock\ fronton\ voucher\ benefits|access\ fronton\ voucher\ benefit|access\ fronton\ voucher\ benefits|explore\ fronton\ voucher\ benefit|explore\ fronton\ voucher\ benefits|discover\ fronton\ voucher\ benefit|discover\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ \&\ bonuses|fronton\ voucher\ benefits\ \&\ bonuses|fronton\ voucher\ benefit\ \+\ bonuses|fronton\ voucher\ benefits\ \+\ bonuses|fronton\ voucher\ benefit\ \&\ offers|fronton\ voucher\ benefits\ \&\ offers|fronton\ voucher\ benefit\ \+\ offers|fronton\ voucher\ benefits\ \+\ offers|fronton\ voucher\ benefit\ \&\ deals|fronton\ voucher\ benefits\ \&\ deals|fronton\ voucher\ benefit\ \+\ deals|fronton\ voucher\ benefits\ \+\ deals|《fronton\ voucher\ benefit》|《fronton\ voucher\ benefits》|「fronton\ voucher\ benefit」|「fronton\ voucher\ benefits」|【fronton\ voucher\ benefit】|【fronton\ voucher\ benefits】|fronton\ voucher\ benefit%|fronton\ voucher\ benefits%|amazing\ fronton\ voucher\ benefit|amazing\ fronton\ voucher\ benefits|amazing\ fronton\ voucher\ benefit\ program|wonderful\ fronton\ voucher\ benefit|wonderful\ fronton\ voucher\ benefits|wonderful\ fronton\ voucher\ benefit\ program|outstanding\ fronton\ voucher\ benefit|outstanding\ fronton\ voucher\ benefits|outstanding\ fronton\ voucher\ benefit\ program|exceptional\ fronton\ voucher\ benefit|exceptional\ fronton\ voucher\ benefits|exceptional\ fronton\ voucher\ benefit\ program|special\ fronton\ voucher\ benefit|special\ fronton\ voucher\ benefits|special\ fronton\ voucher\ benefit\ program|unique\ fronton\ voucher\ benefit|unique\ fronton\ voucher\ benefits|unique\ fronton\ voucher\ benefit\ program|\$200\ fronton\ voucher\ benefit|\$200\ fronton\ voucher\ benefits|\$500\ fronton\ voucher\ benefit|\$500\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ up\ to\ \$500|fronton\ voucher\ benefits\ up\ to\ \$500|fronton\ voucher\ benefit\ on\ fridays|fronton\ voucher\ benefits\ on\ fridays|fronton\ voucher\ benefit\ on\ weekends|fronton\ voucher\ benefits\ on\ weekends|fronton\ voucher\ benefit\ every\ friday|fronton\ voucher\ benefit\ each\ friday|fronton\ voucher\ benefit\ for\ athletes|fronton\ voucher\ benefits\ for\ athletes|fronton\ voucher\ benefit\ for\ players|fronton\ voucher\ benefits\ for\ players|fronton\ voucher\ benefit\ for\ coaches|fronton\ voucher\ benefits\ for\ coaches|fronton\ voucher\ benefit\ for\ referees|fronton\ voucher\ benefits\ for\ referees|fronton\ voucher\ benefit\ for\ spectators|fronton\ voucher\ benefits\ for\ spectators|fronton\ voucher\ benefit\ for\ fans|fronton\ voucher\ benefits\ for\ fans|fronton\ voucher\ benefit\ for\ supporters|fronton\ voucher\ benefits\ for\ supporters|fronton\ voucher\ benefit\ field|fronton\ voucher\ benefits\ field|fronton\ voucher\ benefit\ court|fronton\ voucher\ benefits\ court|fronton\ voucher\ benefit\ pitch|fronton\ voucher\ benefits\ pitch|fronton\ voucher\ benefit\ rink|fronton\ voucher\ benefits\ rink|fronton\ voucher\ benefit\ pool|fronton\ voucher\ benefits\ pool|fronton\ voucher\ benefit\ track|fronton\ voucher\ benefits\ track|fronton\ voucher\ benefit\ trail|fronton\ voucher\ benefits\ trail|fronton\ voucher\ benefit\ beach|fronton\ voucher\ benefits\ beach|fronton\ voucher\ benefit\ \$5500|fronton\ voucher\ benefits\ \$5500|fronton\ voucher\ benefit\ worth\ \$5500|fronton\ voucher\ benefits\ worth\ \$5500|fronton\ voucher\ benefit\ up\ to\ \$5500|fronton\ voucher\ benefits\ up\ to\ \$5500|fronton\ voucher\ benefit\ \$1025|fronton\ voucher\ benefits\ \$1025|fronton\ voucher\ benefit\ \$1075|fronton\ voucher\ benefits\ \$1075|fronton\ voucher\ benefit\ each\ season|fronton\ voucher\ benefits\ each\ season|fronton\ voucher\ benefit\ per\ season|fronton\ voucher\ benefits\ per\ season|fronton\ voucher\ benefit\ every\ term|fronton\ voucher\ benefits\ every\ term|fronton\ voucher\ benefit\ each\ term|fronton\ voucher\ benefits\ each\ term|fronton\ voucher\ benefit\ per\ term|fronton\ voucher\ benefits\ per\ term|join\ fronton\ voucher\ benefit|join\ fronton\ voucher\ benefits|try\ fronton\ voucher\ benefit|try\ fronton\ voucher\ benefits|book\ fronton\ voucher\ benefit|book\ fronton\ voucher\ benefits|reserve\ fronton\ voucher\ benefit|reserve\ fronton\ voucher\ benefits|schedule\ fronton\ voucher\ benefit|schedule\ fronton\ voucher\ benefits|attend\ fronton\ voucher\ benefit|attend\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ \&\ prizes|fronton\ voucher\ benefits\ \&\ prizes|fronton\ voucher\ benefit\ \+\ prizes|fronton\ voucher\ benefits\ \+\ prizes|fronton\ voucher\ benefit\ \&\ gifts|fronton\ voucher\ benefits\ \&\ gifts|fronton\ voucher\ benefit\ \+\ gifts|fronton\ voucher\ benefits\ \+\ gifts|fronton\ voucher\ benefit\ \&\ treats|fronton\ voucher\ benefits\ \&\ treats|fronton\ voucher\ benefit\ \+\ treats|fronton\ voucher\ benefits\ \+\ treats|〔fronton\ voucher\ benefit〕|〔fronton\ voucher\ benefits〕|『fronton\ voucher\ benefit』|『fronton\ voucher\ benefits』|fronton\ voucher\ benefit_|fronton\ voucher\ benefits_|fronton\ voucher\ benefit>|fronton\ voucher\ benefits>|our\ weekly\ fronton\ voucher\ benefit|our\ weekly\ fronton\ voucher\ benefits|our\ monthly\ fronton\ voucher\ benefit|our\ monthly\ fronton\ voucher\ benefits|fronton\ voucher\ benefits\ of\ \$75|weekly\ fronton\ voucher\ benefits\ package|fronton\ voucher\ benefit\ for\ casual\ staff|fronton\ voucher\ benefits\ for\ casual\ staff|fronton\ voucher\ benefit\ for\ agency\ staff|fronton\ voucher\ benefits\ for\ agency\ staff|fronton\ voucher\ benefit\ for\ associates|fronton\ voucher\ benefits\ for\ associates|fronton\ voucher\ benefit\ for\ consultants|fronton\ voucher\ benefits\ for\ consultants|fronton\ voucher\ benefit\ for\ bar\ staff|fronton\ voucher\ benefits\ for\ bar\ staff|fronton\ voucher\ benefit\ for\ leadership|fronton\ voucher\ benefits\ for\ leadership|fronton\ voucher\ benefit\ for\ supervisors|fronton\ voucher\ benefits\ for\ supervisors|fronton\ voucher\ benefit\ of\ 200\ dollars|fronton\ voucher\ benefits\ of\ 200\ dollars|fronton\ voucher\ benefit\ for\ employees\ only|fronton\ voucher\ benefits\ for\ employees\ only|fronton\ voucher\ benefit\ up\ to\ \$50|fronton\ voucher\ benefits\ up\ to\ \$50|fronton\ voucher\ benefit\ \$50|fronton\ voucher\ benefits\ \$50|fronton\ voucher\ benefit\ \-\ free|fronton\ voucher\ benefits\ \-\ free|fronton\ voucher\ benefit\ starting\ now|fronton\ voucher\ benefits\ starting\ now|unlimited\ fronton\ voucher\ benefit|unlimited\ fronton\ voucher\ benefits|unlimited\ fronton\ voucher\ benefit\ program|full\ fronton\ voucher\ benefit|full\ fronton\ voucher\ benefits|full\ fronton\ voucher\ benefit\ program|comprehensive\ fronton\ voucher\ benefit|comprehensive\ fronton\ voucher\ benefits|comprehensive\ fronton\ voucher\ benefit\ program|onsite\ fronton\ voucher\ benefit|onsite\ fronton\ voucher\ benefits|onsite\ fronton\ voucher\ benefit\ program|on\-site\ fronton\ voucher\ benefit|on\-site\ fronton\ voucher\ benefits|on\-site\ fronton\ voucher\ benefit\ program|fronton\ voucher\ benefit\ programme|fronton\ voucher\ benefits\ programme|fronton\ voucher\ benefit\ programmes|fronton\ voucher\ benefit\ \(annual\)|fronton\ voucher\ benefits\ \(annual\)|fronton\ voucher\ benefit\ covered|fronton\ voucher\ benefits\ covered|fronton\ voucher\ benefit\ upon\ joining|fronton\ voucher\ benefits\ upon\ joining|fronton\ voucher\ benefit\ on\ joining|fronton\ voucher\ benefit\ when\ you\ join|fronton\ voucher\ benefit\ program:|fronton\ voucher\ benefit\ program\?|fronton\ voucher\ benefits\ program:|\*\*fronton\ voucher\ benefit\ program\*\*|\*fronton\ voucher\ benefit\ program\*|fronton\ voucher\ benefit\ deals|fronton\ voucher\ benefit\ offers|fronton\ voucher\ benefits\ deals|fronton\ voucher\ benefits\ offers|fronton\ voucher\ benefit\ included\?|fronton\ voucher\ benefits\ included\?|fronton\ voucher\ benefit\ guaranteed|fronton\ voucher\ benefits\ guaranteed|fronton\ voucher\ benefit\ on\ us|fronton\ voucher\ benefits\ on\ us|fronton\ voucher\ benefit\ too|fronton\ voucher\ benefits\ too|fronton\ voucher\ benefit\ in\ pay|fronton\ voucher\ benefits\ in\ pay|fronton\ voucher\ benefit\ \(level\ 2\)|fronton\ voucher\ benefits\ \(level\ 2\)|fronton\ voucher\ benefit\ level\ 2|fronton\ voucher\ benefits\ level\ 2|fronton\ voucher\ benefit\ \(level\ 3\)|fronton\ voucher\ benefit\ level\ 3|fronton\ voucher\ benefit\ \(optional\)|fronton\ voucher\ benefits\ \(optional\)|fronton\ voucher\ benefit\ \(voluntary\)|fronton\ voucher\ benefits\ \(voluntary\)|fronton\ voucher\ benefit\ \(elective\)|fronton\ voucher\ benefits\ \(elective\)|fronton\ voucher\ benefit\ \(extra\)|fronton\ voucher\ benefits\ \(extra\)|fronton\ voucher\ benefit\ \(bonus\)|fronton\ voucher\ benefits\ \(bonus\)|fronton\ voucher\ benefit\ \(additional\)|fronton\ voucher\ benefits\ \(additional\)|fronton\ voucher\ benefit\ \(available\)|fronton\ voucher\ benefits\ \(available\)|fronton\ voucher\ benefit\ \(offered\)|fronton\ voucher\ benefits\ \(offered\)|fronton\ voucher\ benefit\ \(provided\)|fronton\ voucher\ benefits\ \(provided\)|fronton\ voucher\ benefit\ \(complimentary\)|fronton\ voucher\ benefits\ \(complimentary\)|fronton\ voucher\ benefit\ \(free\ of\ charge\)|fronton\ voucher\ benefits\ \(free\ of\ charge\)|fronton\ voucher\ benefit\ \(at\ no\ cost\)|fronton\ voucher\ benefits\ \(at\ no\ cost\)|fronton\ voucher\ benefit\ \(where\ applicable\)|fronton\ voucher\ benefits\ \(where\ applicable\)|fronton\ voucher\ benefit\ \(subject\ to\ availability\)|fronton\ voucher\ benefits\ \(subject\ to\ availability\)|fronton\ voucher\ benefit\ \(terms\ apply\)|fronton\ voucher\ benefits\ \(terms\ apply\)|fronton\ voucher\ benefit\ optional|fronton\ voucher\ benefits\ optional|optional\ fronton\ voucher\ benefit|optional\ fronton\ voucher\ benefits|fronton\ voucher\ optional\ benefit|fronton\ voucher\ optional\ benefits|fronton\ voucher\ benefit\ as\ an\ extra|fronton\ voucher\ benefits\ as\ an\ extra|fronton\ voucher\ benefit\ as\ a\ bonus|fronton\ voucher\ benefits\ as\ a\ bonus|fronton\ voucher\ benefit\ where\ applicable|fronton\ voucher\ benefits\ where\ applicable|fronton\ voucher\ benefit\ subject\ to\ availability|fronton\ voucher\ benefits\ subject\ to\ availability|fronton\ voucher\ benefit\ terms\ apply|fronton\ voucher\ benefits\ terms\ apply|fronton\ voucher\ benefit\ at\ no\ extra\ cost|fronton\ voucher\ benefits\ at\ no\ extra\ cost|fronton\ voucher\ benefit\ free\ of\ charge|fronton\ voucher\ benefits\ free\ of\ charge|fronton\ voucher\ benefit\ at\ no\ charge|fronton\ voucher\ benefits\ at\ no\ charge|fronton\ voucher\ benefit\ as\ part\ of\ compensation|fronton\ voucher\ benefits\ as\ part\ of\ compensation|fronton\ voucher\ benefit\ available\ now|fronton\ voucher\ benefits\ available\ now|fronton\ voucher\ benefit\ to\ employees|fronton\ voucher\ benefits\ to\ employees|fronton\ voucher\ benefit\ offering|fronton\ voucher\ benefits\ offering|fronton\ voucher\ benefit\ as\ well|fronton\ voucher\ benefits\ as\ well|fronton\ voucher\ benefit\ daily|fronton\ voucher\ benefits\ daily|fronton\ voucher\ benefit\ at\ work|fronton\ voucher\ benefits\ at\ work|fronton\ voucher\ benefit\ on\ site|fronton\ voucher\ benefits\ on\ site|fronton\ voucher\ benefit\ program\ at\ work|fronton\ voucher\ benefit\ program\ on\ site|fronton\ voucher\ benefit—included|fronton\ voucher\ benefits—included|fronton\ voucher\ benefit\ \&\ program|fronton\ voucher\ benefits\ \&\ program|fronton\ voucher\ benefit\ \(no\ cost\)|fronton\ voucher\ benefits\ \(no\ cost\)|fronton\ voucher\ benefit\ for\ the\ season|fronton\ voucher\ benefits\ for\ the\ season|fronton\ voucher\ benefit\ annual|fronton\ voucher\ benefits\ annual|eligible\ for\ fronton\ voucher\ benefit|eligible\ for\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ eligible|fronton\ voucher\ benefits\ eligible|free\ fronton\ voucher\ benefit\ \(optional\)|free\ fronton\ voucher\ benefits\ \(optional\)|fronton\ voucher\ benefit\ \(perk\)|fronton\ voucher\ benefits\ \(perk\)|fronton\ voucher\ benefit\ \(yearly\)|fronton\ voucher\ benefits\ \(yearly\)|fronton\ voucher\ benefit\ \(seasonal\)|fronton\ voucher\ benefits\ \(seasonal\)|fronton\ voucher\ benefit\ \(unlimited\)|fronton\ voucher\ benefits\ \(unlimited\)|fronton\ voucher\ benefit\ \(for\ all\)|fronton\ voucher\ benefits\ \(for\ all\)|fronton\ voucher\ benefit\ \(season\)|fronton\ voucher\ benefits\ \(season\)|fronton\ voucher\ benefit\ for\ cousin|fronton\ voucher\ benefits\ for\ cousin|fronton\ voucher\ benefit\ for\ son|fronton\ voucher\ benefits\ for\ son|fronton\ voucher\ benefit\ for\ daughter|fronton\ voucher\ benefits\ for\ daughter|fronton\ voucher\ benefit\ for\ brother|fronton\ voucher\ benefits\ for\ brother|fronton\ voucher\ benefit\ for\ sister|fronton\ voucher\ benefits\ for\ sister|fronton\ voucher\ benefit\ for\ husband|fronton\ voucher\ benefits\ for\ husband|fronton\ voucher\ benefit\ for\ wife|fronton\ voucher\ benefits\ for\ wife|fronton\ voucher\ benefit\ for\ niece|fronton\ voucher\ benefits\ for\ niece|fronton\ voucher\ benefit\ for\ nephew|fronton\ voucher\ benefits\ for\ nephew|fronton\ voucher\ benefit\ for\ uncle|fronton\ voucher\ benefits\ for\ uncle|fronton\ voucher\ benefit\ for\ aunt|fronton\ voucher\ benefits\ for\ aunt|fronton\ voucher\ benefit\ for\ grandchild|fronton\ voucher\ benefits\ for\ grandchild|fronton\ voucher\ benefit\ for\ sibling|fronton\ voucher\ benefits\ for\ sibling|fronton\ voucher\ benefit\ for\ parent|fronton\ voucher\ benefits\ for\ parent|fronton\ voucher\ benefit\ for\ mother|fronton\ voucher\ benefits\ for\ mother|fronton\ voucher\ benefit\ for\ father|fronton\ voucher\ benefits\ for\ father|fronton\ voucher\ benefit\ for\ child|fronton\ voucher\ benefits\ for\ child|fronton\ voucher\ benefit\ for\ spouse|fronton\ voucher\ benefits\ for\ spouse|fronton\ voucher\ benefit\ for\ partner|fronton\ voucher\ benefits\ for\ partner|fronton\ voucher\ benefit\ for\ dependent|fronton\ voucher\ benefits\ for\ dependent|fronton\ voucher\ benefit\ for\ retiree|fronton\ voucher\ benefits\ for\ retiree|fronton\ voucher\ benefit\ for\ veteran|fronton\ voucher\ benefits\ for\ veteran|fronton\ voucher\ benefit\ for\ senior|fronton\ voucher\ benefits\ for\ senior|fronton\ voucher\ benefit\ for\ grandparent|fronton\ voucher\ benefits\ for\ grandparent|fronton\ voucher\ benefit\ for\ toddler|fronton\ voucher\ benefits\ for\ toddler|fronton\ voucher\ benefit\ for\ infant|fronton\ voucher\ benefits\ for\ infant|fronton\ voucher\ benefit\ for\ baby|fronton\ voucher\ benefits\ for\ baby|fronton\ voucher\ benefit\ for\ teen|fronton\ voucher\ benefits\ for\ teen|fronton\ voucher\ benefit\ for\ teenager|fronton\ voucher\ benefits\ for\ teenager|fronton\ voucher\ benefit\ for\ adult|fronton\ voucher\ benefits\ for\ adult|fronton\ voucher\ benefit\ for\ woman|fronton\ voucher\ benefits\ for\ woman|fronton\ voucher\ benefit\ for\ man|fronton\ voucher\ benefits\ for\ man|fronton\ voucher\ benefit\ for\ girl|fronton\ voucher\ benefits\ for\ girl|fronton\ voucher\ benefit\ for\ boy|fronton\ voucher\ benefits\ for\ boy|fronton\ voucher\ benefit\ for\ your\ family|fronton\ voucher\ benefits\ for\ your\ family|fronton\ voucher\ benefit\ for\ family|fronton\ voucher\ benefits\ for\ family|fronton\ voucher\ benefit\ for\ your\ friends|fronton\ voucher\ benefits\ for\ your\ friends|fronton\ voucher\ benefit\ program\ included|fronton\ voucher\ benefits\ program\ included|fronton\ voucher\ benefit\ package\ included|fronton\ voucher\ benefits\ package\ included|fronton\ voucher\ benefit\ plan\ included|fronton\ voucher\ benefits\ plan\ included|fronton\ voucher\ benefit\ for\ coworkers|fronton\ voucher\ benefits\ for\ coworkers|fronton\ voucher\ benefit\ for\ co\-workers|fronton\ voucher\ benefits\ for\ co\-workers|fronton\ voucher\ benefit\ for\ coworker|fronton\ voucher\ benefits\ for\ coworker|fronton\ voucher\ benefit\ tomorrow|fronton\ voucher\ benefits\ tomorrow|fronton\ voucher\ benefit\ forever|fronton\ voucher\ benefits\ forever|fronton\ voucher\ benefit\ plus|fronton\ voucher\ benefits\ plus|fronton\ voucher\ benefit\ tonight|fronton\ voucher\ benefits\ tonight|fronton\ voucher\ benefit\ always|fronton\ voucher\ benefits\ always|fronton\ voucher\ benefit\ gym|fronton\ voucher\ benefits\ gym|fronton\ voucher\ benefit\ \(gym\)|fronton\ voucher\ benefits\ \(gym\)|fronton\ voucher\ benefit\ for\ friend|fronton\ voucher\ benefits\ for\ friend|fronton\ voucher\ benefit\ for\ friends|fronton\ voucher\ benefits\ for\ friends|fronton\ voucher\ benefit\ for\ grandma|fronton\ voucher\ benefits\ for\ grandma|fronton\ voucher\ benefit\ for\ grandpa|fronton\ voucher\ benefits\ for\ grandpa|fronton\ voucher\ benefit\ for\ roommate|fronton\ voucher\ benefits\ for\ roommate|fronton\ voucher\ benefit\ for\ boyfriend|fronton\ voucher\ benefits\ for\ boyfriend|fronton\ voucher\ benefit\ for\ girlfriend|fronton\ voucher\ benefits\ for\ girlfriend|fronton\ voucher\ benefit\ of\ \$650|fronton\ voucher\ benefits\ of\ \$650|fronton\ voucher\ benefit\ worth\ \$650|fronton\ voucher\ benefits\ worth\ \$650|fronton\ voucher\ benefit\ up\ to\ \$650|fronton\ voucher\ benefits\ up\ to\ \$650|fronton\ voucher\ benefit\ \$650|fronton\ voucher\ benefits\ \$650|fronton\ voucher\ benefit\ of\ \$750|fronton\ voucher\ benefits\ of\ \$750|fronton\ voucher\ benefit\ worth\ \$750|fronton\ voucher\ benefits\ worth\ \$750|fronton\ voucher\ benefit\ up\ to\ \$750|fronton\ voucher\ benefits\ up\ to\ \$750|fronton\ voucher\ benefit\ \$750|fronton\ voucher\ benefits\ \$750|fronton\ voucher\ benefit\ of\ \$850|fronton\ voucher\ benefits\ of\ \$850|fronton\ voucher\ benefit\ worth\ \$850|fronton\ voucher\ benefits\ worth\ \$850|fronton\ voucher\ benefit\ up\ to\ \$850|fronton\ voucher\ benefits\ up\ to\ \$850|fronton\ voucher\ benefit\ \$850|fronton\ voucher\ benefits\ \$850|fronton\ voucher\ benefit\ \(pool\)|fronton\ voucher\ benefits\ \(pool\)|fronton\ voucher\ benefit\ \(court\)|fronton\ voucher\ benefits\ \(court\)|fronton\ voucher\ benefit\ \(field\)|fronton\ voucher\ benefits\ \(field\)|fronton\ voucher\ benefit\ \(track\)|fronton\ voucher\ benefits\ \(track\)|fronton\ voucher\ benefit\ \(rink\)|fronton\ voucher\ benefits\ \(rink\)|fronton\ voucher\ benefit\ \(studio\)|fronton\ voucher\ benefits\ \(studio\)|fronton\ voucher\ benefit"|fronton\ voucher\ benefits"|fronton\ voucher\ benefit'|fronton\ voucher\ benefits'|fronton\ voucher\ benefit\]|fronton\ voucher\ benefits\]|fronton\ voucher\ benefit\}|fronton\ voucher\ benefits\}|fronton\ voucher\ benefit”|fronton\ voucher\ benefits”|fronton\ voucher\ benefit’|fronton\ voucher\ benefits’|fronton\ voucher\ benefit»|fronton\ voucher\ benefits»|employer\ fronton\ voucher\ benefit|employer\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ paid|fronton\ voucher\ benefits\ paid|fronton\ voucher\ benefit\ quarterly|fronton\ voucher\ benefits\ quarterly|fronton\ voucher\ benefit\ 2x\ a\ month|fronton\ voucher\ benefits\ 2x\ a\ month|fronton\ voucher\ benefit\ 2x\ per\ month|fronton\ voucher\ benefits\ 2x\ per\ month|fronton\ voucher\ benefit\ 2x\ monthly|fronton\ voucher\ benefits\ 2x\ monthly|\-\ fronton\ voucher\ benefit|\-\ fronton\ voucher\ benefits|•\ fronton\ voucher\ benefit|•\ fronton\ voucher\ benefits|·\ fronton\ voucher\ benefit|·\ fronton\ voucher\ benefits|fronton\ voucher\ benefit\ —|fronton\ voucher\ benefits\ —|fronton\ voucher\ benefit\ •|fronton\ voucher\ benefits\ •|fronton\ voucher\ benefit\ \(sauna\)|fronton\ voucher\ benefits\ \(sauna\)|fronton\ voucher\ benefit\ \(spa\)|fronton\ voucher\ benefits\ \(spa\)|fronton\ voucher\ benefit\ sauna|fronton\ voucher\ benefits\ sauna|fronton\ voucher\ benefit\ spa|fronton\ voucher\ benefits\ spa|fronton\ voucher\ benefit\ for\ pets|fronton\ voucher\ benefits\ for\ pets|fronton\ voucher\ benefit\ for\ pet|fronton\ voucher\ benefits\ for\ pet|fronton\ voucher\ benefit\ plus\ perks|fronton\ voucher\ benefits\ plus\ perks|fronton\ voucher\ benefit\ plus\ benefits|fronton\ voucher\ benefits\ plus\ benefits|fronton\ voucher\ benefit\ plus\ extras|fronton\ voucher\ benefits\ plus\ extras|fronton\ voucher\ benefit\ plus\ rewards|fronton\ voucher\ benefits\ plus\ rewards|fronton\ voucher\ benefit\ plus\ bonuses|fronton\ voucher\ benefits\ plus\ bonuses|fronton\ voucher\ benefit\ of\ \$450|fronton\ voucher\ benefits\ of\ \$450|fronton\ voucher\ benefit\ worth\ \$450|fronton\ voucher\ benefits\ worth\ \$450|fronton\ voucher\ benefit\ up\ to\ \$450|fronton\ voucher\ benefits\ up\ to\ \$450|fronton\ voucher\ benefit\ \$450|fronton\ voucher\ benefits\ \$450|fronton\ voucher\ benefit\ of\ \$550|fronton\ voucher\ benefits\ of\ \$550|fronton\ voucher\ benefit\ worth\ \$550|fronton\ voucher\ benefits\ worth\ \$550|fronton\ voucher\ benefit\ up\ to\ \$550|fronton\ voucher\ benefits\ up\ to\ \$550|fronton\ voucher\ benefit\ \$550|fronton\ voucher\ benefits\ \$550)[.!)]?$/.test(x));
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
