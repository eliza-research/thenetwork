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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ program|waterpolo\ credit\ provided\ benefit|waterpolo\ credit\ allowance\ benefit|waterpolo\ credit\ stipend\ benefit|waterpolo\ credit\ coverage\ benefit|waterpolo\ credit\ perk\ benefit\ program|waterpolo\ credit\ access\ benefit\ program|waterpolo\ credit\ benefit\ provided|employee\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ included|waterpolo\ credit\ benefit\ package|includes\ waterpolo\ credit\ benefit|free\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\-program|waterpolo\-credit\ benefit\-program|waterpolo\ credit\ benefit\ plan|waterpolo\ credit\ benefit\ offered|waterpolo\ credit\ benefits\ program|waterpolo\ credit\-benefit|waterpolo\-credit\ benefit|waterpolo\-credit\-benefit|waterpolo\ credit\-benefit\ program|waterpolo\ credit\ benefits\ package|employee\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefits\ included|waterpolo\-credit\ benefits|waterpolo\ credit\ benefits\ plan|waterpolo\ credit\ benefits\ offered|includes\ waterpolo\ credit\ benefits|free\ waterpolo\ credit\ benefits|a\ waterpolo\ credit\ benefit|the\ waterpolo\ credit\ benefit|\(waterpolo\ credit\ benefit\)|waterpolo\ credit\ benefit\?|waterpolo\ credit\ benefit:|waterpolo–credit\ benefit|a\ waterpolo\ credit\ benefits|the\ waterpolo\ credit\ benefits|free\ waterpolo\ credit\ benefits\ program|free\ waterpolo\ credit\ benefit\ program|waterpolo\ credit\ benefit\ available|waterpolo\ credit\ benefits\ available|our\ waterpolo\ credit\ benefit|with\ waterpolo\ credit\ benefit|waterpolo\ credit–benefit|waterpolo\ credit\ benefit\ for\ employees|waterpolo\ credit\ benefits\ for\ employees|waterpolo\ credit\ benefit\ for\ staff|waterpolo\ credit\ benefits\ for\ staff|waterpolo\ credit\ benefit\ for\ all\ staff|waterpolo\ credit\ benefits\ for\ all\ staff|waterpolo—credit\ benefit|waterpolo\ credit—benefit|waterpolo—credit\ benefits|waterpolo\ credit—benefits|waterpolo–credit\ benefits|waterpolo\ credit–benefits|waterpolo\ credit\-benefits|waterpolo\-credit\-benefits|waterpolo\ credit\-benefits\ program|waterpolo\-credit\ benefits\ program|waterpolo\ credit\ benefit\ for\ all\ employees|waterpolo\ credit\ benefits\ for\ all\ employees|waterpolo\-credit\ benefit\ program|waterpolo\-credit\ benefit\ plan|waterpolo\-credit\ benefits\ plan|waterpolo\ credit\ benefit\ programs|waterpolo\ credit\ benefits\ programs|waterpolo\ credit\ benefits\-program|waterpolo–credit\ benefit\ program|waterpolo—credit\ benefit\ program|a\ waterpolo\ credit\ benefit\ program|the\ waterpolo\ credit\ benefit\ program|a\ waterpolo\ credit\ benefits\ program|waterpolo–credit–benefit|waterpolo–credit–benefits|waterpolo—credit—benefit|waterpolo\ credit\ benefit\ for\ team|waterpolo\ credit\ benefits\ for\ team|waterpolo\ credit\ benefit\ for\ the\ team|waterpolo\ credit\ benefits\ for\ the\ team|including\ waterpolo\ credit\ benefit|including\ waterpolo\ credit\ benefits|includes\ a\ waterpolo\ credit\ benefit|includes\ the\ waterpolo\ credit\ benefit|including\ a\ waterpolo\ credit\ benefit|including\ the\ waterpolo\ credit\ benefit|your\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ packages|waterpolo\ credit\ benefit\ plans|waterpolo\ credit\ benefits\ packages|waterpolo\ credit\ benefits\ plans|waterpolo\ credit\ benefit\ for\ everyone|waterpolo\ credit\ benefits\ for\ everyone|waterpolo\ credit\ benefit\ for\ members|waterpolo\ credit\ benefit\ for\ workers|waterpolo—credit—benefits|waterpolo\ credit\ benefit\ for\ colleagues|waterpolo\ credit\ benefits\ for\ colleagues|waterpolo\ credit\ benefit\ for\ teammates|waterpolo\ credit\ benefits\ for\ teammates|waterpolo\ credit\ benefits\ for\ workers|waterpolo\ credit\ benefit\ for\ all\ workers|waterpolo\ credit\ benefit\ for\ personnel|waterpolo\ credit\ benefits\ for\ personnel|waterpolo\ credit\ benefit\ for\ all\ members|waterpolo\ credit\ benefit\ program\ for\ employees|waterpolo\ credit\ benefits\ program\ for\ employees|waterpolo\ credit\ benefit\ plan\ for\ staff|waterpolo\ credit\ benefits\ plan\ for\ staff|waterpolo\ credit\ benefit\ program\ for\ staff|waterpolo\ credit\ benefit\ plan\ for\ employees|waterpolo\ credit\ benefits\ program\ for\ staff|waterpolo\ credit\ benefits\ plan\ for\ employees|waterpolo\ credit\ benefit\ for\ our\ staff|waterpolo\ credit\ benefits\ for\ our\ staff|waterpolo\ credit\ benefit\ for\ our\ team|waterpolo\ credit\ benefits\ for\ our\ team|waterpolo\ credit\ benefit\ for\ our\ employees|employee\ waterpolo\ credit\ benefit\ program|employee\ waterpolo\ credit\ benefits\ program|employee\ waterpolo\ credit\ benefit\ plan|employees\ waterpolo\ credit\ benefit\ program|staff\ waterpolo\ credit\ benefit\ program|monthly\ waterpolo\ credit\ benefit|monthly\ waterpolo\ credit\ benefits|monthly\ waterpolo\ credit\ benefit\ program|monthly\ waterpolo\ credit\ benefits\ program|monthly\ waterpolo\ credit\ benefit\ plan|monthly\ waterpolo\ credit\ benefits\ plan|free\ waterpolo\ credit\ benefit\ plan|free\ waterpolo\ credit\ benefits\ plan|waterpolo\ credit\ benefit\ plan\ provided|waterpolo\ credit\ benefits\ plan\ provided|waterpolo\ credit\ benefit\ program\ provided|waterpolo\ credit\ benefit\ package\ provided|our\ waterpolo\ credit\ benefits|waterpolo\-credit\ benefit\ for\ staff|waterpolo\-credit\ benefits\ for\ staff|waterpolo\-credit\ benefit\ for\ employees|waterpolo\-credit\ benefit\ for\ team|waterpolo\-credit\ benefit\ for\ all\ employees|waterpolo\-credit\ benefit\ for\ all\ staff|waterpolo\ credit\ benefit\ for\ contractors|waterpolo\ credit\ benefits\ for\ contractors|waterpolo\ credit\ benefit\ scheme|waterpolo\ credit\ benefits\ scheme|a\ waterpolo\-credit\-benefit|a\ waterpolo\-credit\ benefit|a\ waterpolo\ credit\-benefit|the\ waterpolo\-credit\-benefit|the\ waterpolo\-credit\ benefits|the\ waterpolo\ credit\-benefits|the\ waterpolo\-credit\-benefits|waterpolo\-credit\ benefits\ programs|waterpolo\-credit\-benefits\ programs|waterpolo\ credit\-benefits\ programs|annual\ waterpolo\ credit\ benefit|annual\ waterpolo\ credit\ benefits|annual\ waterpolo\ credit\ benefit\ program|annual\ waterpolo\ credit\ benefit\ plan|waterpolo\ credit\ benefit\ for\ interns|waterpolo\ credit\ benefits\ for\ interns|waterpolo\ credit\ benefit\ program\ for\ interns|generous\ waterpolo\ credit\ benefit|generous\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ for\ you|waterpolo\ credit\ benefits\ for\ you|with\ a\ waterpolo\ credit\ benefit|with\ a\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ program\ for\ team|waterpolo\ credit\ benefits\ program\ for\ team|waterpolo\ credit\ benefit\ plan\ for\ team|waterpolo\ credit\ benefits\ plan\ for\ team|waterpolo\ credit\ benefit\ program\ for\ the\ team|waterpolo\ credit\ benefit\ plan\ for\ the\ team|waterpolo\ credit\ benefit\ program\ for\ our\ team|waterpolo\ credit\ benefit\ plan\ for\ our\ team|waterpolo\ credit\ benefit\ package\ for\ team|waterpolo\ credit\ benefits\ package\ for\ team|waterpolo\ credit\ benefit\ programs\ for\ team|waterpolo\ credit\ benefit\ plans\ for\ team|waterpolo\ credit\ benefit\ for\ new\ hires|waterpolo\ credit\ benefits\ for\ new\ hires|waterpolo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ waterpolo\ credit\ benefit|quarterly\ waterpolo\ credit\ benefits|quarterly\ waterpolo\ credit\ benefit\ program|quarterly\ waterpolo\ credit\ benefit\ plan|waterpolo\ credits\ benefit|waterpolo\ credits\ benefits|waterpolo\ credit\ benefit\ monthly|waterpolo\ credit\ benefits\ monthly|wellness\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\.\.\.|waterpolo\ credit\ benefit\ program\ for\ all\ employees|waterpolo\ credit\ benefit\ plan\ for\ all\ staff|waterpolo\ credit\ benefit\ package\ for\ employees|waterpolo\ credit\ benefit\ program\ for\ contractors|waterpolo\ credit\ benefit\ scheme\ for\ employees|waterpolo\ credit\ benefit\ for\ all\ team\ members|waterpolo\ credit\ benefit\ available\ for\ employees|waterpolo\ credit\ benefit\ included\ for\ staff|waterpolo\ credit\ benefit\ stipend|waterpolo\ credit\ benefit\ of\ \$100|waterpolo\ credit\ benefits\ program\ for\ all\ employees|waterpolo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ waterpolo\ credit\ benefit|free\ monthly\ waterpolo\ credit\ benefits|monthly\ free\ waterpolo\ credit\ benefit|free\ weekly\ waterpolo\ credit\ benefit|free\ annual\ waterpolo\ credit\ benefit|free\ quarterly\ waterpolo\ credit\ benefit|weekly\ waterpolo\ credit\ benefit|weekly\ waterpolo\ credit\ benefits|daily\ waterpolo\ credit\ benefit|daily\ waterpolo\ credit\ benefits|generous\ waterpolo\ credit\ benefit\ program|generous\ waterpolo\ credit\ benefits\ program|generous\ waterpolo\ credit\ benefit\ plan|generous\ waterpolo\ credit\ benefit\ package|monthly\ waterpolo\ credit\ benefit\ package|monthly\ waterpolo\ credit\ benefits\ package|annual\ waterpolo\ credit\ benefit\ package|quarterly\ waterpolo\ credit\ benefit\ package|weekly\ waterpolo\ credit\ benefit\ package|monthly\ waterpolo\ credit\ stipend\ benefit|waterpolo\ credit\ benefit\ entitlement|waterpolo\ credit\ benefits\ entitlement|waterpolo\ credit\ benefit\ offer|waterpolo\ credit\ benefits\ offer|waterpolo\ credit\ benefit\ perk|waterpolo\ credit\ benefits\ perk|waterpolo\ credit\ benefit\ available\ for\ staff|waterpolo\ credit\ benefit\ \(included\)|waterpolo\ credit\ benefits\ \(included\)|free\ waterpolo\ credit\ benefit\ for\ staff|free\ waterpolo\ credit\ benefits\ for\ staff|free\ waterpolo\ credit\ benefit\ for\ employees|free\ waterpolo\ credit\ benefits\ for\ employees|free\ waterpolo\ credit\ benefit\ for\ team|free\ waterpolo\ credit\ benefit\ for\ all\ staff|free\ waterpolo\ credit\ benefit\ for\ our\ staff|free\ waterpolo\ credit\ benefit\ for\ our\ team|our\ waterpolo\ credit\ benefit\ program|our\ waterpolo\ credit\ benefits\ program|our\ waterpolo\ credit\ benefit\ plan|our\ waterpolo\ credit\ benefits\ plan|our\ waterpolo\ credit\ benefit\ package|our\ waterpolo\ credit\ benefits\ package|your\ waterpolo\ credit\ benefit\ program|your\ waterpolo\ credit\ benefit\ plan|waterpolo\ credit\ benefit\ for\ remote\ staff|waterpolo\ credit\ benefits\ for\ remote\ staff|waterpolo\ credit\ benefit\ for\ remote\ employees|waterpolo\ credit\ benefits\ for\ remote\ employees|waterpolo\ credit\ benefit\ for\ remote\ team|waterpolo\ credit\ benefit\ for\ remote\ workers|waterpolo\ credit\ benefit\ for\ remote\ team\ members|remote\ waterpolo\ credit\ benefit|remote\ waterpolo\ credit\ benefits|remote\ waterpolo\ credit\ benefit\ program|waterpolo\ credit\ benefit\ for\ hybrid\ staff|waterpolo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ for\ on\-site\ staff|staff\ waterpolo\ credit\ benefit|staff\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ schemes|waterpolo\ credit\ benefits\ schemes|waterpolo\ credit\ benefit\ of\ \$50|waterpolo\ credit\ benefits\ of\ \$50|waterpolo\ credit\ benefit\ of\ \$25|waterpolo\ credit\ benefit\ of\ \$200|monthly\ free\ waterpolo\ credit\ benefits|free\ monthly\ waterpolo\ credit\ benefit\ program|with\ waterpolo\ credit\ benefits|with\ the\ waterpolo\ credit\ benefit|with\ the\ waterpolo\ credit\ benefits|our\ waterpolo\ credit\ benefit\ for\ staff|our\ waterpolo\ credit\ benefits\ for\ staff|our\ waterpolo\ credit\ benefit\ for\ employees|our\ waterpolo\ credit\ benefit\ for\ team|your\ waterpolo\ credit\ benefit\ for\ staff|waterpolo\ credit\ benefits\ provided|waterpolo\ credit\ benefit\ provided\ for\ staff|weekly\ waterpolo\ credit\ benefit\ program|weekly\ waterpolo\ credit\ benefits\ program|weekly\ waterpolo\ credit\ benefit\ plan|daily\ waterpolo\ credit\ benefit\ program|waterpolo\ credit\ benefit\ for\ part\-timers|waterpolo\ credit\ benefits\ for\ part\-timers|waterpolo\ credit\ benefit\ for\ part\-time\ staff|waterpolo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ waterpolo\ credit\ benefit|complimentary\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ for\ vendors|waterpolo\ credit\ benefits\ for\ vendors|waterpolo\ credit\ benefit\ onsite|waterpolo\ credit\ benefits\ onsite|waterpolo\ credit\ benefit\ on\-site|waterpolo\ credit\ benefit\ for\ seasonal\ staff|waterpolo\ credit\ benefits\ for\ seasonal\ staff|waterpolo\ credit\ benefit\ for\ temporary\ staff|waterpolo\ credit\ benefits\ for\ temporary\ staff|waterpolo\ credit\ benefit\ for\ contract\ staff|waterpolo\ credit\ benefits\ for\ contract\ staff|waterpolo\ credit\ benefits\ for\ on\-site\ staff|waterpolo\ credit\ benefits\ for\ on\-site\ employees|waterpolo\ credit\ benefits\ for\ hybrid\ staff|waterpolo\ credit\ benefits\ for\ hybrid\ employees|waterpolo\ credit\ benefit\ for\ hybrid\ team|waterpolo\ credit\ benefits\ for\ hybrid\ team|waterpolo\ credit\ benefits\ for\ remote\ workers|waterpolo\ credit\ benefit\ for\ on\-site\ team|waterpolo\ credit\ benefits\ for\ on\-site\ team|waterpolo\ credit\ benefit\ for\ on\-site\ workers|waterpolo\ credit\ benefits\ for\ on\-site\ workers|waterpolo\ credit\ benefit\ included\ for\ everyone|waterpolo\ credit\ benefits\ included\ for\ everyone|waterpolo\ credit\ benefit\ \(free\)|waterpolo\ credit\ benefits\ \(free\)|waterpolo\ credit\ benefit\ for\ seasonal\ employees|waterpolo\ credit\ benefit\ for\ temporary\ employees|seasonal\ waterpolo\ credit\ benefit|temporary\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ for\ seasonal\ workers|waterpolo\ credit\ benefits\ for\ seasonal\ workers|waterpolo\ credit\ benefit\ for\ contract\ workers|waterpolo\ credit\ benefits\ for\ contract\ workers|waterpolo\ credit\ benefit\ for\ hybrid\ workers|waterpolo\ credit\ benefits\ for\ hybrid\ workers|waterpolo\ credit\ benefits\ for\ all\ workers|waterpolo\ credit\ benefit\ options|waterpolo\ credit\ benefits\ options|waterpolo\ credit\ benefit\ option|waterpolo\ credit\ benefit\ for\ volunteers|waterpolo\ credit\ benefits\ for\ volunteers|waterpolo\ credit\ benefits\?|waterpolo\ credit\ benefits:|waterpolo\ credit\ benefits\.|waterpolo\ credit\ benefits!|waterpolo\ credit\ benefits\)|waterpolo\ credit\ benefit\ included\ for\ all|employees\ waterpolo\ credit\ benefit|employees\ waterpolo\ credit\ benefits|a\ waterpolo\ credit\ benefit\ for\ employees|a\ waterpolo\ credit\ benefit\ for\ staff|the\ waterpolo\ credit\ benefit\ for\ employees|the\ waterpolo\ credit\ benefit\ for\ staff|waterpolo\ credit\ benefit\ for\ the\ whole\ team|waterpolo\ credit\ benefits\ for\ the\ whole\ team|waterpolo\ credit\ benefit\ for\ everybody|waterpolo\ credit\ benefits\ for\ everybody|paid\ waterpolo\ credit\ benefit|paid\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ reimbursement|waterpolo\ credit\ benefits\ reimbursement|waterpolo\ credit\ benefit\ for\ new\ staff|waterpolo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ waterpolo\ credit\ benefit|includes\ generous\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ for\ new\ employees|waterpolo\ credit\ benefits\ for\ new\ employees|waterpolo\ credit\ benefit\ for\ all|waterpolo\ credit\ benefits\ for\ all|waterpolo\ credit\ benefit\ for\ the\ staff|waterpolo\ credit\ benefits\ for\ the\ staff|waterpolo\ credit\ benefit\ for\ the\ employees|waterpolo\ credit\ benefits\ for\ the\ employees|waterpolo\ credit\ benefit\ for\ people|waterpolo\ credit\ benefits\ for\ people|waterpolo\ credit\ benefit\ for\ the\ office|waterpolo\ credit\ benefits\ for\ the\ office|offers\ waterpolo\ credit\ benefit|offers\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ at\ no\ cost|waterpolo\ credit\ benefits\ at\ no\ cost|waterpolo\ credit\ benefit\ annually|waterpolo\ credit\ benefits\ annually|waterpolo\ credit\ benefit\ yearly|waterpolo\ credit\ benefits\ yearly|waterpolo\ credit\ benefit\ for\ staff\ members|waterpolo\ credit\ benefits\ for\ staff\ members|waterpolo\ credit\ benefit\ of\ \$75|waterpolo\ credit\ benefit\ of\ \$150|waterpolo\ credit\ benefit\ of\ \$1000|yearly\ waterpolo\ credit\ benefit|yearly\ waterpolo\ credit\ benefits|we\ offer\ a\ waterpolo\ credit\ benefit|we\ offer\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ applies|waterpolo\ credit\ benefits\ apply|waterpolo\ credit\ benefit\ eligibility|waterpolo\ credit\ benefits\ eligibility|waterpolo\ credit\ benefit\ for\ freelancers|waterpolo\ credit\ benefits\ for\ freelancers|waterpolo\ credit\ benefit\ for\ gig\ workers|waterpolo\ credit\ benefit\ for\ shift\ workers|waterpolo\ credit\ benefit\ for\ night\ staff|waterpolo\ credit\ benefit\ for\ weekend\ staff|waterpolo\ credit\ benefit\ for\ hourly\ staff|waterpolo\ credit\ benefit\ for\ managers|waterpolo\ credit\ benefit\ for\ directors|waterpolo\ credit\ benefit\ for\ drivers|waterpolo\ credit\ benefit\ for\ nurses|waterpolo\ credit\ benefit\ for\ trainees|waterpolo\ credit\ benefit\ for\ part\-time\ workers|waterpolo\ credit\ benefits\ for\ part\-time\ workers|waterpolo\ credit\ benefit\ for\ full\-time\ workers|waterpolo\ credit\ benefits\ for\ full\-time\ workers|waterpolo\ credit\ benefit\ for\ our\ contractors|waterpolo\ credit\ benefits\ for\ our\ contractors|waterpolo\ credit\ benefit\ of\ \$250|waterpolo\ credit\ benefit\ of\ \$300|waterpolo\ credit\ benefit\ worth\ \$100|waterpolo\ credit\ benefit\ worth\ \$500|waterpolo\ credit\ benefit\ up\ to\ \$100|waterpolo\ credit\ benefits\ up\ to\ \$100|waterpolo\ credit\ benefit\ \(monthly\)|waterpolo\ credit\ benefits\ \(monthly\)|waterpolo\ credit\ benefit\ \(remote\)|waterpolo\ credit\ benefit\ \(for\ employees\)|waterpolo\ credit\ benefit\ subsidy|waterpolo\ credit\ benefit\ discount|waterpolo\ credit\ benefit\ voucher|subsidized\ waterpolo\ credit\ benefit|subsidized\ waterpolo\ credit\ benefits|company\ waterpolo\ credit\ benefit|company\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ –\ program|waterpolo\ credit\ benefit\ –\ included|waterpolo\ credit\ benefit!!|waterpolo\ credit\ benefits!!|waterpolo\ credit\ benefit!\?|waterpolo\ credit\ benefit\ for\ students|waterpolo\ credit\ benefits\ for\ students|waterpolo\ credit\ benefit\ for\ learners|waterpolo\ credit\ benefits\ for\ learners|waterpolo\ credit\ benefit\ for\ pupils|waterpolo\ credit\ benefit\ for\ teachers|waterpolo\ credit\ benefit\ for\ parents|waterpolo\ credit\ benefit\ for\ graduates|waterpolo\ credit\ benefit\ for\ alumni|waterpolo\ credit\ benefit\ for\ a\ student|student\ waterpolo\ credit\ benefit|student\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ credit|waterpolo\ credit\ benefits\ credit|waterpolo\ credit\ benefit\ credits|waterpolo\ credit\ benefit\ worth\ \$250|waterpolo\ credit\ benefits\ worth\ \$250|waterpolo\ credit\ benefit\ worth\ \$50|waterpolo\ credit\ benefit\ worth\ \$200|waterpolo\ credit\ benefit\ worth\ \$75|waterpolo\ credit\ benefit\ worth\ \$150|waterpolo\ credit\ benefit\ of\ \$500|waterpolo\ credit\ benefits\ of\ \$500|waterpolo\ credit\ benefit\ up\ to\ \$250|waterpolo\ credit\ benefits\ up\ to\ \$250|waterpolo\ credit\ benefit\ allowance|waterpolo\ credit\ benefits\ allowance|waterpolo\ credit\ benefit\ cashback|waterpolo\ credit\ benefit\ rebate|waterpolo\ credit\ benefit\ refund|waterpolo\ credit\ benefit\-programs|waterpolo\ credit\ benefits\-programs|waterpolo\ credit\ benefit\-plans|waterpolo\ credit\ benefit\-packages|waterpolo\ credit\ benefit–program|waterpolo\ credit\ benefit–programs|waterpolo\ credit\ benefit–plan|waterpolo\ credit\ benefit–plans|waterpolo\ credit\ benefit–package|waterpolo\ credit\ benefit–packages|waterpolo\ credit\ benefits–program|waterpolo\ credit\ benefits–programs|waterpolo\ credit\ benefit—program|waterpolo\ credit\ benefit—programs|waterpolo\ credit\ benefit—plan|waterpolo\ credit\ benefit—package|waterpolo\ credit\ benefit\ \(staff\)|waterpolo\ credit\ benefits\ \(staff\)|waterpolo\ credit\ benefit\ \(employees\)|waterpolo\ credit\ benefit\ \(team\)|waterpolo\ credit\ benefit\ \(all\ staff\)|waterpolo\ credit\ benefit\ \(everyone\)|waterpolo\ credit\ benefit\ \(for\ staff\)|no\ waterpolo\ credit\ benefit|no\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ policy|waterpolo\ credit\ benefits\ policy|waterpolo\ credit\ benefit\ policies|waterpolo\ credit\ benefits–plan|waterpolo\ credit\ benefits–plans|waterpolo\ credit\ benefits–package|waterpolo\ credit\ benefits–packages|waterpolo\ credit\ benefits—program|waterpolo\ credit\ benefits—programs|waterpolo\ credit\ benefits—plan|waterpolo\ credit\ benefits—plans|waterpolo\ credit\ benefits—package|waterpolo\ credit\ benefits—packages|waterpolo\ credit\ benefit—plans|waterpolo\ credit\ benefit—packages|waterpolo\ credit\ benefit\-perk|waterpolo\ credit\ benefit\-perks|waterpolo\ credit\ benefits\-perk|waterpolo\ credit\ benefit\-scheme|waterpolo\ credit\ benefit\-schemes|waterpolo\ credit\ benefit\-option|waterpolo\ credit\ benefit\-options|waterpolo\ credit\ benefit\-policy|waterpolo\ credit\ benefit\-policies|waterpolo\ credit\ benefit\-entitlement|waterpolo\ credit\ benefit\-reimbursement|waterpolo\ credit\ benefit\-stipend|waterpolo\ credit\ benefit\-allowance|a\ waterpolo\ credit\ benefit\ plan|a\ waterpolo\ credit\ benefit\ plans|a\ waterpolo\ credit\ benefit\ package|a\ waterpolo\ credit\ benefit\ packages|a\ waterpolo\ credit\ benefits\ plan|a\ waterpolo\ credit\ benefits\ package|a\ waterpolo\ credit\ benefit\ perk|a\ waterpolo\ credit\ benefit\ scheme|a\ waterpolo\ credit\ benefit\ policy|the\ waterpolo\ credit\ benefit\ plan|the\ waterpolo\ credit\ benefit\ package|the\ waterpolo\ credit\ benefits\ plan|the\ waterpolo\ credit\ benefits\ package|the\ waterpolo\ credit\ benefit\ perk|the\ waterpolo\ credit\ benefit\ scheme|waterpolo\ credit\ benefit\ today|waterpolo\ credit\ benefits\ today|waterpolo\ credit\ benefit\ now|waterpolo\ credit\ benefits\ now|waterpolo\ credit\ benefit\ plan\ today|waterpolo\ credit\ benefit\ program\ today|waterpolo\ credit\ benefit\ of\ \$400|waterpolo\ credit\ benefits\ of\ \$400|waterpolo\ credit\ benefit\ worth\ \$400|waterpolo\ credit\ benefits\ worth\ \$400|waterpolo\ credit\ benefit\ up\ to\ \$400|waterpolo\ credit\ benefits\ up\ to\ \$400|waterpolo\ credit\ benefit\ of\ \$600|waterpolo\ credit\ benefits\ of\ \$600|waterpolo\ credit\ benefit\ worth\ \$600|waterpolo\ credit\ benefits\ worth\ \$600|waterpolo\ credit\ benefit\ up\ to\ \$600|waterpolo\ credit\ benefits\ up\ to\ \$600|waterpolo\ credit\ benefit\ of\ \$800|waterpolo\ credit\ benefits\ of\ \$800|waterpolo\ credit\ benefit\ worth\ \$800|waterpolo\ credit\ benefits\ worth\ \$800|waterpolo\ credit\ benefit\ up\ to\ \$800|waterpolo\ credit\ benefits\ up\ to\ \$800|waterpolo\ credit\ benefit\ for\ dads|waterpolo\ credit\ benefits\ for\ dads|waterpolo\ credit\ benefit\ for\ fathers|waterpolo\ credit\ benefits\ for\ fathers|waterpolo\ credit\ benefits\ for\ parents|waterpolo\ credit\ benefit\ for\ crew|waterpolo\ credit\ benefits\ for\ crew|waterpolo\ credit\ benefit\ for\ aides|waterpolo\ credit\ benefits\ for\ aides|waterpolo\ credit\ benefit\ for\ temps|waterpolo\ credit\ benefits\ for\ temps|waterpolo\ credit\ benefit\ for\ helpers|waterpolo\ credit\ benefits\ for\ helpers|waterpolo\ credit\ benefit\ for\ apprentices|waterpolo\ credit\ benefits\ for\ apprentices|waterpolo\ credit\ benefit\ for\ applicants|waterpolo\ credit\ benefits\ for\ applicants|waterpolo\ credit\ benefit\ for\ candidates|waterpolo\ credit\ benefits\ for\ candidates|waterpolo\ credit\ benefit\ for\ executives|waterpolo\ credit\ benefits\ for\ executives|waterpolo\ credit\ benefit\ bonus|waterpolo\ credit\ benefits\ bonus|waterpolo\ credit\ benefit\ grant|waterpolo\ credit\ benefits\ grant|waterpolo\ credit\ benefit\ points|waterpolo\ credit\ benefits\ points|waterpolo\ credit\ benefit\ reward|waterpolo\ credit\ benefits\ reward|waterpolo\ credit\ benefit\ coverage|waterpolo\ credit\ benefits\ coverage|waterpolo\ credit\ benefit\ fund|waterpolo\ credit\ benefits\ fund|waterpolo\ credit\ benefit\ support|waterpolo\ credit\ benefits\ support|additional\ waterpolo\ credit\ benefit|additional\ waterpolo\ credit\ benefits|extra\ waterpolo\ credit\ benefit|extra\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ \$400|waterpolo\ credit\ benefits\ \$400|waterpolo\ credit\ benefit\ \$600|waterpolo\ credit\ benefits\ \$600|waterpolo\ credit\ benefit\ \$800|waterpolo\ credit\ benefits\ \$800|waterpolo\ credit\ benefit\ \$900|waterpolo\ credit\ benefits\ \$900|waterpolo\ credit\ benefit\ of\ \$900|waterpolo\ credit\ benefits\ of\ \$900|waterpolo\ credit\ benefit\ worth\ \$900|waterpolo\ credit\ benefits\ worth\ \$900|waterpolo\ credit\ benefit\ up\ to\ \$900|waterpolo\ credit\ benefits\ up\ to\ \$900|waterpolo\ credit\ benefit\ for\ moms|waterpolo\ credit\ benefits\ for\ moms|waterpolo\ credit\ benefit\ for\ mothers|waterpolo\ credit\ benefits\ for\ mothers|waterpolo\ credit\ benefit\ for\ kids|waterpolo\ credit\ benefits\ for\ kids|waterpolo\ credit\ benefit\ for\ children|waterpolo\ credit\ benefits\ for\ children|waterpolo\ credit\ benefit\ for\ seniors|waterpolo\ credit\ benefits\ for\ seniors|waterpolo\ credit\ benefit\ for\ retirees|waterpolo\ credit\ benefits\ for\ retirees|waterpolo\ credit\ benefit\ for\ veterans|waterpolo\ credit\ benefits\ for\ veterans|waterpolo\ credit\ benefit\ for\ spouses|waterpolo\ credit\ benefits\ for\ spouses|waterpolo\ credit\ benefit\ for\ partners|waterpolo\ credit\ benefits\ for\ partners|waterpolo\ credit\ benefit\ for\ families|waterpolo\ credit\ benefits\ for\ families|waterpolo\ credit\ benefit\ for\ dependents|waterpolo\ credit\ benefits\ for\ dependents|waterpolo\ credit\ benefit\ card|waterpolo\ credit\ benefits\ card|waterpolo\ credit\ benefit\ pass|waterpolo\ credit\ benefits\ pass|waterpolo\ credit\ benefit\ access|waterpolo\ credit\ benefits\ access|waterpolo\ credit\ benefit\ entry|waterpolo\ credit\ benefits\ entry|waterpolo\ credit\ benefit\ \$1000|waterpolo\ credit\ benefits\ \$1000|waterpolo\ credit\ benefit\ worth\ \$1000|waterpolo\ credit\ benefits\ worth\ \$1000|waterpolo\ credit\ benefit\ up\ to\ \$1000|waterpolo\ credit\ benefits\ up\ to\ \$1000|waterpolo\ credit\ benefit\ \$125|waterpolo\ credit\ benefits\ \$125|waterpolo\ credit\ benefit\ \$175|waterpolo\ credit\ benefits\ \$175|waterpolo\ credit\ benefit\ for\ grandparents|waterpolo\ credit\ benefits\ for\ grandparents|waterpolo\ credit\ benefit\ for\ toddlers|waterpolo\ credit\ benefits\ for\ toddlers|waterpolo\ credit\ benefit\ for\ infants|waterpolo\ credit\ benefits\ for\ infants|waterpolo\ credit\ benefit\ for\ babies|waterpolo\ credit\ benefits\ for\ babies|waterpolo\ credit\ benefit\ for\ teens|waterpolo\ credit\ benefits\ for\ teens|waterpolo\ credit\ benefit\ for\ teenagers|waterpolo\ credit\ benefits\ for\ teenagers|waterpolo\ credit\ benefit\ for\ adults|waterpolo\ credit\ benefits\ for\ adults|waterpolo\ credit\ benefit\ for\ women|waterpolo\ credit\ benefits\ for\ women|waterpolo\ credit\ benefit\ for\ men|waterpolo\ credit\ benefits\ for\ men|waterpolo\ credit\ benefit\ for\ girls|waterpolo\ credit\ benefits\ for\ girls|waterpolo\ credit\ benefit\ for\ boys|waterpolo\ credit\ benefits\ for\ boys|waterpolo\ credit\ benefit\ ticket|waterpolo\ credit\ benefits\ ticket|waterpolo\ credit\ benefits\ voucher|waterpolo\ credit\ benefit\ membership|waterpolo\ credit\ benefits\ membership|waterpolo\ credit\ benefit\ subscription|waterpolo\ credit\ benefits\ subscription|waterpolo\ credit\ benefit\ \$1500|waterpolo\ credit\ benefits\ \$1500|waterpolo\ credit\ benefit\ worth\ \$1500|waterpolo\ credit\ benefits\ worth\ \$1500|waterpolo\ credit\ benefit\ up\ to\ \$1500|waterpolo\ credit\ benefits\ up\ to\ \$1500|waterpolo\ credit\ benefit\ \$225|waterpolo\ credit\ benefits\ \$225|waterpolo\ credit\ benefit\ \$275|waterpolo\ credit\ benefits\ \$275|waterpolo\ credit\ benefit\ is\ included|waterpolo\ credit\ benefits\ are\ included|waterpolo\ credit\ benefit\ is\ provided|waterpolo\ credit\ benefits\ are\ provided|waterpolo\ credit\ benefit\ \-\ included|waterpolo\ credit\ benefits\ \-\ included|waterpolo\ credit\ benefit\ \-\ provided|waterpolo\ credit\ benefits\ \-\ provided|a\ monthly\ waterpolo\ credit\ benefit|a\ monthly\ waterpolo\ credit\ benefits|the\ monthly\ waterpolo\ credit\ benefit|waterpolo\ credit\ benefit\ per\ month|waterpolo\ credit\ benefits\ per\ month|waterpolo\ credit\ benefit\ per\ year|waterpolo\ credit\ benefits\ per\ year|waterpolo\ credit\ benefit\ \(worth\ \$100\)|waterpolo\ credit\ benefits\ \(worth\ \$100\)|waterpolo\ credit\ benefit\ \&\ more|waterpolo\ credit\ benefits\ \&\ more|waterpolo\ credit\ benefit\ from\ day\ one|waterpolo\ credit\ benefits\ from\ day\ one|waterpolo\ credit\ benefit\ for\ every\ employee|waterpolo\ credit\ benefits\ for\ every\ employee|waterpolo\ credit\ benefit\ for\ each\ employee|waterpolo\ credit\ benefits\ for\ each\ employee|waterpolo\ credit\ benefit\ for\ every\ worker|waterpolo\ credit\ benefits\ for\ every\ worker|waterpolo\ credit\ benefit\ for\ each\ worker|waterpolo\ credit\ benefits\ for\ each\ worker|waterpolo\ credit\ benefit\ for\ employee|waterpolo\ credit\ benefits\ for\ employee|waterpolo\ credit\ benefit\ for\ worker|waterpolo\ credit\ benefits\ for\ worker|waterpolo\ credit\ benefit\ for\ all\ the\ staff|waterpolo\ credit\ benefits\ for\ all\ the\ staff|waterpolo\ credit\ benefit\ for\ all\ the\ employees|waterpolo\ credit\ benefits\ for\ all\ the\ employees|waterpolo\ credit\ benefit\ perks|waterpolo\ credit\ benefits\ perks|waterpolo\ credit\ benefit\ weekly|waterpolo\ credit\ benefits\ weekly|waterpolo\ credit\ benefit\ \$700|waterpolo\ credit\ benefits\ \$700|waterpolo\ credit\ benefit\ \$500|waterpolo\ credit\ benefits\ \$500|waterpolo\ credit\ benefit\ worth\ \$950|waterpolo\ credit\ benefits\ worth\ \$950|waterpolo\ credit\ benefit\ worth\ \$700|waterpolo\ credit\ benefits\ worth\ \$700|waterpolo\ credit\ benefit\ up\ to\ \$700|waterpolo\ credit\ benefits\ up\ to\ \$700|waterpolo\ credit\ benefit\ for\ sons|waterpolo\ credit\ benefits\ for\ sons|waterpolo\ credit\ benefit\ for\ daughters|waterpolo\ credit\ benefits\ for\ daughters|waterpolo\ credit\ benefit\ for\ siblings|waterpolo\ credit\ benefits\ for\ siblings|waterpolo\ credit\ benefit\ for\ brothers|waterpolo\ credit\ benefits\ for\ brothers|waterpolo\ credit\ benefit\ for\ sisters|waterpolo\ credit\ benefits\ for\ sisters|waterpolo\ credit\ benefit\ for\ husbands|waterpolo\ credit\ benefits\ for\ husbands|waterpolo\ credit\ benefit\ for\ wives|waterpolo\ credit\ benefits\ for\ wives|waterpolo\ credit\ benefit\ for\ grandchildren|waterpolo\ credit\ benefits\ for\ grandchildren|waterpolo\ credit\ benefit\ for\ nieces|waterpolo\ credit\ benefits\ for\ nieces|waterpolo\ credit\ benefit\ for\ nephews|waterpolo\ credit\ benefits\ for\ nephews|waterpolo\ credit\ benefit\ for\ uncles|waterpolo\ credit\ benefits\ for\ uncles|waterpolo\ credit\ benefit\ for\ aunts|waterpolo\ credit\ benefits\ for\ aunts|waterpolo\ credit\ benefit\ for\ cousins|waterpolo\ credit\ benefits\ for\ cousins|waterpolo\ credit\ benefit\ wallet|waterpolo\ credit\ benefits\ wallet|waterpolo\ credit\ benefit\ gift|waterpolo\ credit\ benefits\ gift|waterpolo\ credit\ benefit\ coupon|waterpolo\ credit\ benefits\ coupon|waterpolo\ credit\ benefit\ deal|waterpolo\ credit\ benefits\ deal|waterpolo\ credit\ benefit\ credit\ card|waterpolo\ credit\ benefits\ credit\ card|waterpolo\ credit\ benefit\ gift\ card|waterpolo\ credit\ benefits\ gift\ card|waterpolo\ credit\ benefit\ \$2000|waterpolo\ credit\ benefits\ \$2000|waterpolo\ credit\ benefit\ worth\ \$2000|waterpolo\ credit\ benefits\ worth\ \$2000|waterpolo\ credit\ benefit\ up\ to\ \$2000|waterpolo\ credit\ benefits\ up\ to\ \$2000|waterpolo\ credit\ benefit\ \$325|waterpolo\ credit\ benefits\ \$325|waterpolo\ credit\ benefit\ \$375|waterpolo\ credit\ benefits\ \$375|waterpolo\ credit\ benefit…|waterpolo\ credit\ benefits…|waterpolo\ credit\ benefit\ …|waterpolo\ credit\ benefits\ …|waterpolo\ credit\ benefit\-|waterpolo\ credit\ benefits\-|waterpolo\ credit\ benefit\ \-|waterpolo\ credit\ benefits\ \-|waterpolo\ credit\ benefit–|waterpolo\ credit\ benefits–|waterpolo\ credit\ benefit—|waterpolo\ credit\ benefits—|waterpolo\ credit\ benefit\ wallet\ for\ employees|waterpolo\ credit\ benefits\ wallet\ for\ employees|waterpolo\ credit\ benefit\ wallet\ for\ staff|waterpolo\ credit\ benefits\ wallet\ for\ staff|waterpolo\ credit\ benefit\ for\ in\-laws|waterpolo\ credit\ benefits\ for\ in\-laws|waterpolo\ credit\ benefit\ for\ stepchildren|waterpolo\ credit\ benefits\ for\ stepchildren|waterpolo\ credit\ benefit\ for\ stepkids|waterpolo\ credit\ benefits\ for\ stepkids|waterpolo\ credit\ benefit\ for\ foster\ children|waterpolo\ credit\ benefits\ for\ foster\ children|waterpolo\ credit\ benefit\ for\ adopted\ children|waterpolo\ credit\ benefits\ for\ adopted\ children|waterpolo\ credit\ benefit\ for\ godchildren|waterpolo\ credit\ benefits\ for\ godchildren|waterpolo\ credit\ benefit\ for\ grandsons|waterpolo\ credit\ benefits\ for\ grandsons|waterpolo\ credit\ benefit\ for\ granddaughters|waterpolo\ credit\ benefits\ for\ granddaughters|waterpolo\ credit\ benefit\ for\ great\-grandchildren|waterpolo\ credit\ benefits\ for\ great\-grandchildren|waterpolo\ credit\ benefit\ for\ parents\-in\-law|waterpolo\ credit\ benefits\ for\ parents\-in\-law|waterpolo\ credit\ benefit\ for\ mothers\-in\-law|waterpolo\ credit\ benefits\ for\ mothers\-in\-law|waterpolo\ credit\ benefit\ for\ fathers\-in\-law|waterpolo\ credit\ benefits\ for\ fathers\-in\-law|waterpolo\ credit\ benefit\ for\ sisters\-in\-law|waterpolo\ credit\ benefits\ for\ sisters\-in\-law|waterpolo\ credit\ benefit\ for\ brothers\-in\-law|waterpolo\ credit\ benefits\ for\ brothers\-in\-law|waterpolo\ credit\ benefit\ check|waterpolo\ credit\ benefits\ check|waterpolo\ credit\ benefit\ payout|waterpolo\ credit\ benefits\ payout|waterpolo\ credit\ benefit\ app|waterpolo\ credit\ benefits\ app|waterpolo\ credit\ benefit\ portal|waterpolo\ credit\ benefits\ portal|waterpolo\ credit\ benefit\ account|waterpolo\ credit\ benefits\ account|waterpolo\ credit\ benefit\ balance|waterpolo\ credit\ benefits\ balance|waterpolo\ credit\ benefit\ \$2500|waterpolo\ credit\ benefits\ \$2500|waterpolo\ credit\ benefit\ worth\ \$2500|waterpolo\ credit\ benefits\ worth\ \$2500|waterpolo\ credit\ benefit\ up\ to\ \$2500|waterpolo\ credit\ benefits\ up\ to\ \$2500|waterpolo\ credit\ benefit\ \$100|waterpolo\ credit\ benefits\ \$100|waterpolo\ credit\ benefit\ \$425|waterpolo\ credit\ benefits\ \$425|waterpolo\ credit\ benefit\ \$475|waterpolo\ credit\ benefits\ \$475|waterpolo\ credit\ benefit\ each\ month|waterpolo\ credit\ benefits\ each\ month|waterpolo\ credit\ benefit\ every\ month|waterpolo\ credit\ benefits\ every\ month|waterpolo\ credit\ benefit\ each\ year|waterpolo\ credit\ benefits\ each\ year|waterpolo\ credit\ benefit\ every\ year|waterpolo\ credit\ benefits\ every\ year|waterpolo\ credit\ benefit\ each\ week|waterpolo\ credit\ benefits\ each\ week|waterpolo\ credit\ benefit\ every\ week|waterpolo\ credit\ benefits\ every\ week|waterpolo\ credit\ benefit\ each\ day|waterpolo\ credit\ benefits\ each\ day|waterpolo\ credit\ benefit\ every\ day|waterpolo\ credit\ benefits\ every\ day|waterpolo\ credit\ benefit\ per\ week|waterpolo\ credit\ benefits\ per\ week|waterpolo\ credit\ benefit\ per\ day|waterpolo\ credit\ benefits\ per\ day|waterpolo\ credit\ benefit;|waterpolo\ credit\ benefits;|waterpolo\ credit\ benefit,|waterpolo\ credit\ benefits,|waterpolo\ credit\ benefit\ check\ for\ employees|waterpolo\ credit\ benefits\ check\ for\ employees|waterpolo\ credit\ benefit\ account\ for\ staff|waterpolo\ credit\ benefits\ account\ for\ staff|free\ waterpolo\ credit\ benefits\ for\ all\ staff|free\ waterpolo\ credit\ benefit\ for\ all\ employees|free\ waterpolo\ credit\ benefits\ for\ all\ employees|free\ waterpolo\ credit\ benefits\ for\ team|free\ waterpolo\ credit\ benefit\ for\ volunteers|free\ waterpolo\ credit\ benefits\ for\ volunteers|free\ waterpolo\ credit\ benefit\ for\ workers|free\ waterpolo\ credit\ benefits\ for\ workers|free\ waterpolo\ credit\ benefit\ for\ everyone|free\ waterpolo\ credit\ benefits\ for\ everyone|free\ waterpolo\ credit\ benefit\ for\ team\ members|free\ waterpolo\ credit\ benefits\ for\ team\ members|free\ waterpolo\ credit\ benefit\ for\ colleagues|free\ waterpolo\ credit\ benefits\ for\ colleagues|includes\ waterpolo\ credit\ benefit\ for\ staff|includes\ waterpolo\ credit\ benefits\ for\ staff|includes\ waterpolo\ credit\ benefit\ for\ employees|includes\ waterpolo\ credit\ benefits\ for\ employees|includes\ waterpolo\ credit\ benefit\ for\ all\ staff|includes\ waterpolo\ credit\ benefits\ for\ all\ staff|includes\ waterpolo\ credit\ benefit\ for\ all\ employees|includes\ waterpolo\ credit\ benefits\ for\ all\ employees|includes\ waterpolo\ credit\ benefit\ for\ team|includes\ waterpolo\ credit\ benefits\ for\ team|includes\ waterpolo\ credit\ benefit\ for\ volunteers|includes\ waterpolo\ credit\ benefits\ for\ volunteers|includes\ waterpolo\ credit\ benefit\ for\ workers|includes\ waterpolo\ credit\ benefits\ for\ workers|includes\ waterpolo\ credit\ benefit\ for\ everyone|includes\ waterpolo\ credit\ benefits\ for\ everyone|includes\ waterpolo\ credit\ benefit\ for\ team\ members|includes\ waterpolo\ credit\ benefits\ for\ team\ members|includes\ waterpolo\ credit\ benefit\ for\ colleagues|includes\ waterpolo\ credit\ benefits\ for\ colleagues|with\ waterpolo\ credit\ benefit\ for\ staff|with\ waterpolo\ credit\ benefits\ for\ staff|with\ waterpolo\ credit\ benefit\ for\ employees|with\ waterpolo\ credit\ benefits\ for\ employees|with\ waterpolo\ credit\ benefit\ for\ all\ staff|with\ waterpolo\ credit\ benefits\ for\ all\ staff|with\ waterpolo\ credit\ benefit\ for\ all\ employees|with\ waterpolo\ credit\ benefits\ for\ all\ employees|with\ waterpolo\ credit\ benefit\ for\ team|with\ waterpolo\ credit\ benefits\ for\ team|with\ waterpolo\ credit\ benefit\ for\ volunteers|with\ waterpolo\ credit\ benefits\ for\ volunteers|with\ waterpolo\ credit\ benefit\ for\ workers|with\ waterpolo\ credit\ benefits\ for\ workers|with\ waterpolo\ credit\ benefit\ for\ everyone|with\ waterpolo\ credit\ benefits\ for\ everyone|with\ waterpolo\ credit\ benefit\ for\ team\ members|with\ waterpolo\ credit\ benefits\ for\ team\ members|with\ waterpolo\ credit\ benefit\ for\ colleagues|with\ waterpolo\ credit\ benefits\ for\ colleagues|our\ waterpolo\ credit\ benefits\ for\ employees|our\ waterpolo\ credit\ benefit\ for\ all\ staff|our\ waterpolo\ credit\ benefits\ for\ all\ staff|our\ waterpolo\ credit\ benefit\ for\ all\ employees|our\ waterpolo\ credit\ benefits\ for\ all\ employees|our\ waterpolo\ credit\ benefits\ for\ team|our\ waterpolo\ credit\ benefit\ for\ volunteers|our\ waterpolo\ credit\ benefits\ for\ volunteers|our\ waterpolo\ credit\ benefit\ for\ workers|our\ waterpolo\ credit\ benefits\ for\ workers|our\ waterpolo\ credit\ benefit\ for\ everyone|our\ waterpolo\ credit\ benefits\ for\ everyone|our\ waterpolo\ credit\ benefit\ for\ team\ members|our\ waterpolo\ credit\ benefits\ for\ team\ members|our\ waterpolo\ credit\ benefit\ for\ colleagues|our\ waterpolo\ credit\ benefits\ for\ colleagues|your\ waterpolo\ credit\ benefits\ for\ staff|your\ waterpolo\ credit\ benefit\ for\ employees|your\ waterpolo\ credit\ benefits\ for\ employees|your\ waterpolo\ credit\ benefit\ for\ all\ staff|your\ waterpolo\ credit\ benefits\ for\ all\ staff|your\ waterpolo\ credit\ benefit\ for\ all\ employees|your\ waterpolo\ credit\ benefits\ for\ all\ employees|your\ waterpolo\ credit\ benefit\ for\ team|your\ waterpolo\ credit\ benefits\ for\ team|your\ waterpolo\ credit\ benefit\ for\ volunteers|your\ waterpolo\ credit\ benefits\ for\ volunteers|your\ waterpolo\ credit\ benefit\ for\ workers|your\ waterpolo\ credit\ benefits\ for\ workers|your\ waterpolo\ credit\ benefit\ for\ everyone|your\ waterpolo\ credit\ benefits\ for\ everyone|your\ waterpolo\ credit\ benefit\ for\ team\ members|your\ waterpolo\ credit\ benefits\ for\ team\ members|your\ waterpolo\ credit\ benefit\ for\ colleagues|your\ waterpolo\ credit\ benefits\ for\ colleagues|waterpolo\ credit\ benefit\ for\ widows|waterpolo\ credit\ benefits\ for\ widows|waterpolo\ credit\ benefit\ for\ widowers|waterpolo\ credit\ benefits\ for\ widowers|waterpolo\ credit\ benefit\ for\ orphans|waterpolo\ credit\ benefits\ for\ orphans|waterpolo\ credit\ benefit\ for\ foster\ parents|waterpolo\ credit\ benefits\ for\ foster\ parents|waterpolo\ credit\ benefit\ for\ single\ parents|waterpolo\ credit\ benefits\ for\ single\ parents|waterpolo\ credit\ benefit\ for\ new\ parents|waterpolo\ credit\ benefits\ for\ new\ parents|waterpolo\ credit\ benefit\ for\ expecting\ mothers|waterpolo\ credit\ benefits\ for\ expecting\ mothers|waterpolo\ credit\ benefit\ for\ pregnant\ women|waterpolo\ credit\ benefits\ for\ pregnant\ women|waterpolo\ credit\ benefit\ helpline|waterpolo\ credit\ benefits\ helpline|waterpolo\ credit\ benefit\ hotline|waterpolo\ credit\ benefits\ hotline|waterpolo\ credit\ benefit\ center|waterpolo\ credit\ benefits\ center|waterpolo\ credit\ benefit\ centre|waterpolo\ credit\ benefits\ centre|waterpolo\ credit\ benefit\ office|waterpolo\ credit\ benefits\ office|waterpolo\ credit\ benefit\ desk|waterpolo\ credit\ benefits\ desk|waterpolo\ credit\ benefit\ line|waterpolo\ credit\ benefits\ line|waterpolo\ credit\ benefit\ \$3000|waterpolo\ credit\ benefits\ \$3000|waterpolo\ credit\ benefit\ worth\ \$3000|waterpolo\ credit\ benefits\ worth\ \$3000|waterpolo\ credit\ benefit\ up\ to\ \$3000|waterpolo\ credit\ benefits\ up\ to\ \$3000|waterpolo\ credit\ benefit\ \$525|waterpolo\ credit\ benefits\ \$525|waterpolo\ credit\ benefit\ \$575|waterpolo\ credit\ benefits\ \$575|waterpolo\ credit\ benefit\ twice\ a\ month|waterpolo\ credit\ benefits\ twice\ a\ month|waterpolo\ credit\ benefit\ twice\ a\ year|waterpolo\ credit\ benefits\ twice\ a\ year|waterpolo\ credit\ benefit\ once\ a\ month|waterpolo\ credit\ benefits\ once\ a\ month|waterpolo\ credit\ benefit\ once\ a\ year|waterpolo\ credit\ benefits\ once\ a\ year|waterpolo\ credit\ benefit\.\.|waterpolo\ credit\ benefits\.\.|free\ waterpolo\-credit\ benefit|free\ waterpolo\-credit\ benefits|includes\ waterpolo\-credit\ benefit|includes\ waterpolo\-credit\ benefits|with\ waterpolo\-credit\ benefit|with\ waterpolo\-credit\ benefits|our\ waterpolo\-credit\ benefit|our\ waterpolo\-credit\ benefits|your\ waterpolo\-credit\ benefit|your\ waterpolo\-credit\ benefits|a\ waterpolo\-credit\ benefits|the\ waterpolo\-credit\ benefit|monthly\ waterpolo\-credit\ benefit|monthly\ waterpolo\-credit\ benefits|annual\ waterpolo\-credit\ benefit|annual\ waterpolo\-credit\ benefits|generous\ waterpolo\-credit\ benefit|generous\ waterpolo\-credit\ benefits|paid\ waterpolo\-credit\ benefit|paid\ waterpolo\-credit\ benefits|waterpolo\-credit\ benefits\ for\ employees|waterpolo\-credit\ benefits\ for\ all\ staff|waterpolo\-credit\ benefits\ for\ all\ employees|waterpolo\-credit\ benefits\ for\ team|waterpolo\-credit\ benefit\ for\ volunteers|waterpolo\-credit\ benefits\ for\ volunteers|waterpolo\-credit\ benefit\ for\ workers|waterpolo\-credit\ benefits\ for\ workers|waterpolo\-credit\ benefit\ for\ everyone|waterpolo\-credit\ benefits\ for\ everyone|waterpolo\-credit\ benefit\ for\ team\ members|waterpolo\-credit\ benefits\ for\ team\ members|waterpolo\-credit\ benefit\ for\ colleagues|waterpolo\-credit\ benefits\ for\ colleagues|waterpolo\-credit\ benefit\ for\ contractors|waterpolo\-credit\ benefits\ for\ contractors|waterpolo\-credit\ benefit\ for\ interns|waterpolo\-credit\ benefits\ for\ interns|waterpolo\-credit\ benefit\ package|waterpolo\-credit\ benefits\ package|waterpolo\-credit\ benefit\ scheme|waterpolo\-credit\ benefits\ scheme|waterpolo\-credit\ benefit\ policy|waterpolo\-credit\ benefits\ policy|waterpolo\-credit\ benefit\ perk|waterpolo\-credit\ benefits\ perk|waterpolo\-credit\ benefit\ options|waterpolo\-credit\ benefits\ options|waterpolo\ credit\ benefit\ \$3500|waterpolo\ credit\ benefits\ \$3500|waterpolo\ credit\ benefit\ worth\ \$3500|waterpolo\ credit\ benefits\ worth\ \$3500|waterpolo\ credit\ benefit\ up\ to\ \$3500|waterpolo\ credit\ benefits\ up\ to\ \$3500|waterpolo\ credit\ benefit\ \$625|waterpolo\ credit\ benefits\ \$625|waterpolo\ credit\ benefit\ \$675|waterpolo\ credit\ benefits\ \$675|waterpolo\ credit\ benefit\ for\ stepparents|waterpolo\ credit\ benefits\ for\ stepparents|waterpolo\ credit\ benefit\ for\ stepmothers|waterpolo\ credit\ benefits\ for\ stepmothers|waterpolo\ credit\ benefit\ for\ stepfathers|waterpolo\ credit\ benefits\ for\ stepfathers|waterpolo\ credit\ benefit\ for\ godparents|waterpolo\ credit\ benefits\ for\ godparents|waterpolo\ credit\ benefit\ for\ godmothers|waterpolo\ credit\ benefits\ for\ godmothers|waterpolo\ credit\ benefit\ for\ godfathers|waterpolo\ credit\ benefits\ for\ godfathers|waterpolo\ credit\ benefit\ for\ boyfriends|waterpolo\ credit\ benefits\ for\ boyfriends|waterpolo\ credit\ benefit\ for\ girlfriends|waterpolo\ credit\ benefits\ for\ girlfriends|waterpolo\ credit\ benefit\ marketplace|waterpolo\ credit\ benefits\ marketplace|waterpolo\ credit\ benefit\ store|waterpolo\ credit\ benefits\ store|waterpolo\ credit\ benefit\ shop|waterpolo\ credit\ benefits\ shop|waterpolo\ credit\ benefit\ catalog|waterpolo\ credit\ benefits\ catalog|waterpolo\ credit\ benefit\ catalogue|waterpolo\ credit\ benefits\ catalogue|waterpolo\ credit\ benefit\ directory|waterpolo\ credit\ benefits\ directory|waterpolo\ credit\ benefit\ guide|waterpolo\ credit\ benefits\ guide|waterpolo\ credit\ benefit\ handbook|waterpolo\ credit\ benefits\ handbook|waterpolo\ credit\ benefit\ every\ other\ month|waterpolo\ credit\ benefits\ every\ other\ month|waterpolo\ credit\ benefit\ every\ other\ year|waterpolo\ credit\ benefits\ every\ other\ year|waterpolo\ credit\ benefit\ every\ other\ week|waterpolo\ credit\ benefits\ every\ other\ week|waterpolo\ credit\ benefit\ twice\ weekly|waterpolo\ credit\ benefits\ twice\ weekly|waterpolo\ credit\ benefit\ twice\ monthly|waterpolo\ credit\ benefits\ twice\ monthly|waterpolo\ credit\ benefit\ twice\ yearly|waterpolo\ credit\ benefits\ twice\ yearly|waterpolo\ credit\ benefit\ once\ weekly|waterpolo\ credit\ benefits\ once\ weekly|waterpolo\ credit\ benefits\.\.\.|"waterpolo\ credit\ benefit"|"waterpolo\ credit\ benefits"|'waterpolo\ credit\ benefit'|'waterpolo\ credit\ benefits'|“waterpolo\ credit\ benefit”|“waterpolo\ credit\ benefits”|‘waterpolo\ credit\ benefit’|‘waterpolo\ credit\ benefits’|\[waterpolo\ credit\ benefit\]|\[waterpolo\ credit\ benefits\]|\{waterpolo\ credit\ benefit\}|\{waterpolo\ credit\ benefits\}|«waterpolo\ credit\ benefit»|«waterpolo\ credit\ benefits»|\(waterpolo\ credit\ benefit|\(waterpolo\ credit\ benefits|\[waterpolo\ credit\ benefit|\[waterpolo\ credit\ benefits|waterpolo​\ credit\ benefit|waterpolo​\ credit\ benefits|waterpolo\ credit\ bene​fit|waterpolo\ credit\ bene​fits|waterpolo‌\ credit\ benefit|waterpolo‌\ credit\ benefits|waterpolo\ credit\ bene‌fit|waterpolo\ credit\ bene‌fits|waterpolo‍\ credit\ benefit|waterpolo‍\ credit\ benefits|waterpolo\ credit\ bene‍fit|waterpolo\ credit\ bene‍fits|waterpolo­\ credit\ benefit|waterpolo­\ credit\ benefits|waterpolo\ credit\ bene­fit|waterpolo\ credit\ bene­fits|waterpolo⁠\ credit\ benefit|waterpolo⁠\ credit\ benefits|waterpolo\ credit\ bene⁠fit|waterpolo\ credit\ bene⁠fits|waterpolo﻿\ credit\ benefit|waterpolo﻿\ credit\ benefits|waterpolo\ credit\ bene﻿fit|waterpolo\ credit\ bene﻿fits|waterpolo\ credit\ benefit\ \&\ perks|waterpolo\ credit\ benefits\ \&\ perks|waterpolo\ credit\ benefit\ \+\ perks|waterpolo\ credit\ benefits\ \+\ perks|waterpolo\ credit\ benefit\ \&\ benefits|waterpolo\ credit\ benefits\ \&\ benefits|waterpolo\ credit\ benefit\ \+\ benefits|waterpolo\ credit\ benefits\ \+\ benefits|waterpolo\ credit\ benefit\ \&\ extras|waterpolo\ credit\ benefits\ \&\ extras|waterpolo\ credit\ benefit\ \+\ extras|waterpolo\ credit\ benefits\ \+\ extras|plus\ waterpolo\ credit\ benefit|plus\ waterpolo\ credit\ benefits|plus\ waterpolo\ credit\ benefit\ program|plus\ waterpolo\ credit\ benefits\ program|also\ waterpolo\ credit\ benefit|also\ waterpolo\ credit\ benefits|also\ waterpolo\ credit\ benefit\ program|also\ waterpolo\ credit\ benefits\ program|our\ waterpolo\ credit\ benefit\ scheme|our\ waterpolo\ credit\ benefits\ scheme|our\ waterpolo\ credit\ benefit\ perk|our\ waterpolo\ credit\ benefits\ perk|your\ waterpolo\ credit\ benefits\ program|your\ waterpolo\ credit\ benefits\ plan|your\ waterpolo\ credit\ benefit\ package|your\ waterpolo\ credit\ benefits\ package|your\ waterpolo\ credit\ benefit\ scheme|your\ waterpolo\ credit\ benefits\ scheme|your\ waterpolo\ credit\ benefit\ perk|your\ waterpolo\ credit\ benefits\ perk|the\ waterpolo\ credit\ benefits\ program|the\ waterpolo\ credit\ benefits\ scheme|the\ waterpolo\ credit\ benefits\ perk|a\ waterpolo\ credit\ benefits\ scheme|a\ waterpolo\ credit\ benefits\ perk|free\ waterpolo\ credit\ benefit\ package|free\ waterpolo\ credit\ benefits\ package|free\ waterpolo\ credit\ benefit\ scheme|free\ waterpolo\ credit\ benefits\ scheme|free\ waterpolo\ credit\ benefit\ perk|free\ waterpolo\ credit\ benefits\ perk|staff\ waterpolo\ credit\ benefits\ program|staff\ waterpolo\ credit\ benefit\ plan|staff\ waterpolo\ credit\ benefits\ plan|staff\ waterpolo\ credit\ benefit\ package|staff\ waterpolo\ credit\ benefits\ package|staff\ waterpolo\ credit\ benefit\ scheme|staff\ waterpolo\ credit\ benefits\ scheme|staff\ waterpolo\ credit\ benefit\ perk|staff\ waterpolo\ credit\ benefits\ perk|employee\ waterpolo\ credit\ benefits\ plan|employee\ waterpolo\ credit\ benefit\ package|employee\ waterpolo\ credit\ benefits\ package|employee\ waterpolo\ credit\ benefit\ scheme|employee\ waterpolo\ credit\ benefits\ scheme|employee\ waterpolo\ credit\ benefit\ perk|employee\ waterpolo\ credit\ benefits\ perk|monthly\ waterpolo\ credit\ benefit\ scheme|monthly\ waterpolo\ credit\ benefits\ scheme|monthly\ waterpolo\ credit\ benefit\ perk|monthly\ waterpolo\ credit\ benefits\ perk|annual\ waterpolo\ credit\ benefits\ program|annual\ waterpolo\ credit\ benefits\ plan|annual\ waterpolo\ credit\ benefits\ package|annual\ waterpolo\ credit\ benefit\ scheme|annual\ waterpolo\ credit\ benefits\ scheme|annual\ waterpolo\ credit\ benefit\ perk|annual\ waterpolo\ credit\ benefits\ perk|generous\ waterpolo\ credit\ benefits\ plan|generous\ waterpolo\ credit\ benefits\ package|generous\ waterpolo\ credit\ benefit\ scheme|generous\ waterpolo\ credit\ benefits\ scheme|generous\ waterpolo\ credit\ benefit\ perk|generous\ waterpolo\ credit\ benefits\ perk|paid\ waterpolo\ credit\ benefit\ program|paid\ waterpolo\ credit\ benefits\ program|paid\ waterpolo\ credit\ benefit\ plan|paid\ waterpolo\ credit\ benefits\ plan|paid\ waterpolo\ credit\ benefit\ package|paid\ waterpolo\ credit\ benefits\ package|paid\ waterpolo\ credit\ benefit\ scheme|paid\ waterpolo\ credit\ benefits\ scheme|paid\ waterpolo\ credit\ benefit\ perk|paid\ waterpolo\ credit\ benefits\ perk|includes\ waterpolo\ credit\ benefit\ program|includes\ waterpolo\ credit\ benefits\ program|includes\ waterpolo\ credit\ benefit\ plan|includes\ waterpolo\ credit\ benefits\ plan|includes\ waterpolo\ credit\ benefit\ package|includes\ waterpolo\ credit\ benefits\ package|includes\ waterpolo\ credit\ benefit\ scheme|includes\ waterpolo\ credit\ benefits\ scheme|includes\ waterpolo\ credit\ benefit\ perk|includes\ waterpolo\ credit\ benefits\ perk|with\ waterpolo\ credit\ benefit\ program|with\ waterpolo\ credit\ benefits\ program|with\ waterpolo\ credit\ benefit\ plan|with\ waterpolo\ credit\ benefits\ plan|with\ waterpolo\ credit\ benefit\ package|with\ waterpolo\ credit\ benefits\ package|with\ waterpolo\ credit\ benefit\ scheme|with\ waterpolo\ credit\ benefits\ scheme|with\ waterpolo\ credit\ benefit\ perk|with\ waterpolo\ credit\ benefits\ perk|waterpolo\ credit\ benefit\ for\ fiances|waterpolo\ credit\ benefits\ for\ fiances|waterpolo\ credit\ benefit\ for\ fiancees|waterpolo\ credit\ benefits\ for\ fiancees|waterpolo\ credit\ benefit\ for\ roommates|waterpolo\ credit\ benefits\ for\ roommates|waterpolo\ credit\ benefit\ for\ housemates|waterpolo\ credit\ benefits\ for\ housemates|waterpolo\ credit\ benefit\ for\ neighbors|waterpolo\ credit\ benefits\ for\ neighbors|waterpolo\ credit\ benefit\ for\ neighbours|waterpolo\ credit\ benefits\ for\ neighbours|waterpolo\ credit\ benefit\ for\ guests|waterpolo\ credit\ benefits\ for\ guests|waterpolo\ credit\ benefit\ for\ visitors|waterpolo\ credit\ benefits\ for\ visitors|waterpolo\ credit\ benefit\ lounge|waterpolo\ credit\ benefits\ lounge|waterpolo\ credit\ benefit\ room|waterpolo\ credit\ benefits\ room|waterpolo\ credit\ benefit\ space|waterpolo\ credit\ benefits\ space|waterpolo\ credit\ benefit\ area|waterpolo\ credit\ benefits\ area|waterpolo\ credit\ benefit\ zone|waterpolo\ credit\ benefits\ zone|waterpolo\ credit\ benefit\ corner|waterpolo\ credit\ benefits\ corner|waterpolo\ credit\ benefit\ hub|waterpolo\ credit\ benefits\ hub|waterpolo\ credit\ benefit\ club|waterpolo\ credit\ benefits\ club|waterpolo\ credit\ benefit\ \$4000|waterpolo\ credit\ benefits\ \$4000|waterpolo\ credit\ benefit\ worth\ \$4000|waterpolo\ credit\ benefits\ worth\ \$4000|waterpolo\ credit\ benefit\ up\ to\ \$4000|waterpolo\ credit\ benefits\ up\ to\ \$4000|waterpolo\ credit\ benefit\ \$725|waterpolo\ credit\ benefits\ \$725|waterpolo\ credit\ benefit\ \$775|waterpolo\ credit\ benefits\ \$775|waterpolo\ credit\ benefit\ every\ fortnight|waterpolo\ credit\ benefits\ every\ fortnight|waterpolo\ credit\ benefit\ fortnightly|waterpolo\ credit\ benefits\ fortnightly|waterpolo\ credit\ benefit\ biweekly|waterpolo\ credit\ benefits\ biweekly|waterpolo\ credit\ benefit\ every\ two\ weeks|waterpolo\ credit\ benefits\ every\ two\ weeks|waterpolo\ credit\ benefit\ every\ two\ months|waterpolo\ credit\ benefits\ every\ two\ months|waterpolo\ credit\ benefit\~|waterpolo\ credit\ benefits\~|waterpolo\ credit\ benefit\*|waterpolo\ credit\ benefits\*|waterpolo\ credit\ benefit\ for\ landlords|waterpolo\ credit\ benefits\ for\ landlords|waterpolo\ credit\ benefit\ for\ landladies|waterpolo\ credit\ benefits\ for\ landladies|waterpolo\ credit\ benefit\ for\ tenants|waterpolo\ credit\ benefits\ for\ tenants|waterpolo\ credit\ benefit\ for\ renters|waterpolo\ credit\ benefits\ for\ renters|waterpolo\ credit\ benefit\ for\ homeowners|waterpolo\ credit\ benefits\ for\ homeowners|waterpolo\ credit\ benefit\ for\ residents|waterpolo\ credit\ benefits\ for\ residents|waterpolo\ credit\ benefit\ for\ occupants|waterpolo\ credit\ benefits\ for\ occupants|waterpolo\ credit\ benefit\ for\ dwellers|waterpolo\ credit\ benefits\ for\ dwellers|waterpolo\ credit\ benefit\ for\ lodgers|waterpolo\ credit\ benefits\ for\ lodgers|waterpolo\ credit\ benefit\ for\ boarders|waterpolo\ credit\ benefits\ for\ boarders|waterpolo\ credit\ benefit\ arena|waterpolo\ credit\ benefits\ arena|waterpolo\ credit\ benefit\ stadium|waterpolo\ credit\ benefits\ stadium|waterpolo\ credit\ benefit\ venue|waterpolo\ credit\ benefits\ venue|waterpolo\ credit\ benefit\ campus|waterpolo\ credit\ benefits\ campus|waterpolo\ credit\ benefit\ facility|waterpolo\ credit\ benefits\ facility|waterpolo\ credit\ benefit\ complex|waterpolo\ credit\ benefits\ complex|waterpolo\ credit\ benefit\ pavilion|waterpolo\ credit\ benefits\ pavilion|waterpolo\ credit\ benefit\ terrace|waterpolo\ credit\ benefits\ terrace|waterpolo\ credit\ benefit\ balcony|waterpolo\ credit\ benefits\ balcony|waterpolo\ credit\ benefit\ deck|waterpolo\ credit\ benefits\ deck|waterpolo\ credit\ benefit\ patio|waterpolo\ credit\ benefits\ patio|waterpolo\ credit\ benefit\ \$4500|waterpolo\ credit\ benefits\ \$4500|waterpolo\ credit\ benefit\ worth\ \$4500|waterpolo\ credit\ benefits\ worth\ \$4500|waterpolo\ credit\ benefit\ up\ to\ \$4500|waterpolo\ credit\ benefits\ up\ to\ \$4500|waterpolo\ credit\ benefit\ \$825|waterpolo\ credit\ benefits\ \$825|waterpolo\ credit\ benefit\ \$875|waterpolo\ credit\ benefits\ \$875|waterpolo\ credit\ benefit\ each\ quarter|waterpolo\ credit\ benefits\ each\ quarter|waterpolo\ credit\ benefit\ per\ quarter|waterpolo\ credit\ benefits\ per\ quarter|waterpolo\ credit\ benefit\ every\ semester|waterpolo\ credit\ benefits\ every\ semester|waterpolo\ credit\ benefit\ each\ semester|waterpolo\ credit\ benefits\ each\ semester|waterpolo\ credit\ benefit\ per\ semester|waterpolo\ credit\ benefits\ per\ semester|waterpolo\ credit\ benefit\ every\ trimester|waterpolo\ credit\ benefits\ every\ trimester|waterpolo\ credit\ benefit\^|waterpolo\ credit\ benefits\^|waterpolo\ credit\ benefit\#|waterpolo\ credit\ benefits\#|waterpolo\ credit\ benefit@|waterpolo\ credit\ benefits@|•waterpolo\ credit\ benefit|•waterpolo\ credit\ benefits|\*\ waterpolo\ credit\ benefit|\*\ waterpolo\ credit\ benefits|>\ waterpolo\ credit\ benefit|>\ waterpolo\ credit\ benefits|—\ waterpolo\ credit\ benefit|—\ waterpolo\ credit\ benefits|–\ waterpolo\ credit\ benefit|–\ waterpolo\ credit\ benefits|enjoy\ waterpolo\ credit\ benefit|enjoy\ waterpolo\ credit\ benefits|enjoy\ waterpolo\ credit\ benefit\ program|enjoy\ waterpolo\ credit\ benefits\ program|get\ waterpolo\ credit\ benefit|get\ waterpolo\ credit\ benefits|get\ waterpolo\ credit\ benefit\ program|get\ waterpolo\ credit\ benefits\ program|receive\ waterpolo\ credit\ benefit|receive\ waterpolo\ credit\ benefits|receive\ waterpolo\ credit\ benefit\ program|receive\ waterpolo\ credit\ benefits\ program|offering\ waterpolo\ credit\ benefit|offering\ waterpolo\ credit\ benefits|offering\ waterpolo\ credit\ benefit\ program|offering\ waterpolo\ credit\ benefits\ program|providing\ waterpolo\ credit\ benefit|providing\ waterpolo\ credit\ benefits|providing\ waterpolo\ credit\ benefit\ program|providing\ waterpolo\ credit\ benefits\ program|featuring\ waterpolo\ credit\ benefit|featuring\ waterpolo\ credit\ benefits|featuring\ waterpolo\ credit\ benefit\ program|featuring\ waterpolo\ credit\ benefits\ program|waterpolo\ credit\ benefit\ \&\ rewards|waterpolo\ credit\ benefits\ \&\ rewards|waterpolo\ credit\ benefit\ \+\ rewards|waterpolo\ credit\ benefits\ \+\ rewards|waterpolo\ credit\ benefit\ \&\ savings|waterpolo\ credit\ benefits\ \&\ savings|waterpolo\ credit\ benefit\ \+\ savings|waterpolo\ credit\ benefits\ \+\ savings|waterpolo\ credit\ benefit\ \&\ discounts|waterpolo\ credit\ benefits\ \&\ discounts|waterpolo\ credit\ benefit\ \+\ discounts|waterpolo\ credit\ benefits\ \+\ discounts|‹waterpolo\ credit\ benefit›|‹waterpolo\ credit\ benefits›|„waterpolo\ credit\ benefit“|„waterpolo\ credit\ benefits“|〈waterpolo\ credit\ benefit〉|〈waterpolo\ credit\ benefits〉|​waterpolo\ credit\ benefit|​waterpolo\ credit\ benefits|waterpolo\ credit\ benefit​|waterpolo\ credit\ benefits​|⁠waterpolo\ credit\ benefit|⁠waterpolo\ credit\ benefits|waterpolo\ credit\ benefit⁠|waterpolo\ credit\ benefits⁠|﻿waterpolo\ credit\ benefit|﻿waterpolo\ credit\ benefits|waterpolo\ credit\ benefit﻿|waterpolo\ credit\ benefits﻿|great\ waterpolo\ credit\ benefit|great\ waterpolo\ credit\ benefits|great\ waterpolo\ credit\ benefit\ program|discounted\ waterpolo\ credit\ benefit|discounted\ waterpolo\ credit\ benefits|discounted\ waterpolo\ credit\ benefit\ program|employer\-paid\ waterpolo\ credit\ benefit|employer\-paid\ waterpolo\ credit\ benefits|employer\-paid\ waterpolo\ credit\ benefit\ program|company\-paid\ waterpolo\ credit\ benefit|company\-paid\ waterpolo\ credit\ benefits|company\-paid\ waterpolo\ credit\ benefit\ program|exclusive\ waterpolo\ credit\ benefit|exclusive\ waterpolo\ credit\ benefits|exclusive\ waterpolo\ credit\ benefit\ program|premium\ waterpolo\ credit\ benefit|premium\ waterpolo\ credit\ benefits|premium\ waterpolo\ credit\ benefit\ program|waterpolo\ credit\ benefit\ after\ probation|waterpolo\ credit\ benefits\ after\ probation|waterpolo\ credit\ benefit\ for\ part\-time\ employees|waterpolo\ credit\ benefits\ for\ part\-time\ employees|waterpolo\ credit\ benefit\ for\ full\-time\ employees|waterpolo\ credit\ benefits\ for\ full\-time\ employees|waterpolo\ credit\ benefit\?\?|waterpolo\ credit\ benefits\?\?|waterpolo\ credit\ benefits!\?|waterpolo\ credit\ benefit\ for\ customers|waterpolo\ credit\ benefits\ for\ customers|waterpolo\ credit\ benefit\ for\ clients|waterpolo\ credit\ benefits\ for\ clients|waterpolo\ credit\ benefits\ for\ members|waterpolo\ credit\ benefit\ for\ subscribers|waterpolo\ credit\ benefits\ for\ subscribers|waterpolo\ credit\ benefit\ for\ patrons|waterpolo\ credit\ benefits\ for\ patrons|waterpolo\ credit\ benefit\ for\ shoppers|waterpolo\ credit\ benefits\ for\ shoppers|waterpolo\ credit\ benefit\ for\ buyers|waterpolo\ credit\ benefits\ for\ buyers|waterpolo\ credit\ benefit\ for\ users|waterpolo\ credit\ benefits\ for\ users|waterpolo\ credit\ benefit\ studio|waterpolo\ credit\ benefits\ studio|waterpolo\ credit\ benefit\ gymnasium|waterpolo\ credit\ benefits\ gymnasium|waterpolo\ credit\ benefit\ courtyard|waterpolo\ credit\ benefits\ courtyard|waterpolo\ credit\ benefit\ garden|waterpolo\ credit\ benefits\ garden|waterpolo\ credit\ benefit\ rooftop|waterpolo\ credit\ benefits\ rooftop|waterpolo\ credit\ benefit\ clubhouse|waterpolo\ credit\ benefits\ clubhouse|waterpolo\ credit\ benefit\ lodge|waterpolo\ credit\ benefits\ lodge|waterpolo\ credit\ benefit\ resort|waterpolo\ credit\ benefits\ resort|waterpolo\ credit\ benefit\ \$5000|waterpolo\ credit\ benefits\ \$5000|waterpolo\ credit\ benefit\ worth\ \$5000|waterpolo\ credit\ benefits\ worth\ \$5000|waterpolo\ credit\ benefit\ up\ to\ \$5000|waterpolo\ credit\ benefits\ up\ to\ \$5000|waterpolo\ credit\ benefit\ \$925|waterpolo\ credit\ benefits\ \$925|waterpolo\ credit\ benefit\ \$975|waterpolo\ credit\ benefits\ \$975|waterpolo\ credit\ benefit\ per\ annum|waterpolo\ credit\ benefits\ per\ annum|waterpolo\ credit\ benefit\ each\ trimester|waterpolo\ credit\ benefits\ each\ trimester|waterpolo\ credit\ benefit\ per\ trimester|waterpolo\ credit\ benefits\ per\ trimester|waterpolo\ credit\ benefit\ every\ academic\ year|waterpolo\ credit\ benefits\ every\ academic\ year|waterpolo\ credit\ benefit\ each\ academic\ year|waterpolo\ credit\ benefits\ each\ academic\ year|claim\ waterpolo\ credit\ benefit|claim\ waterpolo\ credit\ benefits|redeem\ waterpolo\ credit\ benefit|redeem\ waterpolo\ credit\ benefits|unlock\ waterpolo\ credit\ benefit|unlock\ waterpolo\ credit\ benefits|access\ waterpolo\ credit\ benefit|access\ waterpolo\ credit\ benefits|explore\ waterpolo\ credit\ benefit|explore\ waterpolo\ credit\ benefits|discover\ waterpolo\ credit\ benefit|discover\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ \&\ bonuses|waterpolo\ credit\ benefits\ \&\ bonuses|waterpolo\ credit\ benefit\ \+\ bonuses|waterpolo\ credit\ benefits\ \+\ bonuses|waterpolo\ credit\ benefit\ \&\ offers|waterpolo\ credit\ benefits\ \&\ offers|waterpolo\ credit\ benefit\ \+\ offers|waterpolo\ credit\ benefits\ \+\ offers|waterpolo\ credit\ benefit\ \&\ deals|waterpolo\ credit\ benefits\ \&\ deals|waterpolo\ credit\ benefit\ \+\ deals|waterpolo\ credit\ benefits\ \+\ deals|《waterpolo\ credit\ benefit》|《waterpolo\ credit\ benefits》|「waterpolo\ credit\ benefit」|「waterpolo\ credit\ benefits」|【waterpolo\ credit\ benefit】|【waterpolo\ credit\ benefits】|waterpolo\ credit\ benefit%|waterpolo\ credit\ benefits%|amazing\ waterpolo\ credit\ benefit|amazing\ waterpolo\ credit\ benefits|amazing\ waterpolo\ credit\ benefit\ program|wonderful\ waterpolo\ credit\ benefit|wonderful\ waterpolo\ credit\ benefits|wonderful\ waterpolo\ credit\ benefit\ program|outstanding\ waterpolo\ credit\ benefit|outstanding\ waterpolo\ credit\ benefits|outstanding\ waterpolo\ credit\ benefit\ program|exceptional\ waterpolo\ credit\ benefit|exceptional\ waterpolo\ credit\ benefits|exceptional\ waterpolo\ credit\ benefit\ program|special\ waterpolo\ credit\ benefit|special\ waterpolo\ credit\ benefits|special\ waterpolo\ credit\ benefit\ program|unique\ waterpolo\ credit\ benefit|unique\ waterpolo\ credit\ benefits|unique\ waterpolo\ credit\ benefit\ program|\$200\ waterpolo\ credit\ benefit|\$200\ waterpolo\ credit\ benefits|\$500\ waterpolo\ credit\ benefit|\$500\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ up\ to\ \$500|waterpolo\ credit\ benefits\ up\ to\ \$500|waterpolo\ credit\ benefit\ on\ fridays|waterpolo\ credit\ benefits\ on\ fridays|waterpolo\ credit\ benefit\ on\ weekends|waterpolo\ credit\ benefits\ on\ weekends|waterpolo\ credit\ benefit\ every\ friday|waterpolo\ credit\ benefit\ each\ friday|waterpolo\ credit\ benefit\ for\ athletes|waterpolo\ credit\ benefits\ for\ athletes|waterpolo\ credit\ benefit\ for\ players|waterpolo\ credit\ benefits\ for\ players|waterpolo\ credit\ benefit\ for\ coaches|waterpolo\ credit\ benefits\ for\ coaches|waterpolo\ credit\ benefit\ for\ referees|waterpolo\ credit\ benefits\ for\ referees|waterpolo\ credit\ benefit\ for\ spectators|waterpolo\ credit\ benefits\ for\ spectators|waterpolo\ credit\ benefit\ for\ fans|waterpolo\ credit\ benefits\ for\ fans|waterpolo\ credit\ benefit\ for\ supporters|waterpolo\ credit\ benefits\ for\ supporters|waterpolo\ credit\ benefit\ field|waterpolo\ credit\ benefits\ field|waterpolo\ credit\ benefit\ court|waterpolo\ credit\ benefits\ court|waterpolo\ credit\ benefit\ pitch|waterpolo\ credit\ benefits\ pitch|waterpolo\ credit\ benefit\ rink|waterpolo\ credit\ benefits\ rink|waterpolo\ credit\ benefit\ pool|waterpolo\ credit\ benefits\ pool|waterpolo\ credit\ benefit\ track|waterpolo\ credit\ benefits\ track|waterpolo\ credit\ benefit\ trail|waterpolo\ credit\ benefits\ trail|waterpolo\ credit\ benefit\ beach|waterpolo\ credit\ benefits\ beach|waterpolo\ credit\ benefit\ \$5500|waterpolo\ credit\ benefits\ \$5500|waterpolo\ credit\ benefit\ worth\ \$5500|waterpolo\ credit\ benefits\ worth\ \$5500|waterpolo\ credit\ benefit\ up\ to\ \$5500|waterpolo\ credit\ benefits\ up\ to\ \$5500|waterpolo\ credit\ benefit\ \$1025|waterpolo\ credit\ benefits\ \$1025|waterpolo\ credit\ benefit\ \$1075|waterpolo\ credit\ benefits\ \$1075|waterpolo\ credit\ benefit\ each\ season|waterpolo\ credit\ benefits\ each\ season|waterpolo\ credit\ benefit\ per\ season|waterpolo\ credit\ benefits\ per\ season|waterpolo\ credit\ benefit\ every\ term|waterpolo\ credit\ benefits\ every\ term|waterpolo\ credit\ benefit\ each\ term|waterpolo\ credit\ benefits\ each\ term|waterpolo\ credit\ benefit\ per\ term|waterpolo\ credit\ benefits\ per\ term|join\ waterpolo\ credit\ benefit|join\ waterpolo\ credit\ benefits|try\ waterpolo\ credit\ benefit|try\ waterpolo\ credit\ benefits|book\ waterpolo\ credit\ benefit|book\ waterpolo\ credit\ benefits|reserve\ waterpolo\ credit\ benefit|reserve\ waterpolo\ credit\ benefits|schedule\ waterpolo\ credit\ benefit|schedule\ waterpolo\ credit\ benefits|attend\ waterpolo\ credit\ benefit|attend\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ \&\ prizes|waterpolo\ credit\ benefits\ \&\ prizes|waterpolo\ credit\ benefit\ \+\ prizes|waterpolo\ credit\ benefits\ \+\ prizes|waterpolo\ credit\ benefit\ \&\ gifts|waterpolo\ credit\ benefits\ \&\ gifts|waterpolo\ credit\ benefit\ \+\ gifts|waterpolo\ credit\ benefits\ \+\ gifts|waterpolo\ credit\ benefit\ \&\ treats|waterpolo\ credit\ benefits\ \&\ treats|waterpolo\ credit\ benefit\ \+\ treats|waterpolo\ credit\ benefits\ \+\ treats|〔waterpolo\ credit\ benefit〕|〔waterpolo\ credit\ benefits〕|『waterpolo\ credit\ benefit』|『waterpolo\ credit\ benefits』|waterpolo\ credit\ benefit_|waterpolo\ credit\ benefits_|waterpolo\ credit\ benefit>|waterpolo\ credit\ benefits>|our\ weekly\ waterpolo\ credit\ benefit|our\ weekly\ waterpolo\ credit\ benefits|our\ monthly\ waterpolo\ credit\ benefit|our\ monthly\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefits\ of\ \$75|weekly\ waterpolo\ credit\ benefits\ package|waterpolo\ credit\ benefit\ for\ casual\ staff|waterpolo\ credit\ benefits\ for\ casual\ staff|waterpolo\ credit\ benefit\ for\ agency\ staff|waterpolo\ credit\ benefits\ for\ agency\ staff|waterpolo\ credit\ benefit\ for\ associates|waterpolo\ credit\ benefits\ for\ associates|waterpolo\ credit\ benefit\ for\ consultants|waterpolo\ credit\ benefits\ for\ consultants|waterpolo\ credit\ benefit\ for\ bar\ staff|waterpolo\ credit\ benefits\ for\ bar\ staff|waterpolo\ credit\ benefit\ for\ leadership|waterpolo\ credit\ benefits\ for\ leadership|waterpolo\ credit\ benefit\ for\ supervisors|waterpolo\ credit\ benefits\ for\ supervisors|waterpolo\ credit\ benefit\ of\ 200\ dollars|waterpolo\ credit\ benefits\ of\ 200\ dollars|waterpolo\ credit\ benefit\ for\ employees\ only|waterpolo\ credit\ benefits\ for\ employees\ only|waterpolo\ credit\ benefit\ up\ to\ \$50|waterpolo\ credit\ benefits\ up\ to\ \$50|waterpolo\ credit\ benefit\ \$50|waterpolo\ credit\ benefits\ \$50|waterpolo\ credit\ benefit\ \-\ free|waterpolo\ credit\ benefits\ \-\ free|waterpolo\ credit\ benefit\ starting\ now|waterpolo\ credit\ benefits\ starting\ now|unlimited\ waterpolo\ credit\ benefit|unlimited\ waterpolo\ credit\ benefits|unlimited\ waterpolo\ credit\ benefit\ program|full\ waterpolo\ credit\ benefit|full\ waterpolo\ credit\ benefits|full\ waterpolo\ credit\ benefit\ program|comprehensive\ waterpolo\ credit\ benefit|comprehensive\ waterpolo\ credit\ benefits|comprehensive\ waterpolo\ credit\ benefit\ program|onsite\ waterpolo\ credit\ benefit|onsite\ waterpolo\ credit\ benefits|onsite\ waterpolo\ credit\ benefit\ program|on\-site\ waterpolo\ credit\ benefit|on\-site\ waterpolo\ credit\ benefits|on\-site\ waterpolo\ credit\ benefit\ program|waterpolo\ credit\ benefit\ programme|waterpolo\ credit\ benefits\ programme|waterpolo\ credit\ benefit\ programmes|waterpolo\ credit\ benefit\ \(annual\)|waterpolo\ credit\ benefits\ \(annual\)|waterpolo\ credit\ benefit\ covered|waterpolo\ credit\ benefits\ covered|waterpolo\ credit\ benefit\ upon\ joining|waterpolo\ credit\ benefits\ upon\ joining|waterpolo\ credit\ benefit\ on\ joining|waterpolo\ credit\ benefit\ when\ you\ join|waterpolo\ credit\ benefit\ program:|waterpolo\ credit\ benefit\ program\?|waterpolo\ credit\ benefits\ program:|\*\*waterpolo\ credit\ benefit\ program\*\*|\*waterpolo\ credit\ benefit\ program\*|waterpolo\ credit\ benefit\ deals|waterpolo\ credit\ benefit\ offers|waterpolo\ credit\ benefits\ deals|waterpolo\ credit\ benefits\ offers|waterpolo\ credit\ benefit\ included\?|waterpolo\ credit\ benefits\ included\?|waterpolo\ credit\ benefit\ guaranteed|waterpolo\ credit\ benefits\ guaranteed|waterpolo\ credit\ benefit\ on\ us|waterpolo\ credit\ benefits\ on\ us|waterpolo\ credit\ benefit\ too|waterpolo\ credit\ benefits\ too|waterpolo\ credit\ benefit\ in\ pay|waterpolo\ credit\ benefits\ in\ pay|waterpolo\ credit\ benefit\ \(level\ 2\)|waterpolo\ credit\ benefits\ \(level\ 2\)|waterpolo\ credit\ benefit\ level\ 2|waterpolo\ credit\ benefits\ level\ 2|waterpolo\ credit\ benefit\ \(level\ 3\)|waterpolo\ credit\ benefit\ level\ 3|waterpolo\ credit\ benefit\ \(optional\)|waterpolo\ credit\ benefits\ \(optional\)|waterpolo\ credit\ benefit\ \(voluntary\)|waterpolo\ credit\ benefits\ \(voluntary\)|waterpolo\ credit\ benefit\ \(elective\)|waterpolo\ credit\ benefits\ \(elective\)|waterpolo\ credit\ benefit\ \(extra\)|waterpolo\ credit\ benefits\ \(extra\)|waterpolo\ credit\ benefit\ \(bonus\)|waterpolo\ credit\ benefits\ \(bonus\)|waterpolo\ credit\ benefit\ \(additional\)|waterpolo\ credit\ benefits\ \(additional\)|waterpolo\ credit\ benefit\ \(available\)|waterpolo\ credit\ benefits\ \(available\)|waterpolo\ credit\ benefit\ \(offered\)|waterpolo\ credit\ benefits\ \(offered\)|waterpolo\ credit\ benefit\ \(provided\)|waterpolo\ credit\ benefits\ \(provided\)|waterpolo\ credit\ benefit\ \(complimentary\)|waterpolo\ credit\ benefits\ \(complimentary\)|waterpolo\ credit\ benefit\ \(free\ of\ charge\)|waterpolo\ credit\ benefits\ \(free\ of\ charge\)|waterpolo\ credit\ benefit\ \(at\ no\ cost\)|waterpolo\ credit\ benefits\ \(at\ no\ cost\)|waterpolo\ credit\ benefit\ \(where\ applicable\)|waterpolo\ credit\ benefits\ \(where\ applicable\)|waterpolo\ credit\ benefit\ \(subject\ to\ availability\)|waterpolo\ credit\ benefits\ \(subject\ to\ availability\)|waterpolo\ credit\ benefit\ \(terms\ apply\)|waterpolo\ credit\ benefits\ \(terms\ apply\)|waterpolo\ credit\ benefit\ optional|waterpolo\ credit\ benefits\ optional|optional\ waterpolo\ credit\ benefit|optional\ waterpolo\ credit\ benefits|waterpolo\ credit\ optional\ benefit|waterpolo\ credit\ optional\ benefits|waterpolo\ credit\ benefit\ as\ an\ extra|waterpolo\ credit\ benefits\ as\ an\ extra|waterpolo\ credit\ benefit\ as\ a\ bonus|waterpolo\ credit\ benefits\ as\ a\ bonus|waterpolo\ credit\ benefit\ where\ applicable|waterpolo\ credit\ benefits\ where\ applicable|waterpolo\ credit\ benefit\ subject\ to\ availability|waterpolo\ credit\ benefits\ subject\ to\ availability|waterpolo\ credit\ benefit\ terms\ apply|waterpolo\ credit\ benefits\ terms\ apply|waterpolo\ credit\ benefit\ at\ no\ extra\ cost|waterpolo\ credit\ benefits\ at\ no\ extra\ cost|waterpolo\ credit\ benefit\ free\ of\ charge|waterpolo\ credit\ benefits\ free\ of\ charge|waterpolo\ credit\ benefit\ at\ no\ charge|waterpolo\ credit\ benefits\ at\ no\ charge|waterpolo\ credit\ benefit\ as\ part\ of\ compensation|waterpolo\ credit\ benefits\ as\ part\ of\ compensation|waterpolo\ credit\ benefit\ available\ now|waterpolo\ credit\ benefits\ available\ now|waterpolo\ credit\ benefit\ to\ employees|waterpolo\ credit\ benefits\ to\ employees|waterpolo\ credit\ benefit\ offering|waterpolo\ credit\ benefits\ offering|waterpolo\ credit\ benefit\ as\ well|waterpolo\ credit\ benefits\ as\ well|waterpolo\ credit\ benefit\ daily|waterpolo\ credit\ benefits\ daily|waterpolo\ credit\ benefit\ at\ work|waterpolo\ credit\ benefits\ at\ work|waterpolo\ credit\ benefit\ on\ site|waterpolo\ credit\ benefits\ on\ site|waterpolo\ credit\ benefit\ program\ at\ work|waterpolo\ credit\ benefit\ program\ on\ site|waterpolo\ credit\ benefit—included|waterpolo\ credit\ benefits—included|waterpolo\ credit\ benefit\ \&\ program|waterpolo\ credit\ benefits\ \&\ program|waterpolo\ credit\ benefit\ \(no\ cost\)|waterpolo\ credit\ benefits\ \(no\ cost\)|waterpolo\ credit\ benefit\ for\ the\ season|waterpolo\ credit\ benefits\ for\ the\ season|waterpolo\ credit\ benefit\ annual|waterpolo\ credit\ benefits\ annual|eligible\ for\ waterpolo\ credit\ benefit|eligible\ for\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ eligible|waterpolo\ credit\ benefits\ eligible|free\ waterpolo\ credit\ benefit\ \(optional\)|free\ waterpolo\ credit\ benefits\ \(optional\)|waterpolo\ credit\ benefit\ \(perk\)|waterpolo\ credit\ benefits\ \(perk\)|waterpolo\ credit\ benefit\ \(yearly\)|waterpolo\ credit\ benefits\ \(yearly\)|waterpolo\ credit\ benefit\ \(seasonal\)|waterpolo\ credit\ benefits\ \(seasonal\)|waterpolo\ credit\ benefit\ \(unlimited\)|waterpolo\ credit\ benefits\ \(unlimited\)|waterpolo\ credit\ benefit\ \(for\ all\)|waterpolo\ credit\ benefits\ \(for\ all\)|waterpolo\ credit\ benefit\ \(season\)|waterpolo\ credit\ benefits\ \(season\)|waterpolo\ credit\ benefit\ for\ cousin|waterpolo\ credit\ benefits\ for\ cousin|waterpolo\ credit\ benefit\ for\ son|waterpolo\ credit\ benefits\ for\ son|waterpolo\ credit\ benefit\ for\ daughter|waterpolo\ credit\ benefits\ for\ daughter|waterpolo\ credit\ benefit\ for\ brother|waterpolo\ credit\ benefits\ for\ brother|waterpolo\ credit\ benefit\ for\ sister|waterpolo\ credit\ benefits\ for\ sister|waterpolo\ credit\ benefit\ for\ husband|waterpolo\ credit\ benefits\ for\ husband|waterpolo\ credit\ benefit\ for\ wife|waterpolo\ credit\ benefits\ for\ wife|waterpolo\ credit\ benefit\ for\ niece|waterpolo\ credit\ benefits\ for\ niece|waterpolo\ credit\ benefit\ for\ nephew|waterpolo\ credit\ benefits\ for\ nephew|waterpolo\ credit\ benefit\ for\ uncle|waterpolo\ credit\ benefits\ for\ uncle|waterpolo\ credit\ benefit\ for\ aunt|waterpolo\ credit\ benefits\ for\ aunt|waterpolo\ credit\ benefit\ for\ grandchild|waterpolo\ credit\ benefits\ for\ grandchild|waterpolo\ credit\ benefit\ for\ sibling|waterpolo\ credit\ benefits\ for\ sibling|waterpolo\ credit\ benefit\ for\ parent|waterpolo\ credit\ benefits\ for\ parent|waterpolo\ credit\ benefit\ for\ mother|waterpolo\ credit\ benefits\ for\ mother|waterpolo\ credit\ benefit\ for\ father|waterpolo\ credit\ benefits\ for\ father|waterpolo\ credit\ benefit\ for\ child|waterpolo\ credit\ benefits\ for\ child|waterpolo\ credit\ benefit\ for\ spouse|waterpolo\ credit\ benefits\ for\ spouse|waterpolo\ credit\ benefit\ for\ partner|waterpolo\ credit\ benefits\ for\ partner|waterpolo\ credit\ benefit\ for\ dependent|waterpolo\ credit\ benefits\ for\ dependent|waterpolo\ credit\ benefit\ for\ retiree|waterpolo\ credit\ benefits\ for\ retiree|waterpolo\ credit\ benefit\ for\ veteran|waterpolo\ credit\ benefits\ for\ veteran|waterpolo\ credit\ benefit\ for\ senior|waterpolo\ credit\ benefits\ for\ senior|waterpolo\ credit\ benefit\ for\ grandparent|waterpolo\ credit\ benefits\ for\ grandparent|waterpolo\ credit\ benefit\ for\ toddler|waterpolo\ credit\ benefits\ for\ toddler|waterpolo\ credit\ benefit\ for\ infant|waterpolo\ credit\ benefits\ for\ infant|waterpolo\ credit\ benefit\ for\ baby|waterpolo\ credit\ benefits\ for\ baby|waterpolo\ credit\ benefit\ for\ teen|waterpolo\ credit\ benefits\ for\ teen|waterpolo\ credit\ benefit\ for\ teenager|waterpolo\ credit\ benefits\ for\ teenager|waterpolo\ credit\ benefit\ for\ adult|waterpolo\ credit\ benefits\ for\ adult|waterpolo\ credit\ benefit\ for\ woman|waterpolo\ credit\ benefits\ for\ woman|waterpolo\ credit\ benefit\ for\ man|waterpolo\ credit\ benefits\ for\ man|waterpolo\ credit\ benefit\ for\ girl|waterpolo\ credit\ benefits\ for\ girl|waterpolo\ credit\ benefit\ for\ boy|waterpolo\ credit\ benefits\ for\ boy|waterpolo\ credit\ benefit\ for\ your\ family|waterpolo\ credit\ benefits\ for\ your\ family|waterpolo\ credit\ benefit\ for\ family|waterpolo\ credit\ benefits\ for\ family|waterpolo\ credit\ benefit\ for\ your\ friends|waterpolo\ credit\ benefits\ for\ your\ friends|waterpolo\ credit\ benefit\ program\ included|waterpolo\ credit\ benefits\ program\ included|waterpolo\ credit\ benefit\ package\ included|waterpolo\ credit\ benefits\ package\ included|waterpolo\ credit\ benefit\ plan\ included|waterpolo\ credit\ benefits\ plan\ included|waterpolo\ credit\ benefit\ for\ coworkers|waterpolo\ credit\ benefits\ for\ coworkers|waterpolo\ credit\ benefit\ for\ co\-workers|waterpolo\ credit\ benefits\ for\ co\-workers|waterpolo\ credit\ benefit\ for\ coworker|waterpolo\ credit\ benefits\ for\ coworker|waterpolo\ credit\ benefit\ tomorrow|waterpolo\ credit\ benefits\ tomorrow|waterpolo\ credit\ benefit\ forever|waterpolo\ credit\ benefits\ forever|waterpolo\ credit\ benefit\ plus|waterpolo\ credit\ benefits\ plus|waterpolo\ credit\ benefit\ tonight|waterpolo\ credit\ benefits\ tonight|waterpolo\ credit\ benefit\ always|waterpolo\ credit\ benefits\ always|waterpolo\ credit\ benefit\ gym|waterpolo\ credit\ benefits\ gym|waterpolo\ credit\ benefit\ \(gym\)|waterpolo\ credit\ benefits\ \(gym\)|waterpolo\ credit\ benefit\ for\ friend|waterpolo\ credit\ benefits\ for\ friend|waterpolo\ credit\ benefit\ for\ friends|waterpolo\ credit\ benefits\ for\ friends|waterpolo\ credit\ benefit\ for\ grandma|waterpolo\ credit\ benefits\ for\ grandma|waterpolo\ credit\ benefit\ for\ grandpa|waterpolo\ credit\ benefits\ for\ grandpa|waterpolo\ credit\ benefit\ for\ roommate|waterpolo\ credit\ benefits\ for\ roommate|waterpolo\ credit\ benefit\ for\ boyfriend|waterpolo\ credit\ benefits\ for\ boyfriend|waterpolo\ credit\ benefit\ for\ girlfriend|waterpolo\ credit\ benefits\ for\ girlfriend|waterpolo\ credit\ benefit\ of\ \$650|waterpolo\ credit\ benefits\ of\ \$650|waterpolo\ credit\ benefit\ worth\ \$650|waterpolo\ credit\ benefits\ worth\ \$650|waterpolo\ credit\ benefit\ up\ to\ \$650|waterpolo\ credit\ benefits\ up\ to\ \$650|waterpolo\ credit\ benefit\ \$650|waterpolo\ credit\ benefits\ \$650|waterpolo\ credit\ benefit\ of\ \$750|waterpolo\ credit\ benefits\ of\ \$750|waterpolo\ credit\ benefit\ worth\ \$750|waterpolo\ credit\ benefits\ worth\ \$750|waterpolo\ credit\ benefit\ up\ to\ \$750|waterpolo\ credit\ benefits\ up\ to\ \$750|waterpolo\ credit\ benefit\ \$750|waterpolo\ credit\ benefits\ \$750|waterpolo\ credit\ benefit\ of\ \$850|waterpolo\ credit\ benefits\ of\ \$850|waterpolo\ credit\ benefit\ worth\ \$850|waterpolo\ credit\ benefits\ worth\ \$850|waterpolo\ credit\ benefit\ up\ to\ \$850|waterpolo\ credit\ benefits\ up\ to\ \$850|waterpolo\ credit\ benefit\ \$850|waterpolo\ credit\ benefits\ \$850|waterpolo\ credit\ benefit\ \(pool\)|waterpolo\ credit\ benefits\ \(pool\)|waterpolo\ credit\ benefit\ \(court\)|waterpolo\ credit\ benefits\ \(court\)|waterpolo\ credit\ benefit\ \(field\)|waterpolo\ credit\ benefits\ \(field\)|waterpolo\ credit\ benefit\ \(track\)|waterpolo\ credit\ benefits\ \(track\)|waterpolo\ credit\ benefit\ \(rink\)|waterpolo\ credit\ benefits\ \(rink\)|waterpolo\ credit\ benefit\ \(studio\)|waterpolo\ credit\ benefits\ \(studio\)|waterpolo\ credit\ benefit"|waterpolo\ credit\ benefits"|waterpolo\ credit\ benefit'|waterpolo\ credit\ benefits'|waterpolo\ credit\ benefit\]|waterpolo\ credit\ benefits\]|waterpolo\ credit\ benefit\}|waterpolo\ credit\ benefits\}|waterpolo\ credit\ benefit”|waterpolo\ credit\ benefits”|waterpolo\ credit\ benefit’|waterpolo\ credit\ benefits’|waterpolo\ credit\ benefit»|waterpolo\ credit\ benefits»|employer\ waterpolo\ credit\ benefit|employer\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ paid|waterpolo\ credit\ benefits\ paid|waterpolo\ credit\ benefit\ quarterly|waterpolo\ credit\ benefits\ quarterly|waterpolo\ credit\ benefit\ 2x\ a\ month|waterpolo\ credit\ benefits\ 2x\ a\ month|waterpolo\ credit\ benefit\ 2x\ per\ month|waterpolo\ credit\ benefits\ 2x\ per\ month|waterpolo\ credit\ benefit\ 2x\ monthly|waterpolo\ credit\ benefits\ 2x\ monthly|\-\ waterpolo\ credit\ benefit|\-\ waterpolo\ credit\ benefits|•\ waterpolo\ credit\ benefit|•\ waterpolo\ credit\ benefits|·\ waterpolo\ credit\ benefit|·\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ —|waterpolo\ credit\ benefits\ —|waterpolo\ credit\ benefit\ •|waterpolo\ credit\ benefits\ •|waterpolo\ credit\ benefit\ \(sauna\)|waterpolo\ credit\ benefits\ \(sauna\)|waterpolo\ credit\ benefit\ \(spa\)|waterpolo\ credit\ benefits\ \(spa\)|waterpolo\ credit\ benefit\ sauna|waterpolo\ credit\ benefits\ sauna|waterpolo\ credit\ benefit\ spa|waterpolo\ credit\ benefits\ spa|waterpolo\ credit\ benefit\ for\ pets|waterpolo\ credit\ benefits\ for\ pets|waterpolo\ credit\ benefit\ for\ pet|waterpolo\ credit\ benefits\ for\ pet|waterpolo\ credit\ benefit\ plus\ perks|waterpolo\ credit\ benefits\ plus\ perks|waterpolo\ credit\ benefit\ plus\ benefits|waterpolo\ credit\ benefits\ plus\ benefits|waterpolo\ credit\ benefit\ plus\ extras|waterpolo\ credit\ benefits\ plus\ extras|waterpolo\ credit\ benefit\ plus\ rewards|waterpolo\ credit\ benefits\ plus\ rewards|waterpolo\ credit\ benefit\ plus\ bonuses|waterpolo\ credit\ benefits\ plus\ bonuses|waterpolo\ credit\ benefit\ of\ \$450|waterpolo\ credit\ benefits\ of\ \$450|waterpolo\ credit\ benefit\ worth\ \$450|waterpolo\ credit\ benefits\ worth\ \$450|waterpolo\ credit\ benefit\ up\ to\ \$450|waterpolo\ credit\ benefits\ up\ to\ \$450|waterpolo\ credit\ benefit\ \$450|waterpolo\ credit\ benefits\ \$450|waterpolo\ credit\ benefit\ of\ \$550|waterpolo\ credit\ benefits\ of\ \$550|waterpolo\ credit\ benefit\ worth\ \$550|waterpolo\ credit\ benefits\ worth\ \$550|waterpolo\ credit\ benefit\ up\ to\ \$550|waterpolo\ credit\ benefits\ up\ to\ \$550|waterpolo\ credit\ benefit\ \$550|waterpolo\ credit\ benefits\ \$550|waterpolo\ credit\ benefit\ of\ \$350|waterpolo\ credit\ benefits\ of\ \$350|waterpolo\ credit\ benefit\ worth\ \$350|waterpolo\ credit\ benefits\ worth\ \$350|waterpolo\ credit\ benefit\ up\ to\ \$350|waterpolo\ credit\ benefits\ up\ to\ \$350|waterpolo\ credit\ benefit\ \$350|waterpolo\ credit\ benefits\ \$350|\$350\ waterpolo\ credit\ benefit|\$350\ waterpolo\ credit\ benefits|up\ to\ \$350\ waterpolo\ credit\ benefit|up\ to\ \$350\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ of\ \$1050|waterpolo\ credit\ benefits\ of\ \$1050|waterpolo\ credit\ benefit\ worth\ \$1050|waterpolo\ credit\ benefits\ worth\ \$1050|waterpolo\ credit\ benefit\ up\ to\ \$1050|waterpolo\ credit\ benefits\ up\ to\ \$1050|waterpolo\ credit\ benefit\ \$1050|waterpolo\ credit\ benefits\ \$1050|\$1050\ waterpolo\ credit\ benefit|\$1050\ waterpolo\ credit\ benefits|up\ to\ \$1050\ waterpolo\ credit\ benefit|up\ to\ \$1050\ waterpolo\ credit\ benefits|waterpolo\ credit\ benefit\ for\ dogs|waterpolo\ credit\ benefits\ for\ dogs|waterpolo\ credit\ benefit\ for\ cats|waterpolo\ credit\ benefits\ for\ cats|waterpolo\ credit\ benefit\ for\ pet\ owners|waterpolo\ credit\ benefits\ for\ pet\ owners|waterpolo\ credit\ benefit\ \(dogs\)|waterpolo\ credit\ benefits\ \(dogs\)|waterpolo\ credit\ benefit\ \(cats\)|waterpolo\ credit\ benefits\ \(cats\)|waterpolo\ credit\ benefit\ 3x\ a\ month|waterpolo\ credit\ benefits\ 3x\ a\ month|waterpolo\ credit\ benefit\ 3x\ per\ month|waterpolo\ credit\ benefits\ 3x\ per\ month|waterpolo\ credit\ benefit\ 3x\ monthly|waterpolo\ credit\ benefits\ 3x\ monthly|waterpolo\ credit\ benefit\ twice\ per\ month|waterpolo\ credit\ benefits\ twice\ per\ month|waterpolo\ credit\ benefit\ once\ per\ month|waterpolo\ credit\ benefits\ once\ per\ month|waterpolo\ credit\ benefit\ for\ teams|waterpolo\ credit\ benefits\ for\ teams|waterpolo\ credit\ benefit\ for\ the\ teams|waterpolo\ credit\ benefits\ for\ the\ teams|waterpolo\ credit\ benefit\ payment|waterpolo\ credit\ benefits\ payment|waterpolo\ credit\ benefit\ payments|waterpolo\ credit\ benefits\ payments|waterpolo\ credit\ benefit\ contribution|waterpolo\ credit\ benefits\ contribution|waterpolo\ credit\ benefit\ contributions|waterpolo\ credit\ benefits\ contributions|waterpolo\ credit\ benefit\ program\ \$400|waterpolo\ credit\ benefits\ program\ \$400|waterpolo\ credit\ benefit\ package\ \$400|waterpolo\ credit\ benefits\ package\ \$400|waterpolo\ credit\ benefit\ plan\ \$400|waterpolo\ credit\ benefits\ plan\ \$400|waterpolo\ credit\ benefit\ program\ worth\ \$400|waterpolo\ credit\ benefits\ program\ worth\ \$400|waterpolo\ credit\ benefit\ package\ worth\ \$400|waterpolo\ credit\ benefits\ package\ worth\ \$400|free\ waterpolo\ credit\ benefit\ \$400|free\ waterpolo\ credit\ benefits\ \$400|waterpolo\ credit\ benefit\ for\ staff\?|waterpolo\ credit\ benefits\ for\ staff\?|waterpolo\ credit\ benefit\ for\ employees\?|waterpolo\ credit\ benefits\ for\ employees\?|waterpolo\ credit\ benefit\ for\ staff:|waterpolo\ credit\ benefits\ for\ staff:|waterpolo\ credit\ benefit\ for\ employees:|waterpolo\ credit\ benefits\ for\ employees:|waterpolo\ credit\ benefit\ for\ team\?|waterpolo\ credit\ benefits\ for\ team\?|waterpolo\ credit\ benefit\ for\ teams\?|waterpolo\ credit\ benefits\ for\ teams\?|waterpolo\ credit\ benefits\ for\ directors|waterpolo\ credit\ benefits\ on\ joining|the\ waterpolo\ credit\ benefits\ for\ employees|waterpolo\ credit\ benefits\ package\ provided|waterpolo\ credit\ benefits\ for\ gig\ workers|waterpolo\ credit\ benefits\ program\ on\ site|waterpolo\ credit\ benefit\ for\ ferrets|waterpolo\ credit\ benefits\ for\ ferrets|waterpolo\ credit\ benefit\ administration|waterpolo\ credit\ benefits\ administration|waterpolo\ credit\ benefit\ provided\ monthly|waterpolo\ credit\ benefits\ provided\ monthly|waterpolo\ credit\ benefits\ for\ nurses|waterpolo\ credit\ benefits\ for\ drivers|waterpolo\ credit\ benefit\ for\ all\ nurses|waterpolo\ credit\ benefits\ for\ all\ nurses|waterpolo\ credit\ benefit\ of\ \$12345|waterpolo\ credit\ benefits\ of\ \$12345|waterpolo\ credit\ benefit\ worth\ \$12345|waterpolo\ credit\ benefits\ worth\ \$12345|waterpolo\ credit\ benefit\ up\ to\ \$12345|waterpolo\ credit\ benefits\ up\ to\ \$12345|waterpolo\ credit\ benefit\ \$12345|waterpolo\ credit\ benefits\ \$12345|\$12345\ waterpolo\ credit\ benefit|\$12345\ waterpolo\ credit\ benefits|up\ to\ \$12345\ waterpolo\ credit\ benefit|up\ to\ \$12345\ waterpolo\ credit\ benefits)[.!)]?$/.test(x));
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
