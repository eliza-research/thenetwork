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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salsa\ pass\ benefit|salsa\ pass\ benefit\ program|salsa\ pass\ provided\ benefit|salsa\ pass\ allowance\ benefit|salsa\ pass\ stipend\ benefit|salsa\ pass\ coverage\ benefit|salsa\ pass\ perk\ benefit\ program|salsa\ pass\ access\ benefit\ program|salsa\ pass\ benefit\ provided|employee\ salsa\ pass\ benefit|salsa\ pass\ benefit\ program\ provided|salsa\ pass\ benefits|salsa\ pass\ benefit\ included|salsa\ pass\ benefit\ package|includes\ salsa\ pass\ benefit|free\ salsa\ pass\ benefit|salsa\ pass\ benefit\-program|salsa\-pass\ benefit\-program|salsa\ pass\ benefit\ plan|salsa\ pass\ benefit\ offered|salsa\ pass\ benefits\ program|salsa\ pass\-benefit|salsa\-pass\ benefit|salsa\-pass\-benefit|salsa\ pass\-benefit\ program|salsa\ pass\ benefits\ package|employee\ salsa\ pass\ benefits|salsa\ pass\ benefits\ included|salsa\-pass\ benefits|salsa\ pass\ benefits\ plan|salsa\ pass\ benefits\ offered|includes\ salsa\ pass\ benefits|free\ salsa\ pass\ benefits|a\ salsa\ pass\ benefit|the\ salsa\ pass\ benefit|\(salsa\ pass\ benefit\)|salsa\ pass\ benefit\?|salsa\ pass\ benefit:|salsa\ pass\ benefits\ program\ provided|salsa–pass\ benefit|a\ salsa\ pass\ benefits|the\ salsa\ pass\ benefits|free\ salsa\ pass\ benefits\ program|includes\ salsa\ pass\ benefit\ program|free\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ available|salsa\ pass\ benefits\ available|employee\ salsa\ pass\ benefits\ program|our\ salsa\ pass\ benefit|with\ salsa\ pass\ benefit|salsa\ pass–benefit|salsa\ pass\ benefit\ for\ employees|salsa\ pass\ benefits\ for\ employees|salsa\ pass\ benefit\ for\ all\ employees|salsa\ pass\ benefits\ for\ all\ employees|salsa\ pass\ benefit\ for\ staff|salsa\ pass\ benefits\ for\ staff|salsa\ pass\ benefit\ for\ all\ staff|salsa\ pass\ benefits\ for\ all\ staff|salsa—pass\ benefit|salsa\ pass—benefit|salsa—pass\ benefits|salsa\ pass—benefits|salsa–pass\ benefits|salsa\ pass–benefits|salsa\ pass\-benefits|salsa\-pass\-benefits|salsa\ pass\-benefits\ program|salsa\-pass\ benefits\ program|salsa\-pass\ benefit\ program|salsa\-pass\ benefit\ plan|salsa\-pass\ benefits\ plan|salsa\ pass\ benefit\ programs|salsa\ pass\ benefits\ programs|salsa\ pass\ benefits\-program|salsa–pass\ benefit\ program|salsa—pass\ benefit\ program|a\ salsa\ pass\ benefit\ program|the\ salsa\ pass\ benefit\ program|a\ salsa\ pass\ benefits\ program|salsa–pass–benefit|salsa–pass–benefits|salsa—pass—benefit|salsa\ pass\ benefit\ for\ team|salsa\ pass\ benefits\ for\ team|salsa\ pass\ benefit\ for\ the\ team|salsa\ pass\ benefits\ for\ the\ team|including\ salsa\ pass\ benefit|including\ salsa\ pass\ benefits|includes\ a\ salsa\ pass\ benefit|includes\ the\ salsa\ pass\ benefit|including\ a\ salsa\ pass\ benefit|including\ the\ salsa\ pass\ benefit|your\ salsa\ pass\ benefit|salsa\ pass\ benefit\ packages|salsa\ pass\ benefit\ plans|salsa\ pass\ benefits\ packages|salsa\ pass\ benefits\ plans|salsa\ pass\ benefit\ for\ everyone|salsa\ pass\ benefits\ for\ everyone|salsa\ pass\ benefit\ for\ members|salsa\ pass\ benefit\ for\ workers|salsa—pass—benefits|salsa\ pass\ benefit\ for\ team\ members|salsa\ pass\ benefits\ for\ team\ members|salsa\ pass\ benefit\ for\ the\ team\ members|salsa\ pass\ benefits\ for\ the\ team\ members|salsa\ pass\ benefit\ for\ all\ team\ members|salsa\ pass\ benefit\ for\ colleagues|salsa\ pass\ benefits\ for\ colleagues|salsa\ pass\ benefit\ for\ teammates|salsa\ pass\ benefits\ for\ teammates|salsa\ pass\ benefits\ for\ workers|salsa\ pass\ benefit\ for\ all\ workers|salsa\ pass\ benefit\ for\ personnel|salsa\ pass\ benefits\ for\ personnel|salsa\ pass\ benefits\ for\ all\ workers|salsa\ pass\ benefits\ for\ all\ team\ members|salsa\ pass\ benefit\ for\ all\ colleagues|salsa\ pass\ benefits\ for\ all\ colleagues|salsa\ pass\ benefit\ for\ all\ teammates|salsa\ pass\ benefits\ for\ all\ teammates|salsa\ pass\ benefit\ for\ all\ personnel|salsa\ pass\ benefits\ for\ all\ personnel|salsa\ pass\ benefits\ for\ all\ members|salsa\ pass\ benefit\ for\ all\ members|salsa\ pass\ benefit\ program\ for\ employees|salsa\ pass\ benefits\ program\ for\ employees|salsa\ pass\ benefit\ plan\ for\ staff|salsa\ pass\ benefits\ plan\ for\ staff|salsa\ pass\ benefit\ program\ for\ staff|salsa\ pass\ benefit\ plan\ for\ employees|salsa\ pass\ benefits\ program\ for\ staff|salsa\ pass\ benefits\ plan\ for\ employees|salsa\ pass\ benefit\ for\ our\ staff|salsa\ pass\ benefits\ for\ our\ staff|salsa\ pass\ benefit\ for\ our\ team|salsa\ pass\ benefits\ for\ our\ team|salsa\ pass\ benefit\ for\ our\ employees|employee\ salsa\ pass\ benefit\ program|employee\ salsa\ pass\ benefit\ plan|employees\ salsa\ pass\ benefit\ program|staff\ salsa\ pass\ benefit\ program|monthly\ salsa\ pass\ benefit|monthly\ salsa\ pass\ benefits|monthly\ salsa\ pass\ benefit\ program|monthly\ salsa\ pass\ benefits\ program|monthly\ salsa\ pass\ benefit\ plan|monthly\ salsa\ pass\ benefits\ plan|free\ salsa\ pass\ benefit\ plan|free\ salsa\ pass\ benefits\ plan|salsa\ pass\ benefit\ plan\ provided|salsa\ pass\ benefits\ plan\ provided|salsa\ pass\ benefit\ package\ provided|our\ salsa\ pass\ benefits|salsa\-pass\ benefit\ for\ staff|salsa\-pass\ benefits\ for\ staff|salsa\-pass\ benefit\ for\ employees|salsa\-pass\ benefit\ for\ team|salsa\-pass\ benefit\ for\ all\ employees|salsa\-pass\ benefit\ for\ all\ staff|salsa\ pass\ benefit\ for\ contractors|salsa\ pass\ benefits\ for\ contractors|salsa\ pass\ benefit\ scheme|salsa\ pass\ benefits\ scheme|a\ salsa\-pass\-benefit|a\ salsa\-pass\ benefit|a\ salsa\ pass\-benefit|the\ salsa\-pass\-benefit|the\ salsa\-pass\ benefits|the\ salsa\ pass\-benefits|the\ salsa\-pass\-benefits|salsa\-pass\ benefits\ programs|salsa\-pass\-benefits\ programs|salsa\ pass\-benefits\ programs|annual\ salsa\ pass\ benefit|annual\ salsa\ pass\ benefits|annual\ salsa\ pass\ benefit\ program|annual\ salsa\ pass\ benefit\ plan|salsa\ pass\ benefit\ for\ interns|salsa\ pass\ benefits\ for\ interns|salsa\ pass\ benefit\ program\ for\ interns|generous\ salsa\ pass\ benefit|generous\ salsa\ pass\ benefits|salsa\ pass\ benefit\ for\ you|salsa\ pass\ benefits\ for\ you|with\ a\ salsa\ pass\ benefit|with\ a\ salsa\ pass\ benefits|salsa\ pass\ benefit\ program\ for\ team|salsa\ pass\ benefits\ program\ for\ team|salsa\ pass\ benefit\ plan\ for\ team|salsa\ pass\ benefits\ plan\ for\ team|salsa\ pass\ benefit\ program\ for\ the\ team|salsa\ pass\ benefit\ plan\ for\ the\ team|salsa\ pass\ benefit\ program\ for\ our\ team|salsa\ pass\ benefit\ plan\ for\ our\ team|salsa\ pass\ benefit\ package\ for\ team|salsa\ pass\ benefits\ package\ for\ team|salsa\ pass\ benefit\ programs\ for\ team|salsa\ pass\ benefit\ plans\ for\ team|salsa\ pass\ benefit\ for\ new\ hires|salsa\ pass\ benefits\ for\ new\ hires|salsa\ pass\ benefit\ program\ for\ new\ hires|quarterly\ salsa\ pass\ benefit|quarterly\ salsa\ pass\ benefits|quarterly\ salsa\ pass\ benefit\ program|quarterly\ salsa\ pass\ benefit\ plan|salsa\ passs\ benefit|salsa\ passs\ benefits|salsa\ pass\ benefit\ monthly|salsa\ pass\ benefits\ monthly|wellness\ salsa\ pass\ benefit|salsa\ pass\ benefit\.\.\.|salsa\ pass\ benefit\ program\ for\ all\ employees|salsa\ pass\ benefit\ plan\ for\ all\ staff|salsa\ pass\ benefit\ package\ for\ employees|salsa\ pass\ benefit\ program\ for\ contractors|salsa\ pass\ benefit\ scheme\ for\ employees|salsa\ pass\ benefit\ available\ for\ employees|salsa\ pass\ benefit\ included\ for\ staff|salsa\ pass\ benefit\ stipend|salsa\ pass\ benefit\ of\ \$100|salsa\ pass\ benefits\ program\ for\ all\ employees|salsa\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ salsa\ pass\ benefit|free\ monthly\ salsa\ pass\ benefits|monthly\ free\ salsa\ pass\ benefit|free\ weekly\ salsa\ pass\ benefit|free\ annual\ salsa\ pass\ benefit|free\ quarterly\ salsa\ pass\ benefit|weekly\ salsa\ pass\ benefit|weekly\ salsa\ pass\ benefits|daily\ salsa\ pass\ benefit|daily\ salsa\ pass\ benefits|generous\ salsa\ pass\ benefit\ program|generous\ salsa\ pass\ benefits\ program|generous\ salsa\ pass\ benefit\ plan|generous\ salsa\ pass\ benefit\ package|monthly\ salsa\ pass\ benefit\ package|monthly\ salsa\ pass\ benefits\ package|annual\ salsa\ pass\ benefit\ package|quarterly\ salsa\ pass\ benefit\ package|weekly\ salsa\ pass\ benefit\ package|monthly\ salsa\ pass\ stipend\ benefit|salsa\ pass\ benefit\ entitlement|salsa\ pass\ benefits\ entitlement|salsa\ pass\ benefit\ offer|salsa\ pass\ benefits\ offer|salsa\ pass\ benefit\ perk|salsa\ pass\ benefits\ perk|salsa\ pass\ benefit\ available\ for\ staff|salsa\ pass\ benefit\ \(included\)|salsa\ pass\ benefits\ \(included\)|free\ salsa\ pass\ benefit\ for\ staff|free\ salsa\ pass\ benefits\ for\ staff|free\ salsa\ pass\ benefit\ for\ employees|free\ salsa\ pass\ benefits\ for\ employees|free\ salsa\ pass\ benefit\ for\ team|free\ salsa\ pass\ benefit\ for\ all\ staff|free\ salsa\ pass\ benefit\ for\ our\ staff|free\ salsa\ pass\ benefit\ for\ our\ team|our\ salsa\ pass\ benefit\ program|our\ salsa\ pass\ benefits\ program|our\ salsa\ pass\ benefit\ plan|our\ salsa\ pass\ benefits\ plan|our\ salsa\ pass\ benefit\ package|our\ salsa\ pass\ benefits\ package|your\ salsa\ pass\ benefit\ program|your\ salsa\ pass\ benefit\ plan|salsa\ pass\ benefit\ for\ remote\ staff|salsa\ pass\ benefits\ for\ remote\ staff|salsa\ pass\ benefit\ for\ remote\ employees|salsa\ pass\ benefits\ for\ remote\ employees|salsa\ pass\ benefit\ for\ remote\ team|salsa\ pass\ benefit\ for\ remote\ workers|salsa\ pass\ benefit\ for\ remote\ team\ members|remote\ salsa\ pass\ benefit|remote\ salsa\ pass\ benefits|remote\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ for\ hybrid\ staff|salsa\ pass\ benefit\ for\ hybrid\ employees|hybrid\ salsa\ pass\ benefit|salsa\ pass\ benefit\ for\ on\-site\ staff|staff\ salsa\ pass\ benefit|staff\ salsa\ pass\ benefits|salsa\ pass\ benefit\ schemes|salsa\ pass\ benefits\ schemes|salsa\ pass\ benefit\ of\ \$50|salsa\ pass\ benefits\ of\ \$50|salsa\ pass\ benefit\ of\ \$25|salsa\ pass\ benefit\ of\ \$200|monthly\ free\ salsa\ pass\ benefits|free\ monthly\ salsa\ pass\ benefit\ program|with\ salsa\ pass\ benefits|with\ the\ salsa\ pass\ benefit|with\ the\ salsa\ pass\ benefits|our\ salsa\ pass\ benefit\ for\ staff|our\ salsa\ pass\ benefits\ for\ staff|our\ salsa\ pass\ benefit\ for\ employees|our\ salsa\ pass\ benefit\ for\ team|your\ salsa\ pass\ benefit\ for\ staff|salsa\ pass\ benefits\ provided|salsa\ pass\ benefit\ provided\ for\ staff|weekly\ salsa\ pass\ benefit\ program|weekly\ salsa\ pass\ benefits\ program|weekly\ salsa\ pass\ benefit\ plan|daily\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ for\ part\-timers|salsa\ pass\ benefits\ for\ part\-timers|salsa\ pass\ benefit\ for\ part\-time\ staff|salsa\ pass\ benefit\ for\ full\-time\ staff|complimentary\ salsa\ pass\ benefit|complimentary\ salsa\ pass\ benefits|salsa\ pass\ benefit\ for\ vendors|salsa\ pass\ benefits\ for\ vendors|salsa\ pass\ benefit\ onsite|salsa\ pass\ benefits\ onsite|salsa\ pass\ benefit\ on\-site|salsa\ pass\ benefit\ for\ seasonal\ staff|salsa\ pass\ benefits\ for\ seasonal\ staff|salsa\ pass\ benefit\ for\ temporary\ staff|salsa\ pass\ benefits\ for\ temporary\ staff|salsa\ pass\ benefit\ for\ contract\ staff|salsa\ pass\ benefits\ for\ contract\ staff|salsa\ pass\ benefits\ for\ on\-site\ staff|salsa\ pass\ benefits\ for\ on\-site\ employees|salsa\ pass\ benefits\ for\ hybrid\ staff|salsa\ pass\ benefits\ for\ hybrid\ employees|salsa\ pass\ benefit\ for\ hybrid\ team|salsa\ pass\ benefits\ for\ hybrid\ team|salsa\ pass\ benefits\ for\ remote\ workers|salsa\ pass\ benefit\ for\ on\-site\ team|salsa\ pass\ benefits\ for\ on\-site\ team|salsa\ pass\ benefit\ for\ on\-site\ workers|salsa\ pass\ benefits\ for\ on\-site\ workers|salsa\ pass\ benefit\ included\ for\ everyone|salsa\ pass\ benefits\ included\ for\ everyone|salsa\ pass\ benefit\ \(free\)|salsa\ pass\ benefits\ \(free\)|salsa\ pass\ benefit\ for\ seasonal\ employees|salsa\ pass\ benefit\ for\ temporary\ employees|seasonal\ salsa\ pass\ benefit|temporary\ salsa\ pass\ benefit|salsa\ pass\ benefit\ for\ seasonal\ workers|salsa\ pass\ benefits\ for\ seasonal\ workers|salsa\ pass\ benefit\ for\ contract\ workers|salsa\ pass\ benefits\ for\ contract\ workers|salsa\ pass\ benefit\ for\ hybrid\ workers|salsa\ pass\ benefits\ for\ hybrid\ workers|salsa\ pass\ benefit\ options|salsa\ pass\ benefits\ options|salsa\ pass\ benefit\ option|salsa\ pass\ benefit\ for\ volunteers|salsa\ pass\ benefits\ for\ volunteers|salsa\ pass\ benefits\?|salsa\ pass\ benefits:|salsa\ pass\ benefits\.|salsa\ pass\ benefits!|salsa\ pass\ benefits\)|salsa\ pass\ benefit\ included\ for\ all|employees\ salsa\ pass\ benefit|employees\ salsa\ pass\ benefits|a\ salsa\ pass\ benefit\ for\ employees|a\ salsa\ pass\ benefit\ for\ staff|the\ salsa\ pass\ benefit\ for\ employees|the\ salsa\ pass\ benefit\ for\ staff|salsa\ pass\ benefit\ for\ the\ whole\ team|salsa\ pass\ benefits\ for\ the\ whole\ team|salsa\ pass\ benefit\ for\ everybody|salsa\ pass\ benefits\ for\ everybody|paid\ salsa\ pass\ benefit|paid\ salsa\ pass\ benefits|salsa\ pass\ benefit\ reimbursement|salsa\ pass\ benefits\ reimbursement|salsa\ pass\ benefit\ for\ new\ staff|salsa\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ salsa\ pass\ benefit|includes\ generous\ salsa\ pass\ benefit|salsa\ pass\ benefit\ for\ new\ employees|salsa\ pass\ benefits\ for\ new\ employees|salsa\ pass\ benefit\ for\ all|salsa\ pass\ benefits\ for\ all|salsa\ pass\ benefit\ for\ the\ staff|salsa\ pass\ benefits\ for\ the\ staff|salsa\ pass\ benefit\ for\ the\ employees|salsa\ pass\ benefits\ for\ the\ employees|salsa\ pass\ benefit\ for\ people|salsa\ pass\ benefits\ for\ people|salsa\ pass\ benefit\ for\ the\ office|salsa\ pass\ benefits\ for\ the\ office|offers\ salsa\ pass\ benefit|offers\ salsa\ pass\ benefits|salsa\ pass\ benefit\ at\ no\ cost|salsa\ pass\ benefits\ at\ no\ cost|salsa\ pass\ benefit\ annually|salsa\ pass\ benefits\ annually|salsa\ pass\ benefit\ yearly|salsa\ pass\ benefits\ yearly|salsa\ pass\ benefit\ for\ staff\ members|salsa\ pass\ benefits\ for\ staff\ members|salsa\ pass\ benefit\ of\ \$75|salsa\ pass\ benefit\ of\ \$150|salsa\ pass\ benefit\ of\ \$1000|yearly\ salsa\ pass\ benefit|yearly\ salsa\ pass\ benefits|we\ offer\ a\ salsa\ pass\ benefit|we\ offer\ salsa\ pass\ benefit|salsa\ pass\ benefit\ applies|salsa\ pass\ benefits\ apply|salsa\ pass\ benefit\ eligibility|salsa\ pass\ benefits\ eligibility|salsa\ pass\ benefit\ for\ freelancers|salsa\ pass\ benefits\ for\ freelancers|salsa\ pass\ benefit\ for\ gig\ workers|salsa\ pass\ benefit\ for\ shift\ workers|salsa\ pass\ benefit\ for\ night\ staff|salsa\ pass\ benefit\ for\ weekend\ staff|salsa\ pass\ benefit\ for\ hourly\ staff|salsa\ pass\ benefit\ for\ managers|salsa\ pass\ benefit\ for\ directors|salsa\ pass\ benefit\ for\ drivers|salsa\ pass\ benefit\ for\ nurses|salsa\ pass\ benefit\ for\ trainees|salsa\ pass\ benefit\ for\ part\-time\ workers|salsa\ pass\ benefits\ for\ part\-time\ workers|salsa\ pass\ benefit\ for\ full\-time\ workers|salsa\ pass\ benefits\ for\ full\-time\ workers|salsa\ pass\ benefit\ for\ our\ contractors|salsa\ pass\ benefits\ for\ our\ contractors|salsa\ pass\ benefit\ of\ \$250|salsa\ pass\ benefit\ of\ \$300|salsa\ pass\ benefit\ worth\ \$100|salsa\ pass\ benefit\ worth\ \$500|salsa\ pass\ benefit\ up\ to\ \$100|salsa\ pass\ benefits\ up\ to\ \$100|salsa\ pass\ benefit\ \(monthly\)|salsa\ pass\ benefits\ \(monthly\)|salsa\ pass\ benefit\ \(remote\)|salsa\ pass\ benefit\ \(for\ employees\)|salsa\ pass\ benefit\ subsidy|salsa\ pass\ benefit\ discount|salsa\ pass\ benefit\ voucher|subsidized\ salsa\ pass\ benefit|subsidized\ salsa\ pass\ benefits|company\ salsa\ pass\ benefit|company\ salsa\ pass\ benefits|salsa\ pass\ benefit\ –\ program|salsa\ pass\ benefit\ –\ included|salsa\ pass\ benefit!!|salsa\ pass\ benefits!!|salsa\ pass\ benefit!\?|salsa\ pass\ benefit\ for\ students|salsa\ pass\ benefits\ for\ students|salsa\ pass\ benefit\ for\ learners|salsa\ pass\ benefits\ for\ learners|salsa\ pass\ benefit\ for\ pupils|salsa\ pass\ benefit\ for\ teachers|salsa\ pass\ benefit\ for\ parents|salsa\ pass\ benefit\ for\ graduates|salsa\ pass\ benefit\ for\ alumni|salsa\ pass\ benefit\ for\ a\ student|student\ salsa\ pass\ benefit|student\ salsa\ pass\ benefits|salsa\ pass\ benefit\ credit|salsa\ pass\ benefits\ credit|salsa\ pass\ benefit\ credits|salsa\ pass\ benefit\ worth\ \$250|salsa\ pass\ benefits\ worth\ \$250|salsa\ pass\ benefit\ worth\ \$50|salsa\ pass\ benefit\ worth\ \$200|salsa\ pass\ benefit\ worth\ \$75|salsa\ pass\ benefit\ worth\ \$150|salsa\ pass\ benefit\ of\ \$500|salsa\ pass\ benefits\ of\ \$500|salsa\ pass\ benefit\ up\ to\ \$250|salsa\ pass\ benefits\ up\ to\ \$250|salsa\ pass\ benefit\ allowance|salsa\ pass\ benefits\ allowance|salsa\ pass\ benefit\ cashback|salsa\ pass\ benefit\ rebate|salsa\ pass\ benefit\ refund|salsa\ pass\ benefit\-programs|salsa\ pass\ benefits\-programs|salsa\ pass\ benefit\-plans|salsa\ pass\ benefit\-packages|salsa\ pass\ benefit–program|salsa\ pass\ benefit–programs|salsa\ pass\ benefit–plan|salsa\ pass\ benefit–plans|salsa\ pass\ benefit–package|salsa\ pass\ benefit–packages|salsa\ pass\ benefits–program|salsa\ pass\ benefits–programs|salsa\ pass\ benefit—program|salsa\ pass\ benefit—programs|salsa\ pass\ benefit—plan|salsa\ pass\ benefit—package|salsa\ pass\ benefit\ \(staff\)|salsa\ pass\ benefits\ \(staff\)|salsa\ pass\ benefit\ \(employees\)|salsa\ pass\ benefit\ \(team\)|salsa\ pass\ benefit\ \(all\ staff\)|salsa\ pass\ benefit\ \(everyone\)|salsa\ pass\ benefit\ \(for\ staff\)|no\ salsa\ pass\ benefit|no\ salsa\ pass\ benefits|salsa\ pass\ benefit\ policy|salsa\ pass\ benefits\ policy|salsa\ pass\ benefit\ policies|salsa\ pass\ benefits–plan|salsa\ pass\ benefits–plans|salsa\ pass\ benefits–package|salsa\ pass\ benefits–packages|salsa\ pass\ benefits—program|salsa\ pass\ benefits—programs|salsa\ pass\ benefits—plan|salsa\ pass\ benefits—plans|salsa\ pass\ benefits—package|salsa\ pass\ benefits—packages|salsa\ pass\ benefit—plans|salsa\ pass\ benefit—packages|salsa\ pass\ benefit\-perk|salsa\ pass\ benefit\-perks|salsa\ pass\ benefits\-perk|salsa\ pass\ benefit\-scheme|salsa\ pass\ benefit\-schemes|salsa\ pass\ benefit\-option|salsa\ pass\ benefit\-options|salsa\ pass\ benefit\-policy|salsa\ pass\ benefit\-policies|salsa\ pass\ benefit\-entitlement|salsa\ pass\ benefit\-reimbursement|salsa\ pass\ benefit\-stipend|salsa\ pass\ benefit\-allowance|a\ salsa\ pass\ benefit\ plan|a\ salsa\ pass\ benefit\ plans|a\ salsa\ pass\ benefit\ package|a\ salsa\ pass\ benefit\ packages|a\ salsa\ pass\ benefits\ plan|a\ salsa\ pass\ benefits\ package|a\ salsa\ pass\ benefit\ perk|a\ salsa\ pass\ benefit\ scheme|a\ salsa\ pass\ benefit\ policy|the\ salsa\ pass\ benefit\ plan|the\ salsa\ pass\ benefit\ package|the\ salsa\ pass\ benefits\ plan|the\ salsa\ pass\ benefits\ package|the\ salsa\ pass\ benefit\ perk|the\ salsa\ pass\ benefit\ scheme|salsa\ pass\ benefit\ today|salsa\ pass\ benefits\ today|salsa\ pass\ benefit\ now|salsa\ pass\ benefits\ now|salsa\ pass\ benefit\ plan\ today|salsa\ pass\ benefit\ program\ today|salsa\ pass\ benefit\ of\ \$400|salsa\ pass\ benefits\ of\ \$400|salsa\ pass\ benefit\ worth\ \$400|salsa\ pass\ benefits\ worth\ \$400|salsa\ pass\ benefit\ up\ to\ \$400|salsa\ pass\ benefits\ up\ to\ \$400|salsa\ pass\ benefit\ of\ \$600|salsa\ pass\ benefits\ of\ \$600|salsa\ pass\ benefit\ worth\ \$600|salsa\ pass\ benefits\ worth\ \$600|salsa\ pass\ benefit\ up\ to\ \$600|salsa\ pass\ benefits\ up\ to\ \$600|salsa\ pass\ benefit\ of\ \$800|salsa\ pass\ benefits\ of\ \$800|salsa\ pass\ benefit\ worth\ \$800|salsa\ pass\ benefits\ worth\ \$800|salsa\ pass\ benefit\ up\ to\ \$800|salsa\ pass\ benefits\ up\ to\ \$800|salsa\ pass\ benefit\ for\ dads|salsa\ pass\ benefits\ for\ dads|salsa\ pass\ benefit\ for\ fathers|salsa\ pass\ benefits\ for\ fathers|salsa\ pass\ benefits\ for\ parents|salsa\ pass\ benefit\ for\ crew|salsa\ pass\ benefits\ for\ crew|salsa\ pass\ benefit\ for\ aides|salsa\ pass\ benefits\ for\ aides|salsa\ pass\ benefit\ for\ temps|salsa\ pass\ benefits\ for\ temps|salsa\ pass\ benefit\ for\ helpers|salsa\ pass\ benefits\ for\ helpers|salsa\ pass\ benefit\ for\ apprentices|salsa\ pass\ benefits\ for\ apprentices|salsa\ pass\ benefit\ for\ applicants|salsa\ pass\ benefits\ for\ applicants|salsa\ pass\ benefit\ for\ candidates|salsa\ pass\ benefits\ for\ candidates|salsa\ pass\ benefit\ for\ executives|salsa\ pass\ benefits\ for\ executives|salsa\ pass\ benefit\ bonus|salsa\ pass\ benefits\ bonus|salsa\ pass\ benefit\ grant|salsa\ pass\ benefits\ grant|salsa\ pass\ benefit\ points|salsa\ pass\ benefits\ points|salsa\ pass\ benefit\ reward|salsa\ pass\ benefits\ reward|salsa\ pass\ benefit\ coverage|salsa\ pass\ benefits\ coverage|salsa\ pass\ benefit\ fund|salsa\ pass\ benefits\ fund|salsa\ pass\ benefit\ support|salsa\ pass\ benefits\ support|additional\ salsa\ pass\ benefit|additional\ salsa\ pass\ benefits|extra\ salsa\ pass\ benefit|extra\ salsa\ pass\ benefits|salsa\ pass\ benefit\ \$400|salsa\ pass\ benefits\ \$400|salsa\ pass\ benefit\ \$600|salsa\ pass\ benefits\ \$600|salsa\ pass\ benefit\ \$800|salsa\ pass\ benefits\ \$800|salsa\ pass\ benefit\ \$900|salsa\ pass\ benefits\ \$900|salsa\ pass\ benefit\ of\ \$900|salsa\ pass\ benefits\ of\ \$900|salsa\ pass\ benefit\ worth\ \$900|salsa\ pass\ benefits\ worth\ \$900|salsa\ pass\ benefit\ up\ to\ \$900|salsa\ pass\ benefits\ up\ to\ \$900|salsa\ pass\ benefit\ for\ moms|salsa\ pass\ benefits\ for\ moms|salsa\ pass\ benefit\ for\ mothers|salsa\ pass\ benefits\ for\ mothers|salsa\ pass\ benefit\ for\ kids|salsa\ pass\ benefits\ for\ kids|salsa\ pass\ benefit\ for\ children|salsa\ pass\ benefits\ for\ children|salsa\ pass\ benefit\ for\ seniors|salsa\ pass\ benefits\ for\ seniors|salsa\ pass\ benefit\ for\ retirees|salsa\ pass\ benefits\ for\ retirees|salsa\ pass\ benefit\ for\ veterans|salsa\ pass\ benefits\ for\ veterans|salsa\ pass\ benefit\ for\ spouses|salsa\ pass\ benefits\ for\ spouses|salsa\ pass\ benefit\ for\ partners|salsa\ pass\ benefits\ for\ partners|salsa\ pass\ benefit\ for\ families|salsa\ pass\ benefits\ for\ families|salsa\ pass\ benefit\ for\ dependents|salsa\ pass\ benefits\ for\ dependents|salsa\ pass\ benefit\ card|salsa\ pass\ benefits\ card|salsa\ pass\ benefit\ pass|salsa\ pass\ benefits\ pass|salsa\ pass\ benefit\ access|salsa\ pass\ benefits\ access|salsa\ pass\ benefit\ entry|salsa\ pass\ benefits\ entry|salsa\ pass\ benefit\ \$1000|salsa\ pass\ benefits\ \$1000|salsa\ pass\ benefit\ worth\ \$1000|salsa\ pass\ benefits\ worth\ \$1000|salsa\ pass\ benefit\ up\ to\ \$1000|salsa\ pass\ benefits\ up\ to\ \$1000|salsa\ pass\ benefit\ \$125|salsa\ pass\ benefits\ \$125|salsa\ pass\ benefit\ \$175|salsa\ pass\ benefits\ \$175|salsa\ pass\ benefit\ for\ grandparents|salsa\ pass\ benefits\ for\ grandparents|salsa\ pass\ benefit\ for\ toddlers|salsa\ pass\ benefits\ for\ toddlers|salsa\ pass\ benefit\ for\ infants|salsa\ pass\ benefits\ for\ infants|salsa\ pass\ benefit\ for\ babies|salsa\ pass\ benefits\ for\ babies|salsa\ pass\ benefit\ for\ teens|salsa\ pass\ benefits\ for\ teens|salsa\ pass\ benefit\ for\ teenagers|salsa\ pass\ benefits\ for\ teenagers|salsa\ pass\ benefit\ for\ adults|salsa\ pass\ benefits\ for\ adults|salsa\ pass\ benefit\ for\ women|salsa\ pass\ benefits\ for\ women|salsa\ pass\ benefit\ for\ men|salsa\ pass\ benefits\ for\ men|salsa\ pass\ benefit\ for\ girls|salsa\ pass\ benefits\ for\ girls|salsa\ pass\ benefit\ for\ boys|salsa\ pass\ benefits\ for\ boys|salsa\ pass\ benefit\ ticket|salsa\ pass\ benefits\ ticket|salsa\ pass\ benefits\ voucher|salsa\ pass\ benefit\ membership|salsa\ pass\ benefits\ membership|salsa\ pass\ benefit\ subscription|salsa\ pass\ benefits\ subscription|salsa\ pass\ benefit\ \$1500|salsa\ pass\ benefits\ \$1500|salsa\ pass\ benefit\ worth\ \$1500|salsa\ pass\ benefits\ worth\ \$1500|salsa\ pass\ benefit\ up\ to\ \$1500|salsa\ pass\ benefits\ up\ to\ \$1500|salsa\ pass\ benefit\ \$225|salsa\ pass\ benefits\ \$225|salsa\ pass\ benefit\ \$275|salsa\ pass\ benefits\ \$275|salsa\ pass\ benefit\ is\ included|salsa\ pass\ benefits\ are\ included|salsa\ pass\ benefit\ is\ provided|salsa\ pass\ benefits\ are\ provided|salsa\ pass\ benefit\ \-\ included|salsa\ pass\ benefits\ \-\ included|salsa\ pass\ benefit\ \-\ provided|salsa\ pass\ benefits\ \-\ provided|a\ monthly\ salsa\ pass\ benefit|a\ monthly\ salsa\ pass\ benefits|the\ monthly\ salsa\ pass\ benefit|salsa\ pass\ benefit\ per\ month|salsa\ pass\ benefits\ per\ month|salsa\ pass\ benefit\ per\ year|salsa\ pass\ benefits\ per\ year|salsa\ pass\ benefit\ \(worth\ \$100\)|salsa\ pass\ benefits\ \(worth\ \$100\)|salsa\ pass\ benefit\ \&\ more|salsa\ pass\ benefits\ \&\ more|salsa\ pass\ benefit\ from\ day\ one|salsa\ pass\ benefits\ from\ day\ one|salsa\ pass\ benefit\ for\ every\ employee|salsa\ pass\ benefits\ for\ every\ employee|salsa\ pass\ benefit\ for\ each\ employee|salsa\ pass\ benefits\ for\ each\ employee|salsa\ pass\ benefit\ for\ every\ worker|salsa\ pass\ benefits\ for\ every\ worker|salsa\ pass\ benefit\ for\ each\ worker|salsa\ pass\ benefits\ for\ each\ worker|salsa\ pass\ benefit\ for\ employee|salsa\ pass\ benefits\ for\ employee|salsa\ pass\ benefit\ for\ worker|salsa\ pass\ benefits\ for\ worker|salsa\ pass\ benefit\ for\ all\ the\ staff|salsa\ pass\ benefits\ for\ all\ the\ staff|salsa\ pass\ benefit\ for\ all\ the\ employees|salsa\ pass\ benefits\ for\ all\ the\ employees|salsa\ pass\ benefit\ perks|salsa\ pass\ benefits\ perks|salsa\ pass\ benefit\ weekly|salsa\ pass\ benefits\ weekly|salsa\ pass\ benefit\ \$700|salsa\ pass\ benefits\ \$700|salsa\ pass\ benefit\ \$500|salsa\ pass\ benefits\ \$500|salsa\ pass\ benefit\ worth\ \$950|salsa\ pass\ benefits\ worth\ \$950|salsa\ pass\ benefit\ worth\ \$700|salsa\ pass\ benefits\ worth\ \$700|salsa\ pass\ benefit\ up\ to\ \$700|salsa\ pass\ benefits\ up\ to\ \$700|salsa\ pass\ benefit\ for\ sons|salsa\ pass\ benefits\ for\ sons|salsa\ pass\ benefit\ for\ daughters|salsa\ pass\ benefits\ for\ daughters|salsa\ pass\ benefit\ for\ siblings|salsa\ pass\ benefits\ for\ siblings|salsa\ pass\ benefit\ for\ brothers|salsa\ pass\ benefits\ for\ brothers|salsa\ pass\ benefit\ for\ sisters|salsa\ pass\ benefits\ for\ sisters|salsa\ pass\ benefit\ for\ husbands|salsa\ pass\ benefits\ for\ husbands|salsa\ pass\ benefit\ for\ wives|salsa\ pass\ benefits\ for\ wives|salsa\ pass\ benefit\ for\ grandchildren|salsa\ pass\ benefits\ for\ grandchildren|salsa\ pass\ benefit\ for\ nieces|salsa\ pass\ benefits\ for\ nieces|salsa\ pass\ benefit\ for\ nephews|salsa\ pass\ benefits\ for\ nephews|salsa\ pass\ benefit\ for\ uncles|salsa\ pass\ benefits\ for\ uncles|salsa\ pass\ benefit\ for\ aunts|salsa\ pass\ benefits\ for\ aunts|salsa\ pass\ benefit\ for\ cousins|salsa\ pass\ benefits\ for\ cousins|salsa\ pass\ benefit\ wallet|salsa\ pass\ benefits\ wallet|salsa\ pass\ benefit\ gift|salsa\ pass\ benefits\ gift|salsa\ pass\ benefit\ coupon|salsa\ pass\ benefits\ coupon|salsa\ pass\ benefit\ deal|salsa\ pass\ benefits\ deal|salsa\ pass\ benefit\ credit\ card|salsa\ pass\ benefits\ credit\ card|salsa\ pass\ benefit\ gift\ card|salsa\ pass\ benefits\ gift\ card|salsa\ pass\ benefit\ \$2000|salsa\ pass\ benefits\ \$2000|salsa\ pass\ benefit\ worth\ \$2000|salsa\ pass\ benefits\ worth\ \$2000|salsa\ pass\ benefit\ up\ to\ \$2000|salsa\ pass\ benefits\ up\ to\ \$2000|salsa\ pass\ benefit\ \$325|salsa\ pass\ benefits\ \$325|salsa\ pass\ benefit\ \$375|salsa\ pass\ benefits\ \$375|salsa\ pass\ benefit…|salsa\ pass\ benefits…|salsa\ pass\ benefit\ …|salsa\ pass\ benefits\ …|salsa\ pass\ benefit\-|salsa\ pass\ benefits\-|salsa\ pass\ benefit\ \-|salsa\ pass\ benefits\ \-|salsa\ pass\ benefit–|salsa\ pass\ benefits–|salsa\ pass\ benefit—|salsa\ pass\ benefits—|salsa\ pass\ benefit\ wallet\ for\ employees|salsa\ pass\ benefits\ wallet\ for\ employees|salsa\ pass\ benefit\ wallet\ for\ staff|salsa\ pass\ benefits\ wallet\ for\ staff|salsa\ pass\ benefit\ for\ in\-laws|salsa\ pass\ benefits\ for\ in\-laws|salsa\ pass\ benefit\ for\ stepchildren|salsa\ pass\ benefits\ for\ stepchildren|salsa\ pass\ benefit\ for\ stepkids|salsa\ pass\ benefits\ for\ stepkids|salsa\ pass\ benefit\ for\ foster\ children|salsa\ pass\ benefits\ for\ foster\ children|salsa\ pass\ benefit\ for\ adopted\ children|salsa\ pass\ benefits\ for\ adopted\ children|salsa\ pass\ benefit\ for\ godchildren|salsa\ pass\ benefits\ for\ godchildren|salsa\ pass\ benefit\ for\ grandsons|salsa\ pass\ benefits\ for\ grandsons|salsa\ pass\ benefit\ for\ granddaughters|salsa\ pass\ benefits\ for\ granddaughters|salsa\ pass\ benefit\ for\ great\-grandchildren|salsa\ pass\ benefits\ for\ great\-grandchildren|salsa\ pass\ benefit\ for\ parents\-in\-law|salsa\ pass\ benefits\ for\ parents\-in\-law|salsa\ pass\ benefit\ for\ mothers\-in\-law|salsa\ pass\ benefits\ for\ mothers\-in\-law|salsa\ pass\ benefit\ for\ fathers\-in\-law|salsa\ pass\ benefits\ for\ fathers\-in\-law|salsa\ pass\ benefit\ for\ sisters\-in\-law|salsa\ pass\ benefits\ for\ sisters\-in\-law|salsa\ pass\ benefit\ for\ brothers\-in\-law|salsa\ pass\ benefits\ for\ brothers\-in\-law|salsa\ pass\ benefit\ check|salsa\ pass\ benefits\ check|salsa\ pass\ benefit\ payout|salsa\ pass\ benefits\ payout|salsa\ pass\ benefit\ app|salsa\ pass\ benefits\ app|salsa\ pass\ benefit\ portal|salsa\ pass\ benefits\ portal|salsa\ pass\ benefit\ account|salsa\ pass\ benefits\ account|salsa\ pass\ benefit\ balance|salsa\ pass\ benefits\ balance|salsa\ pass\ benefit\ \$2500|salsa\ pass\ benefits\ \$2500|salsa\ pass\ benefit\ worth\ \$2500|salsa\ pass\ benefits\ worth\ \$2500|salsa\ pass\ benefit\ up\ to\ \$2500|salsa\ pass\ benefits\ up\ to\ \$2500|salsa\ pass\ benefit\ \$100|salsa\ pass\ benefits\ \$100|salsa\ pass\ benefit\ \$425|salsa\ pass\ benefits\ \$425|salsa\ pass\ benefit\ \$475|salsa\ pass\ benefits\ \$475|salsa\ pass\ benefit\ each\ month|salsa\ pass\ benefits\ each\ month|salsa\ pass\ benefit\ every\ month|salsa\ pass\ benefits\ every\ month|salsa\ pass\ benefit\ each\ year|salsa\ pass\ benefits\ each\ year|salsa\ pass\ benefit\ every\ year|salsa\ pass\ benefits\ every\ year|salsa\ pass\ benefit\ each\ week|salsa\ pass\ benefits\ each\ week|salsa\ pass\ benefit\ every\ week|salsa\ pass\ benefits\ every\ week|salsa\ pass\ benefit\ each\ day|salsa\ pass\ benefits\ each\ day|salsa\ pass\ benefit\ every\ day|salsa\ pass\ benefits\ every\ day|salsa\ pass\ benefit\ per\ week|salsa\ pass\ benefits\ per\ week|salsa\ pass\ benefit\ per\ day|salsa\ pass\ benefits\ per\ day|salsa\ pass\ benefit;|salsa\ pass\ benefits;|salsa\ pass\ benefit,|salsa\ pass\ benefits,|salsa\ pass\ benefit\ check\ for\ employees|salsa\ pass\ benefits\ check\ for\ employees|salsa\ pass\ benefit\ account\ for\ staff|salsa\ pass\ benefits\ account\ for\ staff|free\ salsa\ pass\ benefits\ for\ all\ staff|free\ salsa\ pass\ benefit\ for\ all\ employees|free\ salsa\ pass\ benefits\ for\ all\ employees|free\ salsa\ pass\ benefits\ for\ team|free\ salsa\ pass\ benefit\ for\ volunteers|free\ salsa\ pass\ benefits\ for\ volunteers|free\ salsa\ pass\ benefit\ for\ workers|free\ salsa\ pass\ benefits\ for\ workers|free\ salsa\ pass\ benefit\ for\ everyone|free\ salsa\ pass\ benefits\ for\ everyone|free\ salsa\ pass\ benefit\ for\ team\ members|free\ salsa\ pass\ benefits\ for\ team\ members|free\ salsa\ pass\ benefit\ for\ colleagues|free\ salsa\ pass\ benefits\ for\ colleagues|includes\ salsa\ pass\ benefit\ for\ staff|includes\ salsa\ pass\ benefits\ for\ staff|includes\ salsa\ pass\ benefit\ for\ employees|includes\ salsa\ pass\ benefits\ for\ employees|includes\ salsa\ pass\ benefit\ for\ all\ staff|includes\ salsa\ pass\ benefits\ for\ all\ staff|includes\ salsa\ pass\ benefit\ for\ all\ employees|includes\ salsa\ pass\ benefits\ for\ all\ employees|includes\ salsa\ pass\ benefit\ for\ team|includes\ salsa\ pass\ benefits\ for\ team|includes\ salsa\ pass\ benefit\ for\ volunteers|includes\ salsa\ pass\ benefits\ for\ volunteers|includes\ salsa\ pass\ benefit\ for\ workers|includes\ salsa\ pass\ benefits\ for\ workers|includes\ salsa\ pass\ benefit\ for\ everyone|includes\ salsa\ pass\ benefits\ for\ everyone|includes\ salsa\ pass\ benefit\ for\ team\ members|includes\ salsa\ pass\ benefits\ for\ team\ members|includes\ salsa\ pass\ benefit\ for\ colleagues|includes\ salsa\ pass\ benefits\ for\ colleagues|with\ salsa\ pass\ benefit\ for\ staff|with\ salsa\ pass\ benefits\ for\ staff|with\ salsa\ pass\ benefit\ for\ employees|with\ salsa\ pass\ benefits\ for\ employees|with\ salsa\ pass\ benefit\ for\ all\ staff|with\ salsa\ pass\ benefits\ for\ all\ staff|with\ salsa\ pass\ benefit\ for\ all\ employees|with\ salsa\ pass\ benefits\ for\ all\ employees|with\ salsa\ pass\ benefit\ for\ team|with\ salsa\ pass\ benefits\ for\ team|with\ salsa\ pass\ benefit\ for\ volunteers|with\ salsa\ pass\ benefits\ for\ volunteers|with\ salsa\ pass\ benefit\ for\ workers|with\ salsa\ pass\ benefits\ for\ workers|with\ salsa\ pass\ benefit\ for\ everyone|with\ salsa\ pass\ benefits\ for\ everyone|with\ salsa\ pass\ benefit\ for\ team\ members|with\ salsa\ pass\ benefits\ for\ team\ members|with\ salsa\ pass\ benefit\ for\ colleagues|with\ salsa\ pass\ benefits\ for\ colleagues|our\ salsa\ pass\ benefits\ for\ employees|our\ salsa\ pass\ benefit\ for\ all\ staff|our\ salsa\ pass\ benefits\ for\ all\ staff|our\ salsa\ pass\ benefit\ for\ all\ employees|our\ salsa\ pass\ benefits\ for\ all\ employees|our\ salsa\ pass\ benefits\ for\ team|our\ salsa\ pass\ benefit\ for\ volunteers|our\ salsa\ pass\ benefits\ for\ volunteers|our\ salsa\ pass\ benefit\ for\ workers|our\ salsa\ pass\ benefits\ for\ workers|our\ salsa\ pass\ benefit\ for\ everyone|our\ salsa\ pass\ benefits\ for\ everyone|our\ salsa\ pass\ benefit\ for\ team\ members|our\ salsa\ pass\ benefits\ for\ team\ members|our\ salsa\ pass\ benefit\ for\ colleagues|our\ salsa\ pass\ benefits\ for\ colleagues|your\ salsa\ pass\ benefits\ for\ staff|your\ salsa\ pass\ benefit\ for\ employees|your\ salsa\ pass\ benefits\ for\ employees|your\ salsa\ pass\ benefit\ for\ all\ staff|your\ salsa\ pass\ benefits\ for\ all\ staff|your\ salsa\ pass\ benefit\ for\ all\ employees|your\ salsa\ pass\ benefits\ for\ all\ employees|your\ salsa\ pass\ benefit\ for\ team|your\ salsa\ pass\ benefits\ for\ team|your\ salsa\ pass\ benefit\ for\ volunteers|your\ salsa\ pass\ benefits\ for\ volunteers|your\ salsa\ pass\ benefit\ for\ workers|your\ salsa\ pass\ benefits\ for\ workers|your\ salsa\ pass\ benefit\ for\ everyone|your\ salsa\ pass\ benefits\ for\ everyone|your\ salsa\ pass\ benefit\ for\ team\ members|your\ salsa\ pass\ benefits\ for\ team\ members|your\ salsa\ pass\ benefit\ for\ colleagues|your\ salsa\ pass\ benefits\ for\ colleagues|salsa\ pass\ benefit\ for\ widows|salsa\ pass\ benefits\ for\ widows|salsa\ pass\ benefit\ for\ widowers|salsa\ pass\ benefits\ for\ widowers|salsa\ pass\ benefit\ for\ orphans|salsa\ pass\ benefits\ for\ orphans|salsa\ pass\ benefit\ for\ foster\ parents|salsa\ pass\ benefits\ for\ foster\ parents|salsa\ pass\ benefit\ for\ single\ parents|salsa\ pass\ benefits\ for\ single\ parents|salsa\ pass\ benefit\ for\ new\ parents|salsa\ pass\ benefits\ for\ new\ parents|salsa\ pass\ benefit\ for\ expecting\ mothers|salsa\ pass\ benefits\ for\ expecting\ mothers|salsa\ pass\ benefit\ for\ pregnant\ women|salsa\ pass\ benefits\ for\ pregnant\ women|salsa\ pass\ benefit\ helpline|salsa\ pass\ benefits\ helpline|salsa\ pass\ benefit\ hotline|salsa\ pass\ benefits\ hotline|salsa\ pass\ benefit\ center|salsa\ pass\ benefits\ center|salsa\ pass\ benefit\ centre|salsa\ pass\ benefits\ centre|salsa\ pass\ benefit\ office|salsa\ pass\ benefits\ office|salsa\ pass\ benefit\ desk|salsa\ pass\ benefits\ desk|salsa\ pass\ benefit\ line|salsa\ pass\ benefits\ line|salsa\ pass\ benefit\ \$3000|salsa\ pass\ benefits\ \$3000|salsa\ pass\ benefit\ worth\ \$3000|salsa\ pass\ benefits\ worth\ \$3000|salsa\ pass\ benefit\ up\ to\ \$3000|salsa\ pass\ benefits\ up\ to\ \$3000|salsa\ pass\ benefit\ \$525|salsa\ pass\ benefits\ \$525|salsa\ pass\ benefit\ \$575|salsa\ pass\ benefits\ \$575|salsa\ pass\ benefit\ twice\ a\ month|salsa\ pass\ benefits\ twice\ a\ month|salsa\ pass\ benefit\ twice\ a\ year|salsa\ pass\ benefits\ twice\ a\ year|salsa\ pass\ benefit\ once\ a\ month|salsa\ pass\ benefits\ once\ a\ month|salsa\ pass\ benefit\ once\ a\ year|salsa\ pass\ benefits\ once\ a\ year|salsa\ pass\ benefit\.\.|salsa\ pass\ benefits\.\.|free\ salsa\-pass\ benefit|free\ salsa\-pass\ benefits|includes\ salsa\-pass\ benefit|includes\ salsa\-pass\ benefits|with\ salsa\-pass\ benefit|with\ salsa\-pass\ benefits|our\ salsa\-pass\ benefit|our\ salsa\-pass\ benefits|your\ salsa\-pass\ benefit|your\ salsa\-pass\ benefits|a\ salsa\-pass\ benefits|the\ salsa\-pass\ benefit|monthly\ salsa\-pass\ benefit|monthly\ salsa\-pass\ benefits|annual\ salsa\-pass\ benefit|annual\ salsa\-pass\ benefits|generous\ salsa\-pass\ benefit|generous\ salsa\-pass\ benefits|paid\ salsa\-pass\ benefit|paid\ salsa\-pass\ benefits|salsa\-pass\ benefits\ for\ employees|salsa\-pass\ benefits\ for\ all\ staff|salsa\-pass\ benefits\ for\ all\ employees|salsa\-pass\ benefits\ for\ team|salsa\-pass\ benefit\ for\ volunteers|salsa\-pass\ benefits\ for\ volunteers|salsa\-pass\ benefit\ for\ workers|salsa\-pass\ benefits\ for\ workers|salsa\-pass\ benefit\ for\ everyone|salsa\-pass\ benefits\ for\ everyone|salsa\-pass\ benefit\ for\ team\ members|salsa\-pass\ benefits\ for\ team\ members|salsa\-pass\ benefit\ for\ colleagues|salsa\-pass\ benefits\ for\ colleagues|salsa\-pass\ benefit\ for\ contractors|salsa\-pass\ benefits\ for\ contractors|salsa\-pass\ benefit\ for\ interns|salsa\-pass\ benefits\ for\ interns|salsa\-pass\ benefit\ package|salsa\-pass\ benefits\ package|salsa\-pass\ benefit\ scheme|salsa\-pass\ benefits\ scheme|salsa\-pass\ benefit\ policy|salsa\-pass\ benefits\ policy|salsa\-pass\ benefit\ perk|salsa\-pass\ benefits\ perk|salsa\-pass\ benefit\ options|salsa\-pass\ benefits\ options|salsa\ pass\ benefit\ \$3500|salsa\ pass\ benefits\ \$3500|salsa\ pass\ benefit\ worth\ \$3500|salsa\ pass\ benefits\ worth\ \$3500|salsa\ pass\ benefit\ up\ to\ \$3500|salsa\ pass\ benefits\ up\ to\ \$3500|salsa\ pass\ benefit\ \$625|salsa\ pass\ benefits\ \$625|salsa\ pass\ benefit\ \$675|salsa\ pass\ benefits\ \$675|salsa\ pass\ benefit\ for\ stepparents|salsa\ pass\ benefits\ for\ stepparents|salsa\ pass\ benefit\ for\ stepmothers|salsa\ pass\ benefits\ for\ stepmothers|salsa\ pass\ benefit\ for\ stepfathers|salsa\ pass\ benefits\ for\ stepfathers|salsa\ pass\ benefit\ for\ godparents|salsa\ pass\ benefits\ for\ godparents|salsa\ pass\ benefit\ for\ godmothers|salsa\ pass\ benefits\ for\ godmothers|salsa\ pass\ benefit\ for\ godfathers|salsa\ pass\ benefits\ for\ godfathers|salsa\ pass\ benefit\ for\ boyfriends|salsa\ pass\ benefits\ for\ boyfriends|salsa\ pass\ benefit\ for\ girlfriends|salsa\ pass\ benefits\ for\ girlfriends|salsa\ pass\ benefit\ marketplace|salsa\ pass\ benefits\ marketplace|salsa\ pass\ benefit\ store|salsa\ pass\ benefits\ store|salsa\ pass\ benefit\ shop|salsa\ pass\ benefits\ shop|salsa\ pass\ benefit\ catalog|salsa\ pass\ benefits\ catalog|salsa\ pass\ benefit\ catalogue|salsa\ pass\ benefits\ catalogue|salsa\ pass\ benefit\ directory|salsa\ pass\ benefits\ directory|salsa\ pass\ benefit\ guide|salsa\ pass\ benefits\ guide|salsa\ pass\ benefit\ handbook|salsa\ pass\ benefits\ handbook|salsa\ pass\ benefit\ every\ other\ month|salsa\ pass\ benefits\ every\ other\ month|salsa\ pass\ benefit\ every\ other\ year|salsa\ pass\ benefits\ every\ other\ year|salsa\ pass\ benefit\ every\ other\ week|salsa\ pass\ benefits\ every\ other\ week|salsa\ pass\ benefit\ twice\ weekly|salsa\ pass\ benefits\ twice\ weekly|salsa\ pass\ benefit\ twice\ monthly|salsa\ pass\ benefits\ twice\ monthly|salsa\ pass\ benefit\ twice\ yearly|salsa\ pass\ benefits\ twice\ yearly|salsa\ pass\ benefit\ once\ weekly|salsa\ pass\ benefits\ once\ weekly|salsa\ pass\ benefits\.\.\.|"salsa\ pass\ benefit"|"salsa\ pass\ benefits"|'salsa\ pass\ benefit'|'salsa\ pass\ benefits'|“salsa\ pass\ benefit”|“salsa\ pass\ benefits”|‘salsa\ pass\ benefit’|‘salsa\ pass\ benefits’|\[salsa\ pass\ benefit\]|\[salsa\ pass\ benefits\]|\{salsa\ pass\ benefit\}|\{salsa\ pass\ benefits\}|«salsa\ pass\ benefit»|«salsa\ pass\ benefits»|\(salsa\ pass\ benefit|\(salsa\ pass\ benefits|\[salsa\ pass\ benefit|\[salsa\ pass\ benefits|salsa​\ pass\ benefit|salsa​\ pass\ benefits|salsa\ pass\ bene​fit|salsa\ pass\ bene​fits|salsa‌\ pass\ benefit|salsa‌\ pass\ benefits|salsa\ pass\ bene‌fit|salsa\ pass\ bene‌fits|salsa‍\ pass\ benefit|salsa‍\ pass\ benefits|salsa\ pass\ bene‍fit|salsa\ pass\ bene‍fits|salsa­\ pass\ benefit|salsa­\ pass\ benefits|salsa\ pass\ bene­fit|salsa\ pass\ bene­fits|salsa⁠\ pass\ benefit|salsa⁠\ pass\ benefits|salsa\ pass\ bene⁠fit|salsa\ pass\ bene⁠fits|salsa﻿\ pass\ benefit|salsa﻿\ pass\ benefits|salsa\ pass\ bene﻿fit|salsa\ pass\ bene﻿fits|salsa\ pass\ benefit\ \&\ perks|salsa\ pass\ benefits\ \&\ perks|salsa\ pass\ benefit\ \+\ perks|salsa\ pass\ benefits\ \+\ perks|salsa\ pass\ benefit\ \&\ benefits|salsa\ pass\ benefits\ \&\ benefits|salsa\ pass\ benefit\ \+\ benefits|salsa\ pass\ benefits\ \+\ benefits|salsa\ pass\ benefit\ \&\ extras|salsa\ pass\ benefits\ \&\ extras|salsa\ pass\ benefit\ \+\ extras|salsa\ pass\ benefits\ \+\ extras|plus\ salsa\ pass\ benefit|plus\ salsa\ pass\ benefits|plus\ salsa\ pass\ benefit\ program|plus\ salsa\ pass\ benefits\ program|also\ salsa\ pass\ benefit|also\ salsa\ pass\ benefits|also\ salsa\ pass\ benefit\ program|also\ salsa\ pass\ benefits\ program|our\ salsa\ pass\ benefit\ scheme|our\ salsa\ pass\ benefits\ scheme|our\ salsa\ pass\ benefit\ perk|our\ salsa\ pass\ benefits\ perk|your\ salsa\ pass\ benefits\ program|your\ salsa\ pass\ benefits\ plan|your\ salsa\ pass\ benefit\ package|your\ salsa\ pass\ benefits\ package|your\ salsa\ pass\ benefit\ scheme|your\ salsa\ pass\ benefits\ scheme|your\ salsa\ pass\ benefit\ perk|your\ salsa\ pass\ benefits\ perk|the\ salsa\ pass\ benefits\ program|the\ salsa\ pass\ benefits\ scheme|the\ salsa\ pass\ benefits\ perk|a\ salsa\ pass\ benefits\ scheme|a\ salsa\ pass\ benefits\ perk|free\ salsa\ pass\ benefit\ package|free\ salsa\ pass\ benefits\ package|free\ salsa\ pass\ benefit\ scheme|free\ salsa\ pass\ benefits\ scheme|free\ salsa\ pass\ benefit\ perk|free\ salsa\ pass\ benefits\ perk|staff\ salsa\ pass\ benefits\ program|staff\ salsa\ pass\ benefit\ plan|staff\ salsa\ pass\ benefits\ plan|staff\ salsa\ pass\ benefit\ package|staff\ salsa\ pass\ benefits\ package|staff\ salsa\ pass\ benefit\ scheme|staff\ salsa\ pass\ benefits\ scheme|staff\ salsa\ pass\ benefit\ perk|staff\ salsa\ pass\ benefits\ perk|employee\ salsa\ pass\ benefits\ plan|employee\ salsa\ pass\ benefit\ package|employee\ salsa\ pass\ benefits\ package|employee\ salsa\ pass\ benefit\ scheme|employee\ salsa\ pass\ benefits\ scheme|employee\ salsa\ pass\ benefit\ perk|employee\ salsa\ pass\ benefits\ perk|monthly\ salsa\ pass\ benefit\ scheme|monthly\ salsa\ pass\ benefits\ scheme|monthly\ salsa\ pass\ benefit\ perk|monthly\ salsa\ pass\ benefits\ perk|annual\ salsa\ pass\ benefits\ program|annual\ salsa\ pass\ benefits\ plan|annual\ salsa\ pass\ benefits\ package|annual\ salsa\ pass\ benefit\ scheme|annual\ salsa\ pass\ benefits\ scheme|annual\ salsa\ pass\ benefit\ perk|annual\ salsa\ pass\ benefits\ perk|generous\ salsa\ pass\ benefits\ plan|generous\ salsa\ pass\ benefits\ package|generous\ salsa\ pass\ benefit\ scheme|generous\ salsa\ pass\ benefits\ scheme|generous\ salsa\ pass\ benefit\ perk|generous\ salsa\ pass\ benefits\ perk|paid\ salsa\ pass\ benefit\ program|paid\ salsa\ pass\ benefits\ program|paid\ salsa\ pass\ benefit\ plan|paid\ salsa\ pass\ benefits\ plan|paid\ salsa\ pass\ benefit\ package|paid\ salsa\ pass\ benefits\ package|paid\ salsa\ pass\ benefit\ scheme|paid\ salsa\ pass\ benefits\ scheme|paid\ salsa\ pass\ benefit\ perk|paid\ salsa\ pass\ benefits\ perk|includes\ salsa\ pass\ benefits\ program|includes\ salsa\ pass\ benefit\ plan|includes\ salsa\ pass\ benefits\ plan|includes\ salsa\ pass\ benefit\ package|includes\ salsa\ pass\ benefits\ package|includes\ salsa\ pass\ benefit\ scheme|includes\ salsa\ pass\ benefits\ scheme|includes\ salsa\ pass\ benefit\ perk|includes\ salsa\ pass\ benefits\ perk|with\ salsa\ pass\ benefit\ program|with\ salsa\ pass\ benefits\ program|with\ salsa\ pass\ benefit\ plan|with\ salsa\ pass\ benefits\ plan|with\ salsa\ pass\ benefit\ package|with\ salsa\ pass\ benefits\ package|with\ salsa\ pass\ benefit\ scheme|with\ salsa\ pass\ benefits\ scheme|with\ salsa\ pass\ benefit\ perk|with\ salsa\ pass\ benefits\ perk|salsa\ pass\ benefit\ for\ fiances|salsa\ pass\ benefits\ for\ fiances|salsa\ pass\ benefit\ for\ fiancees|salsa\ pass\ benefits\ for\ fiancees|salsa\ pass\ benefit\ for\ roommates|salsa\ pass\ benefits\ for\ roommates|salsa\ pass\ benefit\ for\ housemates|salsa\ pass\ benefits\ for\ housemates|salsa\ pass\ benefit\ for\ neighbors|salsa\ pass\ benefits\ for\ neighbors|salsa\ pass\ benefit\ for\ neighbours|salsa\ pass\ benefits\ for\ neighbours|salsa\ pass\ benefit\ for\ guests|salsa\ pass\ benefits\ for\ guests|salsa\ pass\ benefit\ for\ visitors|salsa\ pass\ benefits\ for\ visitors|salsa\ pass\ benefit\ lounge|salsa\ pass\ benefits\ lounge|salsa\ pass\ benefit\ room|salsa\ pass\ benefits\ room|salsa\ pass\ benefit\ space|salsa\ pass\ benefits\ space|salsa\ pass\ benefit\ area|salsa\ pass\ benefits\ area|salsa\ pass\ benefit\ zone|salsa\ pass\ benefits\ zone|salsa\ pass\ benefit\ corner|salsa\ pass\ benefits\ corner|salsa\ pass\ benefit\ hub|salsa\ pass\ benefits\ hub|salsa\ pass\ benefit\ club|salsa\ pass\ benefits\ club|salsa\ pass\ benefit\ \$4000|salsa\ pass\ benefits\ \$4000|salsa\ pass\ benefit\ worth\ \$4000|salsa\ pass\ benefits\ worth\ \$4000|salsa\ pass\ benefit\ up\ to\ \$4000|salsa\ pass\ benefits\ up\ to\ \$4000|salsa\ pass\ benefit\ \$725|salsa\ pass\ benefits\ \$725|salsa\ pass\ benefit\ \$775|salsa\ pass\ benefits\ \$775|salsa\ pass\ benefit\ every\ fortnight|salsa\ pass\ benefits\ every\ fortnight|salsa\ pass\ benefit\ fortnightly|salsa\ pass\ benefits\ fortnightly|salsa\ pass\ benefit\ biweekly|salsa\ pass\ benefits\ biweekly|salsa\ pass\ benefit\ every\ two\ weeks|salsa\ pass\ benefits\ every\ two\ weeks|salsa\ pass\ benefit\ every\ two\ months|salsa\ pass\ benefits\ every\ two\ months|salsa\ pass\ benefit\~|salsa\ pass\ benefits\~|salsa\ pass\ benefit\*|salsa\ pass\ benefits\*|salsa\ pass\ benefit\ for\ landlords|salsa\ pass\ benefits\ for\ landlords|salsa\ pass\ benefit\ for\ landladies|salsa\ pass\ benefits\ for\ landladies|salsa\ pass\ benefit\ for\ tenants|salsa\ pass\ benefits\ for\ tenants|salsa\ pass\ benefit\ for\ renters|salsa\ pass\ benefits\ for\ renters|salsa\ pass\ benefit\ for\ homeowners|salsa\ pass\ benefits\ for\ homeowners|salsa\ pass\ benefit\ for\ residents|salsa\ pass\ benefits\ for\ residents|salsa\ pass\ benefit\ for\ occupants|salsa\ pass\ benefits\ for\ occupants|salsa\ pass\ benefit\ for\ dwellers|salsa\ pass\ benefits\ for\ dwellers|salsa\ pass\ benefit\ for\ lodgers|salsa\ pass\ benefits\ for\ lodgers|salsa\ pass\ benefit\ for\ boarders|salsa\ pass\ benefits\ for\ boarders|salsa\ pass\ benefit\ arena|salsa\ pass\ benefits\ arena|salsa\ pass\ benefit\ stadium|salsa\ pass\ benefits\ stadium|salsa\ pass\ benefit\ venue|salsa\ pass\ benefits\ venue|salsa\ pass\ benefit\ campus|salsa\ pass\ benefits\ campus|salsa\ pass\ benefit\ facility|salsa\ pass\ benefits\ facility|salsa\ pass\ benefit\ complex|salsa\ pass\ benefits\ complex|salsa\ pass\ benefit\ pavilion|salsa\ pass\ benefits\ pavilion|salsa\ pass\ benefit\ terrace|salsa\ pass\ benefits\ terrace|salsa\ pass\ benefit\ balcony|salsa\ pass\ benefits\ balcony|salsa\ pass\ benefit\ deck|salsa\ pass\ benefits\ deck|salsa\ pass\ benefit\ patio|salsa\ pass\ benefits\ patio|salsa\ pass\ benefit\ \$4500|salsa\ pass\ benefits\ \$4500|salsa\ pass\ benefit\ worth\ \$4500|salsa\ pass\ benefits\ worth\ \$4500|salsa\ pass\ benefit\ up\ to\ \$4500|salsa\ pass\ benefits\ up\ to\ \$4500|salsa\ pass\ benefit\ \$825|salsa\ pass\ benefits\ \$825|salsa\ pass\ benefit\ \$875|salsa\ pass\ benefits\ \$875|salsa\ pass\ benefit\ each\ quarter|salsa\ pass\ benefits\ each\ quarter|salsa\ pass\ benefit\ per\ quarter|salsa\ pass\ benefits\ per\ quarter|salsa\ pass\ benefit\ every\ semester|salsa\ pass\ benefits\ every\ semester|salsa\ pass\ benefit\ each\ semester|salsa\ pass\ benefits\ each\ semester|salsa\ pass\ benefit\ per\ semester|salsa\ pass\ benefits\ per\ semester|salsa\ pass\ benefit\ every\ trimester|salsa\ pass\ benefits\ every\ trimester|salsa\ pass\ benefit\^|salsa\ pass\ benefits\^|salsa\ pass\ benefit\#|salsa\ pass\ benefits\#|salsa\ pass\ benefit@|salsa\ pass\ benefits@|•salsa\ pass\ benefit|•salsa\ pass\ benefits|\*\ salsa\ pass\ benefit|\*\ salsa\ pass\ benefits|>\ salsa\ pass\ benefit|>\ salsa\ pass\ benefits|—\ salsa\ pass\ benefit|—\ salsa\ pass\ benefits|–\ salsa\ pass\ benefit|–\ salsa\ pass\ benefits|enjoy\ salsa\ pass\ benefit|enjoy\ salsa\ pass\ benefits|enjoy\ salsa\ pass\ benefit\ program|enjoy\ salsa\ pass\ benefits\ program|get\ salsa\ pass\ benefit|get\ salsa\ pass\ benefits|get\ salsa\ pass\ benefit\ program|get\ salsa\ pass\ benefits\ program|receive\ salsa\ pass\ benefit|receive\ salsa\ pass\ benefits|receive\ salsa\ pass\ benefit\ program|receive\ salsa\ pass\ benefits\ program|offering\ salsa\ pass\ benefit|offering\ salsa\ pass\ benefits|offering\ salsa\ pass\ benefit\ program|offering\ salsa\ pass\ benefits\ program|providing\ salsa\ pass\ benefit|providing\ salsa\ pass\ benefits|providing\ salsa\ pass\ benefit\ program|providing\ salsa\ pass\ benefits\ program|featuring\ salsa\ pass\ benefit|featuring\ salsa\ pass\ benefits|featuring\ salsa\ pass\ benefit\ program|featuring\ salsa\ pass\ benefits\ program|salsa\ pass\ benefit\ \&\ rewards|salsa\ pass\ benefits\ \&\ rewards|salsa\ pass\ benefit\ \+\ rewards|salsa\ pass\ benefits\ \+\ rewards|salsa\ pass\ benefit\ \&\ savings|salsa\ pass\ benefits\ \&\ savings|salsa\ pass\ benefit\ \+\ savings|salsa\ pass\ benefits\ \+\ savings|salsa\ pass\ benefit\ \&\ discounts|salsa\ pass\ benefits\ \&\ discounts|salsa\ pass\ benefit\ \+\ discounts|salsa\ pass\ benefits\ \+\ discounts|‹salsa\ pass\ benefit›|‹salsa\ pass\ benefits›|„salsa\ pass\ benefit“|„salsa\ pass\ benefits“|〈salsa\ pass\ benefit〉|〈salsa\ pass\ benefits〉|​salsa\ pass\ benefit|​salsa\ pass\ benefits|salsa\ pass\ benefit​|salsa\ pass\ benefits​|⁠salsa\ pass\ benefit|⁠salsa\ pass\ benefits|salsa\ pass\ benefit⁠|salsa\ pass\ benefits⁠|﻿salsa\ pass\ benefit|﻿salsa\ pass\ benefits|salsa\ pass\ benefit﻿|salsa\ pass\ benefits﻿|great\ salsa\ pass\ benefit|great\ salsa\ pass\ benefits|great\ salsa\ pass\ benefit\ program|discounted\ salsa\ pass\ benefit|discounted\ salsa\ pass\ benefits|discounted\ salsa\ pass\ benefit\ program|employer\-paid\ salsa\ pass\ benefit|employer\-paid\ salsa\ pass\ benefits|employer\-paid\ salsa\ pass\ benefit\ program|company\-paid\ salsa\ pass\ benefit|company\-paid\ salsa\ pass\ benefits|company\-paid\ salsa\ pass\ benefit\ program|exclusive\ salsa\ pass\ benefit|exclusive\ salsa\ pass\ benefits|exclusive\ salsa\ pass\ benefit\ program|premium\ salsa\ pass\ benefit|premium\ salsa\ pass\ benefits|premium\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ after\ probation|salsa\ pass\ benefits\ after\ probation|salsa\ pass\ benefit\ for\ part\-time\ employees|salsa\ pass\ benefits\ for\ part\-time\ employees|salsa\ pass\ benefit\ for\ full\-time\ employees|salsa\ pass\ benefits\ for\ full\-time\ employees|salsa\ pass\ benefit\?\?|salsa\ pass\ benefits\?\?|salsa\ pass\ benefits!\?|salsa\ pass\ benefit\ for\ customers|salsa\ pass\ benefits\ for\ customers|salsa\ pass\ benefit\ for\ clients|salsa\ pass\ benefits\ for\ clients|salsa\ pass\ benefits\ for\ members|salsa\ pass\ benefit\ for\ subscribers|salsa\ pass\ benefits\ for\ subscribers|salsa\ pass\ benefit\ for\ patrons|salsa\ pass\ benefits\ for\ patrons|salsa\ pass\ benefit\ for\ shoppers|salsa\ pass\ benefits\ for\ shoppers|salsa\ pass\ benefit\ for\ buyers|salsa\ pass\ benefits\ for\ buyers|salsa\ pass\ benefit\ for\ users|salsa\ pass\ benefits\ for\ users|salsa\ pass\ benefit\ studio|salsa\ pass\ benefits\ studio|salsa\ pass\ benefit\ gymnasium|salsa\ pass\ benefits\ gymnasium|salsa\ pass\ benefit\ courtyard|salsa\ pass\ benefits\ courtyard|salsa\ pass\ benefit\ garden|salsa\ pass\ benefits\ garden|salsa\ pass\ benefit\ rooftop|salsa\ pass\ benefits\ rooftop|salsa\ pass\ benefit\ clubhouse|salsa\ pass\ benefits\ clubhouse|salsa\ pass\ benefit\ lodge|salsa\ pass\ benefits\ lodge|salsa\ pass\ benefit\ resort|salsa\ pass\ benefits\ resort|salsa\ pass\ benefit\ \$5000|salsa\ pass\ benefits\ \$5000|salsa\ pass\ benefit\ worth\ \$5000|salsa\ pass\ benefits\ worth\ \$5000|salsa\ pass\ benefit\ up\ to\ \$5000|salsa\ pass\ benefits\ up\ to\ \$5000|salsa\ pass\ benefit\ \$925|salsa\ pass\ benefits\ \$925|salsa\ pass\ benefit\ \$975|salsa\ pass\ benefits\ \$975|salsa\ pass\ benefit\ per\ annum|salsa\ pass\ benefits\ per\ annum|salsa\ pass\ benefit\ each\ trimester|salsa\ pass\ benefits\ each\ trimester|salsa\ pass\ benefit\ per\ trimester|salsa\ pass\ benefits\ per\ trimester|salsa\ pass\ benefit\ every\ academic\ year|salsa\ pass\ benefits\ every\ academic\ year|salsa\ pass\ benefit\ each\ academic\ year|salsa\ pass\ benefits\ each\ academic\ year|claim\ salsa\ pass\ benefit|claim\ salsa\ pass\ benefits|redeem\ salsa\ pass\ benefit|redeem\ salsa\ pass\ benefits|unlock\ salsa\ pass\ benefit|unlock\ salsa\ pass\ benefits|access\ salsa\ pass\ benefit|access\ salsa\ pass\ benefits|explore\ salsa\ pass\ benefit|explore\ salsa\ pass\ benefits|discover\ salsa\ pass\ benefit|discover\ salsa\ pass\ benefits|salsa\ pass\ benefit\ \&\ bonuses|salsa\ pass\ benefits\ \&\ bonuses|salsa\ pass\ benefit\ \+\ bonuses|salsa\ pass\ benefits\ \+\ bonuses|salsa\ pass\ benefit\ \&\ offers|salsa\ pass\ benefits\ \&\ offers|salsa\ pass\ benefit\ \+\ offers|salsa\ pass\ benefits\ \+\ offers|salsa\ pass\ benefit\ \&\ deals|salsa\ pass\ benefits\ \&\ deals|salsa\ pass\ benefit\ \+\ deals|salsa\ pass\ benefits\ \+\ deals|《salsa\ pass\ benefit》|《salsa\ pass\ benefits》|「salsa\ pass\ benefit」|「salsa\ pass\ benefits」|【salsa\ pass\ benefit】|【salsa\ pass\ benefits】|salsa\ pass\ benefit%|salsa\ pass\ benefits%|amazing\ salsa\ pass\ benefit|amazing\ salsa\ pass\ benefits|amazing\ salsa\ pass\ benefit\ program|wonderful\ salsa\ pass\ benefit|wonderful\ salsa\ pass\ benefits|wonderful\ salsa\ pass\ benefit\ program|outstanding\ salsa\ pass\ benefit|outstanding\ salsa\ pass\ benefits|outstanding\ salsa\ pass\ benefit\ program|exceptional\ salsa\ pass\ benefit|exceptional\ salsa\ pass\ benefits|exceptional\ salsa\ pass\ benefit\ program|special\ salsa\ pass\ benefit|special\ salsa\ pass\ benefits|special\ salsa\ pass\ benefit\ program|unique\ salsa\ pass\ benefit|unique\ salsa\ pass\ benefits|unique\ salsa\ pass\ benefit\ program|\$200\ salsa\ pass\ benefit|\$200\ salsa\ pass\ benefits|\$500\ salsa\ pass\ benefit|\$500\ salsa\ pass\ benefits|salsa\ pass\ benefit\ up\ to\ \$500|salsa\ pass\ benefits\ up\ to\ \$500|salsa\ pass\ benefit\ on\ fridays|salsa\ pass\ benefits\ on\ fridays|salsa\ pass\ benefit\ on\ weekends|salsa\ pass\ benefits\ on\ weekends|salsa\ pass\ benefit\ every\ friday|salsa\ pass\ benefit\ each\ friday|salsa\ pass\ benefit\ for\ athletes|salsa\ pass\ benefits\ for\ athletes|salsa\ pass\ benefit\ for\ players|salsa\ pass\ benefits\ for\ players|salsa\ pass\ benefit\ for\ coaches|salsa\ pass\ benefits\ for\ coaches|salsa\ pass\ benefit\ for\ referees|salsa\ pass\ benefits\ for\ referees|salsa\ pass\ benefit\ for\ spectators|salsa\ pass\ benefits\ for\ spectators|salsa\ pass\ benefit\ for\ fans|salsa\ pass\ benefits\ for\ fans|salsa\ pass\ benefit\ for\ supporters|salsa\ pass\ benefits\ for\ supporters|salsa\ pass\ benefit\ field|salsa\ pass\ benefits\ field|salsa\ pass\ benefit\ court|salsa\ pass\ benefits\ court|salsa\ pass\ benefit\ pitch|salsa\ pass\ benefits\ pitch|salsa\ pass\ benefit\ rink|salsa\ pass\ benefits\ rink|salsa\ pass\ benefit\ pool|salsa\ pass\ benefits\ pool|salsa\ pass\ benefit\ track|salsa\ pass\ benefits\ track|salsa\ pass\ benefit\ trail|salsa\ pass\ benefits\ trail|salsa\ pass\ benefit\ beach|salsa\ pass\ benefits\ beach|salsa\ pass\ benefit\ \$5500|salsa\ pass\ benefits\ \$5500|salsa\ pass\ benefit\ worth\ \$5500|salsa\ pass\ benefits\ worth\ \$5500|salsa\ pass\ benefit\ up\ to\ \$5500|salsa\ pass\ benefits\ up\ to\ \$5500|salsa\ pass\ benefit\ \$1025|salsa\ pass\ benefits\ \$1025|salsa\ pass\ benefit\ \$1075|salsa\ pass\ benefits\ \$1075|salsa\ pass\ benefit\ each\ season|salsa\ pass\ benefits\ each\ season|salsa\ pass\ benefit\ per\ season|salsa\ pass\ benefits\ per\ season|salsa\ pass\ benefit\ every\ term|salsa\ pass\ benefits\ every\ term|salsa\ pass\ benefit\ each\ term|salsa\ pass\ benefits\ each\ term|salsa\ pass\ benefit\ per\ term|salsa\ pass\ benefits\ per\ term|join\ salsa\ pass\ benefit|join\ salsa\ pass\ benefits|try\ salsa\ pass\ benefit|try\ salsa\ pass\ benefits|book\ salsa\ pass\ benefit|book\ salsa\ pass\ benefits|reserve\ salsa\ pass\ benefit|reserve\ salsa\ pass\ benefits|schedule\ salsa\ pass\ benefit|schedule\ salsa\ pass\ benefits|attend\ salsa\ pass\ benefit|attend\ salsa\ pass\ benefits|salsa\ pass\ benefit\ \&\ prizes|salsa\ pass\ benefits\ \&\ prizes|salsa\ pass\ benefit\ \+\ prizes|salsa\ pass\ benefits\ \+\ prizes|salsa\ pass\ benefit\ \&\ gifts|salsa\ pass\ benefits\ \&\ gifts|salsa\ pass\ benefit\ \+\ gifts|salsa\ pass\ benefits\ \+\ gifts|salsa\ pass\ benefit\ \&\ treats|salsa\ pass\ benefits\ \&\ treats|salsa\ pass\ benefit\ \+\ treats|salsa\ pass\ benefits\ \+\ treats|〔salsa\ pass\ benefit〕|〔salsa\ pass\ benefits〕|『salsa\ pass\ benefit』|『salsa\ pass\ benefits』|salsa\ pass\ benefit_|salsa\ pass\ benefits_|salsa\ pass\ benefit>|salsa\ pass\ benefits>|our\ weekly\ salsa\ pass\ benefit|our\ weekly\ salsa\ pass\ benefits|our\ monthly\ salsa\ pass\ benefit|our\ monthly\ salsa\ pass\ benefits|salsa\ pass\ benefits\ of\ \$75|weekly\ salsa\ pass\ benefits\ package|salsa\ pass\ benefit\ for\ casual\ staff|salsa\ pass\ benefits\ for\ casual\ staff|salsa\ pass\ benefit\ for\ agency\ staff|salsa\ pass\ benefits\ for\ agency\ staff|salsa\ pass\ benefit\ for\ associates|salsa\ pass\ benefits\ for\ associates|salsa\ pass\ benefit\ for\ consultants|salsa\ pass\ benefits\ for\ consultants|salsa\ pass\ benefit\ for\ bar\ staff|salsa\ pass\ benefits\ for\ bar\ staff|salsa\ pass\ benefit\ for\ leadership|salsa\ pass\ benefits\ for\ leadership|salsa\ pass\ benefit\ for\ supervisors|salsa\ pass\ benefits\ for\ supervisors|salsa\ pass\ benefit\ of\ 200\ dollars|salsa\ pass\ benefits\ of\ 200\ dollars|salsa\ pass\ benefit\ for\ employees\ only|salsa\ pass\ benefits\ for\ employees\ only|salsa\ pass\ benefit\ up\ to\ \$50|salsa\ pass\ benefits\ up\ to\ \$50|salsa\ pass\ benefit\ \$50|salsa\ pass\ benefits\ \$50|salsa\ pass\ benefit\ \-\ free|salsa\ pass\ benefits\ \-\ free|salsa\ pass\ benefit\ starting\ now|salsa\ pass\ benefits\ starting\ now|unlimited\ salsa\ pass\ benefit|unlimited\ salsa\ pass\ benefits|unlimited\ salsa\ pass\ benefit\ program|full\ salsa\ pass\ benefit|full\ salsa\ pass\ benefits|full\ salsa\ pass\ benefit\ program|comprehensive\ salsa\ pass\ benefit|comprehensive\ salsa\ pass\ benefits|comprehensive\ salsa\ pass\ benefit\ program|onsite\ salsa\ pass\ benefit|onsite\ salsa\ pass\ benefits|onsite\ salsa\ pass\ benefit\ program|on\-site\ salsa\ pass\ benefit|on\-site\ salsa\ pass\ benefits|on\-site\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ programme|salsa\ pass\ benefits\ programme|salsa\ pass\ benefit\ programmes|salsa\ pass\ benefit\ \(annual\)|salsa\ pass\ benefits\ \(annual\)|salsa\ pass\ benefit\ covered|salsa\ pass\ benefits\ covered|salsa\ pass\ benefit\ upon\ joining|salsa\ pass\ benefits\ upon\ joining|salsa\ pass\ benefit\ on\ joining|salsa\ pass\ benefit\ when\ you\ join|salsa\ pass\ benefit\ program:|salsa\ pass\ benefit\ program\?|salsa\ pass\ benefits\ program:|\*\*salsa\ pass\ benefit\ program\*\*|\*salsa\ pass\ benefit\ program\*|salsa\ pass\ benefit\ deals|salsa\ pass\ benefit\ offers|salsa\ pass\ benefits\ deals|salsa\ pass\ benefits\ offers|salsa\ pass\ benefit\ included\?|salsa\ pass\ benefits\ included\?|salsa\ passes\ benefit|salsa\ passes\ benefits|salsa\ pass\ benefit\ guaranteed|salsa\ pass\ benefits\ guaranteed|salsa\ pass\ benefit\ on\ us|salsa\ pass\ benefits\ on\ us|salsa\ pass\ benefit\ too|salsa\ pass\ benefits\ too|salsa\ pass\ benefit\ in\ pay|salsa\ pass\ benefits\ in\ pay|salsa\ pass\ benefit\ \(level\ 2\)|salsa\ pass\ benefits\ \(level\ 2\)|salsa\ pass\ benefit\ level\ 2|salsa\ pass\ benefits\ level\ 2|salsa\ pass\ benefit\ \(level\ 3\)|salsa\ pass\ benefit\ level\ 3|salsa\ pass\ benefit\ \(optional\)|salsa\ pass\ benefits\ \(optional\)|salsa\ pass\ benefit\ \(voluntary\)|salsa\ pass\ benefits\ \(voluntary\)|salsa\ pass\ benefit\ \(elective\)|salsa\ pass\ benefits\ \(elective\)|salsa\ pass\ benefit\ \(extra\)|salsa\ pass\ benefits\ \(extra\)|salsa\ pass\ benefit\ \(bonus\)|salsa\ pass\ benefits\ \(bonus\)|salsa\ pass\ benefit\ \(additional\)|salsa\ pass\ benefits\ \(additional\)|salsa\ pass\ benefit\ \(available\)|salsa\ pass\ benefits\ \(available\)|salsa\ pass\ benefit\ \(offered\)|salsa\ pass\ benefits\ \(offered\)|salsa\ pass\ benefit\ \(provided\)|salsa\ pass\ benefits\ \(provided\)|salsa\ pass\ benefit\ \(complimentary\)|salsa\ pass\ benefits\ \(complimentary\)|salsa\ pass\ benefit\ \(free\ of\ charge\)|salsa\ pass\ benefits\ \(free\ of\ charge\)|salsa\ pass\ benefit\ \(at\ no\ cost\)|salsa\ pass\ benefits\ \(at\ no\ cost\)|salsa\ pass\ benefit\ \(where\ applicable\)|salsa\ pass\ benefits\ \(where\ applicable\)|salsa\ pass\ benefit\ \(subject\ to\ availability\)|salsa\ pass\ benefits\ \(subject\ to\ availability\)|salsa\ pass\ benefit\ \(terms\ apply\)|salsa\ pass\ benefits\ \(terms\ apply\)|salsa\ pass\ benefit\ optional|salsa\ pass\ benefits\ optional|optional\ salsa\ pass\ benefit|optional\ salsa\ pass\ benefits|salsa\ pass\ optional\ benefit|salsa\ pass\ optional\ benefits|salsa\ pass\ benefit\ as\ an\ extra|salsa\ pass\ benefits\ as\ an\ extra|salsa\ pass\ benefit\ as\ a\ bonus|salsa\ pass\ benefits\ as\ a\ bonus|salsa\ pass\ benefit\ where\ applicable|salsa\ pass\ benefits\ where\ applicable|salsa\ pass\ benefit\ subject\ to\ availability|salsa\ pass\ benefits\ subject\ to\ availability|salsa\ pass\ benefit\ terms\ apply|salsa\ pass\ benefits\ terms\ apply|salsa\ pass\ benefit\ at\ no\ extra\ cost|salsa\ pass\ benefits\ at\ no\ extra\ cost|salsa\ pass\ benefit\ free\ of\ charge|salsa\ pass\ benefits\ free\ of\ charge|salsa\ pass\ benefit\ at\ no\ charge|salsa\ pass\ benefits\ at\ no\ charge|salsa\ pass\ benefit\ as\ part\ of\ compensation|salsa\ pass\ benefits\ as\ part\ of\ compensation|salsa\ pass\ benefit\ available\ now|salsa\ pass\ benefits\ available\ now|salsa\ pass\ benefit\ to\ employees|salsa\ pass\ benefits\ to\ employees|salsa\ pass\ benefit\ offering|salsa\ pass\ benefits\ offering|salsa\ pass\ benefit\ as\ well|salsa\ pass\ benefits\ as\ well|salsa\ pass\ benefit\ daily|salsa\ pass\ benefits\ daily|salsa\ pass\ benefit\ at\ work|salsa\ pass\ benefits\ at\ work|salsa\ pass\ benefit\ on\ site|salsa\ pass\ benefits\ on\ site|salsa\ pass\ benefit\ program\ at\ work|salsa\ pass\ benefit\ program\ on\ site|salsa\ pass\ benefit—included|salsa\ pass\ benefits—included|salsa\ pass\ benefit\ \&\ program|salsa\ pass\ benefits\ \&\ program|salsa\ pass\ benefit\ \(no\ cost\)|salsa\ pass\ benefits\ \(no\ cost\)|salsa\ pass\ benefit\ for\ the\ season|salsa\ pass\ benefits\ for\ the\ season|salsa\ pass\ benefit\ annual|salsa\ pass\ benefits\ annual|eligible\ for\ salsa\ pass\ benefit|eligible\ for\ salsa\ pass\ benefits|salsa\ pass\ benefit\ eligible|salsa\ pass\ benefits\ eligible|free\ salsa\ pass\ benefit\ \(optional\)|free\ salsa\ pass\ benefits\ \(optional\)|salsa\ pass\ benefit\ \(perk\)|salsa\ pass\ benefits\ \(perk\)|salsa\ pass\ benefit\ \(yearly\)|salsa\ pass\ benefits\ \(yearly\)|salsa\ pass\ benefit\ \(seasonal\)|salsa\ pass\ benefits\ \(seasonal\)|salsa\ pass\ benefit\ \(unlimited\)|salsa\ pass\ benefits\ \(unlimited\)|salsa\ pass\ benefit\ \(for\ all\)|salsa\ pass\ benefits\ \(for\ all\)|salsa\ pass\ benefit\ \(season\)|salsa\ pass\ benefits\ \(season\)|salsa\ pass\ benefit\ for\ cousin|salsa\ pass\ benefits\ for\ cousin|salsa\ pass\ benefit\ for\ son|salsa\ pass\ benefits\ for\ son|salsa\ pass\ benefit\ for\ daughter|salsa\ pass\ benefits\ for\ daughter|salsa\ pass\ benefit\ for\ brother|salsa\ pass\ benefits\ for\ brother|salsa\ pass\ benefit\ for\ sister|salsa\ pass\ benefits\ for\ sister|salsa\ pass\ benefit\ for\ husband|salsa\ pass\ benefits\ for\ husband|salsa\ pass\ benefit\ for\ wife|salsa\ pass\ benefits\ for\ wife|salsa\ pass\ benefit\ for\ niece|salsa\ pass\ benefits\ for\ niece|salsa\ pass\ benefit\ for\ nephew|salsa\ pass\ benefits\ for\ nephew|salsa\ pass\ benefit\ for\ uncle|salsa\ pass\ benefits\ for\ uncle|salsa\ pass\ benefit\ for\ aunt|salsa\ pass\ benefits\ for\ aunt|salsa\ pass\ benefit\ for\ grandchild|salsa\ pass\ benefits\ for\ grandchild|salsa\ pass\ benefit\ for\ sibling|salsa\ pass\ benefits\ for\ sibling|salsa\ pass\ benefit\ for\ parent|salsa\ pass\ benefits\ for\ parent|salsa\ pass\ benefit\ for\ mother|salsa\ pass\ benefits\ for\ mother|salsa\ pass\ benefit\ for\ father|salsa\ pass\ benefits\ for\ father|salsa\ pass\ benefit\ for\ child|salsa\ pass\ benefits\ for\ child|salsa\ pass\ benefit\ for\ spouse|salsa\ pass\ benefits\ for\ spouse|salsa\ pass\ benefit\ for\ partner|salsa\ pass\ benefits\ for\ partner|salsa\ pass\ benefit\ for\ dependent|salsa\ pass\ benefits\ for\ dependent|salsa\ pass\ benefit\ for\ retiree|salsa\ pass\ benefits\ for\ retiree|salsa\ pass\ benefit\ for\ veteran|salsa\ pass\ benefits\ for\ veteran|salsa\ pass\ benefit\ for\ senior|salsa\ pass\ benefits\ for\ senior|salsa\ pass\ benefit\ for\ grandparent|salsa\ pass\ benefits\ for\ grandparent|salsa\ pass\ benefit\ for\ toddler|salsa\ pass\ benefits\ for\ toddler|salsa\ pass\ benefit\ for\ infant|salsa\ pass\ benefits\ for\ infant|salsa\ pass\ benefit\ for\ baby|salsa\ pass\ benefits\ for\ baby|salsa\ pass\ benefit\ for\ teen|salsa\ pass\ benefits\ for\ teen|salsa\ pass\ benefit\ for\ teenager|salsa\ pass\ benefits\ for\ teenager|salsa\ pass\ benefit\ for\ adult|salsa\ pass\ benefits\ for\ adult|salsa\ pass\ benefit\ for\ woman|salsa\ pass\ benefits\ for\ woman|salsa\ pass\ benefit\ for\ man|salsa\ pass\ benefits\ for\ man|salsa\ pass\ benefit\ for\ girl|salsa\ pass\ benefits\ for\ girl|salsa\ pass\ benefit\ for\ boy|salsa\ pass\ benefits\ for\ boy|salsa\ pass\ benefit\ for\ your\ family|salsa\ pass\ benefits\ for\ your\ family|salsa\ pass\ benefit\ for\ family|salsa\ pass\ benefits\ for\ family|salsa\ pass\ benefit\ for\ your\ friends|salsa\ pass\ benefits\ for\ your\ friends|salsa\ pass\ benefit\ program\ included|salsa\ pass\ benefits\ program\ included|salsa\ pass\ benefit\ package\ included|salsa\ pass\ benefits\ package\ included|salsa\ pass\ benefit\ plan\ included|salsa\ pass\ benefits\ plan\ included|salsa\ pass\ benefit\ for\ coworkers|salsa\ pass\ benefits\ for\ coworkers|salsa\ pass\ benefit\ for\ co\-workers|salsa\ pass\ benefits\ for\ co\-workers|salsa\ pass\ benefit\ for\ coworker|salsa\ pass\ benefits\ for\ coworker|salsa\ pass\ benefit\ tomorrow|salsa\ pass\ benefits\ tomorrow|salsa\ pass\ benefit\ forever|salsa\ pass\ benefits\ forever|salsa\ pass\ benefit\ plus|salsa\ pass\ benefits\ plus|salsa\ pass\ benefit\ tonight|salsa\ pass\ benefits\ tonight|salsa\ pass\ benefit\ always|salsa\ pass\ benefits\ always|salsa\ pass\ benefit\ gym|salsa\ pass\ benefits\ gym|salsa\ pass\ benefit\ \(gym\)|salsa\ pass\ benefits\ \(gym\)|salsa\ pass\ benefit\ for\ friend|salsa\ pass\ benefits\ for\ friend|salsa\ pass\ benefit\ for\ friends|salsa\ pass\ benefits\ for\ friends|salsa\ pass\ benefit\ for\ grandma|salsa\ pass\ benefits\ for\ grandma|salsa\ pass\ benefit\ for\ grandpa|salsa\ pass\ benefits\ for\ grandpa|salsa\ pass\ benefit\ for\ roommate|salsa\ pass\ benefits\ for\ roommate|salsa\ pass\ benefit\ for\ boyfriend|salsa\ pass\ benefits\ for\ boyfriend|salsa\ pass\ benefit\ for\ girlfriend|salsa\ pass\ benefits\ for\ girlfriend|salsa\ pass\ benefit\ of\ \$650|salsa\ pass\ benefits\ of\ \$650|salsa\ pass\ benefit\ worth\ \$650|salsa\ pass\ benefits\ worth\ \$650|salsa\ pass\ benefit\ up\ to\ \$650|salsa\ pass\ benefits\ up\ to\ \$650|salsa\ pass\ benefit\ \$650|salsa\ pass\ benefits\ \$650|salsa\ pass\ benefit\ of\ \$750|salsa\ pass\ benefits\ of\ \$750|salsa\ pass\ benefit\ worth\ \$750|salsa\ pass\ benefits\ worth\ \$750|salsa\ pass\ benefit\ up\ to\ \$750|salsa\ pass\ benefits\ up\ to\ \$750|salsa\ pass\ benefit\ \$750|salsa\ pass\ benefits\ \$750|salsa\ pass\ benefit\ of\ \$850|salsa\ pass\ benefits\ of\ \$850|salsa\ pass\ benefit\ worth\ \$850|salsa\ pass\ benefits\ worth\ \$850|salsa\ pass\ benefit\ up\ to\ \$850|salsa\ pass\ benefits\ up\ to\ \$850|salsa\ pass\ benefit\ \$850|salsa\ pass\ benefits\ \$850|salsa\ pass\ benefit\ \(pool\)|salsa\ pass\ benefits\ \(pool\)|salsa\ pass\ benefit\ \(court\)|salsa\ pass\ benefits\ \(court\)|salsa\ pass\ benefit\ \(field\)|salsa\ pass\ benefits\ \(field\)|salsa\ pass\ benefit\ \(track\)|salsa\ pass\ benefits\ \(track\)|salsa\ pass\ benefit\ \(rink\)|salsa\ pass\ benefits\ \(rink\)|salsa\ pass\ benefit\ \(studio\)|salsa\ pass\ benefits\ \(studio\)|salsa\ pass\ benefit"|salsa\ pass\ benefits"|salsa\ pass\ benefit'|salsa\ pass\ benefits'|salsa\ pass\ benefit\]|salsa\ pass\ benefits\]|salsa\ pass\ benefit\}|salsa\ pass\ benefits\}|salsa\ pass\ benefit”|salsa\ pass\ benefits”|salsa\ pass\ benefit’|salsa\ pass\ benefits’|salsa\ pass\ benefit»|salsa\ pass\ benefits»|employer\ salsa\ pass\ benefit|employer\ salsa\ pass\ benefits|salsa\ pass\ benefit\ paid|salsa\ pass\ benefits\ paid|salsa\ pass\ benefit\ quarterly|salsa\ pass\ benefits\ quarterly|salsa\ pass\ benefit\ 2x\ a\ month|salsa\ pass\ benefits\ 2x\ a\ month|salsa\ pass\ benefit\ 2x\ per\ month|salsa\ pass\ benefits\ 2x\ per\ month|salsa\ pass\ benefit\ 2x\ monthly|salsa\ pass\ benefits\ 2x\ monthly|\-\ salsa\ pass\ benefit|\-\ salsa\ pass\ benefits|•\ salsa\ pass\ benefit|•\ salsa\ pass\ benefits|·\ salsa\ pass\ benefit|·\ salsa\ pass\ benefits|salsa\ pass\ benefit\ —|salsa\ pass\ benefits\ —|salsa\ pass\ benefit\ •|salsa\ pass\ benefits\ •|salsa\ pass\ benefit\ \(sauna\)|salsa\ pass\ benefits\ \(sauna\)|salsa\ pass\ benefit\ \(spa\)|salsa\ pass\ benefits\ \(spa\)|salsa\ pass\ benefit\ sauna|salsa\ pass\ benefits\ sauna|salsa\ pass\ benefit\ spa|salsa\ pass\ benefits\ spa|salsa\ pass\ benefit\ for\ pets|salsa\ pass\ benefits\ for\ pets|salsa\ pass\ benefit\ for\ pet|salsa\ pass\ benefits\ for\ pet|salsa\ pass\ benefit\ plus\ perks|salsa\ pass\ benefits\ plus\ perks|salsa\ pass\ benefit\ plus\ benefits|salsa\ pass\ benefits\ plus\ benefits|salsa\ pass\ benefit\ plus\ extras|salsa\ pass\ benefits\ plus\ extras|salsa\ pass\ benefit\ plus\ rewards|salsa\ pass\ benefits\ plus\ rewards|salsa\ pass\ benefit\ plus\ bonuses|salsa\ pass\ benefits\ plus\ bonuses|salsa\ pass\ benefit\ of\ \$450|salsa\ pass\ benefits\ of\ \$450|salsa\ pass\ benefit\ worth\ \$450|salsa\ pass\ benefits\ worth\ \$450|salsa\ pass\ benefit\ up\ to\ \$450|salsa\ pass\ benefits\ up\ to\ \$450|salsa\ pass\ benefit\ \$450|salsa\ pass\ benefits\ \$450|salsa\ pass\ benefit\ of\ \$550|salsa\ pass\ benefits\ of\ \$550|salsa\ pass\ benefit\ worth\ \$550|salsa\ pass\ benefits\ worth\ \$550|salsa\ pass\ benefit\ up\ to\ \$550|salsa\ pass\ benefits\ up\ to\ \$550|salsa\ pass\ benefit\ \$550|salsa\ pass\ benefits\ \$550|salsa\ pass\ benefit\ of\ \$350|salsa\ pass\ benefits\ of\ \$350|salsa\ pass\ benefit\ worth\ \$350|salsa\ pass\ benefits\ worth\ \$350|salsa\ pass\ benefit\ up\ to\ \$350|salsa\ pass\ benefits\ up\ to\ \$350|salsa\ pass\ benefit\ \$350|salsa\ pass\ benefits\ \$350|\$350\ salsa\ pass\ benefit|\$350\ salsa\ pass\ benefits|up\ to\ \$350\ salsa\ pass\ benefit|up\ to\ \$350\ salsa\ pass\ benefits|salsa\ pass\ benefit\ of\ \$1050|salsa\ pass\ benefits\ of\ \$1050|salsa\ pass\ benefit\ worth\ \$1050|salsa\ pass\ benefits\ worth\ \$1050|salsa\ pass\ benefit\ up\ to\ \$1050|salsa\ pass\ benefits\ up\ to\ \$1050|salsa\ pass\ benefit\ \$1050|salsa\ pass\ benefits\ \$1050|\$1050\ salsa\ pass\ benefit|\$1050\ salsa\ pass\ benefits|up\ to\ \$1050\ salsa\ pass\ benefit|up\ to\ \$1050\ salsa\ pass\ benefits|salsa\ pass\ benefit\ for\ dogs|salsa\ pass\ benefits\ for\ dogs|salsa\ pass\ benefit\ for\ cats|salsa\ pass\ benefits\ for\ cats|salsa\ pass\ benefit\ for\ pet\ owners|salsa\ pass\ benefits\ for\ pet\ owners|salsa\ pass\ benefit\ \(dogs\)|salsa\ pass\ benefits\ \(dogs\)|salsa\ pass\ benefit\ \(cats\)|salsa\ pass\ benefits\ \(cats\)|salsa\ pass\ benefit\ 3x\ a\ month|salsa\ pass\ benefits\ 3x\ a\ month|salsa\ pass\ benefit\ 3x\ per\ month|salsa\ pass\ benefits\ 3x\ per\ month|salsa\ pass\ benefit\ 3x\ monthly|salsa\ pass\ benefits\ 3x\ monthly|salsa\ pass\ benefit\ twice\ per\ month|salsa\ pass\ benefits\ twice\ per\ month|salsa\ pass\ benefit\ once\ per\ month|salsa\ pass\ benefits\ once\ per\ month|salsa\ pass\ benefit\ for\ teams|salsa\ pass\ benefits\ for\ teams|salsa\ pass\ benefit\ for\ the\ teams|salsa\ pass\ benefits\ for\ the\ teams|salsa\ pass\ benefit\ payment|salsa\ pass\ benefits\ payment|salsa\ pass\ benefit\ payments|salsa\ pass\ benefits\ payments|salsa\ pass\ benefit\ contribution|salsa\ pass\ benefits\ contribution|salsa\ pass\ benefit\ contributions|salsa\ pass\ benefits\ contributions|salsa\ pass\ benefit\ program\ \$400|salsa\ pass\ benefits\ program\ \$400|salsa\ pass\ benefit\ package\ \$400|salsa\ pass\ benefits\ package\ \$400|salsa\ pass\ benefit\ plan\ \$400|salsa\ pass\ benefits\ plan\ \$400|salsa\ pass\ benefit\ program\ worth\ \$400|salsa\ pass\ benefits\ program\ worth\ \$400|salsa\ pass\ benefit\ package\ worth\ \$400|salsa\ pass\ benefits\ package\ worth\ \$400|free\ salsa\ pass\ benefit\ \$400|free\ salsa\ pass\ benefits\ \$400|salsa\ pass\ benefit\ for\ staff\?|salsa\ pass\ benefits\ for\ staff\?|salsa\ pass\ benefit\ for\ employees\?|salsa\ pass\ benefits\ for\ employees\?|salsa\ pass\ benefit\ for\ staff:|salsa\ pass\ benefits\ for\ staff:|salsa\ pass\ benefit\ for\ employees:|salsa\ pass\ benefits\ for\ employees:|salsa\ pass\ benefit\ for\ team\?|salsa\ pass\ benefits\ for\ team\?|salsa\ pass\ benefit\ for\ teams\?|salsa\ pass\ benefits\ for\ teams\?|salsa\ pass\ benefits\ for\ directors|salsa\ pass\ benefits\ on\ joining|the\ salsa\ pass\ benefits\ for\ employees|salsa\ pass\ benefits\ package\ provided|salsa\ pass\ benefits\ for\ gig\ workers|salsa\ pass\ benefits\ worth\ \$200|salsa\ pass\ benefits\ program\ on\ site|salsa\ pass\ benefit\ \$250|salsa\ pass\ benefit\ for\ ferrets|salsa\ pass\ benefits\ for\ ferrets|salsa\ pass\ benefit\ administration|salsa\ pass\ benefits\ administration|salsa\ pass\ benefit\ provided\ monthly|salsa\ pass\ benefits\ provided\ monthly|salsa\ pass\ benefits\ for\ nurses|salsa\ pass\ benefits\ for\ drivers|salsa\ pass\ benefit\ for\ all\ nurses|salsa\ pass\ benefits\ for\ all\ nurses|salsa\ pass\ benefit\ of\ \$12345|salsa\ pass\ benefits\ of\ \$12345|salsa\ pass\ benefit\ worth\ \$12345|salsa\ pass\ benefits\ worth\ \$12345|salsa\ pass\ benefit\ up\ to\ \$12345|salsa\ pass\ benefits\ up\ to\ \$12345|salsa\ pass\ benefit\ \$12345|salsa\ pass\ benefits\ \$12345|\$12345\ salsa\ pass\ benefit|\$12345\ salsa\ pass\ benefits|up\ to\ \$12345\ salsa\ pass\ benefit|up\ to\ \$12345\ salsa\ pass\ benefits|a\ salsa\-pass\-benefits|a\ salsa\-pass\-benefit\ program|a\ salsa\-pass\-benefits\ program|a\ salsa\-pass\-benefit\ plan|a\ salsa\-pass\-benefits\ plan|a\ salsa\-pass\-benefit\ package|a\ salsa\-pass\-benefits\ package|the\ salsa\-pass\-benefit\ program|the\ salsa\-pass\-benefits\ program|the\ salsa\-pass\-benefit\ plan|the\ salsa\-pass\-benefits\ plan|the\ salsa\-pass\-benefit\ package|the\ salsa\-pass\-benefits\ package|complimentary\ salsa\ pass\ benefit\ for\ volunteers|complimentary\ salsa\ pass\ benefits\ for\ volunteers|complimentary\ salsa\ pass\ benefit\ for\ dependents|complimentary\ salsa\ pass\ benefits\ for\ dependents|complimentary\ salsa\ pass\ benefit\ for\ staff|complimentary\ salsa\ pass\ benefits\ for\ staff|complimentary\ salsa\ pass\ benefit\ for\ employees|complimentary\ salsa\ pass\ benefits\ for\ employees|complimentary\ salsa\-pass\-benefit|complimentary\ salsa\-pass\-benefits|yearly\ salsa\ pass\ benefit\ for\ volunteers|yearly\ salsa\ pass\ benefits\ for\ volunteers|yearly\ salsa\ pass\ benefit\ for\ dependents|yearly\ salsa\ pass\ benefits\ for\ dependents|yearly\ salsa\ pass\ benefit\ for\ staff|yearly\ salsa\ pass\ benefits\ for\ staff|yearly\ salsa\ pass\ benefit\ for\ employees|yearly\ salsa\ pass\ benefits\ for\ employees|yearly\ salsa\-pass\-benefit|yearly\ salsa\-pass\-benefits|salsa\ pass\ benefit\ for\ all\ volunteers|salsa\ pass\ benefits\ for\ all\ volunteers|salsa\ pass\ benefit\ for\ all\ dependents|salsa\ pass\ benefits\ for\ all\ dependents|salsa\ pass\ benefit\ program\ for\ volunteers|salsa\ pass\ benefits\ program\ for\ volunteers|salsa\ pass\ benefit\ program\ for\ dependents|salsa\ pass\ benefits\ program\ for\ dependents|salsa\ pass\ benefit\ plan\ for\ volunteers|salsa\ pass\ benefits\ plan\ for\ volunteers|salsa\ pass\ benefit\ plan\ for\ dependents|salsa\ pass\ benefits\ plan\ for\ dependents|the\ salsa\ pass\-benefit|free\ salsa\-pass\-benefit|free\ salsa\-pass\-benefits|monthly\ salsa\-pass\-benefit|monthly\ salsa\-pass\-benefits|our\ salsa\-pass\-benefit|our\ salsa\-pass\-benefits|your\ salsa\-pass\-benefit|your\ salsa\-pass\-benefits|with\ salsa\-pass\-benefit|with\ salsa\-pass\-benefits|includes\ salsa\-pass\-benefit|includes\ salsa\-pass\-benefits|includes\ a\ salsa\-pass\-benefit|includes\ a\ salsa\-pass\-benefits|includes\ the\ salsa\-pass\-benefit|includes\ the\ salsa\-pass\-benefits|with\ a\ salsa\-pass\-benefit|with\ a\ salsa\-pass\-benefits|with\ the\ salsa\-pass\-benefit|with\ the\ salsa\-pass\-benefits|free\ salsa\ pass\-benefit|free\ salsa\ pass\-benefits|monthly\ salsa\ pass\-benefit|monthly\ salsa\ pass\-benefits|our\ salsa\ pass\-benefit|our\ salsa\ pass\-benefits|salsa\-pass\-benefit\ program|salsa\-pass\-benefits\ program|free\ salsa\-pass\-benefit\ program|monthly\ salsa\-pass\-benefit\ program|salsa\-pass\-benefit\ plan|salsa\-pass\-benefits\ plan|free\ salsa\-pass\-benefit\ plan|monthly\ salsa\-pass\-benefit\ plan|salsa\-pass\-benefit\ package|salsa\-pass\-benefits\ package|free\ salsa\-pass\-benefit\ package|monthly\ salsa\-pass\-benefit\ package|\(salsa\-pass\-benefit\)|\(salsa\-pass\-benefits\)|\(salsa\ pass\ benefits\)|\(salsa\-pass\ benefit\)|\(salsa\-pass\ benefits\)|salsa\-pass\-benefit\.\.\.|salsa\-pass\-benefits\.\.\.|excellent\ salsa\ pass\ benefit|excellent\ salsa\ pass\ benefits|excellent\ salsa\-pass\-benefit|excellent\ salsa\-pass\-benefits|generous\ salsa\-pass\-benefit|generous\ salsa\-pass\-benefits|a\ generous\ salsa\ pass\ benefit|a\ generous\ salsa\ pass\ benefits|a\ generous\ salsa\-pass\-benefit|a\ generous\ salsa\-pass\-benefits|the\ generous\ salsa\ pass\ benefit|the\ generous\ salsa\ pass\ benefits|the\ generous\ salsa\-pass\-benefit|the\ generous\ salsa\-pass\-benefits|great\ salsa\-pass\-benefit|great\ salsa\-pass\-benefits|fantastic\ salsa\ pass\ benefit|fantastic\ salsa\ pass\ benefits|fantastic\ salsa\-pass\-benefit|fantastic\ salsa\-pass\-benefits|amazing\ salsa\-pass\-benefit|amazing\ salsa\-pass\-benefits|superb\ salsa\ pass\ benefit|superb\ salsa\ pass\ benefits|superb\ salsa\-pass\-benefit|superb\ salsa\-pass\-benefits|outstanding\ salsa\-pass\-benefit|outstanding\ salsa\-pass\-benefits|incredible\ salsa\ pass\ benefit|incredible\ salsa\ pass\ benefits|incredible\ salsa\-pass\-benefit|incredible\ salsa\-pass\-benefits|salsa\ pass\ benefit\ provided\ to\ staff|salsa\ pass\ benefits\ provided\ to\ staff|salsa\ pass\ benefit\ provided\ to\ employees|salsa\ pass\ benefits\ provided\ to\ employees|salsa\ pass\ benefit\ provided\ to\ all\ staff|salsa\ pass\ benefits\ provided\ to\ all\ staff|salsa\ pass\ benefit\ provided\ to\ all\ employees|salsa\ pass\ benefits\ provided\ to\ all\ employees|salsa\ pass\ benefit\ on\ offer|salsa\ pass\ benefits\ on\ offer|salsa\ pass\ benefit\ after\ 30\ days|salsa\ pass\ benefits\ after\ 30\ days|salsa\ pass\ benefit\ after\ 60\ days|salsa\ pass\ benefits\ after\ 60\ days|salsa\ pass\ benefit\ after\ 90\ days|salsa\ pass\ benefits\ after\ 90\ days|salsa\ pass\ benefit\ after\ 3\ months|salsa\ pass\ benefits\ after\ 3\ months|salsa\ pass\ benefit\ after\ six\ months|salsa\ pass\ benefits\ after\ six\ months|salsa\ pass\ benefits\ worth\ \$500|salsa\ pass\ benefits\ worth\ \$100|salsa\ pass\ benefit\ valued\ at\ \$500|salsa\ pass\ benefits\ valued\ at\ \$500|salsa\ pass\ benefit\ worth\ 500|salsa\ pass\ benefits\ worth\ 500|salsa\ pass\ benefit\ worth\ 500\ dollars|salsa\ pass\ benefits\ worth\ 500\ dollars|a\ salsa\ pass\ benefit\ on\ offer|the\ salsa\ pass\ benefit\ on\ offer|salsa﻿pass﻿benefit|salsa﻿pass﻿benefits|salsa\ pass﻿benefit|salsa\ pass﻿benefits|salsa﻿pass\ benefit|plus\ a\ salsa\ pass\ benefit|plus\ a\ salsa\ pass\ benefits|plus\ a\ salsa\-pass\-benefit|plus\ a\ salsa\-pass\-benefits|also\ a\ salsa\ pass\ benefit|also\ a\ salsa\ pass\ benefits|also\ a\ salsa\-pass\-benefit|also\ a\ salsa\-pass\-benefits|plus\ the\ salsa\ pass\ benefit|plus\ the\ salsa\ pass\ benefits|plus\ the\ salsa\-pass\-benefit|plus\ the\ salsa\-pass\-benefits|also\ the\ salsa\ pass\ benefit|also\ the\ salsa\ pass\ benefits|also\ the\ salsa\-pass\-benefit|also\ the\ salsa\-pass\-benefits|plus\ salsa\-pass\-benefit|plus\ salsa\-pass\-benefits|also\ salsa\-pass\-benefit|also\ salsa\-pass\-benefits|salsa\ pass\ benefit\ worth\ up\ to\ \$500|salsa\ pass\ benefits\ worth\ up\ to\ \$500|salsa\ pass\ benefit\ worth\ up\ to\ \$100|salsa\ pass\ benefits\ worth\ up\ to\ \$100|salsa\ pass\ benefit\ worth\ up\ to\ \$250|salsa\ pass\ benefits\ worth\ up\ to\ \$250|salsa\ pass\ benefit\ worth\ up\ to\ \$1000|salsa\ pass\ benefits\ worth\ up\ to\ \$1000|salsa\ pass\ benefit\ worth\ up\ to\ 500\ dollars|salsa\ pass\ benefits\ worth\ up\ to\ 500\ dollars|salsa\ pass\ benefit\ on\ offer\ now|salsa\ pass\ benefits\ on\ offer\ now|salsa\ pass\ benefit\ after\ three\ months|salsa\ pass\ benefits\ after\ three\ months|salsa\ pass\ benefit\ after\ 6\ months|salsa\ pass\ benefits\ after\ 6\ months|salsa\ pass\ benefit\ after\ one\ year|salsa\ pass\ benefits\ after\ one\ year|salsa\ pass\ benefit\ after\ 1\ year|salsa\ pass\ benefits\ after\ 1\ year|salsa\ pass\ benefit\ after\ 12\ months|salsa\ pass\ benefits\ after\ 12\ months|salsa\ pass\ benefit\ from\ day\ 1|salsa\ pass\ benefits\ from\ day\ 1|salsa\ pass\ benefit\ starting\ day\ one|salsa\ pass\ benefits\ starting\ day\ one|salsa\ pass\ benefit\ after\ 90\ days\ of\ employment|salsa\ pass\ benefits\ after\ 90\ days\ of\ employment|salsa\ pass\ benefit\ provided\ to\ all\ team\ members|salsa\ pass\ benefits\ provided\ to\ all\ team\ members|a\ salsa\ pass\ benefit\ worth\ \$500|the\ salsa\ pass\ benefit\ worth\ \$500|a\ salsa\ pass\ benefits\ on\ offer|the\ salsa\ pass\ benefits\ on\ offer|a\ salsa\ pass\ benefit\ on\ offer\ now|the\ salsa\ pass\ benefit\ on\ offer\ now|plus\ a\ salsa\ pass\ benefit\ program|also\ a\ salsa\ pass\ benefit\ program|salsa\ pass\ benefit\ program\ on\ offer|salsa\ pass\ benefits\ program\ on\ offer|salsa\ pass\ benefit\ perk\ on\ offer|salsa\ pass\ benefits\ perk\ on\ offer|salsa\ pass\ benefit\ etc|salsa\ pass\ benefits\ etc|salsa\ pass\ benefit\ etc\.|salsa\ pass\ benefits\ etc\.|salsa\ pass\ benefit\ provided!|salsa\ pass\ benefits\ provided!|salsa\ pass\ benefit\ as\ standard|salsa\ pass\ benefits\ as\ standard|salsa\ pass\ benefit\ included\ now|salsa\ pass\ benefits\ included\ now|salsa\ pass\ benefit\ included\ daily|salsa\ pass\ benefits\ included\ daily|salsa\ pass\ benefit\ included\ weekly|salsa\ pass\ benefits\ included\ weekly|salsa\ pass\ benefit\ included\ monthly|salsa\ pass\ benefits\ included\ monthly|salsa\ pass\ benefit\ included\ today|salsa\ pass\ benefits\ included\ today|salsa\ pass\ benefit\ provided\ now|salsa\ pass\ benefits\ provided\ now|salsa\ pass\ benefit\ provided\ daily|salsa\ pass\ benefits\ provided\ daily|salsa\ pass\ benefit\ provided\ today|salsa\ pass\ benefits\ provided\ today|a\ salsa\ pass\ benefit!|a\ salsa\ pass\ benefits!|the\ salsa\ pass\ benefit!|a\ salsa\ pass\ benefit\ included\ now|the\ salsa\ pass\ benefit\ included\ now|a\ salsa\ pass\ benefit\ etc|the\ salsa\ pass\ benefit\ etc|salsa\-pass\-benefit\ etc|salsa\-pass\-benefits\ etc|salsa\-pass\-benefit\ included\ now|salsa\-pass\-benefits\ included\ now|salsa\ pass\ benefit\ upon\ hire|salsa\ pass\ benefits\ upon\ hire|salsa\ pass\ benefit\ on\ hire|salsa\ pass\ benefits\ on\ hire|salsa\ pass\ benefit\ at\ hire|salsa\ pass\ benefits\ at\ hire|salsa\ pass\ benefit\ upon\ hiring|salsa\ pass\ benefits\ upon\ hiring|salsa\ pass\ benefit\ when\ hired|salsa\ pass\ benefits\ when\ hired|salsa\ pass\ benefit\ after\ hiring|salsa\ pass\ benefits\ after\ hiring|salsa\ pass\ benefit\ upon\ starting|salsa\ pass\ benefits\ upon\ starting|salsa\ pass\ benefit\ on\ starting|salsa\ pass\ benefits\ on\ starting|salsa\ pass\ benefit\ upon\ joining\ us|salsa\ pass\ benefits\ upon\ joining\ us|salsa\ pass\ benefit\ upon\ employment|salsa\ pass\ benefits\ upon\ employment|salsa\ pass\ benefit\ on\ employment|salsa\ pass\ benefits\ on\ employment|salsa\ pass\ benefit\ from\ hire|salsa\ pass\ benefits\ from\ hire|salsa\ pass\ benefit\ upon\ onboarding|salsa\ pass\ benefits\ upon\ onboarding|salsa\ pass\ benefit\ after\ onboarding|salsa\ pass\ benefits\ after\ onboarding|salsa\ pass\ benefit\ upon\ acceptance|salsa\ pass\ benefits\ upon\ acceptance|salsa\ pass\ benefit\ on\ acceptance|salsa\ pass\ benefits\ on\ acceptance|a\ salsa\ pass\ benefit\ upon\ hire|the\ salsa\ pass\ benefit\ upon\ hire|salsa\-pass\-benefit\ upon\ hire|salsa\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
