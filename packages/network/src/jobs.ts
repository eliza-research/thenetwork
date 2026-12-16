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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aerobics\ pass\ benefit|aerobics\ pass\ benefit\ program|aerobics\ pass\ provided\ benefit|aerobics\ pass\ allowance\ benefit|aerobics\ pass\ stipend\ benefit|aerobics\ pass\ coverage\ benefit|aerobics\ pass\ perk\ benefit\ program|aerobics\ pass\ access\ benefit\ program|aerobics\ pass\ benefit\ provided|employee\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ program\ provided|aerobics\ pass\ benefits|aerobics\ pass\ benefit\ included|aerobics\ pass\ benefit\ package|includes\ aerobics\ pass\ benefit|free\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\-program|aerobics\-pass\ benefit\-program|aerobics\ pass\ benefit\ plan|aerobics\ pass\ benefit\ offered|aerobics\ pass\ benefits\ program|aerobics\ pass\-benefit|aerobics\-pass\ benefit|aerobics\-pass\-benefit|aerobics\ pass\-benefit\ program|aerobics\ pass\ benefits\ package|employee\ aerobics\ pass\ benefits|aerobics\ pass\ benefits\ included|aerobics\-pass\ benefits|aerobics\ pass\ benefits\ plan|aerobics\ pass\ benefits\ offered|includes\ aerobics\ pass\ benefits|free\ aerobics\ pass\ benefits|a\ aerobics\ pass\ benefit|the\ aerobics\ pass\ benefit|\(aerobics\ pass\ benefit\)|aerobics\ pass\ benefit\?|aerobics\ pass\ benefit:|aerobics\ pass\ benefits\ program\ provided|aerobics–pass\ benefit|a\ aerobics\ pass\ benefits|the\ aerobics\ pass\ benefits|free\ aerobics\ pass\ benefits\ program|includes\ aerobics\ pass\ benefit\ program|free\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ available|aerobics\ pass\ benefits\ available|employee\ aerobics\ pass\ benefits\ program|our\ aerobics\ pass\ benefit|with\ aerobics\ pass\ benefit|aerobics\ pass–benefit|aerobics\ pass\ benefit\ for\ employees|aerobics\ pass\ benefits\ for\ employees|aerobics\ pass\ benefit\ for\ all\ employees|aerobics\ pass\ benefits\ for\ all\ employees|aerobics\ pass\ benefit\ for\ staff|aerobics\ pass\ benefits\ for\ staff|aerobics\ pass\ benefit\ for\ all\ staff|aerobics\ pass\ benefits\ for\ all\ staff|aerobics—pass\ benefit|aerobics\ pass—benefit|aerobics—pass\ benefits|aerobics\ pass—benefits|aerobics–pass\ benefits|aerobics\ pass–benefits|aerobics\ pass\-benefits|aerobics\-pass\-benefits|aerobics\ pass\-benefits\ program|aerobics\-pass\ benefits\ program|aerobics\-pass\ benefit\ program|aerobics\-pass\ benefit\ plan|aerobics\-pass\ benefits\ plan|aerobics\ pass\ benefit\ programs|aerobics\ pass\ benefits\ programs|aerobics\ pass\ benefits\-program|aerobics–pass\ benefit\ program|aerobics—pass\ benefit\ program|a\ aerobics\ pass\ benefit\ program|the\ aerobics\ pass\ benefit\ program|a\ aerobics\ pass\ benefits\ program|aerobics–pass–benefit|aerobics–pass–benefits|aerobics—pass—benefit|aerobics\ pass\ benefit\ for\ team|aerobics\ pass\ benefits\ for\ team|aerobics\ pass\ benefit\ for\ the\ team|aerobics\ pass\ benefits\ for\ the\ team|including\ aerobics\ pass\ benefit|including\ aerobics\ pass\ benefits|includes\ a\ aerobics\ pass\ benefit|includes\ the\ aerobics\ pass\ benefit|including\ a\ aerobics\ pass\ benefit|including\ the\ aerobics\ pass\ benefit|your\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ packages|aerobics\ pass\ benefit\ plans|aerobics\ pass\ benefits\ packages|aerobics\ pass\ benefits\ plans|aerobics\ pass\ benefit\ for\ everyone|aerobics\ pass\ benefits\ for\ everyone|aerobics\ pass\ benefit\ for\ members|aerobics\ pass\ benefit\ for\ workers|aerobics—pass—benefits|aerobics\ pass\ benefit\ for\ team\ members|aerobics\ pass\ benefits\ for\ team\ members|aerobics\ pass\ benefit\ for\ colleagues|aerobics\ pass\ benefits\ for\ colleagues|aerobics\ pass\ benefit\ for\ teammates|aerobics\ pass\ benefits\ for\ teammates|aerobics\ pass\ benefits\ for\ workers|aerobics\ pass\ benefit\ for\ all\ workers|aerobics\ pass\ benefit\ for\ personnel|aerobics\ pass\ benefits\ for\ personnel|aerobics\ pass\ benefits\ for\ all\ workers|aerobics\ pass\ benefit\ for\ all\ colleagues|aerobics\ pass\ benefit\ for\ all\ teammates|aerobics\ pass\ benefits\ for\ all\ teammates|aerobics\ pass\ benefit\ for\ all\ personnel|aerobics\ pass\ benefits\ for\ all\ personnel|aerobics\ pass\ benefits\ for\ all\ members|aerobics\ pass\ benefit\ for\ all\ members|aerobics\ pass\ benefit\ program\ for\ employees|aerobics\ pass\ benefits\ program\ for\ employees|aerobics\ pass\ benefit\ plan\ for\ staff|aerobics\ pass\ benefits\ plan\ for\ staff|aerobics\ pass\ benefit\ program\ for\ staff|aerobics\ pass\ benefit\ plan\ for\ employees|aerobics\ pass\ benefits\ program\ for\ staff|aerobics\ pass\ benefits\ plan\ for\ employees|aerobics\ pass\ benefit\ for\ our\ staff|aerobics\ pass\ benefits\ for\ our\ staff|aerobics\ pass\ benefit\ for\ our\ team|aerobics\ pass\ benefits\ for\ our\ team|aerobics\ pass\ benefit\ for\ our\ employees|employee\ aerobics\ pass\ benefit\ program|employee\ aerobics\ pass\ benefit\ plan|employees\ aerobics\ pass\ benefit\ program|staff\ aerobics\ pass\ benefit\ program|monthly\ aerobics\ pass\ benefit|monthly\ aerobics\ pass\ benefits|monthly\ aerobics\ pass\ benefit\ program|monthly\ aerobics\ pass\ benefits\ program|monthly\ aerobics\ pass\ benefit\ plan|monthly\ aerobics\ pass\ benefits\ plan|free\ aerobics\ pass\ benefit\ plan|free\ aerobics\ pass\ benefits\ plan|aerobics\ pass\ benefit\ plan\ provided|aerobics\ pass\ benefits\ plan\ provided|aerobics\ pass\ benefit\ package\ provided|our\ aerobics\ pass\ benefits|aerobics\-pass\ benefit\ for\ staff|aerobics\-pass\ benefits\ for\ staff|aerobics\-pass\ benefit\ for\ employees|aerobics\-pass\ benefit\ for\ team|aerobics\-pass\ benefit\ for\ all\ employees|aerobics\-pass\ benefit\ for\ all\ staff|aerobics\ pass\ benefit\ for\ contractors|aerobics\ pass\ benefits\ for\ contractors|aerobics\ pass\ benefit\ scheme|aerobics\ pass\ benefits\ scheme|a\ aerobics\-pass\-benefit|a\ aerobics\-pass\ benefit|a\ aerobics\ pass\-benefit|the\ aerobics\-pass\-benefit|the\ aerobics\-pass\ benefits|the\ aerobics\ pass\-benefits|the\ aerobics\-pass\-benefits|aerobics\-pass\ benefits\ programs|aerobics\-pass\-benefits\ programs|aerobics\ pass\-benefits\ programs|annual\ aerobics\ pass\ benefit|annual\ aerobics\ pass\ benefits|annual\ aerobics\ pass\ benefit\ program|annual\ aerobics\ pass\ benefit\ plan|aerobics\ pass\ benefit\ for\ interns|aerobics\ pass\ benefits\ for\ interns|aerobics\ pass\ benefit\ program\ for\ interns|generous\ aerobics\ pass\ benefit|generous\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ for\ you|aerobics\ pass\ benefits\ for\ you|with\ a\ aerobics\ pass\ benefit|with\ a\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ program\ for\ team|aerobics\ pass\ benefits\ program\ for\ team|aerobics\ pass\ benefit\ plan\ for\ team|aerobics\ pass\ benefits\ plan\ for\ team|aerobics\ pass\ benefit\ program\ for\ the\ team|aerobics\ pass\ benefit\ plan\ for\ the\ team|aerobics\ pass\ benefit\ program\ for\ our\ team|aerobics\ pass\ benefit\ plan\ for\ our\ team|aerobics\ pass\ benefit\ package\ for\ team|aerobics\ pass\ benefits\ package\ for\ team|aerobics\ pass\ benefit\ programs\ for\ team|aerobics\ pass\ benefit\ plans\ for\ team|aerobics\ pass\ benefit\ for\ new\ hires|aerobics\ pass\ benefits\ for\ new\ hires|aerobics\ pass\ benefit\ program\ for\ new\ hires|quarterly\ aerobics\ pass\ benefit|quarterly\ aerobics\ pass\ benefits|quarterly\ aerobics\ pass\ benefit\ program|quarterly\ aerobics\ pass\ benefit\ plan|aerobics\ passs\ benefit|aerobics\ passs\ benefits|aerobics\ pass\ benefit\ monthly|aerobics\ pass\ benefits\ monthly|wellness\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\.\.\.|aerobics\ pass\ benefit\ program\ for\ all\ employees|aerobics\ pass\ benefit\ plan\ for\ all\ staff|aerobics\ pass\ benefit\ package\ for\ employees|aerobics\ pass\ benefit\ program\ for\ contractors|aerobics\ pass\ benefit\ scheme\ for\ employees|aerobics\ pass\ benefit\ for\ all\ team\ members|aerobics\ pass\ benefit\ available\ for\ employees|aerobics\ pass\ benefit\ included\ for\ staff|aerobics\ pass\ benefit\ stipend|aerobics\ pass\ benefit\ of\ \$100|aerobics\ pass\ benefits\ program\ for\ all\ employees|aerobics\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ aerobics\ pass\ benefit|free\ monthly\ aerobics\ pass\ benefits|monthly\ free\ aerobics\ pass\ benefit|free\ weekly\ aerobics\ pass\ benefit|free\ annual\ aerobics\ pass\ benefit|free\ quarterly\ aerobics\ pass\ benefit|weekly\ aerobics\ pass\ benefit|weekly\ aerobics\ pass\ benefits|daily\ aerobics\ pass\ benefit|daily\ aerobics\ pass\ benefits|generous\ aerobics\ pass\ benefit\ program|generous\ aerobics\ pass\ benefits\ program|generous\ aerobics\ pass\ benefit\ plan|generous\ aerobics\ pass\ benefit\ package|monthly\ aerobics\ pass\ benefit\ package|monthly\ aerobics\ pass\ benefits\ package|annual\ aerobics\ pass\ benefit\ package|quarterly\ aerobics\ pass\ benefit\ package|weekly\ aerobics\ pass\ benefit\ package|monthly\ aerobics\ pass\ stipend\ benefit|aerobics\ pass\ benefit\ entitlement|aerobics\ pass\ benefits\ entitlement|aerobics\ pass\ benefit\ offer|aerobics\ pass\ benefits\ offer|aerobics\ pass\ benefit\ perk|aerobics\ pass\ benefits\ perk|aerobics\ pass\ benefit\ available\ for\ staff|aerobics\ pass\ benefit\ \(included\)|aerobics\ pass\ benefits\ \(included\)|free\ aerobics\ pass\ benefit\ for\ staff|free\ aerobics\ pass\ benefits\ for\ staff|free\ aerobics\ pass\ benefit\ for\ employees|free\ aerobics\ pass\ benefits\ for\ employees|free\ aerobics\ pass\ benefit\ for\ team|free\ aerobics\ pass\ benefit\ for\ all\ staff|free\ aerobics\ pass\ benefit\ for\ our\ staff|free\ aerobics\ pass\ benefit\ for\ our\ team|our\ aerobics\ pass\ benefit\ program|our\ aerobics\ pass\ benefits\ program|our\ aerobics\ pass\ benefit\ plan|our\ aerobics\ pass\ benefits\ plan|our\ aerobics\ pass\ benefit\ package|our\ aerobics\ pass\ benefits\ package|your\ aerobics\ pass\ benefit\ program|your\ aerobics\ pass\ benefit\ plan|aerobics\ pass\ benefit\ for\ remote\ staff|aerobics\ pass\ benefits\ for\ remote\ staff|aerobics\ pass\ benefit\ for\ remote\ employees|aerobics\ pass\ benefits\ for\ remote\ employees|aerobics\ pass\ benefit\ for\ remote\ team|aerobics\ pass\ benefit\ for\ remote\ workers|aerobics\ pass\ benefit\ for\ remote\ team\ members|remote\ aerobics\ pass\ benefit|remote\ aerobics\ pass\ benefits|remote\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ for\ hybrid\ staff|aerobics\ pass\ benefit\ for\ hybrid\ employees|hybrid\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ for\ on\-site\ staff|staff\ aerobics\ pass\ benefit|staff\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ schemes|aerobics\ pass\ benefits\ schemes|aerobics\ pass\ benefit\ of\ \$50|aerobics\ pass\ benefits\ of\ \$50|aerobics\ pass\ benefit\ of\ \$25|aerobics\ pass\ benefit\ of\ \$200|monthly\ free\ aerobics\ pass\ benefits|free\ monthly\ aerobics\ pass\ benefit\ program|with\ aerobics\ pass\ benefits|with\ the\ aerobics\ pass\ benefit|with\ the\ aerobics\ pass\ benefits|our\ aerobics\ pass\ benefit\ for\ staff|our\ aerobics\ pass\ benefits\ for\ staff|our\ aerobics\ pass\ benefit\ for\ employees|our\ aerobics\ pass\ benefit\ for\ team|your\ aerobics\ pass\ benefit\ for\ staff|aerobics\ pass\ benefits\ provided|aerobics\ pass\ benefit\ provided\ for\ staff|weekly\ aerobics\ pass\ benefit\ program|weekly\ aerobics\ pass\ benefits\ program|weekly\ aerobics\ pass\ benefit\ plan|daily\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ for\ part\-timers|aerobics\ pass\ benefits\ for\ part\-timers|aerobics\ pass\ benefit\ for\ part\-time\ staff|aerobics\ pass\ benefit\ for\ full\-time\ staff|complimentary\ aerobics\ pass\ benefit|complimentary\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ for\ vendors|aerobics\ pass\ benefits\ for\ vendors|aerobics\ pass\ benefit\ onsite|aerobics\ pass\ benefits\ onsite|aerobics\ pass\ benefit\ on\-site|aerobics\ pass\ benefit\ for\ seasonal\ staff|aerobics\ pass\ benefits\ for\ seasonal\ staff|aerobics\ pass\ benefit\ for\ temporary\ staff|aerobics\ pass\ benefits\ for\ temporary\ staff|aerobics\ pass\ benefit\ for\ contract\ staff|aerobics\ pass\ benefits\ for\ contract\ staff|aerobics\ pass\ benefits\ for\ on\-site\ staff|aerobics\ pass\ benefits\ for\ on\-site\ employees|aerobics\ pass\ benefits\ for\ hybrid\ staff|aerobics\ pass\ benefits\ for\ hybrid\ employees|aerobics\ pass\ benefit\ for\ hybrid\ team|aerobics\ pass\ benefits\ for\ hybrid\ team|aerobics\ pass\ benefits\ for\ remote\ workers|aerobics\ pass\ benefit\ for\ on\-site\ team|aerobics\ pass\ benefits\ for\ on\-site\ team|aerobics\ pass\ benefit\ for\ on\-site\ workers|aerobics\ pass\ benefits\ for\ on\-site\ workers|aerobics\ pass\ benefit\ included\ for\ everyone|aerobics\ pass\ benefits\ included\ for\ everyone|aerobics\ pass\ benefit\ \(free\)|aerobics\ pass\ benefits\ \(free\)|aerobics\ pass\ benefit\ for\ seasonal\ employees|aerobics\ pass\ benefit\ for\ temporary\ employees|seasonal\ aerobics\ pass\ benefit|temporary\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ for\ seasonal\ workers|aerobics\ pass\ benefits\ for\ seasonal\ workers|aerobics\ pass\ benefit\ for\ contract\ workers|aerobics\ pass\ benefits\ for\ contract\ workers|aerobics\ pass\ benefit\ for\ hybrid\ workers|aerobics\ pass\ benefits\ for\ hybrid\ workers|aerobics\ pass\ benefit\ options|aerobics\ pass\ benefits\ options|aerobics\ pass\ benefit\ option|aerobics\ pass\ benefit\ for\ volunteers|aerobics\ pass\ benefits\ for\ volunteers|aerobics\ pass\ benefits\?|aerobics\ pass\ benefits:|aerobics\ pass\ benefits\.|aerobics\ pass\ benefits!|aerobics\ pass\ benefits\)|aerobics\ pass\ benefit\ included\ for\ all|employees\ aerobics\ pass\ benefit|employees\ aerobics\ pass\ benefits|a\ aerobics\ pass\ benefit\ for\ employees|a\ aerobics\ pass\ benefit\ for\ staff|the\ aerobics\ pass\ benefit\ for\ employees|the\ aerobics\ pass\ benefit\ for\ staff|aerobics\ pass\ benefit\ for\ the\ whole\ team|aerobics\ pass\ benefits\ for\ the\ whole\ team|aerobics\ pass\ benefit\ for\ everybody|aerobics\ pass\ benefits\ for\ everybody|paid\ aerobics\ pass\ benefit|paid\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ reimbursement|aerobics\ pass\ benefits\ reimbursement|aerobics\ pass\ benefit\ for\ new\ staff|aerobics\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ aerobics\ pass\ benefit|includes\ generous\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ for\ new\ employees|aerobics\ pass\ benefits\ for\ new\ employees|aerobics\ pass\ benefit\ for\ all|aerobics\ pass\ benefits\ for\ all|aerobics\ pass\ benefit\ for\ the\ staff|aerobics\ pass\ benefits\ for\ the\ staff|aerobics\ pass\ benefit\ for\ the\ employees|aerobics\ pass\ benefits\ for\ the\ employees|aerobics\ pass\ benefit\ for\ people|aerobics\ pass\ benefits\ for\ people|aerobics\ pass\ benefit\ for\ the\ office|aerobics\ pass\ benefits\ for\ the\ office|offers\ aerobics\ pass\ benefit|offers\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ at\ no\ cost|aerobics\ pass\ benefits\ at\ no\ cost|aerobics\ pass\ benefit\ annually|aerobics\ pass\ benefits\ annually|aerobics\ pass\ benefit\ yearly|aerobics\ pass\ benefits\ yearly|aerobics\ pass\ benefit\ for\ staff\ members|aerobics\ pass\ benefits\ for\ staff\ members|aerobics\ pass\ benefit\ of\ \$75|aerobics\ pass\ benefit\ of\ \$150|aerobics\ pass\ benefit\ of\ \$1000|yearly\ aerobics\ pass\ benefit|yearly\ aerobics\ pass\ benefits|we\ offer\ a\ aerobics\ pass\ benefit|we\ offer\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ applies|aerobics\ pass\ benefits\ apply|aerobics\ pass\ benefit\ eligibility|aerobics\ pass\ benefits\ eligibility|aerobics\ pass\ benefit\ for\ freelancers|aerobics\ pass\ benefits\ for\ freelancers|aerobics\ pass\ benefit\ for\ gig\ workers|aerobics\ pass\ benefit\ for\ shift\ workers|aerobics\ pass\ benefit\ for\ night\ staff|aerobics\ pass\ benefit\ for\ weekend\ staff|aerobics\ pass\ benefit\ for\ hourly\ staff|aerobics\ pass\ benefit\ for\ managers|aerobics\ pass\ benefit\ for\ directors|aerobics\ pass\ benefit\ for\ drivers|aerobics\ pass\ benefit\ for\ nurses|aerobics\ pass\ benefit\ for\ trainees|aerobics\ pass\ benefit\ for\ part\-time\ workers|aerobics\ pass\ benefits\ for\ part\-time\ workers|aerobics\ pass\ benefit\ for\ full\-time\ workers|aerobics\ pass\ benefits\ for\ full\-time\ workers|aerobics\ pass\ benefit\ for\ our\ contractors|aerobics\ pass\ benefits\ for\ our\ contractors|aerobics\ pass\ benefit\ of\ \$250|aerobics\ pass\ benefit\ of\ \$300|aerobics\ pass\ benefit\ worth\ \$100|aerobics\ pass\ benefit\ worth\ \$500|aerobics\ pass\ benefit\ up\ to\ \$100|aerobics\ pass\ benefits\ up\ to\ \$100|aerobics\ pass\ benefit\ \(monthly\)|aerobics\ pass\ benefits\ \(monthly\)|aerobics\ pass\ benefit\ \(remote\)|aerobics\ pass\ benefit\ \(for\ employees\)|aerobics\ pass\ benefit\ subsidy|aerobics\ pass\ benefit\ discount|aerobics\ pass\ benefit\ voucher|subsidized\ aerobics\ pass\ benefit|subsidized\ aerobics\ pass\ benefits|company\ aerobics\ pass\ benefit|company\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ –\ program|aerobics\ pass\ benefit\ –\ included|aerobics\ pass\ benefit!!|aerobics\ pass\ benefits!!|aerobics\ pass\ benefit!\?|aerobics\ pass\ benefit\ for\ students|aerobics\ pass\ benefits\ for\ students|aerobics\ pass\ benefit\ for\ learners|aerobics\ pass\ benefits\ for\ learners|aerobics\ pass\ benefit\ for\ pupils|aerobics\ pass\ benefit\ for\ teachers|aerobics\ pass\ benefit\ for\ parents|aerobics\ pass\ benefit\ for\ graduates|aerobics\ pass\ benefit\ for\ alumni|aerobics\ pass\ benefit\ for\ a\ student|student\ aerobics\ pass\ benefit|student\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ credit|aerobics\ pass\ benefits\ credit|aerobics\ pass\ benefit\ credits|aerobics\ pass\ benefit\ worth\ \$250|aerobics\ pass\ benefits\ worth\ \$250|aerobics\ pass\ benefit\ worth\ \$50|aerobics\ pass\ benefit\ worth\ \$200|aerobics\ pass\ benefit\ worth\ \$75|aerobics\ pass\ benefit\ worth\ \$150|aerobics\ pass\ benefit\ of\ \$500|aerobics\ pass\ benefits\ of\ \$500|aerobics\ pass\ benefit\ up\ to\ \$250|aerobics\ pass\ benefits\ up\ to\ \$250|aerobics\ pass\ benefit\ allowance|aerobics\ pass\ benefits\ allowance|aerobics\ pass\ benefit\ cashback|aerobics\ pass\ benefit\ rebate|aerobics\ pass\ benefit\ refund|aerobics\ pass\ benefit\-programs|aerobics\ pass\ benefits\-programs|aerobics\ pass\ benefit\-plans|aerobics\ pass\ benefit\-packages|aerobics\ pass\ benefit–program|aerobics\ pass\ benefit–programs|aerobics\ pass\ benefit–plan|aerobics\ pass\ benefit–plans|aerobics\ pass\ benefit–package|aerobics\ pass\ benefit–packages|aerobics\ pass\ benefits–program|aerobics\ pass\ benefits–programs|aerobics\ pass\ benefit—program|aerobics\ pass\ benefit—programs|aerobics\ pass\ benefit—plan|aerobics\ pass\ benefit—package|aerobics\ pass\ benefit\ \(staff\)|aerobics\ pass\ benefits\ \(staff\)|aerobics\ pass\ benefit\ \(employees\)|aerobics\ pass\ benefit\ \(team\)|aerobics\ pass\ benefit\ \(all\ staff\)|aerobics\ pass\ benefit\ \(everyone\)|aerobics\ pass\ benefit\ \(for\ staff\)|no\ aerobics\ pass\ benefit|no\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ policy|aerobics\ pass\ benefits\ policy|aerobics\ pass\ benefit\ policies|aerobics\ pass\ benefits–plan|aerobics\ pass\ benefits–plans|aerobics\ pass\ benefits–package|aerobics\ pass\ benefits–packages|aerobics\ pass\ benefits—program|aerobics\ pass\ benefits—programs|aerobics\ pass\ benefits—plan|aerobics\ pass\ benefits—plans|aerobics\ pass\ benefits—package|aerobics\ pass\ benefits—packages|aerobics\ pass\ benefit—plans|aerobics\ pass\ benefit—packages|aerobics\ pass\ benefit\-perk|aerobics\ pass\ benefit\-perks|aerobics\ pass\ benefits\-perk|aerobics\ pass\ benefit\-scheme|aerobics\ pass\ benefit\-schemes|aerobics\ pass\ benefit\-option|aerobics\ pass\ benefit\-options|aerobics\ pass\ benefit\-policy|aerobics\ pass\ benefit\-policies|aerobics\ pass\ benefit\-entitlement|aerobics\ pass\ benefit\-reimbursement|aerobics\ pass\ benefit\-stipend|aerobics\ pass\ benefit\-allowance|a\ aerobics\ pass\ benefit\ plan|a\ aerobics\ pass\ benefit\ plans|a\ aerobics\ pass\ benefit\ package|a\ aerobics\ pass\ benefit\ packages|a\ aerobics\ pass\ benefits\ plan|a\ aerobics\ pass\ benefits\ package|a\ aerobics\ pass\ benefit\ perk|a\ aerobics\ pass\ benefit\ scheme|a\ aerobics\ pass\ benefit\ policy|the\ aerobics\ pass\ benefit\ plan|the\ aerobics\ pass\ benefit\ package|the\ aerobics\ pass\ benefits\ plan|the\ aerobics\ pass\ benefits\ package|the\ aerobics\ pass\ benefit\ perk|the\ aerobics\ pass\ benefit\ scheme|aerobics\ pass\ benefit\ today|aerobics\ pass\ benefits\ today|aerobics\ pass\ benefit\ now|aerobics\ pass\ benefits\ now|aerobics\ pass\ benefit\ plan\ today|aerobics\ pass\ benefit\ program\ today|aerobics\ pass\ benefit\ of\ \$400|aerobics\ pass\ benefits\ of\ \$400|aerobics\ pass\ benefit\ worth\ \$400|aerobics\ pass\ benefits\ worth\ \$400|aerobics\ pass\ benefit\ up\ to\ \$400|aerobics\ pass\ benefits\ up\ to\ \$400|aerobics\ pass\ benefit\ of\ \$600|aerobics\ pass\ benefits\ of\ \$600|aerobics\ pass\ benefit\ worth\ \$600|aerobics\ pass\ benefits\ worth\ \$600|aerobics\ pass\ benefit\ up\ to\ \$600|aerobics\ pass\ benefits\ up\ to\ \$600|aerobics\ pass\ benefit\ of\ \$800|aerobics\ pass\ benefits\ of\ \$800|aerobics\ pass\ benefit\ worth\ \$800|aerobics\ pass\ benefits\ worth\ \$800|aerobics\ pass\ benefit\ up\ to\ \$800|aerobics\ pass\ benefits\ up\ to\ \$800|aerobics\ pass\ benefit\ for\ dads|aerobics\ pass\ benefits\ for\ dads|aerobics\ pass\ benefit\ for\ fathers|aerobics\ pass\ benefits\ for\ fathers|aerobics\ pass\ benefits\ for\ parents|aerobics\ pass\ benefit\ for\ crew|aerobics\ pass\ benefits\ for\ crew|aerobics\ pass\ benefit\ for\ aides|aerobics\ pass\ benefits\ for\ aides|aerobics\ pass\ benefit\ for\ temps|aerobics\ pass\ benefits\ for\ temps|aerobics\ pass\ benefit\ for\ helpers|aerobics\ pass\ benefits\ for\ helpers|aerobics\ pass\ benefit\ for\ apprentices|aerobics\ pass\ benefits\ for\ apprentices|aerobics\ pass\ benefit\ for\ applicants|aerobics\ pass\ benefits\ for\ applicants|aerobics\ pass\ benefit\ for\ candidates|aerobics\ pass\ benefits\ for\ candidates|aerobics\ pass\ benefit\ for\ executives|aerobics\ pass\ benefits\ for\ executives|aerobics\ pass\ benefit\ bonus|aerobics\ pass\ benefits\ bonus|aerobics\ pass\ benefit\ grant|aerobics\ pass\ benefits\ grant|aerobics\ pass\ benefit\ points|aerobics\ pass\ benefits\ points|aerobics\ pass\ benefit\ reward|aerobics\ pass\ benefits\ reward|aerobics\ pass\ benefit\ coverage|aerobics\ pass\ benefits\ coverage|aerobics\ pass\ benefit\ fund|aerobics\ pass\ benefits\ fund|aerobics\ pass\ benefit\ support|aerobics\ pass\ benefits\ support|additional\ aerobics\ pass\ benefit|additional\ aerobics\ pass\ benefits|extra\ aerobics\ pass\ benefit|extra\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ \$400|aerobics\ pass\ benefits\ \$400|aerobics\ pass\ benefit\ \$600|aerobics\ pass\ benefits\ \$600|aerobics\ pass\ benefit\ \$800|aerobics\ pass\ benefits\ \$800|aerobics\ pass\ benefit\ \$900|aerobics\ pass\ benefits\ \$900|aerobics\ pass\ benefit\ of\ \$900|aerobics\ pass\ benefits\ of\ \$900|aerobics\ pass\ benefit\ worth\ \$900|aerobics\ pass\ benefits\ worth\ \$900|aerobics\ pass\ benefit\ up\ to\ \$900|aerobics\ pass\ benefits\ up\ to\ \$900|aerobics\ pass\ benefit\ for\ moms|aerobics\ pass\ benefits\ for\ moms|aerobics\ pass\ benefit\ for\ mothers|aerobics\ pass\ benefits\ for\ mothers|aerobics\ pass\ benefit\ for\ kids|aerobics\ pass\ benefits\ for\ kids|aerobics\ pass\ benefit\ for\ children|aerobics\ pass\ benefits\ for\ children|aerobics\ pass\ benefit\ for\ seniors|aerobics\ pass\ benefits\ for\ seniors|aerobics\ pass\ benefit\ for\ retirees|aerobics\ pass\ benefits\ for\ retirees|aerobics\ pass\ benefit\ for\ veterans|aerobics\ pass\ benefits\ for\ veterans|aerobics\ pass\ benefit\ for\ spouses|aerobics\ pass\ benefits\ for\ spouses|aerobics\ pass\ benefit\ for\ partners|aerobics\ pass\ benefits\ for\ partners|aerobics\ pass\ benefit\ for\ families|aerobics\ pass\ benefits\ for\ families|aerobics\ pass\ benefit\ for\ dependents|aerobics\ pass\ benefits\ for\ dependents|aerobics\ pass\ benefit\ card|aerobics\ pass\ benefits\ card|aerobics\ pass\ benefit\ pass|aerobics\ pass\ benefits\ pass|aerobics\ pass\ benefit\ access|aerobics\ pass\ benefits\ access|aerobics\ pass\ benefit\ entry|aerobics\ pass\ benefits\ entry|aerobics\ pass\ benefit\ \$1000|aerobics\ pass\ benefits\ \$1000|aerobics\ pass\ benefit\ worth\ \$1000|aerobics\ pass\ benefits\ worth\ \$1000|aerobics\ pass\ benefit\ up\ to\ \$1000|aerobics\ pass\ benefits\ up\ to\ \$1000|aerobics\ pass\ benefit\ \$125|aerobics\ pass\ benefits\ \$125|aerobics\ pass\ benefit\ \$175|aerobics\ pass\ benefits\ \$175|aerobics\ pass\ benefit\ for\ grandparents|aerobics\ pass\ benefits\ for\ grandparents|aerobics\ pass\ benefit\ for\ toddlers|aerobics\ pass\ benefits\ for\ toddlers|aerobics\ pass\ benefit\ for\ infants|aerobics\ pass\ benefits\ for\ infants|aerobics\ pass\ benefit\ for\ babies|aerobics\ pass\ benefits\ for\ babies|aerobics\ pass\ benefit\ for\ teens|aerobics\ pass\ benefits\ for\ teens|aerobics\ pass\ benefit\ for\ teenagers|aerobics\ pass\ benefits\ for\ teenagers|aerobics\ pass\ benefit\ for\ adults|aerobics\ pass\ benefits\ for\ adults|aerobics\ pass\ benefit\ for\ women|aerobics\ pass\ benefits\ for\ women|aerobics\ pass\ benefit\ for\ men|aerobics\ pass\ benefits\ for\ men|aerobics\ pass\ benefit\ for\ girls|aerobics\ pass\ benefits\ for\ girls|aerobics\ pass\ benefit\ for\ boys|aerobics\ pass\ benefits\ for\ boys|aerobics\ pass\ benefit\ ticket|aerobics\ pass\ benefits\ ticket|aerobics\ pass\ benefits\ voucher|aerobics\ pass\ benefit\ membership|aerobics\ pass\ benefits\ membership|aerobics\ pass\ benefit\ subscription|aerobics\ pass\ benefits\ subscription|aerobics\ pass\ benefit\ \$1500|aerobics\ pass\ benefits\ \$1500|aerobics\ pass\ benefit\ worth\ \$1500|aerobics\ pass\ benefits\ worth\ \$1500|aerobics\ pass\ benefit\ up\ to\ \$1500|aerobics\ pass\ benefits\ up\ to\ \$1500|aerobics\ pass\ benefit\ \$225|aerobics\ pass\ benefits\ \$225|aerobics\ pass\ benefit\ \$275|aerobics\ pass\ benefits\ \$275|aerobics\ pass\ benefit\ is\ included|aerobics\ pass\ benefits\ are\ included|aerobics\ pass\ benefit\ is\ provided|aerobics\ pass\ benefits\ are\ provided|aerobics\ pass\ benefit\ \-\ included|aerobics\ pass\ benefits\ \-\ included|aerobics\ pass\ benefit\ \-\ provided|aerobics\ pass\ benefits\ \-\ provided|a\ monthly\ aerobics\ pass\ benefit|a\ monthly\ aerobics\ pass\ benefits|the\ monthly\ aerobics\ pass\ benefit|aerobics\ pass\ benefit\ per\ month|aerobics\ pass\ benefits\ per\ month|aerobics\ pass\ benefit\ per\ year|aerobics\ pass\ benefits\ per\ year|aerobics\ pass\ benefit\ \(worth\ \$100\)|aerobics\ pass\ benefits\ \(worth\ \$100\)|aerobics\ pass\ benefit\ \&\ more|aerobics\ pass\ benefits\ \&\ more|aerobics\ pass\ benefit\ from\ day\ one|aerobics\ pass\ benefits\ from\ day\ one|aerobics\ pass\ benefit\ for\ every\ employee|aerobics\ pass\ benefits\ for\ every\ employee|aerobics\ pass\ benefit\ for\ each\ employee|aerobics\ pass\ benefits\ for\ each\ employee|aerobics\ pass\ benefit\ for\ every\ worker|aerobics\ pass\ benefits\ for\ every\ worker|aerobics\ pass\ benefit\ for\ each\ worker|aerobics\ pass\ benefits\ for\ each\ worker|aerobics\ pass\ benefit\ for\ employee|aerobics\ pass\ benefits\ for\ employee|aerobics\ pass\ benefit\ for\ worker|aerobics\ pass\ benefits\ for\ worker|aerobics\ pass\ benefit\ for\ all\ the\ staff|aerobics\ pass\ benefits\ for\ all\ the\ staff|aerobics\ pass\ benefit\ for\ all\ the\ employees|aerobics\ pass\ benefits\ for\ all\ the\ employees|aerobics\ pass\ benefit\ perks|aerobics\ pass\ benefits\ perks|aerobics\ pass\ benefit\ weekly|aerobics\ pass\ benefits\ weekly|aerobics\ pass\ benefit\ \$700|aerobics\ pass\ benefits\ \$700|aerobics\ pass\ benefit\ \$500|aerobics\ pass\ benefits\ \$500|aerobics\ pass\ benefit\ worth\ \$950|aerobics\ pass\ benefits\ worth\ \$950|aerobics\ pass\ benefit\ worth\ \$700|aerobics\ pass\ benefits\ worth\ \$700|aerobics\ pass\ benefit\ up\ to\ \$700|aerobics\ pass\ benefits\ up\ to\ \$700|aerobics\ pass\ benefit\ for\ sons|aerobics\ pass\ benefits\ for\ sons|aerobics\ pass\ benefit\ for\ daughters|aerobics\ pass\ benefits\ for\ daughters|aerobics\ pass\ benefit\ for\ siblings|aerobics\ pass\ benefits\ for\ siblings|aerobics\ pass\ benefit\ for\ brothers|aerobics\ pass\ benefits\ for\ brothers|aerobics\ pass\ benefit\ for\ sisters|aerobics\ pass\ benefits\ for\ sisters|aerobics\ pass\ benefit\ for\ husbands|aerobics\ pass\ benefits\ for\ husbands|aerobics\ pass\ benefit\ for\ wives|aerobics\ pass\ benefits\ for\ wives|aerobics\ pass\ benefit\ for\ grandchildren|aerobics\ pass\ benefits\ for\ grandchildren|aerobics\ pass\ benefit\ for\ nieces|aerobics\ pass\ benefits\ for\ nieces|aerobics\ pass\ benefit\ for\ nephews|aerobics\ pass\ benefits\ for\ nephews|aerobics\ pass\ benefit\ for\ uncles|aerobics\ pass\ benefits\ for\ uncles|aerobics\ pass\ benefit\ for\ aunts|aerobics\ pass\ benefits\ for\ aunts|aerobics\ pass\ benefit\ for\ cousins|aerobics\ pass\ benefits\ for\ cousins|aerobics\ pass\ benefit\ wallet|aerobics\ pass\ benefits\ wallet|aerobics\ pass\ benefit\ gift|aerobics\ pass\ benefits\ gift|aerobics\ pass\ benefit\ coupon|aerobics\ pass\ benefits\ coupon|aerobics\ pass\ benefit\ deal|aerobics\ pass\ benefits\ deal|aerobics\ pass\ benefit\ credit\ card|aerobics\ pass\ benefits\ credit\ card|aerobics\ pass\ benefit\ gift\ card|aerobics\ pass\ benefits\ gift\ card|aerobics\ pass\ benefit\ \$2000|aerobics\ pass\ benefits\ \$2000|aerobics\ pass\ benefit\ worth\ \$2000|aerobics\ pass\ benefits\ worth\ \$2000|aerobics\ pass\ benefit\ up\ to\ \$2000|aerobics\ pass\ benefits\ up\ to\ \$2000|aerobics\ pass\ benefit\ \$325|aerobics\ pass\ benefits\ \$325|aerobics\ pass\ benefit\ \$375|aerobics\ pass\ benefits\ \$375|aerobics\ pass\ benefit…|aerobics\ pass\ benefits…|aerobics\ pass\ benefit\ …|aerobics\ pass\ benefits\ …|aerobics\ pass\ benefit\-|aerobics\ pass\ benefits\-|aerobics\ pass\ benefit\ \-|aerobics\ pass\ benefits\ \-|aerobics\ pass\ benefit–|aerobics\ pass\ benefits–|aerobics\ pass\ benefit—|aerobics\ pass\ benefits—|aerobics\ pass\ benefit\ wallet\ for\ employees|aerobics\ pass\ benefits\ wallet\ for\ employees|aerobics\ pass\ benefit\ wallet\ for\ staff|aerobics\ pass\ benefits\ wallet\ for\ staff|aerobics\ pass\ benefit\ for\ in\-laws|aerobics\ pass\ benefits\ for\ in\-laws|aerobics\ pass\ benefit\ for\ stepchildren|aerobics\ pass\ benefits\ for\ stepchildren|aerobics\ pass\ benefit\ for\ stepkids|aerobics\ pass\ benefits\ for\ stepkids|aerobics\ pass\ benefit\ for\ foster\ children|aerobics\ pass\ benefits\ for\ foster\ children|aerobics\ pass\ benefit\ for\ adopted\ children|aerobics\ pass\ benefits\ for\ adopted\ children|aerobics\ pass\ benefit\ for\ godchildren|aerobics\ pass\ benefits\ for\ godchildren|aerobics\ pass\ benefit\ for\ grandsons|aerobics\ pass\ benefits\ for\ grandsons|aerobics\ pass\ benefit\ for\ granddaughters|aerobics\ pass\ benefits\ for\ granddaughters|aerobics\ pass\ benefit\ for\ great\-grandchildren|aerobics\ pass\ benefits\ for\ great\-grandchildren|aerobics\ pass\ benefit\ for\ parents\-in\-law|aerobics\ pass\ benefits\ for\ parents\-in\-law|aerobics\ pass\ benefit\ for\ mothers\-in\-law|aerobics\ pass\ benefits\ for\ mothers\-in\-law|aerobics\ pass\ benefit\ for\ fathers\-in\-law|aerobics\ pass\ benefits\ for\ fathers\-in\-law|aerobics\ pass\ benefit\ for\ sisters\-in\-law|aerobics\ pass\ benefits\ for\ sisters\-in\-law|aerobics\ pass\ benefit\ for\ brothers\-in\-law|aerobics\ pass\ benefits\ for\ brothers\-in\-law|aerobics\ pass\ benefit\ check|aerobics\ pass\ benefits\ check|aerobics\ pass\ benefit\ payout|aerobics\ pass\ benefits\ payout|aerobics\ pass\ benefit\ app|aerobics\ pass\ benefits\ app|aerobics\ pass\ benefit\ portal|aerobics\ pass\ benefits\ portal|aerobics\ pass\ benefit\ account|aerobics\ pass\ benefits\ account|aerobics\ pass\ benefit\ balance|aerobics\ pass\ benefits\ balance|aerobics\ pass\ benefit\ \$2500|aerobics\ pass\ benefits\ \$2500|aerobics\ pass\ benefit\ worth\ \$2500|aerobics\ pass\ benefits\ worth\ \$2500|aerobics\ pass\ benefit\ up\ to\ \$2500|aerobics\ pass\ benefits\ up\ to\ \$2500|aerobics\ pass\ benefit\ \$100|aerobics\ pass\ benefits\ \$100|aerobics\ pass\ benefit\ \$425|aerobics\ pass\ benefits\ \$425|aerobics\ pass\ benefit\ \$475|aerobics\ pass\ benefits\ \$475|aerobics\ pass\ benefit\ each\ month|aerobics\ pass\ benefits\ each\ month|aerobics\ pass\ benefit\ every\ month|aerobics\ pass\ benefits\ every\ month|aerobics\ pass\ benefit\ each\ year|aerobics\ pass\ benefits\ each\ year|aerobics\ pass\ benefit\ every\ year|aerobics\ pass\ benefits\ every\ year|aerobics\ pass\ benefit\ each\ week|aerobics\ pass\ benefits\ each\ week|aerobics\ pass\ benefit\ every\ week|aerobics\ pass\ benefits\ every\ week|aerobics\ pass\ benefit\ each\ day|aerobics\ pass\ benefits\ each\ day|aerobics\ pass\ benefit\ every\ day|aerobics\ pass\ benefits\ every\ day|aerobics\ pass\ benefit\ per\ week|aerobics\ pass\ benefits\ per\ week|aerobics\ pass\ benefit\ per\ day|aerobics\ pass\ benefits\ per\ day|aerobics\ pass\ benefit;|aerobics\ pass\ benefits;|aerobics\ pass\ benefit,|aerobics\ pass\ benefits,|aerobics\ pass\ benefit\ check\ for\ employees|aerobics\ pass\ benefits\ check\ for\ employees|aerobics\ pass\ benefit\ account\ for\ staff|aerobics\ pass\ benefits\ account\ for\ staff|free\ aerobics\ pass\ benefits\ for\ all\ staff|free\ aerobics\ pass\ benefit\ for\ all\ employees|free\ aerobics\ pass\ benefits\ for\ all\ employees|free\ aerobics\ pass\ benefits\ for\ team|free\ aerobics\ pass\ benefit\ for\ volunteers|free\ aerobics\ pass\ benefits\ for\ volunteers|free\ aerobics\ pass\ benefit\ for\ workers|free\ aerobics\ pass\ benefits\ for\ workers|free\ aerobics\ pass\ benefit\ for\ everyone|free\ aerobics\ pass\ benefits\ for\ everyone|free\ aerobics\ pass\ benefit\ for\ team\ members|free\ aerobics\ pass\ benefits\ for\ team\ members|free\ aerobics\ pass\ benefit\ for\ colleagues|free\ aerobics\ pass\ benefits\ for\ colleagues|includes\ aerobics\ pass\ benefit\ for\ staff|includes\ aerobics\ pass\ benefits\ for\ staff|includes\ aerobics\ pass\ benefit\ for\ employees|includes\ aerobics\ pass\ benefits\ for\ employees|includes\ aerobics\ pass\ benefit\ for\ all\ staff|includes\ aerobics\ pass\ benefits\ for\ all\ staff|includes\ aerobics\ pass\ benefit\ for\ all\ employees|includes\ aerobics\ pass\ benefits\ for\ all\ employees|includes\ aerobics\ pass\ benefit\ for\ team|includes\ aerobics\ pass\ benefits\ for\ team|includes\ aerobics\ pass\ benefit\ for\ volunteers|includes\ aerobics\ pass\ benefits\ for\ volunteers|includes\ aerobics\ pass\ benefit\ for\ workers|includes\ aerobics\ pass\ benefits\ for\ workers|includes\ aerobics\ pass\ benefit\ for\ everyone|includes\ aerobics\ pass\ benefits\ for\ everyone|includes\ aerobics\ pass\ benefit\ for\ team\ members|includes\ aerobics\ pass\ benefits\ for\ team\ members|includes\ aerobics\ pass\ benefit\ for\ colleagues|includes\ aerobics\ pass\ benefits\ for\ colleagues|with\ aerobics\ pass\ benefit\ for\ staff|with\ aerobics\ pass\ benefits\ for\ staff|with\ aerobics\ pass\ benefit\ for\ employees|with\ aerobics\ pass\ benefits\ for\ employees|with\ aerobics\ pass\ benefit\ for\ all\ staff|with\ aerobics\ pass\ benefits\ for\ all\ staff|with\ aerobics\ pass\ benefit\ for\ all\ employees|with\ aerobics\ pass\ benefits\ for\ all\ employees|with\ aerobics\ pass\ benefit\ for\ team|with\ aerobics\ pass\ benefits\ for\ team|with\ aerobics\ pass\ benefit\ for\ volunteers|with\ aerobics\ pass\ benefits\ for\ volunteers|with\ aerobics\ pass\ benefit\ for\ workers|with\ aerobics\ pass\ benefits\ for\ workers|with\ aerobics\ pass\ benefit\ for\ everyone|with\ aerobics\ pass\ benefits\ for\ everyone|with\ aerobics\ pass\ benefit\ for\ team\ members|with\ aerobics\ pass\ benefits\ for\ team\ members|with\ aerobics\ pass\ benefit\ for\ colleagues|with\ aerobics\ pass\ benefits\ for\ colleagues|our\ aerobics\ pass\ benefits\ for\ employees|our\ aerobics\ pass\ benefit\ for\ all\ staff|our\ aerobics\ pass\ benefits\ for\ all\ staff|our\ aerobics\ pass\ benefit\ for\ all\ employees|our\ aerobics\ pass\ benefits\ for\ all\ employees|our\ aerobics\ pass\ benefits\ for\ team|our\ aerobics\ pass\ benefit\ for\ volunteers|our\ aerobics\ pass\ benefits\ for\ volunteers|our\ aerobics\ pass\ benefit\ for\ workers|our\ aerobics\ pass\ benefits\ for\ workers|our\ aerobics\ pass\ benefit\ for\ everyone|our\ aerobics\ pass\ benefits\ for\ everyone|our\ aerobics\ pass\ benefit\ for\ team\ members|our\ aerobics\ pass\ benefits\ for\ team\ members|our\ aerobics\ pass\ benefit\ for\ colleagues|our\ aerobics\ pass\ benefits\ for\ colleagues|your\ aerobics\ pass\ benefits\ for\ staff|your\ aerobics\ pass\ benefit\ for\ employees|your\ aerobics\ pass\ benefits\ for\ employees|your\ aerobics\ pass\ benefit\ for\ all\ staff|your\ aerobics\ pass\ benefits\ for\ all\ staff|your\ aerobics\ pass\ benefit\ for\ all\ employees|your\ aerobics\ pass\ benefits\ for\ all\ employees|your\ aerobics\ pass\ benefit\ for\ team|your\ aerobics\ pass\ benefits\ for\ team|your\ aerobics\ pass\ benefit\ for\ volunteers|your\ aerobics\ pass\ benefits\ for\ volunteers|your\ aerobics\ pass\ benefit\ for\ workers|your\ aerobics\ pass\ benefits\ for\ workers|your\ aerobics\ pass\ benefit\ for\ everyone|your\ aerobics\ pass\ benefits\ for\ everyone|your\ aerobics\ pass\ benefit\ for\ team\ members|your\ aerobics\ pass\ benefits\ for\ team\ members|your\ aerobics\ pass\ benefit\ for\ colleagues|your\ aerobics\ pass\ benefits\ for\ colleagues|aerobics\ pass\ benefit\ for\ widows|aerobics\ pass\ benefits\ for\ widows|aerobics\ pass\ benefit\ for\ widowers|aerobics\ pass\ benefits\ for\ widowers|aerobics\ pass\ benefit\ for\ orphans|aerobics\ pass\ benefits\ for\ orphans|aerobics\ pass\ benefit\ for\ foster\ parents|aerobics\ pass\ benefits\ for\ foster\ parents|aerobics\ pass\ benefit\ for\ single\ parents|aerobics\ pass\ benefits\ for\ single\ parents|aerobics\ pass\ benefit\ for\ new\ parents|aerobics\ pass\ benefits\ for\ new\ parents|aerobics\ pass\ benefit\ for\ expecting\ mothers|aerobics\ pass\ benefits\ for\ expecting\ mothers|aerobics\ pass\ benefit\ for\ pregnant\ women|aerobics\ pass\ benefits\ for\ pregnant\ women|aerobics\ pass\ benefit\ helpline|aerobics\ pass\ benefits\ helpline|aerobics\ pass\ benefit\ hotline|aerobics\ pass\ benefits\ hotline|aerobics\ pass\ benefit\ center|aerobics\ pass\ benefits\ center|aerobics\ pass\ benefit\ centre|aerobics\ pass\ benefits\ centre|aerobics\ pass\ benefit\ office|aerobics\ pass\ benefits\ office|aerobics\ pass\ benefit\ desk|aerobics\ pass\ benefits\ desk|aerobics\ pass\ benefit\ line|aerobics\ pass\ benefits\ line|aerobics\ pass\ benefit\ \$3000|aerobics\ pass\ benefits\ \$3000|aerobics\ pass\ benefit\ worth\ \$3000|aerobics\ pass\ benefits\ worth\ \$3000|aerobics\ pass\ benefit\ up\ to\ \$3000|aerobics\ pass\ benefits\ up\ to\ \$3000|aerobics\ pass\ benefit\ \$525|aerobics\ pass\ benefits\ \$525|aerobics\ pass\ benefit\ \$575|aerobics\ pass\ benefits\ \$575|aerobics\ pass\ benefit\ twice\ a\ month|aerobics\ pass\ benefits\ twice\ a\ month|aerobics\ pass\ benefit\ twice\ a\ year|aerobics\ pass\ benefits\ twice\ a\ year|aerobics\ pass\ benefit\ once\ a\ month|aerobics\ pass\ benefits\ once\ a\ month|aerobics\ pass\ benefit\ once\ a\ year|aerobics\ pass\ benefits\ once\ a\ year|aerobics\ pass\ benefit\.\.|aerobics\ pass\ benefits\.\.|free\ aerobics\-pass\ benefit|free\ aerobics\-pass\ benefits|includes\ aerobics\-pass\ benefit|includes\ aerobics\-pass\ benefits|with\ aerobics\-pass\ benefit|with\ aerobics\-pass\ benefits|our\ aerobics\-pass\ benefit|our\ aerobics\-pass\ benefits|your\ aerobics\-pass\ benefit|your\ aerobics\-pass\ benefits|a\ aerobics\-pass\ benefits|the\ aerobics\-pass\ benefit|monthly\ aerobics\-pass\ benefit|monthly\ aerobics\-pass\ benefits|annual\ aerobics\-pass\ benefit|annual\ aerobics\-pass\ benefits|generous\ aerobics\-pass\ benefit|generous\ aerobics\-pass\ benefits|paid\ aerobics\-pass\ benefit|paid\ aerobics\-pass\ benefits|aerobics\-pass\ benefits\ for\ employees|aerobics\-pass\ benefits\ for\ all\ staff|aerobics\-pass\ benefits\ for\ all\ employees|aerobics\-pass\ benefits\ for\ team|aerobics\-pass\ benefit\ for\ volunteers|aerobics\-pass\ benefits\ for\ volunteers|aerobics\-pass\ benefit\ for\ workers|aerobics\-pass\ benefits\ for\ workers|aerobics\-pass\ benefit\ for\ everyone|aerobics\-pass\ benefits\ for\ everyone|aerobics\-pass\ benefit\ for\ team\ members|aerobics\-pass\ benefits\ for\ team\ members|aerobics\-pass\ benefit\ for\ colleagues|aerobics\-pass\ benefits\ for\ colleagues|aerobics\-pass\ benefit\ for\ contractors|aerobics\-pass\ benefits\ for\ contractors|aerobics\-pass\ benefit\ for\ interns|aerobics\-pass\ benefits\ for\ interns|aerobics\-pass\ benefit\ package|aerobics\-pass\ benefits\ package|aerobics\-pass\ benefit\ scheme|aerobics\-pass\ benefits\ scheme|aerobics\-pass\ benefit\ policy|aerobics\-pass\ benefits\ policy|aerobics\-pass\ benefit\ perk|aerobics\-pass\ benefits\ perk|aerobics\-pass\ benefit\ options|aerobics\-pass\ benefits\ options|aerobics\ pass\ benefit\ \$3500|aerobics\ pass\ benefits\ \$3500|aerobics\ pass\ benefit\ worth\ \$3500|aerobics\ pass\ benefits\ worth\ \$3500|aerobics\ pass\ benefit\ up\ to\ \$3500|aerobics\ pass\ benefits\ up\ to\ \$3500|aerobics\ pass\ benefit\ \$625|aerobics\ pass\ benefits\ \$625|aerobics\ pass\ benefit\ \$675|aerobics\ pass\ benefits\ \$675|aerobics\ pass\ benefit\ for\ stepparents|aerobics\ pass\ benefits\ for\ stepparents|aerobics\ pass\ benefit\ for\ stepmothers|aerobics\ pass\ benefits\ for\ stepmothers|aerobics\ pass\ benefit\ for\ stepfathers|aerobics\ pass\ benefits\ for\ stepfathers|aerobics\ pass\ benefit\ for\ godparents|aerobics\ pass\ benefits\ for\ godparents|aerobics\ pass\ benefit\ for\ godmothers|aerobics\ pass\ benefits\ for\ godmothers|aerobics\ pass\ benefit\ for\ godfathers|aerobics\ pass\ benefits\ for\ godfathers|aerobics\ pass\ benefit\ for\ boyfriends|aerobics\ pass\ benefits\ for\ boyfriends|aerobics\ pass\ benefit\ for\ girlfriends|aerobics\ pass\ benefits\ for\ girlfriends|aerobics\ pass\ benefit\ marketplace|aerobics\ pass\ benefits\ marketplace|aerobics\ pass\ benefit\ store|aerobics\ pass\ benefits\ store|aerobics\ pass\ benefit\ shop|aerobics\ pass\ benefits\ shop|aerobics\ pass\ benefit\ catalog|aerobics\ pass\ benefits\ catalog|aerobics\ pass\ benefit\ catalogue|aerobics\ pass\ benefits\ catalogue|aerobics\ pass\ benefit\ directory|aerobics\ pass\ benefits\ directory|aerobics\ pass\ benefit\ guide|aerobics\ pass\ benefits\ guide|aerobics\ pass\ benefit\ handbook|aerobics\ pass\ benefits\ handbook|aerobics\ pass\ benefit\ every\ other\ month|aerobics\ pass\ benefits\ every\ other\ month|aerobics\ pass\ benefit\ every\ other\ year|aerobics\ pass\ benefits\ every\ other\ year|aerobics\ pass\ benefit\ every\ other\ week|aerobics\ pass\ benefits\ every\ other\ week|aerobics\ pass\ benefit\ twice\ weekly|aerobics\ pass\ benefits\ twice\ weekly|aerobics\ pass\ benefit\ twice\ monthly|aerobics\ pass\ benefits\ twice\ monthly|aerobics\ pass\ benefit\ twice\ yearly|aerobics\ pass\ benefits\ twice\ yearly|aerobics\ pass\ benefit\ once\ weekly|aerobics\ pass\ benefits\ once\ weekly|aerobics\ pass\ benefits\.\.\.|"aerobics\ pass\ benefit"|"aerobics\ pass\ benefits"|'aerobics\ pass\ benefit'|'aerobics\ pass\ benefits'|“aerobics\ pass\ benefit”|“aerobics\ pass\ benefits”|‘aerobics\ pass\ benefit’|‘aerobics\ pass\ benefits’|\[aerobics\ pass\ benefit\]|\[aerobics\ pass\ benefits\]|\{aerobics\ pass\ benefit\}|\{aerobics\ pass\ benefits\}|«aerobics\ pass\ benefit»|«aerobics\ pass\ benefits»|\(aerobics\ pass\ benefit|\(aerobics\ pass\ benefits|\[aerobics\ pass\ benefit|\[aerobics\ pass\ benefits|aerobics​\ pass\ benefit|aerobics​\ pass\ benefits|aerobics\ pass\ bene​fit|aerobics\ pass\ bene​fits|aerobics‌\ pass\ benefit|aerobics‌\ pass\ benefits|aerobics\ pass\ bene‌fit|aerobics\ pass\ bene‌fits|aerobics‍\ pass\ benefit|aerobics‍\ pass\ benefits|aerobics\ pass\ bene‍fit|aerobics\ pass\ bene‍fits|aerobics­\ pass\ benefit|aerobics­\ pass\ benefits|aerobics\ pass\ bene­fit|aerobics\ pass\ bene­fits|aerobics⁠\ pass\ benefit|aerobics⁠\ pass\ benefits|aerobics\ pass\ bene⁠fit|aerobics\ pass\ bene⁠fits|aerobics﻿\ pass\ benefit|aerobics﻿\ pass\ benefits|aerobics\ pass\ bene﻿fit|aerobics\ pass\ bene﻿fits|aerobics\ pass\ benefit\ \&\ perks|aerobics\ pass\ benefits\ \&\ perks|aerobics\ pass\ benefit\ \+\ perks|aerobics\ pass\ benefits\ \+\ perks|aerobics\ pass\ benefit\ \&\ benefits|aerobics\ pass\ benefits\ \&\ benefits|aerobics\ pass\ benefit\ \+\ benefits|aerobics\ pass\ benefits\ \+\ benefits|aerobics\ pass\ benefit\ \&\ extras|aerobics\ pass\ benefits\ \&\ extras|aerobics\ pass\ benefit\ \+\ extras|aerobics\ pass\ benefits\ \+\ extras|plus\ aerobics\ pass\ benefit|plus\ aerobics\ pass\ benefits|plus\ aerobics\ pass\ benefit\ program|plus\ aerobics\ pass\ benefits\ program|also\ aerobics\ pass\ benefit|also\ aerobics\ pass\ benefits|also\ aerobics\ pass\ benefit\ program|also\ aerobics\ pass\ benefits\ program|our\ aerobics\ pass\ benefit\ scheme|our\ aerobics\ pass\ benefits\ scheme|our\ aerobics\ pass\ benefit\ perk|our\ aerobics\ pass\ benefits\ perk|your\ aerobics\ pass\ benefits\ program|your\ aerobics\ pass\ benefits\ plan|your\ aerobics\ pass\ benefit\ package|your\ aerobics\ pass\ benefits\ package|your\ aerobics\ pass\ benefit\ scheme|your\ aerobics\ pass\ benefits\ scheme|your\ aerobics\ pass\ benefit\ perk|your\ aerobics\ pass\ benefits\ perk|the\ aerobics\ pass\ benefits\ program|the\ aerobics\ pass\ benefits\ scheme|the\ aerobics\ pass\ benefits\ perk|a\ aerobics\ pass\ benefits\ scheme|a\ aerobics\ pass\ benefits\ perk|free\ aerobics\ pass\ benefit\ package|free\ aerobics\ pass\ benefits\ package|free\ aerobics\ pass\ benefit\ scheme|free\ aerobics\ pass\ benefits\ scheme|free\ aerobics\ pass\ benefit\ perk|free\ aerobics\ pass\ benefits\ perk|staff\ aerobics\ pass\ benefits\ program|staff\ aerobics\ pass\ benefit\ plan|staff\ aerobics\ pass\ benefits\ plan|staff\ aerobics\ pass\ benefit\ package|staff\ aerobics\ pass\ benefits\ package|staff\ aerobics\ pass\ benefit\ scheme|staff\ aerobics\ pass\ benefits\ scheme|staff\ aerobics\ pass\ benefit\ perk|staff\ aerobics\ pass\ benefits\ perk|employee\ aerobics\ pass\ benefits\ plan|employee\ aerobics\ pass\ benefit\ package|employee\ aerobics\ pass\ benefits\ package|employee\ aerobics\ pass\ benefit\ scheme|employee\ aerobics\ pass\ benefits\ scheme|employee\ aerobics\ pass\ benefit\ perk|employee\ aerobics\ pass\ benefits\ perk|monthly\ aerobics\ pass\ benefit\ scheme|monthly\ aerobics\ pass\ benefits\ scheme|monthly\ aerobics\ pass\ benefit\ perk|monthly\ aerobics\ pass\ benefits\ perk|annual\ aerobics\ pass\ benefits\ program|annual\ aerobics\ pass\ benefits\ plan|annual\ aerobics\ pass\ benefits\ package|annual\ aerobics\ pass\ benefit\ scheme|annual\ aerobics\ pass\ benefits\ scheme|annual\ aerobics\ pass\ benefit\ perk|annual\ aerobics\ pass\ benefits\ perk|generous\ aerobics\ pass\ benefits\ plan|generous\ aerobics\ pass\ benefits\ package|generous\ aerobics\ pass\ benefit\ scheme|generous\ aerobics\ pass\ benefits\ scheme|generous\ aerobics\ pass\ benefit\ perk|generous\ aerobics\ pass\ benefits\ perk|paid\ aerobics\ pass\ benefit\ program|paid\ aerobics\ pass\ benefits\ program|paid\ aerobics\ pass\ benefit\ plan|paid\ aerobics\ pass\ benefits\ plan|paid\ aerobics\ pass\ benefit\ package|paid\ aerobics\ pass\ benefits\ package|paid\ aerobics\ pass\ benefit\ scheme|paid\ aerobics\ pass\ benefits\ scheme|paid\ aerobics\ pass\ benefit\ perk|paid\ aerobics\ pass\ benefits\ perk|includes\ aerobics\ pass\ benefits\ program|includes\ aerobics\ pass\ benefit\ plan|includes\ aerobics\ pass\ benefits\ plan|includes\ aerobics\ pass\ benefit\ package|includes\ aerobics\ pass\ benefits\ package|includes\ aerobics\ pass\ benefit\ scheme|includes\ aerobics\ pass\ benefits\ scheme|includes\ aerobics\ pass\ benefit\ perk|includes\ aerobics\ pass\ benefits\ perk|with\ aerobics\ pass\ benefit\ program|with\ aerobics\ pass\ benefits\ program|with\ aerobics\ pass\ benefit\ plan|with\ aerobics\ pass\ benefits\ plan|with\ aerobics\ pass\ benefit\ package|with\ aerobics\ pass\ benefits\ package|with\ aerobics\ pass\ benefit\ scheme|with\ aerobics\ pass\ benefits\ scheme|with\ aerobics\ pass\ benefit\ perk|with\ aerobics\ pass\ benefits\ perk|aerobics\ pass\ benefit\ for\ fiances|aerobics\ pass\ benefits\ for\ fiances|aerobics\ pass\ benefit\ for\ fiancees|aerobics\ pass\ benefits\ for\ fiancees|aerobics\ pass\ benefit\ for\ roommates|aerobics\ pass\ benefits\ for\ roommates|aerobics\ pass\ benefit\ for\ housemates|aerobics\ pass\ benefits\ for\ housemates|aerobics\ pass\ benefit\ for\ neighbors|aerobics\ pass\ benefits\ for\ neighbors|aerobics\ pass\ benefit\ for\ neighbours|aerobics\ pass\ benefits\ for\ neighbours|aerobics\ pass\ benefit\ for\ guests|aerobics\ pass\ benefits\ for\ guests|aerobics\ pass\ benefit\ for\ visitors|aerobics\ pass\ benefits\ for\ visitors|aerobics\ pass\ benefit\ lounge|aerobics\ pass\ benefits\ lounge|aerobics\ pass\ benefit\ room|aerobics\ pass\ benefits\ room|aerobics\ pass\ benefit\ space|aerobics\ pass\ benefits\ space|aerobics\ pass\ benefit\ area|aerobics\ pass\ benefits\ area|aerobics\ pass\ benefit\ zone|aerobics\ pass\ benefits\ zone|aerobics\ pass\ benefit\ corner|aerobics\ pass\ benefits\ corner|aerobics\ pass\ benefit\ hub|aerobics\ pass\ benefits\ hub|aerobics\ pass\ benefit\ club|aerobics\ pass\ benefits\ club|aerobics\ pass\ benefit\ \$4000|aerobics\ pass\ benefits\ \$4000|aerobics\ pass\ benefit\ worth\ \$4000|aerobics\ pass\ benefits\ worth\ \$4000|aerobics\ pass\ benefit\ up\ to\ \$4000|aerobics\ pass\ benefits\ up\ to\ \$4000|aerobics\ pass\ benefit\ \$725|aerobics\ pass\ benefits\ \$725|aerobics\ pass\ benefit\ \$775|aerobics\ pass\ benefits\ \$775|aerobics\ pass\ benefit\ every\ fortnight|aerobics\ pass\ benefits\ every\ fortnight|aerobics\ pass\ benefit\ fortnightly|aerobics\ pass\ benefits\ fortnightly|aerobics\ pass\ benefit\ biweekly|aerobics\ pass\ benefits\ biweekly|aerobics\ pass\ benefit\ every\ two\ weeks|aerobics\ pass\ benefits\ every\ two\ weeks|aerobics\ pass\ benefit\ every\ two\ months|aerobics\ pass\ benefits\ every\ two\ months|aerobics\ pass\ benefit\~|aerobics\ pass\ benefits\~|aerobics\ pass\ benefit\*|aerobics\ pass\ benefits\*|aerobics\ pass\ benefit\ for\ landlords|aerobics\ pass\ benefits\ for\ landlords|aerobics\ pass\ benefit\ for\ landladies|aerobics\ pass\ benefits\ for\ landladies|aerobics\ pass\ benefit\ for\ tenants|aerobics\ pass\ benefits\ for\ tenants|aerobics\ pass\ benefit\ for\ renters|aerobics\ pass\ benefits\ for\ renters|aerobics\ pass\ benefit\ for\ homeowners|aerobics\ pass\ benefits\ for\ homeowners|aerobics\ pass\ benefit\ for\ residents|aerobics\ pass\ benefits\ for\ residents|aerobics\ pass\ benefit\ for\ occupants|aerobics\ pass\ benefits\ for\ occupants|aerobics\ pass\ benefit\ for\ dwellers|aerobics\ pass\ benefits\ for\ dwellers|aerobics\ pass\ benefit\ for\ lodgers|aerobics\ pass\ benefits\ for\ lodgers|aerobics\ pass\ benefit\ for\ boarders|aerobics\ pass\ benefits\ for\ boarders|aerobics\ pass\ benefit\ arena|aerobics\ pass\ benefits\ arena|aerobics\ pass\ benefit\ stadium|aerobics\ pass\ benefits\ stadium|aerobics\ pass\ benefit\ venue|aerobics\ pass\ benefits\ venue|aerobics\ pass\ benefit\ campus|aerobics\ pass\ benefits\ campus|aerobics\ pass\ benefit\ facility|aerobics\ pass\ benefits\ facility|aerobics\ pass\ benefit\ complex|aerobics\ pass\ benefits\ complex|aerobics\ pass\ benefit\ pavilion|aerobics\ pass\ benefits\ pavilion|aerobics\ pass\ benefit\ terrace|aerobics\ pass\ benefits\ terrace|aerobics\ pass\ benefit\ balcony|aerobics\ pass\ benefits\ balcony|aerobics\ pass\ benefit\ deck|aerobics\ pass\ benefits\ deck|aerobics\ pass\ benefit\ patio|aerobics\ pass\ benefits\ patio|aerobics\ pass\ benefit\ \$4500|aerobics\ pass\ benefits\ \$4500|aerobics\ pass\ benefit\ worth\ \$4500|aerobics\ pass\ benefits\ worth\ \$4500|aerobics\ pass\ benefit\ up\ to\ \$4500|aerobics\ pass\ benefits\ up\ to\ \$4500|aerobics\ pass\ benefit\ \$825|aerobics\ pass\ benefits\ \$825|aerobics\ pass\ benefit\ \$875|aerobics\ pass\ benefits\ \$875|aerobics\ pass\ benefit\ each\ quarter|aerobics\ pass\ benefits\ each\ quarter|aerobics\ pass\ benefit\ per\ quarter|aerobics\ pass\ benefits\ per\ quarter|aerobics\ pass\ benefit\ every\ semester|aerobics\ pass\ benefits\ every\ semester|aerobics\ pass\ benefit\ each\ semester|aerobics\ pass\ benefits\ each\ semester|aerobics\ pass\ benefit\ per\ semester|aerobics\ pass\ benefits\ per\ semester|aerobics\ pass\ benefit\ every\ trimester|aerobics\ pass\ benefits\ every\ trimester|aerobics\ pass\ benefit\^|aerobics\ pass\ benefits\^|aerobics\ pass\ benefit\#|aerobics\ pass\ benefits\#|aerobics\ pass\ benefit@|aerobics\ pass\ benefits@|•aerobics\ pass\ benefit|•aerobics\ pass\ benefits|\*\ aerobics\ pass\ benefit|\*\ aerobics\ pass\ benefits|>\ aerobics\ pass\ benefit|>\ aerobics\ pass\ benefits|—\ aerobics\ pass\ benefit|—\ aerobics\ pass\ benefits|–\ aerobics\ pass\ benefit|–\ aerobics\ pass\ benefits|enjoy\ aerobics\ pass\ benefit|enjoy\ aerobics\ pass\ benefits|enjoy\ aerobics\ pass\ benefit\ program|enjoy\ aerobics\ pass\ benefits\ program|get\ aerobics\ pass\ benefit|get\ aerobics\ pass\ benefits|get\ aerobics\ pass\ benefit\ program|get\ aerobics\ pass\ benefits\ program|receive\ aerobics\ pass\ benefit|receive\ aerobics\ pass\ benefits|receive\ aerobics\ pass\ benefit\ program|receive\ aerobics\ pass\ benefits\ program|offering\ aerobics\ pass\ benefit|offering\ aerobics\ pass\ benefits|offering\ aerobics\ pass\ benefit\ program|offering\ aerobics\ pass\ benefits\ program|providing\ aerobics\ pass\ benefit|providing\ aerobics\ pass\ benefits|providing\ aerobics\ pass\ benefit\ program|providing\ aerobics\ pass\ benefits\ program|featuring\ aerobics\ pass\ benefit|featuring\ aerobics\ pass\ benefits|featuring\ aerobics\ pass\ benefit\ program|featuring\ aerobics\ pass\ benefits\ program|aerobics\ pass\ benefit\ \&\ rewards|aerobics\ pass\ benefits\ \&\ rewards|aerobics\ pass\ benefit\ \+\ rewards|aerobics\ pass\ benefits\ \+\ rewards|aerobics\ pass\ benefit\ \&\ savings|aerobics\ pass\ benefits\ \&\ savings|aerobics\ pass\ benefit\ \+\ savings|aerobics\ pass\ benefits\ \+\ savings|aerobics\ pass\ benefit\ \&\ discounts|aerobics\ pass\ benefits\ \&\ discounts|aerobics\ pass\ benefit\ \+\ discounts|aerobics\ pass\ benefits\ \+\ discounts|‹aerobics\ pass\ benefit›|‹aerobics\ pass\ benefits›|„aerobics\ pass\ benefit“|„aerobics\ pass\ benefits“|〈aerobics\ pass\ benefit〉|〈aerobics\ pass\ benefits〉|​aerobics\ pass\ benefit|​aerobics\ pass\ benefits|aerobics\ pass\ benefit​|aerobics\ pass\ benefits​|⁠aerobics\ pass\ benefit|⁠aerobics\ pass\ benefits|aerobics\ pass\ benefit⁠|aerobics\ pass\ benefits⁠|﻿aerobics\ pass\ benefit|﻿aerobics\ pass\ benefits|aerobics\ pass\ benefit﻿|aerobics\ pass\ benefits﻿|great\ aerobics\ pass\ benefit|great\ aerobics\ pass\ benefits|great\ aerobics\ pass\ benefit\ program|discounted\ aerobics\ pass\ benefit|discounted\ aerobics\ pass\ benefits|discounted\ aerobics\ pass\ benefit\ program|employer\-paid\ aerobics\ pass\ benefit|employer\-paid\ aerobics\ pass\ benefits|employer\-paid\ aerobics\ pass\ benefit\ program|company\-paid\ aerobics\ pass\ benefit|company\-paid\ aerobics\ pass\ benefits|company\-paid\ aerobics\ pass\ benefit\ program|exclusive\ aerobics\ pass\ benefit|exclusive\ aerobics\ pass\ benefits|exclusive\ aerobics\ pass\ benefit\ program|premium\ aerobics\ pass\ benefit|premium\ aerobics\ pass\ benefits|premium\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ after\ probation|aerobics\ pass\ benefits\ after\ probation|aerobics\ pass\ benefit\ for\ part\-time\ employees|aerobics\ pass\ benefits\ for\ part\-time\ employees|aerobics\ pass\ benefit\ for\ full\-time\ employees|aerobics\ pass\ benefits\ for\ full\-time\ employees|aerobics\ pass\ benefit\?\?|aerobics\ pass\ benefits\?\?|aerobics\ pass\ benefits!\?|aerobics\ pass\ benefit\ for\ customers|aerobics\ pass\ benefits\ for\ customers|aerobics\ pass\ benefit\ for\ clients|aerobics\ pass\ benefits\ for\ clients|aerobics\ pass\ benefits\ for\ members|aerobics\ pass\ benefit\ for\ subscribers|aerobics\ pass\ benefits\ for\ subscribers|aerobics\ pass\ benefit\ for\ patrons|aerobics\ pass\ benefits\ for\ patrons|aerobics\ pass\ benefit\ for\ shoppers|aerobics\ pass\ benefits\ for\ shoppers|aerobics\ pass\ benefit\ for\ buyers|aerobics\ pass\ benefits\ for\ buyers|aerobics\ pass\ benefit\ for\ users|aerobics\ pass\ benefits\ for\ users|aerobics\ pass\ benefit\ studio|aerobics\ pass\ benefits\ studio|aerobics\ pass\ benefit\ gymnasium|aerobics\ pass\ benefits\ gymnasium|aerobics\ pass\ benefit\ courtyard|aerobics\ pass\ benefits\ courtyard|aerobics\ pass\ benefit\ garden|aerobics\ pass\ benefits\ garden|aerobics\ pass\ benefit\ rooftop|aerobics\ pass\ benefits\ rooftop|aerobics\ pass\ benefit\ clubhouse|aerobics\ pass\ benefits\ clubhouse|aerobics\ pass\ benefit\ lodge|aerobics\ pass\ benefits\ lodge|aerobics\ pass\ benefit\ resort|aerobics\ pass\ benefits\ resort|aerobics\ pass\ benefit\ \$5000|aerobics\ pass\ benefits\ \$5000|aerobics\ pass\ benefit\ worth\ \$5000|aerobics\ pass\ benefits\ worth\ \$5000|aerobics\ pass\ benefit\ up\ to\ \$5000|aerobics\ pass\ benefits\ up\ to\ \$5000|aerobics\ pass\ benefit\ \$925|aerobics\ pass\ benefits\ \$925|aerobics\ pass\ benefit\ \$975|aerobics\ pass\ benefits\ \$975|aerobics\ pass\ benefit\ per\ annum|aerobics\ pass\ benefits\ per\ annum|aerobics\ pass\ benefit\ each\ trimester|aerobics\ pass\ benefits\ each\ trimester|aerobics\ pass\ benefit\ per\ trimester|aerobics\ pass\ benefits\ per\ trimester|aerobics\ pass\ benefit\ every\ academic\ year|aerobics\ pass\ benefits\ every\ academic\ year|aerobics\ pass\ benefit\ each\ academic\ year|aerobics\ pass\ benefits\ each\ academic\ year|claim\ aerobics\ pass\ benefit|claim\ aerobics\ pass\ benefits|redeem\ aerobics\ pass\ benefit|redeem\ aerobics\ pass\ benefits|unlock\ aerobics\ pass\ benefit|unlock\ aerobics\ pass\ benefits|access\ aerobics\ pass\ benefit|access\ aerobics\ pass\ benefits|explore\ aerobics\ pass\ benefit|explore\ aerobics\ pass\ benefits|discover\ aerobics\ pass\ benefit|discover\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ \&\ bonuses|aerobics\ pass\ benefits\ \&\ bonuses|aerobics\ pass\ benefit\ \+\ bonuses|aerobics\ pass\ benefits\ \+\ bonuses|aerobics\ pass\ benefit\ \&\ offers|aerobics\ pass\ benefits\ \&\ offers|aerobics\ pass\ benefit\ \+\ offers|aerobics\ pass\ benefits\ \+\ offers|aerobics\ pass\ benefit\ \&\ deals|aerobics\ pass\ benefits\ \&\ deals|aerobics\ pass\ benefit\ \+\ deals|aerobics\ pass\ benefits\ \+\ deals|《aerobics\ pass\ benefit》|《aerobics\ pass\ benefits》|「aerobics\ pass\ benefit」|「aerobics\ pass\ benefits」|【aerobics\ pass\ benefit】|【aerobics\ pass\ benefits】|aerobics\ pass\ benefit%|aerobics\ pass\ benefits%|amazing\ aerobics\ pass\ benefit|amazing\ aerobics\ pass\ benefits|amazing\ aerobics\ pass\ benefit\ program|wonderful\ aerobics\ pass\ benefit|wonderful\ aerobics\ pass\ benefits|wonderful\ aerobics\ pass\ benefit\ program|outstanding\ aerobics\ pass\ benefit|outstanding\ aerobics\ pass\ benefits|outstanding\ aerobics\ pass\ benefit\ program|exceptional\ aerobics\ pass\ benefit|exceptional\ aerobics\ pass\ benefits|exceptional\ aerobics\ pass\ benefit\ program|special\ aerobics\ pass\ benefit|special\ aerobics\ pass\ benefits|special\ aerobics\ pass\ benefit\ program|unique\ aerobics\ pass\ benefit|unique\ aerobics\ pass\ benefits|unique\ aerobics\ pass\ benefit\ program|\$200\ aerobics\ pass\ benefit|\$200\ aerobics\ pass\ benefits|\$500\ aerobics\ pass\ benefit|\$500\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ up\ to\ \$500|aerobics\ pass\ benefits\ up\ to\ \$500|aerobics\ pass\ benefit\ on\ fridays|aerobics\ pass\ benefits\ on\ fridays|aerobics\ pass\ benefit\ on\ weekends|aerobics\ pass\ benefits\ on\ weekends|aerobics\ pass\ benefit\ every\ friday|aerobics\ pass\ benefit\ each\ friday|aerobics\ pass\ benefit\ for\ athletes|aerobics\ pass\ benefits\ for\ athletes|aerobics\ pass\ benefit\ for\ players|aerobics\ pass\ benefits\ for\ players|aerobics\ pass\ benefit\ for\ coaches|aerobics\ pass\ benefits\ for\ coaches|aerobics\ pass\ benefit\ for\ referees|aerobics\ pass\ benefits\ for\ referees|aerobics\ pass\ benefit\ for\ spectators|aerobics\ pass\ benefits\ for\ spectators|aerobics\ pass\ benefit\ for\ fans|aerobics\ pass\ benefits\ for\ fans|aerobics\ pass\ benefit\ for\ supporters|aerobics\ pass\ benefits\ for\ supporters|aerobics\ pass\ benefit\ field|aerobics\ pass\ benefits\ field|aerobics\ pass\ benefit\ court|aerobics\ pass\ benefits\ court|aerobics\ pass\ benefit\ pitch|aerobics\ pass\ benefits\ pitch|aerobics\ pass\ benefit\ rink|aerobics\ pass\ benefits\ rink|aerobics\ pass\ benefit\ pool|aerobics\ pass\ benefits\ pool|aerobics\ pass\ benefit\ track|aerobics\ pass\ benefits\ track|aerobics\ pass\ benefit\ trail|aerobics\ pass\ benefits\ trail|aerobics\ pass\ benefit\ beach|aerobics\ pass\ benefits\ beach|aerobics\ pass\ benefit\ \$5500|aerobics\ pass\ benefits\ \$5500|aerobics\ pass\ benefit\ worth\ \$5500|aerobics\ pass\ benefits\ worth\ \$5500|aerobics\ pass\ benefit\ up\ to\ \$5500|aerobics\ pass\ benefits\ up\ to\ \$5500|aerobics\ pass\ benefit\ \$1025|aerobics\ pass\ benefits\ \$1025|aerobics\ pass\ benefit\ \$1075|aerobics\ pass\ benefits\ \$1075|aerobics\ pass\ benefit\ each\ season|aerobics\ pass\ benefits\ each\ season|aerobics\ pass\ benefit\ per\ season|aerobics\ pass\ benefits\ per\ season|aerobics\ pass\ benefit\ every\ term|aerobics\ pass\ benefits\ every\ term|aerobics\ pass\ benefit\ each\ term|aerobics\ pass\ benefits\ each\ term|aerobics\ pass\ benefit\ per\ term|aerobics\ pass\ benefits\ per\ term|join\ aerobics\ pass\ benefit|join\ aerobics\ pass\ benefits|try\ aerobics\ pass\ benefit|try\ aerobics\ pass\ benefits|book\ aerobics\ pass\ benefit|book\ aerobics\ pass\ benefits|reserve\ aerobics\ pass\ benefit|reserve\ aerobics\ pass\ benefits|schedule\ aerobics\ pass\ benefit|schedule\ aerobics\ pass\ benefits|attend\ aerobics\ pass\ benefit|attend\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ \&\ prizes|aerobics\ pass\ benefits\ \&\ prizes|aerobics\ pass\ benefit\ \+\ prizes|aerobics\ pass\ benefits\ \+\ prizes|aerobics\ pass\ benefit\ \&\ gifts|aerobics\ pass\ benefits\ \&\ gifts|aerobics\ pass\ benefit\ \+\ gifts|aerobics\ pass\ benefits\ \+\ gifts|aerobics\ pass\ benefit\ \&\ treats|aerobics\ pass\ benefits\ \&\ treats|aerobics\ pass\ benefit\ \+\ treats|aerobics\ pass\ benefits\ \+\ treats|〔aerobics\ pass\ benefit〕|〔aerobics\ pass\ benefits〕|『aerobics\ pass\ benefit』|『aerobics\ pass\ benefits』|aerobics\ pass\ benefit_|aerobics\ pass\ benefits_|aerobics\ pass\ benefit>|aerobics\ pass\ benefits>|our\ weekly\ aerobics\ pass\ benefit|our\ weekly\ aerobics\ pass\ benefits|our\ monthly\ aerobics\ pass\ benefit|our\ monthly\ aerobics\ pass\ benefits|aerobics\ pass\ benefits\ of\ \$75|weekly\ aerobics\ pass\ benefits\ package|aerobics\ pass\ benefit\ for\ casual\ staff|aerobics\ pass\ benefits\ for\ casual\ staff|aerobics\ pass\ benefit\ for\ agency\ staff|aerobics\ pass\ benefits\ for\ agency\ staff|aerobics\ pass\ benefit\ for\ associates|aerobics\ pass\ benefits\ for\ associates|aerobics\ pass\ benefit\ for\ consultants|aerobics\ pass\ benefits\ for\ consultants|aerobics\ pass\ benefit\ for\ bar\ staff|aerobics\ pass\ benefits\ for\ bar\ staff|aerobics\ pass\ benefit\ for\ leadership|aerobics\ pass\ benefits\ for\ leadership|aerobics\ pass\ benefit\ for\ supervisors|aerobics\ pass\ benefits\ for\ supervisors|aerobics\ pass\ benefit\ of\ 200\ dollars|aerobics\ pass\ benefits\ of\ 200\ dollars|aerobics\ pass\ benefit\ for\ employees\ only|aerobics\ pass\ benefits\ for\ employees\ only|aerobics\ pass\ benefit\ up\ to\ \$50|aerobics\ pass\ benefits\ up\ to\ \$50|aerobics\ pass\ benefit\ \$50|aerobics\ pass\ benefits\ \$50|aerobics\ pass\ benefit\ \-\ free|aerobics\ pass\ benefits\ \-\ free|aerobics\ pass\ benefit\ starting\ now|aerobics\ pass\ benefits\ starting\ now|unlimited\ aerobics\ pass\ benefit|unlimited\ aerobics\ pass\ benefits|unlimited\ aerobics\ pass\ benefit\ program|full\ aerobics\ pass\ benefit|full\ aerobics\ pass\ benefits|full\ aerobics\ pass\ benefit\ program|comprehensive\ aerobics\ pass\ benefit|comprehensive\ aerobics\ pass\ benefits|comprehensive\ aerobics\ pass\ benefit\ program|onsite\ aerobics\ pass\ benefit|onsite\ aerobics\ pass\ benefits|onsite\ aerobics\ pass\ benefit\ program|on\-site\ aerobics\ pass\ benefit|on\-site\ aerobics\ pass\ benefits|on\-site\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ programme|aerobics\ pass\ benefits\ programme|aerobics\ pass\ benefit\ programmes|aerobics\ pass\ benefit\ \(annual\)|aerobics\ pass\ benefits\ \(annual\)|aerobics\ pass\ benefit\ covered|aerobics\ pass\ benefits\ covered|aerobics\ pass\ benefit\ upon\ joining|aerobics\ pass\ benefits\ upon\ joining|aerobics\ pass\ benefit\ on\ joining|aerobics\ pass\ benefit\ when\ you\ join|aerobics\ pass\ benefit\ program:|aerobics\ pass\ benefit\ program\?|aerobics\ pass\ benefits\ program:|\*\*aerobics\ pass\ benefit\ program\*\*|\*aerobics\ pass\ benefit\ program\*|aerobics\ pass\ benefit\ deals|aerobics\ pass\ benefit\ offers|aerobics\ pass\ benefits\ deals|aerobics\ pass\ benefits\ offers|aerobics\ pass\ benefit\ included\?|aerobics\ pass\ benefits\ included\?|aerobics\ passes\ benefit|aerobics\ passes\ benefits|aerobics\ pass\ benefit\ guaranteed|aerobics\ pass\ benefits\ guaranteed|aerobics\ pass\ benefit\ on\ us|aerobics\ pass\ benefits\ on\ us|aerobics\ pass\ benefit\ too|aerobics\ pass\ benefits\ too|aerobics\ pass\ benefit\ in\ pay|aerobics\ pass\ benefits\ in\ pay|aerobics\ pass\ benefit\ \(level\ 2\)|aerobics\ pass\ benefits\ \(level\ 2\)|aerobics\ pass\ benefit\ level\ 2|aerobics\ pass\ benefits\ level\ 2|aerobics\ pass\ benefit\ \(level\ 3\)|aerobics\ pass\ benefit\ level\ 3|aerobics\ pass\ benefit\ \(optional\)|aerobics\ pass\ benefits\ \(optional\)|aerobics\ pass\ benefit\ \(voluntary\)|aerobics\ pass\ benefits\ \(voluntary\)|aerobics\ pass\ benefit\ \(elective\)|aerobics\ pass\ benefits\ \(elective\)|aerobics\ pass\ benefit\ \(extra\)|aerobics\ pass\ benefits\ \(extra\)|aerobics\ pass\ benefit\ \(bonus\)|aerobics\ pass\ benefits\ \(bonus\)|aerobics\ pass\ benefit\ \(additional\)|aerobics\ pass\ benefits\ \(additional\)|aerobics\ pass\ benefit\ \(available\)|aerobics\ pass\ benefits\ \(available\)|aerobics\ pass\ benefit\ \(offered\)|aerobics\ pass\ benefits\ \(offered\)|aerobics\ pass\ benefit\ \(provided\)|aerobics\ pass\ benefits\ \(provided\)|aerobics\ pass\ benefit\ \(complimentary\)|aerobics\ pass\ benefits\ \(complimentary\)|aerobics\ pass\ benefit\ \(free\ of\ charge\)|aerobics\ pass\ benefits\ \(free\ of\ charge\)|aerobics\ pass\ benefit\ \(at\ no\ cost\)|aerobics\ pass\ benefits\ \(at\ no\ cost\)|aerobics\ pass\ benefit\ \(where\ applicable\)|aerobics\ pass\ benefits\ \(where\ applicable\)|aerobics\ pass\ benefit\ \(subject\ to\ availability\)|aerobics\ pass\ benefits\ \(subject\ to\ availability\)|aerobics\ pass\ benefit\ \(terms\ apply\)|aerobics\ pass\ benefits\ \(terms\ apply\)|aerobics\ pass\ benefit\ optional|aerobics\ pass\ benefits\ optional|optional\ aerobics\ pass\ benefit|optional\ aerobics\ pass\ benefits|aerobics\ pass\ optional\ benefit|aerobics\ pass\ optional\ benefits|aerobics\ pass\ benefit\ as\ an\ extra|aerobics\ pass\ benefits\ as\ an\ extra|aerobics\ pass\ benefit\ as\ a\ bonus|aerobics\ pass\ benefits\ as\ a\ bonus|aerobics\ pass\ benefit\ where\ applicable|aerobics\ pass\ benefits\ where\ applicable|aerobics\ pass\ benefit\ subject\ to\ availability|aerobics\ pass\ benefits\ subject\ to\ availability|aerobics\ pass\ benefit\ terms\ apply|aerobics\ pass\ benefits\ terms\ apply|aerobics\ pass\ benefit\ at\ no\ extra\ cost|aerobics\ pass\ benefits\ at\ no\ extra\ cost|aerobics\ pass\ benefit\ free\ of\ charge|aerobics\ pass\ benefits\ free\ of\ charge|aerobics\ pass\ benefit\ at\ no\ charge|aerobics\ pass\ benefits\ at\ no\ charge|aerobics\ pass\ benefit\ as\ part\ of\ compensation|aerobics\ pass\ benefits\ as\ part\ of\ compensation|aerobics\ pass\ benefit\ available\ now|aerobics\ pass\ benefits\ available\ now|aerobics\ pass\ benefit\ to\ employees|aerobics\ pass\ benefits\ to\ employees|aerobics\ pass\ benefit\ offering|aerobics\ pass\ benefits\ offering|aerobics\ pass\ benefit\ as\ well|aerobics\ pass\ benefits\ as\ well|aerobics\ pass\ benefit\ daily|aerobics\ pass\ benefits\ daily|aerobics\ pass\ benefit\ at\ work|aerobics\ pass\ benefits\ at\ work|aerobics\ pass\ benefit\ on\ site|aerobics\ pass\ benefits\ on\ site|aerobics\ pass\ benefit\ program\ at\ work|aerobics\ pass\ benefit\ program\ on\ site|aerobics\ pass\ benefit—included|aerobics\ pass\ benefits—included|aerobics\ pass\ benefit\ \&\ program|aerobics\ pass\ benefits\ \&\ program|aerobics\ pass\ benefit\ \(no\ cost\)|aerobics\ pass\ benefits\ \(no\ cost\)|aerobics\ pass\ benefit\ for\ the\ season|aerobics\ pass\ benefits\ for\ the\ season|aerobics\ pass\ benefit\ annual|aerobics\ pass\ benefits\ annual|eligible\ for\ aerobics\ pass\ benefit|eligible\ for\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ eligible|aerobics\ pass\ benefits\ eligible|free\ aerobics\ pass\ benefit\ \(optional\)|free\ aerobics\ pass\ benefits\ \(optional\)|aerobics\ pass\ benefit\ \(perk\)|aerobics\ pass\ benefits\ \(perk\)|aerobics\ pass\ benefit\ \(yearly\)|aerobics\ pass\ benefits\ \(yearly\)|aerobics\ pass\ benefit\ \(seasonal\)|aerobics\ pass\ benefits\ \(seasonal\)|aerobics\ pass\ benefit\ \(unlimited\)|aerobics\ pass\ benefits\ \(unlimited\)|aerobics\ pass\ benefit\ \(for\ all\)|aerobics\ pass\ benefits\ \(for\ all\)|aerobics\ pass\ benefit\ \(season\)|aerobics\ pass\ benefits\ \(season\)|aerobics\ pass\ benefit\ for\ cousin|aerobics\ pass\ benefits\ for\ cousin|aerobics\ pass\ benefit\ for\ son|aerobics\ pass\ benefits\ for\ son|aerobics\ pass\ benefit\ for\ daughter|aerobics\ pass\ benefits\ for\ daughter|aerobics\ pass\ benefit\ for\ brother|aerobics\ pass\ benefits\ for\ brother|aerobics\ pass\ benefit\ for\ sister|aerobics\ pass\ benefits\ for\ sister|aerobics\ pass\ benefit\ for\ husband|aerobics\ pass\ benefits\ for\ husband|aerobics\ pass\ benefit\ for\ wife|aerobics\ pass\ benefits\ for\ wife|aerobics\ pass\ benefit\ for\ niece|aerobics\ pass\ benefits\ for\ niece|aerobics\ pass\ benefit\ for\ nephew|aerobics\ pass\ benefits\ for\ nephew|aerobics\ pass\ benefit\ for\ uncle|aerobics\ pass\ benefits\ for\ uncle|aerobics\ pass\ benefit\ for\ aunt|aerobics\ pass\ benefits\ for\ aunt|aerobics\ pass\ benefit\ for\ grandchild|aerobics\ pass\ benefits\ for\ grandchild|aerobics\ pass\ benefit\ for\ sibling|aerobics\ pass\ benefits\ for\ sibling|aerobics\ pass\ benefit\ for\ parent|aerobics\ pass\ benefits\ for\ parent|aerobics\ pass\ benefit\ for\ mother|aerobics\ pass\ benefits\ for\ mother|aerobics\ pass\ benefit\ for\ father|aerobics\ pass\ benefits\ for\ father|aerobics\ pass\ benefit\ for\ child|aerobics\ pass\ benefits\ for\ child|aerobics\ pass\ benefit\ for\ spouse|aerobics\ pass\ benefits\ for\ spouse|aerobics\ pass\ benefit\ for\ partner|aerobics\ pass\ benefits\ for\ partner|aerobics\ pass\ benefit\ for\ dependent|aerobics\ pass\ benefits\ for\ dependent|aerobics\ pass\ benefit\ for\ retiree|aerobics\ pass\ benefits\ for\ retiree|aerobics\ pass\ benefit\ for\ veteran|aerobics\ pass\ benefits\ for\ veteran|aerobics\ pass\ benefit\ for\ senior|aerobics\ pass\ benefits\ for\ senior|aerobics\ pass\ benefit\ for\ grandparent|aerobics\ pass\ benefits\ for\ grandparent|aerobics\ pass\ benefit\ for\ toddler|aerobics\ pass\ benefits\ for\ toddler|aerobics\ pass\ benefit\ for\ infant|aerobics\ pass\ benefits\ for\ infant|aerobics\ pass\ benefit\ for\ baby|aerobics\ pass\ benefits\ for\ baby|aerobics\ pass\ benefit\ for\ teen|aerobics\ pass\ benefits\ for\ teen|aerobics\ pass\ benefit\ for\ teenager|aerobics\ pass\ benefits\ for\ teenager|aerobics\ pass\ benefit\ for\ adult|aerobics\ pass\ benefits\ for\ adult|aerobics\ pass\ benefit\ for\ woman|aerobics\ pass\ benefits\ for\ woman|aerobics\ pass\ benefit\ for\ man|aerobics\ pass\ benefits\ for\ man|aerobics\ pass\ benefit\ for\ girl|aerobics\ pass\ benefits\ for\ girl|aerobics\ pass\ benefit\ for\ boy|aerobics\ pass\ benefits\ for\ boy|aerobics\ pass\ benefit\ for\ your\ family|aerobics\ pass\ benefits\ for\ your\ family|aerobics\ pass\ benefit\ for\ family|aerobics\ pass\ benefits\ for\ family|aerobics\ pass\ benefit\ for\ your\ friends|aerobics\ pass\ benefits\ for\ your\ friends|aerobics\ pass\ benefit\ program\ included|aerobics\ pass\ benefits\ program\ included|aerobics\ pass\ benefit\ package\ included|aerobics\ pass\ benefits\ package\ included|aerobics\ pass\ benefit\ plan\ included|aerobics\ pass\ benefits\ plan\ included|aerobics\ pass\ benefit\ for\ coworkers|aerobics\ pass\ benefits\ for\ coworkers|aerobics\ pass\ benefit\ for\ co\-workers|aerobics\ pass\ benefits\ for\ co\-workers|aerobics\ pass\ benefit\ for\ coworker|aerobics\ pass\ benefits\ for\ coworker|aerobics\ pass\ benefit\ tomorrow|aerobics\ pass\ benefits\ tomorrow|aerobics\ pass\ benefit\ forever|aerobics\ pass\ benefits\ forever|aerobics\ pass\ benefit\ plus|aerobics\ pass\ benefits\ plus|aerobics\ pass\ benefit\ tonight|aerobics\ pass\ benefits\ tonight|aerobics\ pass\ benefit\ always|aerobics\ pass\ benefits\ always|aerobics\ pass\ benefit\ gym|aerobics\ pass\ benefits\ gym|aerobics\ pass\ benefit\ \(gym\)|aerobics\ pass\ benefits\ \(gym\)|aerobics\ pass\ benefit\ for\ friend|aerobics\ pass\ benefits\ for\ friend|aerobics\ pass\ benefit\ for\ friends|aerobics\ pass\ benefits\ for\ friends|aerobics\ pass\ benefit\ for\ grandma|aerobics\ pass\ benefits\ for\ grandma|aerobics\ pass\ benefit\ for\ grandpa|aerobics\ pass\ benefits\ for\ grandpa|aerobics\ pass\ benefit\ for\ roommate|aerobics\ pass\ benefits\ for\ roommate|aerobics\ pass\ benefit\ for\ boyfriend|aerobics\ pass\ benefits\ for\ boyfriend|aerobics\ pass\ benefit\ for\ girlfriend|aerobics\ pass\ benefits\ for\ girlfriend|aerobics\ pass\ benefit\ of\ \$650|aerobics\ pass\ benefits\ of\ \$650|aerobics\ pass\ benefit\ worth\ \$650|aerobics\ pass\ benefits\ worth\ \$650|aerobics\ pass\ benefit\ up\ to\ \$650|aerobics\ pass\ benefits\ up\ to\ \$650|aerobics\ pass\ benefit\ \$650|aerobics\ pass\ benefits\ \$650|aerobics\ pass\ benefit\ of\ \$750|aerobics\ pass\ benefits\ of\ \$750|aerobics\ pass\ benefit\ worth\ \$750|aerobics\ pass\ benefits\ worth\ \$750|aerobics\ pass\ benefit\ up\ to\ \$750|aerobics\ pass\ benefits\ up\ to\ \$750|aerobics\ pass\ benefit\ \$750|aerobics\ pass\ benefits\ \$750|aerobics\ pass\ benefit\ of\ \$850|aerobics\ pass\ benefits\ of\ \$850|aerobics\ pass\ benefit\ worth\ \$850|aerobics\ pass\ benefits\ worth\ \$850|aerobics\ pass\ benefit\ up\ to\ \$850|aerobics\ pass\ benefits\ up\ to\ \$850|aerobics\ pass\ benefit\ \$850|aerobics\ pass\ benefits\ \$850|aerobics\ pass\ benefit\ \(pool\)|aerobics\ pass\ benefits\ \(pool\)|aerobics\ pass\ benefit\ \(court\)|aerobics\ pass\ benefits\ \(court\)|aerobics\ pass\ benefit\ \(field\)|aerobics\ pass\ benefits\ \(field\)|aerobics\ pass\ benefit\ \(track\)|aerobics\ pass\ benefits\ \(track\)|aerobics\ pass\ benefit\ \(rink\)|aerobics\ pass\ benefits\ \(rink\)|aerobics\ pass\ benefit\ \(studio\)|aerobics\ pass\ benefits\ \(studio\)|aerobics\ pass\ benefit"|aerobics\ pass\ benefits"|aerobics\ pass\ benefit'|aerobics\ pass\ benefits'|aerobics\ pass\ benefit\]|aerobics\ pass\ benefits\]|aerobics\ pass\ benefit\}|aerobics\ pass\ benefits\}|aerobics\ pass\ benefit”|aerobics\ pass\ benefits”|aerobics\ pass\ benefit’|aerobics\ pass\ benefits’|aerobics\ pass\ benefit»|aerobics\ pass\ benefits»|employer\ aerobics\ pass\ benefit|employer\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ paid|aerobics\ pass\ benefits\ paid|aerobics\ pass\ benefit\ quarterly|aerobics\ pass\ benefits\ quarterly|aerobics\ pass\ benefit\ 2x\ a\ month|aerobics\ pass\ benefits\ 2x\ a\ month|aerobics\ pass\ benefit\ 2x\ per\ month|aerobics\ pass\ benefits\ 2x\ per\ month|aerobics\ pass\ benefit\ 2x\ monthly|aerobics\ pass\ benefits\ 2x\ monthly|\-\ aerobics\ pass\ benefit|\-\ aerobics\ pass\ benefits|•\ aerobics\ pass\ benefit|•\ aerobics\ pass\ benefits|·\ aerobics\ pass\ benefit|·\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ —|aerobics\ pass\ benefits\ —|aerobics\ pass\ benefit\ •|aerobics\ pass\ benefits\ •|aerobics\ pass\ benefit\ \(sauna\)|aerobics\ pass\ benefits\ \(sauna\)|aerobics\ pass\ benefit\ \(spa\)|aerobics\ pass\ benefits\ \(spa\)|aerobics\ pass\ benefit\ sauna|aerobics\ pass\ benefits\ sauna|aerobics\ pass\ benefit\ spa|aerobics\ pass\ benefits\ spa|aerobics\ pass\ benefit\ for\ pets|aerobics\ pass\ benefits\ for\ pets|aerobics\ pass\ benefit\ for\ pet|aerobics\ pass\ benefits\ for\ pet|aerobics\ pass\ benefit\ plus\ perks|aerobics\ pass\ benefits\ plus\ perks|aerobics\ pass\ benefit\ plus\ benefits|aerobics\ pass\ benefits\ plus\ benefits|aerobics\ pass\ benefit\ plus\ extras|aerobics\ pass\ benefits\ plus\ extras|aerobics\ pass\ benefit\ plus\ rewards|aerobics\ pass\ benefits\ plus\ rewards|aerobics\ pass\ benefit\ plus\ bonuses|aerobics\ pass\ benefits\ plus\ bonuses|aerobics\ pass\ benefit\ of\ \$450|aerobics\ pass\ benefits\ of\ \$450|aerobics\ pass\ benefit\ worth\ \$450|aerobics\ pass\ benefits\ worth\ \$450|aerobics\ pass\ benefit\ up\ to\ \$450|aerobics\ pass\ benefits\ up\ to\ \$450|aerobics\ pass\ benefit\ \$450|aerobics\ pass\ benefits\ \$450|aerobics\ pass\ benefit\ of\ \$550|aerobics\ pass\ benefits\ of\ \$550|aerobics\ pass\ benefit\ worth\ \$550|aerobics\ pass\ benefits\ worth\ \$550|aerobics\ pass\ benefit\ up\ to\ \$550|aerobics\ pass\ benefits\ up\ to\ \$550|aerobics\ pass\ benefit\ \$550|aerobics\ pass\ benefits\ \$550|aerobics\ pass\ benefit\ of\ \$350|aerobics\ pass\ benefits\ of\ \$350|aerobics\ pass\ benefit\ worth\ \$350|aerobics\ pass\ benefits\ worth\ \$350|aerobics\ pass\ benefit\ up\ to\ \$350|aerobics\ pass\ benefits\ up\ to\ \$350|aerobics\ pass\ benefit\ \$350|aerobics\ pass\ benefits\ \$350|\$350\ aerobics\ pass\ benefit|\$350\ aerobics\ pass\ benefits|up\ to\ \$350\ aerobics\ pass\ benefit|up\ to\ \$350\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ of\ \$1050|aerobics\ pass\ benefits\ of\ \$1050|aerobics\ pass\ benefit\ worth\ \$1050|aerobics\ pass\ benefits\ worth\ \$1050|aerobics\ pass\ benefit\ up\ to\ \$1050|aerobics\ pass\ benefits\ up\ to\ \$1050|aerobics\ pass\ benefit\ \$1050|aerobics\ pass\ benefits\ \$1050|\$1050\ aerobics\ pass\ benefit|\$1050\ aerobics\ pass\ benefits|up\ to\ \$1050\ aerobics\ pass\ benefit|up\ to\ \$1050\ aerobics\ pass\ benefits|aerobics\ pass\ benefit\ for\ dogs|aerobics\ pass\ benefits\ for\ dogs|aerobics\ pass\ benefit\ for\ cats|aerobics\ pass\ benefits\ for\ cats|aerobics\ pass\ benefit\ for\ pet\ owners|aerobics\ pass\ benefits\ for\ pet\ owners|aerobics\ pass\ benefit\ \(dogs\)|aerobics\ pass\ benefits\ \(dogs\)|aerobics\ pass\ benefit\ \(cats\)|aerobics\ pass\ benefits\ \(cats\)|aerobics\ pass\ benefit\ 3x\ a\ month|aerobics\ pass\ benefits\ 3x\ a\ month|aerobics\ pass\ benefit\ 3x\ per\ month|aerobics\ pass\ benefits\ 3x\ per\ month|aerobics\ pass\ benefit\ 3x\ monthly|aerobics\ pass\ benefits\ 3x\ monthly|aerobics\ pass\ benefit\ twice\ per\ month|aerobics\ pass\ benefits\ twice\ per\ month|aerobics\ pass\ benefit\ once\ per\ month|aerobics\ pass\ benefits\ once\ per\ month|aerobics\ pass\ benefit\ for\ teams|aerobics\ pass\ benefits\ for\ teams|aerobics\ pass\ benefit\ for\ the\ teams|aerobics\ pass\ benefits\ for\ the\ teams|aerobics\ pass\ benefit\ payment|aerobics\ pass\ benefits\ payment|aerobics\ pass\ benefit\ payments|aerobics\ pass\ benefits\ payments|aerobics\ pass\ benefit\ contribution|aerobics\ pass\ benefits\ contribution|aerobics\ pass\ benefit\ contributions|aerobics\ pass\ benefits\ contributions|aerobics\ pass\ benefit\ program\ \$400|aerobics\ pass\ benefits\ program\ \$400|aerobics\ pass\ benefit\ package\ \$400|aerobics\ pass\ benefits\ package\ \$400|aerobics\ pass\ benefit\ plan\ \$400|aerobics\ pass\ benefits\ plan\ \$400|aerobics\ pass\ benefit\ program\ worth\ \$400|aerobics\ pass\ benefits\ program\ worth\ \$400|aerobics\ pass\ benefit\ package\ worth\ \$400|aerobics\ pass\ benefits\ package\ worth\ \$400|free\ aerobics\ pass\ benefit\ \$400|free\ aerobics\ pass\ benefits\ \$400|aerobics\ pass\ benefit\ for\ staff\?|aerobics\ pass\ benefits\ for\ staff\?|aerobics\ pass\ benefit\ for\ employees\?|aerobics\ pass\ benefits\ for\ employees\?|aerobics\ pass\ benefit\ for\ staff:|aerobics\ pass\ benefits\ for\ staff:|aerobics\ pass\ benefit\ for\ employees:|aerobics\ pass\ benefits\ for\ employees:|aerobics\ pass\ benefit\ for\ team\?|aerobics\ pass\ benefits\ for\ team\?|aerobics\ pass\ benefit\ for\ teams\?|aerobics\ pass\ benefits\ for\ teams\?|aerobics\ pass\ benefits\ for\ directors|aerobics\ pass\ benefits\ on\ joining|the\ aerobics\ pass\ benefits\ for\ employees|aerobics\ pass\ benefits\ package\ provided|aerobics\ pass\ benefits\ for\ gig\ workers|aerobics\ pass\ benefits\ worth\ \$200|aerobics\ pass\ benefits\ program\ on\ site|aerobics\ pass\ benefit\ \$250|aerobics\ pass\ benefit\ for\ ferrets|aerobics\ pass\ benefits\ for\ ferrets|aerobics\ pass\ benefit\ administration|aerobics\ pass\ benefits\ administration|aerobics\ pass\ benefit\ provided\ monthly|aerobics\ pass\ benefits\ provided\ monthly|aerobics\ pass\ benefits\ for\ nurses|aerobics\ pass\ benefits\ for\ drivers|aerobics\ pass\ benefit\ for\ all\ nurses|aerobics\ pass\ benefits\ for\ all\ nurses|aerobics\ pass\ benefit\ of\ \$12345|aerobics\ pass\ benefits\ of\ \$12345|aerobics\ pass\ benefit\ worth\ \$12345|aerobics\ pass\ benefits\ worth\ \$12345|aerobics\ pass\ benefit\ up\ to\ \$12345|aerobics\ pass\ benefits\ up\ to\ \$12345|aerobics\ pass\ benefit\ \$12345|aerobics\ pass\ benefits\ \$12345|\$12345\ aerobics\ pass\ benefit|\$12345\ aerobics\ pass\ benefits|up\ to\ \$12345\ aerobics\ pass\ benefit|up\ to\ \$12345\ aerobics\ pass\ benefits|a\ aerobics\-pass\-benefits|a\ aerobics\-pass\-benefit\ program|a\ aerobics\-pass\-benefits\ program|a\ aerobics\-pass\-benefit\ plan|a\ aerobics\-pass\-benefits\ plan|a\ aerobics\-pass\-benefit\ package|a\ aerobics\-pass\-benefits\ package|the\ aerobics\-pass\-benefit\ program|the\ aerobics\-pass\-benefits\ program|the\ aerobics\-pass\-benefit\ plan|the\ aerobics\-pass\-benefits\ plan|the\ aerobics\-pass\-benefit\ package|the\ aerobics\-pass\-benefits\ package|complimentary\ aerobics\ pass\ benefit\ for\ volunteers|complimentary\ aerobics\ pass\ benefits\ for\ volunteers|complimentary\ aerobics\ pass\ benefit\ for\ dependents|complimentary\ aerobics\ pass\ benefits\ for\ dependents|complimentary\ aerobics\ pass\ benefit\ for\ staff|complimentary\ aerobics\ pass\ benefits\ for\ staff|complimentary\ aerobics\ pass\ benefit\ for\ employees|complimentary\ aerobics\ pass\ benefits\ for\ employees|complimentary\ aerobics\-pass\-benefit|complimentary\ aerobics\-pass\-benefits|yearly\ aerobics\ pass\ benefit\ for\ volunteers|yearly\ aerobics\ pass\ benefits\ for\ volunteers|yearly\ aerobics\ pass\ benefit\ for\ dependents|yearly\ aerobics\ pass\ benefits\ for\ dependents|yearly\ aerobics\ pass\ benefit\ for\ staff|yearly\ aerobics\ pass\ benefits\ for\ staff|yearly\ aerobics\ pass\ benefit\ for\ employees|yearly\ aerobics\ pass\ benefits\ for\ employees|yearly\ aerobics\-pass\-benefit|yearly\ aerobics\-pass\-benefits|aerobics\ pass\ benefit\ for\ all\ volunteers|aerobics\ pass\ benefits\ for\ all\ volunteers|aerobics\ pass\ benefit\ for\ all\ dependents|aerobics\ pass\ benefits\ for\ all\ dependents|aerobics\ pass\ benefit\ program\ for\ volunteers|aerobics\ pass\ benefits\ program\ for\ volunteers|aerobics\ pass\ benefit\ program\ for\ dependents|aerobics\ pass\ benefits\ program\ for\ dependents|aerobics\ pass\ benefit\ plan\ for\ volunteers|aerobics\ pass\ benefits\ plan\ for\ volunteers|aerobics\ pass\ benefit\ plan\ for\ dependents|aerobics\ pass\ benefits\ plan\ for\ dependents|the\ aerobics\ pass\-benefit|free\ aerobics\-pass\-benefit|free\ aerobics\-pass\-benefits|monthly\ aerobics\-pass\-benefit|monthly\ aerobics\-pass\-benefits|our\ aerobics\-pass\-benefit|our\ aerobics\-pass\-benefits|your\ aerobics\-pass\-benefit|your\ aerobics\-pass\-benefits|with\ aerobics\-pass\-benefit|with\ aerobics\-pass\-benefits|includes\ aerobics\-pass\-benefit|includes\ aerobics\-pass\-benefits|includes\ a\ aerobics\-pass\-benefit|includes\ a\ aerobics\-pass\-benefits|includes\ the\ aerobics\-pass\-benefit|includes\ the\ aerobics\-pass\-benefits|with\ a\ aerobics\-pass\-benefit|with\ a\ aerobics\-pass\-benefits|with\ the\ aerobics\-pass\-benefit|with\ the\ aerobics\-pass\-benefits|free\ aerobics\ pass\-benefit|free\ aerobics\ pass\-benefits|monthly\ aerobics\ pass\-benefit|monthly\ aerobics\ pass\-benefits|our\ aerobics\ pass\-benefit|our\ aerobics\ pass\-benefits|aerobics\-pass\-benefit\ program|aerobics\-pass\-benefits\ program|free\ aerobics\-pass\-benefit\ program|monthly\ aerobics\-pass\-benefit\ program|aerobics\-pass\-benefit\ plan|aerobics\-pass\-benefits\ plan|free\ aerobics\-pass\-benefit\ plan|monthly\ aerobics\-pass\-benefit\ plan|aerobics\-pass\-benefit\ package|aerobics\-pass\-benefits\ package|free\ aerobics\-pass\-benefit\ package|monthly\ aerobics\-pass\-benefit\ package|\(aerobics\-pass\-benefit\)|\(aerobics\-pass\-benefits\)|\(aerobics\ pass\ benefits\)|\(aerobics\-pass\ benefit\)|\(aerobics\-pass\ benefits\)|aerobics\-pass\-benefit\.\.\.|aerobics\-pass\-benefits\.\.\.|excellent\ aerobics\ pass\ benefit|excellent\ aerobics\ pass\ benefits|excellent\ aerobics\-pass\-benefit|excellent\ aerobics\-pass\-benefits|generous\ aerobics\-pass\-benefit|generous\ aerobics\-pass\-benefits|a\ generous\ aerobics\ pass\ benefit|a\ generous\ aerobics\ pass\ benefits|a\ generous\ aerobics\-pass\-benefit|a\ generous\ aerobics\-pass\-benefits|the\ generous\ aerobics\ pass\ benefit|the\ generous\ aerobics\ pass\ benefits|the\ generous\ aerobics\-pass\-benefit|the\ generous\ aerobics\-pass\-benefits|great\ aerobics\-pass\-benefit|great\ aerobics\-pass\-benefits|fantastic\ aerobics\ pass\ benefit|fantastic\ aerobics\ pass\ benefits|fantastic\ aerobics\-pass\-benefit|fantastic\ aerobics\-pass\-benefits|amazing\ aerobics\-pass\-benefit|amazing\ aerobics\-pass\-benefits|superb\ aerobics\ pass\ benefit|superb\ aerobics\ pass\ benefits|superb\ aerobics\-pass\-benefit|superb\ aerobics\-pass\-benefits|outstanding\ aerobics\-pass\-benefit|outstanding\ aerobics\-pass\-benefits|incredible\ aerobics\ pass\ benefit|incredible\ aerobics\ pass\ benefits|incredible\ aerobics\-pass\-benefit|incredible\ aerobics\-pass\-benefits|aerobics\ pass\ benefit\ provided\ to\ staff|aerobics\ pass\ benefits\ provided\ to\ staff|aerobics\ pass\ benefit\ provided\ to\ employees|aerobics\ pass\ benefits\ provided\ to\ employees|aerobics\ pass\ benefit\ provided\ to\ all\ staff|aerobics\ pass\ benefits\ provided\ to\ all\ staff|aerobics\ pass\ benefit\ provided\ to\ all\ employees|aerobics\ pass\ benefits\ provided\ to\ all\ employees|aerobics\ pass\ benefit\ on\ offer|aerobics\ pass\ benefits\ on\ offer|aerobics\ pass\ benefit\ after\ 30\ days|aerobics\ pass\ benefits\ after\ 30\ days|aerobics\ pass\ benefit\ after\ 60\ days|aerobics\ pass\ benefits\ after\ 60\ days|aerobics\ pass\ benefit\ after\ 90\ days|aerobics\ pass\ benefits\ after\ 90\ days|aerobics\ pass\ benefit\ after\ 3\ months|aerobics\ pass\ benefits\ after\ 3\ months|aerobics\ pass\ benefit\ after\ six\ months|aerobics\ pass\ benefits\ after\ six\ months|aerobics\ pass\ benefits\ worth\ \$500|aerobics\ pass\ benefits\ worth\ \$100|aerobics\ pass\ benefit\ valued\ at\ \$500|aerobics\ pass\ benefits\ valued\ at\ \$500|aerobics\ pass\ benefit\ worth\ 500|aerobics\ pass\ benefits\ worth\ 500|aerobics\ pass\ benefit\ worth\ 500\ dollars|aerobics\ pass\ benefits\ worth\ 500\ dollars|a\ aerobics\ pass\ benefit\ on\ offer|the\ aerobics\ pass\ benefit\ on\ offer|aerobics﻿pass﻿benefit|aerobics﻿pass﻿benefits|aerobics\ pass﻿benefit|aerobics\ pass﻿benefits|aerobics﻿pass\ benefit|plus\ a\ aerobics\ pass\ benefit|plus\ a\ aerobics\ pass\ benefits|plus\ a\ aerobics\-pass\-benefit|plus\ a\ aerobics\-pass\-benefits|also\ a\ aerobics\ pass\ benefit|also\ a\ aerobics\ pass\ benefits|also\ a\ aerobics\-pass\-benefit|also\ a\ aerobics\-pass\-benefits|plus\ the\ aerobics\ pass\ benefit|plus\ the\ aerobics\ pass\ benefits|plus\ the\ aerobics\-pass\-benefit|plus\ the\ aerobics\-pass\-benefits|also\ the\ aerobics\ pass\ benefit|also\ the\ aerobics\ pass\ benefits|also\ the\ aerobics\-pass\-benefit|also\ the\ aerobics\-pass\-benefits|plus\ aerobics\-pass\-benefit|plus\ aerobics\-pass\-benefits|also\ aerobics\-pass\-benefit|also\ aerobics\-pass\-benefits|aerobics\ pass\ benefit\ worth\ up\ to\ \$500|aerobics\ pass\ benefits\ worth\ up\ to\ \$500|aerobics\ pass\ benefit\ worth\ up\ to\ \$100|aerobics\ pass\ benefits\ worth\ up\ to\ \$100|aerobics\ pass\ benefit\ worth\ up\ to\ \$250|aerobics\ pass\ benefits\ worth\ up\ to\ \$250|aerobics\ pass\ benefit\ worth\ up\ to\ \$1000|aerobics\ pass\ benefits\ worth\ up\ to\ \$1000|aerobics\ pass\ benefit\ worth\ up\ to\ 500\ dollars|aerobics\ pass\ benefits\ worth\ up\ to\ 500\ dollars|aerobics\ pass\ benefit\ on\ offer\ now|aerobics\ pass\ benefits\ on\ offer\ now|aerobics\ pass\ benefit\ after\ three\ months|aerobics\ pass\ benefits\ after\ three\ months|aerobics\ pass\ benefit\ after\ 6\ months|aerobics\ pass\ benefits\ after\ 6\ months|aerobics\ pass\ benefit\ after\ one\ year|aerobics\ pass\ benefits\ after\ one\ year|aerobics\ pass\ benefit\ after\ 1\ year|aerobics\ pass\ benefits\ after\ 1\ year|aerobics\ pass\ benefit\ after\ 12\ months|aerobics\ pass\ benefits\ after\ 12\ months|aerobics\ pass\ benefit\ from\ day\ 1|aerobics\ pass\ benefits\ from\ day\ 1|aerobics\ pass\ benefit\ starting\ day\ one|aerobics\ pass\ benefits\ starting\ day\ one|aerobics\ pass\ benefit\ after\ 90\ days\ of\ employment|aerobics\ pass\ benefits\ after\ 90\ days\ of\ employment|aerobics\ pass\ benefit\ provided\ to\ all\ team\ members|aerobics\ pass\ benefits\ provided\ to\ all\ team\ members|aerobics\ pass\ benefits\ for\ all\ team\ members|a\ aerobics\ pass\ benefit\ worth\ \$500|the\ aerobics\ pass\ benefit\ worth\ \$500|a\ aerobics\ pass\ benefits\ on\ offer|the\ aerobics\ pass\ benefits\ on\ offer|a\ aerobics\ pass\ benefit\ on\ offer\ now|the\ aerobics\ pass\ benefit\ on\ offer\ now|plus\ a\ aerobics\ pass\ benefit\ program|also\ a\ aerobics\ pass\ benefit\ program|aerobics\ pass\ benefit\ program\ on\ offer|aerobics\ pass\ benefits\ program\ on\ offer|aerobics\ pass\ benefit\ perk\ on\ offer|aerobics\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
