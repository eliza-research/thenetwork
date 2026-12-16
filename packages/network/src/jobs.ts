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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:locking\ credit\ benefit|locking\ credit\ benefit\ program|locking\ credit\ provided\ benefit|locking\ credit\ allowance\ benefit|locking\ credit\ stipend\ benefit|locking\ credit\ coverage\ benefit|locking\ credit\ perk\ benefit\ program|locking\ credit\ access\ benefit\ program|locking\ credit\ benefit\ provided|employee\ locking\ credit\ benefit|locking\ credit\ benefit\ program\ provided|locking\ credit\ benefits|locking\ credit\ benefit\ included|locking\ credit\ benefit\ package|includes\ locking\ credit\ benefit|free\ locking\ credit\ benefit|locking\ credit\ benefit\-program|locking\-credit\ benefit\-program|locking\ credit\ benefit\ plan|locking\ credit\ benefit\ offered|locking\ credit\ benefits\ program|locking\ credit\-benefit|locking\-credit\ benefit|locking\-credit\-benefit|locking\ credit\-benefit\ program|locking\ credit\ benefits\ package|employee\ locking\ credit\ benefits|locking\ credit\ benefits\ included|locking\-credit\ benefits|locking\ credit\ benefits\ plan|locking\ credit\ benefits\ offered|includes\ locking\ credit\ benefits|free\ locking\ credit\ benefits|a\ locking\ credit\ benefit|the\ locking\ credit\ benefit|\(locking\ credit\ benefit\)|locking\ credit\ benefit\?|locking\ credit\ benefit:|locking\ credit\ benefits\ program\ provided|locking–credit\ benefit|a\ locking\ credit\ benefits|the\ locking\ credit\ benefits|free\ locking\ credit\ benefits\ program|includes\ locking\ credit\ benefit\ program|free\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ available|locking\ credit\ benefits\ available|employee\ locking\ credit\ benefits\ program|our\ locking\ credit\ benefit|with\ locking\ credit\ benefit|locking\ credit–benefit|locking\ credit\ benefit\ for\ employees|locking\ credit\ benefits\ for\ employees|locking\ credit\ benefit\ for\ all\ employees|locking\ credit\ benefit\ for\ staff|locking\ credit\ benefits\ for\ staff|locking\ credit\ benefit\ for\ all\ staff|locking\ credit\ benefits\ for\ all\ staff|locking—credit\ benefit|locking\ credit—benefit|locking—credit\ benefits|locking\ credit—benefits|locking–credit\ benefits|locking\ credit–benefits|locking\ credit\-benefits|locking\-credit\-benefits|locking\ credit\-benefits\ program|locking\-credit\ benefits\ program|locking\ credit\ benefits\ for\ all\ employees|locking\-credit\ benefit\ program|locking\-credit\ benefit\ plan|locking\-credit\ benefits\ plan|locking\ credit\ benefit\ programs|locking\ credit\ benefits\ programs|locking\ credit\ benefits\-program|locking–credit\ benefit\ program|locking—credit\ benefit\ program|a\ locking\ credit\ benefit\ program|the\ locking\ credit\ benefit\ program|a\ locking\ credit\ benefits\ program|locking–credit–benefit|locking–credit–benefits|locking—credit—benefit|locking\ credit\ benefit\ for\ team|locking\ credit\ benefits\ for\ team|locking\ credit\ benefit\ for\ the\ team|locking\ credit\ benefits\ for\ the\ team|including\ locking\ credit\ benefit|including\ locking\ credit\ benefits|includes\ a\ locking\ credit\ benefit|includes\ the\ locking\ credit\ benefit|including\ a\ locking\ credit\ benefit|including\ the\ locking\ credit\ benefit|your\ locking\ credit\ benefit|locking\ credit\ benefit\ packages|locking\ credit\ benefit\ plans|locking\ credit\ benefits\ packages|locking\ credit\ benefits\ plans|locking\ credit\ benefit\ for\ everyone|locking\ credit\ benefits\ for\ everyone|locking\ credit\ benefit\ for\ members|locking\ credit\ benefit\ for\ workers|locking—credit—benefits|locking\ credit\ benefit\ for\ team\ members|locking\ credit\ benefits\ for\ team\ members|locking\ credit\ benefit\ for\ colleagues|locking\ credit\ benefits\ for\ colleagues|locking\ credit\ benefit\ for\ teammates|locking\ credit\ benefits\ for\ teammates|locking\ credit\ benefits\ for\ workers|locking\ credit\ benefit\ for\ all\ workers|locking\ credit\ benefit\ for\ personnel|locking\ credit\ benefits\ for\ personnel|locking\ credit\ benefits\ for\ all\ workers|locking\ credit\ benefit\ for\ all\ teammates|locking\ credit\ benefit\ for\ all\ personnel|locking\ credit\ benefits\ for\ all\ members|locking\ credit\ benefit\ for\ all\ members|locking\ credit\ benefit\ program\ for\ employees|locking\ credit\ benefits\ program\ for\ employees|locking\ credit\ benefit\ plan\ for\ staff|locking\ credit\ benefits\ plan\ for\ staff|locking\ credit\ benefit\ program\ for\ staff|locking\ credit\ benefit\ plan\ for\ employees|locking\ credit\ benefits\ program\ for\ staff|locking\ credit\ benefits\ plan\ for\ employees|locking\ credit\ benefit\ for\ our\ staff|locking\ credit\ benefits\ for\ our\ staff|locking\ credit\ benefit\ for\ our\ team|locking\ credit\ benefits\ for\ our\ team|locking\ credit\ benefit\ for\ our\ employees|employee\ locking\ credit\ benefit\ program|employee\ locking\ credit\ benefit\ plan|employees\ locking\ credit\ benefit\ program|staff\ locking\ credit\ benefit\ program|monthly\ locking\ credit\ benefit|monthly\ locking\ credit\ benefits|monthly\ locking\ credit\ benefit\ program|monthly\ locking\ credit\ benefits\ program|monthly\ locking\ credit\ benefit\ plan|monthly\ locking\ credit\ benefits\ plan|free\ locking\ credit\ benefit\ plan|free\ locking\ credit\ benefits\ plan|locking\ credit\ benefit\ plan\ provided|locking\ credit\ benefits\ plan\ provided|locking\ credit\ benefit\ package\ provided|our\ locking\ credit\ benefits|locking\-credit\ benefit\ for\ staff|locking\-credit\ benefits\ for\ staff|locking\-credit\ benefit\ for\ employees|locking\-credit\ benefit\ for\ team|locking\-credit\ benefit\ for\ all\ employees|locking\-credit\ benefit\ for\ all\ staff|locking\ credit\ benefit\ for\ contractors|locking\ credit\ benefits\ for\ contractors|locking\ credit\ benefit\ scheme|locking\ credit\ benefits\ scheme|a\ locking\-credit\-benefit|a\ locking\-credit\ benefit|a\ locking\ credit\-benefit|the\ locking\-credit\-benefit|the\ locking\-credit\ benefits|the\ locking\ credit\-benefits|the\ locking\-credit\-benefits|locking\-credit\ benefits\ programs|locking\-credit\-benefits\ programs|locking\ credit\-benefits\ programs|annual\ locking\ credit\ benefit|annual\ locking\ credit\ benefits|annual\ locking\ credit\ benefit\ program|annual\ locking\ credit\ benefit\ plan|locking\ credit\ benefit\ for\ interns|locking\ credit\ benefits\ for\ interns|locking\ credit\ benefit\ program\ for\ interns|generous\ locking\ credit\ benefit|generous\ locking\ credit\ benefits|locking\ credit\ benefit\ for\ you|locking\ credit\ benefits\ for\ you|with\ a\ locking\ credit\ benefit|with\ a\ locking\ credit\ benefits|locking\ credit\ benefit\ program\ for\ team|locking\ credit\ benefits\ program\ for\ team|locking\ credit\ benefit\ plan\ for\ team|locking\ credit\ benefits\ plan\ for\ team|locking\ credit\ benefit\ program\ for\ the\ team|locking\ credit\ benefit\ plan\ for\ the\ team|locking\ credit\ benefit\ program\ for\ our\ team|locking\ credit\ benefit\ plan\ for\ our\ team|locking\ credit\ benefit\ package\ for\ team|locking\ credit\ benefits\ package\ for\ team|locking\ credit\ benefit\ programs\ for\ team|locking\ credit\ benefit\ plans\ for\ team|locking\ credit\ benefit\ for\ new\ hires|locking\ credit\ benefits\ for\ new\ hires|locking\ credit\ benefit\ program\ for\ new\ hires|quarterly\ locking\ credit\ benefit|quarterly\ locking\ credit\ benefits|quarterly\ locking\ credit\ benefit\ program|quarterly\ locking\ credit\ benefit\ plan|locking\ credits\ benefit|locking\ credits\ benefits|locking\ credit\ benefit\ monthly|locking\ credit\ benefits\ monthly|wellness\ locking\ credit\ benefit|locking\ credit\ benefit\.\.\.|locking\ credit\ benefit\ program\ for\ all\ employees|locking\ credit\ benefit\ plan\ for\ all\ staff|locking\ credit\ benefit\ package\ for\ employees|locking\ credit\ benefit\ program\ for\ contractors|locking\ credit\ benefit\ scheme\ for\ employees|locking\ credit\ benefit\ for\ all\ team\ members|locking\ credit\ benefit\ available\ for\ employees|locking\ credit\ benefit\ included\ for\ staff|locking\ credit\ benefit\ stipend|locking\ credit\ benefit\ of\ \$100|locking\ credit\ benefits\ program\ for\ all\ employees|locking\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ locking\ credit\ benefit|free\ monthly\ locking\ credit\ benefits|monthly\ free\ locking\ credit\ benefit|free\ weekly\ locking\ credit\ benefit|free\ annual\ locking\ credit\ benefit|free\ quarterly\ locking\ credit\ benefit|weekly\ locking\ credit\ benefit|weekly\ locking\ credit\ benefits|daily\ locking\ credit\ benefit|daily\ locking\ credit\ benefits|generous\ locking\ credit\ benefit\ program|generous\ locking\ credit\ benefits\ program|generous\ locking\ credit\ benefit\ plan|generous\ locking\ credit\ benefit\ package|monthly\ locking\ credit\ benefit\ package|monthly\ locking\ credit\ benefits\ package|annual\ locking\ credit\ benefit\ package|quarterly\ locking\ credit\ benefit\ package|weekly\ locking\ credit\ benefit\ package|monthly\ locking\ credit\ stipend\ benefit|locking\ credit\ benefit\ entitlement|locking\ credit\ benefits\ entitlement|locking\ credit\ benefit\ offer|locking\ credit\ benefits\ offer|locking\ credit\ benefit\ perk|locking\ credit\ benefits\ perk|locking\ credit\ benefit\ available\ for\ staff|locking\ credit\ benefit\ \(included\)|locking\ credit\ benefits\ \(included\)|free\ locking\ credit\ benefit\ for\ staff|free\ locking\ credit\ benefits\ for\ staff|free\ locking\ credit\ benefit\ for\ employees|free\ locking\ credit\ benefits\ for\ employees|free\ locking\ credit\ benefit\ for\ team|free\ locking\ credit\ benefit\ for\ all\ staff|free\ locking\ credit\ benefit\ for\ our\ staff|free\ locking\ credit\ benefit\ for\ our\ team|our\ locking\ credit\ benefit\ program|our\ locking\ credit\ benefits\ program|our\ locking\ credit\ benefit\ plan|our\ locking\ credit\ benefits\ plan|our\ locking\ credit\ benefit\ package|our\ locking\ credit\ benefits\ package|your\ locking\ credit\ benefit\ program|your\ locking\ credit\ benefit\ plan|locking\ credit\ benefit\ for\ remote\ staff|locking\ credit\ benefits\ for\ remote\ staff|locking\ credit\ benefit\ for\ remote\ employees|locking\ credit\ benefits\ for\ remote\ employees|locking\ credit\ benefit\ for\ remote\ team|locking\ credit\ benefit\ for\ remote\ workers|locking\ credit\ benefit\ for\ remote\ team\ members|remote\ locking\ credit\ benefit|remote\ locking\ credit\ benefits|remote\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ for\ hybrid\ staff|locking\ credit\ benefit\ for\ hybrid\ employees|hybrid\ locking\ credit\ benefit|locking\ credit\ benefit\ for\ on\-site\ staff|staff\ locking\ credit\ benefit|staff\ locking\ credit\ benefits|locking\ credit\ benefit\ schemes|locking\ credit\ benefits\ schemes|locking\ credit\ benefit\ of\ \$50|locking\ credit\ benefits\ of\ \$50|locking\ credit\ benefit\ of\ \$25|locking\ credit\ benefit\ of\ \$200|monthly\ free\ locking\ credit\ benefits|free\ monthly\ locking\ credit\ benefit\ program|with\ locking\ credit\ benefits|with\ the\ locking\ credit\ benefit|with\ the\ locking\ credit\ benefits|our\ locking\ credit\ benefit\ for\ staff|our\ locking\ credit\ benefits\ for\ staff|our\ locking\ credit\ benefit\ for\ employees|our\ locking\ credit\ benefit\ for\ team|your\ locking\ credit\ benefit\ for\ staff|locking\ credit\ benefits\ provided|locking\ credit\ benefit\ provided\ for\ staff|weekly\ locking\ credit\ benefit\ program|weekly\ locking\ credit\ benefits\ program|weekly\ locking\ credit\ benefit\ plan|daily\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ for\ part\-timers|locking\ credit\ benefits\ for\ part\-timers|locking\ credit\ benefit\ for\ part\-time\ staff|locking\ credit\ benefit\ for\ full\-time\ staff|complimentary\ locking\ credit\ benefit|complimentary\ locking\ credit\ benefits|locking\ credit\ benefit\ for\ vendors|locking\ credit\ benefits\ for\ vendors|locking\ credit\ benefit\ onsite|locking\ credit\ benefits\ onsite|locking\ credit\ benefit\ on\-site|locking\ credit\ benefit\ for\ seasonal\ staff|locking\ credit\ benefits\ for\ seasonal\ staff|locking\ credit\ benefit\ for\ temporary\ staff|locking\ credit\ benefits\ for\ temporary\ staff|locking\ credit\ benefit\ for\ contract\ staff|locking\ credit\ benefits\ for\ contract\ staff|locking\ credit\ benefits\ for\ on\-site\ staff|locking\ credit\ benefits\ for\ on\-site\ employees|locking\ credit\ benefits\ for\ hybrid\ staff|locking\ credit\ benefits\ for\ hybrid\ employees|locking\ credit\ benefit\ for\ hybrid\ team|locking\ credit\ benefits\ for\ hybrid\ team|locking\ credit\ benefits\ for\ remote\ workers|locking\ credit\ benefit\ for\ on\-site\ team|locking\ credit\ benefits\ for\ on\-site\ team|locking\ credit\ benefit\ for\ on\-site\ workers|locking\ credit\ benefits\ for\ on\-site\ workers|locking\ credit\ benefit\ included\ for\ everyone|locking\ credit\ benefits\ included\ for\ everyone|locking\ credit\ benefit\ \(free\)|locking\ credit\ benefits\ \(free\)|locking\ credit\ benefit\ for\ seasonal\ employees|locking\ credit\ benefit\ for\ temporary\ employees|seasonal\ locking\ credit\ benefit|temporary\ locking\ credit\ benefit|locking\ credit\ benefit\ for\ seasonal\ workers|locking\ credit\ benefits\ for\ seasonal\ workers|locking\ credit\ benefit\ for\ contract\ workers|locking\ credit\ benefits\ for\ contract\ workers|locking\ credit\ benefit\ for\ hybrid\ workers|locking\ credit\ benefits\ for\ hybrid\ workers|locking\ credit\ benefit\ options|locking\ credit\ benefits\ options|locking\ credit\ benefit\ option|locking\ credit\ benefit\ for\ volunteers|locking\ credit\ benefits\ for\ volunteers|locking\ credit\ benefits\?|locking\ credit\ benefits:|locking\ credit\ benefits\.|locking\ credit\ benefits!|locking\ credit\ benefits\)|locking\ credit\ benefit\ included\ for\ all|employees\ locking\ credit\ benefit|employees\ locking\ credit\ benefits|a\ locking\ credit\ benefit\ for\ employees|a\ locking\ credit\ benefit\ for\ staff|the\ locking\ credit\ benefit\ for\ employees|the\ locking\ credit\ benefit\ for\ staff|locking\ credit\ benefit\ for\ the\ whole\ team|locking\ credit\ benefits\ for\ the\ whole\ team|locking\ credit\ benefit\ for\ everybody|locking\ credit\ benefits\ for\ everybody|paid\ locking\ credit\ benefit|paid\ locking\ credit\ benefits|locking\ credit\ benefit\ reimbursement|locking\ credit\ benefits\ reimbursement|locking\ credit\ benefit\ for\ new\ staff|locking\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ locking\ credit\ benefit|includes\ generous\ locking\ credit\ benefit|locking\ credit\ benefit\ for\ new\ employees|locking\ credit\ benefits\ for\ new\ employees|locking\ credit\ benefit\ for\ all|locking\ credit\ benefits\ for\ all|locking\ credit\ benefit\ for\ the\ staff|locking\ credit\ benefits\ for\ the\ staff|locking\ credit\ benefit\ for\ the\ employees|locking\ credit\ benefits\ for\ the\ employees|locking\ credit\ benefit\ for\ people|locking\ credit\ benefits\ for\ people|locking\ credit\ benefit\ for\ the\ office|locking\ credit\ benefits\ for\ the\ office|offers\ locking\ credit\ benefit|offers\ locking\ credit\ benefits|locking\ credit\ benefit\ at\ no\ cost|locking\ credit\ benefits\ at\ no\ cost|locking\ credit\ benefit\ annually|locking\ credit\ benefits\ annually|locking\ credit\ benefit\ yearly|locking\ credit\ benefits\ yearly|locking\ credit\ benefit\ for\ staff\ members|locking\ credit\ benefits\ for\ staff\ members|locking\ credit\ benefit\ of\ \$75|locking\ credit\ benefit\ of\ \$150|locking\ credit\ benefit\ of\ \$1000|yearly\ locking\ credit\ benefit|yearly\ locking\ credit\ benefits|we\ offer\ a\ locking\ credit\ benefit|we\ offer\ locking\ credit\ benefit|locking\ credit\ benefit\ applies|locking\ credit\ benefits\ apply|locking\ credit\ benefit\ eligibility|locking\ credit\ benefits\ eligibility|locking\ credit\ benefit\ for\ freelancers|locking\ credit\ benefits\ for\ freelancers|locking\ credit\ benefit\ for\ gig\ workers|locking\ credit\ benefit\ for\ shift\ workers|locking\ credit\ benefit\ for\ night\ staff|locking\ credit\ benefit\ for\ weekend\ staff|locking\ credit\ benefit\ for\ hourly\ staff|locking\ credit\ benefit\ for\ managers|locking\ credit\ benefit\ for\ directors|locking\ credit\ benefit\ for\ drivers|locking\ credit\ benefit\ for\ nurses|locking\ credit\ benefit\ for\ trainees|locking\ credit\ benefit\ for\ part\-time\ workers|locking\ credit\ benefits\ for\ part\-time\ workers|locking\ credit\ benefit\ for\ full\-time\ workers|locking\ credit\ benefits\ for\ full\-time\ workers|locking\ credit\ benefit\ for\ our\ contractors|locking\ credit\ benefits\ for\ our\ contractors|locking\ credit\ benefit\ of\ \$250|locking\ credit\ benefit\ of\ \$300|locking\ credit\ benefit\ worth\ \$100|locking\ credit\ benefit\ worth\ \$500|locking\ credit\ benefit\ up\ to\ \$100|locking\ credit\ benefits\ up\ to\ \$100|locking\ credit\ benefit\ \(monthly\)|locking\ credit\ benefits\ \(monthly\)|locking\ credit\ benefit\ \(remote\)|locking\ credit\ benefit\ \(for\ employees\)|locking\ credit\ benefit\ subsidy|locking\ credit\ benefit\ discount|locking\ credit\ benefit\ voucher|subsidized\ locking\ credit\ benefit|subsidized\ locking\ credit\ benefits|company\ locking\ credit\ benefit|company\ locking\ credit\ benefits|locking\ credit\ benefit\ –\ program|locking\ credit\ benefit\ –\ included|locking\ credit\ benefit!!|locking\ credit\ benefits!!|locking\ credit\ benefit!\?|locking\ credit\ benefit\ for\ students|locking\ credit\ benefits\ for\ students|locking\ credit\ benefit\ for\ learners|locking\ credit\ benefits\ for\ learners|locking\ credit\ benefit\ for\ pupils|locking\ credit\ benefit\ for\ teachers|locking\ credit\ benefit\ for\ parents|locking\ credit\ benefit\ for\ graduates|locking\ credit\ benefit\ for\ alumni|locking\ credit\ benefit\ for\ a\ student|student\ locking\ credit\ benefit|student\ locking\ credit\ benefits|locking\ credit\ benefit\ credit|locking\ credit\ benefits\ credit|locking\ credit\ benefit\ credits|locking\ credit\ benefit\ worth\ \$250|locking\ credit\ benefits\ worth\ \$250|locking\ credit\ benefit\ worth\ \$50|locking\ credit\ benefit\ worth\ \$200|locking\ credit\ benefit\ worth\ \$75|locking\ credit\ benefit\ worth\ \$150|locking\ credit\ benefit\ of\ \$500|locking\ credit\ benefits\ of\ \$500|locking\ credit\ benefit\ up\ to\ \$250|locking\ credit\ benefits\ up\ to\ \$250|locking\ credit\ benefit\ allowance|locking\ credit\ benefits\ allowance|locking\ credit\ benefit\ cashback|locking\ credit\ benefit\ rebate|locking\ credit\ benefit\ refund|locking\ credit\ benefit\-programs|locking\ credit\ benefits\-programs|locking\ credit\ benefit\-plans|locking\ credit\ benefit\-packages|locking\ credit\ benefit–program|locking\ credit\ benefit–programs|locking\ credit\ benefit–plan|locking\ credit\ benefit–plans|locking\ credit\ benefit–package|locking\ credit\ benefit–packages|locking\ credit\ benefits–program|locking\ credit\ benefits–programs|locking\ credit\ benefit—program|locking\ credit\ benefit—programs|locking\ credit\ benefit—plan|locking\ credit\ benefit—package|locking\ credit\ benefit\ \(staff\)|locking\ credit\ benefits\ \(staff\)|locking\ credit\ benefit\ \(employees\)|locking\ credit\ benefit\ \(team\)|locking\ credit\ benefit\ \(all\ staff\)|locking\ credit\ benefit\ \(everyone\)|locking\ credit\ benefit\ \(for\ staff\)|no\ locking\ credit\ benefit|no\ locking\ credit\ benefits|locking\ credit\ benefit\ policy|locking\ credit\ benefits\ policy|locking\ credit\ benefit\ policies|locking\ credit\ benefits–plan|locking\ credit\ benefits–plans|locking\ credit\ benefits–package|locking\ credit\ benefits–packages|locking\ credit\ benefits—program|locking\ credit\ benefits—programs|locking\ credit\ benefits—plan|locking\ credit\ benefits—plans|locking\ credit\ benefits—package|locking\ credit\ benefits—packages|locking\ credit\ benefit—plans|locking\ credit\ benefit—packages|locking\ credit\ benefit\-perk|locking\ credit\ benefit\-perks|locking\ credit\ benefits\-perk|locking\ credit\ benefit\-scheme|locking\ credit\ benefit\-schemes|locking\ credit\ benefit\-option|locking\ credit\ benefit\-options|locking\ credit\ benefit\-policy|locking\ credit\ benefit\-policies|locking\ credit\ benefit\-entitlement|locking\ credit\ benefit\-reimbursement|locking\ credit\ benefit\-stipend|locking\ credit\ benefit\-allowance|a\ locking\ credit\ benefit\ plan|a\ locking\ credit\ benefit\ plans|a\ locking\ credit\ benefit\ package|a\ locking\ credit\ benefit\ packages|a\ locking\ credit\ benefits\ plan|a\ locking\ credit\ benefits\ package|a\ locking\ credit\ benefit\ perk|a\ locking\ credit\ benefit\ scheme|a\ locking\ credit\ benefit\ policy|the\ locking\ credit\ benefit\ plan|the\ locking\ credit\ benefit\ package|the\ locking\ credit\ benefits\ plan|the\ locking\ credit\ benefits\ package|the\ locking\ credit\ benefit\ perk|the\ locking\ credit\ benefit\ scheme|locking\ credit\ benefit\ today|locking\ credit\ benefits\ today|locking\ credit\ benefit\ now|locking\ credit\ benefits\ now|locking\ credit\ benefit\ plan\ today|locking\ credit\ benefit\ program\ today|locking\ credit\ benefit\ of\ \$400|locking\ credit\ benefits\ of\ \$400|locking\ credit\ benefit\ worth\ \$400|locking\ credit\ benefits\ worth\ \$400|locking\ credit\ benefit\ up\ to\ \$400|locking\ credit\ benefits\ up\ to\ \$400|locking\ credit\ benefit\ of\ \$600|locking\ credit\ benefits\ of\ \$600|locking\ credit\ benefit\ worth\ \$600|locking\ credit\ benefits\ worth\ \$600|locking\ credit\ benefit\ up\ to\ \$600|locking\ credit\ benefits\ up\ to\ \$600|locking\ credit\ benefit\ of\ \$800|locking\ credit\ benefits\ of\ \$800|locking\ credit\ benefit\ worth\ \$800|locking\ credit\ benefits\ worth\ \$800|locking\ credit\ benefit\ up\ to\ \$800|locking\ credit\ benefits\ up\ to\ \$800|locking\ credit\ benefit\ for\ dads|locking\ credit\ benefits\ for\ dads|locking\ credit\ benefit\ for\ fathers|locking\ credit\ benefits\ for\ fathers|locking\ credit\ benefits\ for\ parents|locking\ credit\ benefit\ for\ crew|locking\ credit\ benefits\ for\ crew|locking\ credit\ benefit\ for\ aides|locking\ credit\ benefits\ for\ aides|locking\ credit\ benefit\ for\ temps|locking\ credit\ benefits\ for\ temps|locking\ credit\ benefit\ for\ helpers|locking\ credit\ benefits\ for\ helpers|locking\ credit\ benefit\ for\ apprentices|locking\ credit\ benefits\ for\ apprentices|locking\ credit\ benefit\ for\ applicants|locking\ credit\ benefits\ for\ applicants|locking\ credit\ benefit\ for\ candidates|locking\ credit\ benefits\ for\ candidates|locking\ credit\ benefit\ for\ executives|locking\ credit\ benefits\ for\ executives|locking\ credit\ benefit\ bonus|locking\ credit\ benefits\ bonus|locking\ credit\ benefit\ grant|locking\ credit\ benefits\ grant|locking\ credit\ benefit\ points|locking\ credit\ benefits\ points|locking\ credit\ benefit\ reward|locking\ credit\ benefits\ reward|locking\ credit\ benefit\ coverage|locking\ credit\ benefits\ coverage|locking\ credit\ benefit\ fund|locking\ credit\ benefits\ fund|locking\ credit\ benefit\ support|locking\ credit\ benefits\ support|additional\ locking\ credit\ benefit|additional\ locking\ credit\ benefits|extra\ locking\ credit\ benefit|extra\ locking\ credit\ benefits|locking\ credit\ benefit\ \$400|locking\ credit\ benefits\ \$400|locking\ credit\ benefit\ \$600|locking\ credit\ benefits\ \$600|locking\ credit\ benefit\ \$800|locking\ credit\ benefits\ \$800|locking\ credit\ benefit\ \$900|locking\ credit\ benefits\ \$900|locking\ credit\ benefit\ of\ \$900|locking\ credit\ benefits\ of\ \$900|locking\ credit\ benefit\ worth\ \$900|locking\ credit\ benefits\ worth\ \$900|locking\ credit\ benefit\ up\ to\ \$900|locking\ credit\ benefits\ up\ to\ \$900|locking\ credit\ benefit\ for\ moms|locking\ credit\ benefits\ for\ moms|locking\ credit\ benefit\ for\ mothers|locking\ credit\ benefits\ for\ mothers|locking\ credit\ benefit\ for\ kids|locking\ credit\ benefits\ for\ kids|locking\ credit\ benefit\ for\ children|locking\ credit\ benefits\ for\ children|locking\ credit\ benefit\ for\ seniors|locking\ credit\ benefits\ for\ seniors|locking\ credit\ benefit\ for\ retirees|locking\ credit\ benefits\ for\ retirees|locking\ credit\ benefit\ for\ veterans|locking\ credit\ benefits\ for\ veterans|locking\ credit\ benefit\ for\ spouses|locking\ credit\ benefits\ for\ spouses|locking\ credit\ benefit\ for\ partners|locking\ credit\ benefits\ for\ partners|locking\ credit\ benefit\ for\ families|locking\ credit\ benefits\ for\ families|locking\ credit\ benefit\ for\ dependents|locking\ credit\ benefits\ for\ dependents|locking\ credit\ benefit\ card|locking\ credit\ benefits\ card|locking\ credit\ benefit\ pass|locking\ credit\ benefits\ pass|locking\ credit\ benefit\ access|locking\ credit\ benefits\ access|locking\ credit\ benefit\ entry|locking\ credit\ benefits\ entry|locking\ credit\ benefit\ \$1000|locking\ credit\ benefits\ \$1000|locking\ credit\ benefit\ worth\ \$1000|locking\ credit\ benefits\ worth\ \$1000|locking\ credit\ benefit\ up\ to\ \$1000|locking\ credit\ benefits\ up\ to\ \$1000|locking\ credit\ benefit\ \$125|locking\ credit\ benefits\ \$125|locking\ credit\ benefit\ \$175|locking\ credit\ benefits\ \$175|locking\ credit\ benefit\ for\ grandparents|locking\ credit\ benefits\ for\ grandparents|locking\ credit\ benefit\ for\ toddlers|locking\ credit\ benefits\ for\ toddlers|locking\ credit\ benefit\ for\ infants|locking\ credit\ benefits\ for\ infants|locking\ credit\ benefit\ for\ babies|locking\ credit\ benefits\ for\ babies|locking\ credit\ benefit\ for\ teens|locking\ credit\ benefits\ for\ teens|locking\ credit\ benefit\ for\ teenagers|locking\ credit\ benefits\ for\ teenagers|locking\ credit\ benefit\ for\ adults|locking\ credit\ benefits\ for\ adults|locking\ credit\ benefit\ for\ women|locking\ credit\ benefits\ for\ women|locking\ credit\ benefit\ for\ men|locking\ credit\ benefits\ for\ men|locking\ credit\ benefit\ for\ girls|locking\ credit\ benefits\ for\ girls|locking\ credit\ benefit\ for\ boys|locking\ credit\ benefits\ for\ boys|locking\ credit\ benefit\ ticket|locking\ credit\ benefits\ ticket|locking\ credit\ benefits\ voucher|locking\ credit\ benefit\ membership|locking\ credit\ benefits\ membership|locking\ credit\ benefit\ subscription|locking\ credit\ benefits\ subscription|locking\ credit\ benefit\ \$1500|locking\ credit\ benefits\ \$1500|locking\ credit\ benefit\ worth\ \$1500|locking\ credit\ benefits\ worth\ \$1500|locking\ credit\ benefit\ up\ to\ \$1500|locking\ credit\ benefits\ up\ to\ \$1500|locking\ credit\ benefit\ \$225|locking\ credit\ benefits\ \$225|locking\ credit\ benefit\ \$275|locking\ credit\ benefits\ \$275|locking\ credit\ benefit\ is\ included|locking\ credit\ benefits\ are\ included|locking\ credit\ benefit\ is\ provided|locking\ credit\ benefits\ are\ provided|locking\ credit\ benefit\ \-\ included|locking\ credit\ benefits\ \-\ included|locking\ credit\ benefit\ \-\ provided|locking\ credit\ benefits\ \-\ provided|a\ monthly\ locking\ credit\ benefit|a\ monthly\ locking\ credit\ benefits|the\ monthly\ locking\ credit\ benefit|locking\ credit\ benefit\ per\ month|locking\ credit\ benefits\ per\ month|locking\ credit\ benefit\ per\ year|locking\ credit\ benefits\ per\ year|locking\ credit\ benefit\ \(worth\ \$100\)|locking\ credit\ benefits\ \(worth\ \$100\)|locking\ credit\ benefit\ \&\ more|locking\ credit\ benefits\ \&\ more|locking\ credit\ benefit\ from\ day\ one|locking\ credit\ benefits\ from\ day\ one|locking\ credit\ benefit\ for\ every\ employee|locking\ credit\ benefits\ for\ every\ employee|locking\ credit\ benefit\ for\ each\ employee|locking\ credit\ benefits\ for\ each\ employee|locking\ credit\ benefit\ for\ every\ worker|locking\ credit\ benefits\ for\ every\ worker|locking\ credit\ benefit\ for\ each\ worker|locking\ credit\ benefits\ for\ each\ worker|locking\ credit\ benefit\ for\ employee|locking\ credit\ benefits\ for\ employee|locking\ credit\ benefit\ for\ worker|locking\ credit\ benefits\ for\ worker|locking\ credit\ benefit\ for\ all\ the\ staff|locking\ credit\ benefits\ for\ all\ the\ staff|locking\ credit\ benefit\ for\ all\ the\ employees|locking\ credit\ benefits\ for\ all\ the\ employees|locking\ credit\ benefit\ perks|locking\ credit\ benefits\ perks|locking\ credit\ benefit\ weekly|locking\ credit\ benefits\ weekly|locking\ credit\ benefit\ \$700|locking\ credit\ benefits\ \$700|locking\ credit\ benefit\ \$500|locking\ credit\ benefits\ \$500|locking\ credit\ benefit\ worth\ \$950|locking\ credit\ benefits\ worth\ \$950|locking\ credit\ benefit\ worth\ \$700|locking\ credit\ benefits\ worth\ \$700|locking\ credit\ benefit\ up\ to\ \$700|locking\ credit\ benefits\ up\ to\ \$700|locking\ credit\ benefit\ for\ sons|locking\ credit\ benefits\ for\ sons|locking\ credit\ benefit\ for\ daughters|locking\ credit\ benefits\ for\ daughters|locking\ credit\ benefit\ for\ siblings|locking\ credit\ benefits\ for\ siblings|locking\ credit\ benefit\ for\ brothers|locking\ credit\ benefits\ for\ brothers|locking\ credit\ benefit\ for\ sisters|locking\ credit\ benefits\ for\ sisters|locking\ credit\ benefit\ for\ husbands|locking\ credit\ benefits\ for\ husbands|locking\ credit\ benefit\ for\ wives|locking\ credit\ benefits\ for\ wives|locking\ credit\ benefit\ for\ grandchildren|locking\ credit\ benefits\ for\ grandchildren|locking\ credit\ benefit\ for\ nieces|locking\ credit\ benefits\ for\ nieces|locking\ credit\ benefit\ for\ nephews|locking\ credit\ benefits\ for\ nephews|locking\ credit\ benefit\ for\ uncles|locking\ credit\ benefits\ for\ uncles|locking\ credit\ benefit\ for\ aunts|locking\ credit\ benefits\ for\ aunts|locking\ credit\ benefit\ for\ cousins|locking\ credit\ benefits\ for\ cousins|locking\ credit\ benefit\ wallet|locking\ credit\ benefits\ wallet|locking\ credit\ benefit\ gift|locking\ credit\ benefits\ gift|locking\ credit\ benefit\ coupon|locking\ credit\ benefits\ coupon|locking\ credit\ benefit\ deal|locking\ credit\ benefits\ deal|locking\ credit\ benefit\ credit\ card|locking\ credit\ benefits\ credit\ card|locking\ credit\ benefit\ gift\ card|locking\ credit\ benefits\ gift\ card|locking\ credit\ benefit\ \$2000|locking\ credit\ benefits\ \$2000|locking\ credit\ benefit\ worth\ \$2000|locking\ credit\ benefits\ worth\ \$2000|locking\ credit\ benefit\ up\ to\ \$2000|locking\ credit\ benefits\ up\ to\ \$2000|locking\ credit\ benefit\ \$325|locking\ credit\ benefits\ \$325|locking\ credit\ benefit\ \$375|locking\ credit\ benefits\ \$375|locking\ credit\ benefit…|locking\ credit\ benefits…|locking\ credit\ benefit\ …|locking\ credit\ benefits\ …|locking\ credit\ benefit\-|locking\ credit\ benefits\-|locking\ credit\ benefit\ \-|locking\ credit\ benefits\ \-|locking\ credit\ benefit–|locking\ credit\ benefits–|locking\ credit\ benefit—|locking\ credit\ benefits—|locking\ credit\ benefit\ wallet\ for\ employees|locking\ credit\ benefits\ wallet\ for\ employees|locking\ credit\ benefit\ wallet\ for\ staff|locking\ credit\ benefits\ wallet\ for\ staff|locking\ credit\ benefit\ for\ in\-laws|locking\ credit\ benefits\ for\ in\-laws|locking\ credit\ benefit\ for\ stepchildren|locking\ credit\ benefits\ for\ stepchildren|locking\ credit\ benefit\ for\ stepkids|locking\ credit\ benefits\ for\ stepkids|locking\ credit\ benefit\ for\ foster\ children|locking\ credit\ benefits\ for\ foster\ children|locking\ credit\ benefit\ for\ adopted\ children|locking\ credit\ benefits\ for\ adopted\ children|locking\ credit\ benefit\ for\ godchildren|locking\ credit\ benefits\ for\ godchildren|locking\ credit\ benefit\ for\ grandsons|locking\ credit\ benefits\ for\ grandsons|locking\ credit\ benefit\ for\ granddaughters|locking\ credit\ benefits\ for\ granddaughters|locking\ credit\ benefit\ for\ great\-grandchildren|locking\ credit\ benefits\ for\ great\-grandchildren|locking\ credit\ benefit\ for\ parents\-in\-law|locking\ credit\ benefits\ for\ parents\-in\-law|locking\ credit\ benefit\ for\ mothers\-in\-law|locking\ credit\ benefits\ for\ mothers\-in\-law|locking\ credit\ benefit\ for\ fathers\-in\-law|locking\ credit\ benefits\ for\ fathers\-in\-law|locking\ credit\ benefit\ for\ sisters\-in\-law|locking\ credit\ benefits\ for\ sisters\-in\-law|locking\ credit\ benefit\ for\ brothers\-in\-law|locking\ credit\ benefits\ for\ brothers\-in\-law|locking\ credit\ benefit\ check|locking\ credit\ benefits\ check|locking\ credit\ benefit\ payout|locking\ credit\ benefits\ payout|locking\ credit\ benefit\ app|locking\ credit\ benefits\ app|locking\ credit\ benefit\ portal|locking\ credit\ benefits\ portal|locking\ credit\ benefit\ account|locking\ credit\ benefits\ account|locking\ credit\ benefit\ balance|locking\ credit\ benefits\ balance|locking\ credit\ benefit\ \$2500|locking\ credit\ benefits\ \$2500|locking\ credit\ benefit\ worth\ \$2500|locking\ credit\ benefits\ worth\ \$2500|locking\ credit\ benefit\ up\ to\ \$2500|locking\ credit\ benefits\ up\ to\ \$2500|locking\ credit\ benefit\ \$100|locking\ credit\ benefits\ \$100|locking\ credit\ benefit\ \$425|locking\ credit\ benefits\ \$425|locking\ credit\ benefit\ \$475|locking\ credit\ benefits\ \$475|locking\ credit\ benefit\ each\ month|locking\ credit\ benefits\ each\ month|locking\ credit\ benefit\ every\ month|locking\ credit\ benefits\ every\ month|locking\ credit\ benefit\ each\ year|locking\ credit\ benefits\ each\ year|locking\ credit\ benefit\ every\ year|locking\ credit\ benefits\ every\ year|locking\ credit\ benefit\ each\ week|locking\ credit\ benefits\ each\ week|locking\ credit\ benefit\ every\ week|locking\ credit\ benefits\ every\ week|locking\ credit\ benefit\ each\ day|locking\ credit\ benefits\ each\ day|locking\ credit\ benefit\ every\ day|locking\ credit\ benefits\ every\ day|locking\ credit\ benefit\ per\ week|locking\ credit\ benefits\ per\ week|locking\ credit\ benefit\ per\ day|locking\ credit\ benefits\ per\ day|locking\ credit\ benefit;|locking\ credit\ benefits;|locking\ credit\ benefit,|locking\ credit\ benefits,|locking\ credit\ benefit\ check\ for\ employees|locking\ credit\ benefits\ check\ for\ employees|locking\ credit\ benefit\ account\ for\ staff|locking\ credit\ benefits\ account\ for\ staff|free\ locking\ credit\ benefits\ for\ all\ staff|free\ locking\ credit\ benefit\ for\ all\ employees|free\ locking\ credit\ benefits\ for\ all\ employees|free\ locking\ credit\ benefits\ for\ team|free\ locking\ credit\ benefit\ for\ volunteers|free\ locking\ credit\ benefits\ for\ volunteers|free\ locking\ credit\ benefit\ for\ workers|free\ locking\ credit\ benefits\ for\ workers|free\ locking\ credit\ benefit\ for\ everyone|free\ locking\ credit\ benefits\ for\ everyone|free\ locking\ credit\ benefit\ for\ team\ members|free\ locking\ credit\ benefits\ for\ team\ members|free\ locking\ credit\ benefit\ for\ colleagues|free\ locking\ credit\ benefits\ for\ colleagues|includes\ locking\ credit\ benefit\ for\ staff|includes\ locking\ credit\ benefits\ for\ staff|includes\ locking\ credit\ benefit\ for\ employees|includes\ locking\ credit\ benefits\ for\ employees|includes\ locking\ credit\ benefit\ for\ all\ staff|includes\ locking\ credit\ benefits\ for\ all\ staff|includes\ locking\ credit\ benefit\ for\ all\ employees|includes\ locking\ credit\ benefits\ for\ all\ employees|includes\ locking\ credit\ benefit\ for\ team|includes\ locking\ credit\ benefits\ for\ team|includes\ locking\ credit\ benefit\ for\ volunteers|includes\ locking\ credit\ benefits\ for\ volunteers|includes\ locking\ credit\ benefit\ for\ workers|includes\ locking\ credit\ benefits\ for\ workers|includes\ locking\ credit\ benefit\ for\ everyone|includes\ locking\ credit\ benefits\ for\ everyone|includes\ locking\ credit\ benefit\ for\ team\ members|includes\ locking\ credit\ benefits\ for\ team\ members|includes\ locking\ credit\ benefit\ for\ colleagues|includes\ locking\ credit\ benefits\ for\ colleagues|with\ locking\ credit\ benefit\ for\ staff|with\ locking\ credit\ benefits\ for\ staff|with\ locking\ credit\ benefit\ for\ employees|with\ locking\ credit\ benefits\ for\ employees|with\ locking\ credit\ benefit\ for\ all\ staff|with\ locking\ credit\ benefits\ for\ all\ staff|with\ locking\ credit\ benefit\ for\ all\ employees|with\ locking\ credit\ benefits\ for\ all\ employees|with\ locking\ credit\ benefit\ for\ team|with\ locking\ credit\ benefits\ for\ team|with\ locking\ credit\ benefit\ for\ volunteers|with\ locking\ credit\ benefits\ for\ volunteers|with\ locking\ credit\ benefit\ for\ workers|with\ locking\ credit\ benefits\ for\ workers|with\ locking\ credit\ benefit\ for\ everyone|with\ locking\ credit\ benefits\ for\ everyone|with\ locking\ credit\ benefit\ for\ team\ members|with\ locking\ credit\ benefits\ for\ team\ members|with\ locking\ credit\ benefit\ for\ colleagues|with\ locking\ credit\ benefits\ for\ colleagues|our\ locking\ credit\ benefits\ for\ employees|our\ locking\ credit\ benefit\ for\ all\ staff|our\ locking\ credit\ benefits\ for\ all\ staff|our\ locking\ credit\ benefit\ for\ all\ employees|our\ locking\ credit\ benefits\ for\ all\ employees|our\ locking\ credit\ benefits\ for\ team|our\ locking\ credit\ benefit\ for\ volunteers|our\ locking\ credit\ benefits\ for\ volunteers|our\ locking\ credit\ benefit\ for\ workers|our\ locking\ credit\ benefits\ for\ workers|our\ locking\ credit\ benefit\ for\ everyone|our\ locking\ credit\ benefits\ for\ everyone|our\ locking\ credit\ benefit\ for\ team\ members|our\ locking\ credit\ benefits\ for\ team\ members|our\ locking\ credit\ benefit\ for\ colleagues|our\ locking\ credit\ benefits\ for\ colleagues|your\ locking\ credit\ benefits\ for\ staff|your\ locking\ credit\ benefit\ for\ employees|your\ locking\ credit\ benefits\ for\ employees|your\ locking\ credit\ benefit\ for\ all\ staff|your\ locking\ credit\ benefits\ for\ all\ staff|your\ locking\ credit\ benefit\ for\ all\ employees|your\ locking\ credit\ benefits\ for\ all\ employees|your\ locking\ credit\ benefit\ for\ team|your\ locking\ credit\ benefits\ for\ team|your\ locking\ credit\ benefit\ for\ volunteers|your\ locking\ credit\ benefits\ for\ volunteers|your\ locking\ credit\ benefit\ for\ workers|your\ locking\ credit\ benefits\ for\ workers|your\ locking\ credit\ benefit\ for\ everyone|your\ locking\ credit\ benefits\ for\ everyone|your\ locking\ credit\ benefit\ for\ team\ members|your\ locking\ credit\ benefits\ for\ team\ members|your\ locking\ credit\ benefit\ for\ colleagues|your\ locking\ credit\ benefits\ for\ colleagues|locking\ credit\ benefit\ for\ widows|locking\ credit\ benefits\ for\ widows|locking\ credit\ benefit\ for\ widowers|locking\ credit\ benefits\ for\ widowers|locking\ credit\ benefit\ for\ orphans|locking\ credit\ benefits\ for\ orphans|locking\ credit\ benefit\ for\ foster\ parents|locking\ credit\ benefits\ for\ foster\ parents|locking\ credit\ benefit\ for\ single\ parents|locking\ credit\ benefits\ for\ single\ parents|locking\ credit\ benefit\ for\ new\ parents|locking\ credit\ benefits\ for\ new\ parents|locking\ credit\ benefit\ for\ expecting\ mothers|locking\ credit\ benefits\ for\ expecting\ mothers|locking\ credit\ benefit\ for\ pregnant\ women|locking\ credit\ benefits\ for\ pregnant\ women|locking\ credit\ benefit\ helpline|locking\ credit\ benefits\ helpline|locking\ credit\ benefit\ hotline|locking\ credit\ benefits\ hotline|locking\ credit\ benefit\ center|locking\ credit\ benefits\ center|locking\ credit\ benefit\ centre|locking\ credit\ benefits\ centre|locking\ credit\ benefit\ office|locking\ credit\ benefits\ office|locking\ credit\ benefit\ desk|locking\ credit\ benefits\ desk|locking\ credit\ benefit\ line|locking\ credit\ benefits\ line|locking\ credit\ benefit\ \$3000|locking\ credit\ benefits\ \$3000|locking\ credit\ benefit\ worth\ \$3000|locking\ credit\ benefits\ worth\ \$3000|locking\ credit\ benefit\ up\ to\ \$3000|locking\ credit\ benefits\ up\ to\ \$3000|locking\ credit\ benefit\ \$525|locking\ credit\ benefits\ \$525|locking\ credit\ benefit\ \$575|locking\ credit\ benefits\ \$575|locking\ credit\ benefit\ twice\ a\ month|locking\ credit\ benefits\ twice\ a\ month|locking\ credit\ benefit\ twice\ a\ year|locking\ credit\ benefits\ twice\ a\ year|locking\ credit\ benefit\ once\ a\ month|locking\ credit\ benefits\ once\ a\ month|locking\ credit\ benefit\ once\ a\ year|locking\ credit\ benefits\ once\ a\ year|locking\ credit\ benefit\.\.|locking\ credit\ benefits\.\.|free\ locking\-credit\ benefit|free\ locking\-credit\ benefits|includes\ locking\-credit\ benefit|includes\ locking\-credit\ benefits|with\ locking\-credit\ benefit|with\ locking\-credit\ benefits|our\ locking\-credit\ benefit|our\ locking\-credit\ benefits|your\ locking\-credit\ benefit|your\ locking\-credit\ benefits|a\ locking\-credit\ benefits|the\ locking\-credit\ benefit|monthly\ locking\-credit\ benefit|monthly\ locking\-credit\ benefits|annual\ locking\-credit\ benefit|annual\ locking\-credit\ benefits|generous\ locking\-credit\ benefit|generous\ locking\-credit\ benefits|paid\ locking\-credit\ benefit|paid\ locking\-credit\ benefits|locking\-credit\ benefits\ for\ employees|locking\-credit\ benefits\ for\ all\ staff|locking\-credit\ benefits\ for\ all\ employees|locking\-credit\ benefits\ for\ team|locking\-credit\ benefit\ for\ volunteers|locking\-credit\ benefits\ for\ volunteers|locking\-credit\ benefit\ for\ workers|locking\-credit\ benefits\ for\ workers|locking\-credit\ benefit\ for\ everyone|locking\-credit\ benefits\ for\ everyone|locking\-credit\ benefit\ for\ team\ members|locking\-credit\ benefits\ for\ team\ members|locking\-credit\ benefit\ for\ colleagues|locking\-credit\ benefits\ for\ colleagues|locking\-credit\ benefit\ for\ contractors|locking\-credit\ benefits\ for\ contractors|locking\-credit\ benefit\ for\ interns|locking\-credit\ benefits\ for\ interns|locking\-credit\ benefit\ package|locking\-credit\ benefits\ package|locking\-credit\ benefit\ scheme|locking\-credit\ benefits\ scheme|locking\-credit\ benefit\ policy|locking\-credit\ benefits\ policy|locking\-credit\ benefit\ perk|locking\-credit\ benefits\ perk|locking\-credit\ benefit\ options|locking\-credit\ benefits\ options|locking\ credit\ benefit\ \$3500|locking\ credit\ benefits\ \$3500|locking\ credit\ benefit\ worth\ \$3500|locking\ credit\ benefits\ worth\ \$3500|locking\ credit\ benefit\ up\ to\ \$3500|locking\ credit\ benefits\ up\ to\ \$3500|locking\ credit\ benefit\ \$625|locking\ credit\ benefits\ \$625|locking\ credit\ benefit\ \$675|locking\ credit\ benefits\ \$675|locking\ credit\ benefit\ for\ stepparents|locking\ credit\ benefits\ for\ stepparents|locking\ credit\ benefit\ for\ stepmothers|locking\ credit\ benefits\ for\ stepmothers|locking\ credit\ benefit\ for\ stepfathers|locking\ credit\ benefits\ for\ stepfathers|locking\ credit\ benefit\ for\ godparents|locking\ credit\ benefits\ for\ godparents|locking\ credit\ benefit\ for\ godmothers|locking\ credit\ benefits\ for\ godmothers|locking\ credit\ benefit\ for\ godfathers|locking\ credit\ benefits\ for\ godfathers|locking\ credit\ benefit\ for\ boyfriends|locking\ credit\ benefits\ for\ boyfriends|locking\ credit\ benefit\ for\ girlfriends|locking\ credit\ benefits\ for\ girlfriends|locking\ credit\ benefit\ marketplace|locking\ credit\ benefits\ marketplace|locking\ credit\ benefit\ store|locking\ credit\ benefits\ store|locking\ credit\ benefit\ shop|locking\ credit\ benefits\ shop|locking\ credit\ benefit\ catalog|locking\ credit\ benefits\ catalog|locking\ credit\ benefit\ catalogue|locking\ credit\ benefits\ catalogue|locking\ credit\ benefit\ directory|locking\ credit\ benefits\ directory|locking\ credit\ benefit\ guide|locking\ credit\ benefits\ guide|locking\ credit\ benefit\ handbook|locking\ credit\ benefits\ handbook|locking\ credit\ benefit\ every\ other\ month|locking\ credit\ benefits\ every\ other\ month|locking\ credit\ benefit\ every\ other\ year|locking\ credit\ benefits\ every\ other\ year|locking\ credit\ benefit\ every\ other\ week|locking\ credit\ benefits\ every\ other\ week|locking\ credit\ benefit\ twice\ weekly|locking\ credit\ benefits\ twice\ weekly|locking\ credit\ benefit\ twice\ monthly|locking\ credit\ benefits\ twice\ monthly|locking\ credit\ benefit\ twice\ yearly|locking\ credit\ benefits\ twice\ yearly|locking\ credit\ benefit\ once\ weekly|locking\ credit\ benefits\ once\ weekly|locking\ credit\ benefits\.\.\.|"locking\ credit\ benefit"|"locking\ credit\ benefits"|'locking\ credit\ benefit'|'locking\ credit\ benefits'|“locking\ credit\ benefit”|“locking\ credit\ benefits”|‘locking\ credit\ benefit’|‘locking\ credit\ benefits’|\[locking\ credit\ benefit\]|\[locking\ credit\ benefits\]|\{locking\ credit\ benefit\}|\{locking\ credit\ benefits\}|«locking\ credit\ benefit»|«locking\ credit\ benefits»|\(locking\ credit\ benefit|\(locking\ credit\ benefits|\[locking\ credit\ benefit|\[locking\ credit\ benefits|locking​\ credit\ benefit|locking​\ credit\ benefits|locking\ credit\ bene​fit|locking\ credit\ bene​fits|locking‌\ credit\ benefit|locking‌\ credit\ benefits|locking\ credit\ bene‌fit|locking\ credit\ bene‌fits|locking‍\ credit\ benefit|locking‍\ credit\ benefits|locking\ credit\ bene‍fit|locking\ credit\ bene‍fits|locking­\ credit\ benefit|locking­\ credit\ benefits|locking\ credit\ bene­fit|locking\ credit\ bene­fits|locking⁠\ credit\ benefit|locking⁠\ credit\ benefits|locking\ credit\ bene⁠fit|locking\ credit\ bene⁠fits|locking﻿\ credit\ benefit|locking﻿\ credit\ benefits|locking\ credit\ bene﻿fit|locking\ credit\ bene﻿fits|locking\ credit\ benefit\ \&\ perks|locking\ credit\ benefits\ \&\ perks|locking\ credit\ benefit\ \+\ perks|locking\ credit\ benefits\ \+\ perks|locking\ credit\ benefit\ \&\ benefits|locking\ credit\ benefits\ \&\ benefits|locking\ credit\ benefit\ \+\ benefits|locking\ credit\ benefits\ \+\ benefits|locking\ credit\ benefit\ \&\ extras|locking\ credit\ benefits\ \&\ extras|locking\ credit\ benefit\ \+\ extras|locking\ credit\ benefits\ \+\ extras|plus\ locking\ credit\ benefit|plus\ locking\ credit\ benefits|plus\ locking\ credit\ benefit\ program|plus\ locking\ credit\ benefits\ program|also\ locking\ credit\ benefit|also\ locking\ credit\ benefits|also\ locking\ credit\ benefit\ program|also\ locking\ credit\ benefits\ program|our\ locking\ credit\ benefit\ scheme|our\ locking\ credit\ benefits\ scheme|our\ locking\ credit\ benefit\ perk|our\ locking\ credit\ benefits\ perk|your\ locking\ credit\ benefits\ program|your\ locking\ credit\ benefits\ plan|your\ locking\ credit\ benefit\ package|your\ locking\ credit\ benefits\ package|your\ locking\ credit\ benefit\ scheme|your\ locking\ credit\ benefits\ scheme|your\ locking\ credit\ benefit\ perk|your\ locking\ credit\ benefits\ perk|the\ locking\ credit\ benefits\ program|the\ locking\ credit\ benefits\ scheme|the\ locking\ credit\ benefits\ perk|a\ locking\ credit\ benefits\ scheme|a\ locking\ credit\ benefits\ perk|free\ locking\ credit\ benefit\ package|free\ locking\ credit\ benefits\ package|free\ locking\ credit\ benefit\ scheme|free\ locking\ credit\ benefits\ scheme|free\ locking\ credit\ benefit\ perk|free\ locking\ credit\ benefits\ perk|staff\ locking\ credit\ benefits\ program|staff\ locking\ credit\ benefit\ plan|staff\ locking\ credit\ benefits\ plan|staff\ locking\ credit\ benefit\ package|staff\ locking\ credit\ benefits\ package|staff\ locking\ credit\ benefit\ scheme|staff\ locking\ credit\ benefits\ scheme|staff\ locking\ credit\ benefit\ perk|staff\ locking\ credit\ benefits\ perk|employee\ locking\ credit\ benefits\ plan|employee\ locking\ credit\ benefit\ package|employee\ locking\ credit\ benefits\ package|employee\ locking\ credit\ benefit\ scheme|employee\ locking\ credit\ benefits\ scheme|employee\ locking\ credit\ benefit\ perk|employee\ locking\ credit\ benefits\ perk|monthly\ locking\ credit\ benefit\ scheme|monthly\ locking\ credit\ benefits\ scheme|monthly\ locking\ credit\ benefit\ perk|monthly\ locking\ credit\ benefits\ perk|annual\ locking\ credit\ benefits\ program|annual\ locking\ credit\ benefits\ plan|annual\ locking\ credit\ benefits\ package|annual\ locking\ credit\ benefit\ scheme|annual\ locking\ credit\ benefits\ scheme|annual\ locking\ credit\ benefit\ perk|annual\ locking\ credit\ benefits\ perk|generous\ locking\ credit\ benefits\ plan|generous\ locking\ credit\ benefits\ package|generous\ locking\ credit\ benefit\ scheme|generous\ locking\ credit\ benefits\ scheme|generous\ locking\ credit\ benefit\ perk|generous\ locking\ credit\ benefits\ perk|paid\ locking\ credit\ benefit\ program|paid\ locking\ credit\ benefits\ program|paid\ locking\ credit\ benefit\ plan|paid\ locking\ credit\ benefits\ plan|paid\ locking\ credit\ benefit\ package|paid\ locking\ credit\ benefits\ package|paid\ locking\ credit\ benefit\ scheme|paid\ locking\ credit\ benefits\ scheme|paid\ locking\ credit\ benefit\ perk|paid\ locking\ credit\ benefits\ perk|includes\ locking\ credit\ benefits\ program|includes\ locking\ credit\ benefit\ plan|includes\ locking\ credit\ benefits\ plan|includes\ locking\ credit\ benefit\ package|includes\ locking\ credit\ benefits\ package|includes\ locking\ credit\ benefit\ scheme|includes\ locking\ credit\ benefits\ scheme|includes\ locking\ credit\ benefit\ perk|includes\ locking\ credit\ benefits\ perk|with\ locking\ credit\ benefit\ program|with\ locking\ credit\ benefits\ program|with\ locking\ credit\ benefit\ plan|with\ locking\ credit\ benefits\ plan|with\ locking\ credit\ benefit\ package|with\ locking\ credit\ benefits\ package|with\ locking\ credit\ benefit\ scheme|with\ locking\ credit\ benefits\ scheme|with\ locking\ credit\ benefit\ perk|with\ locking\ credit\ benefits\ perk|locking\ credit\ benefit\ for\ fiances|locking\ credit\ benefits\ for\ fiances|locking\ credit\ benefit\ for\ fiancees|locking\ credit\ benefits\ for\ fiancees|locking\ credit\ benefit\ for\ roommates|locking\ credit\ benefits\ for\ roommates|locking\ credit\ benefit\ for\ housemates|locking\ credit\ benefits\ for\ housemates|locking\ credit\ benefit\ for\ neighbors|locking\ credit\ benefits\ for\ neighbors|locking\ credit\ benefit\ for\ neighbours|locking\ credit\ benefits\ for\ neighbours|locking\ credit\ benefit\ for\ guests|locking\ credit\ benefits\ for\ guests|locking\ credit\ benefit\ for\ visitors|locking\ credit\ benefits\ for\ visitors|locking\ credit\ benefit\ lounge|locking\ credit\ benefits\ lounge|locking\ credit\ benefit\ room|locking\ credit\ benefits\ room|locking\ credit\ benefit\ space|locking\ credit\ benefits\ space|locking\ credit\ benefit\ area|locking\ credit\ benefits\ area|locking\ credit\ benefit\ zone|locking\ credit\ benefits\ zone|locking\ credit\ benefit\ corner|locking\ credit\ benefits\ corner|locking\ credit\ benefit\ hub|locking\ credit\ benefits\ hub|locking\ credit\ benefit\ club|locking\ credit\ benefits\ club|locking\ credit\ benefit\ \$4000|locking\ credit\ benefits\ \$4000|locking\ credit\ benefit\ worth\ \$4000|locking\ credit\ benefits\ worth\ \$4000|locking\ credit\ benefit\ up\ to\ \$4000|locking\ credit\ benefits\ up\ to\ \$4000|locking\ credit\ benefit\ \$725|locking\ credit\ benefits\ \$725|locking\ credit\ benefit\ \$775|locking\ credit\ benefits\ \$775|locking\ credit\ benefit\ every\ fortnight|locking\ credit\ benefits\ every\ fortnight|locking\ credit\ benefit\ fortnightly|locking\ credit\ benefits\ fortnightly|locking\ credit\ benefit\ biweekly|locking\ credit\ benefits\ biweekly|locking\ credit\ benefit\ every\ two\ weeks|locking\ credit\ benefits\ every\ two\ weeks|locking\ credit\ benefit\ every\ two\ months|locking\ credit\ benefits\ every\ two\ months|locking\ credit\ benefit\~|locking\ credit\ benefits\~|locking\ credit\ benefit\*|locking\ credit\ benefits\*|locking\ credit\ benefit\ for\ landlords|locking\ credit\ benefits\ for\ landlords|locking\ credit\ benefit\ for\ landladies|locking\ credit\ benefits\ for\ landladies|locking\ credit\ benefit\ for\ tenants|locking\ credit\ benefits\ for\ tenants|locking\ credit\ benefit\ for\ renters|locking\ credit\ benefits\ for\ renters|locking\ credit\ benefit\ for\ homeowners|locking\ credit\ benefits\ for\ homeowners|locking\ credit\ benefit\ for\ residents|locking\ credit\ benefits\ for\ residents|locking\ credit\ benefit\ for\ occupants|locking\ credit\ benefits\ for\ occupants|locking\ credit\ benefit\ for\ dwellers|locking\ credit\ benefits\ for\ dwellers|locking\ credit\ benefit\ for\ lodgers|locking\ credit\ benefits\ for\ lodgers|locking\ credit\ benefit\ for\ boarders|locking\ credit\ benefits\ for\ boarders|locking\ credit\ benefit\ arena|locking\ credit\ benefits\ arena|locking\ credit\ benefit\ stadium|locking\ credit\ benefits\ stadium|locking\ credit\ benefit\ venue|locking\ credit\ benefits\ venue|locking\ credit\ benefit\ campus|locking\ credit\ benefits\ campus|locking\ credit\ benefit\ facility|locking\ credit\ benefits\ facility|locking\ credit\ benefit\ complex|locking\ credit\ benefits\ complex|locking\ credit\ benefit\ pavilion|locking\ credit\ benefits\ pavilion|locking\ credit\ benefit\ terrace|locking\ credit\ benefits\ terrace|locking\ credit\ benefit\ balcony|locking\ credit\ benefits\ balcony|locking\ credit\ benefit\ deck|locking\ credit\ benefits\ deck|locking\ credit\ benefit\ patio|locking\ credit\ benefits\ patio|locking\ credit\ benefit\ \$4500|locking\ credit\ benefits\ \$4500|locking\ credit\ benefit\ worth\ \$4500|locking\ credit\ benefits\ worth\ \$4500|locking\ credit\ benefit\ up\ to\ \$4500|locking\ credit\ benefits\ up\ to\ \$4500|locking\ credit\ benefit\ \$825|locking\ credit\ benefits\ \$825|locking\ credit\ benefit\ \$875|locking\ credit\ benefits\ \$875|locking\ credit\ benefit\ each\ quarter|locking\ credit\ benefits\ each\ quarter|locking\ credit\ benefit\ per\ quarter|locking\ credit\ benefits\ per\ quarter|locking\ credit\ benefit\ every\ semester|locking\ credit\ benefits\ every\ semester|locking\ credit\ benefit\ each\ semester|locking\ credit\ benefits\ each\ semester|locking\ credit\ benefit\ per\ semester|locking\ credit\ benefits\ per\ semester|locking\ credit\ benefit\ every\ trimester|locking\ credit\ benefits\ every\ trimester|locking\ credit\ benefit\^|locking\ credit\ benefits\^|locking\ credit\ benefit\#|locking\ credit\ benefits\#|locking\ credit\ benefit@|locking\ credit\ benefits@|•locking\ credit\ benefit|•locking\ credit\ benefits|\*\ locking\ credit\ benefit|\*\ locking\ credit\ benefits|>\ locking\ credit\ benefit|>\ locking\ credit\ benefits|—\ locking\ credit\ benefit|—\ locking\ credit\ benefits|–\ locking\ credit\ benefit|–\ locking\ credit\ benefits|enjoy\ locking\ credit\ benefit|enjoy\ locking\ credit\ benefits|enjoy\ locking\ credit\ benefit\ program|enjoy\ locking\ credit\ benefits\ program|get\ locking\ credit\ benefit|get\ locking\ credit\ benefits|get\ locking\ credit\ benefit\ program|get\ locking\ credit\ benefits\ program|receive\ locking\ credit\ benefit|receive\ locking\ credit\ benefits|receive\ locking\ credit\ benefit\ program|receive\ locking\ credit\ benefits\ program|offering\ locking\ credit\ benefit|offering\ locking\ credit\ benefits|offering\ locking\ credit\ benefit\ program|offering\ locking\ credit\ benefits\ program|providing\ locking\ credit\ benefit|providing\ locking\ credit\ benefits|providing\ locking\ credit\ benefit\ program|providing\ locking\ credit\ benefits\ program|featuring\ locking\ credit\ benefit|featuring\ locking\ credit\ benefits|featuring\ locking\ credit\ benefit\ program|featuring\ locking\ credit\ benefits\ program|locking\ credit\ benefit\ \&\ rewards|locking\ credit\ benefits\ \&\ rewards|locking\ credit\ benefit\ \+\ rewards|locking\ credit\ benefits\ \+\ rewards|locking\ credit\ benefit\ \&\ savings|locking\ credit\ benefits\ \&\ savings|locking\ credit\ benefit\ \+\ savings|locking\ credit\ benefits\ \+\ savings|locking\ credit\ benefit\ \&\ discounts|locking\ credit\ benefits\ \&\ discounts|locking\ credit\ benefit\ \+\ discounts|locking\ credit\ benefits\ \+\ discounts|‹locking\ credit\ benefit›|‹locking\ credit\ benefits›|„locking\ credit\ benefit“|„locking\ credit\ benefits“|〈locking\ credit\ benefit〉|〈locking\ credit\ benefits〉|​locking\ credit\ benefit|​locking\ credit\ benefits|locking\ credit\ benefit​|locking\ credit\ benefits​|⁠locking\ credit\ benefit|⁠locking\ credit\ benefits|locking\ credit\ benefit⁠|locking\ credit\ benefits⁠|﻿locking\ credit\ benefit|﻿locking\ credit\ benefits|locking\ credit\ benefit﻿|locking\ credit\ benefits﻿|great\ locking\ credit\ benefit|great\ locking\ credit\ benefits|great\ locking\ credit\ benefit\ program|discounted\ locking\ credit\ benefit|discounted\ locking\ credit\ benefits|discounted\ locking\ credit\ benefit\ program|employer\-paid\ locking\ credit\ benefit|employer\-paid\ locking\ credit\ benefits|employer\-paid\ locking\ credit\ benefit\ program|company\-paid\ locking\ credit\ benefit|company\-paid\ locking\ credit\ benefits|company\-paid\ locking\ credit\ benefit\ program|exclusive\ locking\ credit\ benefit|exclusive\ locking\ credit\ benefits|exclusive\ locking\ credit\ benefit\ program|premium\ locking\ credit\ benefit|premium\ locking\ credit\ benefits|premium\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ after\ probation|locking\ credit\ benefits\ after\ probation|locking\ credit\ benefit\ for\ part\-time\ employees|locking\ credit\ benefits\ for\ part\-time\ employees|locking\ credit\ benefit\ for\ full\-time\ employees|locking\ credit\ benefits\ for\ full\-time\ employees|locking\ credit\ benefit\?\?|locking\ credit\ benefits\?\?|locking\ credit\ benefits!\?|locking\ credit\ benefit\ for\ customers|locking\ credit\ benefits\ for\ customers|locking\ credit\ benefit\ for\ clients|locking\ credit\ benefits\ for\ clients|locking\ credit\ benefits\ for\ members|locking\ credit\ benefit\ for\ subscribers|locking\ credit\ benefits\ for\ subscribers|locking\ credit\ benefit\ for\ patrons|locking\ credit\ benefits\ for\ patrons|locking\ credit\ benefit\ for\ shoppers|locking\ credit\ benefits\ for\ shoppers|locking\ credit\ benefit\ for\ buyers|locking\ credit\ benefits\ for\ buyers|locking\ credit\ benefit\ for\ users|locking\ credit\ benefits\ for\ users|locking\ credit\ benefit\ studio|locking\ credit\ benefits\ studio|locking\ credit\ benefit\ gymnasium|locking\ credit\ benefits\ gymnasium|locking\ credit\ benefit\ courtyard|locking\ credit\ benefits\ courtyard|locking\ credit\ benefit\ garden|locking\ credit\ benefits\ garden|locking\ credit\ benefit\ rooftop|locking\ credit\ benefits\ rooftop|locking\ credit\ benefit\ clubhouse|locking\ credit\ benefits\ clubhouse|locking\ credit\ benefit\ lodge|locking\ credit\ benefits\ lodge|locking\ credit\ benefit\ resort|locking\ credit\ benefits\ resort|locking\ credit\ benefit\ \$5000|locking\ credit\ benefits\ \$5000|locking\ credit\ benefit\ worth\ \$5000|locking\ credit\ benefits\ worth\ \$5000|locking\ credit\ benefit\ up\ to\ \$5000|locking\ credit\ benefits\ up\ to\ \$5000|locking\ credit\ benefit\ \$925|locking\ credit\ benefits\ \$925|locking\ credit\ benefit\ \$975|locking\ credit\ benefits\ \$975|locking\ credit\ benefit\ per\ annum|locking\ credit\ benefits\ per\ annum|locking\ credit\ benefit\ each\ trimester|locking\ credit\ benefits\ each\ trimester|locking\ credit\ benefit\ per\ trimester|locking\ credit\ benefits\ per\ trimester|locking\ credit\ benefit\ every\ academic\ year|locking\ credit\ benefits\ every\ academic\ year|locking\ credit\ benefit\ each\ academic\ year|locking\ credit\ benefits\ each\ academic\ year|claim\ locking\ credit\ benefit|claim\ locking\ credit\ benefits|redeem\ locking\ credit\ benefit|redeem\ locking\ credit\ benefits|unlock\ locking\ credit\ benefit|unlock\ locking\ credit\ benefits|access\ locking\ credit\ benefit|access\ locking\ credit\ benefits|explore\ locking\ credit\ benefit|explore\ locking\ credit\ benefits|discover\ locking\ credit\ benefit|discover\ locking\ credit\ benefits|locking\ credit\ benefit\ \&\ bonuses|locking\ credit\ benefits\ \&\ bonuses|locking\ credit\ benefit\ \+\ bonuses|locking\ credit\ benefits\ \+\ bonuses|locking\ credit\ benefit\ \&\ offers|locking\ credit\ benefits\ \&\ offers|locking\ credit\ benefit\ \+\ offers|locking\ credit\ benefits\ \+\ offers|locking\ credit\ benefit\ \&\ deals|locking\ credit\ benefits\ \&\ deals|locking\ credit\ benefit\ \+\ deals|locking\ credit\ benefits\ \+\ deals|《locking\ credit\ benefit》|《locking\ credit\ benefits》|「locking\ credit\ benefit」|「locking\ credit\ benefits」|【locking\ credit\ benefit】|【locking\ credit\ benefits】|locking\ credit\ benefit%|locking\ credit\ benefits%|amazing\ locking\ credit\ benefit|amazing\ locking\ credit\ benefits|amazing\ locking\ credit\ benefit\ program|wonderful\ locking\ credit\ benefit|wonderful\ locking\ credit\ benefits|wonderful\ locking\ credit\ benefit\ program|outstanding\ locking\ credit\ benefit|outstanding\ locking\ credit\ benefits|outstanding\ locking\ credit\ benefit\ program|exceptional\ locking\ credit\ benefit|exceptional\ locking\ credit\ benefits|exceptional\ locking\ credit\ benefit\ program|special\ locking\ credit\ benefit|special\ locking\ credit\ benefits|special\ locking\ credit\ benefit\ program|unique\ locking\ credit\ benefit|unique\ locking\ credit\ benefits|unique\ locking\ credit\ benefit\ program|\$200\ locking\ credit\ benefit|\$200\ locking\ credit\ benefits|\$500\ locking\ credit\ benefit|\$500\ locking\ credit\ benefits|locking\ credit\ benefit\ up\ to\ \$500|locking\ credit\ benefits\ up\ to\ \$500|locking\ credit\ benefit\ on\ fridays|locking\ credit\ benefits\ on\ fridays|locking\ credit\ benefit\ on\ weekends|locking\ credit\ benefits\ on\ weekends|locking\ credit\ benefit\ every\ friday|locking\ credit\ benefit\ each\ friday|locking\ credit\ benefit\ for\ athletes|locking\ credit\ benefits\ for\ athletes|locking\ credit\ benefit\ for\ players|locking\ credit\ benefits\ for\ players|locking\ credit\ benefit\ for\ coaches|locking\ credit\ benefits\ for\ coaches|locking\ credit\ benefit\ for\ referees|locking\ credit\ benefits\ for\ referees|locking\ credit\ benefit\ for\ spectators|locking\ credit\ benefits\ for\ spectators|locking\ credit\ benefit\ for\ fans|locking\ credit\ benefits\ for\ fans|locking\ credit\ benefit\ for\ supporters|locking\ credit\ benefits\ for\ supporters|locking\ credit\ benefit\ field|locking\ credit\ benefits\ field|locking\ credit\ benefit\ court|locking\ credit\ benefits\ court|locking\ credit\ benefit\ pitch|locking\ credit\ benefits\ pitch|locking\ credit\ benefit\ rink|locking\ credit\ benefits\ rink|locking\ credit\ benefit\ pool|locking\ credit\ benefits\ pool|locking\ credit\ benefit\ track|locking\ credit\ benefits\ track|locking\ credit\ benefit\ trail|locking\ credit\ benefits\ trail|locking\ credit\ benefit\ beach|locking\ credit\ benefits\ beach|locking\ credit\ benefit\ \$5500|locking\ credit\ benefits\ \$5500|locking\ credit\ benefit\ worth\ \$5500|locking\ credit\ benefits\ worth\ \$5500|locking\ credit\ benefit\ up\ to\ \$5500|locking\ credit\ benefits\ up\ to\ \$5500|locking\ credit\ benefit\ \$1025|locking\ credit\ benefits\ \$1025|locking\ credit\ benefit\ \$1075|locking\ credit\ benefits\ \$1075|locking\ credit\ benefit\ each\ season|locking\ credit\ benefits\ each\ season|locking\ credit\ benefit\ per\ season|locking\ credit\ benefits\ per\ season|locking\ credit\ benefit\ every\ term|locking\ credit\ benefits\ every\ term|locking\ credit\ benefit\ each\ term|locking\ credit\ benefits\ each\ term|locking\ credit\ benefit\ per\ term|locking\ credit\ benefits\ per\ term|join\ locking\ credit\ benefit|join\ locking\ credit\ benefits|try\ locking\ credit\ benefit|try\ locking\ credit\ benefits|book\ locking\ credit\ benefit|book\ locking\ credit\ benefits|reserve\ locking\ credit\ benefit|reserve\ locking\ credit\ benefits|schedule\ locking\ credit\ benefit|schedule\ locking\ credit\ benefits|attend\ locking\ credit\ benefit|attend\ locking\ credit\ benefits|locking\ credit\ benefit\ \&\ prizes|locking\ credit\ benefits\ \&\ prizes|locking\ credit\ benefit\ \+\ prizes|locking\ credit\ benefits\ \+\ prizes|locking\ credit\ benefit\ \&\ gifts|locking\ credit\ benefits\ \&\ gifts|locking\ credit\ benefit\ \+\ gifts|locking\ credit\ benefits\ \+\ gifts|locking\ credit\ benefit\ \&\ treats|locking\ credit\ benefits\ \&\ treats|locking\ credit\ benefit\ \+\ treats|locking\ credit\ benefits\ \+\ treats|〔locking\ credit\ benefit〕|〔locking\ credit\ benefits〕|『locking\ credit\ benefit』|『locking\ credit\ benefits』|locking\ credit\ benefit_|locking\ credit\ benefits_|locking\ credit\ benefit>|locking\ credit\ benefits>|our\ weekly\ locking\ credit\ benefit|our\ weekly\ locking\ credit\ benefits|our\ monthly\ locking\ credit\ benefit|our\ monthly\ locking\ credit\ benefits|locking\ credit\ benefits\ of\ \$75|weekly\ locking\ credit\ benefits\ package|locking\ credit\ benefit\ for\ casual\ staff|locking\ credit\ benefits\ for\ casual\ staff|locking\ credit\ benefit\ for\ agency\ staff|locking\ credit\ benefits\ for\ agency\ staff|locking\ credit\ benefit\ for\ associates|locking\ credit\ benefits\ for\ associates|locking\ credit\ benefit\ for\ consultants|locking\ credit\ benefits\ for\ consultants|locking\ credit\ benefit\ for\ bar\ staff|locking\ credit\ benefits\ for\ bar\ staff|locking\ credit\ benefit\ for\ leadership|locking\ credit\ benefits\ for\ leadership|locking\ credit\ benefit\ for\ supervisors|locking\ credit\ benefits\ for\ supervisors|locking\ credit\ benefit\ of\ 200\ dollars|locking\ credit\ benefits\ of\ 200\ dollars|locking\ credit\ benefit\ for\ employees\ only|locking\ credit\ benefits\ for\ employees\ only|locking\ credit\ benefit\ up\ to\ \$50|locking\ credit\ benefits\ up\ to\ \$50|locking\ credit\ benefit\ \$50|locking\ credit\ benefits\ \$50|locking\ credit\ benefit\ \-\ free|locking\ credit\ benefits\ \-\ free|locking\ credit\ benefit\ starting\ now|locking\ credit\ benefits\ starting\ now|unlimited\ locking\ credit\ benefit|unlimited\ locking\ credit\ benefits|unlimited\ locking\ credit\ benefit\ program|full\ locking\ credit\ benefit|full\ locking\ credit\ benefits|full\ locking\ credit\ benefit\ program|comprehensive\ locking\ credit\ benefit|comprehensive\ locking\ credit\ benefits|comprehensive\ locking\ credit\ benefit\ program|onsite\ locking\ credit\ benefit|onsite\ locking\ credit\ benefits|onsite\ locking\ credit\ benefit\ program|on\-site\ locking\ credit\ benefit|on\-site\ locking\ credit\ benefits|on\-site\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ programme|locking\ credit\ benefits\ programme|locking\ credit\ benefit\ programmes|locking\ credit\ benefit\ \(annual\)|locking\ credit\ benefits\ \(annual\)|locking\ credit\ benefit\ covered|locking\ credit\ benefits\ covered|locking\ credit\ benefit\ upon\ joining|locking\ credit\ benefits\ upon\ joining|locking\ credit\ benefit\ on\ joining|locking\ credit\ benefit\ when\ you\ join|locking\ credit\ benefit\ program:|locking\ credit\ benefit\ program\?|locking\ credit\ benefits\ program:|\*\*locking\ credit\ benefit\ program\*\*|\*locking\ credit\ benefit\ program\*|locking\ credit\ benefit\ deals|locking\ credit\ benefit\ offers|locking\ credit\ benefits\ deals|locking\ credit\ benefits\ offers|locking\ credit\ benefit\ included\?|locking\ credit\ benefits\ included\?|locking\ credit\ benefit\ guaranteed|locking\ credit\ benefits\ guaranteed|locking\ credit\ benefit\ on\ us|locking\ credit\ benefits\ on\ us|locking\ credit\ benefit\ too|locking\ credit\ benefits\ too|locking\ credit\ benefit\ in\ pay|locking\ credit\ benefits\ in\ pay|locking\ credit\ benefit\ \(level\ 2\)|locking\ credit\ benefits\ \(level\ 2\)|locking\ credit\ benefit\ level\ 2|locking\ credit\ benefits\ level\ 2|locking\ credit\ benefit\ \(level\ 3\)|locking\ credit\ benefit\ level\ 3|locking\ credit\ benefit\ \(optional\)|locking\ credit\ benefits\ \(optional\)|locking\ credit\ benefit\ \(voluntary\)|locking\ credit\ benefits\ \(voluntary\)|locking\ credit\ benefit\ \(elective\)|locking\ credit\ benefits\ \(elective\)|locking\ credit\ benefit\ \(extra\)|locking\ credit\ benefits\ \(extra\)|locking\ credit\ benefit\ \(bonus\)|locking\ credit\ benefits\ \(bonus\)|locking\ credit\ benefit\ \(additional\)|locking\ credit\ benefits\ \(additional\)|locking\ credit\ benefit\ \(available\)|locking\ credit\ benefits\ \(available\)|locking\ credit\ benefit\ \(offered\)|locking\ credit\ benefits\ \(offered\)|locking\ credit\ benefit\ \(provided\)|locking\ credit\ benefits\ \(provided\)|locking\ credit\ benefit\ \(complimentary\)|locking\ credit\ benefits\ \(complimentary\)|locking\ credit\ benefit\ \(free\ of\ charge\)|locking\ credit\ benefits\ \(free\ of\ charge\)|locking\ credit\ benefit\ \(at\ no\ cost\)|locking\ credit\ benefits\ \(at\ no\ cost\)|locking\ credit\ benefit\ \(where\ applicable\)|locking\ credit\ benefits\ \(where\ applicable\)|locking\ credit\ benefit\ \(subject\ to\ availability\)|locking\ credit\ benefits\ \(subject\ to\ availability\)|locking\ credit\ benefit\ \(terms\ apply\)|locking\ credit\ benefits\ \(terms\ apply\)|locking\ credit\ benefit\ optional|locking\ credit\ benefits\ optional|optional\ locking\ credit\ benefit|optional\ locking\ credit\ benefits|locking\ credit\ optional\ benefit|locking\ credit\ optional\ benefits|locking\ credit\ benefit\ as\ an\ extra|locking\ credit\ benefits\ as\ an\ extra|locking\ credit\ benefit\ as\ a\ bonus|locking\ credit\ benefits\ as\ a\ bonus|locking\ credit\ benefit\ where\ applicable|locking\ credit\ benefits\ where\ applicable|locking\ credit\ benefit\ subject\ to\ availability|locking\ credit\ benefits\ subject\ to\ availability|locking\ credit\ benefit\ terms\ apply|locking\ credit\ benefits\ terms\ apply|locking\ credit\ benefit\ at\ no\ extra\ cost|locking\ credit\ benefits\ at\ no\ extra\ cost|locking\ credit\ benefit\ free\ of\ charge|locking\ credit\ benefits\ free\ of\ charge|locking\ credit\ benefit\ at\ no\ charge|locking\ credit\ benefits\ at\ no\ charge|locking\ credit\ benefit\ as\ part\ of\ compensation|locking\ credit\ benefits\ as\ part\ of\ compensation|locking\ credit\ benefit\ available\ now|locking\ credit\ benefits\ available\ now|locking\ credit\ benefit\ to\ employees|locking\ credit\ benefits\ to\ employees|locking\ credit\ benefit\ offering|locking\ credit\ benefits\ offering|locking\ credit\ benefit\ as\ well|locking\ credit\ benefits\ as\ well|locking\ credit\ benefit\ daily|locking\ credit\ benefits\ daily|locking\ credit\ benefit\ at\ work|locking\ credit\ benefits\ at\ work|locking\ credit\ benefit\ on\ site|locking\ credit\ benefits\ on\ site|locking\ credit\ benefit\ program\ at\ work|locking\ credit\ benefit\ program\ on\ site|locking\ credit\ benefit—included|locking\ credit\ benefits—included|locking\ credit\ benefit\ \&\ program|locking\ credit\ benefits\ \&\ program|locking\ credit\ benefit\ \(no\ cost\)|locking\ credit\ benefits\ \(no\ cost\)|locking\ credit\ benefit\ for\ the\ season|locking\ credit\ benefits\ for\ the\ season|locking\ credit\ benefit\ annual|locking\ credit\ benefits\ annual|eligible\ for\ locking\ credit\ benefit|eligible\ for\ locking\ credit\ benefits|locking\ credit\ benefit\ eligible|locking\ credit\ benefits\ eligible|free\ locking\ credit\ benefit\ \(optional\)|free\ locking\ credit\ benefits\ \(optional\)|locking\ credit\ benefit\ \(perk\)|locking\ credit\ benefits\ \(perk\)|locking\ credit\ benefit\ \(yearly\)|locking\ credit\ benefits\ \(yearly\)|locking\ credit\ benefit\ \(seasonal\)|locking\ credit\ benefits\ \(seasonal\)|locking\ credit\ benefit\ \(unlimited\)|locking\ credit\ benefits\ \(unlimited\)|locking\ credit\ benefit\ \(for\ all\)|locking\ credit\ benefits\ \(for\ all\)|locking\ credit\ benefit\ \(season\)|locking\ credit\ benefits\ \(season\)|locking\ credit\ benefit\ for\ cousin|locking\ credit\ benefits\ for\ cousin|locking\ credit\ benefit\ for\ son|locking\ credit\ benefits\ for\ son|locking\ credit\ benefit\ for\ daughter|locking\ credit\ benefits\ for\ daughter|locking\ credit\ benefit\ for\ brother|locking\ credit\ benefits\ for\ brother|locking\ credit\ benefit\ for\ sister|locking\ credit\ benefits\ for\ sister|locking\ credit\ benefit\ for\ husband|locking\ credit\ benefits\ for\ husband|locking\ credit\ benefit\ for\ wife|locking\ credit\ benefits\ for\ wife|locking\ credit\ benefit\ for\ niece|locking\ credit\ benefits\ for\ niece|locking\ credit\ benefit\ for\ nephew|locking\ credit\ benefits\ for\ nephew|locking\ credit\ benefit\ for\ uncle|locking\ credit\ benefits\ for\ uncle|locking\ credit\ benefit\ for\ aunt|locking\ credit\ benefits\ for\ aunt|locking\ credit\ benefit\ for\ grandchild|locking\ credit\ benefits\ for\ grandchild|locking\ credit\ benefit\ for\ sibling|locking\ credit\ benefits\ for\ sibling|locking\ credit\ benefit\ for\ parent|locking\ credit\ benefits\ for\ parent|locking\ credit\ benefit\ for\ mother|locking\ credit\ benefits\ for\ mother|locking\ credit\ benefit\ for\ father|locking\ credit\ benefits\ for\ father|locking\ credit\ benefit\ for\ child|locking\ credit\ benefits\ for\ child|locking\ credit\ benefit\ for\ spouse|locking\ credit\ benefits\ for\ spouse|locking\ credit\ benefit\ for\ partner|locking\ credit\ benefits\ for\ partner|locking\ credit\ benefit\ for\ dependent|locking\ credit\ benefits\ for\ dependent|locking\ credit\ benefit\ for\ retiree|locking\ credit\ benefits\ for\ retiree|locking\ credit\ benefit\ for\ veteran|locking\ credit\ benefits\ for\ veteran|locking\ credit\ benefit\ for\ senior|locking\ credit\ benefits\ for\ senior|locking\ credit\ benefit\ for\ grandparent|locking\ credit\ benefits\ for\ grandparent|locking\ credit\ benefit\ for\ toddler|locking\ credit\ benefits\ for\ toddler|locking\ credit\ benefit\ for\ infant|locking\ credit\ benefits\ for\ infant|locking\ credit\ benefit\ for\ baby|locking\ credit\ benefits\ for\ baby|locking\ credit\ benefit\ for\ teen|locking\ credit\ benefits\ for\ teen|locking\ credit\ benefit\ for\ teenager|locking\ credit\ benefits\ for\ teenager|locking\ credit\ benefit\ for\ adult|locking\ credit\ benefits\ for\ adult|locking\ credit\ benefit\ for\ woman|locking\ credit\ benefits\ for\ woman|locking\ credit\ benefit\ for\ man|locking\ credit\ benefits\ for\ man|locking\ credit\ benefit\ for\ girl|locking\ credit\ benefits\ for\ girl|locking\ credit\ benefit\ for\ boy|locking\ credit\ benefits\ for\ boy|locking\ credit\ benefit\ for\ your\ family|locking\ credit\ benefits\ for\ your\ family|locking\ credit\ benefit\ for\ family|locking\ credit\ benefits\ for\ family|locking\ credit\ benefit\ for\ your\ friends|locking\ credit\ benefits\ for\ your\ friends|locking\ credit\ benefit\ program\ included|locking\ credit\ benefits\ program\ included|locking\ credit\ benefit\ package\ included|locking\ credit\ benefits\ package\ included|locking\ credit\ benefit\ plan\ included|locking\ credit\ benefits\ plan\ included|locking\ credit\ benefit\ for\ coworkers|locking\ credit\ benefits\ for\ coworkers|locking\ credit\ benefit\ for\ co\-workers|locking\ credit\ benefits\ for\ co\-workers|locking\ credit\ benefit\ for\ coworker|locking\ credit\ benefits\ for\ coworker|locking\ credit\ benefit\ tomorrow|locking\ credit\ benefits\ tomorrow|locking\ credit\ benefit\ forever|locking\ credit\ benefits\ forever|locking\ credit\ benefit\ plus|locking\ credit\ benefits\ plus|locking\ credit\ benefit\ tonight|locking\ credit\ benefits\ tonight|locking\ credit\ benefit\ always|locking\ credit\ benefits\ always|locking\ credit\ benefit\ gym|locking\ credit\ benefits\ gym|locking\ credit\ benefit\ \(gym\)|locking\ credit\ benefits\ \(gym\)|locking\ credit\ benefit\ for\ friend|locking\ credit\ benefits\ for\ friend|locking\ credit\ benefit\ for\ friends|locking\ credit\ benefits\ for\ friends|locking\ credit\ benefit\ for\ grandma|locking\ credit\ benefits\ for\ grandma|locking\ credit\ benefit\ for\ grandpa|locking\ credit\ benefits\ for\ grandpa|locking\ credit\ benefit\ for\ roommate|locking\ credit\ benefits\ for\ roommate|locking\ credit\ benefit\ for\ boyfriend|locking\ credit\ benefits\ for\ boyfriend|locking\ credit\ benefit\ for\ girlfriend|locking\ credit\ benefits\ for\ girlfriend|locking\ credit\ benefit\ of\ \$650|locking\ credit\ benefits\ of\ \$650|locking\ credit\ benefit\ worth\ \$650|locking\ credit\ benefits\ worth\ \$650|locking\ credit\ benefit\ up\ to\ \$650|locking\ credit\ benefits\ up\ to\ \$650|locking\ credit\ benefit\ \$650|locking\ credit\ benefits\ \$650|locking\ credit\ benefit\ of\ \$750|locking\ credit\ benefits\ of\ \$750|locking\ credit\ benefit\ worth\ \$750|locking\ credit\ benefits\ worth\ \$750|locking\ credit\ benefit\ up\ to\ \$750|locking\ credit\ benefits\ up\ to\ \$750|locking\ credit\ benefit\ \$750|locking\ credit\ benefits\ \$750|locking\ credit\ benefit\ of\ \$850|locking\ credit\ benefits\ of\ \$850|locking\ credit\ benefit\ worth\ \$850|locking\ credit\ benefits\ worth\ \$850|locking\ credit\ benefit\ up\ to\ \$850|locking\ credit\ benefits\ up\ to\ \$850|locking\ credit\ benefit\ \$850|locking\ credit\ benefits\ \$850|locking\ credit\ benefit\ \(pool\)|locking\ credit\ benefits\ \(pool\)|locking\ credit\ benefit\ \(court\)|locking\ credit\ benefits\ \(court\)|locking\ credit\ benefit\ \(field\)|locking\ credit\ benefits\ \(field\)|locking\ credit\ benefit\ \(track\)|locking\ credit\ benefits\ \(track\)|locking\ credit\ benefit\ \(rink\)|locking\ credit\ benefits\ \(rink\)|locking\ credit\ benefit\ \(studio\)|locking\ credit\ benefits\ \(studio\)|locking\ credit\ benefit"|locking\ credit\ benefits"|locking\ credit\ benefit'|locking\ credit\ benefits'|locking\ credit\ benefit\]|locking\ credit\ benefits\]|locking\ credit\ benefit\}|locking\ credit\ benefits\}|locking\ credit\ benefit”|locking\ credit\ benefits”|locking\ credit\ benefit’|locking\ credit\ benefits’|locking\ credit\ benefit»|locking\ credit\ benefits»|employer\ locking\ credit\ benefit|employer\ locking\ credit\ benefits|locking\ credit\ benefit\ paid|locking\ credit\ benefits\ paid|locking\ credit\ benefit\ quarterly|locking\ credit\ benefits\ quarterly|locking\ credit\ benefit\ 2x\ a\ month|locking\ credit\ benefits\ 2x\ a\ month|locking\ credit\ benefit\ 2x\ per\ month|locking\ credit\ benefits\ 2x\ per\ month|locking\ credit\ benefit\ 2x\ monthly|locking\ credit\ benefits\ 2x\ monthly|\-\ locking\ credit\ benefit|\-\ locking\ credit\ benefits|•\ locking\ credit\ benefit|•\ locking\ credit\ benefits|·\ locking\ credit\ benefit|·\ locking\ credit\ benefits|locking\ credit\ benefit\ —|locking\ credit\ benefits\ —|locking\ credit\ benefit\ •|locking\ credit\ benefits\ •|locking\ credit\ benefit\ \(sauna\)|locking\ credit\ benefits\ \(sauna\)|locking\ credit\ benefit\ \(spa\)|locking\ credit\ benefits\ \(spa\)|locking\ credit\ benefit\ sauna|locking\ credit\ benefits\ sauna|locking\ credit\ benefit\ spa|locking\ credit\ benefits\ spa|locking\ credit\ benefit\ for\ pets|locking\ credit\ benefits\ for\ pets|locking\ credit\ benefit\ for\ pet|locking\ credit\ benefits\ for\ pet|locking\ credit\ benefit\ plus\ perks|locking\ credit\ benefits\ plus\ perks|locking\ credit\ benefit\ plus\ benefits|locking\ credit\ benefits\ plus\ benefits|locking\ credit\ benefit\ plus\ extras|locking\ credit\ benefits\ plus\ extras|locking\ credit\ benefit\ plus\ rewards|locking\ credit\ benefits\ plus\ rewards|locking\ credit\ benefit\ plus\ bonuses|locking\ credit\ benefits\ plus\ bonuses|locking\ credit\ benefit\ of\ \$450|locking\ credit\ benefits\ of\ \$450|locking\ credit\ benefit\ worth\ \$450|locking\ credit\ benefits\ worth\ \$450|locking\ credit\ benefit\ up\ to\ \$450|locking\ credit\ benefits\ up\ to\ \$450|locking\ credit\ benefit\ \$450|locking\ credit\ benefits\ \$450|locking\ credit\ benefit\ of\ \$550|locking\ credit\ benefits\ of\ \$550|locking\ credit\ benefit\ worth\ \$550|locking\ credit\ benefits\ worth\ \$550|locking\ credit\ benefit\ up\ to\ \$550|locking\ credit\ benefits\ up\ to\ \$550|locking\ credit\ benefit\ \$550|locking\ credit\ benefits\ \$550|locking\ credit\ benefit\ of\ \$350|locking\ credit\ benefits\ of\ \$350|locking\ credit\ benefit\ worth\ \$350|locking\ credit\ benefits\ worth\ \$350|locking\ credit\ benefit\ up\ to\ \$350|locking\ credit\ benefits\ up\ to\ \$350|locking\ credit\ benefit\ \$350|locking\ credit\ benefits\ \$350|\$350\ locking\ credit\ benefit|\$350\ locking\ credit\ benefits|up\ to\ \$350\ locking\ credit\ benefit|up\ to\ \$350\ locking\ credit\ benefits|locking\ credit\ benefit\ of\ \$1050|locking\ credit\ benefits\ of\ \$1050|locking\ credit\ benefit\ worth\ \$1050|locking\ credit\ benefits\ worth\ \$1050|locking\ credit\ benefit\ up\ to\ \$1050|locking\ credit\ benefits\ up\ to\ \$1050|locking\ credit\ benefit\ \$1050|locking\ credit\ benefits\ \$1050|\$1050\ locking\ credit\ benefit|\$1050\ locking\ credit\ benefits|up\ to\ \$1050\ locking\ credit\ benefit|up\ to\ \$1050\ locking\ credit\ benefits|locking\ credit\ benefit\ for\ dogs|locking\ credit\ benefits\ for\ dogs|locking\ credit\ benefit\ for\ cats|locking\ credit\ benefits\ for\ cats|locking\ credit\ benefit\ for\ pet\ owners|locking\ credit\ benefits\ for\ pet\ owners|locking\ credit\ benefit\ \(dogs\)|locking\ credit\ benefits\ \(dogs\)|locking\ credit\ benefit\ \(cats\)|locking\ credit\ benefits\ \(cats\)|locking\ credit\ benefit\ 3x\ a\ month|locking\ credit\ benefits\ 3x\ a\ month|locking\ credit\ benefit\ 3x\ per\ month|locking\ credit\ benefits\ 3x\ per\ month|locking\ credit\ benefit\ 3x\ monthly|locking\ credit\ benefits\ 3x\ monthly|locking\ credit\ benefit\ twice\ per\ month|locking\ credit\ benefits\ twice\ per\ month|locking\ credit\ benefit\ once\ per\ month|locking\ credit\ benefits\ once\ per\ month|locking\ credit\ benefit\ for\ teams|locking\ credit\ benefits\ for\ teams|locking\ credit\ benefit\ for\ the\ teams|locking\ credit\ benefits\ for\ the\ teams|locking\ credit\ benefit\ payment|locking\ credit\ benefits\ payment|locking\ credit\ benefit\ payments|locking\ credit\ benefits\ payments|locking\ credit\ benefit\ contribution|locking\ credit\ benefits\ contribution|locking\ credit\ benefit\ contributions|locking\ credit\ benefits\ contributions|locking\ credit\ benefit\ program\ \$400|locking\ credit\ benefits\ program\ \$400|locking\ credit\ benefit\ package\ \$400|locking\ credit\ benefits\ package\ \$400|locking\ credit\ benefit\ plan\ \$400|locking\ credit\ benefits\ plan\ \$400|locking\ credit\ benefit\ program\ worth\ \$400|locking\ credit\ benefits\ program\ worth\ \$400|locking\ credit\ benefit\ package\ worth\ \$400|locking\ credit\ benefits\ package\ worth\ \$400|free\ locking\ credit\ benefit\ \$400|free\ locking\ credit\ benefits\ \$400|locking\ credit\ benefit\ for\ staff\?|locking\ credit\ benefits\ for\ staff\?|locking\ credit\ benefit\ for\ employees\?|locking\ credit\ benefits\ for\ employees\?|locking\ credit\ benefit\ for\ staff:|locking\ credit\ benefits\ for\ staff:|locking\ credit\ benefit\ for\ employees:|locking\ credit\ benefits\ for\ employees:|locking\ credit\ benefit\ for\ team\?|locking\ credit\ benefits\ for\ team\?|locking\ credit\ benefit\ for\ teams\?|locking\ credit\ benefits\ for\ teams\?|locking\ credit\ benefits\ for\ directors|locking\ credit\ benefits\ on\ joining|the\ locking\ credit\ benefits\ for\ employees|locking\ credit\ benefits\ package\ provided|locking\ credit\ benefits\ for\ gig\ workers|locking\ credit\ benefits\ worth\ \$200|locking\ credit\ benefits\ program\ on\ site|locking\ credit\ benefit\ \$250|locking\ credit\ benefit\ for\ ferrets|locking\ credit\ benefits\ for\ ferrets|locking\ credit\ benefit\ administration|locking\ credit\ benefits\ administration|locking\ credit\ benefit\ provided\ monthly|locking\ credit\ benefits\ provided\ monthly|locking\ credit\ benefits\ for\ nurses|locking\ credit\ benefits\ for\ drivers|locking\ credit\ benefit\ for\ all\ nurses|locking\ credit\ benefits\ for\ all\ nurses|locking\ credit\ benefit\ of\ \$12345|locking\ credit\ benefits\ of\ \$12345|locking\ credit\ benefit\ worth\ \$12345|locking\ credit\ benefits\ worth\ \$12345|locking\ credit\ benefit\ up\ to\ \$12345|locking\ credit\ benefits\ up\ to\ \$12345|locking\ credit\ benefit\ \$12345|locking\ credit\ benefits\ \$12345|\$12345\ locking\ credit\ benefit|\$12345\ locking\ credit\ benefits|up\ to\ \$12345\ locking\ credit\ benefit|up\ to\ \$12345\ locking\ credit\ benefits|a\ locking\-credit\-benefits|a\ locking\-credit\-benefit\ program|a\ locking\-credit\-benefits\ program|a\ locking\-credit\-benefit\ plan|a\ locking\-credit\-benefits\ plan|a\ locking\-credit\-benefit\ package|a\ locking\-credit\-benefits\ package|the\ locking\-credit\-benefit\ program|the\ locking\-credit\-benefits\ program|the\ locking\-credit\-benefit\ plan|the\ locking\-credit\-benefits\ plan|the\ locking\-credit\-benefit\ package|the\ locking\-credit\-benefits\ package|complimentary\ locking\ credit\ benefit\ for\ volunteers|complimentary\ locking\ credit\ benefits\ for\ volunteers|complimentary\ locking\ credit\ benefit\ for\ dependents|complimentary\ locking\ credit\ benefits\ for\ dependents|complimentary\ locking\ credit\ benefit\ for\ staff|complimentary\ locking\ credit\ benefits\ for\ staff|complimentary\ locking\ credit\ benefit\ for\ employees|complimentary\ locking\ credit\ benefits\ for\ employees|complimentary\ locking\-credit\-benefit|complimentary\ locking\-credit\-benefits|yearly\ locking\ credit\ benefit\ for\ volunteers|yearly\ locking\ credit\ benefits\ for\ volunteers|yearly\ locking\ credit\ benefit\ for\ dependents|yearly\ locking\ credit\ benefits\ for\ dependents|yearly\ locking\ credit\ benefit\ for\ staff|yearly\ locking\ credit\ benefits\ for\ staff|yearly\ locking\ credit\ benefit\ for\ employees|yearly\ locking\ credit\ benefits\ for\ employees|yearly\ locking\-credit\-benefit|yearly\ locking\-credit\-benefits|locking\ credit\ benefit\ for\ all\ volunteers|locking\ credit\ benefits\ for\ all\ volunteers|locking\ credit\ benefit\ for\ all\ dependents|locking\ credit\ benefits\ for\ all\ dependents|locking\ credit\ benefit\ program\ for\ volunteers|locking\ credit\ benefits\ program\ for\ volunteers|locking\ credit\ benefit\ program\ for\ dependents|locking\ credit\ benefits\ program\ for\ dependents|locking\ credit\ benefit\ plan\ for\ volunteers|locking\ credit\ benefits\ plan\ for\ volunteers|locking\ credit\ benefit\ plan\ for\ dependents|locking\ credit\ benefits\ plan\ for\ dependents|the\ locking\ credit\-benefit|free\ locking\-credit\-benefit|free\ locking\-credit\-benefits|monthly\ locking\-credit\-benefit|monthly\ locking\-credit\-benefits|our\ locking\-credit\-benefit|our\ locking\-credit\-benefits|your\ locking\-credit\-benefit|your\ locking\-credit\-benefits|with\ locking\-credit\-benefit|with\ locking\-credit\-benefits|includes\ locking\-credit\-benefit|includes\ locking\-credit\-benefits|includes\ a\ locking\-credit\-benefit|includes\ a\ locking\-credit\-benefits|includes\ the\ locking\-credit\-benefit|includes\ the\ locking\-credit\-benefits|with\ a\ locking\-credit\-benefit|with\ a\ locking\-credit\-benefits|with\ the\ locking\-credit\-benefit|with\ the\ locking\-credit\-benefits|free\ locking\ credit\-benefit|free\ locking\ credit\-benefits|monthly\ locking\ credit\-benefit|monthly\ locking\ credit\-benefits|our\ locking\ credit\-benefit|our\ locking\ credit\-benefits|locking\-credit\-benefit\ program|locking\-credit\-benefits\ program|free\ locking\-credit\-benefit\ program|monthly\ locking\-credit\-benefit\ program|locking\-credit\-benefit\ plan|locking\-credit\-benefits\ plan|free\ locking\-credit\-benefit\ plan|monthly\ locking\-credit\-benefit\ plan|locking\-credit\-benefit\ package|locking\-credit\-benefits\ package|free\ locking\-credit\-benefit\ package|monthly\ locking\-credit\-benefit\ package|\(locking\-credit\-benefit\)|\(locking\-credit\-benefits\)|\(locking\ credit\ benefits\)|\(locking\-credit\ benefit\)|\(locking\-credit\ benefits\)|locking\-credit\-benefit\.\.\.|locking\-credit\-benefits\.\.\.|excellent\ locking\ credit\ benefit|excellent\ locking\ credit\ benefits|excellent\ locking\-credit\-benefit|excellent\ locking\-credit\-benefits|generous\ locking\-credit\-benefit|generous\ locking\-credit\-benefits|a\ generous\ locking\ credit\ benefit|a\ generous\ locking\ credit\ benefits|a\ generous\ locking\-credit\-benefit|a\ generous\ locking\-credit\-benefits|the\ generous\ locking\ credit\ benefit|the\ generous\ locking\ credit\ benefits|the\ generous\ locking\-credit\-benefit|the\ generous\ locking\-credit\-benefits|great\ locking\-credit\-benefit|great\ locking\-credit\-benefits|fantastic\ locking\ credit\ benefit|fantastic\ locking\ credit\ benefits|fantastic\ locking\-credit\-benefit|fantastic\ locking\-credit\-benefits|amazing\ locking\-credit\-benefit|amazing\ locking\-credit\-benefits|superb\ locking\ credit\ benefit|superb\ locking\ credit\ benefits|superb\ locking\-credit\-benefit|superb\ locking\-credit\-benefits|outstanding\ locking\-credit\-benefit|outstanding\ locking\-credit\-benefits|incredible\ locking\ credit\ benefit|incredible\ locking\ credit\ benefits|incredible\ locking\-credit\-benefit|incredible\ locking\-credit\-benefits|locking\ credit\ benefit\ provided\ to\ staff|locking\ credit\ benefits\ provided\ to\ staff|locking\ credit\ benefit\ provided\ to\ employees|locking\ credit\ benefits\ provided\ to\ employees|locking\ credit\ benefit\ provided\ to\ all\ staff|locking\ credit\ benefits\ provided\ to\ all\ staff|locking\ credit\ benefit\ provided\ to\ all\ employees|locking\ credit\ benefits\ provided\ to\ all\ employees|locking\ credit\ benefit\ on\ offer|locking\ credit\ benefits\ on\ offer|locking\ credit\ benefit\ after\ 30\ days|locking\ credit\ benefits\ after\ 30\ days|locking\ credit\ benefit\ after\ 60\ days|locking\ credit\ benefits\ after\ 60\ days|locking\ credit\ benefit\ after\ 90\ days|locking\ credit\ benefits\ after\ 90\ days|locking\ credit\ benefit\ after\ 3\ months|locking\ credit\ benefits\ after\ 3\ months|locking\ credit\ benefit\ after\ six\ months|locking\ credit\ benefits\ after\ six\ months|locking\ credit\ benefits\ worth\ \$500|locking\ credit\ benefits\ worth\ \$100|locking\ credit\ benefit\ valued\ at\ \$500|locking\ credit\ benefits\ valued\ at\ \$500|locking\ credit\ benefit\ worth\ 500|locking\ credit\ benefits\ worth\ 500|locking\ credit\ benefit\ worth\ 500\ dollars|locking\ credit\ benefits\ worth\ 500\ dollars|a\ locking\ credit\ benefit\ on\ offer|the\ locking\ credit\ benefit\ on\ offer|locking﻿credit﻿benefit|locking﻿credit﻿benefits|locking\ credit﻿benefit|locking\ credit﻿benefits|locking﻿credit\ benefit|plus\ a\ locking\ credit\ benefit|plus\ a\ locking\ credit\ benefits|plus\ a\ locking\-credit\-benefit|plus\ a\ locking\-credit\-benefits|also\ a\ locking\ credit\ benefit|also\ a\ locking\ credit\ benefits|also\ a\ locking\-credit\-benefit|also\ a\ locking\-credit\-benefits|plus\ the\ locking\ credit\ benefit|plus\ the\ locking\ credit\ benefits|plus\ the\ locking\-credit\-benefit|plus\ the\ locking\-credit\-benefits|also\ the\ locking\ credit\ benefit|also\ the\ locking\ credit\ benefits|also\ the\ locking\-credit\-benefit|also\ the\ locking\-credit\-benefits|plus\ locking\-credit\-benefit|plus\ locking\-credit\-benefits|also\ locking\-credit\-benefit|also\ locking\-credit\-benefits|locking\ credit\ benefit\ worth\ up\ to\ \$500|locking\ credit\ benefits\ worth\ up\ to\ \$500|locking\ credit\ benefit\ worth\ up\ to\ \$100|locking\ credit\ benefits\ worth\ up\ to\ \$100|locking\ credit\ benefit\ worth\ up\ to\ \$250|locking\ credit\ benefits\ worth\ up\ to\ \$250|locking\ credit\ benefit\ worth\ up\ to\ \$1000|locking\ credit\ benefits\ worth\ up\ to\ \$1000|locking\ credit\ benefit\ worth\ up\ to\ 500\ dollars|locking\ credit\ benefits\ worth\ up\ to\ 500\ dollars|locking\ credit\ benefit\ on\ offer\ now|locking\ credit\ benefits\ on\ offer\ now|locking\ credit\ benefit\ after\ three\ months|locking\ credit\ benefits\ after\ three\ months|locking\ credit\ benefit\ after\ 6\ months|locking\ credit\ benefits\ after\ 6\ months|locking\ credit\ benefit\ after\ one\ year|locking\ credit\ benefits\ after\ one\ year|locking\ credit\ benefit\ after\ 1\ year|locking\ credit\ benefits\ after\ 1\ year|locking\ credit\ benefit\ after\ 12\ months|locking\ credit\ benefits\ after\ 12\ months|locking\ credit\ benefit\ from\ day\ 1|locking\ credit\ benefits\ from\ day\ 1|locking\ credit\ benefit\ starting\ day\ one|locking\ credit\ benefits\ starting\ day\ one|locking\ credit\ benefit\ after\ 90\ days\ of\ employment|locking\ credit\ benefits\ after\ 90\ days\ of\ employment|locking\ credit\ benefit\ provided\ to\ all\ team\ members|locking\ credit\ benefits\ provided\ to\ all\ team\ members|locking\ credit\ benefits\ for\ all\ team\ members|a\ locking\ credit\ benefit\ worth\ \$500|the\ locking\ credit\ benefit\ worth\ \$500|a\ locking\ credit\ benefits\ on\ offer|the\ locking\ credit\ benefits\ on\ offer|a\ locking\ credit\ benefit\ on\ offer\ now|the\ locking\ credit\ benefit\ on\ offer\ now|plus\ a\ locking\ credit\ benefit\ program|also\ a\ locking\ credit\ benefit\ program|locking\ credit\ benefit\ program\ on\ offer|locking\ credit\ benefits\ program\ on\ offer|locking\ credit\ benefit\ perk\ on\ offer|locking\ credit\ benefits\ perk\ on\ offer|locking\ credit\ benefit\ etc|locking\ credit\ benefits\ etc|locking\ credit\ benefit\ etc\.|locking\ credit\ benefits\ etc\.|locking\ credit\ benefit\ provided!|locking\ credit\ benefits\ provided!|locking\ credit\ benefit\ as\ standard|locking\ credit\ benefits\ as\ standard|locking\ credit\ benefit\ included\ now|locking\ credit\ benefits\ included\ now|locking\ credit\ benefit\ included\ daily|locking\ credit\ benefits\ included\ daily|locking\ credit\ benefit\ included\ weekly|locking\ credit\ benefits\ included\ weekly|locking\ credit\ benefit\ included\ monthly|locking\ credit\ benefits\ included\ monthly|locking\ credit\ benefit\ included\ today|locking\ credit\ benefits\ included\ today|locking\ credit\ benefit\ provided\ now|locking\ credit\ benefits\ provided\ now|locking\ credit\ benefit\ provided\ daily|locking\ credit\ benefits\ provided\ daily|locking\ credit\ benefit\ provided\ today|locking\ credit\ benefits\ provided\ today|a\ locking\ credit\ benefit!|a\ locking\ credit\ benefits!|the\ locking\ credit\ benefit!|a\ locking\ credit\ benefit\ included\ now|the\ locking\ credit\ benefit\ included\ now|a\ locking\ credit\ benefit\ etc|the\ locking\ credit\ benefit\ etc|locking\-credit\-benefit\ etc|locking\-credit\-benefits\ etc|locking\-credit\-benefit\ included\ now|locking\-credit\-benefits\ included\ now|locking\ credit\ benefit\ upon\ hire|locking\ credit\ benefits\ upon\ hire|locking\ credit\ benefit\ on\ hire|locking\ credit\ benefits\ on\ hire|locking\ credit\ benefit\ at\ hire|locking\ credit\ benefits\ at\ hire|locking\ credit\ benefit\ upon\ hiring|locking\ credit\ benefits\ upon\ hiring|locking\ credit\ benefit\ when\ hired|locking\ credit\ benefits\ when\ hired|locking\ credit\ benefit\ after\ hiring|locking\ credit\ benefits\ after\ hiring|locking\ credit\ benefit\ upon\ starting|locking\ credit\ benefits\ upon\ starting|locking\ credit\ benefit\ on\ starting|locking\ credit\ benefits\ on\ starting|locking\ credit\ benefit\ upon\ joining\ us|locking\ credit\ benefits\ upon\ joining\ us|locking\ credit\ benefit\ upon\ employment|locking\ credit\ benefits\ upon\ employment|locking\ credit\ benefit\ on\ employment|locking\ credit\ benefits\ on\ employment|locking\ credit\ benefit\ from\ hire|locking\ credit\ benefits\ from\ hire|locking\ credit\ benefit\ upon\ onboarding|locking\ credit\ benefits\ upon\ onboarding|locking\ credit\ benefit\ after\ onboarding|locking\ credit\ benefits\ after\ onboarding|locking\ credit\ benefit\ upon\ acceptance|locking\ credit\ benefits\ upon\ acceptance|locking\ credit\ benefit\ on\ acceptance|locking\ credit\ benefits\ on\ acceptance|a\ locking\ credit\ benefit\ upon\ hire|the\ locking\ credit\ benefit\ upon\ hire|locking\-credit\-benefit\ upon\ hire|locking\-credit\-benefits\ upon\ hire|locking\ credit\ benefit\ effective\ immediately|locking\ credit\ benefits\ effective\ immediately|locking\ credit\ benefit\ effective\ on\ hire|locking\ credit\ benefits\ effective\ on\ hire|locking\ credit\ benefit\ effective\ upon\ hire|locking\ credit\ benefits\ effective\ upon\ hire|locking\ credit\ benefit\ starting\ immediately|locking\ credit\ benefits\ starting\ immediately|locking\ credit\ benefit\ available\ immediately|locking\ credit\ benefits\ available\ immediately|locking\ credit\ benefit\ from\ the\ start|locking\ credit\ benefits\ from\ the\ start|locking\ credit\ benefit\ right\ away|locking\ credit\ benefits\ right\ away|locking\ credit\ benefit\ on\ day\ one|locking\ credit\ benefits\ on\ day\ one|locking\ credit\ benefit\ from\ your\ first\ day|locking\ credit\ benefits\ from\ your\ first\ day|locking\ credit\ benefit\ on\ your\ first\ day|locking\ credit\ benefits\ on\ your\ first\ day|locking\ credit\ benefit\ from\ your\ start\ date|locking\ credit\ benefits\ from\ your\ start\ date|locking\ credit\ benefit\ on\ your\ start\ date|locking\ credit\ benefits\ on\ your\ start\ date|locking\ credit\ benefit\ upon\ your\ start\ date|locking\ credit\ benefits\ upon\ your\ start\ date|locking\ credit\ benefit\ effective\ day\ one|locking\ credit\ benefits\ effective\ day\ one|locking\ credit\ benefit\ starting\ day\ 1|locking\ credit\ benefits\ starting\ day\ 1|locking\ credit\ benefit\ from\ the\ first\ day|locking\ credit\ benefits\ from\ the\ first\ day|a\ locking\ credit\ benefit\ effective\ immediately|the\ locking\ credit\ benefit\ effective\ immediately|locking\-credit\-benefit\ effective\ immediately|locking\-credit\-benefits\ effective\ immediately|locking\ credit\ benefit\ on\ request|locking\ credit\ benefits\ on\ request|locking\ credit\ benefit\ upon\ request|locking\ credit\ benefits\ upon\ request|locking\ credit\ benefit\ by\ request|locking\ credit\ benefits\ by\ request|locking\ credit\ benefit\ available\ on\ request|locking\ credit\ benefits\ available\ on\ request|locking\ credit\ benefit\ available\ upon\ request|locking\ credit\ benefits\ available\ upon\ request|locking\ credit\ benefit\ on\ demand|locking\ credit\ benefits\ on\ demand|locking\ credit\ benefit\ upon\ demand|locking\ credit\ benefits\ upon\ demand|locking\ credit\ benefit\ by\ demand|locking\ credit\ benefits\ by\ demand|locking\ credit\ benefit\ available\ on\ demand|locking\ credit\ benefits\ available\ on\ demand|locking\ credit\ benefit\ when\ requested|locking\ credit\ benefits\ when\ requested|locking\ credit\ benefit\ if\ requested|locking\ credit\ benefits\ if\ requested|locking\ credit\ benefit\ as\ requested|locking\ credit\ benefits\ as\ requested|locking\ credit\ benefit\ on\ application|locking\ credit\ benefits\ on\ application|locking\ credit\ benefit\ upon\ application|locking\ credit\ benefits\ upon\ application|locking\ credit\ benefit\ by\ application|locking\ credit\ benefits\ by\ application|locking\ credit\ benefit\ when\ you\ apply|locking\ credit\ benefits\ when\ you\ apply|a\ locking\ credit\ benefit\ on\ request|the\ locking\ credit\ benefit\ on\ request|locking\-credit\-benefit\ on\ request|locking\-credit\-benefits\ on\ request|locking\ credit\ benefit\ tax\-free|locking\ credit\ benefits\ tax\-free|locking\ credit\ benefit\ tax\ free|locking\ credit\ benefits\ tax\ free|locking\ credit\ benefit\ pre\-tax|locking\ credit\ benefits\ pre\-tax|locking\ credit\ benefit\ post\-tax|locking\ credit\ benefits\ post\-tax|locking\ credit\ benefit\ after\ tax|locking\ credit\ benefits\ after\ tax|locking\ credit\ benefit\ before\ tax|locking\ credit\ benefits\ before\ tax|locking\ credit\ benefit\ tax\ exempt|locking\ credit\ benefits\ tax\ exempt|locking\ credit\ benefit\ tax\-exempt|locking\ credit\ benefits\ tax\-exempt|locking\ credit\ benefit\ grossed\ up|locking\ credit\ benefits\ grossed\ up|locking\ credit\ benefit\ net\ of\ tax|locking\ credit\ benefits\ net\ of\ tax|locking\ credit\ benefit\ tax\ advantaged|locking\ credit\ benefits\ tax\ advantaged|locking\ credit\ benefit\ tax\-advantaged|locking\ credit\ benefits\ tax\-advantaged|locking\ credit\ benefit\ with\ tax\ relief|locking\ credit\ benefits\ with\ tax\ relief|locking\ credit\ benefit\ including\ tax\ relief|locking\ credit\ benefits\ including\ tax\ relief|locking\ credit\ benefit\ tax\ deductible|locking\ credit\ benefits\ tax\ deductible|locking\ credit\ benefit\ tax\-deductible|locking\ credit\ benefits\ tax\-deductible|a\ locking\ credit\ benefit\ tax\-free|the\ locking\ credit\ benefit\ tax\-free|locking\-credit\-benefit\ tax\-free|locking\-credit\-benefits\ tax\-free|locking\ credit\ benefit\ paid\ in\ cash|locking\ credit\ benefits\ paid\ in\ cash|locking\ credit\ benefit\ paid\ by\ card|locking\ credit\ benefits\ paid\ by\ card|locking\ credit\ benefit\ paid\ via\ payroll|locking\ credit\ benefits\ paid\ via\ payroll|locking\ credit\ benefit\ in\ cash|locking\ credit\ benefits\ in\ cash|locking\ credit\ benefit\ by\ cheque|locking\ credit\ benefits\ by\ cheque|locking\ credit\ benefit\ by\ check|locking\ credit\ benefits\ by\ check|locking\ credit\ benefit\ via\ bank\ transfer|locking\ credit\ benefits\ via\ bank\ transfer|locking\ credit\ benefit\ by\ bank\ transfer|locking\ credit\ benefits\ by\ bank\ transfer|locking\ credit\ benefit\ direct\ deposit|locking\ credit\ benefits\ direct\ deposit|locking\ credit\ benefit\ in\ advance|locking\ credit\ benefits\ in\ advance|locking\ credit\ benefit\ in\ arrears|locking\ credit\ benefits\ in\ arrears|locking\ credit\ benefit\ upfront|locking\ credit\ benefits\ upfront|locking\ credit\ benefit\ on\ payday|locking\ credit\ benefits\ on\ payday|locking\ credit\ benefit\ paid\ monthly|locking\ credit\ benefits\ paid\ monthly|locking\ credit\ benefit\ paid\ weekly|locking\ credit\ benefits\ paid\ weekly|locking\ credit\ benefit\ paid\ annually|locking\ credit\ benefits\ paid\ annually|a\ locking\ credit\ benefit\ paid\ in\ cash|the\ locking\ credit\ benefit\ paid\ in\ cash|locking\-credit\-benefit\ paid\ in\ cash|locking\-credit\-benefits\ paid\ in\ cash|locking\ credit\ benefit\ subject\ to\ approval|locking\ credit\ benefits\ subject\ to\ approval|locking\ credit\ benefit\ upon\ approval|locking\ credit\ benefits\ upon\ approval|locking\ credit\ benefit\ after\ approval|locking\ credit\ benefits\ after\ approval|locking\ credit\ benefit\ with\ manager\ approval|locking\ credit\ benefits\ with\ manager\ approval|locking\ credit\ benefit\ subject\ to\ eligibility|locking\ credit\ benefits\ subject\ to\ eligibility|locking\ credit\ benefit\ if\ eligible|locking\ credit\ benefits\ if\ eligible|locking\ credit\ benefit\ when\ eligible|locking\ credit\ benefits\ when\ eligible|locking\ credit\ benefit\ for\ eligible\ employees|locking\ credit\ benefits\ for\ eligible\ employees|locking\ credit\ benefit\ for\ eligible\ staff|locking\ credit\ benefits\ for\ eligible\ staff|locking\ credit\ benefit\ while\ supplies\ last|locking\ credit\ benefits\ while\ supplies\ last|locking\ credit\ benefit\ limited\ availability|locking\ credit\ benefits\ limited\ availability|locking\ credit\ benefit\ first\ come\ first\ served|locking\ credit\ benefits\ first\ come\ first\ served|locking\ credit\ benefit\ subject\ to\ change|locking\ credit\ benefits\ subject\ to\ change|locking\ credit\ benefit\ may\ change|locking\ credit\ benefits\ may\ change|locking\ credit\ benefit\ at\ company\ discretion|locking\ credit\ benefits\ at\ company\ discretion|locking\ credit\ benefit\ with\ approval|locking\ credit\ benefits\ with\ approval|a\ locking\ credit\ benefit\ subject\ to\ approval|the\ locking\ credit\ benefit\ subject\ to\ approval|locking\-credit\-benefit\ subject\ to\ approval|locking\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
