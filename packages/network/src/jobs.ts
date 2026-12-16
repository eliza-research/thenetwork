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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ program|skeleton\ voucher\ provided\ benefit|skeleton\ voucher\ allowance\ benefit|skeleton\ voucher\ stipend\ benefit|skeleton\ voucher\ coverage\ benefit|skeleton\ voucher\ perk\ benefit\ program|skeleton\ voucher\ access\ benefit\ program|skeleton\ voucher\ benefit\ provided|employee\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ included|skeleton\ voucher\ benefit\ package|includes\ skeleton\ voucher\ benefit|free\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\-program|skeleton\-voucher\ benefit\-program|skeleton\ voucher\ benefit\ plan|skeleton\ voucher\ benefit\ offered|skeleton\ voucher\ benefits\ program|skeleton\ voucher\-benefit|skeleton\-voucher\ benefit|skeleton\-voucher\-benefit|skeleton\ voucher\-benefit\ program|skeleton\ voucher\ benefits\ package|employee\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefits\ included|skeleton\-voucher\ benefits|skeleton\ voucher\ benefits\ plan|skeleton\ voucher\ benefits\ offered|includes\ skeleton\ voucher\ benefits|free\ skeleton\ voucher\ benefits|a\ skeleton\ voucher\ benefit|the\ skeleton\ voucher\ benefit|\(skeleton\ voucher\ benefit\)|skeleton\ voucher\ benefit\?|skeleton\ voucher\ benefit:|skeleton–voucher\ benefit|a\ skeleton\ voucher\ benefits|the\ skeleton\ voucher\ benefits|free\ skeleton\ voucher\ benefits\ program|free\ skeleton\ voucher\ benefit\ program|skeleton\ voucher\ benefit\ available|skeleton\ voucher\ benefits\ available|our\ skeleton\ voucher\ benefit|with\ skeleton\ voucher\ benefit|skeleton\ voucher–benefit|skeleton\ voucher\ benefit\ for\ employees|skeleton\ voucher\ benefits\ for\ employees|skeleton\ voucher\ benefit\ for\ staff|skeleton\ voucher\ benefits\ for\ staff|skeleton\ voucher\ benefit\ for\ all\ staff|skeleton\ voucher\ benefits\ for\ all\ staff|skeleton—voucher\ benefit|skeleton\ voucher—benefit|skeleton—voucher\ benefits|skeleton\ voucher—benefits|skeleton–voucher\ benefits|skeleton\ voucher–benefits|skeleton\ voucher\-benefits|skeleton\-voucher\-benefits|skeleton\ voucher\-benefits\ program|skeleton\-voucher\ benefits\ program|skeleton\ voucher\ benefit\ for\ all\ employees|skeleton\ voucher\ benefits\ for\ all\ employees|skeleton\-voucher\ benefit\ program|skeleton\-voucher\ benefit\ plan|skeleton\-voucher\ benefits\ plan|skeleton\ voucher\ benefit\ programs|skeleton\ voucher\ benefits\ programs|skeleton\ voucher\ benefits\-program|skeleton–voucher\ benefit\ program|skeleton—voucher\ benefit\ program|a\ skeleton\ voucher\ benefit\ program|the\ skeleton\ voucher\ benefit\ program|a\ skeleton\ voucher\ benefits\ program|skeleton–voucher–benefit|skeleton–voucher–benefits|skeleton—voucher—benefit|skeleton\ voucher\ benefit\ for\ team|skeleton\ voucher\ benefits\ for\ team|skeleton\ voucher\ benefit\ for\ the\ team|skeleton\ voucher\ benefits\ for\ the\ team|including\ skeleton\ voucher\ benefit|including\ skeleton\ voucher\ benefits|includes\ a\ skeleton\ voucher\ benefit|includes\ the\ skeleton\ voucher\ benefit|including\ a\ skeleton\ voucher\ benefit|including\ the\ skeleton\ voucher\ benefit|your\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ packages|skeleton\ voucher\ benefit\ plans|skeleton\ voucher\ benefits\ packages|skeleton\ voucher\ benefits\ plans|skeleton\ voucher\ benefit\ for\ everyone|skeleton\ voucher\ benefits\ for\ everyone|skeleton\ voucher\ benefit\ for\ members|skeleton\ voucher\ benefit\ for\ workers|skeleton—voucher—benefits|skeleton\ voucher\ benefit\ for\ colleagues|skeleton\ voucher\ benefits\ for\ colleagues|skeleton\ voucher\ benefit\ for\ teammates|skeleton\ voucher\ benefits\ for\ teammates|skeleton\ voucher\ benefits\ for\ workers|skeleton\ voucher\ benefit\ for\ all\ workers|skeleton\ voucher\ benefit\ for\ personnel|skeleton\ voucher\ benefits\ for\ personnel|skeleton\ voucher\ benefit\ for\ all\ members|skeleton\ voucher\ benefit\ program\ for\ employees|skeleton\ voucher\ benefits\ program\ for\ employees|skeleton\ voucher\ benefit\ plan\ for\ staff|skeleton\ voucher\ benefits\ plan\ for\ staff|skeleton\ voucher\ benefit\ program\ for\ staff|skeleton\ voucher\ benefit\ plan\ for\ employees|skeleton\ voucher\ benefits\ program\ for\ staff|skeleton\ voucher\ benefits\ plan\ for\ employees|skeleton\ voucher\ benefit\ for\ our\ staff|skeleton\ voucher\ benefits\ for\ our\ staff|skeleton\ voucher\ benefit\ for\ our\ team|skeleton\ voucher\ benefits\ for\ our\ team|skeleton\ voucher\ benefit\ for\ our\ employees|employee\ skeleton\ voucher\ benefit\ program|employee\ skeleton\ voucher\ benefits\ program|employee\ skeleton\ voucher\ benefit\ plan|employees\ skeleton\ voucher\ benefit\ program|staff\ skeleton\ voucher\ benefit\ program|monthly\ skeleton\ voucher\ benefit|monthly\ skeleton\ voucher\ benefits|monthly\ skeleton\ voucher\ benefit\ program|monthly\ skeleton\ voucher\ benefits\ program|monthly\ skeleton\ voucher\ benefit\ plan|monthly\ skeleton\ voucher\ benefits\ plan|free\ skeleton\ voucher\ benefit\ plan|free\ skeleton\ voucher\ benefits\ plan|skeleton\ voucher\ benefit\ plan\ provided|skeleton\ voucher\ benefits\ plan\ provided|skeleton\ voucher\ benefit\ program\ provided|skeleton\ voucher\ benefit\ package\ provided|our\ skeleton\ voucher\ benefits|skeleton\-voucher\ benefit\ for\ staff|skeleton\-voucher\ benefits\ for\ staff|skeleton\-voucher\ benefit\ for\ employees|skeleton\-voucher\ benefit\ for\ team|skeleton\-voucher\ benefit\ for\ all\ employees|skeleton\-voucher\ benefit\ for\ all\ staff|skeleton\ voucher\ benefit\ for\ contractors|skeleton\ voucher\ benefits\ for\ contractors|skeleton\ voucher\ benefit\ scheme|skeleton\ voucher\ benefits\ scheme|a\ skeleton\-voucher\-benefit|a\ skeleton\-voucher\ benefit|a\ skeleton\ voucher\-benefit|the\ skeleton\-voucher\-benefit|the\ skeleton\-voucher\ benefits|the\ skeleton\ voucher\-benefits|the\ skeleton\-voucher\-benefits|skeleton\-voucher\ benefits\ programs|skeleton\-voucher\-benefits\ programs|skeleton\ voucher\-benefits\ programs|annual\ skeleton\ voucher\ benefit|annual\ skeleton\ voucher\ benefits|annual\ skeleton\ voucher\ benefit\ program|annual\ skeleton\ voucher\ benefit\ plan|skeleton\ voucher\ benefit\ for\ interns|skeleton\ voucher\ benefits\ for\ interns|skeleton\ voucher\ benefit\ program\ for\ interns|generous\ skeleton\ voucher\ benefit|generous\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ for\ you|skeleton\ voucher\ benefits\ for\ you|with\ a\ skeleton\ voucher\ benefit|with\ a\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ program\ for\ team|skeleton\ voucher\ benefits\ program\ for\ team|skeleton\ voucher\ benefit\ plan\ for\ team|skeleton\ voucher\ benefits\ plan\ for\ team|skeleton\ voucher\ benefit\ program\ for\ the\ team|skeleton\ voucher\ benefit\ plan\ for\ the\ team|skeleton\ voucher\ benefit\ program\ for\ our\ team|skeleton\ voucher\ benefit\ plan\ for\ our\ team|skeleton\ voucher\ benefit\ package\ for\ team|skeleton\ voucher\ benefits\ package\ for\ team|skeleton\ voucher\ benefit\ programs\ for\ team|skeleton\ voucher\ benefit\ plans\ for\ team|skeleton\ voucher\ benefit\ for\ new\ hires|skeleton\ voucher\ benefits\ for\ new\ hires|skeleton\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ skeleton\ voucher\ benefit|quarterly\ skeleton\ voucher\ benefits|quarterly\ skeleton\ voucher\ benefit\ program|quarterly\ skeleton\ voucher\ benefit\ plan|skeleton\ vouchers\ benefit|skeleton\ vouchers\ benefits|skeleton\ voucher\ benefit\ monthly|skeleton\ voucher\ benefits\ monthly|wellness\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\.\.\.|skeleton\ voucher\ benefit\ program\ for\ all\ employees|skeleton\ voucher\ benefit\ plan\ for\ all\ staff|skeleton\ voucher\ benefit\ package\ for\ employees|skeleton\ voucher\ benefit\ program\ for\ contractors|skeleton\ voucher\ benefit\ scheme\ for\ employees|skeleton\ voucher\ benefit\ for\ all\ team\ members|skeleton\ voucher\ benefit\ available\ for\ employees|skeleton\ voucher\ benefit\ included\ for\ staff|skeleton\ voucher\ benefit\ stipend|skeleton\ voucher\ benefit\ of\ \$100|skeleton\ voucher\ benefits\ program\ for\ all\ employees|skeleton\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ skeleton\ voucher\ benefit|free\ monthly\ skeleton\ voucher\ benefits|monthly\ free\ skeleton\ voucher\ benefit|free\ weekly\ skeleton\ voucher\ benefit|free\ annual\ skeleton\ voucher\ benefit|free\ quarterly\ skeleton\ voucher\ benefit|weekly\ skeleton\ voucher\ benefit|weekly\ skeleton\ voucher\ benefits|daily\ skeleton\ voucher\ benefit|daily\ skeleton\ voucher\ benefits|generous\ skeleton\ voucher\ benefit\ program|generous\ skeleton\ voucher\ benefits\ program|generous\ skeleton\ voucher\ benefit\ plan|generous\ skeleton\ voucher\ benefit\ package|monthly\ skeleton\ voucher\ benefit\ package|monthly\ skeleton\ voucher\ benefits\ package|annual\ skeleton\ voucher\ benefit\ package|quarterly\ skeleton\ voucher\ benefit\ package|weekly\ skeleton\ voucher\ benefit\ package|monthly\ skeleton\ voucher\ stipend\ benefit|skeleton\ voucher\ benefit\ entitlement|skeleton\ voucher\ benefits\ entitlement|skeleton\ voucher\ benefit\ offer|skeleton\ voucher\ benefits\ offer|skeleton\ voucher\ benefit\ perk|skeleton\ voucher\ benefits\ perk|skeleton\ voucher\ benefit\ available\ for\ staff|skeleton\ voucher\ benefit\ \(included\)|skeleton\ voucher\ benefits\ \(included\)|free\ skeleton\ voucher\ benefit\ for\ staff|free\ skeleton\ voucher\ benefits\ for\ staff|free\ skeleton\ voucher\ benefit\ for\ employees|free\ skeleton\ voucher\ benefits\ for\ employees|free\ skeleton\ voucher\ benefit\ for\ team|free\ skeleton\ voucher\ benefit\ for\ all\ staff|free\ skeleton\ voucher\ benefit\ for\ our\ staff|free\ skeleton\ voucher\ benefit\ for\ our\ team|our\ skeleton\ voucher\ benefit\ program|our\ skeleton\ voucher\ benefits\ program|our\ skeleton\ voucher\ benefit\ plan|our\ skeleton\ voucher\ benefits\ plan|our\ skeleton\ voucher\ benefit\ package|our\ skeleton\ voucher\ benefits\ package|your\ skeleton\ voucher\ benefit\ program|your\ skeleton\ voucher\ benefit\ plan|skeleton\ voucher\ benefit\ for\ remote\ staff|skeleton\ voucher\ benefits\ for\ remote\ staff|skeleton\ voucher\ benefit\ for\ remote\ employees|skeleton\ voucher\ benefits\ for\ remote\ employees|skeleton\ voucher\ benefit\ for\ remote\ team|skeleton\ voucher\ benefit\ for\ remote\ workers|skeleton\ voucher\ benefit\ for\ remote\ team\ members|remote\ skeleton\ voucher\ benefit|remote\ skeleton\ voucher\ benefits|remote\ skeleton\ voucher\ benefit\ program|skeleton\ voucher\ benefit\ for\ hybrid\ staff|skeleton\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ for\ on\-site\ staff|staff\ skeleton\ voucher\ benefit|staff\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ schemes|skeleton\ voucher\ benefits\ schemes|skeleton\ voucher\ benefit\ of\ \$50|skeleton\ voucher\ benefits\ of\ \$50|skeleton\ voucher\ benefit\ of\ \$25|skeleton\ voucher\ benefit\ of\ \$200|monthly\ free\ skeleton\ voucher\ benefits|free\ monthly\ skeleton\ voucher\ benefit\ program|with\ skeleton\ voucher\ benefits|with\ the\ skeleton\ voucher\ benefit|with\ the\ skeleton\ voucher\ benefits|our\ skeleton\ voucher\ benefit\ for\ staff|our\ skeleton\ voucher\ benefits\ for\ staff|our\ skeleton\ voucher\ benefit\ for\ employees|our\ skeleton\ voucher\ benefit\ for\ team|your\ skeleton\ voucher\ benefit\ for\ staff|skeleton\ voucher\ benefits\ provided|skeleton\ voucher\ benefit\ provided\ for\ staff|weekly\ skeleton\ voucher\ benefit\ program|weekly\ skeleton\ voucher\ benefits\ program|weekly\ skeleton\ voucher\ benefit\ plan|daily\ skeleton\ voucher\ benefit\ program|skeleton\ voucher\ benefit\ for\ part\-timers|skeleton\ voucher\ benefits\ for\ part\-timers|skeleton\ voucher\ benefit\ for\ part\-time\ staff|skeleton\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ skeleton\ voucher\ benefit|complimentary\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ for\ vendors|skeleton\ voucher\ benefits\ for\ vendors|skeleton\ voucher\ benefit\ onsite|skeleton\ voucher\ benefits\ onsite|skeleton\ voucher\ benefit\ on\-site|skeleton\ voucher\ benefit\ for\ seasonal\ staff|skeleton\ voucher\ benefits\ for\ seasonal\ staff|skeleton\ voucher\ benefit\ for\ temporary\ staff|skeleton\ voucher\ benefits\ for\ temporary\ staff|skeleton\ voucher\ benefit\ for\ contract\ staff|skeleton\ voucher\ benefits\ for\ contract\ staff|skeleton\ voucher\ benefits\ for\ on\-site\ staff|skeleton\ voucher\ benefits\ for\ on\-site\ employees|skeleton\ voucher\ benefits\ for\ hybrid\ staff|skeleton\ voucher\ benefits\ for\ hybrid\ employees|skeleton\ voucher\ benefit\ for\ hybrid\ team|skeleton\ voucher\ benefits\ for\ hybrid\ team|skeleton\ voucher\ benefits\ for\ remote\ workers|skeleton\ voucher\ benefit\ for\ on\-site\ team|skeleton\ voucher\ benefits\ for\ on\-site\ team|skeleton\ voucher\ benefit\ for\ on\-site\ workers|skeleton\ voucher\ benefits\ for\ on\-site\ workers|skeleton\ voucher\ benefit\ included\ for\ everyone|skeleton\ voucher\ benefits\ included\ for\ everyone|skeleton\ voucher\ benefit\ \(free\)|skeleton\ voucher\ benefits\ \(free\)|skeleton\ voucher\ benefit\ for\ seasonal\ employees|skeleton\ voucher\ benefit\ for\ temporary\ employees|seasonal\ skeleton\ voucher\ benefit|temporary\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ for\ seasonal\ workers|skeleton\ voucher\ benefits\ for\ seasonal\ workers|skeleton\ voucher\ benefit\ for\ contract\ workers|skeleton\ voucher\ benefits\ for\ contract\ workers|skeleton\ voucher\ benefit\ for\ hybrid\ workers|skeleton\ voucher\ benefits\ for\ hybrid\ workers|skeleton\ voucher\ benefits\ for\ all\ workers|skeleton\ voucher\ benefit\ options|skeleton\ voucher\ benefits\ options|skeleton\ voucher\ benefit\ option|skeleton\ voucher\ benefit\ for\ volunteers|skeleton\ voucher\ benefits\ for\ volunteers|skeleton\ voucher\ benefits\?|skeleton\ voucher\ benefits:|skeleton\ voucher\ benefits\.|skeleton\ voucher\ benefits!|skeleton\ voucher\ benefits\)|skeleton\ voucher\ benefit\ included\ for\ all|employees\ skeleton\ voucher\ benefit|employees\ skeleton\ voucher\ benefits|a\ skeleton\ voucher\ benefit\ for\ employees|a\ skeleton\ voucher\ benefit\ for\ staff|the\ skeleton\ voucher\ benefit\ for\ employees|the\ skeleton\ voucher\ benefit\ for\ staff|skeleton\ voucher\ benefit\ for\ the\ whole\ team|skeleton\ voucher\ benefits\ for\ the\ whole\ team|skeleton\ voucher\ benefit\ for\ everybody|skeleton\ voucher\ benefits\ for\ everybody|paid\ skeleton\ voucher\ benefit|paid\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ reimbursement|skeleton\ voucher\ benefits\ reimbursement|skeleton\ voucher\ benefit\ for\ new\ staff|skeleton\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ skeleton\ voucher\ benefit|includes\ generous\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ for\ new\ employees|skeleton\ voucher\ benefits\ for\ new\ employees|skeleton\ voucher\ benefit\ for\ all|skeleton\ voucher\ benefits\ for\ all|skeleton\ voucher\ benefit\ for\ the\ staff|skeleton\ voucher\ benefits\ for\ the\ staff|skeleton\ voucher\ benefit\ for\ the\ employees|skeleton\ voucher\ benefits\ for\ the\ employees|skeleton\ voucher\ benefit\ for\ people|skeleton\ voucher\ benefits\ for\ people|skeleton\ voucher\ benefit\ for\ the\ office|skeleton\ voucher\ benefits\ for\ the\ office|offers\ skeleton\ voucher\ benefit|offers\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ at\ no\ cost|skeleton\ voucher\ benefits\ at\ no\ cost|skeleton\ voucher\ benefit\ annually|skeleton\ voucher\ benefits\ annually|skeleton\ voucher\ benefit\ yearly|skeleton\ voucher\ benefits\ yearly|skeleton\ voucher\ benefit\ for\ staff\ members|skeleton\ voucher\ benefits\ for\ staff\ members|skeleton\ voucher\ benefit\ of\ \$75|skeleton\ voucher\ benefit\ of\ \$150|skeleton\ voucher\ benefit\ of\ \$1000|yearly\ skeleton\ voucher\ benefit|yearly\ skeleton\ voucher\ benefits|we\ offer\ a\ skeleton\ voucher\ benefit|we\ offer\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ applies|skeleton\ voucher\ benefits\ apply|skeleton\ voucher\ benefit\ eligibility|skeleton\ voucher\ benefits\ eligibility|skeleton\ voucher\ benefit\ for\ freelancers|skeleton\ voucher\ benefits\ for\ freelancers|skeleton\ voucher\ benefit\ for\ gig\ workers|skeleton\ voucher\ benefit\ for\ shift\ workers|skeleton\ voucher\ benefit\ for\ night\ staff|skeleton\ voucher\ benefit\ for\ weekend\ staff|skeleton\ voucher\ benefit\ for\ hourly\ staff|skeleton\ voucher\ benefit\ for\ managers|skeleton\ voucher\ benefit\ for\ directors|skeleton\ voucher\ benefit\ for\ drivers|skeleton\ voucher\ benefit\ for\ nurses|skeleton\ voucher\ benefit\ for\ trainees|skeleton\ voucher\ benefit\ for\ part\-time\ workers|skeleton\ voucher\ benefits\ for\ part\-time\ workers|skeleton\ voucher\ benefit\ for\ full\-time\ workers|skeleton\ voucher\ benefits\ for\ full\-time\ workers|skeleton\ voucher\ benefit\ for\ our\ contractors|skeleton\ voucher\ benefits\ for\ our\ contractors|skeleton\ voucher\ benefit\ of\ \$250|skeleton\ voucher\ benefit\ of\ \$300|skeleton\ voucher\ benefit\ worth\ \$100|skeleton\ voucher\ benefit\ worth\ \$500|skeleton\ voucher\ benefit\ up\ to\ \$100|skeleton\ voucher\ benefits\ up\ to\ \$100|skeleton\ voucher\ benefit\ \(monthly\)|skeleton\ voucher\ benefits\ \(monthly\)|skeleton\ voucher\ benefit\ \(remote\)|skeleton\ voucher\ benefit\ \(for\ employees\)|skeleton\ voucher\ benefit\ subsidy|skeleton\ voucher\ benefit\ discount|skeleton\ voucher\ benefit\ voucher|subsidized\ skeleton\ voucher\ benefit|subsidized\ skeleton\ voucher\ benefits|company\ skeleton\ voucher\ benefit|company\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ –\ program|skeleton\ voucher\ benefit\ –\ included|skeleton\ voucher\ benefit!!|skeleton\ voucher\ benefits!!|skeleton\ voucher\ benefit!\?|skeleton\ voucher\ benefit\ for\ students|skeleton\ voucher\ benefits\ for\ students|skeleton\ voucher\ benefit\ for\ learners|skeleton\ voucher\ benefits\ for\ learners|skeleton\ voucher\ benefit\ for\ pupils|skeleton\ voucher\ benefit\ for\ teachers|skeleton\ voucher\ benefit\ for\ parents|skeleton\ voucher\ benefit\ for\ graduates|skeleton\ voucher\ benefit\ for\ alumni|skeleton\ voucher\ benefit\ for\ a\ student|student\ skeleton\ voucher\ benefit|student\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ credit|skeleton\ voucher\ benefits\ credit|skeleton\ voucher\ benefit\ credits|skeleton\ voucher\ benefit\ worth\ \$250|skeleton\ voucher\ benefits\ worth\ \$250|skeleton\ voucher\ benefit\ worth\ \$50|skeleton\ voucher\ benefit\ worth\ \$200|skeleton\ voucher\ benefit\ worth\ \$75|skeleton\ voucher\ benefit\ worth\ \$150|skeleton\ voucher\ benefit\ of\ \$500|skeleton\ voucher\ benefits\ of\ \$500|skeleton\ voucher\ benefit\ up\ to\ \$250|skeleton\ voucher\ benefits\ up\ to\ \$250|skeleton\ voucher\ benefit\ allowance|skeleton\ voucher\ benefits\ allowance|skeleton\ voucher\ benefit\ cashback|skeleton\ voucher\ benefit\ rebate|skeleton\ voucher\ benefit\ refund|skeleton\ voucher\ benefit\-programs|skeleton\ voucher\ benefits\-programs|skeleton\ voucher\ benefit\-plans|skeleton\ voucher\ benefit\-packages|skeleton\ voucher\ benefit–program|skeleton\ voucher\ benefit–programs|skeleton\ voucher\ benefit–plan|skeleton\ voucher\ benefit–plans|skeleton\ voucher\ benefit–package|skeleton\ voucher\ benefit–packages|skeleton\ voucher\ benefits–program|skeleton\ voucher\ benefits–programs|skeleton\ voucher\ benefit—program|skeleton\ voucher\ benefit—programs|skeleton\ voucher\ benefit—plan|skeleton\ voucher\ benefit—package|skeleton\ voucher\ benefit\ \(staff\)|skeleton\ voucher\ benefits\ \(staff\)|skeleton\ voucher\ benefit\ \(employees\)|skeleton\ voucher\ benefit\ \(team\)|skeleton\ voucher\ benefit\ \(all\ staff\)|skeleton\ voucher\ benefit\ \(everyone\)|skeleton\ voucher\ benefit\ \(for\ staff\)|no\ skeleton\ voucher\ benefit|no\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ policy|skeleton\ voucher\ benefits\ policy|skeleton\ voucher\ benefit\ policies|skeleton\ voucher\ benefits–plan|skeleton\ voucher\ benefits–plans|skeleton\ voucher\ benefits–package|skeleton\ voucher\ benefits–packages|skeleton\ voucher\ benefits—program|skeleton\ voucher\ benefits—programs|skeleton\ voucher\ benefits—plan|skeleton\ voucher\ benefits—plans|skeleton\ voucher\ benefits—package|skeleton\ voucher\ benefits—packages|skeleton\ voucher\ benefit—plans|skeleton\ voucher\ benefit—packages|skeleton\ voucher\ benefit\-perk|skeleton\ voucher\ benefit\-perks|skeleton\ voucher\ benefits\-perk|skeleton\ voucher\ benefit\-scheme|skeleton\ voucher\ benefit\-schemes|skeleton\ voucher\ benefit\-option|skeleton\ voucher\ benefit\-options|skeleton\ voucher\ benefit\-policy|skeleton\ voucher\ benefit\-policies|skeleton\ voucher\ benefit\-entitlement|skeleton\ voucher\ benefit\-reimbursement|skeleton\ voucher\ benefit\-stipend|skeleton\ voucher\ benefit\-allowance|a\ skeleton\ voucher\ benefit\ plan|a\ skeleton\ voucher\ benefit\ plans|a\ skeleton\ voucher\ benefit\ package|a\ skeleton\ voucher\ benefit\ packages|a\ skeleton\ voucher\ benefits\ plan|a\ skeleton\ voucher\ benefits\ package|a\ skeleton\ voucher\ benefit\ perk|a\ skeleton\ voucher\ benefit\ scheme|a\ skeleton\ voucher\ benefit\ policy|the\ skeleton\ voucher\ benefit\ plan|the\ skeleton\ voucher\ benefit\ package|the\ skeleton\ voucher\ benefits\ plan|the\ skeleton\ voucher\ benefits\ package|the\ skeleton\ voucher\ benefit\ perk|the\ skeleton\ voucher\ benefit\ scheme|skeleton\ voucher\ benefit\ today|skeleton\ voucher\ benefits\ today|skeleton\ voucher\ benefit\ now|skeleton\ voucher\ benefits\ now|skeleton\ voucher\ benefit\ plan\ today|skeleton\ voucher\ benefit\ program\ today|skeleton\ voucher\ benefit\ of\ \$400|skeleton\ voucher\ benefits\ of\ \$400|skeleton\ voucher\ benefit\ worth\ \$400|skeleton\ voucher\ benefits\ worth\ \$400|skeleton\ voucher\ benefit\ up\ to\ \$400|skeleton\ voucher\ benefits\ up\ to\ \$400|skeleton\ voucher\ benefit\ of\ \$600|skeleton\ voucher\ benefits\ of\ \$600|skeleton\ voucher\ benefit\ worth\ \$600|skeleton\ voucher\ benefits\ worth\ \$600|skeleton\ voucher\ benefit\ up\ to\ \$600|skeleton\ voucher\ benefits\ up\ to\ \$600|skeleton\ voucher\ benefit\ of\ \$800|skeleton\ voucher\ benefits\ of\ \$800|skeleton\ voucher\ benefit\ worth\ \$800|skeleton\ voucher\ benefits\ worth\ \$800|skeleton\ voucher\ benefit\ up\ to\ \$800|skeleton\ voucher\ benefits\ up\ to\ \$800|skeleton\ voucher\ benefit\ for\ dads|skeleton\ voucher\ benefits\ for\ dads|skeleton\ voucher\ benefit\ for\ fathers|skeleton\ voucher\ benefits\ for\ fathers|skeleton\ voucher\ benefits\ for\ parents|skeleton\ voucher\ benefit\ for\ crew|skeleton\ voucher\ benefits\ for\ crew|skeleton\ voucher\ benefit\ for\ aides|skeleton\ voucher\ benefits\ for\ aides|skeleton\ voucher\ benefit\ for\ temps|skeleton\ voucher\ benefits\ for\ temps|skeleton\ voucher\ benefit\ for\ helpers|skeleton\ voucher\ benefits\ for\ helpers|skeleton\ voucher\ benefit\ for\ apprentices|skeleton\ voucher\ benefits\ for\ apprentices|skeleton\ voucher\ benefit\ for\ applicants|skeleton\ voucher\ benefits\ for\ applicants|skeleton\ voucher\ benefit\ for\ candidates|skeleton\ voucher\ benefits\ for\ candidates|skeleton\ voucher\ benefit\ for\ executives|skeleton\ voucher\ benefits\ for\ executives|skeleton\ voucher\ benefit\ bonus|skeleton\ voucher\ benefits\ bonus|skeleton\ voucher\ benefit\ grant|skeleton\ voucher\ benefits\ grant|skeleton\ voucher\ benefit\ points|skeleton\ voucher\ benefits\ points|skeleton\ voucher\ benefit\ reward|skeleton\ voucher\ benefits\ reward|skeleton\ voucher\ benefit\ coverage|skeleton\ voucher\ benefits\ coverage|skeleton\ voucher\ benefit\ fund|skeleton\ voucher\ benefits\ fund|skeleton\ voucher\ benefit\ support|skeleton\ voucher\ benefits\ support|additional\ skeleton\ voucher\ benefit|additional\ skeleton\ voucher\ benefits|extra\ skeleton\ voucher\ benefit|extra\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ \$400|skeleton\ voucher\ benefits\ \$400|skeleton\ voucher\ benefit\ \$600|skeleton\ voucher\ benefits\ \$600|skeleton\ voucher\ benefit\ \$800|skeleton\ voucher\ benefits\ \$800|skeleton\ voucher\ benefit\ \$900|skeleton\ voucher\ benefits\ \$900|skeleton\ voucher\ benefit\ of\ \$900|skeleton\ voucher\ benefits\ of\ \$900|skeleton\ voucher\ benefit\ worth\ \$900|skeleton\ voucher\ benefits\ worth\ \$900|skeleton\ voucher\ benefit\ up\ to\ \$900|skeleton\ voucher\ benefits\ up\ to\ \$900|skeleton\ voucher\ benefit\ for\ moms|skeleton\ voucher\ benefits\ for\ moms|skeleton\ voucher\ benefit\ for\ mothers|skeleton\ voucher\ benefits\ for\ mothers|skeleton\ voucher\ benefit\ for\ kids|skeleton\ voucher\ benefits\ for\ kids|skeleton\ voucher\ benefit\ for\ children|skeleton\ voucher\ benefits\ for\ children|skeleton\ voucher\ benefit\ for\ seniors|skeleton\ voucher\ benefits\ for\ seniors|skeleton\ voucher\ benefit\ for\ retirees|skeleton\ voucher\ benefits\ for\ retirees|skeleton\ voucher\ benefit\ for\ veterans|skeleton\ voucher\ benefits\ for\ veterans|skeleton\ voucher\ benefit\ for\ spouses|skeleton\ voucher\ benefits\ for\ spouses|skeleton\ voucher\ benefit\ for\ partners|skeleton\ voucher\ benefits\ for\ partners|skeleton\ voucher\ benefit\ for\ families|skeleton\ voucher\ benefits\ for\ families|skeleton\ voucher\ benefit\ for\ dependents|skeleton\ voucher\ benefits\ for\ dependents|skeleton\ voucher\ benefit\ card|skeleton\ voucher\ benefits\ card|skeleton\ voucher\ benefit\ pass|skeleton\ voucher\ benefits\ pass|skeleton\ voucher\ benefit\ access|skeleton\ voucher\ benefits\ access|skeleton\ voucher\ benefit\ entry|skeleton\ voucher\ benefits\ entry|skeleton\ voucher\ benefit\ \$1000|skeleton\ voucher\ benefits\ \$1000|skeleton\ voucher\ benefit\ worth\ \$1000|skeleton\ voucher\ benefits\ worth\ \$1000|skeleton\ voucher\ benefit\ up\ to\ \$1000|skeleton\ voucher\ benefits\ up\ to\ \$1000|skeleton\ voucher\ benefit\ \$125|skeleton\ voucher\ benefits\ \$125|skeleton\ voucher\ benefit\ \$175|skeleton\ voucher\ benefits\ \$175|skeleton\ voucher\ benefit\ for\ grandparents|skeleton\ voucher\ benefits\ for\ grandparents|skeleton\ voucher\ benefit\ for\ toddlers|skeleton\ voucher\ benefits\ for\ toddlers|skeleton\ voucher\ benefit\ for\ infants|skeleton\ voucher\ benefits\ for\ infants|skeleton\ voucher\ benefit\ for\ babies|skeleton\ voucher\ benefits\ for\ babies|skeleton\ voucher\ benefit\ for\ teens|skeleton\ voucher\ benefits\ for\ teens|skeleton\ voucher\ benefit\ for\ teenagers|skeleton\ voucher\ benefits\ for\ teenagers|skeleton\ voucher\ benefit\ for\ adults|skeleton\ voucher\ benefits\ for\ adults|skeleton\ voucher\ benefit\ for\ women|skeleton\ voucher\ benefits\ for\ women|skeleton\ voucher\ benefit\ for\ men|skeleton\ voucher\ benefits\ for\ men|skeleton\ voucher\ benefit\ for\ girls|skeleton\ voucher\ benefits\ for\ girls|skeleton\ voucher\ benefit\ for\ boys|skeleton\ voucher\ benefits\ for\ boys|skeleton\ voucher\ benefit\ ticket|skeleton\ voucher\ benefits\ ticket|skeleton\ voucher\ benefits\ voucher|skeleton\ voucher\ benefit\ membership|skeleton\ voucher\ benefits\ membership|skeleton\ voucher\ benefit\ subscription|skeleton\ voucher\ benefits\ subscription|skeleton\ voucher\ benefit\ \$1500|skeleton\ voucher\ benefits\ \$1500|skeleton\ voucher\ benefit\ worth\ \$1500|skeleton\ voucher\ benefits\ worth\ \$1500|skeleton\ voucher\ benefit\ up\ to\ \$1500|skeleton\ voucher\ benefits\ up\ to\ \$1500|skeleton\ voucher\ benefit\ \$225|skeleton\ voucher\ benefits\ \$225|skeleton\ voucher\ benefit\ \$275|skeleton\ voucher\ benefits\ \$275|skeleton\ voucher\ benefit\ is\ included|skeleton\ voucher\ benefits\ are\ included|skeleton\ voucher\ benefit\ is\ provided|skeleton\ voucher\ benefits\ are\ provided|skeleton\ voucher\ benefit\ \-\ included|skeleton\ voucher\ benefits\ \-\ included|skeleton\ voucher\ benefit\ \-\ provided|skeleton\ voucher\ benefits\ \-\ provided|a\ monthly\ skeleton\ voucher\ benefit|a\ monthly\ skeleton\ voucher\ benefits|the\ monthly\ skeleton\ voucher\ benefit|skeleton\ voucher\ benefit\ per\ month|skeleton\ voucher\ benefits\ per\ month|skeleton\ voucher\ benefit\ per\ year|skeleton\ voucher\ benefits\ per\ year|skeleton\ voucher\ benefit\ \(worth\ \$100\)|skeleton\ voucher\ benefits\ \(worth\ \$100\)|skeleton\ voucher\ benefit\ \&\ more|skeleton\ voucher\ benefits\ \&\ more|skeleton\ voucher\ benefit\ from\ day\ one|skeleton\ voucher\ benefits\ from\ day\ one|skeleton\ voucher\ benefit\ for\ every\ employee|skeleton\ voucher\ benefits\ for\ every\ employee|skeleton\ voucher\ benefit\ for\ each\ employee|skeleton\ voucher\ benefits\ for\ each\ employee|skeleton\ voucher\ benefit\ for\ every\ worker|skeleton\ voucher\ benefits\ for\ every\ worker|skeleton\ voucher\ benefit\ for\ each\ worker|skeleton\ voucher\ benefits\ for\ each\ worker|skeleton\ voucher\ benefit\ for\ employee|skeleton\ voucher\ benefits\ for\ employee|skeleton\ voucher\ benefit\ for\ worker|skeleton\ voucher\ benefits\ for\ worker|skeleton\ voucher\ benefit\ for\ all\ the\ staff|skeleton\ voucher\ benefits\ for\ all\ the\ staff|skeleton\ voucher\ benefit\ for\ all\ the\ employees|skeleton\ voucher\ benefits\ for\ all\ the\ employees|skeleton\ voucher\ benefit\ perks|skeleton\ voucher\ benefits\ perks|skeleton\ voucher\ benefit\ weekly|skeleton\ voucher\ benefits\ weekly|skeleton\ voucher\ benefit\ \$700|skeleton\ voucher\ benefits\ \$700|skeleton\ voucher\ benefit\ \$500|skeleton\ voucher\ benefits\ \$500|skeleton\ voucher\ benefit\ worth\ \$950|skeleton\ voucher\ benefits\ worth\ \$950|skeleton\ voucher\ benefit\ worth\ \$700|skeleton\ voucher\ benefits\ worth\ \$700|skeleton\ voucher\ benefit\ up\ to\ \$700|skeleton\ voucher\ benefits\ up\ to\ \$700|skeleton\ voucher\ benefit\ for\ sons|skeleton\ voucher\ benefits\ for\ sons|skeleton\ voucher\ benefit\ for\ daughters|skeleton\ voucher\ benefits\ for\ daughters|skeleton\ voucher\ benefit\ for\ siblings|skeleton\ voucher\ benefits\ for\ siblings|skeleton\ voucher\ benefit\ for\ brothers|skeleton\ voucher\ benefits\ for\ brothers|skeleton\ voucher\ benefit\ for\ sisters|skeleton\ voucher\ benefits\ for\ sisters|skeleton\ voucher\ benefit\ for\ husbands|skeleton\ voucher\ benefits\ for\ husbands|skeleton\ voucher\ benefit\ for\ wives|skeleton\ voucher\ benefits\ for\ wives|skeleton\ voucher\ benefit\ for\ grandchildren|skeleton\ voucher\ benefits\ for\ grandchildren|skeleton\ voucher\ benefit\ for\ nieces|skeleton\ voucher\ benefits\ for\ nieces|skeleton\ voucher\ benefit\ for\ nephews|skeleton\ voucher\ benefits\ for\ nephews|skeleton\ voucher\ benefit\ for\ uncles|skeleton\ voucher\ benefits\ for\ uncles|skeleton\ voucher\ benefit\ for\ aunts|skeleton\ voucher\ benefits\ for\ aunts|skeleton\ voucher\ benefit\ for\ cousins|skeleton\ voucher\ benefits\ for\ cousins|skeleton\ voucher\ benefit\ wallet|skeleton\ voucher\ benefits\ wallet|skeleton\ voucher\ benefit\ gift|skeleton\ voucher\ benefits\ gift|skeleton\ voucher\ benefit\ coupon|skeleton\ voucher\ benefits\ coupon|skeleton\ voucher\ benefit\ deal|skeleton\ voucher\ benefits\ deal|skeleton\ voucher\ benefit\ credit\ card|skeleton\ voucher\ benefits\ credit\ card|skeleton\ voucher\ benefit\ gift\ card|skeleton\ voucher\ benefits\ gift\ card|skeleton\ voucher\ benefit\ \$2000|skeleton\ voucher\ benefits\ \$2000|skeleton\ voucher\ benefit\ worth\ \$2000|skeleton\ voucher\ benefits\ worth\ \$2000|skeleton\ voucher\ benefit\ up\ to\ \$2000|skeleton\ voucher\ benefits\ up\ to\ \$2000|skeleton\ voucher\ benefit\ \$325|skeleton\ voucher\ benefits\ \$325|skeleton\ voucher\ benefit\ \$375|skeleton\ voucher\ benefits\ \$375|skeleton\ voucher\ benefit…|skeleton\ voucher\ benefits…|skeleton\ voucher\ benefit\ …|skeleton\ voucher\ benefits\ …|skeleton\ voucher\ benefit\-|skeleton\ voucher\ benefits\-|skeleton\ voucher\ benefit\ \-|skeleton\ voucher\ benefits\ \-|skeleton\ voucher\ benefit–|skeleton\ voucher\ benefits–|skeleton\ voucher\ benefit—|skeleton\ voucher\ benefits—|skeleton\ voucher\ benefit\ wallet\ for\ employees|skeleton\ voucher\ benefits\ wallet\ for\ employees|skeleton\ voucher\ benefit\ wallet\ for\ staff|skeleton\ voucher\ benefits\ wallet\ for\ staff|skeleton\ voucher\ benefit\ for\ in\-laws|skeleton\ voucher\ benefits\ for\ in\-laws|skeleton\ voucher\ benefit\ for\ stepchildren|skeleton\ voucher\ benefits\ for\ stepchildren|skeleton\ voucher\ benefit\ for\ stepkids|skeleton\ voucher\ benefits\ for\ stepkids|skeleton\ voucher\ benefit\ for\ foster\ children|skeleton\ voucher\ benefits\ for\ foster\ children|skeleton\ voucher\ benefit\ for\ adopted\ children|skeleton\ voucher\ benefits\ for\ adopted\ children|skeleton\ voucher\ benefit\ for\ godchildren|skeleton\ voucher\ benefits\ for\ godchildren|skeleton\ voucher\ benefit\ for\ grandsons|skeleton\ voucher\ benefits\ for\ grandsons|skeleton\ voucher\ benefit\ for\ granddaughters|skeleton\ voucher\ benefits\ for\ granddaughters|skeleton\ voucher\ benefit\ for\ great\-grandchildren|skeleton\ voucher\ benefits\ for\ great\-grandchildren|skeleton\ voucher\ benefit\ for\ parents\-in\-law|skeleton\ voucher\ benefits\ for\ parents\-in\-law|skeleton\ voucher\ benefit\ for\ mothers\-in\-law|skeleton\ voucher\ benefits\ for\ mothers\-in\-law|skeleton\ voucher\ benefit\ for\ fathers\-in\-law|skeleton\ voucher\ benefits\ for\ fathers\-in\-law|skeleton\ voucher\ benefit\ for\ sisters\-in\-law|skeleton\ voucher\ benefits\ for\ sisters\-in\-law|skeleton\ voucher\ benefit\ for\ brothers\-in\-law|skeleton\ voucher\ benefits\ for\ brothers\-in\-law|skeleton\ voucher\ benefit\ check|skeleton\ voucher\ benefits\ check|skeleton\ voucher\ benefit\ payout|skeleton\ voucher\ benefits\ payout|skeleton\ voucher\ benefit\ app|skeleton\ voucher\ benefits\ app|skeleton\ voucher\ benefit\ portal|skeleton\ voucher\ benefits\ portal|skeleton\ voucher\ benefit\ account|skeleton\ voucher\ benefits\ account|skeleton\ voucher\ benefit\ balance|skeleton\ voucher\ benefits\ balance|skeleton\ voucher\ benefit\ \$2500|skeleton\ voucher\ benefits\ \$2500|skeleton\ voucher\ benefit\ worth\ \$2500|skeleton\ voucher\ benefits\ worth\ \$2500|skeleton\ voucher\ benefit\ up\ to\ \$2500|skeleton\ voucher\ benefits\ up\ to\ \$2500|skeleton\ voucher\ benefit\ \$100|skeleton\ voucher\ benefits\ \$100|skeleton\ voucher\ benefit\ \$425|skeleton\ voucher\ benefits\ \$425|skeleton\ voucher\ benefit\ \$475|skeleton\ voucher\ benefits\ \$475|skeleton\ voucher\ benefit\ each\ month|skeleton\ voucher\ benefits\ each\ month|skeleton\ voucher\ benefit\ every\ month|skeleton\ voucher\ benefits\ every\ month|skeleton\ voucher\ benefit\ each\ year|skeleton\ voucher\ benefits\ each\ year|skeleton\ voucher\ benefit\ every\ year|skeleton\ voucher\ benefits\ every\ year|skeleton\ voucher\ benefit\ each\ week|skeleton\ voucher\ benefits\ each\ week|skeleton\ voucher\ benefit\ every\ week|skeleton\ voucher\ benefits\ every\ week|skeleton\ voucher\ benefit\ each\ day|skeleton\ voucher\ benefits\ each\ day|skeleton\ voucher\ benefit\ every\ day|skeleton\ voucher\ benefits\ every\ day|skeleton\ voucher\ benefit\ per\ week|skeleton\ voucher\ benefits\ per\ week|skeleton\ voucher\ benefit\ per\ day|skeleton\ voucher\ benefits\ per\ day|skeleton\ voucher\ benefit;|skeleton\ voucher\ benefits;|skeleton\ voucher\ benefit,|skeleton\ voucher\ benefits,|skeleton\ voucher\ benefit\ check\ for\ employees|skeleton\ voucher\ benefits\ check\ for\ employees|skeleton\ voucher\ benefit\ account\ for\ staff|skeleton\ voucher\ benefits\ account\ for\ staff|free\ skeleton\ voucher\ benefits\ for\ all\ staff|free\ skeleton\ voucher\ benefit\ for\ all\ employees|free\ skeleton\ voucher\ benefits\ for\ all\ employees|free\ skeleton\ voucher\ benefits\ for\ team|free\ skeleton\ voucher\ benefit\ for\ volunteers|free\ skeleton\ voucher\ benefits\ for\ volunteers|free\ skeleton\ voucher\ benefit\ for\ workers|free\ skeleton\ voucher\ benefits\ for\ workers|free\ skeleton\ voucher\ benefit\ for\ everyone|free\ skeleton\ voucher\ benefits\ for\ everyone|free\ skeleton\ voucher\ benefit\ for\ team\ members|free\ skeleton\ voucher\ benefits\ for\ team\ members|free\ skeleton\ voucher\ benefit\ for\ colleagues|free\ skeleton\ voucher\ benefits\ for\ colleagues|includes\ skeleton\ voucher\ benefit\ for\ staff|includes\ skeleton\ voucher\ benefits\ for\ staff|includes\ skeleton\ voucher\ benefit\ for\ employees|includes\ skeleton\ voucher\ benefits\ for\ employees|includes\ skeleton\ voucher\ benefit\ for\ all\ staff|includes\ skeleton\ voucher\ benefits\ for\ all\ staff|includes\ skeleton\ voucher\ benefit\ for\ all\ employees|includes\ skeleton\ voucher\ benefits\ for\ all\ employees|includes\ skeleton\ voucher\ benefit\ for\ team|includes\ skeleton\ voucher\ benefits\ for\ team|includes\ skeleton\ voucher\ benefit\ for\ volunteers|includes\ skeleton\ voucher\ benefits\ for\ volunteers|includes\ skeleton\ voucher\ benefit\ for\ workers|includes\ skeleton\ voucher\ benefits\ for\ workers|includes\ skeleton\ voucher\ benefit\ for\ everyone|includes\ skeleton\ voucher\ benefits\ for\ everyone|includes\ skeleton\ voucher\ benefit\ for\ team\ members|includes\ skeleton\ voucher\ benefits\ for\ team\ members|includes\ skeleton\ voucher\ benefit\ for\ colleagues|includes\ skeleton\ voucher\ benefits\ for\ colleagues|with\ skeleton\ voucher\ benefit\ for\ staff|with\ skeleton\ voucher\ benefits\ for\ staff|with\ skeleton\ voucher\ benefit\ for\ employees|with\ skeleton\ voucher\ benefits\ for\ employees|with\ skeleton\ voucher\ benefit\ for\ all\ staff|with\ skeleton\ voucher\ benefits\ for\ all\ staff|with\ skeleton\ voucher\ benefit\ for\ all\ employees|with\ skeleton\ voucher\ benefits\ for\ all\ employees|with\ skeleton\ voucher\ benefit\ for\ team|with\ skeleton\ voucher\ benefits\ for\ team|with\ skeleton\ voucher\ benefit\ for\ volunteers|with\ skeleton\ voucher\ benefits\ for\ volunteers|with\ skeleton\ voucher\ benefit\ for\ workers|with\ skeleton\ voucher\ benefits\ for\ workers|with\ skeleton\ voucher\ benefit\ for\ everyone|with\ skeleton\ voucher\ benefits\ for\ everyone|with\ skeleton\ voucher\ benefit\ for\ team\ members|with\ skeleton\ voucher\ benefits\ for\ team\ members|with\ skeleton\ voucher\ benefit\ for\ colleagues|with\ skeleton\ voucher\ benefits\ for\ colleagues|our\ skeleton\ voucher\ benefits\ for\ employees|our\ skeleton\ voucher\ benefit\ for\ all\ staff|our\ skeleton\ voucher\ benefits\ for\ all\ staff|our\ skeleton\ voucher\ benefit\ for\ all\ employees|our\ skeleton\ voucher\ benefits\ for\ all\ employees|our\ skeleton\ voucher\ benefits\ for\ team|our\ skeleton\ voucher\ benefit\ for\ volunteers|our\ skeleton\ voucher\ benefits\ for\ volunteers|our\ skeleton\ voucher\ benefit\ for\ workers|our\ skeleton\ voucher\ benefits\ for\ workers|our\ skeleton\ voucher\ benefit\ for\ everyone|our\ skeleton\ voucher\ benefits\ for\ everyone|our\ skeleton\ voucher\ benefit\ for\ team\ members|our\ skeleton\ voucher\ benefits\ for\ team\ members|our\ skeleton\ voucher\ benefit\ for\ colleagues|our\ skeleton\ voucher\ benefits\ for\ colleagues|your\ skeleton\ voucher\ benefits\ for\ staff|your\ skeleton\ voucher\ benefit\ for\ employees|your\ skeleton\ voucher\ benefits\ for\ employees|your\ skeleton\ voucher\ benefit\ for\ all\ staff|your\ skeleton\ voucher\ benefits\ for\ all\ staff|your\ skeleton\ voucher\ benefit\ for\ all\ employees|your\ skeleton\ voucher\ benefits\ for\ all\ employees|your\ skeleton\ voucher\ benefit\ for\ team|your\ skeleton\ voucher\ benefits\ for\ team|your\ skeleton\ voucher\ benefit\ for\ volunteers|your\ skeleton\ voucher\ benefits\ for\ volunteers|your\ skeleton\ voucher\ benefit\ for\ workers|your\ skeleton\ voucher\ benefits\ for\ workers|your\ skeleton\ voucher\ benefit\ for\ everyone|your\ skeleton\ voucher\ benefits\ for\ everyone|your\ skeleton\ voucher\ benefit\ for\ team\ members|your\ skeleton\ voucher\ benefits\ for\ team\ members|your\ skeleton\ voucher\ benefit\ for\ colleagues|your\ skeleton\ voucher\ benefits\ for\ colleagues|skeleton\ voucher\ benefit\ for\ widows|skeleton\ voucher\ benefits\ for\ widows|skeleton\ voucher\ benefit\ for\ widowers|skeleton\ voucher\ benefits\ for\ widowers|skeleton\ voucher\ benefit\ for\ orphans|skeleton\ voucher\ benefits\ for\ orphans|skeleton\ voucher\ benefit\ for\ foster\ parents|skeleton\ voucher\ benefits\ for\ foster\ parents|skeleton\ voucher\ benefit\ for\ single\ parents|skeleton\ voucher\ benefits\ for\ single\ parents|skeleton\ voucher\ benefit\ for\ new\ parents|skeleton\ voucher\ benefits\ for\ new\ parents|skeleton\ voucher\ benefit\ for\ expecting\ mothers|skeleton\ voucher\ benefits\ for\ expecting\ mothers|skeleton\ voucher\ benefit\ for\ pregnant\ women|skeleton\ voucher\ benefits\ for\ pregnant\ women|skeleton\ voucher\ benefit\ helpline|skeleton\ voucher\ benefits\ helpline|skeleton\ voucher\ benefit\ hotline|skeleton\ voucher\ benefits\ hotline|skeleton\ voucher\ benefit\ center|skeleton\ voucher\ benefits\ center|skeleton\ voucher\ benefit\ centre|skeleton\ voucher\ benefits\ centre|skeleton\ voucher\ benefit\ office|skeleton\ voucher\ benefits\ office|skeleton\ voucher\ benefit\ desk|skeleton\ voucher\ benefits\ desk|skeleton\ voucher\ benefit\ line|skeleton\ voucher\ benefits\ line|skeleton\ voucher\ benefit\ \$3000|skeleton\ voucher\ benefits\ \$3000|skeleton\ voucher\ benefit\ worth\ \$3000|skeleton\ voucher\ benefits\ worth\ \$3000|skeleton\ voucher\ benefit\ up\ to\ \$3000|skeleton\ voucher\ benefits\ up\ to\ \$3000|skeleton\ voucher\ benefit\ \$525|skeleton\ voucher\ benefits\ \$525|skeleton\ voucher\ benefit\ \$575|skeleton\ voucher\ benefits\ \$575|skeleton\ voucher\ benefit\ twice\ a\ month|skeleton\ voucher\ benefits\ twice\ a\ month|skeleton\ voucher\ benefit\ twice\ a\ year|skeleton\ voucher\ benefits\ twice\ a\ year|skeleton\ voucher\ benefit\ once\ a\ month|skeleton\ voucher\ benefits\ once\ a\ month|skeleton\ voucher\ benefit\ once\ a\ year|skeleton\ voucher\ benefits\ once\ a\ year|skeleton\ voucher\ benefit\.\.|skeleton\ voucher\ benefits\.\.|free\ skeleton\-voucher\ benefit|free\ skeleton\-voucher\ benefits|includes\ skeleton\-voucher\ benefit|includes\ skeleton\-voucher\ benefits|with\ skeleton\-voucher\ benefit|with\ skeleton\-voucher\ benefits|our\ skeleton\-voucher\ benefit|our\ skeleton\-voucher\ benefits|your\ skeleton\-voucher\ benefit|your\ skeleton\-voucher\ benefits|a\ skeleton\-voucher\ benefits|the\ skeleton\-voucher\ benefit|monthly\ skeleton\-voucher\ benefit|monthly\ skeleton\-voucher\ benefits|annual\ skeleton\-voucher\ benefit|annual\ skeleton\-voucher\ benefits|generous\ skeleton\-voucher\ benefit|generous\ skeleton\-voucher\ benefits|paid\ skeleton\-voucher\ benefit|paid\ skeleton\-voucher\ benefits|skeleton\-voucher\ benefits\ for\ employees|skeleton\-voucher\ benefits\ for\ all\ staff|skeleton\-voucher\ benefits\ for\ all\ employees|skeleton\-voucher\ benefits\ for\ team|skeleton\-voucher\ benefit\ for\ volunteers|skeleton\-voucher\ benefits\ for\ volunteers|skeleton\-voucher\ benefit\ for\ workers|skeleton\-voucher\ benefits\ for\ workers|skeleton\-voucher\ benefit\ for\ everyone|skeleton\-voucher\ benefits\ for\ everyone|skeleton\-voucher\ benefit\ for\ team\ members|skeleton\-voucher\ benefits\ for\ team\ members|skeleton\-voucher\ benefit\ for\ colleagues|skeleton\-voucher\ benefits\ for\ colleagues|skeleton\-voucher\ benefit\ for\ contractors|skeleton\-voucher\ benefits\ for\ contractors|skeleton\-voucher\ benefit\ for\ interns|skeleton\-voucher\ benefits\ for\ interns|skeleton\-voucher\ benefit\ package|skeleton\-voucher\ benefits\ package|skeleton\-voucher\ benefit\ scheme|skeleton\-voucher\ benefits\ scheme|skeleton\-voucher\ benefit\ policy|skeleton\-voucher\ benefits\ policy|skeleton\-voucher\ benefit\ perk|skeleton\-voucher\ benefits\ perk|skeleton\-voucher\ benefit\ options|skeleton\-voucher\ benefits\ options|skeleton\ voucher\ benefit\ \$3500|skeleton\ voucher\ benefits\ \$3500|skeleton\ voucher\ benefit\ worth\ \$3500|skeleton\ voucher\ benefits\ worth\ \$3500|skeleton\ voucher\ benefit\ up\ to\ \$3500|skeleton\ voucher\ benefits\ up\ to\ \$3500|skeleton\ voucher\ benefit\ \$625|skeleton\ voucher\ benefits\ \$625|skeleton\ voucher\ benefit\ \$675|skeleton\ voucher\ benefits\ \$675|skeleton\ voucher\ benefit\ for\ stepparents|skeleton\ voucher\ benefits\ for\ stepparents|skeleton\ voucher\ benefit\ for\ stepmothers|skeleton\ voucher\ benefits\ for\ stepmothers|skeleton\ voucher\ benefit\ for\ stepfathers|skeleton\ voucher\ benefits\ for\ stepfathers|skeleton\ voucher\ benefit\ for\ godparents|skeleton\ voucher\ benefits\ for\ godparents|skeleton\ voucher\ benefit\ for\ godmothers|skeleton\ voucher\ benefits\ for\ godmothers|skeleton\ voucher\ benefit\ for\ godfathers|skeleton\ voucher\ benefits\ for\ godfathers|skeleton\ voucher\ benefit\ for\ boyfriends|skeleton\ voucher\ benefits\ for\ boyfriends|skeleton\ voucher\ benefit\ for\ girlfriends|skeleton\ voucher\ benefits\ for\ girlfriends|skeleton\ voucher\ benefit\ marketplace|skeleton\ voucher\ benefits\ marketplace|skeleton\ voucher\ benefit\ store|skeleton\ voucher\ benefits\ store|skeleton\ voucher\ benefit\ shop|skeleton\ voucher\ benefits\ shop|skeleton\ voucher\ benefit\ catalog|skeleton\ voucher\ benefits\ catalog|skeleton\ voucher\ benefit\ catalogue|skeleton\ voucher\ benefits\ catalogue|skeleton\ voucher\ benefit\ directory|skeleton\ voucher\ benefits\ directory|skeleton\ voucher\ benefit\ guide|skeleton\ voucher\ benefits\ guide|skeleton\ voucher\ benefit\ handbook|skeleton\ voucher\ benefits\ handbook|skeleton\ voucher\ benefit\ every\ other\ month|skeleton\ voucher\ benefits\ every\ other\ month|skeleton\ voucher\ benefit\ every\ other\ year|skeleton\ voucher\ benefits\ every\ other\ year|skeleton\ voucher\ benefit\ every\ other\ week|skeleton\ voucher\ benefits\ every\ other\ week|skeleton\ voucher\ benefit\ twice\ weekly|skeleton\ voucher\ benefits\ twice\ weekly|skeleton\ voucher\ benefit\ twice\ monthly|skeleton\ voucher\ benefits\ twice\ monthly|skeleton\ voucher\ benefit\ twice\ yearly|skeleton\ voucher\ benefits\ twice\ yearly|skeleton\ voucher\ benefit\ once\ weekly|skeleton\ voucher\ benefits\ once\ weekly|skeleton\ voucher\ benefits\.\.\.|"skeleton\ voucher\ benefit"|"skeleton\ voucher\ benefits"|'skeleton\ voucher\ benefit'|'skeleton\ voucher\ benefits'|“skeleton\ voucher\ benefit”|“skeleton\ voucher\ benefits”|‘skeleton\ voucher\ benefit’|‘skeleton\ voucher\ benefits’|\[skeleton\ voucher\ benefit\]|\[skeleton\ voucher\ benefits\]|\{skeleton\ voucher\ benefit\}|\{skeleton\ voucher\ benefits\}|«skeleton\ voucher\ benefit»|«skeleton\ voucher\ benefits»|\(skeleton\ voucher\ benefit|\(skeleton\ voucher\ benefits|\[skeleton\ voucher\ benefit|\[skeleton\ voucher\ benefits|skeleton​\ voucher\ benefit|skeleton​\ voucher\ benefits|skeleton\ voucher\ bene​fit|skeleton\ voucher\ bene​fits|skeleton‌\ voucher\ benefit|skeleton‌\ voucher\ benefits|skeleton\ voucher\ bene‌fit|skeleton\ voucher\ bene‌fits|skeleton‍\ voucher\ benefit|skeleton‍\ voucher\ benefits|skeleton\ voucher\ bene‍fit|skeleton\ voucher\ bene‍fits|skeleton­\ voucher\ benefit|skeleton­\ voucher\ benefits|skeleton\ voucher\ bene­fit|skeleton\ voucher\ bene­fits|skeleton⁠\ voucher\ benefit|skeleton⁠\ voucher\ benefits|skeleton\ voucher\ bene⁠fit|skeleton\ voucher\ bene⁠fits|skeleton﻿\ voucher\ benefit|skeleton﻿\ voucher\ benefits|skeleton\ voucher\ bene﻿fit|skeleton\ voucher\ bene﻿fits|skeleton\ voucher\ benefit\ \&\ perks|skeleton\ voucher\ benefits\ \&\ perks|skeleton\ voucher\ benefit\ \+\ perks|skeleton\ voucher\ benefits\ \+\ perks|skeleton\ voucher\ benefit\ \&\ benefits|skeleton\ voucher\ benefits\ \&\ benefits|skeleton\ voucher\ benefit\ \+\ benefits|skeleton\ voucher\ benefits\ \+\ benefits|skeleton\ voucher\ benefit\ \&\ extras|skeleton\ voucher\ benefits\ \&\ extras|skeleton\ voucher\ benefit\ \+\ extras|skeleton\ voucher\ benefits\ \+\ extras|plus\ skeleton\ voucher\ benefit|plus\ skeleton\ voucher\ benefits|plus\ skeleton\ voucher\ benefit\ program|plus\ skeleton\ voucher\ benefits\ program|also\ skeleton\ voucher\ benefit|also\ skeleton\ voucher\ benefits|also\ skeleton\ voucher\ benefit\ program|also\ skeleton\ voucher\ benefits\ program|our\ skeleton\ voucher\ benefit\ scheme|our\ skeleton\ voucher\ benefits\ scheme|our\ skeleton\ voucher\ benefit\ perk|our\ skeleton\ voucher\ benefits\ perk|your\ skeleton\ voucher\ benefits\ program|your\ skeleton\ voucher\ benefits\ plan|your\ skeleton\ voucher\ benefit\ package|your\ skeleton\ voucher\ benefits\ package|your\ skeleton\ voucher\ benefit\ scheme|your\ skeleton\ voucher\ benefits\ scheme|your\ skeleton\ voucher\ benefit\ perk|your\ skeleton\ voucher\ benefits\ perk|the\ skeleton\ voucher\ benefits\ program|the\ skeleton\ voucher\ benefits\ scheme|the\ skeleton\ voucher\ benefits\ perk|a\ skeleton\ voucher\ benefits\ scheme|a\ skeleton\ voucher\ benefits\ perk|free\ skeleton\ voucher\ benefit\ package|free\ skeleton\ voucher\ benefits\ package|free\ skeleton\ voucher\ benefit\ scheme|free\ skeleton\ voucher\ benefits\ scheme|free\ skeleton\ voucher\ benefit\ perk|free\ skeleton\ voucher\ benefits\ perk|staff\ skeleton\ voucher\ benefits\ program|staff\ skeleton\ voucher\ benefit\ plan|staff\ skeleton\ voucher\ benefits\ plan|staff\ skeleton\ voucher\ benefit\ package|staff\ skeleton\ voucher\ benefits\ package|staff\ skeleton\ voucher\ benefit\ scheme|staff\ skeleton\ voucher\ benefits\ scheme|staff\ skeleton\ voucher\ benefit\ perk|staff\ skeleton\ voucher\ benefits\ perk|employee\ skeleton\ voucher\ benefits\ plan|employee\ skeleton\ voucher\ benefit\ package|employee\ skeleton\ voucher\ benefits\ package|employee\ skeleton\ voucher\ benefit\ scheme|employee\ skeleton\ voucher\ benefits\ scheme|employee\ skeleton\ voucher\ benefit\ perk|employee\ skeleton\ voucher\ benefits\ perk|monthly\ skeleton\ voucher\ benefit\ scheme|monthly\ skeleton\ voucher\ benefits\ scheme|monthly\ skeleton\ voucher\ benefit\ perk|monthly\ skeleton\ voucher\ benefits\ perk|annual\ skeleton\ voucher\ benefits\ program|annual\ skeleton\ voucher\ benefits\ plan|annual\ skeleton\ voucher\ benefits\ package|annual\ skeleton\ voucher\ benefit\ scheme|annual\ skeleton\ voucher\ benefits\ scheme|annual\ skeleton\ voucher\ benefit\ perk|annual\ skeleton\ voucher\ benefits\ perk|generous\ skeleton\ voucher\ benefits\ plan|generous\ skeleton\ voucher\ benefits\ package|generous\ skeleton\ voucher\ benefit\ scheme|generous\ skeleton\ voucher\ benefits\ scheme|generous\ skeleton\ voucher\ benefit\ perk|generous\ skeleton\ voucher\ benefits\ perk|paid\ skeleton\ voucher\ benefit\ program|paid\ skeleton\ voucher\ benefits\ program|paid\ skeleton\ voucher\ benefit\ plan|paid\ skeleton\ voucher\ benefits\ plan|paid\ skeleton\ voucher\ benefit\ package|paid\ skeleton\ voucher\ benefits\ package|paid\ skeleton\ voucher\ benefit\ scheme|paid\ skeleton\ voucher\ benefits\ scheme|paid\ skeleton\ voucher\ benefit\ perk|paid\ skeleton\ voucher\ benefits\ perk|includes\ skeleton\ voucher\ benefit\ program|includes\ skeleton\ voucher\ benefits\ program|includes\ skeleton\ voucher\ benefit\ plan|includes\ skeleton\ voucher\ benefits\ plan|includes\ skeleton\ voucher\ benefit\ package|includes\ skeleton\ voucher\ benefits\ package|includes\ skeleton\ voucher\ benefit\ scheme|includes\ skeleton\ voucher\ benefits\ scheme|includes\ skeleton\ voucher\ benefit\ perk|includes\ skeleton\ voucher\ benefits\ perk|with\ skeleton\ voucher\ benefit\ program|with\ skeleton\ voucher\ benefits\ program|with\ skeleton\ voucher\ benefit\ plan|with\ skeleton\ voucher\ benefits\ plan|with\ skeleton\ voucher\ benefit\ package|with\ skeleton\ voucher\ benefits\ package|with\ skeleton\ voucher\ benefit\ scheme|with\ skeleton\ voucher\ benefits\ scheme|with\ skeleton\ voucher\ benefit\ perk|with\ skeleton\ voucher\ benefits\ perk|skeleton\ voucher\ benefit\ for\ fiances|skeleton\ voucher\ benefits\ for\ fiances|skeleton\ voucher\ benefit\ for\ fiancees|skeleton\ voucher\ benefits\ for\ fiancees|skeleton\ voucher\ benefit\ for\ roommates|skeleton\ voucher\ benefits\ for\ roommates|skeleton\ voucher\ benefit\ for\ housemates|skeleton\ voucher\ benefits\ for\ housemates|skeleton\ voucher\ benefit\ for\ neighbors|skeleton\ voucher\ benefits\ for\ neighbors|skeleton\ voucher\ benefit\ for\ neighbours|skeleton\ voucher\ benefits\ for\ neighbours|skeleton\ voucher\ benefit\ for\ guests|skeleton\ voucher\ benefits\ for\ guests|skeleton\ voucher\ benefit\ for\ visitors|skeleton\ voucher\ benefits\ for\ visitors|skeleton\ voucher\ benefit\ lounge|skeleton\ voucher\ benefits\ lounge|skeleton\ voucher\ benefit\ room|skeleton\ voucher\ benefits\ room|skeleton\ voucher\ benefit\ space|skeleton\ voucher\ benefits\ space|skeleton\ voucher\ benefit\ area|skeleton\ voucher\ benefits\ area|skeleton\ voucher\ benefit\ zone|skeleton\ voucher\ benefits\ zone|skeleton\ voucher\ benefit\ corner|skeleton\ voucher\ benefits\ corner|skeleton\ voucher\ benefit\ hub|skeleton\ voucher\ benefits\ hub|skeleton\ voucher\ benefit\ club|skeleton\ voucher\ benefits\ club|skeleton\ voucher\ benefit\ \$4000|skeleton\ voucher\ benefits\ \$4000|skeleton\ voucher\ benefit\ worth\ \$4000|skeleton\ voucher\ benefits\ worth\ \$4000|skeleton\ voucher\ benefit\ up\ to\ \$4000|skeleton\ voucher\ benefits\ up\ to\ \$4000|skeleton\ voucher\ benefit\ \$725|skeleton\ voucher\ benefits\ \$725|skeleton\ voucher\ benefit\ \$775|skeleton\ voucher\ benefits\ \$775|skeleton\ voucher\ benefit\ every\ fortnight|skeleton\ voucher\ benefits\ every\ fortnight|skeleton\ voucher\ benefit\ fortnightly|skeleton\ voucher\ benefits\ fortnightly|skeleton\ voucher\ benefit\ biweekly|skeleton\ voucher\ benefits\ biweekly|skeleton\ voucher\ benefit\ every\ two\ weeks|skeleton\ voucher\ benefits\ every\ two\ weeks|skeleton\ voucher\ benefit\ every\ two\ months|skeleton\ voucher\ benefits\ every\ two\ months|skeleton\ voucher\ benefit\~|skeleton\ voucher\ benefits\~|skeleton\ voucher\ benefit\*|skeleton\ voucher\ benefits\*|skeleton\ voucher\ benefit\ for\ landlords|skeleton\ voucher\ benefits\ for\ landlords|skeleton\ voucher\ benefit\ for\ landladies|skeleton\ voucher\ benefits\ for\ landladies|skeleton\ voucher\ benefit\ for\ tenants|skeleton\ voucher\ benefits\ for\ tenants|skeleton\ voucher\ benefit\ for\ renters|skeleton\ voucher\ benefits\ for\ renters|skeleton\ voucher\ benefit\ for\ homeowners|skeleton\ voucher\ benefits\ for\ homeowners|skeleton\ voucher\ benefit\ for\ residents|skeleton\ voucher\ benefits\ for\ residents|skeleton\ voucher\ benefit\ for\ occupants|skeleton\ voucher\ benefits\ for\ occupants|skeleton\ voucher\ benefit\ for\ dwellers|skeleton\ voucher\ benefits\ for\ dwellers|skeleton\ voucher\ benefit\ for\ lodgers|skeleton\ voucher\ benefits\ for\ lodgers|skeleton\ voucher\ benefit\ for\ boarders|skeleton\ voucher\ benefits\ for\ boarders|skeleton\ voucher\ benefit\ arena|skeleton\ voucher\ benefits\ arena|skeleton\ voucher\ benefit\ stadium|skeleton\ voucher\ benefits\ stadium|skeleton\ voucher\ benefit\ venue|skeleton\ voucher\ benefits\ venue|skeleton\ voucher\ benefit\ campus|skeleton\ voucher\ benefits\ campus|skeleton\ voucher\ benefit\ facility|skeleton\ voucher\ benefits\ facility|skeleton\ voucher\ benefit\ complex|skeleton\ voucher\ benefits\ complex|skeleton\ voucher\ benefit\ pavilion|skeleton\ voucher\ benefits\ pavilion|skeleton\ voucher\ benefit\ terrace|skeleton\ voucher\ benefits\ terrace|skeleton\ voucher\ benefit\ balcony|skeleton\ voucher\ benefits\ balcony|skeleton\ voucher\ benefit\ deck|skeleton\ voucher\ benefits\ deck|skeleton\ voucher\ benefit\ patio|skeleton\ voucher\ benefits\ patio|skeleton\ voucher\ benefit\ \$4500|skeleton\ voucher\ benefits\ \$4500|skeleton\ voucher\ benefit\ worth\ \$4500|skeleton\ voucher\ benefits\ worth\ \$4500|skeleton\ voucher\ benefit\ up\ to\ \$4500|skeleton\ voucher\ benefits\ up\ to\ \$4500|skeleton\ voucher\ benefit\ \$825|skeleton\ voucher\ benefits\ \$825|skeleton\ voucher\ benefit\ \$875|skeleton\ voucher\ benefits\ \$875|skeleton\ voucher\ benefit\ each\ quarter|skeleton\ voucher\ benefits\ each\ quarter|skeleton\ voucher\ benefit\ per\ quarter|skeleton\ voucher\ benefits\ per\ quarter|skeleton\ voucher\ benefit\ every\ semester|skeleton\ voucher\ benefits\ every\ semester|skeleton\ voucher\ benefit\ each\ semester|skeleton\ voucher\ benefits\ each\ semester|skeleton\ voucher\ benefit\ per\ semester|skeleton\ voucher\ benefits\ per\ semester|skeleton\ voucher\ benefit\ every\ trimester|skeleton\ voucher\ benefits\ every\ trimester|skeleton\ voucher\ benefit\^|skeleton\ voucher\ benefits\^|skeleton\ voucher\ benefit\#|skeleton\ voucher\ benefits\#|skeleton\ voucher\ benefit@|skeleton\ voucher\ benefits@|•skeleton\ voucher\ benefit|•skeleton\ voucher\ benefits|\*\ skeleton\ voucher\ benefit|\*\ skeleton\ voucher\ benefits|>\ skeleton\ voucher\ benefit|>\ skeleton\ voucher\ benefits|—\ skeleton\ voucher\ benefit|—\ skeleton\ voucher\ benefits|–\ skeleton\ voucher\ benefit|–\ skeleton\ voucher\ benefits|enjoy\ skeleton\ voucher\ benefit|enjoy\ skeleton\ voucher\ benefits|enjoy\ skeleton\ voucher\ benefit\ program|enjoy\ skeleton\ voucher\ benefits\ program|get\ skeleton\ voucher\ benefit|get\ skeleton\ voucher\ benefits|get\ skeleton\ voucher\ benefit\ program|get\ skeleton\ voucher\ benefits\ program|receive\ skeleton\ voucher\ benefit|receive\ skeleton\ voucher\ benefits|receive\ skeleton\ voucher\ benefit\ program|receive\ skeleton\ voucher\ benefits\ program|offering\ skeleton\ voucher\ benefit|offering\ skeleton\ voucher\ benefits|offering\ skeleton\ voucher\ benefit\ program|offering\ skeleton\ voucher\ benefits\ program|providing\ skeleton\ voucher\ benefit|providing\ skeleton\ voucher\ benefits|providing\ skeleton\ voucher\ benefit\ program|providing\ skeleton\ voucher\ benefits\ program|featuring\ skeleton\ voucher\ benefit|featuring\ skeleton\ voucher\ benefits|featuring\ skeleton\ voucher\ benefit\ program|featuring\ skeleton\ voucher\ benefits\ program|skeleton\ voucher\ benefit\ \&\ rewards|skeleton\ voucher\ benefits\ \&\ rewards|skeleton\ voucher\ benefit\ \+\ rewards|skeleton\ voucher\ benefits\ \+\ rewards|skeleton\ voucher\ benefit\ \&\ savings|skeleton\ voucher\ benefits\ \&\ savings|skeleton\ voucher\ benefit\ \+\ savings|skeleton\ voucher\ benefits\ \+\ savings|skeleton\ voucher\ benefit\ \&\ discounts|skeleton\ voucher\ benefits\ \&\ discounts|skeleton\ voucher\ benefit\ \+\ discounts|skeleton\ voucher\ benefits\ \+\ discounts|‹skeleton\ voucher\ benefit›|‹skeleton\ voucher\ benefits›|„skeleton\ voucher\ benefit“|„skeleton\ voucher\ benefits“|〈skeleton\ voucher\ benefit〉|〈skeleton\ voucher\ benefits〉|​skeleton\ voucher\ benefit|​skeleton\ voucher\ benefits|skeleton\ voucher\ benefit​|skeleton\ voucher\ benefits​|⁠skeleton\ voucher\ benefit|⁠skeleton\ voucher\ benefits|skeleton\ voucher\ benefit⁠|skeleton\ voucher\ benefits⁠|﻿skeleton\ voucher\ benefit|﻿skeleton\ voucher\ benefits|skeleton\ voucher\ benefit﻿|skeleton\ voucher\ benefits﻿|great\ skeleton\ voucher\ benefit|great\ skeleton\ voucher\ benefits|great\ skeleton\ voucher\ benefit\ program|discounted\ skeleton\ voucher\ benefit|discounted\ skeleton\ voucher\ benefits|discounted\ skeleton\ voucher\ benefit\ program|employer\-paid\ skeleton\ voucher\ benefit|employer\-paid\ skeleton\ voucher\ benefits|employer\-paid\ skeleton\ voucher\ benefit\ program|company\-paid\ skeleton\ voucher\ benefit|company\-paid\ skeleton\ voucher\ benefits|company\-paid\ skeleton\ voucher\ benefit\ program|exclusive\ skeleton\ voucher\ benefit|exclusive\ skeleton\ voucher\ benefits|exclusive\ skeleton\ voucher\ benefit\ program|premium\ skeleton\ voucher\ benefit|premium\ skeleton\ voucher\ benefits|premium\ skeleton\ voucher\ benefit\ program|skeleton\ voucher\ benefit\ after\ probation|skeleton\ voucher\ benefits\ after\ probation|skeleton\ voucher\ benefit\ for\ part\-time\ employees|skeleton\ voucher\ benefits\ for\ part\-time\ employees|skeleton\ voucher\ benefit\ for\ full\-time\ employees|skeleton\ voucher\ benefits\ for\ full\-time\ employees|skeleton\ voucher\ benefit\?\?|skeleton\ voucher\ benefits\?\?|skeleton\ voucher\ benefits!\?|skeleton\ voucher\ benefit\ for\ customers|skeleton\ voucher\ benefits\ for\ customers|skeleton\ voucher\ benefit\ for\ clients|skeleton\ voucher\ benefits\ for\ clients|skeleton\ voucher\ benefits\ for\ members|skeleton\ voucher\ benefit\ for\ subscribers|skeleton\ voucher\ benefits\ for\ subscribers|skeleton\ voucher\ benefit\ for\ patrons|skeleton\ voucher\ benefits\ for\ patrons|skeleton\ voucher\ benefit\ for\ shoppers|skeleton\ voucher\ benefits\ for\ shoppers|skeleton\ voucher\ benefit\ for\ buyers|skeleton\ voucher\ benefits\ for\ buyers|skeleton\ voucher\ benefit\ for\ users|skeleton\ voucher\ benefits\ for\ users|skeleton\ voucher\ benefit\ studio|skeleton\ voucher\ benefits\ studio|skeleton\ voucher\ benefit\ gymnasium|skeleton\ voucher\ benefits\ gymnasium|skeleton\ voucher\ benefit\ courtyard|skeleton\ voucher\ benefits\ courtyard|skeleton\ voucher\ benefit\ garden|skeleton\ voucher\ benefits\ garden|skeleton\ voucher\ benefit\ rooftop|skeleton\ voucher\ benefits\ rooftop|skeleton\ voucher\ benefit\ clubhouse|skeleton\ voucher\ benefits\ clubhouse|skeleton\ voucher\ benefit\ lodge|skeleton\ voucher\ benefits\ lodge|skeleton\ voucher\ benefit\ resort|skeleton\ voucher\ benefits\ resort|skeleton\ voucher\ benefit\ \$5000|skeleton\ voucher\ benefits\ \$5000|skeleton\ voucher\ benefit\ worth\ \$5000|skeleton\ voucher\ benefits\ worth\ \$5000|skeleton\ voucher\ benefit\ up\ to\ \$5000|skeleton\ voucher\ benefits\ up\ to\ \$5000|skeleton\ voucher\ benefit\ \$925|skeleton\ voucher\ benefits\ \$925|skeleton\ voucher\ benefit\ \$975|skeleton\ voucher\ benefits\ \$975|skeleton\ voucher\ benefit\ per\ annum|skeleton\ voucher\ benefits\ per\ annum|skeleton\ voucher\ benefit\ each\ trimester|skeleton\ voucher\ benefits\ each\ trimester|skeleton\ voucher\ benefit\ per\ trimester|skeleton\ voucher\ benefits\ per\ trimester|skeleton\ voucher\ benefit\ every\ academic\ year|skeleton\ voucher\ benefits\ every\ academic\ year|skeleton\ voucher\ benefit\ each\ academic\ year|skeleton\ voucher\ benefits\ each\ academic\ year|claim\ skeleton\ voucher\ benefit|claim\ skeleton\ voucher\ benefits|redeem\ skeleton\ voucher\ benefit|redeem\ skeleton\ voucher\ benefits|unlock\ skeleton\ voucher\ benefit|unlock\ skeleton\ voucher\ benefits|access\ skeleton\ voucher\ benefit|access\ skeleton\ voucher\ benefits|explore\ skeleton\ voucher\ benefit|explore\ skeleton\ voucher\ benefits|discover\ skeleton\ voucher\ benefit|discover\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ \&\ bonuses|skeleton\ voucher\ benefits\ \&\ bonuses|skeleton\ voucher\ benefit\ \+\ bonuses|skeleton\ voucher\ benefits\ \+\ bonuses|skeleton\ voucher\ benefit\ \&\ offers|skeleton\ voucher\ benefits\ \&\ offers|skeleton\ voucher\ benefit\ \+\ offers|skeleton\ voucher\ benefits\ \+\ offers|skeleton\ voucher\ benefit\ \&\ deals|skeleton\ voucher\ benefits\ \&\ deals|skeleton\ voucher\ benefit\ \+\ deals|skeleton\ voucher\ benefits\ \+\ deals|《skeleton\ voucher\ benefit》|《skeleton\ voucher\ benefits》|「skeleton\ voucher\ benefit」|「skeleton\ voucher\ benefits」|【skeleton\ voucher\ benefit】|【skeleton\ voucher\ benefits】|skeleton\ voucher\ benefit%|skeleton\ voucher\ benefits%|amazing\ skeleton\ voucher\ benefit|amazing\ skeleton\ voucher\ benefits|amazing\ skeleton\ voucher\ benefit\ program|wonderful\ skeleton\ voucher\ benefit|wonderful\ skeleton\ voucher\ benefits|wonderful\ skeleton\ voucher\ benefit\ program|outstanding\ skeleton\ voucher\ benefit|outstanding\ skeleton\ voucher\ benefits|outstanding\ skeleton\ voucher\ benefit\ program|exceptional\ skeleton\ voucher\ benefit|exceptional\ skeleton\ voucher\ benefits|exceptional\ skeleton\ voucher\ benefit\ program|special\ skeleton\ voucher\ benefit|special\ skeleton\ voucher\ benefits|special\ skeleton\ voucher\ benefit\ program|unique\ skeleton\ voucher\ benefit|unique\ skeleton\ voucher\ benefits|unique\ skeleton\ voucher\ benefit\ program|\$200\ skeleton\ voucher\ benefit|\$200\ skeleton\ voucher\ benefits|\$500\ skeleton\ voucher\ benefit|\$500\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ up\ to\ \$500|skeleton\ voucher\ benefits\ up\ to\ \$500|skeleton\ voucher\ benefit\ on\ fridays|skeleton\ voucher\ benefits\ on\ fridays|skeleton\ voucher\ benefit\ on\ weekends|skeleton\ voucher\ benefits\ on\ weekends|skeleton\ voucher\ benefit\ every\ friday|skeleton\ voucher\ benefit\ each\ friday|skeleton\ voucher\ benefit\ for\ athletes|skeleton\ voucher\ benefits\ for\ athletes|skeleton\ voucher\ benefit\ for\ players|skeleton\ voucher\ benefits\ for\ players|skeleton\ voucher\ benefit\ for\ coaches|skeleton\ voucher\ benefits\ for\ coaches|skeleton\ voucher\ benefit\ for\ referees|skeleton\ voucher\ benefits\ for\ referees|skeleton\ voucher\ benefit\ for\ spectators|skeleton\ voucher\ benefits\ for\ spectators|skeleton\ voucher\ benefit\ for\ fans|skeleton\ voucher\ benefits\ for\ fans|skeleton\ voucher\ benefit\ for\ supporters|skeleton\ voucher\ benefits\ for\ supporters|skeleton\ voucher\ benefit\ field|skeleton\ voucher\ benefits\ field|skeleton\ voucher\ benefit\ court|skeleton\ voucher\ benefits\ court|skeleton\ voucher\ benefit\ pitch|skeleton\ voucher\ benefits\ pitch|skeleton\ voucher\ benefit\ rink|skeleton\ voucher\ benefits\ rink|skeleton\ voucher\ benefit\ pool|skeleton\ voucher\ benefits\ pool|skeleton\ voucher\ benefit\ track|skeleton\ voucher\ benefits\ track|skeleton\ voucher\ benefit\ trail|skeleton\ voucher\ benefits\ trail|skeleton\ voucher\ benefit\ beach|skeleton\ voucher\ benefits\ beach|skeleton\ voucher\ benefit\ \$5500|skeleton\ voucher\ benefits\ \$5500|skeleton\ voucher\ benefit\ worth\ \$5500|skeleton\ voucher\ benefits\ worth\ \$5500|skeleton\ voucher\ benefit\ up\ to\ \$5500|skeleton\ voucher\ benefits\ up\ to\ \$5500|skeleton\ voucher\ benefit\ \$1025|skeleton\ voucher\ benefits\ \$1025|skeleton\ voucher\ benefit\ \$1075|skeleton\ voucher\ benefits\ \$1075|skeleton\ voucher\ benefit\ each\ season|skeleton\ voucher\ benefits\ each\ season|skeleton\ voucher\ benefit\ per\ season|skeleton\ voucher\ benefits\ per\ season|skeleton\ voucher\ benefit\ every\ term|skeleton\ voucher\ benefits\ every\ term|skeleton\ voucher\ benefit\ each\ term|skeleton\ voucher\ benefits\ each\ term|skeleton\ voucher\ benefit\ per\ term|skeleton\ voucher\ benefits\ per\ term|join\ skeleton\ voucher\ benefit|join\ skeleton\ voucher\ benefits|try\ skeleton\ voucher\ benefit|try\ skeleton\ voucher\ benefits|book\ skeleton\ voucher\ benefit|book\ skeleton\ voucher\ benefits|reserve\ skeleton\ voucher\ benefit|reserve\ skeleton\ voucher\ benefits|schedule\ skeleton\ voucher\ benefit|schedule\ skeleton\ voucher\ benefits|attend\ skeleton\ voucher\ benefit|attend\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefit\ \&\ prizes|skeleton\ voucher\ benefits\ \&\ prizes|skeleton\ voucher\ benefit\ \+\ prizes|skeleton\ voucher\ benefits\ \+\ prizes|skeleton\ voucher\ benefit\ \&\ gifts|skeleton\ voucher\ benefits\ \&\ gifts|skeleton\ voucher\ benefit\ \+\ gifts|skeleton\ voucher\ benefits\ \+\ gifts|skeleton\ voucher\ benefit\ \&\ treats|skeleton\ voucher\ benefits\ \&\ treats|skeleton\ voucher\ benefit\ \+\ treats|skeleton\ voucher\ benefits\ \+\ treats|〔skeleton\ voucher\ benefit〕|〔skeleton\ voucher\ benefits〕|『skeleton\ voucher\ benefit』|『skeleton\ voucher\ benefits』|skeleton\ voucher\ benefit_|skeleton\ voucher\ benefits_|skeleton\ voucher\ benefit>|skeleton\ voucher\ benefits>|our\ weekly\ skeleton\ voucher\ benefit|our\ weekly\ skeleton\ voucher\ benefits|our\ monthly\ skeleton\ voucher\ benefit|our\ monthly\ skeleton\ voucher\ benefits|skeleton\ voucher\ benefits\ of\ \$75|weekly\ skeleton\ voucher\ benefits\ package|skeleton\ voucher\ benefit\ for\ casual\ staff|skeleton\ voucher\ benefits\ for\ casual\ staff|skeleton\ voucher\ benefit\ for\ agency\ staff|skeleton\ voucher\ benefits\ for\ agency\ staff|skeleton\ voucher\ benefit\ for\ associates|skeleton\ voucher\ benefits\ for\ associates|skeleton\ voucher\ benefit\ for\ consultants|skeleton\ voucher\ benefits\ for\ consultants|skeleton\ voucher\ benefit\ for\ bar\ staff|skeleton\ voucher\ benefits\ for\ bar\ staff|skeleton\ voucher\ benefit\ for\ leadership|skeleton\ voucher\ benefits\ for\ leadership|skeleton\ voucher\ benefit\ for\ supervisors|skeleton\ voucher\ benefits\ for\ supervisors|skeleton\ voucher\ benefit\ of\ 200\ dollars|skeleton\ voucher\ benefits\ of\ 200\ dollars|skeleton\ voucher\ benefit\ for\ employees\ only|skeleton\ voucher\ benefits\ for\ employees\ only|skeleton\ voucher\ benefit\ up\ to\ \$50|skeleton\ voucher\ benefits\ up\ to\ \$50|skeleton\ voucher\ benefit\ \$50|skeleton\ voucher\ benefits\ \$50|skeleton\ voucher\ benefit\ \-\ free|skeleton\ voucher\ benefits\ \-\ free|skeleton\ voucher\ benefit\ starting\ now|skeleton\ voucher\ benefits\ starting\ now|unlimited\ skeleton\ voucher\ benefit|unlimited\ skeleton\ voucher\ benefits|unlimited\ skeleton\ voucher\ benefit\ program|full\ skeleton\ voucher\ benefit|full\ skeleton\ voucher\ benefits|full\ skeleton\ voucher\ benefit\ program|comprehensive\ skeleton\ voucher\ benefit|comprehensive\ skeleton\ voucher\ benefits|comprehensive\ skeleton\ voucher\ benefit\ program|onsite\ skeleton\ voucher\ benefit|onsite\ skeleton\ voucher\ benefits|onsite\ skeleton\ voucher\ benefit\ program|on\-site\ skeleton\ voucher\ benefit|on\-site\ skeleton\ voucher\ benefits|on\-site\ skeleton\ voucher\ benefit\ program|skeleton\ voucher\ benefit\ programme|skeleton\ voucher\ benefits\ programme|skeleton\ voucher\ benefit\ programmes|skeleton\ voucher\ benefit\ \(annual\)|skeleton\ voucher\ benefits\ \(annual\)|skeleton\ voucher\ benefit\ covered|skeleton\ voucher\ benefits\ covered|skeleton\ voucher\ benefit\ upon\ joining|skeleton\ voucher\ benefits\ upon\ joining|skeleton\ voucher\ benefit\ on\ joining|skeleton\ voucher\ benefit\ when\ you\ join|skeleton\ voucher\ benefit\ program:|skeleton\ voucher\ benefit\ program\?|skeleton\ voucher\ benefits\ program:|\*\*skeleton\ voucher\ benefit\ program\*\*|\*skeleton\ voucher\ benefit\ program\*|skeleton\ voucher\ benefit\ deals|skeleton\ voucher\ benefit\ offers|skeleton\ voucher\ benefits\ deals|skeleton\ voucher\ benefits\ offers|skeleton\ voucher\ benefit\ included\?|skeleton\ voucher\ benefits\ included\?|skeleton\ voucher\ benefit\ guaranteed|skeleton\ voucher\ benefits\ guaranteed|skeleton\ voucher\ benefit\ on\ us|skeleton\ voucher\ benefits\ on\ us|skeleton\ voucher\ benefit\ too|skeleton\ voucher\ benefits\ too|skeleton\ voucher\ benefit\ in\ pay|skeleton\ voucher\ benefits\ in\ pay|skeleton\ voucher\ benefit\ \(level\ 2\)|skeleton\ voucher\ benefits\ \(level\ 2\)|skeleton\ voucher\ benefit\ level\ 2|skeleton\ voucher\ benefits\ level\ 2|skeleton\ voucher\ benefit\ \(level\ 3\)|skeleton\ voucher\ benefit\ level\ 3|skeleton\ voucher\ benefit\ \(optional\)|skeleton\ voucher\ benefits\ \(optional\)|skeleton\ voucher\ benefit\ \(voluntary\)|skeleton\ voucher\ benefits\ \(voluntary\)|skeleton\ voucher\ benefit\ \(elective\)|skeleton\ voucher\ benefits\ \(elective\)|skeleton\ voucher\ benefit\ \(extra\)|skeleton\ voucher\ benefits\ \(extra\)|skeleton\ voucher\ benefit\ \(bonus\)|skeleton\ voucher\ benefits\ \(bonus\)|skeleton\ voucher\ benefit\ \(additional\)|skeleton\ voucher\ benefits\ \(additional\)|skeleton\ voucher\ benefit\ \(available\)|skeleton\ voucher\ benefits\ \(available\)|skeleton\ voucher\ benefit\ \(offered\)|skeleton\ voucher\ benefits\ \(offered\)|skeleton\ voucher\ benefit\ \(provided\)|skeleton\ voucher\ benefits\ \(provided\)|skeleton\ voucher\ benefit\ \(complimentary\)|skeleton\ voucher\ benefits\ \(complimentary\)|skeleton\ voucher\ benefit\ \(free\ of\ charge\)|skeleton\ voucher\ benefits\ \(free\ of\ charge\)|skeleton\ voucher\ benefit\ \(at\ no\ cost\)|skeleton\ voucher\ benefits\ \(at\ no\ cost\)|skeleton\ voucher\ benefit\ \(where\ applicable\)|skeleton\ voucher\ benefits\ \(where\ applicable\)|skeleton\ voucher\ benefit\ \(subject\ to\ availability\)|skeleton\ voucher\ benefits\ \(subject\ to\ availability\)|skeleton\ voucher\ benefit\ \(terms\ apply\)|skeleton\ voucher\ benefits\ \(terms\ apply\)|skeleton\ voucher\ benefit\ optional|skeleton\ voucher\ benefits\ optional|optional\ skeleton\ voucher\ benefit|optional\ skeleton\ voucher\ benefits|skeleton\ voucher\ optional\ benefit|skeleton\ voucher\ optional\ benefits|skeleton\ voucher\ benefit\ as\ an\ extra|skeleton\ voucher\ benefits\ as\ an\ extra|skeleton\ voucher\ benefit\ as\ a\ bonus|skeleton\ voucher\ benefits\ as\ a\ bonus|skeleton\ voucher\ benefit\ where\ applicable|skeleton\ voucher\ benefits\ where\ applicable|skeleton\ voucher\ benefit\ subject\ to\ availability|skeleton\ voucher\ benefits\ subject\ to\ availability|skeleton\ voucher\ benefit\ terms\ apply|skeleton\ voucher\ benefits\ terms\ apply|skeleton\ voucher\ benefit\ at\ no\ extra\ cost|skeleton\ voucher\ benefits\ at\ no\ extra\ cost|skeleton\ voucher\ benefit\ free\ of\ charge|skeleton\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
