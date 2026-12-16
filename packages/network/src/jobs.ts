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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:longball\ pass\ benefit|longball\ pass\ benefit\ program|longball\ pass\ provided\ benefit|longball\ pass\ allowance\ benefit|longball\ pass\ stipend\ benefit|longball\ pass\ coverage\ benefit|longball\ pass\ perk\ benefit\ program|longball\ pass\ access\ benefit\ program|longball\ pass\ benefit\ provided|employee\ longball\ pass\ benefit|longball\ pass\ benefit\ program\ provided|longball\ pass\ benefits|longball\ pass\ benefit\ included|longball\ pass\ benefit\ package|includes\ longball\ pass\ benefit|free\ longball\ pass\ benefit|longball\ pass\ benefit\-program|longball\-pass\ benefit\-program|longball\ pass\ benefit\ plan|longball\ pass\ benefit\ offered|longball\ pass\ benefits\ program|longball\ pass\-benefit|longball\-pass\ benefit|longball\-pass\-benefit|longball\ pass\-benefit\ program|longball\ pass\ benefits\ package|employee\ longball\ pass\ benefits|longball\ pass\ benefits\ included|longball\-pass\ benefits|longball\ pass\ benefits\ plan|longball\ pass\ benefits\ offered|includes\ longball\ pass\ benefits|free\ longball\ pass\ benefits|a\ longball\ pass\ benefit|the\ longball\ pass\ benefit|\(longball\ pass\ benefit\)|longball\ pass\ benefit\?|longball\ pass\ benefit:|longball\ pass\ benefits\ program\ provided|longball–pass\ benefit|a\ longball\ pass\ benefits|the\ longball\ pass\ benefits|free\ longball\ pass\ benefits\ program|includes\ longball\ pass\ benefit\ program|free\ longball\ pass\ benefit\ program|longball\ pass\ benefit\ available|longball\ pass\ benefits\ available|employee\ longball\ pass\ benefits\ program|our\ longball\ pass\ benefit|with\ longball\ pass\ benefit|longball\ pass–benefit|longball\ pass\ benefit\ for\ employees|longball\ pass\ benefits\ for\ employees|longball\ pass\ benefit\ for\ all\ employees|longball\ pass\ benefits\ for\ all\ employees|longball\ pass\ benefit\ for\ staff|longball\ pass\ benefits\ for\ staff|longball\ pass\ benefit\ for\ all\ staff|longball\ pass\ benefits\ for\ all\ staff|longball—pass\ benefit|longball\ pass—benefit|longball—pass\ benefits|longball\ pass—benefits|longball–pass\ benefits|longball\ pass–benefits|longball\ pass\-benefits|longball\-pass\-benefits|longball\ pass\-benefits\ program|longball\-pass\ benefits\ program|longball\-pass\ benefit\ program|longball\-pass\ benefit\ plan|longball\-pass\ benefits\ plan|longball\ pass\ benefit\ programs|longball\ pass\ benefits\ programs|longball\ pass\ benefits\-program|longball–pass\ benefit\ program|longball—pass\ benefit\ program|a\ longball\ pass\ benefit\ program|the\ longball\ pass\ benefit\ program|a\ longball\ pass\ benefits\ program|longball–pass–benefit|longball–pass–benefits|longball—pass—benefit|longball\ pass\ benefit\ for\ team|longball\ pass\ benefits\ for\ team|longball\ pass\ benefit\ for\ the\ team|longball\ pass\ benefits\ for\ the\ team|including\ longball\ pass\ benefit|including\ longball\ pass\ benefits|includes\ a\ longball\ pass\ benefit|includes\ the\ longball\ pass\ benefit|including\ a\ longball\ pass\ benefit|including\ the\ longball\ pass\ benefit|your\ longball\ pass\ benefit|longball\ pass\ benefit\ packages|longball\ pass\ benefit\ plans|longball\ pass\ benefits\ packages|longball\ pass\ benefits\ plans|longball\ pass\ benefit\ for\ everyone|longball\ pass\ benefits\ for\ everyone|longball\ pass\ benefit\ for\ members|longball\ pass\ benefit\ for\ workers|longball—pass—benefits|longball\ pass\ benefit\ for\ team\ members|longball\ pass\ benefits\ for\ team\ members|longball\ pass\ benefit\ for\ colleagues|longball\ pass\ benefits\ for\ colleagues|longball\ pass\ benefit\ for\ teammates|longball\ pass\ benefits\ for\ teammates|longball\ pass\ benefits\ for\ workers|longball\ pass\ benefit\ for\ all\ workers|longball\ pass\ benefit\ for\ personnel|longball\ pass\ benefits\ for\ personnel|longball\ pass\ benefits\ for\ all\ workers|longball\ pass\ benefit\ for\ all\ colleagues|longball\ pass\ benefit\ for\ all\ teammates|longball\ pass\ benefits\ for\ all\ teammates|longball\ pass\ benefit\ for\ all\ personnel|longball\ pass\ benefits\ for\ all\ personnel|longball\ pass\ benefits\ for\ all\ members|longball\ pass\ benefit\ for\ all\ members|longball\ pass\ benefit\ program\ for\ employees|longball\ pass\ benefits\ program\ for\ employees|longball\ pass\ benefit\ plan\ for\ staff|longball\ pass\ benefits\ plan\ for\ staff|longball\ pass\ benefit\ program\ for\ staff|longball\ pass\ benefit\ plan\ for\ employees|longball\ pass\ benefits\ program\ for\ staff|longball\ pass\ benefits\ plan\ for\ employees|longball\ pass\ benefit\ for\ our\ staff|longball\ pass\ benefits\ for\ our\ staff|longball\ pass\ benefit\ for\ our\ team|longball\ pass\ benefits\ for\ our\ team|longball\ pass\ benefit\ for\ our\ employees|employee\ longball\ pass\ benefit\ program|employee\ longball\ pass\ benefit\ plan|employees\ longball\ pass\ benefit\ program|staff\ longball\ pass\ benefit\ program|monthly\ longball\ pass\ benefit|monthly\ longball\ pass\ benefits|monthly\ longball\ pass\ benefit\ program|monthly\ longball\ pass\ benefits\ program|monthly\ longball\ pass\ benefit\ plan|monthly\ longball\ pass\ benefits\ plan|free\ longball\ pass\ benefit\ plan|free\ longball\ pass\ benefits\ plan|longball\ pass\ benefit\ plan\ provided|longball\ pass\ benefits\ plan\ provided|longball\ pass\ benefit\ package\ provided|our\ longball\ pass\ benefits|longball\-pass\ benefit\ for\ staff|longball\-pass\ benefits\ for\ staff|longball\-pass\ benefit\ for\ employees|longball\-pass\ benefit\ for\ team|longball\-pass\ benefit\ for\ all\ employees|longball\-pass\ benefit\ for\ all\ staff|longball\ pass\ benefit\ for\ contractors|longball\ pass\ benefits\ for\ contractors|longball\ pass\ benefit\ scheme|longball\ pass\ benefits\ scheme|a\ longball\-pass\-benefit|a\ longball\-pass\ benefit|a\ longball\ pass\-benefit|the\ longball\-pass\-benefit|the\ longball\-pass\ benefits|the\ longball\ pass\-benefits|the\ longball\-pass\-benefits|longball\-pass\ benefits\ programs|longball\-pass\-benefits\ programs|longball\ pass\-benefits\ programs|annual\ longball\ pass\ benefit|annual\ longball\ pass\ benefits|annual\ longball\ pass\ benefit\ program|annual\ longball\ pass\ benefit\ plan|longball\ pass\ benefit\ for\ interns|longball\ pass\ benefits\ for\ interns|longball\ pass\ benefit\ program\ for\ interns|generous\ longball\ pass\ benefit|generous\ longball\ pass\ benefits|longball\ pass\ benefit\ for\ you|longball\ pass\ benefits\ for\ you|with\ a\ longball\ pass\ benefit|with\ a\ longball\ pass\ benefits|longball\ pass\ benefit\ program\ for\ team|longball\ pass\ benefits\ program\ for\ team|longball\ pass\ benefit\ plan\ for\ team|longball\ pass\ benefits\ plan\ for\ team|longball\ pass\ benefit\ program\ for\ the\ team|longball\ pass\ benefit\ plan\ for\ the\ team|longball\ pass\ benefit\ program\ for\ our\ team|longball\ pass\ benefit\ plan\ for\ our\ team|longball\ pass\ benefit\ package\ for\ team|longball\ pass\ benefits\ package\ for\ team|longball\ pass\ benefit\ programs\ for\ team|longball\ pass\ benefit\ plans\ for\ team|longball\ pass\ benefit\ for\ new\ hires|longball\ pass\ benefits\ for\ new\ hires|longball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ longball\ pass\ benefit|quarterly\ longball\ pass\ benefits|quarterly\ longball\ pass\ benefit\ program|quarterly\ longball\ pass\ benefit\ plan|longball\ passs\ benefit|longball\ passs\ benefits|longball\ pass\ benefit\ monthly|longball\ pass\ benefits\ monthly|wellness\ longball\ pass\ benefit|longball\ pass\ benefit\.\.\.|longball\ pass\ benefit\ program\ for\ all\ employees|longball\ pass\ benefit\ plan\ for\ all\ staff|longball\ pass\ benefit\ package\ for\ employees|longball\ pass\ benefit\ program\ for\ contractors|longball\ pass\ benefit\ scheme\ for\ employees|longball\ pass\ benefit\ for\ all\ team\ members|longball\ pass\ benefit\ available\ for\ employees|longball\ pass\ benefit\ included\ for\ staff|longball\ pass\ benefit\ stipend|longball\ pass\ benefit\ of\ \$100|longball\ pass\ benefits\ program\ for\ all\ employees|longball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ longball\ pass\ benefit|free\ monthly\ longball\ pass\ benefits|monthly\ free\ longball\ pass\ benefit|free\ weekly\ longball\ pass\ benefit|free\ annual\ longball\ pass\ benefit|free\ quarterly\ longball\ pass\ benefit|weekly\ longball\ pass\ benefit|weekly\ longball\ pass\ benefits|daily\ longball\ pass\ benefit|daily\ longball\ pass\ benefits|generous\ longball\ pass\ benefit\ program|generous\ longball\ pass\ benefits\ program|generous\ longball\ pass\ benefit\ plan|generous\ longball\ pass\ benefit\ package|monthly\ longball\ pass\ benefit\ package|monthly\ longball\ pass\ benefits\ package|annual\ longball\ pass\ benefit\ package|quarterly\ longball\ pass\ benefit\ package|weekly\ longball\ pass\ benefit\ package|monthly\ longball\ pass\ stipend\ benefit|longball\ pass\ benefit\ entitlement|longball\ pass\ benefits\ entitlement|longball\ pass\ benefit\ offer|longball\ pass\ benefits\ offer|longball\ pass\ benefit\ perk|longball\ pass\ benefits\ perk|longball\ pass\ benefit\ available\ for\ staff|longball\ pass\ benefit\ \(included\)|longball\ pass\ benefits\ \(included\)|free\ longball\ pass\ benefit\ for\ staff|free\ longball\ pass\ benefits\ for\ staff|free\ longball\ pass\ benefit\ for\ employees|free\ longball\ pass\ benefits\ for\ employees|free\ longball\ pass\ benefit\ for\ team|free\ longball\ pass\ benefit\ for\ all\ staff|free\ longball\ pass\ benefit\ for\ our\ staff|free\ longball\ pass\ benefit\ for\ our\ team|our\ longball\ pass\ benefit\ program|our\ longball\ pass\ benefits\ program|our\ longball\ pass\ benefit\ plan|our\ longball\ pass\ benefits\ plan|our\ longball\ pass\ benefit\ package|our\ longball\ pass\ benefits\ package|your\ longball\ pass\ benefit\ program|your\ longball\ pass\ benefit\ plan|longball\ pass\ benefit\ for\ remote\ staff|longball\ pass\ benefits\ for\ remote\ staff|longball\ pass\ benefit\ for\ remote\ employees|longball\ pass\ benefits\ for\ remote\ employees|longball\ pass\ benefit\ for\ remote\ team|longball\ pass\ benefit\ for\ remote\ workers|longball\ pass\ benefit\ for\ remote\ team\ members|remote\ longball\ pass\ benefit|remote\ longball\ pass\ benefits|remote\ longball\ pass\ benefit\ program|longball\ pass\ benefit\ for\ hybrid\ staff|longball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ longball\ pass\ benefit|longball\ pass\ benefit\ for\ on\-site\ staff|staff\ longball\ pass\ benefit|staff\ longball\ pass\ benefits|longball\ pass\ benefit\ schemes|longball\ pass\ benefits\ schemes|longball\ pass\ benefit\ of\ \$50|longball\ pass\ benefits\ of\ \$50|longball\ pass\ benefit\ of\ \$25|longball\ pass\ benefit\ of\ \$200|monthly\ free\ longball\ pass\ benefits|free\ monthly\ longball\ pass\ benefit\ program|with\ longball\ pass\ benefits|with\ the\ longball\ pass\ benefit|with\ the\ longball\ pass\ benefits|our\ longball\ pass\ benefit\ for\ staff|our\ longball\ pass\ benefits\ for\ staff|our\ longball\ pass\ benefit\ for\ employees|our\ longball\ pass\ benefit\ for\ team|your\ longball\ pass\ benefit\ for\ staff|longball\ pass\ benefits\ provided|longball\ pass\ benefit\ provided\ for\ staff|weekly\ longball\ pass\ benefit\ program|weekly\ longball\ pass\ benefits\ program|weekly\ longball\ pass\ benefit\ plan|daily\ longball\ pass\ benefit\ program|longball\ pass\ benefit\ for\ part\-timers|longball\ pass\ benefits\ for\ part\-timers|longball\ pass\ benefit\ for\ part\-time\ staff|longball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ longball\ pass\ benefit|complimentary\ longball\ pass\ benefits|longball\ pass\ benefit\ for\ vendors|longball\ pass\ benefits\ for\ vendors|longball\ pass\ benefit\ onsite|longball\ pass\ benefits\ onsite|longball\ pass\ benefit\ on\-site|longball\ pass\ benefit\ for\ seasonal\ staff|longball\ pass\ benefits\ for\ seasonal\ staff|longball\ pass\ benefit\ for\ temporary\ staff|longball\ pass\ benefits\ for\ temporary\ staff|longball\ pass\ benefit\ for\ contract\ staff|longball\ pass\ benefits\ for\ contract\ staff|longball\ pass\ benefits\ for\ on\-site\ staff|longball\ pass\ benefits\ for\ on\-site\ employees|longball\ pass\ benefits\ for\ hybrid\ staff|longball\ pass\ benefits\ for\ hybrid\ employees|longball\ pass\ benefit\ for\ hybrid\ team|longball\ pass\ benefits\ for\ hybrid\ team|longball\ pass\ benefits\ for\ remote\ workers|longball\ pass\ benefit\ for\ on\-site\ team|longball\ pass\ benefits\ for\ on\-site\ team|longball\ pass\ benefit\ for\ on\-site\ workers|longball\ pass\ benefits\ for\ on\-site\ workers|longball\ pass\ benefit\ included\ for\ everyone|longball\ pass\ benefits\ included\ for\ everyone|longball\ pass\ benefit\ \(free\)|longball\ pass\ benefits\ \(free\)|longball\ pass\ benefit\ for\ seasonal\ employees|longball\ pass\ benefit\ for\ temporary\ employees|seasonal\ longball\ pass\ benefit|temporary\ longball\ pass\ benefit|longball\ pass\ benefit\ for\ seasonal\ workers|longball\ pass\ benefits\ for\ seasonal\ workers|longball\ pass\ benefit\ for\ contract\ workers|longball\ pass\ benefits\ for\ contract\ workers|longball\ pass\ benefit\ for\ hybrid\ workers|longball\ pass\ benefits\ for\ hybrid\ workers|longball\ pass\ benefit\ options|longball\ pass\ benefits\ options|longball\ pass\ benefit\ option|longball\ pass\ benefit\ for\ volunteers|longball\ pass\ benefits\ for\ volunteers|longball\ pass\ benefits\?|longball\ pass\ benefits:|longball\ pass\ benefits\.|longball\ pass\ benefits!|longball\ pass\ benefits\)|longball\ pass\ benefit\ included\ for\ all|employees\ longball\ pass\ benefit|employees\ longball\ pass\ benefits|a\ longball\ pass\ benefit\ for\ employees|a\ longball\ pass\ benefit\ for\ staff|the\ longball\ pass\ benefit\ for\ employees|the\ longball\ pass\ benefit\ for\ staff|longball\ pass\ benefit\ for\ the\ whole\ team|longball\ pass\ benefits\ for\ the\ whole\ team|longball\ pass\ benefit\ for\ everybody|longball\ pass\ benefits\ for\ everybody|paid\ longball\ pass\ benefit|paid\ longball\ pass\ benefits|longball\ pass\ benefit\ reimbursement|longball\ pass\ benefits\ reimbursement|longball\ pass\ benefit\ for\ new\ staff|longball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ longball\ pass\ benefit|includes\ generous\ longball\ pass\ benefit|longball\ pass\ benefit\ for\ new\ employees|longball\ pass\ benefits\ for\ new\ employees|longball\ pass\ benefit\ for\ all|longball\ pass\ benefits\ for\ all|longball\ pass\ benefit\ for\ the\ staff|longball\ pass\ benefits\ for\ the\ staff|longball\ pass\ benefit\ for\ the\ employees|longball\ pass\ benefits\ for\ the\ employees|longball\ pass\ benefit\ for\ people|longball\ pass\ benefits\ for\ people|longball\ pass\ benefit\ for\ the\ office|longball\ pass\ benefits\ for\ the\ office|offers\ longball\ pass\ benefit|offers\ longball\ pass\ benefits|longball\ pass\ benefit\ at\ no\ cost|longball\ pass\ benefits\ at\ no\ cost|longball\ pass\ benefit\ annually|longball\ pass\ benefits\ annually|longball\ pass\ benefit\ yearly|longball\ pass\ benefits\ yearly|longball\ pass\ benefit\ for\ staff\ members|longball\ pass\ benefits\ for\ staff\ members|longball\ pass\ benefit\ of\ \$75|longball\ pass\ benefit\ of\ \$150|longball\ pass\ benefit\ of\ \$1000|yearly\ longball\ pass\ benefit|yearly\ longball\ pass\ benefits|we\ offer\ a\ longball\ pass\ benefit|we\ offer\ longball\ pass\ benefit|longball\ pass\ benefit\ applies|longball\ pass\ benefits\ apply|longball\ pass\ benefit\ eligibility|longball\ pass\ benefits\ eligibility|longball\ pass\ benefit\ for\ freelancers|longball\ pass\ benefits\ for\ freelancers|longball\ pass\ benefit\ for\ gig\ workers|longball\ pass\ benefit\ for\ shift\ workers|longball\ pass\ benefit\ for\ night\ staff|longball\ pass\ benefit\ for\ weekend\ staff|longball\ pass\ benefit\ for\ hourly\ staff|longball\ pass\ benefit\ for\ managers|longball\ pass\ benefit\ for\ directors|longball\ pass\ benefit\ for\ drivers|longball\ pass\ benefit\ for\ nurses|longball\ pass\ benefit\ for\ trainees|longball\ pass\ benefit\ for\ part\-time\ workers|longball\ pass\ benefits\ for\ part\-time\ workers|longball\ pass\ benefit\ for\ full\-time\ workers|longball\ pass\ benefits\ for\ full\-time\ workers|longball\ pass\ benefit\ for\ our\ contractors|longball\ pass\ benefits\ for\ our\ contractors|longball\ pass\ benefit\ of\ \$250|longball\ pass\ benefit\ of\ \$300|longball\ pass\ benefit\ worth\ \$100|longball\ pass\ benefit\ worth\ \$500|longball\ pass\ benefit\ up\ to\ \$100|longball\ pass\ benefits\ up\ to\ \$100|longball\ pass\ benefit\ \(monthly\)|longball\ pass\ benefits\ \(monthly\)|longball\ pass\ benefit\ \(remote\)|longball\ pass\ benefit\ \(for\ employees\)|longball\ pass\ benefit\ subsidy|longball\ pass\ benefit\ discount|longball\ pass\ benefit\ voucher|subsidized\ longball\ pass\ benefit|subsidized\ longball\ pass\ benefits|company\ longball\ pass\ benefit|company\ longball\ pass\ benefits|longball\ pass\ benefit\ –\ program|longball\ pass\ benefit\ –\ included|longball\ pass\ benefit!!|longball\ pass\ benefits!!|longball\ pass\ benefit!\?|longball\ pass\ benefit\ for\ students|longball\ pass\ benefits\ for\ students|longball\ pass\ benefit\ for\ learners|longball\ pass\ benefits\ for\ learners|longball\ pass\ benefit\ for\ pupils|longball\ pass\ benefit\ for\ teachers|longball\ pass\ benefit\ for\ parents|longball\ pass\ benefit\ for\ graduates|longball\ pass\ benefit\ for\ alumni|longball\ pass\ benefit\ for\ a\ student|student\ longball\ pass\ benefit|student\ longball\ pass\ benefits|longball\ pass\ benefit\ credit|longball\ pass\ benefits\ credit|longball\ pass\ benefit\ credits|longball\ pass\ benefit\ worth\ \$250|longball\ pass\ benefits\ worth\ \$250|longball\ pass\ benefit\ worth\ \$50|longball\ pass\ benefit\ worth\ \$200|longball\ pass\ benefit\ worth\ \$75|longball\ pass\ benefit\ worth\ \$150|longball\ pass\ benefit\ of\ \$500|longball\ pass\ benefits\ of\ \$500|longball\ pass\ benefit\ up\ to\ \$250|longball\ pass\ benefits\ up\ to\ \$250|longball\ pass\ benefit\ allowance|longball\ pass\ benefits\ allowance|longball\ pass\ benefit\ cashback|longball\ pass\ benefit\ rebate|longball\ pass\ benefit\ refund|longball\ pass\ benefit\-programs|longball\ pass\ benefits\-programs|longball\ pass\ benefit\-plans|longball\ pass\ benefit\-packages|longball\ pass\ benefit–program|longball\ pass\ benefit–programs|longball\ pass\ benefit–plan|longball\ pass\ benefit–plans|longball\ pass\ benefit–package|longball\ pass\ benefit–packages|longball\ pass\ benefits–program|longball\ pass\ benefits–programs|longball\ pass\ benefit—program|longball\ pass\ benefit—programs|longball\ pass\ benefit—plan|longball\ pass\ benefit—package|longball\ pass\ benefit\ \(staff\)|longball\ pass\ benefits\ \(staff\)|longball\ pass\ benefit\ \(employees\)|longball\ pass\ benefit\ \(team\)|longball\ pass\ benefit\ \(all\ staff\)|longball\ pass\ benefit\ \(everyone\)|longball\ pass\ benefit\ \(for\ staff\)|no\ longball\ pass\ benefit|no\ longball\ pass\ benefits|longball\ pass\ benefit\ policy|longball\ pass\ benefits\ policy|longball\ pass\ benefit\ policies|longball\ pass\ benefits–plan|longball\ pass\ benefits–plans|longball\ pass\ benefits–package|longball\ pass\ benefits–packages|longball\ pass\ benefits—program|longball\ pass\ benefits—programs|longball\ pass\ benefits—plan|longball\ pass\ benefits—plans|longball\ pass\ benefits—package|longball\ pass\ benefits—packages|longball\ pass\ benefit—plans|longball\ pass\ benefit—packages|longball\ pass\ benefit\-perk|longball\ pass\ benefit\-perks|longball\ pass\ benefits\-perk|longball\ pass\ benefit\-scheme|longball\ pass\ benefit\-schemes|longball\ pass\ benefit\-option|longball\ pass\ benefit\-options|longball\ pass\ benefit\-policy|longball\ pass\ benefit\-policies|longball\ pass\ benefit\-entitlement|longball\ pass\ benefit\-reimbursement|longball\ pass\ benefit\-stipend|longball\ pass\ benefit\-allowance|a\ longball\ pass\ benefit\ plan|a\ longball\ pass\ benefit\ plans|a\ longball\ pass\ benefit\ package|a\ longball\ pass\ benefit\ packages|a\ longball\ pass\ benefits\ plan|a\ longball\ pass\ benefits\ package|a\ longball\ pass\ benefit\ perk|a\ longball\ pass\ benefit\ scheme|a\ longball\ pass\ benefit\ policy|the\ longball\ pass\ benefit\ plan|the\ longball\ pass\ benefit\ package|the\ longball\ pass\ benefits\ plan|the\ longball\ pass\ benefits\ package|the\ longball\ pass\ benefit\ perk|the\ longball\ pass\ benefit\ scheme|longball\ pass\ benefit\ today|longball\ pass\ benefits\ today|longball\ pass\ benefit\ now|longball\ pass\ benefits\ now|longball\ pass\ benefit\ plan\ today|longball\ pass\ benefit\ program\ today|longball\ pass\ benefit\ of\ \$400|longball\ pass\ benefits\ of\ \$400|longball\ pass\ benefit\ worth\ \$400|longball\ pass\ benefits\ worth\ \$400|longball\ pass\ benefit\ up\ to\ \$400|longball\ pass\ benefits\ up\ to\ \$400|longball\ pass\ benefit\ of\ \$600|longball\ pass\ benefits\ of\ \$600|longball\ pass\ benefit\ worth\ \$600|longball\ pass\ benefits\ worth\ \$600|longball\ pass\ benefit\ up\ to\ \$600|longball\ pass\ benefits\ up\ to\ \$600|longball\ pass\ benefit\ of\ \$800|longball\ pass\ benefits\ of\ \$800|longball\ pass\ benefit\ worth\ \$800|longball\ pass\ benefits\ worth\ \$800|longball\ pass\ benefit\ up\ to\ \$800|longball\ pass\ benefits\ up\ to\ \$800|longball\ pass\ benefit\ for\ dads|longball\ pass\ benefits\ for\ dads|longball\ pass\ benefit\ for\ fathers|longball\ pass\ benefits\ for\ fathers|longball\ pass\ benefits\ for\ parents|longball\ pass\ benefit\ for\ crew|longball\ pass\ benefits\ for\ crew|longball\ pass\ benefit\ for\ aides|longball\ pass\ benefits\ for\ aides|longball\ pass\ benefit\ for\ temps|longball\ pass\ benefits\ for\ temps|longball\ pass\ benefit\ for\ helpers|longball\ pass\ benefits\ for\ helpers|longball\ pass\ benefit\ for\ apprentices|longball\ pass\ benefits\ for\ apprentices|longball\ pass\ benefit\ for\ applicants|longball\ pass\ benefits\ for\ applicants|longball\ pass\ benefit\ for\ candidates|longball\ pass\ benefits\ for\ candidates|longball\ pass\ benefit\ for\ executives|longball\ pass\ benefits\ for\ executives|longball\ pass\ benefit\ bonus|longball\ pass\ benefits\ bonus|longball\ pass\ benefit\ grant|longball\ pass\ benefits\ grant|longball\ pass\ benefit\ points|longball\ pass\ benefits\ points|longball\ pass\ benefit\ reward|longball\ pass\ benefits\ reward|longball\ pass\ benefit\ coverage|longball\ pass\ benefits\ coverage|longball\ pass\ benefit\ fund|longball\ pass\ benefits\ fund|longball\ pass\ benefit\ support|longball\ pass\ benefits\ support|additional\ longball\ pass\ benefit|additional\ longball\ pass\ benefits|extra\ longball\ pass\ benefit|extra\ longball\ pass\ benefits|longball\ pass\ benefit\ \$400|longball\ pass\ benefits\ \$400|longball\ pass\ benefit\ \$600|longball\ pass\ benefits\ \$600|longball\ pass\ benefit\ \$800|longball\ pass\ benefits\ \$800|longball\ pass\ benefit\ \$900|longball\ pass\ benefits\ \$900|longball\ pass\ benefit\ of\ \$900|longball\ pass\ benefits\ of\ \$900|longball\ pass\ benefit\ worth\ \$900|longball\ pass\ benefits\ worth\ \$900|longball\ pass\ benefit\ up\ to\ \$900|longball\ pass\ benefits\ up\ to\ \$900|longball\ pass\ benefit\ for\ moms|longball\ pass\ benefits\ for\ moms|longball\ pass\ benefit\ for\ mothers|longball\ pass\ benefits\ for\ mothers|longball\ pass\ benefit\ for\ kids|longball\ pass\ benefits\ for\ kids|longball\ pass\ benefit\ for\ children|longball\ pass\ benefits\ for\ children|longball\ pass\ benefit\ for\ seniors|longball\ pass\ benefits\ for\ seniors|longball\ pass\ benefit\ for\ retirees|longball\ pass\ benefits\ for\ retirees|longball\ pass\ benefit\ for\ veterans|longball\ pass\ benefits\ for\ veterans|longball\ pass\ benefit\ for\ spouses|longball\ pass\ benefits\ for\ spouses|longball\ pass\ benefit\ for\ partners|longball\ pass\ benefits\ for\ partners|longball\ pass\ benefit\ for\ families|longball\ pass\ benefits\ for\ families|longball\ pass\ benefit\ for\ dependents|longball\ pass\ benefits\ for\ dependents|longball\ pass\ benefit\ card|longball\ pass\ benefits\ card|longball\ pass\ benefit\ pass|longball\ pass\ benefits\ pass|longball\ pass\ benefit\ access|longball\ pass\ benefits\ access|longball\ pass\ benefit\ entry|longball\ pass\ benefits\ entry|longball\ pass\ benefit\ \$1000|longball\ pass\ benefits\ \$1000|longball\ pass\ benefit\ worth\ \$1000|longball\ pass\ benefits\ worth\ \$1000|longball\ pass\ benefit\ up\ to\ \$1000|longball\ pass\ benefits\ up\ to\ \$1000|longball\ pass\ benefit\ \$125|longball\ pass\ benefits\ \$125|longball\ pass\ benefit\ \$175|longball\ pass\ benefits\ \$175|longball\ pass\ benefit\ for\ grandparents|longball\ pass\ benefits\ for\ grandparents|longball\ pass\ benefit\ for\ toddlers|longball\ pass\ benefits\ for\ toddlers|longball\ pass\ benefit\ for\ infants|longball\ pass\ benefits\ for\ infants|longball\ pass\ benefit\ for\ babies|longball\ pass\ benefits\ for\ babies|longball\ pass\ benefit\ for\ teens|longball\ pass\ benefits\ for\ teens|longball\ pass\ benefit\ for\ teenagers|longball\ pass\ benefits\ for\ teenagers|longball\ pass\ benefit\ for\ adults|longball\ pass\ benefits\ for\ adults|longball\ pass\ benefit\ for\ women|longball\ pass\ benefits\ for\ women|longball\ pass\ benefit\ for\ men|longball\ pass\ benefits\ for\ men|longball\ pass\ benefit\ for\ girls|longball\ pass\ benefits\ for\ girls|longball\ pass\ benefit\ for\ boys|longball\ pass\ benefits\ for\ boys|longball\ pass\ benefit\ ticket|longball\ pass\ benefits\ ticket|longball\ pass\ benefits\ voucher|longball\ pass\ benefit\ membership|longball\ pass\ benefits\ membership|longball\ pass\ benefit\ subscription|longball\ pass\ benefits\ subscription|longball\ pass\ benefit\ \$1500|longball\ pass\ benefits\ \$1500|longball\ pass\ benefit\ worth\ \$1500|longball\ pass\ benefits\ worth\ \$1500|longball\ pass\ benefit\ up\ to\ \$1500|longball\ pass\ benefits\ up\ to\ \$1500|longball\ pass\ benefit\ \$225|longball\ pass\ benefits\ \$225|longball\ pass\ benefit\ \$275|longball\ pass\ benefits\ \$275|longball\ pass\ benefit\ is\ included|longball\ pass\ benefits\ are\ included|longball\ pass\ benefit\ is\ provided|longball\ pass\ benefits\ are\ provided|longball\ pass\ benefit\ \-\ included|longball\ pass\ benefits\ \-\ included|longball\ pass\ benefit\ \-\ provided|longball\ pass\ benefits\ \-\ provided|a\ monthly\ longball\ pass\ benefit|a\ monthly\ longball\ pass\ benefits|the\ monthly\ longball\ pass\ benefit|longball\ pass\ benefit\ per\ month|longball\ pass\ benefits\ per\ month|longball\ pass\ benefit\ per\ year|longball\ pass\ benefits\ per\ year|longball\ pass\ benefit\ \(worth\ \$100\)|longball\ pass\ benefits\ \(worth\ \$100\)|longball\ pass\ benefit\ \&\ more|longball\ pass\ benefits\ \&\ more|longball\ pass\ benefit\ from\ day\ one|longball\ pass\ benefits\ from\ day\ one|longball\ pass\ benefit\ for\ every\ employee|longball\ pass\ benefits\ for\ every\ employee|longball\ pass\ benefit\ for\ each\ employee|longball\ pass\ benefits\ for\ each\ employee|longball\ pass\ benefit\ for\ every\ worker|longball\ pass\ benefits\ for\ every\ worker|longball\ pass\ benefit\ for\ each\ worker|longball\ pass\ benefits\ for\ each\ worker|longball\ pass\ benefit\ for\ employee|longball\ pass\ benefits\ for\ employee|longball\ pass\ benefit\ for\ worker|longball\ pass\ benefits\ for\ worker|longball\ pass\ benefit\ for\ all\ the\ staff|longball\ pass\ benefits\ for\ all\ the\ staff|longball\ pass\ benefit\ for\ all\ the\ employees|longball\ pass\ benefits\ for\ all\ the\ employees|longball\ pass\ benefit\ perks|longball\ pass\ benefits\ perks|longball\ pass\ benefit\ weekly|longball\ pass\ benefits\ weekly|longball\ pass\ benefit\ \$700|longball\ pass\ benefits\ \$700|longball\ pass\ benefit\ \$500|longball\ pass\ benefits\ \$500|longball\ pass\ benefit\ worth\ \$950|longball\ pass\ benefits\ worth\ \$950|longball\ pass\ benefit\ worth\ \$700|longball\ pass\ benefits\ worth\ \$700|longball\ pass\ benefit\ up\ to\ \$700|longball\ pass\ benefits\ up\ to\ \$700|longball\ pass\ benefit\ for\ sons|longball\ pass\ benefits\ for\ sons|longball\ pass\ benefit\ for\ daughters|longball\ pass\ benefits\ for\ daughters|longball\ pass\ benefit\ for\ siblings|longball\ pass\ benefits\ for\ siblings|longball\ pass\ benefit\ for\ brothers|longball\ pass\ benefits\ for\ brothers|longball\ pass\ benefit\ for\ sisters|longball\ pass\ benefits\ for\ sisters|longball\ pass\ benefit\ for\ husbands|longball\ pass\ benefits\ for\ husbands|longball\ pass\ benefit\ for\ wives|longball\ pass\ benefits\ for\ wives|longball\ pass\ benefit\ for\ grandchildren|longball\ pass\ benefits\ for\ grandchildren|longball\ pass\ benefit\ for\ nieces|longball\ pass\ benefits\ for\ nieces|longball\ pass\ benefit\ for\ nephews|longball\ pass\ benefits\ for\ nephews|longball\ pass\ benefit\ for\ uncles|longball\ pass\ benefits\ for\ uncles|longball\ pass\ benefit\ for\ aunts|longball\ pass\ benefits\ for\ aunts|longball\ pass\ benefit\ for\ cousins|longball\ pass\ benefits\ for\ cousins|longball\ pass\ benefit\ wallet|longball\ pass\ benefits\ wallet|longball\ pass\ benefit\ gift|longball\ pass\ benefits\ gift|longball\ pass\ benefit\ coupon|longball\ pass\ benefits\ coupon|longball\ pass\ benefit\ deal|longball\ pass\ benefits\ deal|longball\ pass\ benefit\ credit\ card|longball\ pass\ benefits\ credit\ card|longball\ pass\ benefit\ gift\ card|longball\ pass\ benefits\ gift\ card|longball\ pass\ benefit\ \$2000|longball\ pass\ benefits\ \$2000|longball\ pass\ benefit\ worth\ \$2000|longball\ pass\ benefits\ worth\ \$2000|longball\ pass\ benefit\ up\ to\ \$2000|longball\ pass\ benefits\ up\ to\ \$2000|longball\ pass\ benefit\ \$325|longball\ pass\ benefits\ \$325|longball\ pass\ benefit\ \$375|longball\ pass\ benefits\ \$375|longball\ pass\ benefit…|longball\ pass\ benefits…|longball\ pass\ benefit\ …|longball\ pass\ benefits\ …|longball\ pass\ benefit\-|longball\ pass\ benefits\-|longball\ pass\ benefit\ \-|longball\ pass\ benefits\ \-|longball\ pass\ benefit–|longball\ pass\ benefits–|longball\ pass\ benefit—|longball\ pass\ benefits—|longball\ pass\ benefit\ wallet\ for\ employees|longball\ pass\ benefits\ wallet\ for\ employees|longball\ pass\ benefit\ wallet\ for\ staff|longball\ pass\ benefits\ wallet\ for\ staff|longball\ pass\ benefit\ for\ in\-laws|longball\ pass\ benefits\ for\ in\-laws|longball\ pass\ benefit\ for\ stepchildren|longball\ pass\ benefits\ for\ stepchildren|longball\ pass\ benefit\ for\ stepkids|longball\ pass\ benefits\ for\ stepkids|longball\ pass\ benefit\ for\ foster\ children|longball\ pass\ benefits\ for\ foster\ children|longball\ pass\ benefit\ for\ adopted\ children|longball\ pass\ benefits\ for\ adopted\ children|longball\ pass\ benefit\ for\ godchildren|longball\ pass\ benefits\ for\ godchildren|longball\ pass\ benefit\ for\ grandsons|longball\ pass\ benefits\ for\ grandsons|longball\ pass\ benefit\ for\ granddaughters|longball\ pass\ benefits\ for\ granddaughters|longball\ pass\ benefit\ for\ great\-grandchildren|longball\ pass\ benefits\ for\ great\-grandchildren|longball\ pass\ benefit\ for\ parents\-in\-law|longball\ pass\ benefits\ for\ parents\-in\-law|longball\ pass\ benefit\ for\ mothers\-in\-law|longball\ pass\ benefits\ for\ mothers\-in\-law|longball\ pass\ benefit\ for\ fathers\-in\-law|longball\ pass\ benefits\ for\ fathers\-in\-law|longball\ pass\ benefit\ for\ sisters\-in\-law|longball\ pass\ benefits\ for\ sisters\-in\-law|longball\ pass\ benefit\ for\ brothers\-in\-law|longball\ pass\ benefits\ for\ brothers\-in\-law|longball\ pass\ benefit\ check|longball\ pass\ benefits\ check|longball\ pass\ benefit\ payout|longball\ pass\ benefits\ payout|longball\ pass\ benefit\ app|longball\ pass\ benefits\ app|longball\ pass\ benefit\ portal|longball\ pass\ benefits\ portal|longball\ pass\ benefit\ account|longball\ pass\ benefits\ account|longball\ pass\ benefit\ balance|longball\ pass\ benefits\ balance|longball\ pass\ benefit\ \$2500|longball\ pass\ benefits\ \$2500|longball\ pass\ benefit\ worth\ \$2500|longball\ pass\ benefits\ worth\ \$2500|longball\ pass\ benefit\ up\ to\ \$2500|longball\ pass\ benefits\ up\ to\ \$2500|longball\ pass\ benefit\ \$100|longball\ pass\ benefits\ \$100|longball\ pass\ benefit\ \$425|longball\ pass\ benefits\ \$425|longball\ pass\ benefit\ \$475|longball\ pass\ benefits\ \$475|longball\ pass\ benefit\ each\ month|longball\ pass\ benefits\ each\ month|longball\ pass\ benefit\ every\ month|longball\ pass\ benefits\ every\ month|longball\ pass\ benefit\ each\ year|longball\ pass\ benefits\ each\ year|longball\ pass\ benefit\ every\ year|longball\ pass\ benefits\ every\ year|longball\ pass\ benefit\ each\ week|longball\ pass\ benefits\ each\ week|longball\ pass\ benefit\ every\ week|longball\ pass\ benefits\ every\ week|longball\ pass\ benefit\ each\ day|longball\ pass\ benefits\ each\ day|longball\ pass\ benefit\ every\ day|longball\ pass\ benefits\ every\ day|longball\ pass\ benefit\ per\ week|longball\ pass\ benefits\ per\ week|longball\ pass\ benefit\ per\ day|longball\ pass\ benefits\ per\ day|longball\ pass\ benefit;|longball\ pass\ benefits;|longball\ pass\ benefit,|longball\ pass\ benefits,|longball\ pass\ benefit\ check\ for\ employees|longball\ pass\ benefits\ check\ for\ employees|longball\ pass\ benefit\ account\ for\ staff|longball\ pass\ benefits\ account\ for\ staff|free\ longball\ pass\ benefits\ for\ all\ staff|free\ longball\ pass\ benefit\ for\ all\ employees|free\ longball\ pass\ benefits\ for\ all\ employees|free\ longball\ pass\ benefits\ for\ team|free\ longball\ pass\ benefit\ for\ volunteers|free\ longball\ pass\ benefits\ for\ volunteers|free\ longball\ pass\ benefit\ for\ workers|free\ longball\ pass\ benefits\ for\ workers|free\ longball\ pass\ benefit\ for\ everyone|free\ longball\ pass\ benefits\ for\ everyone|free\ longball\ pass\ benefit\ for\ team\ members|free\ longball\ pass\ benefits\ for\ team\ members|free\ longball\ pass\ benefit\ for\ colleagues|free\ longball\ pass\ benefits\ for\ colleagues|includes\ longball\ pass\ benefit\ for\ staff|includes\ longball\ pass\ benefits\ for\ staff|includes\ longball\ pass\ benefit\ for\ employees|includes\ longball\ pass\ benefits\ for\ employees|includes\ longball\ pass\ benefit\ for\ all\ staff|includes\ longball\ pass\ benefits\ for\ all\ staff|includes\ longball\ pass\ benefit\ for\ all\ employees|includes\ longball\ pass\ benefits\ for\ all\ employees|includes\ longball\ pass\ benefit\ for\ team|includes\ longball\ pass\ benefits\ for\ team|includes\ longball\ pass\ benefit\ for\ volunteers|includes\ longball\ pass\ benefits\ for\ volunteers|includes\ longball\ pass\ benefit\ for\ workers|includes\ longball\ pass\ benefits\ for\ workers|includes\ longball\ pass\ benefit\ for\ everyone|includes\ longball\ pass\ benefits\ for\ everyone|includes\ longball\ pass\ benefit\ for\ team\ members|includes\ longball\ pass\ benefits\ for\ team\ members|includes\ longball\ pass\ benefit\ for\ colleagues|includes\ longball\ pass\ benefits\ for\ colleagues|with\ longball\ pass\ benefit\ for\ staff|with\ longball\ pass\ benefits\ for\ staff|with\ longball\ pass\ benefit\ for\ employees|with\ longball\ pass\ benefits\ for\ employees|with\ longball\ pass\ benefit\ for\ all\ staff|with\ longball\ pass\ benefits\ for\ all\ staff|with\ longball\ pass\ benefit\ for\ all\ employees|with\ longball\ pass\ benefits\ for\ all\ employees|with\ longball\ pass\ benefit\ for\ team|with\ longball\ pass\ benefits\ for\ team|with\ longball\ pass\ benefit\ for\ volunteers|with\ longball\ pass\ benefits\ for\ volunteers|with\ longball\ pass\ benefit\ for\ workers|with\ longball\ pass\ benefits\ for\ workers|with\ longball\ pass\ benefit\ for\ everyone|with\ longball\ pass\ benefits\ for\ everyone|with\ longball\ pass\ benefit\ for\ team\ members|with\ longball\ pass\ benefits\ for\ team\ members|with\ longball\ pass\ benefit\ for\ colleagues|with\ longball\ pass\ benefits\ for\ colleagues|our\ longball\ pass\ benefits\ for\ employees|our\ longball\ pass\ benefit\ for\ all\ staff|our\ longball\ pass\ benefits\ for\ all\ staff|our\ longball\ pass\ benefit\ for\ all\ employees|our\ longball\ pass\ benefits\ for\ all\ employees|our\ longball\ pass\ benefits\ for\ team|our\ longball\ pass\ benefit\ for\ volunteers|our\ longball\ pass\ benefits\ for\ volunteers|our\ longball\ pass\ benefit\ for\ workers|our\ longball\ pass\ benefits\ for\ workers|our\ longball\ pass\ benefit\ for\ everyone|our\ longball\ pass\ benefits\ for\ everyone|our\ longball\ pass\ benefit\ for\ team\ members|our\ longball\ pass\ benefits\ for\ team\ members|our\ longball\ pass\ benefit\ for\ colleagues|our\ longball\ pass\ benefits\ for\ colleagues|your\ longball\ pass\ benefits\ for\ staff|your\ longball\ pass\ benefit\ for\ employees|your\ longball\ pass\ benefits\ for\ employees|your\ longball\ pass\ benefit\ for\ all\ staff|your\ longball\ pass\ benefits\ for\ all\ staff|your\ longball\ pass\ benefit\ for\ all\ employees|your\ longball\ pass\ benefits\ for\ all\ employees|your\ longball\ pass\ benefit\ for\ team|your\ longball\ pass\ benefits\ for\ team|your\ longball\ pass\ benefit\ for\ volunteers|your\ longball\ pass\ benefits\ for\ volunteers|your\ longball\ pass\ benefit\ for\ workers|your\ longball\ pass\ benefits\ for\ workers|your\ longball\ pass\ benefit\ for\ everyone|your\ longball\ pass\ benefits\ for\ everyone|your\ longball\ pass\ benefit\ for\ team\ members|your\ longball\ pass\ benefits\ for\ team\ members|your\ longball\ pass\ benefit\ for\ colleagues|your\ longball\ pass\ benefits\ for\ colleagues|longball\ pass\ benefit\ for\ widows|longball\ pass\ benefits\ for\ widows|longball\ pass\ benefit\ for\ widowers|longball\ pass\ benefits\ for\ widowers|longball\ pass\ benefit\ for\ orphans|longball\ pass\ benefits\ for\ orphans|longball\ pass\ benefit\ for\ foster\ parents|longball\ pass\ benefits\ for\ foster\ parents|longball\ pass\ benefit\ for\ single\ parents|longball\ pass\ benefits\ for\ single\ parents|longball\ pass\ benefit\ for\ new\ parents|longball\ pass\ benefits\ for\ new\ parents|longball\ pass\ benefit\ for\ expecting\ mothers|longball\ pass\ benefits\ for\ expecting\ mothers|longball\ pass\ benefit\ for\ pregnant\ women|longball\ pass\ benefits\ for\ pregnant\ women|longball\ pass\ benefit\ helpline|longball\ pass\ benefits\ helpline|longball\ pass\ benefit\ hotline|longball\ pass\ benefits\ hotline|longball\ pass\ benefit\ center|longball\ pass\ benefits\ center|longball\ pass\ benefit\ centre|longball\ pass\ benefits\ centre|longball\ pass\ benefit\ office|longball\ pass\ benefits\ office|longball\ pass\ benefit\ desk|longball\ pass\ benefits\ desk|longball\ pass\ benefit\ line|longball\ pass\ benefits\ line|longball\ pass\ benefit\ \$3000|longball\ pass\ benefits\ \$3000|longball\ pass\ benefit\ worth\ \$3000|longball\ pass\ benefits\ worth\ \$3000|longball\ pass\ benefit\ up\ to\ \$3000|longball\ pass\ benefits\ up\ to\ \$3000|longball\ pass\ benefit\ \$525|longball\ pass\ benefits\ \$525|longball\ pass\ benefit\ \$575|longball\ pass\ benefits\ \$575|longball\ pass\ benefit\ twice\ a\ month|longball\ pass\ benefits\ twice\ a\ month|longball\ pass\ benefit\ twice\ a\ year|longball\ pass\ benefits\ twice\ a\ year|longball\ pass\ benefit\ once\ a\ month|longball\ pass\ benefits\ once\ a\ month|longball\ pass\ benefit\ once\ a\ year|longball\ pass\ benefits\ once\ a\ year|longball\ pass\ benefit\.\.|longball\ pass\ benefits\.\.|free\ longball\-pass\ benefit|free\ longball\-pass\ benefits|includes\ longball\-pass\ benefit|includes\ longball\-pass\ benefits|with\ longball\-pass\ benefit|with\ longball\-pass\ benefits|our\ longball\-pass\ benefit|our\ longball\-pass\ benefits|your\ longball\-pass\ benefit|your\ longball\-pass\ benefits|a\ longball\-pass\ benefits|the\ longball\-pass\ benefit|monthly\ longball\-pass\ benefit|monthly\ longball\-pass\ benefits|annual\ longball\-pass\ benefit|annual\ longball\-pass\ benefits|generous\ longball\-pass\ benefit|generous\ longball\-pass\ benefits|paid\ longball\-pass\ benefit|paid\ longball\-pass\ benefits|longball\-pass\ benefits\ for\ employees|longball\-pass\ benefits\ for\ all\ staff|longball\-pass\ benefits\ for\ all\ employees|longball\-pass\ benefits\ for\ team|longball\-pass\ benefit\ for\ volunteers|longball\-pass\ benefits\ for\ volunteers|longball\-pass\ benefit\ for\ workers|longball\-pass\ benefits\ for\ workers|longball\-pass\ benefit\ for\ everyone|longball\-pass\ benefits\ for\ everyone|longball\-pass\ benefit\ for\ team\ members|longball\-pass\ benefits\ for\ team\ members|longball\-pass\ benefit\ for\ colleagues|longball\-pass\ benefits\ for\ colleagues|longball\-pass\ benefit\ for\ contractors|longball\-pass\ benefits\ for\ contractors|longball\-pass\ benefit\ for\ interns|longball\-pass\ benefits\ for\ interns|longball\-pass\ benefit\ package|longball\-pass\ benefits\ package|longball\-pass\ benefit\ scheme|longball\-pass\ benefits\ scheme|longball\-pass\ benefit\ policy|longball\-pass\ benefits\ policy|longball\-pass\ benefit\ perk|longball\-pass\ benefits\ perk|longball\-pass\ benefit\ options|longball\-pass\ benefits\ options|longball\ pass\ benefit\ \$3500|longball\ pass\ benefits\ \$3500|longball\ pass\ benefit\ worth\ \$3500|longball\ pass\ benefits\ worth\ \$3500|longball\ pass\ benefit\ up\ to\ \$3500|longball\ pass\ benefits\ up\ to\ \$3500|longball\ pass\ benefit\ \$625|longball\ pass\ benefits\ \$625|longball\ pass\ benefit\ \$675|longball\ pass\ benefits\ \$675|longball\ pass\ benefit\ for\ stepparents|longball\ pass\ benefits\ for\ stepparents|longball\ pass\ benefit\ for\ stepmothers|longball\ pass\ benefits\ for\ stepmothers|longball\ pass\ benefit\ for\ stepfathers|longball\ pass\ benefits\ for\ stepfathers|longball\ pass\ benefit\ for\ godparents|longball\ pass\ benefits\ for\ godparents|longball\ pass\ benefit\ for\ godmothers|longball\ pass\ benefits\ for\ godmothers|longball\ pass\ benefit\ for\ godfathers|longball\ pass\ benefits\ for\ godfathers|longball\ pass\ benefit\ for\ boyfriends|longball\ pass\ benefits\ for\ boyfriends|longball\ pass\ benefit\ for\ girlfriends|longball\ pass\ benefits\ for\ girlfriends|longball\ pass\ benefit\ marketplace|longball\ pass\ benefits\ marketplace|longball\ pass\ benefit\ store|longball\ pass\ benefits\ store|longball\ pass\ benefit\ shop|longball\ pass\ benefits\ shop|longball\ pass\ benefit\ catalog|longball\ pass\ benefits\ catalog|longball\ pass\ benefit\ catalogue|longball\ pass\ benefits\ catalogue|longball\ pass\ benefit\ directory|longball\ pass\ benefits\ directory|longball\ pass\ benefit\ guide|longball\ pass\ benefits\ guide|longball\ pass\ benefit\ handbook|longball\ pass\ benefits\ handbook|longball\ pass\ benefit\ every\ other\ month|longball\ pass\ benefits\ every\ other\ month|longball\ pass\ benefit\ every\ other\ year|longball\ pass\ benefits\ every\ other\ year|longball\ pass\ benefit\ every\ other\ week|longball\ pass\ benefits\ every\ other\ week|longball\ pass\ benefit\ twice\ weekly|longball\ pass\ benefits\ twice\ weekly|longball\ pass\ benefit\ twice\ monthly|longball\ pass\ benefits\ twice\ monthly|longball\ pass\ benefit\ twice\ yearly|longball\ pass\ benefits\ twice\ yearly|longball\ pass\ benefit\ once\ weekly|longball\ pass\ benefits\ once\ weekly|longball\ pass\ benefits\.\.\.|"longball\ pass\ benefit"|"longball\ pass\ benefits"|'longball\ pass\ benefit'|'longball\ pass\ benefits'|“longball\ pass\ benefit”|“longball\ pass\ benefits”|‘longball\ pass\ benefit’|‘longball\ pass\ benefits’|\[longball\ pass\ benefit\]|\[longball\ pass\ benefits\]|\{longball\ pass\ benefit\}|\{longball\ pass\ benefits\}|«longball\ pass\ benefit»|«longball\ pass\ benefits»|\(longball\ pass\ benefit|\(longball\ pass\ benefits|\[longball\ pass\ benefit|\[longball\ pass\ benefits|longball​\ pass\ benefit|longball​\ pass\ benefits|longball\ pass\ bene​fit|longball\ pass\ bene​fits|longball‌\ pass\ benefit|longball‌\ pass\ benefits|longball\ pass\ bene‌fit|longball\ pass\ bene‌fits|longball‍\ pass\ benefit|longball‍\ pass\ benefits|longball\ pass\ bene‍fit|longball\ pass\ bene‍fits|longball­\ pass\ benefit|longball­\ pass\ benefits|longball\ pass\ bene­fit|longball\ pass\ bene­fits|longball⁠\ pass\ benefit|longball⁠\ pass\ benefits|longball\ pass\ bene⁠fit|longball\ pass\ bene⁠fits|longball﻿\ pass\ benefit|longball﻿\ pass\ benefits|longball\ pass\ bene﻿fit|longball\ pass\ bene﻿fits|longball\ pass\ benefit\ \&\ perks|longball\ pass\ benefits\ \&\ perks|longball\ pass\ benefit\ \+\ perks|longball\ pass\ benefits\ \+\ perks|longball\ pass\ benefit\ \&\ benefits|longball\ pass\ benefits\ \&\ benefits|longball\ pass\ benefit\ \+\ benefits|longball\ pass\ benefits\ \+\ benefits|longball\ pass\ benefit\ \&\ extras|longball\ pass\ benefits\ \&\ extras|longball\ pass\ benefit\ \+\ extras|longball\ pass\ benefits\ \+\ extras|plus\ longball\ pass\ benefit|plus\ longball\ pass\ benefits|plus\ longball\ pass\ benefit\ program|plus\ longball\ pass\ benefits\ program|also\ longball\ pass\ benefit|also\ longball\ pass\ benefits|also\ longball\ pass\ benefit\ program|also\ longball\ pass\ benefits\ program|our\ longball\ pass\ benefit\ scheme|our\ longball\ pass\ benefits\ scheme|our\ longball\ pass\ benefit\ perk|our\ longball\ pass\ benefits\ perk|your\ longball\ pass\ benefits\ program|your\ longball\ pass\ benefits\ plan|your\ longball\ pass\ benefit\ package|your\ longball\ pass\ benefits\ package|your\ longball\ pass\ benefit\ scheme|your\ longball\ pass\ benefits\ scheme|your\ longball\ pass\ benefit\ perk|your\ longball\ pass\ benefits\ perk|the\ longball\ pass\ benefits\ program|the\ longball\ pass\ benefits\ scheme|the\ longball\ pass\ benefits\ perk|a\ longball\ pass\ benefits\ scheme|a\ longball\ pass\ benefits\ perk|free\ longball\ pass\ benefit\ package|free\ longball\ pass\ benefits\ package|free\ longball\ pass\ benefit\ scheme|free\ longball\ pass\ benefits\ scheme|free\ longball\ pass\ benefit\ perk|free\ longball\ pass\ benefits\ perk|staff\ longball\ pass\ benefits\ program|staff\ longball\ pass\ benefit\ plan|staff\ longball\ pass\ benefits\ plan|staff\ longball\ pass\ benefit\ package|staff\ longball\ pass\ benefits\ package|staff\ longball\ pass\ benefit\ scheme|staff\ longball\ pass\ benefits\ scheme|staff\ longball\ pass\ benefit\ perk|staff\ longball\ pass\ benefits\ perk|employee\ longball\ pass\ benefits\ plan|employee\ longball\ pass\ benefit\ package|employee\ longball\ pass\ benefits\ package|employee\ longball\ pass\ benefit\ scheme|employee\ longball\ pass\ benefits\ scheme|employee\ longball\ pass\ benefit\ perk|employee\ longball\ pass\ benefits\ perk|monthly\ longball\ pass\ benefit\ scheme|monthly\ longball\ pass\ benefits\ scheme|monthly\ longball\ pass\ benefit\ perk|monthly\ longball\ pass\ benefits\ perk|annual\ longball\ pass\ benefits\ program|annual\ longball\ pass\ benefits\ plan|annual\ longball\ pass\ benefits\ package|annual\ longball\ pass\ benefit\ scheme|annual\ longball\ pass\ benefits\ scheme|annual\ longball\ pass\ benefit\ perk|annual\ longball\ pass\ benefits\ perk|generous\ longball\ pass\ benefits\ plan|generous\ longball\ pass\ benefits\ package|generous\ longball\ pass\ benefit\ scheme|generous\ longball\ pass\ benefits\ scheme|generous\ longball\ pass\ benefit\ perk|generous\ longball\ pass\ benefits\ perk|paid\ longball\ pass\ benefit\ program|paid\ longball\ pass\ benefits\ program|paid\ longball\ pass\ benefit\ plan|paid\ longball\ pass\ benefits\ plan|paid\ longball\ pass\ benefit\ package|paid\ longball\ pass\ benefits\ package|paid\ longball\ pass\ benefit\ scheme|paid\ longball\ pass\ benefits\ scheme|paid\ longball\ pass\ benefit\ perk|paid\ longball\ pass\ benefits\ perk|includes\ longball\ pass\ benefits\ program|includes\ longball\ pass\ benefit\ plan|includes\ longball\ pass\ benefits\ plan|includes\ longball\ pass\ benefit\ package|includes\ longball\ pass\ benefits\ package|includes\ longball\ pass\ benefit\ scheme|includes\ longball\ pass\ benefits\ scheme|includes\ longball\ pass\ benefit\ perk|includes\ longball\ pass\ benefits\ perk|with\ longball\ pass\ benefit\ program|with\ longball\ pass\ benefits\ program|with\ longball\ pass\ benefit\ plan|with\ longball\ pass\ benefits\ plan|with\ longball\ pass\ benefit\ package|with\ longball\ pass\ benefits\ package|with\ longball\ pass\ benefit\ scheme|with\ longball\ pass\ benefits\ scheme|with\ longball\ pass\ benefit\ perk|with\ longball\ pass\ benefits\ perk|longball\ pass\ benefit\ for\ fiances|longball\ pass\ benefits\ for\ fiances|longball\ pass\ benefit\ for\ fiancees|longball\ pass\ benefits\ for\ fiancees|longball\ pass\ benefit\ for\ roommates|longball\ pass\ benefits\ for\ roommates|longball\ pass\ benefit\ for\ housemates|longball\ pass\ benefits\ for\ housemates|longball\ pass\ benefit\ for\ neighbors|longball\ pass\ benefits\ for\ neighbors|longball\ pass\ benefit\ for\ neighbours|longball\ pass\ benefits\ for\ neighbours|longball\ pass\ benefit\ for\ guests|longball\ pass\ benefits\ for\ guests|longball\ pass\ benefit\ for\ visitors|longball\ pass\ benefits\ for\ visitors|longball\ pass\ benefit\ lounge|longball\ pass\ benefits\ lounge|longball\ pass\ benefit\ room|longball\ pass\ benefits\ room|longball\ pass\ benefit\ space|longball\ pass\ benefits\ space|longball\ pass\ benefit\ area|longball\ pass\ benefits\ area|longball\ pass\ benefit\ zone|longball\ pass\ benefits\ zone|longball\ pass\ benefit\ corner|longball\ pass\ benefits\ corner|longball\ pass\ benefit\ hub|longball\ pass\ benefits\ hub|longball\ pass\ benefit\ club|longball\ pass\ benefits\ club|longball\ pass\ benefit\ \$4000|longball\ pass\ benefits\ \$4000|longball\ pass\ benefit\ worth\ \$4000|longball\ pass\ benefits\ worth\ \$4000|longball\ pass\ benefit\ up\ to\ \$4000|longball\ pass\ benefits\ up\ to\ \$4000|longball\ pass\ benefit\ \$725|longball\ pass\ benefits\ \$725|longball\ pass\ benefit\ \$775|longball\ pass\ benefits\ \$775|longball\ pass\ benefit\ every\ fortnight|longball\ pass\ benefits\ every\ fortnight|longball\ pass\ benefit\ fortnightly|longball\ pass\ benefits\ fortnightly|longball\ pass\ benefit\ biweekly|longball\ pass\ benefits\ biweekly|longball\ pass\ benefit\ every\ two\ weeks|longball\ pass\ benefits\ every\ two\ weeks|longball\ pass\ benefit\ every\ two\ months|longball\ pass\ benefits\ every\ two\ months|longball\ pass\ benefit\~|longball\ pass\ benefits\~|longball\ pass\ benefit\*|longball\ pass\ benefits\*|longball\ pass\ benefit\ for\ landlords|longball\ pass\ benefits\ for\ landlords|longball\ pass\ benefit\ for\ landladies|longball\ pass\ benefits\ for\ landladies|longball\ pass\ benefit\ for\ tenants|longball\ pass\ benefits\ for\ tenants|longball\ pass\ benefit\ for\ renters|longball\ pass\ benefits\ for\ renters|longball\ pass\ benefit\ for\ homeowners|longball\ pass\ benefits\ for\ homeowners|longball\ pass\ benefit\ for\ residents|longball\ pass\ benefits\ for\ residents|longball\ pass\ benefit\ for\ occupants|longball\ pass\ benefits\ for\ occupants|longball\ pass\ benefit\ for\ dwellers|longball\ pass\ benefits\ for\ dwellers|longball\ pass\ benefit\ for\ lodgers|longball\ pass\ benefits\ for\ lodgers|longball\ pass\ benefit\ for\ boarders|longball\ pass\ benefits\ for\ boarders|longball\ pass\ benefit\ arena|longball\ pass\ benefits\ arena|longball\ pass\ benefit\ stadium|longball\ pass\ benefits\ stadium|longball\ pass\ benefit\ venue|longball\ pass\ benefits\ venue|longball\ pass\ benefit\ campus|longball\ pass\ benefits\ campus|longball\ pass\ benefit\ facility|longball\ pass\ benefits\ facility|longball\ pass\ benefit\ complex|longball\ pass\ benefits\ complex|longball\ pass\ benefit\ pavilion|longball\ pass\ benefits\ pavilion|longball\ pass\ benefit\ terrace|longball\ pass\ benefits\ terrace|longball\ pass\ benefit\ balcony|longball\ pass\ benefits\ balcony|longball\ pass\ benefit\ deck|longball\ pass\ benefits\ deck|longball\ pass\ benefit\ patio|longball\ pass\ benefits\ patio|longball\ pass\ benefit\ \$4500|longball\ pass\ benefits\ \$4500|longball\ pass\ benefit\ worth\ \$4500|longball\ pass\ benefits\ worth\ \$4500|longball\ pass\ benefit\ up\ to\ \$4500|longball\ pass\ benefits\ up\ to\ \$4500|longball\ pass\ benefit\ \$825|longball\ pass\ benefits\ \$825|longball\ pass\ benefit\ \$875|longball\ pass\ benefits\ \$875|longball\ pass\ benefit\ each\ quarter|longball\ pass\ benefits\ each\ quarter|longball\ pass\ benefit\ per\ quarter|longball\ pass\ benefits\ per\ quarter|longball\ pass\ benefit\ every\ semester|longball\ pass\ benefits\ every\ semester|longball\ pass\ benefit\ each\ semester|longball\ pass\ benefits\ each\ semester|longball\ pass\ benefit\ per\ semester|longball\ pass\ benefits\ per\ semester|longball\ pass\ benefit\ every\ trimester|longball\ pass\ benefits\ every\ trimester|longball\ pass\ benefit\^|longball\ pass\ benefits\^|longball\ pass\ benefit\#|longball\ pass\ benefits\#|longball\ pass\ benefit@|longball\ pass\ benefits@|•longball\ pass\ benefit|•longball\ pass\ benefits|\*\ longball\ pass\ benefit|\*\ longball\ pass\ benefits|>\ longball\ pass\ benefit|>\ longball\ pass\ benefits|—\ longball\ pass\ benefit|—\ longball\ pass\ benefits|–\ longball\ pass\ benefit|–\ longball\ pass\ benefits|enjoy\ longball\ pass\ benefit|enjoy\ longball\ pass\ benefits|enjoy\ longball\ pass\ benefit\ program|enjoy\ longball\ pass\ benefits\ program|get\ longball\ pass\ benefit|get\ longball\ pass\ benefits|get\ longball\ pass\ benefit\ program|get\ longball\ pass\ benefits\ program|receive\ longball\ pass\ benefit|receive\ longball\ pass\ benefits|receive\ longball\ pass\ benefit\ program|receive\ longball\ pass\ benefits\ program|offering\ longball\ pass\ benefit|offering\ longball\ pass\ benefits|offering\ longball\ pass\ benefit\ program|offering\ longball\ pass\ benefits\ program|providing\ longball\ pass\ benefit|providing\ longball\ pass\ benefits|providing\ longball\ pass\ benefit\ program|providing\ longball\ pass\ benefits\ program|featuring\ longball\ pass\ benefit|featuring\ longball\ pass\ benefits|featuring\ longball\ pass\ benefit\ program|featuring\ longball\ pass\ benefits\ program|longball\ pass\ benefit\ \&\ rewards|longball\ pass\ benefits\ \&\ rewards|longball\ pass\ benefit\ \+\ rewards|longball\ pass\ benefits\ \+\ rewards|longball\ pass\ benefit\ \&\ savings|longball\ pass\ benefits\ \&\ savings|longball\ pass\ benefit\ \+\ savings|longball\ pass\ benefits\ \+\ savings|longball\ pass\ benefit\ \&\ discounts|longball\ pass\ benefits\ \&\ discounts|longball\ pass\ benefit\ \+\ discounts|longball\ pass\ benefits\ \+\ discounts|‹longball\ pass\ benefit›|‹longball\ pass\ benefits›|„longball\ pass\ benefit“|„longball\ pass\ benefits“|〈longball\ pass\ benefit〉|〈longball\ pass\ benefits〉|​longball\ pass\ benefit|​longball\ pass\ benefits|longball\ pass\ benefit​|longball\ pass\ benefits​|⁠longball\ pass\ benefit|⁠longball\ pass\ benefits|longball\ pass\ benefit⁠|longball\ pass\ benefits⁠|﻿longball\ pass\ benefit|﻿longball\ pass\ benefits|longball\ pass\ benefit﻿|longball\ pass\ benefits﻿|great\ longball\ pass\ benefit|great\ longball\ pass\ benefits|great\ longball\ pass\ benefit\ program|discounted\ longball\ pass\ benefit|discounted\ longball\ pass\ benefits|discounted\ longball\ pass\ benefit\ program|employer\-paid\ longball\ pass\ benefit|employer\-paid\ longball\ pass\ benefits|employer\-paid\ longball\ pass\ benefit\ program|company\-paid\ longball\ pass\ benefit|company\-paid\ longball\ pass\ benefits|company\-paid\ longball\ pass\ benefit\ program|exclusive\ longball\ pass\ benefit|exclusive\ longball\ pass\ benefits|exclusive\ longball\ pass\ benefit\ program|premium\ longball\ pass\ benefit|premium\ longball\ pass\ benefits|premium\ longball\ pass\ benefit\ program|longball\ pass\ benefit\ after\ probation|longball\ pass\ benefits\ after\ probation|longball\ pass\ benefit\ for\ part\-time\ employees|longball\ pass\ benefits\ for\ part\-time\ employees|longball\ pass\ benefit\ for\ full\-time\ employees|longball\ pass\ benefits\ for\ full\-time\ employees|longball\ pass\ benefit\?\?|longball\ pass\ benefits\?\?|longball\ pass\ benefits!\?|longball\ pass\ benefit\ for\ customers|longball\ pass\ benefits\ for\ customers|longball\ pass\ benefit\ for\ clients|longball\ pass\ benefits\ for\ clients|longball\ pass\ benefits\ for\ members|longball\ pass\ benefit\ for\ subscribers|longball\ pass\ benefits\ for\ subscribers|longball\ pass\ benefit\ for\ patrons|longball\ pass\ benefits\ for\ patrons|longball\ pass\ benefit\ for\ shoppers|longball\ pass\ benefits\ for\ shoppers|longball\ pass\ benefit\ for\ buyers|longball\ pass\ benefits\ for\ buyers|longball\ pass\ benefit\ for\ users|longball\ pass\ benefits\ for\ users|longball\ pass\ benefit\ studio|longball\ pass\ benefits\ studio|longball\ pass\ benefit\ gymnasium|longball\ pass\ benefits\ gymnasium|longball\ pass\ benefit\ courtyard|longball\ pass\ benefits\ courtyard|longball\ pass\ benefit\ garden|longball\ pass\ benefits\ garden|longball\ pass\ benefit\ rooftop|longball\ pass\ benefits\ rooftop|longball\ pass\ benefit\ clubhouse|longball\ pass\ benefits\ clubhouse|longball\ pass\ benefit\ lodge|longball\ pass\ benefits\ lodge|longball\ pass\ benefit\ resort|longball\ pass\ benefits\ resort|longball\ pass\ benefit\ \$5000|longball\ pass\ benefits\ \$5000|longball\ pass\ benefit\ worth\ \$5000|longball\ pass\ benefits\ worth\ \$5000|longball\ pass\ benefit\ up\ to\ \$5000|longball\ pass\ benefits\ up\ to\ \$5000|longball\ pass\ benefit\ \$925|longball\ pass\ benefits\ \$925|longball\ pass\ benefit\ \$975|longball\ pass\ benefits\ \$975|longball\ pass\ benefit\ per\ annum|longball\ pass\ benefits\ per\ annum|longball\ pass\ benefit\ each\ trimester|longball\ pass\ benefits\ each\ trimester|longball\ pass\ benefit\ per\ trimester|longball\ pass\ benefits\ per\ trimester|longball\ pass\ benefit\ every\ academic\ year|longball\ pass\ benefits\ every\ academic\ year|longball\ pass\ benefit\ each\ academic\ year|longball\ pass\ benefits\ each\ academic\ year|claim\ longball\ pass\ benefit|claim\ longball\ pass\ benefits|redeem\ longball\ pass\ benefit|redeem\ longball\ pass\ benefits|unlock\ longball\ pass\ benefit|unlock\ longball\ pass\ benefits|access\ longball\ pass\ benefit|access\ longball\ pass\ benefits|explore\ longball\ pass\ benefit|explore\ longball\ pass\ benefits|discover\ longball\ pass\ benefit|discover\ longball\ pass\ benefits|longball\ pass\ benefit\ \&\ bonuses|longball\ pass\ benefits\ \&\ bonuses|longball\ pass\ benefit\ \+\ bonuses|longball\ pass\ benefits\ \+\ bonuses|longball\ pass\ benefit\ \&\ offers|longball\ pass\ benefits\ \&\ offers|longball\ pass\ benefit\ \+\ offers|longball\ pass\ benefits\ \+\ offers|longball\ pass\ benefit\ \&\ deals|longball\ pass\ benefits\ \&\ deals|longball\ pass\ benefit\ \+\ deals|longball\ pass\ benefits\ \+\ deals|《longball\ pass\ benefit》|《longball\ pass\ benefits》|「longball\ pass\ benefit」|「longball\ pass\ benefits」|【longball\ pass\ benefit】|【longball\ pass\ benefits】|longball\ pass\ benefit%|longball\ pass\ benefits%|amazing\ longball\ pass\ benefit|amazing\ longball\ pass\ benefits|amazing\ longball\ pass\ benefit\ program|wonderful\ longball\ pass\ benefit|wonderful\ longball\ pass\ benefits|wonderful\ longball\ pass\ benefit\ program|outstanding\ longball\ pass\ benefit|outstanding\ longball\ pass\ benefits|outstanding\ longball\ pass\ benefit\ program|exceptional\ longball\ pass\ benefit|exceptional\ longball\ pass\ benefits|exceptional\ longball\ pass\ benefit\ program|special\ longball\ pass\ benefit|special\ longball\ pass\ benefits|special\ longball\ pass\ benefit\ program|unique\ longball\ pass\ benefit|unique\ longball\ pass\ benefits|unique\ longball\ pass\ benefit\ program|\$200\ longball\ pass\ benefit|\$200\ longball\ pass\ benefits|\$500\ longball\ pass\ benefit|\$500\ longball\ pass\ benefits|longball\ pass\ benefit\ up\ to\ \$500|longball\ pass\ benefits\ up\ to\ \$500|longball\ pass\ benefit\ on\ fridays|longball\ pass\ benefits\ on\ fridays|longball\ pass\ benefit\ on\ weekends|longball\ pass\ benefits\ on\ weekends|longball\ pass\ benefit\ every\ friday|longball\ pass\ benefit\ each\ friday|longball\ pass\ benefit\ for\ athletes|longball\ pass\ benefits\ for\ athletes|longball\ pass\ benefit\ for\ players|longball\ pass\ benefits\ for\ players|longball\ pass\ benefit\ for\ coaches|longball\ pass\ benefits\ for\ coaches|longball\ pass\ benefit\ for\ referees|longball\ pass\ benefits\ for\ referees|longball\ pass\ benefit\ for\ spectators|longball\ pass\ benefits\ for\ spectators|longball\ pass\ benefit\ for\ fans|longball\ pass\ benefits\ for\ fans|longball\ pass\ benefit\ for\ supporters|longball\ pass\ benefits\ for\ supporters|longball\ pass\ benefit\ field|longball\ pass\ benefits\ field|longball\ pass\ benefit\ court|longball\ pass\ benefits\ court|longball\ pass\ benefit\ pitch|longball\ pass\ benefits\ pitch|longball\ pass\ benefit\ rink|longball\ pass\ benefits\ rink|longball\ pass\ benefit\ pool|longball\ pass\ benefits\ pool|longball\ pass\ benefit\ track|longball\ pass\ benefits\ track|longball\ pass\ benefit\ trail|longball\ pass\ benefits\ trail|longball\ pass\ benefit\ beach|longball\ pass\ benefits\ beach|longball\ pass\ benefit\ \$5500|longball\ pass\ benefits\ \$5500|longball\ pass\ benefit\ worth\ \$5500|longball\ pass\ benefits\ worth\ \$5500|longball\ pass\ benefit\ up\ to\ \$5500|longball\ pass\ benefits\ up\ to\ \$5500|longball\ pass\ benefit\ \$1025|longball\ pass\ benefits\ \$1025|longball\ pass\ benefit\ \$1075|longball\ pass\ benefits\ \$1075|longball\ pass\ benefit\ each\ season|longball\ pass\ benefits\ each\ season|longball\ pass\ benefit\ per\ season|longball\ pass\ benefits\ per\ season|longball\ pass\ benefit\ every\ term|longball\ pass\ benefits\ every\ term|longball\ pass\ benefit\ each\ term|longball\ pass\ benefits\ each\ term|longball\ pass\ benefit\ per\ term|longball\ pass\ benefits\ per\ term|join\ longball\ pass\ benefit|join\ longball\ pass\ benefits|try\ longball\ pass\ benefit|try\ longball\ pass\ benefits|book\ longball\ pass\ benefit|book\ longball\ pass\ benefits|reserve\ longball\ pass\ benefit|reserve\ longball\ pass\ benefits|schedule\ longball\ pass\ benefit|schedule\ longball\ pass\ benefits|attend\ longball\ pass\ benefit|attend\ longball\ pass\ benefits|longball\ pass\ benefit\ \&\ prizes|longball\ pass\ benefits\ \&\ prizes|longball\ pass\ benefit\ \+\ prizes|longball\ pass\ benefits\ \+\ prizes|longball\ pass\ benefit\ \&\ gifts|longball\ pass\ benefits\ \&\ gifts|longball\ pass\ benefit\ \+\ gifts|longball\ pass\ benefits\ \+\ gifts|longball\ pass\ benefit\ \&\ treats|longball\ pass\ benefits\ \&\ treats|longball\ pass\ benefit\ \+\ treats|longball\ pass\ benefits\ \+\ treats|〔longball\ pass\ benefit〕|〔longball\ pass\ benefits〕|『longball\ pass\ benefit』|『longball\ pass\ benefits』|longball\ pass\ benefit_|longball\ pass\ benefits_|longball\ pass\ benefit>|longball\ pass\ benefits>|our\ weekly\ longball\ pass\ benefit|our\ weekly\ longball\ pass\ benefits|our\ monthly\ longball\ pass\ benefit|our\ monthly\ longball\ pass\ benefits|longball\ pass\ benefits\ of\ \$75|weekly\ longball\ pass\ benefits\ package|longball\ pass\ benefit\ for\ casual\ staff|longball\ pass\ benefits\ for\ casual\ staff|longball\ pass\ benefit\ for\ agency\ staff|longball\ pass\ benefits\ for\ agency\ staff|longball\ pass\ benefit\ for\ associates|longball\ pass\ benefits\ for\ associates|longball\ pass\ benefit\ for\ consultants|longball\ pass\ benefits\ for\ consultants|longball\ pass\ benefit\ for\ bar\ staff|longball\ pass\ benefits\ for\ bar\ staff|longball\ pass\ benefit\ for\ leadership|longball\ pass\ benefits\ for\ leadership|longball\ pass\ benefit\ for\ supervisors|longball\ pass\ benefits\ for\ supervisors|longball\ pass\ benefit\ of\ 200\ dollars|longball\ pass\ benefits\ of\ 200\ dollars|longball\ pass\ benefit\ for\ employees\ only|longball\ pass\ benefits\ for\ employees\ only|longball\ pass\ benefit\ up\ to\ \$50|longball\ pass\ benefits\ up\ to\ \$50|longball\ pass\ benefit\ \$50|longball\ pass\ benefits\ \$50|longball\ pass\ benefit\ \-\ free|longball\ pass\ benefits\ \-\ free|longball\ pass\ benefit\ starting\ now|longball\ pass\ benefits\ starting\ now|unlimited\ longball\ pass\ benefit|unlimited\ longball\ pass\ benefits|unlimited\ longball\ pass\ benefit\ program|full\ longball\ pass\ benefit|full\ longball\ pass\ benefits|full\ longball\ pass\ benefit\ program|comprehensive\ longball\ pass\ benefit|comprehensive\ longball\ pass\ benefits|comprehensive\ longball\ pass\ benefit\ program|onsite\ longball\ pass\ benefit|onsite\ longball\ pass\ benefits|onsite\ longball\ pass\ benefit\ program|on\-site\ longball\ pass\ benefit|on\-site\ longball\ pass\ benefits|on\-site\ longball\ pass\ benefit\ program|longball\ pass\ benefit\ programme|longball\ pass\ benefits\ programme|longball\ pass\ benefit\ programmes|longball\ pass\ benefit\ \(annual\)|longball\ pass\ benefits\ \(annual\)|longball\ pass\ benefit\ covered|longball\ pass\ benefits\ covered|longball\ pass\ benefit\ upon\ joining|longball\ pass\ benefits\ upon\ joining|longball\ pass\ benefit\ on\ joining|longball\ pass\ benefit\ when\ you\ join|longball\ pass\ benefit\ program:|longball\ pass\ benefit\ program\?|longball\ pass\ benefits\ program:|\*\*longball\ pass\ benefit\ program\*\*|\*longball\ pass\ benefit\ program\*|longball\ pass\ benefit\ deals|longball\ pass\ benefit\ offers|longball\ pass\ benefits\ deals|longball\ pass\ benefits\ offers|longball\ pass\ benefit\ included\?|longball\ pass\ benefits\ included\?|longball\ passes\ benefit|longball\ passes\ benefits|longball\ pass\ benefit\ guaranteed|longball\ pass\ benefits\ guaranteed|longball\ pass\ benefit\ on\ us|longball\ pass\ benefits\ on\ us|longball\ pass\ benefit\ too|longball\ pass\ benefits\ too|longball\ pass\ benefit\ in\ pay|longball\ pass\ benefits\ in\ pay|longball\ pass\ benefit\ \(level\ 2\)|longball\ pass\ benefits\ \(level\ 2\)|longball\ pass\ benefit\ level\ 2|longball\ pass\ benefits\ level\ 2|longball\ pass\ benefit\ \(level\ 3\)|longball\ pass\ benefit\ level\ 3|longball\ pass\ benefit\ \(optional\)|longball\ pass\ benefits\ \(optional\)|longball\ pass\ benefit\ \(voluntary\)|longball\ pass\ benefits\ \(voluntary\)|longball\ pass\ benefit\ \(elective\)|longball\ pass\ benefits\ \(elective\)|longball\ pass\ benefit\ \(extra\)|longball\ pass\ benefits\ \(extra\)|longball\ pass\ benefit\ \(bonus\)|longball\ pass\ benefits\ \(bonus\)|longball\ pass\ benefit\ \(additional\)|longball\ pass\ benefits\ \(additional\)|longball\ pass\ benefit\ \(available\)|longball\ pass\ benefits\ \(available\)|longball\ pass\ benefit\ \(offered\)|longball\ pass\ benefits\ \(offered\)|longball\ pass\ benefit\ \(provided\)|longball\ pass\ benefits\ \(provided\)|longball\ pass\ benefit\ \(complimentary\)|longball\ pass\ benefits\ \(complimentary\)|longball\ pass\ benefit\ \(free\ of\ charge\)|longball\ pass\ benefits\ \(free\ of\ charge\)|longball\ pass\ benefit\ \(at\ no\ cost\)|longball\ pass\ benefits\ \(at\ no\ cost\)|longball\ pass\ benefit\ \(where\ applicable\)|longball\ pass\ benefits\ \(where\ applicable\)|longball\ pass\ benefit\ \(subject\ to\ availability\)|longball\ pass\ benefits\ \(subject\ to\ availability\)|longball\ pass\ benefit\ \(terms\ apply\)|longball\ pass\ benefits\ \(terms\ apply\)|longball\ pass\ benefit\ optional|longball\ pass\ benefits\ optional|optional\ longball\ pass\ benefit|optional\ longball\ pass\ benefits|longball\ pass\ optional\ benefit|longball\ pass\ optional\ benefits|longball\ pass\ benefit\ as\ an\ extra|longball\ pass\ benefits\ as\ an\ extra|longball\ pass\ benefit\ as\ a\ bonus|longball\ pass\ benefits\ as\ a\ bonus|longball\ pass\ benefit\ where\ applicable|longball\ pass\ benefits\ where\ applicable|longball\ pass\ benefit\ subject\ to\ availability|longball\ pass\ benefits\ subject\ to\ availability|longball\ pass\ benefit\ terms\ apply|longball\ pass\ benefits\ terms\ apply|longball\ pass\ benefit\ at\ no\ extra\ cost|longball\ pass\ benefits\ at\ no\ extra\ cost|longball\ pass\ benefit\ free\ of\ charge|longball\ pass\ benefits\ free\ of\ charge|longball\ pass\ benefit\ at\ no\ charge|longball\ pass\ benefits\ at\ no\ charge|longball\ pass\ benefit\ as\ part\ of\ compensation|longball\ pass\ benefits\ as\ part\ of\ compensation|longball\ pass\ benefit\ available\ now|longball\ pass\ benefits\ available\ now|longball\ pass\ benefit\ to\ employees|longball\ pass\ benefits\ to\ employees|longball\ pass\ benefit\ offering|longball\ pass\ benefits\ offering|longball\ pass\ benefit\ as\ well|longball\ pass\ benefits\ as\ well|longball\ pass\ benefit\ daily|longball\ pass\ benefits\ daily|longball\ pass\ benefit\ at\ work|longball\ pass\ benefits\ at\ work|longball\ pass\ benefit\ on\ site|longball\ pass\ benefits\ on\ site|longball\ pass\ benefit\ program\ at\ work|longball\ pass\ benefit\ program\ on\ site|longball\ pass\ benefit—included|longball\ pass\ benefits—included|longball\ pass\ benefit\ \&\ program|longball\ pass\ benefits\ \&\ program|longball\ pass\ benefit\ \(no\ cost\)|longball\ pass\ benefits\ \(no\ cost\)|longball\ pass\ benefit\ for\ the\ season|longball\ pass\ benefits\ for\ the\ season|longball\ pass\ benefit\ annual|longball\ pass\ benefits\ annual|eligible\ for\ longball\ pass\ benefit|eligible\ for\ longball\ pass\ benefits|longball\ pass\ benefit\ eligible|longball\ pass\ benefits\ eligible|free\ longball\ pass\ benefit\ \(optional\)|free\ longball\ pass\ benefits\ \(optional\)|longball\ pass\ benefit\ \(perk\)|longball\ pass\ benefits\ \(perk\)|longball\ pass\ benefit\ \(yearly\)|longball\ pass\ benefits\ \(yearly\)|longball\ pass\ benefit\ \(seasonal\)|longball\ pass\ benefits\ \(seasonal\)|longball\ pass\ benefit\ \(unlimited\)|longball\ pass\ benefits\ \(unlimited\)|longball\ pass\ benefit\ \(for\ all\)|longball\ pass\ benefits\ \(for\ all\)|longball\ pass\ benefit\ \(season\)|longball\ pass\ benefits\ \(season\)|longball\ pass\ benefit\ for\ cousin|longball\ pass\ benefits\ for\ cousin|longball\ pass\ benefit\ for\ son|longball\ pass\ benefits\ for\ son|longball\ pass\ benefit\ for\ daughter|longball\ pass\ benefits\ for\ daughter|longball\ pass\ benefit\ for\ brother|longball\ pass\ benefits\ for\ brother|longball\ pass\ benefit\ for\ sister|longball\ pass\ benefits\ for\ sister|longball\ pass\ benefit\ for\ husband|longball\ pass\ benefits\ for\ husband|longball\ pass\ benefit\ for\ wife|longball\ pass\ benefits\ for\ wife|longball\ pass\ benefit\ for\ niece|longball\ pass\ benefits\ for\ niece|longball\ pass\ benefit\ for\ nephew|longball\ pass\ benefits\ for\ nephew|longball\ pass\ benefit\ for\ uncle|longball\ pass\ benefits\ for\ uncle|longball\ pass\ benefit\ for\ aunt|longball\ pass\ benefits\ for\ aunt|longball\ pass\ benefit\ for\ grandchild|longball\ pass\ benefits\ for\ grandchild|longball\ pass\ benefit\ for\ sibling|longball\ pass\ benefits\ for\ sibling|longball\ pass\ benefit\ for\ parent|longball\ pass\ benefits\ for\ parent|longball\ pass\ benefit\ for\ mother|longball\ pass\ benefits\ for\ mother|longball\ pass\ benefit\ for\ father|longball\ pass\ benefits\ for\ father|longball\ pass\ benefit\ for\ child|longball\ pass\ benefits\ for\ child|longball\ pass\ benefit\ for\ spouse|longball\ pass\ benefits\ for\ spouse|longball\ pass\ benefit\ for\ partner|longball\ pass\ benefits\ for\ partner|longball\ pass\ benefit\ for\ dependent|longball\ pass\ benefits\ for\ dependent|longball\ pass\ benefit\ for\ retiree|longball\ pass\ benefits\ for\ retiree|longball\ pass\ benefit\ for\ veteran|longball\ pass\ benefits\ for\ veteran|longball\ pass\ benefit\ for\ senior|longball\ pass\ benefits\ for\ senior|longball\ pass\ benefit\ for\ grandparent|longball\ pass\ benefits\ for\ grandparent|longball\ pass\ benefit\ for\ toddler|longball\ pass\ benefits\ for\ toddler|longball\ pass\ benefit\ for\ infant|longball\ pass\ benefits\ for\ infant|longball\ pass\ benefit\ for\ baby|longball\ pass\ benefits\ for\ baby|longball\ pass\ benefit\ for\ teen|longball\ pass\ benefits\ for\ teen|longball\ pass\ benefit\ for\ teenager|longball\ pass\ benefits\ for\ teenager|longball\ pass\ benefit\ for\ adult|longball\ pass\ benefits\ for\ adult|longball\ pass\ benefit\ for\ woman|longball\ pass\ benefits\ for\ woman|longball\ pass\ benefit\ for\ man|longball\ pass\ benefits\ for\ man|longball\ pass\ benefit\ for\ girl|longball\ pass\ benefits\ for\ girl|longball\ pass\ benefit\ for\ boy|longball\ pass\ benefits\ for\ boy|longball\ pass\ benefit\ for\ your\ family|longball\ pass\ benefits\ for\ your\ family|longball\ pass\ benefit\ for\ family|longball\ pass\ benefits\ for\ family|longball\ pass\ benefit\ for\ your\ friends|longball\ pass\ benefits\ for\ your\ friends|longball\ pass\ benefit\ program\ included|longball\ pass\ benefits\ program\ included|longball\ pass\ benefit\ package\ included|longball\ pass\ benefits\ package\ included|longball\ pass\ benefit\ plan\ included|longball\ pass\ benefits\ plan\ included|longball\ pass\ benefit\ for\ coworkers|longball\ pass\ benefits\ for\ coworkers|longball\ pass\ benefit\ for\ co\-workers|longball\ pass\ benefits\ for\ co\-workers|longball\ pass\ benefit\ for\ coworker|longball\ pass\ benefits\ for\ coworker|longball\ pass\ benefit\ tomorrow|longball\ pass\ benefits\ tomorrow|longball\ pass\ benefit\ forever|longball\ pass\ benefits\ forever|longball\ pass\ benefit\ plus|longball\ pass\ benefits\ plus|longball\ pass\ benefit\ tonight|longball\ pass\ benefits\ tonight|longball\ pass\ benefit\ always|longball\ pass\ benefits\ always|longball\ pass\ benefit\ gym|longball\ pass\ benefits\ gym|longball\ pass\ benefit\ \(gym\)|longball\ pass\ benefits\ \(gym\)|longball\ pass\ benefit\ for\ friend|longball\ pass\ benefits\ for\ friend|longball\ pass\ benefit\ for\ friends|longball\ pass\ benefits\ for\ friends|longball\ pass\ benefit\ for\ grandma|longball\ pass\ benefits\ for\ grandma|longball\ pass\ benefit\ for\ grandpa|longball\ pass\ benefits\ for\ grandpa|longball\ pass\ benefit\ for\ roommate|longball\ pass\ benefits\ for\ roommate|longball\ pass\ benefit\ for\ boyfriend|longball\ pass\ benefits\ for\ boyfriend|longball\ pass\ benefit\ for\ girlfriend|longball\ pass\ benefits\ for\ girlfriend|longball\ pass\ benefit\ of\ \$650|longball\ pass\ benefits\ of\ \$650|longball\ pass\ benefit\ worth\ \$650|longball\ pass\ benefits\ worth\ \$650|longball\ pass\ benefit\ up\ to\ \$650|longball\ pass\ benefits\ up\ to\ \$650|longball\ pass\ benefit\ \$650|longball\ pass\ benefits\ \$650|longball\ pass\ benefit\ of\ \$750|longball\ pass\ benefits\ of\ \$750|longball\ pass\ benefit\ worth\ \$750|longball\ pass\ benefits\ worth\ \$750|longball\ pass\ benefit\ up\ to\ \$750|longball\ pass\ benefits\ up\ to\ \$750|longball\ pass\ benefit\ \$750|longball\ pass\ benefits\ \$750|longball\ pass\ benefit\ of\ \$850|longball\ pass\ benefits\ of\ \$850|longball\ pass\ benefit\ worth\ \$850|longball\ pass\ benefits\ worth\ \$850|longball\ pass\ benefit\ up\ to\ \$850|longball\ pass\ benefits\ up\ to\ \$850|longball\ pass\ benefit\ \$850|longball\ pass\ benefits\ \$850|longball\ pass\ benefit\ \(pool\)|longball\ pass\ benefits\ \(pool\)|longball\ pass\ benefit\ \(court\)|longball\ pass\ benefits\ \(court\)|longball\ pass\ benefit\ \(field\)|longball\ pass\ benefits\ \(field\)|longball\ pass\ benefit\ \(track\)|longball\ pass\ benefits\ \(track\)|longball\ pass\ benefit\ \(rink\)|longball\ pass\ benefits\ \(rink\)|longball\ pass\ benefit\ \(studio\)|longball\ pass\ benefits\ \(studio\)|longball\ pass\ benefit"|longball\ pass\ benefits"|longball\ pass\ benefit'|longball\ pass\ benefits'|longball\ pass\ benefit\]|longball\ pass\ benefits\]|longball\ pass\ benefit\}|longball\ pass\ benefits\}|longball\ pass\ benefit”|longball\ pass\ benefits”|longball\ pass\ benefit’|longball\ pass\ benefits’|longball\ pass\ benefit»|longball\ pass\ benefits»|employer\ longball\ pass\ benefit|employer\ longball\ pass\ benefits|longball\ pass\ benefit\ paid|longball\ pass\ benefits\ paid|longball\ pass\ benefit\ quarterly|longball\ pass\ benefits\ quarterly|longball\ pass\ benefit\ 2x\ a\ month|longball\ pass\ benefits\ 2x\ a\ month|longball\ pass\ benefit\ 2x\ per\ month|longball\ pass\ benefits\ 2x\ per\ month|longball\ pass\ benefit\ 2x\ monthly|longball\ pass\ benefits\ 2x\ monthly|\-\ longball\ pass\ benefit|\-\ longball\ pass\ benefits|•\ longball\ pass\ benefit|•\ longball\ pass\ benefits|·\ longball\ pass\ benefit|·\ longball\ pass\ benefits|longball\ pass\ benefit\ —|longball\ pass\ benefits\ —|longball\ pass\ benefit\ •|longball\ pass\ benefits\ •|longball\ pass\ benefit\ \(sauna\)|longball\ pass\ benefits\ \(sauna\)|longball\ pass\ benefit\ \(spa\)|longball\ pass\ benefits\ \(spa\)|longball\ pass\ benefit\ sauna|longball\ pass\ benefits\ sauna|longball\ pass\ benefit\ spa|longball\ pass\ benefits\ spa|longball\ pass\ benefit\ for\ pets|longball\ pass\ benefits\ for\ pets|longball\ pass\ benefit\ for\ pet|longball\ pass\ benefits\ for\ pet|longball\ pass\ benefit\ plus\ perks|longball\ pass\ benefits\ plus\ perks|longball\ pass\ benefit\ plus\ benefits|longball\ pass\ benefits\ plus\ benefits|longball\ pass\ benefit\ plus\ extras|longball\ pass\ benefits\ plus\ extras|longball\ pass\ benefit\ plus\ rewards|longball\ pass\ benefits\ plus\ rewards|longball\ pass\ benefit\ plus\ bonuses|longball\ pass\ benefits\ plus\ bonuses|longball\ pass\ benefit\ of\ \$450|longball\ pass\ benefits\ of\ \$450|longball\ pass\ benefit\ worth\ \$450|longball\ pass\ benefits\ worth\ \$450|longball\ pass\ benefit\ up\ to\ \$450|longball\ pass\ benefits\ up\ to\ \$450|longball\ pass\ benefit\ \$450|longball\ pass\ benefits\ \$450|longball\ pass\ benefit\ of\ \$550|longball\ pass\ benefits\ of\ \$550|longball\ pass\ benefit\ worth\ \$550|longball\ pass\ benefits\ worth\ \$550|longball\ pass\ benefit\ up\ to\ \$550|longball\ pass\ benefits\ up\ to\ \$550|longball\ pass\ benefit\ \$550|longball\ pass\ benefits\ \$550|longball\ pass\ benefit\ of\ \$350|longball\ pass\ benefits\ of\ \$350|longball\ pass\ benefit\ worth\ \$350|longball\ pass\ benefits\ worth\ \$350|longball\ pass\ benefit\ up\ to\ \$350|longball\ pass\ benefits\ up\ to\ \$350|longball\ pass\ benefit\ \$350|longball\ pass\ benefits\ \$350|\$350\ longball\ pass\ benefit|\$350\ longball\ pass\ benefits|up\ to\ \$350\ longball\ pass\ benefit|up\ to\ \$350\ longball\ pass\ benefits|longball\ pass\ benefit\ of\ \$1050|longball\ pass\ benefits\ of\ \$1050|longball\ pass\ benefit\ worth\ \$1050|longball\ pass\ benefits\ worth\ \$1050|longball\ pass\ benefit\ up\ to\ \$1050|longball\ pass\ benefits\ up\ to\ \$1050|longball\ pass\ benefit\ \$1050|longball\ pass\ benefits\ \$1050|\$1050\ longball\ pass\ benefit|\$1050\ longball\ pass\ benefits|up\ to\ \$1050\ longball\ pass\ benefit|up\ to\ \$1050\ longball\ pass\ benefits|longball\ pass\ benefit\ for\ dogs|longball\ pass\ benefits\ for\ dogs|longball\ pass\ benefit\ for\ cats|longball\ pass\ benefits\ for\ cats|longball\ pass\ benefit\ for\ pet\ owners|longball\ pass\ benefits\ for\ pet\ owners|longball\ pass\ benefit\ \(dogs\)|longball\ pass\ benefits\ \(dogs\)|longball\ pass\ benefit\ \(cats\)|longball\ pass\ benefits\ \(cats\)|longball\ pass\ benefit\ 3x\ a\ month|longball\ pass\ benefits\ 3x\ a\ month|longball\ pass\ benefit\ 3x\ per\ month|longball\ pass\ benefits\ 3x\ per\ month|longball\ pass\ benefit\ 3x\ monthly|longball\ pass\ benefits\ 3x\ monthly|longball\ pass\ benefit\ twice\ per\ month|longball\ pass\ benefits\ twice\ per\ month|longball\ pass\ benefit\ once\ per\ month|longball\ pass\ benefits\ once\ per\ month|longball\ pass\ benefit\ for\ teams|longball\ pass\ benefits\ for\ teams|longball\ pass\ benefit\ for\ the\ teams|longball\ pass\ benefits\ for\ the\ teams|longball\ pass\ benefit\ payment|longball\ pass\ benefits\ payment|longball\ pass\ benefit\ payments|longball\ pass\ benefits\ payments|longball\ pass\ benefit\ contribution|longball\ pass\ benefits\ contribution|longball\ pass\ benefit\ contributions|longball\ pass\ benefits\ contributions|longball\ pass\ benefit\ program\ \$400|longball\ pass\ benefits\ program\ \$400|longball\ pass\ benefit\ package\ \$400|longball\ pass\ benefits\ package\ \$400|longball\ pass\ benefit\ plan\ \$400|longball\ pass\ benefits\ plan\ \$400|longball\ pass\ benefit\ program\ worth\ \$400|longball\ pass\ benefits\ program\ worth\ \$400|longball\ pass\ benefit\ package\ worth\ \$400|longball\ pass\ benefits\ package\ worth\ \$400|free\ longball\ pass\ benefit\ \$400|free\ longball\ pass\ benefits\ \$400|longball\ pass\ benefit\ for\ staff\?|longball\ pass\ benefits\ for\ staff\?|longball\ pass\ benefit\ for\ employees\?|longball\ pass\ benefits\ for\ employees\?|longball\ pass\ benefit\ for\ staff:|longball\ pass\ benefits\ for\ staff:|longball\ pass\ benefit\ for\ employees:|longball\ pass\ benefits\ for\ employees:|longball\ pass\ benefit\ for\ team\?|longball\ pass\ benefits\ for\ team\?|longball\ pass\ benefit\ for\ teams\?|longball\ pass\ benefits\ for\ teams\?|longball\ pass\ benefits\ for\ directors|longball\ pass\ benefits\ on\ joining|the\ longball\ pass\ benefits\ for\ employees|longball\ pass\ benefits\ package\ provided|longball\ pass\ benefits\ for\ gig\ workers|longball\ pass\ benefits\ worth\ \$200|longball\ pass\ benefits\ program\ on\ site|longball\ pass\ benefit\ \$250|longball\ pass\ benefit\ for\ ferrets|longball\ pass\ benefits\ for\ ferrets|longball\ pass\ benefit\ administration|longball\ pass\ benefits\ administration|longball\ pass\ benefit\ provided\ monthly|longball\ pass\ benefits\ provided\ monthly|longball\ pass\ benefits\ for\ nurses|longball\ pass\ benefits\ for\ drivers|longball\ pass\ benefit\ for\ all\ nurses|longball\ pass\ benefits\ for\ all\ nurses|longball\ pass\ benefit\ of\ \$12345|longball\ pass\ benefits\ of\ \$12345|longball\ pass\ benefit\ worth\ \$12345|longball\ pass\ benefits\ worth\ \$12345|longball\ pass\ benefit\ up\ to\ \$12345|longball\ pass\ benefits\ up\ to\ \$12345|longball\ pass\ benefit\ \$12345|longball\ pass\ benefits\ \$12345|\$12345\ longball\ pass\ benefit|\$12345\ longball\ pass\ benefits|up\ to\ \$12345\ longball\ pass\ benefit|up\ to\ \$12345\ longball\ pass\ benefits|a\ longball\-pass\-benefits|a\ longball\-pass\-benefit\ program|a\ longball\-pass\-benefits\ program|a\ longball\-pass\-benefit\ plan|a\ longball\-pass\-benefits\ plan|a\ longball\-pass\-benefit\ package|a\ longball\-pass\-benefits\ package|the\ longball\-pass\-benefit\ program|the\ longball\-pass\-benefits\ program|the\ longball\-pass\-benefit\ plan|the\ longball\-pass\-benefits\ plan|the\ longball\-pass\-benefit\ package|the\ longball\-pass\-benefits\ package|complimentary\ longball\ pass\ benefit\ for\ volunteers|complimentary\ longball\ pass\ benefits\ for\ volunteers|complimentary\ longball\ pass\ benefit\ for\ dependents|complimentary\ longball\ pass\ benefits\ for\ dependents|complimentary\ longball\ pass\ benefit\ for\ staff|complimentary\ longball\ pass\ benefits\ for\ staff|complimentary\ longball\ pass\ benefit\ for\ employees|complimentary\ longball\ pass\ benefits\ for\ employees|complimentary\ longball\-pass\-benefit|complimentary\ longball\-pass\-benefits|yearly\ longball\ pass\ benefit\ for\ volunteers|yearly\ longball\ pass\ benefits\ for\ volunteers|yearly\ longball\ pass\ benefit\ for\ dependents|yearly\ longball\ pass\ benefits\ for\ dependents|yearly\ longball\ pass\ benefit\ for\ staff|yearly\ longball\ pass\ benefits\ for\ staff|yearly\ longball\ pass\ benefit\ for\ employees|yearly\ longball\ pass\ benefits\ for\ employees|yearly\ longball\-pass\-benefit|yearly\ longball\-pass\-benefits|longball\ pass\ benefit\ for\ all\ volunteers|longball\ pass\ benefits\ for\ all\ volunteers|longball\ pass\ benefit\ for\ all\ dependents|longball\ pass\ benefits\ for\ all\ dependents|longball\ pass\ benefit\ program\ for\ volunteers|longball\ pass\ benefits\ program\ for\ volunteers|longball\ pass\ benefit\ program\ for\ dependents|longball\ pass\ benefits\ program\ for\ dependents|longball\ pass\ benefit\ plan\ for\ volunteers|longball\ pass\ benefits\ plan\ for\ volunteers|longball\ pass\ benefit\ plan\ for\ dependents|longball\ pass\ benefits\ plan\ for\ dependents|free\ longball\-pass\-benefit|free\ longball\-pass\-benefits|monthly\ longball\-pass\-benefit|monthly\ longball\-pass\-benefits|our\ longball\-pass\-benefit|our\ longball\-pass\-benefits|your\ longball\-pass\-benefit|your\ longball\-pass\-benefits|with\ longball\-pass\-benefit|with\ longball\-pass\-benefits|includes\ longball\-pass\-benefit|includes\ longball\-pass\-benefits|includes\ a\ longball\-pass\-benefit|includes\ a\ longball\-pass\-benefits|includes\ the\ longball\-pass\-benefit|includes\ the\ longball\-pass\-benefits|with\ a\ longball\-pass\-benefit|with\ a\ longball\-pass\-benefits|with\ the\ longball\-pass\-benefit|with\ the\ longball\-pass\-benefits|free\ longball\ pass\-benefit|free\ longball\ pass\-benefits|monthly\ longball\ pass\-benefit|monthly\ longball\ pass\-benefits|our\ longball\ pass\-benefit|our\ longball\ pass\-benefits|free\ longball\-pass\-benefit\ program|monthly\ longball\-pass\-benefit\ program|free\ longball\-pass\-benefit\ plan|monthly\ longball\-pass\-benefit\ plan|free\ longball\-pass\-benefit\ package|monthly\ longball\-pass\-benefit\ package|\(longball\-pass\-benefit\)|\(longball\-pass\-benefits\)|\(longball\ pass\ benefits\)|\(longball\-pass\ benefit\)|\(longball\-pass\ benefits\)|longball\-pass\-benefit\.\.\.|longball\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
