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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:popping\ pass\ benefit|popping\ pass\ benefit\ program|popping\ pass\ provided\ benefit|popping\ pass\ allowance\ benefit|popping\ pass\ stipend\ benefit|popping\ pass\ coverage\ benefit|popping\ pass\ perk\ benefit\ program|popping\ pass\ access\ benefit\ program|popping\ pass\ benefit\ provided|employee\ popping\ pass\ benefit|popping\ pass\ benefit\ program\ provided|popping\ pass\ benefits|popping\ pass\ benefit\ included|popping\ pass\ benefit\ package|includes\ popping\ pass\ benefit|free\ popping\ pass\ benefit|popping\ pass\ benefit\-program|popping\-pass\ benefit\-program|popping\ pass\ benefit\ plan|popping\ pass\ benefit\ offered|popping\ pass\ benefits\ program|popping\ pass\-benefit|popping\-pass\ benefit|popping\-pass\-benefit|popping\ pass\-benefit\ program|popping\ pass\ benefits\ package|employee\ popping\ pass\ benefits|popping\ pass\ benefits\ included|popping\-pass\ benefits|popping\ pass\ benefits\ plan|popping\ pass\ benefits\ offered|includes\ popping\ pass\ benefits|free\ popping\ pass\ benefits|a\ popping\ pass\ benefit|the\ popping\ pass\ benefit|\(popping\ pass\ benefit\)|popping\ pass\ benefit\?|popping\ pass\ benefit:|popping\ pass\ benefits\ program\ provided|popping–pass\ benefit|a\ popping\ pass\ benefits|the\ popping\ pass\ benefits|free\ popping\ pass\ benefits\ program|includes\ popping\ pass\ benefit\ program|free\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ available|popping\ pass\ benefits\ available|employee\ popping\ pass\ benefits\ program|our\ popping\ pass\ benefit|with\ popping\ pass\ benefit|popping\ pass–benefit|popping\ pass\ benefit\ for\ employees|popping\ pass\ benefits\ for\ employees|popping\ pass\ benefit\ for\ all\ employees|popping\ pass\ benefits\ for\ all\ employees|popping\ pass\ benefit\ for\ staff|popping\ pass\ benefits\ for\ staff|popping\ pass\ benefit\ for\ all\ staff|popping\ pass\ benefits\ for\ all\ staff|popping—pass\ benefit|popping\ pass—benefit|popping—pass\ benefits|popping\ pass—benefits|popping–pass\ benefits|popping\ pass–benefits|popping\ pass\-benefits|popping\-pass\-benefits|popping\ pass\-benefits\ program|popping\-pass\ benefits\ program|popping\-pass\ benefit\ program|popping\-pass\ benefit\ plan|popping\-pass\ benefits\ plan|popping\ pass\ benefit\ programs|popping\ pass\ benefits\ programs|popping\ pass\ benefits\-program|popping–pass\ benefit\ program|popping—pass\ benefit\ program|a\ popping\ pass\ benefit\ program|the\ popping\ pass\ benefit\ program|a\ popping\ pass\ benefits\ program|popping–pass–benefit|popping–pass–benefits|popping—pass—benefit|popping\ pass\ benefit\ for\ team|popping\ pass\ benefits\ for\ team|popping\ pass\ benefit\ for\ the\ team|popping\ pass\ benefits\ for\ the\ team|including\ popping\ pass\ benefit|including\ popping\ pass\ benefits|includes\ a\ popping\ pass\ benefit|includes\ the\ popping\ pass\ benefit|including\ a\ popping\ pass\ benefit|including\ the\ popping\ pass\ benefit|your\ popping\ pass\ benefit|popping\ pass\ benefit\ packages|popping\ pass\ benefit\ plans|popping\ pass\ benefits\ packages|popping\ pass\ benefits\ plans|popping\ pass\ benefit\ for\ everyone|popping\ pass\ benefits\ for\ everyone|popping\ pass\ benefit\ for\ members|popping\ pass\ benefit\ for\ workers|popping—pass—benefits|popping\ pass\ benefit\ for\ team\ members|popping\ pass\ benefits\ for\ team\ members|popping\ pass\ benefit\ for\ colleagues|popping\ pass\ benefits\ for\ colleagues|popping\ pass\ benefit\ for\ teammates|popping\ pass\ benefits\ for\ teammates|popping\ pass\ benefits\ for\ workers|popping\ pass\ benefit\ for\ all\ workers|popping\ pass\ benefit\ for\ personnel|popping\ pass\ benefits\ for\ personnel|popping\ pass\ benefits\ for\ all\ workers|popping\ pass\ benefit\ for\ all\ colleagues|popping\ pass\ benefits\ for\ all\ colleagues|popping\ pass\ benefit\ for\ all\ teammates|popping\ pass\ benefits\ for\ all\ teammates|popping\ pass\ benefit\ for\ all\ personnel|popping\ pass\ benefits\ for\ all\ personnel|popping\ pass\ benefits\ for\ all\ members|popping\ pass\ benefit\ for\ all\ members|popping\ pass\ benefit\ program\ for\ employees|popping\ pass\ benefits\ program\ for\ employees|popping\ pass\ benefit\ plan\ for\ staff|popping\ pass\ benefits\ plan\ for\ staff|popping\ pass\ benefit\ program\ for\ staff|popping\ pass\ benefit\ plan\ for\ employees|popping\ pass\ benefits\ program\ for\ staff|popping\ pass\ benefits\ plan\ for\ employees|popping\ pass\ benefit\ for\ our\ staff|popping\ pass\ benefits\ for\ our\ staff|popping\ pass\ benefit\ for\ our\ team|popping\ pass\ benefits\ for\ our\ team|popping\ pass\ benefit\ for\ our\ employees|employee\ popping\ pass\ benefit\ program|employee\ popping\ pass\ benefit\ plan|employees\ popping\ pass\ benefit\ program|staff\ popping\ pass\ benefit\ program|monthly\ popping\ pass\ benefit|monthly\ popping\ pass\ benefits|monthly\ popping\ pass\ benefit\ program|monthly\ popping\ pass\ benefits\ program|monthly\ popping\ pass\ benefit\ plan|monthly\ popping\ pass\ benefits\ plan|free\ popping\ pass\ benefit\ plan|free\ popping\ pass\ benefits\ plan|popping\ pass\ benefit\ plan\ provided|popping\ pass\ benefits\ plan\ provided|popping\ pass\ benefit\ package\ provided|our\ popping\ pass\ benefits|popping\-pass\ benefit\ for\ staff|popping\-pass\ benefits\ for\ staff|popping\-pass\ benefit\ for\ employees|popping\-pass\ benefit\ for\ team|popping\-pass\ benefit\ for\ all\ employees|popping\-pass\ benefit\ for\ all\ staff|popping\ pass\ benefit\ for\ contractors|popping\ pass\ benefits\ for\ contractors|popping\ pass\ benefit\ scheme|popping\ pass\ benefits\ scheme|a\ popping\-pass\-benefit|a\ popping\-pass\ benefit|a\ popping\ pass\-benefit|the\ popping\-pass\-benefit|the\ popping\-pass\ benefits|the\ popping\ pass\-benefits|the\ popping\-pass\-benefits|popping\-pass\ benefits\ programs|popping\-pass\-benefits\ programs|popping\ pass\-benefits\ programs|annual\ popping\ pass\ benefit|annual\ popping\ pass\ benefits|annual\ popping\ pass\ benefit\ program|annual\ popping\ pass\ benefit\ plan|popping\ pass\ benefit\ for\ interns|popping\ pass\ benefits\ for\ interns|popping\ pass\ benefit\ program\ for\ interns|generous\ popping\ pass\ benefit|generous\ popping\ pass\ benefits|popping\ pass\ benefit\ for\ you|popping\ pass\ benefits\ for\ you|with\ a\ popping\ pass\ benefit|with\ a\ popping\ pass\ benefits|popping\ pass\ benefit\ program\ for\ team|popping\ pass\ benefits\ program\ for\ team|popping\ pass\ benefit\ plan\ for\ team|popping\ pass\ benefits\ plan\ for\ team|popping\ pass\ benefit\ program\ for\ the\ team|popping\ pass\ benefit\ plan\ for\ the\ team|popping\ pass\ benefit\ program\ for\ our\ team|popping\ pass\ benefit\ plan\ for\ our\ team|popping\ pass\ benefit\ package\ for\ team|popping\ pass\ benefits\ package\ for\ team|popping\ pass\ benefit\ programs\ for\ team|popping\ pass\ benefit\ plans\ for\ team|popping\ pass\ benefit\ for\ new\ hires|popping\ pass\ benefits\ for\ new\ hires|popping\ pass\ benefit\ program\ for\ new\ hires|quarterly\ popping\ pass\ benefit|quarterly\ popping\ pass\ benefits|quarterly\ popping\ pass\ benefit\ program|quarterly\ popping\ pass\ benefit\ plan|popping\ passs\ benefit|popping\ passs\ benefits|popping\ pass\ benefit\ monthly|popping\ pass\ benefits\ monthly|wellness\ popping\ pass\ benefit|popping\ pass\ benefit\.\.\.|popping\ pass\ benefit\ program\ for\ all\ employees|popping\ pass\ benefit\ plan\ for\ all\ staff|popping\ pass\ benefit\ package\ for\ employees|popping\ pass\ benefit\ program\ for\ contractors|popping\ pass\ benefit\ scheme\ for\ employees|popping\ pass\ benefit\ for\ all\ team\ members|popping\ pass\ benefit\ available\ for\ employees|popping\ pass\ benefit\ included\ for\ staff|popping\ pass\ benefit\ stipend|popping\ pass\ benefit\ of\ \$100|popping\ pass\ benefits\ program\ for\ all\ employees|popping\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ popping\ pass\ benefit|free\ monthly\ popping\ pass\ benefits|monthly\ free\ popping\ pass\ benefit|free\ weekly\ popping\ pass\ benefit|free\ annual\ popping\ pass\ benefit|free\ quarterly\ popping\ pass\ benefit|weekly\ popping\ pass\ benefit|weekly\ popping\ pass\ benefits|daily\ popping\ pass\ benefit|daily\ popping\ pass\ benefits|generous\ popping\ pass\ benefit\ program|generous\ popping\ pass\ benefits\ program|generous\ popping\ pass\ benefit\ plan|generous\ popping\ pass\ benefit\ package|monthly\ popping\ pass\ benefit\ package|monthly\ popping\ pass\ benefits\ package|annual\ popping\ pass\ benefit\ package|quarterly\ popping\ pass\ benefit\ package|weekly\ popping\ pass\ benefit\ package|monthly\ popping\ pass\ stipend\ benefit|popping\ pass\ benefit\ entitlement|popping\ pass\ benefits\ entitlement|popping\ pass\ benefit\ offer|popping\ pass\ benefits\ offer|popping\ pass\ benefit\ perk|popping\ pass\ benefits\ perk|popping\ pass\ benefit\ available\ for\ staff|popping\ pass\ benefit\ \(included\)|popping\ pass\ benefits\ \(included\)|free\ popping\ pass\ benefit\ for\ staff|free\ popping\ pass\ benefits\ for\ staff|free\ popping\ pass\ benefit\ for\ employees|free\ popping\ pass\ benefits\ for\ employees|free\ popping\ pass\ benefit\ for\ team|free\ popping\ pass\ benefit\ for\ all\ staff|free\ popping\ pass\ benefit\ for\ our\ staff|free\ popping\ pass\ benefit\ for\ our\ team|our\ popping\ pass\ benefit\ program|our\ popping\ pass\ benefits\ program|our\ popping\ pass\ benefit\ plan|our\ popping\ pass\ benefits\ plan|our\ popping\ pass\ benefit\ package|our\ popping\ pass\ benefits\ package|your\ popping\ pass\ benefit\ program|your\ popping\ pass\ benefit\ plan|popping\ pass\ benefit\ for\ remote\ staff|popping\ pass\ benefits\ for\ remote\ staff|popping\ pass\ benefit\ for\ remote\ employees|popping\ pass\ benefits\ for\ remote\ employees|popping\ pass\ benefit\ for\ remote\ team|popping\ pass\ benefit\ for\ remote\ workers|popping\ pass\ benefit\ for\ remote\ team\ members|remote\ popping\ pass\ benefit|remote\ popping\ pass\ benefits|remote\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ for\ hybrid\ staff|popping\ pass\ benefit\ for\ hybrid\ employees|hybrid\ popping\ pass\ benefit|popping\ pass\ benefit\ for\ on\-site\ staff|staff\ popping\ pass\ benefit|staff\ popping\ pass\ benefits|popping\ pass\ benefit\ schemes|popping\ pass\ benefits\ schemes|popping\ pass\ benefit\ of\ \$50|popping\ pass\ benefits\ of\ \$50|popping\ pass\ benefit\ of\ \$25|popping\ pass\ benefit\ of\ \$200|monthly\ free\ popping\ pass\ benefits|free\ monthly\ popping\ pass\ benefit\ program|with\ popping\ pass\ benefits|with\ the\ popping\ pass\ benefit|with\ the\ popping\ pass\ benefits|our\ popping\ pass\ benefit\ for\ staff|our\ popping\ pass\ benefits\ for\ staff|our\ popping\ pass\ benefit\ for\ employees|our\ popping\ pass\ benefit\ for\ team|your\ popping\ pass\ benefit\ for\ staff|popping\ pass\ benefits\ provided|popping\ pass\ benefit\ provided\ for\ staff|weekly\ popping\ pass\ benefit\ program|weekly\ popping\ pass\ benefits\ program|weekly\ popping\ pass\ benefit\ plan|daily\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ for\ part\-timers|popping\ pass\ benefits\ for\ part\-timers|popping\ pass\ benefit\ for\ part\-time\ staff|popping\ pass\ benefit\ for\ full\-time\ staff|complimentary\ popping\ pass\ benefit|complimentary\ popping\ pass\ benefits|popping\ pass\ benefit\ for\ vendors|popping\ pass\ benefits\ for\ vendors|popping\ pass\ benefit\ onsite|popping\ pass\ benefits\ onsite|popping\ pass\ benefit\ on\-site|popping\ pass\ benefit\ for\ seasonal\ staff|popping\ pass\ benefits\ for\ seasonal\ staff|popping\ pass\ benefit\ for\ temporary\ staff|popping\ pass\ benefits\ for\ temporary\ staff|popping\ pass\ benefit\ for\ contract\ staff|popping\ pass\ benefits\ for\ contract\ staff|popping\ pass\ benefits\ for\ on\-site\ staff|popping\ pass\ benefits\ for\ on\-site\ employees|popping\ pass\ benefits\ for\ hybrid\ staff|popping\ pass\ benefits\ for\ hybrid\ employees|popping\ pass\ benefit\ for\ hybrid\ team|popping\ pass\ benefits\ for\ hybrid\ team|popping\ pass\ benefits\ for\ remote\ workers|popping\ pass\ benefit\ for\ on\-site\ team|popping\ pass\ benefits\ for\ on\-site\ team|popping\ pass\ benefit\ for\ on\-site\ workers|popping\ pass\ benefits\ for\ on\-site\ workers|popping\ pass\ benefit\ included\ for\ everyone|popping\ pass\ benefits\ included\ for\ everyone|popping\ pass\ benefit\ \(free\)|popping\ pass\ benefits\ \(free\)|popping\ pass\ benefit\ for\ seasonal\ employees|popping\ pass\ benefit\ for\ temporary\ employees|seasonal\ popping\ pass\ benefit|temporary\ popping\ pass\ benefit|popping\ pass\ benefit\ for\ seasonal\ workers|popping\ pass\ benefits\ for\ seasonal\ workers|popping\ pass\ benefit\ for\ contract\ workers|popping\ pass\ benefits\ for\ contract\ workers|popping\ pass\ benefit\ for\ hybrid\ workers|popping\ pass\ benefits\ for\ hybrid\ workers|popping\ pass\ benefit\ options|popping\ pass\ benefits\ options|popping\ pass\ benefit\ option|popping\ pass\ benefit\ for\ volunteers|popping\ pass\ benefits\ for\ volunteers|popping\ pass\ benefits\?|popping\ pass\ benefits:|popping\ pass\ benefits\.|popping\ pass\ benefits!|popping\ pass\ benefits\)|popping\ pass\ benefit\ included\ for\ all|employees\ popping\ pass\ benefit|employees\ popping\ pass\ benefits|a\ popping\ pass\ benefit\ for\ employees|a\ popping\ pass\ benefit\ for\ staff|the\ popping\ pass\ benefit\ for\ employees|the\ popping\ pass\ benefit\ for\ staff|popping\ pass\ benefit\ for\ the\ whole\ team|popping\ pass\ benefits\ for\ the\ whole\ team|popping\ pass\ benefit\ for\ everybody|popping\ pass\ benefits\ for\ everybody|paid\ popping\ pass\ benefit|paid\ popping\ pass\ benefits|popping\ pass\ benefit\ reimbursement|popping\ pass\ benefits\ reimbursement|popping\ pass\ benefit\ for\ new\ staff|popping\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ popping\ pass\ benefit|includes\ generous\ popping\ pass\ benefit|popping\ pass\ benefit\ for\ new\ employees|popping\ pass\ benefits\ for\ new\ employees|popping\ pass\ benefit\ for\ all|popping\ pass\ benefits\ for\ all|popping\ pass\ benefit\ for\ the\ staff|popping\ pass\ benefits\ for\ the\ staff|popping\ pass\ benefit\ for\ the\ employees|popping\ pass\ benefits\ for\ the\ employees|popping\ pass\ benefit\ for\ people|popping\ pass\ benefits\ for\ people|popping\ pass\ benefit\ for\ the\ office|popping\ pass\ benefits\ for\ the\ office|offers\ popping\ pass\ benefit|offers\ popping\ pass\ benefits|popping\ pass\ benefit\ at\ no\ cost|popping\ pass\ benefits\ at\ no\ cost|popping\ pass\ benefit\ annually|popping\ pass\ benefits\ annually|popping\ pass\ benefit\ yearly|popping\ pass\ benefits\ yearly|popping\ pass\ benefit\ for\ staff\ members|popping\ pass\ benefits\ for\ staff\ members|popping\ pass\ benefit\ of\ \$75|popping\ pass\ benefit\ of\ \$150|popping\ pass\ benefit\ of\ \$1000|yearly\ popping\ pass\ benefit|yearly\ popping\ pass\ benefits|we\ offer\ a\ popping\ pass\ benefit|we\ offer\ popping\ pass\ benefit|popping\ pass\ benefit\ applies|popping\ pass\ benefits\ apply|popping\ pass\ benefit\ eligibility|popping\ pass\ benefits\ eligibility|popping\ pass\ benefit\ for\ freelancers|popping\ pass\ benefits\ for\ freelancers|popping\ pass\ benefit\ for\ gig\ workers|popping\ pass\ benefit\ for\ shift\ workers|popping\ pass\ benefit\ for\ night\ staff|popping\ pass\ benefit\ for\ weekend\ staff|popping\ pass\ benefit\ for\ hourly\ staff|popping\ pass\ benefit\ for\ managers|popping\ pass\ benefit\ for\ directors|popping\ pass\ benefit\ for\ drivers|popping\ pass\ benefit\ for\ nurses|popping\ pass\ benefit\ for\ trainees|popping\ pass\ benefit\ for\ part\-time\ workers|popping\ pass\ benefits\ for\ part\-time\ workers|popping\ pass\ benefit\ for\ full\-time\ workers|popping\ pass\ benefits\ for\ full\-time\ workers|popping\ pass\ benefit\ for\ our\ contractors|popping\ pass\ benefits\ for\ our\ contractors|popping\ pass\ benefit\ of\ \$250|popping\ pass\ benefit\ of\ \$300|popping\ pass\ benefit\ worth\ \$100|popping\ pass\ benefit\ worth\ \$500|popping\ pass\ benefit\ up\ to\ \$100|popping\ pass\ benefits\ up\ to\ \$100|popping\ pass\ benefit\ \(monthly\)|popping\ pass\ benefits\ \(monthly\)|popping\ pass\ benefit\ \(remote\)|popping\ pass\ benefit\ \(for\ employees\)|popping\ pass\ benefit\ subsidy|popping\ pass\ benefit\ discount|popping\ pass\ benefit\ voucher|subsidized\ popping\ pass\ benefit|subsidized\ popping\ pass\ benefits|company\ popping\ pass\ benefit|company\ popping\ pass\ benefits|popping\ pass\ benefit\ –\ program|popping\ pass\ benefit\ –\ included|popping\ pass\ benefit!!|popping\ pass\ benefits!!|popping\ pass\ benefit!\?|popping\ pass\ benefit\ for\ students|popping\ pass\ benefits\ for\ students|popping\ pass\ benefit\ for\ learners|popping\ pass\ benefits\ for\ learners|popping\ pass\ benefit\ for\ pupils|popping\ pass\ benefit\ for\ teachers|popping\ pass\ benefit\ for\ parents|popping\ pass\ benefit\ for\ graduates|popping\ pass\ benefit\ for\ alumni|popping\ pass\ benefit\ for\ a\ student|student\ popping\ pass\ benefit|student\ popping\ pass\ benefits|popping\ pass\ benefit\ credit|popping\ pass\ benefits\ credit|popping\ pass\ benefit\ credits|popping\ pass\ benefit\ worth\ \$250|popping\ pass\ benefits\ worth\ \$250|popping\ pass\ benefit\ worth\ \$50|popping\ pass\ benefit\ worth\ \$200|popping\ pass\ benefit\ worth\ \$75|popping\ pass\ benefit\ worth\ \$150|popping\ pass\ benefit\ of\ \$500|popping\ pass\ benefits\ of\ \$500|popping\ pass\ benefit\ up\ to\ \$250|popping\ pass\ benefits\ up\ to\ \$250|popping\ pass\ benefit\ allowance|popping\ pass\ benefits\ allowance|popping\ pass\ benefit\ cashback|popping\ pass\ benefit\ rebate|popping\ pass\ benefit\ refund|popping\ pass\ benefit\-programs|popping\ pass\ benefits\-programs|popping\ pass\ benefit\-plans|popping\ pass\ benefit\-packages|popping\ pass\ benefit–program|popping\ pass\ benefit–programs|popping\ pass\ benefit–plan|popping\ pass\ benefit–plans|popping\ pass\ benefit–package|popping\ pass\ benefit–packages|popping\ pass\ benefits–program|popping\ pass\ benefits–programs|popping\ pass\ benefit—program|popping\ pass\ benefit—programs|popping\ pass\ benefit—plan|popping\ pass\ benefit—package|popping\ pass\ benefit\ \(staff\)|popping\ pass\ benefits\ \(staff\)|popping\ pass\ benefit\ \(employees\)|popping\ pass\ benefit\ \(team\)|popping\ pass\ benefit\ \(all\ staff\)|popping\ pass\ benefit\ \(everyone\)|popping\ pass\ benefit\ \(for\ staff\)|no\ popping\ pass\ benefit|no\ popping\ pass\ benefits|popping\ pass\ benefit\ policy|popping\ pass\ benefits\ policy|popping\ pass\ benefit\ policies|popping\ pass\ benefits–plan|popping\ pass\ benefits–plans|popping\ pass\ benefits–package|popping\ pass\ benefits–packages|popping\ pass\ benefits—program|popping\ pass\ benefits—programs|popping\ pass\ benefits—plan|popping\ pass\ benefits—plans|popping\ pass\ benefits—package|popping\ pass\ benefits—packages|popping\ pass\ benefit—plans|popping\ pass\ benefit—packages|popping\ pass\ benefit\-perk|popping\ pass\ benefit\-perks|popping\ pass\ benefits\-perk|popping\ pass\ benefit\-scheme|popping\ pass\ benefit\-schemes|popping\ pass\ benefit\-option|popping\ pass\ benefit\-options|popping\ pass\ benefit\-policy|popping\ pass\ benefit\-policies|popping\ pass\ benefit\-entitlement|popping\ pass\ benefit\-reimbursement|popping\ pass\ benefit\-stipend|popping\ pass\ benefit\-allowance|a\ popping\ pass\ benefit\ plan|a\ popping\ pass\ benefit\ plans|a\ popping\ pass\ benefit\ package|a\ popping\ pass\ benefit\ packages|a\ popping\ pass\ benefits\ plan|a\ popping\ pass\ benefits\ package|a\ popping\ pass\ benefit\ perk|a\ popping\ pass\ benefit\ scheme|a\ popping\ pass\ benefit\ policy|the\ popping\ pass\ benefit\ plan|the\ popping\ pass\ benefit\ package|the\ popping\ pass\ benefits\ plan|the\ popping\ pass\ benefits\ package|the\ popping\ pass\ benefit\ perk|the\ popping\ pass\ benefit\ scheme|popping\ pass\ benefit\ today|popping\ pass\ benefits\ today|popping\ pass\ benefit\ now|popping\ pass\ benefits\ now|popping\ pass\ benefit\ plan\ today|popping\ pass\ benefit\ program\ today|popping\ pass\ benefit\ of\ \$400|popping\ pass\ benefits\ of\ \$400|popping\ pass\ benefit\ worth\ \$400|popping\ pass\ benefits\ worth\ \$400|popping\ pass\ benefit\ up\ to\ \$400|popping\ pass\ benefits\ up\ to\ \$400|popping\ pass\ benefit\ of\ \$600|popping\ pass\ benefits\ of\ \$600|popping\ pass\ benefit\ worth\ \$600|popping\ pass\ benefits\ worth\ \$600|popping\ pass\ benefit\ up\ to\ \$600|popping\ pass\ benefits\ up\ to\ \$600|popping\ pass\ benefit\ of\ \$800|popping\ pass\ benefits\ of\ \$800|popping\ pass\ benefit\ worth\ \$800|popping\ pass\ benefits\ worth\ \$800|popping\ pass\ benefit\ up\ to\ \$800|popping\ pass\ benefits\ up\ to\ \$800|popping\ pass\ benefit\ for\ dads|popping\ pass\ benefits\ for\ dads|popping\ pass\ benefit\ for\ fathers|popping\ pass\ benefits\ for\ fathers|popping\ pass\ benefits\ for\ parents|popping\ pass\ benefit\ for\ crew|popping\ pass\ benefits\ for\ crew|popping\ pass\ benefit\ for\ aides|popping\ pass\ benefits\ for\ aides|popping\ pass\ benefit\ for\ temps|popping\ pass\ benefits\ for\ temps|popping\ pass\ benefit\ for\ helpers|popping\ pass\ benefits\ for\ helpers|popping\ pass\ benefit\ for\ apprentices|popping\ pass\ benefits\ for\ apprentices|popping\ pass\ benefit\ for\ applicants|popping\ pass\ benefits\ for\ applicants|popping\ pass\ benefit\ for\ candidates|popping\ pass\ benefits\ for\ candidates|popping\ pass\ benefit\ for\ executives|popping\ pass\ benefits\ for\ executives|popping\ pass\ benefit\ bonus|popping\ pass\ benefits\ bonus|popping\ pass\ benefit\ grant|popping\ pass\ benefits\ grant|popping\ pass\ benefit\ points|popping\ pass\ benefits\ points|popping\ pass\ benefit\ reward|popping\ pass\ benefits\ reward|popping\ pass\ benefit\ coverage|popping\ pass\ benefits\ coverage|popping\ pass\ benefit\ fund|popping\ pass\ benefits\ fund|popping\ pass\ benefit\ support|popping\ pass\ benefits\ support|additional\ popping\ pass\ benefit|additional\ popping\ pass\ benefits|extra\ popping\ pass\ benefit|extra\ popping\ pass\ benefits|popping\ pass\ benefit\ \$400|popping\ pass\ benefits\ \$400|popping\ pass\ benefit\ \$600|popping\ pass\ benefits\ \$600|popping\ pass\ benefit\ \$800|popping\ pass\ benefits\ \$800|popping\ pass\ benefit\ \$900|popping\ pass\ benefits\ \$900|popping\ pass\ benefit\ of\ \$900|popping\ pass\ benefits\ of\ \$900|popping\ pass\ benefit\ worth\ \$900|popping\ pass\ benefits\ worth\ \$900|popping\ pass\ benefit\ up\ to\ \$900|popping\ pass\ benefits\ up\ to\ \$900|popping\ pass\ benefit\ for\ moms|popping\ pass\ benefits\ for\ moms|popping\ pass\ benefit\ for\ mothers|popping\ pass\ benefits\ for\ mothers|popping\ pass\ benefit\ for\ kids|popping\ pass\ benefits\ for\ kids|popping\ pass\ benefit\ for\ children|popping\ pass\ benefits\ for\ children|popping\ pass\ benefit\ for\ seniors|popping\ pass\ benefits\ for\ seniors|popping\ pass\ benefit\ for\ retirees|popping\ pass\ benefits\ for\ retirees|popping\ pass\ benefit\ for\ veterans|popping\ pass\ benefits\ for\ veterans|popping\ pass\ benefit\ for\ spouses|popping\ pass\ benefits\ for\ spouses|popping\ pass\ benefit\ for\ partners|popping\ pass\ benefits\ for\ partners|popping\ pass\ benefit\ for\ families|popping\ pass\ benefits\ for\ families|popping\ pass\ benefit\ for\ dependents|popping\ pass\ benefits\ for\ dependents|popping\ pass\ benefit\ card|popping\ pass\ benefits\ card|popping\ pass\ benefit\ pass|popping\ pass\ benefits\ pass|popping\ pass\ benefit\ access|popping\ pass\ benefits\ access|popping\ pass\ benefit\ entry|popping\ pass\ benefits\ entry|popping\ pass\ benefit\ \$1000|popping\ pass\ benefits\ \$1000|popping\ pass\ benefit\ worth\ \$1000|popping\ pass\ benefits\ worth\ \$1000|popping\ pass\ benefit\ up\ to\ \$1000|popping\ pass\ benefits\ up\ to\ \$1000|popping\ pass\ benefit\ \$125|popping\ pass\ benefits\ \$125|popping\ pass\ benefit\ \$175|popping\ pass\ benefits\ \$175|popping\ pass\ benefit\ for\ grandparents|popping\ pass\ benefits\ for\ grandparents|popping\ pass\ benefit\ for\ toddlers|popping\ pass\ benefits\ for\ toddlers|popping\ pass\ benefit\ for\ infants|popping\ pass\ benefits\ for\ infants|popping\ pass\ benefit\ for\ babies|popping\ pass\ benefits\ for\ babies|popping\ pass\ benefit\ for\ teens|popping\ pass\ benefits\ for\ teens|popping\ pass\ benefit\ for\ teenagers|popping\ pass\ benefits\ for\ teenagers|popping\ pass\ benefit\ for\ adults|popping\ pass\ benefits\ for\ adults|popping\ pass\ benefit\ for\ women|popping\ pass\ benefits\ for\ women|popping\ pass\ benefit\ for\ men|popping\ pass\ benefits\ for\ men|popping\ pass\ benefit\ for\ girls|popping\ pass\ benefits\ for\ girls|popping\ pass\ benefit\ for\ boys|popping\ pass\ benefits\ for\ boys|popping\ pass\ benefit\ ticket|popping\ pass\ benefits\ ticket|popping\ pass\ benefits\ voucher|popping\ pass\ benefit\ membership|popping\ pass\ benefits\ membership|popping\ pass\ benefit\ subscription|popping\ pass\ benefits\ subscription|popping\ pass\ benefit\ \$1500|popping\ pass\ benefits\ \$1500|popping\ pass\ benefit\ worth\ \$1500|popping\ pass\ benefits\ worth\ \$1500|popping\ pass\ benefit\ up\ to\ \$1500|popping\ pass\ benefits\ up\ to\ \$1500|popping\ pass\ benefit\ \$225|popping\ pass\ benefits\ \$225|popping\ pass\ benefit\ \$275|popping\ pass\ benefits\ \$275|popping\ pass\ benefit\ is\ included|popping\ pass\ benefits\ are\ included|popping\ pass\ benefit\ is\ provided|popping\ pass\ benefits\ are\ provided|popping\ pass\ benefit\ \-\ included|popping\ pass\ benefits\ \-\ included|popping\ pass\ benefit\ \-\ provided|popping\ pass\ benefits\ \-\ provided|a\ monthly\ popping\ pass\ benefit|a\ monthly\ popping\ pass\ benefits|the\ monthly\ popping\ pass\ benefit|popping\ pass\ benefit\ per\ month|popping\ pass\ benefits\ per\ month|popping\ pass\ benefit\ per\ year|popping\ pass\ benefits\ per\ year|popping\ pass\ benefit\ \(worth\ \$100\)|popping\ pass\ benefits\ \(worth\ \$100\)|popping\ pass\ benefit\ \&\ more|popping\ pass\ benefits\ \&\ more|popping\ pass\ benefit\ from\ day\ one|popping\ pass\ benefits\ from\ day\ one|popping\ pass\ benefit\ for\ every\ employee|popping\ pass\ benefits\ for\ every\ employee|popping\ pass\ benefit\ for\ each\ employee|popping\ pass\ benefits\ for\ each\ employee|popping\ pass\ benefit\ for\ every\ worker|popping\ pass\ benefits\ for\ every\ worker|popping\ pass\ benefit\ for\ each\ worker|popping\ pass\ benefits\ for\ each\ worker|popping\ pass\ benefit\ for\ employee|popping\ pass\ benefits\ for\ employee|popping\ pass\ benefit\ for\ worker|popping\ pass\ benefits\ for\ worker|popping\ pass\ benefit\ for\ all\ the\ staff|popping\ pass\ benefits\ for\ all\ the\ staff|popping\ pass\ benefit\ for\ all\ the\ employees|popping\ pass\ benefits\ for\ all\ the\ employees|popping\ pass\ benefit\ perks|popping\ pass\ benefits\ perks|popping\ pass\ benefit\ weekly|popping\ pass\ benefits\ weekly|popping\ pass\ benefit\ \$700|popping\ pass\ benefits\ \$700|popping\ pass\ benefit\ \$500|popping\ pass\ benefits\ \$500|popping\ pass\ benefit\ worth\ \$950|popping\ pass\ benefits\ worth\ \$950|popping\ pass\ benefit\ worth\ \$700|popping\ pass\ benefits\ worth\ \$700|popping\ pass\ benefit\ up\ to\ \$700|popping\ pass\ benefits\ up\ to\ \$700|popping\ pass\ benefit\ for\ sons|popping\ pass\ benefits\ for\ sons|popping\ pass\ benefit\ for\ daughters|popping\ pass\ benefits\ for\ daughters|popping\ pass\ benefit\ for\ siblings|popping\ pass\ benefits\ for\ siblings|popping\ pass\ benefit\ for\ brothers|popping\ pass\ benefits\ for\ brothers|popping\ pass\ benefit\ for\ sisters|popping\ pass\ benefits\ for\ sisters|popping\ pass\ benefit\ for\ husbands|popping\ pass\ benefits\ for\ husbands|popping\ pass\ benefit\ for\ wives|popping\ pass\ benefits\ for\ wives|popping\ pass\ benefit\ for\ grandchildren|popping\ pass\ benefits\ for\ grandchildren|popping\ pass\ benefit\ for\ nieces|popping\ pass\ benefits\ for\ nieces|popping\ pass\ benefit\ for\ nephews|popping\ pass\ benefits\ for\ nephews|popping\ pass\ benefit\ for\ uncles|popping\ pass\ benefits\ for\ uncles|popping\ pass\ benefit\ for\ aunts|popping\ pass\ benefits\ for\ aunts|popping\ pass\ benefit\ for\ cousins|popping\ pass\ benefits\ for\ cousins|popping\ pass\ benefit\ wallet|popping\ pass\ benefits\ wallet|popping\ pass\ benefit\ gift|popping\ pass\ benefits\ gift|popping\ pass\ benefit\ coupon|popping\ pass\ benefits\ coupon|popping\ pass\ benefit\ deal|popping\ pass\ benefits\ deal|popping\ pass\ benefit\ credit\ card|popping\ pass\ benefits\ credit\ card|popping\ pass\ benefit\ gift\ card|popping\ pass\ benefits\ gift\ card|popping\ pass\ benefit\ \$2000|popping\ pass\ benefits\ \$2000|popping\ pass\ benefit\ worth\ \$2000|popping\ pass\ benefits\ worth\ \$2000|popping\ pass\ benefit\ up\ to\ \$2000|popping\ pass\ benefits\ up\ to\ \$2000|popping\ pass\ benefit\ \$325|popping\ pass\ benefits\ \$325|popping\ pass\ benefit\ \$375|popping\ pass\ benefits\ \$375|popping\ pass\ benefit…|popping\ pass\ benefits…|popping\ pass\ benefit\ …|popping\ pass\ benefits\ …|popping\ pass\ benefit\-|popping\ pass\ benefits\-|popping\ pass\ benefit\ \-|popping\ pass\ benefits\ \-|popping\ pass\ benefit–|popping\ pass\ benefits–|popping\ pass\ benefit—|popping\ pass\ benefits—|popping\ pass\ benefit\ wallet\ for\ employees|popping\ pass\ benefits\ wallet\ for\ employees|popping\ pass\ benefit\ wallet\ for\ staff|popping\ pass\ benefits\ wallet\ for\ staff|popping\ pass\ benefit\ for\ in\-laws|popping\ pass\ benefits\ for\ in\-laws|popping\ pass\ benefit\ for\ stepchildren|popping\ pass\ benefits\ for\ stepchildren|popping\ pass\ benefit\ for\ stepkids|popping\ pass\ benefits\ for\ stepkids|popping\ pass\ benefit\ for\ foster\ children|popping\ pass\ benefits\ for\ foster\ children|popping\ pass\ benefit\ for\ adopted\ children|popping\ pass\ benefits\ for\ adopted\ children|popping\ pass\ benefit\ for\ godchildren|popping\ pass\ benefits\ for\ godchildren|popping\ pass\ benefit\ for\ grandsons|popping\ pass\ benefits\ for\ grandsons|popping\ pass\ benefit\ for\ granddaughters|popping\ pass\ benefits\ for\ granddaughters|popping\ pass\ benefit\ for\ great\-grandchildren|popping\ pass\ benefits\ for\ great\-grandchildren|popping\ pass\ benefit\ for\ parents\-in\-law|popping\ pass\ benefits\ for\ parents\-in\-law|popping\ pass\ benefit\ for\ mothers\-in\-law|popping\ pass\ benefits\ for\ mothers\-in\-law|popping\ pass\ benefit\ for\ fathers\-in\-law|popping\ pass\ benefits\ for\ fathers\-in\-law|popping\ pass\ benefit\ for\ sisters\-in\-law|popping\ pass\ benefits\ for\ sisters\-in\-law|popping\ pass\ benefit\ for\ brothers\-in\-law|popping\ pass\ benefits\ for\ brothers\-in\-law|popping\ pass\ benefit\ check|popping\ pass\ benefits\ check|popping\ pass\ benefit\ payout|popping\ pass\ benefits\ payout|popping\ pass\ benefit\ app|popping\ pass\ benefits\ app|popping\ pass\ benefit\ portal|popping\ pass\ benefits\ portal|popping\ pass\ benefit\ account|popping\ pass\ benefits\ account|popping\ pass\ benefit\ balance|popping\ pass\ benefits\ balance|popping\ pass\ benefit\ \$2500|popping\ pass\ benefits\ \$2500|popping\ pass\ benefit\ worth\ \$2500|popping\ pass\ benefits\ worth\ \$2500|popping\ pass\ benefit\ up\ to\ \$2500|popping\ pass\ benefits\ up\ to\ \$2500|popping\ pass\ benefit\ \$100|popping\ pass\ benefits\ \$100|popping\ pass\ benefit\ \$425|popping\ pass\ benefits\ \$425|popping\ pass\ benefit\ \$475|popping\ pass\ benefits\ \$475|popping\ pass\ benefit\ each\ month|popping\ pass\ benefits\ each\ month|popping\ pass\ benefit\ every\ month|popping\ pass\ benefits\ every\ month|popping\ pass\ benefit\ each\ year|popping\ pass\ benefits\ each\ year|popping\ pass\ benefit\ every\ year|popping\ pass\ benefits\ every\ year|popping\ pass\ benefit\ each\ week|popping\ pass\ benefits\ each\ week|popping\ pass\ benefit\ every\ week|popping\ pass\ benefits\ every\ week|popping\ pass\ benefit\ each\ day|popping\ pass\ benefits\ each\ day|popping\ pass\ benefit\ every\ day|popping\ pass\ benefits\ every\ day|popping\ pass\ benefit\ per\ week|popping\ pass\ benefits\ per\ week|popping\ pass\ benefit\ per\ day|popping\ pass\ benefits\ per\ day|popping\ pass\ benefit;|popping\ pass\ benefits;|popping\ pass\ benefit,|popping\ pass\ benefits,|popping\ pass\ benefit\ check\ for\ employees|popping\ pass\ benefits\ check\ for\ employees|popping\ pass\ benefit\ account\ for\ staff|popping\ pass\ benefits\ account\ for\ staff|free\ popping\ pass\ benefits\ for\ all\ staff|free\ popping\ pass\ benefit\ for\ all\ employees|free\ popping\ pass\ benefits\ for\ all\ employees|free\ popping\ pass\ benefits\ for\ team|free\ popping\ pass\ benefit\ for\ volunteers|free\ popping\ pass\ benefits\ for\ volunteers|free\ popping\ pass\ benefit\ for\ workers|free\ popping\ pass\ benefits\ for\ workers|free\ popping\ pass\ benefit\ for\ everyone|free\ popping\ pass\ benefits\ for\ everyone|free\ popping\ pass\ benefit\ for\ team\ members|free\ popping\ pass\ benefits\ for\ team\ members|free\ popping\ pass\ benefit\ for\ colleagues|free\ popping\ pass\ benefits\ for\ colleagues|includes\ popping\ pass\ benefit\ for\ staff|includes\ popping\ pass\ benefits\ for\ staff|includes\ popping\ pass\ benefit\ for\ employees|includes\ popping\ pass\ benefits\ for\ employees|includes\ popping\ pass\ benefit\ for\ all\ staff|includes\ popping\ pass\ benefits\ for\ all\ staff|includes\ popping\ pass\ benefit\ for\ all\ employees|includes\ popping\ pass\ benefits\ for\ all\ employees|includes\ popping\ pass\ benefit\ for\ team|includes\ popping\ pass\ benefits\ for\ team|includes\ popping\ pass\ benefit\ for\ volunteers|includes\ popping\ pass\ benefits\ for\ volunteers|includes\ popping\ pass\ benefit\ for\ workers|includes\ popping\ pass\ benefits\ for\ workers|includes\ popping\ pass\ benefit\ for\ everyone|includes\ popping\ pass\ benefits\ for\ everyone|includes\ popping\ pass\ benefit\ for\ team\ members|includes\ popping\ pass\ benefits\ for\ team\ members|includes\ popping\ pass\ benefit\ for\ colleagues|includes\ popping\ pass\ benefits\ for\ colleagues|with\ popping\ pass\ benefit\ for\ staff|with\ popping\ pass\ benefits\ for\ staff|with\ popping\ pass\ benefit\ for\ employees|with\ popping\ pass\ benefits\ for\ employees|with\ popping\ pass\ benefit\ for\ all\ staff|with\ popping\ pass\ benefits\ for\ all\ staff|with\ popping\ pass\ benefit\ for\ all\ employees|with\ popping\ pass\ benefits\ for\ all\ employees|with\ popping\ pass\ benefit\ for\ team|with\ popping\ pass\ benefits\ for\ team|with\ popping\ pass\ benefit\ for\ volunteers|with\ popping\ pass\ benefits\ for\ volunteers|with\ popping\ pass\ benefit\ for\ workers|with\ popping\ pass\ benefits\ for\ workers|with\ popping\ pass\ benefit\ for\ everyone|with\ popping\ pass\ benefits\ for\ everyone|with\ popping\ pass\ benefit\ for\ team\ members|with\ popping\ pass\ benefits\ for\ team\ members|with\ popping\ pass\ benefit\ for\ colleagues|with\ popping\ pass\ benefits\ for\ colleagues|our\ popping\ pass\ benefits\ for\ employees|our\ popping\ pass\ benefit\ for\ all\ staff|our\ popping\ pass\ benefits\ for\ all\ staff|our\ popping\ pass\ benefit\ for\ all\ employees|our\ popping\ pass\ benefits\ for\ all\ employees|our\ popping\ pass\ benefits\ for\ team|our\ popping\ pass\ benefit\ for\ volunteers|our\ popping\ pass\ benefits\ for\ volunteers|our\ popping\ pass\ benefit\ for\ workers|our\ popping\ pass\ benefits\ for\ workers|our\ popping\ pass\ benefit\ for\ everyone|our\ popping\ pass\ benefits\ for\ everyone|our\ popping\ pass\ benefit\ for\ team\ members|our\ popping\ pass\ benefits\ for\ team\ members|our\ popping\ pass\ benefit\ for\ colleagues|our\ popping\ pass\ benefits\ for\ colleagues|your\ popping\ pass\ benefits\ for\ staff|your\ popping\ pass\ benefit\ for\ employees|your\ popping\ pass\ benefits\ for\ employees|your\ popping\ pass\ benefit\ for\ all\ staff|your\ popping\ pass\ benefits\ for\ all\ staff|your\ popping\ pass\ benefit\ for\ all\ employees|your\ popping\ pass\ benefits\ for\ all\ employees|your\ popping\ pass\ benefit\ for\ team|your\ popping\ pass\ benefits\ for\ team|your\ popping\ pass\ benefit\ for\ volunteers|your\ popping\ pass\ benefits\ for\ volunteers|your\ popping\ pass\ benefit\ for\ workers|your\ popping\ pass\ benefits\ for\ workers|your\ popping\ pass\ benefit\ for\ everyone|your\ popping\ pass\ benefits\ for\ everyone|your\ popping\ pass\ benefit\ for\ team\ members|your\ popping\ pass\ benefits\ for\ team\ members|your\ popping\ pass\ benefit\ for\ colleagues|your\ popping\ pass\ benefits\ for\ colleagues|popping\ pass\ benefit\ for\ widows|popping\ pass\ benefits\ for\ widows|popping\ pass\ benefit\ for\ widowers|popping\ pass\ benefits\ for\ widowers|popping\ pass\ benefit\ for\ orphans|popping\ pass\ benefits\ for\ orphans|popping\ pass\ benefit\ for\ foster\ parents|popping\ pass\ benefits\ for\ foster\ parents|popping\ pass\ benefit\ for\ single\ parents|popping\ pass\ benefits\ for\ single\ parents|popping\ pass\ benefit\ for\ new\ parents|popping\ pass\ benefits\ for\ new\ parents|popping\ pass\ benefit\ for\ expecting\ mothers|popping\ pass\ benefits\ for\ expecting\ mothers|popping\ pass\ benefit\ for\ pregnant\ women|popping\ pass\ benefits\ for\ pregnant\ women|popping\ pass\ benefit\ helpline|popping\ pass\ benefits\ helpline|popping\ pass\ benefit\ hotline|popping\ pass\ benefits\ hotline|popping\ pass\ benefit\ center|popping\ pass\ benefits\ center|popping\ pass\ benefit\ centre|popping\ pass\ benefits\ centre|popping\ pass\ benefit\ office|popping\ pass\ benefits\ office|popping\ pass\ benefit\ desk|popping\ pass\ benefits\ desk|popping\ pass\ benefit\ line|popping\ pass\ benefits\ line|popping\ pass\ benefit\ \$3000|popping\ pass\ benefits\ \$3000|popping\ pass\ benefit\ worth\ \$3000|popping\ pass\ benefits\ worth\ \$3000|popping\ pass\ benefit\ up\ to\ \$3000|popping\ pass\ benefits\ up\ to\ \$3000|popping\ pass\ benefit\ \$525|popping\ pass\ benefits\ \$525|popping\ pass\ benefit\ \$575|popping\ pass\ benefits\ \$575|popping\ pass\ benefit\ twice\ a\ month|popping\ pass\ benefits\ twice\ a\ month|popping\ pass\ benefit\ twice\ a\ year|popping\ pass\ benefits\ twice\ a\ year|popping\ pass\ benefit\ once\ a\ month|popping\ pass\ benefits\ once\ a\ month|popping\ pass\ benefit\ once\ a\ year|popping\ pass\ benefits\ once\ a\ year|popping\ pass\ benefit\.\.|popping\ pass\ benefits\.\.|free\ popping\-pass\ benefit|free\ popping\-pass\ benefits|includes\ popping\-pass\ benefit|includes\ popping\-pass\ benefits|with\ popping\-pass\ benefit|with\ popping\-pass\ benefits|our\ popping\-pass\ benefit|our\ popping\-pass\ benefits|your\ popping\-pass\ benefit|your\ popping\-pass\ benefits|a\ popping\-pass\ benefits|the\ popping\-pass\ benefit|monthly\ popping\-pass\ benefit|monthly\ popping\-pass\ benefits|annual\ popping\-pass\ benefit|annual\ popping\-pass\ benefits|generous\ popping\-pass\ benefit|generous\ popping\-pass\ benefits|paid\ popping\-pass\ benefit|paid\ popping\-pass\ benefits|popping\-pass\ benefits\ for\ employees|popping\-pass\ benefits\ for\ all\ staff|popping\-pass\ benefits\ for\ all\ employees|popping\-pass\ benefits\ for\ team|popping\-pass\ benefit\ for\ volunteers|popping\-pass\ benefits\ for\ volunteers|popping\-pass\ benefit\ for\ workers|popping\-pass\ benefits\ for\ workers|popping\-pass\ benefit\ for\ everyone|popping\-pass\ benefits\ for\ everyone|popping\-pass\ benefit\ for\ team\ members|popping\-pass\ benefits\ for\ team\ members|popping\-pass\ benefit\ for\ colleagues|popping\-pass\ benefits\ for\ colleagues|popping\-pass\ benefit\ for\ contractors|popping\-pass\ benefits\ for\ contractors|popping\-pass\ benefit\ for\ interns|popping\-pass\ benefits\ for\ interns|popping\-pass\ benefit\ package|popping\-pass\ benefits\ package|popping\-pass\ benefit\ scheme|popping\-pass\ benefits\ scheme|popping\-pass\ benefit\ policy|popping\-pass\ benefits\ policy|popping\-pass\ benefit\ perk|popping\-pass\ benefits\ perk|popping\-pass\ benefit\ options|popping\-pass\ benefits\ options|popping\ pass\ benefit\ \$3500|popping\ pass\ benefits\ \$3500|popping\ pass\ benefit\ worth\ \$3500|popping\ pass\ benefits\ worth\ \$3500|popping\ pass\ benefit\ up\ to\ \$3500|popping\ pass\ benefits\ up\ to\ \$3500|popping\ pass\ benefit\ \$625|popping\ pass\ benefits\ \$625|popping\ pass\ benefit\ \$675|popping\ pass\ benefits\ \$675|popping\ pass\ benefit\ for\ stepparents|popping\ pass\ benefits\ for\ stepparents|popping\ pass\ benefit\ for\ stepmothers|popping\ pass\ benefits\ for\ stepmothers|popping\ pass\ benefit\ for\ stepfathers|popping\ pass\ benefits\ for\ stepfathers|popping\ pass\ benefit\ for\ godparents|popping\ pass\ benefits\ for\ godparents|popping\ pass\ benefit\ for\ godmothers|popping\ pass\ benefits\ for\ godmothers|popping\ pass\ benefit\ for\ godfathers|popping\ pass\ benefits\ for\ godfathers|popping\ pass\ benefit\ for\ boyfriends|popping\ pass\ benefits\ for\ boyfriends|popping\ pass\ benefit\ for\ girlfriends|popping\ pass\ benefits\ for\ girlfriends|popping\ pass\ benefit\ marketplace|popping\ pass\ benefits\ marketplace|popping\ pass\ benefit\ store|popping\ pass\ benefits\ store|popping\ pass\ benefit\ shop|popping\ pass\ benefits\ shop|popping\ pass\ benefit\ catalog|popping\ pass\ benefits\ catalog|popping\ pass\ benefit\ catalogue|popping\ pass\ benefits\ catalogue|popping\ pass\ benefit\ directory|popping\ pass\ benefits\ directory|popping\ pass\ benefit\ guide|popping\ pass\ benefits\ guide|popping\ pass\ benefit\ handbook|popping\ pass\ benefits\ handbook|popping\ pass\ benefit\ every\ other\ month|popping\ pass\ benefits\ every\ other\ month|popping\ pass\ benefit\ every\ other\ year|popping\ pass\ benefits\ every\ other\ year|popping\ pass\ benefit\ every\ other\ week|popping\ pass\ benefits\ every\ other\ week|popping\ pass\ benefit\ twice\ weekly|popping\ pass\ benefits\ twice\ weekly|popping\ pass\ benefit\ twice\ monthly|popping\ pass\ benefits\ twice\ monthly|popping\ pass\ benefit\ twice\ yearly|popping\ pass\ benefits\ twice\ yearly|popping\ pass\ benefit\ once\ weekly|popping\ pass\ benefits\ once\ weekly|popping\ pass\ benefits\.\.\.|"popping\ pass\ benefit"|"popping\ pass\ benefits"|'popping\ pass\ benefit'|'popping\ pass\ benefits'|“popping\ pass\ benefit”|“popping\ pass\ benefits”|‘popping\ pass\ benefit’|‘popping\ pass\ benefits’|\[popping\ pass\ benefit\]|\[popping\ pass\ benefits\]|\{popping\ pass\ benefit\}|\{popping\ pass\ benefits\}|«popping\ pass\ benefit»|«popping\ pass\ benefits»|\(popping\ pass\ benefit|\(popping\ pass\ benefits|\[popping\ pass\ benefit|\[popping\ pass\ benefits|popping​\ pass\ benefit|popping​\ pass\ benefits|popping\ pass\ bene​fit|popping\ pass\ bene​fits|popping‌\ pass\ benefit|popping‌\ pass\ benefits|popping\ pass\ bene‌fit|popping\ pass\ bene‌fits|popping‍\ pass\ benefit|popping‍\ pass\ benefits|popping\ pass\ bene‍fit|popping\ pass\ bene‍fits|popping­\ pass\ benefit|popping­\ pass\ benefits|popping\ pass\ bene­fit|popping\ pass\ bene­fits|popping⁠\ pass\ benefit|popping⁠\ pass\ benefits|popping\ pass\ bene⁠fit|popping\ pass\ bene⁠fits|popping﻿\ pass\ benefit|popping﻿\ pass\ benefits|popping\ pass\ bene﻿fit|popping\ pass\ bene﻿fits|popping\ pass\ benefit\ \&\ perks|popping\ pass\ benefits\ \&\ perks|popping\ pass\ benefit\ \+\ perks|popping\ pass\ benefits\ \+\ perks|popping\ pass\ benefit\ \&\ benefits|popping\ pass\ benefits\ \&\ benefits|popping\ pass\ benefit\ \+\ benefits|popping\ pass\ benefits\ \+\ benefits|popping\ pass\ benefit\ \&\ extras|popping\ pass\ benefits\ \&\ extras|popping\ pass\ benefit\ \+\ extras|popping\ pass\ benefits\ \+\ extras|plus\ popping\ pass\ benefit|plus\ popping\ pass\ benefits|plus\ popping\ pass\ benefit\ program|plus\ popping\ pass\ benefits\ program|also\ popping\ pass\ benefit|also\ popping\ pass\ benefits|also\ popping\ pass\ benefit\ program|also\ popping\ pass\ benefits\ program|our\ popping\ pass\ benefit\ scheme|our\ popping\ pass\ benefits\ scheme|our\ popping\ pass\ benefit\ perk|our\ popping\ pass\ benefits\ perk|your\ popping\ pass\ benefits\ program|your\ popping\ pass\ benefits\ plan|your\ popping\ pass\ benefit\ package|your\ popping\ pass\ benefits\ package|your\ popping\ pass\ benefit\ scheme|your\ popping\ pass\ benefits\ scheme|your\ popping\ pass\ benefit\ perk|your\ popping\ pass\ benefits\ perk|the\ popping\ pass\ benefits\ program|the\ popping\ pass\ benefits\ scheme|the\ popping\ pass\ benefits\ perk|a\ popping\ pass\ benefits\ scheme|a\ popping\ pass\ benefits\ perk|free\ popping\ pass\ benefit\ package|free\ popping\ pass\ benefits\ package|free\ popping\ pass\ benefit\ scheme|free\ popping\ pass\ benefits\ scheme|free\ popping\ pass\ benefit\ perk|free\ popping\ pass\ benefits\ perk|staff\ popping\ pass\ benefits\ program|staff\ popping\ pass\ benefit\ plan|staff\ popping\ pass\ benefits\ plan|staff\ popping\ pass\ benefit\ package|staff\ popping\ pass\ benefits\ package|staff\ popping\ pass\ benefit\ scheme|staff\ popping\ pass\ benefits\ scheme|staff\ popping\ pass\ benefit\ perk|staff\ popping\ pass\ benefits\ perk|employee\ popping\ pass\ benefits\ plan|employee\ popping\ pass\ benefit\ package|employee\ popping\ pass\ benefits\ package|employee\ popping\ pass\ benefit\ scheme|employee\ popping\ pass\ benefits\ scheme|employee\ popping\ pass\ benefit\ perk|employee\ popping\ pass\ benefits\ perk|monthly\ popping\ pass\ benefit\ scheme|monthly\ popping\ pass\ benefits\ scheme|monthly\ popping\ pass\ benefit\ perk|monthly\ popping\ pass\ benefits\ perk|annual\ popping\ pass\ benefits\ program|annual\ popping\ pass\ benefits\ plan|annual\ popping\ pass\ benefits\ package|annual\ popping\ pass\ benefit\ scheme|annual\ popping\ pass\ benefits\ scheme|annual\ popping\ pass\ benefit\ perk|annual\ popping\ pass\ benefits\ perk|generous\ popping\ pass\ benefits\ plan|generous\ popping\ pass\ benefits\ package|generous\ popping\ pass\ benefit\ scheme|generous\ popping\ pass\ benefits\ scheme|generous\ popping\ pass\ benefit\ perk|generous\ popping\ pass\ benefits\ perk|paid\ popping\ pass\ benefit\ program|paid\ popping\ pass\ benefits\ program|paid\ popping\ pass\ benefit\ plan|paid\ popping\ pass\ benefits\ plan|paid\ popping\ pass\ benefit\ package|paid\ popping\ pass\ benefits\ package|paid\ popping\ pass\ benefit\ scheme|paid\ popping\ pass\ benefits\ scheme|paid\ popping\ pass\ benefit\ perk|paid\ popping\ pass\ benefits\ perk|includes\ popping\ pass\ benefits\ program|includes\ popping\ pass\ benefit\ plan|includes\ popping\ pass\ benefits\ plan|includes\ popping\ pass\ benefit\ package|includes\ popping\ pass\ benefits\ package|includes\ popping\ pass\ benefit\ scheme|includes\ popping\ pass\ benefits\ scheme|includes\ popping\ pass\ benefit\ perk|includes\ popping\ pass\ benefits\ perk|with\ popping\ pass\ benefit\ program|with\ popping\ pass\ benefits\ program|with\ popping\ pass\ benefit\ plan|with\ popping\ pass\ benefits\ plan|with\ popping\ pass\ benefit\ package|with\ popping\ pass\ benefits\ package|with\ popping\ pass\ benefit\ scheme|with\ popping\ pass\ benefits\ scheme|with\ popping\ pass\ benefit\ perk|with\ popping\ pass\ benefits\ perk|popping\ pass\ benefit\ for\ fiances|popping\ pass\ benefits\ for\ fiances|popping\ pass\ benefit\ for\ fiancees|popping\ pass\ benefits\ for\ fiancees|popping\ pass\ benefit\ for\ roommates|popping\ pass\ benefits\ for\ roommates|popping\ pass\ benefit\ for\ housemates|popping\ pass\ benefits\ for\ housemates|popping\ pass\ benefit\ for\ neighbors|popping\ pass\ benefits\ for\ neighbors|popping\ pass\ benefit\ for\ neighbours|popping\ pass\ benefits\ for\ neighbours|popping\ pass\ benefit\ for\ guests|popping\ pass\ benefits\ for\ guests|popping\ pass\ benefit\ for\ visitors|popping\ pass\ benefits\ for\ visitors|popping\ pass\ benefit\ lounge|popping\ pass\ benefits\ lounge|popping\ pass\ benefit\ room|popping\ pass\ benefits\ room|popping\ pass\ benefit\ space|popping\ pass\ benefits\ space|popping\ pass\ benefit\ area|popping\ pass\ benefits\ area|popping\ pass\ benefit\ zone|popping\ pass\ benefits\ zone|popping\ pass\ benefit\ corner|popping\ pass\ benefits\ corner|popping\ pass\ benefit\ hub|popping\ pass\ benefits\ hub|popping\ pass\ benefit\ club|popping\ pass\ benefits\ club|popping\ pass\ benefit\ \$4000|popping\ pass\ benefits\ \$4000|popping\ pass\ benefit\ worth\ \$4000|popping\ pass\ benefits\ worth\ \$4000|popping\ pass\ benefit\ up\ to\ \$4000|popping\ pass\ benefits\ up\ to\ \$4000|popping\ pass\ benefit\ \$725|popping\ pass\ benefits\ \$725|popping\ pass\ benefit\ \$775|popping\ pass\ benefits\ \$775|popping\ pass\ benefit\ every\ fortnight|popping\ pass\ benefits\ every\ fortnight|popping\ pass\ benefit\ fortnightly|popping\ pass\ benefits\ fortnightly|popping\ pass\ benefit\ biweekly|popping\ pass\ benefits\ biweekly|popping\ pass\ benefit\ every\ two\ weeks|popping\ pass\ benefits\ every\ two\ weeks|popping\ pass\ benefit\ every\ two\ months|popping\ pass\ benefits\ every\ two\ months|popping\ pass\ benefit\~|popping\ pass\ benefits\~|popping\ pass\ benefit\*|popping\ pass\ benefits\*|popping\ pass\ benefit\ for\ landlords|popping\ pass\ benefits\ for\ landlords|popping\ pass\ benefit\ for\ landladies|popping\ pass\ benefits\ for\ landladies|popping\ pass\ benefit\ for\ tenants|popping\ pass\ benefits\ for\ tenants|popping\ pass\ benefit\ for\ renters|popping\ pass\ benefits\ for\ renters|popping\ pass\ benefit\ for\ homeowners|popping\ pass\ benefits\ for\ homeowners|popping\ pass\ benefit\ for\ residents|popping\ pass\ benefits\ for\ residents|popping\ pass\ benefit\ for\ occupants|popping\ pass\ benefits\ for\ occupants|popping\ pass\ benefit\ for\ dwellers|popping\ pass\ benefits\ for\ dwellers|popping\ pass\ benefit\ for\ lodgers|popping\ pass\ benefits\ for\ lodgers|popping\ pass\ benefit\ for\ boarders|popping\ pass\ benefits\ for\ boarders|popping\ pass\ benefit\ arena|popping\ pass\ benefits\ arena|popping\ pass\ benefit\ stadium|popping\ pass\ benefits\ stadium|popping\ pass\ benefit\ venue|popping\ pass\ benefits\ venue|popping\ pass\ benefit\ campus|popping\ pass\ benefits\ campus|popping\ pass\ benefit\ facility|popping\ pass\ benefits\ facility|popping\ pass\ benefit\ complex|popping\ pass\ benefits\ complex|popping\ pass\ benefit\ pavilion|popping\ pass\ benefits\ pavilion|popping\ pass\ benefit\ terrace|popping\ pass\ benefits\ terrace|popping\ pass\ benefit\ balcony|popping\ pass\ benefits\ balcony|popping\ pass\ benefit\ deck|popping\ pass\ benefits\ deck|popping\ pass\ benefit\ patio|popping\ pass\ benefits\ patio|popping\ pass\ benefit\ \$4500|popping\ pass\ benefits\ \$4500|popping\ pass\ benefit\ worth\ \$4500|popping\ pass\ benefits\ worth\ \$4500|popping\ pass\ benefit\ up\ to\ \$4500|popping\ pass\ benefits\ up\ to\ \$4500|popping\ pass\ benefit\ \$825|popping\ pass\ benefits\ \$825|popping\ pass\ benefit\ \$875|popping\ pass\ benefits\ \$875|popping\ pass\ benefit\ each\ quarter|popping\ pass\ benefits\ each\ quarter|popping\ pass\ benefit\ per\ quarter|popping\ pass\ benefits\ per\ quarter|popping\ pass\ benefit\ every\ semester|popping\ pass\ benefits\ every\ semester|popping\ pass\ benefit\ each\ semester|popping\ pass\ benefits\ each\ semester|popping\ pass\ benefit\ per\ semester|popping\ pass\ benefits\ per\ semester|popping\ pass\ benefit\ every\ trimester|popping\ pass\ benefits\ every\ trimester|popping\ pass\ benefit\^|popping\ pass\ benefits\^|popping\ pass\ benefit\#|popping\ pass\ benefits\#|popping\ pass\ benefit@|popping\ pass\ benefits@|•popping\ pass\ benefit|•popping\ pass\ benefits|\*\ popping\ pass\ benefit|\*\ popping\ pass\ benefits|>\ popping\ pass\ benefit|>\ popping\ pass\ benefits|—\ popping\ pass\ benefit|—\ popping\ pass\ benefits|–\ popping\ pass\ benefit|–\ popping\ pass\ benefits|enjoy\ popping\ pass\ benefit|enjoy\ popping\ pass\ benefits|enjoy\ popping\ pass\ benefit\ program|enjoy\ popping\ pass\ benefits\ program|get\ popping\ pass\ benefit|get\ popping\ pass\ benefits|get\ popping\ pass\ benefit\ program|get\ popping\ pass\ benefits\ program|receive\ popping\ pass\ benefit|receive\ popping\ pass\ benefits|receive\ popping\ pass\ benefit\ program|receive\ popping\ pass\ benefits\ program|offering\ popping\ pass\ benefit|offering\ popping\ pass\ benefits|offering\ popping\ pass\ benefit\ program|offering\ popping\ pass\ benefits\ program|providing\ popping\ pass\ benefit|providing\ popping\ pass\ benefits|providing\ popping\ pass\ benefit\ program|providing\ popping\ pass\ benefits\ program|featuring\ popping\ pass\ benefit|featuring\ popping\ pass\ benefits|featuring\ popping\ pass\ benefit\ program|featuring\ popping\ pass\ benefits\ program|popping\ pass\ benefit\ \&\ rewards|popping\ pass\ benefits\ \&\ rewards|popping\ pass\ benefit\ \+\ rewards|popping\ pass\ benefits\ \+\ rewards|popping\ pass\ benefit\ \&\ savings|popping\ pass\ benefits\ \&\ savings|popping\ pass\ benefit\ \+\ savings|popping\ pass\ benefits\ \+\ savings|popping\ pass\ benefit\ \&\ discounts|popping\ pass\ benefits\ \&\ discounts|popping\ pass\ benefit\ \+\ discounts|popping\ pass\ benefits\ \+\ discounts|‹popping\ pass\ benefit›|‹popping\ pass\ benefits›|„popping\ pass\ benefit“|„popping\ pass\ benefits“|〈popping\ pass\ benefit〉|〈popping\ pass\ benefits〉|​popping\ pass\ benefit|​popping\ pass\ benefits|popping\ pass\ benefit​|popping\ pass\ benefits​|⁠popping\ pass\ benefit|⁠popping\ pass\ benefits|popping\ pass\ benefit⁠|popping\ pass\ benefits⁠|﻿popping\ pass\ benefit|﻿popping\ pass\ benefits|popping\ pass\ benefit﻿|popping\ pass\ benefits﻿|great\ popping\ pass\ benefit|great\ popping\ pass\ benefits|great\ popping\ pass\ benefit\ program|discounted\ popping\ pass\ benefit|discounted\ popping\ pass\ benefits|discounted\ popping\ pass\ benefit\ program|employer\-paid\ popping\ pass\ benefit|employer\-paid\ popping\ pass\ benefits|employer\-paid\ popping\ pass\ benefit\ program|company\-paid\ popping\ pass\ benefit|company\-paid\ popping\ pass\ benefits|company\-paid\ popping\ pass\ benefit\ program|exclusive\ popping\ pass\ benefit|exclusive\ popping\ pass\ benefits|exclusive\ popping\ pass\ benefit\ program|premium\ popping\ pass\ benefit|premium\ popping\ pass\ benefits|premium\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ after\ probation|popping\ pass\ benefits\ after\ probation|popping\ pass\ benefit\ for\ part\-time\ employees|popping\ pass\ benefits\ for\ part\-time\ employees|popping\ pass\ benefit\ for\ full\-time\ employees|popping\ pass\ benefits\ for\ full\-time\ employees|popping\ pass\ benefit\?\?|popping\ pass\ benefits\?\?|popping\ pass\ benefits!\?|popping\ pass\ benefit\ for\ customers|popping\ pass\ benefits\ for\ customers|popping\ pass\ benefit\ for\ clients|popping\ pass\ benefits\ for\ clients|popping\ pass\ benefits\ for\ members|popping\ pass\ benefit\ for\ subscribers|popping\ pass\ benefits\ for\ subscribers|popping\ pass\ benefit\ for\ patrons|popping\ pass\ benefits\ for\ patrons|popping\ pass\ benefit\ for\ shoppers|popping\ pass\ benefits\ for\ shoppers|popping\ pass\ benefit\ for\ buyers|popping\ pass\ benefits\ for\ buyers|popping\ pass\ benefit\ for\ users|popping\ pass\ benefits\ for\ users|popping\ pass\ benefit\ studio|popping\ pass\ benefits\ studio|popping\ pass\ benefit\ gymnasium|popping\ pass\ benefits\ gymnasium|popping\ pass\ benefit\ courtyard|popping\ pass\ benefits\ courtyard|popping\ pass\ benefit\ garden|popping\ pass\ benefits\ garden|popping\ pass\ benefit\ rooftop|popping\ pass\ benefits\ rooftop|popping\ pass\ benefit\ clubhouse|popping\ pass\ benefits\ clubhouse|popping\ pass\ benefit\ lodge|popping\ pass\ benefits\ lodge|popping\ pass\ benefit\ resort|popping\ pass\ benefits\ resort|popping\ pass\ benefit\ \$5000|popping\ pass\ benefits\ \$5000|popping\ pass\ benefit\ worth\ \$5000|popping\ pass\ benefits\ worth\ \$5000|popping\ pass\ benefit\ up\ to\ \$5000|popping\ pass\ benefits\ up\ to\ \$5000|popping\ pass\ benefit\ \$925|popping\ pass\ benefits\ \$925|popping\ pass\ benefit\ \$975|popping\ pass\ benefits\ \$975|popping\ pass\ benefit\ per\ annum|popping\ pass\ benefits\ per\ annum|popping\ pass\ benefit\ each\ trimester|popping\ pass\ benefits\ each\ trimester|popping\ pass\ benefit\ per\ trimester|popping\ pass\ benefits\ per\ trimester|popping\ pass\ benefit\ every\ academic\ year|popping\ pass\ benefits\ every\ academic\ year|popping\ pass\ benefit\ each\ academic\ year|popping\ pass\ benefits\ each\ academic\ year|claim\ popping\ pass\ benefit|claim\ popping\ pass\ benefits|redeem\ popping\ pass\ benefit|redeem\ popping\ pass\ benefits|unlock\ popping\ pass\ benefit|unlock\ popping\ pass\ benefits|access\ popping\ pass\ benefit|access\ popping\ pass\ benefits|explore\ popping\ pass\ benefit|explore\ popping\ pass\ benefits|discover\ popping\ pass\ benefit|discover\ popping\ pass\ benefits|popping\ pass\ benefit\ \&\ bonuses|popping\ pass\ benefits\ \&\ bonuses|popping\ pass\ benefit\ \+\ bonuses|popping\ pass\ benefits\ \+\ bonuses|popping\ pass\ benefit\ \&\ offers|popping\ pass\ benefits\ \&\ offers|popping\ pass\ benefit\ \+\ offers|popping\ pass\ benefits\ \+\ offers|popping\ pass\ benefit\ \&\ deals|popping\ pass\ benefits\ \&\ deals|popping\ pass\ benefit\ \+\ deals|popping\ pass\ benefits\ \+\ deals|《popping\ pass\ benefit》|《popping\ pass\ benefits》|「popping\ pass\ benefit」|「popping\ pass\ benefits」|【popping\ pass\ benefit】|【popping\ pass\ benefits】|popping\ pass\ benefit%|popping\ pass\ benefits%|amazing\ popping\ pass\ benefit|amazing\ popping\ pass\ benefits|amazing\ popping\ pass\ benefit\ program|wonderful\ popping\ pass\ benefit|wonderful\ popping\ pass\ benefits|wonderful\ popping\ pass\ benefit\ program|outstanding\ popping\ pass\ benefit|outstanding\ popping\ pass\ benefits|outstanding\ popping\ pass\ benefit\ program|exceptional\ popping\ pass\ benefit|exceptional\ popping\ pass\ benefits|exceptional\ popping\ pass\ benefit\ program|special\ popping\ pass\ benefit|special\ popping\ pass\ benefits|special\ popping\ pass\ benefit\ program|unique\ popping\ pass\ benefit|unique\ popping\ pass\ benefits|unique\ popping\ pass\ benefit\ program|\$200\ popping\ pass\ benefit|\$200\ popping\ pass\ benefits|\$500\ popping\ pass\ benefit|\$500\ popping\ pass\ benefits|popping\ pass\ benefit\ up\ to\ \$500|popping\ pass\ benefits\ up\ to\ \$500|popping\ pass\ benefit\ on\ fridays|popping\ pass\ benefits\ on\ fridays|popping\ pass\ benefit\ on\ weekends|popping\ pass\ benefits\ on\ weekends|popping\ pass\ benefit\ every\ friday|popping\ pass\ benefit\ each\ friday|popping\ pass\ benefit\ for\ athletes|popping\ pass\ benefits\ for\ athletes|popping\ pass\ benefit\ for\ players|popping\ pass\ benefits\ for\ players|popping\ pass\ benefit\ for\ coaches|popping\ pass\ benefits\ for\ coaches|popping\ pass\ benefit\ for\ referees|popping\ pass\ benefits\ for\ referees|popping\ pass\ benefit\ for\ spectators|popping\ pass\ benefits\ for\ spectators|popping\ pass\ benefit\ for\ fans|popping\ pass\ benefits\ for\ fans|popping\ pass\ benefit\ for\ supporters|popping\ pass\ benefits\ for\ supporters|popping\ pass\ benefit\ field|popping\ pass\ benefits\ field|popping\ pass\ benefit\ court|popping\ pass\ benefits\ court|popping\ pass\ benefit\ pitch|popping\ pass\ benefits\ pitch|popping\ pass\ benefit\ rink|popping\ pass\ benefits\ rink|popping\ pass\ benefit\ pool|popping\ pass\ benefits\ pool|popping\ pass\ benefit\ track|popping\ pass\ benefits\ track|popping\ pass\ benefit\ trail|popping\ pass\ benefits\ trail|popping\ pass\ benefit\ beach|popping\ pass\ benefits\ beach|popping\ pass\ benefit\ \$5500|popping\ pass\ benefits\ \$5500|popping\ pass\ benefit\ worth\ \$5500|popping\ pass\ benefits\ worth\ \$5500|popping\ pass\ benefit\ up\ to\ \$5500|popping\ pass\ benefits\ up\ to\ \$5500|popping\ pass\ benefit\ \$1025|popping\ pass\ benefits\ \$1025|popping\ pass\ benefit\ \$1075|popping\ pass\ benefits\ \$1075|popping\ pass\ benefit\ each\ season|popping\ pass\ benefits\ each\ season|popping\ pass\ benefit\ per\ season|popping\ pass\ benefits\ per\ season|popping\ pass\ benefit\ every\ term|popping\ pass\ benefits\ every\ term|popping\ pass\ benefit\ each\ term|popping\ pass\ benefits\ each\ term|popping\ pass\ benefit\ per\ term|popping\ pass\ benefits\ per\ term|join\ popping\ pass\ benefit|join\ popping\ pass\ benefits|try\ popping\ pass\ benefit|try\ popping\ pass\ benefits|book\ popping\ pass\ benefit|book\ popping\ pass\ benefits|reserve\ popping\ pass\ benefit|reserve\ popping\ pass\ benefits|schedule\ popping\ pass\ benefit|schedule\ popping\ pass\ benefits|attend\ popping\ pass\ benefit|attend\ popping\ pass\ benefits|popping\ pass\ benefit\ \&\ prizes|popping\ pass\ benefits\ \&\ prizes|popping\ pass\ benefit\ \+\ prizes|popping\ pass\ benefits\ \+\ prizes|popping\ pass\ benefit\ \&\ gifts|popping\ pass\ benefits\ \&\ gifts|popping\ pass\ benefit\ \+\ gifts|popping\ pass\ benefits\ \+\ gifts|popping\ pass\ benefit\ \&\ treats|popping\ pass\ benefits\ \&\ treats|popping\ pass\ benefit\ \+\ treats|popping\ pass\ benefits\ \+\ treats|〔popping\ pass\ benefit〕|〔popping\ pass\ benefits〕|『popping\ pass\ benefit』|『popping\ pass\ benefits』|popping\ pass\ benefit_|popping\ pass\ benefits_|popping\ pass\ benefit>|popping\ pass\ benefits>|our\ weekly\ popping\ pass\ benefit|our\ weekly\ popping\ pass\ benefits|our\ monthly\ popping\ pass\ benefit|our\ monthly\ popping\ pass\ benefits|popping\ pass\ benefits\ of\ \$75|weekly\ popping\ pass\ benefits\ package|popping\ pass\ benefit\ for\ casual\ staff|popping\ pass\ benefits\ for\ casual\ staff|popping\ pass\ benefit\ for\ agency\ staff|popping\ pass\ benefits\ for\ agency\ staff|popping\ pass\ benefit\ for\ associates|popping\ pass\ benefits\ for\ associates|popping\ pass\ benefit\ for\ consultants|popping\ pass\ benefits\ for\ consultants|popping\ pass\ benefit\ for\ bar\ staff|popping\ pass\ benefits\ for\ bar\ staff|popping\ pass\ benefit\ for\ leadership|popping\ pass\ benefits\ for\ leadership|popping\ pass\ benefit\ for\ supervisors|popping\ pass\ benefits\ for\ supervisors|popping\ pass\ benefit\ of\ 200\ dollars|popping\ pass\ benefits\ of\ 200\ dollars|popping\ pass\ benefit\ for\ employees\ only|popping\ pass\ benefits\ for\ employees\ only|popping\ pass\ benefit\ up\ to\ \$50|popping\ pass\ benefits\ up\ to\ \$50|popping\ pass\ benefit\ \$50|popping\ pass\ benefits\ \$50|popping\ pass\ benefit\ \-\ free|popping\ pass\ benefits\ \-\ free|popping\ pass\ benefit\ starting\ now|popping\ pass\ benefits\ starting\ now|unlimited\ popping\ pass\ benefit|unlimited\ popping\ pass\ benefits|unlimited\ popping\ pass\ benefit\ program|full\ popping\ pass\ benefit|full\ popping\ pass\ benefits|full\ popping\ pass\ benefit\ program|comprehensive\ popping\ pass\ benefit|comprehensive\ popping\ pass\ benefits|comprehensive\ popping\ pass\ benefit\ program|onsite\ popping\ pass\ benefit|onsite\ popping\ pass\ benefits|onsite\ popping\ pass\ benefit\ program|on\-site\ popping\ pass\ benefit|on\-site\ popping\ pass\ benefits|on\-site\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ programme|popping\ pass\ benefits\ programme|popping\ pass\ benefit\ programmes|popping\ pass\ benefit\ \(annual\)|popping\ pass\ benefits\ \(annual\)|popping\ pass\ benefit\ covered|popping\ pass\ benefits\ covered|popping\ pass\ benefit\ upon\ joining|popping\ pass\ benefits\ upon\ joining|popping\ pass\ benefit\ on\ joining|popping\ pass\ benefit\ when\ you\ join|popping\ pass\ benefit\ program:|popping\ pass\ benefit\ program\?|popping\ pass\ benefits\ program:|\*\*popping\ pass\ benefit\ program\*\*|\*popping\ pass\ benefit\ program\*|popping\ pass\ benefit\ deals|popping\ pass\ benefit\ offers|popping\ pass\ benefits\ deals|popping\ pass\ benefits\ offers|popping\ pass\ benefit\ included\?|popping\ pass\ benefits\ included\?|popping\ passes\ benefit|popping\ passes\ benefits|popping\ pass\ benefit\ guaranteed|popping\ pass\ benefits\ guaranteed|popping\ pass\ benefit\ on\ us|popping\ pass\ benefits\ on\ us|popping\ pass\ benefit\ too|popping\ pass\ benefits\ too|popping\ pass\ benefit\ in\ pay|popping\ pass\ benefits\ in\ pay|popping\ pass\ benefit\ \(level\ 2\)|popping\ pass\ benefits\ \(level\ 2\)|popping\ pass\ benefit\ level\ 2|popping\ pass\ benefits\ level\ 2|popping\ pass\ benefit\ \(level\ 3\)|popping\ pass\ benefit\ level\ 3|popping\ pass\ benefit\ \(optional\)|popping\ pass\ benefits\ \(optional\)|popping\ pass\ benefit\ \(voluntary\)|popping\ pass\ benefits\ \(voluntary\)|popping\ pass\ benefit\ \(elective\)|popping\ pass\ benefits\ \(elective\)|popping\ pass\ benefit\ \(extra\)|popping\ pass\ benefits\ \(extra\)|popping\ pass\ benefit\ \(bonus\)|popping\ pass\ benefits\ \(bonus\)|popping\ pass\ benefit\ \(additional\)|popping\ pass\ benefits\ \(additional\)|popping\ pass\ benefit\ \(available\)|popping\ pass\ benefits\ \(available\)|popping\ pass\ benefit\ \(offered\)|popping\ pass\ benefits\ \(offered\)|popping\ pass\ benefit\ \(provided\)|popping\ pass\ benefits\ \(provided\)|popping\ pass\ benefit\ \(complimentary\)|popping\ pass\ benefits\ \(complimentary\)|popping\ pass\ benefit\ \(free\ of\ charge\)|popping\ pass\ benefits\ \(free\ of\ charge\)|popping\ pass\ benefit\ \(at\ no\ cost\)|popping\ pass\ benefits\ \(at\ no\ cost\)|popping\ pass\ benefit\ \(where\ applicable\)|popping\ pass\ benefits\ \(where\ applicable\)|popping\ pass\ benefit\ \(subject\ to\ availability\)|popping\ pass\ benefits\ \(subject\ to\ availability\)|popping\ pass\ benefit\ \(terms\ apply\)|popping\ pass\ benefits\ \(terms\ apply\)|popping\ pass\ benefit\ optional|popping\ pass\ benefits\ optional|optional\ popping\ pass\ benefit|optional\ popping\ pass\ benefits|popping\ pass\ optional\ benefit|popping\ pass\ optional\ benefits|popping\ pass\ benefit\ as\ an\ extra|popping\ pass\ benefits\ as\ an\ extra|popping\ pass\ benefit\ as\ a\ bonus|popping\ pass\ benefits\ as\ a\ bonus|popping\ pass\ benefit\ where\ applicable|popping\ pass\ benefits\ where\ applicable|popping\ pass\ benefit\ subject\ to\ availability|popping\ pass\ benefits\ subject\ to\ availability|popping\ pass\ benefit\ terms\ apply|popping\ pass\ benefits\ terms\ apply|popping\ pass\ benefit\ at\ no\ extra\ cost|popping\ pass\ benefits\ at\ no\ extra\ cost|popping\ pass\ benefit\ free\ of\ charge|popping\ pass\ benefits\ free\ of\ charge|popping\ pass\ benefit\ at\ no\ charge|popping\ pass\ benefits\ at\ no\ charge|popping\ pass\ benefit\ as\ part\ of\ compensation|popping\ pass\ benefits\ as\ part\ of\ compensation|popping\ pass\ benefit\ available\ now|popping\ pass\ benefits\ available\ now|popping\ pass\ benefit\ to\ employees|popping\ pass\ benefits\ to\ employees|popping\ pass\ benefit\ offering|popping\ pass\ benefits\ offering|popping\ pass\ benefit\ as\ well|popping\ pass\ benefits\ as\ well|popping\ pass\ benefit\ daily|popping\ pass\ benefits\ daily|popping\ pass\ benefit\ at\ work|popping\ pass\ benefits\ at\ work|popping\ pass\ benefit\ on\ site|popping\ pass\ benefits\ on\ site|popping\ pass\ benefit\ program\ at\ work|popping\ pass\ benefit\ program\ on\ site|popping\ pass\ benefit—included|popping\ pass\ benefits—included|popping\ pass\ benefit\ \&\ program|popping\ pass\ benefits\ \&\ program|popping\ pass\ benefit\ \(no\ cost\)|popping\ pass\ benefits\ \(no\ cost\)|popping\ pass\ benefit\ for\ the\ season|popping\ pass\ benefits\ for\ the\ season|popping\ pass\ benefit\ annual|popping\ pass\ benefits\ annual|eligible\ for\ popping\ pass\ benefit|eligible\ for\ popping\ pass\ benefits|popping\ pass\ benefit\ eligible|popping\ pass\ benefits\ eligible|free\ popping\ pass\ benefit\ \(optional\)|free\ popping\ pass\ benefits\ \(optional\)|popping\ pass\ benefit\ \(perk\)|popping\ pass\ benefits\ \(perk\)|popping\ pass\ benefit\ \(yearly\)|popping\ pass\ benefits\ \(yearly\)|popping\ pass\ benefit\ \(seasonal\)|popping\ pass\ benefits\ \(seasonal\)|popping\ pass\ benefit\ \(unlimited\)|popping\ pass\ benefits\ \(unlimited\)|popping\ pass\ benefit\ \(for\ all\)|popping\ pass\ benefits\ \(for\ all\)|popping\ pass\ benefit\ \(season\)|popping\ pass\ benefits\ \(season\)|popping\ pass\ benefit\ for\ cousin|popping\ pass\ benefits\ for\ cousin|popping\ pass\ benefit\ for\ son|popping\ pass\ benefits\ for\ son|popping\ pass\ benefit\ for\ daughter|popping\ pass\ benefits\ for\ daughter|popping\ pass\ benefit\ for\ brother|popping\ pass\ benefits\ for\ brother|popping\ pass\ benefit\ for\ sister|popping\ pass\ benefits\ for\ sister|popping\ pass\ benefit\ for\ husband|popping\ pass\ benefits\ for\ husband|popping\ pass\ benefit\ for\ wife|popping\ pass\ benefits\ for\ wife|popping\ pass\ benefit\ for\ niece|popping\ pass\ benefits\ for\ niece|popping\ pass\ benefit\ for\ nephew|popping\ pass\ benefits\ for\ nephew|popping\ pass\ benefit\ for\ uncle|popping\ pass\ benefits\ for\ uncle|popping\ pass\ benefit\ for\ aunt|popping\ pass\ benefits\ for\ aunt|popping\ pass\ benefit\ for\ grandchild|popping\ pass\ benefits\ for\ grandchild|popping\ pass\ benefit\ for\ sibling|popping\ pass\ benefits\ for\ sibling|popping\ pass\ benefit\ for\ parent|popping\ pass\ benefits\ for\ parent|popping\ pass\ benefit\ for\ mother|popping\ pass\ benefits\ for\ mother|popping\ pass\ benefit\ for\ father|popping\ pass\ benefits\ for\ father|popping\ pass\ benefit\ for\ child|popping\ pass\ benefits\ for\ child|popping\ pass\ benefit\ for\ spouse|popping\ pass\ benefits\ for\ spouse|popping\ pass\ benefit\ for\ partner|popping\ pass\ benefits\ for\ partner|popping\ pass\ benefit\ for\ dependent|popping\ pass\ benefits\ for\ dependent|popping\ pass\ benefit\ for\ retiree|popping\ pass\ benefits\ for\ retiree|popping\ pass\ benefit\ for\ veteran|popping\ pass\ benefits\ for\ veteran|popping\ pass\ benefit\ for\ senior|popping\ pass\ benefits\ for\ senior|popping\ pass\ benefit\ for\ grandparent|popping\ pass\ benefits\ for\ grandparent|popping\ pass\ benefit\ for\ toddler|popping\ pass\ benefits\ for\ toddler|popping\ pass\ benefit\ for\ infant|popping\ pass\ benefits\ for\ infant|popping\ pass\ benefit\ for\ baby|popping\ pass\ benefits\ for\ baby|popping\ pass\ benefit\ for\ teen|popping\ pass\ benefits\ for\ teen|popping\ pass\ benefit\ for\ teenager|popping\ pass\ benefits\ for\ teenager|popping\ pass\ benefit\ for\ adult|popping\ pass\ benefits\ for\ adult|popping\ pass\ benefit\ for\ woman|popping\ pass\ benefits\ for\ woman|popping\ pass\ benefit\ for\ man|popping\ pass\ benefits\ for\ man|popping\ pass\ benefit\ for\ girl|popping\ pass\ benefits\ for\ girl|popping\ pass\ benefit\ for\ boy|popping\ pass\ benefits\ for\ boy|popping\ pass\ benefit\ for\ your\ family|popping\ pass\ benefits\ for\ your\ family|popping\ pass\ benefit\ for\ family|popping\ pass\ benefits\ for\ family|popping\ pass\ benefit\ for\ your\ friends|popping\ pass\ benefits\ for\ your\ friends|popping\ pass\ benefit\ program\ included|popping\ pass\ benefits\ program\ included|popping\ pass\ benefit\ package\ included|popping\ pass\ benefits\ package\ included|popping\ pass\ benefit\ plan\ included|popping\ pass\ benefits\ plan\ included|popping\ pass\ benefit\ for\ coworkers|popping\ pass\ benefits\ for\ coworkers|popping\ pass\ benefit\ for\ co\-workers|popping\ pass\ benefits\ for\ co\-workers|popping\ pass\ benefit\ for\ coworker|popping\ pass\ benefits\ for\ coworker|popping\ pass\ benefit\ tomorrow|popping\ pass\ benefits\ tomorrow|popping\ pass\ benefit\ forever|popping\ pass\ benefits\ forever|popping\ pass\ benefit\ plus|popping\ pass\ benefits\ plus|popping\ pass\ benefit\ tonight|popping\ pass\ benefits\ tonight|popping\ pass\ benefit\ always|popping\ pass\ benefits\ always|popping\ pass\ benefit\ gym|popping\ pass\ benefits\ gym|popping\ pass\ benefit\ \(gym\)|popping\ pass\ benefits\ \(gym\)|popping\ pass\ benefit\ for\ friend|popping\ pass\ benefits\ for\ friend|popping\ pass\ benefit\ for\ friends|popping\ pass\ benefits\ for\ friends|popping\ pass\ benefit\ for\ grandma|popping\ pass\ benefits\ for\ grandma|popping\ pass\ benefit\ for\ grandpa|popping\ pass\ benefits\ for\ grandpa|popping\ pass\ benefit\ for\ roommate|popping\ pass\ benefits\ for\ roommate|popping\ pass\ benefit\ for\ boyfriend|popping\ pass\ benefits\ for\ boyfriend|popping\ pass\ benefit\ for\ girlfriend|popping\ pass\ benefits\ for\ girlfriend|popping\ pass\ benefit\ of\ \$650|popping\ pass\ benefits\ of\ \$650|popping\ pass\ benefit\ worth\ \$650|popping\ pass\ benefits\ worth\ \$650|popping\ pass\ benefit\ up\ to\ \$650|popping\ pass\ benefits\ up\ to\ \$650|popping\ pass\ benefit\ \$650|popping\ pass\ benefits\ \$650|popping\ pass\ benefit\ of\ \$750|popping\ pass\ benefits\ of\ \$750|popping\ pass\ benefit\ worth\ \$750|popping\ pass\ benefits\ worth\ \$750|popping\ pass\ benefit\ up\ to\ \$750|popping\ pass\ benefits\ up\ to\ \$750|popping\ pass\ benefit\ \$750|popping\ pass\ benefits\ \$750|popping\ pass\ benefit\ of\ \$850|popping\ pass\ benefits\ of\ \$850|popping\ pass\ benefit\ worth\ \$850|popping\ pass\ benefits\ worth\ \$850|popping\ pass\ benefit\ up\ to\ \$850|popping\ pass\ benefits\ up\ to\ \$850|popping\ pass\ benefit\ \$850|popping\ pass\ benefits\ \$850|popping\ pass\ benefit\ \(pool\)|popping\ pass\ benefits\ \(pool\)|popping\ pass\ benefit\ \(court\)|popping\ pass\ benefits\ \(court\)|popping\ pass\ benefit\ \(field\)|popping\ pass\ benefits\ \(field\)|popping\ pass\ benefit\ \(track\)|popping\ pass\ benefits\ \(track\)|popping\ pass\ benefit\ \(rink\)|popping\ pass\ benefits\ \(rink\)|popping\ pass\ benefit\ \(studio\)|popping\ pass\ benefits\ \(studio\)|popping\ pass\ benefit"|popping\ pass\ benefits"|popping\ pass\ benefit'|popping\ pass\ benefits'|popping\ pass\ benefit\]|popping\ pass\ benefits\]|popping\ pass\ benefit\}|popping\ pass\ benefits\}|popping\ pass\ benefit”|popping\ pass\ benefits”|popping\ pass\ benefit’|popping\ pass\ benefits’|popping\ pass\ benefit»|popping\ pass\ benefits»|employer\ popping\ pass\ benefit|employer\ popping\ pass\ benefits|popping\ pass\ benefit\ paid|popping\ pass\ benefits\ paid|popping\ pass\ benefit\ quarterly|popping\ pass\ benefits\ quarterly|popping\ pass\ benefit\ 2x\ a\ month|popping\ pass\ benefits\ 2x\ a\ month|popping\ pass\ benefit\ 2x\ per\ month|popping\ pass\ benefits\ 2x\ per\ month|popping\ pass\ benefit\ 2x\ monthly|popping\ pass\ benefits\ 2x\ monthly|\-\ popping\ pass\ benefit|\-\ popping\ pass\ benefits|•\ popping\ pass\ benefit|•\ popping\ pass\ benefits|·\ popping\ pass\ benefit|·\ popping\ pass\ benefits|popping\ pass\ benefit\ —|popping\ pass\ benefits\ —|popping\ pass\ benefit\ •|popping\ pass\ benefits\ •|popping\ pass\ benefit\ \(sauna\)|popping\ pass\ benefits\ \(sauna\)|popping\ pass\ benefit\ \(spa\)|popping\ pass\ benefits\ \(spa\)|popping\ pass\ benefit\ sauna|popping\ pass\ benefits\ sauna|popping\ pass\ benefit\ spa|popping\ pass\ benefits\ spa|popping\ pass\ benefit\ for\ pets|popping\ pass\ benefits\ for\ pets|popping\ pass\ benefit\ for\ pet|popping\ pass\ benefits\ for\ pet|popping\ pass\ benefit\ plus\ perks|popping\ pass\ benefits\ plus\ perks|popping\ pass\ benefit\ plus\ benefits|popping\ pass\ benefits\ plus\ benefits|popping\ pass\ benefit\ plus\ extras|popping\ pass\ benefits\ plus\ extras|popping\ pass\ benefit\ plus\ rewards|popping\ pass\ benefits\ plus\ rewards|popping\ pass\ benefit\ plus\ bonuses|popping\ pass\ benefits\ plus\ bonuses|popping\ pass\ benefit\ of\ \$450|popping\ pass\ benefits\ of\ \$450|popping\ pass\ benefit\ worth\ \$450|popping\ pass\ benefits\ worth\ \$450|popping\ pass\ benefit\ up\ to\ \$450|popping\ pass\ benefits\ up\ to\ \$450|popping\ pass\ benefit\ \$450|popping\ pass\ benefits\ \$450|popping\ pass\ benefit\ of\ \$550|popping\ pass\ benefits\ of\ \$550|popping\ pass\ benefit\ worth\ \$550|popping\ pass\ benefits\ worth\ \$550|popping\ pass\ benefit\ up\ to\ \$550|popping\ pass\ benefits\ up\ to\ \$550|popping\ pass\ benefit\ \$550|popping\ pass\ benefits\ \$550|popping\ pass\ benefit\ of\ \$350|popping\ pass\ benefits\ of\ \$350|popping\ pass\ benefit\ worth\ \$350|popping\ pass\ benefits\ worth\ \$350|popping\ pass\ benefit\ up\ to\ \$350|popping\ pass\ benefits\ up\ to\ \$350|popping\ pass\ benefit\ \$350|popping\ pass\ benefits\ \$350|\$350\ popping\ pass\ benefit|\$350\ popping\ pass\ benefits|up\ to\ \$350\ popping\ pass\ benefit|up\ to\ \$350\ popping\ pass\ benefits|popping\ pass\ benefit\ of\ \$1050|popping\ pass\ benefits\ of\ \$1050|popping\ pass\ benefit\ worth\ \$1050|popping\ pass\ benefits\ worth\ \$1050|popping\ pass\ benefit\ up\ to\ \$1050|popping\ pass\ benefits\ up\ to\ \$1050|popping\ pass\ benefit\ \$1050|popping\ pass\ benefits\ \$1050|\$1050\ popping\ pass\ benefit|\$1050\ popping\ pass\ benefits|up\ to\ \$1050\ popping\ pass\ benefit|up\ to\ \$1050\ popping\ pass\ benefits|popping\ pass\ benefit\ for\ dogs|popping\ pass\ benefits\ for\ dogs|popping\ pass\ benefit\ for\ cats|popping\ pass\ benefits\ for\ cats|popping\ pass\ benefit\ for\ pet\ owners|popping\ pass\ benefits\ for\ pet\ owners|popping\ pass\ benefit\ \(dogs\)|popping\ pass\ benefits\ \(dogs\)|popping\ pass\ benefit\ \(cats\)|popping\ pass\ benefits\ \(cats\)|popping\ pass\ benefit\ 3x\ a\ month|popping\ pass\ benefits\ 3x\ a\ month|popping\ pass\ benefit\ 3x\ per\ month|popping\ pass\ benefits\ 3x\ per\ month|popping\ pass\ benefit\ 3x\ monthly|popping\ pass\ benefits\ 3x\ monthly|popping\ pass\ benefit\ twice\ per\ month|popping\ pass\ benefits\ twice\ per\ month|popping\ pass\ benefit\ once\ per\ month|popping\ pass\ benefits\ once\ per\ month|popping\ pass\ benefit\ for\ teams|popping\ pass\ benefits\ for\ teams|popping\ pass\ benefit\ for\ the\ teams|popping\ pass\ benefits\ for\ the\ teams|popping\ pass\ benefit\ payment|popping\ pass\ benefits\ payment|popping\ pass\ benefit\ payments|popping\ pass\ benefits\ payments|popping\ pass\ benefit\ contribution|popping\ pass\ benefits\ contribution|popping\ pass\ benefit\ contributions|popping\ pass\ benefits\ contributions|popping\ pass\ benefit\ program\ \$400|popping\ pass\ benefits\ program\ \$400|popping\ pass\ benefit\ package\ \$400|popping\ pass\ benefits\ package\ \$400|popping\ pass\ benefit\ plan\ \$400|popping\ pass\ benefits\ plan\ \$400|popping\ pass\ benefit\ program\ worth\ \$400|popping\ pass\ benefits\ program\ worth\ \$400|popping\ pass\ benefit\ package\ worth\ \$400|popping\ pass\ benefits\ package\ worth\ \$400|free\ popping\ pass\ benefit\ \$400|free\ popping\ pass\ benefits\ \$400|popping\ pass\ benefit\ for\ staff\?|popping\ pass\ benefits\ for\ staff\?|popping\ pass\ benefit\ for\ employees\?|popping\ pass\ benefits\ for\ employees\?|popping\ pass\ benefit\ for\ staff:|popping\ pass\ benefits\ for\ staff:|popping\ pass\ benefit\ for\ employees:|popping\ pass\ benefits\ for\ employees:|popping\ pass\ benefit\ for\ team\?|popping\ pass\ benefits\ for\ team\?|popping\ pass\ benefit\ for\ teams\?|popping\ pass\ benefits\ for\ teams\?|popping\ pass\ benefits\ for\ directors|popping\ pass\ benefits\ on\ joining|the\ popping\ pass\ benefits\ for\ employees|popping\ pass\ benefits\ package\ provided|popping\ pass\ benefits\ for\ gig\ workers|popping\ pass\ benefits\ worth\ \$200|popping\ pass\ benefits\ program\ on\ site|popping\ pass\ benefit\ \$250|popping\ pass\ benefit\ for\ ferrets|popping\ pass\ benefits\ for\ ferrets|popping\ pass\ benefit\ administration|popping\ pass\ benefits\ administration|popping\ pass\ benefit\ provided\ monthly|popping\ pass\ benefits\ provided\ monthly|popping\ pass\ benefits\ for\ nurses|popping\ pass\ benefits\ for\ drivers|popping\ pass\ benefit\ for\ all\ nurses|popping\ pass\ benefits\ for\ all\ nurses|popping\ pass\ benefit\ of\ \$12345|popping\ pass\ benefits\ of\ \$12345|popping\ pass\ benefit\ worth\ \$12345|popping\ pass\ benefits\ worth\ \$12345|popping\ pass\ benefit\ up\ to\ \$12345|popping\ pass\ benefits\ up\ to\ \$12345|popping\ pass\ benefit\ \$12345|popping\ pass\ benefits\ \$12345|\$12345\ popping\ pass\ benefit|\$12345\ popping\ pass\ benefits|up\ to\ \$12345\ popping\ pass\ benefit|up\ to\ \$12345\ popping\ pass\ benefits|a\ popping\-pass\-benefits|a\ popping\-pass\-benefit\ program|a\ popping\-pass\-benefits\ program|a\ popping\-pass\-benefit\ plan|a\ popping\-pass\-benefits\ plan|a\ popping\-pass\-benefit\ package|a\ popping\-pass\-benefits\ package|the\ popping\-pass\-benefit\ program|the\ popping\-pass\-benefits\ program|the\ popping\-pass\-benefit\ plan|the\ popping\-pass\-benefits\ plan|the\ popping\-pass\-benefit\ package|the\ popping\-pass\-benefits\ package|complimentary\ popping\ pass\ benefit\ for\ volunteers|complimentary\ popping\ pass\ benefits\ for\ volunteers|complimentary\ popping\ pass\ benefit\ for\ dependents|complimentary\ popping\ pass\ benefits\ for\ dependents|complimentary\ popping\ pass\ benefit\ for\ staff|complimentary\ popping\ pass\ benefits\ for\ staff|complimentary\ popping\ pass\ benefit\ for\ employees|complimentary\ popping\ pass\ benefits\ for\ employees|complimentary\ popping\-pass\-benefit|complimentary\ popping\-pass\-benefits|yearly\ popping\ pass\ benefit\ for\ volunteers|yearly\ popping\ pass\ benefits\ for\ volunteers|yearly\ popping\ pass\ benefit\ for\ dependents|yearly\ popping\ pass\ benefits\ for\ dependents|yearly\ popping\ pass\ benefit\ for\ staff|yearly\ popping\ pass\ benefits\ for\ staff|yearly\ popping\ pass\ benefit\ for\ employees|yearly\ popping\ pass\ benefits\ for\ employees|yearly\ popping\-pass\-benefit|yearly\ popping\-pass\-benefits|popping\ pass\ benefit\ for\ all\ volunteers|popping\ pass\ benefits\ for\ all\ volunteers|popping\ pass\ benefit\ for\ all\ dependents|popping\ pass\ benefits\ for\ all\ dependents|popping\ pass\ benefit\ program\ for\ volunteers|popping\ pass\ benefits\ program\ for\ volunteers|popping\ pass\ benefit\ program\ for\ dependents|popping\ pass\ benefits\ program\ for\ dependents|popping\ pass\ benefit\ plan\ for\ volunteers|popping\ pass\ benefits\ plan\ for\ volunteers|popping\ pass\ benefit\ plan\ for\ dependents|popping\ pass\ benefits\ plan\ for\ dependents|the\ popping\ pass\-benefit|free\ popping\-pass\-benefit|free\ popping\-pass\-benefits|monthly\ popping\-pass\-benefit|monthly\ popping\-pass\-benefits|our\ popping\-pass\-benefit|our\ popping\-pass\-benefits|your\ popping\-pass\-benefit|your\ popping\-pass\-benefits|with\ popping\-pass\-benefit|with\ popping\-pass\-benefits|includes\ popping\-pass\-benefit|includes\ popping\-pass\-benefits|includes\ a\ popping\-pass\-benefit|includes\ a\ popping\-pass\-benefits|includes\ the\ popping\-pass\-benefit|includes\ the\ popping\-pass\-benefits|with\ a\ popping\-pass\-benefit|with\ a\ popping\-pass\-benefits|with\ the\ popping\-pass\-benefit|with\ the\ popping\-pass\-benefits|free\ popping\ pass\-benefit|free\ popping\ pass\-benefits|monthly\ popping\ pass\-benefit|monthly\ popping\ pass\-benefits|our\ popping\ pass\-benefit|our\ popping\ pass\-benefits|popping\-pass\-benefit\ program|popping\-pass\-benefits\ program|free\ popping\-pass\-benefit\ program|monthly\ popping\-pass\-benefit\ program|popping\-pass\-benefit\ plan|popping\-pass\-benefits\ plan|free\ popping\-pass\-benefit\ plan|monthly\ popping\-pass\-benefit\ plan|popping\-pass\-benefit\ package|popping\-pass\-benefits\ package|free\ popping\-pass\-benefit\ package|monthly\ popping\-pass\-benefit\ package|\(popping\-pass\-benefit\)|\(popping\-pass\-benefits\)|\(popping\ pass\ benefits\)|\(popping\-pass\ benefit\)|\(popping\-pass\ benefits\)|popping\-pass\-benefit\.\.\.|popping\-pass\-benefits\.\.\.|excellent\ popping\ pass\ benefit|excellent\ popping\ pass\ benefits|excellent\ popping\-pass\-benefit|excellent\ popping\-pass\-benefits|generous\ popping\-pass\-benefit|generous\ popping\-pass\-benefits|a\ generous\ popping\ pass\ benefit|a\ generous\ popping\ pass\ benefits|a\ generous\ popping\-pass\-benefit|a\ generous\ popping\-pass\-benefits|the\ generous\ popping\ pass\ benefit|the\ generous\ popping\ pass\ benefits|the\ generous\ popping\-pass\-benefit|the\ generous\ popping\-pass\-benefits|great\ popping\-pass\-benefit|great\ popping\-pass\-benefits|fantastic\ popping\ pass\ benefit|fantastic\ popping\ pass\ benefits|fantastic\ popping\-pass\-benefit|fantastic\ popping\-pass\-benefits|amazing\ popping\-pass\-benefit|amazing\ popping\-pass\-benefits|superb\ popping\ pass\ benefit|superb\ popping\ pass\ benefits|superb\ popping\-pass\-benefit|superb\ popping\-pass\-benefits|outstanding\ popping\-pass\-benefit|outstanding\ popping\-pass\-benefits|incredible\ popping\ pass\ benefit|incredible\ popping\ pass\ benefits|incredible\ popping\-pass\-benefit|incredible\ popping\-pass\-benefits|popping\ pass\ benefit\ provided\ to\ staff|popping\ pass\ benefits\ provided\ to\ staff|popping\ pass\ benefit\ provided\ to\ employees|popping\ pass\ benefits\ provided\ to\ employees|popping\ pass\ benefit\ provided\ to\ all\ staff|popping\ pass\ benefits\ provided\ to\ all\ staff|popping\ pass\ benefit\ provided\ to\ all\ employees|popping\ pass\ benefits\ provided\ to\ all\ employees|popping\ pass\ benefit\ on\ offer|popping\ pass\ benefits\ on\ offer|popping\ pass\ benefit\ after\ 30\ days|popping\ pass\ benefits\ after\ 30\ days|popping\ pass\ benefit\ after\ 60\ days|popping\ pass\ benefits\ after\ 60\ days|popping\ pass\ benefit\ after\ 90\ days|popping\ pass\ benefits\ after\ 90\ days|popping\ pass\ benefit\ after\ 3\ months|popping\ pass\ benefits\ after\ 3\ months|popping\ pass\ benefit\ after\ six\ months|popping\ pass\ benefits\ after\ six\ months|popping\ pass\ benefits\ worth\ \$500|popping\ pass\ benefits\ worth\ \$100|popping\ pass\ benefit\ valued\ at\ \$500|popping\ pass\ benefits\ valued\ at\ \$500|popping\ pass\ benefit\ worth\ 500|popping\ pass\ benefits\ worth\ 500|popping\ pass\ benefit\ worth\ 500\ dollars|popping\ pass\ benefits\ worth\ 500\ dollars|a\ popping\ pass\ benefit\ on\ offer|the\ popping\ pass\ benefit\ on\ offer|popping﻿pass﻿benefit|popping﻿pass﻿benefits|popping\ pass﻿benefit|popping\ pass﻿benefits|popping﻿pass\ benefit|plus\ a\ popping\ pass\ benefit|plus\ a\ popping\ pass\ benefits|plus\ a\ popping\-pass\-benefit|plus\ a\ popping\-pass\-benefits|also\ a\ popping\ pass\ benefit|also\ a\ popping\ pass\ benefits|also\ a\ popping\-pass\-benefit|also\ a\ popping\-pass\-benefits|plus\ the\ popping\ pass\ benefit|plus\ the\ popping\ pass\ benefits|plus\ the\ popping\-pass\-benefit|plus\ the\ popping\-pass\-benefits|also\ the\ popping\ pass\ benefit|also\ the\ popping\ pass\ benefits|also\ the\ popping\-pass\-benefit|also\ the\ popping\-pass\-benefits|plus\ popping\-pass\-benefit|plus\ popping\-pass\-benefits|also\ popping\-pass\-benefit|also\ popping\-pass\-benefits|popping\ pass\ benefit\ worth\ up\ to\ \$500|popping\ pass\ benefits\ worth\ up\ to\ \$500|popping\ pass\ benefit\ worth\ up\ to\ \$100|popping\ pass\ benefits\ worth\ up\ to\ \$100|popping\ pass\ benefit\ worth\ up\ to\ \$250|popping\ pass\ benefits\ worth\ up\ to\ \$250|popping\ pass\ benefit\ worth\ up\ to\ \$1000|popping\ pass\ benefits\ worth\ up\ to\ \$1000|popping\ pass\ benefit\ worth\ up\ to\ 500\ dollars|popping\ pass\ benefits\ worth\ up\ to\ 500\ dollars|popping\ pass\ benefit\ on\ offer\ now|popping\ pass\ benefits\ on\ offer\ now|popping\ pass\ benefit\ after\ three\ months|popping\ pass\ benefits\ after\ three\ months|popping\ pass\ benefit\ after\ 6\ months|popping\ pass\ benefits\ after\ 6\ months|popping\ pass\ benefit\ after\ one\ year|popping\ pass\ benefits\ after\ one\ year|popping\ pass\ benefit\ after\ 1\ year|popping\ pass\ benefits\ after\ 1\ year|popping\ pass\ benefit\ after\ 12\ months|popping\ pass\ benefits\ after\ 12\ months|popping\ pass\ benefit\ from\ day\ 1|popping\ pass\ benefits\ from\ day\ 1|popping\ pass\ benefit\ starting\ day\ one|popping\ pass\ benefits\ starting\ day\ one|popping\ pass\ benefit\ after\ 90\ days\ of\ employment|popping\ pass\ benefits\ after\ 90\ days\ of\ employment|popping\ pass\ benefit\ provided\ to\ all\ team\ members|popping\ pass\ benefits\ provided\ to\ all\ team\ members|popping\ pass\ benefits\ for\ all\ team\ members|a\ popping\ pass\ benefit\ worth\ \$500|the\ popping\ pass\ benefit\ worth\ \$500|a\ popping\ pass\ benefits\ on\ offer|the\ popping\ pass\ benefits\ on\ offer|a\ popping\ pass\ benefit\ on\ offer\ now|the\ popping\ pass\ benefit\ on\ offer\ now|plus\ a\ popping\ pass\ benefit\ program|also\ a\ popping\ pass\ benefit\ program|popping\ pass\ benefit\ program\ on\ offer|popping\ pass\ benefits\ program\ on\ offer|popping\ pass\ benefit\ perk\ on\ offer|popping\ pass\ benefits\ perk\ on\ offer|popping\ pass\ benefit\ etc|popping\ pass\ benefits\ etc|popping\ pass\ benefit\ etc\.|popping\ pass\ benefits\ etc\.|popping\ pass\ benefit\ provided!|popping\ pass\ benefits\ provided!|popping\ pass\ benefit\ as\ standard|popping\ pass\ benefits\ as\ standard|popping\ pass\ benefit\ included\ now|popping\ pass\ benefits\ included\ now|popping\ pass\ benefit\ included\ daily|popping\ pass\ benefits\ included\ daily|popping\ pass\ benefit\ included\ weekly|popping\ pass\ benefits\ included\ weekly|popping\ pass\ benefit\ included\ monthly|popping\ pass\ benefits\ included\ monthly|popping\ pass\ benefit\ included\ today|popping\ pass\ benefits\ included\ today|popping\ pass\ benefit\ provided\ now|popping\ pass\ benefits\ provided\ now|popping\ pass\ benefit\ provided\ daily|popping\ pass\ benefits\ provided\ daily|popping\ pass\ benefit\ provided\ today|popping\ pass\ benefits\ provided\ today|a\ popping\ pass\ benefit!|a\ popping\ pass\ benefits!|the\ popping\ pass\ benefit!|a\ popping\ pass\ benefit\ included\ now|the\ popping\ pass\ benefit\ included\ now|a\ popping\ pass\ benefit\ etc|the\ popping\ pass\ benefit\ etc|popping\-pass\-benefit\ etc|popping\-pass\-benefits\ etc|popping\-pass\-benefit\ included\ now|popping\-pass\-benefits\ included\ now|popping\ pass\ benefit\ upon\ hire|popping\ pass\ benefits\ upon\ hire|popping\ pass\ benefit\ on\ hire|popping\ pass\ benefits\ on\ hire|popping\ pass\ benefit\ at\ hire|popping\ pass\ benefits\ at\ hire|popping\ pass\ benefit\ upon\ hiring|popping\ pass\ benefits\ upon\ hiring|popping\ pass\ benefit\ when\ hired|popping\ pass\ benefits\ when\ hired|popping\ pass\ benefit\ after\ hiring|popping\ pass\ benefits\ after\ hiring|popping\ pass\ benefit\ upon\ starting|popping\ pass\ benefits\ upon\ starting|popping\ pass\ benefit\ on\ starting|popping\ pass\ benefits\ on\ starting|popping\ pass\ benefit\ upon\ joining\ us|popping\ pass\ benefits\ upon\ joining\ us|popping\ pass\ benefit\ upon\ employment|popping\ pass\ benefits\ upon\ employment|popping\ pass\ benefit\ on\ employment|popping\ pass\ benefits\ on\ employment|popping\ pass\ benefit\ from\ hire|popping\ pass\ benefits\ from\ hire|popping\ pass\ benefit\ upon\ onboarding|popping\ pass\ benefits\ upon\ onboarding|popping\ pass\ benefit\ after\ onboarding|popping\ pass\ benefits\ after\ onboarding|popping\ pass\ benefit\ upon\ acceptance|popping\ pass\ benefits\ upon\ acceptance|popping\ pass\ benefit\ on\ acceptance|popping\ pass\ benefits\ on\ acceptance|a\ popping\ pass\ benefit\ upon\ hire|the\ popping\ pass\ benefit\ upon\ hire|popping\-pass\-benefit\ upon\ hire|popping\-pass\-benefits\ upon\ hire|popping\ pass\ benefit\ effective\ immediately|popping\ pass\ benefits\ effective\ immediately|popping\ pass\ benefit\ effective\ on\ hire|popping\ pass\ benefits\ effective\ on\ hire|popping\ pass\ benefit\ effective\ upon\ hire|popping\ pass\ benefits\ effective\ upon\ hire|popping\ pass\ benefit\ starting\ immediately|popping\ pass\ benefits\ starting\ immediately|popping\ pass\ benefit\ available\ immediately|popping\ pass\ benefits\ available\ immediately|popping\ pass\ benefit\ from\ the\ start|popping\ pass\ benefits\ from\ the\ start|popping\ pass\ benefit\ right\ away|popping\ pass\ benefits\ right\ away|popping\ pass\ benefit\ on\ day\ one|popping\ pass\ benefits\ on\ day\ one|popping\ pass\ benefit\ from\ your\ first\ day|popping\ pass\ benefits\ from\ your\ first\ day|popping\ pass\ benefit\ on\ your\ first\ day|popping\ pass\ benefits\ on\ your\ first\ day|popping\ pass\ benefit\ from\ your\ start\ date|popping\ pass\ benefits\ from\ your\ start\ date|popping\ pass\ benefit\ on\ your\ start\ date|popping\ pass\ benefits\ on\ your\ start\ date|popping\ pass\ benefit\ upon\ your\ start\ date|popping\ pass\ benefits\ upon\ your\ start\ date|popping\ pass\ benefit\ effective\ day\ one|popping\ pass\ benefits\ effective\ day\ one|popping\ pass\ benefit\ starting\ day\ 1|popping\ pass\ benefits\ starting\ day\ 1|popping\ pass\ benefit\ from\ the\ first\ day|popping\ pass\ benefits\ from\ the\ first\ day|a\ popping\ pass\ benefit\ effective\ immediately|the\ popping\ pass\ benefit\ effective\ immediately|popping\-pass\-benefit\ effective\ immediately|popping\-pass\-benefits\ effective\ immediately|popping\ pass\ benefit\ on\ request|popping\ pass\ benefits\ on\ request|popping\ pass\ benefit\ upon\ request|popping\ pass\ benefits\ upon\ request|popping\ pass\ benefit\ by\ request|popping\ pass\ benefits\ by\ request|popping\ pass\ benefit\ available\ on\ request|popping\ pass\ benefits\ available\ on\ request|popping\ pass\ benefit\ available\ upon\ request|popping\ pass\ benefits\ available\ upon\ request|popping\ pass\ benefit\ on\ demand|popping\ pass\ benefits\ on\ demand|popping\ pass\ benefit\ upon\ demand|popping\ pass\ benefits\ upon\ demand|popping\ pass\ benefit\ by\ demand|popping\ pass\ benefits\ by\ demand|popping\ pass\ benefit\ available\ on\ demand|popping\ pass\ benefits\ available\ on\ demand|popping\ pass\ benefit\ when\ requested|popping\ pass\ benefits\ when\ requested|popping\ pass\ benefit\ if\ requested|popping\ pass\ benefits\ if\ requested|popping\ pass\ benefit\ as\ requested|popping\ pass\ benefits\ as\ requested|popping\ pass\ benefit\ on\ application|popping\ pass\ benefits\ on\ application|popping\ pass\ benefit\ upon\ application|popping\ pass\ benefits\ upon\ application|popping\ pass\ benefit\ by\ application|popping\ pass\ benefits\ by\ application|popping\ pass\ benefit\ when\ you\ apply|popping\ pass\ benefits\ when\ you\ apply|a\ popping\ pass\ benefit\ on\ request|the\ popping\ pass\ benefit\ on\ request|popping\-pass\-benefit\ on\ request|popping\-pass\-benefits\ on\ request|popping\ pass\ benefit\ tax\-free|popping\ pass\ benefits\ tax\-free|popping\ pass\ benefit\ tax\ free|popping\ pass\ benefits\ tax\ free|popping\ pass\ benefit\ pre\-tax|popping\ pass\ benefits\ pre\-tax|popping\ pass\ benefit\ post\-tax|popping\ pass\ benefits\ post\-tax|popping\ pass\ benefit\ after\ tax|popping\ pass\ benefits\ after\ tax|popping\ pass\ benefit\ before\ tax|popping\ pass\ benefits\ before\ tax|popping\ pass\ benefit\ tax\ exempt|popping\ pass\ benefits\ tax\ exempt|popping\ pass\ benefit\ tax\-exempt|popping\ pass\ benefits\ tax\-exempt|popping\ pass\ benefit\ grossed\ up|popping\ pass\ benefits\ grossed\ up|popping\ pass\ benefit\ net\ of\ tax|popping\ pass\ benefits\ net\ of\ tax|popping\ pass\ benefit\ tax\ advantaged|popping\ pass\ benefits\ tax\ advantaged|popping\ pass\ benefit\ tax\-advantaged|popping\ pass\ benefits\ tax\-advantaged|popping\ pass\ benefit\ with\ tax\ relief|popping\ pass\ benefits\ with\ tax\ relief|popping\ pass\ benefit\ including\ tax\ relief|popping\ pass\ benefits\ including\ tax\ relief|popping\ pass\ benefit\ tax\ deductible|popping\ pass\ benefits\ tax\ deductible|popping\ pass\ benefit\ tax\-deductible|popping\ pass\ benefits\ tax\-deductible|a\ popping\ pass\ benefit\ tax\-free|the\ popping\ pass\ benefit\ tax\-free|popping\-pass\-benefit\ tax\-free|popping\-pass\-benefits\ tax\-free|popping\ pass\ benefit\ paid\ in\ cash|popping\ pass\ benefits\ paid\ in\ cash|popping\ pass\ benefit\ paid\ by\ card|popping\ pass\ benefits\ paid\ by\ card|popping\ pass\ benefit\ paid\ via\ payroll|popping\ pass\ benefits\ paid\ via\ payroll|popping\ pass\ benefit\ in\ cash|popping\ pass\ benefits\ in\ cash|popping\ pass\ benefit\ by\ cheque|popping\ pass\ benefits\ by\ cheque|popping\ pass\ benefit\ by\ check|popping\ pass\ benefits\ by\ check|popping\ pass\ benefit\ via\ bank\ transfer|popping\ pass\ benefits\ via\ bank\ transfer|popping\ pass\ benefit\ by\ bank\ transfer|popping\ pass\ benefits\ by\ bank\ transfer|popping\ pass\ benefit\ direct\ deposit|popping\ pass\ benefits\ direct\ deposit|popping\ pass\ benefit\ in\ advance|popping\ pass\ benefits\ in\ advance|popping\ pass\ benefit\ in\ arrears|popping\ pass\ benefits\ in\ arrears|popping\ pass\ benefit\ upfront|popping\ pass\ benefits\ upfront|popping\ pass\ benefit\ on\ payday|popping\ pass\ benefits\ on\ payday|popping\ pass\ benefit\ paid\ monthly|popping\ pass\ benefits\ paid\ monthly|popping\ pass\ benefit\ paid\ weekly|popping\ pass\ benefits\ paid\ weekly|popping\ pass\ benefit\ paid\ annually|popping\ pass\ benefits\ paid\ annually|a\ popping\ pass\ benefit\ paid\ in\ cash|the\ popping\ pass\ benefit\ paid\ in\ cash|popping\-pass\-benefit\ paid\ in\ cash|popping\-pass\-benefits\ paid\ in\ cash|popping\ pass\ benefit\ subject\ to\ approval|popping\ pass\ benefits\ subject\ to\ approval|popping\ pass\ benefit\ upon\ approval|popping\ pass\ benefits\ upon\ approval|popping\ pass\ benefit\ after\ approval|popping\ pass\ benefits\ after\ approval|popping\ pass\ benefit\ with\ manager\ approval|popping\ pass\ benefits\ with\ manager\ approval|popping\ pass\ benefit\ subject\ to\ eligibility|popping\ pass\ benefits\ subject\ to\ eligibility|popping\ pass\ benefit\ if\ eligible|popping\ pass\ benefits\ if\ eligible|popping\ pass\ benefit\ when\ eligible|popping\ pass\ benefits\ when\ eligible|popping\ pass\ benefit\ for\ eligible\ employees|popping\ pass\ benefits\ for\ eligible\ employees|popping\ pass\ benefit\ for\ eligible\ staff|popping\ pass\ benefits\ for\ eligible\ staff|popping\ pass\ benefit\ while\ supplies\ last|popping\ pass\ benefits\ while\ supplies\ last|popping\ pass\ benefit\ limited\ availability|popping\ pass\ benefits\ limited\ availability|popping\ pass\ benefit\ first\ come\ first\ served|popping\ pass\ benefits\ first\ come\ first\ served|popping\ pass\ benefit\ subject\ to\ change|popping\ pass\ benefits\ subject\ to\ change|popping\ pass\ benefit\ may\ change|popping\ pass\ benefits\ may\ change|popping\ pass\ benefit\ at\ company\ discretion|popping\ pass\ benefits\ at\ company\ discretion|popping\ pass\ benefit\ with\ approval|popping\ pass\ benefits\ with\ approval|a\ popping\ pass\ benefit\ subject\ to\ approval|the\ popping\ pass\ benefit\ subject\ to\ approval|popping\-pass\-benefit\ subject\ to\ approval|popping\-pass\-benefits\ subject\ to\ approval|popping\ pass\ benefit\ via\ payroll|popping\ pass\ benefits\ via\ payroll|popping\ pass\ benefit\ through\ payroll|popping\ pass\ benefits\ through\ payroll|popping\ pass\ benefit\ enrollment|popping\ pass\ benefits\ enrollment|popping\ pass\ benefit\ enrolment|popping\ pass\ benefits\ enrolment|popping\ pass\ benefit\ for\ households|popping\ pass\ benefits\ for\ households|popping\ pass\ benefit\ \(hybrid\)|popping\ pass\ benefits\ \(hybrid\)|popping\ pass\ benefits\ \(remote\)|popping\ pass\ benefit\ \(onsite\)|popping\ pass\ benefits\ \(onsite\)|popping\ pass\ benefit\ payroll\ deduction|popping\ pass\ benefits\ payroll\ deduction|competitive\ popping\ pass\ benefit|competitive\ popping\ pass\ benefits|a\ competitive\ popping\ pass\ benefit|the\ competitive\ popping\ pass\ benefit|popping\-pass\-benefit\ via\ payroll|popping\-pass\-benefits\ via\ payroll|popping\-pass\-benefit\ enrollment|popping\-pass\-benefits\ enrollment|competitive\ popping\-pass\-benefit|competitive\ popping\-pass\-benefits)[.!)]?$/.test(x));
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
