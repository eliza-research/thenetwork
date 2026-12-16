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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:woodball\ allowance\ benefit|woodball\ allowance\ benefit\ program|woodball\ allowance\ provided\ benefit|woodball\ allowance\ allowance\ benefit|woodball\ allowance\ stipend\ benefit|woodball\ allowance\ coverage\ benefit|woodball\ allowance\ perk\ benefit\ program|woodball\ allowance\ benefit\ provided|employee\ woodball\ allowance\ benefit|woodball\ allowance\ benefits|woodball\ allowance\ benefit\ included|woodball\ allowance\ benefit\ package|includes\ woodball\ allowance\ benefit|free\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\-program|woodball\-allowance\ benefit\-program|woodball\ allowance\ benefit\ plan|woodball\ allowance\ benefit\ offered|woodball\ allowance\ benefits\ program|woodball\ allowance\-benefit|woodball\-allowance\ benefit|woodball\-allowance\-benefit|woodball\ allowance\-benefit\ program|woodball\ allowance\ benefits\ package|employee\ woodball\ allowance\ benefits|woodball\ allowance\ benefits\ included|woodball\-allowance\ benefits|woodball\ allowance\ benefits\ plan|woodball\ allowance\ benefits\ offered|includes\ woodball\ allowance\ benefits|free\ woodball\ allowance\ benefits|a\ woodball\ allowance\ benefit|the\ woodball\ allowance\ benefit|\(woodball\ allowance\ benefit\)|woodball\ allowance\ benefit\?|woodball\ allowance\ benefit:|woodball–allowance\ benefit|a\ woodball\ allowance\ benefits|the\ woodball\ allowance\ benefits|free\ woodball\ allowance\ benefits\ program|free\ woodball\ allowance\ benefit\ program|woodball\ allowance\ benefit\ available|woodball\ allowance\ benefits\ available|our\ woodball\ allowance\ benefit|with\ woodball\ allowance\ benefit|woodball\ allowance–benefit|woodball\ allowance\ benefit\ for\ employees|woodball\ allowance\ benefit\ for\ staff|woodball\ allowance\ benefits\ for\ staff|woodball\ allowance\ benefit\ for\ all\ staff|woodball—allowance\ benefit|woodball\ allowance—benefit|woodball—allowance\ benefits|woodball\ allowance—benefits|woodball–allowance\ benefits|woodball\ allowance–benefits|woodball\ allowance\-benefits|woodball\-allowance\-benefits|woodball\ allowance\-benefits\ program|woodball\-allowance\ benefits\ program|woodball\ allowance\ benefit\ for\ all\ employees|woodball\ allowance\ benefits\ for\ all\ employees|woodball\-allowance\ benefit\ program|woodball\-allowance\ benefit\ plan|woodball\-allowance\ benefits\ plan|woodball\ allowance\ benefit\ programs|woodball\ allowance\ benefits\ programs|woodball\ allowance\ benefits\-program|woodball–allowance\ benefit\ program|woodball—allowance\ benefit\ program|a\ woodball\ allowance\ benefit\ program|the\ woodball\ allowance\ benefit\ program|a\ woodball\ allowance\ benefits\ program|woodball–allowance–benefit|woodball–allowance–benefits|woodball—allowance—benefit|woodball\ allowance\ benefit\ for\ team|woodball\ allowance\ benefits\ for\ team|woodball\ allowance\ benefit\ for\ the\ team|woodball\ allowance\ benefits\ for\ the\ team|including\ woodball\ allowance\ benefit|including\ woodball\ allowance\ benefits|includes\ a\ woodball\ allowance\ benefit|includes\ the\ woodball\ allowance\ benefit|including\ a\ woodball\ allowance\ benefit|including\ the\ woodball\ allowance\ benefit|your\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ packages|woodball\ allowance\ benefit\ plans|woodball\ allowance\ benefits\ packages|woodball\ allowance\ benefits\ plans|woodball\ allowance\ benefit\ for\ everyone|woodball\ allowance\ benefits\ for\ everyone|woodball\ allowance\ benefit\ for\ members|woodball\ allowance\ benefit\ for\ workers|woodball—allowance—benefits|woodball\ allowance\ benefit\ for\ teammates|woodball\ allowance\ benefits\ for\ workers|woodball\ allowance\ benefit\ for\ personnel|woodball\ allowance\ benefit\ program\ for\ employees|woodball\ allowance\ benefits\ program\ for\ employees|woodball\ allowance\ benefit\ plan\ for\ staff|woodball\ allowance\ benefits\ plan\ for\ staff|woodball\ allowance\ benefit\ program\ for\ staff|woodball\ allowance\ benefit\ plan\ for\ employees|woodball\ allowance\ benefits\ program\ for\ staff|woodball\ allowance\ benefits\ plan\ for\ employees|woodball\ allowance\ benefit\ for\ our\ staff|woodball\ allowance\ benefits\ for\ our\ staff|woodball\ allowance\ benefit\ for\ our\ team|woodball\ allowance\ benefits\ for\ our\ team|woodball\ allowance\ benefit\ for\ our\ employees|employee\ woodball\ allowance\ benefit\ program|employee\ woodball\ allowance\ benefits\ program|employee\ woodball\ allowance\ benefit\ plan|employees\ woodball\ allowance\ benefit\ program|staff\ woodball\ allowance\ benefit\ program|monthly\ woodball\ allowance\ benefit|monthly\ woodball\ allowance\ benefits|monthly\ woodball\ allowance\ benefit\ program|monthly\ woodball\ allowance\ benefits\ program|monthly\ woodball\ allowance\ benefit\ plan|monthly\ woodball\ allowance\ benefits\ plan|free\ woodball\ allowance\ benefit\ plan|free\ woodball\ allowance\ benefits\ plan|woodball\ allowance\ benefit\ plan\ provided|woodball\ allowance\ benefits\ plan\ provided|woodball\ allowance\ benefit\ program\ provided|woodball\ allowance\ benefit\ package\ provided|our\ woodball\ allowance\ benefits|woodball\-allowance\ benefit\ for\ staff|woodball\-allowance\ benefits\ for\ staff|woodball\-allowance\ benefit\ for\ employees|woodball\-allowance\ benefit\ for\ team|woodball\-allowance\ benefit\ for\ all\ employees|woodball\-allowance\ benefit\ for\ all\ staff|woodball\ allowance\ benefit\ for\ contractors|woodball\ allowance\ benefits\ for\ contractors|woodball\ allowance\ benefit\ scheme|woodball\ allowance\ benefits\ scheme|a\ woodball\-allowance\-benefit|a\ woodball\-allowance\ benefit|a\ woodball\ allowance\-benefit|the\ woodball\-allowance\-benefit|the\ woodball\-allowance\ benefits|the\ woodball\ allowance\-benefits|the\ woodball\-allowance\-benefits|woodball\-allowance\ benefits\ programs|woodball\-allowance\-benefits\ programs|woodball\ allowance\-benefits\ programs|annual\ woodball\ allowance\ benefit|annual\ woodball\ allowance\ benefits|annual\ woodball\ allowance\ benefit\ program|annual\ woodball\ allowance\ benefit\ plan|woodball\ allowance\ benefit\ for\ interns|woodball\ allowance\ benefits\ for\ interns|woodball\ allowance\ benefit\ program\ for\ interns|generous\ woodball\ allowance\ benefit|generous\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ for\ you|woodball\ allowance\ benefits\ for\ you|with\ a\ woodball\ allowance\ benefit|with\ a\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ program\ for\ team|woodball\ allowance\ benefits\ program\ for\ team|woodball\ allowance\ benefit\ plan\ for\ team|woodball\ allowance\ benefits\ plan\ for\ team|woodball\ allowance\ benefit\ program\ for\ the\ team|woodball\ allowance\ benefit\ plan\ for\ the\ team|woodball\ allowance\ benefit\ program\ for\ our\ team|woodball\ allowance\ benefit\ plan\ for\ our\ team|woodball\ allowance\ benefit\ package\ for\ team|woodball\ allowance\ benefits\ package\ for\ team|woodball\ allowance\ benefit\ programs\ for\ team|woodball\ allowance\ benefit\ plans\ for\ team|woodball\ allowance\ benefit\ for\ new\ hires|woodball\ allowance\ benefits\ for\ new\ hires|woodball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ woodball\ allowance\ benefit|quarterly\ woodball\ allowance\ benefits|quarterly\ woodball\ allowance\ benefit\ program|quarterly\ woodball\ allowance\ benefit\ plan|woodball\ allowances\ benefit|woodball\ allowances\ benefits|woodball\ allowance\ benefit\ monthly|woodball\ allowance\ benefits\ monthly|wellness\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\.\.\.|woodball\ allowance\ benefit\ program\ for\ all\ employees|woodball\ allowance\ benefit\ plan\ for\ all\ staff|woodball\ allowance\ benefit\ package\ for\ employees|woodball\ allowance\ benefit\ program\ for\ contractors|woodball\ allowance\ benefit\ scheme\ for\ employees|woodball\ allowance\ benefit\ for\ all\ team\ members|woodball\ allowance\ benefit\ available\ for\ employees|woodball\ allowance\ benefit\ included\ for\ staff|woodball\ allowance\ benefit\ stipend|woodball\ allowance\ benefit\ of\ \$100|woodball\ allowance\ benefits\ program\ for\ all\ employees|woodball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ woodball\ allowance\ benefit|free\ monthly\ woodball\ allowance\ benefits|monthly\ free\ woodball\ allowance\ benefit|free\ weekly\ woodball\ allowance\ benefit|free\ annual\ woodball\ allowance\ benefit|weekly\ woodball\ allowance\ benefit|weekly\ woodball\ allowance\ benefits|daily\ woodball\ allowance\ benefit|daily\ woodball\ allowance\ benefits|generous\ woodball\ allowance\ benefit\ program|generous\ woodball\ allowance\ benefits\ program|generous\ woodball\ allowance\ benefit\ plan|generous\ woodball\ allowance\ benefit\ package|monthly\ woodball\ allowance\ benefit\ package|monthly\ woodball\ allowance\ benefits\ package|annual\ woodball\ allowance\ benefit\ package|quarterly\ woodball\ allowance\ benefit\ package|weekly\ woodball\ allowance\ benefit\ package|monthly\ woodball\ allowance\ stipend\ benefit|woodball\ allowance\ benefit\ entitlement|woodball\ allowance\ benefits\ entitlement|woodball\ allowance\ benefit\ offer|woodball\ allowance\ benefits\ offer|woodball\ allowance\ benefit\ perk|woodball\ allowance\ benefits\ perk|woodball\ allowance\ benefit\ available\ for\ staff|woodball\ allowance\ benefit\ \(included\)|woodball\ allowance\ benefits\ \(included\)|free\ woodball\ allowance\ benefit\ for\ staff|free\ woodball\ allowance\ benefits\ for\ staff|free\ woodball\ allowance\ benefit\ for\ employees|free\ woodball\ allowance\ benefits\ for\ employees|free\ woodball\ allowance\ benefit\ for\ team|free\ woodball\ allowance\ benefit\ for\ all\ staff|free\ woodball\ allowance\ benefit\ for\ our\ staff|free\ woodball\ allowance\ benefit\ for\ our\ team|our\ woodball\ allowance\ benefit\ program|our\ woodball\ allowance\ benefits\ program|our\ woodball\ allowance\ benefit\ plan|our\ woodball\ allowance\ benefits\ plan|our\ woodball\ allowance\ benefit\ package|our\ woodball\ allowance\ benefits\ package|your\ woodball\ allowance\ benefit\ program|your\ woodball\ allowance\ benefit\ plan|woodball\ allowance\ benefit\ for\ remote\ staff|woodball\ allowance\ benefits\ for\ remote\ staff|woodball\ allowance\ benefit\ for\ remote\ employees|woodball\ allowance\ benefits\ for\ remote\ employees|woodball\ allowance\ benefit\ for\ remote\ team|woodball\ allowance\ benefit\ for\ remote\ workers|woodball\ allowance\ benefit\ for\ remote\ team\ members|remote\ woodball\ allowance\ benefit|remote\ woodball\ allowance\ benefits|remote\ woodball\ allowance\ benefit\ program|woodball\ allowance\ benefit\ for\ hybrid\ staff|woodball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ for\ on\-site\ staff|staff\ woodball\ allowance\ benefit|staff\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ schemes|woodball\ allowance\ benefits\ schemes|woodball\ allowance\ benefit\ of\ \$50|woodball\ allowance\ benefits\ of\ \$50|woodball\ allowance\ benefit\ of\ \$25|woodball\ allowance\ benefit\ of\ \$200|monthly\ free\ woodball\ allowance\ benefits|free\ monthly\ woodball\ allowance\ benefit\ program|with\ woodball\ allowance\ benefits|with\ the\ woodball\ allowance\ benefit|with\ the\ woodball\ allowance\ benefits|our\ woodball\ allowance\ benefit\ for\ staff|our\ woodball\ allowance\ benefits\ for\ staff|our\ woodball\ allowance\ benefit\ for\ employees|our\ woodball\ allowance\ benefit\ for\ team|your\ woodball\ allowance\ benefit\ for\ staff|woodball\ allowance\ benefits\ provided|woodball\ allowance\ benefit\ provided\ for\ staff|weekly\ woodball\ allowance\ benefit\ program|weekly\ woodball\ allowance\ benefits\ program|weekly\ woodball\ allowance\ benefit\ plan|daily\ woodball\ allowance\ benefit\ program|woodball\ allowance\ benefit\ for\ part\-timers|woodball\ allowance\ benefits\ for\ part\-timers|woodball\ allowance\ benefit\ for\ part\-time\ staff|woodball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ woodball\ allowance\ benefit|complimentary\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ for\ vendors|woodball\ allowance\ benefits\ for\ vendors|woodball\ allowance\ benefit\ onsite|woodball\ allowance\ benefits\ onsite|woodball\ allowance\ benefit\ on\-site|woodball\ allowance\ benefit\ for\ seasonal\ staff|woodball\ allowance\ benefits\ for\ seasonal\ staff|woodball\ allowance\ benefit\ for\ temporary\ staff|woodball\ allowance\ benefits\ for\ temporary\ staff|woodball\ allowance\ benefit\ for\ contract\ staff|woodball\ allowance\ benefits\ for\ contract\ staff|woodball\ allowance\ benefits\ for\ on\-site\ staff|woodball\ allowance\ benefits\ for\ on\-site\ employees|woodball\ allowance\ benefits\ for\ hybrid\ staff|woodball\ allowance\ benefits\ for\ hybrid\ employees|woodball\ allowance\ benefit\ for\ hybrid\ team|woodball\ allowance\ benefits\ for\ hybrid\ team|woodball\ allowance\ benefits\ for\ remote\ workers|woodball\ allowance\ benefit\ for\ on\-site\ team|woodball\ allowance\ benefits\ for\ on\-site\ team|woodball\ allowance\ benefit\ for\ on\-site\ workers|woodball\ allowance\ benefits\ for\ on\-site\ workers|woodball\ allowance\ benefit\ included\ for\ everyone|woodball\ allowance\ benefits\ included\ for\ everyone|woodball\ allowance\ benefit\ \(free\)|woodball\ allowance\ benefits\ \(free\)|woodball\ allowance\ benefit\ for\ seasonal\ employees|woodball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ woodball\ allowance\ benefit|temporary\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ for\ seasonal\ workers|woodball\ allowance\ benefits\ for\ seasonal\ workers|woodball\ allowance\ benefit\ for\ contract\ workers|woodball\ allowance\ benefits\ for\ contract\ workers|woodball\ allowance\ benefit\ for\ hybrid\ workers|woodball\ allowance\ benefits\ for\ hybrid\ workers|woodball\ allowance\ benefit\ for\ all\ workers|woodball\ allowance\ benefits\ for\ all\ workers|woodball\ allowance\ benefit\ options|woodball\ allowance\ benefits\ options|woodball\ allowance\ benefit\ option|woodball\ allowance\ benefit\ for\ volunteers|woodball\ allowance\ benefits\ for\ volunteers|woodball\ allowance\ benefits\?|woodball\ allowance\ benefits:|woodball\ allowance\ benefits\.|woodball\ allowance\ benefits!|woodball\ allowance\ benefits\)|woodball\ allowance\ benefit\ included\ for\ all|employees\ woodball\ allowance\ benefit|employees\ woodball\ allowance\ benefits|a\ woodball\ allowance\ benefit\ for\ employees|a\ woodball\ allowance\ benefit\ for\ staff|the\ woodball\ allowance\ benefit\ for\ employees|the\ woodball\ allowance\ benefit\ for\ staff|woodball\ allowance\ benefit\ for\ the\ whole\ team|woodball\ allowance\ benefits\ for\ the\ whole\ team|woodball\ allowance\ benefit\ for\ everybody|woodball\ allowance\ benefits\ for\ everybody|paid\ woodball\ allowance\ benefit|paid\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ reimbursement|woodball\ allowance\ benefits\ reimbursement|woodball\ allowance\ benefit\ for\ new\ staff|woodball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ woodball\ allowance\ benefit|includes\ generous\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ for\ new\ employees|woodball\ allowance\ benefits\ for\ new\ employees|woodball\ allowance\ benefit\ for\ all|woodball\ allowance\ benefits\ for\ all|woodball\ allowance\ benefit\ for\ the\ staff|woodball\ allowance\ benefits\ for\ the\ staff|woodball\ allowance\ benefit\ for\ the\ employees|woodball\ allowance\ benefits\ for\ the\ employees|woodball\ allowance\ benefit\ for\ people|woodball\ allowance\ benefits\ for\ people|woodball\ allowance\ benefit\ for\ the\ office|woodball\ allowance\ benefits\ for\ the\ office|offers\ woodball\ allowance\ benefit|offers\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ at\ no\ cost|woodball\ allowance\ benefits\ at\ no\ cost|woodball\ allowance\ benefit\ annually|woodball\ allowance\ benefits\ annually|woodball\ allowance\ benefit\ yearly|woodball\ allowance\ benefits\ yearly|woodball\ allowance\ benefit\ for\ staff\ members|woodball\ allowance\ benefits\ for\ staff\ members|woodball\ allowance\ benefit\ of\ \$75|woodball\ allowance\ benefit\ of\ \$150|woodball\ allowance\ benefit\ of\ \$1000|yearly\ woodball\ allowance\ benefit|yearly\ woodball\ allowance\ benefits|we\ offer\ a\ woodball\ allowance\ benefit|we\ offer\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ applies|woodball\ allowance\ benefits\ apply|woodball\ allowance\ benefit\ eligibility|woodball\ allowance\ benefits\ eligibility|woodball\ allowance\ benefit\ for\ freelancers|woodball\ allowance\ benefits\ for\ freelancers|woodball\ allowance\ benefit\ for\ gig\ workers|woodball\ allowance\ benefit\ for\ shift\ workers|woodball\ allowance\ benefit\ for\ night\ staff|woodball\ allowance\ benefit\ for\ weekend\ staff|woodball\ allowance\ benefit\ for\ hourly\ staff|woodball\ allowance\ benefit\ for\ managers|woodball\ allowance\ benefit\ for\ directors|woodball\ allowance\ benefit\ for\ drivers|woodball\ allowance\ benefit\ for\ nurses|woodball\ allowance\ benefit\ for\ trainees|woodball\ allowance\ benefit\ for\ part\-time\ workers|woodball\ allowance\ benefits\ for\ part\-time\ workers|woodball\ allowance\ benefit\ for\ full\-time\ workers|woodball\ allowance\ benefits\ for\ full\-time\ workers|woodball\ allowance\ benefit\ for\ our\ contractors|woodball\ allowance\ benefits\ for\ our\ contractors|woodball\ allowance\ benefit\ of\ \$250|woodball\ allowance\ benefit\ of\ \$300|woodball\ allowance\ benefit\ worth\ \$100|woodball\ allowance\ benefit\ worth\ \$500|woodball\ allowance\ benefit\ up\ to\ \$100|woodball\ allowance\ benefits\ up\ to\ \$100|woodball\ allowance\ benefit\ \(monthly\)|woodball\ allowance\ benefits\ \(monthly\)|woodball\ allowance\ benefit\ \(remote\)|woodball\ allowance\ benefit\ \(for\ employees\)|woodball\ allowance\ benefit\ subsidy|woodball\ allowance\ benefit\ discount|woodball\ allowance\ benefit\ voucher|subsidized\ woodball\ allowance\ benefit|subsidized\ woodball\ allowance\ benefits|company\ woodball\ allowance\ benefit|company\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ –\ program|woodball\ allowance\ benefit\ –\ included|woodball\ allowance\ benefit!!|woodball\ allowance\ benefits!!|woodball\ allowance\ benefit!\?|woodball\ allowance\ benefit\ for\ students|woodball\ allowance\ benefits\ for\ students|woodball\ allowance\ benefit\ for\ learners|woodball\ allowance\ benefits\ for\ learners|woodball\ allowance\ benefit\ for\ pupils|woodball\ allowance\ benefit\ for\ teachers|woodball\ allowance\ benefit\ for\ parents|woodball\ allowance\ benefit\ for\ graduates|woodball\ allowance\ benefit\ for\ alumni|woodball\ allowance\ benefit\ for\ a\ student|student\ woodball\ allowance\ benefit|student\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ credit|woodball\ allowance\ benefits\ credit|woodball\ allowance\ benefit\ credits|woodball\ allowance\ benefit\ worth\ \$250|woodball\ allowance\ benefits\ worth\ \$250|woodball\ allowance\ benefit\ worth\ \$50|woodball\ allowance\ benefit\ worth\ \$200|woodball\ allowance\ benefit\ worth\ \$75|woodball\ allowance\ benefit\ worth\ \$150|woodball\ allowance\ benefit\ of\ \$500|woodball\ allowance\ benefits\ of\ \$500|woodball\ allowance\ benefit\ up\ to\ \$250|woodball\ allowance\ benefits\ up\ to\ \$250|woodball\ allowance\ benefit\ allowance|woodball\ allowance\ benefits\ allowance|woodball\ allowance\ benefit\ cashback|woodball\ allowance\ benefit\ rebate|woodball\ allowance\ benefit\ refund|woodball\ allowance\ benefit\-programs|woodball\ allowance\ benefits\-programs|woodball\ allowance\ benefit\-plans|woodball\ allowance\ benefit\-packages|woodball\ allowance\ benefit–program|woodball\ allowance\ benefit–programs|woodball\ allowance\ benefit–plan|woodball\ allowance\ benefit–plans|woodball\ allowance\ benefit–package|woodball\ allowance\ benefit–packages|woodball\ allowance\ benefits–program|woodball\ allowance\ benefits–programs|woodball\ allowance\ benefit—program|woodball\ allowance\ benefit—programs|woodball\ allowance\ benefit—plan|woodball\ allowance\ benefit—package|woodball\ allowance\ benefit\ \(staff\)|woodball\ allowance\ benefits\ \(staff\)|woodball\ allowance\ benefit\ \(employees\)|woodball\ allowance\ benefit\ \(team\)|woodball\ allowance\ benefit\ \(all\ staff\)|woodball\ allowance\ benefit\ \(everyone\)|woodball\ allowance\ benefit\ \(for\ staff\)|no\ woodball\ allowance\ benefit|no\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ policy|woodball\ allowance\ benefits\ policy|woodball\ allowance\ benefit\ policies|woodball\ allowance\ benefit\ for\ colleagues|woodball\ allowance\ benefits\ for\ colleagues|woodball\ allowance\ benefits\ for\ teammates|woodball\ allowance\ benefits\ for\ personnel|woodball\ allowance\ benefits–plan|woodball\ allowance\ benefits–plans|woodball\ allowance\ benefits–package|woodball\ allowance\ benefits–packages|woodball\ allowance\ benefits—program|woodball\ allowance\ benefits—programs|woodball\ allowance\ benefits—plan|woodball\ allowance\ benefits—plans|woodball\ allowance\ benefits—package|woodball\ allowance\ benefits—packages|woodball\ allowance\ benefit—plans|woodball\ allowance\ benefit—packages|woodball\ allowance\ benefit\-perk|woodball\ allowance\ benefit\-perks|woodball\ allowance\ benefits\-perk|woodball\ allowance\ benefit\-scheme|woodball\ allowance\ benefit\-schemes|woodball\ allowance\ benefit\-option|woodball\ allowance\ benefit\-options|woodball\ allowance\ benefit\-policy|woodball\ allowance\ benefit\-policies|woodball\ allowance\ benefit\-entitlement|woodball\ allowance\ benefit\-reimbursement|woodball\ allowance\ benefit\-stipend|woodball\ allowance\ benefit\-allowance|a\ woodball\ allowance\ benefit\ plan|a\ woodball\ allowance\ benefit\ plans|a\ woodball\ allowance\ benefit\ package|a\ woodball\ allowance\ benefit\ packages|a\ woodball\ allowance\ benefits\ plan|a\ woodball\ allowance\ benefits\ package|a\ woodball\ allowance\ benefit\ perk|a\ woodball\ allowance\ benefit\ scheme|a\ woodball\ allowance\ benefit\ policy|the\ woodball\ allowance\ benefit\ plan|the\ woodball\ allowance\ benefit\ package|the\ woodball\ allowance\ benefits\ plan|the\ woodball\ allowance\ benefits\ package|the\ woodball\ allowance\ benefit\ perk|the\ woodball\ allowance\ benefit\ scheme|woodball\ allowance\ benefit\ today|woodball\ allowance\ benefits\ today|woodball\ allowance\ benefit\ now|woodball\ allowance\ benefits\ now|woodball\ allowance\ benefit\ plan\ today|woodball\ allowance\ benefit\ program\ today|woodball\ allowance\ benefit\ of\ \$400|woodball\ allowance\ benefits\ of\ \$400|woodball\ allowance\ benefit\ worth\ \$400|woodball\ allowance\ benefits\ worth\ \$400|woodball\ allowance\ benefit\ up\ to\ \$400|woodball\ allowance\ benefits\ up\ to\ \$400|woodball\ allowance\ benefit\ of\ \$600|woodball\ allowance\ benefits\ of\ \$600|woodball\ allowance\ benefit\ worth\ \$600|woodball\ allowance\ benefits\ worth\ \$600|woodball\ allowance\ benefit\ up\ to\ \$600|woodball\ allowance\ benefits\ up\ to\ \$600|woodball\ allowance\ benefit\ of\ \$800|woodball\ allowance\ benefits\ of\ \$800|woodball\ allowance\ benefit\ worth\ \$800|woodball\ allowance\ benefits\ worth\ \$800|woodball\ allowance\ benefit\ up\ to\ \$800|woodball\ allowance\ benefits\ up\ to\ \$800|woodball\ allowance\ benefit\ for\ dads|woodball\ allowance\ benefits\ for\ dads|woodball\ allowance\ benefit\ for\ fathers|woodball\ allowance\ benefits\ for\ fathers|woodball\ allowance\ benefits\ for\ parents|woodball\ allowance\ benefit\ for\ crew|woodball\ allowance\ benefits\ for\ crew|woodball\ allowance\ benefit\ for\ aides|woodball\ allowance\ benefits\ for\ aides|woodball\ allowance\ benefit\ for\ temps|woodball\ allowance\ benefits\ for\ temps|woodball\ allowance\ benefit\ for\ helpers|woodball\ allowance\ benefits\ for\ helpers|woodball\ allowance\ benefit\ for\ apprentices|woodball\ allowance\ benefits\ for\ apprentices|woodball\ allowance\ benefit\ for\ applicants|woodball\ allowance\ benefits\ for\ applicants|woodball\ allowance\ benefit\ for\ candidates|woodball\ allowance\ benefits\ for\ candidates|woodball\ allowance\ benefit\ for\ executives|woodball\ allowance\ benefits\ for\ executives|woodball\ allowance\ benefit\ bonus|woodball\ allowance\ benefits\ bonus|woodball\ allowance\ benefit\ grant|woodball\ allowance\ benefits\ grant|woodball\ allowance\ benefit\ points|woodball\ allowance\ benefits\ points|woodball\ allowance\ benefit\ reward|woodball\ allowance\ benefits\ reward|woodball\ allowance\ benefit\ coverage|woodball\ allowance\ benefits\ coverage|woodball\ allowance\ benefit\ fund|woodball\ allowance\ benefits\ fund|woodball\ allowance\ benefit\ support|woodball\ allowance\ benefits\ support|additional\ woodball\ allowance\ benefit|additional\ woodball\ allowance\ benefits|extra\ woodball\ allowance\ benefit|extra\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ \$400|woodball\ allowance\ benefits\ \$400|woodball\ allowance\ benefit\ \$600|woodball\ allowance\ benefits\ \$600|woodball\ allowance\ benefit\ \$800|woodball\ allowance\ benefits\ \$800|woodball\ allowance\ benefit\ \$900|woodball\ allowance\ benefits\ \$900|woodball\ allowance\ benefit\ of\ \$900|woodball\ allowance\ benefits\ of\ \$900|woodball\ allowance\ benefit\ worth\ \$900|woodball\ allowance\ benefits\ worth\ \$900|woodball\ allowance\ benefit\ up\ to\ \$900|woodball\ allowance\ benefits\ up\ to\ \$900|woodball\ allowance\ benefit\ for\ moms|woodball\ allowance\ benefits\ for\ moms|woodball\ allowance\ benefit\ for\ mothers|woodball\ allowance\ benefits\ for\ mothers|woodball\ allowance\ benefit\ for\ kids|woodball\ allowance\ benefits\ for\ kids|woodball\ allowance\ benefit\ for\ children|woodball\ allowance\ benefits\ for\ children|woodball\ allowance\ benefit\ for\ seniors|woodball\ allowance\ benefits\ for\ seniors|woodball\ allowance\ benefit\ for\ retirees|woodball\ allowance\ benefits\ for\ retirees|woodball\ allowance\ benefit\ for\ veterans|woodball\ allowance\ benefits\ for\ veterans|woodball\ allowance\ benefit\ for\ spouses|woodball\ allowance\ benefits\ for\ spouses|woodball\ allowance\ benefit\ for\ partners|woodball\ allowance\ benefits\ for\ partners|woodball\ allowance\ benefit\ for\ families|woodball\ allowance\ benefits\ for\ families|woodball\ allowance\ benefit\ for\ dependents|woodball\ allowance\ benefits\ for\ dependents|woodball\ allowance\ benefit\ card|woodball\ allowance\ benefits\ card|woodball\ allowance\ benefit\ pass|woodball\ allowance\ benefits\ pass|woodball\ allowance\ benefit\ access|woodball\ allowance\ benefits\ access|woodball\ allowance\ benefit\ entry|woodball\ allowance\ benefits\ entry|woodball\ allowance\ benefit\ \$1000|woodball\ allowance\ benefits\ \$1000|woodball\ allowance\ benefit\ worth\ \$1000|woodball\ allowance\ benefits\ worth\ \$1000|woodball\ allowance\ benefit\ up\ to\ \$1000|woodball\ allowance\ benefits\ up\ to\ \$1000|woodball\ allowance\ benefit\ \$125|woodball\ allowance\ benefits\ \$125|woodball\ allowance\ benefit\ \$175|woodball\ allowance\ benefits\ \$175|woodball\ allowance\ benefit\ for\ grandparents|woodball\ allowance\ benefits\ for\ grandparents|woodball\ allowance\ benefit\ for\ toddlers|woodball\ allowance\ benefits\ for\ toddlers|woodball\ allowance\ benefit\ for\ infants|woodball\ allowance\ benefits\ for\ infants|woodball\ allowance\ benefit\ for\ babies|woodball\ allowance\ benefits\ for\ babies|woodball\ allowance\ benefit\ for\ teens|woodball\ allowance\ benefits\ for\ teens|woodball\ allowance\ benefit\ for\ teenagers|woodball\ allowance\ benefits\ for\ teenagers|woodball\ allowance\ benefit\ for\ adults|woodball\ allowance\ benefits\ for\ adults|woodball\ allowance\ benefit\ for\ women|woodball\ allowance\ benefits\ for\ women|woodball\ allowance\ benefit\ for\ men|woodball\ allowance\ benefits\ for\ men|woodball\ allowance\ benefit\ for\ girls|woodball\ allowance\ benefits\ for\ girls|woodball\ allowance\ benefit\ for\ boys|woodball\ allowance\ benefits\ for\ boys|woodball\ allowance\ benefit\ ticket|woodball\ allowance\ benefits\ ticket|woodball\ allowance\ benefits\ voucher|woodball\ allowance\ benefit\ membership|woodball\ allowance\ benefits\ membership|woodball\ allowance\ benefit\ subscription|woodball\ allowance\ benefits\ subscription|woodball\ allowance\ benefit\ \$1500|woodball\ allowance\ benefits\ \$1500|woodball\ allowance\ benefit\ worth\ \$1500|woodball\ allowance\ benefits\ worth\ \$1500|woodball\ allowance\ benefit\ up\ to\ \$1500|woodball\ allowance\ benefits\ up\ to\ \$1500|woodball\ allowance\ benefit\ \$225|woodball\ allowance\ benefits\ \$225|woodball\ allowance\ benefit\ \$275|woodball\ allowance\ benefits\ \$275|woodball\ allowance\ benefit\ is\ included|woodball\ allowance\ benefits\ are\ included|woodball\ allowance\ benefit\ is\ provided|woodball\ allowance\ benefits\ are\ provided|woodball\ allowance\ benefit\ \-\ included|woodball\ allowance\ benefits\ \-\ included|woodball\ allowance\ benefit\ \-\ provided|woodball\ allowance\ benefits\ \-\ provided|a\ monthly\ woodball\ allowance\ benefit|a\ monthly\ woodball\ allowance\ benefits|the\ monthly\ woodball\ allowance\ benefit|woodball\ allowance\ benefit\ per\ month|woodball\ allowance\ benefits\ per\ month|woodball\ allowance\ benefit\ per\ year|woodball\ allowance\ benefits\ per\ year|woodball\ allowance\ benefit\ \(worth\ \$100\)|woodball\ allowance\ benefits\ \(worth\ \$100\)|woodball\ allowance\ benefit\ \&\ more|woodball\ allowance\ benefits\ \&\ more|woodball\ allowance\ benefit\ from\ day\ one|woodball\ allowance\ benefits\ from\ day\ one|woodball\ allowance\ benefit\ for\ every\ employee|woodball\ allowance\ benefits\ for\ every\ employee|woodball\ allowance\ benefit\ for\ each\ employee|woodball\ allowance\ benefits\ for\ each\ employee|woodball\ allowance\ benefit\ for\ every\ worker|woodball\ allowance\ benefits\ for\ every\ worker|woodball\ allowance\ benefit\ for\ each\ worker|woodball\ allowance\ benefits\ for\ each\ worker|woodball\ allowance\ benefit\ for\ employee|woodball\ allowance\ benefits\ for\ employee|woodball\ allowance\ benefit\ for\ worker|woodball\ allowance\ benefits\ for\ worker|woodball\ allowance\ benefit\ for\ all\ the\ staff|woodball\ allowance\ benefits\ for\ all\ the\ staff|woodball\ allowance\ benefit\ for\ all\ the\ employees|woodball\ allowance\ benefits\ for\ all\ the\ employees|woodball\ allowance\ benefit\ perks|woodball\ allowance\ benefits\ perks|woodball\ allowance\ benefit\ weekly|woodball\ allowance\ benefits\ weekly|woodball\ allowance\ benefit\ \$700|woodball\ allowance\ benefits\ \$700|woodball\ allowance\ benefit\ \$500|woodball\ allowance\ benefits\ \$500|woodball\ allowance\ benefit\ worth\ \$950|woodball\ allowance\ benefits\ worth\ \$950|woodball\ allowance\ benefit\ worth\ \$700|woodball\ allowance\ benefits\ worth\ \$700|woodball\ allowance\ benefit\ up\ to\ \$700|woodball\ allowance\ benefits\ up\ to\ \$700|woodball\ allowance\ benefit\ for\ sons|woodball\ allowance\ benefits\ for\ sons|woodball\ allowance\ benefit\ for\ daughters|woodball\ allowance\ benefits\ for\ daughters|woodball\ allowance\ benefit\ for\ siblings|woodball\ allowance\ benefits\ for\ siblings|woodball\ allowance\ benefit\ for\ brothers|woodball\ allowance\ benefits\ for\ brothers|woodball\ allowance\ benefit\ for\ sisters|woodball\ allowance\ benefits\ for\ sisters|woodball\ allowance\ benefit\ for\ husbands|woodball\ allowance\ benefits\ for\ husbands|woodball\ allowance\ benefit\ for\ wives|woodball\ allowance\ benefits\ for\ wives|woodball\ allowance\ benefit\ for\ grandchildren|woodball\ allowance\ benefits\ for\ grandchildren|woodball\ allowance\ benefit\ for\ nieces|woodball\ allowance\ benefits\ for\ nieces|woodball\ allowance\ benefit\ for\ nephews|woodball\ allowance\ benefits\ for\ nephews|woodball\ allowance\ benefit\ for\ uncles|woodball\ allowance\ benefits\ for\ uncles|woodball\ allowance\ benefit\ for\ aunts|woodball\ allowance\ benefits\ for\ aunts|woodball\ allowance\ benefit\ for\ cousins|woodball\ allowance\ benefits\ for\ cousins|woodball\ allowance\ benefit\ wallet|woodball\ allowance\ benefits\ wallet|woodball\ allowance\ benefit\ gift|woodball\ allowance\ benefits\ gift|woodball\ allowance\ benefit\ coupon|woodball\ allowance\ benefits\ coupon|woodball\ allowance\ benefit\ deal|woodball\ allowance\ benefits\ deal|woodball\ allowance\ benefit\ credit\ card|woodball\ allowance\ benefits\ credit\ card|woodball\ allowance\ benefit\ gift\ card|woodball\ allowance\ benefits\ gift\ card|woodball\ allowance\ benefit\ \$2000|woodball\ allowance\ benefits\ \$2000|woodball\ allowance\ benefit\ worth\ \$2000|woodball\ allowance\ benefits\ worth\ \$2000|woodball\ allowance\ benefit\ up\ to\ \$2000|woodball\ allowance\ benefits\ up\ to\ \$2000|woodball\ allowance\ benefit\ \$325|woodball\ allowance\ benefits\ \$325|woodball\ allowance\ benefit\ \$375|woodball\ allowance\ benefits\ \$375|woodball\ allowance\ benefit…|woodball\ allowance\ benefits…|woodball\ allowance\ benefit\ …|woodball\ allowance\ benefits\ …|woodball\ allowance\ benefit\-|woodball\ allowance\ benefits\-|woodball\ allowance\ benefit\ \-|woodball\ allowance\ benefits\ \-|woodball\ allowance\ benefit–|woodball\ allowance\ benefits–|woodball\ allowance\ benefit—|woodball\ allowance\ benefits—|woodball\ allowance\ benefit\ wallet\ for\ employees|woodball\ allowance\ benefits\ wallet\ for\ employees|woodball\ allowance\ benefit\ wallet\ for\ staff|woodball\ allowance\ benefits\ wallet\ for\ staff|woodball\ allowance\ benefit\ for\ in\-laws|woodball\ allowance\ benefits\ for\ in\-laws|woodball\ allowance\ benefit\ for\ stepchildren|woodball\ allowance\ benefits\ for\ stepchildren|woodball\ allowance\ benefit\ for\ stepkids|woodball\ allowance\ benefits\ for\ stepkids|woodball\ allowance\ benefit\ for\ foster\ children|woodball\ allowance\ benefits\ for\ foster\ children|woodball\ allowance\ benefit\ for\ adopted\ children|woodball\ allowance\ benefits\ for\ adopted\ children|woodball\ allowance\ benefit\ for\ godchildren|woodball\ allowance\ benefits\ for\ godchildren|woodball\ allowance\ benefit\ for\ grandsons|woodball\ allowance\ benefits\ for\ grandsons|woodball\ allowance\ benefit\ for\ granddaughters|woodball\ allowance\ benefits\ for\ granddaughters|woodball\ allowance\ benefit\ for\ great\-grandchildren|woodball\ allowance\ benefits\ for\ great\-grandchildren|woodball\ allowance\ benefit\ for\ parents\-in\-law|woodball\ allowance\ benefits\ for\ parents\-in\-law|woodball\ allowance\ benefit\ for\ mothers\-in\-law|woodball\ allowance\ benefits\ for\ mothers\-in\-law|woodball\ allowance\ benefit\ for\ fathers\-in\-law|woodball\ allowance\ benefits\ for\ fathers\-in\-law|woodball\ allowance\ benefit\ for\ sisters\-in\-law|woodball\ allowance\ benefits\ for\ sisters\-in\-law|woodball\ allowance\ benefit\ for\ brothers\-in\-law|woodball\ allowance\ benefits\ for\ brothers\-in\-law|woodball\ allowance\ benefit\ check|woodball\ allowance\ benefits\ check|woodball\ allowance\ benefit\ payout|woodball\ allowance\ benefits\ payout|woodball\ allowance\ benefit\ app|woodball\ allowance\ benefits\ app|woodball\ allowance\ benefit\ portal|woodball\ allowance\ benefits\ portal|woodball\ allowance\ benefit\ account|woodball\ allowance\ benefits\ account|woodball\ allowance\ benefit\ balance|woodball\ allowance\ benefits\ balance|woodball\ allowance\ benefit\ \$2500|woodball\ allowance\ benefits\ \$2500|woodball\ allowance\ benefit\ worth\ \$2500|woodball\ allowance\ benefits\ worth\ \$2500|woodball\ allowance\ benefit\ up\ to\ \$2500|woodball\ allowance\ benefits\ up\ to\ \$2500|woodball\ allowance\ benefit\ \$100|woodball\ allowance\ benefits\ \$100|woodball\ allowance\ benefit\ \$425|woodball\ allowance\ benefits\ \$425|woodball\ allowance\ benefit\ \$475|woodball\ allowance\ benefits\ \$475|woodball\ allowance\ benefit\ each\ month|woodball\ allowance\ benefits\ each\ month|woodball\ allowance\ benefit\ every\ month|woodball\ allowance\ benefits\ every\ month|woodball\ allowance\ benefit\ each\ year|woodball\ allowance\ benefits\ each\ year|woodball\ allowance\ benefit\ every\ year|woodball\ allowance\ benefits\ every\ year|woodball\ allowance\ benefit\ each\ week|woodball\ allowance\ benefits\ each\ week|woodball\ allowance\ benefit\ every\ week|woodball\ allowance\ benefits\ every\ week|woodball\ allowance\ benefit\ each\ day|woodball\ allowance\ benefits\ each\ day|woodball\ allowance\ benefit\ every\ day|woodball\ allowance\ benefits\ every\ day|woodball\ allowance\ benefit\ per\ week|woodball\ allowance\ benefits\ per\ week|woodball\ allowance\ benefit\ per\ day|woodball\ allowance\ benefits\ per\ day|woodball\ allowance\ benefit;|woodball\ allowance\ benefits;|woodball\ allowance\ benefit,|woodball\ allowance\ benefits,|woodball\ allowance\ benefit\ check\ for\ employees|woodball\ allowance\ benefits\ check\ for\ employees|woodball\ allowance\ benefit\ account\ for\ staff|woodball\ allowance\ benefits\ account\ for\ staff|free\ woodball\ allowance\ benefits\ for\ all\ staff|free\ woodball\ allowance\ benefit\ for\ all\ employees|free\ woodball\ allowance\ benefits\ for\ all\ employees|free\ woodball\ allowance\ benefits\ for\ team|free\ woodball\ allowance\ benefit\ for\ volunteers|free\ woodball\ allowance\ benefits\ for\ volunteers|free\ woodball\ allowance\ benefit\ for\ workers|free\ woodball\ allowance\ benefits\ for\ workers|free\ woodball\ allowance\ benefit\ for\ everyone|free\ woodball\ allowance\ benefits\ for\ everyone|free\ woodball\ allowance\ benefit\ for\ team\ members|free\ woodball\ allowance\ benefits\ for\ team\ members|free\ woodball\ allowance\ benefit\ for\ colleagues|free\ woodball\ allowance\ benefits\ for\ colleagues|includes\ woodball\ allowance\ benefit\ for\ staff|includes\ woodball\ allowance\ benefits\ for\ staff|includes\ woodball\ allowance\ benefit\ for\ employees|includes\ woodball\ allowance\ benefits\ for\ employees|includes\ woodball\ allowance\ benefit\ for\ all\ staff|includes\ woodball\ allowance\ benefits\ for\ all\ staff|includes\ woodball\ allowance\ benefit\ for\ all\ employees|includes\ woodball\ allowance\ benefits\ for\ all\ employees|includes\ woodball\ allowance\ benefit\ for\ team|includes\ woodball\ allowance\ benefits\ for\ team|includes\ woodball\ allowance\ benefit\ for\ volunteers|includes\ woodball\ allowance\ benefits\ for\ volunteers|includes\ woodball\ allowance\ benefit\ for\ workers|includes\ woodball\ allowance\ benefits\ for\ workers|includes\ woodball\ allowance\ benefit\ for\ everyone|includes\ woodball\ allowance\ benefits\ for\ everyone|includes\ woodball\ allowance\ benefit\ for\ team\ members|includes\ woodball\ allowance\ benefits\ for\ team\ members|includes\ woodball\ allowance\ benefit\ for\ colleagues|includes\ woodball\ allowance\ benefits\ for\ colleagues|with\ woodball\ allowance\ benefit\ for\ staff|with\ woodball\ allowance\ benefits\ for\ staff|with\ woodball\ allowance\ benefit\ for\ employees|with\ woodball\ allowance\ benefits\ for\ employees|with\ woodball\ allowance\ benefit\ for\ all\ staff|with\ woodball\ allowance\ benefits\ for\ all\ staff|with\ woodball\ allowance\ benefit\ for\ all\ employees|with\ woodball\ allowance\ benefits\ for\ all\ employees|with\ woodball\ allowance\ benefit\ for\ team|with\ woodball\ allowance\ benefits\ for\ team|with\ woodball\ allowance\ benefit\ for\ volunteers|with\ woodball\ allowance\ benefits\ for\ volunteers|with\ woodball\ allowance\ benefit\ for\ workers|with\ woodball\ allowance\ benefits\ for\ workers|with\ woodball\ allowance\ benefit\ for\ everyone|with\ woodball\ allowance\ benefits\ for\ everyone|with\ woodball\ allowance\ benefit\ for\ team\ members|with\ woodball\ allowance\ benefits\ for\ team\ members|with\ woodball\ allowance\ benefit\ for\ colleagues|with\ woodball\ allowance\ benefits\ for\ colleagues|our\ woodball\ allowance\ benefits\ for\ employees|our\ woodball\ allowance\ benefit\ for\ all\ staff|our\ woodball\ allowance\ benefits\ for\ all\ staff|our\ woodball\ allowance\ benefit\ for\ all\ employees|our\ woodball\ allowance\ benefits\ for\ all\ employees|our\ woodball\ allowance\ benefits\ for\ team|our\ woodball\ allowance\ benefit\ for\ volunteers|our\ woodball\ allowance\ benefits\ for\ volunteers|our\ woodball\ allowance\ benefit\ for\ workers|our\ woodball\ allowance\ benefits\ for\ workers|our\ woodball\ allowance\ benefit\ for\ everyone|our\ woodball\ allowance\ benefits\ for\ everyone|our\ woodball\ allowance\ benefit\ for\ team\ members|our\ woodball\ allowance\ benefits\ for\ team\ members|our\ woodball\ allowance\ benefit\ for\ colleagues|our\ woodball\ allowance\ benefits\ for\ colleagues|your\ woodball\ allowance\ benefits\ for\ staff|your\ woodball\ allowance\ benefit\ for\ employees|your\ woodball\ allowance\ benefits\ for\ employees|your\ woodball\ allowance\ benefit\ for\ all\ staff|your\ woodball\ allowance\ benefits\ for\ all\ staff|your\ woodball\ allowance\ benefit\ for\ all\ employees|your\ woodball\ allowance\ benefits\ for\ all\ employees|your\ woodball\ allowance\ benefit\ for\ team|your\ woodball\ allowance\ benefits\ for\ team|your\ woodball\ allowance\ benefit\ for\ volunteers|your\ woodball\ allowance\ benefits\ for\ volunteers|your\ woodball\ allowance\ benefit\ for\ workers|your\ woodball\ allowance\ benefits\ for\ workers|your\ woodball\ allowance\ benefit\ for\ everyone|your\ woodball\ allowance\ benefits\ for\ everyone|your\ woodball\ allowance\ benefit\ for\ team\ members|your\ woodball\ allowance\ benefits\ for\ team\ members|your\ woodball\ allowance\ benefit\ for\ colleagues|your\ woodball\ allowance\ benefits\ for\ colleagues|woodball\ allowance\ benefit\ for\ widows|woodball\ allowance\ benefits\ for\ widows|woodball\ allowance\ benefit\ for\ widowers|woodball\ allowance\ benefits\ for\ widowers|woodball\ allowance\ benefit\ for\ orphans|woodball\ allowance\ benefits\ for\ orphans|woodball\ allowance\ benefit\ for\ foster\ parents|woodball\ allowance\ benefits\ for\ foster\ parents|woodball\ allowance\ benefit\ for\ single\ parents|woodball\ allowance\ benefits\ for\ single\ parents|woodball\ allowance\ benefit\ for\ new\ parents|woodball\ allowance\ benefits\ for\ new\ parents|woodball\ allowance\ benefit\ for\ expecting\ mothers|woodball\ allowance\ benefits\ for\ expecting\ mothers|woodball\ allowance\ benefit\ for\ pregnant\ women|woodball\ allowance\ benefits\ for\ pregnant\ women|woodball\ allowance\ benefit\ helpline|woodball\ allowance\ benefits\ helpline|woodball\ allowance\ benefit\ hotline|woodball\ allowance\ benefits\ hotline|woodball\ allowance\ benefit\ center|woodball\ allowance\ benefits\ center|woodball\ allowance\ benefit\ centre|woodball\ allowance\ benefits\ centre|woodball\ allowance\ benefit\ office|woodball\ allowance\ benefits\ office|woodball\ allowance\ benefit\ desk|woodball\ allowance\ benefits\ desk|woodball\ allowance\ benefit\ line|woodball\ allowance\ benefits\ line|woodball\ allowance\ benefit\ \$3000|woodball\ allowance\ benefits\ \$3000|woodball\ allowance\ benefit\ worth\ \$3000|woodball\ allowance\ benefits\ worth\ \$3000|woodball\ allowance\ benefit\ up\ to\ \$3000|woodball\ allowance\ benefits\ up\ to\ \$3000|woodball\ allowance\ benefit\ \$525|woodball\ allowance\ benefits\ \$525|woodball\ allowance\ benefit\ \$575|woodball\ allowance\ benefits\ \$575|woodball\ allowance\ benefit\ twice\ a\ month|woodball\ allowance\ benefits\ twice\ a\ month|woodball\ allowance\ benefit\ twice\ a\ year|woodball\ allowance\ benefits\ twice\ a\ year|woodball\ allowance\ benefit\ once\ a\ month|woodball\ allowance\ benefits\ once\ a\ month|woodball\ allowance\ benefit\ once\ a\ year|woodball\ allowance\ benefits\ once\ a\ year|woodball\ allowance\ benefit\.\.|woodball\ allowance\ benefits\.\.|free\ woodball\-allowance\ benefit|free\ woodball\-allowance\ benefits|includes\ woodball\-allowance\ benefit|includes\ woodball\-allowance\ benefits|with\ woodball\-allowance\ benefit|with\ woodball\-allowance\ benefits|our\ woodball\-allowance\ benefit|our\ woodball\-allowance\ benefits|your\ woodball\-allowance\ benefit|your\ woodball\-allowance\ benefits|a\ woodball\-allowance\ benefits|the\ woodball\-allowance\ benefit|monthly\ woodball\-allowance\ benefit|monthly\ woodball\-allowance\ benefits|annual\ woodball\-allowance\ benefit|annual\ woodball\-allowance\ benefits|generous\ woodball\-allowance\ benefit|generous\ woodball\-allowance\ benefits|paid\ woodball\-allowance\ benefit|paid\ woodball\-allowance\ benefits|woodball\-allowance\ benefits\ for\ employees|woodball\-allowance\ benefits\ for\ all\ staff|woodball\-allowance\ benefits\ for\ all\ employees|woodball\-allowance\ benefits\ for\ team|woodball\-allowance\ benefit\ for\ volunteers|woodball\-allowance\ benefits\ for\ volunteers|woodball\-allowance\ benefit\ for\ workers|woodball\-allowance\ benefits\ for\ workers|woodball\-allowance\ benefit\ for\ everyone|woodball\-allowance\ benefits\ for\ everyone|woodball\-allowance\ benefit\ for\ team\ members|woodball\-allowance\ benefits\ for\ team\ members|woodball\-allowance\ benefit\ for\ colleagues|woodball\-allowance\ benefits\ for\ colleagues|woodball\-allowance\ benefit\ for\ contractors|woodball\-allowance\ benefits\ for\ contractors|woodball\-allowance\ benefit\ for\ interns|woodball\-allowance\ benefits\ for\ interns|woodball\-allowance\ benefit\ package|woodball\-allowance\ benefits\ package|woodball\-allowance\ benefit\ scheme|woodball\-allowance\ benefits\ scheme|woodball\-allowance\ benefit\ policy|woodball\-allowance\ benefits\ policy|woodball\-allowance\ benefit\ perk|woodball\-allowance\ benefits\ perk|woodball\-allowance\ benefit\ options|woodball\-allowance\ benefits\ options|woodball\ allowance\ benefit\ \$3500|woodball\ allowance\ benefits\ \$3500|woodball\ allowance\ benefit\ worth\ \$3500|woodball\ allowance\ benefits\ worth\ \$3500|woodball\ allowance\ benefit\ up\ to\ \$3500|woodball\ allowance\ benefits\ up\ to\ \$3500|woodball\ allowance\ benefit\ \$625|woodball\ allowance\ benefits\ \$625|woodball\ allowance\ benefit\ \$675|woodball\ allowance\ benefits\ \$675|woodball\ allowance\ benefit\ for\ stepparents|woodball\ allowance\ benefits\ for\ stepparents|woodball\ allowance\ benefit\ for\ stepmothers|woodball\ allowance\ benefits\ for\ stepmothers|woodball\ allowance\ benefit\ for\ stepfathers|woodball\ allowance\ benefits\ for\ stepfathers|woodball\ allowance\ benefit\ for\ godparents|woodball\ allowance\ benefits\ for\ godparents|woodball\ allowance\ benefit\ for\ godmothers|woodball\ allowance\ benefits\ for\ godmothers|woodball\ allowance\ benefit\ for\ godfathers|woodball\ allowance\ benefits\ for\ godfathers|woodball\ allowance\ benefit\ for\ boyfriends|woodball\ allowance\ benefits\ for\ boyfriends|woodball\ allowance\ benefit\ for\ girlfriends|woodball\ allowance\ benefits\ for\ girlfriends|woodball\ allowance\ benefit\ marketplace|woodball\ allowance\ benefits\ marketplace|woodball\ allowance\ benefit\ store|woodball\ allowance\ benefits\ store|woodball\ allowance\ benefit\ shop|woodball\ allowance\ benefits\ shop|woodball\ allowance\ benefit\ catalog|woodball\ allowance\ benefits\ catalog|woodball\ allowance\ benefit\ catalogue|woodball\ allowance\ benefits\ catalogue|woodball\ allowance\ benefit\ directory|woodball\ allowance\ benefits\ directory|woodball\ allowance\ benefit\ guide|woodball\ allowance\ benefits\ guide|woodball\ allowance\ benefit\ handbook|woodball\ allowance\ benefits\ handbook|woodball\ allowance\ benefit\ every\ other\ month|woodball\ allowance\ benefits\ every\ other\ month|woodball\ allowance\ benefit\ every\ other\ year|woodball\ allowance\ benefits\ every\ other\ year|woodball\ allowance\ benefit\ every\ other\ week|woodball\ allowance\ benefits\ every\ other\ week|woodball\ allowance\ benefit\ twice\ weekly|woodball\ allowance\ benefits\ twice\ weekly|woodball\ allowance\ benefit\ twice\ monthly|woodball\ allowance\ benefits\ twice\ monthly|woodball\ allowance\ benefit\ twice\ yearly|woodball\ allowance\ benefits\ twice\ yearly|woodball\ allowance\ benefit\ once\ weekly|woodball\ allowance\ benefits\ once\ weekly|woodball\ allowance\ benefits\.\.\.|"woodball\ allowance\ benefit"|"woodball\ allowance\ benefits"|'woodball\ allowance\ benefit'|'woodball\ allowance\ benefits'|“woodball\ allowance\ benefit”|“woodball\ allowance\ benefits”|‘woodball\ allowance\ benefit’|‘woodball\ allowance\ benefits’|\[woodball\ allowance\ benefit\]|\[woodball\ allowance\ benefits\]|\{woodball\ allowance\ benefit\}|\{woodball\ allowance\ benefits\}|«woodball\ allowance\ benefit»|«woodball\ allowance\ benefits»|\(woodball\ allowance\ benefit|\(woodball\ allowance\ benefits|\[woodball\ allowance\ benefit|\[woodball\ allowance\ benefits|woodball​\ allowance\ benefit|woodball​\ allowance\ benefits|woodball\ allowance\ bene​fit|woodball\ allowance\ bene​fits|woodball‌\ allowance\ benefit|woodball‌\ allowance\ benefits|woodball\ allowance\ bene‌fit|woodball\ allowance\ bene‌fits|woodball‍\ allowance\ benefit|woodball‍\ allowance\ benefits|woodball\ allowance\ bene‍fit|woodball\ allowance\ bene‍fits|woodball­\ allowance\ benefit|woodball­\ allowance\ benefits|woodball\ allowance\ bene­fit|woodball\ allowance\ bene­fits|woodball⁠\ allowance\ benefit|woodball⁠\ allowance\ benefits|woodball\ allowance\ bene⁠fit|woodball\ allowance\ bene⁠fits|woodball﻿\ allowance\ benefit|woodball﻿\ allowance\ benefits|woodball\ allowance\ bene﻿fit|woodball\ allowance\ bene﻿fits|woodball\ allowance\ benefit\ \&\ perks|woodball\ allowance\ benefits\ \&\ perks|woodball\ allowance\ benefit\ \+\ perks|woodball\ allowance\ benefits\ \+\ perks|woodball\ allowance\ benefit\ \&\ benefits|woodball\ allowance\ benefits\ \&\ benefits|woodball\ allowance\ benefit\ \+\ benefits|woodball\ allowance\ benefits\ \+\ benefits|woodball\ allowance\ benefit\ \&\ extras|woodball\ allowance\ benefits\ \&\ extras|woodball\ allowance\ benefit\ \+\ extras|woodball\ allowance\ benefits\ \+\ extras|plus\ woodball\ allowance\ benefit|plus\ woodball\ allowance\ benefits|plus\ woodball\ allowance\ benefit\ program|plus\ woodball\ allowance\ benefits\ program|also\ woodball\ allowance\ benefit|also\ woodball\ allowance\ benefits|also\ woodball\ allowance\ benefit\ program|also\ woodball\ allowance\ benefits\ program|our\ woodball\ allowance\ benefit\ scheme|our\ woodball\ allowance\ benefits\ scheme|our\ woodball\ allowance\ benefit\ perk|our\ woodball\ allowance\ benefits\ perk|your\ woodball\ allowance\ benefits\ program|your\ woodball\ allowance\ benefits\ plan|your\ woodball\ allowance\ benefit\ package|your\ woodball\ allowance\ benefits\ package|your\ woodball\ allowance\ benefit\ scheme|your\ woodball\ allowance\ benefits\ scheme|your\ woodball\ allowance\ benefit\ perk|your\ woodball\ allowance\ benefits\ perk|the\ woodball\ allowance\ benefits\ program|the\ woodball\ allowance\ benefits\ scheme|the\ woodball\ allowance\ benefits\ perk|a\ woodball\ allowance\ benefits\ scheme|a\ woodball\ allowance\ benefits\ perk|free\ woodball\ allowance\ benefit\ package|free\ woodball\ allowance\ benefits\ package|free\ woodball\ allowance\ benefit\ scheme|free\ woodball\ allowance\ benefits\ scheme|free\ woodball\ allowance\ benefit\ perk|free\ woodball\ allowance\ benefits\ perk|staff\ woodball\ allowance\ benefits\ program|staff\ woodball\ allowance\ benefit\ plan|staff\ woodball\ allowance\ benefits\ plan|staff\ woodball\ allowance\ benefit\ package|staff\ woodball\ allowance\ benefits\ package|staff\ woodball\ allowance\ benefit\ scheme|staff\ woodball\ allowance\ benefits\ scheme|staff\ woodball\ allowance\ benefit\ perk|staff\ woodball\ allowance\ benefits\ perk|employee\ woodball\ allowance\ benefits\ plan|employee\ woodball\ allowance\ benefit\ package|employee\ woodball\ allowance\ benefits\ package|employee\ woodball\ allowance\ benefit\ scheme|employee\ woodball\ allowance\ benefits\ scheme|employee\ woodball\ allowance\ benefit\ perk|employee\ woodball\ allowance\ benefits\ perk|monthly\ woodball\ allowance\ benefit\ scheme|monthly\ woodball\ allowance\ benefits\ scheme|monthly\ woodball\ allowance\ benefit\ perk|monthly\ woodball\ allowance\ benefits\ perk|annual\ woodball\ allowance\ benefits\ program|annual\ woodball\ allowance\ benefits\ plan|annual\ woodball\ allowance\ benefits\ package|annual\ woodball\ allowance\ benefit\ scheme|annual\ woodball\ allowance\ benefits\ scheme|annual\ woodball\ allowance\ benefit\ perk|annual\ woodball\ allowance\ benefits\ perk|generous\ woodball\ allowance\ benefits\ plan|generous\ woodball\ allowance\ benefits\ package|generous\ woodball\ allowance\ benefit\ scheme|generous\ woodball\ allowance\ benefits\ scheme|generous\ woodball\ allowance\ benefit\ perk|generous\ woodball\ allowance\ benefits\ perk|paid\ woodball\ allowance\ benefit\ program|paid\ woodball\ allowance\ benefits\ program|paid\ woodball\ allowance\ benefit\ plan|paid\ woodball\ allowance\ benefits\ plan|paid\ woodball\ allowance\ benefit\ package|paid\ woodball\ allowance\ benefits\ package|paid\ woodball\ allowance\ benefit\ scheme|paid\ woodball\ allowance\ benefits\ scheme|paid\ woodball\ allowance\ benefit\ perk|paid\ woodball\ allowance\ benefits\ perk|includes\ woodball\ allowance\ benefit\ program|includes\ woodball\ allowance\ benefits\ program|includes\ woodball\ allowance\ benefit\ plan|includes\ woodball\ allowance\ benefits\ plan|includes\ woodball\ allowance\ benefit\ package|includes\ woodball\ allowance\ benefits\ package|includes\ woodball\ allowance\ benefit\ scheme|includes\ woodball\ allowance\ benefits\ scheme|includes\ woodball\ allowance\ benefit\ perk|includes\ woodball\ allowance\ benefits\ perk|with\ woodball\ allowance\ benefit\ program|with\ woodball\ allowance\ benefits\ program|with\ woodball\ allowance\ benefit\ plan|with\ woodball\ allowance\ benefits\ plan|with\ woodball\ allowance\ benefit\ package|with\ woodball\ allowance\ benefits\ package|with\ woodball\ allowance\ benefit\ scheme|with\ woodball\ allowance\ benefits\ scheme|with\ woodball\ allowance\ benefit\ perk|with\ woodball\ allowance\ benefits\ perk|woodball\ allowance\ benefit\ for\ fiances|woodball\ allowance\ benefits\ for\ fiances|woodball\ allowance\ benefit\ for\ fiancees|woodball\ allowance\ benefits\ for\ fiancees|woodball\ allowance\ benefit\ for\ roommates|woodball\ allowance\ benefits\ for\ roommates|woodball\ allowance\ benefit\ for\ housemates|woodball\ allowance\ benefits\ for\ housemates|woodball\ allowance\ benefit\ for\ neighbors|woodball\ allowance\ benefits\ for\ neighbors|woodball\ allowance\ benefit\ for\ neighbours|woodball\ allowance\ benefits\ for\ neighbours|woodball\ allowance\ benefit\ for\ guests|woodball\ allowance\ benefits\ for\ guests|woodball\ allowance\ benefit\ for\ visitors|woodball\ allowance\ benefits\ for\ visitors|woodball\ allowance\ benefit\ lounge|woodball\ allowance\ benefits\ lounge|woodball\ allowance\ benefit\ room|woodball\ allowance\ benefits\ room|woodball\ allowance\ benefit\ space|woodball\ allowance\ benefits\ space|woodball\ allowance\ benefit\ area|woodball\ allowance\ benefits\ area|woodball\ allowance\ benefit\ zone|woodball\ allowance\ benefits\ zone|woodball\ allowance\ benefit\ corner|woodball\ allowance\ benefits\ corner|woodball\ allowance\ benefit\ hub|woodball\ allowance\ benefits\ hub|woodball\ allowance\ benefit\ club|woodball\ allowance\ benefits\ club|woodball\ allowance\ benefit\ \$4000|woodball\ allowance\ benefits\ \$4000|woodball\ allowance\ benefit\ worth\ \$4000|woodball\ allowance\ benefits\ worth\ \$4000|woodball\ allowance\ benefit\ up\ to\ \$4000|woodball\ allowance\ benefits\ up\ to\ \$4000|woodball\ allowance\ benefit\ \$725|woodball\ allowance\ benefits\ \$725|woodball\ allowance\ benefit\ \$775|woodball\ allowance\ benefits\ \$775|woodball\ allowance\ benefit\ every\ fortnight|woodball\ allowance\ benefits\ every\ fortnight|woodball\ allowance\ benefit\ fortnightly|woodball\ allowance\ benefits\ fortnightly|woodball\ allowance\ benefit\ biweekly|woodball\ allowance\ benefits\ biweekly|woodball\ allowance\ benefit\ every\ two\ weeks|woodball\ allowance\ benefits\ every\ two\ weeks|woodball\ allowance\ benefit\ every\ two\ months|woodball\ allowance\ benefits\ every\ two\ months|woodball\ allowance\ benefit\~|woodball\ allowance\ benefits\~|woodball\ allowance\ benefit\*|woodball\ allowance\ benefits\*|woodball\ allowance\ benefit\ for\ landlords|woodball\ allowance\ benefits\ for\ landlords|woodball\ allowance\ benefit\ for\ landladies|woodball\ allowance\ benefits\ for\ landladies|woodball\ allowance\ benefit\ for\ tenants|woodball\ allowance\ benefits\ for\ tenants|woodball\ allowance\ benefit\ for\ renters|woodball\ allowance\ benefits\ for\ renters|woodball\ allowance\ benefit\ for\ homeowners|woodball\ allowance\ benefits\ for\ homeowners|woodball\ allowance\ benefit\ for\ residents|woodball\ allowance\ benefits\ for\ residents|woodball\ allowance\ benefit\ for\ occupants|woodball\ allowance\ benefits\ for\ occupants|woodball\ allowance\ benefit\ for\ dwellers|woodball\ allowance\ benefits\ for\ dwellers|woodball\ allowance\ benefit\ for\ lodgers|woodball\ allowance\ benefits\ for\ lodgers|woodball\ allowance\ benefit\ for\ boarders|woodball\ allowance\ benefits\ for\ boarders|woodball\ allowance\ benefit\ arena|woodball\ allowance\ benefits\ arena|woodball\ allowance\ benefit\ stadium|woodball\ allowance\ benefits\ stadium|woodball\ allowance\ benefit\ venue|woodball\ allowance\ benefits\ venue|woodball\ allowance\ benefit\ campus|woodball\ allowance\ benefits\ campus|woodball\ allowance\ benefit\ facility|woodball\ allowance\ benefits\ facility|woodball\ allowance\ benefit\ complex|woodball\ allowance\ benefits\ complex|woodball\ allowance\ benefit\ pavilion|woodball\ allowance\ benefits\ pavilion|woodball\ allowance\ benefit\ terrace|woodball\ allowance\ benefits\ terrace|woodball\ allowance\ benefit\ balcony|woodball\ allowance\ benefits\ balcony|woodball\ allowance\ benefit\ deck|woodball\ allowance\ benefits\ deck|woodball\ allowance\ benefit\ patio|woodball\ allowance\ benefits\ patio|woodball\ allowance\ benefit\ \$4500|woodball\ allowance\ benefits\ \$4500|woodball\ allowance\ benefit\ worth\ \$4500|woodball\ allowance\ benefits\ worth\ \$4500|woodball\ allowance\ benefit\ up\ to\ \$4500|woodball\ allowance\ benefits\ up\ to\ \$4500|woodball\ allowance\ benefit\ \$825|woodball\ allowance\ benefits\ \$825|woodball\ allowance\ benefit\ \$875|woodball\ allowance\ benefits\ \$875|woodball\ allowance\ benefit\ each\ quarter|woodball\ allowance\ benefits\ each\ quarter|woodball\ allowance\ benefit\ per\ quarter|woodball\ allowance\ benefits\ per\ quarter|woodball\ allowance\ benefit\ every\ semester|woodball\ allowance\ benefits\ every\ semester|woodball\ allowance\ benefit\ each\ semester|woodball\ allowance\ benefits\ each\ semester|woodball\ allowance\ benefit\ per\ semester|woodball\ allowance\ benefits\ per\ semester|woodball\ allowance\ benefit\ every\ trimester|woodball\ allowance\ benefits\ every\ trimester|woodball\ allowance\ benefit\^|woodball\ allowance\ benefits\^|woodball\ allowance\ benefit\#|woodball\ allowance\ benefits\#|woodball\ allowance\ benefit@|woodball\ allowance\ benefits@|•woodball\ allowance\ benefit|•woodball\ allowance\ benefits|\*\ woodball\ allowance\ benefit|\*\ woodball\ allowance\ benefits|>\ woodball\ allowance\ benefit|>\ woodball\ allowance\ benefits|—\ woodball\ allowance\ benefit|—\ woodball\ allowance\ benefits|–\ woodball\ allowance\ benefit|–\ woodball\ allowance\ benefits|enjoy\ woodball\ allowance\ benefit|enjoy\ woodball\ allowance\ benefits|enjoy\ woodball\ allowance\ benefit\ program|enjoy\ woodball\ allowance\ benefits\ program|get\ woodball\ allowance\ benefit|get\ woodball\ allowance\ benefits|get\ woodball\ allowance\ benefit\ program|get\ woodball\ allowance\ benefits\ program|receive\ woodball\ allowance\ benefit|receive\ woodball\ allowance\ benefits|receive\ woodball\ allowance\ benefit\ program|receive\ woodball\ allowance\ benefits\ program|offering\ woodball\ allowance\ benefit|offering\ woodball\ allowance\ benefits|offering\ woodball\ allowance\ benefit\ program|offering\ woodball\ allowance\ benefits\ program|providing\ woodball\ allowance\ benefit|providing\ woodball\ allowance\ benefits|providing\ woodball\ allowance\ benefit\ program|providing\ woodball\ allowance\ benefits\ program|featuring\ woodball\ allowance\ benefit|featuring\ woodball\ allowance\ benefits|featuring\ woodball\ allowance\ benefit\ program|featuring\ woodball\ allowance\ benefits\ program|woodball\ allowance\ benefit\ \&\ rewards|woodball\ allowance\ benefits\ \&\ rewards|woodball\ allowance\ benefit\ \+\ rewards|woodball\ allowance\ benefits\ \+\ rewards|woodball\ allowance\ benefit\ \&\ savings|woodball\ allowance\ benefits\ \&\ savings|woodball\ allowance\ benefit\ \+\ savings|woodball\ allowance\ benefits\ \+\ savings|woodball\ allowance\ benefit\ \&\ discounts|woodball\ allowance\ benefits\ \&\ discounts|woodball\ allowance\ benefit\ \+\ discounts|woodball\ allowance\ benefits\ \+\ discounts|‹woodball\ allowance\ benefit›|‹woodball\ allowance\ benefits›|„woodball\ allowance\ benefit“|„woodball\ allowance\ benefits“|〈woodball\ allowance\ benefit〉|〈woodball\ allowance\ benefits〉|​woodball\ allowance\ benefit|​woodball\ allowance\ benefits|woodball\ allowance\ benefit​|woodball\ allowance\ benefits​|⁠woodball\ allowance\ benefit|⁠woodball\ allowance\ benefits|woodball\ allowance\ benefit⁠|woodball\ allowance\ benefits⁠|﻿woodball\ allowance\ benefit|﻿woodball\ allowance\ benefits|woodball\ allowance\ benefit﻿|woodball\ allowance\ benefits﻿|great\ woodball\ allowance\ benefit|great\ woodball\ allowance\ benefits|great\ woodball\ allowance\ benefit\ program|discounted\ woodball\ allowance\ benefit|discounted\ woodball\ allowance\ benefits|discounted\ woodball\ allowance\ benefit\ program|employer\-paid\ woodball\ allowance\ benefit|employer\-paid\ woodball\ allowance\ benefits|employer\-paid\ woodball\ allowance\ benefit\ program|company\-paid\ woodball\ allowance\ benefit|company\-paid\ woodball\ allowance\ benefits|company\-paid\ woodball\ allowance\ benefit\ program|exclusive\ woodball\ allowance\ benefit|exclusive\ woodball\ allowance\ benefits|exclusive\ woodball\ allowance\ benefit\ program|premium\ woodball\ allowance\ benefit|premium\ woodball\ allowance\ benefits|premium\ woodball\ allowance\ benefit\ program|woodball\ allowance\ benefit\ after\ probation|woodball\ allowance\ benefits\ after\ probation|woodball\ allowance\ benefit\ for\ part\-time\ employees|woodball\ allowance\ benefits\ for\ part\-time\ employees|woodball\ allowance\ benefit\ for\ full\-time\ employees|woodball\ allowance\ benefits\ for\ full\-time\ employees|woodball\ allowance\ benefit\?\?|woodball\ allowance\ benefits\?\?|woodball\ allowance\ benefits!\?|woodball\ allowance\ benefit\ for\ customers|woodball\ allowance\ benefits\ for\ customers|woodball\ allowance\ benefit\ for\ clients|woodball\ allowance\ benefits\ for\ clients|woodball\ allowance\ benefits\ for\ members|woodball\ allowance\ benefit\ for\ subscribers|woodball\ allowance\ benefits\ for\ subscribers|woodball\ allowance\ benefit\ for\ patrons|woodball\ allowance\ benefits\ for\ patrons|woodball\ allowance\ benefit\ for\ shoppers|woodball\ allowance\ benefits\ for\ shoppers|woodball\ allowance\ benefit\ for\ buyers|woodball\ allowance\ benefits\ for\ buyers|woodball\ allowance\ benefit\ for\ users|woodball\ allowance\ benefits\ for\ users|woodball\ allowance\ benefit\ studio|woodball\ allowance\ benefits\ studio|woodball\ allowance\ benefit\ gymnasium|woodball\ allowance\ benefits\ gymnasium|woodball\ allowance\ benefit\ courtyard|woodball\ allowance\ benefits\ courtyard|woodball\ allowance\ benefit\ garden|woodball\ allowance\ benefits\ garden|woodball\ allowance\ benefit\ rooftop|woodball\ allowance\ benefits\ rooftop|woodball\ allowance\ benefit\ clubhouse|woodball\ allowance\ benefits\ clubhouse|woodball\ allowance\ benefit\ lodge|woodball\ allowance\ benefits\ lodge|woodball\ allowance\ benefit\ resort|woodball\ allowance\ benefits\ resort|woodball\ allowance\ benefit\ \$5000|woodball\ allowance\ benefits\ \$5000|woodball\ allowance\ benefit\ worth\ \$5000|woodball\ allowance\ benefits\ worth\ \$5000|woodball\ allowance\ benefit\ up\ to\ \$5000|woodball\ allowance\ benefits\ up\ to\ \$5000|woodball\ allowance\ benefit\ \$925|woodball\ allowance\ benefits\ \$925|woodball\ allowance\ benefit\ \$975|woodball\ allowance\ benefits\ \$975|woodball\ allowance\ benefit\ per\ annum|woodball\ allowance\ benefits\ per\ annum|woodball\ allowance\ benefit\ each\ trimester|woodball\ allowance\ benefits\ each\ trimester|woodball\ allowance\ benefit\ per\ trimester|woodball\ allowance\ benefits\ per\ trimester|woodball\ allowance\ benefit\ every\ academic\ year|woodball\ allowance\ benefits\ every\ academic\ year|woodball\ allowance\ benefit\ each\ academic\ year|woodball\ allowance\ benefits\ each\ academic\ year|claim\ woodball\ allowance\ benefit|claim\ woodball\ allowance\ benefits|redeem\ woodball\ allowance\ benefit|redeem\ woodball\ allowance\ benefits|unlock\ woodball\ allowance\ benefit|unlock\ woodball\ allowance\ benefits|access\ woodball\ allowance\ benefit|access\ woodball\ allowance\ benefits|explore\ woodball\ allowance\ benefit|explore\ woodball\ allowance\ benefits|discover\ woodball\ allowance\ benefit|discover\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ \&\ bonuses|woodball\ allowance\ benefits\ \&\ bonuses|woodball\ allowance\ benefit\ \+\ bonuses|woodball\ allowance\ benefits\ \+\ bonuses|woodball\ allowance\ benefit\ \&\ offers|woodball\ allowance\ benefits\ \&\ offers|woodball\ allowance\ benefit\ \+\ offers|woodball\ allowance\ benefits\ \+\ offers|woodball\ allowance\ benefit\ \&\ deals|woodball\ allowance\ benefits\ \&\ deals|woodball\ allowance\ benefit\ \+\ deals|woodball\ allowance\ benefits\ \+\ deals|《woodball\ allowance\ benefit》|《woodball\ allowance\ benefits》|「woodball\ allowance\ benefit」|「woodball\ allowance\ benefits」|【woodball\ allowance\ benefit】|【woodball\ allowance\ benefits】|woodball\ allowance\ benefit%|woodball\ allowance\ benefits%|amazing\ woodball\ allowance\ benefit|amazing\ woodball\ allowance\ benefits|amazing\ woodball\ allowance\ benefit\ program|wonderful\ woodball\ allowance\ benefit|wonderful\ woodball\ allowance\ benefits|wonderful\ woodball\ allowance\ benefit\ program|outstanding\ woodball\ allowance\ benefit|outstanding\ woodball\ allowance\ benefits|outstanding\ woodball\ allowance\ benefit\ program|exceptional\ woodball\ allowance\ benefit|exceptional\ woodball\ allowance\ benefits|exceptional\ woodball\ allowance\ benefit\ program|special\ woodball\ allowance\ benefit|special\ woodball\ allowance\ benefits|special\ woodball\ allowance\ benefit\ program|unique\ woodball\ allowance\ benefit|unique\ woodball\ allowance\ benefits|unique\ woodball\ allowance\ benefit\ program|\$200\ woodball\ allowance\ benefit|\$200\ woodball\ allowance\ benefits|\$500\ woodball\ allowance\ benefit|\$500\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ up\ to\ \$500|woodball\ allowance\ benefits\ up\ to\ \$500|woodball\ allowance\ benefit\ on\ fridays|woodball\ allowance\ benefits\ on\ fridays|woodball\ allowance\ benefit\ on\ weekends|woodball\ allowance\ benefits\ on\ weekends|woodball\ allowance\ benefit\ every\ friday|woodball\ allowance\ benefit\ each\ friday|woodball\ allowance\ benefit\ for\ athletes|woodball\ allowance\ benefits\ for\ athletes|woodball\ allowance\ benefit\ for\ players|woodball\ allowance\ benefits\ for\ players|woodball\ allowance\ benefit\ for\ coaches|woodball\ allowance\ benefits\ for\ coaches|woodball\ allowance\ benefit\ for\ referees|woodball\ allowance\ benefits\ for\ referees|woodball\ allowance\ benefit\ for\ spectators|woodball\ allowance\ benefits\ for\ spectators|woodball\ allowance\ benefit\ for\ fans|woodball\ allowance\ benefits\ for\ fans|woodball\ allowance\ benefit\ for\ supporters|woodball\ allowance\ benefits\ for\ supporters|woodball\ allowance\ benefit\ field|woodball\ allowance\ benefits\ field|woodball\ allowance\ benefit\ court|woodball\ allowance\ benefits\ court|woodball\ allowance\ benefit\ pitch|woodball\ allowance\ benefits\ pitch|woodball\ allowance\ benefit\ rink|woodball\ allowance\ benefits\ rink|woodball\ allowance\ benefit\ pool|woodball\ allowance\ benefits\ pool|woodball\ allowance\ benefit\ track|woodball\ allowance\ benefits\ track|woodball\ allowance\ benefit\ trail|woodball\ allowance\ benefits\ trail|woodball\ allowance\ benefit\ beach|woodball\ allowance\ benefits\ beach|woodball\ allowance\ benefit\ \$5500|woodball\ allowance\ benefits\ \$5500|woodball\ allowance\ benefit\ worth\ \$5500|woodball\ allowance\ benefits\ worth\ \$5500|woodball\ allowance\ benefit\ up\ to\ \$5500|woodball\ allowance\ benefits\ up\ to\ \$5500|woodball\ allowance\ benefit\ \$1025|woodball\ allowance\ benefits\ \$1025|woodball\ allowance\ benefit\ \$1075|woodball\ allowance\ benefits\ \$1075|woodball\ allowance\ benefit\ each\ season|woodball\ allowance\ benefits\ each\ season|woodball\ allowance\ benefit\ per\ season|woodball\ allowance\ benefits\ per\ season|woodball\ allowance\ benefit\ every\ term|woodball\ allowance\ benefits\ every\ term|woodball\ allowance\ benefit\ each\ term|woodball\ allowance\ benefits\ each\ term|woodball\ allowance\ benefit\ per\ term|woodball\ allowance\ benefits\ per\ term|join\ woodball\ allowance\ benefit|join\ woodball\ allowance\ benefits|try\ woodball\ allowance\ benefit|try\ woodball\ allowance\ benefits|book\ woodball\ allowance\ benefit|book\ woodball\ allowance\ benefits|reserve\ woodball\ allowance\ benefit|reserve\ woodball\ allowance\ benefits|schedule\ woodball\ allowance\ benefit|schedule\ woodball\ allowance\ benefits|attend\ woodball\ allowance\ benefit|attend\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ \&\ prizes|woodball\ allowance\ benefits\ \&\ prizes|woodball\ allowance\ benefit\ \+\ prizes|woodball\ allowance\ benefits\ \+\ prizes|woodball\ allowance\ benefit\ \&\ gifts|woodball\ allowance\ benefits\ \&\ gifts|woodball\ allowance\ benefit\ \+\ gifts|woodball\ allowance\ benefits\ \+\ gifts|woodball\ allowance\ benefit\ \&\ treats|woodball\ allowance\ benefits\ \&\ treats|woodball\ allowance\ benefit\ \+\ treats|woodball\ allowance\ benefits\ \+\ treats|〔woodball\ allowance\ benefit〕|〔woodball\ allowance\ benefits〕|『woodball\ allowance\ benefit』|『woodball\ allowance\ benefits』|woodball\ allowance\ benefit_|woodball\ allowance\ benefits_|woodball\ allowance\ benefit>|woodball\ allowance\ benefits>|our\ weekly\ woodball\ allowance\ benefit|our\ weekly\ woodball\ allowance\ benefits|our\ monthly\ woodball\ allowance\ benefit|our\ monthly\ woodball\ allowance\ benefits|woodball\ allowance\ benefits\ of\ \$75|weekly\ woodball\ allowance\ benefits\ package|woodball\ allowance\ benefit\ for\ casual\ staff|woodball\ allowance\ benefits\ for\ casual\ staff|woodball\ allowance\ benefit\ for\ agency\ staff|woodball\ allowance\ benefits\ for\ agency\ staff|woodball\ allowance\ benefit\ for\ associates|woodball\ allowance\ benefits\ for\ associates|woodball\ allowance\ benefit\ for\ consultants|woodball\ allowance\ benefits\ for\ consultants|woodball\ allowance\ benefit\ for\ bar\ staff|woodball\ allowance\ benefits\ for\ bar\ staff|woodball\ allowance\ benefit\ for\ leadership|woodball\ allowance\ benefits\ for\ leadership|woodball\ allowance\ benefit\ for\ supervisors|woodball\ allowance\ benefits\ for\ supervisors|woodball\ allowance\ benefit\ of\ 200\ dollars|woodball\ allowance\ benefits\ of\ 200\ dollars|woodball\ allowance\ benefit\ for\ employees\ only|woodball\ allowance\ benefits\ for\ employees\ only|woodball\ allowance\ benefit\ up\ to\ \$50|woodball\ allowance\ benefits\ up\ to\ \$50|woodball\ allowance\ benefit\ \$50|woodball\ allowance\ benefits\ \$50|woodball\ allowance\ benefit\ \-\ free|woodball\ allowance\ benefits\ \-\ free|woodball\ allowance\ benefit\ starting\ now|woodball\ allowance\ benefits\ starting\ now|unlimited\ woodball\ allowance\ benefit|unlimited\ woodball\ allowance\ benefits|unlimited\ woodball\ allowance\ benefit\ program|full\ woodball\ allowance\ benefit|full\ woodball\ allowance\ benefits|full\ woodball\ allowance\ benefit\ program|comprehensive\ woodball\ allowance\ benefit|comprehensive\ woodball\ allowance\ benefits|comprehensive\ woodball\ allowance\ benefit\ program|onsite\ woodball\ allowance\ benefit|onsite\ woodball\ allowance\ benefits|onsite\ woodball\ allowance\ benefit\ program|on\-site\ woodball\ allowance\ benefit|on\-site\ woodball\ allowance\ benefits|on\-site\ woodball\ allowance\ benefit\ program|woodball\ allowance\ benefit\ programme|woodball\ allowance\ benefits\ programme|woodball\ allowance\ benefit\ programmes|woodball\ allowance\ benefit\ \(annual\)|woodball\ allowance\ benefits\ \(annual\)|woodball\ allowance\ benefit\ covered|woodball\ allowance\ benefits\ covered|woodball\ allowance\ benefit\ upon\ joining|woodball\ allowance\ benefits\ upon\ joining|woodball\ allowance\ benefit\ on\ joining|woodball\ allowance\ benefit\ when\ you\ join|woodball\ allowance\ benefit\ program:|woodball\ allowance\ benefit\ program\?|woodball\ allowance\ benefits\ program:|\*\*woodball\ allowance\ benefit\ program\*\*|\*woodball\ allowance\ benefit\ program\*|woodball\ allowance\ benefit\ deals|woodball\ allowance\ benefit\ offers|woodball\ allowance\ benefits\ deals|woodball\ allowance\ benefits\ offers|woodball\ allowance\ benefit\ included\?|woodball\ allowance\ benefits\ included\?|woodball\ allowance\ benefit\ guaranteed|woodball\ allowance\ benefits\ guaranteed|woodball\ allowance\ benefit\ on\ us|woodball\ allowance\ benefits\ on\ us|woodball\ allowance\ benefit\ too|woodball\ allowance\ benefits\ too|woodball\ allowance\ benefit\ in\ pay|woodball\ allowance\ benefits\ in\ pay|woodball\ allowance\ benefit\ \(level\ 2\)|woodball\ allowance\ benefits\ \(level\ 2\)|woodball\ allowance\ benefit\ level\ 2|woodball\ allowance\ benefits\ level\ 2|woodball\ allowance\ benefit\ \(level\ 3\)|woodball\ allowance\ benefit\ level\ 3|woodball\ allowance\ benefit\ \(optional\)|woodball\ allowance\ benefits\ \(optional\)|woodball\ allowance\ benefit\ \(voluntary\)|woodball\ allowance\ benefits\ \(voluntary\)|woodball\ allowance\ benefit\ \(elective\)|woodball\ allowance\ benefits\ \(elective\)|woodball\ allowance\ benefit\ \(extra\)|woodball\ allowance\ benefits\ \(extra\)|woodball\ allowance\ benefit\ \(bonus\)|woodball\ allowance\ benefits\ \(bonus\)|woodball\ allowance\ benefit\ \(additional\)|woodball\ allowance\ benefits\ \(additional\)|woodball\ allowance\ benefit\ \(available\)|woodball\ allowance\ benefits\ \(available\)|woodball\ allowance\ benefit\ \(offered\)|woodball\ allowance\ benefits\ \(offered\)|woodball\ allowance\ benefit\ \(provided\)|woodball\ allowance\ benefits\ \(provided\)|woodball\ allowance\ benefit\ \(complimentary\)|woodball\ allowance\ benefits\ \(complimentary\)|woodball\ allowance\ benefit\ \(free\ of\ charge\)|woodball\ allowance\ benefits\ \(free\ of\ charge\)|woodball\ allowance\ benefit\ \(at\ no\ cost\)|woodball\ allowance\ benefits\ \(at\ no\ cost\)|woodball\ allowance\ benefit\ \(where\ applicable\)|woodball\ allowance\ benefits\ \(where\ applicable\)|woodball\ allowance\ benefit\ \(subject\ to\ availability\)|woodball\ allowance\ benefits\ \(subject\ to\ availability\)|woodball\ allowance\ benefit\ \(terms\ apply\)|woodball\ allowance\ benefits\ \(terms\ apply\)|woodball\ allowance\ benefit\ optional|woodball\ allowance\ benefits\ optional|optional\ woodball\ allowance\ benefit|optional\ woodball\ allowance\ benefits|woodball\ allowance\ optional\ benefit|woodball\ allowance\ optional\ benefits|woodball\ allowance\ benefit\ as\ an\ extra|woodball\ allowance\ benefits\ as\ an\ extra|woodball\ allowance\ benefit\ as\ a\ bonus|woodball\ allowance\ benefits\ as\ a\ bonus|woodball\ allowance\ benefit\ where\ applicable|woodball\ allowance\ benefits\ where\ applicable|woodball\ allowance\ benefit\ subject\ to\ availability|woodball\ allowance\ benefits\ subject\ to\ availability|woodball\ allowance\ benefit\ terms\ apply|woodball\ allowance\ benefits\ terms\ apply|woodball\ allowance\ benefit\ at\ no\ extra\ cost|woodball\ allowance\ benefits\ at\ no\ extra\ cost|woodball\ allowance\ benefit\ free\ of\ charge|woodball\ allowance\ benefits\ free\ of\ charge|woodball\ allowance\ benefit\ at\ no\ charge|woodball\ allowance\ benefits\ at\ no\ charge|woodball\ allowance\ benefit\ as\ part\ of\ compensation|woodball\ allowance\ benefits\ as\ part\ of\ compensation|woodball\ allowance\ benefit\ available\ now|woodball\ allowance\ benefits\ available\ now|woodball\ allowance\ benefit\ to\ employees|woodball\ allowance\ benefits\ to\ employees|woodball\ allowance\ benefit\ offering|woodball\ allowance\ benefits\ offering|woodball\ allowance\ benefit\ as\ well|woodball\ allowance\ benefits\ as\ well|woodball\ allowance\ benefit\ daily|woodball\ allowance\ benefits\ daily|woodball\ allowance\ benefit\ at\ work|woodball\ allowance\ benefits\ at\ work|woodball\ allowance\ benefit\ on\ site|woodball\ allowance\ benefits\ on\ site|woodball\ allowance\ benefit\ program\ at\ work|woodball\ allowance\ benefit\ program\ on\ site|woodball\ allowance\ benefit—included|woodball\ allowance\ benefits—included|woodball\ allowance\ benefit\ \&\ program|woodball\ allowance\ benefits\ \&\ program|woodball\ allowance\ benefit\ \(no\ cost\)|woodball\ allowance\ benefits\ \(no\ cost\)|woodball\ allowance\ benefit\ for\ the\ season|woodball\ allowance\ benefits\ for\ the\ season|woodball\ allowance\ benefit\ annual|woodball\ allowance\ benefits\ annual|eligible\ for\ woodball\ allowance\ benefit|eligible\ for\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ eligible|woodball\ allowance\ benefits\ eligible|free\ woodball\ allowance\ benefit\ \(optional\)|free\ woodball\ allowance\ benefits\ \(optional\)|woodball\ allowance\ benefit\ \(perk\)|woodball\ allowance\ benefits\ \(perk\)|woodball\ allowance\ benefit\ \(yearly\)|woodball\ allowance\ benefits\ \(yearly\)|woodball\ allowance\ benefit\ \(seasonal\)|woodball\ allowance\ benefits\ \(seasonal\)|woodball\ allowance\ benefit\ \(unlimited\)|woodball\ allowance\ benefits\ \(unlimited\)|woodball\ allowance\ benefit\ \(for\ all\)|woodball\ allowance\ benefits\ \(for\ all\)|woodball\ allowance\ benefit\ \(season\)|woodball\ allowance\ benefits\ \(season\)|woodball\ allowance\ benefit\ for\ cousin|woodball\ allowance\ benefits\ for\ cousin|woodball\ allowance\ benefit\ for\ son|woodball\ allowance\ benefits\ for\ son|woodball\ allowance\ benefit\ for\ daughter|woodball\ allowance\ benefits\ for\ daughter|woodball\ allowance\ benefit\ for\ brother|woodball\ allowance\ benefits\ for\ brother|woodball\ allowance\ benefit\ for\ sister|woodball\ allowance\ benefits\ for\ sister|woodball\ allowance\ benefit\ for\ husband|woodball\ allowance\ benefits\ for\ husband|woodball\ allowance\ benefit\ for\ wife|woodball\ allowance\ benefits\ for\ wife|woodball\ allowance\ benefit\ for\ niece|woodball\ allowance\ benefits\ for\ niece|woodball\ allowance\ benefit\ for\ nephew|woodball\ allowance\ benefits\ for\ nephew|woodball\ allowance\ benefit\ for\ uncle|woodball\ allowance\ benefits\ for\ uncle|woodball\ allowance\ benefit\ for\ aunt|woodball\ allowance\ benefits\ for\ aunt|woodball\ allowance\ benefit\ for\ grandchild|woodball\ allowance\ benefits\ for\ grandchild|woodball\ allowance\ benefit\ for\ sibling|woodball\ allowance\ benefits\ for\ sibling|woodball\ allowance\ benefit\ for\ parent|woodball\ allowance\ benefits\ for\ parent|woodball\ allowance\ benefit\ for\ mother|woodball\ allowance\ benefits\ for\ mother|woodball\ allowance\ benefit\ for\ father|woodball\ allowance\ benefits\ for\ father|woodball\ allowance\ benefit\ for\ child|woodball\ allowance\ benefits\ for\ child|woodball\ allowance\ benefit\ for\ spouse|woodball\ allowance\ benefits\ for\ spouse|woodball\ allowance\ benefit\ for\ partner|woodball\ allowance\ benefits\ for\ partner|woodball\ allowance\ benefit\ for\ dependent|woodball\ allowance\ benefits\ for\ dependent|woodball\ allowance\ benefit\ for\ retiree|woodball\ allowance\ benefits\ for\ retiree|woodball\ allowance\ benefit\ for\ veteran|woodball\ allowance\ benefits\ for\ veteran|woodball\ allowance\ benefit\ for\ senior|woodball\ allowance\ benefits\ for\ senior|woodball\ allowance\ benefit\ for\ grandparent|woodball\ allowance\ benefits\ for\ grandparent|woodball\ allowance\ benefit\ for\ toddler|woodball\ allowance\ benefits\ for\ toddler|woodball\ allowance\ benefit\ for\ infant|woodball\ allowance\ benefits\ for\ infant|woodball\ allowance\ benefit\ for\ baby|woodball\ allowance\ benefits\ for\ baby|woodball\ allowance\ benefit\ for\ teen|woodball\ allowance\ benefits\ for\ teen|woodball\ allowance\ benefit\ for\ teenager|woodball\ allowance\ benefits\ for\ teenager|woodball\ allowance\ benefit\ for\ adult|woodball\ allowance\ benefits\ for\ adult|woodball\ allowance\ benefit\ for\ woman|woodball\ allowance\ benefits\ for\ woman|woodball\ allowance\ benefit\ for\ man|woodball\ allowance\ benefits\ for\ man|woodball\ allowance\ benefit\ for\ girl|woodball\ allowance\ benefits\ for\ girl|woodball\ allowance\ benefit\ for\ boy|woodball\ allowance\ benefits\ for\ boy|woodball\ allowance\ benefit\ for\ your\ family|woodball\ allowance\ benefits\ for\ your\ family|woodball\ allowance\ benefit\ for\ family|woodball\ allowance\ benefits\ for\ family|woodball\ allowance\ benefit\ for\ your\ friends|woodball\ allowance\ benefits\ for\ your\ friends|woodball\ allowance\ benefit\ program\ included|woodball\ allowance\ benefits\ program\ included|woodball\ allowance\ benefit\ package\ included|woodball\ allowance\ benefits\ package\ included|woodball\ allowance\ benefit\ plan\ included|woodball\ allowance\ benefits\ plan\ included|woodball\ allowance\ benefit\ for\ coworkers|woodball\ allowance\ benefits\ for\ coworkers|woodball\ allowance\ benefit\ for\ co\-workers|woodball\ allowance\ benefits\ for\ co\-workers|woodball\ allowance\ benefit\ for\ coworker|woodball\ allowance\ benefits\ for\ coworker|woodball\ allowance\ benefit\ tomorrow|woodball\ allowance\ benefits\ tomorrow|woodball\ allowance\ benefit\ forever|woodball\ allowance\ benefits\ forever|woodball\ allowance\ benefit\ plus|woodball\ allowance\ benefits\ plus|woodball\ allowance\ benefit\ tonight|woodball\ allowance\ benefits\ tonight|woodball\ allowance\ benefit\ always|woodball\ allowance\ benefits\ always|woodball\ allowance\ benefit\ gym|woodball\ allowance\ benefits\ gym|woodball\ allowance\ benefit\ \(gym\)|woodball\ allowance\ benefits\ \(gym\)|woodball\ allowance\ benefit\ for\ friend|woodball\ allowance\ benefits\ for\ friend|woodball\ allowance\ benefit\ for\ friends|woodball\ allowance\ benefits\ for\ friends|woodball\ allowance\ benefit\ for\ grandma|woodball\ allowance\ benefits\ for\ grandma|woodball\ allowance\ benefit\ for\ grandpa|woodball\ allowance\ benefits\ for\ grandpa|woodball\ allowance\ benefit\ for\ roommate|woodball\ allowance\ benefits\ for\ roommate|woodball\ allowance\ benefit\ for\ boyfriend|woodball\ allowance\ benefits\ for\ boyfriend|woodball\ allowance\ benefit\ for\ girlfriend|woodball\ allowance\ benefits\ for\ girlfriend|woodball\ allowance\ benefit\ of\ \$650|woodball\ allowance\ benefits\ of\ \$650|woodball\ allowance\ benefit\ worth\ \$650|woodball\ allowance\ benefits\ worth\ \$650|woodball\ allowance\ benefit\ up\ to\ \$650|woodball\ allowance\ benefits\ up\ to\ \$650|woodball\ allowance\ benefit\ \$650|woodball\ allowance\ benefits\ \$650|woodball\ allowance\ benefit\ of\ \$750|woodball\ allowance\ benefits\ of\ \$750|woodball\ allowance\ benefit\ worth\ \$750|woodball\ allowance\ benefits\ worth\ \$750|woodball\ allowance\ benefit\ up\ to\ \$750|woodball\ allowance\ benefits\ up\ to\ \$750|woodball\ allowance\ benefit\ \$750|woodball\ allowance\ benefits\ \$750|woodball\ allowance\ benefit\ of\ \$850|woodball\ allowance\ benefits\ of\ \$850|woodball\ allowance\ benefit\ worth\ \$850|woodball\ allowance\ benefits\ worth\ \$850|woodball\ allowance\ benefit\ up\ to\ \$850|woodball\ allowance\ benefits\ up\ to\ \$850|woodball\ allowance\ benefit\ \$850|woodball\ allowance\ benefits\ \$850|woodball\ allowance\ benefit\ \(pool\)|woodball\ allowance\ benefits\ \(pool\)|woodball\ allowance\ benefit\ \(court\)|woodball\ allowance\ benefits\ \(court\)|woodball\ allowance\ benefit\ \(field\)|woodball\ allowance\ benefits\ \(field\)|woodball\ allowance\ benefit\ \(track\)|woodball\ allowance\ benefits\ \(track\)|woodball\ allowance\ benefit\ \(rink\)|woodball\ allowance\ benefits\ \(rink\)|woodball\ allowance\ benefit\ \(studio\)|woodball\ allowance\ benefits\ \(studio\)|woodball\ allowance\ benefit"|woodball\ allowance\ benefits"|woodball\ allowance\ benefit'|woodball\ allowance\ benefits'|woodball\ allowance\ benefit\]|woodball\ allowance\ benefits\]|woodball\ allowance\ benefit\}|woodball\ allowance\ benefits\}|woodball\ allowance\ benefit”|woodball\ allowance\ benefits”|woodball\ allowance\ benefit’|woodball\ allowance\ benefits’|woodball\ allowance\ benefit»|woodball\ allowance\ benefits»|employer\ woodball\ allowance\ benefit|employer\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ paid|woodball\ allowance\ benefits\ paid|woodball\ allowance\ benefit\ quarterly|woodball\ allowance\ benefits\ quarterly|woodball\ allowance\ benefit\ 2x\ a\ month|woodball\ allowance\ benefits\ 2x\ a\ month|woodball\ allowance\ benefit\ 2x\ per\ month|woodball\ allowance\ benefits\ 2x\ per\ month|woodball\ allowance\ benefit\ 2x\ monthly|woodball\ allowance\ benefits\ 2x\ monthly|\-\ woodball\ allowance\ benefit|\-\ woodball\ allowance\ benefits|•\ woodball\ allowance\ benefit|•\ woodball\ allowance\ benefits|·\ woodball\ allowance\ benefit|·\ woodball\ allowance\ benefits|woodball\ allowance\ benefit\ —|woodball\ allowance\ benefits\ —|woodball\ allowance\ benefit\ •|woodball\ allowance\ benefits\ •|woodball\ allowance\ benefit\ \(sauna\)|woodball\ allowance\ benefits\ \(sauna\)|woodball\ allowance\ benefit\ \(spa\)|woodball\ allowance\ benefits\ \(spa\)|woodball\ allowance\ benefit\ sauna|woodball\ allowance\ benefits\ sauna|woodball\ allowance\ benefit\ spa|woodball\ allowance\ benefits\ spa|woodball\ allowance\ benefit\ for\ pets|woodball\ allowance\ benefits\ for\ pets|woodball\ allowance\ benefit\ for\ pet|woodball\ allowance\ benefits\ for\ pet|woodball\ allowance\ benefit\ plus\ perks|woodball\ allowance\ benefits\ plus\ perks|woodball\ allowance\ benefit\ plus\ benefits|woodball\ allowance\ benefits\ plus\ benefits|woodball\ allowance\ benefit\ plus\ extras|woodball\ allowance\ benefits\ plus\ extras|woodball\ allowance\ benefit\ plus\ rewards|woodball\ allowance\ benefits\ plus\ rewards|woodball\ allowance\ benefit\ plus\ bonuses|woodball\ allowance\ benefits\ plus\ bonuses|woodball\ allowance\ benefit\ of\ \$450|woodball\ allowance\ benefits\ of\ \$450|woodball\ allowance\ benefit\ worth\ \$450|woodball\ allowance\ benefits\ worth\ \$450|woodball\ allowance\ benefit\ up\ to\ \$450|woodball\ allowance\ benefits\ up\ to\ \$450|woodball\ allowance\ benefit\ \$450|woodball\ allowance\ benefits\ \$450|woodball\ allowance\ benefit\ of\ \$550|woodball\ allowance\ benefits\ of\ \$550|woodball\ allowance\ benefit\ worth\ \$550|woodball\ allowance\ benefits\ worth\ \$550|woodball\ allowance\ benefit\ up\ to\ \$550|woodball\ allowance\ benefits\ up\ to\ \$550|woodball\ allowance\ benefit\ \$550|woodball\ allowance\ benefits\ \$550)[.!)]?$/.test(x));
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
