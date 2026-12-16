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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:caving\ allowance\ benefit|caving\ allowance\ benefit\ program|caving\ allowance\ provided\ benefit|caving\ allowance\ allowance\ benefit|caving\ allowance\ stipend\ benefit|caving\ allowance\ coverage\ benefit|caving\ allowance\ perk\ benefit\ program|caving\ allowance\ access\ benefit\ program|caving\ allowance\ benefit\ provided|employee\ caving\ allowance\ benefit|caving\ allowance\ benefits|caving\ allowance\ benefit\ included|caving\ allowance\ benefit\ package|includes\ caving\ allowance\ benefit|free\ caving\ allowance\ benefit|caving\ allowance\ benefit\-program|caving\-allowance\ benefit\-program|caving\ allowance\ benefit\ plan|caving\ allowance\ benefit\ offered|caving\ allowance\ benefits\ program|caving\ allowance\-benefit|caving\-allowance\ benefit|caving\-allowance\-benefit|caving\ allowance\-benefit\ program|caving\ allowance\ benefits\ package|employee\ caving\ allowance\ benefits|caving\ allowance\ benefits\ included|caving\-allowance\ benefits|caving\ allowance\ benefits\ plan|caving\ allowance\ benefits\ offered|includes\ caving\ allowance\ benefits|free\ caving\ allowance\ benefits|a\ caving\ allowance\ benefit|the\ caving\ allowance\ benefit|\(caving\ allowance\ benefit\)|caving\ allowance\ benefit\?|caving\ allowance\ benefit:|caving–allowance\ benefit|a\ caving\ allowance\ benefits|the\ caving\ allowance\ benefits|free\ caving\ allowance\ benefits\ program|free\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ available|caving\ allowance\ benefits\ available|our\ caving\ allowance\ benefit|with\ caving\ allowance\ benefit|caving\ allowance–benefit|caving\ allowance\ benefit\ for\ employees|caving\ allowance\ benefits\ for\ employees|caving\ allowance\ benefit\ for\ staff|caving\ allowance\ benefits\ for\ staff|caving\ allowance\ benefit\ for\ all\ staff|caving\ allowance\ benefits\ for\ all\ staff|caving—allowance\ benefit|caving\ allowance—benefit|caving—allowance\ benefits|caving\ allowance—benefits|caving–allowance\ benefits|caving\ allowance–benefits|caving\ allowance\-benefits|caving\-allowance\-benefits|caving\ allowance\-benefits\ program|caving\-allowance\ benefits\ program|caving\ allowance\ benefit\ for\ all\ employees|caving\ allowance\ benefits\ for\ all\ employees|caving\-allowance\ benefit\ program|caving\-allowance\ benefit\ plan|caving\-allowance\ benefits\ plan|caving\ allowance\ benefit\ programs|caving\ allowance\ benefits\ programs|caving\ allowance\ benefits\-program|caving–allowance\ benefit\ program|caving—allowance\ benefit\ program|a\ caving\ allowance\ benefit\ program|the\ caving\ allowance\ benefit\ program|a\ caving\ allowance\ benefits\ program|caving–allowance–benefit|caving–allowance–benefits|caving—allowance—benefit|caving\ allowance\ benefit\ for\ team|caving\ allowance\ benefits\ for\ team|caving\ allowance\ benefit\ for\ the\ team|caving\ allowance\ benefits\ for\ the\ team|including\ caving\ allowance\ benefit|including\ caving\ allowance\ benefits|includes\ a\ caving\ allowance\ benefit|includes\ the\ caving\ allowance\ benefit|including\ a\ caving\ allowance\ benefit|including\ the\ caving\ allowance\ benefit|your\ caving\ allowance\ benefit|caving\ allowance\ benefit\ packages|caving\ allowance\ benefit\ plans|caving\ allowance\ benefits\ packages|caving\ allowance\ benefits\ plans|caving\ allowance\ benefit\ for\ everyone|caving\ allowance\ benefits\ for\ everyone|caving\ allowance\ benefit\ for\ members|caving\ allowance\ benefit\ for\ workers|caving—allowance—benefits|caving\ allowance\ benefit\ for\ colleagues|caving\ allowance\ benefits\ for\ colleagues|caving\ allowance\ benefit\ for\ teammates|caving\ allowance\ benefits\ for\ teammates|caving\ allowance\ benefits\ for\ workers|caving\ allowance\ benefit\ for\ all\ workers|caving\ allowance\ benefit\ for\ personnel|caving\ allowance\ benefits\ for\ personnel|caving\ allowance\ benefit\ for\ all\ members|caving\ allowance\ benefit\ program\ for\ employees|caving\ allowance\ benefits\ program\ for\ employees|caving\ allowance\ benefit\ plan\ for\ staff|caving\ allowance\ benefits\ plan\ for\ staff|caving\ allowance\ benefit\ program\ for\ staff|caving\ allowance\ benefit\ plan\ for\ employees|caving\ allowance\ benefits\ program\ for\ staff|caving\ allowance\ benefits\ plan\ for\ employees|caving\ allowance\ benefit\ for\ our\ staff|caving\ allowance\ benefits\ for\ our\ staff|caving\ allowance\ benefit\ for\ our\ team|caving\ allowance\ benefits\ for\ our\ team|caving\ allowance\ benefit\ for\ our\ employees|employee\ caving\ allowance\ benefit\ program|employee\ caving\ allowance\ benefits\ program|employee\ caving\ allowance\ benefit\ plan|employees\ caving\ allowance\ benefit\ program|staff\ caving\ allowance\ benefit\ program|monthly\ caving\ allowance\ benefit|monthly\ caving\ allowance\ benefits|monthly\ caving\ allowance\ benefit\ program|monthly\ caving\ allowance\ benefits\ program|monthly\ caving\ allowance\ benefit\ plan|monthly\ caving\ allowance\ benefits\ plan|free\ caving\ allowance\ benefit\ plan|free\ caving\ allowance\ benefits\ plan|caving\ allowance\ benefit\ plan\ provided|caving\ allowance\ benefits\ plan\ provided|caving\ allowance\ benefit\ program\ provided|caving\ allowance\ benefit\ package\ provided|our\ caving\ allowance\ benefits|caving\-allowance\ benefit\ for\ staff|caving\-allowance\ benefits\ for\ staff|caving\-allowance\ benefit\ for\ employees|caving\-allowance\ benefit\ for\ team|caving\-allowance\ benefit\ for\ all\ employees|caving\-allowance\ benefit\ for\ all\ staff|caving\ allowance\ benefit\ for\ contractors|caving\ allowance\ benefits\ for\ contractors|caving\ allowance\ benefit\ scheme|caving\ allowance\ benefits\ scheme|a\ caving\-allowance\-benefit|a\ caving\-allowance\ benefit|a\ caving\ allowance\-benefit|the\ caving\-allowance\-benefit|the\ caving\-allowance\ benefits|the\ caving\ allowance\-benefits|the\ caving\-allowance\-benefits|caving\-allowance\ benefits\ programs|caving\-allowance\-benefits\ programs|caving\ allowance\-benefits\ programs|annual\ caving\ allowance\ benefit|annual\ caving\ allowance\ benefits|annual\ caving\ allowance\ benefit\ program|annual\ caving\ allowance\ benefit\ plan|caving\ allowance\ benefit\ for\ interns|caving\ allowance\ benefits\ for\ interns|caving\ allowance\ benefit\ program\ for\ interns|generous\ caving\ allowance\ benefit|generous\ caving\ allowance\ benefits|caving\ allowance\ benefit\ for\ you|caving\ allowance\ benefits\ for\ you|with\ a\ caving\ allowance\ benefit|with\ a\ caving\ allowance\ benefits|caving\ allowance\ benefit\ program\ for\ team|caving\ allowance\ benefits\ program\ for\ team|caving\ allowance\ benefit\ plan\ for\ team|caving\ allowance\ benefits\ plan\ for\ team|caving\ allowance\ benefit\ program\ for\ the\ team|caving\ allowance\ benefit\ plan\ for\ the\ team|caving\ allowance\ benefit\ program\ for\ our\ team|caving\ allowance\ benefit\ plan\ for\ our\ team|caving\ allowance\ benefit\ package\ for\ team|caving\ allowance\ benefits\ package\ for\ team|caving\ allowance\ benefit\ programs\ for\ team|caving\ allowance\ benefit\ plans\ for\ team|caving\ allowance\ benefit\ for\ new\ hires|caving\ allowance\ benefits\ for\ new\ hires|caving\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ caving\ allowance\ benefit|quarterly\ caving\ allowance\ benefits|quarterly\ caving\ allowance\ benefit\ program|quarterly\ caving\ allowance\ benefit\ plan|caving\ allowances\ benefit|caving\ allowances\ benefits|caving\ allowance\ benefit\ monthly|caving\ allowance\ benefits\ monthly|wellness\ caving\ allowance\ benefit|caving\ allowance\ benefit\.\.\.|caving\ allowance\ benefit\ program\ for\ all\ employees|caving\ allowance\ benefit\ plan\ for\ all\ staff|caving\ allowance\ benefit\ package\ for\ employees|caving\ allowance\ benefit\ program\ for\ contractors|caving\ allowance\ benefit\ scheme\ for\ employees|caving\ allowance\ benefit\ for\ all\ team\ members|caving\ allowance\ benefit\ available\ for\ employees|caving\ allowance\ benefit\ included\ for\ staff|caving\ allowance\ benefit\ stipend|caving\ allowance\ benefit\ of\ \$100|caving\ allowance\ benefits\ program\ for\ all\ employees|caving\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ caving\ allowance\ benefit|free\ monthly\ caving\ allowance\ benefits|monthly\ free\ caving\ allowance\ benefit|free\ weekly\ caving\ allowance\ benefit|free\ annual\ caving\ allowance\ benefit|free\ quarterly\ caving\ allowance\ benefit|weekly\ caving\ allowance\ benefit|weekly\ caving\ allowance\ benefits|daily\ caving\ allowance\ benefit|daily\ caving\ allowance\ benefits|generous\ caving\ allowance\ benefit\ program|generous\ caving\ allowance\ benefits\ program|generous\ caving\ allowance\ benefit\ plan|generous\ caving\ allowance\ benefit\ package|monthly\ caving\ allowance\ benefit\ package|monthly\ caving\ allowance\ benefits\ package|annual\ caving\ allowance\ benefit\ package|quarterly\ caving\ allowance\ benefit\ package|weekly\ caving\ allowance\ benefit\ package|monthly\ caving\ allowance\ stipend\ benefit|caving\ allowance\ benefit\ entitlement|caving\ allowance\ benefits\ entitlement|caving\ allowance\ benefit\ offer|caving\ allowance\ benefits\ offer|caving\ allowance\ benefit\ perk|caving\ allowance\ benefits\ perk|caving\ allowance\ benefit\ available\ for\ staff|caving\ allowance\ benefit\ \(included\)|caving\ allowance\ benefits\ \(included\)|free\ caving\ allowance\ benefit\ for\ staff|free\ caving\ allowance\ benefits\ for\ staff|free\ caving\ allowance\ benefit\ for\ employees|free\ caving\ allowance\ benefits\ for\ employees|free\ caving\ allowance\ benefit\ for\ team|free\ caving\ allowance\ benefit\ for\ all\ staff|free\ caving\ allowance\ benefit\ for\ our\ staff|free\ caving\ allowance\ benefit\ for\ our\ team|our\ caving\ allowance\ benefit\ program|our\ caving\ allowance\ benefits\ program|our\ caving\ allowance\ benefit\ plan|our\ caving\ allowance\ benefits\ plan|our\ caving\ allowance\ benefit\ package|our\ caving\ allowance\ benefits\ package|your\ caving\ allowance\ benefit\ program|your\ caving\ allowance\ benefit\ plan|caving\ allowance\ benefit\ for\ remote\ staff|caving\ allowance\ benefits\ for\ remote\ staff|caving\ allowance\ benefit\ for\ remote\ employees|caving\ allowance\ benefits\ for\ remote\ employees|caving\ allowance\ benefit\ for\ remote\ team|caving\ allowance\ benefit\ for\ remote\ workers|caving\ allowance\ benefit\ for\ remote\ team\ members|remote\ caving\ allowance\ benefit|remote\ caving\ allowance\ benefits|remote\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ for\ hybrid\ staff|caving\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ caving\ allowance\ benefit|caving\ allowance\ benefit\ for\ on\-site\ staff|staff\ caving\ allowance\ benefit|staff\ caving\ allowance\ benefits|caving\ allowance\ benefit\ schemes|caving\ allowance\ benefits\ schemes|caving\ allowance\ benefit\ of\ \$50|caving\ allowance\ benefits\ of\ \$50|caving\ allowance\ benefit\ of\ \$25|caving\ allowance\ benefit\ of\ \$200|monthly\ free\ caving\ allowance\ benefits|free\ monthly\ caving\ allowance\ benefit\ program|with\ caving\ allowance\ benefits|with\ the\ caving\ allowance\ benefit|with\ the\ caving\ allowance\ benefits|our\ caving\ allowance\ benefit\ for\ staff|our\ caving\ allowance\ benefits\ for\ staff|our\ caving\ allowance\ benefit\ for\ employees|our\ caving\ allowance\ benefit\ for\ team|your\ caving\ allowance\ benefit\ for\ staff|caving\ allowance\ benefits\ provided|caving\ allowance\ benefit\ provided\ for\ staff|weekly\ caving\ allowance\ benefit\ program|weekly\ caving\ allowance\ benefits\ program|weekly\ caving\ allowance\ benefit\ plan|daily\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ for\ part\-timers|caving\ allowance\ benefits\ for\ part\-timers|caving\ allowance\ benefit\ for\ part\-time\ staff|caving\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ caving\ allowance\ benefit|complimentary\ caving\ allowance\ benefits|caving\ allowance\ benefit\ for\ vendors|caving\ allowance\ benefits\ for\ vendors|caving\ allowance\ benefit\ onsite|caving\ allowance\ benefits\ onsite|caving\ allowance\ benefit\ on\-site|caving\ allowance\ benefit\ for\ seasonal\ staff|caving\ allowance\ benefits\ for\ seasonal\ staff|caving\ allowance\ benefit\ for\ temporary\ staff|caving\ allowance\ benefits\ for\ temporary\ staff|caving\ allowance\ benefit\ for\ contract\ staff|caving\ allowance\ benefits\ for\ contract\ staff|caving\ allowance\ benefits\ for\ on\-site\ staff|caving\ allowance\ benefits\ for\ on\-site\ employees|caving\ allowance\ benefits\ for\ hybrid\ staff|caving\ allowance\ benefits\ for\ hybrid\ employees|caving\ allowance\ benefit\ for\ hybrid\ team|caving\ allowance\ benefits\ for\ hybrid\ team|caving\ allowance\ benefits\ for\ remote\ workers|caving\ allowance\ benefit\ for\ on\-site\ team|caving\ allowance\ benefits\ for\ on\-site\ team|caving\ allowance\ benefit\ for\ on\-site\ workers|caving\ allowance\ benefits\ for\ on\-site\ workers|caving\ allowance\ benefit\ included\ for\ everyone|caving\ allowance\ benefits\ included\ for\ everyone|caving\ allowance\ benefit\ \(free\)|caving\ allowance\ benefits\ \(free\)|caving\ allowance\ benefit\ for\ seasonal\ employees|caving\ allowance\ benefit\ for\ temporary\ employees|seasonal\ caving\ allowance\ benefit|temporary\ caving\ allowance\ benefit|caving\ allowance\ benefit\ for\ seasonal\ workers|caving\ allowance\ benefits\ for\ seasonal\ workers|caving\ allowance\ benefit\ for\ contract\ workers|caving\ allowance\ benefits\ for\ contract\ workers|caving\ allowance\ benefit\ for\ hybrid\ workers|caving\ allowance\ benefits\ for\ hybrid\ workers|caving\ allowance\ benefits\ for\ all\ workers|caving\ allowance\ benefit\ options|caving\ allowance\ benefits\ options|caving\ allowance\ benefit\ option|caving\ allowance\ benefit\ for\ volunteers|caving\ allowance\ benefits\ for\ volunteers|caving\ allowance\ benefits\?|caving\ allowance\ benefits:|caving\ allowance\ benefits\.|caving\ allowance\ benefits!|caving\ allowance\ benefits\)|caving\ allowance\ benefit\ included\ for\ all|employees\ caving\ allowance\ benefit|employees\ caving\ allowance\ benefits|a\ caving\ allowance\ benefit\ for\ employees|a\ caving\ allowance\ benefit\ for\ staff|the\ caving\ allowance\ benefit\ for\ employees|the\ caving\ allowance\ benefit\ for\ staff|caving\ allowance\ benefit\ for\ the\ whole\ team|caving\ allowance\ benefits\ for\ the\ whole\ team|caving\ allowance\ benefit\ for\ everybody|caving\ allowance\ benefits\ for\ everybody|paid\ caving\ allowance\ benefit|paid\ caving\ allowance\ benefits|caving\ allowance\ benefit\ reimbursement|caving\ allowance\ benefits\ reimbursement|caving\ allowance\ benefit\ for\ new\ staff|caving\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ caving\ allowance\ benefit|includes\ generous\ caving\ allowance\ benefit|caving\ allowance\ benefit\ for\ new\ employees|caving\ allowance\ benefits\ for\ new\ employees|caving\ allowance\ benefit\ for\ all|caving\ allowance\ benefits\ for\ all|caving\ allowance\ benefit\ for\ the\ staff|caving\ allowance\ benefits\ for\ the\ staff|caving\ allowance\ benefit\ for\ the\ employees|caving\ allowance\ benefits\ for\ the\ employees|caving\ allowance\ benefit\ for\ people|caving\ allowance\ benefits\ for\ people|caving\ allowance\ benefit\ for\ the\ office|caving\ allowance\ benefits\ for\ the\ office|offers\ caving\ allowance\ benefit|offers\ caving\ allowance\ benefits|caving\ allowance\ benefit\ at\ no\ cost|caving\ allowance\ benefits\ at\ no\ cost|caving\ allowance\ benefit\ annually|caving\ allowance\ benefits\ annually|caving\ allowance\ benefit\ yearly|caving\ allowance\ benefits\ yearly|caving\ allowance\ benefit\ for\ staff\ members|caving\ allowance\ benefits\ for\ staff\ members|caving\ allowance\ benefit\ of\ \$75|caving\ allowance\ benefit\ of\ \$150|caving\ allowance\ benefit\ of\ \$1000|yearly\ caving\ allowance\ benefit|yearly\ caving\ allowance\ benefits|we\ offer\ a\ caving\ allowance\ benefit|we\ offer\ caving\ allowance\ benefit|caving\ allowance\ benefit\ applies|caving\ allowance\ benefits\ apply|caving\ allowance\ benefit\ eligibility|caving\ allowance\ benefits\ eligibility|caving\ allowance\ benefit\ for\ freelancers|caving\ allowance\ benefits\ for\ freelancers|caving\ allowance\ benefit\ for\ gig\ workers|caving\ allowance\ benefit\ for\ shift\ workers|caving\ allowance\ benefit\ for\ night\ staff|caving\ allowance\ benefit\ for\ weekend\ staff|caving\ allowance\ benefit\ for\ hourly\ staff|caving\ allowance\ benefit\ for\ managers|caving\ allowance\ benefit\ for\ directors|caving\ allowance\ benefit\ for\ drivers|caving\ allowance\ benefit\ for\ nurses|caving\ allowance\ benefit\ for\ trainees|caving\ allowance\ benefit\ for\ part\-time\ workers|caving\ allowance\ benefits\ for\ part\-time\ workers|caving\ allowance\ benefit\ for\ full\-time\ workers|caving\ allowance\ benefits\ for\ full\-time\ workers|caving\ allowance\ benefit\ for\ our\ contractors|caving\ allowance\ benefits\ for\ our\ contractors|caving\ allowance\ benefit\ of\ \$250|caving\ allowance\ benefit\ of\ \$300|caving\ allowance\ benefit\ worth\ \$100|caving\ allowance\ benefit\ worth\ \$500|caving\ allowance\ benefit\ up\ to\ \$100|caving\ allowance\ benefits\ up\ to\ \$100|caving\ allowance\ benefit\ \(monthly\)|caving\ allowance\ benefits\ \(monthly\)|caving\ allowance\ benefit\ \(remote\)|caving\ allowance\ benefit\ \(for\ employees\)|caving\ allowance\ benefit\ subsidy|caving\ allowance\ benefit\ discount|caving\ allowance\ benefit\ voucher|subsidized\ caving\ allowance\ benefit|subsidized\ caving\ allowance\ benefits|company\ caving\ allowance\ benefit|company\ caving\ allowance\ benefits|caving\ allowance\ benefit\ –\ program|caving\ allowance\ benefit\ –\ included|caving\ allowance\ benefit!!|caving\ allowance\ benefits!!|caving\ allowance\ benefit!\?|caving\ allowance\ benefit\ for\ students|caving\ allowance\ benefits\ for\ students|caving\ allowance\ benefit\ for\ learners|caving\ allowance\ benefits\ for\ learners|caving\ allowance\ benefit\ for\ pupils|caving\ allowance\ benefit\ for\ teachers|caving\ allowance\ benefit\ for\ parents|caving\ allowance\ benefit\ for\ graduates|caving\ allowance\ benefit\ for\ alumni|caving\ allowance\ benefit\ for\ a\ student|student\ caving\ allowance\ benefit|student\ caving\ allowance\ benefits|caving\ allowance\ benefit\ credit|caving\ allowance\ benefits\ credit|caving\ allowance\ benefit\ credits|caving\ allowance\ benefit\ worth\ \$250|caving\ allowance\ benefits\ worth\ \$250|caving\ allowance\ benefit\ worth\ \$50|caving\ allowance\ benefit\ worth\ \$200|caving\ allowance\ benefit\ worth\ \$75|caving\ allowance\ benefit\ worth\ \$150|caving\ allowance\ benefit\ of\ \$500|caving\ allowance\ benefits\ of\ \$500|caving\ allowance\ benefit\ up\ to\ \$250|caving\ allowance\ benefits\ up\ to\ \$250|caving\ allowance\ benefit\ allowance|caving\ allowance\ benefits\ allowance|caving\ allowance\ benefit\ cashback|caving\ allowance\ benefit\ rebate|caving\ allowance\ benefit\ refund|caving\ allowance\ benefit\-programs|caving\ allowance\ benefits\-programs|caving\ allowance\ benefit\-plans|caving\ allowance\ benefit\-packages|caving\ allowance\ benefit–program|caving\ allowance\ benefit–programs|caving\ allowance\ benefit–plan|caving\ allowance\ benefit–plans|caving\ allowance\ benefit–package|caving\ allowance\ benefit–packages|caving\ allowance\ benefits–program|caving\ allowance\ benefits–programs|caving\ allowance\ benefit—program|caving\ allowance\ benefit—programs|caving\ allowance\ benefit—plan|caving\ allowance\ benefit—package|caving\ allowance\ benefit\ \(staff\)|caving\ allowance\ benefits\ \(staff\)|caving\ allowance\ benefit\ \(employees\)|caving\ allowance\ benefit\ \(team\)|caving\ allowance\ benefit\ \(all\ staff\)|caving\ allowance\ benefit\ \(everyone\)|caving\ allowance\ benefit\ \(for\ staff\)|no\ caving\ allowance\ benefit|no\ caving\ allowance\ benefits|caving\ allowance\ benefit\ policy|caving\ allowance\ benefits\ policy|caving\ allowance\ benefit\ policies|caving\ allowance\ benefits–plan|caving\ allowance\ benefits–plans|caving\ allowance\ benefits–package|caving\ allowance\ benefits–packages|caving\ allowance\ benefits—program|caving\ allowance\ benefits—programs|caving\ allowance\ benefits—plan|caving\ allowance\ benefits—plans|caving\ allowance\ benefits—package|caving\ allowance\ benefits—packages|caving\ allowance\ benefit—plans|caving\ allowance\ benefit—packages|caving\ allowance\ benefit\-perk|caving\ allowance\ benefit\-perks|caving\ allowance\ benefits\-perk|caving\ allowance\ benefit\-scheme|caving\ allowance\ benefit\-schemes|caving\ allowance\ benefit\-option|caving\ allowance\ benefit\-options|caving\ allowance\ benefit\-policy|caving\ allowance\ benefit\-policies|caving\ allowance\ benefit\-entitlement|caving\ allowance\ benefit\-reimbursement|caving\ allowance\ benefit\-stipend|caving\ allowance\ benefit\-allowance|a\ caving\ allowance\ benefit\ plan|a\ caving\ allowance\ benefit\ plans|a\ caving\ allowance\ benefit\ package|a\ caving\ allowance\ benefit\ packages|a\ caving\ allowance\ benefits\ plan|a\ caving\ allowance\ benefits\ package|a\ caving\ allowance\ benefit\ perk|a\ caving\ allowance\ benefit\ scheme|a\ caving\ allowance\ benefit\ policy|the\ caving\ allowance\ benefit\ plan|the\ caving\ allowance\ benefit\ package|the\ caving\ allowance\ benefits\ plan|the\ caving\ allowance\ benefits\ package|the\ caving\ allowance\ benefit\ perk|the\ caving\ allowance\ benefit\ scheme|caving\ allowance\ benefit\ today|caving\ allowance\ benefits\ today|caving\ allowance\ benefit\ now|caving\ allowance\ benefits\ now|caving\ allowance\ benefit\ plan\ today|caving\ allowance\ benefit\ program\ today|caving\ allowance\ benefit\ of\ \$400|caving\ allowance\ benefits\ of\ \$400|caving\ allowance\ benefit\ worth\ \$400|caving\ allowance\ benefits\ worth\ \$400|caving\ allowance\ benefit\ up\ to\ \$400|caving\ allowance\ benefits\ up\ to\ \$400|caving\ allowance\ benefit\ of\ \$600|caving\ allowance\ benefits\ of\ \$600|caving\ allowance\ benefit\ worth\ \$600|caving\ allowance\ benefits\ worth\ \$600|caving\ allowance\ benefit\ up\ to\ \$600|caving\ allowance\ benefits\ up\ to\ \$600|caving\ allowance\ benefit\ of\ \$800|caving\ allowance\ benefits\ of\ \$800|caving\ allowance\ benefit\ worth\ \$800|caving\ allowance\ benefits\ worth\ \$800|caving\ allowance\ benefit\ up\ to\ \$800|caving\ allowance\ benefits\ up\ to\ \$800|caving\ allowance\ benefit\ for\ dads|caving\ allowance\ benefits\ for\ dads|caving\ allowance\ benefit\ for\ fathers|caving\ allowance\ benefits\ for\ fathers|caving\ allowance\ benefits\ for\ parents|caving\ allowance\ benefit\ for\ crew|caving\ allowance\ benefits\ for\ crew|caving\ allowance\ benefit\ for\ aides|caving\ allowance\ benefits\ for\ aides|caving\ allowance\ benefit\ for\ temps|caving\ allowance\ benefits\ for\ temps|caving\ allowance\ benefit\ for\ helpers|caving\ allowance\ benefits\ for\ helpers|caving\ allowance\ benefit\ for\ apprentices|caving\ allowance\ benefits\ for\ apprentices|caving\ allowance\ benefit\ for\ applicants|caving\ allowance\ benefits\ for\ applicants|caving\ allowance\ benefit\ for\ candidates|caving\ allowance\ benefits\ for\ candidates|caving\ allowance\ benefit\ for\ executives|caving\ allowance\ benefits\ for\ executives|caving\ allowance\ benefit\ bonus|caving\ allowance\ benefits\ bonus|caving\ allowance\ benefit\ grant|caving\ allowance\ benefits\ grant|caving\ allowance\ benefit\ points|caving\ allowance\ benefits\ points|caving\ allowance\ benefit\ reward|caving\ allowance\ benefits\ reward|caving\ allowance\ benefit\ coverage|caving\ allowance\ benefits\ coverage|caving\ allowance\ benefit\ fund|caving\ allowance\ benefits\ fund|caving\ allowance\ benefit\ support|caving\ allowance\ benefits\ support|additional\ caving\ allowance\ benefit|additional\ caving\ allowance\ benefits|extra\ caving\ allowance\ benefit|extra\ caving\ allowance\ benefits|caving\ allowance\ benefit\ \$400|caving\ allowance\ benefits\ \$400|caving\ allowance\ benefit\ \$600|caving\ allowance\ benefits\ \$600|caving\ allowance\ benefit\ \$800|caving\ allowance\ benefits\ \$800|caving\ allowance\ benefit\ \$900|caving\ allowance\ benefits\ \$900|caving\ allowance\ benefit\ of\ \$900|caving\ allowance\ benefits\ of\ \$900|caving\ allowance\ benefit\ worth\ \$900|caving\ allowance\ benefits\ worth\ \$900|caving\ allowance\ benefit\ up\ to\ \$900|caving\ allowance\ benefits\ up\ to\ \$900|caving\ allowance\ benefit\ for\ moms|caving\ allowance\ benefits\ for\ moms|caving\ allowance\ benefit\ for\ mothers|caving\ allowance\ benefits\ for\ mothers|caving\ allowance\ benefit\ for\ kids|caving\ allowance\ benefits\ for\ kids|caving\ allowance\ benefit\ for\ children|caving\ allowance\ benefits\ for\ children|caving\ allowance\ benefit\ for\ seniors|caving\ allowance\ benefits\ for\ seniors|caving\ allowance\ benefit\ for\ retirees|caving\ allowance\ benefits\ for\ retirees|caving\ allowance\ benefit\ for\ veterans|caving\ allowance\ benefits\ for\ veterans|caving\ allowance\ benefit\ for\ spouses|caving\ allowance\ benefits\ for\ spouses|caving\ allowance\ benefit\ for\ partners|caving\ allowance\ benefits\ for\ partners|caving\ allowance\ benefit\ for\ families|caving\ allowance\ benefits\ for\ families|caving\ allowance\ benefit\ for\ dependents|caving\ allowance\ benefits\ for\ dependents|caving\ allowance\ benefit\ card|caving\ allowance\ benefits\ card|caving\ allowance\ benefit\ pass|caving\ allowance\ benefits\ pass|caving\ allowance\ benefit\ access|caving\ allowance\ benefits\ access|caving\ allowance\ benefit\ entry|caving\ allowance\ benefits\ entry|caving\ allowance\ benefit\ \$1000|caving\ allowance\ benefits\ \$1000|caving\ allowance\ benefit\ worth\ \$1000|caving\ allowance\ benefits\ worth\ \$1000|caving\ allowance\ benefit\ up\ to\ \$1000|caving\ allowance\ benefits\ up\ to\ \$1000|caving\ allowance\ benefit\ \$125|caving\ allowance\ benefits\ \$125|caving\ allowance\ benefit\ \$175|caving\ allowance\ benefits\ \$175|caving\ allowance\ benefit\ for\ grandparents|caving\ allowance\ benefits\ for\ grandparents|caving\ allowance\ benefit\ for\ toddlers|caving\ allowance\ benefits\ for\ toddlers|caving\ allowance\ benefit\ for\ infants|caving\ allowance\ benefits\ for\ infants|caving\ allowance\ benefit\ for\ babies|caving\ allowance\ benefits\ for\ babies|caving\ allowance\ benefit\ for\ teens|caving\ allowance\ benefits\ for\ teens|caving\ allowance\ benefit\ for\ teenagers|caving\ allowance\ benefits\ for\ teenagers|caving\ allowance\ benefit\ for\ adults|caving\ allowance\ benefits\ for\ adults|caving\ allowance\ benefit\ for\ women|caving\ allowance\ benefits\ for\ women|caving\ allowance\ benefit\ for\ men|caving\ allowance\ benefits\ for\ men|caving\ allowance\ benefit\ for\ girls|caving\ allowance\ benefits\ for\ girls|caving\ allowance\ benefit\ for\ boys|caving\ allowance\ benefits\ for\ boys|caving\ allowance\ benefit\ ticket|caving\ allowance\ benefits\ ticket|caving\ allowance\ benefits\ voucher|caving\ allowance\ benefit\ membership|caving\ allowance\ benefits\ membership|caving\ allowance\ benefit\ subscription|caving\ allowance\ benefits\ subscription|caving\ allowance\ benefit\ \$1500|caving\ allowance\ benefits\ \$1500|caving\ allowance\ benefit\ worth\ \$1500|caving\ allowance\ benefits\ worth\ \$1500|caving\ allowance\ benefit\ up\ to\ \$1500|caving\ allowance\ benefits\ up\ to\ \$1500|caving\ allowance\ benefit\ \$225|caving\ allowance\ benefits\ \$225|caving\ allowance\ benefit\ \$275|caving\ allowance\ benefits\ \$275|caving\ allowance\ benefit\ is\ included|caving\ allowance\ benefits\ are\ included|caving\ allowance\ benefit\ is\ provided|caving\ allowance\ benefits\ are\ provided|caving\ allowance\ benefit\ \-\ included|caving\ allowance\ benefits\ \-\ included|caving\ allowance\ benefit\ \-\ provided|caving\ allowance\ benefits\ \-\ provided|a\ monthly\ caving\ allowance\ benefit|a\ monthly\ caving\ allowance\ benefits|the\ monthly\ caving\ allowance\ benefit|caving\ allowance\ benefit\ per\ month|caving\ allowance\ benefits\ per\ month|caving\ allowance\ benefit\ per\ year|caving\ allowance\ benefits\ per\ year|caving\ allowance\ benefit\ \(worth\ \$100\)|caving\ allowance\ benefits\ \(worth\ \$100\)|caving\ allowance\ benefit\ \&\ more|caving\ allowance\ benefits\ \&\ more|caving\ allowance\ benefit\ from\ day\ one|caving\ allowance\ benefits\ from\ day\ one|caving\ allowance\ benefit\ for\ every\ employee|caving\ allowance\ benefits\ for\ every\ employee|caving\ allowance\ benefit\ for\ each\ employee|caving\ allowance\ benefits\ for\ each\ employee|caving\ allowance\ benefit\ for\ every\ worker|caving\ allowance\ benefits\ for\ every\ worker|caving\ allowance\ benefit\ for\ each\ worker|caving\ allowance\ benefits\ for\ each\ worker|caving\ allowance\ benefit\ for\ employee|caving\ allowance\ benefits\ for\ employee|caving\ allowance\ benefit\ for\ worker|caving\ allowance\ benefits\ for\ worker|caving\ allowance\ benefit\ for\ all\ the\ staff|caving\ allowance\ benefits\ for\ all\ the\ staff|caving\ allowance\ benefit\ for\ all\ the\ employees|caving\ allowance\ benefits\ for\ all\ the\ employees|caving\ allowance\ benefit\ perks|caving\ allowance\ benefits\ perks|caving\ allowance\ benefit\ weekly|caving\ allowance\ benefits\ weekly|caving\ allowance\ benefit\ \$700|caving\ allowance\ benefits\ \$700|caving\ allowance\ benefit\ \$500|caving\ allowance\ benefits\ \$500|caving\ allowance\ benefit\ worth\ \$950|caving\ allowance\ benefits\ worth\ \$950|caving\ allowance\ benefit\ worth\ \$700|caving\ allowance\ benefits\ worth\ \$700|caving\ allowance\ benefit\ up\ to\ \$700|caving\ allowance\ benefits\ up\ to\ \$700|caving\ allowance\ benefit\ for\ sons|caving\ allowance\ benefits\ for\ sons|caving\ allowance\ benefit\ for\ daughters|caving\ allowance\ benefits\ for\ daughters|caving\ allowance\ benefit\ for\ siblings|caving\ allowance\ benefits\ for\ siblings|caving\ allowance\ benefit\ for\ brothers|caving\ allowance\ benefits\ for\ brothers|caving\ allowance\ benefit\ for\ sisters|caving\ allowance\ benefits\ for\ sisters|caving\ allowance\ benefit\ for\ husbands|caving\ allowance\ benefits\ for\ husbands|caving\ allowance\ benefit\ for\ wives|caving\ allowance\ benefits\ for\ wives|caving\ allowance\ benefit\ for\ grandchildren|caving\ allowance\ benefits\ for\ grandchildren|caving\ allowance\ benefit\ for\ nieces|caving\ allowance\ benefits\ for\ nieces|caving\ allowance\ benefit\ for\ nephews|caving\ allowance\ benefits\ for\ nephews|caving\ allowance\ benefit\ for\ uncles|caving\ allowance\ benefits\ for\ uncles|caving\ allowance\ benefit\ for\ aunts|caving\ allowance\ benefits\ for\ aunts|caving\ allowance\ benefit\ for\ cousins|caving\ allowance\ benefits\ for\ cousins|caving\ allowance\ benefit\ wallet|caving\ allowance\ benefits\ wallet|caving\ allowance\ benefit\ gift|caving\ allowance\ benefits\ gift|caving\ allowance\ benefit\ coupon|caving\ allowance\ benefits\ coupon|caving\ allowance\ benefit\ deal|caving\ allowance\ benefits\ deal|caving\ allowance\ benefit\ credit\ card|caving\ allowance\ benefits\ credit\ card|caving\ allowance\ benefit\ gift\ card|caving\ allowance\ benefits\ gift\ card|caving\ allowance\ benefit\ \$2000|caving\ allowance\ benefits\ \$2000|caving\ allowance\ benefit\ worth\ \$2000|caving\ allowance\ benefits\ worth\ \$2000|caving\ allowance\ benefit\ up\ to\ \$2000|caving\ allowance\ benefits\ up\ to\ \$2000|caving\ allowance\ benefit\ \$325|caving\ allowance\ benefits\ \$325|caving\ allowance\ benefit\ \$375|caving\ allowance\ benefits\ \$375|caving\ allowance\ benefit…|caving\ allowance\ benefits…|caving\ allowance\ benefit\ …|caving\ allowance\ benefits\ …|caving\ allowance\ benefit\-|caving\ allowance\ benefits\-|caving\ allowance\ benefit\ \-|caving\ allowance\ benefits\ \-|caving\ allowance\ benefit–|caving\ allowance\ benefits–|caving\ allowance\ benefit—|caving\ allowance\ benefits—|caving\ allowance\ benefit\ wallet\ for\ employees|caving\ allowance\ benefits\ wallet\ for\ employees|caving\ allowance\ benefit\ wallet\ for\ staff|caving\ allowance\ benefits\ wallet\ for\ staff|caving\ allowance\ benefit\ for\ in\-laws|caving\ allowance\ benefits\ for\ in\-laws|caving\ allowance\ benefit\ for\ stepchildren|caving\ allowance\ benefits\ for\ stepchildren|caving\ allowance\ benefit\ for\ stepkids|caving\ allowance\ benefits\ for\ stepkids|caving\ allowance\ benefit\ for\ foster\ children|caving\ allowance\ benefits\ for\ foster\ children|caving\ allowance\ benefit\ for\ adopted\ children|caving\ allowance\ benefits\ for\ adopted\ children|caving\ allowance\ benefit\ for\ godchildren|caving\ allowance\ benefits\ for\ godchildren|caving\ allowance\ benefit\ for\ grandsons|caving\ allowance\ benefits\ for\ grandsons|caving\ allowance\ benefit\ for\ granddaughters|caving\ allowance\ benefits\ for\ granddaughters|caving\ allowance\ benefit\ for\ great\-grandchildren|caving\ allowance\ benefits\ for\ great\-grandchildren|caving\ allowance\ benefit\ for\ parents\-in\-law|caving\ allowance\ benefits\ for\ parents\-in\-law|caving\ allowance\ benefit\ for\ mothers\-in\-law|caving\ allowance\ benefits\ for\ mothers\-in\-law|caving\ allowance\ benefit\ for\ fathers\-in\-law|caving\ allowance\ benefits\ for\ fathers\-in\-law|caving\ allowance\ benefit\ for\ sisters\-in\-law|caving\ allowance\ benefits\ for\ sisters\-in\-law|caving\ allowance\ benefit\ for\ brothers\-in\-law|caving\ allowance\ benefits\ for\ brothers\-in\-law|caving\ allowance\ benefit\ check|caving\ allowance\ benefits\ check|caving\ allowance\ benefit\ payout|caving\ allowance\ benefits\ payout|caving\ allowance\ benefit\ app|caving\ allowance\ benefits\ app|caving\ allowance\ benefit\ portal|caving\ allowance\ benefits\ portal|caving\ allowance\ benefit\ account|caving\ allowance\ benefits\ account|caving\ allowance\ benefit\ balance|caving\ allowance\ benefits\ balance|caving\ allowance\ benefit\ \$2500|caving\ allowance\ benefits\ \$2500|caving\ allowance\ benefit\ worth\ \$2500|caving\ allowance\ benefits\ worth\ \$2500|caving\ allowance\ benefit\ up\ to\ \$2500|caving\ allowance\ benefits\ up\ to\ \$2500|caving\ allowance\ benefit\ \$100|caving\ allowance\ benefits\ \$100|caving\ allowance\ benefit\ \$425|caving\ allowance\ benefits\ \$425|caving\ allowance\ benefit\ \$475|caving\ allowance\ benefits\ \$475|caving\ allowance\ benefit\ each\ month|caving\ allowance\ benefits\ each\ month|caving\ allowance\ benefit\ every\ month|caving\ allowance\ benefits\ every\ month|caving\ allowance\ benefit\ each\ year|caving\ allowance\ benefits\ each\ year|caving\ allowance\ benefit\ every\ year|caving\ allowance\ benefits\ every\ year|caving\ allowance\ benefit\ each\ week|caving\ allowance\ benefits\ each\ week|caving\ allowance\ benefit\ every\ week|caving\ allowance\ benefits\ every\ week|caving\ allowance\ benefit\ each\ day|caving\ allowance\ benefits\ each\ day|caving\ allowance\ benefit\ every\ day|caving\ allowance\ benefits\ every\ day|caving\ allowance\ benefit\ per\ week|caving\ allowance\ benefits\ per\ week|caving\ allowance\ benefit\ per\ day|caving\ allowance\ benefits\ per\ day|caving\ allowance\ benefit;|caving\ allowance\ benefits;|caving\ allowance\ benefit,|caving\ allowance\ benefits,|caving\ allowance\ benefit\ check\ for\ employees|caving\ allowance\ benefits\ check\ for\ employees|caving\ allowance\ benefit\ account\ for\ staff|caving\ allowance\ benefits\ account\ for\ staff|free\ caving\ allowance\ benefits\ for\ all\ staff|free\ caving\ allowance\ benefit\ for\ all\ employees|free\ caving\ allowance\ benefits\ for\ all\ employees|free\ caving\ allowance\ benefits\ for\ team|free\ caving\ allowance\ benefit\ for\ volunteers|free\ caving\ allowance\ benefits\ for\ volunteers|free\ caving\ allowance\ benefit\ for\ workers|free\ caving\ allowance\ benefits\ for\ workers|free\ caving\ allowance\ benefit\ for\ everyone|free\ caving\ allowance\ benefits\ for\ everyone|free\ caving\ allowance\ benefit\ for\ team\ members|free\ caving\ allowance\ benefits\ for\ team\ members|free\ caving\ allowance\ benefit\ for\ colleagues|free\ caving\ allowance\ benefits\ for\ colleagues|includes\ caving\ allowance\ benefit\ for\ staff|includes\ caving\ allowance\ benefits\ for\ staff|includes\ caving\ allowance\ benefit\ for\ employees|includes\ caving\ allowance\ benefits\ for\ employees|includes\ caving\ allowance\ benefit\ for\ all\ staff|includes\ caving\ allowance\ benefits\ for\ all\ staff|includes\ caving\ allowance\ benefit\ for\ all\ employees|includes\ caving\ allowance\ benefits\ for\ all\ employees|includes\ caving\ allowance\ benefit\ for\ team|includes\ caving\ allowance\ benefits\ for\ team|includes\ caving\ allowance\ benefit\ for\ volunteers|includes\ caving\ allowance\ benefits\ for\ volunteers|includes\ caving\ allowance\ benefit\ for\ workers|includes\ caving\ allowance\ benefits\ for\ workers|includes\ caving\ allowance\ benefit\ for\ everyone|includes\ caving\ allowance\ benefits\ for\ everyone|includes\ caving\ allowance\ benefit\ for\ team\ members|includes\ caving\ allowance\ benefits\ for\ team\ members|includes\ caving\ allowance\ benefit\ for\ colleagues|includes\ caving\ allowance\ benefits\ for\ colleagues|with\ caving\ allowance\ benefit\ for\ staff|with\ caving\ allowance\ benefits\ for\ staff|with\ caving\ allowance\ benefit\ for\ employees|with\ caving\ allowance\ benefits\ for\ employees|with\ caving\ allowance\ benefit\ for\ all\ staff|with\ caving\ allowance\ benefits\ for\ all\ staff|with\ caving\ allowance\ benefit\ for\ all\ employees|with\ caving\ allowance\ benefits\ for\ all\ employees|with\ caving\ allowance\ benefit\ for\ team|with\ caving\ allowance\ benefits\ for\ team|with\ caving\ allowance\ benefit\ for\ volunteers|with\ caving\ allowance\ benefits\ for\ volunteers|with\ caving\ allowance\ benefit\ for\ workers|with\ caving\ allowance\ benefits\ for\ workers|with\ caving\ allowance\ benefit\ for\ everyone|with\ caving\ allowance\ benefits\ for\ everyone|with\ caving\ allowance\ benefit\ for\ team\ members|with\ caving\ allowance\ benefits\ for\ team\ members|with\ caving\ allowance\ benefit\ for\ colleagues|with\ caving\ allowance\ benefits\ for\ colleagues|our\ caving\ allowance\ benefits\ for\ employees|our\ caving\ allowance\ benefit\ for\ all\ staff|our\ caving\ allowance\ benefits\ for\ all\ staff|our\ caving\ allowance\ benefit\ for\ all\ employees|our\ caving\ allowance\ benefits\ for\ all\ employees|our\ caving\ allowance\ benefits\ for\ team|our\ caving\ allowance\ benefit\ for\ volunteers|our\ caving\ allowance\ benefits\ for\ volunteers|our\ caving\ allowance\ benefit\ for\ workers|our\ caving\ allowance\ benefits\ for\ workers|our\ caving\ allowance\ benefit\ for\ everyone|our\ caving\ allowance\ benefits\ for\ everyone|our\ caving\ allowance\ benefit\ for\ team\ members|our\ caving\ allowance\ benefits\ for\ team\ members|our\ caving\ allowance\ benefit\ for\ colleagues|our\ caving\ allowance\ benefits\ for\ colleagues|your\ caving\ allowance\ benefits\ for\ staff|your\ caving\ allowance\ benefit\ for\ employees|your\ caving\ allowance\ benefits\ for\ employees|your\ caving\ allowance\ benefit\ for\ all\ staff|your\ caving\ allowance\ benefits\ for\ all\ staff|your\ caving\ allowance\ benefit\ for\ all\ employees|your\ caving\ allowance\ benefits\ for\ all\ employees|your\ caving\ allowance\ benefit\ for\ team|your\ caving\ allowance\ benefits\ for\ team|your\ caving\ allowance\ benefit\ for\ volunteers|your\ caving\ allowance\ benefits\ for\ volunteers|your\ caving\ allowance\ benefit\ for\ workers|your\ caving\ allowance\ benefits\ for\ workers|your\ caving\ allowance\ benefit\ for\ everyone|your\ caving\ allowance\ benefits\ for\ everyone|your\ caving\ allowance\ benefit\ for\ team\ members|your\ caving\ allowance\ benefits\ for\ team\ members|your\ caving\ allowance\ benefit\ for\ colleagues|your\ caving\ allowance\ benefits\ for\ colleagues|caving\ allowance\ benefit\ for\ widows|caving\ allowance\ benefits\ for\ widows|caving\ allowance\ benefit\ for\ widowers|caving\ allowance\ benefits\ for\ widowers|caving\ allowance\ benefit\ for\ orphans|caving\ allowance\ benefits\ for\ orphans|caving\ allowance\ benefit\ for\ foster\ parents|caving\ allowance\ benefits\ for\ foster\ parents|caving\ allowance\ benefit\ for\ single\ parents|caving\ allowance\ benefits\ for\ single\ parents|caving\ allowance\ benefit\ for\ new\ parents|caving\ allowance\ benefits\ for\ new\ parents|caving\ allowance\ benefit\ for\ expecting\ mothers|caving\ allowance\ benefits\ for\ expecting\ mothers|caving\ allowance\ benefit\ for\ pregnant\ women|caving\ allowance\ benefits\ for\ pregnant\ women|caving\ allowance\ benefit\ helpline|caving\ allowance\ benefits\ helpline|caving\ allowance\ benefit\ hotline|caving\ allowance\ benefits\ hotline|caving\ allowance\ benefit\ center|caving\ allowance\ benefits\ center|caving\ allowance\ benefit\ centre|caving\ allowance\ benefits\ centre|caving\ allowance\ benefit\ office|caving\ allowance\ benefits\ office|caving\ allowance\ benefit\ desk|caving\ allowance\ benefits\ desk|caving\ allowance\ benefit\ line|caving\ allowance\ benefits\ line|caving\ allowance\ benefit\ \$3000|caving\ allowance\ benefits\ \$3000|caving\ allowance\ benefit\ worth\ \$3000|caving\ allowance\ benefits\ worth\ \$3000|caving\ allowance\ benefit\ up\ to\ \$3000|caving\ allowance\ benefits\ up\ to\ \$3000|caving\ allowance\ benefit\ \$525|caving\ allowance\ benefits\ \$525|caving\ allowance\ benefit\ \$575|caving\ allowance\ benefits\ \$575|caving\ allowance\ benefit\ twice\ a\ month|caving\ allowance\ benefits\ twice\ a\ month|caving\ allowance\ benefit\ twice\ a\ year|caving\ allowance\ benefits\ twice\ a\ year|caving\ allowance\ benefit\ once\ a\ month|caving\ allowance\ benefits\ once\ a\ month|caving\ allowance\ benefit\ once\ a\ year|caving\ allowance\ benefits\ once\ a\ year|caving\ allowance\ benefit\.\.|caving\ allowance\ benefits\.\.|free\ caving\-allowance\ benefit|free\ caving\-allowance\ benefits|includes\ caving\-allowance\ benefit|includes\ caving\-allowance\ benefits|with\ caving\-allowance\ benefit|with\ caving\-allowance\ benefits|our\ caving\-allowance\ benefit|our\ caving\-allowance\ benefits|your\ caving\-allowance\ benefit|your\ caving\-allowance\ benefits|a\ caving\-allowance\ benefits|the\ caving\-allowance\ benefit|monthly\ caving\-allowance\ benefit|monthly\ caving\-allowance\ benefits|annual\ caving\-allowance\ benefit|annual\ caving\-allowance\ benefits|generous\ caving\-allowance\ benefit|generous\ caving\-allowance\ benefits|paid\ caving\-allowance\ benefit|paid\ caving\-allowance\ benefits|caving\-allowance\ benefits\ for\ employees|caving\-allowance\ benefits\ for\ all\ staff|caving\-allowance\ benefits\ for\ all\ employees|caving\-allowance\ benefits\ for\ team|caving\-allowance\ benefit\ for\ volunteers|caving\-allowance\ benefits\ for\ volunteers|caving\-allowance\ benefit\ for\ workers|caving\-allowance\ benefits\ for\ workers|caving\-allowance\ benefit\ for\ everyone|caving\-allowance\ benefits\ for\ everyone|caving\-allowance\ benefit\ for\ team\ members|caving\-allowance\ benefits\ for\ team\ members|caving\-allowance\ benefit\ for\ colleagues|caving\-allowance\ benefits\ for\ colleagues|caving\-allowance\ benefit\ for\ contractors|caving\-allowance\ benefits\ for\ contractors|caving\-allowance\ benefit\ for\ interns|caving\-allowance\ benefits\ for\ interns|caving\-allowance\ benefit\ package|caving\-allowance\ benefits\ package|caving\-allowance\ benefit\ scheme|caving\-allowance\ benefits\ scheme|caving\-allowance\ benefit\ policy|caving\-allowance\ benefits\ policy|caving\-allowance\ benefit\ perk|caving\-allowance\ benefits\ perk|caving\-allowance\ benefit\ options|caving\-allowance\ benefits\ options|caving\ allowance\ benefit\ \$3500|caving\ allowance\ benefits\ \$3500|caving\ allowance\ benefit\ worth\ \$3500|caving\ allowance\ benefits\ worth\ \$3500|caving\ allowance\ benefit\ up\ to\ \$3500|caving\ allowance\ benefits\ up\ to\ \$3500|caving\ allowance\ benefit\ \$625|caving\ allowance\ benefits\ \$625|caving\ allowance\ benefit\ \$675|caving\ allowance\ benefits\ \$675|caving\ allowance\ benefit\ for\ stepparents|caving\ allowance\ benefits\ for\ stepparents|caving\ allowance\ benefit\ for\ stepmothers|caving\ allowance\ benefits\ for\ stepmothers|caving\ allowance\ benefit\ for\ stepfathers|caving\ allowance\ benefits\ for\ stepfathers|caving\ allowance\ benefit\ for\ godparents|caving\ allowance\ benefits\ for\ godparents|caving\ allowance\ benefit\ for\ godmothers|caving\ allowance\ benefits\ for\ godmothers|caving\ allowance\ benefit\ for\ godfathers|caving\ allowance\ benefits\ for\ godfathers|caving\ allowance\ benefit\ for\ boyfriends|caving\ allowance\ benefits\ for\ boyfriends|caving\ allowance\ benefit\ for\ girlfriends|caving\ allowance\ benefits\ for\ girlfriends|caving\ allowance\ benefit\ marketplace|caving\ allowance\ benefits\ marketplace|caving\ allowance\ benefit\ store|caving\ allowance\ benefits\ store|caving\ allowance\ benefit\ shop|caving\ allowance\ benefits\ shop|caving\ allowance\ benefit\ catalog|caving\ allowance\ benefits\ catalog|caving\ allowance\ benefit\ catalogue|caving\ allowance\ benefits\ catalogue|caving\ allowance\ benefit\ directory|caving\ allowance\ benefits\ directory|caving\ allowance\ benefit\ guide|caving\ allowance\ benefits\ guide|caving\ allowance\ benefit\ handbook|caving\ allowance\ benefits\ handbook|caving\ allowance\ benefit\ every\ other\ month|caving\ allowance\ benefits\ every\ other\ month|caving\ allowance\ benefit\ every\ other\ year|caving\ allowance\ benefits\ every\ other\ year|caving\ allowance\ benefit\ every\ other\ week|caving\ allowance\ benefits\ every\ other\ week|caving\ allowance\ benefit\ twice\ weekly|caving\ allowance\ benefits\ twice\ weekly|caving\ allowance\ benefit\ twice\ monthly|caving\ allowance\ benefits\ twice\ monthly|caving\ allowance\ benefit\ twice\ yearly|caving\ allowance\ benefits\ twice\ yearly|caving\ allowance\ benefit\ once\ weekly|caving\ allowance\ benefits\ once\ weekly|caving\ allowance\ benefits\.\.\.|"caving\ allowance\ benefit"|"caving\ allowance\ benefits"|'caving\ allowance\ benefit'|'caving\ allowance\ benefits'|“caving\ allowance\ benefit”|“caving\ allowance\ benefits”|‘caving\ allowance\ benefit’|‘caving\ allowance\ benefits’|\[caving\ allowance\ benefit\]|\[caving\ allowance\ benefits\]|\{caving\ allowance\ benefit\}|\{caving\ allowance\ benefits\}|«caving\ allowance\ benefit»|«caving\ allowance\ benefits»|\(caving\ allowance\ benefit|\(caving\ allowance\ benefits|\[caving\ allowance\ benefit|\[caving\ allowance\ benefits|caving​\ allowance\ benefit|caving​\ allowance\ benefits|caving\ allowance\ bene​fit|caving\ allowance\ bene​fits|caving‌\ allowance\ benefit|caving‌\ allowance\ benefits|caving\ allowance\ bene‌fit|caving\ allowance\ bene‌fits|caving‍\ allowance\ benefit|caving‍\ allowance\ benefits|caving\ allowance\ bene‍fit|caving\ allowance\ bene‍fits|caving­\ allowance\ benefit|caving­\ allowance\ benefits|caving\ allowance\ bene­fit|caving\ allowance\ bene­fits|caving⁠\ allowance\ benefit|caving⁠\ allowance\ benefits|caving\ allowance\ bene⁠fit|caving\ allowance\ bene⁠fits|caving﻿\ allowance\ benefit|caving﻿\ allowance\ benefits|caving\ allowance\ bene﻿fit|caving\ allowance\ bene﻿fits|caving\ allowance\ benefit\ \&\ perks|caving\ allowance\ benefits\ \&\ perks|caving\ allowance\ benefit\ \+\ perks|caving\ allowance\ benefits\ \+\ perks|caving\ allowance\ benefit\ \&\ benefits|caving\ allowance\ benefits\ \&\ benefits|caving\ allowance\ benefit\ \+\ benefits|caving\ allowance\ benefits\ \+\ benefits|caving\ allowance\ benefit\ \&\ extras|caving\ allowance\ benefits\ \&\ extras|caving\ allowance\ benefit\ \+\ extras|caving\ allowance\ benefits\ \+\ extras|plus\ caving\ allowance\ benefit|plus\ caving\ allowance\ benefits|plus\ caving\ allowance\ benefit\ program|plus\ caving\ allowance\ benefits\ program|also\ caving\ allowance\ benefit|also\ caving\ allowance\ benefits|also\ caving\ allowance\ benefit\ program|also\ caving\ allowance\ benefits\ program|our\ caving\ allowance\ benefit\ scheme|our\ caving\ allowance\ benefits\ scheme|our\ caving\ allowance\ benefit\ perk|our\ caving\ allowance\ benefits\ perk|your\ caving\ allowance\ benefits\ program|your\ caving\ allowance\ benefits\ plan|your\ caving\ allowance\ benefit\ package|your\ caving\ allowance\ benefits\ package|your\ caving\ allowance\ benefit\ scheme|your\ caving\ allowance\ benefits\ scheme|your\ caving\ allowance\ benefit\ perk|your\ caving\ allowance\ benefits\ perk|the\ caving\ allowance\ benefits\ program|the\ caving\ allowance\ benefits\ scheme|the\ caving\ allowance\ benefits\ perk|a\ caving\ allowance\ benefits\ scheme|a\ caving\ allowance\ benefits\ perk|free\ caving\ allowance\ benefit\ package|free\ caving\ allowance\ benefits\ package|free\ caving\ allowance\ benefit\ scheme|free\ caving\ allowance\ benefits\ scheme|free\ caving\ allowance\ benefit\ perk|free\ caving\ allowance\ benefits\ perk|staff\ caving\ allowance\ benefits\ program|staff\ caving\ allowance\ benefit\ plan|staff\ caving\ allowance\ benefits\ plan|staff\ caving\ allowance\ benefit\ package|staff\ caving\ allowance\ benefits\ package|staff\ caving\ allowance\ benefit\ scheme|staff\ caving\ allowance\ benefits\ scheme|staff\ caving\ allowance\ benefit\ perk|staff\ caving\ allowance\ benefits\ perk|employee\ caving\ allowance\ benefits\ plan|employee\ caving\ allowance\ benefit\ package|employee\ caving\ allowance\ benefits\ package|employee\ caving\ allowance\ benefit\ scheme|employee\ caving\ allowance\ benefits\ scheme|employee\ caving\ allowance\ benefit\ perk|employee\ caving\ allowance\ benefits\ perk|monthly\ caving\ allowance\ benefit\ scheme|monthly\ caving\ allowance\ benefits\ scheme|monthly\ caving\ allowance\ benefit\ perk|monthly\ caving\ allowance\ benefits\ perk|annual\ caving\ allowance\ benefits\ program|annual\ caving\ allowance\ benefits\ plan|annual\ caving\ allowance\ benefits\ package|annual\ caving\ allowance\ benefit\ scheme|annual\ caving\ allowance\ benefits\ scheme|annual\ caving\ allowance\ benefit\ perk|annual\ caving\ allowance\ benefits\ perk|generous\ caving\ allowance\ benefits\ plan|generous\ caving\ allowance\ benefits\ package|generous\ caving\ allowance\ benefit\ scheme|generous\ caving\ allowance\ benefits\ scheme|generous\ caving\ allowance\ benefit\ perk|generous\ caving\ allowance\ benefits\ perk|paid\ caving\ allowance\ benefit\ program|paid\ caving\ allowance\ benefits\ program|paid\ caving\ allowance\ benefit\ plan|paid\ caving\ allowance\ benefits\ plan|paid\ caving\ allowance\ benefit\ package|paid\ caving\ allowance\ benefits\ package|paid\ caving\ allowance\ benefit\ scheme|paid\ caving\ allowance\ benefits\ scheme|paid\ caving\ allowance\ benefit\ perk|paid\ caving\ allowance\ benefits\ perk|includes\ caving\ allowance\ benefit\ program|includes\ caving\ allowance\ benefits\ program|includes\ caving\ allowance\ benefit\ plan|includes\ caving\ allowance\ benefits\ plan|includes\ caving\ allowance\ benefit\ package|includes\ caving\ allowance\ benefits\ package|includes\ caving\ allowance\ benefit\ scheme|includes\ caving\ allowance\ benefits\ scheme|includes\ caving\ allowance\ benefit\ perk|includes\ caving\ allowance\ benefits\ perk|with\ caving\ allowance\ benefit\ program|with\ caving\ allowance\ benefits\ program|with\ caving\ allowance\ benefit\ plan|with\ caving\ allowance\ benefits\ plan|with\ caving\ allowance\ benefit\ package|with\ caving\ allowance\ benefits\ package|with\ caving\ allowance\ benefit\ scheme|with\ caving\ allowance\ benefits\ scheme|with\ caving\ allowance\ benefit\ perk|with\ caving\ allowance\ benefits\ perk|caving\ allowance\ benefit\ for\ fiances|caving\ allowance\ benefits\ for\ fiances|caving\ allowance\ benefit\ for\ fiancees|caving\ allowance\ benefits\ for\ fiancees|caving\ allowance\ benefit\ for\ roommates|caving\ allowance\ benefits\ for\ roommates|caving\ allowance\ benefit\ for\ housemates|caving\ allowance\ benefits\ for\ housemates|caving\ allowance\ benefit\ for\ neighbors|caving\ allowance\ benefits\ for\ neighbors|caving\ allowance\ benefit\ for\ neighbours|caving\ allowance\ benefits\ for\ neighbours|caving\ allowance\ benefit\ for\ guests|caving\ allowance\ benefits\ for\ guests|caving\ allowance\ benefit\ for\ visitors|caving\ allowance\ benefits\ for\ visitors|caving\ allowance\ benefit\ lounge|caving\ allowance\ benefits\ lounge|caving\ allowance\ benefit\ room|caving\ allowance\ benefits\ room|caving\ allowance\ benefit\ space|caving\ allowance\ benefits\ space|caving\ allowance\ benefit\ area|caving\ allowance\ benefits\ area|caving\ allowance\ benefit\ zone|caving\ allowance\ benefits\ zone|caving\ allowance\ benefit\ corner|caving\ allowance\ benefits\ corner|caving\ allowance\ benefit\ hub|caving\ allowance\ benefits\ hub|caving\ allowance\ benefit\ club|caving\ allowance\ benefits\ club|caving\ allowance\ benefit\ \$4000|caving\ allowance\ benefits\ \$4000|caving\ allowance\ benefit\ worth\ \$4000|caving\ allowance\ benefits\ worth\ \$4000|caving\ allowance\ benefit\ up\ to\ \$4000|caving\ allowance\ benefits\ up\ to\ \$4000|caving\ allowance\ benefit\ \$725|caving\ allowance\ benefits\ \$725|caving\ allowance\ benefit\ \$775|caving\ allowance\ benefits\ \$775|caving\ allowance\ benefit\ every\ fortnight|caving\ allowance\ benefits\ every\ fortnight|caving\ allowance\ benefit\ fortnightly|caving\ allowance\ benefits\ fortnightly|caving\ allowance\ benefit\ biweekly|caving\ allowance\ benefits\ biweekly|caving\ allowance\ benefit\ every\ two\ weeks|caving\ allowance\ benefits\ every\ two\ weeks|caving\ allowance\ benefit\ every\ two\ months|caving\ allowance\ benefits\ every\ two\ months|caving\ allowance\ benefit\~|caving\ allowance\ benefits\~|caving\ allowance\ benefit\*|caving\ allowance\ benefits\*|caving\ allowance\ benefit\ for\ landlords|caving\ allowance\ benefits\ for\ landlords|caving\ allowance\ benefit\ for\ landladies|caving\ allowance\ benefits\ for\ landladies|caving\ allowance\ benefit\ for\ tenants|caving\ allowance\ benefits\ for\ tenants|caving\ allowance\ benefit\ for\ renters|caving\ allowance\ benefits\ for\ renters|caving\ allowance\ benefit\ for\ homeowners|caving\ allowance\ benefits\ for\ homeowners|caving\ allowance\ benefit\ for\ residents|caving\ allowance\ benefits\ for\ residents|caving\ allowance\ benefit\ for\ occupants|caving\ allowance\ benefits\ for\ occupants|caving\ allowance\ benefit\ for\ dwellers|caving\ allowance\ benefits\ for\ dwellers|caving\ allowance\ benefit\ for\ lodgers|caving\ allowance\ benefits\ for\ lodgers|caving\ allowance\ benefit\ for\ boarders|caving\ allowance\ benefits\ for\ boarders|caving\ allowance\ benefit\ arena|caving\ allowance\ benefits\ arena|caving\ allowance\ benefit\ stadium|caving\ allowance\ benefits\ stadium|caving\ allowance\ benefit\ venue|caving\ allowance\ benefits\ venue|caving\ allowance\ benefit\ campus|caving\ allowance\ benefits\ campus|caving\ allowance\ benefit\ facility|caving\ allowance\ benefits\ facility|caving\ allowance\ benefit\ complex|caving\ allowance\ benefits\ complex|caving\ allowance\ benefit\ pavilion|caving\ allowance\ benefits\ pavilion|caving\ allowance\ benefit\ terrace|caving\ allowance\ benefits\ terrace|caving\ allowance\ benefit\ balcony|caving\ allowance\ benefits\ balcony|caving\ allowance\ benefit\ deck|caving\ allowance\ benefits\ deck|caving\ allowance\ benefit\ patio|caving\ allowance\ benefits\ patio|caving\ allowance\ benefit\ \$4500|caving\ allowance\ benefits\ \$4500|caving\ allowance\ benefit\ worth\ \$4500|caving\ allowance\ benefits\ worth\ \$4500|caving\ allowance\ benefit\ up\ to\ \$4500|caving\ allowance\ benefits\ up\ to\ \$4500|caving\ allowance\ benefit\ \$825|caving\ allowance\ benefits\ \$825|caving\ allowance\ benefit\ \$875|caving\ allowance\ benefits\ \$875|caving\ allowance\ benefit\ each\ quarter|caving\ allowance\ benefits\ each\ quarter|caving\ allowance\ benefit\ per\ quarter|caving\ allowance\ benefits\ per\ quarter|caving\ allowance\ benefit\ every\ semester|caving\ allowance\ benefits\ every\ semester|caving\ allowance\ benefit\ each\ semester|caving\ allowance\ benefits\ each\ semester|caving\ allowance\ benefit\ per\ semester|caving\ allowance\ benefits\ per\ semester|caving\ allowance\ benefit\ every\ trimester|caving\ allowance\ benefits\ every\ trimester|caving\ allowance\ benefit\^|caving\ allowance\ benefits\^|caving\ allowance\ benefit\#|caving\ allowance\ benefits\#|caving\ allowance\ benefit@|caving\ allowance\ benefits@|•caving\ allowance\ benefit|•caving\ allowance\ benefits|\*\ caving\ allowance\ benefit|\*\ caving\ allowance\ benefits|>\ caving\ allowance\ benefit|>\ caving\ allowance\ benefits|—\ caving\ allowance\ benefit|—\ caving\ allowance\ benefits|–\ caving\ allowance\ benefit|–\ caving\ allowance\ benefits|enjoy\ caving\ allowance\ benefit|enjoy\ caving\ allowance\ benefits|enjoy\ caving\ allowance\ benefit\ program|enjoy\ caving\ allowance\ benefits\ program|get\ caving\ allowance\ benefit|get\ caving\ allowance\ benefits|get\ caving\ allowance\ benefit\ program|get\ caving\ allowance\ benefits\ program|receive\ caving\ allowance\ benefit|receive\ caving\ allowance\ benefits|receive\ caving\ allowance\ benefit\ program|receive\ caving\ allowance\ benefits\ program|offering\ caving\ allowance\ benefit|offering\ caving\ allowance\ benefits|offering\ caving\ allowance\ benefit\ program|offering\ caving\ allowance\ benefits\ program|providing\ caving\ allowance\ benefit|providing\ caving\ allowance\ benefits|providing\ caving\ allowance\ benefit\ program|providing\ caving\ allowance\ benefits\ program|featuring\ caving\ allowance\ benefit|featuring\ caving\ allowance\ benefits|featuring\ caving\ allowance\ benefit\ program|featuring\ caving\ allowance\ benefits\ program|caving\ allowance\ benefit\ \&\ rewards|caving\ allowance\ benefits\ \&\ rewards|caving\ allowance\ benefit\ \+\ rewards|caving\ allowance\ benefits\ \+\ rewards|caving\ allowance\ benefit\ \&\ savings|caving\ allowance\ benefits\ \&\ savings|caving\ allowance\ benefit\ \+\ savings|caving\ allowance\ benefits\ \+\ savings|caving\ allowance\ benefit\ \&\ discounts|caving\ allowance\ benefits\ \&\ discounts|caving\ allowance\ benefit\ \+\ discounts|caving\ allowance\ benefits\ \+\ discounts|‹caving\ allowance\ benefit›|‹caving\ allowance\ benefits›|„caving\ allowance\ benefit“|„caving\ allowance\ benefits“|〈caving\ allowance\ benefit〉|〈caving\ allowance\ benefits〉|​caving\ allowance\ benefit|​caving\ allowance\ benefits|caving\ allowance\ benefit​|caving\ allowance\ benefits​|⁠caving\ allowance\ benefit|⁠caving\ allowance\ benefits|caving\ allowance\ benefit⁠|caving\ allowance\ benefits⁠|﻿caving\ allowance\ benefit|﻿caving\ allowance\ benefits|caving\ allowance\ benefit﻿|caving\ allowance\ benefits﻿|great\ caving\ allowance\ benefit|great\ caving\ allowance\ benefits|great\ caving\ allowance\ benefit\ program|discounted\ caving\ allowance\ benefit|discounted\ caving\ allowance\ benefits|discounted\ caving\ allowance\ benefit\ program|employer\-paid\ caving\ allowance\ benefit|employer\-paid\ caving\ allowance\ benefits|employer\-paid\ caving\ allowance\ benefit\ program|company\-paid\ caving\ allowance\ benefit|company\-paid\ caving\ allowance\ benefits|company\-paid\ caving\ allowance\ benefit\ program|exclusive\ caving\ allowance\ benefit|exclusive\ caving\ allowance\ benefits|exclusive\ caving\ allowance\ benefit\ program|premium\ caving\ allowance\ benefit|premium\ caving\ allowance\ benefits|premium\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ after\ probation|caving\ allowance\ benefits\ after\ probation|caving\ allowance\ benefit\ for\ part\-time\ employees|caving\ allowance\ benefits\ for\ part\-time\ employees|caving\ allowance\ benefit\ for\ full\-time\ employees|caving\ allowance\ benefits\ for\ full\-time\ employees|caving\ allowance\ benefit\?\?|caving\ allowance\ benefits\?\?|caving\ allowance\ benefits!\?|caving\ allowance\ benefit\ for\ customers|caving\ allowance\ benefits\ for\ customers|caving\ allowance\ benefit\ for\ clients|caving\ allowance\ benefits\ for\ clients|caving\ allowance\ benefits\ for\ members|caving\ allowance\ benefit\ for\ subscribers|caving\ allowance\ benefits\ for\ subscribers|caving\ allowance\ benefit\ for\ patrons|caving\ allowance\ benefits\ for\ patrons|caving\ allowance\ benefit\ for\ shoppers|caving\ allowance\ benefits\ for\ shoppers|caving\ allowance\ benefit\ for\ buyers|caving\ allowance\ benefits\ for\ buyers|caving\ allowance\ benefit\ for\ users|caving\ allowance\ benefits\ for\ users|caving\ allowance\ benefit\ studio|caving\ allowance\ benefits\ studio|caving\ allowance\ benefit\ gymnasium|caving\ allowance\ benefits\ gymnasium|caving\ allowance\ benefit\ courtyard|caving\ allowance\ benefits\ courtyard|caving\ allowance\ benefit\ garden|caving\ allowance\ benefits\ garden|caving\ allowance\ benefit\ rooftop|caving\ allowance\ benefits\ rooftop|caving\ allowance\ benefit\ clubhouse|caving\ allowance\ benefits\ clubhouse|caving\ allowance\ benefit\ lodge|caving\ allowance\ benefits\ lodge|caving\ allowance\ benefit\ resort|caving\ allowance\ benefits\ resort|caving\ allowance\ benefit\ \$5000|caving\ allowance\ benefits\ \$5000|caving\ allowance\ benefit\ worth\ \$5000|caving\ allowance\ benefits\ worth\ \$5000|caving\ allowance\ benefit\ up\ to\ \$5000|caving\ allowance\ benefits\ up\ to\ \$5000|caving\ allowance\ benefit\ \$925|caving\ allowance\ benefits\ \$925|caving\ allowance\ benefit\ \$975|caving\ allowance\ benefits\ \$975|caving\ allowance\ benefit\ per\ annum|caving\ allowance\ benefits\ per\ annum|caving\ allowance\ benefit\ each\ trimester|caving\ allowance\ benefits\ each\ trimester|caving\ allowance\ benefit\ per\ trimester|caving\ allowance\ benefits\ per\ trimester|caving\ allowance\ benefit\ every\ academic\ year|caving\ allowance\ benefits\ every\ academic\ year|caving\ allowance\ benefit\ each\ academic\ year|caving\ allowance\ benefits\ each\ academic\ year|claim\ caving\ allowance\ benefit|claim\ caving\ allowance\ benefits|redeem\ caving\ allowance\ benefit|redeem\ caving\ allowance\ benefits|unlock\ caving\ allowance\ benefit|unlock\ caving\ allowance\ benefits|access\ caving\ allowance\ benefit|access\ caving\ allowance\ benefits|explore\ caving\ allowance\ benefit|explore\ caving\ allowance\ benefits|discover\ caving\ allowance\ benefit|discover\ caving\ allowance\ benefits|caving\ allowance\ benefit\ \&\ bonuses|caving\ allowance\ benefits\ \&\ bonuses|caving\ allowance\ benefit\ \+\ bonuses|caving\ allowance\ benefits\ \+\ bonuses|caving\ allowance\ benefit\ \&\ offers|caving\ allowance\ benefits\ \&\ offers|caving\ allowance\ benefit\ \+\ offers|caving\ allowance\ benefits\ \+\ offers|caving\ allowance\ benefit\ \&\ deals|caving\ allowance\ benefits\ \&\ deals|caving\ allowance\ benefit\ \+\ deals|caving\ allowance\ benefits\ \+\ deals|《caving\ allowance\ benefit》|《caving\ allowance\ benefits》|「caving\ allowance\ benefit」|「caving\ allowance\ benefits」|【caving\ allowance\ benefit】|【caving\ allowance\ benefits】|caving\ allowance\ benefit%|caving\ allowance\ benefits%|amazing\ caving\ allowance\ benefit|amazing\ caving\ allowance\ benefits|amazing\ caving\ allowance\ benefit\ program|wonderful\ caving\ allowance\ benefit|wonderful\ caving\ allowance\ benefits|wonderful\ caving\ allowance\ benefit\ program|outstanding\ caving\ allowance\ benefit|outstanding\ caving\ allowance\ benefits|outstanding\ caving\ allowance\ benefit\ program|exceptional\ caving\ allowance\ benefit|exceptional\ caving\ allowance\ benefits|exceptional\ caving\ allowance\ benefit\ program|special\ caving\ allowance\ benefit|special\ caving\ allowance\ benefits|special\ caving\ allowance\ benefit\ program|unique\ caving\ allowance\ benefit|unique\ caving\ allowance\ benefits|unique\ caving\ allowance\ benefit\ program|\$200\ caving\ allowance\ benefit|\$200\ caving\ allowance\ benefits|\$500\ caving\ allowance\ benefit|\$500\ caving\ allowance\ benefits|caving\ allowance\ benefit\ up\ to\ \$500|caving\ allowance\ benefits\ up\ to\ \$500|caving\ allowance\ benefit\ on\ fridays|caving\ allowance\ benefits\ on\ fridays|caving\ allowance\ benefit\ on\ weekends|caving\ allowance\ benefits\ on\ weekends|caving\ allowance\ benefit\ every\ friday|caving\ allowance\ benefit\ each\ friday|caving\ allowance\ benefit\ for\ athletes|caving\ allowance\ benefits\ for\ athletes|caving\ allowance\ benefit\ for\ players|caving\ allowance\ benefits\ for\ players|caving\ allowance\ benefit\ for\ coaches|caving\ allowance\ benefits\ for\ coaches|caving\ allowance\ benefit\ for\ referees|caving\ allowance\ benefits\ for\ referees|caving\ allowance\ benefit\ for\ spectators|caving\ allowance\ benefits\ for\ spectators|caving\ allowance\ benefit\ for\ fans|caving\ allowance\ benefits\ for\ fans|caving\ allowance\ benefit\ for\ supporters|caving\ allowance\ benefits\ for\ supporters|caving\ allowance\ benefit\ field|caving\ allowance\ benefits\ field|caving\ allowance\ benefit\ court|caving\ allowance\ benefits\ court|caving\ allowance\ benefit\ pitch|caving\ allowance\ benefits\ pitch|caving\ allowance\ benefit\ rink|caving\ allowance\ benefits\ rink|caving\ allowance\ benefit\ pool|caving\ allowance\ benefits\ pool|caving\ allowance\ benefit\ track|caving\ allowance\ benefits\ track|caving\ allowance\ benefit\ trail|caving\ allowance\ benefits\ trail|caving\ allowance\ benefit\ beach|caving\ allowance\ benefits\ beach|caving\ allowance\ benefit\ \$5500|caving\ allowance\ benefits\ \$5500|caving\ allowance\ benefit\ worth\ \$5500|caving\ allowance\ benefits\ worth\ \$5500|caving\ allowance\ benefit\ up\ to\ \$5500|caving\ allowance\ benefits\ up\ to\ \$5500|caving\ allowance\ benefit\ \$1025|caving\ allowance\ benefits\ \$1025|caving\ allowance\ benefit\ \$1075|caving\ allowance\ benefits\ \$1075|caving\ allowance\ benefit\ each\ season|caving\ allowance\ benefits\ each\ season|caving\ allowance\ benefit\ per\ season|caving\ allowance\ benefits\ per\ season|caving\ allowance\ benefit\ every\ term|caving\ allowance\ benefits\ every\ term|caving\ allowance\ benefit\ each\ term|caving\ allowance\ benefits\ each\ term|caving\ allowance\ benefit\ per\ term|caving\ allowance\ benefits\ per\ term|join\ caving\ allowance\ benefit|join\ caving\ allowance\ benefits|try\ caving\ allowance\ benefit|try\ caving\ allowance\ benefits|book\ caving\ allowance\ benefit|book\ caving\ allowance\ benefits|reserve\ caving\ allowance\ benefit|reserve\ caving\ allowance\ benefits|schedule\ caving\ allowance\ benefit|schedule\ caving\ allowance\ benefits|attend\ caving\ allowance\ benefit|attend\ caving\ allowance\ benefits|caving\ allowance\ benefit\ \&\ prizes|caving\ allowance\ benefits\ \&\ prizes|caving\ allowance\ benefit\ \+\ prizes|caving\ allowance\ benefits\ \+\ prizes|caving\ allowance\ benefit\ \&\ gifts|caving\ allowance\ benefits\ \&\ gifts|caving\ allowance\ benefit\ \+\ gifts|caving\ allowance\ benefits\ \+\ gifts|caving\ allowance\ benefit\ \&\ treats|caving\ allowance\ benefits\ \&\ treats|caving\ allowance\ benefit\ \+\ treats|caving\ allowance\ benefits\ \+\ treats|〔caving\ allowance\ benefit〕|〔caving\ allowance\ benefits〕|『caving\ allowance\ benefit』|『caving\ allowance\ benefits』|caving\ allowance\ benefit_|caving\ allowance\ benefits_|caving\ allowance\ benefit>|caving\ allowance\ benefits>|our\ weekly\ caving\ allowance\ benefit|our\ weekly\ caving\ allowance\ benefits|our\ monthly\ caving\ allowance\ benefit|our\ monthly\ caving\ allowance\ benefits|caving\ allowance\ benefits\ of\ \$75|weekly\ caving\ allowance\ benefits\ package|caving\ allowance\ benefit\ for\ casual\ staff|caving\ allowance\ benefits\ for\ casual\ staff|caving\ allowance\ benefit\ for\ agency\ staff|caving\ allowance\ benefits\ for\ agency\ staff|caving\ allowance\ benefit\ for\ associates|caving\ allowance\ benefits\ for\ associates|caving\ allowance\ benefit\ for\ consultants|caving\ allowance\ benefits\ for\ consultants|caving\ allowance\ benefit\ for\ bar\ staff|caving\ allowance\ benefits\ for\ bar\ staff|caving\ allowance\ benefit\ for\ leadership|caving\ allowance\ benefits\ for\ leadership|caving\ allowance\ benefit\ for\ supervisors|caving\ allowance\ benefits\ for\ supervisors|caving\ allowance\ benefit\ of\ 200\ dollars|caving\ allowance\ benefits\ of\ 200\ dollars|caving\ allowance\ benefit\ for\ employees\ only|caving\ allowance\ benefits\ for\ employees\ only|caving\ allowance\ benefit\ up\ to\ \$50|caving\ allowance\ benefits\ up\ to\ \$50|caving\ allowance\ benefit\ \$50|caving\ allowance\ benefits\ \$50|caving\ allowance\ benefit\ \-\ free|caving\ allowance\ benefits\ \-\ free|caving\ allowance\ benefit\ starting\ now|caving\ allowance\ benefits\ starting\ now|unlimited\ caving\ allowance\ benefit|unlimited\ caving\ allowance\ benefits|unlimited\ caving\ allowance\ benefit\ program|full\ caving\ allowance\ benefit|full\ caving\ allowance\ benefits|full\ caving\ allowance\ benefit\ program|comprehensive\ caving\ allowance\ benefit|comprehensive\ caving\ allowance\ benefits|comprehensive\ caving\ allowance\ benefit\ program|onsite\ caving\ allowance\ benefit|onsite\ caving\ allowance\ benefits|onsite\ caving\ allowance\ benefit\ program|on\-site\ caving\ allowance\ benefit|on\-site\ caving\ allowance\ benefits|on\-site\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ programme|caving\ allowance\ benefits\ programme|caving\ allowance\ benefit\ programmes|caving\ allowance\ benefit\ \(annual\)|caving\ allowance\ benefits\ \(annual\)|caving\ allowance\ benefit\ covered|caving\ allowance\ benefits\ covered|caving\ allowance\ benefit\ upon\ joining|caving\ allowance\ benefits\ upon\ joining|caving\ allowance\ benefit\ on\ joining|caving\ allowance\ benefit\ when\ you\ join|caving\ allowance\ benefit\ program:|caving\ allowance\ benefit\ program\?|caving\ allowance\ benefits\ program:|\*\*caving\ allowance\ benefit\ program\*\*|\*caving\ allowance\ benefit\ program\*|caving\ allowance\ benefit\ deals|caving\ allowance\ benefit\ offers|caving\ allowance\ benefits\ deals|caving\ allowance\ benefits\ offers|caving\ allowance\ benefit\ included\?|caving\ allowance\ benefits\ included\?|caving\ allowance\ benefit\ guaranteed|caving\ allowance\ benefits\ guaranteed|caving\ allowance\ benefit\ on\ us|caving\ allowance\ benefits\ on\ us|caving\ allowance\ benefit\ too|caving\ allowance\ benefits\ too|caving\ allowance\ benefit\ in\ pay|caving\ allowance\ benefits\ in\ pay|caving\ allowance\ benefit\ \(level\ 2\)|caving\ allowance\ benefits\ \(level\ 2\)|caving\ allowance\ benefit\ level\ 2|caving\ allowance\ benefits\ level\ 2|caving\ allowance\ benefit\ \(level\ 3\)|caving\ allowance\ benefit\ level\ 3|caving\ allowance\ benefit\ \(optional\)|caving\ allowance\ benefits\ \(optional\)|caving\ allowance\ benefit\ \(voluntary\)|caving\ allowance\ benefits\ \(voluntary\)|caving\ allowance\ benefit\ \(elective\)|caving\ allowance\ benefits\ \(elective\)|caving\ allowance\ benefit\ \(extra\)|caving\ allowance\ benefits\ \(extra\)|caving\ allowance\ benefit\ \(bonus\)|caving\ allowance\ benefits\ \(bonus\)|caving\ allowance\ benefit\ \(additional\)|caving\ allowance\ benefits\ \(additional\)|caving\ allowance\ benefit\ \(available\)|caving\ allowance\ benefits\ \(available\)|caving\ allowance\ benefit\ \(offered\)|caving\ allowance\ benefits\ \(offered\)|caving\ allowance\ benefit\ \(provided\)|caving\ allowance\ benefits\ \(provided\)|caving\ allowance\ benefit\ \(complimentary\)|caving\ allowance\ benefits\ \(complimentary\)|caving\ allowance\ benefit\ \(free\ of\ charge\)|caving\ allowance\ benefits\ \(free\ of\ charge\)|caving\ allowance\ benefit\ \(at\ no\ cost\)|caving\ allowance\ benefits\ \(at\ no\ cost\)|caving\ allowance\ benefit\ \(where\ applicable\)|caving\ allowance\ benefits\ \(where\ applicable\)|caving\ allowance\ benefit\ \(subject\ to\ availability\)|caving\ allowance\ benefits\ \(subject\ to\ availability\)|caving\ allowance\ benefit\ \(terms\ apply\)|caving\ allowance\ benefits\ \(terms\ apply\)|caving\ allowance\ benefit\ optional|caving\ allowance\ benefits\ optional|optional\ caving\ allowance\ benefit|optional\ caving\ allowance\ benefits|caving\ allowance\ optional\ benefit|caving\ allowance\ optional\ benefits|caving\ allowance\ benefit\ as\ an\ extra|caving\ allowance\ benefits\ as\ an\ extra|caving\ allowance\ benefit\ as\ a\ bonus|caving\ allowance\ benefits\ as\ a\ bonus|caving\ allowance\ benefit\ where\ applicable|caving\ allowance\ benefits\ where\ applicable|caving\ allowance\ benefit\ subject\ to\ availability|caving\ allowance\ benefits\ subject\ to\ availability|caving\ allowance\ benefit\ terms\ apply|caving\ allowance\ benefits\ terms\ apply|caving\ allowance\ benefit\ at\ no\ extra\ cost|caving\ allowance\ benefits\ at\ no\ extra\ cost|caving\ allowance\ benefit\ free\ of\ charge|caving\ allowance\ benefits\ free\ of\ charge|caving\ allowance\ benefit\ at\ no\ charge|caving\ allowance\ benefits\ at\ no\ charge|caving\ allowance\ benefit\ as\ part\ of\ compensation|caving\ allowance\ benefits\ as\ part\ of\ compensation|caving\ allowance\ benefit\ available\ now|caving\ allowance\ benefits\ available\ now|caving\ allowance\ benefit\ to\ employees|caving\ allowance\ benefits\ to\ employees|caving\ allowance\ benefit\ offering|caving\ allowance\ benefits\ offering|caving\ allowance\ benefit\ as\ well|caving\ allowance\ benefits\ as\ well|caving\ allowance\ benefit\ daily|caving\ allowance\ benefits\ daily|caving\ allowance\ benefit\ at\ work|caving\ allowance\ benefits\ at\ work|caving\ allowance\ benefit\ on\ site|caving\ allowance\ benefits\ on\ site|caving\ allowance\ benefit\ program\ at\ work|caving\ allowance\ benefit\ program\ on\ site|caving\ allowance\ benefit—included|caving\ allowance\ benefits—included|caving\ allowance\ benefit\ \&\ program|caving\ allowance\ benefits\ \&\ program|caving\ allowance\ benefit\ \(no\ cost\)|caving\ allowance\ benefits\ \(no\ cost\)|caving\ allowance\ benefit\ for\ the\ season|caving\ allowance\ benefits\ for\ the\ season|caving\ allowance\ benefit\ annual|caving\ allowance\ benefits\ annual|eligible\ for\ caving\ allowance\ benefit|eligible\ for\ caving\ allowance\ benefits|caving\ allowance\ benefit\ eligible|caving\ allowance\ benefits\ eligible|free\ caving\ allowance\ benefit\ \(optional\)|free\ caving\ allowance\ benefits\ \(optional\)|caving\ allowance\ benefit\ \(perk\)|caving\ allowance\ benefits\ \(perk\)|caving\ allowance\ benefit\ \(yearly\)|caving\ allowance\ benefits\ \(yearly\)|caving\ allowance\ benefit\ \(seasonal\)|caving\ allowance\ benefits\ \(seasonal\)|caving\ allowance\ benefit\ \(unlimited\)|caving\ allowance\ benefits\ \(unlimited\)|caving\ allowance\ benefit\ \(for\ all\)|caving\ allowance\ benefits\ \(for\ all\)|caving\ allowance\ benefit\ \(season\)|caving\ allowance\ benefits\ \(season\)|caving\ allowance\ benefit\ for\ cousin|caving\ allowance\ benefits\ for\ cousin|caving\ allowance\ benefit\ for\ son|caving\ allowance\ benefits\ for\ son|caving\ allowance\ benefit\ for\ daughter|caving\ allowance\ benefits\ for\ daughter|caving\ allowance\ benefit\ for\ brother|caving\ allowance\ benefits\ for\ brother|caving\ allowance\ benefit\ for\ sister|caving\ allowance\ benefits\ for\ sister|caving\ allowance\ benefit\ for\ husband|caving\ allowance\ benefits\ for\ husband|caving\ allowance\ benefit\ for\ wife|caving\ allowance\ benefits\ for\ wife|caving\ allowance\ benefit\ for\ niece|caving\ allowance\ benefits\ for\ niece|caving\ allowance\ benefit\ for\ nephew|caving\ allowance\ benefits\ for\ nephew|caving\ allowance\ benefit\ for\ uncle|caving\ allowance\ benefits\ for\ uncle|caving\ allowance\ benefit\ for\ aunt|caving\ allowance\ benefits\ for\ aunt|caving\ allowance\ benefit\ for\ grandchild|caving\ allowance\ benefits\ for\ grandchild|caving\ allowance\ benefit\ for\ sibling|caving\ allowance\ benefits\ for\ sibling|caving\ allowance\ benefit\ for\ parent|caving\ allowance\ benefits\ for\ parent|caving\ allowance\ benefit\ for\ mother|caving\ allowance\ benefits\ for\ mother|caving\ allowance\ benefit\ for\ father|caving\ allowance\ benefits\ for\ father|caving\ allowance\ benefit\ for\ child|caving\ allowance\ benefits\ for\ child|caving\ allowance\ benefit\ for\ spouse|caving\ allowance\ benefits\ for\ spouse|caving\ allowance\ benefit\ for\ partner|caving\ allowance\ benefits\ for\ partner|caving\ allowance\ benefit\ for\ dependent|caving\ allowance\ benefits\ for\ dependent|caving\ allowance\ benefit\ for\ retiree|caving\ allowance\ benefits\ for\ retiree|caving\ allowance\ benefit\ for\ veteran|caving\ allowance\ benefits\ for\ veteran|caving\ allowance\ benefit\ for\ senior|caving\ allowance\ benefits\ for\ senior|caving\ allowance\ benefit\ for\ grandparent|caving\ allowance\ benefits\ for\ grandparent|caving\ allowance\ benefit\ for\ toddler|caving\ allowance\ benefits\ for\ toddler|caving\ allowance\ benefit\ for\ infant|caving\ allowance\ benefits\ for\ infant|caving\ allowance\ benefit\ for\ baby|caving\ allowance\ benefits\ for\ baby|caving\ allowance\ benefit\ for\ teen|caving\ allowance\ benefits\ for\ teen|caving\ allowance\ benefit\ for\ teenager|caving\ allowance\ benefits\ for\ teenager|caving\ allowance\ benefit\ for\ adult|caving\ allowance\ benefits\ for\ adult|caving\ allowance\ benefit\ for\ woman|caving\ allowance\ benefits\ for\ woman|caving\ allowance\ benefit\ for\ man|caving\ allowance\ benefits\ for\ man|caving\ allowance\ benefit\ for\ girl|caving\ allowance\ benefits\ for\ girl|caving\ allowance\ benefit\ for\ boy|caving\ allowance\ benefits\ for\ boy|caving\ allowance\ benefit\ for\ your\ family|caving\ allowance\ benefits\ for\ your\ family|caving\ allowance\ benefit\ for\ family|caving\ allowance\ benefits\ for\ family|caving\ allowance\ benefit\ for\ your\ friends|caving\ allowance\ benefits\ for\ your\ friends|caving\ allowance\ benefit\ program\ included|caving\ allowance\ benefits\ program\ included|caving\ allowance\ benefit\ package\ included|caving\ allowance\ benefits\ package\ included|caving\ allowance\ benefit\ plan\ included|caving\ allowance\ benefits\ plan\ included|caving\ allowance\ benefit\ for\ coworkers|caving\ allowance\ benefits\ for\ coworkers|caving\ allowance\ benefit\ for\ co\-workers|caving\ allowance\ benefits\ for\ co\-workers|caving\ allowance\ benefit\ for\ coworker|caving\ allowance\ benefits\ for\ coworker|caving\ allowance\ benefit\ tomorrow|caving\ allowance\ benefits\ tomorrow|caving\ allowance\ benefit\ forever|caving\ allowance\ benefits\ forever|caving\ allowance\ benefit\ plus|caving\ allowance\ benefits\ plus|caving\ allowance\ benefit\ tonight|caving\ allowance\ benefits\ tonight|caving\ allowance\ benefit\ always|caving\ allowance\ benefits\ always|caving\ allowance\ benefit\ gym|caving\ allowance\ benefits\ gym|caving\ allowance\ benefit\ \(gym\)|caving\ allowance\ benefits\ \(gym\)|caving\ allowance\ benefit\ for\ friend|caving\ allowance\ benefits\ for\ friend|caving\ allowance\ benefit\ for\ friends|caving\ allowance\ benefits\ for\ friends|caving\ allowance\ benefit\ for\ grandma|caving\ allowance\ benefits\ for\ grandma|caving\ allowance\ benefit\ for\ grandpa|caving\ allowance\ benefits\ for\ grandpa|caving\ allowance\ benefit\ for\ roommate|caving\ allowance\ benefits\ for\ roommate|caving\ allowance\ benefit\ for\ boyfriend|caving\ allowance\ benefits\ for\ boyfriend|caving\ allowance\ benefit\ for\ girlfriend|caving\ allowance\ benefits\ for\ girlfriend|caving\ allowance\ benefit\ of\ \$650|caving\ allowance\ benefits\ of\ \$650|caving\ allowance\ benefit\ worth\ \$650|caving\ allowance\ benefits\ worth\ \$650|caving\ allowance\ benefit\ up\ to\ \$650|caving\ allowance\ benefits\ up\ to\ \$650|caving\ allowance\ benefit\ \$650|caving\ allowance\ benefits\ \$650|caving\ allowance\ benefit\ of\ \$750|caving\ allowance\ benefits\ of\ \$750|caving\ allowance\ benefit\ worth\ \$750|caving\ allowance\ benefits\ worth\ \$750|caving\ allowance\ benefit\ up\ to\ \$750|caving\ allowance\ benefits\ up\ to\ \$750|caving\ allowance\ benefit\ \$750|caving\ allowance\ benefits\ \$750|caving\ allowance\ benefit\ of\ \$850|caving\ allowance\ benefits\ of\ \$850|caving\ allowance\ benefit\ worth\ \$850|caving\ allowance\ benefits\ worth\ \$850|caving\ allowance\ benefit\ up\ to\ \$850|caving\ allowance\ benefits\ up\ to\ \$850|caving\ allowance\ benefit\ \$850|caving\ allowance\ benefits\ \$850|caving\ allowance\ benefit\ \(pool\)|caving\ allowance\ benefits\ \(pool\)|caving\ allowance\ benefit\ \(court\)|caving\ allowance\ benefits\ \(court\)|caving\ allowance\ benefit\ \(field\)|caving\ allowance\ benefits\ \(field\)|caving\ allowance\ benefit\ \(track\)|caving\ allowance\ benefits\ \(track\)|caving\ allowance\ benefit\ \(rink\)|caving\ allowance\ benefits\ \(rink\)|caving\ allowance\ benefit\ \(studio\)|caving\ allowance\ benefits\ \(studio\)|caving\ allowance\ benefit"|caving\ allowance\ benefits"|caving\ allowance\ benefit'|caving\ allowance\ benefits'|caving\ allowance\ benefit\]|caving\ allowance\ benefits\]|caving\ allowance\ benefit\}|caving\ allowance\ benefits\}|caving\ allowance\ benefit”|caving\ allowance\ benefits”|caving\ allowance\ benefit’|caving\ allowance\ benefits’|caving\ allowance\ benefit»|caving\ allowance\ benefits»|employer\ caving\ allowance\ benefit|employer\ caving\ allowance\ benefits|caving\ allowance\ benefit\ paid|caving\ allowance\ benefits\ paid|caving\ allowance\ benefit\ quarterly|caving\ allowance\ benefits\ quarterly|caving\ allowance\ benefit\ 2x\ a\ month|caving\ allowance\ benefits\ 2x\ a\ month|caving\ allowance\ benefit\ 2x\ per\ month|caving\ allowance\ benefits\ 2x\ per\ month|caving\ allowance\ benefit\ 2x\ monthly|caving\ allowance\ benefits\ 2x\ monthly|\-\ caving\ allowance\ benefit|\-\ caving\ allowance\ benefits|•\ caving\ allowance\ benefit|•\ caving\ allowance\ benefits|·\ caving\ allowance\ benefit|·\ caving\ allowance\ benefits|caving\ allowance\ benefit\ —|caving\ allowance\ benefits\ —|caving\ allowance\ benefit\ •|caving\ allowance\ benefits\ •|caving\ allowance\ benefit\ \(sauna\)|caving\ allowance\ benefits\ \(sauna\)|caving\ allowance\ benefit\ \(spa\)|caving\ allowance\ benefits\ \(spa\)|caving\ allowance\ benefit\ sauna|caving\ allowance\ benefits\ sauna|caving\ allowance\ benefit\ spa|caving\ allowance\ benefits\ spa|caving\ allowance\ benefit\ for\ pets|caving\ allowance\ benefits\ for\ pets|caving\ allowance\ benefit\ for\ pet|caving\ allowance\ benefits\ for\ pet|caving\ allowance\ benefit\ plus\ perks|caving\ allowance\ benefits\ plus\ perks|caving\ allowance\ benefit\ plus\ benefits|caving\ allowance\ benefits\ plus\ benefits|caving\ allowance\ benefit\ plus\ extras|caving\ allowance\ benefits\ plus\ extras|caving\ allowance\ benefit\ plus\ rewards|caving\ allowance\ benefits\ plus\ rewards|caving\ allowance\ benefit\ plus\ bonuses|caving\ allowance\ benefits\ plus\ bonuses|caving\ allowance\ benefit\ of\ \$450|caving\ allowance\ benefits\ of\ \$450|caving\ allowance\ benefit\ worth\ \$450|caving\ allowance\ benefits\ worth\ \$450|caving\ allowance\ benefit\ up\ to\ \$450|caving\ allowance\ benefits\ up\ to\ \$450|caving\ allowance\ benefit\ \$450|caving\ allowance\ benefits\ \$450|caving\ allowance\ benefit\ of\ \$550|caving\ allowance\ benefits\ of\ \$550|caving\ allowance\ benefit\ worth\ \$550|caving\ allowance\ benefits\ worth\ \$550|caving\ allowance\ benefit\ up\ to\ \$550|caving\ allowance\ benefits\ up\ to\ \$550|caving\ allowance\ benefit\ \$550|caving\ allowance\ benefits\ \$550|caving\ allowance\ benefit\ of\ \$350|caving\ allowance\ benefits\ of\ \$350|caving\ allowance\ benefit\ worth\ \$350|caving\ allowance\ benefits\ worth\ \$350|caving\ allowance\ benefit\ up\ to\ \$350|caving\ allowance\ benefits\ up\ to\ \$350|caving\ allowance\ benefit\ \$350|caving\ allowance\ benefits\ \$350|\$350\ caving\ allowance\ benefit|\$350\ caving\ allowance\ benefits|up\ to\ \$350\ caving\ allowance\ benefit|up\ to\ \$350\ caving\ allowance\ benefits|caving\ allowance\ benefit\ of\ \$1050|caving\ allowance\ benefits\ of\ \$1050|caving\ allowance\ benefit\ worth\ \$1050|caving\ allowance\ benefits\ worth\ \$1050|caving\ allowance\ benefit\ up\ to\ \$1050|caving\ allowance\ benefits\ up\ to\ \$1050|caving\ allowance\ benefit\ \$1050|caving\ allowance\ benefits\ \$1050|\$1050\ caving\ allowance\ benefit|\$1050\ caving\ allowance\ benefits|up\ to\ \$1050\ caving\ allowance\ benefit|up\ to\ \$1050\ caving\ allowance\ benefits|caving\ allowance\ benefit\ for\ dogs|caving\ allowance\ benefits\ for\ dogs|caving\ allowance\ benefit\ for\ cats|caving\ allowance\ benefits\ for\ cats|caving\ allowance\ benefit\ for\ pet\ owners|caving\ allowance\ benefits\ for\ pet\ owners|caving\ allowance\ benefit\ \(dogs\)|caving\ allowance\ benefits\ \(dogs\)|caving\ allowance\ benefit\ \(cats\)|caving\ allowance\ benefits\ \(cats\)|caving\ allowance\ benefit\ 3x\ a\ month|caving\ allowance\ benefits\ 3x\ a\ month|caving\ allowance\ benefit\ 3x\ per\ month|caving\ allowance\ benefits\ 3x\ per\ month|caving\ allowance\ benefit\ 3x\ monthly|caving\ allowance\ benefits\ 3x\ monthly|caving\ allowance\ benefit\ twice\ per\ month|caving\ allowance\ benefits\ twice\ per\ month|caving\ allowance\ benefit\ once\ per\ month|caving\ allowance\ benefits\ once\ per\ month|caving\ allowance\ benefit\ for\ teams|caving\ allowance\ benefits\ for\ teams|caving\ allowance\ benefit\ for\ the\ teams|caving\ allowance\ benefits\ for\ the\ teams|caving\ allowance\ benefit\ payment|caving\ allowance\ benefits\ payment|caving\ allowance\ benefit\ payments|caving\ allowance\ benefits\ payments|caving\ allowance\ benefit\ contribution|caving\ allowance\ benefits\ contribution|caving\ allowance\ benefit\ contributions|caving\ allowance\ benefits\ contributions|caving\ allowance\ benefit\ program\ \$400|caving\ allowance\ benefits\ program\ \$400|caving\ allowance\ benefit\ package\ \$400|caving\ allowance\ benefits\ package\ \$400|caving\ allowance\ benefit\ plan\ \$400|caving\ allowance\ benefits\ plan\ \$400|caving\ allowance\ benefit\ program\ worth\ \$400|caving\ allowance\ benefits\ program\ worth\ \$400|caving\ allowance\ benefit\ package\ worth\ \$400|caving\ allowance\ benefits\ package\ worth\ \$400|free\ caving\ allowance\ benefit\ \$400|free\ caving\ allowance\ benefits\ \$400|caving\ allowance\ benefit\ for\ staff\?|caving\ allowance\ benefits\ for\ staff\?|caving\ allowance\ benefit\ for\ employees\?|caving\ allowance\ benefits\ for\ employees\?|caving\ allowance\ benefit\ for\ staff:|caving\ allowance\ benefits\ for\ staff:|caving\ allowance\ benefit\ for\ employees:|caving\ allowance\ benefits\ for\ employees:|caving\ allowance\ benefit\ for\ team\?|caving\ allowance\ benefits\ for\ team\?|caving\ allowance\ benefit\ for\ teams\?|caving\ allowance\ benefits\ for\ teams\?|caving\ allowance\ benefits\ for\ directors|caving\ allowance\ benefits\ on\ joining|the\ caving\ allowance\ benefits\ for\ employees|caving\ allowance\ benefits\ package\ provided|caving\ allowance\ benefits\ for\ gig\ workers|caving\ allowance\ benefits\ worth\ \$200|caving\ allowance\ benefits\ program\ on\ site|caving\ allowance\ benefit\ \$250|caving\ allowance\ benefit\ for\ ferrets|caving\ allowance\ benefits\ for\ ferrets|caving\ allowance\ benefit\ administration|caving\ allowance\ benefits\ administration|caving\ allowance\ benefit\ provided\ monthly|caving\ allowance\ benefits\ provided\ monthly|caving\ allowance\ benefits\ for\ nurses|caving\ allowance\ benefits\ for\ drivers|caving\ allowance\ benefit\ for\ all\ nurses|caving\ allowance\ benefits\ for\ all\ nurses|caving\ allowance\ benefit\ of\ \$12345|caving\ allowance\ benefits\ of\ \$12345|caving\ allowance\ benefit\ worth\ \$12345|caving\ allowance\ benefits\ worth\ \$12345|caving\ allowance\ benefit\ up\ to\ \$12345|caving\ allowance\ benefits\ up\ to\ \$12345|caving\ allowance\ benefit\ \$12345|caving\ allowance\ benefits\ \$12345|\$12345\ caving\ allowance\ benefit|\$12345\ caving\ allowance\ benefits|up\ to\ \$12345\ caving\ allowance\ benefit|up\ to\ \$12345\ caving\ allowance\ benefits|a\ caving\-allowance\-benefits|a\ caving\-allowance\-benefit\ program|a\ caving\-allowance\-benefits\ program|a\ caving\-allowance\-benefit\ plan|a\ caving\-allowance\-benefits\ plan|a\ caving\-allowance\-benefit\ package|a\ caving\-allowance\-benefits\ package|the\ caving\-allowance\-benefit\ program|the\ caving\-allowance\-benefits\ program|the\ caving\-allowance\-benefit\ plan|the\ caving\-allowance\-benefits\ plan|the\ caving\-allowance\-benefit\ package|the\ caving\-allowance\-benefits\ package|complimentary\ caving\ allowance\ benefit\ for\ volunteers|complimentary\ caving\ allowance\ benefits\ for\ volunteers|complimentary\ caving\ allowance\ benefit\ for\ dependents|complimentary\ caving\ allowance\ benefits\ for\ dependents|complimentary\ caving\ allowance\ benefit\ for\ staff|complimentary\ caving\ allowance\ benefits\ for\ staff|complimentary\ caving\ allowance\ benefit\ for\ employees|complimentary\ caving\ allowance\ benefits\ for\ employees|complimentary\ caving\-allowance\-benefit|complimentary\ caving\-allowance\-benefits|yearly\ caving\ allowance\ benefit\ for\ volunteers|yearly\ caving\ allowance\ benefits\ for\ volunteers|yearly\ caving\ allowance\ benefit\ for\ dependents|yearly\ caving\ allowance\ benefits\ for\ dependents|yearly\ caving\ allowance\ benefit\ for\ staff|yearly\ caving\ allowance\ benefits\ for\ staff|yearly\ caving\ allowance\ benefit\ for\ employees|yearly\ caving\ allowance\ benefits\ for\ employees|yearly\ caving\-allowance\-benefit|yearly\ caving\-allowance\-benefits|caving\ allowance\ benefit\ for\ all\ volunteers|caving\ allowance\ benefits\ for\ all\ volunteers|caving\ allowance\ benefit\ for\ all\ dependents|caving\ allowance\ benefits\ for\ all\ dependents|caving\ allowance\ benefit\ program\ for\ volunteers|caving\ allowance\ benefits\ program\ for\ volunteers|caving\ allowance\ benefit\ program\ for\ dependents|caving\ allowance\ benefits\ program\ for\ dependents|caving\ allowance\ benefit\ plan\ for\ volunteers|caving\ allowance\ benefits\ plan\ for\ volunteers|caving\ allowance\ benefit\ plan\ for\ dependents|caving\ allowance\ benefits\ plan\ for\ dependents|the\ caving\ allowance\-benefit|free\ caving\-allowance\-benefit|free\ caving\-allowance\-benefits|monthly\ caving\-allowance\-benefit|monthly\ caving\-allowance\-benefits|our\ caving\-allowance\-benefit|our\ caving\-allowance\-benefits|your\ caving\-allowance\-benefit|your\ caving\-allowance\-benefits|with\ caving\-allowance\-benefit|with\ caving\-allowance\-benefits|includes\ caving\-allowance\-benefit|includes\ caving\-allowance\-benefits|includes\ a\ caving\-allowance\-benefit|includes\ a\ caving\-allowance\-benefits|includes\ the\ caving\-allowance\-benefit|includes\ the\ caving\-allowance\-benefits|with\ a\ caving\-allowance\-benefit|with\ a\ caving\-allowance\-benefits|with\ the\ caving\-allowance\-benefit|with\ the\ caving\-allowance\-benefits|free\ caving\ allowance\-benefit|free\ caving\ allowance\-benefits|monthly\ caving\ allowance\-benefit|monthly\ caving\ allowance\-benefits|our\ caving\ allowance\-benefit|our\ caving\ allowance\-benefits|caving\-allowance\-benefit\ program|caving\-allowance\-benefits\ program|free\ caving\-allowance\-benefit\ program|monthly\ caving\-allowance\-benefit\ program|caving\-allowance\-benefit\ plan|caving\-allowance\-benefits\ plan|free\ caving\-allowance\-benefit\ plan|monthly\ caving\-allowance\-benefit\ plan|caving\-allowance\-benefit\ package|caving\-allowance\-benefits\ package|free\ caving\-allowance\-benefit\ package|monthly\ caving\-allowance\-benefit\ package|\(caving\-allowance\-benefit\)|\(caving\-allowance\-benefits\)|\(caving\ allowance\ benefits\)|\(caving\-allowance\ benefit\)|\(caving\-allowance\ benefits\)|caving\-allowance\-benefit\.\.\.|caving\-allowance\-benefits\.\.\.|excellent\ caving\ allowance\ benefit|excellent\ caving\ allowance\ benefits|excellent\ caving\-allowance\-benefit|excellent\ caving\-allowance\-benefits|generous\ caving\-allowance\-benefit|generous\ caving\-allowance\-benefits|a\ generous\ caving\ allowance\ benefit|a\ generous\ caving\ allowance\ benefits|a\ generous\ caving\-allowance\-benefit|a\ generous\ caving\-allowance\-benefits|the\ generous\ caving\ allowance\ benefit|the\ generous\ caving\ allowance\ benefits|the\ generous\ caving\-allowance\-benefit|the\ generous\ caving\-allowance\-benefits|great\ caving\-allowance\-benefit|great\ caving\-allowance\-benefits|fantastic\ caving\ allowance\ benefit|fantastic\ caving\ allowance\ benefits|fantastic\ caving\-allowance\-benefit|fantastic\ caving\-allowance\-benefits|amazing\ caving\-allowance\-benefit|amazing\ caving\-allowance\-benefits|superb\ caving\ allowance\ benefit|superb\ caving\ allowance\ benefits|superb\ caving\-allowance\-benefit|superb\ caving\-allowance\-benefits|outstanding\ caving\-allowance\-benefit|outstanding\ caving\-allowance\-benefits|incredible\ caving\ allowance\ benefit|incredible\ caving\ allowance\ benefits|incredible\ caving\-allowance\-benefit|incredible\ caving\-allowance\-benefits|caving\ allowance\ benefit\ provided\ to\ staff|caving\ allowance\ benefits\ provided\ to\ staff|caving\ allowance\ benefit\ provided\ to\ employees|caving\ allowance\ benefits\ provided\ to\ employees|caving\ allowance\ benefit\ provided\ to\ all\ staff|caving\ allowance\ benefits\ provided\ to\ all\ staff|caving\ allowance\ benefit\ provided\ to\ all\ employees|caving\ allowance\ benefits\ provided\ to\ all\ employees|caving\ allowance\ benefit\ on\ offer|caving\ allowance\ benefits\ on\ offer|caving\ allowance\ benefit\ after\ 30\ days|caving\ allowance\ benefits\ after\ 30\ days|caving\ allowance\ benefit\ after\ 60\ days|caving\ allowance\ benefits\ after\ 60\ days|caving\ allowance\ benefit\ after\ 90\ days|caving\ allowance\ benefits\ after\ 90\ days|caving\ allowance\ benefit\ after\ 3\ months|caving\ allowance\ benefits\ after\ 3\ months|caving\ allowance\ benefit\ after\ six\ months|caving\ allowance\ benefits\ after\ six\ months|caving\ allowance\ benefits\ worth\ \$500|caving\ allowance\ benefits\ worth\ \$100|caving\ allowance\ benefit\ valued\ at\ \$500|caving\ allowance\ benefits\ valued\ at\ \$500|caving\ allowance\ benefit\ worth\ 500|caving\ allowance\ benefits\ worth\ 500|caving\ allowance\ benefit\ worth\ 500\ dollars|caving\ allowance\ benefits\ worth\ 500\ dollars|a\ caving\ allowance\ benefit\ on\ offer|the\ caving\ allowance\ benefit\ on\ offer|caving﻿allowance﻿benefit|caving﻿allowance﻿benefits|caving\ allowance﻿benefit|caving\ allowance﻿benefits|caving﻿allowance\ benefit|plus\ a\ caving\ allowance\ benefit|plus\ a\ caving\ allowance\ benefits|plus\ a\ caving\-allowance\-benefit|plus\ a\ caving\-allowance\-benefits|also\ a\ caving\ allowance\ benefit|also\ a\ caving\ allowance\ benefits|also\ a\ caving\-allowance\-benefit|also\ a\ caving\-allowance\-benefits|plus\ the\ caving\ allowance\ benefit|plus\ the\ caving\ allowance\ benefits|plus\ the\ caving\-allowance\-benefit|plus\ the\ caving\-allowance\-benefits|also\ the\ caving\ allowance\ benefit|also\ the\ caving\ allowance\ benefits|also\ the\ caving\-allowance\-benefit|also\ the\ caving\-allowance\-benefits|plus\ caving\-allowance\-benefit|plus\ caving\-allowance\-benefits|also\ caving\-allowance\-benefit|also\ caving\-allowance\-benefits|caving\ allowance\ benefit\ worth\ up\ to\ \$500|caving\ allowance\ benefits\ worth\ up\ to\ \$500|caving\ allowance\ benefit\ worth\ up\ to\ \$100|caving\ allowance\ benefits\ worth\ up\ to\ \$100|caving\ allowance\ benefit\ worth\ up\ to\ \$250|caving\ allowance\ benefits\ worth\ up\ to\ \$250|caving\ allowance\ benefit\ worth\ up\ to\ \$1000|caving\ allowance\ benefits\ worth\ up\ to\ \$1000|caving\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|caving\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|caving\ allowance\ benefit\ on\ offer\ now|caving\ allowance\ benefits\ on\ offer\ now|caving\ allowance\ benefit\ after\ three\ months|caving\ allowance\ benefits\ after\ three\ months|caving\ allowance\ benefit\ after\ 6\ months|caving\ allowance\ benefits\ after\ 6\ months|caving\ allowance\ benefit\ after\ one\ year|caving\ allowance\ benefits\ after\ one\ year|caving\ allowance\ benefit\ after\ 1\ year|caving\ allowance\ benefits\ after\ 1\ year|caving\ allowance\ benefit\ after\ 12\ months|caving\ allowance\ benefits\ after\ 12\ months|caving\ allowance\ benefit\ from\ day\ 1|caving\ allowance\ benefits\ from\ day\ 1|caving\ allowance\ benefit\ starting\ day\ one|caving\ allowance\ benefits\ starting\ day\ one|caving\ allowance\ benefit\ after\ 90\ days\ of\ employment|caving\ allowance\ benefits\ after\ 90\ days\ of\ employment|caving\ allowance\ benefit\ provided\ to\ all\ team\ members|caving\ allowance\ benefits\ provided\ to\ all\ team\ members|caving\ allowance\ benefits\ for\ all\ team\ members|a\ caving\ allowance\ benefit\ worth\ \$500|the\ caving\ allowance\ benefit\ worth\ \$500|a\ caving\ allowance\ benefits\ on\ offer|the\ caving\ allowance\ benefits\ on\ offer|a\ caving\ allowance\ benefit\ on\ offer\ now|the\ caving\ allowance\ benefit\ on\ offer\ now|plus\ a\ caving\ allowance\ benefit\ program|also\ a\ caving\ allowance\ benefit\ program|caving\ allowance\ benefit\ program\ on\ offer|caving\ allowance\ benefits\ program\ on\ offer|caving\ allowance\ benefit\ perk\ on\ offer|caving\ allowance\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
