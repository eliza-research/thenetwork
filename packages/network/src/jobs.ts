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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:petanque\ pass\ benefit|petanque\ pass\ benefit\ program|petanque\ pass\ provided\ benefit|petanque\ pass\ allowance\ benefit|petanque\ pass\ stipend\ benefit|petanque\ pass\ coverage\ benefit|petanque\ pass\ perk\ benefit\ program|petanque\ pass\ access\ benefit\ program|petanque\ pass\ benefit\ provided|employee\ petanque\ pass\ benefit|petanque\ pass\ benefit\ program\ provided|petanque\ pass\ benefits|petanque\ pass\ benefit\ included|petanque\ pass\ benefit\ package|includes\ petanque\ pass\ benefit|free\ petanque\ pass\ benefit|petanque\ pass\ benefit\-program|petanque\-pass\ benefit\-program|petanque\ pass\ benefit\ plan|petanque\ pass\ benefit\ offered|petanque\ pass\ benefits\ program|petanque\ pass\-benefit|petanque\-pass\ benefit|petanque\-pass\-benefit|petanque\ pass\-benefit\ program|petanque\ pass\ benefits\ package|employee\ petanque\ pass\ benefits|petanque\ pass\ benefits\ included|petanque\-pass\ benefits|petanque\ pass\ benefits\ plan|petanque\ pass\ benefits\ offered|includes\ petanque\ pass\ benefits|free\ petanque\ pass\ benefits|a\ petanque\ pass\ benefit|the\ petanque\ pass\ benefit|\(petanque\ pass\ benefit\)|petanque\ pass\ benefit\?|petanque\ pass\ benefit:|petanque\ pass\ benefits\ program\ provided|petanque–pass\ benefit|a\ petanque\ pass\ benefits|the\ petanque\ pass\ benefits|free\ petanque\ pass\ benefits\ program|includes\ petanque\ pass\ benefit\ program|free\ petanque\ pass\ benefit\ program|petanque\ pass\ benefit\ available|petanque\ pass\ benefits\ available|employee\ petanque\ pass\ benefits\ program|our\ petanque\ pass\ benefit|with\ petanque\ pass\ benefit|petanque\ pass–benefit|petanque\ pass\ benefit\ for\ employees|petanque\ pass\ benefits\ for\ employees|petanque\ pass\ benefit\ for\ all\ employees|petanque\ pass\ benefits\ for\ all\ employees|petanque\ pass\ benefit\ for\ staff|petanque\ pass\ benefits\ for\ staff|petanque\ pass\ benefit\ for\ all\ staff|petanque\ pass\ benefits\ for\ all\ staff|petanque—pass\ benefit|petanque\ pass—benefit|petanque—pass\ benefits|petanque\ pass—benefits|petanque–pass\ benefits|petanque\ pass–benefits|petanque\ pass\-benefits|petanque\-pass\-benefits|petanque\ pass\-benefits\ program|petanque\-pass\ benefits\ program|petanque\-pass\ benefit\ program|petanque\-pass\ benefit\ plan|petanque\-pass\ benefits\ plan|petanque\ pass\ benefit\ programs|petanque\ pass\ benefits\ programs|petanque\ pass\ benefits\-program|petanque–pass\ benefit\ program|petanque—pass\ benefit\ program|a\ petanque\ pass\ benefit\ program|the\ petanque\ pass\ benefit\ program|a\ petanque\ pass\ benefits\ program|petanque–pass–benefit|petanque–pass–benefits|petanque—pass—benefit|petanque\ pass\ benefit\ for\ team|petanque\ pass\ benefits\ for\ team|petanque\ pass\ benefit\ for\ the\ team|petanque\ pass\ benefits\ for\ the\ team|including\ petanque\ pass\ benefit|including\ petanque\ pass\ benefits|includes\ a\ petanque\ pass\ benefit|includes\ the\ petanque\ pass\ benefit|including\ a\ petanque\ pass\ benefit|including\ the\ petanque\ pass\ benefit|your\ petanque\ pass\ benefit|petanque\ pass\ benefit\ packages|petanque\ pass\ benefit\ plans|petanque\ pass\ benefits\ packages|petanque\ pass\ benefits\ plans|petanque\ pass\ benefit\ for\ everyone|petanque\ pass\ benefits\ for\ everyone|petanque\ pass\ benefit\ for\ members|petanque\ pass\ benefit\ for\ workers|petanque—pass—benefits|petanque\ pass\ benefit\ for\ team\ members|petanque\ pass\ benefits\ for\ team\ members|petanque\ pass\ benefit\ for\ colleagues|petanque\ pass\ benefits\ for\ colleagues|petanque\ pass\ benefit\ for\ teammates|petanque\ pass\ benefits\ for\ teammates|petanque\ pass\ benefits\ for\ workers|petanque\ pass\ benefit\ for\ all\ workers|petanque\ pass\ benefit\ for\ personnel|petanque\ pass\ benefits\ for\ personnel|petanque\ pass\ benefits\ for\ all\ workers|petanque\ pass\ benefit\ for\ all\ colleagues|petanque\ pass\ benefit\ for\ all\ teammates|petanque\ pass\ benefits\ for\ all\ teammates|petanque\ pass\ benefit\ for\ all\ personnel|petanque\ pass\ benefits\ for\ all\ personnel|petanque\ pass\ benefits\ for\ all\ members|petanque\ pass\ benefit\ for\ all\ members|petanque\ pass\ benefit\ program\ for\ employees|petanque\ pass\ benefits\ program\ for\ employees|petanque\ pass\ benefit\ plan\ for\ staff|petanque\ pass\ benefits\ plan\ for\ staff|petanque\ pass\ benefit\ program\ for\ staff|petanque\ pass\ benefit\ plan\ for\ employees|petanque\ pass\ benefits\ program\ for\ staff|petanque\ pass\ benefits\ plan\ for\ employees|petanque\ pass\ benefit\ for\ our\ staff|petanque\ pass\ benefits\ for\ our\ staff|petanque\ pass\ benefit\ for\ our\ team|petanque\ pass\ benefits\ for\ our\ team|petanque\ pass\ benefit\ for\ our\ employees|employee\ petanque\ pass\ benefit\ program|employee\ petanque\ pass\ benefit\ plan|employees\ petanque\ pass\ benefit\ program|staff\ petanque\ pass\ benefit\ program|monthly\ petanque\ pass\ benefit|monthly\ petanque\ pass\ benefits|monthly\ petanque\ pass\ benefit\ program|monthly\ petanque\ pass\ benefits\ program|monthly\ petanque\ pass\ benefit\ plan|monthly\ petanque\ pass\ benefits\ plan|free\ petanque\ pass\ benefit\ plan|free\ petanque\ pass\ benefits\ plan|petanque\ pass\ benefit\ plan\ provided|petanque\ pass\ benefits\ plan\ provided|petanque\ pass\ benefit\ package\ provided|our\ petanque\ pass\ benefits|petanque\-pass\ benefit\ for\ staff|petanque\-pass\ benefits\ for\ staff|petanque\-pass\ benefit\ for\ employees|petanque\-pass\ benefit\ for\ team|petanque\-pass\ benefit\ for\ all\ employees|petanque\-pass\ benefit\ for\ all\ staff|petanque\ pass\ benefit\ for\ contractors|petanque\ pass\ benefits\ for\ contractors|petanque\ pass\ benefit\ scheme|petanque\ pass\ benefits\ scheme|a\ petanque\-pass\-benefit|a\ petanque\-pass\ benefit|a\ petanque\ pass\-benefit|the\ petanque\-pass\-benefit|the\ petanque\-pass\ benefits|the\ petanque\ pass\-benefits|the\ petanque\-pass\-benefits|petanque\-pass\ benefits\ programs|petanque\-pass\-benefits\ programs|petanque\ pass\-benefits\ programs|annual\ petanque\ pass\ benefit|annual\ petanque\ pass\ benefits|annual\ petanque\ pass\ benefit\ program|annual\ petanque\ pass\ benefit\ plan|petanque\ pass\ benefit\ for\ interns|petanque\ pass\ benefits\ for\ interns|petanque\ pass\ benefit\ program\ for\ interns|generous\ petanque\ pass\ benefit|generous\ petanque\ pass\ benefits|petanque\ pass\ benefit\ for\ you|petanque\ pass\ benefits\ for\ you|with\ a\ petanque\ pass\ benefit|with\ a\ petanque\ pass\ benefits|petanque\ pass\ benefit\ program\ for\ team|petanque\ pass\ benefits\ program\ for\ team|petanque\ pass\ benefit\ plan\ for\ team|petanque\ pass\ benefits\ plan\ for\ team|petanque\ pass\ benefit\ program\ for\ the\ team|petanque\ pass\ benefit\ plan\ for\ the\ team|petanque\ pass\ benefit\ program\ for\ our\ team|petanque\ pass\ benefit\ plan\ for\ our\ team|petanque\ pass\ benefit\ package\ for\ team|petanque\ pass\ benefits\ package\ for\ team|petanque\ pass\ benefit\ programs\ for\ team|petanque\ pass\ benefit\ plans\ for\ team|petanque\ pass\ benefit\ for\ new\ hires|petanque\ pass\ benefits\ for\ new\ hires|petanque\ pass\ benefit\ program\ for\ new\ hires|quarterly\ petanque\ pass\ benefit|quarterly\ petanque\ pass\ benefits|quarterly\ petanque\ pass\ benefit\ program|quarterly\ petanque\ pass\ benefit\ plan|petanque\ passs\ benefit|petanque\ passs\ benefits|petanque\ pass\ benefit\ monthly|petanque\ pass\ benefits\ monthly|wellness\ petanque\ pass\ benefit|petanque\ pass\ benefit\.\.\.|petanque\ pass\ benefit\ program\ for\ all\ employees|petanque\ pass\ benefit\ plan\ for\ all\ staff|petanque\ pass\ benefit\ package\ for\ employees|petanque\ pass\ benefit\ program\ for\ contractors|petanque\ pass\ benefit\ scheme\ for\ employees|petanque\ pass\ benefit\ for\ all\ team\ members|petanque\ pass\ benefit\ available\ for\ employees|petanque\ pass\ benefit\ included\ for\ staff|petanque\ pass\ benefit\ stipend|petanque\ pass\ benefit\ of\ \$100|petanque\ pass\ benefits\ program\ for\ all\ employees|petanque\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ petanque\ pass\ benefit|free\ monthly\ petanque\ pass\ benefits|monthly\ free\ petanque\ pass\ benefit|free\ weekly\ petanque\ pass\ benefit|free\ annual\ petanque\ pass\ benefit|free\ quarterly\ petanque\ pass\ benefit|weekly\ petanque\ pass\ benefit|weekly\ petanque\ pass\ benefits|daily\ petanque\ pass\ benefit|daily\ petanque\ pass\ benefits|generous\ petanque\ pass\ benefit\ program|generous\ petanque\ pass\ benefits\ program|generous\ petanque\ pass\ benefit\ plan|generous\ petanque\ pass\ benefit\ package|monthly\ petanque\ pass\ benefit\ package|monthly\ petanque\ pass\ benefits\ package|annual\ petanque\ pass\ benefit\ package|quarterly\ petanque\ pass\ benefit\ package|weekly\ petanque\ pass\ benefit\ package|monthly\ petanque\ pass\ stipend\ benefit|petanque\ pass\ benefit\ entitlement|petanque\ pass\ benefits\ entitlement|petanque\ pass\ benefit\ offer|petanque\ pass\ benefits\ offer|petanque\ pass\ benefit\ perk|petanque\ pass\ benefits\ perk|petanque\ pass\ benefit\ available\ for\ staff|petanque\ pass\ benefit\ \(included\)|petanque\ pass\ benefits\ \(included\)|free\ petanque\ pass\ benefit\ for\ staff|free\ petanque\ pass\ benefits\ for\ staff|free\ petanque\ pass\ benefit\ for\ employees|free\ petanque\ pass\ benefits\ for\ employees|free\ petanque\ pass\ benefit\ for\ team|free\ petanque\ pass\ benefit\ for\ all\ staff|free\ petanque\ pass\ benefit\ for\ our\ staff|free\ petanque\ pass\ benefit\ for\ our\ team|our\ petanque\ pass\ benefit\ program|our\ petanque\ pass\ benefits\ program|our\ petanque\ pass\ benefit\ plan|our\ petanque\ pass\ benefits\ plan|our\ petanque\ pass\ benefit\ package|our\ petanque\ pass\ benefits\ package|your\ petanque\ pass\ benefit\ program|your\ petanque\ pass\ benefit\ plan|petanque\ pass\ benefit\ for\ remote\ staff|petanque\ pass\ benefits\ for\ remote\ staff|petanque\ pass\ benefit\ for\ remote\ employees|petanque\ pass\ benefits\ for\ remote\ employees|petanque\ pass\ benefit\ for\ remote\ team|petanque\ pass\ benefit\ for\ remote\ workers|petanque\ pass\ benefit\ for\ remote\ team\ members|remote\ petanque\ pass\ benefit|remote\ petanque\ pass\ benefits|remote\ petanque\ pass\ benefit\ program|petanque\ pass\ benefit\ for\ hybrid\ staff|petanque\ pass\ benefit\ for\ hybrid\ employees|hybrid\ petanque\ pass\ benefit|petanque\ pass\ benefit\ for\ on\-site\ staff|staff\ petanque\ pass\ benefit|staff\ petanque\ pass\ benefits|petanque\ pass\ benefit\ schemes|petanque\ pass\ benefits\ schemes|petanque\ pass\ benefit\ of\ \$50|petanque\ pass\ benefits\ of\ \$50|petanque\ pass\ benefit\ of\ \$25|petanque\ pass\ benefit\ of\ \$200|monthly\ free\ petanque\ pass\ benefits|free\ monthly\ petanque\ pass\ benefit\ program|with\ petanque\ pass\ benefits|with\ the\ petanque\ pass\ benefit|with\ the\ petanque\ pass\ benefits|our\ petanque\ pass\ benefit\ for\ staff|our\ petanque\ pass\ benefits\ for\ staff|our\ petanque\ pass\ benefit\ for\ employees|our\ petanque\ pass\ benefit\ for\ team|your\ petanque\ pass\ benefit\ for\ staff|petanque\ pass\ benefits\ provided|petanque\ pass\ benefit\ provided\ for\ staff|weekly\ petanque\ pass\ benefit\ program|weekly\ petanque\ pass\ benefits\ program|weekly\ petanque\ pass\ benefit\ plan|daily\ petanque\ pass\ benefit\ program|petanque\ pass\ benefit\ for\ part\-timers|petanque\ pass\ benefits\ for\ part\-timers|petanque\ pass\ benefit\ for\ part\-time\ staff|petanque\ pass\ benefit\ for\ full\-time\ staff|complimentary\ petanque\ pass\ benefit|complimentary\ petanque\ pass\ benefits|petanque\ pass\ benefit\ for\ vendors|petanque\ pass\ benefits\ for\ vendors|petanque\ pass\ benefit\ onsite|petanque\ pass\ benefits\ onsite|petanque\ pass\ benefit\ on\-site|petanque\ pass\ benefit\ for\ seasonal\ staff|petanque\ pass\ benefits\ for\ seasonal\ staff|petanque\ pass\ benefit\ for\ temporary\ staff|petanque\ pass\ benefits\ for\ temporary\ staff|petanque\ pass\ benefit\ for\ contract\ staff|petanque\ pass\ benefits\ for\ contract\ staff|petanque\ pass\ benefits\ for\ on\-site\ staff|petanque\ pass\ benefits\ for\ on\-site\ employees|petanque\ pass\ benefits\ for\ hybrid\ staff|petanque\ pass\ benefits\ for\ hybrid\ employees|petanque\ pass\ benefit\ for\ hybrid\ team|petanque\ pass\ benefits\ for\ hybrid\ team|petanque\ pass\ benefits\ for\ remote\ workers|petanque\ pass\ benefit\ for\ on\-site\ team|petanque\ pass\ benefits\ for\ on\-site\ team|petanque\ pass\ benefit\ for\ on\-site\ workers|petanque\ pass\ benefits\ for\ on\-site\ workers|petanque\ pass\ benefit\ included\ for\ everyone|petanque\ pass\ benefits\ included\ for\ everyone|petanque\ pass\ benefit\ \(free\)|petanque\ pass\ benefits\ \(free\)|petanque\ pass\ benefit\ for\ seasonal\ employees|petanque\ pass\ benefit\ for\ temporary\ employees|seasonal\ petanque\ pass\ benefit|temporary\ petanque\ pass\ benefit|petanque\ pass\ benefit\ for\ seasonal\ workers|petanque\ pass\ benefits\ for\ seasonal\ workers|petanque\ pass\ benefit\ for\ contract\ workers|petanque\ pass\ benefits\ for\ contract\ workers|petanque\ pass\ benefit\ for\ hybrid\ workers|petanque\ pass\ benefits\ for\ hybrid\ workers|petanque\ pass\ benefit\ options|petanque\ pass\ benefits\ options|petanque\ pass\ benefit\ option|petanque\ pass\ benefit\ for\ volunteers|petanque\ pass\ benefits\ for\ volunteers|petanque\ pass\ benefits\?|petanque\ pass\ benefits:|petanque\ pass\ benefits\.|petanque\ pass\ benefits!|petanque\ pass\ benefits\)|petanque\ pass\ benefit\ included\ for\ all|employees\ petanque\ pass\ benefit|employees\ petanque\ pass\ benefits|a\ petanque\ pass\ benefit\ for\ employees|a\ petanque\ pass\ benefit\ for\ staff|the\ petanque\ pass\ benefit\ for\ employees|the\ petanque\ pass\ benefit\ for\ staff|petanque\ pass\ benefit\ for\ the\ whole\ team|petanque\ pass\ benefits\ for\ the\ whole\ team|petanque\ pass\ benefit\ for\ everybody|petanque\ pass\ benefits\ for\ everybody|paid\ petanque\ pass\ benefit|paid\ petanque\ pass\ benefits|petanque\ pass\ benefit\ reimbursement|petanque\ pass\ benefits\ reimbursement|petanque\ pass\ benefit\ for\ new\ staff|petanque\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ petanque\ pass\ benefit|includes\ generous\ petanque\ pass\ benefit|petanque\ pass\ benefit\ for\ new\ employees|petanque\ pass\ benefits\ for\ new\ employees|petanque\ pass\ benefit\ for\ all|petanque\ pass\ benefits\ for\ all|petanque\ pass\ benefit\ for\ the\ staff|petanque\ pass\ benefits\ for\ the\ staff|petanque\ pass\ benefit\ for\ the\ employees|petanque\ pass\ benefits\ for\ the\ employees|petanque\ pass\ benefit\ for\ people|petanque\ pass\ benefits\ for\ people|petanque\ pass\ benefit\ for\ the\ office|petanque\ pass\ benefits\ for\ the\ office|offers\ petanque\ pass\ benefit|offers\ petanque\ pass\ benefits|petanque\ pass\ benefit\ at\ no\ cost|petanque\ pass\ benefits\ at\ no\ cost|petanque\ pass\ benefit\ annually|petanque\ pass\ benefits\ annually|petanque\ pass\ benefit\ yearly|petanque\ pass\ benefits\ yearly|petanque\ pass\ benefit\ for\ staff\ members|petanque\ pass\ benefits\ for\ staff\ members|petanque\ pass\ benefit\ of\ \$75|petanque\ pass\ benefit\ of\ \$150|petanque\ pass\ benefit\ of\ \$1000|yearly\ petanque\ pass\ benefit|yearly\ petanque\ pass\ benefits|we\ offer\ a\ petanque\ pass\ benefit|we\ offer\ petanque\ pass\ benefit|petanque\ pass\ benefit\ applies|petanque\ pass\ benefits\ apply|petanque\ pass\ benefit\ eligibility|petanque\ pass\ benefits\ eligibility|petanque\ pass\ benefit\ for\ freelancers|petanque\ pass\ benefits\ for\ freelancers|petanque\ pass\ benefit\ for\ gig\ workers|petanque\ pass\ benefit\ for\ shift\ workers|petanque\ pass\ benefit\ for\ night\ staff|petanque\ pass\ benefit\ for\ weekend\ staff|petanque\ pass\ benefit\ for\ hourly\ staff|petanque\ pass\ benefit\ for\ managers|petanque\ pass\ benefit\ for\ directors|petanque\ pass\ benefit\ for\ drivers|petanque\ pass\ benefit\ for\ nurses|petanque\ pass\ benefit\ for\ trainees|petanque\ pass\ benefit\ for\ part\-time\ workers|petanque\ pass\ benefits\ for\ part\-time\ workers|petanque\ pass\ benefit\ for\ full\-time\ workers|petanque\ pass\ benefits\ for\ full\-time\ workers|petanque\ pass\ benefit\ for\ our\ contractors|petanque\ pass\ benefits\ for\ our\ contractors|petanque\ pass\ benefit\ of\ \$250|petanque\ pass\ benefit\ of\ \$300|petanque\ pass\ benefit\ worth\ \$100|petanque\ pass\ benefit\ worth\ \$500|petanque\ pass\ benefit\ up\ to\ \$100|petanque\ pass\ benefits\ up\ to\ \$100|petanque\ pass\ benefit\ \(monthly\)|petanque\ pass\ benefits\ \(monthly\)|petanque\ pass\ benefit\ \(remote\)|petanque\ pass\ benefit\ \(for\ employees\)|petanque\ pass\ benefit\ subsidy|petanque\ pass\ benefit\ discount|petanque\ pass\ benefit\ voucher|subsidized\ petanque\ pass\ benefit|subsidized\ petanque\ pass\ benefits|company\ petanque\ pass\ benefit|company\ petanque\ pass\ benefits|petanque\ pass\ benefit\ –\ program|petanque\ pass\ benefit\ –\ included|petanque\ pass\ benefit!!|petanque\ pass\ benefits!!|petanque\ pass\ benefit!\?|petanque\ pass\ benefit\ for\ students|petanque\ pass\ benefits\ for\ students|petanque\ pass\ benefit\ for\ learners|petanque\ pass\ benefits\ for\ learners|petanque\ pass\ benefit\ for\ pupils|petanque\ pass\ benefit\ for\ teachers|petanque\ pass\ benefit\ for\ parents|petanque\ pass\ benefit\ for\ graduates|petanque\ pass\ benefit\ for\ alumni|petanque\ pass\ benefit\ for\ a\ student|student\ petanque\ pass\ benefit|student\ petanque\ pass\ benefits|petanque\ pass\ benefit\ credit|petanque\ pass\ benefits\ credit|petanque\ pass\ benefit\ credits|petanque\ pass\ benefit\ worth\ \$250|petanque\ pass\ benefits\ worth\ \$250|petanque\ pass\ benefit\ worth\ \$50|petanque\ pass\ benefit\ worth\ \$200|petanque\ pass\ benefit\ worth\ \$75|petanque\ pass\ benefit\ worth\ \$150|petanque\ pass\ benefit\ of\ \$500|petanque\ pass\ benefits\ of\ \$500|petanque\ pass\ benefit\ up\ to\ \$250|petanque\ pass\ benefits\ up\ to\ \$250|petanque\ pass\ benefit\ allowance|petanque\ pass\ benefits\ allowance|petanque\ pass\ benefit\ cashback|petanque\ pass\ benefit\ rebate|petanque\ pass\ benefit\ refund|petanque\ pass\ benefit\-programs|petanque\ pass\ benefits\-programs|petanque\ pass\ benefit\-plans|petanque\ pass\ benefit\-packages|petanque\ pass\ benefit–program|petanque\ pass\ benefit–programs|petanque\ pass\ benefit–plan|petanque\ pass\ benefit–plans|petanque\ pass\ benefit–package|petanque\ pass\ benefit–packages|petanque\ pass\ benefits–program|petanque\ pass\ benefits–programs|petanque\ pass\ benefit—program|petanque\ pass\ benefit—programs|petanque\ pass\ benefit—plan|petanque\ pass\ benefit—package|petanque\ pass\ benefit\ \(staff\)|petanque\ pass\ benefits\ \(staff\)|petanque\ pass\ benefit\ \(employees\)|petanque\ pass\ benefit\ \(team\)|petanque\ pass\ benefit\ \(all\ staff\)|petanque\ pass\ benefit\ \(everyone\)|petanque\ pass\ benefit\ \(for\ staff\)|no\ petanque\ pass\ benefit|no\ petanque\ pass\ benefits|petanque\ pass\ benefit\ policy|petanque\ pass\ benefits\ policy|petanque\ pass\ benefit\ policies|petanque\ pass\ benefits–plan|petanque\ pass\ benefits–plans|petanque\ pass\ benefits–package|petanque\ pass\ benefits–packages|petanque\ pass\ benefits—program|petanque\ pass\ benefits—programs|petanque\ pass\ benefits—plan|petanque\ pass\ benefits—plans|petanque\ pass\ benefits—package|petanque\ pass\ benefits—packages|petanque\ pass\ benefit—plans|petanque\ pass\ benefit—packages|petanque\ pass\ benefit\-perk|petanque\ pass\ benefit\-perks|petanque\ pass\ benefits\-perk|petanque\ pass\ benefit\-scheme|petanque\ pass\ benefit\-schemes|petanque\ pass\ benefit\-option|petanque\ pass\ benefit\-options|petanque\ pass\ benefit\-policy|petanque\ pass\ benefit\-policies|petanque\ pass\ benefit\-entitlement|petanque\ pass\ benefit\-reimbursement|petanque\ pass\ benefit\-stipend|petanque\ pass\ benefit\-allowance|a\ petanque\ pass\ benefit\ plan|a\ petanque\ pass\ benefit\ plans|a\ petanque\ pass\ benefit\ package|a\ petanque\ pass\ benefit\ packages|a\ petanque\ pass\ benefits\ plan|a\ petanque\ pass\ benefits\ package|a\ petanque\ pass\ benefit\ perk|a\ petanque\ pass\ benefit\ scheme|a\ petanque\ pass\ benefit\ policy|the\ petanque\ pass\ benefit\ plan|the\ petanque\ pass\ benefit\ package|the\ petanque\ pass\ benefits\ plan|the\ petanque\ pass\ benefits\ package|the\ petanque\ pass\ benefit\ perk|the\ petanque\ pass\ benefit\ scheme|petanque\ pass\ benefit\ today|petanque\ pass\ benefits\ today|petanque\ pass\ benefit\ now|petanque\ pass\ benefits\ now|petanque\ pass\ benefit\ plan\ today|petanque\ pass\ benefit\ program\ today|petanque\ pass\ benefit\ of\ \$400|petanque\ pass\ benefits\ of\ \$400|petanque\ pass\ benefit\ worth\ \$400|petanque\ pass\ benefits\ worth\ \$400|petanque\ pass\ benefit\ up\ to\ \$400|petanque\ pass\ benefits\ up\ to\ \$400|petanque\ pass\ benefit\ of\ \$600|petanque\ pass\ benefits\ of\ \$600|petanque\ pass\ benefit\ worth\ \$600|petanque\ pass\ benefits\ worth\ \$600|petanque\ pass\ benefit\ up\ to\ \$600|petanque\ pass\ benefits\ up\ to\ \$600|petanque\ pass\ benefit\ of\ \$800|petanque\ pass\ benefits\ of\ \$800|petanque\ pass\ benefit\ worth\ \$800|petanque\ pass\ benefits\ worth\ \$800|petanque\ pass\ benefit\ up\ to\ \$800|petanque\ pass\ benefits\ up\ to\ \$800|petanque\ pass\ benefit\ for\ dads|petanque\ pass\ benefits\ for\ dads|petanque\ pass\ benefit\ for\ fathers|petanque\ pass\ benefits\ for\ fathers|petanque\ pass\ benefits\ for\ parents|petanque\ pass\ benefit\ for\ crew|petanque\ pass\ benefits\ for\ crew|petanque\ pass\ benefit\ for\ aides|petanque\ pass\ benefits\ for\ aides|petanque\ pass\ benefit\ for\ temps|petanque\ pass\ benefits\ for\ temps|petanque\ pass\ benefit\ for\ helpers|petanque\ pass\ benefits\ for\ helpers|petanque\ pass\ benefit\ for\ apprentices|petanque\ pass\ benefits\ for\ apprentices|petanque\ pass\ benefit\ for\ applicants|petanque\ pass\ benefits\ for\ applicants|petanque\ pass\ benefit\ for\ candidates|petanque\ pass\ benefits\ for\ candidates|petanque\ pass\ benefit\ for\ executives|petanque\ pass\ benefits\ for\ executives|petanque\ pass\ benefit\ bonus|petanque\ pass\ benefits\ bonus|petanque\ pass\ benefit\ grant|petanque\ pass\ benefits\ grant|petanque\ pass\ benefit\ points|petanque\ pass\ benefits\ points|petanque\ pass\ benefit\ reward|petanque\ pass\ benefits\ reward|petanque\ pass\ benefit\ coverage|petanque\ pass\ benefits\ coverage|petanque\ pass\ benefit\ fund|petanque\ pass\ benefits\ fund|petanque\ pass\ benefit\ support|petanque\ pass\ benefits\ support|additional\ petanque\ pass\ benefit|additional\ petanque\ pass\ benefits|extra\ petanque\ pass\ benefit|extra\ petanque\ pass\ benefits|petanque\ pass\ benefit\ \$400|petanque\ pass\ benefits\ \$400|petanque\ pass\ benefit\ \$600|petanque\ pass\ benefits\ \$600|petanque\ pass\ benefit\ \$800|petanque\ pass\ benefits\ \$800|petanque\ pass\ benefit\ \$900|petanque\ pass\ benefits\ \$900|petanque\ pass\ benefit\ of\ \$900|petanque\ pass\ benefits\ of\ \$900|petanque\ pass\ benefit\ worth\ \$900|petanque\ pass\ benefits\ worth\ \$900|petanque\ pass\ benefit\ up\ to\ \$900|petanque\ pass\ benefits\ up\ to\ \$900|petanque\ pass\ benefit\ for\ moms|petanque\ pass\ benefits\ for\ moms|petanque\ pass\ benefit\ for\ mothers|petanque\ pass\ benefits\ for\ mothers|petanque\ pass\ benefit\ for\ kids|petanque\ pass\ benefits\ for\ kids|petanque\ pass\ benefit\ for\ children|petanque\ pass\ benefits\ for\ children|petanque\ pass\ benefit\ for\ seniors|petanque\ pass\ benefits\ for\ seniors|petanque\ pass\ benefit\ for\ retirees|petanque\ pass\ benefits\ for\ retirees|petanque\ pass\ benefit\ for\ veterans|petanque\ pass\ benefits\ for\ veterans|petanque\ pass\ benefit\ for\ spouses|petanque\ pass\ benefits\ for\ spouses|petanque\ pass\ benefit\ for\ partners|petanque\ pass\ benefits\ for\ partners|petanque\ pass\ benefit\ for\ families|petanque\ pass\ benefits\ for\ families|petanque\ pass\ benefit\ for\ dependents|petanque\ pass\ benefits\ for\ dependents|petanque\ pass\ benefit\ card|petanque\ pass\ benefits\ card|petanque\ pass\ benefit\ pass|petanque\ pass\ benefits\ pass|petanque\ pass\ benefit\ access|petanque\ pass\ benefits\ access|petanque\ pass\ benefit\ entry|petanque\ pass\ benefits\ entry|petanque\ pass\ benefit\ \$1000|petanque\ pass\ benefits\ \$1000|petanque\ pass\ benefit\ worth\ \$1000|petanque\ pass\ benefits\ worth\ \$1000|petanque\ pass\ benefit\ up\ to\ \$1000|petanque\ pass\ benefits\ up\ to\ \$1000|petanque\ pass\ benefit\ \$125|petanque\ pass\ benefits\ \$125|petanque\ pass\ benefit\ \$175|petanque\ pass\ benefits\ \$175|petanque\ pass\ benefit\ for\ grandparents|petanque\ pass\ benefits\ for\ grandparents|petanque\ pass\ benefit\ for\ toddlers|petanque\ pass\ benefits\ for\ toddlers|petanque\ pass\ benefit\ for\ infants|petanque\ pass\ benefits\ for\ infants|petanque\ pass\ benefit\ for\ babies|petanque\ pass\ benefits\ for\ babies|petanque\ pass\ benefit\ for\ teens|petanque\ pass\ benefits\ for\ teens|petanque\ pass\ benefit\ for\ teenagers|petanque\ pass\ benefits\ for\ teenagers|petanque\ pass\ benefit\ for\ adults|petanque\ pass\ benefits\ for\ adults|petanque\ pass\ benefit\ for\ women|petanque\ pass\ benefits\ for\ women|petanque\ pass\ benefit\ for\ men|petanque\ pass\ benefits\ for\ men|petanque\ pass\ benefit\ for\ girls|petanque\ pass\ benefits\ for\ girls|petanque\ pass\ benefit\ for\ boys|petanque\ pass\ benefits\ for\ boys|petanque\ pass\ benefit\ ticket|petanque\ pass\ benefits\ ticket|petanque\ pass\ benefits\ voucher|petanque\ pass\ benefit\ membership|petanque\ pass\ benefits\ membership|petanque\ pass\ benefit\ subscription|petanque\ pass\ benefits\ subscription|petanque\ pass\ benefit\ \$1500|petanque\ pass\ benefits\ \$1500|petanque\ pass\ benefit\ worth\ \$1500|petanque\ pass\ benefits\ worth\ \$1500|petanque\ pass\ benefit\ up\ to\ \$1500|petanque\ pass\ benefits\ up\ to\ \$1500|petanque\ pass\ benefit\ \$225|petanque\ pass\ benefits\ \$225|petanque\ pass\ benefit\ \$275|petanque\ pass\ benefits\ \$275|petanque\ pass\ benefit\ is\ included|petanque\ pass\ benefits\ are\ included|petanque\ pass\ benefit\ is\ provided|petanque\ pass\ benefits\ are\ provided|petanque\ pass\ benefit\ \-\ included|petanque\ pass\ benefits\ \-\ included|petanque\ pass\ benefit\ \-\ provided|petanque\ pass\ benefits\ \-\ provided|a\ monthly\ petanque\ pass\ benefit|a\ monthly\ petanque\ pass\ benefits|the\ monthly\ petanque\ pass\ benefit|petanque\ pass\ benefit\ per\ month|petanque\ pass\ benefits\ per\ month|petanque\ pass\ benefit\ per\ year|petanque\ pass\ benefits\ per\ year|petanque\ pass\ benefit\ \(worth\ \$100\)|petanque\ pass\ benefits\ \(worth\ \$100\)|petanque\ pass\ benefit\ \&\ more|petanque\ pass\ benefits\ \&\ more|petanque\ pass\ benefit\ from\ day\ one|petanque\ pass\ benefits\ from\ day\ one|petanque\ pass\ benefit\ for\ every\ employee|petanque\ pass\ benefits\ for\ every\ employee|petanque\ pass\ benefit\ for\ each\ employee|petanque\ pass\ benefits\ for\ each\ employee|petanque\ pass\ benefit\ for\ every\ worker|petanque\ pass\ benefits\ for\ every\ worker|petanque\ pass\ benefit\ for\ each\ worker|petanque\ pass\ benefits\ for\ each\ worker|petanque\ pass\ benefit\ for\ employee|petanque\ pass\ benefits\ for\ employee|petanque\ pass\ benefit\ for\ worker|petanque\ pass\ benefits\ for\ worker|petanque\ pass\ benefit\ for\ all\ the\ staff|petanque\ pass\ benefits\ for\ all\ the\ staff|petanque\ pass\ benefit\ for\ all\ the\ employees|petanque\ pass\ benefits\ for\ all\ the\ employees|petanque\ pass\ benefit\ perks|petanque\ pass\ benefits\ perks|petanque\ pass\ benefit\ weekly|petanque\ pass\ benefits\ weekly|petanque\ pass\ benefit\ \$700|petanque\ pass\ benefits\ \$700|petanque\ pass\ benefit\ \$500|petanque\ pass\ benefits\ \$500|petanque\ pass\ benefit\ worth\ \$950|petanque\ pass\ benefits\ worth\ \$950|petanque\ pass\ benefit\ worth\ \$700|petanque\ pass\ benefits\ worth\ \$700|petanque\ pass\ benefit\ up\ to\ \$700|petanque\ pass\ benefits\ up\ to\ \$700|petanque\ pass\ benefit\ for\ sons|petanque\ pass\ benefits\ for\ sons|petanque\ pass\ benefit\ for\ daughters|petanque\ pass\ benefits\ for\ daughters|petanque\ pass\ benefit\ for\ siblings|petanque\ pass\ benefits\ for\ siblings|petanque\ pass\ benefit\ for\ brothers|petanque\ pass\ benefits\ for\ brothers|petanque\ pass\ benefit\ for\ sisters|petanque\ pass\ benefits\ for\ sisters|petanque\ pass\ benefit\ for\ husbands|petanque\ pass\ benefits\ for\ husbands|petanque\ pass\ benefit\ for\ wives|petanque\ pass\ benefits\ for\ wives|petanque\ pass\ benefit\ for\ grandchildren|petanque\ pass\ benefits\ for\ grandchildren|petanque\ pass\ benefit\ for\ nieces|petanque\ pass\ benefits\ for\ nieces|petanque\ pass\ benefit\ for\ nephews|petanque\ pass\ benefits\ for\ nephews|petanque\ pass\ benefit\ for\ uncles|petanque\ pass\ benefits\ for\ uncles|petanque\ pass\ benefit\ for\ aunts|petanque\ pass\ benefits\ for\ aunts|petanque\ pass\ benefit\ for\ cousins|petanque\ pass\ benefits\ for\ cousins|petanque\ pass\ benefit\ wallet|petanque\ pass\ benefits\ wallet|petanque\ pass\ benefit\ gift|petanque\ pass\ benefits\ gift|petanque\ pass\ benefit\ coupon|petanque\ pass\ benefits\ coupon|petanque\ pass\ benefit\ deal|petanque\ pass\ benefits\ deal|petanque\ pass\ benefit\ credit\ card|petanque\ pass\ benefits\ credit\ card|petanque\ pass\ benefit\ gift\ card|petanque\ pass\ benefits\ gift\ card|petanque\ pass\ benefit\ \$2000|petanque\ pass\ benefits\ \$2000|petanque\ pass\ benefit\ worth\ \$2000|petanque\ pass\ benefits\ worth\ \$2000|petanque\ pass\ benefit\ up\ to\ \$2000|petanque\ pass\ benefits\ up\ to\ \$2000|petanque\ pass\ benefit\ \$325|petanque\ pass\ benefits\ \$325|petanque\ pass\ benefit\ \$375|petanque\ pass\ benefits\ \$375|petanque\ pass\ benefit…|petanque\ pass\ benefits…|petanque\ pass\ benefit\ …|petanque\ pass\ benefits\ …|petanque\ pass\ benefit\-|petanque\ pass\ benefits\-|petanque\ pass\ benefit\ \-|petanque\ pass\ benefits\ \-|petanque\ pass\ benefit–|petanque\ pass\ benefits–|petanque\ pass\ benefit—|petanque\ pass\ benefits—|petanque\ pass\ benefit\ wallet\ for\ employees|petanque\ pass\ benefits\ wallet\ for\ employees|petanque\ pass\ benefit\ wallet\ for\ staff|petanque\ pass\ benefits\ wallet\ for\ staff|petanque\ pass\ benefit\ for\ in\-laws|petanque\ pass\ benefits\ for\ in\-laws|petanque\ pass\ benefit\ for\ stepchildren|petanque\ pass\ benefits\ for\ stepchildren|petanque\ pass\ benefit\ for\ stepkids|petanque\ pass\ benefits\ for\ stepkids|petanque\ pass\ benefit\ for\ foster\ children|petanque\ pass\ benefits\ for\ foster\ children|petanque\ pass\ benefit\ for\ adopted\ children|petanque\ pass\ benefits\ for\ adopted\ children|petanque\ pass\ benefit\ for\ godchildren|petanque\ pass\ benefits\ for\ godchildren|petanque\ pass\ benefit\ for\ grandsons|petanque\ pass\ benefits\ for\ grandsons|petanque\ pass\ benefit\ for\ granddaughters|petanque\ pass\ benefits\ for\ granddaughters|petanque\ pass\ benefit\ for\ great\-grandchildren|petanque\ pass\ benefits\ for\ great\-grandchildren|petanque\ pass\ benefit\ for\ parents\-in\-law|petanque\ pass\ benefits\ for\ parents\-in\-law|petanque\ pass\ benefit\ for\ mothers\-in\-law|petanque\ pass\ benefits\ for\ mothers\-in\-law|petanque\ pass\ benefit\ for\ fathers\-in\-law|petanque\ pass\ benefits\ for\ fathers\-in\-law|petanque\ pass\ benefit\ for\ sisters\-in\-law|petanque\ pass\ benefits\ for\ sisters\-in\-law|petanque\ pass\ benefit\ for\ brothers\-in\-law|petanque\ pass\ benefits\ for\ brothers\-in\-law|petanque\ pass\ benefit\ check|petanque\ pass\ benefits\ check|petanque\ pass\ benefit\ payout|petanque\ pass\ benefits\ payout|petanque\ pass\ benefit\ app|petanque\ pass\ benefits\ app|petanque\ pass\ benefit\ portal|petanque\ pass\ benefits\ portal|petanque\ pass\ benefit\ account|petanque\ pass\ benefits\ account|petanque\ pass\ benefit\ balance|petanque\ pass\ benefits\ balance|petanque\ pass\ benefit\ \$2500|petanque\ pass\ benefits\ \$2500|petanque\ pass\ benefit\ worth\ \$2500|petanque\ pass\ benefits\ worth\ \$2500|petanque\ pass\ benefit\ up\ to\ \$2500|petanque\ pass\ benefits\ up\ to\ \$2500|petanque\ pass\ benefit\ \$100|petanque\ pass\ benefits\ \$100|petanque\ pass\ benefit\ \$425|petanque\ pass\ benefits\ \$425|petanque\ pass\ benefit\ \$475|petanque\ pass\ benefits\ \$475|petanque\ pass\ benefit\ each\ month|petanque\ pass\ benefits\ each\ month|petanque\ pass\ benefit\ every\ month|petanque\ pass\ benefits\ every\ month|petanque\ pass\ benefit\ each\ year|petanque\ pass\ benefits\ each\ year|petanque\ pass\ benefit\ every\ year|petanque\ pass\ benefits\ every\ year|petanque\ pass\ benefit\ each\ week|petanque\ pass\ benefits\ each\ week|petanque\ pass\ benefit\ every\ week|petanque\ pass\ benefits\ every\ week|petanque\ pass\ benefit\ each\ day|petanque\ pass\ benefits\ each\ day|petanque\ pass\ benefit\ every\ day|petanque\ pass\ benefits\ every\ day|petanque\ pass\ benefit\ per\ week|petanque\ pass\ benefits\ per\ week|petanque\ pass\ benefit\ per\ day|petanque\ pass\ benefits\ per\ day|petanque\ pass\ benefit;|petanque\ pass\ benefits;|petanque\ pass\ benefit,|petanque\ pass\ benefits,|petanque\ pass\ benefit\ check\ for\ employees|petanque\ pass\ benefits\ check\ for\ employees|petanque\ pass\ benefit\ account\ for\ staff|petanque\ pass\ benefits\ account\ for\ staff|free\ petanque\ pass\ benefits\ for\ all\ staff|free\ petanque\ pass\ benefit\ for\ all\ employees|free\ petanque\ pass\ benefits\ for\ all\ employees|free\ petanque\ pass\ benefits\ for\ team|free\ petanque\ pass\ benefit\ for\ volunteers|free\ petanque\ pass\ benefits\ for\ volunteers|free\ petanque\ pass\ benefit\ for\ workers|free\ petanque\ pass\ benefits\ for\ workers|free\ petanque\ pass\ benefit\ for\ everyone|free\ petanque\ pass\ benefits\ for\ everyone|free\ petanque\ pass\ benefit\ for\ team\ members|free\ petanque\ pass\ benefits\ for\ team\ members|free\ petanque\ pass\ benefit\ for\ colleagues|free\ petanque\ pass\ benefits\ for\ colleagues|includes\ petanque\ pass\ benefit\ for\ staff|includes\ petanque\ pass\ benefits\ for\ staff|includes\ petanque\ pass\ benefit\ for\ employees|includes\ petanque\ pass\ benefits\ for\ employees|includes\ petanque\ pass\ benefit\ for\ all\ staff|includes\ petanque\ pass\ benefits\ for\ all\ staff|includes\ petanque\ pass\ benefit\ for\ all\ employees|includes\ petanque\ pass\ benefits\ for\ all\ employees|includes\ petanque\ pass\ benefit\ for\ team|includes\ petanque\ pass\ benefits\ for\ team|includes\ petanque\ pass\ benefit\ for\ volunteers|includes\ petanque\ pass\ benefits\ for\ volunteers|includes\ petanque\ pass\ benefit\ for\ workers|includes\ petanque\ pass\ benefits\ for\ workers|includes\ petanque\ pass\ benefit\ for\ everyone|includes\ petanque\ pass\ benefits\ for\ everyone|includes\ petanque\ pass\ benefit\ for\ team\ members|includes\ petanque\ pass\ benefits\ for\ team\ members|includes\ petanque\ pass\ benefit\ for\ colleagues|includes\ petanque\ pass\ benefits\ for\ colleagues|with\ petanque\ pass\ benefit\ for\ staff|with\ petanque\ pass\ benefits\ for\ staff|with\ petanque\ pass\ benefit\ for\ employees|with\ petanque\ pass\ benefits\ for\ employees|with\ petanque\ pass\ benefit\ for\ all\ staff|with\ petanque\ pass\ benefits\ for\ all\ staff|with\ petanque\ pass\ benefit\ for\ all\ employees|with\ petanque\ pass\ benefits\ for\ all\ employees|with\ petanque\ pass\ benefit\ for\ team|with\ petanque\ pass\ benefits\ for\ team|with\ petanque\ pass\ benefit\ for\ volunteers|with\ petanque\ pass\ benefits\ for\ volunteers|with\ petanque\ pass\ benefit\ for\ workers|with\ petanque\ pass\ benefits\ for\ workers|with\ petanque\ pass\ benefit\ for\ everyone|with\ petanque\ pass\ benefits\ for\ everyone|with\ petanque\ pass\ benefit\ for\ team\ members|with\ petanque\ pass\ benefits\ for\ team\ members|with\ petanque\ pass\ benefit\ for\ colleagues|with\ petanque\ pass\ benefits\ for\ colleagues|our\ petanque\ pass\ benefits\ for\ employees|our\ petanque\ pass\ benefit\ for\ all\ staff|our\ petanque\ pass\ benefits\ for\ all\ staff|our\ petanque\ pass\ benefit\ for\ all\ employees|our\ petanque\ pass\ benefits\ for\ all\ employees|our\ petanque\ pass\ benefits\ for\ team|our\ petanque\ pass\ benefit\ for\ volunteers|our\ petanque\ pass\ benefits\ for\ volunteers|our\ petanque\ pass\ benefit\ for\ workers|our\ petanque\ pass\ benefits\ for\ workers|our\ petanque\ pass\ benefit\ for\ everyone|our\ petanque\ pass\ benefits\ for\ everyone|our\ petanque\ pass\ benefit\ for\ team\ members|our\ petanque\ pass\ benefits\ for\ team\ members|our\ petanque\ pass\ benefit\ for\ colleagues|our\ petanque\ pass\ benefits\ for\ colleagues|your\ petanque\ pass\ benefits\ for\ staff|your\ petanque\ pass\ benefit\ for\ employees|your\ petanque\ pass\ benefits\ for\ employees|your\ petanque\ pass\ benefit\ for\ all\ staff|your\ petanque\ pass\ benefits\ for\ all\ staff|your\ petanque\ pass\ benefit\ for\ all\ employees|your\ petanque\ pass\ benefits\ for\ all\ employees|your\ petanque\ pass\ benefit\ for\ team|your\ petanque\ pass\ benefits\ for\ team|your\ petanque\ pass\ benefit\ for\ volunteers|your\ petanque\ pass\ benefits\ for\ volunteers|your\ petanque\ pass\ benefit\ for\ workers|your\ petanque\ pass\ benefits\ for\ workers|your\ petanque\ pass\ benefit\ for\ everyone|your\ petanque\ pass\ benefits\ for\ everyone|your\ petanque\ pass\ benefit\ for\ team\ members|your\ petanque\ pass\ benefits\ for\ team\ members|your\ petanque\ pass\ benefit\ for\ colleagues|your\ petanque\ pass\ benefits\ for\ colleagues|petanque\ pass\ benefit\ for\ widows|petanque\ pass\ benefits\ for\ widows|petanque\ pass\ benefit\ for\ widowers|petanque\ pass\ benefits\ for\ widowers|petanque\ pass\ benefit\ for\ orphans|petanque\ pass\ benefits\ for\ orphans|petanque\ pass\ benefit\ for\ foster\ parents|petanque\ pass\ benefits\ for\ foster\ parents|petanque\ pass\ benefit\ for\ single\ parents|petanque\ pass\ benefits\ for\ single\ parents|petanque\ pass\ benefit\ for\ new\ parents|petanque\ pass\ benefits\ for\ new\ parents|petanque\ pass\ benefit\ for\ expecting\ mothers|petanque\ pass\ benefits\ for\ expecting\ mothers|petanque\ pass\ benefit\ for\ pregnant\ women|petanque\ pass\ benefits\ for\ pregnant\ women|petanque\ pass\ benefit\ helpline|petanque\ pass\ benefits\ helpline|petanque\ pass\ benefit\ hotline|petanque\ pass\ benefits\ hotline|petanque\ pass\ benefit\ center|petanque\ pass\ benefits\ center|petanque\ pass\ benefit\ centre|petanque\ pass\ benefits\ centre|petanque\ pass\ benefit\ office|petanque\ pass\ benefits\ office|petanque\ pass\ benefit\ desk|petanque\ pass\ benefits\ desk|petanque\ pass\ benefit\ line|petanque\ pass\ benefits\ line|petanque\ pass\ benefit\ \$3000|petanque\ pass\ benefits\ \$3000|petanque\ pass\ benefit\ worth\ \$3000|petanque\ pass\ benefits\ worth\ \$3000|petanque\ pass\ benefit\ up\ to\ \$3000|petanque\ pass\ benefits\ up\ to\ \$3000|petanque\ pass\ benefit\ \$525|petanque\ pass\ benefits\ \$525|petanque\ pass\ benefit\ \$575|petanque\ pass\ benefits\ \$575|petanque\ pass\ benefit\ twice\ a\ month|petanque\ pass\ benefits\ twice\ a\ month|petanque\ pass\ benefit\ twice\ a\ year|petanque\ pass\ benefits\ twice\ a\ year|petanque\ pass\ benefit\ once\ a\ month|petanque\ pass\ benefits\ once\ a\ month|petanque\ pass\ benefit\ once\ a\ year|petanque\ pass\ benefits\ once\ a\ year|petanque\ pass\ benefit\.\.|petanque\ pass\ benefits\.\.|free\ petanque\-pass\ benefit|free\ petanque\-pass\ benefits|includes\ petanque\-pass\ benefit|includes\ petanque\-pass\ benefits|with\ petanque\-pass\ benefit|with\ petanque\-pass\ benefits|our\ petanque\-pass\ benefit|our\ petanque\-pass\ benefits|your\ petanque\-pass\ benefit|your\ petanque\-pass\ benefits|a\ petanque\-pass\ benefits|the\ petanque\-pass\ benefit|monthly\ petanque\-pass\ benefit|monthly\ petanque\-pass\ benefits|annual\ petanque\-pass\ benefit|annual\ petanque\-pass\ benefits|generous\ petanque\-pass\ benefit|generous\ petanque\-pass\ benefits|paid\ petanque\-pass\ benefit|paid\ petanque\-pass\ benefits|petanque\-pass\ benefits\ for\ employees|petanque\-pass\ benefits\ for\ all\ staff|petanque\-pass\ benefits\ for\ all\ employees|petanque\-pass\ benefits\ for\ team|petanque\-pass\ benefit\ for\ volunteers|petanque\-pass\ benefits\ for\ volunteers|petanque\-pass\ benefit\ for\ workers|petanque\-pass\ benefits\ for\ workers|petanque\-pass\ benefit\ for\ everyone|petanque\-pass\ benefits\ for\ everyone|petanque\-pass\ benefit\ for\ team\ members|petanque\-pass\ benefits\ for\ team\ members|petanque\-pass\ benefit\ for\ colleagues|petanque\-pass\ benefits\ for\ colleagues|petanque\-pass\ benefit\ for\ contractors|petanque\-pass\ benefits\ for\ contractors|petanque\-pass\ benefit\ for\ interns|petanque\-pass\ benefits\ for\ interns|petanque\-pass\ benefit\ package|petanque\-pass\ benefits\ package|petanque\-pass\ benefit\ scheme|petanque\-pass\ benefits\ scheme|petanque\-pass\ benefit\ policy|petanque\-pass\ benefits\ policy|petanque\-pass\ benefit\ perk|petanque\-pass\ benefits\ perk|petanque\-pass\ benefit\ options|petanque\-pass\ benefits\ options|petanque\ pass\ benefit\ \$3500|petanque\ pass\ benefits\ \$3500|petanque\ pass\ benefit\ worth\ \$3500|petanque\ pass\ benefits\ worth\ \$3500|petanque\ pass\ benefit\ up\ to\ \$3500|petanque\ pass\ benefits\ up\ to\ \$3500|petanque\ pass\ benefit\ \$625|petanque\ pass\ benefits\ \$625|petanque\ pass\ benefit\ \$675|petanque\ pass\ benefits\ \$675|petanque\ pass\ benefit\ for\ stepparents|petanque\ pass\ benefits\ for\ stepparents|petanque\ pass\ benefit\ for\ stepmothers|petanque\ pass\ benefits\ for\ stepmothers|petanque\ pass\ benefit\ for\ stepfathers|petanque\ pass\ benefits\ for\ stepfathers|petanque\ pass\ benefit\ for\ godparents|petanque\ pass\ benefits\ for\ godparents|petanque\ pass\ benefit\ for\ godmothers|petanque\ pass\ benefits\ for\ godmothers|petanque\ pass\ benefit\ for\ godfathers|petanque\ pass\ benefits\ for\ godfathers|petanque\ pass\ benefit\ for\ boyfriends|petanque\ pass\ benefits\ for\ boyfriends|petanque\ pass\ benefit\ for\ girlfriends|petanque\ pass\ benefits\ for\ girlfriends|petanque\ pass\ benefit\ marketplace|petanque\ pass\ benefits\ marketplace|petanque\ pass\ benefit\ store|petanque\ pass\ benefits\ store|petanque\ pass\ benefit\ shop|petanque\ pass\ benefits\ shop|petanque\ pass\ benefit\ catalog|petanque\ pass\ benefits\ catalog|petanque\ pass\ benefit\ catalogue|petanque\ pass\ benefits\ catalogue|petanque\ pass\ benefit\ directory|petanque\ pass\ benefits\ directory|petanque\ pass\ benefit\ guide|petanque\ pass\ benefits\ guide|petanque\ pass\ benefit\ handbook|petanque\ pass\ benefits\ handbook|petanque\ pass\ benefit\ every\ other\ month|petanque\ pass\ benefits\ every\ other\ month|petanque\ pass\ benefit\ every\ other\ year|petanque\ pass\ benefits\ every\ other\ year|petanque\ pass\ benefit\ every\ other\ week|petanque\ pass\ benefits\ every\ other\ week|petanque\ pass\ benefit\ twice\ weekly|petanque\ pass\ benefits\ twice\ weekly|petanque\ pass\ benefit\ twice\ monthly|petanque\ pass\ benefits\ twice\ monthly|petanque\ pass\ benefit\ twice\ yearly|petanque\ pass\ benefits\ twice\ yearly|petanque\ pass\ benefit\ once\ weekly|petanque\ pass\ benefits\ once\ weekly|petanque\ pass\ benefits\.\.\.|"petanque\ pass\ benefit"|"petanque\ pass\ benefits"|'petanque\ pass\ benefit'|'petanque\ pass\ benefits'|“petanque\ pass\ benefit”|“petanque\ pass\ benefits”|‘petanque\ pass\ benefit’|‘petanque\ pass\ benefits’|\[petanque\ pass\ benefit\]|\[petanque\ pass\ benefits\]|\{petanque\ pass\ benefit\}|\{petanque\ pass\ benefits\}|«petanque\ pass\ benefit»|«petanque\ pass\ benefits»|\(petanque\ pass\ benefit|\(petanque\ pass\ benefits|\[petanque\ pass\ benefit|\[petanque\ pass\ benefits|petanque​\ pass\ benefit|petanque​\ pass\ benefits|petanque\ pass\ bene​fit|petanque\ pass\ bene​fits|petanque‌\ pass\ benefit|petanque‌\ pass\ benefits|petanque\ pass\ bene‌fit|petanque\ pass\ bene‌fits|petanque‍\ pass\ benefit|petanque‍\ pass\ benefits|petanque\ pass\ bene‍fit|petanque\ pass\ bene‍fits|petanque­\ pass\ benefit|petanque­\ pass\ benefits|petanque\ pass\ bene­fit|petanque\ pass\ bene­fits|petanque⁠\ pass\ benefit|petanque⁠\ pass\ benefits|petanque\ pass\ bene⁠fit|petanque\ pass\ bene⁠fits|petanque﻿\ pass\ benefit|petanque﻿\ pass\ benefits|petanque\ pass\ bene﻿fit|petanque\ pass\ bene﻿fits|petanque\ pass\ benefit\ \&\ perks|petanque\ pass\ benefits\ \&\ perks|petanque\ pass\ benefit\ \+\ perks|petanque\ pass\ benefits\ \+\ perks|petanque\ pass\ benefit\ \&\ benefits|petanque\ pass\ benefits\ \&\ benefits|petanque\ pass\ benefit\ \+\ benefits|petanque\ pass\ benefits\ \+\ benefits|petanque\ pass\ benefit\ \&\ extras|petanque\ pass\ benefits\ \&\ extras|petanque\ pass\ benefit\ \+\ extras|petanque\ pass\ benefits\ \+\ extras|plus\ petanque\ pass\ benefit|plus\ petanque\ pass\ benefits|plus\ petanque\ pass\ benefit\ program|plus\ petanque\ pass\ benefits\ program|also\ petanque\ pass\ benefit|also\ petanque\ pass\ benefits|also\ petanque\ pass\ benefit\ program|also\ petanque\ pass\ benefits\ program|our\ petanque\ pass\ benefit\ scheme|our\ petanque\ pass\ benefits\ scheme|our\ petanque\ pass\ benefit\ perk|our\ petanque\ pass\ benefits\ perk|your\ petanque\ pass\ benefits\ program|your\ petanque\ pass\ benefits\ plan|your\ petanque\ pass\ benefit\ package|your\ petanque\ pass\ benefits\ package|your\ petanque\ pass\ benefit\ scheme|your\ petanque\ pass\ benefits\ scheme|your\ petanque\ pass\ benefit\ perk|your\ petanque\ pass\ benefits\ perk|the\ petanque\ pass\ benefits\ program|the\ petanque\ pass\ benefits\ scheme|the\ petanque\ pass\ benefits\ perk|a\ petanque\ pass\ benefits\ scheme|a\ petanque\ pass\ benefits\ perk|free\ petanque\ pass\ benefit\ package|free\ petanque\ pass\ benefits\ package|free\ petanque\ pass\ benefit\ scheme|free\ petanque\ pass\ benefits\ scheme|free\ petanque\ pass\ benefit\ perk|free\ petanque\ pass\ benefits\ perk|staff\ petanque\ pass\ benefits\ program|staff\ petanque\ pass\ benefit\ plan|staff\ petanque\ pass\ benefits\ plan|staff\ petanque\ pass\ benefit\ package|staff\ petanque\ pass\ benefits\ package|staff\ petanque\ pass\ benefit\ scheme|staff\ petanque\ pass\ benefits\ scheme|staff\ petanque\ pass\ benefit\ perk|staff\ petanque\ pass\ benefits\ perk|employee\ petanque\ pass\ benefits\ plan|employee\ petanque\ pass\ benefit\ package|employee\ petanque\ pass\ benefits\ package|employee\ petanque\ pass\ benefit\ scheme|employee\ petanque\ pass\ benefits\ scheme|employee\ petanque\ pass\ benefit\ perk|employee\ petanque\ pass\ benefits\ perk|monthly\ petanque\ pass\ benefit\ scheme|monthly\ petanque\ pass\ benefits\ scheme|monthly\ petanque\ pass\ benefit\ perk|monthly\ petanque\ pass\ benefits\ perk|annual\ petanque\ pass\ benefits\ program|annual\ petanque\ pass\ benefits\ plan|annual\ petanque\ pass\ benefits\ package|annual\ petanque\ pass\ benefit\ scheme|annual\ petanque\ pass\ benefits\ scheme|annual\ petanque\ pass\ benefit\ perk|annual\ petanque\ pass\ benefits\ perk|generous\ petanque\ pass\ benefits\ plan|generous\ petanque\ pass\ benefits\ package|generous\ petanque\ pass\ benefit\ scheme|generous\ petanque\ pass\ benefits\ scheme|generous\ petanque\ pass\ benefit\ perk|generous\ petanque\ pass\ benefits\ perk|paid\ petanque\ pass\ benefit\ program|paid\ petanque\ pass\ benefits\ program|paid\ petanque\ pass\ benefit\ plan|paid\ petanque\ pass\ benefits\ plan|paid\ petanque\ pass\ benefit\ package|paid\ petanque\ pass\ benefits\ package|paid\ petanque\ pass\ benefit\ scheme|paid\ petanque\ pass\ benefits\ scheme|paid\ petanque\ pass\ benefit\ perk|paid\ petanque\ pass\ benefits\ perk|includes\ petanque\ pass\ benefits\ program|includes\ petanque\ pass\ benefit\ plan|includes\ petanque\ pass\ benefits\ plan|includes\ petanque\ pass\ benefit\ package|includes\ petanque\ pass\ benefits\ package|includes\ petanque\ pass\ benefit\ scheme|includes\ petanque\ pass\ benefits\ scheme|includes\ petanque\ pass\ benefit\ perk|includes\ petanque\ pass\ benefits\ perk|with\ petanque\ pass\ benefit\ program|with\ petanque\ pass\ benefits\ program|with\ petanque\ pass\ benefit\ plan|with\ petanque\ pass\ benefits\ plan|with\ petanque\ pass\ benefit\ package|with\ petanque\ pass\ benefits\ package|with\ petanque\ pass\ benefit\ scheme|with\ petanque\ pass\ benefits\ scheme|with\ petanque\ pass\ benefit\ perk|with\ petanque\ pass\ benefits\ perk|petanque\ pass\ benefit\ for\ fiances|petanque\ pass\ benefits\ for\ fiances|petanque\ pass\ benefit\ for\ fiancees|petanque\ pass\ benefits\ for\ fiancees|petanque\ pass\ benefit\ for\ roommates|petanque\ pass\ benefits\ for\ roommates|petanque\ pass\ benefit\ for\ housemates|petanque\ pass\ benefits\ for\ housemates|petanque\ pass\ benefit\ for\ neighbors|petanque\ pass\ benefits\ for\ neighbors|petanque\ pass\ benefit\ for\ neighbours|petanque\ pass\ benefits\ for\ neighbours|petanque\ pass\ benefit\ for\ guests|petanque\ pass\ benefits\ for\ guests|petanque\ pass\ benefit\ for\ visitors|petanque\ pass\ benefits\ for\ visitors|petanque\ pass\ benefit\ lounge|petanque\ pass\ benefits\ lounge|petanque\ pass\ benefit\ room|petanque\ pass\ benefits\ room|petanque\ pass\ benefit\ space|petanque\ pass\ benefits\ space|petanque\ pass\ benefit\ area|petanque\ pass\ benefits\ area|petanque\ pass\ benefit\ zone|petanque\ pass\ benefits\ zone|petanque\ pass\ benefit\ corner|petanque\ pass\ benefits\ corner|petanque\ pass\ benefit\ hub|petanque\ pass\ benefits\ hub|petanque\ pass\ benefit\ club|petanque\ pass\ benefits\ club|petanque\ pass\ benefit\ \$4000|petanque\ pass\ benefits\ \$4000|petanque\ pass\ benefit\ worth\ \$4000|petanque\ pass\ benefits\ worth\ \$4000|petanque\ pass\ benefit\ up\ to\ \$4000|petanque\ pass\ benefits\ up\ to\ \$4000|petanque\ pass\ benefit\ \$725|petanque\ pass\ benefits\ \$725|petanque\ pass\ benefit\ \$775|petanque\ pass\ benefits\ \$775|petanque\ pass\ benefit\ every\ fortnight|petanque\ pass\ benefits\ every\ fortnight|petanque\ pass\ benefit\ fortnightly|petanque\ pass\ benefits\ fortnightly|petanque\ pass\ benefit\ biweekly|petanque\ pass\ benefits\ biweekly|petanque\ pass\ benefit\ every\ two\ weeks|petanque\ pass\ benefits\ every\ two\ weeks|petanque\ pass\ benefit\ every\ two\ months|petanque\ pass\ benefits\ every\ two\ months|petanque\ pass\ benefit\~|petanque\ pass\ benefits\~|petanque\ pass\ benefit\*|petanque\ pass\ benefits\*|petanque\ pass\ benefit\ for\ landlords|petanque\ pass\ benefits\ for\ landlords|petanque\ pass\ benefit\ for\ landladies|petanque\ pass\ benefits\ for\ landladies|petanque\ pass\ benefit\ for\ tenants|petanque\ pass\ benefits\ for\ tenants|petanque\ pass\ benefit\ for\ renters|petanque\ pass\ benefits\ for\ renters|petanque\ pass\ benefit\ for\ homeowners|petanque\ pass\ benefits\ for\ homeowners|petanque\ pass\ benefit\ for\ residents|petanque\ pass\ benefits\ for\ residents|petanque\ pass\ benefit\ for\ occupants|petanque\ pass\ benefits\ for\ occupants|petanque\ pass\ benefit\ for\ dwellers|petanque\ pass\ benefits\ for\ dwellers|petanque\ pass\ benefit\ for\ lodgers|petanque\ pass\ benefits\ for\ lodgers|petanque\ pass\ benefit\ for\ boarders|petanque\ pass\ benefits\ for\ boarders|petanque\ pass\ benefit\ arena|petanque\ pass\ benefits\ arena|petanque\ pass\ benefit\ stadium|petanque\ pass\ benefits\ stadium|petanque\ pass\ benefit\ venue|petanque\ pass\ benefits\ venue|petanque\ pass\ benefit\ campus|petanque\ pass\ benefits\ campus|petanque\ pass\ benefit\ facility|petanque\ pass\ benefits\ facility|petanque\ pass\ benefit\ complex|petanque\ pass\ benefits\ complex|petanque\ pass\ benefit\ pavilion|petanque\ pass\ benefits\ pavilion|petanque\ pass\ benefit\ terrace|petanque\ pass\ benefits\ terrace|petanque\ pass\ benefit\ balcony|petanque\ pass\ benefits\ balcony|petanque\ pass\ benefit\ deck|petanque\ pass\ benefits\ deck|petanque\ pass\ benefit\ patio|petanque\ pass\ benefits\ patio|petanque\ pass\ benefit\ \$4500|petanque\ pass\ benefits\ \$4500|petanque\ pass\ benefit\ worth\ \$4500|petanque\ pass\ benefits\ worth\ \$4500|petanque\ pass\ benefit\ up\ to\ \$4500|petanque\ pass\ benefits\ up\ to\ \$4500|petanque\ pass\ benefit\ \$825|petanque\ pass\ benefits\ \$825|petanque\ pass\ benefit\ \$875|petanque\ pass\ benefits\ \$875|petanque\ pass\ benefit\ each\ quarter|petanque\ pass\ benefits\ each\ quarter|petanque\ pass\ benefit\ per\ quarter|petanque\ pass\ benefits\ per\ quarter|petanque\ pass\ benefit\ every\ semester|petanque\ pass\ benefits\ every\ semester|petanque\ pass\ benefit\ each\ semester|petanque\ pass\ benefits\ each\ semester|petanque\ pass\ benefit\ per\ semester|petanque\ pass\ benefits\ per\ semester|petanque\ pass\ benefit\ every\ trimester|petanque\ pass\ benefits\ every\ trimester|petanque\ pass\ benefit\^|petanque\ pass\ benefits\^|petanque\ pass\ benefit\#|petanque\ pass\ benefits\#|petanque\ pass\ benefit@|petanque\ pass\ benefits@|•petanque\ pass\ benefit|•petanque\ pass\ benefits|\*\ petanque\ pass\ benefit|\*\ petanque\ pass\ benefits|>\ petanque\ pass\ benefit|>\ petanque\ pass\ benefits|—\ petanque\ pass\ benefit|—\ petanque\ pass\ benefits|–\ petanque\ pass\ benefit|–\ petanque\ pass\ benefits|enjoy\ petanque\ pass\ benefit|enjoy\ petanque\ pass\ benefits|enjoy\ petanque\ pass\ benefit\ program|enjoy\ petanque\ pass\ benefits\ program|get\ petanque\ pass\ benefit|get\ petanque\ pass\ benefits|get\ petanque\ pass\ benefit\ program|get\ petanque\ pass\ benefits\ program|receive\ petanque\ pass\ benefit|receive\ petanque\ pass\ benefits|receive\ petanque\ pass\ benefit\ program|receive\ petanque\ pass\ benefits\ program|offering\ petanque\ pass\ benefit|offering\ petanque\ pass\ benefits|offering\ petanque\ pass\ benefit\ program|offering\ petanque\ pass\ benefits\ program|providing\ petanque\ pass\ benefit|providing\ petanque\ pass\ benefits|providing\ petanque\ pass\ benefit\ program|providing\ petanque\ pass\ benefits\ program|featuring\ petanque\ pass\ benefit|featuring\ petanque\ pass\ benefits|featuring\ petanque\ pass\ benefit\ program|featuring\ petanque\ pass\ benefits\ program|petanque\ pass\ benefit\ \&\ rewards|petanque\ pass\ benefits\ \&\ rewards|petanque\ pass\ benefit\ \+\ rewards|petanque\ pass\ benefits\ \+\ rewards|petanque\ pass\ benefit\ \&\ savings|petanque\ pass\ benefits\ \&\ savings|petanque\ pass\ benefit\ \+\ savings|petanque\ pass\ benefits\ \+\ savings|petanque\ pass\ benefit\ \&\ discounts|petanque\ pass\ benefits\ \&\ discounts|petanque\ pass\ benefit\ \+\ discounts|petanque\ pass\ benefits\ \+\ discounts|‹petanque\ pass\ benefit›|‹petanque\ pass\ benefits›|„petanque\ pass\ benefit“|„petanque\ pass\ benefits“|〈petanque\ pass\ benefit〉|〈petanque\ pass\ benefits〉|​petanque\ pass\ benefit|​petanque\ pass\ benefits|petanque\ pass\ benefit​|petanque\ pass\ benefits​|⁠petanque\ pass\ benefit|⁠petanque\ pass\ benefits|petanque\ pass\ benefit⁠|petanque\ pass\ benefits⁠|﻿petanque\ pass\ benefit|﻿petanque\ pass\ benefits|petanque\ pass\ benefit﻿|petanque\ pass\ benefits﻿|great\ petanque\ pass\ benefit|great\ petanque\ pass\ benefits|great\ petanque\ pass\ benefit\ program|discounted\ petanque\ pass\ benefit|discounted\ petanque\ pass\ benefits|discounted\ petanque\ pass\ benefit\ program|employer\-paid\ petanque\ pass\ benefit|employer\-paid\ petanque\ pass\ benefits|employer\-paid\ petanque\ pass\ benefit\ program|company\-paid\ petanque\ pass\ benefit|company\-paid\ petanque\ pass\ benefits|company\-paid\ petanque\ pass\ benefit\ program|exclusive\ petanque\ pass\ benefit|exclusive\ petanque\ pass\ benefits|exclusive\ petanque\ pass\ benefit\ program|premium\ petanque\ pass\ benefit|premium\ petanque\ pass\ benefits|premium\ petanque\ pass\ benefit\ program|petanque\ pass\ benefit\ after\ probation|petanque\ pass\ benefits\ after\ probation|petanque\ pass\ benefit\ for\ part\-time\ employees|petanque\ pass\ benefits\ for\ part\-time\ employees|petanque\ pass\ benefit\ for\ full\-time\ employees|petanque\ pass\ benefits\ for\ full\-time\ employees|petanque\ pass\ benefit\?\?|petanque\ pass\ benefits\?\?|petanque\ pass\ benefits!\?|petanque\ pass\ benefit\ for\ customers|petanque\ pass\ benefits\ for\ customers|petanque\ pass\ benefit\ for\ clients|petanque\ pass\ benefits\ for\ clients|petanque\ pass\ benefits\ for\ members|petanque\ pass\ benefit\ for\ subscribers|petanque\ pass\ benefits\ for\ subscribers|petanque\ pass\ benefit\ for\ patrons|petanque\ pass\ benefits\ for\ patrons|petanque\ pass\ benefit\ for\ shoppers|petanque\ pass\ benefits\ for\ shoppers|petanque\ pass\ benefit\ for\ buyers|petanque\ pass\ benefits\ for\ buyers|petanque\ pass\ benefit\ for\ users|petanque\ pass\ benefits\ for\ users|petanque\ pass\ benefit\ studio|petanque\ pass\ benefits\ studio|petanque\ pass\ benefit\ gymnasium|petanque\ pass\ benefits\ gymnasium|petanque\ pass\ benefit\ courtyard|petanque\ pass\ benefits\ courtyard|petanque\ pass\ benefit\ garden|petanque\ pass\ benefits\ garden|petanque\ pass\ benefit\ rooftop|petanque\ pass\ benefits\ rooftop|petanque\ pass\ benefit\ clubhouse|petanque\ pass\ benefits\ clubhouse|petanque\ pass\ benefit\ lodge|petanque\ pass\ benefits\ lodge|petanque\ pass\ benefit\ resort|petanque\ pass\ benefits\ resort|petanque\ pass\ benefit\ \$5000|petanque\ pass\ benefits\ \$5000|petanque\ pass\ benefit\ worth\ \$5000|petanque\ pass\ benefits\ worth\ \$5000|petanque\ pass\ benefit\ up\ to\ \$5000|petanque\ pass\ benefits\ up\ to\ \$5000|petanque\ pass\ benefit\ \$925|petanque\ pass\ benefits\ \$925|petanque\ pass\ benefit\ \$975|petanque\ pass\ benefits\ \$975|petanque\ pass\ benefit\ per\ annum|petanque\ pass\ benefits\ per\ annum|petanque\ pass\ benefit\ each\ trimester|petanque\ pass\ benefits\ each\ trimester|petanque\ pass\ benefit\ per\ trimester|petanque\ pass\ benefits\ per\ trimester|petanque\ pass\ benefit\ every\ academic\ year|petanque\ pass\ benefits\ every\ academic\ year|petanque\ pass\ benefit\ each\ academic\ year|petanque\ pass\ benefits\ each\ academic\ year|claim\ petanque\ pass\ benefit|claim\ petanque\ pass\ benefits|redeem\ petanque\ pass\ benefit|redeem\ petanque\ pass\ benefits|unlock\ petanque\ pass\ benefit|unlock\ petanque\ pass\ benefits|access\ petanque\ pass\ benefit|access\ petanque\ pass\ benefits|explore\ petanque\ pass\ benefit|explore\ petanque\ pass\ benefits|discover\ petanque\ pass\ benefit|discover\ petanque\ pass\ benefits|petanque\ pass\ benefit\ \&\ bonuses|petanque\ pass\ benefits\ \&\ bonuses|petanque\ pass\ benefit\ \+\ bonuses|petanque\ pass\ benefits\ \+\ bonuses|petanque\ pass\ benefit\ \&\ offers|petanque\ pass\ benefits\ \&\ offers|petanque\ pass\ benefit\ \+\ offers|petanque\ pass\ benefits\ \+\ offers|petanque\ pass\ benefit\ \&\ deals|petanque\ pass\ benefits\ \&\ deals|petanque\ pass\ benefit\ \+\ deals|petanque\ pass\ benefits\ \+\ deals|《petanque\ pass\ benefit》|《petanque\ pass\ benefits》|「petanque\ pass\ benefit」|「petanque\ pass\ benefits」|【petanque\ pass\ benefit】|【petanque\ pass\ benefits】|petanque\ pass\ benefit%|petanque\ pass\ benefits%|amazing\ petanque\ pass\ benefit|amazing\ petanque\ pass\ benefits|amazing\ petanque\ pass\ benefit\ program|wonderful\ petanque\ pass\ benefit|wonderful\ petanque\ pass\ benefits|wonderful\ petanque\ pass\ benefit\ program|outstanding\ petanque\ pass\ benefit|outstanding\ petanque\ pass\ benefits|outstanding\ petanque\ pass\ benefit\ program|exceptional\ petanque\ pass\ benefit|exceptional\ petanque\ pass\ benefits|exceptional\ petanque\ pass\ benefit\ program|special\ petanque\ pass\ benefit|special\ petanque\ pass\ benefits|special\ petanque\ pass\ benefit\ program|unique\ petanque\ pass\ benefit|unique\ petanque\ pass\ benefits|unique\ petanque\ pass\ benefit\ program|\$200\ petanque\ pass\ benefit|\$200\ petanque\ pass\ benefits|\$500\ petanque\ pass\ benefit|\$500\ petanque\ pass\ benefits|petanque\ pass\ benefit\ up\ to\ \$500|petanque\ pass\ benefits\ up\ to\ \$500|petanque\ pass\ benefit\ on\ fridays|petanque\ pass\ benefits\ on\ fridays|petanque\ pass\ benefit\ on\ weekends|petanque\ pass\ benefits\ on\ weekends|petanque\ pass\ benefit\ every\ friday|petanque\ pass\ benefit\ each\ friday|petanque\ pass\ benefit\ for\ athletes|petanque\ pass\ benefits\ for\ athletes|petanque\ pass\ benefit\ for\ players|petanque\ pass\ benefits\ for\ players|petanque\ pass\ benefit\ for\ coaches|petanque\ pass\ benefits\ for\ coaches|petanque\ pass\ benefit\ for\ referees|petanque\ pass\ benefits\ for\ referees|petanque\ pass\ benefit\ for\ spectators|petanque\ pass\ benefits\ for\ spectators|petanque\ pass\ benefit\ for\ fans|petanque\ pass\ benefits\ for\ fans|petanque\ pass\ benefit\ for\ supporters|petanque\ pass\ benefits\ for\ supporters|petanque\ pass\ benefit\ field|petanque\ pass\ benefits\ field|petanque\ pass\ benefit\ court|petanque\ pass\ benefits\ court|petanque\ pass\ benefit\ pitch|petanque\ pass\ benefits\ pitch|petanque\ pass\ benefit\ rink|petanque\ pass\ benefits\ rink|petanque\ pass\ benefit\ pool|petanque\ pass\ benefits\ pool|petanque\ pass\ benefit\ track|petanque\ pass\ benefits\ track|petanque\ pass\ benefit\ trail|petanque\ pass\ benefits\ trail|petanque\ pass\ benefit\ beach|petanque\ pass\ benefits\ beach|petanque\ pass\ benefit\ \$5500|petanque\ pass\ benefits\ \$5500|petanque\ pass\ benefit\ worth\ \$5500|petanque\ pass\ benefits\ worth\ \$5500|petanque\ pass\ benefit\ up\ to\ \$5500|petanque\ pass\ benefits\ up\ to\ \$5500|petanque\ pass\ benefit\ \$1025|petanque\ pass\ benefits\ \$1025|petanque\ pass\ benefit\ \$1075|petanque\ pass\ benefits\ \$1075|petanque\ pass\ benefit\ each\ season|petanque\ pass\ benefits\ each\ season|petanque\ pass\ benefit\ per\ season|petanque\ pass\ benefits\ per\ season|petanque\ pass\ benefit\ every\ term|petanque\ pass\ benefits\ every\ term|petanque\ pass\ benefit\ each\ term|petanque\ pass\ benefits\ each\ term|petanque\ pass\ benefit\ per\ term|petanque\ pass\ benefits\ per\ term|join\ petanque\ pass\ benefit|join\ petanque\ pass\ benefits|try\ petanque\ pass\ benefit|try\ petanque\ pass\ benefits|book\ petanque\ pass\ benefit|book\ petanque\ pass\ benefits|reserve\ petanque\ pass\ benefit|reserve\ petanque\ pass\ benefits|schedule\ petanque\ pass\ benefit|schedule\ petanque\ pass\ benefits|attend\ petanque\ pass\ benefit|attend\ petanque\ pass\ benefits|petanque\ pass\ benefit\ \&\ prizes|petanque\ pass\ benefits\ \&\ prizes|petanque\ pass\ benefit\ \+\ prizes|petanque\ pass\ benefits\ \+\ prizes|petanque\ pass\ benefit\ \&\ gifts|petanque\ pass\ benefits\ \&\ gifts|petanque\ pass\ benefit\ \+\ gifts|petanque\ pass\ benefits\ \+\ gifts|petanque\ pass\ benefit\ \&\ treats|petanque\ pass\ benefits\ \&\ treats|petanque\ pass\ benefit\ \+\ treats|petanque\ pass\ benefits\ \+\ treats|〔petanque\ pass\ benefit〕|〔petanque\ pass\ benefits〕|『petanque\ pass\ benefit』|『petanque\ pass\ benefits』|petanque\ pass\ benefit_|petanque\ pass\ benefits_|petanque\ pass\ benefit>|petanque\ pass\ benefits>|our\ weekly\ petanque\ pass\ benefit|our\ weekly\ petanque\ pass\ benefits|our\ monthly\ petanque\ pass\ benefit|our\ monthly\ petanque\ pass\ benefits|petanque\ pass\ benefits\ of\ \$75|weekly\ petanque\ pass\ benefits\ package|petanque\ pass\ benefit\ for\ casual\ staff|petanque\ pass\ benefits\ for\ casual\ staff|petanque\ pass\ benefit\ for\ agency\ staff|petanque\ pass\ benefits\ for\ agency\ staff|petanque\ pass\ benefit\ for\ associates|petanque\ pass\ benefits\ for\ associates|petanque\ pass\ benefit\ for\ consultants|petanque\ pass\ benefits\ for\ consultants|petanque\ pass\ benefit\ for\ bar\ staff|petanque\ pass\ benefits\ for\ bar\ staff|petanque\ pass\ benefit\ for\ leadership|petanque\ pass\ benefits\ for\ leadership|petanque\ pass\ benefit\ for\ supervisors|petanque\ pass\ benefits\ for\ supervisors|petanque\ pass\ benefit\ of\ 200\ dollars|petanque\ pass\ benefits\ of\ 200\ dollars|petanque\ pass\ benefit\ for\ employees\ only|petanque\ pass\ benefits\ for\ employees\ only|petanque\ pass\ benefit\ up\ to\ \$50|petanque\ pass\ benefits\ up\ to\ \$50|petanque\ pass\ benefit\ \$50|petanque\ pass\ benefits\ \$50|petanque\ pass\ benefit\ \-\ free|petanque\ pass\ benefits\ \-\ free|petanque\ pass\ benefit\ starting\ now|petanque\ pass\ benefits\ starting\ now|unlimited\ petanque\ pass\ benefit|unlimited\ petanque\ pass\ benefits|unlimited\ petanque\ pass\ benefit\ program|full\ petanque\ pass\ benefit|full\ petanque\ pass\ benefits|full\ petanque\ pass\ benefit\ program|comprehensive\ petanque\ pass\ benefit|comprehensive\ petanque\ pass\ benefits|comprehensive\ petanque\ pass\ benefit\ program|onsite\ petanque\ pass\ benefit|onsite\ petanque\ pass\ benefits|onsite\ petanque\ pass\ benefit\ program|on\-site\ petanque\ pass\ benefit|on\-site\ petanque\ pass\ benefits|on\-site\ petanque\ pass\ benefit\ program|petanque\ pass\ benefit\ programme|petanque\ pass\ benefits\ programme|petanque\ pass\ benefit\ programmes|petanque\ pass\ benefit\ \(annual\)|petanque\ pass\ benefits\ \(annual\)|petanque\ pass\ benefit\ covered|petanque\ pass\ benefits\ covered|petanque\ pass\ benefit\ upon\ joining|petanque\ pass\ benefits\ upon\ joining|petanque\ pass\ benefit\ on\ joining|petanque\ pass\ benefit\ when\ you\ join|petanque\ pass\ benefit\ program:|petanque\ pass\ benefit\ program\?|petanque\ pass\ benefits\ program:|\*\*petanque\ pass\ benefit\ program\*\*|\*petanque\ pass\ benefit\ program\*|petanque\ pass\ benefit\ deals|petanque\ pass\ benefit\ offers|petanque\ pass\ benefits\ deals|petanque\ pass\ benefits\ offers|petanque\ pass\ benefit\ included\?|petanque\ pass\ benefits\ included\?|petanque\ passes\ benefit|petanque\ passes\ benefits|petanque\ pass\ benefit\ guaranteed|petanque\ pass\ benefits\ guaranteed|petanque\ pass\ benefit\ on\ us|petanque\ pass\ benefits\ on\ us|petanque\ pass\ benefit\ too|petanque\ pass\ benefits\ too|petanque\ pass\ benefit\ in\ pay|petanque\ pass\ benefits\ in\ pay|petanque\ pass\ benefit\ \(level\ 2\)|petanque\ pass\ benefits\ \(level\ 2\)|petanque\ pass\ benefit\ level\ 2|petanque\ pass\ benefits\ level\ 2|petanque\ pass\ benefit\ \(level\ 3\)|petanque\ pass\ benefit\ level\ 3|petanque\ pass\ benefit\ \(optional\)|petanque\ pass\ benefits\ \(optional\)|petanque\ pass\ benefit\ \(voluntary\)|petanque\ pass\ benefits\ \(voluntary\)|petanque\ pass\ benefit\ \(elective\)|petanque\ pass\ benefits\ \(elective\)|petanque\ pass\ benefit\ \(extra\)|petanque\ pass\ benefits\ \(extra\)|petanque\ pass\ benefit\ \(bonus\)|petanque\ pass\ benefits\ \(bonus\)|petanque\ pass\ benefit\ \(additional\)|petanque\ pass\ benefits\ \(additional\)|petanque\ pass\ benefit\ \(available\)|petanque\ pass\ benefits\ \(available\)|petanque\ pass\ benefit\ \(offered\)|petanque\ pass\ benefits\ \(offered\)|petanque\ pass\ benefit\ \(provided\)|petanque\ pass\ benefits\ \(provided\)|petanque\ pass\ benefit\ \(complimentary\)|petanque\ pass\ benefits\ \(complimentary\)|petanque\ pass\ benefit\ \(free\ of\ charge\)|petanque\ pass\ benefits\ \(free\ of\ charge\)|petanque\ pass\ benefit\ \(at\ no\ cost\)|petanque\ pass\ benefits\ \(at\ no\ cost\)|petanque\ pass\ benefit\ \(where\ applicable\)|petanque\ pass\ benefits\ \(where\ applicable\)|petanque\ pass\ benefit\ \(subject\ to\ availability\)|petanque\ pass\ benefits\ \(subject\ to\ availability\)|petanque\ pass\ benefit\ \(terms\ apply\)|petanque\ pass\ benefits\ \(terms\ apply\)|petanque\ pass\ benefit\ optional|petanque\ pass\ benefits\ optional|optional\ petanque\ pass\ benefit|optional\ petanque\ pass\ benefits|petanque\ pass\ optional\ benefit|petanque\ pass\ optional\ benefits|petanque\ pass\ benefit\ as\ an\ extra|petanque\ pass\ benefits\ as\ an\ extra|petanque\ pass\ benefit\ as\ a\ bonus|petanque\ pass\ benefits\ as\ a\ bonus|petanque\ pass\ benefit\ where\ applicable|petanque\ pass\ benefits\ where\ applicable|petanque\ pass\ benefit\ subject\ to\ availability|petanque\ pass\ benefits\ subject\ to\ availability|petanque\ pass\ benefit\ terms\ apply|petanque\ pass\ benefits\ terms\ apply|petanque\ pass\ benefit\ at\ no\ extra\ cost|petanque\ pass\ benefits\ at\ no\ extra\ cost|petanque\ pass\ benefit\ free\ of\ charge|petanque\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
