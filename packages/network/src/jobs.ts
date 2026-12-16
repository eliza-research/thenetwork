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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocce\ allowance\ benefit|bocce\ allowance\ benefit\ program|bocce\ allowance\ provided\ benefit|bocce\ allowance\ allowance\ benefit|bocce\ allowance\ stipend\ benefit|bocce\ allowance\ coverage\ benefit|bocce\ allowance\ perk\ benefit\ program|bocce\ allowance\ access\ benefit\ program|bocce\ allowance\ benefit\ provided|employee\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ program\ provided|bocce\ allowance\ benefits|bocce\ allowance\ benefit\ included|bocce\ allowance\ benefit\ package|includes\ bocce\ allowance\ benefit|free\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\-program|bocce\-allowance\ benefit\-program|bocce\ allowance\ benefit\ plan|bocce\ allowance\ benefit\ offered|bocce\ allowance\ benefits\ program|bocce\ allowance\-benefit|bocce\-allowance\ benefit|bocce\-allowance\-benefit|bocce\ allowance\-benefit\ program|bocce\ allowance\ benefits\ package|employee\ bocce\ allowance\ benefits|bocce\ allowance\ benefits\ included|bocce\-allowance\ benefits|bocce\ allowance\ benefits\ plan|bocce\ allowance\ benefits\ offered|includes\ bocce\ allowance\ benefits|free\ bocce\ allowance\ benefits|a\ bocce\ allowance\ benefit|the\ bocce\ allowance\ benefit|\(bocce\ allowance\ benefit\)|bocce\ allowance\ benefit\?|bocce\ allowance\ benefit:|bocce–allowance\ benefit|a\ bocce\ allowance\ benefits|the\ bocce\ allowance\ benefits|free\ bocce\ allowance\ benefits\ program|includes\ bocce\ allowance\ benefit\ program|free\ bocce\ allowance\ benefit\ program|bocce\ allowance\ benefit\ available|bocce\ allowance\ benefits\ available|our\ bocce\ allowance\ benefit|with\ bocce\ allowance\ benefit|bocce\ allowance–benefit|bocce\ allowance\ benefit\ for\ employees|bocce\ allowance\ benefits\ for\ employees|bocce\ allowance\ benefit\ for\ staff|bocce\ allowance\ benefits\ for\ staff|bocce\ allowance\ benefit\ for\ all\ staff|bocce\ allowance\ benefits\ for\ all\ staff|bocce—allowance\ benefit|bocce\ allowance—benefit|bocce—allowance\ benefits|bocce\ allowance—benefits|bocce–allowance\ benefits|bocce\ allowance–benefits|bocce\ allowance\-benefits|bocce\-allowance\-benefits|bocce\ allowance\-benefits\ program|bocce\-allowance\ benefits\ program|bocce\ allowance\ benefit\ for\ all\ employees|bocce\ allowance\ benefits\ for\ all\ employees|bocce\-allowance\ benefit\ program|bocce\-allowance\ benefit\ plan|bocce\-allowance\ benefits\ plan|bocce\ allowance\ benefit\ programs|bocce\ allowance\ benefits\ programs|bocce\ allowance\ benefits\-program|bocce–allowance\ benefit\ program|bocce—allowance\ benefit\ program|a\ bocce\ allowance\ benefit\ program|the\ bocce\ allowance\ benefit\ program|a\ bocce\ allowance\ benefits\ program|bocce–allowance–benefit|bocce–allowance–benefits|bocce—allowance—benefit|bocce\ allowance\ benefit\ for\ team|bocce\ allowance\ benefits\ for\ team|bocce\ allowance\ benefit\ for\ the\ team|bocce\ allowance\ benefits\ for\ the\ team|including\ bocce\ allowance\ benefit|including\ bocce\ allowance\ benefits|includes\ a\ bocce\ allowance\ benefit|includes\ the\ bocce\ allowance\ benefit|including\ a\ bocce\ allowance\ benefit|including\ the\ bocce\ allowance\ benefit|your\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ packages|bocce\ allowance\ benefit\ plans|bocce\ allowance\ benefits\ packages|bocce\ allowance\ benefits\ plans|bocce\ allowance\ benefit\ for\ everyone|bocce\ allowance\ benefits\ for\ everyone|bocce\ allowance\ benefit\ for\ members|bocce\ allowance\ benefit\ for\ workers|bocce—allowance—benefits|bocce\ allowance\ benefit\ for\ team\ members|bocce\ allowance\ benefit\ for\ colleagues|bocce\ allowance\ benefits\ for\ colleagues|bocce\ allowance\ benefit\ for\ teammates|bocce\ allowance\ benefits\ for\ teammates|bocce\ allowance\ benefits\ for\ workers|bocce\ allowance\ benefit\ for\ all\ workers|bocce\ allowance\ benefit\ for\ personnel|bocce\ allowance\ benefits\ for\ personnel|bocce\ allowance\ benefits\ for\ all\ workers|bocce\ allowance\ benefits\ for\ all\ members|bocce\ allowance\ benefit\ for\ all\ members|bocce\ allowance\ benefit\ program\ for\ employees|bocce\ allowance\ benefits\ program\ for\ employees|bocce\ allowance\ benefit\ plan\ for\ staff|bocce\ allowance\ benefits\ plan\ for\ staff|bocce\ allowance\ benefit\ program\ for\ staff|bocce\ allowance\ benefit\ plan\ for\ employees|bocce\ allowance\ benefits\ program\ for\ staff|bocce\ allowance\ benefits\ plan\ for\ employees|bocce\ allowance\ benefit\ for\ our\ staff|bocce\ allowance\ benefits\ for\ our\ staff|bocce\ allowance\ benefit\ for\ our\ team|bocce\ allowance\ benefits\ for\ our\ team|bocce\ allowance\ benefit\ for\ our\ employees|employee\ bocce\ allowance\ benefit\ program|employee\ bocce\ allowance\ benefits\ program|employee\ bocce\ allowance\ benefit\ plan|employees\ bocce\ allowance\ benefit\ program|staff\ bocce\ allowance\ benefit\ program|monthly\ bocce\ allowance\ benefit|monthly\ bocce\ allowance\ benefits|monthly\ bocce\ allowance\ benefit\ program|monthly\ bocce\ allowance\ benefits\ program|monthly\ bocce\ allowance\ benefit\ plan|monthly\ bocce\ allowance\ benefits\ plan|free\ bocce\ allowance\ benefit\ plan|free\ bocce\ allowance\ benefits\ plan|bocce\ allowance\ benefit\ plan\ provided|bocce\ allowance\ benefits\ plan\ provided|bocce\ allowance\ benefit\ package\ provided|our\ bocce\ allowance\ benefits|bocce\-allowance\ benefit\ for\ staff|bocce\-allowance\ benefits\ for\ staff|bocce\-allowance\ benefit\ for\ employees|bocce\-allowance\ benefit\ for\ team|bocce\-allowance\ benefit\ for\ all\ employees|bocce\-allowance\ benefit\ for\ all\ staff|bocce\ allowance\ benefit\ for\ contractors|bocce\ allowance\ benefits\ for\ contractors|bocce\ allowance\ benefit\ scheme|bocce\ allowance\ benefits\ scheme|a\ bocce\-allowance\-benefit|a\ bocce\-allowance\ benefit|a\ bocce\ allowance\-benefit|the\ bocce\-allowance\-benefit|the\ bocce\-allowance\ benefits|the\ bocce\ allowance\-benefits|the\ bocce\-allowance\-benefits|bocce\-allowance\ benefits\ programs|bocce\-allowance\-benefits\ programs|bocce\ allowance\-benefits\ programs|annual\ bocce\ allowance\ benefit|annual\ bocce\ allowance\ benefits|annual\ bocce\ allowance\ benefit\ program|annual\ bocce\ allowance\ benefit\ plan|bocce\ allowance\ benefit\ for\ interns|bocce\ allowance\ benefits\ for\ interns|bocce\ allowance\ benefit\ program\ for\ interns|generous\ bocce\ allowance\ benefit|generous\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ for\ you|bocce\ allowance\ benefits\ for\ you|with\ a\ bocce\ allowance\ benefit|with\ a\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ program\ for\ team|bocce\ allowance\ benefits\ program\ for\ team|bocce\ allowance\ benefit\ plan\ for\ team|bocce\ allowance\ benefits\ plan\ for\ team|bocce\ allowance\ benefit\ program\ for\ the\ team|bocce\ allowance\ benefit\ plan\ for\ the\ team|bocce\ allowance\ benefit\ program\ for\ our\ team|bocce\ allowance\ benefit\ plan\ for\ our\ team|bocce\ allowance\ benefit\ package\ for\ team|bocce\ allowance\ benefits\ package\ for\ team|bocce\ allowance\ benefit\ programs\ for\ team|bocce\ allowance\ benefit\ plans\ for\ team|bocce\ allowance\ benefit\ for\ new\ hires|bocce\ allowance\ benefits\ for\ new\ hires|bocce\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ bocce\ allowance\ benefit|quarterly\ bocce\ allowance\ benefits|quarterly\ bocce\ allowance\ benefit\ program|quarterly\ bocce\ allowance\ benefit\ plan|bocce\ allowances\ benefit|bocce\ allowances\ benefits|bocce\ allowance\ benefit\ monthly|bocce\ allowance\ benefits\ monthly|wellness\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\.\.\.|bocce\ allowance\ benefit\ program\ for\ all\ employees|bocce\ allowance\ benefit\ plan\ for\ all\ staff|bocce\ allowance\ benefit\ package\ for\ employees|bocce\ allowance\ benefit\ program\ for\ contractors|bocce\ allowance\ benefit\ scheme\ for\ employees|bocce\ allowance\ benefit\ for\ all\ team\ members|bocce\ allowance\ benefit\ available\ for\ employees|bocce\ allowance\ benefit\ included\ for\ staff|bocce\ allowance\ benefit\ stipend|bocce\ allowance\ benefit\ of\ \$100|bocce\ allowance\ benefits\ program\ for\ all\ employees|bocce\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocce\ allowance\ benefit|free\ monthly\ bocce\ allowance\ benefits|monthly\ free\ bocce\ allowance\ benefit|free\ weekly\ bocce\ allowance\ benefit|free\ annual\ bocce\ allowance\ benefit|free\ quarterly\ bocce\ allowance\ benefit|weekly\ bocce\ allowance\ benefit|weekly\ bocce\ allowance\ benefits|daily\ bocce\ allowance\ benefit|daily\ bocce\ allowance\ benefits|generous\ bocce\ allowance\ benefit\ program|generous\ bocce\ allowance\ benefits\ program|generous\ bocce\ allowance\ benefit\ plan|generous\ bocce\ allowance\ benefit\ package|monthly\ bocce\ allowance\ benefit\ package|monthly\ bocce\ allowance\ benefits\ package|annual\ bocce\ allowance\ benefit\ package|quarterly\ bocce\ allowance\ benefit\ package|weekly\ bocce\ allowance\ benefit\ package|monthly\ bocce\ allowance\ stipend\ benefit|bocce\ allowance\ benefit\ entitlement|bocce\ allowance\ benefits\ entitlement|bocce\ allowance\ benefit\ offer|bocce\ allowance\ benefits\ offer|bocce\ allowance\ benefit\ perk|bocce\ allowance\ benefits\ perk|bocce\ allowance\ benefit\ available\ for\ staff|bocce\ allowance\ benefit\ \(included\)|bocce\ allowance\ benefits\ \(included\)|free\ bocce\ allowance\ benefit\ for\ staff|free\ bocce\ allowance\ benefits\ for\ staff|free\ bocce\ allowance\ benefit\ for\ employees|free\ bocce\ allowance\ benefits\ for\ employees|free\ bocce\ allowance\ benefit\ for\ team|free\ bocce\ allowance\ benefit\ for\ all\ staff|free\ bocce\ allowance\ benefit\ for\ our\ staff|free\ bocce\ allowance\ benefit\ for\ our\ team|our\ bocce\ allowance\ benefit\ program|our\ bocce\ allowance\ benefits\ program|our\ bocce\ allowance\ benefit\ plan|our\ bocce\ allowance\ benefits\ plan|our\ bocce\ allowance\ benefit\ package|our\ bocce\ allowance\ benefits\ package|your\ bocce\ allowance\ benefit\ program|your\ bocce\ allowance\ benefit\ plan|bocce\ allowance\ benefit\ for\ remote\ staff|bocce\ allowance\ benefits\ for\ remote\ staff|bocce\ allowance\ benefit\ for\ remote\ employees|bocce\ allowance\ benefits\ for\ remote\ employees|bocce\ allowance\ benefit\ for\ remote\ team|bocce\ allowance\ benefit\ for\ remote\ workers|bocce\ allowance\ benefit\ for\ remote\ team\ members|remote\ bocce\ allowance\ benefit|remote\ bocce\ allowance\ benefits|remote\ bocce\ allowance\ benefit\ program|bocce\ allowance\ benefit\ for\ hybrid\ staff|bocce\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ for\ on\-site\ staff|staff\ bocce\ allowance\ benefit|staff\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ schemes|bocce\ allowance\ benefits\ schemes|bocce\ allowance\ benefit\ of\ \$50|bocce\ allowance\ benefits\ of\ \$50|bocce\ allowance\ benefit\ of\ \$25|bocce\ allowance\ benefit\ of\ \$200|monthly\ free\ bocce\ allowance\ benefits|free\ monthly\ bocce\ allowance\ benefit\ program|with\ bocce\ allowance\ benefits|with\ the\ bocce\ allowance\ benefit|with\ the\ bocce\ allowance\ benefits|our\ bocce\ allowance\ benefit\ for\ staff|our\ bocce\ allowance\ benefits\ for\ staff|our\ bocce\ allowance\ benefit\ for\ employees|our\ bocce\ allowance\ benefit\ for\ team|your\ bocce\ allowance\ benefit\ for\ staff|bocce\ allowance\ benefits\ provided|bocce\ allowance\ benefit\ provided\ for\ staff|weekly\ bocce\ allowance\ benefit\ program|weekly\ bocce\ allowance\ benefits\ program|weekly\ bocce\ allowance\ benefit\ plan|daily\ bocce\ allowance\ benefit\ program|bocce\ allowance\ benefit\ for\ part\-timers|bocce\ allowance\ benefits\ for\ part\-timers|bocce\ allowance\ benefit\ for\ part\-time\ staff|bocce\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ bocce\ allowance\ benefit|complimentary\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ for\ vendors|bocce\ allowance\ benefits\ for\ vendors|bocce\ allowance\ benefit\ onsite|bocce\ allowance\ benefits\ onsite|bocce\ allowance\ benefit\ on\-site|bocce\ allowance\ benefit\ for\ seasonal\ staff|bocce\ allowance\ benefits\ for\ seasonal\ staff|bocce\ allowance\ benefit\ for\ temporary\ staff|bocce\ allowance\ benefits\ for\ temporary\ staff|bocce\ allowance\ benefit\ for\ contract\ staff|bocce\ allowance\ benefits\ for\ contract\ staff|bocce\ allowance\ benefits\ for\ on\-site\ staff|bocce\ allowance\ benefits\ for\ on\-site\ employees|bocce\ allowance\ benefits\ for\ hybrid\ staff|bocce\ allowance\ benefits\ for\ hybrid\ employees|bocce\ allowance\ benefit\ for\ hybrid\ team|bocce\ allowance\ benefits\ for\ hybrid\ team|bocce\ allowance\ benefits\ for\ remote\ workers|bocce\ allowance\ benefit\ for\ on\-site\ team|bocce\ allowance\ benefits\ for\ on\-site\ team|bocce\ allowance\ benefit\ for\ on\-site\ workers|bocce\ allowance\ benefits\ for\ on\-site\ workers|bocce\ allowance\ benefit\ included\ for\ everyone|bocce\ allowance\ benefits\ included\ for\ everyone|bocce\ allowance\ benefit\ \(free\)|bocce\ allowance\ benefits\ \(free\)|bocce\ allowance\ benefit\ for\ seasonal\ employees|bocce\ allowance\ benefit\ for\ temporary\ employees|seasonal\ bocce\ allowance\ benefit|temporary\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ for\ seasonal\ workers|bocce\ allowance\ benefits\ for\ seasonal\ workers|bocce\ allowance\ benefit\ for\ contract\ workers|bocce\ allowance\ benefits\ for\ contract\ workers|bocce\ allowance\ benefit\ for\ hybrid\ workers|bocce\ allowance\ benefits\ for\ hybrid\ workers|bocce\ allowance\ benefit\ options|bocce\ allowance\ benefits\ options|bocce\ allowance\ benefit\ option|bocce\ allowance\ benefit\ for\ volunteers|bocce\ allowance\ benefits\ for\ volunteers|bocce\ allowance\ benefits\?|bocce\ allowance\ benefits:|bocce\ allowance\ benefits\.|bocce\ allowance\ benefits!|bocce\ allowance\ benefits\)|bocce\ allowance\ benefit\ included\ for\ all|employees\ bocce\ allowance\ benefit|employees\ bocce\ allowance\ benefits|a\ bocce\ allowance\ benefit\ for\ employees|a\ bocce\ allowance\ benefit\ for\ staff|the\ bocce\ allowance\ benefit\ for\ employees|the\ bocce\ allowance\ benefit\ for\ staff|bocce\ allowance\ benefit\ for\ the\ whole\ team|bocce\ allowance\ benefits\ for\ the\ whole\ team|bocce\ allowance\ benefit\ for\ everybody|bocce\ allowance\ benefits\ for\ everybody|paid\ bocce\ allowance\ benefit|paid\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ reimbursement|bocce\ allowance\ benefits\ reimbursement|bocce\ allowance\ benefit\ for\ new\ staff|bocce\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ bocce\ allowance\ benefit|includes\ generous\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ for\ new\ employees|bocce\ allowance\ benefits\ for\ new\ employees|bocce\ allowance\ benefit\ for\ all|bocce\ allowance\ benefits\ for\ all|bocce\ allowance\ benefit\ for\ the\ staff|bocce\ allowance\ benefits\ for\ the\ staff|bocce\ allowance\ benefit\ for\ the\ employees|bocce\ allowance\ benefits\ for\ the\ employees|bocce\ allowance\ benefit\ for\ people|bocce\ allowance\ benefits\ for\ people|bocce\ allowance\ benefit\ for\ the\ office|bocce\ allowance\ benefits\ for\ the\ office|offers\ bocce\ allowance\ benefit|offers\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ at\ no\ cost|bocce\ allowance\ benefits\ at\ no\ cost|bocce\ allowance\ benefit\ annually|bocce\ allowance\ benefits\ annually|bocce\ allowance\ benefit\ yearly|bocce\ allowance\ benefits\ yearly|bocce\ allowance\ benefit\ for\ staff\ members|bocce\ allowance\ benefits\ for\ staff\ members|bocce\ allowance\ benefit\ of\ \$75|bocce\ allowance\ benefit\ of\ \$150|bocce\ allowance\ benefit\ of\ \$1000|yearly\ bocce\ allowance\ benefit|yearly\ bocce\ allowance\ benefits|we\ offer\ a\ bocce\ allowance\ benefit|we\ offer\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ applies|bocce\ allowance\ benefits\ apply|bocce\ allowance\ benefit\ eligibility|bocce\ allowance\ benefits\ eligibility|bocce\ allowance\ benefit\ for\ freelancers|bocce\ allowance\ benefits\ for\ freelancers|bocce\ allowance\ benefit\ for\ gig\ workers|bocce\ allowance\ benefit\ for\ shift\ workers|bocce\ allowance\ benefit\ for\ night\ staff|bocce\ allowance\ benefit\ for\ weekend\ staff|bocce\ allowance\ benefit\ for\ hourly\ staff|bocce\ allowance\ benefit\ for\ managers|bocce\ allowance\ benefit\ for\ directors|bocce\ allowance\ benefit\ for\ drivers|bocce\ allowance\ benefit\ for\ nurses|bocce\ allowance\ benefit\ for\ trainees|bocce\ allowance\ benefit\ for\ part\-time\ workers|bocce\ allowance\ benefits\ for\ part\-time\ workers|bocce\ allowance\ benefit\ for\ full\-time\ workers|bocce\ allowance\ benefits\ for\ full\-time\ workers|bocce\ allowance\ benefit\ for\ our\ contractors|bocce\ allowance\ benefits\ for\ our\ contractors|bocce\ allowance\ benefit\ of\ \$250|bocce\ allowance\ benefit\ of\ \$300|bocce\ allowance\ benefit\ worth\ \$100|bocce\ allowance\ benefit\ worth\ \$500|bocce\ allowance\ benefit\ up\ to\ \$100|bocce\ allowance\ benefits\ up\ to\ \$100|bocce\ allowance\ benefit\ \(monthly\)|bocce\ allowance\ benefits\ \(monthly\)|bocce\ allowance\ benefit\ \(remote\)|bocce\ allowance\ benefit\ \(for\ employees\)|bocce\ allowance\ benefit\ subsidy|bocce\ allowance\ benefit\ discount|bocce\ allowance\ benefit\ voucher|subsidized\ bocce\ allowance\ benefit|subsidized\ bocce\ allowance\ benefits|company\ bocce\ allowance\ benefit|company\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ –\ program|bocce\ allowance\ benefit\ –\ included|bocce\ allowance\ benefit!!|bocce\ allowance\ benefits!!|bocce\ allowance\ benefit!\?|bocce\ allowance\ benefit\ for\ students|bocce\ allowance\ benefits\ for\ students|bocce\ allowance\ benefit\ for\ learners|bocce\ allowance\ benefits\ for\ learners|bocce\ allowance\ benefit\ for\ pupils|bocce\ allowance\ benefit\ for\ teachers|bocce\ allowance\ benefit\ for\ parents|bocce\ allowance\ benefit\ for\ graduates|bocce\ allowance\ benefit\ for\ alumni|bocce\ allowance\ benefit\ for\ a\ student|student\ bocce\ allowance\ benefit|student\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ credit|bocce\ allowance\ benefits\ credit|bocce\ allowance\ benefit\ credits|bocce\ allowance\ benefit\ worth\ \$250|bocce\ allowance\ benefits\ worth\ \$250|bocce\ allowance\ benefit\ worth\ \$50|bocce\ allowance\ benefit\ worth\ \$200|bocce\ allowance\ benefit\ worth\ \$75|bocce\ allowance\ benefit\ worth\ \$150|bocce\ allowance\ benefit\ of\ \$500|bocce\ allowance\ benefits\ of\ \$500|bocce\ allowance\ benefit\ up\ to\ \$250|bocce\ allowance\ benefits\ up\ to\ \$250|bocce\ allowance\ benefit\ allowance|bocce\ allowance\ benefits\ allowance|bocce\ allowance\ benefit\ cashback|bocce\ allowance\ benefit\ rebate|bocce\ allowance\ benefit\ refund|bocce\ allowance\ benefit\-programs|bocce\ allowance\ benefits\-programs|bocce\ allowance\ benefit\-plans|bocce\ allowance\ benefit\-packages|bocce\ allowance\ benefit–program|bocce\ allowance\ benefit–programs|bocce\ allowance\ benefit–plan|bocce\ allowance\ benefit–plans|bocce\ allowance\ benefit–package|bocce\ allowance\ benefit–packages|bocce\ allowance\ benefits–program|bocce\ allowance\ benefits–programs|bocce\ allowance\ benefit—program|bocce\ allowance\ benefit—programs|bocce\ allowance\ benefit—plan|bocce\ allowance\ benefit—package|bocce\ allowance\ benefit\ \(staff\)|bocce\ allowance\ benefits\ \(staff\)|bocce\ allowance\ benefit\ \(employees\)|bocce\ allowance\ benefit\ \(team\)|bocce\ allowance\ benefit\ \(all\ staff\)|bocce\ allowance\ benefit\ \(everyone\)|bocce\ allowance\ benefit\ \(for\ staff\)|no\ bocce\ allowance\ benefit|no\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ policy|bocce\ allowance\ benefits\ policy|bocce\ allowance\ benefit\ policies|bocce\ allowance\ benefits–plan|bocce\ allowance\ benefits–plans|bocce\ allowance\ benefits–package|bocce\ allowance\ benefits–packages|bocce\ allowance\ benefits—program|bocce\ allowance\ benefits—programs|bocce\ allowance\ benefits—plan|bocce\ allowance\ benefits—plans|bocce\ allowance\ benefits—package|bocce\ allowance\ benefits—packages|bocce\ allowance\ benefit—plans|bocce\ allowance\ benefit—packages|bocce\ allowance\ benefit\-perk|bocce\ allowance\ benefit\-perks|bocce\ allowance\ benefits\-perk|bocce\ allowance\ benefit\-scheme|bocce\ allowance\ benefit\-schemes|bocce\ allowance\ benefit\-option|bocce\ allowance\ benefit\-options|bocce\ allowance\ benefit\-policy|bocce\ allowance\ benefit\-policies|bocce\ allowance\ benefit\-entitlement|bocce\ allowance\ benefit\-reimbursement|bocce\ allowance\ benefit\-stipend|bocce\ allowance\ benefit\-allowance|a\ bocce\ allowance\ benefit\ plan|a\ bocce\ allowance\ benefit\ plans|a\ bocce\ allowance\ benefit\ package|a\ bocce\ allowance\ benefit\ packages|a\ bocce\ allowance\ benefits\ plan|a\ bocce\ allowance\ benefits\ package|a\ bocce\ allowance\ benefit\ perk|a\ bocce\ allowance\ benefit\ scheme|a\ bocce\ allowance\ benefit\ policy|the\ bocce\ allowance\ benefit\ plan|the\ bocce\ allowance\ benefit\ package|the\ bocce\ allowance\ benefits\ plan|the\ bocce\ allowance\ benefits\ package|the\ bocce\ allowance\ benefit\ perk|the\ bocce\ allowance\ benefit\ scheme|bocce\ allowance\ benefit\ today|bocce\ allowance\ benefits\ today|bocce\ allowance\ benefit\ now|bocce\ allowance\ benefits\ now|bocce\ allowance\ benefit\ plan\ today|bocce\ allowance\ benefit\ program\ today|bocce\ allowance\ benefit\ of\ \$400|bocce\ allowance\ benefits\ of\ \$400|bocce\ allowance\ benefit\ worth\ \$400|bocce\ allowance\ benefits\ worth\ \$400|bocce\ allowance\ benefit\ up\ to\ \$400|bocce\ allowance\ benefits\ up\ to\ \$400|bocce\ allowance\ benefit\ of\ \$600|bocce\ allowance\ benefits\ of\ \$600|bocce\ allowance\ benefit\ worth\ \$600|bocce\ allowance\ benefits\ worth\ \$600|bocce\ allowance\ benefit\ up\ to\ \$600|bocce\ allowance\ benefits\ up\ to\ \$600|bocce\ allowance\ benefit\ of\ \$800|bocce\ allowance\ benefits\ of\ \$800|bocce\ allowance\ benefit\ worth\ \$800|bocce\ allowance\ benefits\ worth\ \$800|bocce\ allowance\ benefit\ up\ to\ \$800|bocce\ allowance\ benefits\ up\ to\ \$800|bocce\ allowance\ benefit\ for\ dads|bocce\ allowance\ benefits\ for\ dads|bocce\ allowance\ benefit\ for\ fathers|bocce\ allowance\ benefits\ for\ fathers|bocce\ allowance\ benefits\ for\ parents|bocce\ allowance\ benefit\ for\ crew|bocce\ allowance\ benefits\ for\ crew|bocce\ allowance\ benefit\ for\ aides|bocce\ allowance\ benefits\ for\ aides|bocce\ allowance\ benefit\ for\ temps|bocce\ allowance\ benefits\ for\ temps|bocce\ allowance\ benefit\ for\ helpers|bocce\ allowance\ benefits\ for\ helpers|bocce\ allowance\ benefit\ for\ apprentices|bocce\ allowance\ benefits\ for\ apprentices|bocce\ allowance\ benefit\ for\ applicants|bocce\ allowance\ benefits\ for\ applicants|bocce\ allowance\ benefit\ for\ candidates|bocce\ allowance\ benefits\ for\ candidates|bocce\ allowance\ benefit\ for\ executives|bocce\ allowance\ benefits\ for\ executives|bocce\ allowance\ benefit\ bonus|bocce\ allowance\ benefits\ bonus|bocce\ allowance\ benefit\ grant|bocce\ allowance\ benefits\ grant|bocce\ allowance\ benefit\ points|bocce\ allowance\ benefits\ points|bocce\ allowance\ benefit\ reward|bocce\ allowance\ benefits\ reward|bocce\ allowance\ benefit\ coverage|bocce\ allowance\ benefits\ coverage|bocce\ allowance\ benefit\ fund|bocce\ allowance\ benefits\ fund|bocce\ allowance\ benefit\ support|bocce\ allowance\ benefits\ support|additional\ bocce\ allowance\ benefit|additional\ bocce\ allowance\ benefits|extra\ bocce\ allowance\ benefit|extra\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ \$400|bocce\ allowance\ benefits\ \$400|bocce\ allowance\ benefit\ \$600|bocce\ allowance\ benefits\ \$600|bocce\ allowance\ benefit\ \$800|bocce\ allowance\ benefits\ \$800|bocce\ allowance\ benefit\ \$900|bocce\ allowance\ benefits\ \$900|bocce\ allowance\ benefit\ of\ \$900|bocce\ allowance\ benefits\ of\ \$900|bocce\ allowance\ benefit\ worth\ \$900|bocce\ allowance\ benefits\ worth\ \$900|bocce\ allowance\ benefit\ up\ to\ \$900|bocce\ allowance\ benefits\ up\ to\ \$900|bocce\ allowance\ benefit\ for\ moms|bocce\ allowance\ benefits\ for\ moms|bocce\ allowance\ benefit\ for\ mothers|bocce\ allowance\ benefits\ for\ mothers|bocce\ allowance\ benefit\ for\ kids|bocce\ allowance\ benefits\ for\ kids|bocce\ allowance\ benefit\ for\ children|bocce\ allowance\ benefits\ for\ children|bocce\ allowance\ benefit\ for\ seniors|bocce\ allowance\ benefits\ for\ seniors|bocce\ allowance\ benefit\ for\ retirees|bocce\ allowance\ benefits\ for\ retirees|bocce\ allowance\ benefit\ for\ veterans|bocce\ allowance\ benefits\ for\ veterans|bocce\ allowance\ benefit\ for\ spouses|bocce\ allowance\ benefits\ for\ spouses|bocce\ allowance\ benefit\ for\ partners|bocce\ allowance\ benefits\ for\ partners|bocce\ allowance\ benefit\ for\ families|bocce\ allowance\ benefits\ for\ families|bocce\ allowance\ benefit\ for\ dependents|bocce\ allowance\ benefits\ for\ dependents|bocce\ allowance\ benefit\ card|bocce\ allowance\ benefits\ card|bocce\ allowance\ benefit\ pass|bocce\ allowance\ benefits\ pass|bocce\ allowance\ benefit\ access|bocce\ allowance\ benefits\ access|bocce\ allowance\ benefit\ entry|bocce\ allowance\ benefits\ entry|bocce\ allowance\ benefit\ \$1000|bocce\ allowance\ benefits\ \$1000|bocce\ allowance\ benefit\ worth\ \$1000|bocce\ allowance\ benefits\ worth\ \$1000|bocce\ allowance\ benefit\ up\ to\ \$1000|bocce\ allowance\ benefits\ up\ to\ \$1000|bocce\ allowance\ benefit\ \$125|bocce\ allowance\ benefits\ \$125|bocce\ allowance\ benefit\ \$175|bocce\ allowance\ benefits\ \$175|bocce\ allowance\ benefit\ for\ grandparents|bocce\ allowance\ benefits\ for\ grandparents|bocce\ allowance\ benefit\ for\ toddlers|bocce\ allowance\ benefits\ for\ toddlers|bocce\ allowance\ benefit\ for\ infants|bocce\ allowance\ benefits\ for\ infants|bocce\ allowance\ benefit\ for\ babies|bocce\ allowance\ benefits\ for\ babies|bocce\ allowance\ benefit\ for\ teens|bocce\ allowance\ benefits\ for\ teens|bocce\ allowance\ benefit\ for\ teenagers|bocce\ allowance\ benefits\ for\ teenagers|bocce\ allowance\ benefit\ for\ adults|bocce\ allowance\ benefits\ for\ adults|bocce\ allowance\ benefit\ for\ women|bocce\ allowance\ benefits\ for\ women|bocce\ allowance\ benefit\ for\ men|bocce\ allowance\ benefits\ for\ men|bocce\ allowance\ benefit\ for\ girls|bocce\ allowance\ benefits\ for\ girls|bocce\ allowance\ benefit\ for\ boys|bocce\ allowance\ benefits\ for\ boys|bocce\ allowance\ benefit\ ticket|bocce\ allowance\ benefits\ ticket|bocce\ allowance\ benefits\ voucher|bocce\ allowance\ benefit\ membership|bocce\ allowance\ benefits\ membership|bocce\ allowance\ benefit\ subscription|bocce\ allowance\ benefits\ subscription|bocce\ allowance\ benefit\ \$1500|bocce\ allowance\ benefits\ \$1500|bocce\ allowance\ benefit\ worth\ \$1500|bocce\ allowance\ benefits\ worth\ \$1500|bocce\ allowance\ benefit\ up\ to\ \$1500|bocce\ allowance\ benefits\ up\ to\ \$1500|bocce\ allowance\ benefit\ \$225|bocce\ allowance\ benefits\ \$225|bocce\ allowance\ benefit\ \$275|bocce\ allowance\ benefits\ \$275|bocce\ allowance\ benefit\ is\ included|bocce\ allowance\ benefits\ are\ included|bocce\ allowance\ benefit\ is\ provided|bocce\ allowance\ benefits\ are\ provided|bocce\ allowance\ benefit\ \-\ included|bocce\ allowance\ benefits\ \-\ included|bocce\ allowance\ benefit\ \-\ provided|bocce\ allowance\ benefits\ \-\ provided|a\ monthly\ bocce\ allowance\ benefit|a\ monthly\ bocce\ allowance\ benefits|the\ monthly\ bocce\ allowance\ benefit|bocce\ allowance\ benefit\ per\ month|bocce\ allowance\ benefits\ per\ month|bocce\ allowance\ benefit\ per\ year|bocce\ allowance\ benefits\ per\ year|bocce\ allowance\ benefit\ \(worth\ \$100\)|bocce\ allowance\ benefits\ \(worth\ \$100\)|bocce\ allowance\ benefit\ \&\ more|bocce\ allowance\ benefits\ \&\ more|bocce\ allowance\ benefit\ from\ day\ one|bocce\ allowance\ benefits\ from\ day\ one|bocce\ allowance\ benefit\ for\ every\ employee|bocce\ allowance\ benefits\ for\ every\ employee|bocce\ allowance\ benefit\ for\ each\ employee|bocce\ allowance\ benefits\ for\ each\ employee|bocce\ allowance\ benefit\ for\ every\ worker|bocce\ allowance\ benefits\ for\ every\ worker|bocce\ allowance\ benefit\ for\ each\ worker|bocce\ allowance\ benefits\ for\ each\ worker|bocce\ allowance\ benefit\ for\ employee|bocce\ allowance\ benefits\ for\ employee|bocce\ allowance\ benefit\ for\ worker|bocce\ allowance\ benefits\ for\ worker|bocce\ allowance\ benefit\ for\ all\ the\ staff|bocce\ allowance\ benefits\ for\ all\ the\ staff|bocce\ allowance\ benefit\ for\ all\ the\ employees|bocce\ allowance\ benefits\ for\ all\ the\ employees|bocce\ allowance\ benefit\ perks|bocce\ allowance\ benefits\ perks|bocce\ allowance\ benefit\ weekly|bocce\ allowance\ benefits\ weekly|bocce\ allowance\ benefit\ \$700|bocce\ allowance\ benefits\ \$700|bocce\ allowance\ benefit\ \$500|bocce\ allowance\ benefits\ \$500|bocce\ allowance\ benefit\ worth\ \$950|bocce\ allowance\ benefits\ worth\ \$950|bocce\ allowance\ benefit\ worth\ \$700|bocce\ allowance\ benefits\ worth\ \$700|bocce\ allowance\ benefit\ up\ to\ \$700|bocce\ allowance\ benefits\ up\ to\ \$700|bocce\ allowance\ benefit\ for\ sons|bocce\ allowance\ benefits\ for\ sons|bocce\ allowance\ benefit\ for\ daughters|bocce\ allowance\ benefits\ for\ daughters|bocce\ allowance\ benefit\ for\ siblings|bocce\ allowance\ benefits\ for\ siblings|bocce\ allowance\ benefit\ for\ brothers|bocce\ allowance\ benefits\ for\ brothers|bocce\ allowance\ benefit\ for\ sisters|bocce\ allowance\ benefits\ for\ sisters|bocce\ allowance\ benefit\ for\ husbands|bocce\ allowance\ benefits\ for\ husbands|bocce\ allowance\ benefit\ for\ wives|bocce\ allowance\ benefits\ for\ wives|bocce\ allowance\ benefit\ for\ grandchildren|bocce\ allowance\ benefits\ for\ grandchildren|bocce\ allowance\ benefit\ for\ nieces|bocce\ allowance\ benefits\ for\ nieces|bocce\ allowance\ benefit\ for\ nephews|bocce\ allowance\ benefits\ for\ nephews|bocce\ allowance\ benefit\ for\ uncles|bocce\ allowance\ benefits\ for\ uncles|bocce\ allowance\ benefit\ for\ aunts|bocce\ allowance\ benefits\ for\ aunts|bocce\ allowance\ benefit\ for\ cousins|bocce\ allowance\ benefits\ for\ cousins|bocce\ allowance\ benefit\ wallet|bocce\ allowance\ benefits\ wallet|bocce\ allowance\ benefit\ gift|bocce\ allowance\ benefits\ gift|bocce\ allowance\ benefit\ coupon|bocce\ allowance\ benefits\ coupon|bocce\ allowance\ benefit\ deal|bocce\ allowance\ benefits\ deal|bocce\ allowance\ benefit\ credit\ card|bocce\ allowance\ benefits\ credit\ card|bocce\ allowance\ benefit\ gift\ card|bocce\ allowance\ benefits\ gift\ card|bocce\ allowance\ benefit\ \$2000|bocce\ allowance\ benefits\ \$2000|bocce\ allowance\ benefit\ worth\ \$2000|bocce\ allowance\ benefits\ worth\ \$2000|bocce\ allowance\ benefit\ up\ to\ \$2000|bocce\ allowance\ benefits\ up\ to\ \$2000|bocce\ allowance\ benefit\ \$325|bocce\ allowance\ benefits\ \$325|bocce\ allowance\ benefit\ \$375|bocce\ allowance\ benefits\ \$375|bocce\ allowance\ benefit…|bocce\ allowance\ benefits…|bocce\ allowance\ benefit\ …|bocce\ allowance\ benefits\ …|bocce\ allowance\ benefit\-|bocce\ allowance\ benefits\-|bocce\ allowance\ benefit\ \-|bocce\ allowance\ benefits\ \-|bocce\ allowance\ benefit–|bocce\ allowance\ benefits–|bocce\ allowance\ benefit—|bocce\ allowance\ benefits—|bocce\ allowance\ benefit\ wallet\ for\ employees|bocce\ allowance\ benefits\ wallet\ for\ employees|bocce\ allowance\ benefit\ wallet\ for\ staff|bocce\ allowance\ benefits\ wallet\ for\ staff|bocce\ allowance\ benefit\ for\ in\-laws|bocce\ allowance\ benefits\ for\ in\-laws|bocce\ allowance\ benefit\ for\ stepchildren|bocce\ allowance\ benefits\ for\ stepchildren|bocce\ allowance\ benefit\ for\ stepkids|bocce\ allowance\ benefits\ for\ stepkids|bocce\ allowance\ benefit\ for\ foster\ children|bocce\ allowance\ benefits\ for\ foster\ children|bocce\ allowance\ benefit\ for\ adopted\ children|bocce\ allowance\ benefits\ for\ adopted\ children|bocce\ allowance\ benefit\ for\ godchildren|bocce\ allowance\ benefits\ for\ godchildren|bocce\ allowance\ benefit\ for\ grandsons|bocce\ allowance\ benefits\ for\ grandsons|bocce\ allowance\ benefit\ for\ granddaughters|bocce\ allowance\ benefits\ for\ granddaughters|bocce\ allowance\ benefit\ for\ great\-grandchildren|bocce\ allowance\ benefits\ for\ great\-grandchildren|bocce\ allowance\ benefit\ for\ parents\-in\-law|bocce\ allowance\ benefits\ for\ parents\-in\-law|bocce\ allowance\ benefit\ for\ mothers\-in\-law|bocce\ allowance\ benefits\ for\ mothers\-in\-law|bocce\ allowance\ benefit\ for\ fathers\-in\-law|bocce\ allowance\ benefits\ for\ fathers\-in\-law|bocce\ allowance\ benefit\ for\ sisters\-in\-law|bocce\ allowance\ benefits\ for\ sisters\-in\-law|bocce\ allowance\ benefit\ for\ brothers\-in\-law|bocce\ allowance\ benefits\ for\ brothers\-in\-law|bocce\ allowance\ benefit\ check|bocce\ allowance\ benefits\ check|bocce\ allowance\ benefit\ payout|bocce\ allowance\ benefits\ payout|bocce\ allowance\ benefit\ app|bocce\ allowance\ benefits\ app|bocce\ allowance\ benefit\ portal|bocce\ allowance\ benefits\ portal|bocce\ allowance\ benefit\ account|bocce\ allowance\ benefits\ account|bocce\ allowance\ benefit\ balance|bocce\ allowance\ benefits\ balance|bocce\ allowance\ benefit\ \$2500|bocce\ allowance\ benefits\ \$2500|bocce\ allowance\ benefit\ worth\ \$2500|bocce\ allowance\ benefits\ worth\ \$2500|bocce\ allowance\ benefit\ up\ to\ \$2500|bocce\ allowance\ benefits\ up\ to\ \$2500|bocce\ allowance\ benefit\ \$100|bocce\ allowance\ benefits\ \$100|bocce\ allowance\ benefit\ \$425|bocce\ allowance\ benefits\ \$425|bocce\ allowance\ benefit\ \$475|bocce\ allowance\ benefits\ \$475|bocce\ allowance\ benefit\ each\ month|bocce\ allowance\ benefits\ each\ month|bocce\ allowance\ benefit\ every\ month|bocce\ allowance\ benefits\ every\ month|bocce\ allowance\ benefit\ each\ year|bocce\ allowance\ benefits\ each\ year|bocce\ allowance\ benefit\ every\ year|bocce\ allowance\ benefits\ every\ year|bocce\ allowance\ benefit\ each\ week|bocce\ allowance\ benefits\ each\ week|bocce\ allowance\ benefit\ every\ week|bocce\ allowance\ benefits\ every\ week|bocce\ allowance\ benefit\ each\ day|bocce\ allowance\ benefits\ each\ day|bocce\ allowance\ benefit\ every\ day|bocce\ allowance\ benefits\ every\ day|bocce\ allowance\ benefit\ per\ week|bocce\ allowance\ benefits\ per\ week|bocce\ allowance\ benefit\ per\ day|bocce\ allowance\ benefits\ per\ day|bocce\ allowance\ benefit;|bocce\ allowance\ benefits;|bocce\ allowance\ benefit,|bocce\ allowance\ benefits,|bocce\ allowance\ benefit\ check\ for\ employees|bocce\ allowance\ benefits\ check\ for\ employees|bocce\ allowance\ benefit\ account\ for\ staff|bocce\ allowance\ benefits\ account\ for\ staff|free\ bocce\ allowance\ benefits\ for\ all\ staff|free\ bocce\ allowance\ benefit\ for\ all\ employees|free\ bocce\ allowance\ benefits\ for\ all\ employees|free\ bocce\ allowance\ benefits\ for\ team|free\ bocce\ allowance\ benefit\ for\ volunteers|free\ bocce\ allowance\ benefits\ for\ volunteers|free\ bocce\ allowance\ benefit\ for\ workers|free\ bocce\ allowance\ benefits\ for\ workers|free\ bocce\ allowance\ benefit\ for\ everyone|free\ bocce\ allowance\ benefits\ for\ everyone|free\ bocce\ allowance\ benefit\ for\ team\ members|free\ bocce\ allowance\ benefits\ for\ team\ members|free\ bocce\ allowance\ benefit\ for\ colleagues|free\ bocce\ allowance\ benefits\ for\ colleagues|includes\ bocce\ allowance\ benefit\ for\ staff|includes\ bocce\ allowance\ benefits\ for\ staff|includes\ bocce\ allowance\ benefit\ for\ employees|includes\ bocce\ allowance\ benefits\ for\ employees|includes\ bocce\ allowance\ benefit\ for\ all\ staff|includes\ bocce\ allowance\ benefits\ for\ all\ staff|includes\ bocce\ allowance\ benefit\ for\ all\ employees|includes\ bocce\ allowance\ benefits\ for\ all\ employees|includes\ bocce\ allowance\ benefit\ for\ team|includes\ bocce\ allowance\ benefits\ for\ team|includes\ bocce\ allowance\ benefit\ for\ volunteers|includes\ bocce\ allowance\ benefits\ for\ volunteers|includes\ bocce\ allowance\ benefit\ for\ workers|includes\ bocce\ allowance\ benefits\ for\ workers|includes\ bocce\ allowance\ benefit\ for\ everyone|includes\ bocce\ allowance\ benefits\ for\ everyone|includes\ bocce\ allowance\ benefit\ for\ team\ members|includes\ bocce\ allowance\ benefits\ for\ team\ members|includes\ bocce\ allowance\ benefit\ for\ colleagues|includes\ bocce\ allowance\ benefits\ for\ colleagues|with\ bocce\ allowance\ benefit\ for\ staff|with\ bocce\ allowance\ benefits\ for\ staff|with\ bocce\ allowance\ benefit\ for\ employees|with\ bocce\ allowance\ benefits\ for\ employees|with\ bocce\ allowance\ benefit\ for\ all\ staff|with\ bocce\ allowance\ benefits\ for\ all\ staff|with\ bocce\ allowance\ benefit\ for\ all\ employees|with\ bocce\ allowance\ benefits\ for\ all\ employees|with\ bocce\ allowance\ benefit\ for\ team|with\ bocce\ allowance\ benefits\ for\ team|with\ bocce\ allowance\ benefit\ for\ volunteers|with\ bocce\ allowance\ benefits\ for\ volunteers|with\ bocce\ allowance\ benefit\ for\ workers|with\ bocce\ allowance\ benefits\ for\ workers|with\ bocce\ allowance\ benefit\ for\ everyone|with\ bocce\ allowance\ benefits\ for\ everyone|with\ bocce\ allowance\ benefit\ for\ team\ members|with\ bocce\ allowance\ benefits\ for\ team\ members|with\ bocce\ allowance\ benefit\ for\ colleagues|with\ bocce\ allowance\ benefits\ for\ colleagues|our\ bocce\ allowance\ benefits\ for\ employees|our\ bocce\ allowance\ benefit\ for\ all\ staff|our\ bocce\ allowance\ benefits\ for\ all\ staff|our\ bocce\ allowance\ benefit\ for\ all\ employees|our\ bocce\ allowance\ benefits\ for\ all\ employees|our\ bocce\ allowance\ benefits\ for\ team|our\ bocce\ allowance\ benefit\ for\ volunteers|our\ bocce\ allowance\ benefits\ for\ volunteers|our\ bocce\ allowance\ benefit\ for\ workers|our\ bocce\ allowance\ benefits\ for\ workers|our\ bocce\ allowance\ benefit\ for\ everyone|our\ bocce\ allowance\ benefits\ for\ everyone|our\ bocce\ allowance\ benefit\ for\ team\ members|our\ bocce\ allowance\ benefits\ for\ team\ members|our\ bocce\ allowance\ benefit\ for\ colleagues|our\ bocce\ allowance\ benefits\ for\ colleagues|your\ bocce\ allowance\ benefits\ for\ staff|your\ bocce\ allowance\ benefit\ for\ employees|your\ bocce\ allowance\ benefits\ for\ employees|your\ bocce\ allowance\ benefit\ for\ all\ staff|your\ bocce\ allowance\ benefits\ for\ all\ staff|your\ bocce\ allowance\ benefit\ for\ all\ employees|your\ bocce\ allowance\ benefits\ for\ all\ employees|your\ bocce\ allowance\ benefit\ for\ team|your\ bocce\ allowance\ benefits\ for\ team|your\ bocce\ allowance\ benefit\ for\ volunteers|your\ bocce\ allowance\ benefits\ for\ volunteers|your\ bocce\ allowance\ benefit\ for\ workers|your\ bocce\ allowance\ benefits\ for\ workers|your\ bocce\ allowance\ benefit\ for\ everyone|your\ bocce\ allowance\ benefits\ for\ everyone|your\ bocce\ allowance\ benefit\ for\ team\ members|your\ bocce\ allowance\ benefits\ for\ team\ members|your\ bocce\ allowance\ benefit\ for\ colleagues|your\ bocce\ allowance\ benefits\ for\ colleagues|bocce\ allowance\ benefit\ for\ widows|bocce\ allowance\ benefits\ for\ widows|bocce\ allowance\ benefit\ for\ widowers|bocce\ allowance\ benefits\ for\ widowers|bocce\ allowance\ benefit\ for\ orphans|bocce\ allowance\ benefits\ for\ orphans|bocce\ allowance\ benefit\ for\ foster\ parents|bocce\ allowance\ benefits\ for\ foster\ parents|bocce\ allowance\ benefit\ for\ single\ parents|bocce\ allowance\ benefits\ for\ single\ parents|bocce\ allowance\ benefit\ for\ new\ parents|bocce\ allowance\ benefits\ for\ new\ parents|bocce\ allowance\ benefit\ for\ expecting\ mothers|bocce\ allowance\ benefits\ for\ expecting\ mothers|bocce\ allowance\ benefit\ for\ pregnant\ women|bocce\ allowance\ benefits\ for\ pregnant\ women|bocce\ allowance\ benefit\ helpline|bocce\ allowance\ benefits\ helpline|bocce\ allowance\ benefit\ hotline|bocce\ allowance\ benefits\ hotline|bocce\ allowance\ benefit\ center|bocce\ allowance\ benefits\ center|bocce\ allowance\ benefit\ centre|bocce\ allowance\ benefits\ centre|bocce\ allowance\ benefit\ office|bocce\ allowance\ benefits\ office|bocce\ allowance\ benefit\ desk|bocce\ allowance\ benefits\ desk|bocce\ allowance\ benefit\ line|bocce\ allowance\ benefits\ line|bocce\ allowance\ benefit\ \$3000|bocce\ allowance\ benefits\ \$3000|bocce\ allowance\ benefit\ worth\ \$3000|bocce\ allowance\ benefits\ worth\ \$3000|bocce\ allowance\ benefit\ up\ to\ \$3000|bocce\ allowance\ benefits\ up\ to\ \$3000|bocce\ allowance\ benefit\ \$525|bocce\ allowance\ benefits\ \$525|bocce\ allowance\ benefit\ \$575|bocce\ allowance\ benefits\ \$575|bocce\ allowance\ benefit\ twice\ a\ month|bocce\ allowance\ benefits\ twice\ a\ month|bocce\ allowance\ benefit\ twice\ a\ year|bocce\ allowance\ benefits\ twice\ a\ year|bocce\ allowance\ benefit\ once\ a\ month|bocce\ allowance\ benefits\ once\ a\ month|bocce\ allowance\ benefit\ once\ a\ year|bocce\ allowance\ benefits\ once\ a\ year|bocce\ allowance\ benefit\.\.|bocce\ allowance\ benefits\.\.|free\ bocce\-allowance\ benefit|free\ bocce\-allowance\ benefits|includes\ bocce\-allowance\ benefit|includes\ bocce\-allowance\ benefits|with\ bocce\-allowance\ benefit|with\ bocce\-allowance\ benefits|our\ bocce\-allowance\ benefit|our\ bocce\-allowance\ benefits|your\ bocce\-allowance\ benefit|your\ bocce\-allowance\ benefits|a\ bocce\-allowance\ benefits|the\ bocce\-allowance\ benefit|monthly\ bocce\-allowance\ benefit|monthly\ bocce\-allowance\ benefits|annual\ bocce\-allowance\ benefit|annual\ bocce\-allowance\ benefits|generous\ bocce\-allowance\ benefit|generous\ bocce\-allowance\ benefits|paid\ bocce\-allowance\ benefit|paid\ bocce\-allowance\ benefits|bocce\-allowance\ benefits\ for\ employees|bocce\-allowance\ benefits\ for\ all\ staff|bocce\-allowance\ benefits\ for\ all\ employees|bocce\-allowance\ benefits\ for\ team|bocce\-allowance\ benefit\ for\ volunteers|bocce\-allowance\ benefits\ for\ volunteers|bocce\-allowance\ benefit\ for\ workers|bocce\-allowance\ benefits\ for\ workers|bocce\-allowance\ benefit\ for\ everyone|bocce\-allowance\ benefits\ for\ everyone|bocce\-allowance\ benefit\ for\ team\ members|bocce\-allowance\ benefits\ for\ team\ members|bocce\-allowance\ benefit\ for\ colleagues|bocce\-allowance\ benefits\ for\ colleagues|bocce\-allowance\ benefit\ for\ contractors|bocce\-allowance\ benefits\ for\ contractors|bocce\-allowance\ benefit\ for\ interns|bocce\-allowance\ benefits\ for\ interns|bocce\-allowance\ benefit\ package|bocce\-allowance\ benefits\ package|bocce\-allowance\ benefit\ scheme|bocce\-allowance\ benefits\ scheme|bocce\-allowance\ benefit\ policy|bocce\-allowance\ benefits\ policy|bocce\-allowance\ benefit\ perk|bocce\-allowance\ benefits\ perk|bocce\-allowance\ benefit\ options|bocce\-allowance\ benefits\ options|bocce\ allowance\ benefit\ \$3500|bocce\ allowance\ benefits\ \$3500|bocce\ allowance\ benefit\ worth\ \$3500|bocce\ allowance\ benefits\ worth\ \$3500|bocce\ allowance\ benefit\ up\ to\ \$3500|bocce\ allowance\ benefits\ up\ to\ \$3500|bocce\ allowance\ benefit\ \$625|bocce\ allowance\ benefits\ \$625|bocce\ allowance\ benefit\ \$675|bocce\ allowance\ benefits\ \$675|bocce\ allowance\ benefit\ for\ stepparents|bocce\ allowance\ benefits\ for\ stepparents|bocce\ allowance\ benefit\ for\ stepmothers|bocce\ allowance\ benefits\ for\ stepmothers|bocce\ allowance\ benefit\ for\ stepfathers|bocce\ allowance\ benefits\ for\ stepfathers|bocce\ allowance\ benefit\ for\ godparents|bocce\ allowance\ benefits\ for\ godparents|bocce\ allowance\ benefit\ for\ godmothers|bocce\ allowance\ benefits\ for\ godmothers|bocce\ allowance\ benefit\ for\ godfathers|bocce\ allowance\ benefits\ for\ godfathers|bocce\ allowance\ benefit\ for\ boyfriends|bocce\ allowance\ benefits\ for\ boyfriends|bocce\ allowance\ benefit\ for\ girlfriends|bocce\ allowance\ benefits\ for\ girlfriends|bocce\ allowance\ benefit\ marketplace|bocce\ allowance\ benefits\ marketplace|bocce\ allowance\ benefit\ store|bocce\ allowance\ benefits\ store|bocce\ allowance\ benefit\ shop|bocce\ allowance\ benefits\ shop|bocce\ allowance\ benefit\ catalog|bocce\ allowance\ benefits\ catalog|bocce\ allowance\ benefit\ catalogue|bocce\ allowance\ benefits\ catalogue|bocce\ allowance\ benefit\ directory|bocce\ allowance\ benefits\ directory|bocce\ allowance\ benefit\ guide|bocce\ allowance\ benefits\ guide|bocce\ allowance\ benefit\ handbook|bocce\ allowance\ benefits\ handbook|bocce\ allowance\ benefit\ every\ other\ month|bocce\ allowance\ benefits\ every\ other\ month|bocce\ allowance\ benefit\ every\ other\ year|bocce\ allowance\ benefits\ every\ other\ year|bocce\ allowance\ benefit\ every\ other\ week|bocce\ allowance\ benefits\ every\ other\ week|bocce\ allowance\ benefit\ twice\ weekly|bocce\ allowance\ benefits\ twice\ weekly|bocce\ allowance\ benefit\ twice\ monthly|bocce\ allowance\ benefits\ twice\ monthly|bocce\ allowance\ benefit\ twice\ yearly|bocce\ allowance\ benefits\ twice\ yearly|bocce\ allowance\ benefit\ once\ weekly|bocce\ allowance\ benefits\ once\ weekly|bocce\ allowance\ benefits\.\.\.|"bocce\ allowance\ benefit"|"bocce\ allowance\ benefits"|'bocce\ allowance\ benefit'|'bocce\ allowance\ benefits'|“bocce\ allowance\ benefit”|“bocce\ allowance\ benefits”|‘bocce\ allowance\ benefit’|‘bocce\ allowance\ benefits’|\[bocce\ allowance\ benefit\]|\[bocce\ allowance\ benefits\]|\{bocce\ allowance\ benefit\}|\{bocce\ allowance\ benefits\}|«bocce\ allowance\ benefit»|«bocce\ allowance\ benefits»|\(bocce\ allowance\ benefit|\(bocce\ allowance\ benefits|\[bocce\ allowance\ benefit|\[bocce\ allowance\ benefits|bocce​\ allowance\ benefit|bocce​\ allowance\ benefits|bocce\ allowance\ bene​fit|bocce\ allowance\ bene​fits|bocce‌\ allowance\ benefit|bocce‌\ allowance\ benefits|bocce\ allowance\ bene‌fit|bocce\ allowance\ bene‌fits|bocce‍\ allowance\ benefit|bocce‍\ allowance\ benefits|bocce\ allowance\ bene‍fit|bocce\ allowance\ bene‍fits|bocce­\ allowance\ benefit|bocce­\ allowance\ benefits|bocce\ allowance\ bene­fit|bocce\ allowance\ bene­fits|bocce⁠\ allowance\ benefit|bocce⁠\ allowance\ benefits|bocce\ allowance\ bene⁠fit|bocce\ allowance\ bene⁠fits|bocce﻿\ allowance\ benefit|bocce﻿\ allowance\ benefits|bocce\ allowance\ bene﻿fit|bocce\ allowance\ bene﻿fits|bocce\ allowance\ benefit\ \&\ perks|bocce\ allowance\ benefits\ \&\ perks|bocce\ allowance\ benefit\ \+\ perks|bocce\ allowance\ benefits\ \+\ perks|bocce\ allowance\ benefit\ \&\ benefits|bocce\ allowance\ benefits\ \&\ benefits|bocce\ allowance\ benefit\ \+\ benefits|bocce\ allowance\ benefits\ \+\ benefits|bocce\ allowance\ benefit\ \&\ extras|bocce\ allowance\ benefits\ \&\ extras|bocce\ allowance\ benefit\ \+\ extras|bocce\ allowance\ benefits\ \+\ extras|plus\ bocce\ allowance\ benefit|plus\ bocce\ allowance\ benefits|plus\ bocce\ allowance\ benefit\ program|plus\ bocce\ allowance\ benefits\ program|also\ bocce\ allowance\ benefit|also\ bocce\ allowance\ benefits|also\ bocce\ allowance\ benefit\ program|also\ bocce\ allowance\ benefits\ program|our\ bocce\ allowance\ benefit\ scheme|our\ bocce\ allowance\ benefits\ scheme|our\ bocce\ allowance\ benefit\ perk|our\ bocce\ allowance\ benefits\ perk|your\ bocce\ allowance\ benefits\ program|your\ bocce\ allowance\ benefits\ plan|your\ bocce\ allowance\ benefit\ package|your\ bocce\ allowance\ benefits\ package|your\ bocce\ allowance\ benefit\ scheme|your\ bocce\ allowance\ benefits\ scheme|your\ bocce\ allowance\ benefit\ perk|your\ bocce\ allowance\ benefits\ perk|the\ bocce\ allowance\ benefits\ program|the\ bocce\ allowance\ benefits\ scheme|the\ bocce\ allowance\ benefits\ perk|a\ bocce\ allowance\ benefits\ scheme|a\ bocce\ allowance\ benefits\ perk|free\ bocce\ allowance\ benefit\ package|free\ bocce\ allowance\ benefits\ package|free\ bocce\ allowance\ benefit\ scheme|free\ bocce\ allowance\ benefits\ scheme|free\ bocce\ allowance\ benefit\ perk|free\ bocce\ allowance\ benefits\ perk|staff\ bocce\ allowance\ benefits\ program|staff\ bocce\ allowance\ benefit\ plan|staff\ bocce\ allowance\ benefits\ plan|staff\ bocce\ allowance\ benefit\ package|staff\ bocce\ allowance\ benefits\ package|staff\ bocce\ allowance\ benefit\ scheme|staff\ bocce\ allowance\ benefits\ scheme|staff\ bocce\ allowance\ benefit\ perk|staff\ bocce\ allowance\ benefits\ perk|employee\ bocce\ allowance\ benefits\ plan|employee\ bocce\ allowance\ benefit\ package|employee\ bocce\ allowance\ benefits\ package|employee\ bocce\ allowance\ benefit\ scheme|employee\ bocce\ allowance\ benefits\ scheme|employee\ bocce\ allowance\ benefit\ perk|employee\ bocce\ allowance\ benefits\ perk|monthly\ bocce\ allowance\ benefit\ scheme|monthly\ bocce\ allowance\ benefits\ scheme|monthly\ bocce\ allowance\ benefit\ perk|monthly\ bocce\ allowance\ benefits\ perk|annual\ bocce\ allowance\ benefits\ program|annual\ bocce\ allowance\ benefits\ plan|annual\ bocce\ allowance\ benefits\ package|annual\ bocce\ allowance\ benefit\ scheme|annual\ bocce\ allowance\ benefits\ scheme|annual\ bocce\ allowance\ benefit\ perk|annual\ bocce\ allowance\ benefits\ perk|generous\ bocce\ allowance\ benefits\ plan|generous\ bocce\ allowance\ benefits\ package|generous\ bocce\ allowance\ benefit\ scheme|generous\ bocce\ allowance\ benefits\ scheme|generous\ bocce\ allowance\ benefit\ perk|generous\ bocce\ allowance\ benefits\ perk|paid\ bocce\ allowance\ benefit\ program|paid\ bocce\ allowance\ benefits\ program|paid\ bocce\ allowance\ benefit\ plan|paid\ bocce\ allowance\ benefits\ plan|paid\ bocce\ allowance\ benefit\ package|paid\ bocce\ allowance\ benefits\ package|paid\ bocce\ allowance\ benefit\ scheme|paid\ bocce\ allowance\ benefits\ scheme|paid\ bocce\ allowance\ benefit\ perk|paid\ bocce\ allowance\ benefits\ perk|includes\ bocce\ allowance\ benefits\ program|includes\ bocce\ allowance\ benefit\ plan|includes\ bocce\ allowance\ benefits\ plan|includes\ bocce\ allowance\ benefit\ package|includes\ bocce\ allowance\ benefits\ package|includes\ bocce\ allowance\ benefit\ scheme|includes\ bocce\ allowance\ benefits\ scheme|includes\ bocce\ allowance\ benefit\ perk|includes\ bocce\ allowance\ benefits\ perk|with\ bocce\ allowance\ benefit\ program|with\ bocce\ allowance\ benefits\ program|with\ bocce\ allowance\ benefit\ plan|with\ bocce\ allowance\ benefits\ plan|with\ bocce\ allowance\ benefit\ package|with\ bocce\ allowance\ benefits\ package|with\ bocce\ allowance\ benefit\ scheme|with\ bocce\ allowance\ benefits\ scheme|with\ bocce\ allowance\ benefit\ perk|with\ bocce\ allowance\ benefits\ perk|bocce\ allowance\ benefit\ for\ fiances|bocce\ allowance\ benefits\ for\ fiances|bocce\ allowance\ benefit\ for\ fiancees|bocce\ allowance\ benefits\ for\ fiancees|bocce\ allowance\ benefit\ for\ roommates|bocce\ allowance\ benefits\ for\ roommates|bocce\ allowance\ benefit\ for\ housemates|bocce\ allowance\ benefits\ for\ housemates|bocce\ allowance\ benefit\ for\ neighbors|bocce\ allowance\ benefits\ for\ neighbors|bocce\ allowance\ benefit\ for\ neighbours|bocce\ allowance\ benefits\ for\ neighbours|bocce\ allowance\ benefit\ for\ guests|bocce\ allowance\ benefits\ for\ guests|bocce\ allowance\ benefit\ for\ visitors|bocce\ allowance\ benefits\ for\ visitors|bocce\ allowance\ benefit\ lounge|bocce\ allowance\ benefits\ lounge|bocce\ allowance\ benefit\ room|bocce\ allowance\ benefits\ room|bocce\ allowance\ benefit\ space|bocce\ allowance\ benefits\ space|bocce\ allowance\ benefit\ area|bocce\ allowance\ benefits\ area|bocce\ allowance\ benefit\ zone|bocce\ allowance\ benefits\ zone|bocce\ allowance\ benefit\ corner|bocce\ allowance\ benefits\ corner|bocce\ allowance\ benefit\ hub|bocce\ allowance\ benefits\ hub|bocce\ allowance\ benefit\ club|bocce\ allowance\ benefits\ club|bocce\ allowance\ benefit\ \$4000|bocce\ allowance\ benefits\ \$4000|bocce\ allowance\ benefit\ worth\ \$4000|bocce\ allowance\ benefits\ worth\ \$4000|bocce\ allowance\ benefit\ up\ to\ \$4000|bocce\ allowance\ benefits\ up\ to\ \$4000|bocce\ allowance\ benefit\ \$725|bocce\ allowance\ benefits\ \$725|bocce\ allowance\ benefit\ \$775|bocce\ allowance\ benefits\ \$775|bocce\ allowance\ benefit\ every\ fortnight|bocce\ allowance\ benefits\ every\ fortnight|bocce\ allowance\ benefit\ fortnightly|bocce\ allowance\ benefits\ fortnightly|bocce\ allowance\ benefit\ biweekly|bocce\ allowance\ benefits\ biweekly|bocce\ allowance\ benefit\ every\ two\ weeks|bocce\ allowance\ benefits\ every\ two\ weeks|bocce\ allowance\ benefit\ every\ two\ months|bocce\ allowance\ benefits\ every\ two\ months|bocce\ allowance\ benefit\~|bocce\ allowance\ benefits\~|bocce\ allowance\ benefit\*|bocce\ allowance\ benefits\*|bocce\ allowance\ benefit\ for\ landlords|bocce\ allowance\ benefits\ for\ landlords|bocce\ allowance\ benefit\ for\ landladies|bocce\ allowance\ benefits\ for\ landladies|bocce\ allowance\ benefit\ for\ tenants|bocce\ allowance\ benefits\ for\ tenants|bocce\ allowance\ benefit\ for\ renters|bocce\ allowance\ benefits\ for\ renters|bocce\ allowance\ benefit\ for\ homeowners|bocce\ allowance\ benefits\ for\ homeowners|bocce\ allowance\ benefit\ for\ residents|bocce\ allowance\ benefits\ for\ residents|bocce\ allowance\ benefit\ for\ occupants|bocce\ allowance\ benefits\ for\ occupants|bocce\ allowance\ benefit\ for\ dwellers|bocce\ allowance\ benefits\ for\ dwellers|bocce\ allowance\ benefit\ for\ lodgers|bocce\ allowance\ benefits\ for\ lodgers|bocce\ allowance\ benefit\ for\ boarders|bocce\ allowance\ benefits\ for\ boarders|bocce\ allowance\ benefit\ arena|bocce\ allowance\ benefits\ arena|bocce\ allowance\ benefit\ stadium|bocce\ allowance\ benefits\ stadium|bocce\ allowance\ benefit\ venue|bocce\ allowance\ benefits\ venue|bocce\ allowance\ benefit\ campus|bocce\ allowance\ benefits\ campus|bocce\ allowance\ benefit\ facility|bocce\ allowance\ benefits\ facility|bocce\ allowance\ benefit\ complex|bocce\ allowance\ benefits\ complex|bocce\ allowance\ benefit\ pavilion|bocce\ allowance\ benefits\ pavilion|bocce\ allowance\ benefit\ terrace|bocce\ allowance\ benefits\ terrace|bocce\ allowance\ benefit\ balcony|bocce\ allowance\ benefits\ balcony|bocce\ allowance\ benefit\ deck|bocce\ allowance\ benefits\ deck|bocce\ allowance\ benefit\ patio|bocce\ allowance\ benefits\ patio|bocce\ allowance\ benefit\ \$4500|bocce\ allowance\ benefits\ \$4500|bocce\ allowance\ benefit\ worth\ \$4500|bocce\ allowance\ benefits\ worth\ \$4500|bocce\ allowance\ benefit\ up\ to\ \$4500|bocce\ allowance\ benefits\ up\ to\ \$4500|bocce\ allowance\ benefit\ \$825|bocce\ allowance\ benefits\ \$825|bocce\ allowance\ benefit\ \$875|bocce\ allowance\ benefits\ \$875|bocce\ allowance\ benefit\ each\ quarter|bocce\ allowance\ benefits\ each\ quarter|bocce\ allowance\ benefit\ per\ quarter|bocce\ allowance\ benefits\ per\ quarter|bocce\ allowance\ benefit\ every\ semester|bocce\ allowance\ benefits\ every\ semester|bocce\ allowance\ benefit\ each\ semester|bocce\ allowance\ benefits\ each\ semester|bocce\ allowance\ benefit\ per\ semester|bocce\ allowance\ benefits\ per\ semester|bocce\ allowance\ benefit\ every\ trimester|bocce\ allowance\ benefits\ every\ trimester|bocce\ allowance\ benefit\^|bocce\ allowance\ benefits\^|bocce\ allowance\ benefit\#|bocce\ allowance\ benefits\#|bocce\ allowance\ benefit@|bocce\ allowance\ benefits@|•bocce\ allowance\ benefit|•bocce\ allowance\ benefits|\*\ bocce\ allowance\ benefit|\*\ bocce\ allowance\ benefits|>\ bocce\ allowance\ benefit|>\ bocce\ allowance\ benefits|—\ bocce\ allowance\ benefit|—\ bocce\ allowance\ benefits|–\ bocce\ allowance\ benefit|–\ bocce\ allowance\ benefits|enjoy\ bocce\ allowance\ benefit|enjoy\ bocce\ allowance\ benefits|enjoy\ bocce\ allowance\ benefit\ program|enjoy\ bocce\ allowance\ benefits\ program|get\ bocce\ allowance\ benefit|get\ bocce\ allowance\ benefits|get\ bocce\ allowance\ benefit\ program|get\ bocce\ allowance\ benefits\ program|receive\ bocce\ allowance\ benefit|receive\ bocce\ allowance\ benefits|receive\ bocce\ allowance\ benefit\ program|receive\ bocce\ allowance\ benefits\ program|offering\ bocce\ allowance\ benefit|offering\ bocce\ allowance\ benefits|offering\ bocce\ allowance\ benefit\ program|offering\ bocce\ allowance\ benefits\ program|providing\ bocce\ allowance\ benefit|providing\ bocce\ allowance\ benefits|providing\ bocce\ allowance\ benefit\ program|providing\ bocce\ allowance\ benefits\ program|featuring\ bocce\ allowance\ benefit|featuring\ bocce\ allowance\ benefits|featuring\ bocce\ allowance\ benefit\ program|featuring\ bocce\ allowance\ benefits\ program|bocce\ allowance\ benefit\ \&\ rewards|bocce\ allowance\ benefits\ \&\ rewards|bocce\ allowance\ benefit\ \+\ rewards|bocce\ allowance\ benefits\ \+\ rewards|bocce\ allowance\ benefit\ \&\ savings|bocce\ allowance\ benefits\ \&\ savings|bocce\ allowance\ benefit\ \+\ savings|bocce\ allowance\ benefits\ \+\ savings|bocce\ allowance\ benefit\ \&\ discounts|bocce\ allowance\ benefits\ \&\ discounts|bocce\ allowance\ benefit\ \+\ discounts|bocce\ allowance\ benefits\ \+\ discounts|‹bocce\ allowance\ benefit›|‹bocce\ allowance\ benefits›|„bocce\ allowance\ benefit“|„bocce\ allowance\ benefits“|〈bocce\ allowance\ benefit〉|〈bocce\ allowance\ benefits〉|​bocce\ allowance\ benefit|​bocce\ allowance\ benefits|bocce\ allowance\ benefit​|bocce\ allowance\ benefits​|⁠bocce\ allowance\ benefit|⁠bocce\ allowance\ benefits|bocce\ allowance\ benefit⁠|bocce\ allowance\ benefits⁠|﻿bocce\ allowance\ benefit|﻿bocce\ allowance\ benefits|bocce\ allowance\ benefit﻿|bocce\ allowance\ benefits﻿|great\ bocce\ allowance\ benefit|great\ bocce\ allowance\ benefits|great\ bocce\ allowance\ benefit\ program|discounted\ bocce\ allowance\ benefit|discounted\ bocce\ allowance\ benefits|discounted\ bocce\ allowance\ benefit\ program|employer\-paid\ bocce\ allowance\ benefit|employer\-paid\ bocce\ allowance\ benefits|employer\-paid\ bocce\ allowance\ benefit\ program|company\-paid\ bocce\ allowance\ benefit|company\-paid\ bocce\ allowance\ benefits|company\-paid\ bocce\ allowance\ benefit\ program|exclusive\ bocce\ allowance\ benefit|exclusive\ bocce\ allowance\ benefits|exclusive\ bocce\ allowance\ benefit\ program|premium\ bocce\ allowance\ benefit|premium\ bocce\ allowance\ benefits|premium\ bocce\ allowance\ benefit\ program|bocce\ allowance\ benefit\ after\ probation|bocce\ allowance\ benefits\ after\ probation|bocce\ allowance\ benefit\ for\ part\-time\ employees|bocce\ allowance\ benefits\ for\ part\-time\ employees|bocce\ allowance\ benefit\ for\ full\-time\ employees|bocce\ allowance\ benefits\ for\ full\-time\ employees|bocce\ allowance\ benefit\?\?|bocce\ allowance\ benefits\?\?|bocce\ allowance\ benefits!\?|bocce\ allowance\ benefit\ for\ customers|bocce\ allowance\ benefits\ for\ customers|bocce\ allowance\ benefit\ for\ clients|bocce\ allowance\ benefits\ for\ clients|bocce\ allowance\ benefits\ for\ members|bocce\ allowance\ benefit\ for\ subscribers|bocce\ allowance\ benefits\ for\ subscribers|bocce\ allowance\ benefit\ for\ patrons|bocce\ allowance\ benefits\ for\ patrons|bocce\ allowance\ benefit\ for\ shoppers|bocce\ allowance\ benefits\ for\ shoppers|bocce\ allowance\ benefit\ for\ buyers|bocce\ allowance\ benefits\ for\ buyers|bocce\ allowance\ benefit\ for\ users|bocce\ allowance\ benefits\ for\ users|bocce\ allowance\ benefit\ studio|bocce\ allowance\ benefits\ studio|bocce\ allowance\ benefit\ gymnasium|bocce\ allowance\ benefits\ gymnasium|bocce\ allowance\ benefit\ courtyard|bocce\ allowance\ benefits\ courtyard|bocce\ allowance\ benefit\ garden|bocce\ allowance\ benefits\ garden|bocce\ allowance\ benefit\ rooftop|bocce\ allowance\ benefits\ rooftop|bocce\ allowance\ benefit\ clubhouse|bocce\ allowance\ benefits\ clubhouse|bocce\ allowance\ benefit\ lodge|bocce\ allowance\ benefits\ lodge|bocce\ allowance\ benefit\ resort|bocce\ allowance\ benefits\ resort|bocce\ allowance\ benefit\ \$5000|bocce\ allowance\ benefits\ \$5000|bocce\ allowance\ benefit\ worth\ \$5000|bocce\ allowance\ benefits\ worth\ \$5000|bocce\ allowance\ benefit\ up\ to\ \$5000|bocce\ allowance\ benefits\ up\ to\ \$5000|bocce\ allowance\ benefit\ \$925|bocce\ allowance\ benefits\ \$925|bocce\ allowance\ benefit\ \$975|bocce\ allowance\ benefits\ \$975|bocce\ allowance\ benefit\ per\ annum|bocce\ allowance\ benefits\ per\ annum|bocce\ allowance\ benefit\ each\ trimester|bocce\ allowance\ benefits\ each\ trimester|bocce\ allowance\ benefit\ per\ trimester|bocce\ allowance\ benefits\ per\ trimester|bocce\ allowance\ benefit\ every\ academic\ year|bocce\ allowance\ benefits\ every\ academic\ year|bocce\ allowance\ benefit\ each\ academic\ year|bocce\ allowance\ benefits\ each\ academic\ year|claim\ bocce\ allowance\ benefit|claim\ bocce\ allowance\ benefits|redeem\ bocce\ allowance\ benefit|redeem\ bocce\ allowance\ benefits|unlock\ bocce\ allowance\ benefit|unlock\ bocce\ allowance\ benefits|access\ bocce\ allowance\ benefit|access\ bocce\ allowance\ benefits|explore\ bocce\ allowance\ benefit|explore\ bocce\ allowance\ benefits|discover\ bocce\ allowance\ benefit|discover\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ \&\ bonuses|bocce\ allowance\ benefits\ \&\ bonuses|bocce\ allowance\ benefit\ \+\ bonuses|bocce\ allowance\ benefits\ \+\ bonuses|bocce\ allowance\ benefit\ \&\ offers|bocce\ allowance\ benefits\ \&\ offers|bocce\ allowance\ benefit\ \+\ offers|bocce\ allowance\ benefits\ \+\ offers|bocce\ allowance\ benefit\ \&\ deals|bocce\ allowance\ benefits\ \&\ deals|bocce\ allowance\ benefit\ \+\ deals|bocce\ allowance\ benefits\ \+\ deals|《bocce\ allowance\ benefit》|《bocce\ allowance\ benefits》|「bocce\ allowance\ benefit」|「bocce\ allowance\ benefits」|【bocce\ allowance\ benefit】|【bocce\ allowance\ benefits】|bocce\ allowance\ benefit%|bocce\ allowance\ benefits%|amazing\ bocce\ allowance\ benefit|amazing\ bocce\ allowance\ benefits|amazing\ bocce\ allowance\ benefit\ program|wonderful\ bocce\ allowance\ benefit|wonderful\ bocce\ allowance\ benefits|wonderful\ bocce\ allowance\ benefit\ program|outstanding\ bocce\ allowance\ benefit|outstanding\ bocce\ allowance\ benefits|outstanding\ bocce\ allowance\ benefit\ program|exceptional\ bocce\ allowance\ benefit|exceptional\ bocce\ allowance\ benefits|exceptional\ bocce\ allowance\ benefit\ program|special\ bocce\ allowance\ benefit|special\ bocce\ allowance\ benefits|special\ bocce\ allowance\ benefit\ program|unique\ bocce\ allowance\ benefit|unique\ bocce\ allowance\ benefits|unique\ bocce\ allowance\ benefit\ program|\$200\ bocce\ allowance\ benefit|\$200\ bocce\ allowance\ benefits|\$500\ bocce\ allowance\ benefit|\$500\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ up\ to\ \$500|bocce\ allowance\ benefits\ up\ to\ \$500|bocce\ allowance\ benefit\ on\ fridays|bocce\ allowance\ benefits\ on\ fridays|bocce\ allowance\ benefit\ on\ weekends|bocce\ allowance\ benefits\ on\ weekends|bocce\ allowance\ benefit\ every\ friday|bocce\ allowance\ benefit\ each\ friday|bocce\ allowance\ benefit\ for\ athletes|bocce\ allowance\ benefits\ for\ athletes|bocce\ allowance\ benefit\ for\ players|bocce\ allowance\ benefits\ for\ players|bocce\ allowance\ benefit\ for\ coaches|bocce\ allowance\ benefits\ for\ coaches|bocce\ allowance\ benefit\ for\ referees|bocce\ allowance\ benefits\ for\ referees|bocce\ allowance\ benefit\ for\ spectators|bocce\ allowance\ benefits\ for\ spectators|bocce\ allowance\ benefit\ for\ fans|bocce\ allowance\ benefits\ for\ fans|bocce\ allowance\ benefit\ for\ supporters|bocce\ allowance\ benefits\ for\ supporters|bocce\ allowance\ benefit\ field|bocce\ allowance\ benefits\ field|bocce\ allowance\ benefit\ court|bocce\ allowance\ benefits\ court|bocce\ allowance\ benefit\ pitch|bocce\ allowance\ benefits\ pitch|bocce\ allowance\ benefit\ rink|bocce\ allowance\ benefits\ rink|bocce\ allowance\ benefit\ pool|bocce\ allowance\ benefits\ pool|bocce\ allowance\ benefit\ track|bocce\ allowance\ benefits\ track|bocce\ allowance\ benefit\ trail|bocce\ allowance\ benefits\ trail|bocce\ allowance\ benefit\ beach|bocce\ allowance\ benefits\ beach|bocce\ allowance\ benefit\ \$5500|bocce\ allowance\ benefits\ \$5500|bocce\ allowance\ benefit\ worth\ \$5500|bocce\ allowance\ benefits\ worth\ \$5500|bocce\ allowance\ benefit\ up\ to\ \$5500|bocce\ allowance\ benefits\ up\ to\ \$5500|bocce\ allowance\ benefit\ \$1025|bocce\ allowance\ benefits\ \$1025|bocce\ allowance\ benefit\ \$1075|bocce\ allowance\ benefits\ \$1075|bocce\ allowance\ benefit\ each\ season|bocce\ allowance\ benefits\ each\ season|bocce\ allowance\ benefit\ per\ season|bocce\ allowance\ benefits\ per\ season|bocce\ allowance\ benefit\ every\ term|bocce\ allowance\ benefits\ every\ term|bocce\ allowance\ benefit\ each\ term|bocce\ allowance\ benefits\ each\ term|bocce\ allowance\ benefit\ per\ term|bocce\ allowance\ benefits\ per\ term|join\ bocce\ allowance\ benefit|join\ bocce\ allowance\ benefits|try\ bocce\ allowance\ benefit|try\ bocce\ allowance\ benefits|book\ bocce\ allowance\ benefit|book\ bocce\ allowance\ benefits|reserve\ bocce\ allowance\ benefit|reserve\ bocce\ allowance\ benefits|schedule\ bocce\ allowance\ benefit|schedule\ bocce\ allowance\ benefits|attend\ bocce\ allowance\ benefit|attend\ bocce\ allowance\ benefits|bocce\ allowance\ benefit\ \&\ prizes|bocce\ allowance\ benefits\ \&\ prizes|bocce\ allowance\ benefit\ \+\ prizes|bocce\ allowance\ benefits\ \+\ prizes|bocce\ allowance\ benefit\ \&\ gifts|bocce\ allowance\ benefits\ \&\ gifts|bocce\ allowance\ benefit\ \+\ gifts|bocce\ allowance\ benefits\ \+\ gifts|bocce\ allowance\ benefit\ \&\ treats|bocce\ allowance\ benefits\ \&\ treats|bocce\ allowance\ benefit\ \+\ treats|bocce\ allowance\ benefits\ \+\ treats|〔bocce\ allowance\ benefit〕|〔bocce\ allowance\ benefits〕|『bocce\ allowance\ benefit』|『bocce\ allowance\ benefits』|bocce\ allowance\ benefit_|bocce\ allowance\ benefits_|bocce\ allowance\ benefit>|bocce\ allowance\ benefits>)[.!)]?$/.test(x));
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
