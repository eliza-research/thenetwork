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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:washers\ ticket\ benefit|washers\ ticket\ benefit\ program|washers\ ticket\ provided\ benefit|washers\ ticket\ allowance\ benefit|washers\ ticket\ stipend\ benefit|washers\ ticket\ coverage\ benefit|washers\ ticket\ perk\ benefit\ program|washers\ ticket\ access\ benefit\ program|washers\ ticket\ benefit\ provided|employee\ washers\ ticket\ benefit|washers\ ticket\ benefit\ program\ provided|washers\ ticket\ benefits|washers\ ticket\ benefit\ included|washers\ ticket\ benefit\ package|includes\ washers\ ticket\ benefit|free\ washers\ ticket\ benefit|washers\ ticket\ benefit\-program|washers\-ticket\ benefit\-program|washers\ ticket\ benefit\ plan|washers\ ticket\ benefit\ offered|washers\ ticket\ benefits\ program|washers\ ticket\-benefit|washers\-ticket\ benefit|washers\-ticket\-benefit|washers\ ticket\-benefit\ program|washers\ ticket\ benefits\ package|employee\ washers\ ticket\ benefits|washers\ ticket\ benefits\ included|washers\-ticket\ benefits|washers\ ticket\ benefits\ plan|washers\ ticket\ benefits\ offered|includes\ washers\ ticket\ benefits|free\ washers\ ticket\ benefits|a\ washers\ ticket\ benefit|the\ washers\ ticket\ benefit|\(washers\ ticket\ benefit\)|washers\ ticket\ benefit\?|washers\ ticket\ benefit:|washers\ ticket\ benefits\ program\ provided|washers–ticket\ benefit|a\ washers\ ticket\ benefits|the\ washers\ ticket\ benefits|free\ washers\ ticket\ benefits\ program|includes\ washers\ ticket\ benefit\ program|free\ washers\ ticket\ benefit\ program|washers\ ticket\ benefit\ available|washers\ ticket\ benefits\ available|employee\ washers\ ticket\ benefits\ program|our\ washers\ ticket\ benefit|with\ washers\ ticket\ benefit|washers\ ticket–benefit|washers\ ticket\ benefit\ for\ employees|washers\ ticket\ benefits\ for\ employees|washers\ ticket\ benefit\ for\ all\ employees|washers\ ticket\ benefit\ for\ staff|washers\ ticket\ benefits\ for\ staff|washers\ ticket\ benefit\ for\ all\ staff|washers\ ticket\ benefits\ for\ all\ staff|washers—ticket\ benefit|washers\ ticket—benefit|washers—ticket\ benefits|washers\ ticket—benefits|washers–ticket\ benefits|washers\ ticket–benefits|washers\ ticket\-benefits|washers\-ticket\-benefits|washers\ ticket\-benefits\ program|washers\-ticket\ benefits\ program|washers\ ticket\ benefits\ for\ all\ employees|washers\-ticket\ benefit\ program|washers\-ticket\ benefit\ plan|washers\-ticket\ benefits\ plan|washers\ ticket\ benefit\ programs|washers\ ticket\ benefits\ programs|washers\ ticket\ benefits\-program|washers–ticket\ benefit\ program|washers—ticket\ benefit\ program|a\ washers\ ticket\ benefit\ program|the\ washers\ ticket\ benefit\ program|a\ washers\ ticket\ benefits\ program|washers–ticket–benefit|washers–ticket–benefits|washers—ticket—benefit|washers\ ticket\ benefit\ for\ team|washers\ ticket\ benefits\ for\ team|washers\ ticket\ benefit\ for\ the\ team|washers\ ticket\ benefits\ for\ the\ team|including\ washers\ ticket\ benefit|including\ washers\ ticket\ benefits|includes\ a\ washers\ ticket\ benefit|includes\ the\ washers\ ticket\ benefit|including\ a\ washers\ ticket\ benefit|including\ the\ washers\ ticket\ benefit|your\ washers\ ticket\ benefit|washers\ ticket\ benefit\ packages|washers\ ticket\ benefit\ plans|washers\ ticket\ benefits\ packages|washers\ ticket\ benefits\ plans|washers\ ticket\ benefit\ for\ everyone|washers\ ticket\ benefits\ for\ everyone|washers\ ticket\ benefit\ for\ members|washers\ ticket\ benefit\ for\ workers|washers—ticket—benefits|washers\ ticket\ benefit\ for\ team\ members|washers\ ticket\ benefits\ for\ team\ members|washers\ ticket\ benefit\ for\ colleagues|washers\ ticket\ benefits\ for\ colleagues|washers\ ticket\ benefit\ for\ teammates|washers\ ticket\ benefits\ for\ teammates|washers\ ticket\ benefits\ for\ workers|washers\ ticket\ benefit\ for\ all\ workers|washers\ ticket\ benefit\ for\ personnel|washers\ ticket\ benefits\ for\ personnel|washers\ ticket\ benefits\ for\ all\ workers|washers\ ticket\ benefit\ for\ all\ teammates|washers\ ticket\ benefit\ for\ all\ personnel|washers\ ticket\ benefits\ for\ all\ members|washers\ ticket\ benefit\ for\ all\ members|washers\ ticket\ benefit\ program\ for\ employees|washers\ ticket\ benefits\ program\ for\ employees|washers\ ticket\ benefit\ plan\ for\ staff|washers\ ticket\ benefits\ plan\ for\ staff|washers\ ticket\ benefit\ program\ for\ staff|washers\ ticket\ benefit\ plan\ for\ employees|washers\ ticket\ benefits\ program\ for\ staff|washers\ ticket\ benefits\ plan\ for\ employees|washers\ ticket\ benefit\ for\ our\ staff|washers\ ticket\ benefits\ for\ our\ staff|washers\ ticket\ benefit\ for\ our\ team|washers\ ticket\ benefits\ for\ our\ team|washers\ ticket\ benefit\ for\ our\ employees|employee\ washers\ ticket\ benefit\ program|employee\ washers\ ticket\ benefit\ plan|employees\ washers\ ticket\ benefit\ program|staff\ washers\ ticket\ benefit\ program|monthly\ washers\ ticket\ benefit|monthly\ washers\ ticket\ benefits|monthly\ washers\ ticket\ benefit\ program|monthly\ washers\ ticket\ benefits\ program|monthly\ washers\ ticket\ benefit\ plan|monthly\ washers\ ticket\ benefits\ plan|free\ washers\ ticket\ benefit\ plan|free\ washers\ ticket\ benefits\ plan|washers\ ticket\ benefit\ plan\ provided|washers\ ticket\ benefits\ plan\ provided|washers\ ticket\ benefit\ package\ provided|our\ washers\ ticket\ benefits|washers\-ticket\ benefit\ for\ staff|washers\-ticket\ benefits\ for\ staff|washers\-ticket\ benefit\ for\ employees|washers\-ticket\ benefit\ for\ team|washers\-ticket\ benefit\ for\ all\ employees|washers\-ticket\ benefit\ for\ all\ staff|washers\ ticket\ benefit\ for\ contractors|washers\ ticket\ benefits\ for\ contractors|washers\ ticket\ benefit\ scheme|washers\ ticket\ benefits\ scheme|a\ washers\-ticket\-benefit|a\ washers\-ticket\ benefit|a\ washers\ ticket\-benefit|the\ washers\-ticket\-benefit|the\ washers\-ticket\ benefits|the\ washers\ ticket\-benefits|the\ washers\-ticket\-benefits|washers\-ticket\ benefits\ programs|washers\-ticket\-benefits\ programs|washers\ ticket\-benefits\ programs|annual\ washers\ ticket\ benefit|annual\ washers\ ticket\ benefits|annual\ washers\ ticket\ benefit\ program|annual\ washers\ ticket\ benefit\ plan|washers\ ticket\ benefit\ for\ interns|washers\ ticket\ benefits\ for\ interns|washers\ ticket\ benefit\ program\ for\ interns|generous\ washers\ ticket\ benefit|generous\ washers\ ticket\ benefits|washers\ ticket\ benefit\ for\ you|washers\ ticket\ benefits\ for\ you|with\ a\ washers\ ticket\ benefit|with\ a\ washers\ ticket\ benefits|washers\ ticket\ benefit\ program\ for\ team|washers\ ticket\ benefits\ program\ for\ team|washers\ ticket\ benefit\ plan\ for\ team|washers\ ticket\ benefits\ plan\ for\ team|washers\ ticket\ benefit\ program\ for\ the\ team|washers\ ticket\ benefit\ plan\ for\ the\ team|washers\ ticket\ benefit\ program\ for\ our\ team|washers\ ticket\ benefit\ plan\ for\ our\ team|washers\ ticket\ benefit\ package\ for\ team|washers\ ticket\ benefits\ package\ for\ team|washers\ ticket\ benefit\ programs\ for\ team|washers\ ticket\ benefit\ plans\ for\ team|washers\ ticket\ benefit\ for\ new\ hires|washers\ ticket\ benefits\ for\ new\ hires|washers\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ washers\ ticket\ benefit|quarterly\ washers\ ticket\ benefits|quarterly\ washers\ ticket\ benefit\ program|quarterly\ washers\ ticket\ benefit\ plan|washers\ tickets\ benefit|washers\ tickets\ benefits|washers\ ticket\ benefit\ monthly|washers\ ticket\ benefits\ monthly|wellness\ washers\ ticket\ benefit|washers\ ticket\ benefit\.\.\.|washers\ ticket\ benefit\ program\ for\ all\ employees|washers\ ticket\ benefit\ plan\ for\ all\ staff|washers\ ticket\ benefit\ package\ for\ employees|washers\ ticket\ benefit\ program\ for\ contractors|washers\ ticket\ benefit\ scheme\ for\ employees|washers\ ticket\ benefit\ for\ all\ team\ members|washers\ ticket\ benefit\ available\ for\ employees|washers\ ticket\ benefit\ included\ for\ staff|washers\ ticket\ benefit\ stipend|washers\ ticket\ benefit\ of\ \$100|washers\ ticket\ benefits\ program\ for\ all\ employees|washers\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ washers\ ticket\ benefit|free\ monthly\ washers\ ticket\ benefits|monthly\ free\ washers\ ticket\ benefit|free\ weekly\ washers\ ticket\ benefit|free\ annual\ washers\ ticket\ benefit|free\ quarterly\ washers\ ticket\ benefit|weekly\ washers\ ticket\ benefit|weekly\ washers\ ticket\ benefits|daily\ washers\ ticket\ benefit|daily\ washers\ ticket\ benefits|generous\ washers\ ticket\ benefit\ program|generous\ washers\ ticket\ benefits\ program|generous\ washers\ ticket\ benefit\ plan|generous\ washers\ ticket\ benefit\ package|monthly\ washers\ ticket\ benefit\ package|monthly\ washers\ ticket\ benefits\ package|annual\ washers\ ticket\ benefit\ package|quarterly\ washers\ ticket\ benefit\ package|weekly\ washers\ ticket\ benefit\ package|monthly\ washers\ ticket\ stipend\ benefit|washers\ ticket\ benefit\ entitlement|washers\ ticket\ benefits\ entitlement|washers\ ticket\ benefit\ offer|washers\ ticket\ benefits\ offer|washers\ ticket\ benefit\ perk|washers\ ticket\ benefits\ perk|washers\ ticket\ benefit\ available\ for\ staff|washers\ ticket\ benefit\ \(included\)|washers\ ticket\ benefits\ \(included\)|free\ washers\ ticket\ benefit\ for\ staff|free\ washers\ ticket\ benefits\ for\ staff|free\ washers\ ticket\ benefit\ for\ employees|free\ washers\ ticket\ benefits\ for\ employees|free\ washers\ ticket\ benefit\ for\ team|free\ washers\ ticket\ benefit\ for\ all\ staff|free\ washers\ ticket\ benefit\ for\ our\ staff|free\ washers\ ticket\ benefit\ for\ our\ team|our\ washers\ ticket\ benefit\ program|our\ washers\ ticket\ benefits\ program|our\ washers\ ticket\ benefit\ plan|our\ washers\ ticket\ benefits\ plan|our\ washers\ ticket\ benefit\ package|our\ washers\ ticket\ benefits\ package|your\ washers\ ticket\ benefit\ program|your\ washers\ ticket\ benefit\ plan|washers\ ticket\ benefit\ for\ remote\ staff|washers\ ticket\ benefits\ for\ remote\ staff|washers\ ticket\ benefit\ for\ remote\ employees|washers\ ticket\ benefits\ for\ remote\ employees|washers\ ticket\ benefit\ for\ remote\ team|washers\ ticket\ benefit\ for\ remote\ workers|washers\ ticket\ benefit\ for\ remote\ team\ members|remote\ washers\ ticket\ benefit|remote\ washers\ ticket\ benefits|remote\ washers\ ticket\ benefit\ program|washers\ ticket\ benefit\ for\ hybrid\ staff|washers\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ washers\ ticket\ benefit|washers\ ticket\ benefit\ for\ on\-site\ staff|staff\ washers\ ticket\ benefit|staff\ washers\ ticket\ benefits|washers\ ticket\ benefit\ schemes|washers\ ticket\ benefits\ schemes|washers\ ticket\ benefit\ of\ \$50|washers\ ticket\ benefits\ of\ \$50|washers\ ticket\ benefit\ of\ \$25|washers\ ticket\ benefit\ of\ \$200|monthly\ free\ washers\ ticket\ benefits|free\ monthly\ washers\ ticket\ benefit\ program|with\ washers\ ticket\ benefits|with\ the\ washers\ ticket\ benefit|with\ the\ washers\ ticket\ benefits|our\ washers\ ticket\ benefit\ for\ staff|our\ washers\ ticket\ benefits\ for\ staff|our\ washers\ ticket\ benefit\ for\ employees|our\ washers\ ticket\ benefit\ for\ team|your\ washers\ ticket\ benefit\ for\ staff|washers\ ticket\ benefits\ provided|washers\ ticket\ benefit\ provided\ for\ staff|weekly\ washers\ ticket\ benefit\ program|weekly\ washers\ ticket\ benefits\ program|weekly\ washers\ ticket\ benefit\ plan|daily\ washers\ ticket\ benefit\ program|washers\ ticket\ benefit\ for\ part\-timers|washers\ ticket\ benefits\ for\ part\-timers|washers\ ticket\ benefit\ for\ part\-time\ staff|washers\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ washers\ ticket\ benefit|complimentary\ washers\ ticket\ benefits|washers\ ticket\ benefit\ for\ vendors|washers\ ticket\ benefits\ for\ vendors|washers\ ticket\ benefit\ onsite|washers\ ticket\ benefits\ onsite|washers\ ticket\ benefit\ on\-site|washers\ ticket\ benefit\ for\ seasonal\ staff|washers\ ticket\ benefits\ for\ seasonal\ staff|washers\ ticket\ benefit\ for\ temporary\ staff|washers\ ticket\ benefits\ for\ temporary\ staff|washers\ ticket\ benefit\ for\ contract\ staff|washers\ ticket\ benefits\ for\ contract\ staff|washers\ ticket\ benefits\ for\ on\-site\ staff|washers\ ticket\ benefits\ for\ on\-site\ employees|washers\ ticket\ benefits\ for\ hybrid\ staff|washers\ ticket\ benefits\ for\ hybrid\ employees|washers\ ticket\ benefit\ for\ hybrid\ team|washers\ ticket\ benefits\ for\ hybrid\ team|washers\ ticket\ benefits\ for\ remote\ workers|washers\ ticket\ benefit\ for\ on\-site\ team|washers\ ticket\ benefits\ for\ on\-site\ team|washers\ ticket\ benefit\ for\ on\-site\ workers|washers\ ticket\ benefits\ for\ on\-site\ workers|washers\ ticket\ benefit\ included\ for\ everyone|washers\ ticket\ benefits\ included\ for\ everyone|washers\ ticket\ benefit\ \(free\)|washers\ ticket\ benefits\ \(free\)|washers\ ticket\ benefit\ for\ seasonal\ employees|washers\ ticket\ benefit\ for\ temporary\ employees|seasonal\ washers\ ticket\ benefit|temporary\ washers\ ticket\ benefit|washers\ ticket\ benefit\ for\ seasonal\ workers|washers\ ticket\ benefits\ for\ seasonal\ workers|washers\ ticket\ benefit\ for\ contract\ workers|washers\ ticket\ benefits\ for\ contract\ workers|washers\ ticket\ benefit\ for\ hybrid\ workers|washers\ ticket\ benefits\ for\ hybrid\ workers|washers\ ticket\ benefit\ options|washers\ ticket\ benefits\ options|washers\ ticket\ benefit\ option|washers\ ticket\ benefit\ for\ volunteers|washers\ ticket\ benefits\ for\ volunteers|washers\ ticket\ benefits\?|washers\ ticket\ benefits:|washers\ ticket\ benefits\.|washers\ ticket\ benefits!|washers\ ticket\ benefits\)|washers\ ticket\ benefit\ included\ for\ all|employees\ washers\ ticket\ benefit|employees\ washers\ ticket\ benefits|a\ washers\ ticket\ benefit\ for\ employees|a\ washers\ ticket\ benefit\ for\ staff|the\ washers\ ticket\ benefit\ for\ employees|the\ washers\ ticket\ benefit\ for\ staff|washers\ ticket\ benefit\ for\ the\ whole\ team|washers\ ticket\ benefits\ for\ the\ whole\ team|washers\ ticket\ benefit\ for\ everybody|washers\ ticket\ benefits\ for\ everybody|paid\ washers\ ticket\ benefit|paid\ washers\ ticket\ benefits|washers\ ticket\ benefit\ reimbursement|washers\ ticket\ benefits\ reimbursement|washers\ ticket\ benefit\ for\ new\ staff|washers\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ washers\ ticket\ benefit|includes\ generous\ washers\ ticket\ benefit|washers\ ticket\ benefit\ for\ new\ employees|washers\ ticket\ benefits\ for\ new\ employees|washers\ ticket\ benefit\ for\ all|washers\ ticket\ benefits\ for\ all|washers\ ticket\ benefit\ for\ the\ staff|washers\ ticket\ benefits\ for\ the\ staff|washers\ ticket\ benefit\ for\ the\ employees|washers\ ticket\ benefits\ for\ the\ employees|washers\ ticket\ benefit\ for\ people|washers\ ticket\ benefits\ for\ people|washers\ ticket\ benefit\ for\ the\ office|washers\ ticket\ benefits\ for\ the\ office|offers\ washers\ ticket\ benefit|offers\ washers\ ticket\ benefits|washers\ ticket\ benefit\ at\ no\ cost|washers\ ticket\ benefits\ at\ no\ cost|washers\ ticket\ benefit\ annually|washers\ ticket\ benefits\ annually|washers\ ticket\ benefit\ yearly|washers\ ticket\ benefits\ yearly|washers\ ticket\ benefit\ for\ staff\ members|washers\ ticket\ benefits\ for\ staff\ members|washers\ ticket\ benefit\ of\ \$75|washers\ ticket\ benefit\ of\ \$150|washers\ ticket\ benefit\ of\ \$1000|yearly\ washers\ ticket\ benefit|yearly\ washers\ ticket\ benefits|we\ offer\ a\ washers\ ticket\ benefit|we\ offer\ washers\ ticket\ benefit|washers\ ticket\ benefit\ applies|washers\ ticket\ benefits\ apply|washers\ ticket\ benefit\ eligibility|washers\ ticket\ benefits\ eligibility|washers\ ticket\ benefit\ for\ freelancers|washers\ ticket\ benefits\ for\ freelancers|washers\ ticket\ benefit\ for\ gig\ workers|washers\ ticket\ benefit\ for\ shift\ workers|washers\ ticket\ benefit\ for\ night\ staff|washers\ ticket\ benefit\ for\ weekend\ staff|washers\ ticket\ benefit\ for\ hourly\ staff|washers\ ticket\ benefit\ for\ managers|washers\ ticket\ benefit\ for\ directors|washers\ ticket\ benefit\ for\ drivers|washers\ ticket\ benefit\ for\ nurses|washers\ ticket\ benefit\ for\ trainees|washers\ ticket\ benefit\ for\ part\-time\ workers|washers\ ticket\ benefits\ for\ part\-time\ workers|washers\ ticket\ benefit\ for\ full\-time\ workers|washers\ ticket\ benefits\ for\ full\-time\ workers|washers\ ticket\ benefit\ for\ our\ contractors|washers\ ticket\ benefits\ for\ our\ contractors|washers\ ticket\ benefit\ of\ \$250|washers\ ticket\ benefit\ of\ \$300|washers\ ticket\ benefit\ worth\ \$100|washers\ ticket\ benefit\ worth\ \$500|washers\ ticket\ benefit\ up\ to\ \$100|washers\ ticket\ benefits\ up\ to\ \$100|washers\ ticket\ benefit\ \(monthly\)|washers\ ticket\ benefits\ \(monthly\)|washers\ ticket\ benefit\ \(remote\)|washers\ ticket\ benefit\ \(for\ employees\)|washers\ ticket\ benefit\ subsidy|washers\ ticket\ benefit\ discount|washers\ ticket\ benefit\ voucher|subsidized\ washers\ ticket\ benefit|subsidized\ washers\ ticket\ benefits|company\ washers\ ticket\ benefit|company\ washers\ ticket\ benefits|washers\ ticket\ benefit\ –\ program|washers\ ticket\ benefit\ –\ included|washers\ ticket\ benefit!!|washers\ ticket\ benefits!!|washers\ ticket\ benefit!\?|washers\ ticket\ benefit\ for\ students|washers\ ticket\ benefits\ for\ students|washers\ ticket\ benefit\ for\ learners|washers\ ticket\ benefits\ for\ learners|washers\ ticket\ benefit\ for\ pupils|washers\ ticket\ benefit\ for\ teachers|washers\ ticket\ benefit\ for\ parents|washers\ ticket\ benefit\ for\ graduates|washers\ ticket\ benefit\ for\ alumni|washers\ ticket\ benefit\ for\ a\ student|student\ washers\ ticket\ benefit|student\ washers\ ticket\ benefits|washers\ ticket\ benefit\ credit|washers\ ticket\ benefits\ credit|washers\ ticket\ benefit\ credits|washers\ ticket\ benefit\ worth\ \$250|washers\ ticket\ benefits\ worth\ \$250|washers\ ticket\ benefit\ worth\ \$50|washers\ ticket\ benefit\ worth\ \$200|washers\ ticket\ benefit\ worth\ \$75|washers\ ticket\ benefit\ worth\ \$150|washers\ ticket\ benefit\ of\ \$500|washers\ ticket\ benefits\ of\ \$500|washers\ ticket\ benefit\ up\ to\ \$250|washers\ ticket\ benefits\ up\ to\ \$250|washers\ ticket\ benefit\ allowance|washers\ ticket\ benefits\ allowance|washers\ ticket\ benefit\ cashback|washers\ ticket\ benefit\ rebate|washers\ ticket\ benefit\ refund|washers\ ticket\ benefit\-programs|washers\ ticket\ benefits\-programs|washers\ ticket\ benefit\-plans|washers\ ticket\ benefit\-packages|washers\ ticket\ benefit–program|washers\ ticket\ benefit–programs|washers\ ticket\ benefit–plan|washers\ ticket\ benefit–plans|washers\ ticket\ benefit–package|washers\ ticket\ benefit–packages|washers\ ticket\ benefits–program|washers\ ticket\ benefits–programs|washers\ ticket\ benefit—program|washers\ ticket\ benefit—programs|washers\ ticket\ benefit—plan|washers\ ticket\ benefit—package|washers\ ticket\ benefit\ \(staff\)|washers\ ticket\ benefits\ \(staff\)|washers\ ticket\ benefit\ \(employees\)|washers\ ticket\ benefit\ \(team\)|washers\ ticket\ benefit\ \(all\ staff\)|washers\ ticket\ benefit\ \(everyone\)|washers\ ticket\ benefit\ \(for\ staff\)|no\ washers\ ticket\ benefit|no\ washers\ ticket\ benefits|washers\ ticket\ benefit\ policy|washers\ ticket\ benefits\ policy|washers\ ticket\ benefit\ policies|washers\ ticket\ benefits–plan|washers\ ticket\ benefits–plans|washers\ ticket\ benefits–package|washers\ ticket\ benefits–packages|washers\ ticket\ benefits—program|washers\ ticket\ benefits—programs|washers\ ticket\ benefits—plan|washers\ ticket\ benefits—plans|washers\ ticket\ benefits—package|washers\ ticket\ benefits—packages|washers\ ticket\ benefit—plans|washers\ ticket\ benefit—packages|washers\ ticket\ benefit\-perk|washers\ ticket\ benefit\-perks|washers\ ticket\ benefits\-perk|washers\ ticket\ benefit\-scheme|washers\ ticket\ benefit\-schemes|washers\ ticket\ benefit\-option|washers\ ticket\ benefit\-options|washers\ ticket\ benefit\-policy|washers\ ticket\ benefit\-policies|washers\ ticket\ benefit\-entitlement|washers\ ticket\ benefit\-reimbursement|washers\ ticket\ benefit\-stipend|washers\ ticket\ benefit\-allowance|a\ washers\ ticket\ benefit\ plan|a\ washers\ ticket\ benefit\ plans|a\ washers\ ticket\ benefit\ package|a\ washers\ ticket\ benefit\ packages|a\ washers\ ticket\ benefits\ plan|a\ washers\ ticket\ benefits\ package|a\ washers\ ticket\ benefit\ perk|a\ washers\ ticket\ benefit\ scheme|a\ washers\ ticket\ benefit\ policy|the\ washers\ ticket\ benefit\ plan|the\ washers\ ticket\ benefit\ package|the\ washers\ ticket\ benefits\ plan|the\ washers\ ticket\ benefits\ package|the\ washers\ ticket\ benefit\ perk|the\ washers\ ticket\ benefit\ scheme|washers\ ticket\ benefit\ today|washers\ ticket\ benefits\ today|washers\ ticket\ benefit\ now|washers\ ticket\ benefits\ now|washers\ ticket\ benefit\ plan\ today|washers\ ticket\ benefit\ program\ today|washers\ ticket\ benefit\ of\ \$400|washers\ ticket\ benefits\ of\ \$400|washers\ ticket\ benefit\ worth\ \$400|washers\ ticket\ benefits\ worth\ \$400|washers\ ticket\ benefit\ up\ to\ \$400|washers\ ticket\ benefits\ up\ to\ \$400|washers\ ticket\ benefit\ of\ \$600|washers\ ticket\ benefits\ of\ \$600|washers\ ticket\ benefit\ worth\ \$600|washers\ ticket\ benefits\ worth\ \$600|washers\ ticket\ benefit\ up\ to\ \$600|washers\ ticket\ benefits\ up\ to\ \$600|washers\ ticket\ benefit\ of\ \$800|washers\ ticket\ benefits\ of\ \$800|washers\ ticket\ benefit\ worth\ \$800|washers\ ticket\ benefits\ worth\ \$800|washers\ ticket\ benefit\ up\ to\ \$800|washers\ ticket\ benefits\ up\ to\ \$800|washers\ ticket\ benefit\ for\ dads|washers\ ticket\ benefits\ for\ dads|washers\ ticket\ benefit\ for\ fathers|washers\ ticket\ benefits\ for\ fathers|washers\ ticket\ benefits\ for\ parents|washers\ ticket\ benefit\ for\ crew|washers\ ticket\ benefits\ for\ crew|washers\ ticket\ benefit\ for\ aides|washers\ ticket\ benefits\ for\ aides|washers\ ticket\ benefit\ for\ temps|washers\ ticket\ benefits\ for\ temps|washers\ ticket\ benefit\ for\ helpers|washers\ ticket\ benefits\ for\ helpers|washers\ ticket\ benefit\ for\ apprentices|washers\ ticket\ benefits\ for\ apprentices|washers\ ticket\ benefit\ for\ applicants|washers\ ticket\ benefits\ for\ applicants|washers\ ticket\ benefit\ for\ candidates|washers\ ticket\ benefits\ for\ candidates|washers\ ticket\ benefit\ for\ executives|washers\ ticket\ benefits\ for\ executives|washers\ ticket\ benefit\ bonus|washers\ ticket\ benefits\ bonus|washers\ ticket\ benefit\ grant|washers\ ticket\ benefits\ grant|washers\ ticket\ benefit\ points|washers\ ticket\ benefits\ points|washers\ ticket\ benefit\ reward|washers\ ticket\ benefits\ reward|washers\ ticket\ benefit\ coverage|washers\ ticket\ benefits\ coverage|washers\ ticket\ benefit\ fund|washers\ ticket\ benefits\ fund|washers\ ticket\ benefit\ support|washers\ ticket\ benefits\ support|additional\ washers\ ticket\ benefit|additional\ washers\ ticket\ benefits|extra\ washers\ ticket\ benefit|extra\ washers\ ticket\ benefits|washers\ ticket\ benefit\ \$400|washers\ ticket\ benefits\ \$400|washers\ ticket\ benefit\ \$600|washers\ ticket\ benefits\ \$600|washers\ ticket\ benefit\ \$800|washers\ ticket\ benefits\ \$800|washers\ ticket\ benefit\ \$900|washers\ ticket\ benefits\ \$900|washers\ ticket\ benefit\ of\ \$900|washers\ ticket\ benefits\ of\ \$900|washers\ ticket\ benefit\ worth\ \$900|washers\ ticket\ benefits\ worth\ \$900|washers\ ticket\ benefit\ up\ to\ \$900|washers\ ticket\ benefits\ up\ to\ \$900|washers\ ticket\ benefit\ for\ moms|washers\ ticket\ benefits\ for\ moms|washers\ ticket\ benefit\ for\ mothers|washers\ ticket\ benefits\ for\ mothers|washers\ ticket\ benefit\ for\ kids|washers\ ticket\ benefits\ for\ kids|washers\ ticket\ benefit\ for\ children|washers\ ticket\ benefits\ for\ children|washers\ ticket\ benefit\ for\ seniors|washers\ ticket\ benefits\ for\ seniors|washers\ ticket\ benefit\ for\ retirees|washers\ ticket\ benefits\ for\ retirees|washers\ ticket\ benefit\ for\ veterans|washers\ ticket\ benefits\ for\ veterans|washers\ ticket\ benefit\ for\ spouses|washers\ ticket\ benefits\ for\ spouses|washers\ ticket\ benefit\ for\ partners|washers\ ticket\ benefits\ for\ partners|washers\ ticket\ benefit\ for\ families|washers\ ticket\ benefits\ for\ families|washers\ ticket\ benefit\ for\ dependents|washers\ ticket\ benefits\ for\ dependents|washers\ ticket\ benefit\ card|washers\ ticket\ benefits\ card|washers\ ticket\ benefit\ pass|washers\ ticket\ benefits\ pass|washers\ ticket\ benefit\ access|washers\ ticket\ benefits\ access|washers\ ticket\ benefit\ entry|washers\ ticket\ benefits\ entry|washers\ ticket\ benefit\ \$1000|washers\ ticket\ benefits\ \$1000|washers\ ticket\ benefit\ worth\ \$1000|washers\ ticket\ benefits\ worth\ \$1000|washers\ ticket\ benefit\ up\ to\ \$1000|washers\ ticket\ benefits\ up\ to\ \$1000|washers\ ticket\ benefit\ \$125|washers\ ticket\ benefits\ \$125|washers\ ticket\ benefit\ \$175|washers\ ticket\ benefits\ \$175|washers\ ticket\ benefit\ for\ grandparents|washers\ ticket\ benefits\ for\ grandparents|washers\ ticket\ benefit\ for\ toddlers|washers\ ticket\ benefits\ for\ toddlers|washers\ ticket\ benefit\ for\ infants|washers\ ticket\ benefits\ for\ infants|washers\ ticket\ benefit\ for\ babies|washers\ ticket\ benefits\ for\ babies|washers\ ticket\ benefit\ for\ teens|washers\ ticket\ benefits\ for\ teens|washers\ ticket\ benefit\ for\ teenagers|washers\ ticket\ benefits\ for\ teenagers|washers\ ticket\ benefit\ for\ adults|washers\ ticket\ benefits\ for\ adults|washers\ ticket\ benefit\ for\ women|washers\ ticket\ benefits\ for\ women|washers\ ticket\ benefit\ for\ men|washers\ ticket\ benefits\ for\ men|washers\ ticket\ benefit\ for\ girls|washers\ ticket\ benefits\ for\ girls|washers\ ticket\ benefit\ for\ boys|washers\ ticket\ benefits\ for\ boys|washers\ ticket\ benefit\ ticket|washers\ ticket\ benefits\ ticket|washers\ ticket\ benefits\ voucher|washers\ ticket\ benefit\ membership|washers\ ticket\ benefits\ membership|washers\ ticket\ benefit\ subscription|washers\ ticket\ benefits\ subscription|washers\ ticket\ benefit\ \$1500|washers\ ticket\ benefits\ \$1500|washers\ ticket\ benefit\ worth\ \$1500|washers\ ticket\ benefits\ worth\ \$1500|washers\ ticket\ benefit\ up\ to\ \$1500|washers\ ticket\ benefits\ up\ to\ \$1500|washers\ ticket\ benefit\ \$225|washers\ ticket\ benefits\ \$225|washers\ ticket\ benefit\ \$275|washers\ ticket\ benefits\ \$275|washers\ ticket\ benefit\ is\ included|washers\ ticket\ benefits\ are\ included|washers\ ticket\ benefit\ is\ provided|washers\ ticket\ benefits\ are\ provided|washers\ ticket\ benefit\ \-\ included|washers\ ticket\ benefits\ \-\ included|washers\ ticket\ benefit\ \-\ provided|washers\ ticket\ benefits\ \-\ provided|a\ monthly\ washers\ ticket\ benefit|a\ monthly\ washers\ ticket\ benefits|the\ monthly\ washers\ ticket\ benefit|washers\ ticket\ benefit\ per\ month|washers\ ticket\ benefits\ per\ month|washers\ ticket\ benefit\ per\ year|washers\ ticket\ benefits\ per\ year|washers\ ticket\ benefit\ \(worth\ \$100\)|washers\ ticket\ benefits\ \(worth\ \$100\)|washers\ ticket\ benefit\ \&\ more|washers\ ticket\ benefits\ \&\ more|washers\ ticket\ benefit\ from\ day\ one|washers\ ticket\ benefits\ from\ day\ one|washers\ ticket\ benefit\ for\ every\ employee|washers\ ticket\ benefits\ for\ every\ employee|washers\ ticket\ benefit\ for\ each\ employee|washers\ ticket\ benefits\ for\ each\ employee|washers\ ticket\ benefit\ for\ every\ worker|washers\ ticket\ benefits\ for\ every\ worker|washers\ ticket\ benefit\ for\ each\ worker|washers\ ticket\ benefits\ for\ each\ worker|washers\ ticket\ benefit\ for\ employee|washers\ ticket\ benefits\ for\ employee|washers\ ticket\ benefit\ for\ worker|washers\ ticket\ benefits\ for\ worker|washers\ ticket\ benefit\ for\ all\ the\ staff|washers\ ticket\ benefits\ for\ all\ the\ staff|washers\ ticket\ benefit\ for\ all\ the\ employees|washers\ ticket\ benefits\ for\ all\ the\ employees|washers\ ticket\ benefit\ perks|washers\ ticket\ benefits\ perks|washers\ ticket\ benefit\ weekly|washers\ ticket\ benefits\ weekly|washers\ ticket\ benefit\ \$700|washers\ ticket\ benefits\ \$700|washers\ ticket\ benefit\ \$500|washers\ ticket\ benefits\ \$500|washers\ ticket\ benefit\ worth\ \$950|washers\ ticket\ benefits\ worth\ \$950|washers\ ticket\ benefit\ worth\ \$700|washers\ ticket\ benefits\ worth\ \$700|washers\ ticket\ benefit\ up\ to\ \$700|washers\ ticket\ benefits\ up\ to\ \$700|washers\ ticket\ benefit\ for\ sons|washers\ ticket\ benefits\ for\ sons|washers\ ticket\ benefit\ for\ daughters|washers\ ticket\ benefits\ for\ daughters|washers\ ticket\ benefit\ for\ siblings|washers\ ticket\ benefits\ for\ siblings|washers\ ticket\ benefit\ for\ brothers|washers\ ticket\ benefits\ for\ brothers|washers\ ticket\ benefit\ for\ sisters|washers\ ticket\ benefits\ for\ sisters|washers\ ticket\ benefit\ for\ husbands|washers\ ticket\ benefits\ for\ husbands|washers\ ticket\ benefit\ for\ wives|washers\ ticket\ benefits\ for\ wives|washers\ ticket\ benefit\ for\ grandchildren|washers\ ticket\ benefits\ for\ grandchildren|washers\ ticket\ benefit\ for\ nieces|washers\ ticket\ benefits\ for\ nieces|washers\ ticket\ benefit\ for\ nephews|washers\ ticket\ benefits\ for\ nephews|washers\ ticket\ benefit\ for\ uncles|washers\ ticket\ benefits\ for\ uncles|washers\ ticket\ benefit\ for\ aunts|washers\ ticket\ benefits\ for\ aunts|washers\ ticket\ benefit\ for\ cousins|washers\ ticket\ benefits\ for\ cousins|washers\ ticket\ benefit\ wallet|washers\ ticket\ benefits\ wallet|washers\ ticket\ benefit\ gift|washers\ ticket\ benefits\ gift|washers\ ticket\ benefit\ coupon|washers\ ticket\ benefits\ coupon|washers\ ticket\ benefit\ deal|washers\ ticket\ benefits\ deal|washers\ ticket\ benefit\ credit\ card|washers\ ticket\ benefits\ credit\ card|washers\ ticket\ benefit\ gift\ card|washers\ ticket\ benefits\ gift\ card|washers\ ticket\ benefit\ \$2000|washers\ ticket\ benefits\ \$2000|washers\ ticket\ benefit\ worth\ \$2000|washers\ ticket\ benefits\ worth\ \$2000|washers\ ticket\ benefit\ up\ to\ \$2000|washers\ ticket\ benefits\ up\ to\ \$2000|washers\ ticket\ benefit\ \$325|washers\ ticket\ benefits\ \$325|washers\ ticket\ benefit\ \$375|washers\ ticket\ benefits\ \$375|washers\ ticket\ benefit…|washers\ ticket\ benefits…|washers\ ticket\ benefit\ …|washers\ ticket\ benefits\ …|washers\ ticket\ benefit\-|washers\ ticket\ benefits\-|washers\ ticket\ benefit\ \-|washers\ ticket\ benefits\ \-|washers\ ticket\ benefit–|washers\ ticket\ benefits–|washers\ ticket\ benefit—|washers\ ticket\ benefits—|washers\ ticket\ benefit\ wallet\ for\ employees|washers\ ticket\ benefits\ wallet\ for\ employees|washers\ ticket\ benefit\ wallet\ for\ staff|washers\ ticket\ benefits\ wallet\ for\ staff|washers\ ticket\ benefit\ for\ in\-laws|washers\ ticket\ benefits\ for\ in\-laws|washers\ ticket\ benefit\ for\ stepchildren|washers\ ticket\ benefits\ for\ stepchildren|washers\ ticket\ benefit\ for\ stepkids|washers\ ticket\ benefits\ for\ stepkids|washers\ ticket\ benefit\ for\ foster\ children|washers\ ticket\ benefits\ for\ foster\ children|washers\ ticket\ benefit\ for\ adopted\ children|washers\ ticket\ benefits\ for\ adopted\ children|washers\ ticket\ benefit\ for\ godchildren|washers\ ticket\ benefits\ for\ godchildren|washers\ ticket\ benefit\ for\ grandsons|washers\ ticket\ benefits\ for\ grandsons|washers\ ticket\ benefit\ for\ granddaughters|washers\ ticket\ benefits\ for\ granddaughters|washers\ ticket\ benefit\ for\ great\-grandchildren|washers\ ticket\ benefits\ for\ great\-grandchildren|washers\ ticket\ benefit\ for\ parents\-in\-law|washers\ ticket\ benefits\ for\ parents\-in\-law|washers\ ticket\ benefit\ for\ mothers\-in\-law|washers\ ticket\ benefits\ for\ mothers\-in\-law|washers\ ticket\ benefit\ for\ fathers\-in\-law|washers\ ticket\ benefits\ for\ fathers\-in\-law|washers\ ticket\ benefit\ for\ sisters\-in\-law|washers\ ticket\ benefits\ for\ sisters\-in\-law|washers\ ticket\ benefit\ for\ brothers\-in\-law|washers\ ticket\ benefits\ for\ brothers\-in\-law|washers\ ticket\ benefit\ check|washers\ ticket\ benefits\ check|washers\ ticket\ benefit\ payout|washers\ ticket\ benefits\ payout|washers\ ticket\ benefit\ app|washers\ ticket\ benefits\ app|washers\ ticket\ benefit\ portal|washers\ ticket\ benefits\ portal|washers\ ticket\ benefit\ account|washers\ ticket\ benefits\ account|washers\ ticket\ benefit\ balance|washers\ ticket\ benefits\ balance|washers\ ticket\ benefit\ \$2500|washers\ ticket\ benefits\ \$2500|washers\ ticket\ benefit\ worth\ \$2500|washers\ ticket\ benefits\ worth\ \$2500|washers\ ticket\ benefit\ up\ to\ \$2500|washers\ ticket\ benefits\ up\ to\ \$2500|washers\ ticket\ benefit\ \$100|washers\ ticket\ benefits\ \$100|washers\ ticket\ benefit\ \$425|washers\ ticket\ benefits\ \$425|washers\ ticket\ benefit\ \$475|washers\ ticket\ benefits\ \$475|washers\ ticket\ benefit\ each\ month|washers\ ticket\ benefits\ each\ month|washers\ ticket\ benefit\ every\ month|washers\ ticket\ benefits\ every\ month|washers\ ticket\ benefit\ each\ year|washers\ ticket\ benefits\ each\ year|washers\ ticket\ benefit\ every\ year|washers\ ticket\ benefits\ every\ year|washers\ ticket\ benefit\ each\ week|washers\ ticket\ benefits\ each\ week|washers\ ticket\ benefit\ every\ week|washers\ ticket\ benefits\ every\ week|washers\ ticket\ benefit\ each\ day|washers\ ticket\ benefits\ each\ day|washers\ ticket\ benefit\ every\ day|washers\ ticket\ benefits\ every\ day|washers\ ticket\ benefit\ per\ week|washers\ ticket\ benefits\ per\ week|washers\ ticket\ benefit\ per\ day|washers\ ticket\ benefits\ per\ day|washers\ ticket\ benefit;|washers\ ticket\ benefits;|washers\ ticket\ benefit,|washers\ ticket\ benefits,|washers\ ticket\ benefit\ check\ for\ employees|washers\ ticket\ benefits\ check\ for\ employees|washers\ ticket\ benefit\ account\ for\ staff|washers\ ticket\ benefits\ account\ for\ staff|free\ washers\ ticket\ benefits\ for\ all\ staff|free\ washers\ ticket\ benefit\ for\ all\ employees|free\ washers\ ticket\ benefits\ for\ all\ employees|free\ washers\ ticket\ benefits\ for\ team|free\ washers\ ticket\ benefit\ for\ volunteers|free\ washers\ ticket\ benefits\ for\ volunteers|free\ washers\ ticket\ benefit\ for\ workers|free\ washers\ ticket\ benefits\ for\ workers|free\ washers\ ticket\ benefit\ for\ everyone|free\ washers\ ticket\ benefits\ for\ everyone|free\ washers\ ticket\ benefit\ for\ team\ members|free\ washers\ ticket\ benefits\ for\ team\ members|free\ washers\ ticket\ benefit\ for\ colleagues|free\ washers\ ticket\ benefits\ for\ colleagues|includes\ washers\ ticket\ benefit\ for\ staff|includes\ washers\ ticket\ benefits\ for\ staff|includes\ washers\ ticket\ benefit\ for\ employees|includes\ washers\ ticket\ benefits\ for\ employees|includes\ washers\ ticket\ benefit\ for\ all\ staff|includes\ washers\ ticket\ benefits\ for\ all\ staff|includes\ washers\ ticket\ benefit\ for\ all\ employees|includes\ washers\ ticket\ benefits\ for\ all\ employees|includes\ washers\ ticket\ benefit\ for\ team|includes\ washers\ ticket\ benefits\ for\ team|includes\ washers\ ticket\ benefit\ for\ volunteers|includes\ washers\ ticket\ benefits\ for\ volunteers|includes\ washers\ ticket\ benefit\ for\ workers|includes\ washers\ ticket\ benefits\ for\ workers|includes\ washers\ ticket\ benefit\ for\ everyone|includes\ washers\ ticket\ benefits\ for\ everyone|includes\ washers\ ticket\ benefit\ for\ team\ members|includes\ washers\ ticket\ benefits\ for\ team\ members|includes\ washers\ ticket\ benefit\ for\ colleagues|includes\ washers\ ticket\ benefits\ for\ colleagues|with\ washers\ ticket\ benefit\ for\ staff|with\ washers\ ticket\ benefits\ for\ staff|with\ washers\ ticket\ benefit\ for\ employees|with\ washers\ ticket\ benefits\ for\ employees|with\ washers\ ticket\ benefit\ for\ all\ staff|with\ washers\ ticket\ benefits\ for\ all\ staff|with\ washers\ ticket\ benefit\ for\ all\ employees|with\ washers\ ticket\ benefits\ for\ all\ employees|with\ washers\ ticket\ benefit\ for\ team|with\ washers\ ticket\ benefits\ for\ team|with\ washers\ ticket\ benefit\ for\ volunteers|with\ washers\ ticket\ benefits\ for\ volunteers|with\ washers\ ticket\ benefit\ for\ workers|with\ washers\ ticket\ benefits\ for\ workers|with\ washers\ ticket\ benefit\ for\ everyone|with\ washers\ ticket\ benefits\ for\ everyone|with\ washers\ ticket\ benefit\ for\ team\ members|with\ washers\ ticket\ benefits\ for\ team\ members|with\ washers\ ticket\ benefit\ for\ colleagues|with\ washers\ ticket\ benefits\ for\ colleagues|our\ washers\ ticket\ benefits\ for\ employees|our\ washers\ ticket\ benefit\ for\ all\ staff|our\ washers\ ticket\ benefits\ for\ all\ staff|our\ washers\ ticket\ benefit\ for\ all\ employees|our\ washers\ ticket\ benefits\ for\ all\ employees|our\ washers\ ticket\ benefits\ for\ team|our\ washers\ ticket\ benefit\ for\ volunteers|our\ washers\ ticket\ benefits\ for\ volunteers|our\ washers\ ticket\ benefit\ for\ workers|our\ washers\ ticket\ benefits\ for\ workers|our\ washers\ ticket\ benefit\ for\ everyone|our\ washers\ ticket\ benefits\ for\ everyone|our\ washers\ ticket\ benefit\ for\ team\ members|our\ washers\ ticket\ benefits\ for\ team\ members|our\ washers\ ticket\ benefit\ for\ colleagues|our\ washers\ ticket\ benefits\ for\ colleagues|your\ washers\ ticket\ benefits\ for\ staff|your\ washers\ ticket\ benefit\ for\ employees|your\ washers\ ticket\ benefits\ for\ employees|your\ washers\ ticket\ benefit\ for\ all\ staff|your\ washers\ ticket\ benefits\ for\ all\ staff|your\ washers\ ticket\ benefit\ for\ all\ employees|your\ washers\ ticket\ benefits\ for\ all\ employees|your\ washers\ ticket\ benefit\ for\ team|your\ washers\ ticket\ benefits\ for\ team|your\ washers\ ticket\ benefit\ for\ volunteers|your\ washers\ ticket\ benefits\ for\ volunteers|your\ washers\ ticket\ benefit\ for\ workers|your\ washers\ ticket\ benefits\ for\ workers|your\ washers\ ticket\ benefit\ for\ everyone|your\ washers\ ticket\ benefits\ for\ everyone|your\ washers\ ticket\ benefit\ for\ team\ members|your\ washers\ ticket\ benefits\ for\ team\ members|your\ washers\ ticket\ benefit\ for\ colleagues|your\ washers\ ticket\ benefits\ for\ colleagues|washers\ ticket\ benefit\ for\ widows|washers\ ticket\ benefits\ for\ widows|washers\ ticket\ benefit\ for\ widowers|washers\ ticket\ benefits\ for\ widowers|washers\ ticket\ benefit\ for\ orphans|washers\ ticket\ benefits\ for\ orphans|washers\ ticket\ benefit\ for\ foster\ parents|washers\ ticket\ benefits\ for\ foster\ parents|washers\ ticket\ benefit\ for\ single\ parents|washers\ ticket\ benefits\ for\ single\ parents|washers\ ticket\ benefit\ for\ new\ parents|washers\ ticket\ benefits\ for\ new\ parents|washers\ ticket\ benefit\ for\ expecting\ mothers|washers\ ticket\ benefits\ for\ expecting\ mothers|washers\ ticket\ benefit\ for\ pregnant\ women|washers\ ticket\ benefits\ for\ pregnant\ women|washers\ ticket\ benefit\ helpline|washers\ ticket\ benefits\ helpline|washers\ ticket\ benefit\ hotline|washers\ ticket\ benefits\ hotline|washers\ ticket\ benefit\ center|washers\ ticket\ benefits\ center|washers\ ticket\ benefit\ centre|washers\ ticket\ benefits\ centre|washers\ ticket\ benefit\ office|washers\ ticket\ benefits\ office|washers\ ticket\ benefit\ desk|washers\ ticket\ benefits\ desk|washers\ ticket\ benefit\ line|washers\ ticket\ benefits\ line|washers\ ticket\ benefit\ \$3000|washers\ ticket\ benefits\ \$3000|washers\ ticket\ benefit\ worth\ \$3000|washers\ ticket\ benefits\ worth\ \$3000|washers\ ticket\ benefit\ up\ to\ \$3000|washers\ ticket\ benefits\ up\ to\ \$3000|washers\ ticket\ benefit\ \$525|washers\ ticket\ benefits\ \$525|washers\ ticket\ benefit\ \$575|washers\ ticket\ benefits\ \$575|washers\ ticket\ benefit\ twice\ a\ month|washers\ ticket\ benefits\ twice\ a\ month|washers\ ticket\ benefit\ twice\ a\ year|washers\ ticket\ benefits\ twice\ a\ year|washers\ ticket\ benefit\ once\ a\ month|washers\ ticket\ benefits\ once\ a\ month|washers\ ticket\ benefit\ once\ a\ year|washers\ ticket\ benefits\ once\ a\ year|washers\ ticket\ benefit\.\.|washers\ ticket\ benefits\.\.|free\ washers\-ticket\ benefit|free\ washers\-ticket\ benefits|includes\ washers\-ticket\ benefit|includes\ washers\-ticket\ benefits|with\ washers\-ticket\ benefit|with\ washers\-ticket\ benefits|our\ washers\-ticket\ benefit|our\ washers\-ticket\ benefits|your\ washers\-ticket\ benefit|your\ washers\-ticket\ benefits|a\ washers\-ticket\ benefits|the\ washers\-ticket\ benefit|monthly\ washers\-ticket\ benefit|monthly\ washers\-ticket\ benefits|annual\ washers\-ticket\ benefit|annual\ washers\-ticket\ benefits|generous\ washers\-ticket\ benefit|generous\ washers\-ticket\ benefits|paid\ washers\-ticket\ benefit|paid\ washers\-ticket\ benefits|washers\-ticket\ benefits\ for\ employees|washers\-ticket\ benefits\ for\ all\ staff|washers\-ticket\ benefits\ for\ all\ employees|washers\-ticket\ benefits\ for\ team|washers\-ticket\ benefit\ for\ volunteers|washers\-ticket\ benefits\ for\ volunteers|washers\-ticket\ benefit\ for\ workers|washers\-ticket\ benefits\ for\ workers|washers\-ticket\ benefit\ for\ everyone|washers\-ticket\ benefits\ for\ everyone|washers\-ticket\ benefit\ for\ team\ members|washers\-ticket\ benefits\ for\ team\ members|washers\-ticket\ benefit\ for\ colleagues|washers\-ticket\ benefits\ for\ colleagues|washers\-ticket\ benefit\ for\ contractors|washers\-ticket\ benefits\ for\ contractors|washers\-ticket\ benefit\ for\ interns|washers\-ticket\ benefits\ for\ interns|washers\-ticket\ benefit\ package|washers\-ticket\ benefits\ package|washers\-ticket\ benefit\ scheme|washers\-ticket\ benefits\ scheme|washers\-ticket\ benefit\ policy|washers\-ticket\ benefits\ policy|washers\-ticket\ benefit\ perk|washers\-ticket\ benefits\ perk|washers\-ticket\ benefit\ options|washers\-ticket\ benefits\ options|washers\ ticket\ benefit\ \$3500|washers\ ticket\ benefits\ \$3500|washers\ ticket\ benefit\ worth\ \$3500|washers\ ticket\ benefits\ worth\ \$3500|washers\ ticket\ benefit\ up\ to\ \$3500|washers\ ticket\ benefits\ up\ to\ \$3500|washers\ ticket\ benefit\ \$625|washers\ ticket\ benefits\ \$625|washers\ ticket\ benefit\ \$675|washers\ ticket\ benefits\ \$675|washers\ ticket\ benefit\ for\ stepparents|washers\ ticket\ benefits\ for\ stepparents|washers\ ticket\ benefit\ for\ stepmothers|washers\ ticket\ benefits\ for\ stepmothers|washers\ ticket\ benefit\ for\ stepfathers|washers\ ticket\ benefits\ for\ stepfathers|washers\ ticket\ benefit\ for\ godparents|washers\ ticket\ benefits\ for\ godparents|washers\ ticket\ benefit\ for\ godmothers|washers\ ticket\ benefits\ for\ godmothers|washers\ ticket\ benefit\ for\ godfathers|washers\ ticket\ benefits\ for\ godfathers|washers\ ticket\ benefit\ for\ boyfriends|washers\ ticket\ benefits\ for\ boyfriends|washers\ ticket\ benefit\ for\ girlfriends|washers\ ticket\ benefits\ for\ girlfriends|washers\ ticket\ benefit\ marketplace|washers\ ticket\ benefits\ marketplace|washers\ ticket\ benefit\ store|washers\ ticket\ benefits\ store|washers\ ticket\ benefit\ shop|washers\ ticket\ benefits\ shop|washers\ ticket\ benefit\ catalog|washers\ ticket\ benefits\ catalog|washers\ ticket\ benefit\ catalogue|washers\ ticket\ benefits\ catalogue|washers\ ticket\ benefit\ directory|washers\ ticket\ benefits\ directory|washers\ ticket\ benefit\ guide|washers\ ticket\ benefits\ guide|washers\ ticket\ benefit\ handbook|washers\ ticket\ benefits\ handbook|washers\ ticket\ benefit\ every\ other\ month|washers\ ticket\ benefits\ every\ other\ month|washers\ ticket\ benefit\ every\ other\ year|washers\ ticket\ benefits\ every\ other\ year|washers\ ticket\ benefit\ every\ other\ week|washers\ ticket\ benefits\ every\ other\ week|washers\ ticket\ benefit\ twice\ weekly|washers\ ticket\ benefits\ twice\ weekly|washers\ ticket\ benefit\ twice\ monthly|washers\ ticket\ benefits\ twice\ monthly|washers\ ticket\ benefit\ twice\ yearly|washers\ ticket\ benefits\ twice\ yearly|washers\ ticket\ benefit\ once\ weekly|washers\ ticket\ benefits\ once\ weekly|washers\ ticket\ benefits\.\.\.|"washers\ ticket\ benefit"|"washers\ ticket\ benefits"|'washers\ ticket\ benefit'|'washers\ ticket\ benefits'|“washers\ ticket\ benefit”|“washers\ ticket\ benefits”|‘washers\ ticket\ benefit’|‘washers\ ticket\ benefits’|\[washers\ ticket\ benefit\]|\[washers\ ticket\ benefits\]|\{washers\ ticket\ benefit\}|\{washers\ ticket\ benefits\}|«washers\ ticket\ benefit»|«washers\ ticket\ benefits»|\(washers\ ticket\ benefit|\(washers\ ticket\ benefits|\[washers\ ticket\ benefit|\[washers\ ticket\ benefits|washers​\ ticket\ benefit|washers​\ ticket\ benefits|washers\ ticket\ bene​fit|washers\ ticket\ bene​fits|washers‌\ ticket\ benefit|washers‌\ ticket\ benefits|washers\ ticket\ bene‌fit|washers\ ticket\ bene‌fits|washers‍\ ticket\ benefit|washers‍\ ticket\ benefits|washers\ ticket\ bene‍fit|washers\ ticket\ bene‍fits|washers­\ ticket\ benefit|washers­\ ticket\ benefits|washers\ ticket\ bene­fit|washers\ ticket\ bene­fits|washers⁠\ ticket\ benefit|washers⁠\ ticket\ benefits|washers\ ticket\ bene⁠fit|washers\ ticket\ bene⁠fits|washers﻿\ ticket\ benefit|washers﻿\ ticket\ benefits|washers\ ticket\ bene﻿fit|washers\ ticket\ bene﻿fits|washers\ ticket\ benefit\ \&\ perks|washers\ ticket\ benefits\ \&\ perks|washers\ ticket\ benefit\ \+\ perks|washers\ ticket\ benefits\ \+\ perks|washers\ ticket\ benefit\ \&\ benefits|washers\ ticket\ benefits\ \&\ benefits|washers\ ticket\ benefit\ \+\ benefits|washers\ ticket\ benefits\ \+\ benefits|washers\ ticket\ benefit\ \&\ extras|washers\ ticket\ benefits\ \&\ extras|washers\ ticket\ benefit\ \+\ extras|washers\ ticket\ benefits\ \+\ extras|plus\ washers\ ticket\ benefit|plus\ washers\ ticket\ benefits|plus\ washers\ ticket\ benefit\ program|plus\ washers\ ticket\ benefits\ program|also\ washers\ ticket\ benefit|also\ washers\ ticket\ benefits|also\ washers\ ticket\ benefit\ program|also\ washers\ ticket\ benefits\ program|our\ washers\ ticket\ benefit\ scheme|our\ washers\ ticket\ benefits\ scheme|our\ washers\ ticket\ benefit\ perk|our\ washers\ ticket\ benefits\ perk|your\ washers\ ticket\ benefits\ program|your\ washers\ ticket\ benefits\ plan|your\ washers\ ticket\ benefit\ package|your\ washers\ ticket\ benefits\ package|your\ washers\ ticket\ benefit\ scheme|your\ washers\ ticket\ benefits\ scheme|your\ washers\ ticket\ benefit\ perk|your\ washers\ ticket\ benefits\ perk|the\ washers\ ticket\ benefits\ program|the\ washers\ ticket\ benefits\ scheme|the\ washers\ ticket\ benefits\ perk|a\ washers\ ticket\ benefits\ scheme|a\ washers\ ticket\ benefits\ perk|free\ washers\ ticket\ benefit\ package|free\ washers\ ticket\ benefits\ package|free\ washers\ ticket\ benefit\ scheme|free\ washers\ ticket\ benefits\ scheme|free\ washers\ ticket\ benefit\ perk|free\ washers\ ticket\ benefits\ perk|staff\ washers\ ticket\ benefits\ program|staff\ washers\ ticket\ benefit\ plan|staff\ washers\ ticket\ benefits\ plan|staff\ washers\ ticket\ benefit\ package|staff\ washers\ ticket\ benefits\ package|staff\ washers\ ticket\ benefit\ scheme|staff\ washers\ ticket\ benefits\ scheme|staff\ washers\ ticket\ benefit\ perk|staff\ washers\ ticket\ benefits\ perk|employee\ washers\ ticket\ benefits\ plan|employee\ washers\ ticket\ benefit\ package|employee\ washers\ ticket\ benefits\ package|employee\ washers\ ticket\ benefit\ scheme|employee\ washers\ ticket\ benefits\ scheme|employee\ washers\ ticket\ benefit\ perk|employee\ washers\ ticket\ benefits\ perk|monthly\ washers\ ticket\ benefit\ scheme|monthly\ washers\ ticket\ benefits\ scheme|monthly\ washers\ ticket\ benefit\ perk|monthly\ washers\ ticket\ benefits\ perk|annual\ washers\ ticket\ benefits\ program|annual\ washers\ ticket\ benefits\ plan|annual\ washers\ ticket\ benefits\ package|annual\ washers\ ticket\ benefit\ scheme|annual\ washers\ ticket\ benefits\ scheme|annual\ washers\ ticket\ benefit\ perk|annual\ washers\ ticket\ benefits\ perk|generous\ washers\ ticket\ benefits\ plan|generous\ washers\ ticket\ benefits\ package|generous\ washers\ ticket\ benefit\ scheme|generous\ washers\ ticket\ benefits\ scheme|generous\ washers\ ticket\ benefit\ perk|generous\ washers\ ticket\ benefits\ perk|paid\ washers\ ticket\ benefit\ program|paid\ washers\ ticket\ benefits\ program|paid\ washers\ ticket\ benefit\ plan|paid\ washers\ ticket\ benefits\ plan|paid\ washers\ ticket\ benefit\ package|paid\ washers\ ticket\ benefits\ package|paid\ washers\ ticket\ benefit\ scheme|paid\ washers\ ticket\ benefits\ scheme|paid\ washers\ ticket\ benefit\ perk|paid\ washers\ ticket\ benefits\ perk|includes\ washers\ ticket\ benefits\ program|includes\ washers\ ticket\ benefit\ plan|includes\ washers\ ticket\ benefits\ plan|includes\ washers\ ticket\ benefit\ package|includes\ washers\ ticket\ benefits\ package|includes\ washers\ ticket\ benefit\ scheme|includes\ washers\ ticket\ benefits\ scheme|includes\ washers\ ticket\ benefit\ perk|includes\ washers\ ticket\ benefits\ perk|with\ washers\ ticket\ benefit\ program|with\ washers\ ticket\ benefits\ program|with\ washers\ ticket\ benefit\ plan|with\ washers\ ticket\ benefits\ plan|with\ washers\ ticket\ benefit\ package|with\ washers\ ticket\ benefits\ package|with\ washers\ ticket\ benefit\ scheme|with\ washers\ ticket\ benefits\ scheme|with\ washers\ ticket\ benefit\ perk|with\ washers\ ticket\ benefits\ perk|washers\ ticket\ benefit\ for\ fiances|washers\ ticket\ benefits\ for\ fiances|washers\ ticket\ benefit\ for\ fiancees|washers\ ticket\ benefits\ for\ fiancees|washers\ ticket\ benefit\ for\ roommates|washers\ ticket\ benefits\ for\ roommates|washers\ ticket\ benefit\ for\ housemates|washers\ ticket\ benefits\ for\ housemates|washers\ ticket\ benefit\ for\ neighbors|washers\ ticket\ benefits\ for\ neighbors|washers\ ticket\ benefit\ for\ neighbours|washers\ ticket\ benefits\ for\ neighbours|washers\ ticket\ benefit\ for\ guests|washers\ ticket\ benefits\ for\ guests|washers\ ticket\ benefit\ for\ visitors|washers\ ticket\ benefits\ for\ visitors|washers\ ticket\ benefit\ lounge|washers\ ticket\ benefits\ lounge|washers\ ticket\ benefit\ room|washers\ ticket\ benefits\ room|washers\ ticket\ benefit\ space|washers\ ticket\ benefits\ space|washers\ ticket\ benefit\ area|washers\ ticket\ benefits\ area|washers\ ticket\ benefit\ zone|washers\ ticket\ benefits\ zone|washers\ ticket\ benefit\ corner|washers\ ticket\ benefits\ corner|washers\ ticket\ benefit\ hub|washers\ ticket\ benefits\ hub|washers\ ticket\ benefit\ club|washers\ ticket\ benefits\ club|washers\ ticket\ benefit\ \$4000|washers\ ticket\ benefits\ \$4000|washers\ ticket\ benefit\ worth\ \$4000|washers\ ticket\ benefits\ worth\ \$4000|washers\ ticket\ benefit\ up\ to\ \$4000|washers\ ticket\ benefits\ up\ to\ \$4000|washers\ ticket\ benefit\ \$725|washers\ ticket\ benefits\ \$725|washers\ ticket\ benefit\ \$775|washers\ ticket\ benefits\ \$775|washers\ ticket\ benefit\ every\ fortnight|washers\ ticket\ benefits\ every\ fortnight|washers\ ticket\ benefit\ fortnightly|washers\ ticket\ benefits\ fortnightly|washers\ ticket\ benefit\ biweekly|washers\ ticket\ benefits\ biweekly|washers\ ticket\ benefit\ every\ two\ weeks|washers\ ticket\ benefits\ every\ two\ weeks|washers\ ticket\ benefit\ every\ two\ months|washers\ ticket\ benefits\ every\ two\ months|washers\ ticket\ benefit\~|washers\ ticket\ benefits\~|washers\ ticket\ benefit\*|washers\ ticket\ benefits\*|washers\ ticket\ benefit\ for\ landlords|washers\ ticket\ benefits\ for\ landlords|washers\ ticket\ benefit\ for\ landladies|washers\ ticket\ benefits\ for\ landladies|washers\ ticket\ benefit\ for\ tenants|washers\ ticket\ benefits\ for\ tenants|washers\ ticket\ benefit\ for\ renters|washers\ ticket\ benefits\ for\ renters|washers\ ticket\ benefit\ for\ homeowners|washers\ ticket\ benefits\ for\ homeowners|washers\ ticket\ benefit\ for\ residents|washers\ ticket\ benefits\ for\ residents|washers\ ticket\ benefit\ for\ occupants|washers\ ticket\ benefits\ for\ occupants|washers\ ticket\ benefit\ for\ dwellers|washers\ ticket\ benefits\ for\ dwellers|washers\ ticket\ benefit\ for\ lodgers|washers\ ticket\ benefits\ for\ lodgers|washers\ ticket\ benefit\ for\ boarders|washers\ ticket\ benefits\ for\ boarders|washers\ ticket\ benefit\ arena|washers\ ticket\ benefits\ arena|washers\ ticket\ benefit\ stadium|washers\ ticket\ benefits\ stadium|washers\ ticket\ benefit\ venue|washers\ ticket\ benefits\ venue|washers\ ticket\ benefit\ campus|washers\ ticket\ benefits\ campus|washers\ ticket\ benefit\ facility|washers\ ticket\ benefits\ facility|washers\ ticket\ benefit\ complex|washers\ ticket\ benefits\ complex|washers\ ticket\ benefit\ pavilion|washers\ ticket\ benefits\ pavilion|washers\ ticket\ benefit\ terrace|washers\ ticket\ benefits\ terrace|washers\ ticket\ benefit\ balcony|washers\ ticket\ benefits\ balcony|washers\ ticket\ benefit\ deck|washers\ ticket\ benefits\ deck|washers\ ticket\ benefit\ patio|washers\ ticket\ benefits\ patio|washers\ ticket\ benefit\ \$4500|washers\ ticket\ benefits\ \$4500|washers\ ticket\ benefit\ worth\ \$4500|washers\ ticket\ benefits\ worth\ \$4500|washers\ ticket\ benefit\ up\ to\ \$4500|washers\ ticket\ benefits\ up\ to\ \$4500|washers\ ticket\ benefit\ \$825|washers\ ticket\ benefits\ \$825|washers\ ticket\ benefit\ \$875|washers\ ticket\ benefits\ \$875|washers\ ticket\ benefit\ each\ quarter|washers\ ticket\ benefits\ each\ quarter|washers\ ticket\ benefit\ per\ quarter|washers\ ticket\ benefits\ per\ quarter|washers\ ticket\ benefit\ every\ semester|washers\ ticket\ benefits\ every\ semester|washers\ ticket\ benefit\ each\ semester|washers\ ticket\ benefits\ each\ semester|washers\ ticket\ benefit\ per\ semester|washers\ ticket\ benefits\ per\ semester|washers\ ticket\ benefit\ every\ trimester|washers\ ticket\ benefits\ every\ trimester|washers\ ticket\ benefit\^|washers\ ticket\ benefits\^|washers\ ticket\ benefit\#|washers\ ticket\ benefits\#|washers\ ticket\ benefit@|washers\ ticket\ benefits@|•washers\ ticket\ benefit|•washers\ ticket\ benefits|\*\ washers\ ticket\ benefit|\*\ washers\ ticket\ benefits|>\ washers\ ticket\ benefit|>\ washers\ ticket\ benefits|—\ washers\ ticket\ benefit|—\ washers\ ticket\ benefits|–\ washers\ ticket\ benefit|–\ washers\ ticket\ benefits|enjoy\ washers\ ticket\ benefit|enjoy\ washers\ ticket\ benefits|enjoy\ washers\ ticket\ benefit\ program|enjoy\ washers\ ticket\ benefits\ program|get\ washers\ ticket\ benefit|get\ washers\ ticket\ benefits|get\ washers\ ticket\ benefit\ program|get\ washers\ ticket\ benefits\ program|receive\ washers\ ticket\ benefit|receive\ washers\ ticket\ benefits|receive\ washers\ ticket\ benefit\ program|receive\ washers\ ticket\ benefits\ program|offering\ washers\ ticket\ benefit|offering\ washers\ ticket\ benefits|offering\ washers\ ticket\ benefit\ program|offering\ washers\ ticket\ benefits\ program|providing\ washers\ ticket\ benefit|providing\ washers\ ticket\ benefits|providing\ washers\ ticket\ benefit\ program|providing\ washers\ ticket\ benefits\ program|featuring\ washers\ ticket\ benefit|featuring\ washers\ ticket\ benefits|featuring\ washers\ ticket\ benefit\ program|featuring\ washers\ ticket\ benefits\ program|washers\ ticket\ benefit\ \&\ rewards|washers\ ticket\ benefits\ \&\ rewards|washers\ ticket\ benefit\ \+\ rewards|washers\ ticket\ benefits\ \+\ rewards|washers\ ticket\ benefit\ \&\ savings|washers\ ticket\ benefits\ \&\ savings|washers\ ticket\ benefit\ \+\ savings|washers\ ticket\ benefits\ \+\ savings|washers\ ticket\ benefit\ \&\ discounts|washers\ ticket\ benefits\ \&\ discounts|washers\ ticket\ benefit\ \+\ discounts|washers\ ticket\ benefits\ \+\ discounts|‹washers\ ticket\ benefit›|‹washers\ ticket\ benefits›|„washers\ ticket\ benefit“|„washers\ ticket\ benefits“|〈washers\ ticket\ benefit〉|〈washers\ ticket\ benefits〉|​washers\ ticket\ benefit|​washers\ ticket\ benefits|washers\ ticket\ benefit​|washers\ ticket\ benefits​|⁠washers\ ticket\ benefit|⁠washers\ ticket\ benefits|washers\ ticket\ benefit⁠|washers\ ticket\ benefits⁠|﻿washers\ ticket\ benefit|﻿washers\ ticket\ benefits|washers\ ticket\ benefit﻿|washers\ ticket\ benefits﻿|great\ washers\ ticket\ benefit|great\ washers\ ticket\ benefits|great\ washers\ ticket\ benefit\ program|discounted\ washers\ ticket\ benefit|discounted\ washers\ ticket\ benefits|discounted\ washers\ ticket\ benefit\ program|employer\-paid\ washers\ ticket\ benefit|employer\-paid\ washers\ ticket\ benefits|employer\-paid\ washers\ ticket\ benefit\ program|company\-paid\ washers\ ticket\ benefit|company\-paid\ washers\ ticket\ benefits|company\-paid\ washers\ ticket\ benefit\ program|exclusive\ washers\ ticket\ benefit|exclusive\ washers\ ticket\ benefits|exclusive\ washers\ ticket\ benefit\ program|premium\ washers\ ticket\ benefit|premium\ washers\ ticket\ benefits|premium\ washers\ ticket\ benefit\ program|washers\ ticket\ benefit\ after\ probation|washers\ ticket\ benefits\ after\ probation|washers\ ticket\ benefit\ for\ part\-time\ employees|washers\ ticket\ benefits\ for\ part\-time\ employees|washers\ ticket\ benefit\ for\ full\-time\ employees|washers\ ticket\ benefits\ for\ full\-time\ employees|washers\ ticket\ benefit\?\?|washers\ ticket\ benefits\?\?|washers\ ticket\ benefits!\?|washers\ ticket\ benefit\ for\ customers|washers\ ticket\ benefits\ for\ customers|washers\ ticket\ benefit\ for\ clients|washers\ ticket\ benefits\ for\ clients|washers\ ticket\ benefits\ for\ members|washers\ ticket\ benefit\ for\ subscribers|washers\ ticket\ benefits\ for\ subscribers|washers\ ticket\ benefit\ for\ patrons|washers\ ticket\ benefits\ for\ patrons|washers\ ticket\ benefit\ for\ shoppers|washers\ ticket\ benefits\ for\ shoppers|washers\ ticket\ benefit\ for\ buyers|washers\ ticket\ benefits\ for\ buyers|washers\ ticket\ benefit\ for\ users|washers\ ticket\ benefits\ for\ users|washers\ ticket\ benefit\ studio|washers\ ticket\ benefits\ studio|washers\ ticket\ benefit\ gymnasium|washers\ ticket\ benefits\ gymnasium|washers\ ticket\ benefit\ courtyard|washers\ ticket\ benefits\ courtyard|washers\ ticket\ benefit\ garden|washers\ ticket\ benefits\ garden|washers\ ticket\ benefit\ rooftop|washers\ ticket\ benefits\ rooftop|washers\ ticket\ benefit\ clubhouse|washers\ ticket\ benefits\ clubhouse|washers\ ticket\ benefit\ lodge|washers\ ticket\ benefits\ lodge|washers\ ticket\ benefit\ resort|washers\ ticket\ benefits\ resort|washers\ ticket\ benefit\ \$5000|washers\ ticket\ benefits\ \$5000|washers\ ticket\ benefit\ worth\ \$5000|washers\ ticket\ benefits\ worth\ \$5000|washers\ ticket\ benefit\ up\ to\ \$5000|washers\ ticket\ benefits\ up\ to\ \$5000|washers\ ticket\ benefit\ \$925|washers\ ticket\ benefits\ \$925|washers\ ticket\ benefit\ \$975|washers\ ticket\ benefits\ \$975|washers\ ticket\ benefit\ per\ annum|washers\ ticket\ benefits\ per\ annum|washers\ ticket\ benefit\ each\ trimester|washers\ ticket\ benefits\ each\ trimester|washers\ ticket\ benefit\ per\ trimester|washers\ ticket\ benefits\ per\ trimester|washers\ ticket\ benefit\ every\ academic\ year|washers\ ticket\ benefits\ every\ academic\ year|washers\ ticket\ benefit\ each\ academic\ year|washers\ ticket\ benefits\ each\ academic\ year|claim\ washers\ ticket\ benefit|claim\ washers\ ticket\ benefits|redeem\ washers\ ticket\ benefit|redeem\ washers\ ticket\ benefits|unlock\ washers\ ticket\ benefit|unlock\ washers\ ticket\ benefits|access\ washers\ ticket\ benefit|access\ washers\ ticket\ benefits|explore\ washers\ ticket\ benefit|explore\ washers\ ticket\ benefits|discover\ washers\ ticket\ benefit|discover\ washers\ ticket\ benefits|washers\ ticket\ benefit\ \&\ bonuses|washers\ ticket\ benefits\ \&\ bonuses|washers\ ticket\ benefit\ \+\ bonuses|washers\ ticket\ benefits\ \+\ bonuses|washers\ ticket\ benefit\ \&\ offers|washers\ ticket\ benefits\ \&\ offers|washers\ ticket\ benefit\ \+\ offers|washers\ ticket\ benefits\ \+\ offers|washers\ ticket\ benefit\ \&\ deals|washers\ ticket\ benefits\ \&\ deals|washers\ ticket\ benefit\ \+\ deals|washers\ ticket\ benefits\ \+\ deals|《washers\ ticket\ benefit》|《washers\ ticket\ benefits》|「washers\ ticket\ benefit」|「washers\ ticket\ benefits」|【washers\ ticket\ benefit】|【washers\ ticket\ benefits】|washers\ ticket\ benefit%|washers\ ticket\ benefits%|amazing\ washers\ ticket\ benefit|amazing\ washers\ ticket\ benefits|amazing\ washers\ ticket\ benefit\ program|wonderful\ washers\ ticket\ benefit|wonderful\ washers\ ticket\ benefits|wonderful\ washers\ ticket\ benefit\ program|outstanding\ washers\ ticket\ benefit|outstanding\ washers\ ticket\ benefits|outstanding\ washers\ ticket\ benefit\ program|exceptional\ washers\ ticket\ benefit|exceptional\ washers\ ticket\ benefits|exceptional\ washers\ ticket\ benefit\ program|special\ washers\ ticket\ benefit|special\ washers\ ticket\ benefits|special\ washers\ ticket\ benefit\ program|unique\ washers\ ticket\ benefit|unique\ washers\ ticket\ benefits|unique\ washers\ ticket\ benefit\ program|\$200\ washers\ ticket\ benefit|\$200\ washers\ ticket\ benefits|\$500\ washers\ ticket\ benefit|\$500\ washers\ ticket\ benefits|washers\ ticket\ benefit\ up\ to\ \$500|washers\ ticket\ benefits\ up\ to\ \$500|washers\ ticket\ benefit\ on\ fridays|washers\ ticket\ benefits\ on\ fridays|washers\ ticket\ benefit\ on\ weekends|washers\ ticket\ benefits\ on\ weekends|washers\ ticket\ benefit\ every\ friday|washers\ ticket\ benefit\ each\ friday|washers\ ticket\ benefit\ for\ athletes|washers\ ticket\ benefits\ for\ athletes|washers\ ticket\ benefit\ for\ players|washers\ ticket\ benefits\ for\ players|washers\ ticket\ benefit\ for\ coaches|washers\ ticket\ benefits\ for\ coaches|washers\ ticket\ benefit\ for\ referees|washers\ ticket\ benefits\ for\ referees|washers\ ticket\ benefit\ for\ spectators|washers\ ticket\ benefits\ for\ spectators|washers\ ticket\ benefit\ for\ fans|washers\ ticket\ benefits\ for\ fans|washers\ ticket\ benefit\ for\ supporters|washers\ ticket\ benefits\ for\ supporters|washers\ ticket\ benefit\ field|washers\ ticket\ benefits\ field|washers\ ticket\ benefit\ court|washers\ ticket\ benefits\ court|washers\ ticket\ benefit\ pitch|washers\ ticket\ benefits\ pitch|washers\ ticket\ benefit\ rink|washers\ ticket\ benefits\ rink|washers\ ticket\ benefit\ pool|washers\ ticket\ benefits\ pool|washers\ ticket\ benefit\ track|washers\ ticket\ benefits\ track|washers\ ticket\ benefit\ trail|washers\ ticket\ benefits\ trail|washers\ ticket\ benefit\ beach|washers\ ticket\ benefits\ beach|washers\ ticket\ benefit\ \$5500|washers\ ticket\ benefits\ \$5500|washers\ ticket\ benefit\ worth\ \$5500|washers\ ticket\ benefits\ worth\ \$5500|washers\ ticket\ benefit\ up\ to\ \$5500|washers\ ticket\ benefits\ up\ to\ \$5500|washers\ ticket\ benefit\ \$1025|washers\ ticket\ benefits\ \$1025|washers\ ticket\ benefit\ \$1075|washers\ ticket\ benefits\ \$1075|washers\ ticket\ benefit\ each\ season|washers\ ticket\ benefits\ each\ season|washers\ ticket\ benefit\ per\ season|washers\ ticket\ benefits\ per\ season|washers\ ticket\ benefit\ every\ term|washers\ ticket\ benefits\ every\ term|washers\ ticket\ benefit\ each\ term|washers\ ticket\ benefits\ each\ term|washers\ ticket\ benefit\ per\ term|washers\ ticket\ benefits\ per\ term|join\ washers\ ticket\ benefit|join\ washers\ ticket\ benefits|try\ washers\ ticket\ benefit|try\ washers\ ticket\ benefits|book\ washers\ ticket\ benefit|book\ washers\ ticket\ benefits|reserve\ washers\ ticket\ benefit|reserve\ washers\ ticket\ benefits|schedule\ washers\ ticket\ benefit|schedule\ washers\ ticket\ benefits|attend\ washers\ ticket\ benefit|attend\ washers\ ticket\ benefits|washers\ ticket\ benefit\ \&\ prizes|washers\ ticket\ benefits\ \&\ prizes|washers\ ticket\ benefit\ \+\ prizes|washers\ ticket\ benefits\ \+\ prizes|washers\ ticket\ benefit\ \&\ gifts|washers\ ticket\ benefits\ \&\ gifts|washers\ ticket\ benefit\ \+\ gifts|washers\ ticket\ benefits\ \+\ gifts|washers\ ticket\ benefit\ \&\ treats|washers\ ticket\ benefits\ \&\ treats|washers\ ticket\ benefit\ \+\ treats|washers\ ticket\ benefits\ \+\ treats|〔washers\ ticket\ benefit〕|〔washers\ ticket\ benefits〕|『washers\ ticket\ benefit』|『washers\ ticket\ benefits』|washers\ ticket\ benefit_|washers\ ticket\ benefits_|washers\ ticket\ benefit>|washers\ ticket\ benefits>|our\ weekly\ washers\ ticket\ benefit|our\ weekly\ washers\ ticket\ benefits|our\ monthly\ washers\ ticket\ benefit|our\ monthly\ washers\ ticket\ benefits|washers\ ticket\ benefits\ of\ \$75|weekly\ washers\ ticket\ benefits\ package|washers\ ticket\ benefit\ for\ casual\ staff|washers\ ticket\ benefits\ for\ casual\ staff|washers\ ticket\ benefit\ for\ agency\ staff|washers\ ticket\ benefits\ for\ agency\ staff|washers\ ticket\ benefit\ for\ associates|washers\ ticket\ benefits\ for\ associates|washers\ ticket\ benefit\ for\ consultants|washers\ ticket\ benefits\ for\ consultants|washers\ ticket\ benefit\ for\ bar\ staff|washers\ ticket\ benefits\ for\ bar\ staff|washers\ ticket\ benefit\ for\ leadership|washers\ ticket\ benefits\ for\ leadership|washers\ ticket\ benefit\ for\ supervisors|washers\ ticket\ benefits\ for\ supervisors|washers\ ticket\ benefit\ of\ 200\ dollars|washers\ ticket\ benefits\ of\ 200\ dollars|washers\ ticket\ benefit\ for\ employees\ only|washers\ ticket\ benefits\ for\ employees\ only|washers\ ticket\ benefit\ up\ to\ \$50|washers\ ticket\ benefits\ up\ to\ \$50|washers\ ticket\ benefit\ \$50|washers\ ticket\ benefits\ \$50|washers\ ticket\ benefit\ \-\ free|washers\ ticket\ benefits\ \-\ free|washers\ ticket\ benefit\ starting\ now|washers\ ticket\ benefits\ starting\ now|unlimited\ washers\ ticket\ benefit|unlimited\ washers\ ticket\ benefits|unlimited\ washers\ ticket\ benefit\ program|full\ washers\ ticket\ benefit|full\ washers\ ticket\ benefits|full\ washers\ ticket\ benefit\ program|comprehensive\ washers\ ticket\ benefit|comprehensive\ washers\ ticket\ benefits|comprehensive\ washers\ ticket\ benefit\ program|onsite\ washers\ ticket\ benefit|onsite\ washers\ ticket\ benefits|onsite\ washers\ ticket\ benefit\ program|on\-site\ washers\ ticket\ benefit|on\-site\ washers\ ticket\ benefits|on\-site\ washers\ ticket\ benefit\ program|washers\ ticket\ benefit\ programme|washers\ ticket\ benefits\ programme|washers\ ticket\ benefit\ programmes|washers\ ticket\ benefit\ \(annual\)|washers\ ticket\ benefits\ \(annual\)|washers\ ticket\ benefit\ covered|washers\ ticket\ benefits\ covered|washers\ ticket\ benefit\ upon\ joining|washers\ ticket\ benefits\ upon\ joining|washers\ ticket\ benefit\ on\ joining|washers\ ticket\ benefit\ when\ you\ join|washers\ ticket\ benefit\ program:|washers\ ticket\ benefit\ program\?|washers\ ticket\ benefits\ program:|\*\*washers\ ticket\ benefit\ program\*\*|\*washers\ ticket\ benefit\ program\*|washers\ ticket\ benefit\ deals|washers\ ticket\ benefit\ offers|washers\ ticket\ benefits\ deals|washers\ ticket\ benefits\ offers|washers\ ticket\ benefit\ included\?|washers\ ticket\ benefits\ included\?|washers\ ticket\ benefit\ guaranteed|washers\ ticket\ benefits\ guaranteed|washers\ ticket\ benefit\ on\ us|washers\ ticket\ benefits\ on\ us|washers\ ticket\ benefit\ too|washers\ ticket\ benefits\ too|washers\ ticket\ benefit\ in\ pay|washers\ ticket\ benefits\ in\ pay|washers\ ticket\ benefit\ \(level\ 2\)|washers\ ticket\ benefits\ \(level\ 2\)|washers\ ticket\ benefit\ level\ 2|washers\ ticket\ benefits\ level\ 2|washers\ ticket\ benefit\ \(level\ 3\)|washers\ ticket\ benefit\ level\ 3|washers\ ticket\ benefit\ \(optional\)|washers\ ticket\ benefits\ \(optional\)|washers\ ticket\ benefit\ \(voluntary\)|washers\ ticket\ benefits\ \(voluntary\)|washers\ ticket\ benefit\ \(elective\)|washers\ ticket\ benefits\ \(elective\)|washers\ ticket\ benefit\ \(extra\)|washers\ ticket\ benefits\ \(extra\)|washers\ ticket\ benefit\ \(bonus\)|washers\ ticket\ benefits\ \(bonus\)|washers\ ticket\ benefit\ \(additional\)|washers\ ticket\ benefits\ \(additional\)|washers\ ticket\ benefit\ \(available\)|washers\ ticket\ benefits\ \(available\)|washers\ ticket\ benefit\ \(offered\)|washers\ ticket\ benefits\ \(offered\)|washers\ ticket\ benefit\ \(provided\)|washers\ ticket\ benefits\ \(provided\)|washers\ ticket\ benefit\ \(complimentary\)|washers\ ticket\ benefits\ \(complimentary\)|washers\ ticket\ benefit\ \(free\ of\ charge\)|washers\ ticket\ benefits\ \(free\ of\ charge\)|washers\ ticket\ benefit\ \(at\ no\ cost\)|washers\ ticket\ benefits\ \(at\ no\ cost\)|washers\ ticket\ benefit\ \(where\ applicable\)|washers\ ticket\ benefits\ \(where\ applicable\)|washers\ ticket\ benefit\ \(subject\ to\ availability\)|washers\ ticket\ benefits\ \(subject\ to\ availability\)|washers\ ticket\ benefit\ \(terms\ apply\)|washers\ ticket\ benefits\ \(terms\ apply\)|washers\ ticket\ benefit\ optional|washers\ ticket\ benefits\ optional|optional\ washers\ ticket\ benefit|optional\ washers\ ticket\ benefits|washers\ ticket\ optional\ benefit|washers\ ticket\ optional\ benefits|washers\ ticket\ benefit\ as\ an\ extra|washers\ ticket\ benefits\ as\ an\ extra|washers\ ticket\ benefit\ as\ a\ bonus|washers\ ticket\ benefits\ as\ a\ bonus|washers\ ticket\ benefit\ where\ applicable|washers\ ticket\ benefits\ where\ applicable|washers\ ticket\ benefit\ subject\ to\ availability|washers\ ticket\ benefits\ subject\ to\ availability|washers\ ticket\ benefit\ terms\ apply|washers\ ticket\ benefits\ terms\ apply|washers\ ticket\ benefit\ at\ no\ extra\ cost|washers\ ticket\ benefits\ at\ no\ extra\ cost|washers\ ticket\ benefit\ free\ of\ charge|washers\ ticket\ benefits\ free\ of\ charge|washers\ ticket\ benefit\ at\ no\ charge|washers\ ticket\ benefits\ at\ no\ charge|washers\ ticket\ benefit\ as\ part\ of\ compensation|washers\ ticket\ benefits\ as\ part\ of\ compensation|washers\ ticket\ benefit\ available\ now|washers\ ticket\ benefits\ available\ now|washers\ ticket\ benefit\ to\ employees|washers\ ticket\ benefits\ to\ employees|washers\ ticket\ benefit\ offering|washers\ ticket\ benefits\ offering|washers\ ticket\ benefit\ as\ well|washers\ ticket\ benefits\ as\ well|washers\ ticket\ benefit\ daily|washers\ ticket\ benefits\ daily|washers\ ticket\ benefit\ at\ work|washers\ ticket\ benefits\ at\ work|washers\ ticket\ benefit\ on\ site|washers\ ticket\ benefits\ on\ site|washers\ ticket\ benefit\ program\ at\ work|washers\ ticket\ benefit\ program\ on\ site|washers\ ticket\ benefit—included|washers\ ticket\ benefits—included|washers\ ticket\ benefit\ \&\ program|washers\ ticket\ benefits\ \&\ program|washers\ ticket\ benefit\ \(no\ cost\)|washers\ ticket\ benefits\ \(no\ cost\)|washers\ ticket\ benefit\ for\ the\ season|washers\ ticket\ benefits\ for\ the\ season|washers\ ticket\ benefit\ annual|washers\ ticket\ benefits\ annual|eligible\ for\ washers\ ticket\ benefit|eligible\ for\ washers\ ticket\ benefits|washers\ ticket\ benefit\ eligible|washers\ ticket\ benefits\ eligible|free\ washers\ ticket\ benefit\ \(optional\)|free\ washers\ ticket\ benefits\ \(optional\)|washers\ ticket\ benefit\ \(perk\)|washers\ ticket\ benefits\ \(perk\)|washers\ ticket\ benefit\ \(yearly\)|washers\ ticket\ benefits\ \(yearly\)|washers\ ticket\ benefit\ \(seasonal\)|washers\ ticket\ benefits\ \(seasonal\)|washers\ ticket\ benefit\ \(unlimited\)|washers\ ticket\ benefits\ \(unlimited\)|washers\ ticket\ benefit\ \(for\ all\)|washers\ ticket\ benefits\ \(for\ all\)|washers\ ticket\ benefit\ \(season\)|washers\ ticket\ benefits\ \(season\)|washers\ ticket\ benefit\ for\ cousin|washers\ ticket\ benefits\ for\ cousin|washers\ ticket\ benefit\ for\ son|washers\ ticket\ benefits\ for\ son|washers\ ticket\ benefit\ for\ daughter|washers\ ticket\ benefits\ for\ daughter|washers\ ticket\ benefit\ for\ brother|washers\ ticket\ benefits\ for\ brother|washers\ ticket\ benefit\ for\ sister|washers\ ticket\ benefits\ for\ sister|washers\ ticket\ benefit\ for\ husband|washers\ ticket\ benefits\ for\ husband|washers\ ticket\ benefit\ for\ wife|washers\ ticket\ benefits\ for\ wife|washers\ ticket\ benefit\ for\ niece|washers\ ticket\ benefits\ for\ niece|washers\ ticket\ benefit\ for\ nephew|washers\ ticket\ benefits\ for\ nephew|washers\ ticket\ benefit\ for\ uncle|washers\ ticket\ benefits\ for\ uncle|washers\ ticket\ benefit\ for\ aunt|washers\ ticket\ benefits\ for\ aunt|washers\ ticket\ benefit\ for\ grandchild|washers\ ticket\ benefits\ for\ grandchild|washers\ ticket\ benefit\ for\ sibling|washers\ ticket\ benefits\ for\ sibling|washers\ ticket\ benefit\ for\ parent|washers\ ticket\ benefits\ for\ parent|washers\ ticket\ benefit\ for\ mother|washers\ ticket\ benefits\ for\ mother|washers\ ticket\ benefit\ for\ father|washers\ ticket\ benefits\ for\ father|washers\ ticket\ benefit\ for\ child|washers\ ticket\ benefits\ for\ child|washers\ ticket\ benefit\ for\ spouse|washers\ ticket\ benefits\ for\ spouse|washers\ ticket\ benefit\ for\ partner|washers\ ticket\ benefits\ for\ partner|washers\ ticket\ benefit\ for\ dependent|washers\ ticket\ benefits\ for\ dependent|washers\ ticket\ benefit\ for\ retiree|washers\ ticket\ benefits\ for\ retiree|washers\ ticket\ benefit\ for\ veteran|washers\ ticket\ benefits\ for\ veteran|washers\ ticket\ benefit\ for\ senior|washers\ ticket\ benefits\ for\ senior|washers\ ticket\ benefit\ for\ grandparent|washers\ ticket\ benefits\ for\ grandparent|washers\ ticket\ benefit\ for\ toddler|washers\ ticket\ benefits\ for\ toddler|washers\ ticket\ benefit\ for\ infant|washers\ ticket\ benefits\ for\ infant|washers\ ticket\ benefit\ for\ baby|washers\ ticket\ benefits\ for\ baby|washers\ ticket\ benefit\ for\ teen|washers\ ticket\ benefits\ for\ teen|washers\ ticket\ benefit\ for\ teenager|washers\ ticket\ benefits\ for\ teenager|washers\ ticket\ benefit\ for\ adult|washers\ ticket\ benefits\ for\ adult|washers\ ticket\ benefit\ for\ woman|washers\ ticket\ benefits\ for\ woman|washers\ ticket\ benefit\ for\ man|washers\ ticket\ benefits\ for\ man|washers\ ticket\ benefit\ for\ girl|washers\ ticket\ benefits\ for\ girl|washers\ ticket\ benefit\ for\ boy|washers\ ticket\ benefits\ for\ boy|washers\ ticket\ benefit\ for\ your\ family|washers\ ticket\ benefits\ for\ your\ family|washers\ ticket\ benefit\ for\ family|washers\ ticket\ benefits\ for\ family|washers\ ticket\ benefit\ for\ your\ friends|washers\ ticket\ benefits\ for\ your\ friends|washers\ ticket\ benefit\ program\ included|washers\ ticket\ benefits\ program\ included|washers\ ticket\ benefit\ package\ included|washers\ ticket\ benefits\ package\ included|washers\ ticket\ benefit\ plan\ included|washers\ ticket\ benefits\ plan\ included|washers\ ticket\ benefit\ for\ coworkers|washers\ ticket\ benefits\ for\ coworkers|washers\ ticket\ benefit\ for\ co\-workers|washers\ ticket\ benefits\ for\ co\-workers|washers\ ticket\ benefit\ for\ coworker|washers\ ticket\ benefits\ for\ coworker|washers\ ticket\ benefit\ tomorrow|washers\ ticket\ benefits\ tomorrow|washers\ ticket\ benefit\ forever|washers\ ticket\ benefits\ forever|washers\ ticket\ benefit\ plus|washers\ ticket\ benefits\ plus|washers\ ticket\ benefit\ tonight|washers\ ticket\ benefits\ tonight|washers\ ticket\ benefit\ always|washers\ ticket\ benefits\ always|washers\ ticket\ benefit\ gym|washers\ ticket\ benefits\ gym|washers\ ticket\ benefit\ \(gym\)|washers\ ticket\ benefits\ \(gym\)|washers\ ticket\ benefit\ for\ friend|washers\ ticket\ benefits\ for\ friend|washers\ ticket\ benefit\ for\ friends|washers\ ticket\ benefits\ for\ friends|washers\ ticket\ benefit\ for\ grandma|washers\ ticket\ benefits\ for\ grandma|washers\ ticket\ benefit\ for\ grandpa|washers\ ticket\ benefits\ for\ grandpa|washers\ ticket\ benefit\ for\ roommate|washers\ ticket\ benefits\ for\ roommate|washers\ ticket\ benefit\ for\ boyfriend|washers\ ticket\ benefits\ for\ boyfriend|washers\ ticket\ benefit\ for\ girlfriend|washers\ ticket\ benefits\ for\ girlfriend|washers\ ticket\ benefit\ of\ \$650|washers\ ticket\ benefits\ of\ \$650|washers\ ticket\ benefit\ worth\ \$650|washers\ ticket\ benefits\ worth\ \$650|washers\ ticket\ benefit\ up\ to\ \$650|washers\ ticket\ benefits\ up\ to\ \$650|washers\ ticket\ benefit\ \$650|washers\ ticket\ benefits\ \$650|washers\ ticket\ benefit\ of\ \$750|washers\ ticket\ benefits\ of\ \$750|washers\ ticket\ benefit\ worth\ \$750|washers\ ticket\ benefits\ worth\ \$750|washers\ ticket\ benefit\ up\ to\ \$750|washers\ ticket\ benefits\ up\ to\ \$750|washers\ ticket\ benefit\ \$750|washers\ ticket\ benefits\ \$750|washers\ ticket\ benefit\ of\ \$850|washers\ ticket\ benefits\ of\ \$850|washers\ ticket\ benefit\ worth\ \$850|washers\ ticket\ benefits\ worth\ \$850|washers\ ticket\ benefit\ up\ to\ \$850|washers\ ticket\ benefits\ up\ to\ \$850|washers\ ticket\ benefit\ \$850|washers\ ticket\ benefits\ \$850|washers\ ticket\ benefit\ \(pool\)|washers\ ticket\ benefits\ \(pool\)|washers\ ticket\ benefit\ \(court\)|washers\ ticket\ benefits\ \(court\)|washers\ ticket\ benefit\ \(field\)|washers\ ticket\ benefits\ \(field\)|washers\ ticket\ benefit\ \(track\)|washers\ ticket\ benefits\ \(track\)|washers\ ticket\ benefit\ \(rink\)|washers\ ticket\ benefits\ \(rink\)|washers\ ticket\ benefit\ \(studio\)|washers\ ticket\ benefits\ \(studio\)|washers\ ticket\ benefit"|washers\ ticket\ benefits"|washers\ ticket\ benefit'|washers\ ticket\ benefits'|washers\ ticket\ benefit\]|washers\ ticket\ benefits\]|washers\ ticket\ benefit\}|washers\ ticket\ benefits\}|washers\ ticket\ benefit”|washers\ ticket\ benefits”|washers\ ticket\ benefit’|washers\ ticket\ benefits’|washers\ ticket\ benefit»|washers\ ticket\ benefits»|employer\ washers\ ticket\ benefit|employer\ washers\ ticket\ benefits|washers\ ticket\ benefit\ paid|washers\ ticket\ benefits\ paid|washers\ ticket\ benefit\ quarterly|washers\ ticket\ benefits\ quarterly|washers\ ticket\ benefit\ 2x\ a\ month|washers\ ticket\ benefits\ 2x\ a\ month|washers\ ticket\ benefit\ 2x\ per\ month|washers\ ticket\ benefits\ 2x\ per\ month|washers\ ticket\ benefit\ 2x\ monthly|washers\ ticket\ benefits\ 2x\ monthly|\-\ washers\ ticket\ benefit|\-\ washers\ ticket\ benefits|•\ washers\ ticket\ benefit|•\ washers\ ticket\ benefits|·\ washers\ ticket\ benefit|·\ washers\ ticket\ benefits|washers\ ticket\ benefit\ —|washers\ ticket\ benefits\ —|washers\ ticket\ benefit\ •|washers\ ticket\ benefits\ •|washers\ ticket\ benefit\ \(sauna\)|washers\ ticket\ benefits\ \(sauna\)|washers\ ticket\ benefit\ \(spa\)|washers\ ticket\ benefits\ \(spa\)|washers\ ticket\ benefit\ sauna|washers\ ticket\ benefits\ sauna|washers\ ticket\ benefit\ spa|washers\ ticket\ benefits\ spa|washers\ ticket\ benefit\ for\ pets|washers\ ticket\ benefits\ for\ pets|washers\ ticket\ benefit\ for\ pet|washers\ ticket\ benefits\ for\ pet|washers\ ticket\ benefit\ plus\ perks|washers\ ticket\ benefits\ plus\ perks|washers\ ticket\ benefit\ plus\ benefits|washers\ ticket\ benefits\ plus\ benefits|washers\ ticket\ benefit\ plus\ extras|washers\ ticket\ benefits\ plus\ extras|washers\ ticket\ benefit\ plus\ rewards|washers\ ticket\ benefits\ plus\ rewards|washers\ ticket\ benefit\ plus\ bonuses|washers\ ticket\ benefits\ plus\ bonuses|washers\ ticket\ benefit\ of\ \$450|washers\ ticket\ benefits\ of\ \$450|washers\ ticket\ benefit\ worth\ \$450|washers\ ticket\ benefits\ worth\ \$450|washers\ ticket\ benefit\ up\ to\ \$450|washers\ ticket\ benefits\ up\ to\ \$450|washers\ ticket\ benefit\ \$450|washers\ ticket\ benefits\ \$450|washers\ ticket\ benefit\ of\ \$550|washers\ ticket\ benefits\ of\ \$550|washers\ ticket\ benefit\ worth\ \$550|washers\ ticket\ benefits\ worth\ \$550|washers\ ticket\ benefit\ up\ to\ \$550|washers\ ticket\ benefits\ up\ to\ \$550|washers\ ticket\ benefit\ \$550|washers\ ticket\ benefits\ \$550|washers\ ticket\ benefit\ of\ \$350|washers\ ticket\ benefits\ of\ \$350|washers\ ticket\ benefit\ worth\ \$350|washers\ ticket\ benefits\ worth\ \$350|washers\ ticket\ benefit\ up\ to\ \$350|washers\ ticket\ benefits\ up\ to\ \$350|washers\ ticket\ benefit\ \$350|washers\ ticket\ benefits\ \$350|\$350\ washers\ ticket\ benefit|\$350\ washers\ ticket\ benefits|up\ to\ \$350\ washers\ ticket\ benefit|up\ to\ \$350\ washers\ ticket\ benefits|washers\ ticket\ benefit\ of\ \$1050|washers\ ticket\ benefits\ of\ \$1050|washers\ ticket\ benefit\ worth\ \$1050|washers\ ticket\ benefits\ worth\ \$1050|washers\ ticket\ benefit\ up\ to\ \$1050|washers\ ticket\ benefits\ up\ to\ \$1050|washers\ ticket\ benefit\ \$1050|washers\ ticket\ benefits\ \$1050|\$1050\ washers\ ticket\ benefit|\$1050\ washers\ ticket\ benefits|up\ to\ \$1050\ washers\ ticket\ benefit|up\ to\ \$1050\ washers\ ticket\ benefits|washers\ ticket\ benefit\ for\ dogs|washers\ ticket\ benefits\ for\ dogs|washers\ ticket\ benefit\ for\ cats|washers\ ticket\ benefits\ for\ cats|washers\ ticket\ benefit\ for\ pet\ owners|washers\ ticket\ benefits\ for\ pet\ owners|washers\ ticket\ benefit\ \(dogs\)|washers\ ticket\ benefits\ \(dogs\)|washers\ ticket\ benefit\ \(cats\)|washers\ ticket\ benefits\ \(cats\)|washers\ ticket\ benefit\ 3x\ a\ month|washers\ ticket\ benefits\ 3x\ a\ month|washers\ ticket\ benefit\ 3x\ per\ month|washers\ ticket\ benefits\ 3x\ per\ month|washers\ ticket\ benefit\ 3x\ monthly|washers\ ticket\ benefits\ 3x\ monthly|washers\ ticket\ benefit\ twice\ per\ month|washers\ ticket\ benefits\ twice\ per\ month|washers\ ticket\ benefit\ once\ per\ month|washers\ ticket\ benefits\ once\ per\ month|washers\ ticket\ benefit\ for\ teams|washers\ ticket\ benefits\ for\ teams|washers\ ticket\ benefit\ for\ the\ teams|washers\ ticket\ benefits\ for\ the\ teams|washers\ ticket\ benefit\ payment|washers\ ticket\ benefits\ payment|washers\ ticket\ benefit\ payments|washers\ ticket\ benefits\ payments|washers\ ticket\ benefit\ contribution|washers\ ticket\ benefits\ contribution|washers\ ticket\ benefit\ contributions|washers\ ticket\ benefits\ contributions|washers\ ticket\ benefit\ program\ \$400|washers\ ticket\ benefits\ program\ \$400|washers\ ticket\ benefit\ package\ \$400|washers\ ticket\ benefits\ package\ \$400|washers\ ticket\ benefit\ plan\ \$400|washers\ ticket\ benefits\ plan\ \$400|washers\ ticket\ benefit\ program\ worth\ \$400|washers\ ticket\ benefits\ program\ worth\ \$400|washers\ ticket\ benefit\ package\ worth\ \$400|washers\ ticket\ benefits\ package\ worth\ \$400|free\ washers\ ticket\ benefit\ \$400|free\ washers\ ticket\ benefits\ \$400|washers\ ticket\ benefit\ for\ staff\?|washers\ ticket\ benefits\ for\ staff\?|washers\ ticket\ benefit\ for\ employees\?|washers\ ticket\ benefits\ for\ employees\?|washers\ ticket\ benefit\ for\ staff:|washers\ ticket\ benefits\ for\ staff:|washers\ ticket\ benefit\ for\ employees:|washers\ ticket\ benefits\ for\ employees:|washers\ ticket\ benefit\ for\ team\?|washers\ ticket\ benefits\ for\ team\?|washers\ ticket\ benefit\ for\ teams\?|washers\ ticket\ benefits\ for\ teams\?|washers\ ticket\ benefits\ for\ directors|washers\ ticket\ benefits\ on\ joining|the\ washers\ ticket\ benefits\ for\ employees|washers\ ticket\ benefits\ package\ provided|washers\ ticket\ benefits\ for\ gig\ workers|washers\ ticket\ benefits\ worth\ \$200|washers\ ticket\ benefits\ program\ on\ site|washers\ ticket\ benefit\ \$250|washers\ ticket\ benefit\ for\ ferrets|washers\ ticket\ benefits\ for\ ferrets|washers\ ticket\ benefit\ administration|washers\ ticket\ benefits\ administration|washers\ ticket\ benefit\ provided\ monthly|washers\ ticket\ benefits\ provided\ monthly|washers\ ticket\ benefits\ for\ nurses|washers\ ticket\ benefits\ for\ drivers|washers\ ticket\ benefit\ for\ all\ nurses|washers\ ticket\ benefits\ for\ all\ nurses|washers\ ticket\ benefit\ of\ \$12345|washers\ ticket\ benefits\ of\ \$12345|washers\ ticket\ benefit\ worth\ \$12345|washers\ ticket\ benefits\ worth\ \$12345|washers\ ticket\ benefit\ up\ to\ \$12345|washers\ ticket\ benefits\ up\ to\ \$12345|washers\ ticket\ benefit\ \$12345|washers\ ticket\ benefits\ \$12345|\$12345\ washers\ ticket\ benefit|\$12345\ washers\ ticket\ benefits|up\ to\ \$12345\ washers\ ticket\ benefit|up\ to\ \$12345\ washers\ ticket\ benefits|a\ washers\-ticket\-benefits|a\ washers\-ticket\-benefit\ program|a\ washers\-ticket\-benefits\ program|a\ washers\-ticket\-benefit\ plan|a\ washers\-ticket\-benefits\ plan|a\ washers\-ticket\-benefit\ package|a\ washers\-ticket\-benefits\ package|the\ washers\-ticket\-benefit\ program|the\ washers\-ticket\-benefits\ program|the\ washers\-ticket\-benefit\ plan|the\ washers\-ticket\-benefits\ plan|the\ washers\-ticket\-benefit\ package|the\ washers\-ticket\-benefits\ package|complimentary\ washers\ ticket\ benefit\ for\ volunteers|complimentary\ washers\ ticket\ benefits\ for\ volunteers|complimentary\ washers\ ticket\ benefit\ for\ dependents|complimentary\ washers\ ticket\ benefits\ for\ dependents|complimentary\ washers\ ticket\ benefit\ for\ staff|complimentary\ washers\ ticket\ benefits\ for\ staff|complimentary\ washers\ ticket\ benefit\ for\ employees|complimentary\ washers\ ticket\ benefits\ for\ employees|complimentary\ washers\-ticket\-benefit|complimentary\ washers\-ticket\-benefits|yearly\ washers\ ticket\ benefit\ for\ volunteers|yearly\ washers\ ticket\ benefits\ for\ volunteers|yearly\ washers\ ticket\ benefit\ for\ dependents|yearly\ washers\ ticket\ benefits\ for\ dependents|yearly\ washers\ ticket\ benefit\ for\ staff|yearly\ washers\ ticket\ benefits\ for\ staff|yearly\ washers\ ticket\ benefit\ for\ employees|yearly\ washers\ ticket\ benefits\ for\ employees|yearly\ washers\-ticket\-benefit|yearly\ washers\-ticket\-benefits|washers\ ticket\ benefit\ for\ all\ volunteers|washers\ ticket\ benefits\ for\ all\ volunteers|washers\ ticket\ benefit\ for\ all\ dependents|washers\ ticket\ benefits\ for\ all\ dependents|washers\ ticket\ benefit\ program\ for\ volunteers|washers\ ticket\ benefits\ program\ for\ volunteers|washers\ ticket\ benefit\ program\ for\ dependents|washers\ ticket\ benefits\ program\ for\ dependents|washers\ ticket\ benefit\ plan\ for\ volunteers|washers\ ticket\ benefits\ plan\ for\ volunteers|washers\ ticket\ benefit\ plan\ for\ dependents|washers\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
