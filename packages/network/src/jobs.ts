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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ program|jujitsu\ pass\ provided\ benefit|jujitsu\ pass\ allowance\ benefit|jujitsu\ pass\ stipend\ benefit|jujitsu\ pass\ coverage\ benefit|jujitsu\ pass\ perk\ benefit\ program|jujitsu\ pass\ access\ benefit\ program|jujitsu\ pass\ benefit\ provided|employee\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ program\ provided|jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ included|jujitsu\ pass\ benefit\ package|includes\ jujitsu\ pass\ benefit|free\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\-program|jujitsu\-pass\ benefit\-program|jujitsu\ pass\ benefit\ plan|jujitsu\ pass\ benefit\ offered|jujitsu\ pass\ benefits\ program|jujitsu\ pass\-benefit|jujitsu\-pass\ benefit|jujitsu\-pass\-benefit|jujitsu\ pass\-benefit\ program|jujitsu\ pass\ benefits\ package|employee\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefits\ included|jujitsu\-pass\ benefits|jujitsu\ pass\ benefits\ plan|jujitsu\ pass\ benefits\ offered|includes\ jujitsu\ pass\ benefits|free\ jujitsu\ pass\ benefits|a\ jujitsu\ pass\ benefit|the\ jujitsu\ pass\ benefit|\(jujitsu\ pass\ benefit\)|jujitsu\ pass\ benefit\?|jujitsu\ pass\ benefit:|jujitsu\ pass\ benefits\ program\ provided|jujitsu–pass\ benefit|a\ jujitsu\ pass\ benefits|the\ jujitsu\ pass\ benefits|free\ jujitsu\ pass\ benefits\ program|includes\ jujitsu\ pass\ benefit\ program|free\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ available|jujitsu\ pass\ benefits\ available|employee\ jujitsu\ pass\ benefits\ program|our\ jujitsu\ pass\ benefit|with\ jujitsu\ pass\ benefit|jujitsu\ pass–benefit|jujitsu\ pass\ benefit\ for\ employees|jujitsu\ pass\ benefits\ for\ employees|jujitsu\ pass\ benefit\ for\ all\ employees|jujitsu\ pass\ benefits\ for\ all\ employees|jujitsu\ pass\ benefit\ for\ staff|jujitsu\ pass\ benefits\ for\ staff|jujitsu\ pass\ benefit\ for\ all\ staff|jujitsu\ pass\ benefits\ for\ all\ staff|jujitsu—pass\ benefit|jujitsu\ pass—benefit|jujitsu—pass\ benefits|jujitsu\ pass—benefits|jujitsu–pass\ benefits|jujitsu\ pass–benefits|jujitsu\ pass\-benefits|jujitsu\-pass\-benefits|jujitsu\ pass\-benefits\ program|jujitsu\-pass\ benefits\ program|jujitsu\-pass\ benefit\ program|jujitsu\-pass\ benefit\ plan|jujitsu\-pass\ benefits\ plan|jujitsu\ pass\ benefit\ programs|jujitsu\ pass\ benefits\ programs|jujitsu\ pass\ benefits\-program|jujitsu–pass\ benefit\ program|jujitsu—pass\ benefit\ program|a\ jujitsu\ pass\ benefit\ program|the\ jujitsu\ pass\ benefit\ program|a\ jujitsu\ pass\ benefits\ program|jujitsu–pass–benefit|jujitsu–pass–benefits|jujitsu—pass—benefit|jujitsu\ pass\ benefit\ for\ team|jujitsu\ pass\ benefits\ for\ team|jujitsu\ pass\ benefit\ for\ the\ team|jujitsu\ pass\ benefits\ for\ the\ team|including\ jujitsu\ pass\ benefit|including\ jujitsu\ pass\ benefits|includes\ a\ jujitsu\ pass\ benefit|includes\ the\ jujitsu\ pass\ benefit|including\ a\ jujitsu\ pass\ benefit|including\ the\ jujitsu\ pass\ benefit|your\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ packages|jujitsu\ pass\ benefit\ plans|jujitsu\ pass\ benefits\ packages|jujitsu\ pass\ benefits\ plans|jujitsu\ pass\ benefit\ for\ everyone|jujitsu\ pass\ benefits\ for\ everyone|jujitsu\ pass\ benefit\ for\ members|jujitsu\ pass\ benefit\ for\ workers|jujitsu—pass—benefits|jujitsu\ pass\ benefit\ for\ team\ members|jujitsu\ pass\ benefits\ for\ team\ members|jujitsu\ pass\ benefit\ for\ colleagues|jujitsu\ pass\ benefits\ for\ colleagues|jujitsu\ pass\ benefit\ for\ teammates|jujitsu\ pass\ benefits\ for\ teammates|jujitsu\ pass\ benefits\ for\ workers|jujitsu\ pass\ benefit\ for\ all\ workers|jujitsu\ pass\ benefit\ for\ personnel|jujitsu\ pass\ benefits\ for\ personnel|jujitsu\ pass\ benefits\ for\ all\ workers|jujitsu\ pass\ benefit\ for\ all\ colleagues|jujitsu\ pass\ benefits\ for\ all\ colleagues|jujitsu\ pass\ benefit\ for\ all\ teammates|jujitsu\ pass\ benefits\ for\ all\ teammates|jujitsu\ pass\ benefit\ for\ all\ personnel|jujitsu\ pass\ benefits\ for\ all\ personnel|jujitsu\ pass\ benefits\ for\ all\ members|jujitsu\ pass\ benefit\ for\ all\ members|jujitsu\ pass\ benefit\ program\ for\ employees|jujitsu\ pass\ benefits\ program\ for\ employees|jujitsu\ pass\ benefit\ plan\ for\ staff|jujitsu\ pass\ benefits\ plan\ for\ staff|jujitsu\ pass\ benefit\ program\ for\ staff|jujitsu\ pass\ benefit\ plan\ for\ employees|jujitsu\ pass\ benefits\ program\ for\ staff|jujitsu\ pass\ benefits\ plan\ for\ employees|jujitsu\ pass\ benefit\ for\ our\ staff|jujitsu\ pass\ benefits\ for\ our\ staff|jujitsu\ pass\ benefit\ for\ our\ team|jujitsu\ pass\ benefits\ for\ our\ team|jujitsu\ pass\ benefit\ for\ our\ employees|employee\ jujitsu\ pass\ benefit\ program|employee\ jujitsu\ pass\ benefit\ plan|employees\ jujitsu\ pass\ benefit\ program|staff\ jujitsu\ pass\ benefit\ program|monthly\ jujitsu\ pass\ benefit|monthly\ jujitsu\ pass\ benefits|monthly\ jujitsu\ pass\ benefit\ program|monthly\ jujitsu\ pass\ benefits\ program|monthly\ jujitsu\ pass\ benefit\ plan|monthly\ jujitsu\ pass\ benefits\ plan|free\ jujitsu\ pass\ benefit\ plan|free\ jujitsu\ pass\ benefits\ plan|jujitsu\ pass\ benefit\ plan\ provided|jujitsu\ pass\ benefits\ plan\ provided|jujitsu\ pass\ benefit\ package\ provided|our\ jujitsu\ pass\ benefits|jujitsu\-pass\ benefit\ for\ staff|jujitsu\-pass\ benefits\ for\ staff|jujitsu\-pass\ benefit\ for\ employees|jujitsu\-pass\ benefit\ for\ team|jujitsu\-pass\ benefit\ for\ all\ employees|jujitsu\-pass\ benefit\ for\ all\ staff|jujitsu\ pass\ benefit\ for\ contractors|jujitsu\ pass\ benefits\ for\ contractors|jujitsu\ pass\ benefit\ scheme|jujitsu\ pass\ benefits\ scheme|a\ jujitsu\-pass\-benefit|a\ jujitsu\-pass\ benefit|a\ jujitsu\ pass\-benefit|the\ jujitsu\-pass\-benefit|the\ jujitsu\-pass\ benefits|the\ jujitsu\ pass\-benefits|the\ jujitsu\-pass\-benefits|jujitsu\-pass\ benefits\ programs|jujitsu\-pass\-benefits\ programs|jujitsu\ pass\-benefits\ programs|annual\ jujitsu\ pass\ benefit|annual\ jujitsu\ pass\ benefits|annual\ jujitsu\ pass\ benefit\ program|annual\ jujitsu\ pass\ benefit\ plan|jujitsu\ pass\ benefit\ for\ interns|jujitsu\ pass\ benefits\ for\ interns|jujitsu\ pass\ benefit\ program\ for\ interns|generous\ jujitsu\ pass\ benefit|generous\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ for\ you|jujitsu\ pass\ benefits\ for\ you|with\ a\ jujitsu\ pass\ benefit|with\ a\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ program\ for\ team|jujitsu\ pass\ benefits\ program\ for\ team|jujitsu\ pass\ benefit\ plan\ for\ team|jujitsu\ pass\ benefits\ plan\ for\ team|jujitsu\ pass\ benefit\ program\ for\ the\ team|jujitsu\ pass\ benefit\ plan\ for\ the\ team|jujitsu\ pass\ benefit\ program\ for\ our\ team|jujitsu\ pass\ benefit\ plan\ for\ our\ team|jujitsu\ pass\ benefit\ package\ for\ team|jujitsu\ pass\ benefits\ package\ for\ team|jujitsu\ pass\ benefit\ programs\ for\ team|jujitsu\ pass\ benefit\ plans\ for\ team|jujitsu\ pass\ benefit\ for\ new\ hires|jujitsu\ pass\ benefits\ for\ new\ hires|jujitsu\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jujitsu\ pass\ benefit|quarterly\ jujitsu\ pass\ benefits|quarterly\ jujitsu\ pass\ benefit\ program|quarterly\ jujitsu\ pass\ benefit\ plan|jujitsu\ passs\ benefit|jujitsu\ passs\ benefits|jujitsu\ pass\ benefit\ monthly|jujitsu\ pass\ benefits\ monthly|wellness\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\.\.\.|jujitsu\ pass\ benefit\ program\ for\ all\ employees|jujitsu\ pass\ benefit\ plan\ for\ all\ staff|jujitsu\ pass\ benefit\ package\ for\ employees|jujitsu\ pass\ benefit\ program\ for\ contractors|jujitsu\ pass\ benefit\ scheme\ for\ employees|jujitsu\ pass\ benefit\ for\ all\ team\ members|jujitsu\ pass\ benefit\ available\ for\ employees|jujitsu\ pass\ benefit\ included\ for\ staff|jujitsu\ pass\ benefit\ stipend|jujitsu\ pass\ benefit\ of\ \$100|jujitsu\ pass\ benefits\ program\ for\ all\ employees|jujitsu\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jujitsu\ pass\ benefit|free\ monthly\ jujitsu\ pass\ benefits|monthly\ free\ jujitsu\ pass\ benefit|free\ weekly\ jujitsu\ pass\ benefit|free\ annual\ jujitsu\ pass\ benefit|free\ quarterly\ jujitsu\ pass\ benefit|weekly\ jujitsu\ pass\ benefit|weekly\ jujitsu\ pass\ benefits|daily\ jujitsu\ pass\ benefit|daily\ jujitsu\ pass\ benefits|generous\ jujitsu\ pass\ benefit\ program|generous\ jujitsu\ pass\ benefits\ program|generous\ jujitsu\ pass\ benefit\ plan|generous\ jujitsu\ pass\ benefit\ package|monthly\ jujitsu\ pass\ benefit\ package|monthly\ jujitsu\ pass\ benefits\ package|annual\ jujitsu\ pass\ benefit\ package|quarterly\ jujitsu\ pass\ benefit\ package|weekly\ jujitsu\ pass\ benefit\ package|monthly\ jujitsu\ pass\ stipend\ benefit|jujitsu\ pass\ benefit\ entitlement|jujitsu\ pass\ benefits\ entitlement|jujitsu\ pass\ benefit\ offer|jujitsu\ pass\ benefits\ offer|jujitsu\ pass\ benefit\ perk|jujitsu\ pass\ benefits\ perk|jujitsu\ pass\ benefit\ available\ for\ staff|jujitsu\ pass\ benefit\ \(included\)|jujitsu\ pass\ benefits\ \(included\)|free\ jujitsu\ pass\ benefit\ for\ staff|free\ jujitsu\ pass\ benefits\ for\ staff|free\ jujitsu\ pass\ benefit\ for\ employees|free\ jujitsu\ pass\ benefits\ for\ employees|free\ jujitsu\ pass\ benefit\ for\ team|free\ jujitsu\ pass\ benefit\ for\ all\ staff|free\ jujitsu\ pass\ benefit\ for\ our\ staff|free\ jujitsu\ pass\ benefit\ for\ our\ team|our\ jujitsu\ pass\ benefit\ program|our\ jujitsu\ pass\ benefits\ program|our\ jujitsu\ pass\ benefit\ plan|our\ jujitsu\ pass\ benefits\ plan|our\ jujitsu\ pass\ benefit\ package|our\ jujitsu\ pass\ benefits\ package|your\ jujitsu\ pass\ benefit\ program|your\ jujitsu\ pass\ benefit\ plan|jujitsu\ pass\ benefit\ for\ remote\ staff|jujitsu\ pass\ benefits\ for\ remote\ staff|jujitsu\ pass\ benefit\ for\ remote\ employees|jujitsu\ pass\ benefits\ for\ remote\ employees|jujitsu\ pass\ benefit\ for\ remote\ team|jujitsu\ pass\ benefit\ for\ remote\ workers|jujitsu\ pass\ benefit\ for\ remote\ team\ members|remote\ jujitsu\ pass\ benefit|remote\ jujitsu\ pass\ benefits|remote\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ for\ hybrid\ staff|jujitsu\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ for\ on\-site\ staff|staff\ jujitsu\ pass\ benefit|staff\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ schemes|jujitsu\ pass\ benefits\ schemes|jujitsu\ pass\ benefit\ of\ \$50|jujitsu\ pass\ benefits\ of\ \$50|jujitsu\ pass\ benefit\ of\ \$25|jujitsu\ pass\ benefit\ of\ \$200|monthly\ free\ jujitsu\ pass\ benefits|free\ monthly\ jujitsu\ pass\ benefit\ program|with\ jujitsu\ pass\ benefits|with\ the\ jujitsu\ pass\ benefit|with\ the\ jujitsu\ pass\ benefits|our\ jujitsu\ pass\ benefit\ for\ staff|our\ jujitsu\ pass\ benefits\ for\ staff|our\ jujitsu\ pass\ benefit\ for\ employees|our\ jujitsu\ pass\ benefit\ for\ team|your\ jujitsu\ pass\ benefit\ for\ staff|jujitsu\ pass\ benefits\ provided|jujitsu\ pass\ benefit\ provided\ for\ staff|weekly\ jujitsu\ pass\ benefit\ program|weekly\ jujitsu\ pass\ benefits\ program|weekly\ jujitsu\ pass\ benefit\ plan|daily\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ for\ part\-timers|jujitsu\ pass\ benefits\ for\ part\-timers|jujitsu\ pass\ benefit\ for\ part\-time\ staff|jujitsu\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jujitsu\ pass\ benefit|complimentary\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ for\ vendors|jujitsu\ pass\ benefits\ for\ vendors|jujitsu\ pass\ benefit\ onsite|jujitsu\ pass\ benefits\ onsite|jujitsu\ pass\ benefit\ on\-site|jujitsu\ pass\ benefit\ for\ seasonal\ staff|jujitsu\ pass\ benefits\ for\ seasonal\ staff|jujitsu\ pass\ benefit\ for\ temporary\ staff|jujitsu\ pass\ benefits\ for\ temporary\ staff|jujitsu\ pass\ benefit\ for\ contract\ staff|jujitsu\ pass\ benefits\ for\ contract\ staff|jujitsu\ pass\ benefits\ for\ on\-site\ staff|jujitsu\ pass\ benefits\ for\ on\-site\ employees|jujitsu\ pass\ benefits\ for\ hybrid\ staff|jujitsu\ pass\ benefits\ for\ hybrid\ employees|jujitsu\ pass\ benefit\ for\ hybrid\ team|jujitsu\ pass\ benefits\ for\ hybrid\ team|jujitsu\ pass\ benefits\ for\ remote\ workers|jujitsu\ pass\ benefit\ for\ on\-site\ team|jujitsu\ pass\ benefits\ for\ on\-site\ team|jujitsu\ pass\ benefit\ for\ on\-site\ workers|jujitsu\ pass\ benefits\ for\ on\-site\ workers|jujitsu\ pass\ benefit\ included\ for\ everyone|jujitsu\ pass\ benefits\ included\ for\ everyone|jujitsu\ pass\ benefit\ \(free\)|jujitsu\ pass\ benefits\ \(free\)|jujitsu\ pass\ benefit\ for\ seasonal\ employees|jujitsu\ pass\ benefit\ for\ temporary\ employees|seasonal\ jujitsu\ pass\ benefit|temporary\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ for\ seasonal\ workers|jujitsu\ pass\ benefits\ for\ seasonal\ workers|jujitsu\ pass\ benefit\ for\ contract\ workers|jujitsu\ pass\ benefits\ for\ contract\ workers|jujitsu\ pass\ benefit\ for\ hybrid\ workers|jujitsu\ pass\ benefits\ for\ hybrid\ workers|jujitsu\ pass\ benefit\ options|jujitsu\ pass\ benefits\ options|jujitsu\ pass\ benefit\ option|jujitsu\ pass\ benefit\ for\ volunteers|jujitsu\ pass\ benefits\ for\ volunteers|jujitsu\ pass\ benefits\?|jujitsu\ pass\ benefits:|jujitsu\ pass\ benefits\.|jujitsu\ pass\ benefits!|jujitsu\ pass\ benefits\)|jujitsu\ pass\ benefit\ included\ for\ all|employees\ jujitsu\ pass\ benefit|employees\ jujitsu\ pass\ benefits|a\ jujitsu\ pass\ benefit\ for\ employees|a\ jujitsu\ pass\ benefit\ for\ staff|the\ jujitsu\ pass\ benefit\ for\ employees|the\ jujitsu\ pass\ benefit\ for\ staff|jujitsu\ pass\ benefit\ for\ the\ whole\ team|jujitsu\ pass\ benefits\ for\ the\ whole\ team|jujitsu\ pass\ benefit\ for\ everybody|jujitsu\ pass\ benefits\ for\ everybody|paid\ jujitsu\ pass\ benefit|paid\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ reimbursement|jujitsu\ pass\ benefits\ reimbursement|jujitsu\ pass\ benefit\ for\ new\ staff|jujitsu\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jujitsu\ pass\ benefit|includes\ generous\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ for\ new\ employees|jujitsu\ pass\ benefits\ for\ new\ employees|jujitsu\ pass\ benefit\ for\ all|jujitsu\ pass\ benefits\ for\ all|jujitsu\ pass\ benefit\ for\ the\ staff|jujitsu\ pass\ benefits\ for\ the\ staff|jujitsu\ pass\ benefit\ for\ the\ employees|jujitsu\ pass\ benefits\ for\ the\ employees|jujitsu\ pass\ benefit\ for\ people|jujitsu\ pass\ benefits\ for\ people|jujitsu\ pass\ benefit\ for\ the\ office|jujitsu\ pass\ benefits\ for\ the\ office|offers\ jujitsu\ pass\ benefit|offers\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ at\ no\ cost|jujitsu\ pass\ benefits\ at\ no\ cost|jujitsu\ pass\ benefit\ annually|jujitsu\ pass\ benefits\ annually|jujitsu\ pass\ benefit\ yearly|jujitsu\ pass\ benefits\ yearly|jujitsu\ pass\ benefit\ for\ staff\ members|jujitsu\ pass\ benefits\ for\ staff\ members|jujitsu\ pass\ benefit\ of\ \$75|jujitsu\ pass\ benefit\ of\ \$150|jujitsu\ pass\ benefit\ of\ \$1000|yearly\ jujitsu\ pass\ benefit|yearly\ jujitsu\ pass\ benefits|we\ offer\ a\ jujitsu\ pass\ benefit|we\ offer\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ applies|jujitsu\ pass\ benefits\ apply|jujitsu\ pass\ benefit\ eligibility|jujitsu\ pass\ benefits\ eligibility|jujitsu\ pass\ benefit\ for\ freelancers|jujitsu\ pass\ benefits\ for\ freelancers|jujitsu\ pass\ benefit\ for\ gig\ workers|jujitsu\ pass\ benefit\ for\ shift\ workers|jujitsu\ pass\ benefit\ for\ night\ staff|jujitsu\ pass\ benefit\ for\ weekend\ staff|jujitsu\ pass\ benefit\ for\ hourly\ staff|jujitsu\ pass\ benefit\ for\ managers|jujitsu\ pass\ benefit\ for\ directors|jujitsu\ pass\ benefit\ for\ drivers|jujitsu\ pass\ benefit\ for\ nurses|jujitsu\ pass\ benefit\ for\ trainees|jujitsu\ pass\ benefit\ for\ part\-time\ workers|jujitsu\ pass\ benefits\ for\ part\-time\ workers|jujitsu\ pass\ benefit\ for\ full\-time\ workers|jujitsu\ pass\ benefits\ for\ full\-time\ workers|jujitsu\ pass\ benefit\ for\ our\ contractors|jujitsu\ pass\ benefits\ for\ our\ contractors|jujitsu\ pass\ benefit\ of\ \$250|jujitsu\ pass\ benefit\ of\ \$300|jujitsu\ pass\ benefit\ worth\ \$100|jujitsu\ pass\ benefit\ worth\ \$500|jujitsu\ pass\ benefit\ up\ to\ \$100|jujitsu\ pass\ benefits\ up\ to\ \$100|jujitsu\ pass\ benefit\ \(monthly\)|jujitsu\ pass\ benefits\ \(monthly\)|jujitsu\ pass\ benefit\ \(remote\)|jujitsu\ pass\ benefit\ \(for\ employees\)|jujitsu\ pass\ benefit\ subsidy|jujitsu\ pass\ benefit\ discount|jujitsu\ pass\ benefit\ voucher|subsidized\ jujitsu\ pass\ benefit|subsidized\ jujitsu\ pass\ benefits|company\ jujitsu\ pass\ benefit|company\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ –\ program|jujitsu\ pass\ benefit\ –\ included|jujitsu\ pass\ benefit!!|jujitsu\ pass\ benefits!!|jujitsu\ pass\ benefit!\?|jujitsu\ pass\ benefit\ for\ students|jujitsu\ pass\ benefits\ for\ students|jujitsu\ pass\ benefit\ for\ learners|jujitsu\ pass\ benefits\ for\ learners|jujitsu\ pass\ benefit\ for\ pupils|jujitsu\ pass\ benefit\ for\ teachers|jujitsu\ pass\ benefit\ for\ parents|jujitsu\ pass\ benefit\ for\ graduates|jujitsu\ pass\ benefit\ for\ alumni|jujitsu\ pass\ benefit\ for\ a\ student|student\ jujitsu\ pass\ benefit|student\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ credit|jujitsu\ pass\ benefits\ credit|jujitsu\ pass\ benefit\ credits|jujitsu\ pass\ benefit\ worth\ \$250|jujitsu\ pass\ benefits\ worth\ \$250|jujitsu\ pass\ benefit\ worth\ \$50|jujitsu\ pass\ benefit\ worth\ \$200|jujitsu\ pass\ benefit\ worth\ \$75|jujitsu\ pass\ benefit\ worth\ \$150|jujitsu\ pass\ benefit\ of\ \$500|jujitsu\ pass\ benefits\ of\ \$500|jujitsu\ pass\ benefit\ up\ to\ \$250|jujitsu\ pass\ benefits\ up\ to\ \$250|jujitsu\ pass\ benefit\ allowance|jujitsu\ pass\ benefits\ allowance|jujitsu\ pass\ benefit\ cashback|jujitsu\ pass\ benefit\ rebate|jujitsu\ pass\ benefit\ refund|jujitsu\ pass\ benefit\-programs|jujitsu\ pass\ benefits\-programs|jujitsu\ pass\ benefit\-plans|jujitsu\ pass\ benefit\-packages|jujitsu\ pass\ benefit–program|jujitsu\ pass\ benefit–programs|jujitsu\ pass\ benefit–plan|jujitsu\ pass\ benefit–plans|jujitsu\ pass\ benefit–package|jujitsu\ pass\ benefit–packages|jujitsu\ pass\ benefits–program|jujitsu\ pass\ benefits–programs|jujitsu\ pass\ benefit—program|jujitsu\ pass\ benefit—programs|jujitsu\ pass\ benefit—plan|jujitsu\ pass\ benefit—package|jujitsu\ pass\ benefit\ \(staff\)|jujitsu\ pass\ benefits\ \(staff\)|jujitsu\ pass\ benefit\ \(employees\)|jujitsu\ pass\ benefit\ \(team\)|jujitsu\ pass\ benefit\ \(all\ staff\)|jujitsu\ pass\ benefit\ \(everyone\)|jujitsu\ pass\ benefit\ \(for\ staff\)|no\ jujitsu\ pass\ benefit|no\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ policy|jujitsu\ pass\ benefits\ policy|jujitsu\ pass\ benefit\ policies|jujitsu\ pass\ benefits–plan|jujitsu\ pass\ benefits–plans|jujitsu\ pass\ benefits–package|jujitsu\ pass\ benefits–packages|jujitsu\ pass\ benefits—program|jujitsu\ pass\ benefits—programs|jujitsu\ pass\ benefits—plan|jujitsu\ pass\ benefits—plans|jujitsu\ pass\ benefits—package|jujitsu\ pass\ benefits—packages|jujitsu\ pass\ benefit—plans|jujitsu\ pass\ benefit—packages|jujitsu\ pass\ benefit\-perk|jujitsu\ pass\ benefit\-perks|jujitsu\ pass\ benefits\-perk|jujitsu\ pass\ benefit\-scheme|jujitsu\ pass\ benefit\-schemes|jujitsu\ pass\ benefit\-option|jujitsu\ pass\ benefit\-options|jujitsu\ pass\ benefit\-policy|jujitsu\ pass\ benefit\-policies|jujitsu\ pass\ benefit\-entitlement|jujitsu\ pass\ benefit\-reimbursement|jujitsu\ pass\ benefit\-stipend|jujitsu\ pass\ benefit\-allowance|a\ jujitsu\ pass\ benefit\ plan|a\ jujitsu\ pass\ benefit\ plans|a\ jujitsu\ pass\ benefit\ package|a\ jujitsu\ pass\ benefit\ packages|a\ jujitsu\ pass\ benefits\ plan|a\ jujitsu\ pass\ benefits\ package|a\ jujitsu\ pass\ benefit\ perk|a\ jujitsu\ pass\ benefit\ scheme|a\ jujitsu\ pass\ benefit\ policy|the\ jujitsu\ pass\ benefit\ plan|the\ jujitsu\ pass\ benefit\ package|the\ jujitsu\ pass\ benefits\ plan|the\ jujitsu\ pass\ benefits\ package|the\ jujitsu\ pass\ benefit\ perk|the\ jujitsu\ pass\ benefit\ scheme|jujitsu\ pass\ benefit\ today|jujitsu\ pass\ benefits\ today|jujitsu\ pass\ benefit\ now|jujitsu\ pass\ benefits\ now|jujitsu\ pass\ benefit\ plan\ today|jujitsu\ pass\ benefit\ program\ today|jujitsu\ pass\ benefit\ of\ \$400|jujitsu\ pass\ benefits\ of\ \$400|jujitsu\ pass\ benefit\ worth\ \$400|jujitsu\ pass\ benefits\ worth\ \$400|jujitsu\ pass\ benefit\ up\ to\ \$400|jujitsu\ pass\ benefits\ up\ to\ \$400|jujitsu\ pass\ benefit\ of\ \$600|jujitsu\ pass\ benefits\ of\ \$600|jujitsu\ pass\ benefit\ worth\ \$600|jujitsu\ pass\ benefits\ worth\ \$600|jujitsu\ pass\ benefit\ up\ to\ \$600|jujitsu\ pass\ benefits\ up\ to\ \$600|jujitsu\ pass\ benefit\ of\ \$800|jujitsu\ pass\ benefits\ of\ \$800|jujitsu\ pass\ benefit\ worth\ \$800|jujitsu\ pass\ benefits\ worth\ \$800|jujitsu\ pass\ benefit\ up\ to\ \$800|jujitsu\ pass\ benefits\ up\ to\ \$800|jujitsu\ pass\ benefit\ for\ dads|jujitsu\ pass\ benefits\ for\ dads|jujitsu\ pass\ benefit\ for\ fathers|jujitsu\ pass\ benefits\ for\ fathers|jujitsu\ pass\ benefits\ for\ parents|jujitsu\ pass\ benefit\ for\ crew|jujitsu\ pass\ benefits\ for\ crew|jujitsu\ pass\ benefit\ for\ aides|jujitsu\ pass\ benefits\ for\ aides|jujitsu\ pass\ benefit\ for\ temps|jujitsu\ pass\ benefits\ for\ temps|jujitsu\ pass\ benefit\ for\ helpers|jujitsu\ pass\ benefits\ for\ helpers|jujitsu\ pass\ benefit\ for\ apprentices|jujitsu\ pass\ benefits\ for\ apprentices|jujitsu\ pass\ benefit\ for\ applicants|jujitsu\ pass\ benefits\ for\ applicants|jujitsu\ pass\ benefit\ for\ candidates|jujitsu\ pass\ benefits\ for\ candidates|jujitsu\ pass\ benefit\ for\ executives|jujitsu\ pass\ benefits\ for\ executives|jujitsu\ pass\ benefit\ bonus|jujitsu\ pass\ benefits\ bonus|jujitsu\ pass\ benefit\ grant|jujitsu\ pass\ benefits\ grant|jujitsu\ pass\ benefit\ points|jujitsu\ pass\ benefits\ points|jujitsu\ pass\ benefit\ reward|jujitsu\ pass\ benefits\ reward|jujitsu\ pass\ benefit\ coverage|jujitsu\ pass\ benefits\ coverage|jujitsu\ pass\ benefit\ fund|jujitsu\ pass\ benefits\ fund|jujitsu\ pass\ benefit\ support|jujitsu\ pass\ benefits\ support|additional\ jujitsu\ pass\ benefit|additional\ jujitsu\ pass\ benefits|extra\ jujitsu\ pass\ benefit|extra\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ \$400|jujitsu\ pass\ benefits\ \$400|jujitsu\ pass\ benefit\ \$600|jujitsu\ pass\ benefits\ \$600|jujitsu\ pass\ benefit\ \$800|jujitsu\ pass\ benefits\ \$800|jujitsu\ pass\ benefit\ \$900|jujitsu\ pass\ benefits\ \$900|jujitsu\ pass\ benefit\ of\ \$900|jujitsu\ pass\ benefits\ of\ \$900|jujitsu\ pass\ benefit\ worth\ \$900|jujitsu\ pass\ benefits\ worth\ \$900|jujitsu\ pass\ benefit\ up\ to\ \$900|jujitsu\ pass\ benefits\ up\ to\ \$900|jujitsu\ pass\ benefit\ for\ moms|jujitsu\ pass\ benefits\ for\ moms|jujitsu\ pass\ benefit\ for\ mothers|jujitsu\ pass\ benefits\ for\ mothers|jujitsu\ pass\ benefit\ for\ kids|jujitsu\ pass\ benefits\ for\ kids|jujitsu\ pass\ benefit\ for\ children|jujitsu\ pass\ benefits\ for\ children|jujitsu\ pass\ benefit\ for\ seniors|jujitsu\ pass\ benefits\ for\ seniors|jujitsu\ pass\ benefit\ for\ retirees|jujitsu\ pass\ benefits\ for\ retirees|jujitsu\ pass\ benefit\ for\ veterans|jujitsu\ pass\ benefits\ for\ veterans|jujitsu\ pass\ benefit\ for\ spouses|jujitsu\ pass\ benefits\ for\ spouses|jujitsu\ pass\ benefit\ for\ partners|jujitsu\ pass\ benefits\ for\ partners|jujitsu\ pass\ benefit\ for\ families|jujitsu\ pass\ benefits\ for\ families|jujitsu\ pass\ benefit\ for\ dependents|jujitsu\ pass\ benefits\ for\ dependents|jujitsu\ pass\ benefit\ card|jujitsu\ pass\ benefits\ card|jujitsu\ pass\ benefit\ pass|jujitsu\ pass\ benefits\ pass|jujitsu\ pass\ benefit\ access|jujitsu\ pass\ benefits\ access|jujitsu\ pass\ benefit\ entry|jujitsu\ pass\ benefits\ entry|jujitsu\ pass\ benefit\ \$1000|jujitsu\ pass\ benefits\ \$1000|jujitsu\ pass\ benefit\ worth\ \$1000|jujitsu\ pass\ benefits\ worth\ \$1000|jujitsu\ pass\ benefit\ up\ to\ \$1000|jujitsu\ pass\ benefits\ up\ to\ \$1000|jujitsu\ pass\ benefit\ \$125|jujitsu\ pass\ benefits\ \$125|jujitsu\ pass\ benefit\ \$175|jujitsu\ pass\ benefits\ \$175|jujitsu\ pass\ benefit\ for\ grandparents|jujitsu\ pass\ benefits\ for\ grandparents|jujitsu\ pass\ benefit\ for\ toddlers|jujitsu\ pass\ benefits\ for\ toddlers|jujitsu\ pass\ benefit\ for\ infants|jujitsu\ pass\ benefits\ for\ infants|jujitsu\ pass\ benefit\ for\ babies|jujitsu\ pass\ benefits\ for\ babies|jujitsu\ pass\ benefit\ for\ teens|jujitsu\ pass\ benefits\ for\ teens|jujitsu\ pass\ benefit\ for\ teenagers|jujitsu\ pass\ benefits\ for\ teenagers|jujitsu\ pass\ benefit\ for\ adults|jujitsu\ pass\ benefits\ for\ adults|jujitsu\ pass\ benefit\ for\ women|jujitsu\ pass\ benefits\ for\ women|jujitsu\ pass\ benefit\ for\ men|jujitsu\ pass\ benefits\ for\ men|jujitsu\ pass\ benefit\ for\ girls|jujitsu\ pass\ benefits\ for\ girls|jujitsu\ pass\ benefit\ for\ boys|jujitsu\ pass\ benefits\ for\ boys|jujitsu\ pass\ benefit\ ticket|jujitsu\ pass\ benefits\ ticket|jujitsu\ pass\ benefits\ voucher|jujitsu\ pass\ benefit\ membership|jujitsu\ pass\ benefits\ membership|jujitsu\ pass\ benefit\ subscription|jujitsu\ pass\ benefits\ subscription|jujitsu\ pass\ benefit\ \$1500|jujitsu\ pass\ benefits\ \$1500|jujitsu\ pass\ benefit\ worth\ \$1500|jujitsu\ pass\ benefits\ worth\ \$1500|jujitsu\ pass\ benefit\ up\ to\ \$1500|jujitsu\ pass\ benefits\ up\ to\ \$1500|jujitsu\ pass\ benefit\ \$225|jujitsu\ pass\ benefits\ \$225|jujitsu\ pass\ benefit\ \$275|jujitsu\ pass\ benefits\ \$275|jujitsu\ pass\ benefit\ is\ included|jujitsu\ pass\ benefits\ are\ included|jujitsu\ pass\ benefit\ is\ provided|jujitsu\ pass\ benefits\ are\ provided|jujitsu\ pass\ benefit\ \-\ included|jujitsu\ pass\ benefits\ \-\ included|jujitsu\ pass\ benefit\ \-\ provided|jujitsu\ pass\ benefits\ \-\ provided|a\ monthly\ jujitsu\ pass\ benefit|a\ monthly\ jujitsu\ pass\ benefits|the\ monthly\ jujitsu\ pass\ benefit|jujitsu\ pass\ benefit\ per\ month|jujitsu\ pass\ benefits\ per\ month|jujitsu\ pass\ benefit\ per\ year|jujitsu\ pass\ benefits\ per\ year|jujitsu\ pass\ benefit\ \(worth\ \$100\)|jujitsu\ pass\ benefits\ \(worth\ \$100\)|jujitsu\ pass\ benefit\ \&\ more|jujitsu\ pass\ benefits\ \&\ more|jujitsu\ pass\ benefit\ from\ day\ one|jujitsu\ pass\ benefits\ from\ day\ one|jujitsu\ pass\ benefit\ for\ every\ employee|jujitsu\ pass\ benefits\ for\ every\ employee|jujitsu\ pass\ benefit\ for\ each\ employee|jujitsu\ pass\ benefits\ for\ each\ employee|jujitsu\ pass\ benefit\ for\ every\ worker|jujitsu\ pass\ benefits\ for\ every\ worker|jujitsu\ pass\ benefit\ for\ each\ worker|jujitsu\ pass\ benefits\ for\ each\ worker|jujitsu\ pass\ benefit\ for\ employee|jujitsu\ pass\ benefits\ for\ employee|jujitsu\ pass\ benefit\ for\ worker|jujitsu\ pass\ benefits\ for\ worker|jujitsu\ pass\ benefit\ for\ all\ the\ staff|jujitsu\ pass\ benefits\ for\ all\ the\ staff|jujitsu\ pass\ benefit\ for\ all\ the\ employees|jujitsu\ pass\ benefits\ for\ all\ the\ employees|jujitsu\ pass\ benefit\ perks|jujitsu\ pass\ benefits\ perks|jujitsu\ pass\ benefit\ weekly|jujitsu\ pass\ benefits\ weekly|jujitsu\ pass\ benefit\ \$700|jujitsu\ pass\ benefits\ \$700|jujitsu\ pass\ benefit\ \$500|jujitsu\ pass\ benefits\ \$500|jujitsu\ pass\ benefit\ worth\ \$950|jujitsu\ pass\ benefits\ worth\ \$950|jujitsu\ pass\ benefit\ worth\ \$700|jujitsu\ pass\ benefits\ worth\ \$700|jujitsu\ pass\ benefit\ up\ to\ \$700|jujitsu\ pass\ benefits\ up\ to\ \$700|jujitsu\ pass\ benefit\ for\ sons|jujitsu\ pass\ benefits\ for\ sons|jujitsu\ pass\ benefit\ for\ daughters|jujitsu\ pass\ benefits\ for\ daughters|jujitsu\ pass\ benefit\ for\ siblings|jujitsu\ pass\ benefits\ for\ siblings|jujitsu\ pass\ benefit\ for\ brothers|jujitsu\ pass\ benefits\ for\ brothers|jujitsu\ pass\ benefit\ for\ sisters|jujitsu\ pass\ benefits\ for\ sisters|jujitsu\ pass\ benefit\ for\ husbands|jujitsu\ pass\ benefits\ for\ husbands|jujitsu\ pass\ benefit\ for\ wives|jujitsu\ pass\ benefits\ for\ wives|jujitsu\ pass\ benefit\ for\ grandchildren|jujitsu\ pass\ benefits\ for\ grandchildren|jujitsu\ pass\ benefit\ for\ nieces|jujitsu\ pass\ benefits\ for\ nieces|jujitsu\ pass\ benefit\ for\ nephews|jujitsu\ pass\ benefits\ for\ nephews|jujitsu\ pass\ benefit\ for\ uncles|jujitsu\ pass\ benefits\ for\ uncles|jujitsu\ pass\ benefit\ for\ aunts|jujitsu\ pass\ benefits\ for\ aunts|jujitsu\ pass\ benefit\ for\ cousins|jujitsu\ pass\ benefits\ for\ cousins|jujitsu\ pass\ benefit\ wallet|jujitsu\ pass\ benefits\ wallet|jujitsu\ pass\ benefit\ gift|jujitsu\ pass\ benefits\ gift|jujitsu\ pass\ benefit\ coupon|jujitsu\ pass\ benefits\ coupon|jujitsu\ pass\ benefit\ deal|jujitsu\ pass\ benefits\ deal|jujitsu\ pass\ benefit\ credit\ card|jujitsu\ pass\ benefits\ credit\ card|jujitsu\ pass\ benefit\ gift\ card|jujitsu\ pass\ benefits\ gift\ card|jujitsu\ pass\ benefit\ \$2000|jujitsu\ pass\ benefits\ \$2000|jujitsu\ pass\ benefit\ worth\ \$2000|jujitsu\ pass\ benefits\ worth\ \$2000|jujitsu\ pass\ benefit\ up\ to\ \$2000|jujitsu\ pass\ benefits\ up\ to\ \$2000|jujitsu\ pass\ benefit\ \$325|jujitsu\ pass\ benefits\ \$325|jujitsu\ pass\ benefit\ \$375|jujitsu\ pass\ benefits\ \$375|jujitsu\ pass\ benefit…|jujitsu\ pass\ benefits…|jujitsu\ pass\ benefit\ …|jujitsu\ pass\ benefits\ …|jujitsu\ pass\ benefit\-|jujitsu\ pass\ benefits\-|jujitsu\ pass\ benefit\ \-|jujitsu\ pass\ benefits\ \-|jujitsu\ pass\ benefit–|jujitsu\ pass\ benefits–|jujitsu\ pass\ benefit—|jujitsu\ pass\ benefits—|jujitsu\ pass\ benefit\ wallet\ for\ employees|jujitsu\ pass\ benefits\ wallet\ for\ employees|jujitsu\ pass\ benefit\ wallet\ for\ staff|jujitsu\ pass\ benefits\ wallet\ for\ staff|jujitsu\ pass\ benefit\ for\ in\-laws|jujitsu\ pass\ benefits\ for\ in\-laws|jujitsu\ pass\ benefit\ for\ stepchildren|jujitsu\ pass\ benefits\ for\ stepchildren|jujitsu\ pass\ benefit\ for\ stepkids|jujitsu\ pass\ benefits\ for\ stepkids|jujitsu\ pass\ benefit\ for\ foster\ children|jujitsu\ pass\ benefits\ for\ foster\ children|jujitsu\ pass\ benefit\ for\ adopted\ children|jujitsu\ pass\ benefits\ for\ adopted\ children|jujitsu\ pass\ benefit\ for\ godchildren|jujitsu\ pass\ benefits\ for\ godchildren|jujitsu\ pass\ benefit\ for\ grandsons|jujitsu\ pass\ benefits\ for\ grandsons|jujitsu\ pass\ benefit\ for\ granddaughters|jujitsu\ pass\ benefits\ for\ granddaughters|jujitsu\ pass\ benefit\ for\ great\-grandchildren|jujitsu\ pass\ benefits\ for\ great\-grandchildren|jujitsu\ pass\ benefit\ for\ parents\-in\-law|jujitsu\ pass\ benefits\ for\ parents\-in\-law|jujitsu\ pass\ benefit\ for\ mothers\-in\-law|jujitsu\ pass\ benefits\ for\ mothers\-in\-law|jujitsu\ pass\ benefit\ for\ fathers\-in\-law|jujitsu\ pass\ benefits\ for\ fathers\-in\-law|jujitsu\ pass\ benefit\ for\ sisters\-in\-law|jujitsu\ pass\ benefits\ for\ sisters\-in\-law|jujitsu\ pass\ benefit\ for\ brothers\-in\-law|jujitsu\ pass\ benefits\ for\ brothers\-in\-law|jujitsu\ pass\ benefit\ check|jujitsu\ pass\ benefits\ check|jujitsu\ pass\ benefit\ payout|jujitsu\ pass\ benefits\ payout|jujitsu\ pass\ benefit\ app|jujitsu\ pass\ benefits\ app|jujitsu\ pass\ benefit\ portal|jujitsu\ pass\ benefits\ portal|jujitsu\ pass\ benefit\ account|jujitsu\ pass\ benefits\ account|jujitsu\ pass\ benefit\ balance|jujitsu\ pass\ benefits\ balance|jujitsu\ pass\ benefit\ \$2500|jujitsu\ pass\ benefits\ \$2500|jujitsu\ pass\ benefit\ worth\ \$2500|jujitsu\ pass\ benefits\ worth\ \$2500|jujitsu\ pass\ benefit\ up\ to\ \$2500|jujitsu\ pass\ benefits\ up\ to\ \$2500|jujitsu\ pass\ benefit\ \$100|jujitsu\ pass\ benefits\ \$100|jujitsu\ pass\ benefit\ \$425|jujitsu\ pass\ benefits\ \$425|jujitsu\ pass\ benefit\ \$475|jujitsu\ pass\ benefits\ \$475|jujitsu\ pass\ benefit\ each\ month|jujitsu\ pass\ benefits\ each\ month|jujitsu\ pass\ benefit\ every\ month|jujitsu\ pass\ benefits\ every\ month|jujitsu\ pass\ benefit\ each\ year|jujitsu\ pass\ benefits\ each\ year|jujitsu\ pass\ benefit\ every\ year|jujitsu\ pass\ benefits\ every\ year|jujitsu\ pass\ benefit\ each\ week|jujitsu\ pass\ benefits\ each\ week|jujitsu\ pass\ benefit\ every\ week|jujitsu\ pass\ benefits\ every\ week|jujitsu\ pass\ benefit\ each\ day|jujitsu\ pass\ benefits\ each\ day|jujitsu\ pass\ benefit\ every\ day|jujitsu\ pass\ benefits\ every\ day|jujitsu\ pass\ benefit\ per\ week|jujitsu\ pass\ benefits\ per\ week|jujitsu\ pass\ benefit\ per\ day|jujitsu\ pass\ benefits\ per\ day|jujitsu\ pass\ benefit;|jujitsu\ pass\ benefits;|jujitsu\ pass\ benefit,|jujitsu\ pass\ benefits,|jujitsu\ pass\ benefit\ check\ for\ employees|jujitsu\ pass\ benefits\ check\ for\ employees|jujitsu\ pass\ benefit\ account\ for\ staff|jujitsu\ pass\ benefits\ account\ for\ staff|free\ jujitsu\ pass\ benefits\ for\ all\ staff|free\ jujitsu\ pass\ benefit\ for\ all\ employees|free\ jujitsu\ pass\ benefits\ for\ all\ employees|free\ jujitsu\ pass\ benefits\ for\ team|free\ jujitsu\ pass\ benefit\ for\ volunteers|free\ jujitsu\ pass\ benefits\ for\ volunteers|free\ jujitsu\ pass\ benefit\ for\ workers|free\ jujitsu\ pass\ benefits\ for\ workers|free\ jujitsu\ pass\ benefit\ for\ everyone|free\ jujitsu\ pass\ benefits\ for\ everyone|free\ jujitsu\ pass\ benefit\ for\ team\ members|free\ jujitsu\ pass\ benefits\ for\ team\ members|free\ jujitsu\ pass\ benefit\ for\ colleagues|free\ jujitsu\ pass\ benefits\ for\ colleagues|includes\ jujitsu\ pass\ benefit\ for\ staff|includes\ jujitsu\ pass\ benefits\ for\ staff|includes\ jujitsu\ pass\ benefit\ for\ employees|includes\ jujitsu\ pass\ benefits\ for\ employees|includes\ jujitsu\ pass\ benefit\ for\ all\ staff|includes\ jujitsu\ pass\ benefits\ for\ all\ staff|includes\ jujitsu\ pass\ benefit\ for\ all\ employees|includes\ jujitsu\ pass\ benefits\ for\ all\ employees|includes\ jujitsu\ pass\ benefit\ for\ team|includes\ jujitsu\ pass\ benefits\ for\ team|includes\ jujitsu\ pass\ benefit\ for\ volunteers|includes\ jujitsu\ pass\ benefits\ for\ volunteers|includes\ jujitsu\ pass\ benefit\ for\ workers|includes\ jujitsu\ pass\ benefits\ for\ workers|includes\ jujitsu\ pass\ benefit\ for\ everyone|includes\ jujitsu\ pass\ benefits\ for\ everyone|includes\ jujitsu\ pass\ benefit\ for\ team\ members|includes\ jujitsu\ pass\ benefits\ for\ team\ members|includes\ jujitsu\ pass\ benefit\ for\ colleagues|includes\ jujitsu\ pass\ benefits\ for\ colleagues|with\ jujitsu\ pass\ benefit\ for\ staff|with\ jujitsu\ pass\ benefits\ for\ staff|with\ jujitsu\ pass\ benefit\ for\ employees|with\ jujitsu\ pass\ benefits\ for\ employees|with\ jujitsu\ pass\ benefit\ for\ all\ staff|with\ jujitsu\ pass\ benefits\ for\ all\ staff|with\ jujitsu\ pass\ benefit\ for\ all\ employees|with\ jujitsu\ pass\ benefits\ for\ all\ employees|with\ jujitsu\ pass\ benefit\ for\ team|with\ jujitsu\ pass\ benefits\ for\ team|with\ jujitsu\ pass\ benefit\ for\ volunteers|with\ jujitsu\ pass\ benefits\ for\ volunteers|with\ jujitsu\ pass\ benefit\ for\ workers|with\ jujitsu\ pass\ benefits\ for\ workers|with\ jujitsu\ pass\ benefit\ for\ everyone|with\ jujitsu\ pass\ benefits\ for\ everyone|with\ jujitsu\ pass\ benefit\ for\ team\ members|with\ jujitsu\ pass\ benefits\ for\ team\ members|with\ jujitsu\ pass\ benefit\ for\ colleagues|with\ jujitsu\ pass\ benefits\ for\ colleagues|our\ jujitsu\ pass\ benefits\ for\ employees|our\ jujitsu\ pass\ benefit\ for\ all\ staff|our\ jujitsu\ pass\ benefits\ for\ all\ staff|our\ jujitsu\ pass\ benefit\ for\ all\ employees|our\ jujitsu\ pass\ benefits\ for\ all\ employees|our\ jujitsu\ pass\ benefits\ for\ team|our\ jujitsu\ pass\ benefit\ for\ volunteers|our\ jujitsu\ pass\ benefits\ for\ volunteers|our\ jujitsu\ pass\ benefit\ for\ workers|our\ jujitsu\ pass\ benefits\ for\ workers|our\ jujitsu\ pass\ benefit\ for\ everyone|our\ jujitsu\ pass\ benefits\ for\ everyone|our\ jujitsu\ pass\ benefit\ for\ team\ members|our\ jujitsu\ pass\ benefits\ for\ team\ members|our\ jujitsu\ pass\ benefit\ for\ colleagues|our\ jujitsu\ pass\ benefits\ for\ colleagues|your\ jujitsu\ pass\ benefits\ for\ staff|your\ jujitsu\ pass\ benefit\ for\ employees|your\ jujitsu\ pass\ benefits\ for\ employees|your\ jujitsu\ pass\ benefit\ for\ all\ staff|your\ jujitsu\ pass\ benefits\ for\ all\ staff|your\ jujitsu\ pass\ benefit\ for\ all\ employees|your\ jujitsu\ pass\ benefits\ for\ all\ employees|your\ jujitsu\ pass\ benefit\ for\ team|your\ jujitsu\ pass\ benefits\ for\ team|your\ jujitsu\ pass\ benefit\ for\ volunteers|your\ jujitsu\ pass\ benefits\ for\ volunteers|your\ jujitsu\ pass\ benefit\ for\ workers|your\ jujitsu\ pass\ benefits\ for\ workers|your\ jujitsu\ pass\ benefit\ for\ everyone|your\ jujitsu\ pass\ benefits\ for\ everyone|your\ jujitsu\ pass\ benefit\ for\ team\ members|your\ jujitsu\ pass\ benefits\ for\ team\ members|your\ jujitsu\ pass\ benefit\ for\ colleagues|your\ jujitsu\ pass\ benefits\ for\ colleagues|jujitsu\ pass\ benefit\ for\ widows|jujitsu\ pass\ benefits\ for\ widows|jujitsu\ pass\ benefit\ for\ widowers|jujitsu\ pass\ benefits\ for\ widowers|jujitsu\ pass\ benefit\ for\ orphans|jujitsu\ pass\ benefits\ for\ orphans|jujitsu\ pass\ benefit\ for\ foster\ parents|jujitsu\ pass\ benefits\ for\ foster\ parents|jujitsu\ pass\ benefit\ for\ single\ parents|jujitsu\ pass\ benefits\ for\ single\ parents|jujitsu\ pass\ benefit\ for\ new\ parents|jujitsu\ pass\ benefits\ for\ new\ parents|jujitsu\ pass\ benefit\ for\ expecting\ mothers|jujitsu\ pass\ benefits\ for\ expecting\ mothers|jujitsu\ pass\ benefit\ for\ pregnant\ women|jujitsu\ pass\ benefits\ for\ pregnant\ women|jujitsu\ pass\ benefit\ helpline|jujitsu\ pass\ benefits\ helpline|jujitsu\ pass\ benefit\ hotline|jujitsu\ pass\ benefits\ hotline|jujitsu\ pass\ benefit\ center|jujitsu\ pass\ benefits\ center|jujitsu\ pass\ benefit\ centre|jujitsu\ pass\ benefits\ centre|jujitsu\ pass\ benefit\ office|jujitsu\ pass\ benefits\ office|jujitsu\ pass\ benefit\ desk|jujitsu\ pass\ benefits\ desk|jujitsu\ pass\ benefit\ line|jujitsu\ pass\ benefits\ line|jujitsu\ pass\ benefit\ \$3000|jujitsu\ pass\ benefits\ \$3000|jujitsu\ pass\ benefit\ worth\ \$3000|jujitsu\ pass\ benefits\ worth\ \$3000|jujitsu\ pass\ benefit\ up\ to\ \$3000|jujitsu\ pass\ benefits\ up\ to\ \$3000|jujitsu\ pass\ benefit\ \$525|jujitsu\ pass\ benefits\ \$525|jujitsu\ pass\ benefit\ \$575|jujitsu\ pass\ benefits\ \$575|jujitsu\ pass\ benefit\ twice\ a\ month|jujitsu\ pass\ benefits\ twice\ a\ month|jujitsu\ pass\ benefit\ twice\ a\ year|jujitsu\ pass\ benefits\ twice\ a\ year|jujitsu\ pass\ benefit\ once\ a\ month|jujitsu\ pass\ benefits\ once\ a\ month|jujitsu\ pass\ benefit\ once\ a\ year|jujitsu\ pass\ benefits\ once\ a\ year|jujitsu\ pass\ benefit\.\.|jujitsu\ pass\ benefits\.\.|free\ jujitsu\-pass\ benefit|free\ jujitsu\-pass\ benefits|includes\ jujitsu\-pass\ benefit|includes\ jujitsu\-pass\ benefits|with\ jujitsu\-pass\ benefit|with\ jujitsu\-pass\ benefits|our\ jujitsu\-pass\ benefit|our\ jujitsu\-pass\ benefits|your\ jujitsu\-pass\ benefit|your\ jujitsu\-pass\ benefits|a\ jujitsu\-pass\ benefits|the\ jujitsu\-pass\ benefit|monthly\ jujitsu\-pass\ benefit|monthly\ jujitsu\-pass\ benefits|annual\ jujitsu\-pass\ benefit|annual\ jujitsu\-pass\ benefits|generous\ jujitsu\-pass\ benefit|generous\ jujitsu\-pass\ benefits|paid\ jujitsu\-pass\ benefit|paid\ jujitsu\-pass\ benefits|jujitsu\-pass\ benefits\ for\ employees|jujitsu\-pass\ benefits\ for\ all\ staff|jujitsu\-pass\ benefits\ for\ all\ employees|jujitsu\-pass\ benefits\ for\ team|jujitsu\-pass\ benefit\ for\ volunteers|jujitsu\-pass\ benefits\ for\ volunteers|jujitsu\-pass\ benefit\ for\ workers|jujitsu\-pass\ benefits\ for\ workers|jujitsu\-pass\ benefit\ for\ everyone|jujitsu\-pass\ benefits\ for\ everyone|jujitsu\-pass\ benefit\ for\ team\ members|jujitsu\-pass\ benefits\ for\ team\ members|jujitsu\-pass\ benefit\ for\ colleagues|jujitsu\-pass\ benefits\ for\ colleagues|jujitsu\-pass\ benefit\ for\ contractors|jujitsu\-pass\ benefits\ for\ contractors|jujitsu\-pass\ benefit\ for\ interns|jujitsu\-pass\ benefits\ for\ interns|jujitsu\-pass\ benefit\ package|jujitsu\-pass\ benefits\ package|jujitsu\-pass\ benefit\ scheme|jujitsu\-pass\ benefits\ scheme|jujitsu\-pass\ benefit\ policy|jujitsu\-pass\ benefits\ policy|jujitsu\-pass\ benefit\ perk|jujitsu\-pass\ benefits\ perk|jujitsu\-pass\ benefit\ options|jujitsu\-pass\ benefits\ options|jujitsu\ pass\ benefit\ \$3500|jujitsu\ pass\ benefits\ \$3500|jujitsu\ pass\ benefit\ worth\ \$3500|jujitsu\ pass\ benefits\ worth\ \$3500|jujitsu\ pass\ benefit\ up\ to\ \$3500|jujitsu\ pass\ benefits\ up\ to\ \$3500|jujitsu\ pass\ benefit\ \$625|jujitsu\ pass\ benefits\ \$625|jujitsu\ pass\ benefit\ \$675|jujitsu\ pass\ benefits\ \$675|jujitsu\ pass\ benefit\ for\ stepparents|jujitsu\ pass\ benefits\ for\ stepparents|jujitsu\ pass\ benefit\ for\ stepmothers|jujitsu\ pass\ benefits\ for\ stepmothers|jujitsu\ pass\ benefit\ for\ stepfathers|jujitsu\ pass\ benefits\ for\ stepfathers|jujitsu\ pass\ benefit\ for\ godparents|jujitsu\ pass\ benefits\ for\ godparents|jujitsu\ pass\ benefit\ for\ godmothers|jujitsu\ pass\ benefits\ for\ godmothers|jujitsu\ pass\ benefit\ for\ godfathers|jujitsu\ pass\ benefits\ for\ godfathers|jujitsu\ pass\ benefit\ for\ boyfriends|jujitsu\ pass\ benefits\ for\ boyfriends|jujitsu\ pass\ benefit\ for\ girlfriends|jujitsu\ pass\ benefits\ for\ girlfriends|jujitsu\ pass\ benefit\ marketplace|jujitsu\ pass\ benefits\ marketplace|jujitsu\ pass\ benefit\ store|jujitsu\ pass\ benefits\ store|jujitsu\ pass\ benefit\ shop|jujitsu\ pass\ benefits\ shop|jujitsu\ pass\ benefit\ catalog|jujitsu\ pass\ benefits\ catalog|jujitsu\ pass\ benefit\ catalogue|jujitsu\ pass\ benefits\ catalogue|jujitsu\ pass\ benefit\ directory|jujitsu\ pass\ benefits\ directory|jujitsu\ pass\ benefit\ guide|jujitsu\ pass\ benefits\ guide|jujitsu\ pass\ benefit\ handbook|jujitsu\ pass\ benefits\ handbook|jujitsu\ pass\ benefit\ every\ other\ month|jujitsu\ pass\ benefits\ every\ other\ month|jujitsu\ pass\ benefit\ every\ other\ year|jujitsu\ pass\ benefits\ every\ other\ year|jujitsu\ pass\ benefit\ every\ other\ week|jujitsu\ pass\ benefits\ every\ other\ week|jujitsu\ pass\ benefit\ twice\ weekly|jujitsu\ pass\ benefits\ twice\ weekly|jujitsu\ pass\ benefit\ twice\ monthly|jujitsu\ pass\ benefits\ twice\ monthly|jujitsu\ pass\ benefit\ twice\ yearly|jujitsu\ pass\ benefits\ twice\ yearly|jujitsu\ pass\ benefit\ once\ weekly|jujitsu\ pass\ benefits\ once\ weekly|jujitsu\ pass\ benefits\.\.\.|"jujitsu\ pass\ benefit"|"jujitsu\ pass\ benefits"|'jujitsu\ pass\ benefit'|'jujitsu\ pass\ benefits'|“jujitsu\ pass\ benefit”|“jujitsu\ pass\ benefits”|‘jujitsu\ pass\ benefit’|‘jujitsu\ pass\ benefits’|\[jujitsu\ pass\ benefit\]|\[jujitsu\ pass\ benefits\]|\{jujitsu\ pass\ benefit\}|\{jujitsu\ pass\ benefits\}|«jujitsu\ pass\ benefit»|«jujitsu\ pass\ benefits»|\(jujitsu\ pass\ benefit|\(jujitsu\ pass\ benefits|\[jujitsu\ pass\ benefit|\[jujitsu\ pass\ benefits|jujitsu​\ pass\ benefit|jujitsu​\ pass\ benefits|jujitsu\ pass\ bene​fit|jujitsu\ pass\ bene​fits|jujitsu‌\ pass\ benefit|jujitsu‌\ pass\ benefits|jujitsu\ pass\ bene‌fit|jujitsu\ pass\ bene‌fits|jujitsu‍\ pass\ benefit|jujitsu‍\ pass\ benefits|jujitsu\ pass\ bene‍fit|jujitsu\ pass\ bene‍fits|jujitsu­\ pass\ benefit|jujitsu­\ pass\ benefits|jujitsu\ pass\ bene­fit|jujitsu\ pass\ bene­fits|jujitsu⁠\ pass\ benefit|jujitsu⁠\ pass\ benefits|jujitsu\ pass\ bene⁠fit|jujitsu\ pass\ bene⁠fits|jujitsu﻿\ pass\ benefit|jujitsu﻿\ pass\ benefits|jujitsu\ pass\ bene﻿fit|jujitsu\ pass\ bene﻿fits|jujitsu\ pass\ benefit\ \&\ perks|jujitsu\ pass\ benefits\ \&\ perks|jujitsu\ pass\ benefit\ \+\ perks|jujitsu\ pass\ benefits\ \+\ perks|jujitsu\ pass\ benefit\ \&\ benefits|jujitsu\ pass\ benefits\ \&\ benefits|jujitsu\ pass\ benefit\ \+\ benefits|jujitsu\ pass\ benefits\ \+\ benefits|jujitsu\ pass\ benefit\ \&\ extras|jujitsu\ pass\ benefits\ \&\ extras|jujitsu\ pass\ benefit\ \+\ extras|jujitsu\ pass\ benefits\ \+\ extras|plus\ jujitsu\ pass\ benefit|plus\ jujitsu\ pass\ benefits|plus\ jujitsu\ pass\ benefit\ program|plus\ jujitsu\ pass\ benefits\ program|also\ jujitsu\ pass\ benefit|also\ jujitsu\ pass\ benefits|also\ jujitsu\ pass\ benefit\ program|also\ jujitsu\ pass\ benefits\ program|our\ jujitsu\ pass\ benefit\ scheme|our\ jujitsu\ pass\ benefits\ scheme|our\ jujitsu\ pass\ benefit\ perk|our\ jujitsu\ pass\ benefits\ perk|your\ jujitsu\ pass\ benefits\ program|your\ jujitsu\ pass\ benefits\ plan|your\ jujitsu\ pass\ benefit\ package|your\ jujitsu\ pass\ benefits\ package|your\ jujitsu\ pass\ benefit\ scheme|your\ jujitsu\ pass\ benefits\ scheme|your\ jujitsu\ pass\ benefit\ perk|your\ jujitsu\ pass\ benefits\ perk|the\ jujitsu\ pass\ benefits\ program|the\ jujitsu\ pass\ benefits\ scheme|the\ jujitsu\ pass\ benefits\ perk|a\ jujitsu\ pass\ benefits\ scheme|a\ jujitsu\ pass\ benefits\ perk|free\ jujitsu\ pass\ benefit\ package|free\ jujitsu\ pass\ benefits\ package|free\ jujitsu\ pass\ benefit\ scheme|free\ jujitsu\ pass\ benefits\ scheme|free\ jujitsu\ pass\ benefit\ perk|free\ jujitsu\ pass\ benefits\ perk|staff\ jujitsu\ pass\ benefits\ program|staff\ jujitsu\ pass\ benefit\ plan|staff\ jujitsu\ pass\ benefits\ plan|staff\ jujitsu\ pass\ benefit\ package|staff\ jujitsu\ pass\ benefits\ package|staff\ jujitsu\ pass\ benefit\ scheme|staff\ jujitsu\ pass\ benefits\ scheme|staff\ jujitsu\ pass\ benefit\ perk|staff\ jujitsu\ pass\ benefits\ perk|employee\ jujitsu\ pass\ benefits\ plan|employee\ jujitsu\ pass\ benefit\ package|employee\ jujitsu\ pass\ benefits\ package|employee\ jujitsu\ pass\ benefit\ scheme|employee\ jujitsu\ pass\ benefits\ scheme|employee\ jujitsu\ pass\ benefit\ perk|employee\ jujitsu\ pass\ benefits\ perk|monthly\ jujitsu\ pass\ benefit\ scheme|monthly\ jujitsu\ pass\ benefits\ scheme|monthly\ jujitsu\ pass\ benefit\ perk|monthly\ jujitsu\ pass\ benefits\ perk|annual\ jujitsu\ pass\ benefits\ program|annual\ jujitsu\ pass\ benefits\ plan|annual\ jujitsu\ pass\ benefits\ package|annual\ jujitsu\ pass\ benefit\ scheme|annual\ jujitsu\ pass\ benefits\ scheme|annual\ jujitsu\ pass\ benefit\ perk|annual\ jujitsu\ pass\ benefits\ perk|generous\ jujitsu\ pass\ benefits\ plan|generous\ jujitsu\ pass\ benefits\ package|generous\ jujitsu\ pass\ benefit\ scheme|generous\ jujitsu\ pass\ benefits\ scheme|generous\ jujitsu\ pass\ benefit\ perk|generous\ jujitsu\ pass\ benefits\ perk|paid\ jujitsu\ pass\ benefit\ program|paid\ jujitsu\ pass\ benefits\ program|paid\ jujitsu\ pass\ benefit\ plan|paid\ jujitsu\ pass\ benefits\ plan|paid\ jujitsu\ pass\ benefit\ package|paid\ jujitsu\ pass\ benefits\ package|paid\ jujitsu\ pass\ benefit\ scheme|paid\ jujitsu\ pass\ benefits\ scheme|paid\ jujitsu\ pass\ benefit\ perk|paid\ jujitsu\ pass\ benefits\ perk|includes\ jujitsu\ pass\ benefits\ program|includes\ jujitsu\ pass\ benefit\ plan|includes\ jujitsu\ pass\ benefits\ plan|includes\ jujitsu\ pass\ benefit\ package|includes\ jujitsu\ pass\ benefits\ package|includes\ jujitsu\ pass\ benefit\ scheme|includes\ jujitsu\ pass\ benefits\ scheme|includes\ jujitsu\ pass\ benefit\ perk|includes\ jujitsu\ pass\ benefits\ perk|with\ jujitsu\ pass\ benefit\ program|with\ jujitsu\ pass\ benefits\ program|with\ jujitsu\ pass\ benefit\ plan|with\ jujitsu\ pass\ benefits\ plan|with\ jujitsu\ pass\ benefit\ package|with\ jujitsu\ pass\ benefits\ package|with\ jujitsu\ pass\ benefit\ scheme|with\ jujitsu\ pass\ benefits\ scheme|with\ jujitsu\ pass\ benefit\ perk|with\ jujitsu\ pass\ benefits\ perk|jujitsu\ pass\ benefit\ for\ fiances|jujitsu\ pass\ benefits\ for\ fiances|jujitsu\ pass\ benefit\ for\ fiancees|jujitsu\ pass\ benefits\ for\ fiancees|jujitsu\ pass\ benefit\ for\ roommates|jujitsu\ pass\ benefits\ for\ roommates|jujitsu\ pass\ benefit\ for\ housemates|jujitsu\ pass\ benefits\ for\ housemates|jujitsu\ pass\ benefit\ for\ neighbors|jujitsu\ pass\ benefits\ for\ neighbors|jujitsu\ pass\ benefit\ for\ neighbours|jujitsu\ pass\ benefits\ for\ neighbours|jujitsu\ pass\ benefit\ for\ guests|jujitsu\ pass\ benefits\ for\ guests|jujitsu\ pass\ benefit\ for\ visitors|jujitsu\ pass\ benefits\ for\ visitors|jujitsu\ pass\ benefit\ lounge|jujitsu\ pass\ benefits\ lounge|jujitsu\ pass\ benefit\ room|jujitsu\ pass\ benefits\ room|jujitsu\ pass\ benefit\ space|jujitsu\ pass\ benefits\ space|jujitsu\ pass\ benefit\ area|jujitsu\ pass\ benefits\ area|jujitsu\ pass\ benefit\ zone|jujitsu\ pass\ benefits\ zone|jujitsu\ pass\ benefit\ corner|jujitsu\ pass\ benefits\ corner|jujitsu\ pass\ benefit\ hub|jujitsu\ pass\ benefits\ hub|jujitsu\ pass\ benefit\ club|jujitsu\ pass\ benefits\ club|jujitsu\ pass\ benefit\ \$4000|jujitsu\ pass\ benefits\ \$4000|jujitsu\ pass\ benefit\ worth\ \$4000|jujitsu\ pass\ benefits\ worth\ \$4000|jujitsu\ pass\ benefit\ up\ to\ \$4000|jujitsu\ pass\ benefits\ up\ to\ \$4000|jujitsu\ pass\ benefit\ \$725|jujitsu\ pass\ benefits\ \$725|jujitsu\ pass\ benefit\ \$775|jujitsu\ pass\ benefits\ \$775|jujitsu\ pass\ benefit\ every\ fortnight|jujitsu\ pass\ benefits\ every\ fortnight|jujitsu\ pass\ benefit\ fortnightly|jujitsu\ pass\ benefits\ fortnightly|jujitsu\ pass\ benefit\ biweekly|jujitsu\ pass\ benefits\ biweekly|jujitsu\ pass\ benefit\ every\ two\ weeks|jujitsu\ pass\ benefits\ every\ two\ weeks|jujitsu\ pass\ benefit\ every\ two\ months|jujitsu\ pass\ benefits\ every\ two\ months|jujitsu\ pass\ benefit\~|jujitsu\ pass\ benefits\~|jujitsu\ pass\ benefit\*|jujitsu\ pass\ benefits\*|jujitsu\ pass\ benefit\ for\ landlords|jujitsu\ pass\ benefits\ for\ landlords|jujitsu\ pass\ benefit\ for\ landladies|jujitsu\ pass\ benefits\ for\ landladies|jujitsu\ pass\ benefit\ for\ tenants|jujitsu\ pass\ benefits\ for\ tenants|jujitsu\ pass\ benefit\ for\ renters|jujitsu\ pass\ benefits\ for\ renters|jujitsu\ pass\ benefit\ for\ homeowners|jujitsu\ pass\ benefits\ for\ homeowners|jujitsu\ pass\ benefit\ for\ residents|jujitsu\ pass\ benefits\ for\ residents|jujitsu\ pass\ benefit\ for\ occupants|jujitsu\ pass\ benefits\ for\ occupants|jujitsu\ pass\ benefit\ for\ dwellers|jujitsu\ pass\ benefits\ for\ dwellers|jujitsu\ pass\ benefit\ for\ lodgers|jujitsu\ pass\ benefits\ for\ lodgers|jujitsu\ pass\ benefit\ for\ boarders|jujitsu\ pass\ benefits\ for\ boarders|jujitsu\ pass\ benefit\ arena|jujitsu\ pass\ benefits\ arena|jujitsu\ pass\ benefit\ stadium|jujitsu\ pass\ benefits\ stadium|jujitsu\ pass\ benefit\ venue|jujitsu\ pass\ benefits\ venue|jujitsu\ pass\ benefit\ campus|jujitsu\ pass\ benefits\ campus|jujitsu\ pass\ benefit\ facility|jujitsu\ pass\ benefits\ facility|jujitsu\ pass\ benefit\ complex|jujitsu\ pass\ benefits\ complex|jujitsu\ pass\ benefit\ pavilion|jujitsu\ pass\ benefits\ pavilion|jujitsu\ pass\ benefit\ terrace|jujitsu\ pass\ benefits\ terrace|jujitsu\ pass\ benefit\ balcony|jujitsu\ pass\ benefits\ balcony|jujitsu\ pass\ benefit\ deck|jujitsu\ pass\ benefits\ deck|jujitsu\ pass\ benefit\ patio|jujitsu\ pass\ benefits\ patio|jujitsu\ pass\ benefit\ \$4500|jujitsu\ pass\ benefits\ \$4500|jujitsu\ pass\ benefit\ worth\ \$4500|jujitsu\ pass\ benefits\ worth\ \$4500|jujitsu\ pass\ benefit\ up\ to\ \$4500|jujitsu\ pass\ benefits\ up\ to\ \$4500|jujitsu\ pass\ benefit\ \$825|jujitsu\ pass\ benefits\ \$825|jujitsu\ pass\ benefit\ \$875|jujitsu\ pass\ benefits\ \$875|jujitsu\ pass\ benefit\ each\ quarter|jujitsu\ pass\ benefits\ each\ quarter|jujitsu\ pass\ benefit\ per\ quarter|jujitsu\ pass\ benefits\ per\ quarter|jujitsu\ pass\ benefit\ every\ semester|jujitsu\ pass\ benefits\ every\ semester|jujitsu\ pass\ benefit\ each\ semester|jujitsu\ pass\ benefits\ each\ semester|jujitsu\ pass\ benefit\ per\ semester|jujitsu\ pass\ benefits\ per\ semester|jujitsu\ pass\ benefit\ every\ trimester|jujitsu\ pass\ benefits\ every\ trimester|jujitsu\ pass\ benefit\^|jujitsu\ pass\ benefits\^|jujitsu\ pass\ benefit\#|jujitsu\ pass\ benefits\#|jujitsu\ pass\ benefit@|jujitsu\ pass\ benefits@|•jujitsu\ pass\ benefit|•jujitsu\ pass\ benefits|\*\ jujitsu\ pass\ benefit|\*\ jujitsu\ pass\ benefits|>\ jujitsu\ pass\ benefit|>\ jujitsu\ pass\ benefits|—\ jujitsu\ pass\ benefit|—\ jujitsu\ pass\ benefits|–\ jujitsu\ pass\ benefit|–\ jujitsu\ pass\ benefits|enjoy\ jujitsu\ pass\ benefit|enjoy\ jujitsu\ pass\ benefits|enjoy\ jujitsu\ pass\ benefit\ program|enjoy\ jujitsu\ pass\ benefits\ program|get\ jujitsu\ pass\ benefit|get\ jujitsu\ pass\ benefits|get\ jujitsu\ pass\ benefit\ program|get\ jujitsu\ pass\ benefits\ program|receive\ jujitsu\ pass\ benefit|receive\ jujitsu\ pass\ benefits|receive\ jujitsu\ pass\ benefit\ program|receive\ jujitsu\ pass\ benefits\ program|offering\ jujitsu\ pass\ benefit|offering\ jujitsu\ pass\ benefits|offering\ jujitsu\ pass\ benefit\ program|offering\ jujitsu\ pass\ benefits\ program|providing\ jujitsu\ pass\ benefit|providing\ jujitsu\ pass\ benefits|providing\ jujitsu\ pass\ benefit\ program|providing\ jujitsu\ pass\ benefits\ program|featuring\ jujitsu\ pass\ benefit|featuring\ jujitsu\ pass\ benefits|featuring\ jujitsu\ pass\ benefit\ program|featuring\ jujitsu\ pass\ benefits\ program|jujitsu\ pass\ benefit\ \&\ rewards|jujitsu\ pass\ benefits\ \&\ rewards|jujitsu\ pass\ benefit\ \+\ rewards|jujitsu\ pass\ benefits\ \+\ rewards|jujitsu\ pass\ benefit\ \&\ savings|jujitsu\ pass\ benefits\ \&\ savings|jujitsu\ pass\ benefit\ \+\ savings|jujitsu\ pass\ benefits\ \+\ savings|jujitsu\ pass\ benefit\ \&\ discounts|jujitsu\ pass\ benefits\ \&\ discounts|jujitsu\ pass\ benefit\ \+\ discounts|jujitsu\ pass\ benefits\ \+\ discounts|‹jujitsu\ pass\ benefit›|‹jujitsu\ pass\ benefits›|„jujitsu\ pass\ benefit“|„jujitsu\ pass\ benefits“|〈jujitsu\ pass\ benefit〉|〈jujitsu\ pass\ benefits〉|​jujitsu\ pass\ benefit|​jujitsu\ pass\ benefits|jujitsu\ pass\ benefit​|jujitsu\ pass\ benefits​|⁠jujitsu\ pass\ benefit|⁠jujitsu\ pass\ benefits|jujitsu\ pass\ benefit⁠|jujitsu\ pass\ benefits⁠|﻿jujitsu\ pass\ benefit|﻿jujitsu\ pass\ benefits|jujitsu\ pass\ benefit﻿|jujitsu\ pass\ benefits﻿|great\ jujitsu\ pass\ benefit|great\ jujitsu\ pass\ benefits|great\ jujitsu\ pass\ benefit\ program|discounted\ jujitsu\ pass\ benefit|discounted\ jujitsu\ pass\ benefits|discounted\ jujitsu\ pass\ benefit\ program|employer\-paid\ jujitsu\ pass\ benefit|employer\-paid\ jujitsu\ pass\ benefits|employer\-paid\ jujitsu\ pass\ benefit\ program|company\-paid\ jujitsu\ pass\ benefit|company\-paid\ jujitsu\ pass\ benefits|company\-paid\ jujitsu\ pass\ benefit\ program|exclusive\ jujitsu\ pass\ benefit|exclusive\ jujitsu\ pass\ benefits|exclusive\ jujitsu\ pass\ benefit\ program|premium\ jujitsu\ pass\ benefit|premium\ jujitsu\ pass\ benefits|premium\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ after\ probation|jujitsu\ pass\ benefits\ after\ probation|jujitsu\ pass\ benefit\ for\ part\-time\ employees|jujitsu\ pass\ benefits\ for\ part\-time\ employees|jujitsu\ pass\ benefit\ for\ full\-time\ employees|jujitsu\ pass\ benefits\ for\ full\-time\ employees|jujitsu\ pass\ benefit\?\?|jujitsu\ pass\ benefits\?\?|jujitsu\ pass\ benefits!\?|jujitsu\ pass\ benefit\ for\ customers|jujitsu\ pass\ benefits\ for\ customers|jujitsu\ pass\ benefit\ for\ clients|jujitsu\ pass\ benefits\ for\ clients|jujitsu\ pass\ benefits\ for\ members|jujitsu\ pass\ benefit\ for\ subscribers|jujitsu\ pass\ benefits\ for\ subscribers|jujitsu\ pass\ benefit\ for\ patrons|jujitsu\ pass\ benefits\ for\ patrons|jujitsu\ pass\ benefit\ for\ shoppers|jujitsu\ pass\ benefits\ for\ shoppers|jujitsu\ pass\ benefit\ for\ buyers|jujitsu\ pass\ benefits\ for\ buyers|jujitsu\ pass\ benefit\ for\ users|jujitsu\ pass\ benefits\ for\ users|jujitsu\ pass\ benefit\ studio|jujitsu\ pass\ benefits\ studio|jujitsu\ pass\ benefit\ gymnasium|jujitsu\ pass\ benefits\ gymnasium|jujitsu\ pass\ benefit\ courtyard|jujitsu\ pass\ benefits\ courtyard|jujitsu\ pass\ benefit\ garden|jujitsu\ pass\ benefits\ garden|jujitsu\ pass\ benefit\ rooftop|jujitsu\ pass\ benefits\ rooftop|jujitsu\ pass\ benefit\ clubhouse|jujitsu\ pass\ benefits\ clubhouse|jujitsu\ pass\ benefit\ lodge|jujitsu\ pass\ benefits\ lodge|jujitsu\ pass\ benefit\ resort|jujitsu\ pass\ benefits\ resort|jujitsu\ pass\ benefit\ \$5000|jujitsu\ pass\ benefits\ \$5000|jujitsu\ pass\ benefit\ worth\ \$5000|jujitsu\ pass\ benefits\ worth\ \$5000|jujitsu\ pass\ benefit\ up\ to\ \$5000|jujitsu\ pass\ benefits\ up\ to\ \$5000|jujitsu\ pass\ benefit\ \$925|jujitsu\ pass\ benefits\ \$925|jujitsu\ pass\ benefit\ \$975|jujitsu\ pass\ benefits\ \$975|jujitsu\ pass\ benefit\ per\ annum|jujitsu\ pass\ benefits\ per\ annum|jujitsu\ pass\ benefit\ each\ trimester|jujitsu\ pass\ benefits\ each\ trimester|jujitsu\ pass\ benefit\ per\ trimester|jujitsu\ pass\ benefits\ per\ trimester|jujitsu\ pass\ benefit\ every\ academic\ year|jujitsu\ pass\ benefits\ every\ academic\ year|jujitsu\ pass\ benefit\ each\ academic\ year|jujitsu\ pass\ benefits\ each\ academic\ year|claim\ jujitsu\ pass\ benefit|claim\ jujitsu\ pass\ benefits|redeem\ jujitsu\ pass\ benefit|redeem\ jujitsu\ pass\ benefits|unlock\ jujitsu\ pass\ benefit|unlock\ jujitsu\ pass\ benefits|access\ jujitsu\ pass\ benefit|access\ jujitsu\ pass\ benefits|explore\ jujitsu\ pass\ benefit|explore\ jujitsu\ pass\ benefits|discover\ jujitsu\ pass\ benefit|discover\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ \&\ bonuses|jujitsu\ pass\ benefits\ \&\ bonuses|jujitsu\ pass\ benefit\ \+\ bonuses|jujitsu\ pass\ benefits\ \+\ bonuses|jujitsu\ pass\ benefit\ \&\ offers|jujitsu\ pass\ benefits\ \&\ offers|jujitsu\ pass\ benefit\ \+\ offers|jujitsu\ pass\ benefits\ \+\ offers|jujitsu\ pass\ benefit\ \&\ deals|jujitsu\ pass\ benefits\ \&\ deals|jujitsu\ pass\ benefit\ \+\ deals|jujitsu\ pass\ benefits\ \+\ deals|《jujitsu\ pass\ benefit》|《jujitsu\ pass\ benefits》|「jujitsu\ pass\ benefit」|「jujitsu\ pass\ benefits」|【jujitsu\ pass\ benefit】|【jujitsu\ pass\ benefits】|jujitsu\ pass\ benefit%|jujitsu\ pass\ benefits%|amazing\ jujitsu\ pass\ benefit|amazing\ jujitsu\ pass\ benefits|amazing\ jujitsu\ pass\ benefit\ program|wonderful\ jujitsu\ pass\ benefit|wonderful\ jujitsu\ pass\ benefits|wonderful\ jujitsu\ pass\ benefit\ program|outstanding\ jujitsu\ pass\ benefit|outstanding\ jujitsu\ pass\ benefits|outstanding\ jujitsu\ pass\ benefit\ program|exceptional\ jujitsu\ pass\ benefit|exceptional\ jujitsu\ pass\ benefits|exceptional\ jujitsu\ pass\ benefit\ program|special\ jujitsu\ pass\ benefit|special\ jujitsu\ pass\ benefits|special\ jujitsu\ pass\ benefit\ program|unique\ jujitsu\ pass\ benefit|unique\ jujitsu\ pass\ benefits|unique\ jujitsu\ pass\ benefit\ program|\$200\ jujitsu\ pass\ benefit|\$200\ jujitsu\ pass\ benefits|\$500\ jujitsu\ pass\ benefit|\$500\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ up\ to\ \$500|jujitsu\ pass\ benefits\ up\ to\ \$500|jujitsu\ pass\ benefit\ on\ fridays|jujitsu\ pass\ benefits\ on\ fridays|jujitsu\ pass\ benefit\ on\ weekends|jujitsu\ pass\ benefits\ on\ weekends|jujitsu\ pass\ benefit\ every\ friday|jujitsu\ pass\ benefit\ each\ friday|jujitsu\ pass\ benefit\ for\ athletes|jujitsu\ pass\ benefits\ for\ athletes|jujitsu\ pass\ benefit\ for\ players|jujitsu\ pass\ benefits\ for\ players|jujitsu\ pass\ benefit\ for\ coaches|jujitsu\ pass\ benefits\ for\ coaches|jujitsu\ pass\ benefit\ for\ referees|jujitsu\ pass\ benefits\ for\ referees|jujitsu\ pass\ benefit\ for\ spectators|jujitsu\ pass\ benefits\ for\ spectators|jujitsu\ pass\ benefit\ for\ fans|jujitsu\ pass\ benefits\ for\ fans|jujitsu\ pass\ benefit\ for\ supporters|jujitsu\ pass\ benefits\ for\ supporters|jujitsu\ pass\ benefit\ field|jujitsu\ pass\ benefits\ field|jujitsu\ pass\ benefit\ court|jujitsu\ pass\ benefits\ court|jujitsu\ pass\ benefit\ pitch|jujitsu\ pass\ benefits\ pitch|jujitsu\ pass\ benefit\ rink|jujitsu\ pass\ benefits\ rink|jujitsu\ pass\ benefit\ pool|jujitsu\ pass\ benefits\ pool|jujitsu\ pass\ benefit\ track|jujitsu\ pass\ benefits\ track|jujitsu\ pass\ benefit\ trail|jujitsu\ pass\ benefits\ trail|jujitsu\ pass\ benefit\ beach|jujitsu\ pass\ benefits\ beach|jujitsu\ pass\ benefit\ \$5500|jujitsu\ pass\ benefits\ \$5500|jujitsu\ pass\ benefit\ worth\ \$5500|jujitsu\ pass\ benefits\ worth\ \$5500|jujitsu\ pass\ benefit\ up\ to\ \$5500|jujitsu\ pass\ benefits\ up\ to\ \$5500|jujitsu\ pass\ benefit\ \$1025|jujitsu\ pass\ benefits\ \$1025|jujitsu\ pass\ benefit\ \$1075|jujitsu\ pass\ benefits\ \$1075|jujitsu\ pass\ benefit\ each\ season|jujitsu\ pass\ benefits\ each\ season|jujitsu\ pass\ benefit\ per\ season|jujitsu\ pass\ benefits\ per\ season|jujitsu\ pass\ benefit\ every\ term|jujitsu\ pass\ benefits\ every\ term|jujitsu\ pass\ benefit\ each\ term|jujitsu\ pass\ benefits\ each\ term|jujitsu\ pass\ benefit\ per\ term|jujitsu\ pass\ benefits\ per\ term|join\ jujitsu\ pass\ benefit|join\ jujitsu\ pass\ benefits|try\ jujitsu\ pass\ benefit|try\ jujitsu\ pass\ benefits|book\ jujitsu\ pass\ benefit|book\ jujitsu\ pass\ benefits|reserve\ jujitsu\ pass\ benefit|reserve\ jujitsu\ pass\ benefits|schedule\ jujitsu\ pass\ benefit|schedule\ jujitsu\ pass\ benefits|attend\ jujitsu\ pass\ benefit|attend\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ \&\ prizes|jujitsu\ pass\ benefits\ \&\ prizes|jujitsu\ pass\ benefit\ \+\ prizes|jujitsu\ pass\ benefits\ \+\ prizes|jujitsu\ pass\ benefit\ \&\ gifts|jujitsu\ pass\ benefits\ \&\ gifts|jujitsu\ pass\ benefit\ \+\ gifts|jujitsu\ pass\ benefits\ \+\ gifts|jujitsu\ pass\ benefit\ \&\ treats|jujitsu\ pass\ benefits\ \&\ treats|jujitsu\ pass\ benefit\ \+\ treats|jujitsu\ pass\ benefits\ \+\ treats|〔jujitsu\ pass\ benefit〕|〔jujitsu\ pass\ benefits〕|『jujitsu\ pass\ benefit』|『jujitsu\ pass\ benefits』|jujitsu\ pass\ benefit_|jujitsu\ pass\ benefits_|jujitsu\ pass\ benefit>|jujitsu\ pass\ benefits>|our\ weekly\ jujitsu\ pass\ benefit|our\ weekly\ jujitsu\ pass\ benefits|our\ monthly\ jujitsu\ pass\ benefit|our\ monthly\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefits\ of\ \$75|weekly\ jujitsu\ pass\ benefits\ package|jujitsu\ pass\ benefit\ for\ casual\ staff|jujitsu\ pass\ benefits\ for\ casual\ staff|jujitsu\ pass\ benefit\ for\ agency\ staff|jujitsu\ pass\ benefits\ for\ agency\ staff|jujitsu\ pass\ benefit\ for\ associates|jujitsu\ pass\ benefits\ for\ associates|jujitsu\ pass\ benefit\ for\ consultants|jujitsu\ pass\ benefits\ for\ consultants|jujitsu\ pass\ benefit\ for\ bar\ staff|jujitsu\ pass\ benefits\ for\ bar\ staff|jujitsu\ pass\ benefit\ for\ leadership|jujitsu\ pass\ benefits\ for\ leadership|jujitsu\ pass\ benefit\ for\ supervisors|jujitsu\ pass\ benefits\ for\ supervisors|jujitsu\ pass\ benefit\ of\ 200\ dollars|jujitsu\ pass\ benefits\ of\ 200\ dollars|jujitsu\ pass\ benefit\ for\ employees\ only|jujitsu\ pass\ benefits\ for\ employees\ only|jujitsu\ pass\ benefit\ up\ to\ \$50|jujitsu\ pass\ benefits\ up\ to\ \$50|jujitsu\ pass\ benefit\ \$50|jujitsu\ pass\ benefits\ \$50|jujitsu\ pass\ benefit\ \-\ free|jujitsu\ pass\ benefits\ \-\ free|jujitsu\ pass\ benefit\ starting\ now|jujitsu\ pass\ benefits\ starting\ now|unlimited\ jujitsu\ pass\ benefit|unlimited\ jujitsu\ pass\ benefits|unlimited\ jujitsu\ pass\ benefit\ program|full\ jujitsu\ pass\ benefit|full\ jujitsu\ pass\ benefits|full\ jujitsu\ pass\ benefit\ program|comprehensive\ jujitsu\ pass\ benefit|comprehensive\ jujitsu\ pass\ benefits|comprehensive\ jujitsu\ pass\ benefit\ program|onsite\ jujitsu\ pass\ benefit|onsite\ jujitsu\ pass\ benefits|onsite\ jujitsu\ pass\ benefit\ program|on\-site\ jujitsu\ pass\ benefit|on\-site\ jujitsu\ pass\ benefits|on\-site\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ programme|jujitsu\ pass\ benefits\ programme|jujitsu\ pass\ benefit\ programmes|jujitsu\ pass\ benefit\ \(annual\)|jujitsu\ pass\ benefits\ \(annual\)|jujitsu\ pass\ benefit\ covered|jujitsu\ pass\ benefits\ covered|jujitsu\ pass\ benefit\ upon\ joining|jujitsu\ pass\ benefits\ upon\ joining|jujitsu\ pass\ benefit\ on\ joining|jujitsu\ pass\ benefit\ when\ you\ join|jujitsu\ pass\ benefit\ program:|jujitsu\ pass\ benefit\ program\?|jujitsu\ pass\ benefits\ program:|\*\*jujitsu\ pass\ benefit\ program\*\*|\*jujitsu\ pass\ benefit\ program\*|jujitsu\ pass\ benefit\ deals|jujitsu\ pass\ benefit\ offers|jujitsu\ pass\ benefits\ deals|jujitsu\ pass\ benefits\ offers|jujitsu\ pass\ benefit\ included\?|jujitsu\ pass\ benefits\ included\?|jujitsu\ passes\ benefit|jujitsu\ passes\ benefits|jujitsu\ pass\ benefit\ guaranteed|jujitsu\ pass\ benefits\ guaranteed|jujitsu\ pass\ benefit\ on\ us|jujitsu\ pass\ benefits\ on\ us|jujitsu\ pass\ benefit\ too|jujitsu\ pass\ benefits\ too|jujitsu\ pass\ benefit\ in\ pay|jujitsu\ pass\ benefits\ in\ pay|jujitsu\ pass\ benefit\ \(level\ 2\)|jujitsu\ pass\ benefits\ \(level\ 2\)|jujitsu\ pass\ benefit\ level\ 2|jujitsu\ pass\ benefits\ level\ 2|jujitsu\ pass\ benefit\ \(level\ 3\)|jujitsu\ pass\ benefit\ level\ 3|jujitsu\ pass\ benefit\ \(optional\)|jujitsu\ pass\ benefits\ \(optional\)|jujitsu\ pass\ benefit\ \(voluntary\)|jujitsu\ pass\ benefits\ \(voluntary\)|jujitsu\ pass\ benefit\ \(elective\)|jujitsu\ pass\ benefits\ \(elective\)|jujitsu\ pass\ benefit\ \(extra\)|jujitsu\ pass\ benefits\ \(extra\)|jujitsu\ pass\ benefit\ \(bonus\)|jujitsu\ pass\ benefits\ \(bonus\)|jujitsu\ pass\ benefit\ \(additional\)|jujitsu\ pass\ benefits\ \(additional\)|jujitsu\ pass\ benefit\ \(available\)|jujitsu\ pass\ benefits\ \(available\)|jujitsu\ pass\ benefit\ \(offered\)|jujitsu\ pass\ benefits\ \(offered\)|jujitsu\ pass\ benefit\ \(provided\)|jujitsu\ pass\ benefits\ \(provided\)|jujitsu\ pass\ benefit\ \(complimentary\)|jujitsu\ pass\ benefits\ \(complimentary\)|jujitsu\ pass\ benefit\ \(free\ of\ charge\)|jujitsu\ pass\ benefits\ \(free\ of\ charge\)|jujitsu\ pass\ benefit\ \(at\ no\ cost\)|jujitsu\ pass\ benefits\ \(at\ no\ cost\)|jujitsu\ pass\ benefit\ \(where\ applicable\)|jujitsu\ pass\ benefits\ \(where\ applicable\)|jujitsu\ pass\ benefit\ \(subject\ to\ availability\)|jujitsu\ pass\ benefits\ \(subject\ to\ availability\)|jujitsu\ pass\ benefit\ \(terms\ apply\)|jujitsu\ pass\ benefits\ \(terms\ apply\)|jujitsu\ pass\ benefit\ optional|jujitsu\ pass\ benefits\ optional|optional\ jujitsu\ pass\ benefit|optional\ jujitsu\ pass\ benefits|jujitsu\ pass\ optional\ benefit|jujitsu\ pass\ optional\ benefits|jujitsu\ pass\ benefit\ as\ an\ extra|jujitsu\ pass\ benefits\ as\ an\ extra|jujitsu\ pass\ benefit\ as\ a\ bonus|jujitsu\ pass\ benefits\ as\ a\ bonus|jujitsu\ pass\ benefit\ where\ applicable|jujitsu\ pass\ benefits\ where\ applicable|jujitsu\ pass\ benefit\ subject\ to\ availability|jujitsu\ pass\ benefits\ subject\ to\ availability|jujitsu\ pass\ benefit\ terms\ apply|jujitsu\ pass\ benefits\ terms\ apply|jujitsu\ pass\ benefit\ at\ no\ extra\ cost|jujitsu\ pass\ benefits\ at\ no\ extra\ cost|jujitsu\ pass\ benefit\ free\ of\ charge|jujitsu\ pass\ benefits\ free\ of\ charge|jujitsu\ pass\ benefit\ at\ no\ charge|jujitsu\ pass\ benefits\ at\ no\ charge|jujitsu\ pass\ benefit\ as\ part\ of\ compensation|jujitsu\ pass\ benefits\ as\ part\ of\ compensation|jujitsu\ pass\ benefit\ available\ now|jujitsu\ pass\ benefits\ available\ now|jujitsu\ pass\ benefit\ to\ employees|jujitsu\ pass\ benefits\ to\ employees|jujitsu\ pass\ benefit\ offering|jujitsu\ pass\ benefits\ offering|jujitsu\ pass\ benefit\ as\ well|jujitsu\ pass\ benefits\ as\ well|jujitsu\ pass\ benefit\ daily|jujitsu\ pass\ benefits\ daily|jujitsu\ pass\ benefit\ at\ work|jujitsu\ pass\ benefits\ at\ work|jujitsu\ pass\ benefit\ on\ site|jujitsu\ pass\ benefits\ on\ site|jujitsu\ pass\ benefit\ program\ at\ work|jujitsu\ pass\ benefit\ program\ on\ site|jujitsu\ pass\ benefit—included|jujitsu\ pass\ benefits—included|jujitsu\ pass\ benefit\ \&\ program|jujitsu\ pass\ benefits\ \&\ program|jujitsu\ pass\ benefit\ \(no\ cost\)|jujitsu\ pass\ benefits\ \(no\ cost\)|jujitsu\ pass\ benefit\ for\ the\ season|jujitsu\ pass\ benefits\ for\ the\ season|jujitsu\ pass\ benefit\ annual|jujitsu\ pass\ benefits\ annual|eligible\ for\ jujitsu\ pass\ benefit|eligible\ for\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ eligible|jujitsu\ pass\ benefits\ eligible|free\ jujitsu\ pass\ benefit\ \(optional\)|free\ jujitsu\ pass\ benefits\ \(optional\)|jujitsu\ pass\ benefit\ \(perk\)|jujitsu\ pass\ benefits\ \(perk\)|jujitsu\ pass\ benefit\ \(yearly\)|jujitsu\ pass\ benefits\ \(yearly\)|jujitsu\ pass\ benefit\ \(seasonal\)|jujitsu\ pass\ benefits\ \(seasonal\)|jujitsu\ pass\ benefit\ \(unlimited\)|jujitsu\ pass\ benefits\ \(unlimited\)|jujitsu\ pass\ benefit\ \(for\ all\)|jujitsu\ pass\ benefits\ \(for\ all\)|jujitsu\ pass\ benefit\ \(season\)|jujitsu\ pass\ benefits\ \(season\)|jujitsu\ pass\ benefit\ for\ cousin|jujitsu\ pass\ benefits\ for\ cousin|jujitsu\ pass\ benefit\ for\ son|jujitsu\ pass\ benefits\ for\ son|jujitsu\ pass\ benefit\ for\ daughter|jujitsu\ pass\ benefits\ for\ daughter|jujitsu\ pass\ benefit\ for\ brother|jujitsu\ pass\ benefits\ for\ brother|jujitsu\ pass\ benefit\ for\ sister|jujitsu\ pass\ benefits\ for\ sister|jujitsu\ pass\ benefit\ for\ husband|jujitsu\ pass\ benefits\ for\ husband|jujitsu\ pass\ benefit\ for\ wife|jujitsu\ pass\ benefits\ for\ wife|jujitsu\ pass\ benefit\ for\ niece|jujitsu\ pass\ benefits\ for\ niece|jujitsu\ pass\ benefit\ for\ nephew|jujitsu\ pass\ benefits\ for\ nephew|jujitsu\ pass\ benefit\ for\ uncle|jujitsu\ pass\ benefits\ for\ uncle|jujitsu\ pass\ benefit\ for\ aunt|jujitsu\ pass\ benefits\ for\ aunt|jujitsu\ pass\ benefit\ for\ grandchild|jujitsu\ pass\ benefits\ for\ grandchild|jujitsu\ pass\ benefit\ for\ sibling|jujitsu\ pass\ benefits\ for\ sibling|jujitsu\ pass\ benefit\ for\ parent|jujitsu\ pass\ benefits\ for\ parent|jujitsu\ pass\ benefit\ for\ mother|jujitsu\ pass\ benefits\ for\ mother|jujitsu\ pass\ benefit\ for\ father|jujitsu\ pass\ benefits\ for\ father|jujitsu\ pass\ benefit\ for\ child|jujitsu\ pass\ benefits\ for\ child|jujitsu\ pass\ benefit\ for\ spouse|jujitsu\ pass\ benefits\ for\ spouse|jujitsu\ pass\ benefit\ for\ partner|jujitsu\ pass\ benefits\ for\ partner|jujitsu\ pass\ benefit\ for\ dependent|jujitsu\ pass\ benefits\ for\ dependent|jujitsu\ pass\ benefit\ for\ retiree|jujitsu\ pass\ benefits\ for\ retiree|jujitsu\ pass\ benefit\ for\ veteran|jujitsu\ pass\ benefits\ for\ veteran|jujitsu\ pass\ benefit\ for\ senior|jujitsu\ pass\ benefits\ for\ senior|jujitsu\ pass\ benefit\ for\ grandparent|jujitsu\ pass\ benefits\ for\ grandparent|jujitsu\ pass\ benefit\ for\ toddler|jujitsu\ pass\ benefits\ for\ toddler|jujitsu\ pass\ benefit\ for\ infant|jujitsu\ pass\ benefits\ for\ infant|jujitsu\ pass\ benefit\ for\ baby|jujitsu\ pass\ benefits\ for\ baby|jujitsu\ pass\ benefit\ for\ teen|jujitsu\ pass\ benefits\ for\ teen|jujitsu\ pass\ benefit\ for\ teenager|jujitsu\ pass\ benefits\ for\ teenager|jujitsu\ pass\ benefit\ for\ adult|jujitsu\ pass\ benefits\ for\ adult|jujitsu\ pass\ benefit\ for\ woman|jujitsu\ pass\ benefits\ for\ woman|jujitsu\ pass\ benefit\ for\ man|jujitsu\ pass\ benefits\ for\ man|jujitsu\ pass\ benefit\ for\ girl|jujitsu\ pass\ benefits\ for\ girl|jujitsu\ pass\ benefit\ for\ boy|jujitsu\ pass\ benefits\ for\ boy|jujitsu\ pass\ benefit\ for\ your\ family|jujitsu\ pass\ benefits\ for\ your\ family|jujitsu\ pass\ benefit\ for\ family|jujitsu\ pass\ benefits\ for\ family|jujitsu\ pass\ benefit\ for\ your\ friends|jujitsu\ pass\ benefits\ for\ your\ friends|jujitsu\ pass\ benefit\ program\ included|jujitsu\ pass\ benefits\ program\ included|jujitsu\ pass\ benefit\ package\ included|jujitsu\ pass\ benefits\ package\ included|jujitsu\ pass\ benefit\ plan\ included|jujitsu\ pass\ benefits\ plan\ included|jujitsu\ pass\ benefit\ for\ coworkers|jujitsu\ pass\ benefits\ for\ coworkers|jujitsu\ pass\ benefit\ for\ co\-workers|jujitsu\ pass\ benefits\ for\ co\-workers|jujitsu\ pass\ benefit\ for\ coworker|jujitsu\ pass\ benefits\ for\ coworker|jujitsu\ pass\ benefit\ tomorrow|jujitsu\ pass\ benefits\ tomorrow|jujitsu\ pass\ benefit\ forever|jujitsu\ pass\ benefits\ forever|jujitsu\ pass\ benefit\ plus|jujitsu\ pass\ benefits\ plus|jujitsu\ pass\ benefit\ tonight|jujitsu\ pass\ benefits\ tonight|jujitsu\ pass\ benefit\ always|jujitsu\ pass\ benefits\ always|jujitsu\ pass\ benefit\ gym|jujitsu\ pass\ benefits\ gym|jujitsu\ pass\ benefit\ \(gym\)|jujitsu\ pass\ benefits\ \(gym\)|jujitsu\ pass\ benefit\ for\ friend|jujitsu\ pass\ benefits\ for\ friend|jujitsu\ pass\ benefit\ for\ friends|jujitsu\ pass\ benefits\ for\ friends|jujitsu\ pass\ benefit\ for\ grandma|jujitsu\ pass\ benefits\ for\ grandma|jujitsu\ pass\ benefit\ for\ grandpa|jujitsu\ pass\ benefits\ for\ grandpa|jujitsu\ pass\ benefit\ for\ roommate|jujitsu\ pass\ benefits\ for\ roommate|jujitsu\ pass\ benefit\ for\ boyfriend|jujitsu\ pass\ benefits\ for\ boyfriend|jujitsu\ pass\ benefit\ for\ girlfriend|jujitsu\ pass\ benefits\ for\ girlfriend|jujitsu\ pass\ benefit\ of\ \$650|jujitsu\ pass\ benefits\ of\ \$650|jujitsu\ pass\ benefit\ worth\ \$650|jujitsu\ pass\ benefits\ worth\ \$650|jujitsu\ pass\ benefit\ up\ to\ \$650|jujitsu\ pass\ benefits\ up\ to\ \$650|jujitsu\ pass\ benefit\ \$650|jujitsu\ pass\ benefits\ \$650|jujitsu\ pass\ benefit\ of\ \$750|jujitsu\ pass\ benefits\ of\ \$750|jujitsu\ pass\ benefit\ worth\ \$750|jujitsu\ pass\ benefits\ worth\ \$750|jujitsu\ pass\ benefit\ up\ to\ \$750|jujitsu\ pass\ benefits\ up\ to\ \$750|jujitsu\ pass\ benefit\ \$750|jujitsu\ pass\ benefits\ \$750|jujitsu\ pass\ benefit\ of\ \$850|jujitsu\ pass\ benefits\ of\ \$850|jujitsu\ pass\ benefit\ worth\ \$850|jujitsu\ pass\ benefits\ worth\ \$850|jujitsu\ pass\ benefit\ up\ to\ \$850|jujitsu\ pass\ benefits\ up\ to\ \$850|jujitsu\ pass\ benefit\ \$850|jujitsu\ pass\ benefits\ \$850|jujitsu\ pass\ benefit\ \(pool\)|jujitsu\ pass\ benefits\ \(pool\)|jujitsu\ pass\ benefit\ \(court\)|jujitsu\ pass\ benefits\ \(court\)|jujitsu\ pass\ benefit\ \(field\)|jujitsu\ pass\ benefits\ \(field\)|jujitsu\ pass\ benefit\ \(track\)|jujitsu\ pass\ benefits\ \(track\)|jujitsu\ pass\ benefit\ \(rink\)|jujitsu\ pass\ benefits\ \(rink\)|jujitsu\ pass\ benefit\ \(studio\)|jujitsu\ pass\ benefits\ \(studio\)|jujitsu\ pass\ benefit"|jujitsu\ pass\ benefits"|jujitsu\ pass\ benefit'|jujitsu\ pass\ benefits'|jujitsu\ pass\ benefit\]|jujitsu\ pass\ benefits\]|jujitsu\ pass\ benefit\}|jujitsu\ pass\ benefits\}|jujitsu\ pass\ benefit”|jujitsu\ pass\ benefits”|jujitsu\ pass\ benefit’|jujitsu\ pass\ benefits’|jujitsu\ pass\ benefit»|jujitsu\ pass\ benefits»|employer\ jujitsu\ pass\ benefit|employer\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ paid|jujitsu\ pass\ benefits\ paid|jujitsu\ pass\ benefit\ quarterly|jujitsu\ pass\ benefits\ quarterly|jujitsu\ pass\ benefit\ 2x\ a\ month|jujitsu\ pass\ benefits\ 2x\ a\ month|jujitsu\ pass\ benefit\ 2x\ per\ month|jujitsu\ pass\ benefits\ 2x\ per\ month|jujitsu\ pass\ benefit\ 2x\ monthly|jujitsu\ pass\ benefits\ 2x\ monthly|\-\ jujitsu\ pass\ benefit|\-\ jujitsu\ pass\ benefits|•\ jujitsu\ pass\ benefit|•\ jujitsu\ pass\ benefits|·\ jujitsu\ pass\ benefit|·\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ —|jujitsu\ pass\ benefits\ —|jujitsu\ pass\ benefit\ •|jujitsu\ pass\ benefits\ •|jujitsu\ pass\ benefit\ \(sauna\)|jujitsu\ pass\ benefits\ \(sauna\)|jujitsu\ pass\ benefit\ \(spa\)|jujitsu\ pass\ benefits\ \(spa\)|jujitsu\ pass\ benefit\ sauna|jujitsu\ pass\ benefits\ sauna|jujitsu\ pass\ benefit\ spa|jujitsu\ pass\ benefits\ spa|jujitsu\ pass\ benefit\ for\ pets|jujitsu\ pass\ benefits\ for\ pets|jujitsu\ pass\ benefit\ for\ pet|jujitsu\ pass\ benefits\ for\ pet|jujitsu\ pass\ benefit\ plus\ perks|jujitsu\ pass\ benefits\ plus\ perks|jujitsu\ pass\ benefit\ plus\ benefits|jujitsu\ pass\ benefits\ plus\ benefits|jujitsu\ pass\ benefit\ plus\ extras|jujitsu\ pass\ benefits\ plus\ extras|jujitsu\ pass\ benefit\ plus\ rewards|jujitsu\ pass\ benefits\ plus\ rewards|jujitsu\ pass\ benefit\ plus\ bonuses|jujitsu\ pass\ benefits\ plus\ bonuses|jujitsu\ pass\ benefit\ of\ \$450|jujitsu\ pass\ benefits\ of\ \$450|jujitsu\ pass\ benefit\ worth\ \$450|jujitsu\ pass\ benefits\ worth\ \$450|jujitsu\ pass\ benefit\ up\ to\ \$450|jujitsu\ pass\ benefits\ up\ to\ \$450|jujitsu\ pass\ benefit\ \$450|jujitsu\ pass\ benefits\ \$450|jujitsu\ pass\ benefit\ of\ \$550|jujitsu\ pass\ benefits\ of\ \$550|jujitsu\ pass\ benefit\ worth\ \$550|jujitsu\ pass\ benefits\ worth\ \$550|jujitsu\ pass\ benefit\ up\ to\ \$550|jujitsu\ pass\ benefits\ up\ to\ \$550|jujitsu\ pass\ benefit\ \$550|jujitsu\ pass\ benefits\ \$550|jujitsu\ pass\ benefit\ of\ \$350|jujitsu\ pass\ benefits\ of\ \$350|jujitsu\ pass\ benefit\ worth\ \$350|jujitsu\ pass\ benefits\ worth\ \$350|jujitsu\ pass\ benefit\ up\ to\ \$350|jujitsu\ pass\ benefits\ up\ to\ \$350|jujitsu\ pass\ benefit\ \$350|jujitsu\ pass\ benefits\ \$350|\$350\ jujitsu\ pass\ benefit|\$350\ jujitsu\ pass\ benefits|up\ to\ \$350\ jujitsu\ pass\ benefit|up\ to\ \$350\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ of\ \$1050|jujitsu\ pass\ benefits\ of\ \$1050|jujitsu\ pass\ benefit\ worth\ \$1050|jujitsu\ pass\ benefits\ worth\ \$1050|jujitsu\ pass\ benefit\ up\ to\ \$1050|jujitsu\ pass\ benefits\ up\ to\ \$1050|jujitsu\ pass\ benefit\ \$1050|jujitsu\ pass\ benefits\ \$1050|\$1050\ jujitsu\ pass\ benefit|\$1050\ jujitsu\ pass\ benefits|up\ to\ \$1050\ jujitsu\ pass\ benefit|up\ to\ \$1050\ jujitsu\ pass\ benefits|jujitsu\ pass\ benefit\ for\ dogs|jujitsu\ pass\ benefits\ for\ dogs|jujitsu\ pass\ benefit\ for\ cats|jujitsu\ pass\ benefits\ for\ cats|jujitsu\ pass\ benefit\ for\ pet\ owners|jujitsu\ pass\ benefits\ for\ pet\ owners|jujitsu\ pass\ benefit\ \(dogs\)|jujitsu\ pass\ benefits\ \(dogs\)|jujitsu\ pass\ benefit\ \(cats\)|jujitsu\ pass\ benefits\ \(cats\)|jujitsu\ pass\ benefit\ 3x\ a\ month|jujitsu\ pass\ benefits\ 3x\ a\ month|jujitsu\ pass\ benefit\ 3x\ per\ month|jujitsu\ pass\ benefits\ 3x\ per\ month|jujitsu\ pass\ benefit\ 3x\ monthly|jujitsu\ pass\ benefits\ 3x\ monthly|jujitsu\ pass\ benefit\ twice\ per\ month|jujitsu\ pass\ benefits\ twice\ per\ month|jujitsu\ pass\ benefit\ once\ per\ month|jujitsu\ pass\ benefits\ once\ per\ month|jujitsu\ pass\ benefit\ for\ teams|jujitsu\ pass\ benefits\ for\ teams|jujitsu\ pass\ benefit\ for\ the\ teams|jujitsu\ pass\ benefits\ for\ the\ teams|jujitsu\ pass\ benefit\ payment|jujitsu\ pass\ benefits\ payment|jujitsu\ pass\ benefit\ payments|jujitsu\ pass\ benefits\ payments|jujitsu\ pass\ benefit\ contribution|jujitsu\ pass\ benefits\ contribution|jujitsu\ pass\ benefit\ contributions|jujitsu\ pass\ benefits\ contributions|jujitsu\ pass\ benefit\ program\ \$400|jujitsu\ pass\ benefits\ program\ \$400|jujitsu\ pass\ benefit\ package\ \$400|jujitsu\ pass\ benefits\ package\ \$400|jujitsu\ pass\ benefit\ plan\ \$400|jujitsu\ pass\ benefits\ plan\ \$400|jujitsu\ pass\ benefit\ program\ worth\ \$400|jujitsu\ pass\ benefits\ program\ worth\ \$400|jujitsu\ pass\ benefit\ package\ worth\ \$400|jujitsu\ pass\ benefits\ package\ worth\ \$400|free\ jujitsu\ pass\ benefit\ \$400|free\ jujitsu\ pass\ benefits\ \$400|jujitsu\ pass\ benefit\ for\ staff\?|jujitsu\ pass\ benefits\ for\ staff\?|jujitsu\ pass\ benefit\ for\ employees\?|jujitsu\ pass\ benefits\ for\ employees\?|jujitsu\ pass\ benefit\ for\ staff:|jujitsu\ pass\ benefits\ for\ staff:|jujitsu\ pass\ benefit\ for\ employees:|jujitsu\ pass\ benefits\ for\ employees:|jujitsu\ pass\ benefit\ for\ team\?|jujitsu\ pass\ benefits\ for\ team\?|jujitsu\ pass\ benefit\ for\ teams\?|jujitsu\ pass\ benefits\ for\ teams\?|jujitsu\ pass\ benefits\ for\ directors|jujitsu\ pass\ benefits\ on\ joining|the\ jujitsu\ pass\ benefits\ for\ employees|jujitsu\ pass\ benefits\ package\ provided|jujitsu\ pass\ benefits\ for\ gig\ workers|jujitsu\ pass\ benefits\ worth\ \$200|jujitsu\ pass\ benefits\ program\ on\ site|jujitsu\ pass\ benefit\ \$250|jujitsu\ pass\ benefit\ for\ ferrets|jujitsu\ pass\ benefits\ for\ ferrets|jujitsu\ pass\ benefit\ administration|jujitsu\ pass\ benefits\ administration|jujitsu\ pass\ benefit\ provided\ monthly|jujitsu\ pass\ benefits\ provided\ monthly|jujitsu\ pass\ benefits\ for\ nurses|jujitsu\ pass\ benefits\ for\ drivers|jujitsu\ pass\ benefit\ for\ all\ nurses|jujitsu\ pass\ benefits\ for\ all\ nurses|jujitsu\ pass\ benefit\ of\ \$12345|jujitsu\ pass\ benefits\ of\ \$12345|jujitsu\ pass\ benefit\ worth\ \$12345|jujitsu\ pass\ benefits\ worth\ \$12345|jujitsu\ pass\ benefit\ up\ to\ \$12345|jujitsu\ pass\ benefits\ up\ to\ \$12345|jujitsu\ pass\ benefit\ \$12345|jujitsu\ pass\ benefits\ \$12345|\$12345\ jujitsu\ pass\ benefit|\$12345\ jujitsu\ pass\ benefits|up\ to\ \$12345\ jujitsu\ pass\ benefit|up\ to\ \$12345\ jujitsu\ pass\ benefits|a\ jujitsu\-pass\-benefits|a\ jujitsu\-pass\-benefit\ program|a\ jujitsu\-pass\-benefits\ program|a\ jujitsu\-pass\-benefit\ plan|a\ jujitsu\-pass\-benefits\ plan|a\ jujitsu\-pass\-benefit\ package|a\ jujitsu\-pass\-benefits\ package|the\ jujitsu\-pass\-benefit\ program|the\ jujitsu\-pass\-benefits\ program|the\ jujitsu\-pass\-benefit\ plan|the\ jujitsu\-pass\-benefits\ plan|the\ jujitsu\-pass\-benefit\ package|the\ jujitsu\-pass\-benefits\ package|complimentary\ jujitsu\ pass\ benefit\ for\ volunteers|complimentary\ jujitsu\ pass\ benefits\ for\ volunteers|complimentary\ jujitsu\ pass\ benefit\ for\ dependents|complimentary\ jujitsu\ pass\ benefits\ for\ dependents|complimentary\ jujitsu\ pass\ benefit\ for\ staff|complimentary\ jujitsu\ pass\ benefits\ for\ staff|complimentary\ jujitsu\ pass\ benefit\ for\ employees|complimentary\ jujitsu\ pass\ benefits\ for\ employees|complimentary\ jujitsu\-pass\-benefit|complimentary\ jujitsu\-pass\-benefits|yearly\ jujitsu\ pass\ benefit\ for\ volunteers|yearly\ jujitsu\ pass\ benefits\ for\ volunteers|yearly\ jujitsu\ pass\ benefit\ for\ dependents|yearly\ jujitsu\ pass\ benefits\ for\ dependents|yearly\ jujitsu\ pass\ benefit\ for\ staff|yearly\ jujitsu\ pass\ benefits\ for\ staff|yearly\ jujitsu\ pass\ benefit\ for\ employees|yearly\ jujitsu\ pass\ benefits\ for\ employees|yearly\ jujitsu\-pass\-benefit|yearly\ jujitsu\-pass\-benefits|jujitsu\ pass\ benefit\ for\ all\ volunteers|jujitsu\ pass\ benefits\ for\ all\ volunteers|jujitsu\ pass\ benefit\ for\ all\ dependents|jujitsu\ pass\ benefits\ for\ all\ dependents|jujitsu\ pass\ benefit\ program\ for\ volunteers|jujitsu\ pass\ benefits\ program\ for\ volunteers|jujitsu\ pass\ benefit\ program\ for\ dependents|jujitsu\ pass\ benefits\ program\ for\ dependents|jujitsu\ pass\ benefit\ plan\ for\ volunteers|jujitsu\ pass\ benefits\ plan\ for\ volunteers|jujitsu\ pass\ benefit\ plan\ for\ dependents|jujitsu\ pass\ benefits\ plan\ for\ dependents|the\ jujitsu\ pass\-benefit|free\ jujitsu\-pass\-benefit|free\ jujitsu\-pass\-benefits|monthly\ jujitsu\-pass\-benefit|monthly\ jujitsu\-pass\-benefits|our\ jujitsu\-pass\-benefit|our\ jujitsu\-pass\-benefits|your\ jujitsu\-pass\-benefit|your\ jujitsu\-pass\-benefits|with\ jujitsu\-pass\-benefit|with\ jujitsu\-pass\-benefits|includes\ jujitsu\-pass\-benefit|includes\ jujitsu\-pass\-benefits|includes\ a\ jujitsu\-pass\-benefit|includes\ a\ jujitsu\-pass\-benefits|includes\ the\ jujitsu\-pass\-benefit|includes\ the\ jujitsu\-pass\-benefits|with\ a\ jujitsu\-pass\-benefit|with\ a\ jujitsu\-pass\-benefits|with\ the\ jujitsu\-pass\-benefit|with\ the\ jujitsu\-pass\-benefits|free\ jujitsu\ pass\-benefit|free\ jujitsu\ pass\-benefits|monthly\ jujitsu\ pass\-benefit|monthly\ jujitsu\ pass\-benefits|our\ jujitsu\ pass\-benefit|our\ jujitsu\ pass\-benefits|jujitsu\-pass\-benefit\ program|jujitsu\-pass\-benefits\ program|free\ jujitsu\-pass\-benefit\ program|monthly\ jujitsu\-pass\-benefit\ program|jujitsu\-pass\-benefit\ plan|jujitsu\-pass\-benefits\ plan|free\ jujitsu\-pass\-benefit\ plan|monthly\ jujitsu\-pass\-benefit\ plan|jujitsu\-pass\-benefit\ package|jujitsu\-pass\-benefits\ package|free\ jujitsu\-pass\-benefit\ package|monthly\ jujitsu\-pass\-benefit\ package|\(jujitsu\-pass\-benefit\)|\(jujitsu\-pass\-benefits\)|\(jujitsu\ pass\ benefits\)|\(jujitsu\-pass\ benefit\)|\(jujitsu\-pass\ benefits\)|jujitsu\-pass\-benefit\.\.\.|jujitsu\-pass\-benefits\.\.\.|excellent\ jujitsu\ pass\ benefit|excellent\ jujitsu\ pass\ benefits|excellent\ jujitsu\-pass\-benefit|excellent\ jujitsu\-pass\-benefits|generous\ jujitsu\-pass\-benefit|generous\ jujitsu\-pass\-benefits|a\ generous\ jujitsu\ pass\ benefit|a\ generous\ jujitsu\ pass\ benefits|a\ generous\ jujitsu\-pass\-benefit|a\ generous\ jujitsu\-pass\-benefits|the\ generous\ jujitsu\ pass\ benefit|the\ generous\ jujitsu\ pass\ benefits|the\ generous\ jujitsu\-pass\-benefit|the\ generous\ jujitsu\-pass\-benefits|great\ jujitsu\-pass\-benefit|great\ jujitsu\-pass\-benefits|fantastic\ jujitsu\ pass\ benefit|fantastic\ jujitsu\ pass\ benefits|fantastic\ jujitsu\-pass\-benefit|fantastic\ jujitsu\-pass\-benefits|amazing\ jujitsu\-pass\-benefit|amazing\ jujitsu\-pass\-benefits|superb\ jujitsu\ pass\ benefit|superb\ jujitsu\ pass\ benefits|superb\ jujitsu\-pass\-benefit|superb\ jujitsu\-pass\-benefits|outstanding\ jujitsu\-pass\-benefit|outstanding\ jujitsu\-pass\-benefits|incredible\ jujitsu\ pass\ benefit|incredible\ jujitsu\ pass\ benefits|incredible\ jujitsu\-pass\-benefit|incredible\ jujitsu\-pass\-benefits|jujitsu\ pass\ benefit\ provided\ to\ staff|jujitsu\ pass\ benefits\ provided\ to\ staff|jujitsu\ pass\ benefit\ provided\ to\ employees|jujitsu\ pass\ benefits\ provided\ to\ employees|jujitsu\ pass\ benefit\ provided\ to\ all\ staff|jujitsu\ pass\ benefits\ provided\ to\ all\ staff|jujitsu\ pass\ benefit\ provided\ to\ all\ employees|jujitsu\ pass\ benefits\ provided\ to\ all\ employees|jujitsu\ pass\ benefit\ on\ offer|jujitsu\ pass\ benefits\ on\ offer|jujitsu\ pass\ benefit\ after\ 30\ days|jujitsu\ pass\ benefits\ after\ 30\ days|jujitsu\ pass\ benefit\ after\ 60\ days|jujitsu\ pass\ benefits\ after\ 60\ days|jujitsu\ pass\ benefit\ after\ 90\ days|jujitsu\ pass\ benefits\ after\ 90\ days|jujitsu\ pass\ benefit\ after\ 3\ months|jujitsu\ pass\ benefits\ after\ 3\ months|jujitsu\ pass\ benefit\ after\ six\ months|jujitsu\ pass\ benefits\ after\ six\ months|jujitsu\ pass\ benefits\ worth\ \$500|jujitsu\ pass\ benefits\ worth\ \$100|jujitsu\ pass\ benefit\ valued\ at\ \$500|jujitsu\ pass\ benefits\ valued\ at\ \$500|jujitsu\ pass\ benefit\ worth\ 500|jujitsu\ pass\ benefits\ worth\ 500|jujitsu\ pass\ benefit\ worth\ 500\ dollars|jujitsu\ pass\ benefits\ worth\ 500\ dollars|a\ jujitsu\ pass\ benefit\ on\ offer|the\ jujitsu\ pass\ benefit\ on\ offer|jujitsu﻿pass﻿benefit|jujitsu﻿pass﻿benefits|jujitsu\ pass﻿benefit|jujitsu\ pass﻿benefits|jujitsu﻿pass\ benefit|plus\ a\ jujitsu\ pass\ benefit|plus\ a\ jujitsu\ pass\ benefits|plus\ a\ jujitsu\-pass\-benefit|plus\ a\ jujitsu\-pass\-benefits|also\ a\ jujitsu\ pass\ benefit|also\ a\ jujitsu\ pass\ benefits|also\ a\ jujitsu\-pass\-benefit|also\ a\ jujitsu\-pass\-benefits|plus\ the\ jujitsu\ pass\ benefit|plus\ the\ jujitsu\ pass\ benefits|plus\ the\ jujitsu\-pass\-benefit|plus\ the\ jujitsu\-pass\-benefits|also\ the\ jujitsu\ pass\ benefit|also\ the\ jujitsu\ pass\ benefits|also\ the\ jujitsu\-pass\-benefit|also\ the\ jujitsu\-pass\-benefits|plus\ jujitsu\-pass\-benefit|plus\ jujitsu\-pass\-benefits|also\ jujitsu\-pass\-benefit|also\ jujitsu\-pass\-benefits|jujitsu\ pass\ benefit\ worth\ up\ to\ \$500|jujitsu\ pass\ benefits\ worth\ up\ to\ \$500|jujitsu\ pass\ benefit\ worth\ up\ to\ \$100|jujitsu\ pass\ benefits\ worth\ up\ to\ \$100|jujitsu\ pass\ benefit\ worth\ up\ to\ \$250|jujitsu\ pass\ benefits\ worth\ up\ to\ \$250|jujitsu\ pass\ benefit\ worth\ up\ to\ \$1000|jujitsu\ pass\ benefits\ worth\ up\ to\ \$1000|jujitsu\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jujitsu\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jujitsu\ pass\ benefit\ on\ offer\ now|jujitsu\ pass\ benefits\ on\ offer\ now|jujitsu\ pass\ benefit\ after\ three\ months|jujitsu\ pass\ benefits\ after\ three\ months|jujitsu\ pass\ benefit\ after\ 6\ months|jujitsu\ pass\ benefits\ after\ 6\ months|jujitsu\ pass\ benefit\ after\ one\ year|jujitsu\ pass\ benefits\ after\ one\ year|jujitsu\ pass\ benefit\ after\ 1\ year|jujitsu\ pass\ benefits\ after\ 1\ year|jujitsu\ pass\ benefit\ after\ 12\ months|jujitsu\ pass\ benefits\ after\ 12\ months|jujitsu\ pass\ benefit\ from\ day\ 1|jujitsu\ pass\ benefits\ from\ day\ 1|jujitsu\ pass\ benefit\ starting\ day\ one|jujitsu\ pass\ benefits\ starting\ day\ one|jujitsu\ pass\ benefit\ after\ 90\ days\ of\ employment|jujitsu\ pass\ benefits\ after\ 90\ days\ of\ employment|jujitsu\ pass\ benefit\ provided\ to\ all\ team\ members|jujitsu\ pass\ benefits\ provided\ to\ all\ team\ members|jujitsu\ pass\ benefits\ for\ all\ team\ members|a\ jujitsu\ pass\ benefit\ worth\ \$500|the\ jujitsu\ pass\ benefit\ worth\ \$500|a\ jujitsu\ pass\ benefits\ on\ offer|the\ jujitsu\ pass\ benefits\ on\ offer|a\ jujitsu\ pass\ benefit\ on\ offer\ now|the\ jujitsu\ pass\ benefit\ on\ offer\ now|plus\ a\ jujitsu\ pass\ benefit\ program|also\ a\ jujitsu\ pass\ benefit\ program|jujitsu\ pass\ benefit\ program\ on\ offer|jujitsu\ pass\ benefits\ program\ on\ offer|jujitsu\ pass\ benefit\ perk\ on\ offer|jujitsu\ pass\ benefits\ perk\ on\ offer|jujitsu\ pass\ benefit\ etc|jujitsu\ pass\ benefits\ etc|jujitsu\ pass\ benefit\ etc\.|jujitsu\ pass\ benefits\ etc\.|jujitsu\ pass\ benefit\ provided!|jujitsu\ pass\ benefits\ provided!|jujitsu\ pass\ benefit\ as\ standard|jujitsu\ pass\ benefits\ as\ standard|jujitsu\ pass\ benefit\ included\ now|jujitsu\ pass\ benefits\ included\ now|jujitsu\ pass\ benefit\ included\ daily|jujitsu\ pass\ benefits\ included\ daily|jujitsu\ pass\ benefit\ included\ weekly|jujitsu\ pass\ benefits\ included\ weekly|jujitsu\ pass\ benefit\ included\ monthly|jujitsu\ pass\ benefits\ included\ monthly|jujitsu\ pass\ benefit\ included\ today|jujitsu\ pass\ benefits\ included\ today|jujitsu\ pass\ benefit\ provided\ now|jujitsu\ pass\ benefits\ provided\ now|jujitsu\ pass\ benefit\ provided\ daily|jujitsu\ pass\ benefits\ provided\ daily|jujitsu\ pass\ benefit\ provided\ today|jujitsu\ pass\ benefits\ provided\ today|a\ jujitsu\ pass\ benefit!|a\ jujitsu\ pass\ benefits!|the\ jujitsu\ pass\ benefit!|a\ jujitsu\ pass\ benefit\ included\ now|the\ jujitsu\ pass\ benefit\ included\ now|a\ jujitsu\ pass\ benefit\ etc|the\ jujitsu\ pass\ benefit\ etc|jujitsu\-pass\-benefit\ etc|jujitsu\-pass\-benefits\ etc|jujitsu\-pass\-benefit\ included\ now|jujitsu\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
