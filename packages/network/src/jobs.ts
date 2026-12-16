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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:swing\ ticket\ benefit|swing\ ticket\ benefit\ program|swing\ ticket\ provided\ benefit|swing\ ticket\ allowance\ benefit|swing\ ticket\ stipend\ benefit|swing\ ticket\ coverage\ benefit|swing\ ticket\ perk\ benefit\ program|swing\ ticket\ access\ benefit\ program|swing\ ticket\ benefit\ provided|employee\ swing\ ticket\ benefit|swing\ ticket\ benefit\ program\ provided|swing\ ticket\ benefits|swing\ ticket\ benefit\ included|swing\ ticket\ benefit\ package|includes\ swing\ ticket\ benefit|free\ swing\ ticket\ benefit|swing\ ticket\ benefit\-program|swing\-ticket\ benefit\-program|swing\ ticket\ benefit\ plan|swing\ ticket\ benefit\ offered|swing\ ticket\ benefits\ program|swing\ ticket\-benefit|swing\-ticket\ benefit|swing\-ticket\-benefit|swing\ ticket\-benefit\ program|swing\ ticket\ benefits\ package|employee\ swing\ ticket\ benefits|swing\ ticket\ benefits\ included|swing\-ticket\ benefits|swing\ ticket\ benefits\ plan|swing\ ticket\ benefits\ offered|includes\ swing\ ticket\ benefits|free\ swing\ ticket\ benefits|a\ swing\ ticket\ benefit|the\ swing\ ticket\ benefit|\(swing\ ticket\ benefit\)|swing\ ticket\ benefit\?|swing\ ticket\ benefit:|swing\ ticket\ benefits\ program\ provided|swing–ticket\ benefit|a\ swing\ ticket\ benefits|the\ swing\ ticket\ benefits|free\ swing\ ticket\ benefits\ program|includes\ swing\ ticket\ benefit\ program|free\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ available|swing\ ticket\ benefits\ available|employee\ swing\ ticket\ benefits\ program|our\ swing\ ticket\ benefit|with\ swing\ ticket\ benefit|swing\ ticket–benefit|swing\ ticket\ benefit\ for\ employees|swing\ ticket\ benefits\ for\ employees|swing\ ticket\ benefit\ for\ all\ employees|swing\ ticket\ benefits\ for\ all\ employees|swing\ ticket\ benefit\ for\ staff|swing\ ticket\ benefits\ for\ staff|swing\ ticket\ benefit\ for\ all\ staff|swing\ ticket\ benefits\ for\ all\ staff|swing—ticket\ benefit|swing\ ticket—benefit|swing—ticket\ benefits|swing\ ticket—benefits|swing–ticket\ benefits|swing\ ticket–benefits|swing\ ticket\-benefits|swing\-ticket\-benefits|swing\ ticket\-benefits\ program|swing\-ticket\ benefits\ program|swing\-ticket\ benefit\ program|swing\-ticket\ benefit\ plan|swing\-ticket\ benefits\ plan|swing\ ticket\ benefit\ programs|swing\ ticket\ benefits\ programs|swing\ ticket\ benefits\-program|swing–ticket\ benefit\ program|swing—ticket\ benefit\ program|a\ swing\ ticket\ benefit\ program|the\ swing\ ticket\ benefit\ program|a\ swing\ ticket\ benefits\ program|swing–ticket–benefit|swing–ticket–benefits|swing—ticket—benefit|swing\ ticket\ benefit\ for\ team|swing\ ticket\ benefits\ for\ team|swing\ ticket\ benefit\ for\ the\ team|swing\ ticket\ benefits\ for\ the\ team|including\ swing\ ticket\ benefit|including\ swing\ ticket\ benefits|includes\ a\ swing\ ticket\ benefit|includes\ the\ swing\ ticket\ benefit|including\ a\ swing\ ticket\ benefit|including\ the\ swing\ ticket\ benefit|your\ swing\ ticket\ benefit|swing\ ticket\ benefit\ packages|swing\ ticket\ benefit\ plans|swing\ ticket\ benefits\ packages|swing\ ticket\ benefits\ plans|swing\ ticket\ benefit\ for\ everyone|swing\ ticket\ benefits\ for\ everyone|swing\ ticket\ benefit\ for\ members|swing\ ticket\ benefit\ for\ workers|swing—ticket—benefits|swing\ ticket\ benefit\ for\ team\ members|swing\ ticket\ benefits\ for\ team\ members|swing\ ticket\ benefit\ for\ colleagues|swing\ ticket\ benefits\ for\ colleagues|swing\ ticket\ benefit\ for\ teammates|swing\ ticket\ benefits\ for\ teammates|swing\ ticket\ benefits\ for\ workers|swing\ ticket\ benefit\ for\ all\ workers|swing\ ticket\ benefit\ for\ personnel|swing\ ticket\ benefits\ for\ personnel|swing\ ticket\ benefits\ for\ all\ workers|swing\ ticket\ benefit\ for\ all\ colleagues|swing\ ticket\ benefits\ for\ all\ colleagues|swing\ ticket\ benefit\ for\ all\ teammates|swing\ ticket\ benefits\ for\ all\ teammates|swing\ ticket\ benefit\ for\ all\ personnel|swing\ ticket\ benefits\ for\ all\ personnel|swing\ ticket\ benefits\ for\ all\ members|swing\ ticket\ benefit\ for\ all\ members|swing\ ticket\ benefit\ program\ for\ employees|swing\ ticket\ benefits\ program\ for\ employees|swing\ ticket\ benefit\ plan\ for\ staff|swing\ ticket\ benefits\ plan\ for\ staff|swing\ ticket\ benefit\ program\ for\ staff|swing\ ticket\ benefit\ plan\ for\ employees|swing\ ticket\ benefits\ program\ for\ staff|swing\ ticket\ benefits\ plan\ for\ employees|swing\ ticket\ benefit\ for\ our\ staff|swing\ ticket\ benefits\ for\ our\ staff|swing\ ticket\ benefit\ for\ our\ team|swing\ ticket\ benefits\ for\ our\ team|swing\ ticket\ benefit\ for\ our\ employees|employee\ swing\ ticket\ benefit\ program|employee\ swing\ ticket\ benefit\ plan|employees\ swing\ ticket\ benefit\ program|staff\ swing\ ticket\ benefit\ program|monthly\ swing\ ticket\ benefit|monthly\ swing\ ticket\ benefits|monthly\ swing\ ticket\ benefit\ program|monthly\ swing\ ticket\ benefits\ program|monthly\ swing\ ticket\ benefit\ plan|monthly\ swing\ ticket\ benefits\ plan|free\ swing\ ticket\ benefit\ plan|free\ swing\ ticket\ benefits\ plan|swing\ ticket\ benefit\ plan\ provided|swing\ ticket\ benefits\ plan\ provided|swing\ ticket\ benefit\ package\ provided|our\ swing\ ticket\ benefits|swing\-ticket\ benefit\ for\ staff|swing\-ticket\ benefits\ for\ staff|swing\-ticket\ benefit\ for\ employees|swing\-ticket\ benefit\ for\ team|swing\-ticket\ benefit\ for\ all\ employees|swing\-ticket\ benefit\ for\ all\ staff|swing\ ticket\ benefit\ for\ contractors|swing\ ticket\ benefits\ for\ contractors|swing\ ticket\ benefit\ scheme|swing\ ticket\ benefits\ scheme|a\ swing\-ticket\-benefit|a\ swing\-ticket\ benefit|a\ swing\ ticket\-benefit|the\ swing\-ticket\-benefit|the\ swing\-ticket\ benefits|the\ swing\ ticket\-benefits|the\ swing\-ticket\-benefits|swing\-ticket\ benefits\ programs|swing\-ticket\-benefits\ programs|swing\ ticket\-benefits\ programs|annual\ swing\ ticket\ benefit|annual\ swing\ ticket\ benefits|annual\ swing\ ticket\ benefit\ program|annual\ swing\ ticket\ benefit\ plan|swing\ ticket\ benefit\ for\ interns|swing\ ticket\ benefits\ for\ interns|swing\ ticket\ benefit\ program\ for\ interns|generous\ swing\ ticket\ benefit|generous\ swing\ ticket\ benefits|swing\ ticket\ benefit\ for\ you|swing\ ticket\ benefits\ for\ you|with\ a\ swing\ ticket\ benefit|with\ a\ swing\ ticket\ benefits|swing\ ticket\ benefit\ program\ for\ team|swing\ ticket\ benefits\ program\ for\ team|swing\ ticket\ benefit\ plan\ for\ team|swing\ ticket\ benefits\ plan\ for\ team|swing\ ticket\ benefit\ program\ for\ the\ team|swing\ ticket\ benefit\ plan\ for\ the\ team|swing\ ticket\ benefit\ program\ for\ our\ team|swing\ ticket\ benefit\ plan\ for\ our\ team|swing\ ticket\ benefit\ package\ for\ team|swing\ ticket\ benefits\ package\ for\ team|swing\ ticket\ benefit\ programs\ for\ team|swing\ ticket\ benefit\ plans\ for\ team|swing\ ticket\ benefit\ for\ new\ hires|swing\ ticket\ benefits\ for\ new\ hires|swing\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ swing\ ticket\ benefit|quarterly\ swing\ ticket\ benefits|quarterly\ swing\ ticket\ benefit\ program|quarterly\ swing\ ticket\ benefit\ plan|swing\ tickets\ benefit|swing\ tickets\ benefits|swing\ ticket\ benefit\ monthly|swing\ ticket\ benefits\ monthly|wellness\ swing\ ticket\ benefit|swing\ ticket\ benefit\.\.\.|swing\ ticket\ benefit\ program\ for\ all\ employees|swing\ ticket\ benefit\ plan\ for\ all\ staff|swing\ ticket\ benefit\ package\ for\ employees|swing\ ticket\ benefit\ program\ for\ contractors|swing\ ticket\ benefit\ scheme\ for\ employees|swing\ ticket\ benefit\ for\ all\ team\ members|swing\ ticket\ benefit\ available\ for\ employees|swing\ ticket\ benefit\ included\ for\ staff|swing\ ticket\ benefit\ stipend|swing\ ticket\ benefit\ of\ \$100|swing\ ticket\ benefits\ program\ for\ all\ employees|swing\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ swing\ ticket\ benefit|free\ monthly\ swing\ ticket\ benefits|monthly\ free\ swing\ ticket\ benefit|free\ weekly\ swing\ ticket\ benefit|free\ annual\ swing\ ticket\ benefit|free\ quarterly\ swing\ ticket\ benefit|weekly\ swing\ ticket\ benefit|weekly\ swing\ ticket\ benefits|daily\ swing\ ticket\ benefit|daily\ swing\ ticket\ benefits|generous\ swing\ ticket\ benefit\ program|generous\ swing\ ticket\ benefits\ program|generous\ swing\ ticket\ benefit\ plan|generous\ swing\ ticket\ benefit\ package|monthly\ swing\ ticket\ benefit\ package|monthly\ swing\ ticket\ benefits\ package|annual\ swing\ ticket\ benefit\ package|quarterly\ swing\ ticket\ benefit\ package|weekly\ swing\ ticket\ benefit\ package|monthly\ swing\ ticket\ stipend\ benefit|swing\ ticket\ benefit\ entitlement|swing\ ticket\ benefits\ entitlement|swing\ ticket\ benefit\ offer|swing\ ticket\ benefits\ offer|swing\ ticket\ benefit\ perk|swing\ ticket\ benefits\ perk|swing\ ticket\ benefit\ available\ for\ staff|swing\ ticket\ benefit\ \(included\)|swing\ ticket\ benefits\ \(included\)|free\ swing\ ticket\ benefit\ for\ staff|free\ swing\ ticket\ benefits\ for\ staff|free\ swing\ ticket\ benefit\ for\ employees|free\ swing\ ticket\ benefits\ for\ employees|free\ swing\ ticket\ benefit\ for\ team|free\ swing\ ticket\ benefit\ for\ all\ staff|free\ swing\ ticket\ benefit\ for\ our\ staff|free\ swing\ ticket\ benefit\ for\ our\ team|our\ swing\ ticket\ benefit\ program|our\ swing\ ticket\ benefits\ program|our\ swing\ ticket\ benefit\ plan|our\ swing\ ticket\ benefits\ plan|our\ swing\ ticket\ benefit\ package|our\ swing\ ticket\ benefits\ package|your\ swing\ ticket\ benefit\ program|your\ swing\ ticket\ benefit\ plan|swing\ ticket\ benefit\ for\ remote\ staff|swing\ ticket\ benefits\ for\ remote\ staff|swing\ ticket\ benefit\ for\ remote\ employees|swing\ ticket\ benefits\ for\ remote\ employees|swing\ ticket\ benefit\ for\ remote\ team|swing\ ticket\ benefit\ for\ remote\ workers|swing\ ticket\ benefit\ for\ remote\ team\ members|remote\ swing\ ticket\ benefit|remote\ swing\ ticket\ benefits|remote\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ for\ hybrid\ staff|swing\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ swing\ ticket\ benefit|swing\ ticket\ benefit\ for\ on\-site\ staff|staff\ swing\ ticket\ benefit|staff\ swing\ ticket\ benefits|swing\ ticket\ benefit\ schemes|swing\ ticket\ benefits\ schemes|swing\ ticket\ benefit\ of\ \$50|swing\ ticket\ benefits\ of\ \$50|swing\ ticket\ benefit\ of\ \$25|swing\ ticket\ benefit\ of\ \$200|monthly\ free\ swing\ ticket\ benefits|free\ monthly\ swing\ ticket\ benefit\ program|with\ swing\ ticket\ benefits|with\ the\ swing\ ticket\ benefit|with\ the\ swing\ ticket\ benefits|our\ swing\ ticket\ benefit\ for\ staff|our\ swing\ ticket\ benefits\ for\ staff|our\ swing\ ticket\ benefit\ for\ employees|our\ swing\ ticket\ benefit\ for\ team|your\ swing\ ticket\ benefit\ for\ staff|swing\ ticket\ benefits\ provided|swing\ ticket\ benefit\ provided\ for\ staff|weekly\ swing\ ticket\ benefit\ program|weekly\ swing\ ticket\ benefits\ program|weekly\ swing\ ticket\ benefit\ plan|daily\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ for\ part\-timers|swing\ ticket\ benefits\ for\ part\-timers|swing\ ticket\ benefit\ for\ part\-time\ staff|swing\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ swing\ ticket\ benefit|complimentary\ swing\ ticket\ benefits|swing\ ticket\ benefit\ for\ vendors|swing\ ticket\ benefits\ for\ vendors|swing\ ticket\ benefit\ onsite|swing\ ticket\ benefits\ onsite|swing\ ticket\ benefit\ on\-site|swing\ ticket\ benefit\ for\ seasonal\ staff|swing\ ticket\ benefits\ for\ seasonal\ staff|swing\ ticket\ benefit\ for\ temporary\ staff|swing\ ticket\ benefits\ for\ temporary\ staff|swing\ ticket\ benefit\ for\ contract\ staff|swing\ ticket\ benefits\ for\ contract\ staff|swing\ ticket\ benefits\ for\ on\-site\ staff|swing\ ticket\ benefits\ for\ on\-site\ employees|swing\ ticket\ benefits\ for\ hybrid\ staff|swing\ ticket\ benefits\ for\ hybrid\ employees|swing\ ticket\ benefit\ for\ hybrid\ team|swing\ ticket\ benefits\ for\ hybrid\ team|swing\ ticket\ benefits\ for\ remote\ workers|swing\ ticket\ benefit\ for\ on\-site\ team|swing\ ticket\ benefits\ for\ on\-site\ team|swing\ ticket\ benefit\ for\ on\-site\ workers|swing\ ticket\ benefits\ for\ on\-site\ workers|swing\ ticket\ benefit\ included\ for\ everyone|swing\ ticket\ benefits\ included\ for\ everyone|swing\ ticket\ benefit\ \(free\)|swing\ ticket\ benefits\ \(free\)|swing\ ticket\ benefit\ for\ seasonal\ employees|swing\ ticket\ benefit\ for\ temporary\ employees|seasonal\ swing\ ticket\ benefit|temporary\ swing\ ticket\ benefit|swing\ ticket\ benefit\ for\ seasonal\ workers|swing\ ticket\ benefits\ for\ seasonal\ workers|swing\ ticket\ benefit\ for\ contract\ workers|swing\ ticket\ benefits\ for\ contract\ workers|swing\ ticket\ benefit\ for\ hybrid\ workers|swing\ ticket\ benefits\ for\ hybrid\ workers|swing\ ticket\ benefit\ options|swing\ ticket\ benefits\ options|swing\ ticket\ benefit\ option|swing\ ticket\ benefit\ for\ volunteers|swing\ ticket\ benefits\ for\ volunteers|swing\ ticket\ benefits\?|swing\ ticket\ benefits:|swing\ ticket\ benefits\.|swing\ ticket\ benefits!|swing\ ticket\ benefits\)|swing\ ticket\ benefit\ included\ for\ all|employees\ swing\ ticket\ benefit|employees\ swing\ ticket\ benefits|a\ swing\ ticket\ benefit\ for\ employees|a\ swing\ ticket\ benefit\ for\ staff|the\ swing\ ticket\ benefit\ for\ employees|the\ swing\ ticket\ benefit\ for\ staff|swing\ ticket\ benefit\ for\ the\ whole\ team|swing\ ticket\ benefits\ for\ the\ whole\ team|swing\ ticket\ benefit\ for\ everybody|swing\ ticket\ benefits\ for\ everybody|paid\ swing\ ticket\ benefit|paid\ swing\ ticket\ benefits|swing\ ticket\ benefit\ reimbursement|swing\ ticket\ benefits\ reimbursement|swing\ ticket\ benefit\ for\ new\ staff|swing\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ swing\ ticket\ benefit|includes\ generous\ swing\ ticket\ benefit|swing\ ticket\ benefit\ for\ new\ employees|swing\ ticket\ benefits\ for\ new\ employees|swing\ ticket\ benefit\ for\ all|swing\ ticket\ benefits\ for\ all|swing\ ticket\ benefit\ for\ the\ staff|swing\ ticket\ benefits\ for\ the\ staff|swing\ ticket\ benefit\ for\ the\ employees|swing\ ticket\ benefits\ for\ the\ employees|swing\ ticket\ benefit\ for\ people|swing\ ticket\ benefits\ for\ people|swing\ ticket\ benefit\ for\ the\ office|swing\ ticket\ benefits\ for\ the\ office|offers\ swing\ ticket\ benefit|offers\ swing\ ticket\ benefits|swing\ ticket\ benefit\ at\ no\ cost|swing\ ticket\ benefits\ at\ no\ cost|swing\ ticket\ benefit\ annually|swing\ ticket\ benefits\ annually|swing\ ticket\ benefit\ yearly|swing\ ticket\ benefits\ yearly|swing\ ticket\ benefit\ for\ staff\ members|swing\ ticket\ benefits\ for\ staff\ members|swing\ ticket\ benefit\ of\ \$75|swing\ ticket\ benefit\ of\ \$150|swing\ ticket\ benefit\ of\ \$1000|yearly\ swing\ ticket\ benefit|yearly\ swing\ ticket\ benefits|we\ offer\ a\ swing\ ticket\ benefit|we\ offer\ swing\ ticket\ benefit|swing\ ticket\ benefit\ applies|swing\ ticket\ benefits\ apply|swing\ ticket\ benefit\ eligibility|swing\ ticket\ benefits\ eligibility|swing\ ticket\ benefit\ for\ freelancers|swing\ ticket\ benefits\ for\ freelancers|swing\ ticket\ benefit\ for\ gig\ workers|swing\ ticket\ benefit\ for\ shift\ workers|swing\ ticket\ benefit\ for\ night\ staff|swing\ ticket\ benefit\ for\ weekend\ staff|swing\ ticket\ benefit\ for\ hourly\ staff|swing\ ticket\ benefit\ for\ managers|swing\ ticket\ benefit\ for\ directors|swing\ ticket\ benefit\ for\ drivers|swing\ ticket\ benefit\ for\ nurses|swing\ ticket\ benefit\ for\ trainees|swing\ ticket\ benefit\ for\ part\-time\ workers|swing\ ticket\ benefits\ for\ part\-time\ workers|swing\ ticket\ benefit\ for\ full\-time\ workers|swing\ ticket\ benefits\ for\ full\-time\ workers|swing\ ticket\ benefit\ for\ our\ contractors|swing\ ticket\ benefits\ for\ our\ contractors|swing\ ticket\ benefit\ of\ \$250|swing\ ticket\ benefit\ of\ \$300|swing\ ticket\ benefit\ worth\ \$100|swing\ ticket\ benefit\ worth\ \$500|swing\ ticket\ benefit\ up\ to\ \$100|swing\ ticket\ benefits\ up\ to\ \$100|swing\ ticket\ benefit\ \(monthly\)|swing\ ticket\ benefits\ \(monthly\)|swing\ ticket\ benefit\ \(remote\)|swing\ ticket\ benefit\ \(for\ employees\)|swing\ ticket\ benefit\ subsidy|swing\ ticket\ benefit\ discount|swing\ ticket\ benefit\ voucher|subsidized\ swing\ ticket\ benefit|subsidized\ swing\ ticket\ benefits|company\ swing\ ticket\ benefit|company\ swing\ ticket\ benefits|swing\ ticket\ benefit\ –\ program|swing\ ticket\ benefit\ –\ included|swing\ ticket\ benefit!!|swing\ ticket\ benefits!!|swing\ ticket\ benefit!\?|swing\ ticket\ benefit\ for\ students|swing\ ticket\ benefits\ for\ students|swing\ ticket\ benefit\ for\ learners|swing\ ticket\ benefits\ for\ learners|swing\ ticket\ benefit\ for\ pupils|swing\ ticket\ benefit\ for\ teachers|swing\ ticket\ benefit\ for\ parents|swing\ ticket\ benefit\ for\ graduates|swing\ ticket\ benefit\ for\ alumni|swing\ ticket\ benefit\ for\ a\ student|student\ swing\ ticket\ benefit|student\ swing\ ticket\ benefits|swing\ ticket\ benefit\ credit|swing\ ticket\ benefits\ credit|swing\ ticket\ benefit\ credits|swing\ ticket\ benefit\ worth\ \$250|swing\ ticket\ benefits\ worth\ \$250|swing\ ticket\ benefit\ worth\ \$50|swing\ ticket\ benefit\ worth\ \$200|swing\ ticket\ benefit\ worth\ \$75|swing\ ticket\ benefit\ worth\ \$150|swing\ ticket\ benefit\ of\ \$500|swing\ ticket\ benefits\ of\ \$500|swing\ ticket\ benefit\ up\ to\ \$250|swing\ ticket\ benefits\ up\ to\ \$250|swing\ ticket\ benefit\ allowance|swing\ ticket\ benefits\ allowance|swing\ ticket\ benefit\ cashback|swing\ ticket\ benefit\ rebate|swing\ ticket\ benefit\ refund|swing\ ticket\ benefit\-programs|swing\ ticket\ benefits\-programs|swing\ ticket\ benefit\-plans|swing\ ticket\ benefit\-packages|swing\ ticket\ benefit–program|swing\ ticket\ benefit–programs|swing\ ticket\ benefit–plan|swing\ ticket\ benefit–plans|swing\ ticket\ benefit–package|swing\ ticket\ benefit–packages|swing\ ticket\ benefits–program|swing\ ticket\ benefits–programs|swing\ ticket\ benefit—program|swing\ ticket\ benefit—programs|swing\ ticket\ benefit—plan|swing\ ticket\ benefit—package|swing\ ticket\ benefit\ \(staff\)|swing\ ticket\ benefits\ \(staff\)|swing\ ticket\ benefit\ \(employees\)|swing\ ticket\ benefit\ \(team\)|swing\ ticket\ benefit\ \(all\ staff\)|swing\ ticket\ benefit\ \(everyone\)|swing\ ticket\ benefit\ \(for\ staff\)|no\ swing\ ticket\ benefit|no\ swing\ ticket\ benefits|swing\ ticket\ benefit\ policy|swing\ ticket\ benefits\ policy|swing\ ticket\ benefit\ policies|swing\ ticket\ benefits–plan|swing\ ticket\ benefits–plans|swing\ ticket\ benefits–package|swing\ ticket\ benefits–packages|swing\ ticket\ benefits—program|swing\ ticket\ benefits—programs|swing\ ticket\ benefits—plan|swing\ ticket\ benefits—plans|swing\ ticket\ benefits—package|swing\ ticket\ benefits—packages|swing\ ticket\ benefit—plans|swing\ ticket\ benefit—packages|swing\ ticket\ benefit\-perk|swing\ ticket\ benefit\-perks|swing\ ticket\ benefits\-perk|swing\ ticket\ benefit\-scheme|swing\ ticket\ benefit\-schemes|swing\ ticket\ benefit\-option|swing\ ticket\ benefit\-options|swing\ ticket\ benefit\-policy|swing\ ticket\ benefit\-policies|swing\ ticket\ benefit\-entitlement|swing\ ticket\ benefit\-reimbursement|swing\ ticket\ benefit\-stipend|swing\ ticket\ benefit\-allowance|a\ swing\ ticket\ benefit\ plan|a\ swing\ ticket\ benefit\ plans|a\ swing\ ticket\ benefit\ package|a\ swing\ ticket\ benefit\ packages|a\ swing\ ticket\ benefits\ plan|a\ swing\ ticket\ benefits\ package|a\ swing\ ticket\ benefit\ perk|a\ swing\ ticket\ benefit\ scheme|a\ swing\ ticket\ benefit\ policy|the\ swing\ ticket\ benefit\ plan|the\ swing\ ticket\ benefit\ package|the\ swing\ ticket\ benefits\ plan|the\ swing\ ticket\ benefits\ package|the\ swing\ ticket\ benefit\ perk|the\ swing\ ticket\ benefit\ scheme|swing\ ticket\ benefit\ today|swing\ ticket\ benefits\ today|swing\ ticket\ benefit\ now|swing\ ticket\ benefits\ now|swing\ ticket\ benefit\ plan\ today|swing\ ticket\ benefit\ program\ today|swing\ ticket\ benefit\ of\ \$400|swing\ ticket\ benefits\ of\ \$400|swing\ ticket\ benefit\ worth\ \$400|swing\ ticket\ benefits\ worth\ \$400|swing\ ticket\ benefit\ up\ to\ \$400|swing\ ticket\ benefits\ up\ to\ \$400|swing\ ticket\ benefit\ of\ \$600|swing\ ticket\ benefits\ of\ \$600|swing\ ticket\ benefit\ worth\ \$600|swing\ ticket\ benefits\ worth\ \$600|swing\ ticket\ benefit\ up\ to\ \$600|swing\ ticket\ benefits\ up\ to\ \$600|swing\ ticket\ benefit\ of\ \$800|swing\ ticket\ benefits\ of\ \$800|swing\ ticket\ benefit\ worth\ \$800|swing\ ticket\ benefits\ worth\ \$800|swing\ ticket\ benefit\ up\ to\ \$800|swing\ ticket\ benefits\ up\ to\ \$800|swing\ ticket\ benefit\ for\ dads|swing\ ticket\ benefits\ for\ dads|swing\ ticket\ benefit\ for\ fathers|swing\ ticket\ benefits\ for\ fathers|swing\ ticket\ benefits\ for\ parents|swing\ ticket\ benefit\ for\ crew|swing\ ticket\ benefits\ for\ crew|swing\ ticket\ benefit\ for\ aides|swing\ ticket\ benefits\ for\ aides|swing\ ticket\ benefit\ for\ temps|swing\ ticket\ benefits\ for\ temps|swing\ ticket\ benefit\ for\ helpers|swing\ ticket\ benefits\ for\ helpers|swing\ ticket\ benefit\ for\ apprentices|swing\ ticket\ benefits\ for\ apprentices|swing\ ticket\ benefit\ for\ applicants|swing\ ticket\ benefits\ for\ applicants|swing\ ticket\ benefit\ for\ candidates|swing\ ticket\ benefits\ for\ candidates|swing\ ticket\ benefit\ for\ executives|swing\ ticket\ benefits\ for\ executives|swing\ ticket\ benefit\ bonus|swing\ ticket\ benefits\ bonus|swing\ ticket\ benefit\ grant|swing\ ticket\ benefits\ grant|swing\ ticket\ benefit\ points|swing\ ticket\ benefits\ points|swing\ ticket\ benefit\ reward|swing\ ticket\ benefits\ reward|swing\ ticket\ benefit\ coverage|swing\ ticket\ benefits\ coverage|swing\ ticket\ benefit\ fund|swing\ ticket\ benefits\ fund|swing\ ticket\ benefit\ support|swing\ ticket\ benefits\ support|additional\ swing\ ticket\ benefit|additional\ swing\ ticket\ benefits|extra\ swing\ ticket\ benefit|extra\ swing\ ticket\ benefits|swing\ ticket\ benefit\ \$400|swing\ ticket\ benefits\ \$400|swing\ ticket\ benefit\ \$600|swing\ ticket\ benefits\ \$600|swing\ ticket\ benefit\ \$800|swing\ ticket\ benefits\ \$800|swing\ ticket\ benefit\ \$900|swing\ ticket\ benefits\ \$900|swing\ ticket\ benefit\ of\ \$900|swing\ ticket\ benefits\ of\ \$900|swing\ ticket\ benefit\ worth\ \$900|swing\ ticket\ benefits\ worth\ \$900|swing\ ticket\ benefit\ up\ to\ \$900|swing\ ticket\ benefits\ up\ to\ \$900|swing\ ticket\ benefit\ for\ moms|swing\ ticket\ benefits\ for\ moms|swing\ ticket\ benefit\ for\ mothers|swing\ ticket\ benefits\ for\ mothers|swing\ ticket\ benefit\ for\ kids|swing\ ticket\ benefits\ for\ kids|swing\ ticket\ benefit\ for\ children|swing\ ticket\ benefits\ for\ children|swing\ ticket\ benefit\ for\ seniors|swing\ ticket\ benefits\ for\ seniors|swing\ ticket\ benefit\ for\ retirees|swing\ ticket\ benefits\ for\ retirees|swing\ ticket\ benefit\ for\ veterans|swing\ ticket\ benefits\ for\ veterans|swing\ ticket\ benefit\ for\ spouses|swing\ ticket\ benefits\ for\ spouses|swing\ ticket\ benefit\ for\ partners|swing\ ticket\ benefits\ for\ partners|swing\ ticket\ benefit\ for\ families|swing\ ticket\ benefits\ for\ families|swing\ ticket\ benefit\ for\ dependents|swing\ ticket\ benefits\ for\ dependents|swing\ ticket\ benefit\ card|swing\ ticket\ benefits\ card|swing\ ticket\ benefit\ pass|swing\ ticket\ benefits\ pass|swing\ ticket\ benefit\ access|swing\ ticket\ benefits\ access|swing\ ticket\ benefit\ entry|swing\ ticket\ benefits\ entry|swing\ ticket\ benefit\ \$1000|swing\ ticket\ benefits\ \$1000|swing\ ticket\ benefit\ worth\ \$1000|swing\ ticket\ benefits\ worth\ \$1000|swing\ ticket\ benefit\ up\ to\ \$1000|swing\ ticket\ benefits\ up\ to\ \$1000|swing\ ticket\ benefit\ \$125|swing\ ticket\ benefits\ \$125|swing\ ticket\ benefit\ \$175|swing\ ticket\ benefits\ \$175|swing\ ticket\ benefit\ for\ grandparents|swing\ ticket\ benefits\ for\ grandparents|swing\ ticket\ benefit\ for\ toddlers|swing\ ticket\ benefits\ for\ toddlers|swing\ ticket\ benefit\ for\ infants|swing\ ticket\ benefits\ for\ infants|swing\ ticket\ benefit\ for\ babies|swing\ ticket\ benefits\ for\ babies|swing\ ticket\ benefit\ for\ teens|swing\ ticket\ benefits\ for\ teens|swing\ ticket\ benefit\ for\ teenagers|swing\ ticket\ benefits\ for\ teenagers|swing\ ticket\ benefit\ for\ adults|swing\ ticket\ benefits\ for\ adults|swing\ ticket\ benefit\ for\ women|swing\ ticket\ benefits\ for\ women|swing\ ticket\ benefit\ for\ men|swing\ ticket\ benefits\ for\ men|swing\ ticket\ benefit\ for\ girls|swing\ ticket\ benefits\ for\ girls|swing\ ticket\ benefit\ for\ boys|swing\ ticket\ benefits\ for\ boys|swing\ ticket\ benefit\ ticket|swing\ ticket\ benefits\ ticket|swing\ ticket\ benefits\ voucher|swing\ ticket\ benefit\ membership|swing\ ticket\ benefits\ membership|swing\ ticket\ benefit\ subscription|swing\ ticket\ benefits\ subscription|swing\ ticket\ benefit\ \$1500|swing\ ticket\ benefits\ \$1500|swing\ ticket\ benefit\ worth\ \$1500|swing\ ticket\ benefits\ worth\ \$1500|swing\ ticket\ benefit\ up\ to\ \$1500|swing\ ticket\ benefits\ up\ to\ \$1500|swing\ ticket\ benefit\ \$225|swing\ ticket\ benefits\ \$225|swing\ ticket\ benefit\ \$275|swing\ ticket\ benefits\ \$275|swing\ ticket\ benefit\ is\ included|swing\ ticket\ benefits\ are\ included|swing\ ticket\ benefit\ is\ provided|swing\ ticket\ benefits\ are\ provided|swing\ ticket\ benefit\ \-\ included|swing\ ticket\ benefits\ \-\ included|swing\ ticket\ benefit\ \-\ provided|swing\ ticket\ benefits\ \-\ provided|a\ monthly\ swing\ ticket\ benefit|a\ monthly\ swing\ ticket\ benefits|the\ monthly\ swing\ ticket\ benefit|swing\ ticket\ benefit\ per\ month|swing\ ticket\ benefits\ per\ month|swing\ ticket\ benefit\ per\ year|swing\ ticket\ benefits\ per\ year|swing\ ticket\ benefit\ \(worth\ \$100\)|swing\ ticket\ benefits\ \(worth\ \$100\)|swing\ ticket\ benefit\ \&\ more|swing\ ticket\ benefits\ \&\ more|swing\ ticket\ benefit\ from\ day\ one|swing\ ticket\ benefits\ from\ day\ one|swing\ ticket\ benefit\ for\ every\ employee|swing\ ticket\ benefits\ for\ every\ employee|swing\ ticket\ benefit\ for\ each\ employee|swing\ ticket\ benefits\ for\ each\ employee|swing\ ticket\ benefit\ for\ every\ worker|swing\ ticket\ benefits\ for\ every\ worker|swing\ ticket\ benefit\ for\ each\ worker|swing\ ticket\ benefits\ for\ each\ worker|swing\ ticket\ benefit\ for\ employee|swing\ ticket\ benefits\ for\ employee|swing\ ticket\ benefit\ for\ worker|swing\ ticket\ benefits\ for\ worker|swing\ ticket\ benefit\ for\ all\ the\ staff|swing\ ticket\ benefits\ for\ all\ the\ staff|swing\ ticket\ benefit\ for\ all\ the\ employees|swing\ ticket\ benefits\ for\ all\ the\ employees|swing\ ticket\ benefit\ perks|swing\ ticket\ benefits\ perks|swing\ ticket\ benefit\ weekly|swing\ ticket\ benefits\ weekly|swing\ ticket\ benefit\ \$700|swing\ ticket\ benefits\ \$700|swing\ ticket\ benefit\ \$500|swing\ ticket\ benefits\ \$500|swing\ ticket\ benefit\ worth\ \$950|swing\ ticket\ benefits\ worth\ \$950|swing\ ticket\ benefit\ worth\ \$700|swing\ ticket\ benefits\ worth\ \$700|swing\ ticket\ benefit\ up\ to\ \$700|swing\ ticket\ benefits\ up\ to\ \$700|swing\ ticket\ benefit\ for\ sons|swing\ ticket\ benefits\ for\ sons|swing\ ticket\ benefit\ for\ daughters|swing\ ticket\ benefits\ for\ daughters|swing\ ticket\ benefit\ for\ siblings|swing\ ticket\ benefits\ for\ siblings|swing\ ticket\ benefit\ for\ brothers|swing\ ticket\ benefits\ for\ brothers|swing\ ticket\ benefit\ for\ sisters|swing\ ticket\ benefits\ for\ sisters|swing\ ticket\ benefit\ for\ husbands|swing\ ticket\ benefits\ for\ husbands|swing\ ticket\ benefit\ for\ wives|swing\ ticket\ benefits\ for\ wives|swing\ ticket\ benefit\ for\ grandchildren|swing\ ticket\ benefits\ for\ grandchildren|swing\ ticket\ benefit\ for\ nieces|swing\ ticket\ benefits\ for\ nieces|swing\ ticket\ benefit\ for\ nephews|swing\ ticket\ benefits\ for\ nephews|swing\ ticket\ benefit\ for\ uncles|swing\ ticket\ benefits\ for\ uncles|swing\ ticket\ benefit\ for\ aunts|swing\ ticket\ benefits\ for\ aunts|swing\ ticket\ benefit\ for\ cousins|swing\ ticket\ benefits\ for\ cousins|swing\ ticket\ benefit\ wallet|swing\ ticket\ benefits\ wallet|swing\ ticket\ benefit\ gift|swing\ ticket\ benefits\ gift|swing\ ticket\ benefit\ coupon|swing\ ticket\ benefits\ coupon|swing\ ticket\ benefit\ deal|swing\ ticket\ benefits\ deal|swing\ ticket\ benefit\ credit\ card|swing\ ticket\ benefits\ credit\ card|swing\ ticket\ benefit\ gift\ card|swing\ ticket\ benefits\ gift\ card|swing\ ticket\ benefit\ \$2000|swing\ ticket\ benefits\ \$2000|swing\ ticket\ benefit\ worth\ \$2000|swing\ ticket\ benefits\ worth\ \$2000|swing\ ticket\ benefit\ up\ to\ \$2000|swing\ ticket\ benefits\ up\ to\ \$2000|swing\ ticket\ benefit\ \$325|swing\ ticket\ benefits\ \$325|swing\ ticket\ benefit\ \$375|swing\ ticket\ benefits\ \$375|swing\ ticket\ benefit…|swing\ ticket\ benefits…|swing\ ticket\ benefit\ …|swing\ ticket\ benefits\ …|swing\ ticket\ benefit\-|swing\ ticket\ benefits\-|swing\ ticket\ benefit\ \-|swing\ ticket\ benefits\ \-|swing\ ticket\ benefit–|swing\ ticket\ benefits–|swing\ ticket\ benefit—|swing\ ticket\ benefits—|swing\ ticket\ benefit\ wallet\ for\ employees|swing\ ticket\ benefits\ wallet\ for\ employees|swing\ ticket\ benefit\ wallet\ for\ staff|swing\ ticket\ benefits\ wallet\ for\ staff|swing\ ticket\ benefit\ for\ in\-laws|swing\ ticket\ benefits\ for\ in\-laws|swing\ ticket\ benefit\ for\ stepchildren|swing\ ticket\ benefits\ for\ stepchildren|swing\ ticket\ benefit\ for\ stepkids|swing\ ticket\ benefits\ for\ stepkids|swing\ ticket\ benefit\ for\ foster\ children|swing\ ticket\ benefits\ for\ foster\ children|swing\ ticket\ benefit\ for\ adopted\ children|swing\ ticket\ benefits\ for\ adopted\ children|swing\ ticket\ benefit\ for\ godchildren|swing\ ticket\ benefits\ for\ godchildren|swing\ ticket\ benefit\ for\ grandsons|swing\ ticket\ benefits\ for\ grandsons|swing\ ticket\ benefit\ for\ granddaughters|swing\ ticket\ benefits\ for\ granddaughters|swing\ ticket\ benefit\ for\ great\-grandchildren|swing\ ticket\ benefits\ for\ great\-grandchildren|swing\ ticket\ benefit\ for\ parents\-in\-law|swing\ ticket\ benefits\ for\ parents\-in\-law|swing\ ticket\ benefit\ for\ mothers\-in\-law|swing\ ticket\ benefits\ for\ mothers\-in\-law|swing\ ticket\ benefit\ for\ fathers\-in\-law|swing\ ticket\ benefits\ for\ fathers\-in\-law|swing\ ticket\ benefit\ for\ sisters\-in\-law|swing\ ticket\ benefits\ for\ sisters\-in\-law|swing\ ticket\ benefit\ for\ brothers\-in\-law|swing\ ticket\ benefits\ for\ brothers\-in\-law|swing\ ticket\ benefit\ check|swing\ ticket\ benefits\ check|swing\ ticket\ benefit\ payout|swing\ ticket\ benefits\ payout|swing\ ticket\ benefit\ app|swing\ ticket\ benefits\ app|swing\ ticket\ benefit\ portal|swing\ ticket\ benefits\ portal|swing\ ticket\ benefit\ account|swing\ ticket\ benefits\ account|swing\ ticket\ benefit\ balance|swing\ ticket\ benefits\ balance|swing\ ticket\ benefit\ \$2500|swing\ ticket\ benefits\ \$2500|swing\ ticket\ benefit\ worth\ \$2500|swing\ ticket\ benefits\ worth\ \$2500|swing\ ticket\ benefit\ up\ to\ \$2500|swing\ ticket\ benefits\ up\ to\ \$2500|swing\ ticket\ benefit\ \$100|swing\ ticket\ benefits\ \$100|swing\ ticket\ benefit\ \$425|swing\ ticket\ benefits\ \$425|swing\ ticket\ benefit\ \$475|swing\ ticket\ benefits\ \$475|swing\ ticket\ benefit\ each\ month|swing\ ticket\ benefits\ each\ month|swing\ ticket\ benefit\ every\ month|swing\ ticket\ benefits\ every\ month|swing\ ticket\ benefit\ each\ year|swing\ ticket\ benefits\ each\ year|swing\ ticket\ benefit\ every\ year|swing\ ticket\ benefits\ every\ year|swing\ ticket\ benefit\ each\ week|swing\ ticket\ benefits\ each\ week|swing\ ticket\ benefit\ every\ week|swing\ ticket\ benefits\ every\ week|swing\ ticket\ benefit\ each\ day|swing\ ticket\ benefits\ each\ day|swing\ ticket\ benefit\ every\ day|swing\ ticket\ benefits\ every\ day|swing\ ticket\ benefit\ per\ week|swing\ ticket\ benefits\ per\ week|swing\ ticket\ benefit\ per\ day|swing\ ticket\ benefits\ per\ day|swing\ ticket\ benefit;|swing\ ticket\ benefits;|swing\ ticket\ benefit,|swing\ ticket\ benefits,|swing\ ticket\ benefit\ check\ for\ employees|swing\ ticket\ benefits\ check\ for\ employees|swing\ ticket\ benefit\ account\ for\ staff|swing\ ticket\ benefits\ account\ for\ staff|free\ swing\ ticket\ benefits\ for\ all\ staff|free\ swing\ ticket\ benefit\ for\ all\ employees|free\ swing\ ticket\ benefits\ for\ all\ employees|free\ swing\ ticket\ benefits\ for\ team|free\ swing\ ticket\ benefit\ for\ volunteers|free\ swing\ ticket\ benefits\ for\ volunteers|free\ swing\ ticket\ benefit\ for\ workers|free\ swing\ ticket\ benefits\ for\ workers|free\ swing\ ticket\ benefit\ for\ everyone|free\ swing\ ticket\ benefits\ for\ everyone|free\ swing\ ticket\ benefit\ for\ team\ members|free\ swing\ ticket\ benefits\ for\ team\ members|free\ swing\ ticket\ benefit\ for\ colleagues|free\ swing\ ticket\ benefits\ for\ colleagues|includes\ swing\ ticket\ benefit\ for\ staff|includes\ swing\ ticket\ benefits\ for\ staff|includes\ swing\ ticket\ benefit\ for\ employees|includes\ swing\ ticket\ benefits\ for\ employees|includes\ swing\ ticket\ benefit\ for\ all\ staff|includes\ swing\ ticket\ benefits\ for\ all\ staff|includes\ swing\ ticket\ benefit\ for\ all\ employees|includes\ swing\ ticket\ benefits\ for\ all\ employees|includes\ swing\ ticket\ benefit\ for\ team|includes\ swing\ ticket\ benefits\ for\ team|includes\ swing\ ticket\ benefit\ for\ volunteers|includes\ swing\ ticket\ benefits\ for\ volunteers|includes\ swing\ ticket\ benefit\ for\ workers|includes\ swing\ ticket\ benefits\ for\ workers|includes\ swing\ ticket\ benefit\ for\ everyone|includes\ swing\ ticket\ benefits\ for\ everyone|includes\ swing\ ticket\ benefit\ for\ team\ members|includes\ swing\ ticket\ benefits\ for\ team\ members|includes\ swing\ ticket\ benefit\ for\ colleagues|includes\ swing\ ticket\ benefits\ for\ colleagues|with\ swing\ ticket\ benefit\ for\ staff|with\ swing\ ticket\ benefits\ for\ staff|with\ swing\ ticket\ benefit\ for\ employees|with\ swing\ ticket\ benefits\ for\ employees|with\ swing\ ticket\ benefit\ for\ all\ staff|with\ swing\ ticket\ benefits\ for\ all\ staff|with\ swing\ ticket\ benefit\ for\ all\ employees|with\ swing\ ticket\ benefits\ for\ all\ employees|with\ swing\ ticket\ benefit\ for\ team|with\ swing\ ticket\ benefits\ for\ team|with\ swing\ ticket\ benefit\ for\ volunteers|with\ swing\ ticket\ benefits\ for\ volunteers|with\ swing\ ticket\ benefit\ for\ workers|with\ swing\ ticket\ benefits\ for\ workers|with\ swing\ ticket\ benefit\ for\ everyone|with\ swing\ ticket\ benefits\ for\ everyone|with\ swing\ ticket\ benefit\ for\ team\ members|with\ swing\ ticket\ benefits\ for\ team\ members|with\ swing\ ticket\ benefit\ for\ colleagues|with\ swing\ ticket\ benefits\ for\ colleagues|our\ swing\ ticket\ benefits\ for\ employees|our\ swing\ ticket\ benefit\ for\ all\ staff|our\ swing\ ticket\ benefits\ for\ all\ staff|our\ swing\ ticket\ benefit\ for\ all\ employees|our\ swing\ ticket\ benefits\ for\ all\ employees|our\ swing\ ticket\ benefits\ for\ team|our\ swing\ ticket\ benefit\ for\ volunteers|our\ swing\ ticket\ benefits\ for\ volunteers|our\ swing\ ticket\ benefit\ for\ workers|our\ swing\ ticket\ benefits\ for\ workers|our\ swing\ ticket\ benefit\ for\ everyone|our\ swing\ ticket\ benefits\ for\ everyone|our\ swing\ ticket\ benefit\ for\ team\ members|our\ swing\ ticket\ benefits\ for\ team\ members|our\ swing\ ticket\ benefit\ for\ colleagues|our\ swing\ ticket\ benefits\ for\ colleagues|your\ swing\ ticket\ benefits\ for\ staff|your\ swing\ ticket\ benefit\ for\ employees|your\ swing\ ticket\ benefits\ for\ employees|your\ swing\ ticket\ benefit\ for\ all\ staff|your\ swing\ ticket\ benefits\ for\ all\ staff|your\ swing\ ticket\ benefit\ for\ all\ employees|your\ swing\ ticket\ benefits\ for\ all\ employees|your\ swing\ ticket\ benefit\ for\ team|your\ swing\ ticket\ benefits\ for\ team|your\ swing\ ticket\ benefit\ for\ volunteers|your\ swing\ ticket\ benefits\ for\ volunteers|your\ swing\ ticket\ benefit\ for\ workers|your\ swing\ ticket\ benefits\ for\ workers|your\ swing\ ticket\ benefit\ for\ everyone|your\ swing\ ticket\ benefits\ for\ everyone|your\ swing\ ticket\ benefit\ for\ team\ members|your\ swing\ ticket\ benefits\ for\ team\ members|your\ swing\ ticket\ benefit\ for\ colleagues|your\ swing\ ticket\ benefits\ for\ colleagues|swing\ ticket\ benefit\ for\ widows|swing\ ticket\ benefits\ for\ widows|swing\ ticket\ benefit\ for\ widowers|swing\ ticket\ benefits\ for\ widowers|swing\ ticket\ benefit\ for\ orphans|swing\ ticket\ benefits\ for\ orphans|swing\ ticket\ benefit\ for\ foster\ parents|swing\ ticket\ benefits\ for\ foster\ parents|swing\ ticket\ benefit\ for\ single\ parents|swing\ ticket\ benefits\ for\ single\ parents|swing\ ticket\ benefit\ for\ new\ parents|swing\ ticket\ benefits\ for\ new\ parents|swing\ ticket\ benefit\ for\ expecting\ mothers|swing\ ticket\ benefits\ for\ expecting\ mothers|swing\ ticket\ benefit\ for\ pregnant\ women|swing\ ticket\ benefits\ for\ pregnant\ women|swing\ ticket\ benefit\ helpline|swing\ ticket\ benefits\ helpline|swing\ ticket\ benefit\ hotline|swing\ ticket\ benefits\ hotline|swing\ ticket\ benefit\ center|swing\ ticket\ benefits\ center|swing\ ticket\ benefit\ centre|swing\ ticket\ benefits\ centre|swing\ ticket\ benefit\ office|swing\ ticket\ benefits\ office|swing\ ticket\ benefit\ desk|swing\ ticket\ benefits\ desk|swing\ ticket\ benefit\ line|swing\ ticket\ benefits\ line|swing\ ticket\ benefit\ \$3000|swing\ ticket\ benefits\ \$3000|swing\ ticket\ benefit\ worth\ \$3000|swing\ ticket\ benefits\ worth\ \$3000|swing\ ticket\ benefit\ up\ to\ \$3000|swing\ ticket\ benefits\ up\ to\ \$3000|swing\ ticket\ benefit\ \$525|swing\ ticket\ benefits\ \$525|swing\ ticket\ benefit\ \$575|swing\ ticket\ benefits\ \$575|swing\ ticket\ benefit\ twice\ a\ month|swing\ ticket\ benefits\ twice\ a\ month|swing\ ticket\ benefit\ twice\ a\ year|swing\ ticket\ benefits\ twice\ a\ year|swing\ ticket\ benefit\ once\ a\ month|swing\ ticket\ benefits\ once\ a\ month|swing\ ticket\ benefit\ once\ a\ year|swing\ ticket\ benefits\ once\ a\ year|swing\ ticket\ benefit\.\.|swing\ ticket\ benefits\.\.|free\ swing\-ticket\ benefit|free\ swing\-ticket\ benefits|includes\ swing\-ticket\ benefit|includes\ swing\-ticket\ benefits|with\ swing\-ticket\ benefit|with\ swing\-ticket\ benefits|our\ swing\-ticket\ benefit|our\ swing\-ticket\ benefits|your\ swing\-ticket\ benefit|your\ swing\-ticket\ benefits|a\ swing\-ticket\ benefits|the\ swing\-ticket\ benefit|monthly\ swing\-ticket\ benefit|monthly\ swing\-ticket\ benefits|annual\ swing\-ticket\ benefit|annual\ swing\-ticket\ benefits|generous\ swing\-ticket\ benefit|generous\ swing\-ticket\ benefits|paid\ swing\-ticket\ benefit|paid\ swing\-ticket\ benefits|swing\-ticket\ benefits\ for\ employees|swing\-ticket\ benefits\ for\ all\ staff|swing\-ticket\ benefits\ for\ all\ employees|swing\-ticket\ benefits\ for\ team|swing\-ticket\ benefit\ for\ volunteers|swing\-ticket\ benefits\ for\ volunteers|swing\-ticket\ benefit\ for\ workers|swing\-ticket\ benefits\ for\ workers|swing\-ticket\ benefit\ for\ everyone|swing\-ticket\ benefits\ for\ everyone|swing\-ticket\ benefit\ for\ team\ members|swing\-ticket\ benefits\ for\ team\ members|swing\-ticket\ benefit\ for\ colleagues|swing\-ticket\ benefits\ for\ colleagues|swing\-ticket\ benefit\ for\ contractors|swing\-ticket\ benefits\ for\ contractors|swing\-ticket\ benefit\ for\ interns|swing\-ticket\ benefits\ for\ interns|swing\-ticket\ benefit\ package|swing\-ticket\ benefits\ package|swing\-ticket\ benefit\ scheme|swing\-ticket\ benefits\ scheme|swing\-ticket\ benefit\ policy|swing\-ticket\ benefits\ policy|swing\-ticket\ benefit\ perk|swing\-ticket\ benefits\ perk|swing\-ticket\ benefit\ options|swing\-ticket\ benefits\ options|swing\ ticket\ benefit\ \$3500|swing\ ticket\ benefits\ \$3500|swing\ ticket\ benefit\ worth\ \$3500|swing\ ticket\ benefits\ worth\ \$3500|swing\ ticket\ benefit\ up\ to\ \$3500|swing\ ticket\ benefits\ up\ to\ \$3500|swing\ ticket\ benefit\ \$625|swing\ ticket\ benefits\ \$625|swing\ ticket\ benefit\ \$675|swing\ ticket\ benefits\ \$675|swing\ ticket\ benefit\ for\ stepparents|swing\ ticket\ benefits\ for\ stepparents|swing\ ticket\ benefit\ for\ stepmothers|swing\ ticket\ benefits\ for\ stepmothers|swing\ ticket\ benefit\ for\ stepfathers|swing\ ticket\ benefits\ for\ stepfathers|swing\ ticket\ benefit\ for\ godparents|swing\ ticket\ benefits\ for\ godparents|swing\ ticket\ benefit\ for\ godmothers|swing\ ticket\ benefits\ for\ godmothers|swing\ ticket\ benefit\ for\ godfathers|swing\ ticket\ benefits\ for\ godfathers|swing\ ticket\ benefit\ for\ boyfriends|swing\ ticket\ benefits\ for\ boyfriends|swing\ ticket\ benefit\ for\ girlfriends|swing\ ticket\ benefits\ for\ girlfriends|swing\ ticket\ benefit\ marketplace|swing\ ticket\ benefits\ marketplace|swing\ ticket\ benefit\ store|swing\ ticket\ benefits\ store|swing\ ticket\ benefit\ shop|swing\ ticket\ benefits\ shop|swing\ ticket\ benefit\ catalog|swing\ ticket\ benefits\ catalog|swing\ ticket\ benefit\ catalogue|swing\ ticket\ benefits\ catalogue|swing\ ticket\ benefit\ directory|swing\ ticket\ benefits\ directory|swing\ ticket\ benefit\ guide|swing\ ticket\ benefits\ guide|swing\ ticket\ benefit\ handbook|swing\ ticket\ benefits\ handbook|swing\ ticket\ benefit\ every\ other\ month|swing\ ticket\ benefits\ every\ other\ month|swing\ ticket\ benefit\ every\ other\ year|swing\ ticket\ benefits\ every\ other\ year|swing\ ticket\ benefit\ every\ other\ week|swing\ ticket\ benefits\ every\ other\ week|swing\ ticket\ benefit\ twice\ weekly|swing\ ticket\ benefits\ twice\ weekly|swing\ ticket\ benefit\ twice\ monthly|swing\ ticket\ benefits\ twice\ monthly|swing\ ticket\ benefit\ twice\ yearly|swing\ ticket\ benefits\ twice\ yearly|swing\ ticket\ benefit\ once\ weekly|swing\ ticket\ benefits\ once\ weekly|swing\ ticket\ benefits\.\.\.|"swing\ ticket\ benefit"|"swing\ ticket\ benefits"|'swing\ ticket\ benefit'|'swing\ ticket\ benefits'|“swing\ ticket\ benefit”|“swing\ ticket\ benefits”|‘swing\ ticket\ benefit’|‘swing\ ticket\ benefits’|\[swing\ ticket\ benefit\]|\[swing\ ticket\ benefits\]|\{swing\ ticket\ benefit\}|\{swing\ ticket\ benefits\}|«swing\ ticket\ benefit»|«swing\ ticket\ benefits»|\(swing\ ticket\ benefit|\(swing\ ticket\ benefits|\[swing\ ticket\ benefit|\[swing\ ticket\ benefits|swing​\ ticket\ benefit|swing​\ ticket\ benefits|swing\ ticket\ bene​fit|swing\ ticket\ bene​fits|swing‌\ ticket\ benefit|swing‌\ ticket\ benefits|swing\ ticket\ bene‌fit|swing\ ticket\ bene‌fits|swing‍\ ticket\ benefit|swing‍\ ticket\ benefits|swing\ ticket\ bene‍fit|swing\ ticket\ bene‍fits|swing­\ ticket\ benefit|swing­\ ticket\ benefits|swing\ ticket\ bene­fit|swing\ ticket\ bene­fits|swing⁠\ ticket\ benefit|swing⁠\ ticket\ benefits|swing\ ticket\ bene⁠fit|swing\ ticket\ bene⁠fits|swing﻿\ ticket\ benefit|swing﻿\ ticket\ benefits|swing\ ticket\ bene﻿fit|swing\ ticket\ bene﻿fits|swing\ ticket\ benefit\ \&\ perks|swing\ ticket\ benefits\ \&\ perks|swing\ ticket\ benefit\ \+\ perks|swing\ ticket\ benefits\ \+\ perks|swing\ ticket\ benefit\ \&\ benefits|swing\ ticket\ benefits\ \&\ benefits|swing\ ticket\ benefit\ \+\ benefits|swing\ ticket\ benefits\ \+\ benefits|swing\ ticket\ benefit\ \&\ extras|swing\ ticket\ benefits\ \&\ extras|swing\ ticket\ benefit\ \+\ extras|swing\ ticket\ benefits\ \+\ extras|plus\ swing\ ticket\ benefit|plus\ swing\ ticket\ benefits|plus\ swing\ ticket\ benefit\ program|plus\ swing\ ticket\ benefits\ program|also\ swing\ ticket\ benefit|also\ swing\ ticket\ benefits|also\ swing\ ticket\ benefit\ program|also\ swing\ ticket\ benefits\ program|our\ swing\ ticket\ benefit\ scheme|our\ swing\ ticket\ benefits\ scheme|our\ swing\ ticket\ benefit\ perk|our\ swing\ ticket\ benefits\ perk|your\ swing\ ticket\ benefits\ program|your\ swing\ ticket\ benefits\ plan|your\ swing\ ticket\ benefit\ package|your\ swing\ ticket\ benefits\ package|your\ swing\ ticket\ benefit\ scheme|your\ swing\ ticket\ benefits\ scheme|your\ swing\ ticket\ benefit\ perk|your\ swing\ ticket\ benefits\ perk|the\ swing\ ticket\ benefits\ program|the\ swing\ ticket\ benefits\ scheme|the\ swing\ ticket\ benefits\ perk|a\ swing\ ticket\ benefits\ scheme|a\ swing\ ticket\ benefits\ perk|free\ swing\ ticket\ benefit\ package|free\ swing\ ticket\ benefits\ package|free\ swing\ ticket\ benefit\ scheme|free\ swing\ ticket\ benefits\ scheme|free\ swing\ ticket\ benefit\ perk|free\ swing\ ticket\ benefits\ perk|staff\ swing\ ticket\ benefits\ program|staff\ swing\ ticket\ benefit\ plan|staff\ swing\ ticket\ benefits\ plan|staff\ swing\ ticket\ benefit\ package|staff\ swing\ ticket\ benefits\ package|staff\ swing\ ticket\ benefit\ scheme|staff\ swing\ ticket\ benefits\ scheme|staff\ swing\ ticket\ benefit\ perk|staff\ swing\ ticket\ benefits\ perk|employee\ swing\ ticket\ benefits\ plan|employee\ swing\ ticket\ benefit\ package|employee\ swing\ ticket\ benefits\ package|employee\ swing\ ticket\ benefit\ scheme|employee\ swing\ ticket\ benefits\ scheme|employee\ swing\ ticket\ benefit\ perk|employee\ swing\ ticket\ benefits\ perk|monthly\ swing\ ticket\ benefit\ scheme|monthly\ swing\ ticket\ benefits\ scheme|monthly\ swing\ ticket\ benefit\ perk|monthly\ swing\ ticket\ benefits\ perk|annual\ swing\ ticket\ benefits\ program|annual\ swing\ ticket\ benefits\ plan|annual\ swing\ ticket\ benefits\ package|annual\ swing\ ticket\ benefit\ scheme|annual\ swing\ ticket\ benefits\ scheme|annual\ swing\ ticket\ benefit\ perk|annual\ swing\ ticket\ benefits\ perk|generous\ swing\ ticket\ benefits\ plan|generous\ swing\ ticket\ benefits\ package|generous\ swing\ ticket\ benefit\ scheme|generous\ swing\ ticket\ benefits\ scheme|generous\ swing\ ticket\ benefit\ perk|generous\ swing\ ticket\ benefits\ perk|paid\ swing\ ticket\ benefit\ program|paid\ swing\ ticket\ benefits\ program|paid\ swing\ ticket\ benefit\ plan|paid\ swing\ ticket\ benefits\ plan|paid\ swing\ ticket\ benefit\ package|paid\ swing\ ticket\ benefits\ package|paid\ swing\ ticket\ benefit\ scheme|paid\ swing\ ticket\ benefits\ scheme|paid\ swing\ ticket\ benefit\ perk|paid\ swing\ ticket\ benefits\ perk|includes\ swing\ ticket\ benefits\ program|includes\ swing\ ticket\ benefit\ plan|includes\ swing\ ticket\ benefits\ plan|includes\ swing\ ticket\ benefit\ package|includes\ swing\ ticket\ benefits\ package|includes\ swing\ ticket\ benefit\ scheme|includes\ swing\ ticket\ benefits\ scheme|includes\ swing\ ticket\ benefit\ perk|includes\ swing\ ticket\ benefits\ perk|with\ swing\ ticket\ benefit\ program|with\ swing\ ticket\ benefits\ program|with\ swing\ ticket\ benefit\ plan|with\ swing\ ticket\ benefits\ plan|with\ swing\ ticket\ benefit\ package|with\ swing\ ticket\ benefits\ package|with\ swing\ ticket\ benefit\ scheme|with\ swing\ ticket\ benefits\ scheme|with\ swing\ ticket\ benefit\ perk|with\ swing\ ticket\ benefits\ perk|swing\ ticket\ benefit\ for\ fiances|swing\ ticket\ benefits\ for\ fiances|swing\ ticket\ benefit\ for\ fiancees|swing\ ticket\ benefits\ for\ fiancees|swing\ ticket\ benefit\ for\ roommates|swing\ ticket\ benefits\ for\ roommates|swing\ ticket\ benefit\ for\ housemates|swing\ ticket\ benefits\ for\ housemates|swing\ ticket\ benefit\ for\ neighbors|swing\ ticket\ benefits\ for\ neighbors|swing\ ticket\ benefit\ for\ neighbours|swing\ ticket\ benefits\ for\ neighbours|swing\ ticket\ benefit\ for\ guests|swing\ ticket\ benefits\ for\ guests|swing\ ticket\ benefit\ for\ visitors|swing\ ticket\ benefits\ for\ visitors|swing\ ticket\ benefit\ lounge|swing\ ticket\ benefits\ lounge|swing\ ticket\ benefit\ room|swing\ ticket\ benefits\ room|swing\ ticket\ benefit\ space|swing\ ticket\ benefits\ space|swing\ ticket\ benefit\ area|swing\ ticket\ benefits\ area|swing\ ticket\ benefit\ zone|swing\ ticket\ benefits\ zone|swing\ ticket\ benefit\ corner|swing\ ticket\ benefits\ corner|swing\ ticket\ benefit\ hub|swing\ ticket\ benefits\ hub|swing\ ticket\ benefit\ club|swing\ ticket\ benefits\ club|swing\ ticket\ benefit\ \$4000|swing\ ticket\ benefits\ \$4000|swing\ ticket\ benefit\ worth\ \$4000|swing\ ticket\ benefits\ worth\ \$4000|swing\ ticket\ benefit\ up\ to\ \$4000|swing\ ticket\ benefits\ up\ to\ \$4000|swing\ ticket\ benefit\ \$725|swing\ ticket\ benefits\ \$725|swing\ ticket\ benefit\ \$775|swing\ ticket\ benefits\ \$775|swing\ ticket\ benefit\ every\ fortnight|swing\ ticket\ benefits\ every\ fortnight|swing\ ticket\ benefit\ fortnightly|swing\ ticket\ benefits\ fortnightly|swing\ ticket\ benefit\ biweekly|swing\ ticket\ benefits\ biweekly|swing\ ticket\ benefit\ every\ two\ weeks|swing\ ticket\ benefits\ every\ two\ weeks|swing\ ticket\ benefit\ every\ two\ months|swing\ ticket\ benefits\ every\ two\ months|swing\ ticket\ benefit\~|swing\ ticket\ benefits\~|swing\ ticket\ benefit\*|swing\ ticket\ benefits\*|swing\ ticket\ benefit\ for\ landlords|swing\ ticket\ benefits\ for\ landlords|swing\ ticket\ benefit\ for\ landladies|swing\ ticket\ benefits\ for\ landladies|swing\ ticket\ benefit\ for\ tenants|swing\ ticket\ benefits\ for\ tenants|swing\ ticket\ benefit\ for\ renters|swing\ ticket\ benefits\ for\ renters|swing\ ticket\ benefit\ for\ homeowners|swing\ ticket\ benefits\ for\ homeowners|swing\ ticket\ benefit\ for\ residents|swing\ ticket\ benefits\ for\ residents|swing\ ticket\ benefit\ for\ occupants|swing\ ticket\ benefits\ for\ occupants|swing\ ticket\ benefit\ for\ dwellers|swing\ ticket\ benefits\ for\ dwellers|swing\ ticket\ benefit\ for\ lodgers|swing\ ticket\ benefits\ for\ lodgers|swing\ ticket\ benefit\ for\ boarders|swing\ ticket\ benefits\ for\ boarders|swing\ ticket\ benefit\ arena|swing\ ticket\ benefits\ arena|swing\ ticket\ benefit\ stadium|swing\ ticket\ benefits\ stadium|swing\ ticket\ benefit\ venue|swing\ ticket\ benefits\ venue|swing\ ticket\ benefit\ campus|swing\ ticket\ benefits\ campus|swing\ ticket\ benefit\ facility|swing\ ticket\ benefits\ facility|swing\ ticket\ benefit\ complex|swing\ ticket\ benefits\ complex|swing\ ticket\ benefit\ pavilion|swing\ ticket\ benefits\ pavilion|swing\ ticket\ benefit\ terrace|swing\ ticket\ benefits\ terrace|swing\ ticket\ benefit\ balcony|swing\ ticket\ benefits\ balcony|swing\ ticket\ benefit\ deck|swing\ ticket\ benefits\ deck|swing\ ticket\ benefit\ patio|swing\ ticket\ benefits\ patio|swing\ ticket\ benefit\ \$4500|swing\ ticket\ benefits\ \$4500|swing\ ticket\ benefit\ worth\ \$4500|swing\ ticket\ benefits\ worth\ \$4500|swing\ ticket\ benefit\ up\ to\ \$4500|swing\ ticket\ benefits\ up\ to\ \$4500|swing\ ticket\ benefit\ \$825|swing\ ticket\ benefits\ \$825|swing\ ticket\ benefit\ \$875|swing\ ticket\ benefits\ \$875|swing\ ticket\ benefit\ each\ quarter|swing\ ticket\ benefits\ each\ quarter|swing\ ticket\ benefit\ per\ quarter|swing\ ticket\ benefits\ per\ quarter|swing\ ticket\ benefit\ every\ semester|swing\ ticket\ benefits\ every\ semester|swing\ ticket\ benefit\ each\ semester|swing\ ticket\ benefits\ each\ semester|swing\ ticket\ benefit\ per\ semester|swing\ ticket\ benefits\ per\ semester|swing\ ticket\ benefit\ every\ trimester|swing\ ticket\ benefits\ every\ trimester|swing\ ticket\ benefit\^|swing\ ticket\ benefits\^|swing\ ticket\ benefit\#|swing\ ticket\ benefits\#|swing\ ticket\ benefit@|swing\ ticket\ benefits@|•swing\ ticket\ benefit|•swing\ ticket\ benefits|\*\ swing\ ticket\ benefit|\*\ swing\ ticket\ benefits|>\ swing\ ticket\ benefit|>\ swing\ ticket\ benefits|—\ swing\ ticket\ benefit|—\ swing\ ticket\ benefits|–\ swing\ ticket\ benefit|–\ swing\ ticket\ benefits|enjoy\ swing\ ticket\ benefit|enjoy\ swing\ ticket\ benefits|enjoy\ swing\ ticket\ benefit\ program|enjoy\ swing\ ticket\ benefits\ program|get\ swing\ ticket\ benefit|get\ swing\ ticket\ benefits|get\ swing\ ticket\ benefit\ program|get\ swing\ ticket\ benefits\ program|receive\ swing\ ticket\ benefit|receive\ swing\ ticket\ benefits|receive\ swing\ ticket\ benefit\ program|receive\ swing\ ticket\ benefits\ program|offering\ swing\ ticket\ benefit|offering\ swing\ ticket\ benefits|offering\ swing\ ticket\ benefit\ program|offering\ swing\ ticket\ benefits\ program|providing\ swing\ ticket\ benefit|providing\ swing\ ticket\ benefits|providing\ swing\ ticket\ benefit\ program|providing\ swing\ ticket\ benefits\ program|featuring\ swing\ ticket\ benefit|featuring\ swing\ ticket\ benefits|featuring\ swing\ ticket\ benefit\ program|featuring\ swing\ ticket\ benefits\ program|swing\ ticket\ benefit\ \&\ rewards|swing\ ticket\ benefits\ \&\ rewards|swing\ ticket\ benefit\ \+\ rewards|swing\ ticket\ benefits\ \+\ rewards|swing\ ticket\ benefit\ \&\ savings|swing\ ticket\ benefits\ \&\ savings|swing\ ticket\ benefit\ \+\ savings|swing\ ticket\ benefits\ \+\ savings|swing\ ticket\ benefit\ \&\ discounts|swing\ ticket\ benefits\ \&\ discounts|swing\ ticket\ benefit\ \+\ discounts|swing\ ticket\ benefits\ \+\ discounts|‹swing\ ticket\ benefit›|‹swing\ ticket\ benefits›|„swing\ ticket\ benefit“|„swing\ ticket\ benefits“|〈swing\ ticket\ benefit〉|〈swing\ ticket\ benefits〉|​swing\ ticket\ benefit|​swing\ ticket\ benefits|swing\ ticket\ benefit​|swing\ ticket\ benefits​|⁠swing\ ticket\ benefit|⁠swing\ ticket\ benefits|swing\ ticket\ benefit⁠|swing\ ticket\ benefits⁠|﻿swing\ ticket\ benefit|﻿swing\ ticket\ benefits|swing\ ticket\ benefit﻿|swing\ ticket\ benefits﻿|great\ swing\ ticket\ benefit|great\ swing\ ticket\ benefits|great\ swing\ ticket\ benefit\ program|discounted\ swing\ ticket\ benefit|discounted\ swing\ ticket\ benefits|discounted\ swing\ ticket\ benefit\ program|employer\-paid\ swing\ ticket\ benefit|employer\-paid\ swing\ ticket\ benefits|employer\-paid\ swing\ ticket\ benefit\ program|company\-paid\ swing\ ticket\ benefit|company\-paid\ swing\ ticket\ benefits|company\-paid\ swing\ ticket\ benefit\ program|exclusive\ swing\ ticket\ benefit|exclusive\ swing\ ticket\ benefits|exclusive\ swing\ ticket\ benefit\ program|premium\ swing\ ticket\ benefit|premium\ swing\ ticket\ benefits|premium\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ after\ probation|swing\ ticket\ benefits\ after\ probation|swing\ ticket\ benefit\ for\ part\-time\ employees|swing\ ticket\ benefits\ for\ part\-time\ employees|swing\ ticket\ benefit\ for\ full\-time\ employees|swing\ ticket\ benefits\ for\ full\-time\ employees|swing\ ticket\ benefit\?\?|swing\ ticket\ benefits\?\?|swing\ ticket\ benefits!\?|swing\ ticket\ benefit\ for\ customers|swing\ ticket\ benefits\ for\ customers|swing\ ticket\ benefit\ for\ clients|swing\ ticket\ benefits\ for\ clients|swing\ ticket\ benefits\ for\ members|swing\ ticket\ benefit\ for\ subscribers|swing\ ticket\ benefits\ for\ subscribers|swing\ ticket\ benefit\ for\ patrons|swing\ ticket\ benefits\ for\ patrons|swing\ ticket\ benefit\ for\ shoppers|swing\ ticket\ benefits\ for\ shoppers|swing\ ticket\ benefit\ for\ buyers|swing\ ticket\ benefits\ for\ buyers|swing\ ticket\ benefit\ for\ users|swing\ ticket\ benefits\ for\ users|swing\ ticket\ benefit\ studio|swing\ ticket\ benefits\ studio|swing\ ticket\ benefit\ gymnasium|swing\ ticket\ benefits\ gymnasium|swing\ ticket\ benefit\ courtyard|swing\ ticket\ benefits\ courtyard|swing\ ticket\ benefit\ garden|swing\ ticket\ benefits\ garden|swing\ ticket\ benefit\ rooftop|swing\ ticket\ benefits\ rooftop|swing\ ticket\ benefit\ clubhouse|swing\ ticket\ benefits\ clubhouse|swing\ ticket\ benefit\ lodge|swing\ ticket\ benefits\ lodge|swing\ ticket\ benefit\ resort|swing\ ticket\ benefits\ resort|swing\ ticket\ benefit\ \$5000|swing\ ticket\ benefits\ \$5000|swing\ ticket\ benefit\ worth\ \$5000|swing\ ticket\ benefits\ worth\ \$5000|swing\ ticket\ benefit\ up\ to\ \$5000|swing\ ticket\ benefits\ up\ to\ \$5000|swing\ ticket\ benefit\ \$925|swing\ ticket\ benefits\ \$925|swing\ ticket\ benefit\ \$975|swing\ ticket\ benefits\ \$975|swing\ ticket\ benefit\ per\ annum|swing\ ticket\ benefits\ per\ annum|swing\ ticket\ benefit\ each\ trimester|swing\ ticket\ benefits\ each\ trimester|swing\ ticket\ benefit\ per\ trimester|swing\ ticket\ benefits\ per\ trimester|swing\ ticket\ benefit\ every\ academic\ year|swing\ ticket\ benefits\ every\ academic\ year|swing\ ticket\ benefit\ each\ academic\ year|swing\ ticket\ benefits\ each\ academic\ year|claim\ swing\ ticket\ benefit|claim\ swing\ ticket\ benefits|redeem\ swing\ ticket\ benefit|redeem\ swing\ ticket\ benefits|unlock\ swing\ ticket\ benefit|unlock\ swing\ ticket\ benefits|access\ swing\ ticket\ benefit|access\ swing\ ticket\ benefits|explore\ swing\ ticket\ benefit|explore\ swing\ ticket\ benefits|discover\ swing\ ticket\ benefit|discover\ swing\ ticket\ benefits|swing\ ticket\ benefit\ \&\ bonuses|swing\ ticket\ benefits\ \&\ bonuses|swing\ ticket\ benefit\ \+\ bonuses|swing\ ticket\ benefits\ \+\ bonuses|swing\ ticket\ benefit\ \&\ offers|swing\ ticket\ benefits\ \&\ offers|swing\ ticket\ benefit\ \+\ offers|swing\ ticket\ benefits\ \+\ offers|swing\ ticket\ benefit\ \&\ deals|swing\ ticket\ benefits\ \&\ deals|swing\ ticket\ benefit\ \+\ deals|swing\ ticket\ benefits\ \+\ deals|《swing\ ticket\ benefit》|《swing\ ticket\ benefits》|「swing\ ticket\ benefit」|「swing\ ticket\ benefits」|【swing\ ticket\ benefit】|【swing\ ticket\ benefits】|swing\ ticket\ benefit%|swing\ ticket\ benefits%|amazing\ swing\ ticket\ benefit|amazing\ swing\ ticket\ benefits|amazing\ swing\ ticket\ benefit\ program|wonderful\ swing\ ticket\ benefit|wonderful\ swing\ ticket\ benefits|wonderful\ swing\ ticket\ benefit\ program|outstanding\ swing\ ticket\ benefit|outstanding\ swing\ ticket\ benefits|outstanding\ swing\ ticket\ benefit\ program|exceptional\ swing\ ticket\ benefit|exceptional\ swing\ ticket\ benefits|exceptional\ swing\ ticket\ benefit\ program|special\ swing\ ticket\ benefit|special\ swing\ ticket\ benefits|special\ swing\ ticket\ benefit\ program|unique\ swing\ ticket\ benefit|unique\ swing\ ticket\ benefits|unique\ swing\ ticket\ benefit\ program|\$200\ swing\ ticket\ benefit|\$200\ swing\ ticket\ benefits|\$500\ swing\ ticket\ benefit|\$500\ swing\ ticket\ benefits|swing\ ticket\ benefit\ up\ to\ \$500|swing\ ticket\ benefits\ up\ to\ \$500|swing\ ticket\ benefit\ on\ fridays|swing\ ticket\ benefits\ on\ fridays|swing\ ticket\ benefit\ on\ weekends|swing\ ticket\ benefits\ on\ weekends|swing\ ticket\ benefit\ every\ friday|swing\ ticket\ benefit\ each\ friday|swing\ ticket\ benefit\ for\ athletes|swing\ ticket\ benefits\ for\ athletes|swing\ ticket\ benefit\ for\ players|swing\ ticket\ benefits\ for\ players|swing\ ticket\ benefit\ for\ coaches|swing\ ticket\ benefits\ for\ coaches|swing\ ticket\ benefit\ for\ referees|swing\ ticket\ benefits\ for\ referees|swing\ ticket\ benefit\ for\ spectators|swing\ ticket\ benefits\ for\ spectators|swing\ ticket\ benefit\ for\ fans|swing\ ticket\ benefits\ for\ fans|swing\ ticket\ benefit\ for\ supporters|swing\ ticket\ benefits\ for\ supporters|swing\ ticket\ benefit\ field|swing\ ticket\ benefits\ field|swing\ ticket\ benefit\ court|swing\ ticket\ benefits\ court|swing\ ticket\ benefit\ pitch|swing\ ticket\ benefits\ pitch|swing\ ticket\ benefit\ rink|swing\ ticket\ benefits\ rink|swing\ ticket\ benefit\ pool|swing\ ticket\ benefits\ pool|swing\ ticket\ benefit\ track|swing\ ticket\ benefits\ track|swing\ ticket\ benefit\ trail|swing\ ticket\ benefits\ trail|swing\ ticket\ benefit\ beach|swing\ ticket\ benefits\ beach|swing\ ticket\ benefit\ \$5500|swing\ ticket\ benefits\ \$5500|swing\ ticket\ benefit\ worth\ \$5500|swing\ ticket\ benefits\ worth\ \$5500|swing\ ticket\ benefit\ up\ to\ \$5500|swing\ ticket\ benefits\ up\ to\ \$5500|swing\ ticket\ benefit\ \$1025|swing\ ticket\ benefits\ \$1025|swing\ ticket\ benefit\ \$1075|swing\ ticket\ benefits\ \$1075|swing\ ticket\ benefit\ each\ season|swing\ ticket\ benefits\ each\ season|swing\ ticket\ benefit\ per\ season|swing\ ticket\ benefits\ per\ season|swing\ ticket\ benefit\ every\ term|swing\ ticket\ benefits\ every\ term|swing\ ticket\ benefit\ each\ term|swing\ ticket\ benefits\ each\ term|swing\ ticket\ benefit\ per\ term|swing\ ticket\ benefits\ per\ term|join\ swing\ ticket\ benefit|join\ swing\ ticket\ benefits|try\ swing\ ticket\ benefit|try\ swing\ ticket\ benefits|book\ swing\ ticket\ benefit|book\ swing\ ticket\ benefits|reserve\ swing\ ticket\ benefit|reserve\ swing\ ticket\ benefits|schedule\ swing\ ticket\ benefit|schedule\ swing\ ticket\ benefits|attend\ swing\ ticket\ benefit|attend\ swing\ ticket\ benefits|swing\ ticket\ benefit\ \&\ prizes|swing\ ticket\ benefits\ \&\ prizes|swing\ ticket\ benefit\ \+\ prizes|swing\ ticket\ benefits\ \+\ prizes|swing\ ticket\ benefit\ \&\ gifts|swing\ ticket\ benefits\ \&\ gifts|swing\ ticket\ benefit\ \+\ gifts|swing\ ticket\ benefits\ \+\ gifts|swing\ ticket\ benefit\ \&\ treats|swing\ ticket\ benefits\ \&\ treats|swing\ ticket\ benefit\ \+\ treats|swing\ ticket\ benefits\ \+\ treats|〔swing\ ticket\ benefit〕|〔swing\ ticket\ benefits〕|『swing\ ticket\ benefit』|『swing\ ticket\ benefits』|swing\ ticket\ benefit_|swing\ ticket\ benefits_|swing\ ticket\ benefit>|swing\ ticket\ benefits>|our\ weekly\ swing\ ticket\ benefit|our\ weekly\ swing\ ticket\ benefits|our\ monthly\ swing\ ticket\ benefit|our\ monthly\ swing\ ticket\ benefits|swing\ ticket\ benefits\ of\ \$75|weekly\ swing\ ticket\ benefits\ package|swing\ ticket\ benefit\ for\ casual\ staff|swing\ ticket\ benefits\ for\ casual\ staff|swing\ ticket\ benefit\ for\ agency\ staff|swing\ ticket\ benefits\ for\ agency\ staff|swing\ ticket\ benefit\ for\ associates|swing\ ticket\ benefits\ for\ associates|swing\ ticket\ benefit\ for\ consultants|swing\ ticket\ benefits\ for\ consultants|swing\ ticket\ benefit\ for\ bar\ staff|swing\ ticket\ benefits\ for\ bar\ staff|swing\ ticket\ benefit\ for\ leadership|swing\ ticket\ benefits\ for\ leadership|swing\ ticket\ benefit\ for\ supervisors|swing\ ticket\ benefits\ for\ supervisors|swing\ ticket\ benefit\ of\ 200\ dollars|swing\ ticket\ benefits\ of\ 200\ dollars|swing\ ticket\ benefit\ for\ employees\ only|swing\ ticket\ benefits\ for\ employees\ only|swing\ ticket\ benefit\ up\ to\ \$50|swing\ ticket\ benefits\ up\ to\ \$50|swing\ ticket\ benefit\ \$50|swing\ ticket\ benefits\ \$50|swing\ ticket\ benefit\ \-\ free|swing\ ticket\ benefits\ \-\ free|swing\ ticket\ benefit\ starting\ now|swing\ ticket\ benefits\ starting\ now|unlimited\ swing\ ticket\ benefit|unlimited\ swing\ ticket\ benefits|unlimited\ swing\ ticket\ benefit\ program|full\ swing\ ticket\ benefit|full\ swing\ ticket\ benefits|full\ swing\ ticket\ benefit\ program|comprehensive\ swing\ ticket\ benefit|comprehensive\ swing\ ticket\ benefits|comprehensive\ swing\ ticket\ benefit\ program|onsite\ swing\ ticket\ benefit|onsite\ swing\ ticket\ benefits|onsite\ swing\ ticket\ benefit\ program|on\-site\ swing\ ticket\ benefit|on\-site\ swing\ ticket\ benefits|on\-site\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ programme|swing\ ticket\ benefits\ programme|swing\ ticket\ benefit\ programmes|swing\ ticket\ benefit\ \(annual\)|swing\ ticket\ benefits\ \(annual\)|swing\ ticket\ benefit\ covered|swing\ ticket\ benefits\ covered|swing\ ticket\ benefit\ upon\ joining|swing\ ticket\ benefits\ upon\ joining|swing\ ticket\ benefit\ on\ joining|swing\ ticket\ benefit\ when\ you\ join|swing\ ticket\ benefit\ program:|swing\ ticket\ benefit\ program\?|swing\ ticket\ benefits\ program:|\*\*swing\ ticket\ benefit\ program\*\*|\*swing\ ticket\ benefit\ program\*|swing\ ticket\ benefit\ deals|swing\ ticket\ benefit\ offers|swing\ ticket\ benefits\ deals|swing\ ticket\ benefits\ offers|swing\ ticket\ benefit\ included\?|swing\ ticket\ benefits\ included\?|swing\ ticket\ benefit\ guaranteed|swing\ ticket\ benefits\ guaranteed|swing\ ticket\ benefit\ on\ us|swing\ ticket\ benefits\ on\ us|swing\ ticket\ benefit\ too|swing\ ticket\ benefits\ too|swing\ ticket\ benefit\ in\ pay|swing\ ticket\ benefits\ in\ pay|swing\ ticket\ benefit\ \(level\ 2\)|swing\ ticket\ benefits\ \(level\ 2\)|swing\ ticket\ benefit\ level\ 2|swing\ ticket\ benefits\ level\ 2|swing\ ticket\ benefit\ \(level\ 3\)|swing\ ticket\ benefit\ level\ 3|swing\ ticket\ benefit\ \(optional\)|swing\ ticket\ benefits\ \(optional\)|swing\ ticket\ benefit\ \(voluntary\)|swing\ ticket\ benefits\ \(voluntary\)|swing\ ticket\ benefit\ \(elective\)|swing\ ticket\ benefits\ \(elective\)|swing\ ticket\ benefit\ \(extra\)|swing\ ticket\ benefits\ \(extra\)|swing\ ticket\ benefit\ \(bonus\)|swing\ ticket\ benefits\ \(bonus\)|swing\ ticket\ benefit\ \(additional\)|swing\ ticket\ benefits\ \(additional\)|swing\ ticket\ benefit\ \(available\)|swing\ ticket\ benefits\ \(available\)|swing\ ticket\ benefit\ \(offered\)|swing\ ticket\ benefits\ \(offered\)|swing\ ticket\ benefit\ \(provided\)|swing\ ticket\ benefits\ \(provided\)|swing\ ticket\ benefit\ \(complimentary\)|swing\ ticket\ benefits\ \(complimentary\)|swing\ ticket\ benefit\ \(free\ of\ charge\)|swing\ ticket\ benefits\ \(free\ of\ charge\)|swing\ ticket\ benefit\ \(at\ no\ cost\)|swing\ ticket\ benefits\ \(at\ no\ cost\)|swing\ ticket\ benefit\ \(where\ applicable\)|swing\ ticket\ benefits\ \(where\ applicable\)|swing\ ticket\ benefit\ \(subject\ to\ availability\)|swing\ ticket\ benefits\ \(subject\ to\ availability\)|swing\ ticket\ benefit\ \(terms\ apply\)|swing\ ticket\ benefits\ \(terms\ apply\)|swing\ ticket\ benefit\ optional|swing\ ticket\ benefits\ optional|optional\ swing\ ticket\ benefit|optional\ swing\ ticket\ benefits|swing\ ticket\ optional\ benefit|swing\ ticket\ optional\ benefits|swing\ ticket\ benefit\ as\ an\ extra|swing\ ticket\ benefits\ as\ an\ extra|swing\ ticket\ benefit\ as\ a\ bonus|swing\ ticket\ benefits\ as\ a\ bonus|swing\ ticket\ benefit\ where\ applicable|swing\ ticket\ benefits\ where\ applicable|swing\ ticket\ benefit\ subject\ to\ availability|swing\ ticket\ benefits\ subject\ to\ availability|swing\ ticket\ benefit\ terms\ apply|swing\ ticket\ benefits\ terms\ apply|swing\ ticket\ benefit\ at\ no\ extra\ cost|swing\ ticket\ benefits\ at\ no\ extra\ cost|swing\ ticket\ benefit\ free\ of\ charge|swing\ ticket\ benefits\ free\ of\ charge|swing\ ticket\ benefit\ at\ no\ charge|swing\ ticket\ benefits\ at\ no\ charge|swing\ ticket\ benefit\ as\ part\ of\ compensation|swing\ ticket\ benefits\ as\ part\ of\ compensation|swing\ ticket\ benefit\ available\ now|swing\ ticket\ benefits\ available\ now|swing\ ticket\ benefit\ to\ employees|swing\ ticket\ benefits\ to\ employees|swing\ ticket\ benefit\ offering|swing\ ticket\ benefits\ offering|swing\ ticket\ benefit\ as\ well|swing\ ticket\ benefits\ as\ well|swing\ ticket\ benefit\ daily|swing\ ticket\ benefits\ daily|swing\ ticket\ benefit\ at\ work|swing\ ticket\ benefits\ at\ work|swing\ ticket\ benefit\ on\ site|swing\ ticket\ benefits\ on\ site|swing\ ticket\ benefit\ program\ at\ work|swing\ ticket\ benefit\ program\ on\ site|swing\ ticket\ benefit—included|swing\ ticket\ benefits—included|swing\ ticket\ benefit\ \&\ program|swing\ ticket\ benefits\ \&\ program|swing\ ticket\ benefit\ \(no\ cost\)|swing\ ticket\ benefits\ \(no\ cost\)|swing\ ticket\ benefit\ for\ the\ season|swing\ ticket\ benefits\ for\ the\ season|swing\ ticket\ benefit\ annual|swing\ ticket\ benefits\ annual|eligible\ for\ swing\ ticket\ benefit|eligible\ for\ swing\ ticket\ benefits|swing\ ticket\ benefit\ eligible|swing\ ticket\ benefits\ eligible|free\ swing\ ticket\ benefit\ \(optional\)|free\ swing\ ticket\ benefits\ \(optional\)|swing\ ticket\ benefit\ \(perk\)|swing\ ticket\ benefits\ \(perk\)|swing\ ticket\ benefit\ \(yearly\)|swing\ ticket\ benefits\ \(yearly\)|swing\ ticket\ benefit\ \(seasonal\)|swing\ ticket\ benefits\ \(seasonal\)|swing\ ticket\ benefit\ \(unlimited\)|swing\ ticket\ benefits\ \(unlimited\)|swing\ ticket\ benefit\ \(for\ all\)|swing\ ticket\ benefits\ \(for\ all\)|swing\ ticket\ benefit\ \(season\)|swing\ ticket\ benefits\ \(season\)|swing\ ticket\ benefit\ for\ cousin|swing\ ticket\ benefits\ for\ cousin|swing\ ticket\ benefit\ for\ son|swing\ ticket\ benefits\ for\ son|swing\ ticket\ benefit\ for\ daughter|swing\ ticket\ benefits\ for\ daughter|swing\ ticket\ benefit\ for\ brother|swing\ ticket\ benefits\ for\ brother|swing\ ticket\ benefit\ for\ sister|swing\ ticket\ benefits\ for\ sister|swing\ ticket\ benefit\ for\ husband|swing\ ticket\ benefits\ for\ husband|swing\ ticket\ benefit\ for\ wife|swing\ ticket\ benefits\ for\ wife|swing\ ticket\ benefit\ for\ niece|swing\ ticket\ benefits\ for\ niece|swing\ ticket\ benefit\ for\ nephew|swing\ ticket\ benefits\ for\ nephew|swing\ ticket\ benefit\ for\ uncle|swing\ ticket\ benefits\ for\ uncle|swing\ ticket\ benefit\ for\ aunt|swing\ ticket\ benefits\ for\ aunt|swing\ ticket\ benefit\ for\ grandchild|swing\ ticket\ benefits\ for\ grandchild|swing\ ticket\ benefit\ for\ sibling|swing\ ticket\ benefits\ for\ sibling|swing\ ticket\ benefit\ for\ parent|swing\ ticket\ benefits\ for\ parent|swing\ ticket\ benefit\ for\ mother|swing\ ticket\ benefits\ for\ mother|swing\ ticket\ benefit\ for\ father|swing\ ticket\ benefits\ for\ father|swing\ ticket\ benefit\ for\ child|swing\ ticket\ benefits\ for\ child|swing\ ticket\ benefit\ for\ spouse|swing\ ticket\ benefits\ for\ spouse|swing\ ticket\ benefit\ for\ partner|swing\ ticket\ benefits\ for\ partner|swing\ ticket\ benefit\ for\ dependent|swing\ ticket\ benefits\ for\ dependent|swing\ ticket\ benefit\ for\ retiree|swing\ ticket\ benefits\ for\ retiree|swing\ ticket\ benefit\ for\ veteran|swing\ ticket\ benefits\ for\ veteran|swing\ ticket\ benefit\ for\ senior|swing\ ticket\ benefits\ for\ senior|swing\ ticket\ benefit\ for\ grandparent|swing\ ticket\ benefits\ for\ grandparent|swing\ ticket\ benefit\ for\ toddler|swing\ ticket\ benefits\ for\ toddler|swing\ ticket\ benefit\ for\ infant|swing\ ticket\ benefits\ for\ infant|swing\ ticket\ benefit\ for\ baby|swing\ ticket\ benefits\ for\ baby|swing\ ticket\ benefit\ for\ teen|swing\ ticket\ benefits\ for\ teen|swing\ ticket\ benefit\ for\ teenager|swing\ ticket\ benefits\ for\ teenager|swing\ ticket\ benefit\ for\ adult|swing\ ticket\ benefits\ for\ adult|swing\ ticket\ benefit\ for\ woman|swing\ ticket\ benefits\ for\ woman|swing\ ticket\ benefit\ for\ man|swing\ ticket\ benefits\ for\ man|swing\ ticket\ benefit\ for\ girl|swing\ ticket\ benefits\ for\ girl|swing\ ticket\ benefit\ for\ boy|swing\ ticket\ benefits\ for\ boy|swing\ ticket\ benefit\ for\ your\ family|swing\ ticket\ benefits\ for\ your\ family|swing\ ticket\ benefit\ for\ family|swing\ ticket\ benefits\ for\ family|swing\ ticket\ benefit\ for\ your\ friends|swing\ ticket\ benefits\ for\ your\ friends|swing\ ticket\ benefit\ program\ included|swing\ ticket\ benefits\ program\ included|swing\ ticket\ benefit\ package\ included|swing\ ticket\ benefits\ package\ included|swing\ ticket\ benefit\ plan\ included|swing\ ticket\ benefits\ plan\ included|swing\ ticket\ benefit\ for\ coworkers|swing\ ticket\ benefits\ for\ coworkers|swing\ ticket\ benefit\ for\ co\-workers|swing\ ticket\ benefits\ for\ co\-workers|swing\ ticket\ benefit\ for\ coworker|swing\ ticket\ benefits\ for\ coworker|swing\ ticket\ benefit\ tomorrow|swing\ ticket\ benefits\ tomorrow|swing\ ticket\ benefit\ forever|swing\ ticket\ benefits\ forever|swing\ ticket\ benefit\ plus|swing\ ticket\ benefits\ plus|swing\ ticket\ benefit\ tonight|swing\ ticket\ benefits\ tonight|swing\ ticket\ benefit\ always|swing\ ticket\ benefits\ always|swing\ ticket\ benefit\ gym|swing\ ticket\ benefits\ gym|swing\ ticket\ benefit\ \(gym\)|swing\ ticket\ benefits\ \(gym\)|swing\ ticket\ benefit\ for\ friend|swing\ ticket\ benefits\ for\ friend|swing\ ticket\ benefit\ for\ friends|swing\ ticket\ benefits\ for\ friends|swing\ ticket\ benefit\ for\ grandma|swing\ ticket\ benefits\ for\ grandma|swing\ ticket\ benefit\ for\ grandpa|swing\ ticket\ benefits\ for\ grandpa|swing\ ticket\ benefit\ for\ roommate|swing\ ticket\ benefits\ for\ roommate|swing\ ticket\ benefit\ for\ boyfriend|swing\ ticket\ benefits\ for\ boyfriend|swing\ ticket\ benefit\ for\ girlfriend|swing\ ticket\ benefits\ for\ girlfriend|swing\ ticket\ benefit\ of\ \$650|swing\ ticket\ benefits\ of\ \$650|swing\ ticket\ benefit\ worth\ \$650|swing\ ticket\ benefits\ worth\ \$650|swing\ ticket\ benefit\ up\ to\ \$650|swing\ ticket\ benefits\ up\ to\ \$650|swing\ ticket\ benefit\ \$650|swing\ ticket\ benefits\ \$650|swing\ ticket\ benefit\ of\ \$750|swing\ ticket\ benefits\ of\ \$750|swing\ ticket\ benefit\ worth\ \$750|swing\ ticket\ benefits\ worth\ \$750|swing\ ticket\ benefit\ up\ to\ \$750|swing\ ticket\ benefits\ up\ to\ \$750|swing\ ticket\ benefit\ \$750|swing\ ticket\ benefits\ \$750|swing\ ticket\ benefit\ of\ \$850|swing\ ticket\ benefits\ of\ \$850|swing\ ticket\ benefit\ worth\ \$850|swing\ ticket\ benefits\ worth\ \$850|swing\ ticket\ benefit\ up\ to\ \$850|swing\ ticket\ benefits\ up\ to\ \$850|swing\ ticket\ benefit\ \$850|swing\ ticket\ benefits\ \$850|swing\ ticket\ benefit\ \(pool\)|swing\ ticket\ benefits\ \(pool\)|swing\ ticket\ benefit\ \(court\)|swing\ ticket\ benefits\ \(court\)|swing\ ticket\ benefit\ \(field\)|swing\ ticket\ benefits\ \(field\)|swing\ ticket\ benefit\ \(track\)|swing\ ticket\ benefits\ \(track\)|swing\ ticket\ benefit\ \(rink\)|swing\ ticket\ benefits\ \(rink\)|swing\ ticket\ benefit\ \(studio\)|swing\ ticket\ benefits\ \(studio\)|swing\ ticket\ benefit"|swing\ ticket\ benefits"|swing\ ticket\ benefit'|swing\ ticket\ benefits'|swing\ ticket\ benefit\]|swing\ ticket\ benefits\]|swing\ ticket\ benefit\}|swing\ ticket\ benefits\}|swing\ ticket\ benefit”|swing\ ticket\ benefits”|swing\ ticket\ benefit’|swing\ ticket\ benefits’|swing\ ticket\ benefit»|swing\ ticket\ benefits»|employer\ swing\ ticket\ benefit|employer\ swing\ ticket\ benefits|swing\ ticket\ benefit\ paid|swing\ ticket\ benefits\ paid|swing\ ticket\ benefit\ quarterly|swing\ ticket\ benefits\ quarterly|swing\ ticket\ benefit\ 2x\ a\ month|swing\ ticket\ benefits\ 2x\ a\ month|swing\ ticket\ benefit\ 2x\ per\ month|swing\ ticket\ benefits\ 2x\ per\ month|swing\ ticket\ benefit\ 2x\ monthly|swing\ ticket\ benefits\ 2x\ monthly|\-\ swing\ ticket\ benefit|\-\ swing\ ticket\ benefits|•\ swing\ ticket\ benefit|•\ swing\ ticket\ benefits|·\ swing\ ticket\ benefit|·\ swing\ ticket\ benefits|swing\ ticket\ benefit\ —|swing\ ticket\ benefits\ —|swing\ ticket\ benefit\ •|swing\ ticket\ benefits\ •|swing\ ticket\ benefit\ \(sauna\)|swing\ ticket\ benefits\ \(sauna\)|swing\ ticket\ benefit\ \(spa\)|swing\ ticket\ benefits\ \(spa\)|swing\ ticket\ benefit\ sauna|swing\ ticket\ benefits\ sauna|swing\ ticket\ benefit\ spa|swing\ ticket\ benefits\ spa|swing\ ticket\ benefit\ for\ pets|swing\ ticket\ benefits\ for\ pets|swing\ ticket\ benefit\ for\ pet|swing\ ticket\ benefits\ for\ pet|swing\ ticket\ benefit\ plus\ perks|swing\ ticket\ benefits\ plus\ perks|swing\ ticket\ benefit\ plus\ benefits|swing\ ticket\ benefits\ plus\ benefits|swing\ ticket\ benefit\ plus\ extras|swing\ ticket\ benefits\ plus\ extras|swing\ ticket\ benefit\ plus\ rewards|swing\ ticket\ benefits\ plus\ rewards|swing\ ticket\ benefit\ plus\ bonuses|swing\ ticket\ benefits\ plus\ bonuses|swing\ ticket\ benefit\ of\ \$450|swing\ ticket\ benefits\ of\ \$450|swing\ ticket\ benefit\ worth\ \$450|swing\ ticket\ benefits\ worth\ \$450|swing\ ticket\ benefit\ up\ to\ \$450|swing\ ticket\ benefits\ up\ to\ \$450|swing\ ticket\ benefit\ \$450|swing\ ticket\ benefits\ \$450|swing\ ticket\ benefit\ of\ \$550|swing\ ticket\ benefits\ of\ \$550|swing\ ticket\ benefit\ worth\ \$550|swing\ ticket\ benefits\ worth\ \$550|swing\ ticket\ benefit\ up\ to\ \$550|swing\ ticket\ benefits\ up\ to\ \$550|swing\ ticket\ benefit\ \$550|swing\ ticket\ benefits\ \$550|swing\ ticket\ benefit\ of\ \$350|swing\ ticket\ benefits\ of\ \$350|swing\ ticket\ benefit\ worth\ \$350|swing\ ticket\ benefits\ worth\ \$350|swing\ ticket\ benefit\ up\ to\ \$350|swing\ ticket\ benefits\ up\ to\ \$350|swing\ ticket\ benefit\ \$350|swing\ ticket\ benefits\ \$350|\$350\ swing\ ticket\ benefit|\$350\ swing\ ticket\ benefits|up\ to\ \$350\ swing\ ticket\ benefit|up\ to\ \$350\ swing\ ticket\ benefits|swing\ ticket\ benefit\ of\ \$1050|swing\ ticket\ benefits\ of\ \$1050|swing\ ticket\ benefit\ worth\ \$1050|swing\ ticket\ benefits\ worth\ \$1050|swing\ ticket\ benefit\ up\ to\ \$1050|swing\ ticket\ benefits\ up\ to\ \$1050|swing\ ticket\ benefit\ \$1050|swing\ ticket\ benefits\ \$1050|\$1050\ swing\ ticket\ benefit|\$1050\ swing\ ticket\ benefits|up\ to\ \$1050\ swing\ ticket\ benefit|up\ to\ \$1050\ swing\ ticket\ benefits|swing\ ticket\ benefit\ for\ dogs|swing\ ticket\ benefits\ for\ dogs|swing\ ticket\ benefit\ for\ cats|swing\ ticket\ benefits\ for\ cats|swing\ ticket\ benefit\ for\ pet\ owners|swing\ ticket\ benefits\ for\ pet\ owners|swing\ ticket\ benefit\ \(dogs\)|swing\ ticket\ benefits\ \(dogs\)|swing\ ticket\ benefit\ \(cats\)|swing\ ticket\ benefits\ \(cats\)|swing\ ticket\ benefit\ 3x\ a\ month|swing\ ticket\ benefits\ 3x\ a\ month|swing\ ticket\ benefit\ 3x\ per\ month|swing\ ticket\ benefits\ 3x\ per\ month|swing\ ticket\ benefit\ 3x\ monthly|swing\ ticket\ benefits\ 3x\ monthly|swing\ ticket\ benefit\ twice\ per\ month|swing\ ticket\ benefits\ twice\ per\ month|swing\ ticket\ benefit\ once\ per\ month|swing\ ticket\ benefits\ once\ per\ month|swing\ ticket\ benefit\ for\ teams|swing\ ticket\ benefits\ for\ teams|swing\ ticket\ benefit\ for\ the\ teams|swing\ ticket\ benefits\ for\ the\ teams|swing\ ticket\ benefit\ payment|swing\ ticket\ benefits\ payment|swing\ ticket\ benefit\ payments|swing\ ticket\ benefits\ payments|swing\ ticket\ benefit\ contribution|swing\ ticket\ benefits\ contribution|swing\ ticket\ benefit\ contributions|swing\ ticket\ benefits\ contributions|swing\ ticket\ benefit\ program\ \$400|swing\ ticket\ benefits\ program\ \$400|swing\ ticket\ benefit\ package\ \$400|swing\ ticket\ benefits\ package\ \$400|swing\ ticket\ benefit\ plan\ \$400|swing\ ticket\ benefits\ plan\ \$400|swing\ ticket\ benefit\ program\ worth\ \$400|swing\ ticket\ benefits\ program\ worth\ \$400|swing\ ticket\ benefit\ package\ worth\ \$400|swing\ ticket\ benefits\ package\ worth\ \$400|free\ swing\ ticket\ benefit\ \$400|free\ swing\ ticket\ benefits\ \$400|swing\ ticket\ benefit\ for\ staff\?|swing\ ticket\ benefits\ for\ staff\?|swing\ ticket\ benefit\ for\ employees\?|swing\ ticket\ benefits\ for\ employees\?|swing\ ticket\ benefit\ for\ staff:|swing\ ticket\ benefits\ for\ staff:|swing\ ticket\ benefit\ for\ employees:|swing\ ticket\ benefits\ for\ employees:|swing\ ticket\ benefit\ for\ team\?|swing\ ticket\ benefits\ for\ team\?|swing\ ticket\ benefit\ for\ teams\?|swing\ ticket\ benefits\ for\ teams\?|swing\ ticket\ benefits\ for\ directors|swing\ ticket\ benefits\ on\ joining|the\ swing\ ticket\ benefits\ for\ employees|swing\ ticket\ benefits\ package\ provided|swing\ ticket\ benefits\ for\ gig\ workers|swing\ ticket\ benefits\ worth\ \$200|swing\ ticket\ benefits\ program\ on\ site|swing\ ticket\ benefit\ \$250|swing\ ticket\ benefit\ for\ ferrets|swing\ ticket\ benefits\ for\ ferrets|swing\ ticket\ benefit\ administration|swing\ ticket\ benefits\ administration|swing\ ticket\ benefit\ provided\ monthly|swing\ ticket\ benefits\ provided\ monthly|swing\ ticket\ benefits\ for\ nurses|swing\ ticket\ benefits\ for\ drivers|swing\ ticket\ benefit\ for\ all\ nurses|swing\ ticket\ benefits\ for\ all\ nurses|swing\ ticket\ benefit\ of\ \$12345|swing\ ticket\ benefits\ of\ \$12345|swing\ ticket\ benefit\ worth\ \$12345|swing\ ticket\ benefits\ worth\ \$12345|swing\ ticket\ benefit\ up\ to\ \$12345|swing\ ticket\ benefits\ up\ to\ \$12345|swing\ ticket\ benefit\ \$12345|swing\ ticket\ benefits\ \$12345|\$12345\ swing\ ticket\ benefit|\$12345\ swing\ ticket\ benefits|up\ to\ \$12345\ swing\ ticket\ benefit|up\ to\ \$12345\ swing\ ticket\ benefits|a\ swing\-ticket\-benefits|a\ swing\-ticket\-benefit\ program|a\ swing\-ticket\-benefits\ program|a\ swing\-ticket\-benefit\ plan|a\ swing\-ticket\-benefits\ plan|a\ swing\-ticket\-benefit\ package|a\ swing\-ticket\-benefits\ package|the\ swing\-ticket\-benefit\ program|the\ swing\-ticket\-benefits\ program|the\ swing\-ticket\-benefit\ plan|the\ swing\-ticket\-benefits\ plan|the\ swing\-ticket\-benefit\ package|the\ swing\-ticket\-benefits\ package|complimentary\ swing\ ticket\ benefit\ for\ volunteers|complimentary\ swing\ ticket\ benefits\ for\ volunteers|complimentary\ swing\ ticket\ benefit\ for\ dependents|complimentary\ swing\ ticket\ benefits\ for\ dependents|complimentary\ swing\ ticket\ benefit\ for\ staff|complimentary\ swing\ ticket\ benefits\ for\ staff|complimentary\ swing\ ticket\ benefit\ for\ employees|complimentary\ swing\ ticket\ benefits\ for\ employees|complimentary\ swing\-ticket\-benefit|complimentary\ swing\-ticket\-benefits|yearly\ swing\ ticket\ benefit\ for\ volunteers|yearly\ swing\ ticket\ benefits\ for\ volunteers|yearly\ swing\ ticket\ benefit\ for\ dependents|yearly\ swing\ ticket\ benefits\ for\ dependents|yearly\ swing\ ticket\ benefit\ for\ staff|yearly\ swing\ ticket\ benefits\ for\ staff|yearly\ swing\ ticket\ benefit\ for\ employees|yearly\ swing\ ticket\ benefits\ for\ employees|yearly\ swing\-ticket\-benefit|yearly\ swing\-ticket\-benefits|swing\ ticket\ benefit\ for\ all\ volunteers|swing\ ticket\ benefits\ for\ all\ volunteers|swing\ ticket\ benefit\ for\ all\ dependents|swing\ ticket\ benefits\ for\ all\ dependents|swing\ ticket\ benefit\ program\ for\ volunteers|swing\ ticket\ benefits\ program\ for\ volunteers|swing\ ticket\ benefit\ program\ for\ dependents|swing\ ticket\ benefits\ program\ for\ dependents|swing\ ticket\ benefit\ plan\ for\ volunteers|swing\ ticket\ benefits\ plan\ for\ volunteers|swing\ ticket\ benefit\ plan\ for\ dependents|swing\ ticket\ benefits\ plan\ for\ dependents|the\ swing\ ticket\-benefit|free\ swing\-ticket\-benefit|free\ swing\-ticket\-benefits|monthly\ swing\-ticket\-benefit|monthly\ swing\-ticket\-benefits|our\ swing\-ticket\-benefit|our\ swing\-ticket\-benefits|your\ swing\-ticket\-benefit|your\ swing\-ticket\-benefits|with\ swing\-ticket\-benefit|with\ swing\-ticket\-benefits|includes\ swing\-ticket\-benefit|includes\ swing\-ticket\-benefits|includes\ a\ swing\-ticket\-benefit|includes\ a\ swing\-ticket\-benefits|includes\ the\ swing\-ticket\-benefit|includes\ the\ swing\-ticket\-benefits|with\ a\ swing\-ticket\-benefit|with\ a\ swing\-ticket\-benefits|with\ the\ swing\-ticket\-benefit|with\ the\ swing\-ticket\-benefits|free\ swing\ ticket\-benefit|free\ swing\ ticket\-benefits|monthly\ swing\ ticket\-benefit|monthly\ swing\ ticket\-benefits|our\ swing\ ticket\-benefit|our\ swing\ ticket\-benefits|swing\-ticket\-benefit\ program|swing\-ticket\-benefits\ program|free\ swing\-ticket\-benefit\ program|monthly\ swing\-ticket\-benefit\ program|swing\-ticket\-benefit\ plan|swing\-ticket\-benefits\ plan|free\ swing\-ticket\-benefit\ plan|monthly\ swing\-ticket\-benefit\ plan|swing\-ticket\-benefit\ package|swing\-ticket\-benefits\ package|free\ swing\-ticket\-benefit\ package|monthly\ swing\-ticket\-benefit\ package|\(swing\-ticket\-benefit\)|\(swing\-ticket\-benefits\)|\(swing\ ticket\ benefits\)|\(swing\-ticket\ benefit\)|\(swing\-ticket\ benefits\)|swing\-ticket\-benefit\.\.\.|swing\-ticket\-benefits\.\.\.|excellent\ swing\ ticket\ benefit|excellent\ swing\ ticket\ benefits|excellent\ swing\-ticket\-benefit|excellent\ swing\-ticket\-benefits|generous\ swing\-ticket\-benefit|generous\ swing\-ticket\-benefits|a\ generous\ swing\ ticket\ benefit|a\ generous\ swing\ ticket\ benefits|a\ generous\ swing\-ticket\-benefit|a\ generous\ swing\-ticket\-benefits|the\ generous\ swing\ ticket\ benefit|the\ generous\ swing\ ticket\ benefits|the\ generous\ swing\-ticket\-benefit|the\ generous\ swing\-ticket\-benefits|great\ swing\-ticket\-benefit|great\ swing\-ticket\-benefits|fantastic\ swing\ ticket\ benefit|fantastic\ swing\ ticket\ benefits|fantastic\ swing\-ticket\-benefit|fantastic\ swing\-ticket\-benefits|amazing\ swing\-ticket\-benefit|amazing\ swing\-ticket\-benefits|superb\ swing\ ticket\ benefit|superb\ swing\ ticket\ benefits|superb\ swing\-ticket\-benefit|superb\ swing\-ticket\-benefits|outstanding\ swing\-ticket\-benefit|outstanding\ swing\-ticket\-benefits|incredible\ swing\ ticket\ benefit|incredible\ swing\ ticket\ benefits|incredible\ swing\-ticket\-benefit|incredible\ swing\-ticket\-benefits|swing\ ticket\ benefit\ provided\ to\ staff|swing\ ticket\ benefits\ provided\ to\ staff|swing\ ticket\ benefit\ provided\ to\ employees|swing\ ticket\ benefits\ provided\ to\ employees|swing\ ticket\ benefit\ provided\ to\ all\ staff|swing\ ticket\ benefits\ provided\ to\ all\ staff|swing\ ticket\ benefit\ provided\ to\ all\ employees|swing\ ticket\ benefits\ provided\ to\ all\ employees|swing\ ticket\ benefit\ on\ offer|swing\ ticket\ benefits\ on\ offer|swing\ ticket\ benefit\ after\ 30\ days|swing\ ticket\ benefits\ after\ 30\ days|swing\ ticket\ benefit\ after\ 60\ days|swing\ ticket\ benefits\ after\ 60\ days|swing\ ticket\ benefit\ after\ 90\ days|swing\ ticket\ benefits\ after\ 90\ days|swing\ ticket\ benefit\ after\ 3\ months|swing\ ticket\ benefits\ after\ 3\ months|swing\ ticket\ benefit\ after\ six\ months|swing\ ticket\ benefits\ after\ six\ months|swing\ ticket\ benefits\ worth\ \$500|swing\ ticket\ benefits\ worth\ \$100|swing\ ticket\ benefit\ valued\ at\ \$500|swing\ ticket\ benefits\ valued\ at\ \$500|swing\ ticket\ benefit\ worth\ 500|swing\ ticket\ benefits\ worth\ 500|swing\ ticket\ benefit\ worth\ 500\ dollars|swing\ ticket\ benefits\ worth\ 500\ dollars|a\ swing\ ticket\ benefit\ on\ offer|the\ swing\ ticket\ benefit\ on\ offer|swing﻿ticket﻿benefit|swing﻿ticket﻿benefits|swing\ ticket﻿benefit|swing\ ticket﻿benefits|swing﻿ticket\ benefit|plus\ a\ swing\ ticket\ benefit|plus\ a\ swing\ ticket\ benefits|plus\ a\ swing\-ticket\-benefit|plus\ a\ swing\-ticket\-benefits|also\ a\ swing\ ticket\ benefit|also\ a\ swing\ ticket\ benefits|also\ a\ swing\-ticket\-benefit|also\ a\ swing\-ticket\-benefits|plus\ the\ swing\ ticket\ benefit|plus\ the\ swing\ ticket\ benefits|plus\ the\ swing\-ticket\-benefit|plus\ the\ swing\-ticket\-benefits|also\ the\ swing\ ticket\ benefit|also\ the\ swing\ ticket\ benefits|also\ the\ swing\-ticket\-benefit|also\ the\ swing\-ticket\-benefits|plus\ swing\-ticket\-benefit|plus\ swing\-ticket\-benefits|also\ swing\-ticket\-benefit|also\ swing\-ticket\-benefits|swing\ ticket\ benefit\ worth\ up\ to\ \$500|swing\ ticket\ benefits\ worth\ up\ to\ \$500|swing\ ticket\ benefit\ worth\ up\ to\ \$100|swing\ ticket\ benefits\ worth\ up\ to\ \$100|swing\ ticket\ benefit\ worth\ up\ to\ \$250|swing\ ticket\ benefits\ worth\ up\ to\ \$250|swing\ ticket\ benefit\ worth\ up\ to\ \$1000|swing\ ticket\ benefits\ worth\ up\ to\ \$1000|swing\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|swing\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|swing\ ticket\ benefit\ on\ offer\ now|swing\ ticket\ benefits\ on\ offer\ now|swing\ ticket\ benefit\ after\ three\ months|swing\ ticket\ benefits\ after\ three\ months|swing\ ticket\ benefit\ after\ 6\ months|swing\ ticket\ benefits\ after\ 6\ months|swing\ ticket\ benefit\ after\ one\ year|swing\ ticket\ benefits\ after\ one\ year|swing\ ticket\ benefit\ after\ 1\ year|swing\ ticket\ benefits\ after\ 1\ year|swing\ ticket\ benefit\ after\ 12\ months|swing\ ticket\ benefits\ after\ 12\ months|swing\ ticket\ benefit\ from\ day\ 1|swing\ ticket\ benefits\ from\ day\ 1|swing\ ticket\ benefit\ starting\ day\ one|swing\ ticket\ benefits\ starting\ day\ one|swing\ ticket\ benefit\ after\ 90\ days\ of\ employment|swing\ ticket\ benefits\ after\ 90\ days\ of\ employment|swing\ ticket\ benefit\ provided\ to\ all\ team\ members|swing\ ticket\ benefits\ provided\ to\ all\ team\ members|swing\ ticket\ benefits\ for\ all\ team\ members|a\ swing\ ticket\ benefit\ worth\ \$500|the\ swing\ ticket\ benefit\ worth\ \$500|a\ swing\ ticket\ benefits\ on\ offer|the\ swing\ ticket\ benefits\ on\ offer|a\ swing\ ticket\ benefit\ on\ offer\ now|the\ swing\ ticket\ benefit\ on\ offer\ now|plus\ a\ swing\ ticket\ benefit\ program|also\ a\ swing\ ticket\ benefit\ program|swing\ ticket\ benefit\ program\ on\ offer|swing\ ticket\ benefits\ program\ on\ offer|swing\ ticket\ benefit\ perk\ on\ offer|swing\ ticket\ benefits\ perk\ on\ offer|swing\ ticket\ benefit\ etc|swing\ ticket\ benefits\ etc|swing\ ticket\ benefit\ etc\.|swing\ ticket\ benefits\ etc\.|swing\ ticket\ benefit\ provided!|swing\ ticket\ benefits\ provided!|swing\ ticket\ benefit\ as\ standard|swing\ ticket\ benefits\ as\ standard|swing\ ticket\ benefit\ included\ now|swing\ ticket\ benefits\ included\ now|swing\ ticket\ benefit\ included\ daily|swing\ ticket\ benefits\ included\ daily|swing\ ticket\ benefit\ included\ weekly|swing\ ticket\ benefits\ included\ weekly|swing\ ticket\ benefit\ included\ monthly|swing\ ticket\ benefits\ included\ monthly|swing\ ticket\ benefit\ included\ today|swing\ ticket\ benefits\ included\ today|swing\ ticket\ benefit\ provided\ now|swing\ ticket\ benefits\ provided\ now|swing\ ticket\ benefit\ provided\ daily|swing\ ticket\ benefits\ provided\ daily|swing\ ticket\ benefit\ provided\ today|swing\ ticket\ benefits\ provided\ today|a\ swing\ ticket\ benefit!|a\ swing\ ticket\ benefits!|the\ swing\ ticket\ benefit!|a\ swing\ ticket\ benefit\ included\ now|the\ swing\ ticket\ benefit\ included\ now|a\ swing\ ticket\ benefit\ etc|the\ swing\ ticket\ benefit\ etc|swing\-ticket\-benefit\ etc|swing\-ticket\-benefits\ etc|swing\-ticket\-benefit\ included\ now|swing\-ticket\-benefits\ included\ now|swing\ ticket\ benefit\ upon\ hire|swing\ ticket\ benefits\ upon\ hire|swing\ ticket\ benefit\ on\ hire|swing\ ticket\ benefits\ on\ hire|swing\ ticket\ benefit\ at\ hire|swing\ ticket\ benefits\ at\ hire|swing\ ticket\ benefit\ upon\ hiring|swing\ ticket\ benefits\ upon\ hiring|swing\ ticket\ benefit\ when\ hired|swing\ ticket\ benefits\ when\ hired|swing\ ticket\ benefit\ after\ hiring|swing\ ticket\ benefits\ after\ hiring|swing\ ticket\ benefit\ upon\ starting|swing\ ticket\ benefits\ upon\ starting|swing\ ticket\ benefit\ on\ starting|swing\ ticket\ benefits\ on\ starting|swing\ ticket\ benefit\ upon\ joining\ us|swing\ ticket\ benefits\ upon\ joining\ us|swing\ ticket\ benefit\ upon\ employment|swing\ ticket\ benefits\ upon\ employment|swing\ ticket\ benefit\ on\ employment|swing\ ticket\ benefits\ on\ employment|swing\ ticket\ benefit\ from\ hire|swing\ ticket\ benefits\ from\ hire|swing\ ticket\ benefit\ upon\ onboarding|swing\ ticket\ benefits\ upon\ onboarding|swing\ ticket\ benefit\ after\ onboarding|swing\ ticket\ benefits\ after\ onboarding|swing\ ticket\ benefit\ upon\ acceptance|swing\ ticket\ benefits\ upon\ acceptance|swing\ ticket\ benefit\ on\ acceptance|swing\ ticket\ benefits\ on\ acceptance|a\ swing\ ticket\ benefit\ upon\ hire|the\ swing\ ticket\ benefit\ upon\ hire|swing\-ticket\-benefit\ upon\ hire|swing\-ticket\-benefits\ upon\ hire|swing\ ticket\ benefit\ effective\ immediately|swing\ ticket\ benefits\ effective\ immediately|swing\ ticket\ benefit\ effective\ on\ hire|swing\ ticket\ benefits\ effective\ on\ hire|swing\ ticket\ benefit\ effective\ upon\ hire|swing\ ticket\ benefits\ effective\ upon\ hire|swing\ ticket\ benefit\ starting\ immediately|swing\ ticket\ benefits\ starting\ immediately|swing\ ticket\ benefit\ available\ immediately|swing\ ticket\ benefits\ available\ immediately|swing\ ticket\ benefit\ from\ the\ start|swing\ ticket\ benefits\ from\ the\ start|swing\ ticket\ benefit\ right\ away|swing\ ticket\ benefits\ right\ away|swing\ ticket\ benefit\ on\ day\ one|swing\ ticket\ benefits\ on\ day\ one|swing\ ticket\ benefit\ from\ your\ first\ day|swing\ ticket\ benefits\ from\ your\ first\ day|swing\ ticket\ benefit\ on\ your\ first\ day|swing\ ticket\ benefits\ on\ your\ first\ day|swing\ ticket\ benefit\ from\ your\ start\ date|swing\ ticket\ benefits\ from\ your\ start\ date|swing\ ticket\ benefit\ on\ your\ start\ date|swing\ ticket\ benefits\ on\ your\ start\ date|swing\ ticket\ benefit\ upon\ your\ start\ date|swing\ ticket\ benefits\ upon\ your\ start\ date|swing\ ticket\ benefit\ effective\ day\ one|swing\ ticket\ benefits\ effective\ day\ one|swing\ ticket\ benefit\ starting\ day\ 1|swing\ ticket\ benefits\ starting\ day\ 1|swing\ ticket\ benefit\ from\ the\ first\ day|swing\ ticket\ benefits\ from\ the\ first\ day|a\ swing\ ticket\ benefit\ effective\ immediately|the\ swing\ ticket\ benefit\ effective\ immediately|swing\-ticket\-benefit\ effective\ immediately|swing\-ticket\-benefits\ effective\ immediately|swing\ ticket\ benefit\ on\ request|swing\ ticket\ benefits\ on\ request|swing\ ticket\ benefit\ upon\ request|swing\ ticket\ benefits\ upon\ request|swing\ ticket\ benefit\ by\ request|swing\ ticket\ benefits\ by\ request|swing\ ticket\ benefit\ available\ on\ request|swing\ ticket\ benefits\ available\ on\ request|swing\ ticket\ benefit\ available\ upon\ request|swing\ ticket\ benefits\ available\ upon\ request|swing\ ticket\ benefit\ on\ demand|swing\ ticket\ benefits\ on\ demand|swing\ ticket\ benefit\ upon\ demand|swing\ ticket\ benefits\ upon\ demand|swing\ ticket\ benefit\ by\ demand|swing\ ticket\ benefits\ by\ demand|swing\ ticket\ benefit\ available\ on\ demand|swing\ ticket\ benefits\ available\ on\ demand|swing\ ticket\ benefit\ when\ requested|swing\ ticket\ benefits\ when\ requested|swing\ ticket\ benefit\ if\ requested|swing\ ticket\ benefits\ if\ requested|swing\ ticket\ benefit\ as\ requested|swing\ ticket\ benefits\ as\ requested|swing\ ticket\ benefit\ on\ application|swing\ ticket\ benefits\ on\ application|swing\ ticket\ benefit\ upon\ application|swing\ ticket\ benefits\ upon\ application|swing\ ticket\ benefit\ by\ application|swing\ ticket\ benefits\ by\ application|swing\ ticket\ benefit\ when\ you\ apply|swing\ ticket\ benefits\ when\ you\ apply|a\ swing\ ticket\ benefit\ on\ request|the\ swing\ ticket\ benefit\ on\ request|swing\-ticket\-benefit\ on\ request|swing\-ticket\-benefits\ on\ request|swing\ ticket\ benefit\ tax\-free|swing\ ticket\ benefits\ tax\-free|swing\ ticket\ benefit\ tax\ free|swing\ ticket\ benefits\ tax\ free|swing\ ticket\ benefit\ pre\-tax|swing\ ticket\ benefits\ pre\-tax|swing\ ticket\ benefit\ post\-tax|swing\ ticket\ benefits\ post\-tax|swing\ ticket\ benefit\ after\ tax|swing\ ticket\ benefits\ after\ tax|swing\ ticket\ benefit\ before\ tax|swing\ ticket\ benefits\ before\ tax|swing\ ticket\ benefit\ tax\ exempt|swing\ ticket\ benefits\ tax\ exempt|swing\ ticket\ benefit\ tax\-exempt|swing\ ticket\ benefits\ tax\-exempt|swing\ ticket\ benefit\ grossed\ up|swing\ ticket\ benefits\ grossed\ up|swing\ ticket\ benefit\ net\ of\ tax|swing\ ticket\ benefits\ net\ of\ tax|swing\ ticket\ benefit\ tax\ advantaged|swing\ ticket\ benefits\ tax\ advantaged|swing\ ticket\ benefit\ tax\-advantaged|swing\ ticket\ benefits\ tax\-advantaged|swing\ ticket\ benefit\ with\ tax\ relief|swing\ ticket\ benefits\ with\ tax\ relief|swing\ ticket\ benefit\ including\ tax\ relief|swing\ ticket\ benefits\ including\ tax\ relief|swing\ ticket\ benefit\ tax\ deductible|swing\ ticket\ benefits\ tax\ deductible|swing\ ticket\ benefit\ tax\-deductible|swing\ ticket\ benefits\ tax\-deductible|a\ swing\ ticket\ benefit\ tax\-free|the\ swing\ ticket\ benefit\ tax\-free|swing\-ticket\-benefit\ tax\-free|swing\-ticket\-benefits\ tax\-free|swing\ ticket\ benefit\ paid\ in\ cash|swing\ ticket\ benefits\ paid\ in\ cash|swing\ ticket\ benefit\ paid\ by\ card|swing\ ticket\ benefits\ paid\ by\ card|swing\ ticket\ benefit\ paid\ via\ payroll|swing\ ticket\ benefits\ paid\ via\ payroll|swing\ ticket\ benefit\ in\ cash|swing\ ticket\ benefits\ in\ cash|swing\ ticket\ benefit\ by\ cheque|swing\ ticket\ benefits\ by\ cheque|swing\ ticket\ benefit\ by\ check|swing\ ticket\ benefits\ by\ check|swing\ ticket\ benefit\ via\ bank\ transfer|swing\ ticket\ benefits\ via\ bank\ transfer|swing\ ticket\ benefit\ by\ bank\ transfer|swing\ ticket\ benefits\ by\ bank\ transfer|swing\ ticket\ benefit\ direct\ deposit|swing\ ticket\ benefits\ direct\ deposit|swing\ ticket\ benefit\ in\ advance|swing\ ticket\ benefits\ in\ advance|swing\ ticket\ benefit\ in\ arrears|swing\ ticket\ benefits\ in\ arrears|swing\ ticket\ benefit\ upfront|swing\ ticket\ benefits\ upfront|swing\ ticket\ benefit\ on\ payday|swing\ ticket\ benefits\ on\ payday|swing\ ticket\ benefit\ paid\ monthly|swing\ ticket\ benefits\ paid\ monthly|swing\ ticket\ benefit\ paid\ weekly|swing\ ticket\ benefits\ paid\ weekly|swing\ ticket\ benefit\ paid\ annually|swing\ ticket\ benefits\ paid\ annually|a\ swing\ ticket\ benefit\ paid\ in\ cash|the\ swing\ ticket\ benefit\ paid\ in\ cash|swing\-ticket\-benefit\ paid\ in\ cash|swing\-ticket\-benefits\ paid\ in\ cash|swing\ ticket\ benefit\ subject\ to\ approval|swing\ ticket\ benefits\ subject\ to\ approval|swing\ ticket\ benefit\ upon\ approval|swing\ ticket\ benefits\ upon\ approval|swing\ ticket\ benefit\ after\ approval|swing\ ticket\ benefits\ after\ approval|swing\ ticket\ benefit\ with\ manager\ approval|swing\ ticket\ benefits\ with\ manager\ approval|swing\ ticket\ benefit\ subject\ to\ eligibility|swing\ ticket\ benefits\ subject\ to\ eligibility|swing\ ticket\ benefit\ if\ eligible|swing\ ticket\ benefits\ if\ eligible|swing\ ticket\ benefit\ when\ eligible|swing\ ticket\ benefits\ when\ eligible|swing\ ticket\ benefit\ for\ eligible\ employees|swing\ ticket\ benefits\ for\ eligible\ employees|swing\ ticket\ benefit\ for\ eligible\ staff|swing\ ticket\ benefits\ for\ eligible\ staff|swing\ ticket\ benefit\ while\ supplies\ last|swing\ ticket\ benefits\ while\ supplies\ last|swing\ ticket\ benefit\ limited\ availability|swing\ ticket\ benefits\ limited\ availability|swing\ ticket\ benefit\ first\ come\ first\ served|swing\ ticket\ benefits\ first\ come\ first\ served|swing\ ticket\ benefit\ subject\ to\ change|swing\ ticket\ benefits\ subject\ to\ change|swing\ ticket\ benefit\ may\ change|swing\ ticket\ benefits\ may\ change|swing\ ticket\ benefit\ at\ company\ discretion|swing\ ticket\ benefits\ at\ company\ discretion|swing\ ticket\ benefit\ with\ approval|swing\ ticket\ benefits\ with\ approval|a\ swing\ ticket\ benefit\ subject\ to\ approval|the\ swing\ ticket\ benefit\ subject\ to\ approval|swing\-ticket\-benefit\ subject\ to\ approval|swing\-ticket\-benefits\ subject\ to\ approval|swing\ ticket\ benefit\ via\ payroll|swing\ ticket\ benefits\ via\ payroll|swing\ ticket\ benefit\ through\ payroll|swing\ ticket\ benefits\ through\ payroll|swing\ ticket\ benefit\ enrollment|swing\ ticket\ benefits\ enrollment|swing\ ticket\ benefit\ enrolment|swing\ ticket\ benefits\ enrolment|swing\ ticket\ benefit\ for\ households|swing\ ticket\ benefits\ for\ households|swing\ ticket\ benefit\ \(hybrid\)|swing\ ticket\ benefits\ \(hybrid\)|swing\ ticket\ benefits\ \(remote\)|swing\ ticket\ benefit\ \(onsite\)|swing\ ticket\ benefits\ \(onsite\)|swing\ ticket\ benefit\ payroll\ deduction|swing\ ticket\ benefits\ payroll\ deduction|competitive\ swing\ ticket\ benefit|competitive\ swing\ ticket\ benefits|a\ competitive\ swing\ ticket\ benefit|the\ competitive\ swing\ ticket\ benefit|swing\-ticket\-benefit\ via\ payroll|swing\-ticket\-benefits\ via\ payroll|swing\-ticket\-benefit\ enrollment|swing\-ticket\-benefits\ enrollment|competitive\ swing\-ticket\-benefit|competitive\ swing\-ticket\-benefits)[.!)]?$/.test(x));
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
