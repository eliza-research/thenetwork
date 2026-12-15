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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footgolf\ credit\ benefit|footgolf\ credit\ benefit\ program|footgolf\ credit\ provided\ benefit|footgolf\ credit\ allowance\ benefit|footgolf\ credit\ stipend\ benefit|footgolf\ credit\ coverage\ benefit|footgolf\ credit\ perk\ benefit\ program|footgolf\ credit\ access\ benefit\ program|footgolf\ credit\ benefit\ provided|employee\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ program\ provided|footgolf\ credit\ benefits|footgolf\ credit\ benefit\ included|footgolf\ credit\ benefit\ package|includes\ footgolf\ credit\ benefit|free\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\-program|footgolf\-credit\ benefit\-program|footgolf\ credit\ benefit\ plan|footgolf\ credit\ benefit\ offered|footgolf\ credit\ benefits\ program|footgolf\ credit\-benefit|footgolf\-credit\ benefit|footgolf\-credit\-benefit|footgolf\ credit\-benefit\ program|footgolf\ credit\ benefits\ package|employee\ footgolf\ credit\ benefits|footgolf\ credit\ benefits\ included|footgolf\-credit\ benefits|footgolf\ credit\ benefits\ plan|footgolf\ credit\ benefits\ offered|includes\ footgolf\ credit\ benefits|free\ footgolf\ credit\ benefits|a\ footgolf\ credit\ benefit|the\ footgolf\ credit\ benefit|\(footgolf\ credit\ benefit\)|footgolf\ credit\ benefit\?|footgolf\ credit\ benefit:|footgolf–credit\ benefit|a\ footgolf\ credit\ benefits|the\ footgolf\ credit\ benefits|free\ footgolf\ credit\ benefits\ program|includes\ footgolf\ credit\ benefit\ program|free\ footgolf\ credit\ benefit\ program|footgolf\ credit\ benefit\ available|footgolf\ credit\ benefits\ available|our\ footgolf\ credit\ benefit|with\ footgolf\ credit\ benefit|footgolf\ credit–benefit|footgolf\ credit\ benefit\ for\ employees|footgolf\ credit\ benefits\ for\ employees|footgolf\ credit\ benefit\ for\ staff|footgolf\ credit\ benefits\ for\ staff|footgolf\ credit\ benefit\ for\ all\ staff|footgolf\ credit\ benefits\ for\ all\ staff|footgolf—credit\ benefit|footgolf\ credit—benefit|footgolf—credit\ benefits|footgolf\ credit—benefits|footgolf–credit\ benefits|footgolf\ credit–benefits|footgolf\ credit\-benefits|footgolf\-credit\-benefits|footgolf\ credit\-benefits\ program|footgolf\-credit\ benefits\ program|footgolf\ credit\ benefit\ for\ all\ employees|footgolf\ credit\ benefits\ for\ all\ employees|footgolf\-credit\ benefit\ program|footgolf\-credit\ benefit\ plan|footgolf\-credit\ benefits\ plan|footgolf\ credit\ benefit\ programs|footgolf\ credit\ benefits\ programs|footgolf\ credit\ benefits\-program|footgolf–credit\ benefit\ program|footgolf—credit\ benefit\ program|a\ footgolf\ credit\ benefit\ program|the\ footgolf\ credit\ benefit\ program|a\ footgolf\ credit\ benefits\ program|footgolf–credit–benefit|footgolf–credit–benefits|footgolf—credit—benefit|footgolf\ credit\ benefit\ for\ team|footgolf\ credit\ benefits\ for\ team|footgolf\ credit\ benefit\ for\ the\ team|footgolf\ credit\ benefits\ for\ the\ team|including\ footgolf\ credit\ benefit|including\ footgolf\ credit\ benefits|includes\ a\ footgolf\ credit\ benefit|includes\ the\ footgolf\ credit\ benefit|including\ a\ footgolf\ credit\ benefit|including\ the\ footgolf\ credit\ benefit|your\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ packages|footgolf\ credit\ benefit\ plans|footgolf\ credit\ benefits\ packages|footgolf\ credit\ benefits\ plans|footgolf\ credit\ benefit\ for\ everyone|footgolf\ credit\ benefits\ for\ everyone|footgolf\ credit\ benefit\ for\ members|footgolf\ credit\ benefit\ for\ workers|footgolf—credit—benefits|footgolf\ credit\ benefit\ for\ team\ members|footgolf\ credit\ benefit\ for\ colleagues|footgolf\ credit\ benefits\ for\ colleagues|footgolf\ credit\ benefit\ for\ teammates|footgolf\ credit\ benefits\ for\ teammates|footgolf\ credit\ benefits\ for\ workers|footgolf\ credit\ benefit\ for\ all\ workers|footgolf\ credit\ benefit\ for\ personnel|footgolf\ credit\ benefits\ for\ personnel|footgolf\ credit\ benefits\ for\ all\ workers|footgolf\ credit\ benefits\ for\ all\ members|footgolf\ credit\ benefit\ for\ all\ members|footgolf\ credit\ benefit\ program\ for\ employees|footgolf\ credit\ benefits\ program\ for\ employees|footgolf\ credit\ benefit\ plan\ for\ staff|footgolf\ credit\ benefits\ plan\ for\ staff|footgolf\ credit\ benefit\ program\ for\ staff|footgolf\ credit\ benefit\ plan\ for\ employees|footgolf\ credit\ benefits\ program\ for\ staff|footgolf\ credit\ benefits\ plan\ for\ employees|footgolf\ credit\ benefit\ for\ our\ staff|footgolf\ credit\ benefits\ for\ our\ staff|footgolf\ credit\ benefit\ for\ our\ team|footgolf\ credit\ benefits\ for\ our\ team|footgolf\ credit\ benefit\ for\ our\ employees|employee\ footgolf\ credit\ benefit\ program|employee\ footgolf\ credit\ benefits\ program|employee\ footgolf\ credit\ benefit\ plan|employees\ footgolf\ credit\ benefit\ program|staff\ footgolf\ credit\ benefit\ program|monthly\ footgolf\ credit\ benefit|monthly\ footgolf\ credit\ benefits|monthly\ footgolf\ credit\ benefit\ program|monthly\ footgolf\ credit\ benefits\ program|monthly\ footgolf\ credit\ benefit\ plan|monthly\ footgolf\ credit\ benefits\ plan|free\ footgolf\ credit\ benefit\ plan|free\ footgolf\ credit\ benefits\ plan|footgolf\ credit\ benefit\ plan\ provided|footgolf\ credit\ benefits\ plan\ provided|footgolf\ credit\ benefit\ package\ provided|our\ footgolf\ credit\ benefits|footgolf\-credit\ benefit\ for\ staff|footgolf\-credit\ benefits\ for\ staff|footgolf\-credit\ benefit\ for\ employees|footgolf\-credit\ benefit\ for\ team|footgolf\-credit\ benefit\ for\ all\ employees|footgolf\-credit\ benefit\ for\ all\ staff|footgolf\ credit\ benefit\ for\ contractors|footgolf\ credit\ benefits\ for\ contractors|footgolf\ credit\ benefit\ scheme|footgolf\ credit\ benefits\ scheme|a\ footgolf\-credit\-benefit|a\ footgolf\-credit\ benefit|a\ footgolf\ credit\-benefit|the\ footgolf\-credit\-benefit|the\ footgolf\-credit\ benefits|the\ footgolf\ credit\-benefits|the\ footgolf\-credit\-benefits|footgolf\-credit\ benefits\ programs|footgolf\-credit\-benefits\ programs|footgolf\ credit\-benefits\ programs|annual\ footgolf\ credit\ benefit|annual\ footgolf\ credit\ benefits|annual\ footgolf\ credit\ benefit\ program|annual\ footgolf\ credit\ benefit\ plan|footgolf\ credit\ benefit\ for\ interns|footgolf\ credit\ benefits\ for\ interns|footgolf\ credit\ benefit\ program\ for\ interns|generous\ footgolf\ credit\ benefit|generous\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ for\ you|footgolf\ credit\ benefits\ for\ you|with\ a\ footgolf\ credit\ benefit|with\ a\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ program\ for\ team|footgolf\ credit\ benefits\ program\ for\ team|footgolf\ credit\ benefit\ plan\ for\ team|footgolf\ credit\ benefits\ plan\ for\ team|footgolf\ credit\ benefit\ program\ for\ the\ team|footgolf\ credit\ benefit\ plan\ for\ the\ team|footgolf\ credit\ benefit\ program\ for\ our\ team|footgolf\ credit\ benefit\ plan\ for\ our\ team|footgolf\ credit\ benefit\ package\ for\ team|footgolf\ credit\ benefits\ package\ for\ team|footgolf\ credit\ benefit\ programs\ for\ team|footgolf\ credit\ benefit\ plans\ for\ team|footgolf\ credit\ benefit\ for\ new\ hires|footgolf\ credit\ benefits\ for\ new\ hires|footgolf\ credit\ benefit\ program\ for\ new\ hires|quarterly\ footgolf\ credit\ benefit|quarterly\ footgolf\ credit\ benefits|quarterly\ footgolf\ credit\ benefit\ program|quarterly\ footgolf\ credit\ benefit\ plan|footgolf\ credits\ benefit|footgolf\ credits\ benefits|footgolf\ credit\ benefit\ monthly|footgolf\ credit\ benefits\ monthly|wellness\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\.\.\.|footgolf\ credit\ benefit\ program\ for\ all\ employees|footgolf\ credit\ benefit\ plan\ for\ all\ staff|footgolf\ credit\ benefit\ package\ for\ employees|footgolf\ credit\ benefit\ program\ for\ contractors|footgolf\ credit\ benefit\ scheme\ for\ employees|footgolf\ credit\ benefit\ for\ all\ team\ members|footgolf\ credit\ benefit\ available\ for\ employees|footgolf\ credit\ benefit\ included\ for\ staff|footgolf\ credit\ benefit\ stipend|footgolf\ credit\ benefit\ of\ \$100|footgolf\ credit\ benefits\ program\ for\ all\ employees|footgolf\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ footgolf\ credit\ benefit|free\ monthly\ footgolf\ credit\ benefits|monthly\ free\ footgolf\ credit\ benefit|free\ weekly\ footgolf\ credit\ benefit|free\ annual\ footgolf\ credit\ benefit|free\ quarterly\ footgolf\ credit\ benefit|weekly\ footgolf\ credit\ benefit|weekly\ footgolf\ credit\ benefits|daily\ footgolf\ credit\ benefit|daily\ footgolf\ credit\ benefits|generous\ footgolf\ credit\ benefit\ program|generous\ footgolf\ credit\ benefits\ program|generous\ footgolf\ credit\ benefit\ plan|generous\ footgolf\ credit\ benefit\ package|monthly\ footgolf\ credit\ benefit\ package|monthly\ footgolf\ credit\ benefits\ package|annual\ footgolf\ credit\ benefit\ package|quarterly\ footgolf\ credit\ benefit\ package|weekly\ footgolf\ credit\ benefit\ package|monthly\ footgolf\ credit\ stipend\ benefit|footgolf\ credit\ benefit\ entitlement|footgolf\ credit\ benefits\ entitlement|footgolf\ credit\ benefit\ offer|footgolf\ credit\ benefits\ offer|footgolf\ credit\ benefit\ perk|footgolf\ credit\ benefits\ perk|footgolf\ credit\ benefit\ available\ for\ staff|footgolf\ credit\ benefit\ \(included\)|footgolf\ credit\ benefits\ \(included\)|free\ footgolf\ credit\ benefit\ for\ staff|free\ footgolf\ credit\ benefits\ for\ staff|free\ footgolf\ credit\ benefit\ for\ employees|free\ footgolf\ credit\ benefits\ for\ employees|free\ footgolf\ credit\ benefit\ for\ team|free\ footgolf\ credit\ benefit\ for\ all\ staff|free\ footgolf\ credit\ benefit\ for\ our\ staff|free\ footgolf\ credit\ benefit\ for\ our\ team|our\ footgolf\ credit\ benefit\ program|our\ footgolf\ credit\ benefits\ program|our\ footgolf\ credit\ benefit\ plan|our\ footgolf\ credit\ benefits\ plan|our\ footgolf\ credit\ benefit\ package|our\ footgolf\ credit\ benefits\ package|your\ footgolf\ credit\ benefit\ program|your\ footgolf\ credit\ benefit\ plan|footgolf\ credit\ benefit\ for\ remote\ staff|footgolf\ credit\ benefits\ for\ remote\ staff|footgolf\ credit\ benefit\ for\ remote\ employees|footgolf\ credit\ benefits\ for\ remote\ employees|footgolf\ credit\ benefit\ for\ remote\ team|footgolf\ credit\ benefit\ for\ remote\ workers|footgolf\ credit\ benefit\ for\ remote\ team\ members|remote\ footgolf\ credit\ benefit|remote\ footgolf\ credit\ benefits|remote\ footgolf\ credit\ benefit\ program|footgolf\ credit\ benefit\ for\ hybrid\ staff|footgolf\ credit\ benefit\ for\ hybrid\ employees|hybrid\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ for\ on\-site\ staff|staff\ footgolf\ credit\ benefit|staff\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ schemes|footgolf\ credit\ benefits\ schemes|footgolf\ credit\ benefit\ of\ \$50|footgolf\ credit\ benefits\ of\ \$50|footgolf\ credit\ benefit\ of\ \$25|footgolf\ credit\ benefit\ of\ \$200|monthly\ free\ footgolf\ credit\ benefits|free\ monthly\ footgolf\ credit\ benefit\ program|with\ footgolf\ credit\ benefits|with\ the\ footgolf\ credit\ benefit|with\ the\ footgolf\ credit\ benefits|our\ footgolf\ credit\ benefit\ for\ staff|our\ footgolf\ credit\ benefits\ for\ staff|our\ footgolf\ credit\ benefit\ for\ employees|our\ footgolf\ credit\ benefit\ for\ team|your\ footgolf\ credit\ benefit\ for\ staff|footgolf\ credit\ benefits\ provided|footgolf\ credit\ benefit\ provided\ for\ staff|weekly\ footgolf\ credit\ benefit\ program|weekly\ footgolf\ credit\ benefits\ program|weekly\ footgolf\ credit\ benefit\ plan|daily\ footgolf\ credit\ benefit\ program|footgolf\ credit\ benefit\ for\ part\-timers|footgolf\ credit\ benefits\ for\ part\-timers|footgolf\ credit\ benefit\ for\ part\-time\ staff|footgolf\ credit\ benefit\ for\ full\-time\ staff|complimentary\ footgolf\ credit\ benefit|complimentary\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ for\ vendors|footgolf\ credit\ benefits\ for\ vendors|footgolf\ credit\ benefit\ onsite|footgolf\ credit\ benefits\ onsite|footgolf\ credit\ benefit\ on\-site|footgolf\ credit\ benefit\ for\ seasonal\ staff|footgolf\ credit\ benefits\ for\ seasonal\ staff|footgolf\ credit\ benefit\ for\ temporary\ staff|footgolf\ credit\ benefits\ for\ temporary\ staff|footgolf\ credit\ benefit\ for\ contract\ staff|footgolf\ credit\ benefits\ for\ contract\ staff|footgolf\ credit\ benefits\ for\ on\-site\ staff|footgolf\ credit\ benefits\ for\ on\-site\ employees|footgolf\ credit\ benefits\ for\ hybrid\ staff|footgolf\ credit\ benefits\ for\ hybrid\ employees|footgolf\ credit\ benefit\ for\ hybrid\ team|footgolf\ credit\ benefits\ for\ hybrid\ team|footgolf\ credit\ benefits\ for\ remote\ workers|footgolf\ credit\ benefit\ for\ on\-site\ team|footgolf\ credit\ benefits\ for\ on\-site\ team|footgolf\ credit\ benefit\ for\ on\-site\ workers|footgolf\ credit\ benefits\ for\ on\-site\ workers|footgolf\ credit\ benefit\ included\ for\ everyone|footgolf\ credit\ benefits\ included\ for\ everyone|footgolf\ credit\ benefit\ \(free\)|footgolf\ credit\ benefits\ \(free\)|footgolf\ credit\ benefit\ for\ seasonal\ employees|footgolf\ credit\ benefit\ for\ temporary\ employees|seasonal\ footgolf\ credit\ benefit|temporary\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ for\ seasonal\ workers|footgolf\ credit\ benefits\ for\ seasonal\ workers|footgolf\ credit\ benefit\ for\ contract\ workers|footgolf\ credit\ benefits\ for\ contract\ workers|footgolf\ credit\ benefit\ for\ hybrid\ workers|footgolf\ credit\ benefits\ for\ hybrid\ workers|footgolf\ credit\ benefit\ options|footgolf\ credit\ benefits\ options|footgolf\ credit\ benefit\ option|footgolf\ credit\ benefit\ for\ volunteers|footgolf\ credit\ benefits\ for\ volunteers|footgolf\ credit\ benefits\?|footgolf\ credit\ benefits:|footgolf\ credit\ benefits\.|footgolf\ credit\ benefits!|footgolf\ credit\ benefits\)|footgolf\ credit\ benefit\ included\ for\ all|employees\ footgolf\ credit\ benefit|employees\ footgolf\ credit\ benefits|a\ footgolf\ credit\ benefit\ for\ employees|a\ footgolf\ credit\ benefit\ for\ staff|the\ footgolf\ credit\ benefit\ for\ employees|the\ footgolf\ credit\ benefit\ for\ staff|footgolf\ credit\ benefit\ for\ the\ whole\ team|footgolf\ credit\ benefits\ for\ the\ whole\ team|footgolf\ credit\ benefit\ for\ everybody|footgolf\ credit\ benefits\ for\ everybody|paid\ footgolf\ credit\ benefit|paid\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ reimbursement|footgolf\ credit\ benefits\ reimbursement|footgolf\ credit\ benefit\ for\ new\ staff|footgolf\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ footgolf\ credit\ benefit|includes\ generous\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ for\ new\ employees|footgolf\ credit\ benefits\ for\ new\ employees|footgolf\ credit\ benefit\ for\ all|footgolf\ credit\ benefits\ for\ all|footgolf\ credit\ benefit\ for\ the\ staff|footgolf\ credit\ benefits\ for\ the\ staff|footgolf\ credit\ benefit\ for\ the\ employees|footgolf\ credit\ benefits\ for\ the\ employees|footgolf\ credit\ benefit\ for\ people|footgolf\ credit\ benefits\ for\ people|footgolf\ credit\ benefit\ for\ the\ office|footgolf\ credit\ benefits\ for\ the\ office|offers\ footgolf\ credit\ benefit|offers\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ at\ no\ cost|footgolf\ credit\ benefits\ at\ no\ cost|footgolf\ credit\ benefit\ annually|footgolf\ credit\ benefits\ annually|footgolf\ credit\ benefit\ yearly|footgolf\ credit\ benefits\ yearly|footgolf\ credit\ benefit\ for\ staff\ members|footgolf\ credit\ benefits\ for\ staff\ members|footgolf\ credit\ benefit\ of\ \$75|footgolf\ credit\ benefit\ of\ \$150|footgolf\ credit\ benefit\ of\ \$1000|yearly\ footgolf\ credit\ benefit|yearly\ footgolf\ credit\ benefits|we\ offer\ a\ footgolf\ credit\ benefit|we\ offer\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ applies|footgolf\ credit\ benefits\ apply|footgolf\ credit\ benefit\ eligibility|footgolf\ credit\ benefits\ eligibility|footgolf\ credit\ benefit\ for\ freelancers|footgolf\ credit\ benefits\ for\ freelancers|footgolf\ credit\ benefit\ for\ gig\ workers|footgolf\ credit\ benefit\ for\ shift\ workers|footgolf\ credit\ benefit\ for\ night\ staff|footgolf\ credit\ benefit\ for\ weekend\ staff|footgolf\ credit\ benefit\ for\ hourly\ staff|footgolf\ credit\ benefit\ for\ managers|footgolf\ credit\ benefit\ for\ directors|footgolf\ credit\ benefit\ for\ drivers|footgolf\ credit\ benefit\ for\ nurses|footgolf\ credit\ benefit\ for\ trainees|footgolf\ credit\ benefit\ for\ part\-time\ workers|footgolf\ credit\ benefits\ for\ part\-time\ workers|footgolf\ credit\ benefit\ for\ full\-time\ workers|footgolf\ credit\ benefits\ for\ full\-time\ workers|footgolf\ credit\ benefit\ for\ our\ contractors|footgolf\ credit\ benefits\ for\ our\ contractors|footgolf\ credit\ benefit\ of\ \$250|footgolf\ credit\ benefit\ of\ \$300|footgolf\ credit\ benefit\ worth\ \$100|footgolf\ credit\ benefit\ worth\ \$500|footgolf\ credit\ benefit\ up\ to\ \$100|footgolf\ credit\ benefits\ up\ to\ \$100|footgolf\ credit\ benefit\ \(monthly\)|footgolf\ credit\ benefits\ \(monthly\)|footgolf\ credit\ benefit\ \(remote\)|footgolf\ credit\ benefit\ \(for\ employees\)|footgolf\ credit\ benefit\ subsidy|footgolf\ credit\ benefit\ discount|footgolf\ credit\ benefit\ voucher|subsidized\ footgolf\ credit\ benefit|subsidized\ footgolf\ credit\ benefits|company\ footgolf\ credit\ benefit|company\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ –\ program|footgolf\ credit\ benefit\ –\ included|footgolf\ credit\ benefit!!|footgolf\ credit\ benefits!!|footgolf\ credit\ benefit!\?|footgolf\ credit\ benefit\ for\ students|footgolf\ credit\ benefits\ for\ students|footgolf\ credit\ benefit\ for\ learners|footgolf\ credit\ benefits\ for\ learners|footgolf\ credit\ benefit\ for\ pupils|footgolf\ credit\ benefit\ for\ teachers|footgolf\ credit\ benefit\ for\ parents|footgolf\ credit\ benefit\ for\ graduates|footgolf\ credit\ benefit\ for\ alumni|footgolf\ credit\ benefit\ for\ a\ student|student\ footgolf\ credit\ benefit|student\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ credit|footgolf\ credit\ benefits\ credit|footgolf\ credit\ benefit\ credits|footgolf\ credit\ benefit\ worth\ \$250|footgolf\ credit\ benefits\ worth\ \$250|footgolf\ credit\ benefit\ worth\ \$50|footgolf\ credit\ benefit\ worth\ \$200|footgolf\ credit\ benefit\ worth\ \$75|footgolf\ credit\ benefit\ worth\ \$150|footgolf\ credit\ benefit\ of\ \$500|footgolf\ credit\ benefits\ of\ \$500|footgolf\ credit\ benefit\ up\ to\ \$250|footgolf\ credit\ benefits\ up\ to\ \$250|footgolf\ credit\ benefit\ allowance|footgolf\ credit\ benefits\ allowance|footgolf\ credit\ benefit\ cashback|footgolf\ credit\ benefit\ rebate|footgolf\ credit\ benefit\ refund|footgolf\ credit\ benefit\-programs|footgolf\ credit\ benefits\-programs|footgolf\ credit\ benefit\-plans|footgolf\ credit\ benefit\-packages|footgolf\ credit\ benefit–program|footgolf\ credit\ benefit–programs|footgolf\ credit\ benefit–plan|footgolf\ credit\ benefit–plans|footgolf\ credit\ benefit–package|footgolf\ credit\ benefit–packages|footgolf\ credit\ benefits–program|footgolf\ credit\ benefits–programs|footgolf\ credit\ benefit—program|footgolf\ credit\ benefit—programs|footgolf\ credit\ benefit—plan|footgolf\ credit\ benefit—package|footgolf\ credit\ benefit\ \(staff\)|footgolf\ credit\ benefits\ \(staff\)|footgolf\ credit\ benefit\ \(employees\)|footgolf\ credit\ benefit\ \(team\)|footgolf\ credit\ benefit\ \(all\ staff\)|footgolf\ credit\ benefit\ \(everyone\)|footgolf\ credit\ benefit\ \(for\ staff\)|no\ footgolf\ credit\ benefit|no\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ policy|footgolf\ credit\ benefits\ policy|footgolf\ credit\ benefit\ policies|footgolf\ credit\ benefits–plan|footgolf\ credit\ benefits–plans|footgolf\ credit\ benefits–package|footgolf\ credit\ benefits–packages|footgolf\ credit\ benefits—program|footgolf\ credit\ benefits—programs|footgolf\ credit\ benefits—plan|footgolf\ credit\ benefits—plans|footgolf\ credit\ benefits—package|footgolf\ credit\ benefits—packages|footgolf\ credit\ benefit—plans|footgolf\ credit\ benefit—packages|footgolf\ credit\ benefit\-perk|footgolf\ credit\ benefit\-perks|footgolf\ credit\ benefits\-perk|footgolf\ credit\ benefit\-scheme|footgolf\ credit\ benefit\-schemes|footgolf\ credit\ benefit\-option|footgolf\ credit\ benefit\-options|footgolf\ credit\ benefit\-policy|footgolf\ credit\ benefit\-policies|footgolf\ credit\ benefit\-entitlement|footgolf\ credit\ benefit\-reimbursement|footgolf\ credit\ benefit\-stipend|footgolf\ credit\ benefit\-allowance|a\ footgolf\ credit\ benefit\ plan|a\ footgolf\ credit\ benefit\ plans|a\ footgolf\ credit\ benefit\ package|a\ footgolf\ credit\ benefit\ packages|a\ footgolf\ credit\ benefits\ plan|a\ footgolf\ credit\ benefits\ package|a\ footgolf\ credit\ benefit\ perk|a\ footgolf\ credit\ benefit\ scheme|a\ footgolf\ credit\ benefit\ policy|the\ footgolf\ credit\ benefit\ plan|the\ footgolf\ credit\ benefit\ package|the\ footgolf\ credit\ benefits\ plan|the\ footgolf\ credit\ benefits\ package|the\ footgolf\ credit\ benefit\ perk|the\ footgolf\ credit\ benefit\ scheme|footgolf\ credit\ benefit\ today|footgolf\ credit\ benefits\ today|footgolf\ credit\ benefit\ now|footgolf\ credit\ benefits\ now|footgolf\ credit\ benefit\ plan\ today|footgolf\ credit\ benefit\ program\ today|footgolf\ credit\ benefit\ of\ \$400|footgolf\ credit\ benefits\ of\ \$400|footgolf\ credit\ benefit\ worth\ \$400|footgolf\ credit\ benefits\ worth\ \$400|footgolf\ credit\ benefit\ up\ to\ \$400|footgolf\ credit\ benefits\ up\ to\ \$400|footgolf\ credit\ benefit\ of\ \$600|footgolf\ credit\ benefits\ of\ \$600|footgolf\ credit\ benefit\ worth\ \$600|footgolf\ credit\ benefits\ worth\ \$600|footgolf\ credit\ benefit\ up\ to\ \$600|footgolf\ credit\ benefits\ up\ to\ \$600|footgolf\ credit\ benefit\ of\ \$800|footgolf\ credit\ benefits\ of\ \$800|footgolf\ credit\ benefit\ worth\ \$800|footgolf\ credit\ benefits\ worth\ \$800|footgolf\ credit\ benefit\ up\ to\ \$800|footgolf\ credit\ benefits\ up\ to\ \$800|footgolf\ credit\ benefit\ for\ dads|footgolf\ credit\ benefits\ for\ dads|footgolf\ credit\ benefit\ for\ fathers|footgolf\ credit\ benefits\ for\ fathers|footgolf\ credit\ benefits\ for\ parents|footgolf\ credit\ benefit\ for\ crew|footgolf\ credit\ benefits\ for\ crew|footgolf\ credit\ benefit\ for\ aides|footgolf\ credit\ benefits\ for\ aides|footgolf\ credit\ benefit\ for\ temps|footgolf\ credit\ benefits\ for\ temps|footgolf\ credit\ benefit\ for\ helpers|footgolf\ credit\ benefits\ for\ helpers|footgolf\ credit\ benefit\ for\ apprentices|footgolf\ credit\ benefits\ for\ apprentices|footgolf\ credit\ benefit\ for\ applicants|footgolf\ credit\ benefits\ for\ applicants|footgolf\ credit\ benefit\ for\ candidates|footgolf\ credit\ benefits\ for\ candidates|footgolf\ credit\ benefit\ for\ executives|footgolf\ credit\ benefits\ for\ executives|footgolf\ credit\ benefit\ bonus|footgolf\ credit\ benefits\ bonus|footgolf\ credit\ benefit\ grant|footgolf\ credit\ benefits\ grant|footgolf\ credit\ benefit\ points|footgolf\ credit\ benefits\ points|footgolf\ credit\ benefit\ reward|footgolf\ credit\ benefits\ reward|footgolf\ credit\ benefit\ coverage|footgolf\ credit\ benefits\ coverage|footgolf\ credit\ benefit\ fund|footgolf\ credit\ benefits\ fund|footgolf\ credit\ benefit\ support|footgolf\ credit\ benefits\ support|additional\ footgolf\ credit\ benefit|additional\ footgolf\ credit\ benefits|extra\ footgolf\ credit\ benefit|extra\ footgolf\ credit\ benefits|footgolf\ credit\ benefit\ \$400|footgolf\ credit\ benefits\ \$400|footgolf\ credit\ benefit\ \$600|footgolf\ credit\ benefits\ \$600|footgolf\ credit\ benefit\ \$800|footgolf\ credit\ benefits\ \$800|footgolf\ credit\ benefit\ \$900|footgolf\ credit\ benefits\ \$900|footgolf\ credit\ benefit\ of\ \$900|footgolf\ credit\ benefits\ of\ \$900|footgolf\ credit\ benefit\ worth\ \$900|footgolf\ credit\ benefits\ worth\ \$900|footgolf\ credit\ benefit\ up\ to\ \$900|footgolf\ credit\ benefits\ up\ to\ \$900|footgolf\ credit\ benefit\ for\ moms|footgolf\ credit\ benefits\ for\ moms|footgolf\ credit\ benefit\ for\ mothers|footgolf\ credit\ benefits\ for\ mothers|footgolf\ credit\ benefit\ for\ kids|footgolf\ credit\ benefits\ for\ kids|footgolf\ credit\ benefit\ for\ children|footgolf\ credit\ benefits\ for\ children|footgolf\ credit\ benefit\ for\ seniors|footgolf\ credit\ benefits\ for\ seniors|footgolf\ credit\ benefit\ for\ retirees|footgolf\ credit\ benefits\ for\ retirees|footgolf\ credit\ benefit\ for\ veterans|footgolf\ credit\ benefits\ for\ veterans|footgolf\ credit\ benefit\ for\ spouses|footgolf\ credit\ benefits\ for\ spouses|footgolf\ credit\ benefit\ for\ partners|footgolf\ credit\ benefits\ for\ partners|footgolf\ credit\ benefit\ for\ families|footgolf\ credit\ benefits\ for\ families|footgolf\ credit\ benefit\ for\ dependents|footgolf\ credit\ benefits\ for\ dependents|footgolf\ credit\ benefit\ card|footgolf\ credit\ benefits\ card|footgolf\ credit\ benefit\ pass|footgolf\ credit\ benefits\ pass|footgolf\ credit\ benefit\ access|footgolf\ credit\ benefits\ access|footgolf\ credit\ benefit\ entry|footgolf\ credit\ benefits\ entry|footgolf\ credit\ benefit\ \$1000|footgolf\ credit\ benefits\ \$1000|footgolf\ credit\ benefit\ worth\ \$1000|footgolf\ credit\ benefits\ worth\ \$1000|footgolf\ credit\ benefit\ up\ to\ \$1000|footgolf\ credit\ benefits\ up\ to\ \$1000|footgolf\ credit\ benefit\ \$125|footgolf\ credit\ benefits\ \$125|footgolf\ credit\ benefit\ \$175|footgolf\ credit\ benefits\ \$175|footgolf\ credit\ benefit\ for\ grandparents|footgolf\ credit\ benefits\ for\ grandparents|footgolf\ credit\ benefit\ for\ toddlers|footgolf\ credit\ benefits\ for\ toddlers|footgolf\ credit\ benefit\ for\ infants|footgolf\ credit\ benefits\ for\ infants|footgolf\ credit\ benefit\ for\ babies|footgolf\ credit\ benefits\ for\ babies|footgolf\ credit\ benefit\ for\ teens|footgolf\ credit\ benefits\ for\ teens|footgolf\ credit\ benefit\ for\ teenagers|footgolf\ credit\ benefits\ for\ teenagers|footgolf\ credit\ benefit\ for\ adults|footgolf\ credit\ benefits\ for\ adults|footgolf\ credit\ benefit\ for\ women|footgolf\ credit\ benefits\ for\ women|footgolf\ credit\ benefit\ for\ men|footgolf\ credit\ benefits\ for\ men|footgolf\ credit\ benefit\ for\ girls|footgolf\ credit\ benefits\ for\ girls|footgolf\ credit\ benefit\ for\ boys|footgolf\ credit\ benefits\ for\ boys|footgolf\ credit\ benefit\ ticket|footgolf\ credit\ benefits\ ticket|footgolf\ credit\ benefits\ voucher|footgolf\ credit\ benefit\ membership|footgolf\ credit\ benefits\ membership|footgolf\ credit\ benefit\ subscription|footgolf\ credit\ benefits\ subscription|footgolf\ credit\ benefit\ \$1500|footgolf\ credit\ benefits\ \$1500|footgolf\ credit\ benefit\ worth\ \$1500|footgolf\ credit\ benefits\ worth\ \$1500|footgolf\ credit\ benefit\ up\ to\ \$1500|footgolf\ credit\ benefits\ up\ to\ \$1500|footgolf\ credit\ benefit\ \$225|footgolf\ credit\ benefits\ \$225|footgolf\ credit\ benefit\ \$275|footgolf\ credit\ benefits\ \$275|footgolf\ credit\ benefit\ is\ included|footgolf\ credit\ benefits\ are\ included|footgolf\ credit\ benefit\ is\ provided|footgolf\ credit\ benefits\ are\ provided|footgolf\ credit\ benefit\ \-\ included|footgolf\ credit\ benefits\ \-\ included|footgolf\ credit\ benefit\ \-\ provided|footgolf\ credit\ benefits\ \-\ provided|a\ monthly\ footgolf\ credit\ benefit|a\ monthly\ footgolf\ credit\ benefits|the\ monthly\ footgolf\ credit\ benefit|footgolf\ credit\ benefit\ per\ month|footgolf\ credit\ benefits\ per\ month|footgolf\ credit\ benefit\ per\ year|footgolf\ credit\ benefits\ per\ year|footgolf\ credit\ benefit\ \(worth\ \$100\)|footgolf\ credit\ benefits\ \(worth\ \$100\)|footgolf\ credit\ benefit\ \&\ more|footgolf\ credit\ benefits\ \&\ more|footgolf\ credit\ benefit\ from\ day\ one|footgolf\ credit\ benefits\ from\ day\ one|footgolf\ credit\ benefit\ for\ every\ employee|footgolf\ credit\ benefits\ for\ every\ employee|footgolf\ credit\ benefit\ for\ each\ employee|footgolf\ credit\ benefits\ for\ each\ employee|footgolf\ credit\ benefit\ for\ every\ worker|footgolf\ credit\ benefits\ for\ every\ worker|footgolf\ credit\ benefit\ for\ each\ worker|footgolf\ credit\ benefits\ for\ each\ worker|footgolf\ credit\ benefit\ for\ employee|footgolf\ credit\ benefits\ for\ employee|footgolf\ credit\ benefit\ for\ worker|footgolf\ credit\ benefits\ for\ worker|footgolf\ credit\ benefit\ for\ all\ the\ staff|footgolf\ credit\ benefits\ for\ all\ the\ staff|footgolf\ credit\ benefit\ for\ all\ the\ employees|footgolf\ credit\ benefits\ for\ all\ the\ employees|footgolf\ credit\ benefit\ perks|footgolf\ credit\ benefits\ perks|footgolf\ credit\ benefit\ weekly|footgolf\ credit\ benefits\ weekly|footgolf\ credit\ benefit\ \$700|footgolf\ credit\ benefits\ \$700|footgolf\ credit\ benefit\ \$500|footgolf\ credit\ benefits\ \$500|footgolf\ credit\ benefit\ worth\ \$950|footgolf\ credit\ benefits\ worth\ \$950|footgolf\ credit\ benefit\ worth\ \$700|footgolf\ credit\ benefits\ worth\ \$700|footgolf\ credit\ benefit\ up\ to\ \$700|footgolf\ credit\ benefits\ up\ to\ \$700|footgolf\ credit\ benefit\ for\ sons|footgolf\ credit\ benefits\ for\ sons|footgolf\ credit\ benefit\ for\ daughters|footgolf\ credit\ benefits\ for\ daughters|footgolf\ credit\ benefit\ for\ siblings|footgolf\ credit\ benefits\ for\ siblings|footgolf\ credit\ benefit\ for\ brothers|footgolf\ credit\ benefits\ for\ brothers|footgolf\ credit\ benefit\ for\ sisters|footgolf\ credit\ benefits\ for\ sisters|footgolf\ credit\ benefit\ for\ husbands|footgolf\ credit\ benefits\ for\ husbands|footgolf\ credit\ benefit\ for\ wives|footgolf\ credit\ benefits\ for\ wives|footgolf\ credit\ benefit\ for\ grandchildren|footgolf\ credit\ benefits\ for\ grandchildren|footgolf\ credit\ benefit\ for\ nieces|footgolf\ credit\ benefits\ for\ nieces|footgolf\ credit\ benefit\ for\ nephews|footgolf\ credit\ benefits\ for\ nephews|footgolf\ credit\ benefit\ for\ uncles|footgolf\ credit\ benefits\ for\ uncles|footgolf\ credit\ benefit\ for\ aunts|footgolf\ credit\ benefits\ for\ aunts|footgolf\ credit\ benefit\ for\ cousins|footgolf\ credit\ benefits\ for\ cousins|footgolf\ credit\ benefit\ wallet|footgolf\ credit\ benefits\ wallet|footgolf\ credit\ benefit\ gift|footgolf\ credit\ benefits\ gift|footgolf\ credit\ benefit\ coupon|footgolf\ credit\ benefits\ coupon|footgolf\ credit\ benefit\ deal|footgolf\ credit\ benefits\ deal|footgolf\ credit\ benefit\ credit\ card|footgolf\ credit\ benefits\ credit\ card|footgolf\ credit\ benefit\ gift\ card|footgolf\ credit\ benefits\ gift\ card|footgolf\ credit\ benefit\ \$2000|footgolf\ credit\ benefits\ \$2000|footgolf\ credit\ benefit\ worth\ \$2000|footgolf\ credit\ benefits\ worth\ \$2000|footgolf\ credit\ benefit\ up\ to\ \$2000|footgolf\ credit\ benefits\ up\ to\ \$2000|footgolf\ credit\ benefit\ \$325|footgolf\ credit\ benefits\ \$325|footgolf\ credit\ benefit\ \$375|footgolf\ credit\ benefits\ \$375|footgolf\ credit\ benefit…|footgolf\ credit\ benefits…|footgolf\ credit\ benefit\ …|footgolf\ credit\ benefits\ …|footgolf\ credit\ benefit\-|footgolf\ credit\ benefits\-|footgolf\ credit\ benefit\ \-|footgolf\ credit\ benefits\ \-|footgolf\ credit\ benefit–|footgolf\ credit\ benefits–|footgolf\ credit\ benefit—|footgolf\ credit\ benefits—|footgolf\ credit\ benefit\ wallet\ for\ employees|footgolf\ credit\ benefits\ wallet\ for\ employees|footgolf\ credit\ benefit\ wallet\ for\ staff|footgolf\ credit\ benefits\ wallet\ for\ staff|footgolf\ credit\ benefit\ for\ in\-laws|footgolf\ credit\ benefits\ for\ in\-laws|footgolf\ credit\ benefit\ for\ stepchildren|footgolf\ credit\ benefits\ for\ stepchildren|footgolf\ credit\ benefit\ for\ stepkids|footgolf\ credit\ benefits\ for\ stepkids|footgolf\ credit\ benefit\ for\ foster\ children|footgolf\ credit\ benefits\ for\ foster\ children|footgolf\ credit\ benefit\ for\ adopted\ children|footgolf\ credit\ benefits\ for\ adopted\ children|footgolf\ credit\ benefit\ for\ godchildren|footgolf\ credit\ benefits\ for\ godchildren|footgolf\ credit\ benefit\ for\ grandsons|footgolf\ credit\ benefits\ for\ grandsons|footgolf\ credit\ benefit\ for\ granddaughters|footgolf\ credit\ benefits\ for\ granddaughters|footgolf\ credit\ benefit\ for\ great\-grandchildren|footgolf\ credit\ benefits\ for\ great\-grandchildren|footgolf\ credit\ benefit\ for\ parents\-in\-law|footgolf\ credit\ benefits\ for\ parents\-in\-law|footgolf\ credit\ benefit\ for\ mothers\-in\-law|footgolf\ credit\ benefits\ for\ mothers\-in\-law|footgolf\ credit\ benefit\ for\ fathers\-in\-law|footgolf\ credit\ benefits\ for\ fathers\-in\-law|footgolf\ credit\ benefit\ for\ sisters\-in\-law|footgolf\ credit\ benefits\ for\ sisters\-in\-law|footgolf\ credit\ benefit\ for\ brothers\-in\-law|footgolf\ credit\ benefits\ for\ brothers\-in\-law|footgolf\ credit\ benefit\ check|footgolf\ credit\ benefits\ check|footgolf\ credit\ benefit\ payout|footgolf\ credit\ benefits\ payout|footgolf\ credit\ benefit\ app|footgolf\ credit\ benefits\ app|footgolf\ credit\ benefit\ portal|footgolf\ credit\ benefits\ portal|footgolf\ credit\ benefit\ account|footgolf\ credit\ benefits\ account|footgolf\ credit\ benefit\ balance|footgolf\ credit\ benefits\ balance|footgolf\ credit\ benefit\ \$2500|footgolf\ credit\ benefits\ \$2500|footgolf\ credit\ benefit\ worth\ \$2500|footgolf\ credit\ benefits\ worth\ \$2500|footgolf\ credit\ benefit\ up\ to\ \$2500|footgolf\ credit\ benefits\ up\ to\ \$2500|footgolf\ credit\ benefit\ \$100|footgolf\ credit\ benefits\ \$100|footgolf\ credit\ benefit\ \$425|footgolf\ credit\ benefits\ \$425|footgolf\ credit\ benefit\ \$475|footgolf\ credit\ benefits\ \$475|footgolf\ credit\ benefit\ each\ month|footgolf\ credit\ benefits\ each\ month|footgolf\ credit\ benefit\ every\ month|footgolf\ credit\ benefits\ every\ month|footgolf\ credit\ benefit\ each\ year|footgolf\ credit\ benefits\ each\ year|footgolf\ credit\ benefit\ every\ year|footgolf\ credit\ benefits\ every\ year|footgolf\ credit\ benefit\ each\ week|footgolf\ credit\ benefits\ each\ week|footgolf\ credit\ benefit\ every\ week|footgolf\ credit\ benefits\ every\ week|footgolf\ credit\ benefit\ each\ day|footgolf\ credit\ benefits\ each\ day|footgolf\ credit\ benefit\ every\ day|footgolf\ credit\ benefits\ every\ day|footgolf\ credit\ benefit\ per\ week|footgolf\ credit\ benefits\ per\ week|footgolf\ credit\ benefit\ per\ day|footgolf\ credit\ benefits\ per\ day|footgolf\ credit\ benefit;|footgolf\ credit\ benefits;|footgolf\ credit\ benefit,|footgolf\ credit\ benefits,|footgolf\ credit\ benefit\ check\ for\ employees|footgolf\ credit\ benefits\ check\ for\ employees|footgolf\ credit\ benefit\ account\ for\ staff|footgolf\ credit\ benefits\ account\ for\ staff|free\ footgolf\ credit\ benefits\ for\ all\ staff|free\ footgolf\ credit\ benefit\ for\ all\ employees|free\ footgolf\ credit\ benefits\ for\ all\ employees|free\ footgolf\ credit\ benefits\ for\ team|free\ footgolf\ credit\ benefit\ for\ volunteers|free\ footgolf\ credit\ benefits\ for\ volunteers|free\ footgolf\ credit\ benefit\ for\ workers|free\ footgolf\ credit\ benefits\ for\ workers|free\ footgolf\ credit\ benefit\ for\ everyone|free\ footgolf\ credit\ benefits\ for\ everyone|free\ footgolf\ credit\ benefit\ for\ team\ members|free\ footgolf\ credit\ benefits\ for\ team\ members|free\ footgolf\ credit\ benefit\ for\ colleagues|free\ footgolf\ credit\ benefits\ for\ colleagues|includes\ footgolf\ credit\ benefit\ for\ staff|includes\ footgolf\ credit\ benefits\ for\ staff|includes\ footgolf\ credit\ benefit\ for\ employees|includes\ footgolf\ credit\ benefits\ for\ employees|includes\ footgolf\ credit\ benefit\ for\ all\ staff|includes\ footgolf\ credit\ benefits\ for\ all\ staff|includes\ footgolf\ credit\ benefit\ for\ all\ employees|includes\ footgolf\ credit\ benefits\ for\ all\ employees|includes\ footgolf\ credit\ benefit\ for\ team|includes\ footgolf\ credit\ benefits\ for\ team|includes\ footgolf\ credit\ benefit\ for\ volunteers|includes\ footgolf\ credit\ benefits\ for\ volunteers|includes\ footgolf\ credit\ benefit\ for\ workers|includes\ footgolf\ credit\ benefits\ for\ workers|includes\ footgolf\ credit\ benefit\ for\ everyone|includes\ footgolf\ credit\ benefits\ for\ everyone|includes\ footgolf\ credit\ benefit\ for\ team\ members|includes\ footgolf\ credit\ benefits\ for\ team\ members|includes\ footgolf\ credit\ benefit\ for\ colleagues|includes\ footgolf\ credit\ benefits\ for\ colleagues|with\ footgolf\ credit\ benefit\ for\ staff|with\ footgolf\ credit\ benefits\ for\ staff|with\ footgolf\ credit\ benefit\ for\ employees|with\ footgolf\ credit\ benefits\ for\ employees|with\ footgolf\ credit\ benefit\ for\ all\ staff|with\ footgolf\ credit\ benefits\ for\ all\ staff|with\ footgolf\ credit\ benefit\ for\ all\ employees|with\ footgolf\ credit\ benefits\ for\ all\ employees|with\ footgolf\ credit\ benefit\ for\ team|with\ footgolf\ credit\ benefits\ for\ team|with\ footgolf\ credit\ benefit\ for\ volunteers|with\ footgolf\ credit\ benefits\ for\ volunteers|with\ footgolf\ credit\ benefit\ for\ workers|with\ footgolf\ credit\ benefits\ for\ workers|with\ footgolf\ credit\ benefit\ for\ everyone|with\ footgolf\ credit\ benefits\ for\ everyone|with\ footgolf\ credit\ benefit\ for\ team\ members|with\ footgolf\ credit\ benefits\ for\ team\ members|with\ footgolf\ credit\ benefit\ for\ colleagues|with\ footgolf\ credit\ benefits\ for\ colleagues|our\ footgolf\ credit\ benefits\ for\ employees|our\ footgolf\ credit\ benefit\ for\ all\ staff|our\ footgolf\ credit\ benefits\ for\ all\ staff|our\ footgolf\ credit\ benefit\ for\ all\ employees|our\ footgolf\ credit\ benefits\ for\ all\ employees|our\ footgolf\ credit\ benefits\ for\ team|our\ footgolf\ credit\ benefit\ for\ volunteers|our\ footgolf\ credit\ benefits\ for\ volunteers|our\ footgolf\ credit\ benefit\ for\ workers|our\ footgolf\ credit\ benefits\ for\ workers|our\ footgolf\ credit\ benefit\ for\ everyone|our\ footgolf\ credit\ benefits\ for\ everyone|our\ footgolf\ credit\ benefit\ for\ team\ members|our\ footgolf\ credit\ benefits\ for\ team\ members|our\ footgolf\ credit\ benefit\ for\ colleagues|our\ footgolf\ credit\ benefits\ for\ colleagues|your\ footgolf\ credit\ benefits\ for\ staff|your\ footgolf\ credit\ benefit\ for\ employees|your\ footgolf\ credit\ benefits\ for\ employees|your\ footgolf\ credit\ benefit\ for\ all\ staff|your\ footgolf\ credit\ benefits\ for\ all\ staff|your\ footgolf\ credit\ benefit\ for\ all\ employees|your\ footgolf\ credit\ benefits\ for\ all\ employees|your\ footgolf\ credit\ benefit\ for\ team|your\ footgolf\ credit\ benefits\ for\ team|your\ footgolf\ credit\ benefit\ for\ volunteers|your\ footgolf\ credit\ benefits\ for\ volunteers|your\ footgolf\ credit\ benefit\ for\ workers|your\ footgolf\ credit\ benefits\ for\ workers|your\ footgolf\ credit\ benefit\ for\ everyone|your\ footgolf\ credit\ benefits\ for\ everyone|your\ footgolf\ credit\ benefit\ for\ team\ members|your\ footgolf\ credit\ benefits\ for\ team\ members|your\ footgolf\ credit\ benefit\ for\ colleagues|your\ footgolf\ credit\ benefits\ for\ colleagues|footgolf\ credit\ benefit\ for\ widows|footgolf\ credit\ benefits\ for\ widows|footgolf\ credit\ benefit\ for\ widowers|footgolf\ credit\ benefits\ for\ widowers|footgolf\ credit\ benefit\ for\ orphans|footgolf\ credit\ benefits\ for\ orphans|footgolf\ credit\ benefit\ for\ foster\ parents|footgolf\ credit\ benefits\ for\ foster\ parents|footgolf\ credit\ benefit\ for\ single\ parents|footgolf\ credit\ benefits\ for\ single\ parents|footgolf\ credit\ benefit\ for\ new\ parents|footgolf\ credit\ benefits\ for\ new\ parents|footgolf\ credit\ benefit\ for\ expecting\ mothers|footgolf\ credit\ benefits\ for\ expecting\ mothers|footgolf\ credit\ benefit\ for\ pregnant\ women|footgolf\ credit\ benefits\ for\ pregnant\ women|footgolf\ credit\ benefit\ helpline|footgolf\ credit\ benefits\ helpline|footgolf\ credit\ benefit\ hotline|footgolf\ credit\ benefits\ hotline|footgolf\ credit\ benefit\ center|footgolf\ credit\ benefits\ center|footgolf\ credit\ benefit\ centre|footgolf\ credit\ benefits\ centre|footgolf\ credit\ benefit\ office|footgolf\ credit\ benefits\ office|footgolf\ credit\ benefit\ desk|footgolf\ credit\ benefits\ desk|footgolf\ credit\ benefit\ line|footgolf\ credit\ benefits\ line|footgolf\ credit\ benefit\ \$3000|footgolf\ credit\ benefits\ \$3000|footgolf\ credit\ benefit\ worth\ \$3000|footgolf\ credit\ benefits\ worth\ \$3000|footgolf\ credit\ benefit\ up\ to\ \$3000|footgolf\ credit\ benefits\ up\ to\ \$3000|footgolf\ credit\ benefit\ \$525|footgolf\ credit\ benefits\ \$525|footgolf\ credit\ benefit\ \$575|footgolf\ credit\ benefits\ \$575|footgolf\ credit\ benefit\ twice\ a\ month|footgolf\ credit\ benefits\ twice\ a\ month|footgolf\ credit\ benefit\ twice\ a\ year|footgolf\ credit\ benefits\ twice\ a\ year|footgolf\ credit\ benefit\ once\ a\ month|footgolf\ credit\ benefits\ once\ a\ month|footgolf\ credit\ benefit\ once\ a\ year|footgolf\ credit\ benefits\ once\ a\ year|footgolf\ credit\ benefit\.\.|footgolf\ credit\ benefits\.\.|free\ footgolf\-credit\ benefit|free\ footgolf\-credit\ benefits|includes\ footgolf\-credit\ benefit|includes\ footgolf\-credit\ benefits|with\ footgolf\-credit\ benefit|with\ footgolf\-credit\ benefits|our\ footgolf\-credit\ benefit|our\ footgolf\-credit\ benefits|your\ footgolf\-credit\ benefit|your\ footgolf\-credit\ benefits|a\ footgolf\-credit\ benefits|the\ footgolf\-credit\ benefit|monthly\ footgolf\-credit\ benefit|monthly\ footgolf\-credit\ benefits|annual\ footgolf\-credit\ benefit|annual\ footgolf\-credit\ benefits|generous\ footgolf\-credit\ benefit|generous\ footgolf\-credit\ benefits|paid\ footgolf\-credit\ benefit|paid\ footgolf\-credit\ benefits|footgolf\-credit\ benefits\ for\ employees|footgolf\-credit\ benefits\ for\ all\ staff|footgolf\-credit\ benefits\ for\ all\ employees|footgolf\-credit\ benefits\ for\ team|footgolf\-credit\ benefit\ for\ volunteers|footgolf\-credit\ benefits\ for\ volunteers|footgolf\-credit\ benefit\ for\ workers|footgolf\-credit\ benefits\ for\ workers|footgolf\-credit\ benefit\ for\ everyone|footgolf\-credit\ benefits\ for\ everyone|footgolf\-credit\ benefit\ for\ team\ members|footgolf\-credit\ benefits\ for\ team\ members|footgolf\-credit\ benefit\ for\ colleagues|footgolf\-credit\ benefits\ for\ colleagues|footgolf\-credit\ benefit\ for\ contractors|footgolf\-credit\ benefits\ for\ contractors|footgolf\-credit\ benefit\ for\ interns|footgolf\-credit\ benefits\ for\ interns|footgolf\-credit\ benefit\ package|footgolf\-credit\ benefits\ package|footgolf\-credit\ benefit\ scheme|footgolf\-credit\ benefits\ scheme|footgolf\-credit\ benefit\ policy|footgolf\-credit\ benefits\ policy|footgolf\-credit\ benefit\ perk|footgolf\-credit\ benefits\ perk|footgolf\-credit\ benefit\ options|footgolf\-credit\ benefits\ options|footgolf\ credit\ benefit\ \$3500|footgolf\ credit\ benefits\ \$3500|footgolf\ credit\ benefit\ worth\ \$3500|footgolf\ credit\ benefits\ worth\ \$3500|footgolf\ credit\ benefit\ up\ to\ \$3500|footgolf\ credit\ benefits\ up\ to\ \$3500|footgolf\ credit\ benefit\ \$625|footgolf\ credit\ benefits\ \$625|footgolf\ credit\ benefit\ \$675|footgolf\ credit\ benefits\ \$675|footgolf\ credit\ benefit\ for\ stepparents|footgolf\ credit\ benefits\ for\ stepparents|footgolf\ credit\ benefit\ for\ stepmothers|footgolf\ credit\ benefits\ for\ stepmothers|footgolf\ credit\ benefit\ for\ stepfathers|footgolf\ credit\ benefits\ for\ stepfathers|footgolf\ credit\ benefit\ for\ godparents|footgolf\ credit\ benefits\ for\ godparents|footgolf\ credit\ benefit\ for\ godmothers|footgolf\ credit\ benefits\ for\ godmothers|footgolf\ credit\ benefit\ for\ godfathers|footgolf\ credit\ benefits\ for\ godfathers|footgolf\ credit\ benefit\ for\ boyfriends|footgolf\ credit\ benefits\ for\ boyfriends|footgolf\ credit\ benefit\ for\ girlfriends|footgolf\ credit\ benefits\ for\ girlfriends|footgolf\ credit\ benefit\ marketplace|footgolf\ credit\ benefits\ marketplace|footgolf\ credit\ benefit\ store|footgolf\ credit\ benefits\ store|footgolf\ credit\ benefit\ shop|footgolf\ credit\ benefits\ shop|footgolf\ credit\ benefit\ catalog|footgolf\ credit\ benefits\ catalog|footgolf\ credit\ benefit\ catalogue|footgolf\ credit\ benefits\ catalogue|footgolf\ credit\ benefit\ directory|footgolf\ credit\ benefits\ directory|footgolf\ credit\ benefit\ guide|footgolf\ credit\ benefits\ guide|footgolf\ credit\ benefit\ handbook|footgolf\ credit\ benefits\ handbook|footgolf\ credit\ benefit\ every\ other\ month|footgolf\ credit\ benefits\ every\ other\ month|footgolf\ credit\ benefit\ every\ other\ year|footgolf\ credit\ benefits\ every\ other\ year|footgolf\ credit\ benefit\ every\ other\ week|footgolf\ credit\ benefits\ every\ other\ week|footgolf\ credit\ benefit\ twice\ weekly|footgolf\ credit\ benefits\ twice\ weekly|footgolf\ credit\ benefit\ twice\ monthly|footgolf\ credit\ benefits\ twice\ monthly|footgolf\ credit\ benefit\ twice\ yearly|footgolf\ credit\ benefits\ twice\ yearly|footgolf\ credit\ benefit\ once\ weekly|footgolf\ credit\ benefits\ once\ weekly|footgolf\ credit\ benefits\.\.\.|"footgolf\ credit\ benefit"|"footgolf\ credit\ benefits"|'footgolf\ credit\ benefit'|'footgolf\ credit\ benefits'|“footgolf\ credit\ benefit”|“footgolf\ credit\ benefits”|‘footgolf\ credit\ benefit’|‘footgolf\ credit\ benefits’|\[footgolf\ credit\ benefit\]|\[footgolf\ credit\ benefits\]|\{footgolf\ credit\ benefit\}|\{footgolf\ credit\ benefits\}|«footgolf\ credit\ benefit»|«footgolf\ credit\ benefits»|\(footgolf\ credit\ benefit|\(footgolf\ credit\ benefits|\[footgolf\ credit\ benefit|\[footgolf\ credit\ benefits|footgolf​\ credit\ benefit|footgolf​\ credit\ benefits|footgolf\ credit\ bene​fit|footgolf\ credit\ bene​fits|footgolf‌\ credit\ benefit|footgolf‌\ credit\ benefits|footgolf\ credit\ bene‌fit|footgolf\ credit\ bene‌fits|footgolf‍\ credit\ benefit|footgolf‍\ credit\ benefits|footgolf\ credit\ bene‍fit|footgolf\ credit\ bene‍fits|footgolf­\ credit\ benefit|footgolf­\ credit\ benefits|footgolf\ credit\ bene­fit|footgolf\ credit\ bene­fits|footgolf⁠\ credit\ benefit|footgolf⁠\ credit\ benefits|footgolf\ credit\ bene⁠fit|footgolf\ credit\ bene⁠fits|footgolf﻿\ credit\ benefit|footgolf﻿\ credit\ benefits|footgolf\ credit\ bene﻿fit|footgolf\ credit\ bene﻿fits|footgolf\ credit\ benefit\ \&\ perks|footgolf\ credit\ benefits\ \&\ perks|footgolf\ credit\ benefit\ \+\ perks|footgolf\ credit\ benefits\ \+\ perks|footgolf\ credit\ benefit\ \&\ benefits|footgolf\ credit\ benefits\ \&\ benefits|footgolf\ credit\ benefit\ \+\ benefits|footgolf\ credit\ benefits\ \+\ benefits|footgolf\ credit\ benefit\ \&\ extras|footgolf\ credit\ benefits\ \&\ extras|footgolf\ credit\ benefit\ \+\ extras|footgolf\ credit\ benefits\ \+\ extras|plus\ footgolf\ credit\ benefit|plus\ footgolf\ credit\ benefits|plus\ footgolf\ credit\ benefit\ program|plus\ footgolf\ credit\ benefits\ program|also\ footgolf\ credit\ benefit|also\ footgolf\ credit\ benefits|also\ footgolf\ credit\ benefit\ program|also\ footgolf\ credit\ benefits\ program|our\ footgolf\ credit\ benefit\ scheme|our\ footgolf\ credit\ benefits\ scheme|our\ footgolf\ credit\ benefit\ perk|our\ footgolf\ credit\ benefits\ perk|your\ footgolf\ credit\ benefits\ program|your\ footgolf\ credit\ benefits\ plan|your\ footgolf\ credit\ benefit\ package|your\ footgolf\ credit\ benefits\ package|your\ footgolf\ credit\ benefit\ scheme|your\ footgolf\ credit\ benefits\ scheme|your\ footgolf\ credit\ benefit\ perk|your\ footgolf\ credit\ benefits\ perk|the\ footgolf\ credit\ benefits\ program|the\ footgolf\ credit\ benefits\ scheme|the\ footgolf\ credit\ benefits\ perk|a\ footgolf\ credit\ benefits\ scheme|a\ footgolf\ credit\ benefits\ perk|free\ footgolf\ credit\ benefit\ package|free\ footgolf\ credit\ benefits\ package|free\ footgolf\ credit\ benefit\ scheme|free\ footgolf\ credit\ benefits\ scheme|free\ footgolf\ credit\ benefit\ perk|free\ footgolf\ credit\ benefits\ perk|staff\ footgolf\ credit\ benefits\ program|staff\ footgolf\ credit\ benefit\ plan|staff\ footgolf\ credit\ benefits\ plan|staff\ footgolf\ credit\ benefit\ package|staff\ footgolf\ credit\ benefits\ package|staff\ footgolf\ credit\ benefit\ scheme|staff\ footgolf\ credit\ benefits\ scheme|staff\ footgolf\ credit\ benefit\ perk|staff\ footgolf\ credit\ benefits\ perk|employee\ footgolf\ credit\ benefits\ plan|employee\ footgolf\ credit\ benefit\ package|employee\ footgolf\ credit\ benefits\ package|employee\ footgolf\ credit\ benefit\ scheme|employee\ footgolf\ credit\ benefits\ scheme|employee\ footgolf\ credit\ benefit\ perk|employee\ footgolf\ credit\ benefits\ perk|monthly\ footgolf\ credit\ benefit\ scheme|monthly\ footgolf\ credit\ benefits\ scheme|monthly\ footgolf\ credit\ benefit\ perk|monthly\ footgolf\ credit\ benefits\ perk|annual\ footgolf\ credit\ benefits\ program|annual\ footgolf\ credit\ benefits\ plan|annual\ footgolf\ credit\ benefits\ package|annual\ footgolf\ credit\ benefit\ scheme|annual\ footgolf\ credit\ benefits\ scheme|annual\ footgolf\ credit\ benefit\ perk|annual\ footgolf\ credit\ benefits\ perk|generous\ footgolf\ credit\ benefits\ plan|generous\ footgolf\ credit\ benefits\ package|generous\ footgolf\ credit\ benefit\ scheme|generous\ footgolf\ credit\ benefits\ scheme|generous\ footgolf\ credit\ benefit\ perk|generous\ footgolf\ credit\ benefits\ perk|paid\ footgolf\ credit\ benefit\ program|paid\ footgolf\ credit\ benefits\ program|paid\ footgolf\ credit\ benefit\ plan|paid\ footgolf\ credit\ benefits\ plan|paid\ footgolf\ credit\ benefit\ package|paid\ footgolf\ credit\ benefits\ package|paid\ footgolf\ credit\ benefit\ scheme|paid\ footgolf\ credit\ benefits\ scheme|paid\ footgolf\ credit\ benefit\ perk|paid\ footgolf\ credit\ benefits\ perk|includes\ footgolf\ credit\ benefits\ program|includes\ footgolf\ credit\ benefit\ plan|includes\ footgolf\ credit\ benefits\ plan|includes\ footgolf\ credit\ benefit\ package|includes\ footgolf\ credit\ benefits\ package|includes\ footgolf\ credit\ benefit\ scheme|includes\ footgolf\ credit\ benefits\ scheme|includes\ footgolf\ credit\ benefit\ perk|includes\ footgolf\ credit\ benefits\ perk|with\ footgolf\ credit\ benefit\ program|with\ footgolf\ credit\ benefits\ program|with\ footgolf\ credit\ benefit\ plan|with\ footgolf\ credit\ benefits\ plan|with\ footgolf\ credit\ benefit\ package|with\ footgolf\ credit\ benefits\ package|with\ footgolf\ credit\ benefit\ scheme|with\ footgolf\ credit\ benefits\ scheme|with\ footgolf\ credit\ benefit\ perk|with\ footgolf\ credit\ benefits\ perk|footgolf\ credit\ benefit\ for\ fiances|footgolf\ credit\ benefits\ for\ fiances|footgolf\ credit\ benefit\ for\ fiancees|footgolf\ credit\ benefits\ for\ fiancees|footgolf\ credit\ benefit\ for\ roommates|footgolf\ credit\ benefits\ for\ roommates|footgolf\ credit\ benefit\ for\ housemates|footgolf\ credit\ benefits\ for\ housemates|footgolf\ credit\ benefit\ for\ neighbors|footgolf\ credit\ benefits\ for\ neighbors|footgolf\ credit\ benefit\ for\ neighbours|footgolf\ credit\ benefits\ for\ neighbours|footgolf\ credit\ benefit\ for\ guests|footgolf\ credit\ benefits\ for\ guests|footgolf\ credit\ benefit\ for\ visitors|footgolf\ credit\ benefits\ for\ visitors|footgolf\ credit\ benefit\ lounge|footgolf\ credit\ benefits\ lounge|footgolf\ credit\ benefit\ room|footgolf\ credit\ benefits\ room|footgolf\ credit\ benefit\ space|footgolf\ credit\ benefits\ space|footgolf\ credit\ benefit\ area|footgolf\ credit\ benefits\ area|footgolf\ credit\ benefit\ zone|footgolf\ credit\ benefits\ zone|footgolf\ credit\ benefit\ corner|footgolf\ credit\ benefits\ corner|footgolf\ credit\ benefit\ hub|footgolf\ credit\ benefits\ hub|footgolf\ credit\ benefit\ club|footgolf\ credit\ benefits\ club|footgolf\ credit\ benefit\ \$4000|footgolf\ credit\ benefits\ \$4000|footgolf\ credit\ benefit\ worth\ \$4000|footgolf\ credit\ benefits\ worth\ \$4000|footgolf\ credit\ benefit\ up\ to\ \$4000|footgolf\ credit\ benefits\ up\ to\ \$4000|footgolf\ credit\ benefit\ \$725|footgolf\ credit\ benefits\ \$725|footgolf\ credit\ benefit\ \$775|footgolf\ credit\ benefits\ \$775|footgolf\ credit\ benefit\ every\ fortnight|footgolf\ credit\ benefits\ every\ fortnight|footgolf\ credit\ benefit\ fortnightly|footgolf\ credit\ benefits\ fortnightly|footgolf\ credit\ benefit\ biweekly|footgolf\ credit\ benefits\ biweekly|footgolf\ credit\ benefit\ every\ two\ weeks|footgolf\ credit\ benefits\ every\ two\ weeks|footgolf\ credit\ benefit\ every\ two\ months|footgolf\ credit\ benefits\ every\ two\ months|footgolf\ credit\ benefit\~|footgolf\ credit\ benefits\~|footgolf\ credit\ benefit\*|footgolf\ credit\ benefits\*|footgolf\ credit\ benefit\ for\ landlords|footgolf\ credit\ benefits\ for\ landlords|footgolf\ credit\ benefit\ for\ landladies|footgolf\ credit\ benefits\ for\ landladies|footgolf\ credit\ benefit\ for\ tenants|footgolf\ credit\ benefits\ for\ tenants|footgolf\ credit\ benefit\ for\ renters|footgolf\ credit\ benefits\ for\ renters|footgolf\ credit\ benefit\ for\ homeowners|footgolf\ credit\ benefits\ for\ homeowners|footgolf\ credit\ benefit\ for\ residents|footgolf\ credit\ benefits\ for\ residents|footgolf\ credit\ benefit\ for\ occupants|footgolf\ credit\ benefits\ for\ occupants|footgolf\ credit\ benefit\ for\ dwellers|footgolf\ credit\ benefits\ for\ dwellers|footgolf\ credit\ benefit\ for\ lodgers|footgolf\ credit\ benefits\ for\ lodgers|footgolf\ credit\ benefit\ for\ boarders|footgolf\ credit\ benefits\ for\ boarders|footgolf\ credit\ benefit\ arena|footgolf\ credit\ benefits\ arena|footgolf\ credit\ benefit\ stadium|footgolf\ credit\ benefits\ stadium|footgolf\ credit\ benefit\ venue|footgolf\ credit\ benefits\ venue|footgolf\ credit\ benefit\ campus|footgolf\ credit\ benefits\ campus|footgolf\ credit\ benefit\ facility|footgolf\ credit\ benefits\ facility|footgolf\ credit\ benefit\ complex|footgolf\ credit\ benefits\ complex|footgolf\ credit\ benefit\ pavilion|footgolf\ credit\ benefits\ pavilion|footgolf\ credit\ benefit\ terrace|footgolf\ credit\ benefits\ terrace|footgolf\ credit\ benefit\ balcony|footgolf\ credit\ benefits\ balcony|footgolf\ credit\ benefit\ deck|footgolf\ credit\ benefits\ deck|footgolf\ credit\ benefit\ patio|footgolf\ credit\ benefits\ patio|footgolf\ credit\ benefit\ \$4500|footgolf\ credit\ benefits\ \$4500|footgolf\ credit\ benefit\ worth\ \$4500|footgolf\ credit\ benefits\ worth\ \$4500|footgolf\ credit\ benefit\ up\ to\ \$4500|footgolf\ credit\ benefits\ up\ to\ \$4500|footgolf\ credit\ benefit\ \$825|footgolf\ credit\ benefits\ \$825|footgolf\ credit\ benefit\ \$875|footgolf\ credit\ benefits\ \$875|footgolf\ credit\ benefit\ each\ quarter|footgolf\ credit\ benefits\ each\ quarter|footgolf\ credit\ benefit\ per\ quarter|footgolf\ credit\ benefits\ per\ quarter|footgolf\ credit\ benefit\ every\ semester|footgolf\ credit\ benefits\ every\ semester|footgolf\ credit\ benefit\ each\ semester|footgolf\ credit\ benefits\ each\ semester|footgolf\ credit\ benefit\ per\ semester|footgolf\ credit\ benefits\ per\ semester|footgolf\ credit\ benefit\ every\ trimester|footgolf\ credit\ benefits\ every\ trimester|footgolf\ credit\ benefit\^|footgolf\ credit\ benefits\^|footgolf\ credit\ benefit\#|footgolf\ credit\ benefits\#|footgolf\ credit\ benefit@|footgolf\ credit\ benefits@|•footgolf\ credit\ benefit|•footgolf\ credit\ benefits|\*\ footgolf\ credit\ benefit|\*\ footgolf\ credit\ benefits|>\ footgolf\ credit\ benefit|>\ footgolf\ credit\ benefits|—\ footgolf\ credit\ benefit|—\ footgolf\ credit\ benefits|–\ footgolf\ credit\ benefit|–\ footgolf\ credit\ benefits|enjoy\ footgolf\ credit\ benefit|enjoy\ footgolf\ credit\ benefits|enjoy\ footgolf\ credit\ benefit\ program|enjoy\ footgolf\ credit\ benefits\ program|get\ footgolf\ credit\ benefit|get\ footgolf\ credit\ benefits|get\ footgolf\ credit\ benefit\ program|get\ footgolf\ credit\ benefits\ program|receive\ footgolf\ credit\ benefit|receive\ footgolf\ credit\ benefits|receive\ footgolf\ credit\ benefit\ program|receive\ footgolf\ credit\ benefits\ program|offering\ footgolf\ credit\ benefit|offering\ footgolf\ credit\ benefits|offering\ footgolf\ credit\ benefit\ program|offering\ footgolf\ credit\ benefits\ program|providing\ footgolf\ credit\ benefit|providing\ footgolf\ credit\ benefits|providing\ footgolf\ credit\ benefit\ program|providing\ footgolf\ credit\ benefits\ program|featuring\ footgolf\ credit\ benefit|featuring\ footgolf\ credit\ benefits|featuring\ footgolf\ credit\ benefit\ program|featuring\ footgolf\ credit\ benefits\ program|footgolf\ credit\ benefit\ \&\ rewards|footgolf\ credit\ benefits\ \&\ rewards|footgolf\ credit\ benefit\ \+\ rewards|footgolf\ credit\ benefits\ \+\ rewards|footgolf\ credit\ benefit\ \&\ savings|footgolf\ credit\ benefits\ \&\ savings|footgolf\ credit\ benefit\ \+\ savings|footgolf\ credit\ benefits\ \+\ savings|footgolf\ credit\ benefit\ \&\ discounts|footgolf\ credit\ benefits\ \&\ discounts|footgolf\ credit\ benefit\ \+\ discounts|footgolf\ credit\ benefits\ \+\ discounts|‹footgolf\ credit\ benefit›|‹footgolf\ credit\ benefits›|„footgolf\ credit\ benefit“|„footgolf\ credit\ benefits“|〈footgolf\ credit\ benefit〉|〈footgolf\ credit\ benefits〉|​footgolf\ credit\ benefit|​footgolf\ credit\ benefits|footgolf\ credit\ benefit​|footgolf\ credit\ benefits​|⁠footgolf\ credit\ benefit|⁠footgolf\ credit\ benefits|footgolf\ credit\ benefit⁠|footgolf\ credit\ benefits⁠|﻿footgolf\ credit\ benefit|﻿footgolf\ credit\ benefits|footgolf\ credit\ benefit﻿|footgolf\ credit\ benefits﻿)[.!)]?$/.test(x));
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
