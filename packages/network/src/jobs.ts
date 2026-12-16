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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jive\ credit\ benefit|jive\ credit\ benefit\ program|jive\ credit\ provided\ benefit|jive\ credit\ allowance\ benefit|jive\ credit\ stipend\ benefit|jive\ credit\ coverage\ benefit|jive\ credit\ perk\ benefit\ program|jive\ credit\ access\ benefit\ program|jive\ credit\ benefit\ provided|employee\ jive\ credit\ benefit|jive\ credit\ benefit\ program\ provided|jive\ credit\ benefits|jive\ credit\ benefit\ included|jive\ credit\ benefit\ package|includes\ jive\ credit\ benefit|free\ jive\ credit\ benefit|jive\ credit\ benefit\-program|jive\-credit\ benefit\-program|jive\ credit\ benefit\ plan|jive\ credit\ benefit\ offered|jive\ credit\ benefits\ program|jive\ credit\-benefit|jive\-credit\ benefit|jive\-credit\-benefit|jive\ credit\-benefit\ program|jive\ credit\ benefits\ package|employee\ jive\ credit\ benefits|jive\ credit\ benefits\ included|jive\-credit\ benefits|jive\ credit\ benefits\ plan|jive\ credit\ benefits\ offered|includes\ jive\ credit\ benefits|free\ jive\ credit\ benefits|a\ jive\ credit\ benefit|the\ jive\ credit\ benefit|\(jive\ credit\ benefit\)|jive\ credit\ benefit\?|jive\ credit\ benefit:|jive\ credit\ benefits\ program\ provided|jive–credit\ benefit|a\ jive\ credit\ benefits|the\ jive\ credit\ benefits|free\ jive\ credit\ benefits\ program|includes\ jive\ credit\ benefit\ program|free\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ available|jive\ credit\ benefits\ available|employee\ jive\ credit\ benefits\ program|our\ jive\ credit\ benefit|with\ jive\ credit\ benefit|jive\ credit–benefit|jive\ credit\ benefit\ for\ employees|jive\ credit\ benefits\ for\ employees|jive\ credit\ benefit\ for\ all\ employees|jive\ credit\ benefits\ for\ all\ employees|jive\ credit\ benefit\ for\ staff|jive\ credit\ benefits\ for\ staff|jive\ credit\ benefit\ for\ all\ staff|jive\ credit\ benefits\ for\ all\ staff|jive—credit\ benefit|jive\ credit—benefit|jive—credit\ benefits|jive\ credit—benefits|jive–credit\ benefits|jive\ credit–benefits|jive\ credit\-benefits|jive\-credit\-benefits|jive\ credit\-benefits\ program|jive\-credit\ benefits\ program|jive\-credit\ benefit\ program|jive\-credit\ benefit\ plan|jive\-credit\ benefits\ plan|jive\ credit\ benefit\ programs|jive\ credit\ benefits\ programs|jive\ credit\ benefits\-program|jive–credit\ benefit\ program|jive—credit\ benefit\ program|a\ jive\ credit\ benefit\ program|the\ jive\ credit\ benefit\ program|a\ jive\ credit\ benefits\ program|jive–credit–benefit|jive–credit–benefits|jive—credit—benefit|jive\ credit\ benefit\ for\ team|jive\ credit\ benefits\ for\ team|jive\ credit\ benefit\ for\ the\ team|jive\ credit\ benefits\ for\ the\ team|including\ jive\ credit\ benefit|including\ jive\ credit\ benefits|includes\ a\ jive\ credit\ benefit|includes\ the\ jive\ credit\ benefit|including\ a\ jive\ credit\ benefit|including\ the\ jive\ credit\ benefit|your\ jive\ credit\ benefit|jive\ credit\ benefit\ packages|jive\ credit\ benefit\ plans|jive\ credit\ benefits\ packages|jive\ credit\ benefits\ plans|jive\ credit\ benefit\ for\ everyone|jive\ credit\ benefits\ for\ everyone|jive\ credit\ benefit\ for\ members|jive\ credit\ benefit\ for\ workers|jive—credit—benefits|jive\ credit\ benefit\ for\ team\ members|jive\ credit\ benefits\ for\ team\ members|jive\ credit\ benefit\ for\ the\ team\ members|jive\ credit\ benefit\ for\ all\ team\ members|jive\ credit\ benefit\ for\ colleagues|jive\ credit\ benefits\ for\ colleagues|jive\ credit\ benefit\ for\ teammates|jive\ credit\ benefits\ for\ teammates|jive\ credit\ benefits\ for\ workers|jive\ credit\ benefit\ for\ all\ workers|jive\ credit\ benefit\ for\ personnel|jive\ credit\ benefits\ for\ personnel|jive\ credit\ benefits\ for\ all\ workers|jive\ credit\ benefit\ for\ all\ colleagues|jive\ credit\ benefits\ for\ all\ colleagues|jive\ credit\ benefit\ for\ all\ teammates|jive\ credit\ benefits\ for\ all\ teammates|jive\ credit\ benefit\ for\ all\ personnel|jive\ credit\ benefits\ for\ all\ personnel|jive\ credit\ benefits\ for\ all\ members|jive\ credit\ benefit\ for\ all\ members|jive\ credit\ benefit\ program\ for\ employees|jive\ credit\ benefits\ program\ for\ employees|jive\ credit\ benefit\ plan\ for\ staff|jive\ credit\ benefits\ plan\ for\ staff|jive\ credit\ benefit\ program\ for\ staff|jive\ credit\ benefit\ plan\ for\ employees|jive\ credit\ benefits\ program\ for\ staff|jive\ credit\ benefits\ plan\ for\ employees|jive\ credit\ benefit\ for\ our\ staff|jive\ credit\ benefits\ for\ our\ staff|jive\ credit\ benefit\ for\ our\ team|jive\ credit\ benefits\ for\ our\ team|jive\ credit\ benefit\ for\ our\ employees|employee\ jive\ credit\ benefit\ program|employee\ jive\ credit\ benefit\ plan|employees\ jive\ credit\ benefit\ program|staff\ jive\ credit\ benefit\ program|monthly\ jive\ credit\ benefit|monthly\ jive\ credit\ benefits|monthly\ jive\ credit\ benefit\ program|monthly\ jive\ credit\ benefits\ program|monthly\ jive\ credit\ benefit\ plan|monthly\ jive\ credit\ benefits\ plan|free\ jive\ credit\ benefit\ plan|free\ jive\ credit\ benefits\ plan|jive\ credit\ benefit\ plan\ provided|jive\ credit\ benefits\ plan\ provided|jive\ credit\ benefit\ package\ provided|our\ jive\ credit\ benefits|jive\-credit\ benefit\ for\ staff|jive\-credit\ benefits\ for\ staff|jive\-credit\ benefit\ for\ employees|jive\-credit\ benefit\ for\ team|jive\-credit\ benefit\ for\ all\ employees|jive\-credit\ benefit\ for\ all\ staff|jive\ credit\ benefit\ for\ contractors|jive\ credit\ benefits\ for\ contractors|jive\ credit\ benefit\ scheme|jive\ credit\ benefits\ scheme|a\ jive\-credit\-benefit|a\ jive\-credit\ benefit|a\ jive\ credit\-benefit|the\ jive\-credit\-benefit|the\ jive\-credit\ benefits|the\ jive\ credit\-benefits|the\ jive\-credit\-benefits|jive\-credit\ benefits\ programs|jive\-credit\-benefits\ programs|jive\ credit\-benefits\ programs|annual\ jive\ credit\ benefit|annual\ jive\ credit\ benefits|annual\ jive\ credit\ benefit\ program|annual\ jive\ credit\ benefit\ plan|jive\ credit\ benefit\ for\ interns|jive\ credit\ benefits\ for\ interns|jive\ credit\ benefit\ program\ for\ interns|generous\ jive\ credit\ benefit|generous\ jive\ credit\ benefits|jive\ credit\ benefit\ for\ you|jive\ credit\ benefits\ for\ you|with\ a\ jive\ credit\ benefit|with\ a\ jive\ credit\ benefits|jive\ credit\ benefit\ program\ for\ team|jive\ credit\ benefits\ program\ for\ team|jive\ credit\ benefit\ plan\ for\ team|jive\ credit\ benefits\ plan\ for\ team|jive\ credit\ benefit\ program\ for\ the\ team|jive\ credit\ benefit\ plan\ for\ the\ team|jive\ credit\ benefit\ program\ for\ our\ team|jive\ credit\ benefit\ plan\ for\ our\ team|jive\ credit\ benefit\ package\ for\ team|jive\ credit\ benefits\ package\ for\ team|jive\ credit\ benefit\ programs\ for\ team|jive\ credit\ benefit\ plans\ for\ team|jive\ credit\ benefit\ for\ new\ hires|jive\ credit\ benefits\ for\ new\ hires|jive\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jive\ credit\ benefit|quarterly\ jive\ credit\ benefits|quarterly\ jive\ credit\ benefit\ program|quarterly\ jive\ credit\ benefit\ plan|jive\ credits\ benefit|jive\ credits\ benefits|jive\ credit\ benefit\ monthly|jive\ credit\ benefits\ monthly|wellness\ jive\ credit\ benefit|jive\ credit\ benefit\.\.\.|jive\ credit\ benefit\ program\ for\ all\ employees|jive\ credit\ benefit\ plan\ for\ all\ staff|jive\ credit\ benefit\ package\ for\ employees|jive\ credit\ benefit\ program\ for\ contractors|jive\ credit\ benefit\ scheme\ for\ employees|jive\ credit\ benefit\ available\ for\ employees|jive\ credit\ benefit\ included\ for\ staff|jive\ credit\ benefit\ stipend|jive\ credit\ benefit\ of\ \$100|jive\ credit\ benefits\ program\ for\ all\ employees|jive\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jive\ credit\ benefit|free\ monthly\ jive\ credit\ benefits|monthly\ free\ jive\ credit\ benefit|free\ weekly\ jive\ credit\ benefit|free\ annual\ jive\ credit\ benefit|free\ quarterly\ jive\ credit\ benefit|weekly\ jive\ credit\ benefit|weekly\ jive\ credit\ benefits|daily\ jive\ credit\ benefit|daily\ jive\ credit\ benefits|generous\ jive\ credit\ benefit\ program|generous\ jive\ credit\ benefits\ program|generous\ jive\ credit\ benefit\ plan|generous\ jive\ credit\ benefit\ package|monthly\ jive\ credit\ benefit\ package|monthly\ jive\ credit\ benefits\ package|annual\ jive\ credit\ benefit\ package|quarterly\ jive\ credit\ benefit\ package|weekly\ jive\ credit\ benefit\ package|monthly\ jive\ credit\ stipend\ benefit|jive\ credit\ benefit\ entitlement|jive\ credit\ benefits\ entitlement|jive\ credit\ benefit\ offer|jive\ credit\ benefits\ offer|jive\ credit\ benefit\ perk|jive\ credit\ benefits\ perk|jive\ credit\ benefit\ available\ for\ staff|jive\ credit\ benefit\ \(included\)|jive\ credit\ benefits\ \(included\)|free\ jive\ credit\ benefit\ for\ staff|free\ jive\ credit\ benefits\ for\ staff|free\ jive\ credit\ benefit\ for\ employees|free\ jive\ credit\ benefits\ for\ employees|free\ jive\ credit\ benefit\ for\ team|free\ jive\ credit\ benefit\ for\ all\ staff|free\ jive\ credit\ benefit\ for\ our\ staff|free\ jive\ credit\ benefit\ for\ our\ team|our\ jive\ credit\ benefit\ program|our\ jive\ credit\ benefits\ program|our\ jive\ credit\ benefit\ plan|our\ jive\ credit\ benefits\ plan|our\ jive\ credit\ benefit\ package|our\ jive\ credit\ benefits\ package|your\ jive\ credit\ benefit\ program|your\ jive\ credit\ benefit\ plan|jive\ credit\ benefit\ for\ remote\ staff|jive\ credit\ benefits\ for\ remote\ staff|jive\ credit\ benefit\ for\ remote\ employees|jive\ credit\ benefits\ for\ remote\ employees|jive\ credit\ benefit\ for\ remote\ team|jive\ credit\ benefit\ for\ remote\ workers|jive\ credit\ benefit\ for\ remote\ team\ members|remote\ jive\ credit\ benefit|remote\ jive\ credit\ benefits|remote\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ for\ hybrid\ staff|jive\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jive\ credit\ benefit|jive\ credit\ benefit\ for\ on\-site\ staff|staff\ jive\ credit\ benefit|staff\ jive\ credit\ benefits|jive\ credit\ benefit\ schemes|jive\ credit\ benefits\ schemes|jive\ credit\ benefit\ of\ \$50|jive\ credit\ benefits\ of\ \$50|jive\ credit\ benefit\ of\ \$25|jive\ credit\ benefit\ of\ \$200|monthly\ free\ jive\ credit\ benefits|free\ monthly\ jive\ credit\ benefit\ program|with\ jive\ credit\ benefits|with\ the\ jive\ credit\ benefit|with\ the\ jive\ credit\ benefits|our\ jive\ credit\ benefit\ for\ staff|our\ jive\ credit\ benefits\ for\ staff|our\ jive\ credit\ benefit\ for\ employees|our\ jive\ credit\ benefit\ for\ team|your\ jive\ credit\ benefit\ for\ staff|jive\ credit\ benefits\ provided|jive\ credit\ benefit\ provided\ for\ staff|weekly\ jive\ credit\ benefit\ program|weekly\ jive\ credit\ benefits\ program|weekly\ jive\ credit\ benefit\ plan|daily\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ for\ part\-timers|jive\ credit\ benefits\ for\ part\-timers|jive\ credit\ benefit\ for\ part\-time\ staff|jive\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jive\ credit\ benefit|complimentary\ jive\ credit\ benefits|jive\ credit\ benefit\ for\ vendors|jive\ credit\ benefits\ for\ vendors|jive\ credit\ benefit\ onsite|jive\ credit\ benefits\ onsite|jive\ credit\ benefit\ on\-site|jive\ credit\ benefit\ for\ seasonal\ staff|jive\ credit\ benefits\ for\ seasonal\ staff|jive\ credit\ benefit\ for\ temporary\ staff|jive\ credit\ benefits\ for\ temporary\ staff|jive\ credit\ benefit\ for\ contract\ staff|jive\ credit\ benefits\ for\ contract\ staff|jive\ credit\ benefits\ for\ on\-site\ staff|jive\ credit\ benefits\ for\ on\-site\ employees|jive\ credit\ benefits\ for\ hybrid\ staff|jive\ credit\ benefits\ for\ hybrid\ employees|jive\ credit\ benefit\ for\ hybrid\ team|jive\ credit\ benefits\ for\ hybrid\ team|jive\ credit\ benefits\ for\ remote\ workers|jive\ credit\ benefit\ for\ on\-site\ team|jive\ credit\ benefits\ for\ on\-site\ team|jive\ credit\ benefit\ for\ on\-site\ workers|jive\ credit\ benefits\ for\ on\-site\ workers|jive\ credit\ benefit\ included\ for\ everyone|jive\ credit\ benefits\ included\ for\ everyone|jive\ credit\ benefit\ \(free\)|jive\ credit\ benefits\ \(free\)|jive\ credit\ benefit\ for\ seasonal\ employees|jive\ credit\ benefit\ for\ temporary\ employees|seasonal\ jive\ credit\ benefit|temporary\ jive\ credit\ benefit|jive\ credit\ benefit\ for\ seasonal\ workers|jive\ credit\ benefits\ for\ seasonal\ workers|jive\ credit\ benefit\ for\ contract\ workers|jive\ credit\ benefits\ for\ contract\ workers|jive\ credit\ benefit\ for\ hybrid\ workers|jive\ credit\ benefits\ for\ hybrid\ workers|jive\ credit\ benefit\ options|jive\ credit\ benefits\ options|jive\ credit\ benefit\ option|jive\ credit\ benefit\ for\ volunteers|jive\ credit\ benefits\ for\ volunteers|jive\ credit\ benefits\?|jive\ credit\ benefits:|jive\ credit\ benefits\.|jive\ credit\ benefits!|jive\ credit\ benefits\)|jive\ credit\ benefit\ included\ for\ all|employees\ jive\ credit\ benefit|employees\ jive\ credit\ benefits|a\ jive\ credit\ benefit\ for\ employees|a\ jive\ credit\ benefit\ for\ staff|the\ jive\ credit\ benefit\ for\ employees|the\ jive\ credit\ benefit\ for\ staff|jive\ credit\ benefit\ for\ the\ whole\ team|jive\ credit\ benefits\ for\ the\ whole\ team|jive\ credit\ benefit\ for\ everybody|jive\ credit\ benefits\ for\ everybody|paid\ jive\ credit\ benefit|paid\ jive\ credit\ benefits|jive\ credit\ benefit\ reimbursement|jive\ credit\ benefits\ reimbursement|jive\ credit\ benefit\ for\ new\ staff|jive\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jive\ credit\ benefit|includes\ generous\ jive\ credit\ benefit|jive\ credit\ benefit\ for\ new\ employees|jive\ credit\ benefits\ for\ new\ employees|jive\ credit\ benefit\ for\ all|jive\ credit\ benefits\ for\ all|jive\ credit\ benefit\ for\ the\ staff|jive\ credit\ benefits\ for\ the\ staff|jive\ credit\ benefit\ for\ the\ employees|jive\ credit\ benefits\ for\ the\ employees|jive\ credit\ benefit\ for\ people|jive\ credit\ benefits\ for\ people|jive\ credit\ benefit\ for\ the\ office|jive\ credit\ benefits\ for\ the\ office|offers\ jive\ credit\ benefit|offers\ jive\ credit\ benefits|jive\ credit\ benefit\ at\ no\ cost|jive\ credit\ benefits\ at\ no\ cost|jive\ credit\ benefit\ annually|jive\ credit\ benefits\ annually|jive\ credit\ benefit\ yearly|jive\ credit\ benefits\ yearly|jive\ credit\ benefit\ for\ staff\ members|jive\ credit\ benefits\ for\ staff\ members|jive\ credit\ benefit\ of\ \$75|jive\ credit\ benefit\ of\ \$150|jive\ credit\ benefit\ of\ \$1000|yearly\ jive\ credit\ benefit|yearly\ jive\ credit\ benefits|we\ offer\ a\ jive\ credit\ benefit|we\ offer\ jive\ credit\ benefit|jive\ credit\ benefit\ applies|jive\ credit\ benefits\ apply|jive\ credit\ benefit\ eligibility|jive\ credit\ benefits\ eligibility|jive\ credit\ benefit\ for\ freelancers|jive\ credit\ benefits\ for\ freelancers|jive\ credit\ benefit\ for\ gig\ workers|jive\ credit\ benefit\ for\ shift\ workers|jive\ credit\ benefit\ for\ night\ staff|jive\ credit\ benefit\ for\ weekend\ staff|jive\ credit\ benefit\ for\ hourly\ staff|jive\ credit\ benefit\ for\ managers|jive\ credit\ benefit\ for\ directors|jive\ credit\ benefit\ for\ drivers|jive\ credit\ benefit\ for\ nurses|jive\ credit\ benefit\ for\ trainees|jive\ credit\ benefit\ for\ part\-time\ workers|jive\ credit\ benefits\ for\ part\-time\ workers|jive\ credit\ benefit\ for\ full\-time\ workers|jive\ credit\ benefits\ for\ full\-time\ workers|jive\ credit\ benefit\ for\ our\ contractors|jive\ credit\ benefits\ for\ our\ contractors|jive\ credit\ benefit\ of\ \$250|jive\ credit\ benefit\ of\ \$300|jive\ credit\ benefit\ worth\ \$100|jive\ credit\ benefit\ worth\ \$500|jive\ credit\ benefit\ up\ to\ \$100|jive\ credit\ benefits\ up\ to\ \$100|jive\ credit\ benefit\ \(monthly\)|jive\ credit\ benefits\ \(monthly\)|jive\ credit\ benefit\ \(remote\)|jive\ credit\ benefit\ \(for\ employees\)|jive\ credit\ benefit\ subsidy|jive\ credit\ benefit\ discount|jive\ credit\ benefit\ voucher|subsidized\ jive\ credit\ benefit|subsidized\ jive\ credit\ benefits|company\ jive\ credit\ benefit|company\ jive\ credit\ benefits|jive\ credit\ benefit\ –\ program|jive\ credit\ benefit\ –\ included|jive\ credit\ benefit!!|jive\ credit\ benefits!!|jive\ credit\ benefit!\?|jive\ credit\ benefit\ for\ students|jive\ credit\ benefits\ for\ students|jive\ credit\ benefit\ for\ learners|jive\ credit\ benefits\ for\ learners|jive\ credit\ benefit\ for\ pupils|jive\ credit\ benefit\ for\ teachers|jive\ credit\ benefit\ for\ parents|jive\ credit\ benefit\ for\ graduates|jive\ credit\ benefit\ for\ alumni|jive\ credit\ benefit\ for\ a\ student|student\ jive\ credit\ benefit|student\ jive\ credit\ benefits|jive\ credit\ benefit\ credit|jive\ credit\ benefits\ credit|jive\ credit\ benefit\ credits|jive\ credit\ benefit\ worth\ \$250|jive\ credit\ benefits\ worth\ \$250|jive\ credit\ benefit\ worth\ \$50|jive\ credit\ benefit\ worth\ \$200|jive\ credit\ benefit\ worth\ \$75|jive\ credit\ benefit\ worth\ \$150|jive\ credit\ benefit\ of\ \$500|jive\ credit\ benefits\ of\ \$500|jive\ credit\ benefit\ up\ to\ \$250|jive\ credit\ benefits\ up\ to\ \$250|jive\ credit\ benefit\ allowance|jive\ credit\ benefits\ allowance|jive\ credit\ benefit\ cashback|jive\ credit\ benefit\ rebate|jive\ credit\ benefit\ refund|jive\ credit\ benefit\-programs|jive\ credit\ benefits\-programs|jive\ credit\ benefit\-plans|jive\ credit\ benefit\-packages|jive\ credit\ benefit–program|jive\ credit\ benefit–programs|jive\ credit\ benefit–plan|jive\ credit\ benefit–plans|jive\ credit\ benefit–package|jive\ credit\ benefit–packages|jive\ credit\ benefits–program|jive\ credit\ benefits–programs|jive\ credit\ benefit—program|jive\ credit\ benefit—programs|jive\ credit\ benefit—plan|jive\ credit\ benefit—package|jive\ credit\ benefit\ \(staff\)|jive\ credit\ benefits\ \(staff\)|jive\ credit\ benefit\ \(employees\)|jive\ credit\ benefit\ \(team\)|jive\ credit\ benefit\ \(all\ staff\)|jive\ credit\ benefit\ \(everyone\)|jive\ credit\ benefit\ \(for\ staff\)|no\ jive\ credit\ benefit|no\ jive\ credit\ benefits|jive\ credit\ benefit\ policy|jive\ credit\ benefits\ policy|jive\ credit\ benefit\ policies|jive\ credit\ benefits–plan|jive\ credit\ benefits–plans|jive\ credit\ benefits–package|jive\ credit\ benefits–packages|jive\ credit\ benefits—program|jive\ credit\ benefits—programs|jive\ credit\ benefits—plan|jive\ credit\ benefits—plans|jive\ credit\ benefits—package|jive\ credit\ benefits—packages|jive\ credit\ benefit—plans|jive\ credit\ benefit—packages|jive\ credit\ benefit\-perk|jive\ credit\ benefit\-perks|jive\ credit\ benefits\-perk|jive\ credit\ benefit\-scheme|jive\ credit\ benefit\-schemes|jive\ credit\ benefit\-option|jive\ credit\ benefit\-options|jive\ credit\ benefit\-policy|jive\ credit\ benefit\-policies|jive\ credit\ benefit\-entitlement|jive\ credit\ benefit\-reimbursement|jive\ credit\ benefit\-stipend|jive\ credit\ benefit\-allowance|a\ jive\ credit\ benefit\ plan|a\ jive\ credit\ benefit\ plans|a\ jive\ credit\ benefit\ package|a\ jive\ credit\ benefit\ packages|a\ jive\ credit\ benefits\ plan|a\ jive\ credit\ benefits\ package|a\ jive\ credit\ benefit\ perk|a\ jive\ credit\ benefit\ scheme|a\ jive\ credit\ benefit\ policy|the\ jive\ credit\ benefit\ plan|the\ jive\ credit\ benefit\ package|the\ jive\ credit\ benefits\ plan|the\ jive\ credit\ benefits\ package|the\ jive\ credit\ benefit\ perk|the\ jive\ credit\ benefit\ scheme|jive\ credit\ benefit\ today|jive\ credit\ benefits\ today|jive\ credit\ benefit\ now|jive\ credit\ benefits\ now|jive\ credit\ benefit\ plan\ today|jive\ credit\ benefit\ program\ today|jive\ credit\ benefit\ of\ \$400|jive\ credit\ benefits\ of\ \$400|jive\ credit\ benefit\ worth\ \$400|jive\ credit\ benefits\ worth\ \$400|jive\ credit\ benefit\ up\ to\ \$400|jive\ credit\ benefits\ up\ to\ \$400|jive\ credit\ benefit\ of\ \$600|jive\ credit\ benefits\ of\ \$600|jive\ credit\ benefit\ worth\ \$600|jive\ credit\ benefits\ worth\ \$600|jive\ credit\ benefit\ up\ to\ \$600|jive\ credit\ benefits\ up\ to\ \$600|jive\ credit\ benefit\ of\ \$800|jive\ credit\ benefits\ of\ \$800|jive\ credit\ benefit\ worth\ \$800|jive\ credit\ benefits\ worth\ \$800|jive\ credit\ benefit\ up\ to\ \$800|jive\ credit\ benefits\ up\ to\ \$800|jive\ credit\ benefit\ for\ dads|jive\ credit\ benefits\ for\ dads|jive\ credit\ benefit\ for\ fathers|jive\ credit\ benefits\ for\ fathers|jive\ credit\ benefits\ for\ parents|jive\ credit\ benefit\ for\ crew|jive\ credit\ benefits\ for\ crew|jive\ credit\ benefit\ for\ aides|jive\ credit\ benefits\ for\ aides|jive\ credit\ benefit\ for\ temps|jive\ credit\ benefits\ for\ temps|jive\ credit\ benefit\ for\ helpers|jive\ credit\ benefits\ for\ helpers|jive\ credit\ benefit\ for\ apprentices|jive\ credit\ benefits\ for\ apprentices|jive\ credit\ benefit\ for\ applicants|jive\ credit\ benefits\ for\ applicants|jive\ credit\ benefit\ for\ candidates|jive\ credit\ benefits\ for\ candidates|jive\ credit\ benefit\ for\ executives|jive\ credit\ benefits\ for\ executives|jive\ credit\ benefit\ bonus|jive\ credit\ benefits\ bonus|jive\ credit\ benefit\ grant|jive\ credit\ benefits\ grant|jive\ credit\ benefit\ points|jive\ credit\ benefits\ points|jive\ credit\ benefit\ reward|jive\ credit\ benefits\ reward|jive\ credit\ benefit\ coverage|jive\ credit\ benefits\ coverage|jive\ credit\ benefit\ fund|jive\ credit\ benefits\ fund|jive\ credit\ benefit\ support|jive\ credit\ benefits\ support|additional\ jive\ credit\ benefit|additional\ jive\ credit\ benefits|extra\ jive\ credit\ benefit|extra\ jive\ credit\ benefits|jive\ credit\ benefit\ \$400|jive\ credit\ benefits\ \$400|jive\ credit\ benefit\ \$600|jive\ credit\ benefits\ \$600|jive\ credit\ benefit\ \$800|jive\ credit\ benefits\ \$800|jive\ credit\ benefit\ \$900|jive\ credit\ benefits\ \$900|jive\ credit\ benefit\ of\ \$900|jive\ credit\ benefits\ of\ \$900|jive\ credit\ benefit\ worth\ \$900|jive\ credit\ benefits\ worth\ \$900|jive\ credit\ benefit\ up\ to\ \$900|jive\ credit\ benefits\ up\ to\ \$900|jive\ credit\ benefit\ for\ moms|jive\ credit\ benefits\ for\ moms|jive\ credit\ benefit\ for\ mothers|jive\ credit\ benefits\ for\ mothers|jive\ credit\ benefit\ for\ kids|jive\ credit\ benefits\ for\ kids|jive\ credit\ benefit\ for\ children|jive\ credit\ benefits\ for\ children|jive\ credit\ benefit\ for\ seniors|jive\ credit\ benefits\ for\ seniors|jive\ credit\ benefit\ for\ retirees|jive\ credit\ benefits\ for\ retirees|jive\ credit\ benefit\ for\ veterans|jive\ credit\ benefits\ for\ veterans|jive\ credit\ benefit\ for\ spouses|jive\ credit\ benefits\ for\ spouses|jive\ credit\ benefit\ for\ partners|jive\ credit\ benefits\ for\ partners|jive\ credit\ benefit\ for\ families|jive\ credit\ benefits\ for\ families|jive\ credit\ benefit\ for\ dependents|jive\ credit\ benefits\ for\ dependents|jive\ credit\ benefit\ card|jive\ credit\ benefits\ card|jive\ credit\ benefit\ pass|jive\ credit\ benefits\ pass|jive\ credit\ benefit\ access|jive\ credit\ benefits\ access|jive\ credit\ benefit\ entry|jive\ credit\ benefits\ entry|jive\ credit\ benefit\ \$1000|jive\ credit\ benefits\ \$1000|jive\ credit\ benefit\ worth\ \$1000|jive\ credit\ benefits\ worth\ \$1000|jive\ credit\ benefit\ up\ to\ \$1000|jive\ credit\ benefits\ up\ to\ \$1000|jive\ credit\ benefit\ \$125|jive\ credit\ benefits\ \$125|jive\ credit\ benefit\ \$175|jive\ credit\ benefits\ \$175|jive\ credit\ benefit\ for\ grandparents|jive\ credit\ benefits\ for\ grandparents|jive\ credit\ benefit\ for\ toddlers|jive\ credit\ benefits\ for\ toddlers|jive\ credit\ benefit\ for\ infants|jive\ credit\ benefits\ for\ infants|jive\ credit\ benefit\ for\ babies|jive\ credit\ benefits\ for\ babies|jive\ credit\ benefit\ for\ teens|jive\ credit\ benefits\ for\ teens|jive\ credit\ benefit\ for\ teenagers|jive\ credit\ benefits\ for\ teenagers|jive\ credit\ benefit\ for\ adults|jive\ credit\ benefits\ for\ adults|jive\ credit\ benefit\ for\ women|jive\ credit\ benefits\ for\ women|jive\ credit\ benefit\ for\ men|jive\ credit\ benefits\ for\ men|jive\ credit\ benefit\ for\ girls|jive\ credit\ benefits\ for\ girls|jive\ credit\ benefit\ for\ boys|jive\ credit\ benefits\ for\ boys|jive\ credit\ benefit\ ticket|jive\ credit\ benefits\ ticket|jive\ credit\ benefits\ voucher|jive\ credit\ benefit\ membership|jive\ credit\ benefits\ membership|jive\ credit\ benefit\ subscription|jive\ credit\ benefits\ subscription|jive\ credit\ benefit\ \$1500|jive\ credit\ benefits\ \$1500|jive\ credit\ benefit\ worth\ \$1500|jive\ credit\ benefits\ worth\ \$1500|jive\ credit\ benefit\ up\ to\ \$1500|jive\ credit\ benefits\ up\ to\ \$1500|jive\ credit\ benefit\ \$225|jive\ credit\ benefits\ \$225|jive\ credit\ benefit\ \$275|jive\ credit\ benefits\ \$275|jive\ credit\ benefit\ is\ included|jive\ credit\ benefits\ are\ included|jive\ credit\ benefit\ is\ provided|jive\ credit\ benefits\ are\ provided|jive\ credit\ benefit\ \-\ included|jive\ credit\ benefits\ \-\ included|jive\ credit\ benefit\ \-\ provided|jive\ credit\ benefits\ \-\ provided|a\ monthly\ jive\ credit\ benefit|a\ monthly\ jive\ credit\ benefits|the\ monthly\ jive\ credit\ benefit|jive\ credit\ benefit\ per\ month|jive\ credit\ benefits\ per\ month|jive\ credit\ benefit\ per\ year|jive\ credit\ benefits\ per\ year|jive\ credit\ benefit\ \(worth\ \$100\)|jive\ credit\ benefits\ \(worth\ \$100\)|jive\ credit\ benefit\ \&\ more|jive\ credit\ benefits\ \&\ more|jive\ credit\ benefit\ from\ day\ one|jive\ credit\ benefits\ from\ day\ one|jive\ credit\ benefit\ for\ every\ employee|jive\ credit\ benefits\ for\ every\ employee|jive\ credit\ benefit\ for\ each\ employee|jive\ credit\ benefits\ for\ each\ employee|jive\ credit\ benefit\ for\ every\ worker|jive\ credit\ benefits\ for\ every\ worker|jive\ credit\ benefit\ for\ each\ worker|jive\ credit\ benefits\ for\ each\ worker|jive\ credit\ benefit\ for\ employee|jive\ credit\ benefits\ for\ employee|jive\ credit\ benefit\ for\ worker|jive\ credit\ benefits\ for\ worker|jive\ credit\ benefit\ for\ all\ the\ staff|jive\ credit\ benefits\ for\ all\ the\ staff|jive\ credit\ benefit\ for\ all\ the\ employees|jive\ credit\ benefits\ for\ all\ the\ employees|jive\ credit\ benefit\ perks|jive\ credit\ benefits\ perks|jive\ credit\ benefit\ weekly|jive\ credit\ benefits\ weekly|jive\ credit\ benefit\ \$700|jive\ credit\ benefits\ \$700|jive\ credit\ benefit\ \$500|jive\ credit\ benefits\ \$500|jive\ credit\ benefit\ worth\ \$950|jive\ credit\ benefits\ worth\ \$950|jive\ credit\ benefit\ worth\ \$700|jive\ credit\ benefits\ worth\ \$700|jive\ credit\ benefit\ up\ to\ \$700|jive\ credit\ benefits\ up\ to\ \$700|jive\ credit\ benefit\ for\ sons|jive\ credit\ benefits\ for\ sons|jive\ credit\ benefit\ for\ daughters|jive\ credit\ benefits\ for\ daughters|jive\ credit\ benefit\ for\ siblings|jive\ credit\ benefits\ for\ siblings|jive\ credit\ benefit\ for\ brothers|jive\ credit\ benefits\ for\ brothers|jive\ credit\ benefit\ for\ sisters|jive\ credit\ benefits\ for\ sisters|jive\ credit\ benefit\ for\ husbands|jive\ credit\ benefits\ for\ husbands|jive\ credit\ benefit\ for\ wives|jive\ credit\ benefits\ for\ wives|jive\ credit\ benefit\ for\ grandchildren|jive\ credit\ benefits\ for\ grandchildren|jive\ credit\ benefit\ for\ nieces|jive\ credit\ benefits\ for\ nieces|jive\ credit\ benefit\ for\ nephews|jive\ credit\ benefits\ for\ nephews|jive\ credit\ benefit\ for\ uncles|jive\ credit\ benefits\ for\ uncles|jive\ credit\ benefit\ for\ aunts|jive\ credit\ benefits\ for\ aunts|jive\ credit\ benefit\ for\ cousins|jive\ credit\ benefits\ for\ cousins|jive\ credit\ benefit\ wallet|jive\ credit\ benefits\ wallet|jive\ credit\ benefit\ gift|jive\ credit\ benefits\ gift|jive\ credit\ benefit\ coupon|jive\ credit\ benefits\ coupon|jive\ credit\ benefit\ deal|jive\ credit\ benefits\ deal|jive\ credit\ benefit\ credit\ card|jive\ credit\ benefits\ credit\ card|jive\ credit\ benefit\ gift\ card|jive\ credit\ benefits\ gift\ card|jive\ credit\ benefit\ \$2000|jive\ credit\ benefits\ \$2000|jive\ credit\ benefit\ worth\ \$2000|jive\ credit\ benefits\ worth\ \$2000|jive\ credit\ benefit\ up\ to\ \$2000|jive\ credit\ benefits\ up\ to\ \$2000|jive\ credit\ benefit\ \$325|jive\ credit\ benefits\ \$325|jive\ credit\ benefit\ \$375|jive\ credit\ benefits\ \$375|jive\ credit\ benefit…|jive\ credit\ benefits…|jive\ credit\ benefit\ …|jive\ credit\ benefits\ …|jive\ credit\ benefit\-|jive\ credit\ benefits\-|jive\ credit\ benefit\ \-|jive\ credit\ benefits\ \-|jive\ credit\ benefit–|jive\ credit\ benefits–|jive\ credit\ benefit—|jive\ credit\ benefits—|jive\ credit\ benefit\ wallet\ for\ employees|jive\ credit\ benefits\ wallet\ for\ employees|jive\ credit\ benefit\ wallet\ for\ staff|jive\ credit\ benefits\ wallet\ for\ staff|jive\ credit\ benefit\ for\ in\-laws|jive\ credit\ benefits\ for\ in\-laws|jive\ credit\ benefit\ for\ stepchildren|jive\ credit\ benefits\ for\ stepchildren|jive\ credit\ benefit\ for\ stepkids|jive\ credit\ benefits\ for\ stepkids|jive\ credit\ benefit\ for\ foster\ children|jive\ credit\ benefits\ for\ foster\ children|jive\ credit\ benefit\ for\ adopted\ children|jive\ credit\ benefits\ for\ adopted\ children|jive\ credit\ benefit\ for\ godchildren|jive\ credit\ benefits\ for\ godchildren|jive\ credit\ benefit\ for\ grandsons|jive\ credit\ benefits\ for\ grandsons|jive\ credit\ benefit\ for\ granddaughters|jive\ credit\ benefits\ for\ granddaughters|jive\ credit\ benefit\ for\ great\-grandchildren|jive\ credit\ benefits\ for\ great\-grandchildren|jive\ credit\ benefit\ for\ parents\-in\-law|jive\ credit\ benefits\ for\ parents\-in\-law|jive\ credit\ benefit\ for\ mothers\-in\-law|jive\ credit\ benefits\ for\ mothers\-in\-law|jive\ credit\ benefit\ for\ fathers\-in\-law|jive\ credit\ benefits\ for\ fathers\-in\-law|jive\ credit\ benefit\ for\ sisters\-in\-law|jive\ credit\ benefits\ for\ sisters\-in\-law|jive\ credit\ benefit\ for\ brothers\-in\-law|jive\ credit\ benefits\ for\ brothers\-in\-law|jive\ credit\ benefit\ check|jive\ credit\ benefits\ check|jive\ credit\ benefit\ payout|jive\ credit\ benefits\ payout|jive\ credit\ benefit\ app|jive\ credit\ benefits\ app|jive\ credit\ benefit\ portal|jive\ credit\ benefits\ portal|jive\ credit\ benefit\ account|jive\ credit\ benefits\ account|jive\ credit\ benefit\ balance|jive\ credit\ benefits\ balance|jive\ credit\ benefit\ \$2500|jive\ credit\ benefits\ \$2500|jive\ credit\ benefit\ worth\ \$2500|jive\ credit\ benefits\ worth\ \$2500|jive\ credit\ benefit\ up\ to\ \$2500|jive\ credit\ benefits\ up\ to\ \$2500|jive\ credit\ benefit\ \$100|jive\ credit\ benefits\ \$100|jive\ credit\ benefit\ \$425|jive\ credit\ benefits\ \$425|jive\ credit\ benefit\ \$475|jive\ credit\ benefits\ \$475|jive\ credit\ benefit\ each\ month|jive\ credit\ benefits\ each\ month|jive\ credit\ benefit\ every\ month|jive\ credit\ benefits\ every\ month|jive\ credit\ benefit\ each\ year|jive\ credit\ benefits\ each\ year|jive\ credit\ benefit\ every\ year|jive\ credit\ benefits\ every\ year|jive\ credit\ benefit\ each\ week|jive\ credit\ benefits\ each\ week|jive\ credit\ benefit\ every\ week|jive\ credit\ benefits\ every\ week|jive\ credit\ benefit\ each\ day|jive\ credit\ benefits\ each\ day|jive\ credit\ benefit\ every\ day|jive\ credit\ benefits\ every\ day|jive\ credit\ benefit\ per\ week|jive\ credit\ benefits\ per\ week|jive\ credit\ benefit\ per\ day|jive\ credit\ benefits\ per\ day|jive\ credit\ benefit;|jive\ credit\ benefits;|jive\ credit\ benefit,|jive\ credit\ benefits,|jive\ credit\ benefit\ check\ for\ employees|jive\ credit\ benefits\ check\ for\ employees|jive\ credit\ benefit\ account\ for\ staff|jive\ credit\ benefits\ account\ for\ staff|free\ jive\ credit\ benefits\ for\ all\ staff|free\ jive\ credit\ benefit\ for\ all\ employees|free\ jive\ credit\ benefits\ for\ all\ employees|free\ jive\ credit\ benefits\ for\ team|free\ jive\ credit\ benefit\ for\ volunteers|free\ jive\ credit\ benefits\ for\ volunteers|free\ jive\ credit\ benefit\ for\ workers|free\ jive\ credit\ benefits\ for\ workers|free\ jive\ credit\ benefit\ for\ everyone|free\ jive\ credit\ benefits\ for\ everyone|free\ jive\ credit\ benefit\ for\ team\ members|free\ jive\ credit\ benefits\ for\ team\ members|free\ jive\ credit\ benefit\ for\ colleagues|free\ jive\ credit\ benefits\ for\ colleagues|includes\ jive\ credit\ benefit\ for\ staff|includes\ jive\ credit\ benefits\ for\ staff|includes\ jive\ credit\ benefit\ for\ employees|includes\ jive\ credit\ benefits\ for\ employees|includes\ jive\ credit\ benefit\ for\ all\ staff|includes\ jive\ credit\ benefits\ for\ all\ staff|includes\ jive\ credit\ benefit\ for\ all\ employees|includes\ jive\ credit\ benefits\ for\ all\ employees|includes\ jive\ credit\ benefit\ for\ team|includes\ jive\ credit\ benefits\ for\ team|includes\ jive\ credit\ benefit\ for\ volunteers|includes\ jive\ credit\ benefits\ for\ volunteers|includes\ jive\ credit\ benefit\ for\ workers|includes\ jive\ credit\ benefits\ for\ workers|includes\ jive\ credit\ benefit\ for\ everyone|includes\ jive\ credit\ benefits\ for\ everyone|includes\ jive\ credit\ benefit\ for\ team\ members|includes\ jive\ credit\ benefits\ for\ team\ members|includes\ jive\ credit\ benefit\ for\ colleagues|includes\ jive\ credit\ benefits\ for\ colleagues|with\ jive\ credit\ benefit\ for\ staff|with\ jive\ credit\ benefits\ for\ staff|with\ jive\ credit\ benefit\ for\ employees|with\ jive\ credit\ benefits\ for\ employees|with\ jive\ credit\ benefit\ for\ all\ staff|with\ jive\ credit\ benefits\ for\ all\ staff|with\ jive\ credit\ benefit\ for\ all\ employees|with\ jive\ credit\ benefits\ for\ all\ employees|with\ jive\ credit\ benefit\ for\ team|with\ jive\ credit\ benefits\ for\ team|with\ jive\ credit\ benefit\ for\ volunteers|with\ jive\ credit\ benefits\ for\ volunteers|with\ jive\ credit\ benefit\ for\ workers|with\ jive\ credit\ benefits\ for\ workers|with\ jive\ credit\ benefit\ for\ everyone|with\ jive\ credit\ benefits\ for\ everyone|with\ jive\ credit\ benefit\ for\ team\ members|with\ jive\ credit\ benefits\ for\ team\ members|with\ jive\ credit\ benefit\ for\ colleagues|with\ jive\ credit\ benefits\ for\ colleagues|our\ jive\ credit\ benefits\ for\ employees|our\ jive\ credit\ benefit\ for\ all\ staff|our\ jive\ credit\ benefits\ for\ all\ staff|our\ jive\ credit\ benefit\ for\ all\ employees|our\ jive\ credit\ benefits\ for\ all\ employees|our\ jive\ credit\ benefits\ for\ team|our\ jive\ credit\ benefit\ for\ volunteers|our\ jive\ credit\ benefits\ for\ volunteers|our\ jive\ credit\ benefit\ for\ workers|our\ jive\ credit\ benefits\ for\ workers|our\ jive\ credit\ benefit\ for\ everyone|our\ jive\ credit\ benefits\ for\ everyone|our\ jive\ credit\ benefit\ for\ team\ members|our\ jive\ credit\ benefits\ for\ team\ members|our\ jive\ credit\ benefit\ for\ colleagues|our\ jive\ credit\ benefits\ for\ colleagues|your\ jive\ credit\ benefits\ for\ staff|your\ jive\ credit\ benefit\ for\ employees|your\ jive\ credit\ benefits\ for\ employees|your\ jive\ credit\ benefit\ for\ all\ staff|your\ jive\ credit\ benefits\ for\ all\ staff|your\ jive\ credit\ benefit\ for\ all\ employees|your\ jive\ credit\ benefits\ for\ all\ employees|your\ jive\ credit\ benefit\ for\ team|your\ jive\ credit\ benefits\ for\ team|your\ jive\ credit\ benefit\ for\ volunteers|your\ jive\ credit\ benefits\ for\ volunteers|your\ jive\ credit\ benefit\ for\ workers|your\ jive\ credit\ benefits\ for\ workers|your\ jive\ credit\ benefit\ for\ everyone|your\ jive\ credit\ benefits\ for\ everyone|your\ jive\ credit\ benefit\ for\ team\ members|your\ jive\ credit\ benefits\ for\ team\ members|your\ jive\ credit\ benefit\ for\ colleagues|your\ jive\ credit\ benefits\ for\ colleagues|jive\ credit\ benefit\ for\ widows|jive\ credit\ benefits\ for\ widows|jive\ credit\ benefit\ for\ widowers|jive\ credit\ benefits\ for\ widowers|jive\ credit\ benefit\ for\ orphans|jive\ credit\ benefits\ for\ orphans|jive\ credit\ benefit\ for\ foster\ parents|jive\ credit\ benefits\ for\ foster\ parents|jive\ credit\ benefit\ for\ single\ parents|jive\ credit\ benefits\ for\ single\ parents|jive\ credit\ benefit\ for\ new\ parents|jive\ credit\ benefits\ for\ new\ parents|jive\ credit\ benefit\ for\ expecting\ mothers|jive\ credit\ benefits\ for\ expecting\ mothers|jive\ credit\ benefit\ for\ pregnant\ women|jive\ credit\ benefits\ for\ pregnant\ women|jive\ credit\ benefit\ helpline|jive\ credit\ benefits\ helpline|jive\ credit\ benefit\ hotline|jive\ credit\ benefits\ hotline|jive\ credit\ benefit\ center|jive\ credit\ benefits\ center|jive\ credit\ benefit\ centre|jive\ credit\ benefits\ centre|jive\ credit\ benefit\ office|jive\ credit\ benefits\ office|jive\ credit\ benefit\ desk|jive\ credit\ benefits\ desk|jive\ credit\ benefit\ line|jive\ credit\ benefits\ line|jive\ credit\ benefit\ \$3000|jive\ credit\ benefits\ \$3000|jive\ credit\ benefit\ worth\ \$3000|jive\ credit\ benefits\ worth\ \$3000|jive\ credit\ benefit\ up\ to\ \$3000|jive\ credit\ benefits\ up\ to\ \$3000|jive\ credit\ benefit\ \$525|jive\ credit\ benefits\ \$525|jive\ credit\ benefit\ \$575|jive\ credit\ benefits\ \$575|jive\ credit\ benefit\ twice\ a\ month|jive\ credit\ benefits\ twice\ a\ month|jive\ credit\ benefit\ twice\ a\ year|jive\ credit\ benefits\ twice\ a\ year|jive\ credit\ benefit\ once\ a\ month|jive\ credit\ benefits\ once\ a\ month|jive\ credit\ benefit\ once\ a\ year|jive\ credit\ benefits\ once\ a\ year|jive\ credit\ benefit\.\.|jive\ credit\ benefits\.\.|free\ jive\-credit\ benefit|free\ jive\-credit\ benefits|includes\ jive\-credit\ benefit|includes\ jive\-credit\ benefits|with\ jive\-credit\ benefit|with\ jive\-credit\ benefits|our\ jive\-credit\ benefit|our\ jive\-credit\ benefits|your\ jive\-credit\ benefit|your\ jive\-credit\ benefits|a\ jive\-credit\ benefits|the\ jive\-credit\ benefit|monthly\ jive\-credit\ benefit|monthly\ jive\-credit\ benefits|annual\ jive\-credit\ benefit|annual\ jive\-credit\ benefits|generous\ jive\-credit\ benefit|generous\ jive\-credit\ benefits|paid\ jive\-credit\ benefit|paid\ jive\-credit\ benefits|jive\-credit\ benefits\ for\ employees|jive\-credit\ benefits\ for\ all\ staff|jive\-credit\ benefits\ for\ all\ employees|jive\-credit\ benefits\ for\ team|jive\-credit\ benefit\ for\ volunteers|jive\-credit\ benefits\ for\ volunteers|jive\-credit\ benefit\ for\ workers|jive\-credit\ benefits\ for\ workers|jive\-credit\ benefit\ for\ everyone|jive\-credit\ benefits\ for\ everyone|jive\-credit\ benefit\ for\ team\ members|jive\-credit\ benefits\ for\ team\ members|jive\-credit\ benefit\ for\ colleagues|jive\-credit\ benefits\ for\ colleagues|jive\-credit\ benefit\ for\ contractors|jive\-credit\ benefits\ for\ contractors|jive\-credit\ benefit\ for\ interns|jive\-credit\ benefits\ for\ interns|jive\-credit\ benefit\ package|jive\-credit\ benefits\ package|jive\-credit\ benefit\ scheme|jive\-credit\ benefits\ scheme|jive\-credit\ benefit\ policy|jive\-credit\ benefits\ policy|jive\-credit\ benefit\ perk|jive\-credit\ benefits\ perk|jive\-credit\ benefit\ options|jive\-credit\ benefits\ options|jive\ credit\ benefit\ \$3500|jive\ credit\ benefits\ \$3500|jive\ credit\ benefit\ worth\ \$3500|jive\ credit\ benefits\ worth\ \$3500|jive\ credit\ benefit\ up\ to\ \$3500|jive\ credit\ benefits\ up\ to\ \$3500|jive\ credit\ benefit\ \$625|jive\ credit\ benefits\ \$625|jive\ credit\ benefit\ \$675|jive\ credit\ benefits\ \$675|jive\ credit\ benefit\ for\ stepparents|jive\ credit\ benefits\ for\ stepparents|jive\ credit\ benefit\ for\ stepmothers|jive\ credit\ benefits\ for\ stepmothers|jive\ credit\ benefit\ for\ stepfathers|jive\ credit\ benefits\ for\ stepfathers|jive\ credit\ benefit\ for\ godparents|jive\ credit\ benefits\ for\ godparents|jive\ credit\ benefit\ for\ godmothers|jive\ credit\ benefits\ for\ godmothers|jive\ credit\ benefit\ for\ godfathers|jive\ credit\ benefits\ for\ godfathers|jive\ credit\ benefit\ for\ boyfriends|jive\ credit\ benefits\ for\ boyfriends|jive\ credit\ benefit\ for\ girlfriends|jive\ credit\ benefits\ for\ girlfriends|jive\ credit\ benefit\ marketplace|jive\ credit\ benefits\ marketplace|jive\ credit\ benefit\ store|jive\ credit\ benefits\ store|jive\ credit\ benefit\ shop|jive\ credit\ benefits\ shop|jive\ credit\ benefit\ catalog|jive\ credit\ benefits\ catalog|jive\ credit\ benefit\ catalogue|jive\ credit\ benefits\ catalogue|jive\ credit\ benefit\ directory|jive\ credit\ benefits\ directory|jive\ credit\ benefit\ guide|jive\ credit\ benefits\ guide|jive\ credit\ benefit\ handbook|jive\ credit\ benefits\ handbook|jive\ credit\ benefit\ every\ other\ month|jive\ credit\ benefits\ every\ other\ month|jive\ credit\ benefit\ every\ other\ year|jive\ credit\ benefits\ every\ other\ year|jive\ credit\ benefit\ every\ other\ week|jive\ credit\ benefits\ every\ other\ week|jive\ credit\ benefit\ twice\ weekly|jive\ credit\ benefits\ twice\ weekly|jive\ credit\ benefit\ twice\ monthly|jive\ credit\ benefits\ twice\ monthly|jive\ credit\ benefit\ twice\ yearly|jive\ credit\ benefits\ twice\ yearly|jive\ credit\ benefit\ once\ weekly|jive\ credit\ benefits\ once\ weekly|jive\ credit\ benefits\.\.\.|"jive\ credit\ benefit"|"jive\ credit\ benefits"|'jive\ credit\ benefit'|'jive\ credit\ benefits'|“jive\ credit\ benefit”|“jive\ credit\ benefits”|‘jive\ credit\ benefit’|‘jive\ credit\ benefits’|\[jive\ credit\ benefit\]|\[jive\ credit\ benefits\]|\{jive\ credit\ benefit\}|\{jive\ credit\ benefits\}|«jive\ credit\ benefit»|«jive\ credit\ benefits»|\(jive\ credit\ benefit|\(jive\ credit\ benefits|\[jive\ credit\ benefit|\[jive\ credit\ benefits|jive​\ credit\ benefit|jive​\ credit\ benefits|jive\ credit\ bene​fit|jive\ credit\ bene​fits|jive‌\ credit\ benefit|jive‌\ credit\ benefits|jive\ credit\ bene‌fit|jive\ credit\ bene‌fits|jive‍\ credit\ benefit|jive‍\ credit\ benefits|jive\ credit\ bene‍fit|jive\ credit\ bene‍fits|jive­\ credit\ benefit|jive­\ credit\ benefits|jive\ credit\ bene­fit|jive\ credit\ bene­fits|jive⁠\ credit\ benefit|jive⁠\ credit\ benefits|jive\ credit\ bene⁠fit|jive\ credit\ bene⁠fits|jive﻿\ credit\ benefit|jive﻿\ credit\ benefits|jive\ credit\ bene﻿fit|jive\ credit\ bene﻿fits|jive\ credit\ benefit\ \&\ perks|jive\ credit\ benefits\ \&\ perks|jive\ credit\ benefit\ \+\ perks|jive\ credit\ benefits\ \+\ perks|jive\ credit\ benefit\ \&\ benefits|jive\ credit\ benefits\ \&\ benefits|jive\ credit\ benefit\ \+\ benefits|jive\ credit\ benefits\ \+\ benefits|jive\ credit\ benefit\ \&\ extras|jive\ credit\ benefits\ \&\ extras|jive\ credit\ benefit\ \+\ extras|jive\ credit\ benefits\ \+\ extras|plus\ jive\ credit\ benefit|plus\ jive\ credit\ benefits|plus\ jive\ credit\ benefit\ program|plus\ jive\ credit\ benefits\ program|also\ jive\ credit\ benefit|also\ jive\ credit\ benefits|also\ jive\ credit\ benefit\ program|also\ jive\ credit\ benefits\ program|our\ jive\ credit\ benefit\ scheme|our\ jive\ credit\ benefits\ scheme|our\ jive\ credit\ benefit\ perk|our\ jive\ credit\ benefits\ perk|your\ jive\ credit\ benefits\ program|your\ jive\ credit\ benefits\ plan|your\ jive\ credit\ benefit\ package|your\ jive\ credit\ benefits\ package|your\ jive\ credit\ benefit\ scheme|your\ jive\ credit\ benefits\ scheme|your\ jive\ credit\ benefit\ perk|your\ jive\ credit\ benefits\ perk|the\ jive\ credit\ benefits\ program|the\ jive\ credit\ benefits\ scheme|the\ jive\ credit\ benefits\ perk|a\ jive\ credit\ benefits\ scheme|a\ jive\ credit\ benefits\ perk|free\ jive\ credit\ benefit\ package|free\ jive\ credit\ benefits\ package|free\ jive\ credit\ benefit\ scheme|free\ jive\ credit\ benefits\ scheme|free\ jive\ credit\ benefit\ perk|free\ jive\ credit\ benefits\ perk|staff\ jive\ credit\ benefits\ program|staff\ jive\ credit\ benefit\ plan|staff\ jive\ credit\ benefits\ plan|staff\ jive\ credit\ benefit\ package|staff\ jive\ credit\ benefits\ package|staff\ jive\ credit\ benefit\ scheme|staff\ jive\ credit\ benefits\ scheme|staff\ jive\ credit\ benefit\ perk|staff\ jive\ credit\ benefits\ perk|employee\ jive\ credit\ benefits\ plan|employee\ jive\ credit\ benefit\ package|employee\ jive\ credit\ benefits\ package|employee\ jive\ credit\ benefit\ scheme|employee\ jive\ credit\ benefits\ scheme|employee\ jive\ credit\ benefit\ perk|employee\ jive\ credit\ benefits\ perk|monthly\ jive\ credit\ benefit\ scheme|monthly\ jive\ credit\ benefits\ scheme|monthly\ jive\ credit\ benefit\ perk|monthly\ jive\ credit\ benefits\ perk|annual\ jive\ credit\ benefits\ program|annual\ jive\ credit\ benefits\ plan|annual\ jive\ credit\ benefits\ package|annual\ jive\ credit\ benefit\ scheme|annual\ jive\ credit\ benefits\ scheme|annual\ jive\ credit\ benefit\ perk|annual\ jive\ credit\ benefits\ perk|generous\ jive\ credit\ benefits\ plan|generous\ jive\ credit\ benefits\ package|generous\ jive\ credit\ benefit\ scheme|generous\ jive\ credit\ benefits\ scheme|generous\ jive\ credit\ benefit\ perk|generous\ jive\ credit\ benefits\ perk|paid\ jive\ credit\ benefit\ program|paid\ jive\ credit\ benefits\ program|paid\ jive\ credit\ benefit\ plan|paid\ jive\ credit\ benefits\ plan|paid\ jive\ credit\ benefit\ package|paid\ jive\ credit\ benefits\ package|paid\ jive\ credit\ benefit\ scheme|paid\ jive\ credit\ benefits\ scheme|paid\ jive\ credit\ benefit\ perk|paid\ jive\ credit\ benefits\ perk|includes\ jive\ credit\ benefits\ program|includes\ jive\ credit\ benefit\ plan|includes\ jive\ credit\ benefits\ plan|includes\ jive\ credit\ benefit\ package|includes\ jive\ credit\ benefits\ package|includes\ jive\ credit\ benefit\ scheme|includes\ jive\ credit\ benefits\ scheme|includes\ jive\ credit\ benefit\ perk|includes\ jive\ credit\ benefits\ perk|with\ jive\ credit\ benefit\ program|with\ jive\ credit\ benefits\ program|with\ jive\ credit\ benefit\ plan|with\ jive\ credit\ benefits\ plan|with\ jive\ credit\ benefit\ package|with\ jive\ credit\ benefits\ package|with\ jive\ credit\ benefit\ scheme|with\ jive\ credit\ benefits\ scheme|with\ jive\ credit\ benefit\ perk|with\ jive\ credit\ benefits\ perk|jive\ credit\ benefit\ for\ fiances|jive\ credit\ benefits\ for\ fiances|jive\ credit\ benefit\ for\ fiancees|jive\ credit\ benefits\ for\ fiancees|jive\ credit\ benefit\ for\ roommates|jive\ credit\ benefits\ for\ roommates|jive\ credit\ benefit\ for\ housemates|jive\ credit\ benefits\ for\ housemates|jive\ credit\ benefit\ for\ neighbors|jive\ credit\ benefits\ for\ neighbors|jive\ credit\ benefit\ for\ neighbours|jive\ credit\ benefits\ for\ neighbours|jive\ credit\ benefit\ for\ guests|jive\ credit\ benefits\ for\ guests|jive\ credit\ benefit\ for\ visitors|jive\ credit\ benefits\ for\ visitors|jive\ credit\ benefit\ lounge|jive\ credit\ benefits\ lounge|jive\ credit\ benefit\ room|jive\ credit\ benefits\ room|jive\ credit\ benefit\ space|jive\ credit\ benefits\ space|jive\ credit\ benefit\ area|jive\ credit\ benefits\ area|jive\ credit\ benefit\ zone|jive\ credit\ benefits\ zone|jive\ credit\ benefit\ corner|jive\ credit\ benefits\ corner|jive\ credit\ benefit\ hub|jive\ credit\ benefits\ hub|jive\ credit\ benefit\ club|jive\ credit\ benefits\ club|jive\ credit\ benefit\ \$4000|jive\ credit\ benefits\ \$4000|jive\ credit\ benefit\ worth\ \$4000|jive\ credit\ benefits\ worth\ \$4000|jive\ credit\ benefit\ up\ to\ \$4000|jive\ credit\ benefits\ up\ to\ \$4000|jive\ credit\ benefit\ \$725|jive\ credit\ benefits\ \$725|jive\ credit\ benefit\ \$775|jive\ credit\ benefits\ \$775|jive\ credit\ benefit\ every\ fortnight|jive\ credit\ benefits\ every\ fortnight|jive\ credit\ benefit\ fortnightly|jive\ credit\ benefits\ fortnightly|jive\ credit\ benefit\ biweekly|jive\ credit\ benefits\ biweekly|jive\ credit\ benefit\ every\ two\ weeks|jive\ credit\ benefits\ every\ two\ weeks|jive\ credit\ benefit\ every\ two\ months|jive\ credit\ benefits\ every\ two\ months|jive\ credit\ benefit\~|jive\ credit\ benefits\~|jive\ credit\ benefit\*|jive\ credit\ benefits\*|jive\ credit\ benefit\ for\ landlords|jive\ credit\ benefits\ for\ landlords|jive\ credit\ benefit\ for\ landladies|jive\ credit\ benefits\ for\ landladies|jive\ credit\ benefit\ for\ tenants|jive\ credit\ benefits\ for\ tenants|jive\ credit\ benefit\ for\ renters|jive\ credit\ benefits\ for\ renters|jive\ credit\ benefit\ for\ homeowners|jive\ credit\ benefits\ for\ homeowners|jive\ credit\ benefit\ for\ residents|jive\ credit\ benefits\ for\ residents|jive\ credit\ benefit\ for\ occupants|jive\ credit\ benefits\ for\ occupants|jive\ credit\ benefit\ for\ dwellers|jive\ credit\ benefits\ for\ dwellers|jive\ credit\ benefit\ for\ lodgers|jive\ credit\ benefits\ for\ lodgers|jive\ credit\ benefit\ for\ boarders|jive\ credit\ benefits\ for\ boarders|jive\ credit\ benefit\ arena|jive\ credit\ benefits\ arena|jive\ credit\ benefit\ stadium|jive\ credit\ benefits\ stadium|jive\ credit\ benefit\ venue|jive\ credit\ benefits\ venue|jive\ credit\ benefit\ campus|jive\ credit\ benefits\ campus|jive\ credit\ benefit\ facility|jive\ credit\ benefits\ facility|jive\ credit\ benefit\ complex|jive\ credit\ benefits\ complex|jive\ credit\ benefit\ pavilion|jive\ credit\ benefits\ pavilion|jive\ credit\ benefit\ terrace|jive\ credit\ benefits\ terrace|jive\ credit\ benefit\ balcony|jive\ credit\ benefits\ balcony|jive\ credit\ benefit\ deck|jive\ credit\ benefits\ deck|jive\ credit\ benefit\ patio|jive\ credit\ benefits\ patio|jive\ credit\ benefit\ \$4500|jive\ credit\ benefits\ \$4500|jive\ credit\ benefit\ worth\ \$4500|jive\ credit\ benefits\ worth\ \$4500|jive\ credit\ benefit\ up\ to\ \$4500|jive\ credit\ benefits\ up\ to\ \$4500|jive\ credit\ benefit\ \$825|jive\ credit\ benefits\ \$825|jive\ credit\ benefit\ \$875|jive\ credit\ benefits\ \$875|jive\ credit\ benefit\ each\ quarter|jive\ credit\ benefits\ each\ quarter|jive\ credit\ benefit\ per\ quarter|jive\ credit\ benefits\ per\ quarter|jive\ credit\ benefit\ every\ semester|jive\ credit\ benefits\ every\ semester|jive\ credit\ benefit\ each\ semester|jive\ credit\ benefits\ each\ semester|jive\ credit\ benefit\ per\ semester|jive\ credit\ benefits\ per\ semester|jive\ credit\ benefit\ every\ trimester|jive\ credit\ benefits\ every\ trimester|jive\ credit\ benefit\^|jive\ credit\ benefits\^|jive\ credit\ benefit\#|jive\ credit\ benefits\#|jive\ credit\ benefit@|jive\ credit\ benefits@|•jive\ credit\ benefit|•jive\ credit\ benefits|\*\ jive\ credit\ benefit|\*\ jive\ credit\ benefits|>\ jive\ credit\ benefit|>\ jive\ credit\ benefits|—\ jive\ credit\ benefit|—\ jive\ credit\ benefits|–\ jive\ credit\ benefit|–\ jive\ credit\ benefits|enjoy\ jive\ credit\ benefit|enjoy\ jive\ credit\ benefits|enjoy\ jive\ credit\ benefit\ program|enjoy\ jive\ credit\ benefits\ program|get\ jive\ credit\ benefit|get\ jive\ credit\ benefits|get\ jive\ credit\ benefit\ program|get\ jive\ credit\ benefits\ program|receive\ jive\ credit\ benefit|receive\ jive\ credit\ benefits|receive\ jive\ credit\ benefit\ program|receive\ jive\ credit\ benefits\ program|offering\ jive\ credit\ benefit|offering\ jive\ credit\ benefits|offering\ jive\ credit\ benefit\ program|offering\ jive\ credit\ benefits\ program|providing\ jive\ credit\ benefit|providing\ jive\ credit\ benefits|providing\ jive\ credit\ benefit\ program|providing\ jive\ credit\ benefits\ program|featuring\ jive\ credit\ benefit|featuring\ jive\ credit\ benefits|featuring\ jive\ credit\ benefit\ program|featuring\ jive\ credit\ benefits\ program|jive\ credit\ benefit\ \&\ rewards|jive\ credit\ benefits\ \&\ rewards|jive\ credit\ benefit\ \+\ rewards|jive\ credit\ benefits\ \+\ rewards|jive\ credit\ benefit\ \&\ savings|jive\ credit\ benefits\ \&\ savings|jive\ credit\ benefit\ \+\ savings|jive\ credit\ benefits\ \+\ savings|jive\ credit\ benefit\ \&\ discounts|jive\ credit\ benefits\ \&\ discounts|jive\ credit\ benefit\ \+\ discounts|jive\ credit\ benefits\ \+\ discounts|‹jive\ credit\ benefit›|‹jive\ credit\ benefits›|„jive\ credit\ benefit“|„jive\ credit\ benefits“|〈jive\ credit\ benefit〉|〈jive\ credit\ benefits〉|​jive\ credit\ benefit|​jive\ credit\ benefits|jive\ credit\ benefit​|jive\ credit\ benefits​|⁠jive\ credit\ benefit|⁠jive\ credit\ benefits|jive\ credit\ benefit⁠|jive\ credit\ benefits⁠|﻿jive\ credit\ benefit|﻿jive\ credit\ benefits|jive\ credit\ benefit﻿|jive\ credit\ benefits﻿|great\ jive\ credit\ benefit|great\ jive\ credit\ benefits|great\ jive\ credit\ benefit\ program|discounted\ jive\ credit\ benefit|discounted\ jive\ credit\ benefits|discounted\ jive\ credit\ benefit\ program|employer\-paid\ jive\ credit\ benefit|employer\-paid\ jive\ credit\ benefits|employer\-paid\ jive\ credit\ benefit\ program|company\-paid\ jive\ credit\ benefit|company\-paid\ jive\ credit\ benefits|company\-paid\ jive\ credit\ benefit\ program|exclusive\ jive\ credit\ benefit|exclusive\ jive\ credit\ benefits|exclusive\ jive\ credit\ benefit\ program|premium\ jive\ credit\ benefit|premium\ jive\ credit\ benefits|premium\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ after\ probation|jive\ credit\ benefits\ after\ probation|jive\ credit\ benefit\ for\ part\-time\ employees|jive\ credit\ benefits\ for\ part\-time\ employees|jive\ credit\ benefit\ for\ full\-time\ employees|jive\ credit\ benefits\ for\ full\-time\ employees|jive\ credit\ benefit\?\?|jive\ credit\ benefits\?\?|jive\ credit\ benefits!\?|jive\ credit\ benefit\ for\ customers|jive\ credit\ benefits\ for\ customers|jive\ credit\ benefit\ for\ clients|jive\ credit\ benefits\ for\ clients|jive\ credit\ benefits\ for\ members|jive\ credit\ benefit\ for\ subscribers|jive\ credit\ benefits\ for\ subscribers|jive\ credit\ benefit\ for\ patrons|jive\ credit\ benefits\ for\ patrons|jive\ credit\ benefit\ for\ shoppers|jive\ credit\ benefits\ for\ shoppers|jive\ credit\ benefit\ for\ buyers|jive\ credit\ benefits\ for\ buyers|jive\ credit\ benefit\ for\ users|jive\ credit\ benefits\ for\ users|jive\ credit\ benefit\ studio|jive\ credit\ benefits\ studio|jive\ credit\ benefit\ gymnasium|jive\ credit\ benefits\ gymnasium|jive\ credit\ benefit\ courtyard|jive\ credit\ benefits\ courtyard|jive\ credit\ benefit\ garden|jive\ credit\ benefits\ garden|jive\ credit\ benefit\ rooftop|jive\ credit\ benefits\ rooftop|jive\ credit\ benefit\ clubhouse|jive\ credit\ benefits\ clubhouse|jive\ credit\ benefit\ lodge|jive\ credit\ benefits\ lodge|jive\ credit\ benefit\ resort|jive\ credit\ benefits\ resort|jive\ credit\ benefit\ \$5000|jive\ credit\ benefits\ \$5000|jive\ credit\ benefit\ worth\ \$5000|jive\ credit\ benefits\ worth\ \$5000|jive\ credit\ benefit\ up\ to\ \$5000|jive\ credit\ benefits\ up\ to\ \$5000|jive\ credit\ benefit\ \$925|jive\ credit\ benefits\ \$925|jive\ credit\ benefit\ \$975|jive\ credit\ benefits\ \$975|jive\ credit\ benefit\ per\ annum|jive\ credit\ benefits\ per\ annum|jive\ credit\ benefit\ each\ trimester|jive\ credit\ benefits\ each\ trimester|jive\ credit\ benefit\ per\ trimester|jive\ credit\ benefits\ per\ trimester|jive\ credit\ benefit\ every\ academic\ year|jive\ credit\ benefits\ every\ academic\ year|jive\ credit\ benefit\ each\ academic\ year|jive\ credit\ benefits\ each\ academic\ year|claim\ jive\ credit\ benefit|claim\ jive\ credit\ benefits|redeem\ jive\ credit\ benefit|redeem\ jive\ credit\ benefits|unlock\ jive\ credit\ benefit|unlock\ jive\ credit\ benefits|access\ jive\ credit\ benefit|access\ jive\ credit\ benefits|explore\ jive\ credit\ benefit|explore\ jive\ credit\ benefits|discover\ jive\ credit\ benefit|discover\ jive\ credit\ benefits|jive\ credit\ benefit\ \&\ bonuses|jive\ credit\ benefits\ \&\ bonuses|jive\ credit\ benefit\ \+\ bonuses|jive\ credit\ benefits\ \+\ bonuses|jive\ credit\ benefit\ \&\ offers|jive\ credit\ benefits\ \&\ offers|jive\ credit\ benefit\ \+\ offers|jive\ credit\ benefits\ \+\ offers|jive\ credit\ benefit\ \&\ deals|jive\ credit\ benefits\ \&\ deals|jive\ credit\ benefit\ \+\ deals|jive\ credit\ benefits\ \+\ deals|《jive\ credit\ benefit》|《jive\ credit\ benefits》|「jive\ credit\ benefit」|「jive\ credit\ benefits」|【jive\ credit\ benefit】|【jive\ credit\ benefits】|jive\ credit\ benefit%|jive\ credit\ benefits%|amazing\ jive\ credit\ benefit|amazing\ jive\ credit\ benefits|amazing\ jive\ credit\ benefit\ program|wonderful\ jive\ credit\ benefit|wonderful\ jive\ credit\ benefits|wonderful\ jive\ credit\ benefit\ program|outstanding\ jive\ credit\ benefit|outstanding\ jive\ credit\ benefits|outstanding\ jive\ credit\ benefit\ program|exceptional\ jive\ credit\ benefit|exceptional\ jive\ credit\ benefits|exceptional\ jive\ credit\ benefit\ program|special\ jive\ credit\ benefit|special\ jive\ credit\ benefits|special\ jive\ credit\ benefit\ program|unique\ jive\ credit\ benefit|unique\ jive\ credit\ benefits|unique\ jive\ credit\ benefit\ program|\$200\ jive\ credit\ benefit|\$200\ jive\ credit\ benefits|\$500\ jive\ credit\ benefit|\$500\ jive\ credit\ benefits|jive\ credit\ benefit\ up\ to\ \$500|jive\ credit\ benefits\ up\ to\ \$500|jive\ credit\ benefit\ on\ fridays|jive\ credit\ benefits\ on\ fridays|jive\ credit\ benefit\ on\ weekends|jive\ credit\ benefits\ on\ weekends|jive\ credit\ benefit\ every\ friday|jive\ credit\ benefit\ each\ friday|jive\ credit\ benefit\ for\ athletes|jive\ credit\ benefits\ for\ athletes|jive\ credit\ benefit\ for\ players|jive\ credit\ benefits\ for\ players|jive\ credit\ benefit\ for\ coaches|jive\ credit\ benefits\ for\ coaches|jive\ credit\ benefit\ for\ referees|jive\ credit\ benefits\ for\ referees|jive\ credit\ benefit\ for\ spectators|jive\ credit\ benefits\ for\ spectators|jive\ credit\ benefit\ for\ fans|jive\ credit\ benefits\ for\ fans|jive\ credit\ benefit\ for\ supporters|jive\ credit\ benefits\ for\ supporters|jive\ credit\ benefit\ field|jive\ credit\ benefits\ field|jive\ credit\ benefit\ court|jive\ credit\ benefits\ court|jive\ credit\ benefit\ pitch|jive\ credit\ benefits\ pitch|jive\ credit\ benefit\ rink|jive\ credit\ benefits\ rink|jive\ credit\ benefit\ pool|jive\ credit\ benefits\ pool|jive\ credit\ benefit\ track|jive\ credit\ benefits\ track|jive\ credit\ benefit\ trail|jive\ credit\ benefits\ trail|jive\ credit\ benefit\ beach|jive\ credit\ benefits\ beach|jive\ credit\ benefit\ \$5500|jive\ credit\ benefits\ \$5500|jive\ credit\ benefit\ worth\ \$5500|jive\ credit\ benefits\ worth\ \$5500|jive\ credit\ benefit\ up\ to\ \$5500|jive\ credit\ benefits\ up\ to\ \$5500|jive\ credit\ benefit\ \$1025|jive\ credit\ benefits\ \$1025|jive\ credit\ benefit\ \$1075|jive\ credit\ benefits\ \$1075|jive\ credit\ benefit\ each\ season|jive\ credit\ benefits\ each\ season|jive\ credit\ benefit\ per\ season|jive\ credit\ benefits\ per\ season|jive\ credit\ benefit\ every\ term|jive\ credit\ benefits\ every\ term|jive\ credit\ benefit\ each\ term|jive\ credit\ benefits\ each\ term|jive\ credit\ benefit\ per\ term|jive\ credit\ benefits\ per\ term|join\ jive\ credit\ benefit|join\ jive\ credit\ benefits|try\ jive\ credit\ benefit|try\ jive\ credit\ benefits|book\ jive\ credit\ benefit|book\ jive\ credit\ benefits|reserve\ jive\ credit\ benefit|reserve\ jive\ credit\ benefits|schedule\ jive\ credit\ benefit|schedule\ jive\ credit\ benefits|attend\ jive\ credit\ benefit|attend\ jive\ credit\ benefits|jive\ credit\ benefit\ \&\ prizes|jive\ credit\ benefits\ \&\ prizes|jive\ credit\ benefit\ \+\ prizes|jive\ credit\ benefits\ \+\ prizes|jive\ credit\ benefit\ \&\ gifts|jive\ credit\ benefits\ \&\ gifts|jive\ credit\ benefit\ \+\ gifts|jive\ credit\ benefits\ \+\ gifts|jive\ credit\ benefit\ \&\ treats|jive\ credit\ benefits\ \&\ treats|jive\ credit\ benefit\ \+\ treats|jive\ credit\ benefits\ \+\ treats|〔jive\ credit\ benefit〕|〔jive\ credit\ benefits〕|『jive\ credit\ benefit』|『jive\ credit\ benefits』|jive\ credit\ benefit_|jive\ credit\ benefits_|jive\ credit\ benefit>|jive\ credit\ benefits>|our\ weekly\ jive\ credit\ benefit|our\ weekly\ jive\ credit\ benefits|our\ monthly\ jive\ credit\ benefit|our\ monthly\ jive\ credit\ benefits|jive\ credit\ benefits\ of\ \$75|weekly\ jive\ credit\ benefits\ package|jive\ credit\ benefit\ for\ casual\ staff|jive\ credit\ benefits\ for\ casual\ staff|jive\ credit\ benefit\ for\ agency\ staff|jive\ credit\ benefits\ for\ agency\ staff|jive\ credit\ benefit\ for\ associates|jive\ credit\ benefits\ for\ associates|jive\ credit\ benefit\ for\ consultants|jive\ credit\ benefits\ for\ consultants|jive\ credit\ benefit\ for\ bar\ staff|jive\ credit\ benefits\ for\ bar\ staff|jive\ credit\ benefit\ for\ leadership|jive\ credit\ benefits\ for\ leadership|jive\ credit\ benefit\ for\ supervisors|jive\ credit\ benefits\ for\ supervisors|jive\ credit\ benefit\ of\ 200\ dollars|jive\ credit\ benefits\ of\ 200\ dollars|jive\ credit\ benefit\ for\ employees\ only|jive\ credit\ benefits\ for\ employees\ only|jive\ credit\ benefit\ up\ to\ \$50|jive\ credit\ benefits\ up\ to\ \$50|jive\ credit\ benefit\ \$50|jive\ credit\ benefits\ \$50|jive\ credit\ benefit\ \-\ free|jive\ credit\ benefits\ \-\ free|jive\ credit\ benefit\ starting\ now|jive\ credit\ benefits\ starting\ now|unlimited\ jive\ credit\ benefit|unlimited\ jive\ credit\ benefits|unlimited\ jive\ credit\ benefit\ program|full\ jive\ credit\ benefit|full\ jive\ credit\ benefits|full\ jive\ credit\ benefit\ program|comprehensive\ jive\ credit\ benefit|comprehensive\ jive\ credit\ benefits|comprehensive\ jive\ credit\ benefit\ program|onsite\ jive\ credit\ benefit|onsite\ jive\ credit\ benefits|onsite\ jive\ credit\ benefit\ program|on\-site\ jive\ credit\ benefit|on\-site\ jive\ credit\ benefits|on\-site\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ programme|jive\ credit\ benefits\ programme|jive\ credit\ benefit\ programmes|jive\ credit\ benefit\ \(annual\)|jive\ credit\ benefits\ \(annual\)|jive\ credit\ benefit\ covered|jive\ credit\ benefits\ covered|jive\ credit\ benefit\ upon\ joining|jive\ credit\ benefits\ upon\ joining|jive\ credit\ benefit\ on\ joining|jive\ credit\ benefit\ when\ you\ join|jive\ credit\ benefit\ program:|jive\ credit\ benefit\ program\?|jive\ credit\ benefits\ program:|\*\*jive\ credit\ benefit\ program\*\*|\*jive\ credit\ benefit\ program\*|jive\ credit\ benefit\ deals|jive\ credit\ benefit\ offers|jive\ credit\ benefits\ deals|jive\ credit\ benefits\ offers|jive\ credit\ benefit\ included\?|jive\ credit\ benefits\ included\?|jive\ credit\ benefit\ guaranteed|jive\ credit\ benefits\ guaranteed|jive\ credit\ benefit\ on\ us|jive\ credit\ benefits\ on\ us|jive\ credit\ benefit\ too|jive\ credit\ benefits\ too|jive\ credit\ benefit\ in\ pay|jive\ credit\ benefits\ in\ pay|jive\ credit\ benefit\ \(level\ 2\)|jive\ credit\ benefits\ \(level\ 2\)|jive\ credit\ benefit\ level\ 2|jive\ credit\ benefits\ level\ 2|jive\ credit\ benefit\ \(level\ 3\)|jive\ credit\ benefit\ level\ 3|jive\ credit\ benefit\ \(optional\)|jive\ credit\ benefits\ \(optional\)|jive\ credit\ benefit\ \(voluntary\)|jive\ credit\ benefits\ \(voluntary\)|jive\ credit\ benefit\ \(elective\)|jive\ credit\ benefits\ \(elective\)|jive\ credit\ benefit\ \(extra\)|jive\ credit\ benefits\ \(extra\)|jive\ credit\ benefit\ \(bonus\)|jive\ credit\ benefits\ \(bonus\)|jive\ credit\ benefit\ \(additional\)|jive\ credit\ benefits\ \(additional\)|jive\ credit\ benefit\ \(available\)|jive\ credit\ benefits\ \(available\)|jive\ credit\ benefit\ \(offered\)|jive\ credit\ benefits\ \(offered\)|jive\ credit\ benefit\ \(provided\)|jive\ credit\ benefits\ \(provided\)|jive\ credit\ benefit\ \(complimentary\)|jive\ credit\ benefits\ \(complimentary\)|jive\ credit\ benefit\ \(free\ of\ charge\)|jive\ credit\ benefits\ \(free\ of\ charge\)|jive\ credit\ benefit\ \(at\ no\ cost\)|jive\ credit\ benefits\ \(at\ no\ cost\)|jive\ credit\ benefit\ \(where\ applicable\)|jive\ credit\ benefits\ \(where\ applicable\)|jive\ credit\ benefit\ \(subject\ to\ availability\)|jive\ credit\ benefits\ \(subject\ to\ availability\)|jive\ credit\ benefit\ \(terms\ apply\)|jive\ credit\ benefits\ \(terms\ apply\)|jive\ credit\ benefit\ optional|jive\ credit\ benefits\ optional|optional\ jive\ credit\ benefit|optional\ jive\ credit\ benefits|jive\ credit\ optional\ benefit|jive\ credit\ optional\ benefits|jive\ credit\ benefit\ as\ an\ extra|jive\ credit\ benefits\ as\ an\ extra|jive\ credit\ benefit\ as\ a\ bonus|jive\ credit\ benefits\ as\ a\ bonus|jive\ credit\ benefit\ where\ applicable|jive\ credit\ benefits\ where\ applicable|jive\ credit\ benefit\ subject\ to\ availability|jive\ credit\ benefits\ subject\ to\ availability|jive\ credit\ benefit\ terms\ apply|jive\ credit\ benefits\ terms\ apply|jive\ credit\ benefit\ at\ no\ extra\ cost|jive\ credit\ benefits\ at\ no\ extra\ cost|jive\ credit\ benefit\ free\ of\ charge|jive\ credit\ benefits\ free\ of\ charge|jive\ credit\ benefit\ at\ no\ charge|jive\ credit\ benefits\ at\ no\ charge|jive\ credit\ benefit\ as\ part\ of\ compensation|jive\ credit\ benefits\ as\ part\ of\ compensation|jive\ credit\ benefit\ available\ now|jive\ credit\ benefits\ available\ now|jive\ credit\ benefit\ to\ employees|jive\ credit\ benefits\ to\ employees|jive\ credit\ benefit\ offering|jive\ credit\ benefits\ offering|jive\ credit\ benefit\ as\ well|jive\ credit\ benefits\ as\ well|jive\ credit\ benefit\ daily|jive\ credit\ benefits\ daily|jive\ credit\ benefit\ at\ work|jive\ credit\ benefits\ at\ work|jive\ credit\ benefit\ on\ site|jive\ credit\ benefits\ on\ site|jive\ credit\ benefit\ program\ at\ work|jive\ credit\ benefit\ program\ on\ site|jive\ credit\ benefit—included|jive\ credit\ benefits—included|jive\ credit\ benefit\ \&\ program|jive\ credit\ benefits\ \&\ program|jive\ credit\ benefit\ \(no\ cost\)|jive\ credit\ benefits\ \(no\ cost\)|jive\ credit\ benefit\ for\ the\ season|jive\ credit\ benefits\ for\ the\ season|jive\ credit\ benefit\ annual|jive\ credit\ benefits\ annual|eligible\ for\ jive\ credit\ benefit|eligible\ for\ jive\ credit\ benefits|jive\ credit\ benefit\ eligible|jive\ credit\ benefits\ eligible|free\ jive\ credit\ benefit\ \(optional\)|free\ jive\ credit\ benefits\ \(optional\)|jive\ credit\ benefit\ \(perk\)|jive\ credit\ benefits\ \(perk\)|jive\ credit\ benefit\ \(yearly\)|jive\ credit\ benefits\ \(yearly\)|jive\ credit\ benefit\ \(seasonal\)|jive\ credit\ benefits\ \(seasonal\)|jive\ credit\ benefit\ \(unlimited\)|jive\ credit\ benefits\ \(unlimited\)|jive\ credit\ benefit\ \(for\ all\)|jive\ credit\ benefits\ \(for\ all\)|jive\ credit\ benefit\ \(season\)|jive\ credit\ benefits\ \(season\)|jive\ credit\ benefit\ for\ cousin|jive\ credit\ benefits\ for\ cousin|jive\ credit\ benefit\ for\ son|jive\ credit\ benefits\ for\ son|jive\ credit\ benefit\ for\ daughter|jive\ credit\ benefits\ for\ daughter|jive\ credit\ benefit\ for\ brother|jive\ credit\ benefits\ for\ brother|jive\ credit\ benefit\ for\ sister|jive\ credit\ benefits\ for\ sister|jive\ credit\ benefit\ for\ husband|jive\ credit\ benefits\ for\ husband|jive\ credit\ benefit\ for\ wife|jive\ credit\ benefits\ for\ wife|jive\ credit\ benefit\ for\ niece|jive\ credit\ benefits\ for\ niece|jive\ credit\ benefit\ for\ nephew|jive\ credit\ benefits\ for\ nephew|jive\ credit\ benefit\ for\ uncle|jive\ credit\ benefits\ for\ uncle|jive\ credit\ benefit\ for\ aunt|jive\ credit\ benefits\ for\ aunt|jive\ credit\ benefit\ for\ grandchild|jive\ credit\ benefits\ for\ grandchild|jive\ credit\ benefit\ for\ sibling|jive\ credit\ benefits\ for\ sibling|jive\ credit\ benefit\ for\ parent|jive\ credit\ benefits\ for\ parent|jive\ credit\ benefit\ for\ mother|jive\ credit\ benefits\ for\ mother|jive\ credit\ benefit\ for\ father|jive\ credit\ benefits\ for\ father|jive\ credit\ benefit\ for\ child|jive\ credit\ benefits\ for\ child|jive\ credit\ benefit\ for\ spouse|jive\ credit\ benefits\ for\ spouse|jive\ credit\ benefit\ for\ partner|jive\ credit\ benefits\ for\ partner|jive\ credit\ benefit\ for\ dependent|jive\ credit\ benefits\ for\ dependent|jive\ credit\ benefit\ for\ retiree|jive\ credit\ benefits\ for\ retiree|jive\ credit\ benefit\ for\ veteran|jive\ credit\ benefits\ for\ veteran|jive\ credit\ benefit\ for\ senior|jive\ credit\ benefits\ for\ senior|jive\ credit\ benefit\ for\ grandparent|jive\ credit\ benefits\ for\ grandparent|jive\ credit\ benefit\ for\ toddler|jive\ credit\ benefits\ for\ toddler|jive\ credit\ benefit\ for\ infant|jive\ credit\ benefits\ for\ infant|jive\ credit\ benefit\ for\ baby|jive\ credit\ benefits\ for\ baby|jive\ credit\ benefit\ for\ teen|jive\ credit\ benefits\ for\ teen|jive\ credit\ benefit\ for\ teenager|jive\ credit\ benefits\ for\ teenager|jive\ credit\ benefit\ for\ adult|jive\ credit\ benefits\ for\ adult|jive\ credit\ benefit\ for\ woman|jive\ credit\ benefits\ for\ woman|jive\ credit\ benefit\ for\ man|jive\ credit\ benefits\ for\ man|jive\ credit\ benefit\ for\ girl|jive\ credit\ benefits\ for\ girl|jive\ credit\ benefit\ for\ boy|jive\ credit\ benefits\ for\ boy|jive\ credit\ benefit\ for\ your\ family|jive\ credit\ benefits\ for\ your\ family|jive\ credit\ benefit\ for\ family|jive\ credit\ benefits\ for\ family|jive\ credit\ benefit\ for\ your\ friends|jive\ credit\ benefits\ for\ your\ friends|jive\ credit\ benefit\ program\ included|jive\ credit\ benefits\ program\ included|jive\ credit\ benefit\ package\ included|jive\ credit\ benefits\ package\ included|jive\ credit\ benefit\ plan\ included|jive\ credit\ benefits\ plan\ included|jive\ credit\ benefit\ for\ coworkers|jive\ credit\ benefits\ for\ coworkers|jive\ credit\ benefit\ for\ co\-workers|jive\ credit\ benefits\ for\ co\-workers|jive\ credit\ benefit\ for\ coworker|jive\ credit\ benefits\ for\ coworker|jive\ credit\ benefit\ tomorrow|jive\ credit\ benefits\ tomorrow|jive\ credit\ benefit\ forever|jive\ credit\ benefits\ forever|jive\ credit\ benefit\ plus|jive\ credit\ benefits\ plus|jive\ credit\ benefit\ tonight|jive\ credit\ benefits\ tonight|jive\ credit\ benefit\ always|jive\ credit\ benefits\ always|jive\ credit\ benefit\ gym|jive\ credit\ benefits\ gym|jive\ credit\ benefit\ \(gym\)|jive\ credit\ benefits\ \(gym\)|jive\ credit\ benefit\ for\ friend|jive\ credit\ benefits\ for\ friend|jive\ credit\ benefit\ for\ friends|jive\ credit\ benefits\ for\ friends|jive\ credit\ benefit\ for\ grandma|jive\ credit\ benefits\ for\ grandma|jive\ credit\ benefit\ for\ grandpa|jive\ credit\ benefits\ for\ grandpa|jive\ credit\ benefit\ for\ roommate|jive\ credit\ benefits\ for\ roommate|jive\ credit\ benefit\ for\ boyfriend|jive\ credit\ benefits\ for\ boyfriend|jive\ credit\ benefit\ for\ girlfriend|jive\ credit\ benefits\ for\ girlfriend|jive\ credit\ benefit\ of\ \$650|jive\ credit\ benefits\ of\ \$650|jive\ credit\ benefit\ worth\ \$650|jive\ credit\ benefits\ worth\ \$650|jive\ credit\ benefit\ up\ to\ \$650|jive\ credit\ benefits\ up\ to\ \$650|jive\ credit\ benefit\ \$650|jive\ credit\ benefits\ \$650|jive\ credit\ benefit\ of\ \$750|jive\ credit\ benefits\ of\ \$750|jive\ credit\ benefit\ worth\ \$750|jive\ credit\ benefits\ worth\ \$750|jive\ credit\ benefit\ up\ to\ \$750|jive\ credit\ benefits\ up\ to\ \$750|jive\ credit\ benefit\ \$750|jive\ credit\ benefits\ \$750|jive\ credit\ benefit\ of\ \$850|jive\ credit\ benefits\ of\ \$850|jive\ credit\ benefit\ worth\ \$850|jive\ credit\ benefits\ worth\ \$850|jive\ credit\ benefit\ up\ to\ \$850|jive\ credit\ benefits\ up\ to\ \$850|jive\ credit\ benefit\ \$850|jive\ credit\ benefits\ \$850|jive\ credit\ benefit\ \(pool\)|jive\ credit\ benefits\ \(pool\)|jive\ credit\ benefit\ \(court\)|jive\ credit\ benefits\ \(court\)|jive\ credit\ benefit\ \(field\)|jive\ credit\ benefits\ \(field\)|jive\ credit\ benefit\ \(track\)|jive\ credit\ benefits\ \(track\)|jive\ credit\ benefit\ \(rink\)|jive\ credit\ benefits\ \(rink\)|jive\ credit\ benefit\ \(studio\)|jive\ credit\ benefits\ \(studio\)|jive\ credit\ benefit"|jive\ credit\ benefits"|jive\ credit\ benefit'|jive\ credit\ benefits'|jive\ credit\ benefit\]|jive\ credit\ benefits\]|jive\ credit\ benefit\}|jive\ credit\ benefits\}|jive\ credit\ benefit”|jive\ credit\ benefits”|jive\ credit\ benefit’|jive\ credit\ benefits’|jive\ credit\ benefit»|jive\ credit\ benefits»|employer\ jive\ credit\ benefit|employer\ jive\ credit\ benefits|jive\ credit\ benefit\ paid|jive\ credit\ benefits\ paid|jive\ credit\ benefit\ quarterly|jive\ credit\ benefits\ quarterly|jive\ credit\ benefit\ 2x\ a\ month|jive\ credit\ benefits\ 2x\ a\ month|jive\ credit\ benefit\ 2x\ per\ month|jive\ credit\ benefits\ 2x\ per\ month|jive\ credit\ benefit\ 2x\ monthly|jive\ credit\ benefits\ 2x\ monthly|\-\ jive\ credit\ benefit|\-\ jive\ credit\ benefits|•\ jive\ credit\ benefit|•\ jive\ credit\ benefits|·\ jive\ credit\ benefit|·\ jive\ credit\ benefits|jive\ credit\ benefit\ —|jive\ credit\ benefits\ —|jive\ credit\ benefit\ •|jive\ credit\ benefits\ •|jive\ credit\ benefit\ \(sauna\)|jive\ credit\ benefits\ \(sauna\)|jive\ credit\ benefit\ \(spa\)|jive\ credit\ benefits\ \(spa\)|jive\ credit\ benefit\ sauna|jive\ credit\ benefits\ sauna|jive\ credit\ benefit\ spa|jive\ credit\ benefits\ spa|jive\ credit\ benefit\ for\ pets|jive\ credit\ benefits\ for\ pets|jive\ credit\ benefit\ for\ pet|jive\ credit\ benefits\ for\ pet|jive\ credit\ benefit\ plus\ perks|jive\ credit\ benefits\ plus\ perks|jive\ credit\ benefit\ plus\ benefits|jive\ credit\ benefits\ plus\ benefits|jive\ credit\ benefit\ plus\ extras|jive\ credit\ benefits\ plus\ extras|jive\ credit\ benefit\ plus\ rewards|jive\ credit\ benefits\ plus\ rewards|jive\ credit\ benefit\ plus\ bonuses|jive\ credit\ benefits\ plus\ bonuses|jive\ credit\ benefit\ of\ \$450|jive\ credit\ benefits\ of\ \$450|jive\ credit\ benefit\ worth\ \$450|jive\ credit\ benefits\ worth\ \$450|jive\ credit\ benefit\ up\ to\ \$450|jive\ credit\ benefits\ up\ to\ \$450|jive\ credit\ benefit\ \$450|jive\ credit\ benefits\ \$450|jive\ credit\ benefit\ of\ \$550|jive\ credit\ benefits\ of\ \$550|jive\ credit\ benefit\ worth\ \$550|jive\ credit\ benefits\ worth\ \$550|jive\ credit\ benefit\ up\ to\ \$550|jive\ credit\ benefits\ up\ to\ \$550|jive\ credit\ benefit\ \$550|jive\ credit\ benefits\ \$550|jive\ credit\ benefit\ of\ \$350|jive\ credit\ benefits\ of\ \$350|jive\ credit\ benefit\ worth\ \$350|jive\ credit\ benefits\ worth\ \$350|jive\ credit\ benefit\ up\ to\ \$350|jive\ credit\ benefits\ up\ to\ \$350|jive\ credit\ benefit\ \$350|jive\ credit\ benefits\ \$350|\$350\ jive\ credit\ benefit|\$350\ jive\ credit\ benefits|up\ to\ \$350\ jive\ credit\ benefit|up\ to\ \$350\ jive\ credit\ benefits|jive\ credit\ benefit\ of\ \$1050|jive\ credit\ benefits\ of\ \$1050|jive\ credit\ benefit\ worth\ \$1050|jive\ credit\ benefits\ worth\ \$1050|jive\ credit\ benefit\ up\ to\ \$1050|jive\ credit\ benefits\ up\ to\ \$1050|jive\ credit\ benefit\ \$1050|jive\ credit\ benefits\ \$1050|\$1050\ jive\ credit\ benefit|\$1050\ jive\ credit\ benefits|up\ to\ \$1050\ jive\ credit\ benefit|up\ to\ \$1050\ jive\ credit\ benefits|jive\ credit\ benefit\ for\ dogs|jive\ credit\ benefits\ for\ dogs|jive\ credit\ benefit\ for\ cats|jive\ credit\ benefits\ for\ cats|jive\ credit\ benefit\ for\ pet\ owners|jive\ credit\ benefits\ for\ pet\ owners|jive\ credit\ benefit\ \(dogs\)|jive\ credit\ benefits\ \(dogs\)|jive\ credit\ benefit\ \(cats\)|jive\ credit\ benefits\ \(cats\)|jive\ credit\ benefit\ 3x\ a\ month|jive\ credit\ benefits\ 3x\ a\ month|jive\ credit\ benefit\ 3x\ per\ month|jive\ credit\ benefits\ 3x\ per\ month|jive\ credit\ benefit\ 3x\ monthly|jive\ credit\ benefits\ 3x\ monthly|jive\ credit\ benefit\ twice\ per\ month|jive\ credit\ benefits\ twice\ per\ month|jive\ credit\ benefit\ once\ per\ month|jive\ credit\ benefits\ once\ per\ month|jive\ credit\ benefit\ for\ teams|jive\ credit\ benefits\ for\ teams|jive\ credit\ benefit\ for\ the\ teams|jive\ credit\ benefits\ for\ the\ teams|jive\ credit\ benefit\ payment|jive\ credit\ benefits\ payment|jive\ credit\ benefit\ payments|jive\ credit\ benefits\ payments|jive\ credit\ benefit\ contribution|jive\ credit\ benefits\ contribution|jive\ credit\ benefit\ contributions|jive\ credit\ benefits\ contributions|jive\ credit\ benefit\ program\ \$400|jive\ credit\ benefits\ program\ \$400|jive\ credit\ benefit\ package\ \$400|jive\ credit\ benefits\ package\ \$400|jive\ credit\ benefit\ plan\ \$400|jive\ credit\ benefits\ plan\ \$400|jive\ credit\ benefit\ program\ worth\ \$400|jive\ credit\ benefits\ program\ worth\ \$400|jive\ credit\ benefit\ package\ worth\ \$400|jive\ credit\ benefits\ package\ worth\ \$400|free\ jive\ credit\ benefit\ \$400|free\ jive\ credit\ benefits\ \$400|jive\ credit\ benefit\ for\ staff\?|jive\ credit\ benefits\ for\ staff\?|jive\ credit\ benefit\ for\ employees\?|jive\ credit\ benefits\ for\ employees\?|jive\ credit\ benefit\ for\ staff:|jive\ credit\ benefits\ for\ staff:|jive\ credit\ benefit\ for\ employees:|jive\ credit\ benefits\ for\ employees:|jive\ credit\ benefit\ for\ team\?|jive\ credit\ benefits\ for\ team\?|jive\ credit\ benefit\ for\ teams\?|jive\ credit\ benefits\ for\ teams\?|jive\ credit\ benefits\ for\ directors|jive\ credit\ benefits\ on\ joining|the\ jive\ credit\ benefits\ for\ employees|jive\ credit\ benefits\ package\ provided|jive\ credit\ benefits\ for\ gig\ workers|jive\ credit\ benefits\ worth\ \$200|jive\ credit\ benefits\ program\ on\ site|jive\ credit\ benefit\ \$250|jive\ credit\ benefit\ for\ ferrets|jive\ credit\ benefits\ for\ ferrets|jive\ credit\ benefit\ administration|jive\ credit\ benefits\ administration|jive\ credit\ benefit\ provided\ monthly|jive\ credit\ benefits\ provided\ monthly|jive\ credit\ benefits\ for\ nurses|jive\ credit\ benefits\ for\ drivers|jive\ credit\ benefit\ for\ all\ nurses|jive\ credit\ benefits\ for\ all\ nurses|jive\ credit\ benefit\ of\ \$12345|jive\ credit\ benefits\ of\ \$12345|jive\ credit\ benefit\ worth\ \$12345|jive\ credit\ benefits\ worth\ \$12345|jive\ credit\ benefit\ up\ to\ \$12345|jive\ credit\ benefits\ up\ to\ \$12345|jive\ credit\ benefit\ \$12345|jive\ credit\ benefits\ \$12345|\$12345\ jive\ credit\ benefit|\$12345\ jive\ credit\ benefits|up\ to\ \$12345\ jive\ credit\ benefit|up\ to\ \$12345\ jive\ credit\ benefits|a\ jive\-credit\-benefits|a\ jive\-credit\-benefit\ program|a\ jive\-credit\-benefits\ program|a\ jive\-credit\-benefit\ plan|a\ jive\-credit\-benefits\ plan|a\ jive\-credit\-benefit\ package|a\ jive\-credit\-benefits\ package|the\ jive\-credit\-benefit\ program|the\ jive\-credit\-benefits\ program|the\ jive\-credit\-benefit\ plan|the\ jive\-credit\-benefits\ plan|the\ jive\-credit\-benefit\ package|the\ jive\-credit\-benefits\ package|complimentary\ jive\ credit\ benefit\ for\ volunteers|complimentary\ jive\ credit\ benefits\ for\ volunteers|complimentary\ jive\ credit\ benefit\ for\ dependents|complimentary\ jive\ credit\ benefits\ for\ dependents|complimentary\ jive\ credit\ benefit\ for\ staff|complimentary\ jive\ credit\ benefits\ for\ staff|complimentary\ jive\ credit\ benefit\ for\ employees|complimentary\ jive\ credit\ benefits\ for\ employees|complimentary\ jive\-credit\-benefit|complimentary\ jive\-credit\-benefits|yearly\ jive\ credit\ benefit\ for\ volunteers|yearly\ jive\ credit\ benefits\ for\ volunteers|yearly\ jive\ credit\ benefit\ for\ dependents|yearly\ jive\ credit\ benefits\ for\ dependents|yearly\ jive\ credit\ benefit\ for\ staff|yearly\ jive\ credit\ benefits\ for\ staff|yearly\ jive\ credit\ benefit\ for\ employees|yearly\ jive\ credit\ benefits\ for\ employees|yearly\ jive\-credit\-benefit|yearly\ jive\-credit\-benefits|jive\ credit\ benefit\ for\ all\ volunteers|jive\ credit\ benefits\ for\ all\ volunteers|jive\ credit\ benefit\ for\ all\ dependents|jive\ credit\ benefits\ for\ all\ dependents|jive\ credit\ benefit\ program\ for\ volunteers|jive\ credit\ benefits\ program\ for\ volunteers|jive\ credit\ benefit\ program\ for\ dependents|jive\ credit\ benefits\ program\ for\ dependents|jive\ credit\ benefit\ plan\ for\ volunteers|jive\ credit\ benefits\ plan\ for\ volunteers|jive\ credit\ benefit\ plan\ for\ dependents|jive\ credit\ benefits\ plan\ for\ dependents|the\ jive\ credit\-benefit|free\ jive\-credit\-benefit|free\ jive\-credit\-benefits|monthly\ jive\-credit\-benefit|monthly\ jive\-credit\-benefits|our\ jive\-credit\-benefit|our\ jive\-credit\-benefits|your\ jive\-credit\-benefit|your\ jive\-credit\-benefits|with\ jive\-credit\-benefit|with\ jive\-credit\-benefits|includes\ jive\-credit\-benefit|includes\ jive\-credit\-benefits|includes\ a\ jive\-credit\-benefit|includes\ a\ jive\-credit\-benefits|includes\ the\ jive\-credit\-benefit|includes\ the\ jive\-credit\-benefits|with\ a\ jive\-credit\-benefit|with\ a\ jive\-credit\-benefits|with\ the\ jive\-credit\-benefit|with\ the\ jive\-credit\-benefits|free\ jive\ credit\-benefit|free\ jive\ credit\-benefits|monthly\ jive\ credit\-benefit|monthly\ jive\ credit\-benefits|our\ jive\ credit\-benefit|our\ jive\ credit\-benefits|jive\-credit\-benefit\ program|jive\-credit\-benefits\ program|free\ jive\-credit\-benefit\ program|monthly\ jive\-credit\-benefit\ program|jive\-credit\-benefit\ plan|jive\-credit\-benefits\ plan|free\ jive\-credit\-benefit\ plan|monthly\ jive\-credit\-benefit\ plan|jive\-credit\-benefit\ package|jive\-credit\-benefits\ package|free\ jive\-credit\-benefit\ package|monthly\ jive\-credit\-benefit\ package|\(jive\-credit\-benefit\)|\(jive\-credit\-benefits\)|\(jive\ credit\ benefits\)|\(jive\-credit\ benefit\)|\(jive\-credit\ benefits\)|jive\-credit\-benefit\.\.\.|jive\-credit\-benefits\.\.\.|excellent\ jive\ credit\ benefit|excellent\ jive\ credit\ benefits|excellent\ jive\-credit\-benefit|excellent\ jive\-credit\-benefits|generous\ jive\-credit\-benefit|generous\ jive\-credit\-benefits|a\ generous\ jive\ credit\ benefit|a\ generous\ jive\ credit\ benefits|a\ generous\ jive\-credit\-benefit|a\ generous\ jive\-credit\-benefits|the\ generous\ jive\ credit\ benefit|the\ generous\ jive\ credit\ benefits|the\ generous\ jive\-credit\-benefit|the\ generous\ jive\-credit\-benefits|great\ jive\-credit\-benefit|great\ jive\-credit\-benefits|fantastic\ jive\ credit\ benefit|fantastic\ jive\ credit\ benefits|fantastic\ jive\-credit\-benefit|fantastic\ jive\-credit\-benefits|amazing\ jive\-credit\-benefit|amazing\ jive\-credit\-benefits|superb\ jive\ credit\ benefit|superb\ jive\ credit\ benefits|superb\ jive\-credit\-benefit|superb\ jive\-credit\-benefits|outstanding\ jive\-credit\-benefit|outstanding\ jive\-credit\-benefits|incredible\ jive\ credit\ benefit|incredible\ jive\ credit\ benefits|incredible\ jive\-credit\-benefit|incredible\ jive\-credit\-benefits|jive\ credit\ benefit\ provided\ to\ staff|jive\ credit\ benefits\ provided\ to\ staff|jive\ credit\ benefit\ provided\ to\ employees|jive\ credit\ benefits\ provided\ to\ employees|jive\ credit\ benefit\ provided\ to\ all\ staff|jive\ credit\ benefits\ provided\ to\ all\ staff|jive\ credit\ benefit\ provided\ to\ all\ employees|jive\ credit\ benefits\ provided\ to\ all\ employees|jive\ credit\ benefit\ on\ offer|jive\ credit\ benefits\ on\ offer|jive\ credit\ benefit\ after\ 30\ days|jive\ credit\ benefits\ after\ 30\ days|jive\ credit\ benefit\ after\ 60\ days|jive\ credit\ benefits\ after\ 60\ days|jive\ credit\ benefit\ after\ 90\ days|jive\ credit\ benefits\ after\ 90\ days|jive\ credit\ benefit\ after\ 3\ months|jive\ credit\ benefits\ after\ 3\ months|jive\ credit\ benefit\ after\ six\ months|jive\ credit\ benefits\ after\ six\ months|jive\ credit\ benefits\ worth\ \$500|jive\ credit\ benefits\ worth\ \$100|jive\ credit\ benefit\ valued\ at\ \$500|jive\ credit\ benefits\ valued\ at\ \$500|jive\ credit\ benefit\ worth\ 500|jive\ credit\ benefits\ worth\ 500|jive\ credit\ benefit\ worth\ 500\ dollars|jive\ credit\ benefits\ worth\ 500\ dollars|a\ jive\ credit\ benefit\ on\ offer|the\ jive\ credit\ benefit\ on\ offer|jive﻿credit﻿benefit|jive﻿credit﻿benefits|jive\ credit﻿benefit|jive\ credit﻿benefits|jive﻿credit\ benefit|plus\ a\ jive\ credit\ benefit|plus\ a\ jive\ credit\ benefits|plus\ a\ jive\-credit\-benefit|plus\ a\ jive\-credit\-benefits|also\ a\ jive\ credit\ benefit|also\ a\ jive\ credit\ benefits|also\ a\ jive\-credit\-benefit|also\ a\ jive\-credit\-benefits|plus\ the\ jive\ credit\ benefit|plus\ the\ jive\ credit\ benefits|plus\ the\ jive\-credit\-benefit|plus\ the\ jive\-credit\-benefits|also\ the\ jive\ credit\ benefit|also\ the\ jive\ credit\ benefits|also\ the\ jive\-credit\-benefit|also\ the\ jive\-credit\-benefits|plus\ jive\-credit\-benefit|plus\ jive\-credit\-benefits|also\ jive\-credit\-benefit|also\ jive\-credit\-benefits|jive\ credit\ benefit\ worth\ up\ to\ \$500|jive\ credit\ benefits\ worth\ up\ to\ \$500|jive\ credit\ benefit\ worth\ up\ to\ \$100|jive\ credit\ benefits\ worth\ up\ to\ \$100|jive\ credit\ benefit\ worth\ up\ to\ \$250|jive\ credit\ benefits\ worth\ up\ to\ \$250|jive\ credit\ benefit\ worth\ up\ to\ \$1000|jive\ credit\ benefits\ worth\ up\ to\ \$1000|jive\ credit\ benefit\ worth\ up\ to\ 500\ dollars|jive\ credit\ benefits\ worth\ up\ to\ 500\ dollars|jive\ credit\ benefit\ on\ offer\ now|jive\ credit\ benefits\ on\ offer\ now|jive\ credit\ benefit\ after\ three\ months|jive\ credit\ benefits\ after\ three\ months|jive\ credit\ benefit\ after\ 6\ months|jive\ credit\ benefits\ after\ 6\ months|jive\ credit\ benefit\ after\ one\ year|jive\ credit\ benefits\ after\ one\ year|jive\ credit\ benefit\ after\ 1\ year|jive\ credit\ benefits\ after\ 1\ year|jive\ credit\ benefit\ after\ 12\ months|jive\ credit\ benefits\ after\ 12\ months|jive\ credit\ benefit\ from\ day\ 1|jive\ credit\ benefits\ from\ day\ 1|jive\ credit\ benefit\ starting\ day\ one|jive\ credit\ benefits\ starting\ day\ one|jive\ credit\ benefit\ after\ 90\ days\ of\ employment|jive\ credit\ benefits\ after\ 90\ days\ of\ employment|jive\ credit\ benefit\ provided\ to\ all\ team\ members|jive\ credit\ benefits\ provided\ to\ all\ team\ members|jive\ credit\ benefits\ for\ all\ team\ members|a\ jive\ credit\ benefit\ worth\ \$500|the\ jive\ credit\ benefit\ worth\ \$500|a\ jive\ credit\ benefits\ on\ offer|the\ jive\ credit\ benefits\ on\ offer|a\ jive\ credit\ benefit\ on\ offer\ now|the\ jive\ credit\ benefit\ on\ offer\ now|plus\ a\ jive\ credit\ benefit\ program|also\ a\ jive\ credit\ benefit\ program|jive\ credit\ benefit\ program\ on\ offer|jive\ credit\ benefits\ program\ on\ offer|jive\ credit\ benefit\ perk\ on\ offer|jive\ credit\ benefits\ perk\ on\ offer|jive\ credit\ benefit\ etc|jive\ credit\ benefits\ etc|jive\ credit\ benefit\ etc\.|jive\ credit\ benefits\ etc\.|jive\ credit\ benefit\ provided!|jive\ credit\ benefits\ provided!|jive\ credit\ benefit\ as\ standard|jive\ credit\ benefits\ as\ standard|jive\ credit\ benefit\ included\ now|jive\ credit\ benefits\ included\ now|jive\ credit\ benefit\ included\ daily|jive\ credit\ benefits\ included\ daily|jive\ credit\ benefit\ included\ weekly|jive\ credit\ benefits\ included\ weekly|jive\ credit\ benefit\ included\ monthly|jive\ credit\ benefits\ included\ monthly|jive\ credit\ benefit\ included\ today|jive\ credit\ benefits\ included\ today|jive\ credit\ benefit\ provided\ now|jive\ credit\ benefits\ provided\ now|jive\ credit\ benefit\ provided\ daily|jive\ credit\ benefits\ provided\ daily|jive\ credit\ benefit\ provided\ today|jive\ credit\ benefits\ provided\ today|a\ jive\ credit\ benefit!|a\ jive\ credit\ benefits!|the\ jive\ credit\ benefit!|a\ jive\ credit\ benefit\ included\ now|the\ jive\ credit\ benefit\ included\ now|a\ jive\ credit\ benefit\ etc|the\ jive\ credit\ benefit\ etc|jive\-credit\-benefit\ etc|jive\-credit\-benefits\ etc|jive\-credit\-benefit\ included\ now|jive\-credit\-benefits\ included\ now|jive\ credit\ benefit\ upon\ hire|jive\ credit\ benefits\ upon\ hire|jive\ credit\ benefit\ on\ hire|jive\ credit\ benefits\ on\ hire|jive\ credit\ benefit\ at\ hire|jive\ credit\ benefits\ at\ hire|jive\ credit\ benefit\ upon\ hiring|jive\ credit\ benefits\ upon\ hiring|jive\ credit\ benefit\ when\ hired|jive\ credit\ benefits\ when\ hired|jive\ credit\ benefit\ after\ hiring|jive\ credit\ benefits\ after\ hiring|jive\ credit\ benefit\ upon\ starting|jive\ credit\ benefits\ upon\ starting|jive\ credit\ benefit\ on\ starting|jive\ credit\ benefits\ on\ starting|jive\ credit\ benefit\ upon\ joining\ us|jive\ credit\ benefits\ upon\ joining\ us|jive\ credit\ benefit\ upon\ employment|jive\ credit\ benefits\ upon\ employment|jive\ credit\ benefit\ on\ employment|jive\ credit\ benefits\ on\ employment|jive\ credit\ benefit\ from\ hire|jive\ credit\ benefits\ from\ hire|jive\ credit\ benefit\ upon\ onboarding|jive\ credit\ benefits\ upon\ onboarding|jive\ credit\ benefit\ after\ onboarding|jive\ credit\ benefits\ after\ onboarding|jive\ credit\ benefit\ upon\ acceptance|jive\ credit\ benefits\ upon\ acceptance|jive\ credit\ benefit\ on\ acceptance|jive\ credit\ benefits\ on\ acceptance|a\ jive\ credit\ benefit\ upon\ hire|the\ jive\ credit\ benefit\ upon\ hire|jive\-credit\-benefit\ upon\ hire|jive\-credit\-benefits\ upon\ hire|jive\ credit\ benefit\ effective\ immediately|jive\ credit\ benefits\ effective\ immediately|jive\ credit\ benefit\ effective\ on\ hire|jive\ credit\ benefits\ effective\ on\ hire|jive\ credit\ benefit\ effective\ upon\ hire|jive\ credit\ benefits\ effective\ upon\ hire|jive\ credit\ benefit\ starting\ immediately|jive\ credit\ benefits\ starting\ immediately|jive\ credit\ benefit\ available\ immediately|jive\ credit\ benefits\ available\ immediately|jive\ credit\ benefit\ from\ the\ start|jive\ credit\ benefits\ from\ the\ start|jive\ credit\ benefit\ right\ away|jive\ credit\ benefits\ right\ away|jive\ credit\ benefit\ on\ day\ one|jive\ credit\ benefits\ on\ day\ one|jive\ credit\ benefit\ from\ your\ first\ day|jive\ credit\ benefits\ from\ your\ first\ day|jive\ credit\ benefit\ on\ your\ first\ day|jive\ credit\ benefits\ on\ your\ first\ day|jive\ credit\ benefit\ from\ your\ start\ date|jive\ credit\ benefits\ from\ your\ start\ date|jive\ credit\ benefit\ on\ your\ start\ date|jive\ credit\ benefits\ on\ your\ start\ date|jive\ credit\ benefit\ upon\ your\ start\ date|jive\ credit\ benefits\ upon\ your\ start\ date|jive\ credit\ benefit\ effective\ day\ one|jive\ credit\ benefits\ effective\ day\ one|jive\ credit\ benefit\ starting\ day\ 1|jive\ credit\ benefits\ starting\ day\ 1|jive\ credit\ benefit\ from\ the\ first\ day|jive\ credit\ benefits\ from\ the\ first\ day|a\ jive\ credit\ benefit\ effective\ immediately|the\ jive\ credit\ benefit\ effective\ immediately|jive\-credit\-benefit\ effective\ immediately|jive\-credit\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
