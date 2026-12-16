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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ program|hurdles\ voucher\ provided\ benefit|hurdles\ voucher\ allowance\ benefit|hurdles\ voucher\ stipend\ benefit|hurdles\ voucher\ coverage\ benefit|hurdles\ voucher\ perk\ benefit\ program|hurdles\ voucher\ access\ benefit\ program|hurdles\ voucher\ benefit\ provided|employee\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ program\ provided|hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ included|hurdles\ voucher\ benefit\ package|includes\ hurdles\ voucher\ benefit|free\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\-program|hurdles\-voucher\ benefit\-program|hurdles\ voucher\ benefit\ plan|hurdles\ voucher\ benefit\ offered|hurdles\ voucher\ benefits\ program|hurdles\ voucher\-benefit|hurdles\-voucher\ benefit|hurdles\-voucher\-benefit|hurdles\ voucher\-benefit\ program|hurdles\ voucher\ benefits\ package|employee\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefits\ included|hurdles\-voucher\ benefits|hurdles\ voucher\ benefits\ plan|hurdles\ voucher\ benefits\ offered|includes\ hurdles\ voucher\ benefits|free\ hurdles\ voucher\ benefits|a\ hurdles\ voucher\ benefit|the\ hurdles\ voucher\ benefit|\(hurdles\ voucher\ benefit\)|hurdles\ voucher\ benefit\?|hurdles\ voucher\ benefit:|hurdles–voucher\ benefit|a\ hurdles\ voucher\ benefits|the\ hurdles\ voucher\ benefits|free\ hurdles\ voucher\ benefits\ program|includes\ hurdles\ voucher\ benefit\ program|free\ hurdles\ voucher\ benefit\ program|hurdles\ voucher\ benefit\ available|hurdles\ voucher\ benefits\ available|our\ hurdles\ voucher\ benefit|with\ hurdles\ voucher\ benefit|hurdles\ voucher–benefit|hurdles\ voucher\ benefit\ for\ employees|hurdles\ voucher\ benefits\ for\ employees|hurdles\ voucher\ benefit\ for\ staff|hurdles\ voucher\ benefits\ for\ staff|hurdles\ voucher\ benefit\ for\ all\ staff|hurdles\ voucher\ benefits\ for\ all\ staff|hurdles—voucher\ benefit|hurdles\ voucher—benefit|hurdles—voucher\ benefits|hurdles\ voucher—benefits|hurdles–voucher\ benefits|hurdles\ voucher–benefits|hurdles\ voucher\-benefits|hurdles\-voucher\-benefits|hurdles\ voucher\-benefits\ program|hurdles\-voucher\ benefits\ program|hurdles\ voucher\ benefit\ for\ all\ employees|hurdles\ voucher\ benefits\ for\ all\ employees|hurdles\-voucher\ benefit\ program|hurdles\-voucher\ benefit\ plan|hurdles\-voucher\ benefits\ plan|hurdles\ voucher\ benefit\ programs|hurdles\ voucher\ benefits\ programs|hurdles\ voucher\ benefits\-program|hurdles–voucher\ benefit\ program|hurdles—voucher\ benefit\ program|a\ hurdles\ voucher\ benefit\ program|the\ hurdles\ voucher\ benefit\ program|a\ hurdles\ voucher\ benefits\ program|hurdles–voucher–benefit|hurdles–voucher–benefits|hurdles—voucher—benefit|hurdles\ voucher\ benefit\ for\ team|hurdles\ voucher\ benefits\ for\ team|hurdles\ voucher\ benefit\ for\ the\ team|hurdles\ voucher\ benefits\ for\ the\ team|including\ hurdles\ voucher\ benefit|including\ hurdles\ voucher\ benefits|includes\ a\ hurdles\ voucher\ benefit|includes\ the\ hurdles\ voucher\ benefit|including\ a\ hurdles\ voucher\ benefit|including\ the\ hurdles\ voucher\ benefit|your\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ packages|hurdles\ voucher\ benefit\ plans|hurdles\ voucher\ benefits\ packages|hurdles\ voucher\ benefits\ plans|hurdles\ voucher\ benefit\ for\ everyone|hurdles\ voucher\ benefits\ for\ everyone|hurdles\ voucher\ benefit\ for\ members|hurdles\ voucher\ benefit\ for\ workers|hurdles—voucher—benefits|hurdles\ voucher\ benefit\ for\ team\ members|hurdles\ voucher\ benefit\ for\ colleagues|hurdles\ voucher\ benefits\ for\ colleagues|hurdles\ voucher\ benefit\ for\ teammates|hurdles\ voucher\ benefits\ for\ teammates|hurdles\ voucher\ benefits\ for\ workers|hurdles\ voucher\ benefit\ for\ all\ workers|hurdles\ voucher\ benefit\ for\ personnel|hurdles\ voucher\ benefits\ for\ personnel|hurdles\ voucher\ benefits\ for\ all\ workers|hurdles\ voucher\ benefits\ for\ all\ members|hurdles\ voucher\ benefit\ for\ all\ members|hurdles\ voucher\ benefit\ program\ for\ employees|hurdles\ voucher\ benefits\ program\ for\ employees|hurdles\ voucher\ benefit\ plan\ for\ staff|hurdles\ voucher\ benefits\ plan\ for\ staff|hurdles\ voucher\ benefit\ program\ for\ staff|hurdles\ voucher\ benefit\ plan\ for\ employees|hurdles\ voucher\ benefits\ program\ for\ staff|hurdles\ voucher\ benefits\ plan\ for\ employees|hurdles\ voucher\ benefit\ for\ our\ staff|hurdles\ voucher\ benefits\ for\ our\ staff|hurdles\ voucher\ benefit\ for\ our\ team|hurdles\ voucher\ benefits\ for\ our\ team|hurdles\ voucher\ benefit\ for\ our\ employees|employee\ hurdles\ voucher\ benefit\ program|employee\ hurdles\ voucher\ benefits\ program|employee\ hurdles\ voucher\ benefit\ plan|employees\ hurdles\ voucher\ benefit\ program|staff\ hurdles\ voucher\ benefit\ program|monthly\ hurdles\ voucher\ benefit|monthly\ hurdles\ voucher\ benefits|monthly\ hurdles\ voucher\ benefit\ program|monthly\ hurdles\ voucher\ benefits\ program|monthly\ hurdles\ voucher\ benefit\ plan|monthly\ hurdles\ voucher\ benefits\ plan|free\ hurdles\ voucher\ benefit\ plan|free\ hurdles\ voucher\ benefits\ plan|hurdles\ voucher\ benefit\ plan\ provided|hurdles\ voucher\ benefits\ plan\ provided|hurdles\ voucher\ benefit\ package\ provided|our\ hurdles\ voucher\ benefits|hurdles\-voucher\ benefit\ for\ staff|hurdles\-voucher\ benefits\ for\ staff|hurdles\-voucher\ benefit\ for\ employees|hurdles\-voucher\ benefit\ for\ team|hurdles\-voucher\ benefit\ for\ all\ employees|hurdles\-voucher\ benefit\ for\ all\ staff|hurdles\ voucher\ benefit\ for\ contractors|hurdles\ voucher\ benefits\ for\ contractors|hurdles\ voucher\ benefit\ scheme|hurdles\ voucher\ benefits\ scheme|a\ hurdles\-voucher\-benefit|a\ hurdles\-voucher\ benefit|a\ hurdles\ voucher\-benefit|the\ hurdles\-voucher\-benefit|the\ hurdles\-voucher\ benefits|the\ hurdles\ voucher\-benefits|the\ hurdles\-voucher\-benefits|hurdles\-voucher\ benefits\ programs|hurdles\-voucher\-benefits\ programs|hurdles\ voucher\-benefits\ programs|annual\ hurdles\ voucher\ benefit|annual\ hurdles\ voucher\ benefits|annual\ hurdles\ voucher\ benefit\ program|annual\ hurdles\ voucher\ benefit\ plan|hurdles\ voucher\ benefit\ for\ interns|hurdles\ voucher\ benefits\ for\ interns|hurdles\ voucher\ benefit\ program\ for\ interns|generous\ hurdles\ voucher\ benefit|generous\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ for\ you|hurdles\ voucher\ benefits\ for\ you|with\ a\ hurdles\ voucher\ benefit|with\ a\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ program\ for\ team|hurdles\ voucher\ benefits\ program\ for\ team|hurdles\ voucher\ benefit\ plan\ for\ team|hurdles\ voucher\ benefits\ plan\ for\ team|hurdles\ voucher\ benefit\ program\ for\ the\ team|hurdles\ voucher\ benefit\ plan\ for\ the\ team|hurdles\ voucher\ benefit\ program\ for\ our\ team|hurdles\ voucher\ benefit\ plan\ for\ our\ team|hurdles\ voucher\ benefit\ package\ for\ team|hurdles\ voucher\ benefits\ package\ for\ team|hurdles\ voucher\ benefit\ programs\ for\ team|hurdles\ voucher\ benefit\ plans\ for\ team|hurdles\ voucher\ benefit\ for\ new\ hires|hurdles\ voucher\ benefits\ for\ new\ hires|hurdles\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hurdles\ voucher\ benefit|quarterly\ hurdles\ voucher\ benefits|quarterly\ hurdles\ voucher\ benefit\ program|quarterly\ hurdles\ voucher\ benefit\ plan|hurdles\ vouchers\ benefit|hurdles\ vouchers\ benefits|hurdles\ voucher\ benefit\ monthly|hurdles\ voucher\ benefits\ monthly|wellness\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\.\.\.|hurdles\ voucher\ benefit\ program\ for\ all\ employees|hurdles\ voucher\ benefit\ plan\ for\ all\ staff|hurdles\ voucher\ benefit\ package\ for\ employees|hurdles\ voucher\ benefit\ program\ for\ contractors|hurdles\ voucher\ benefit\ scheme\ for\ employees|hurdles\ voucher\ benefit\ for\ all\ team\ members|hurdles\ voucher\ benefit\ available\ for\ employees|hurdles\ voucher\ benefit\ included\ for\ staff|hurdles\ voucher\ benefit\ stipend|hurdles\ voucher\ benefit\ of\ \$100|hurdles\ voucher\ benefits\ program\ for\ all\ employees|hurdles\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurdles\ voucher\ benefit|free\ monthly\ hurdles\ voucher\ benefits|monthly\ free\ hurdles\ voucher\ benefit|free\ weekly\ hurdles\ voucher\ benefit|free\ annual\ hurdles\ voucher\ benefit|free\ quarterly\ hurdles\ voucher\ benefit|weekly\ hurdles\ voucher\ benefit|weekly\ hurdles\ voucher\ benefits|daily\ hurdles\ voucher\ benefit|daily\ hurdles\ voucher\ benefits|generous\ hurdles\ voucher\ benefit\ program|generous\ hurdles\ voucher\ benefits\ program|generous\ hurdles\ voucher\ benefit\ plan|generous\ hurdles\ voucher\ benefit\ package|monthly\ hurdles\ voucher\ benefit\ package|monthly\ hurdles\ voucher\ benefits\ package|annual\ hurdles\ voucher\ benefit\ package|quarterly\ hurdles\ voucher\ benefit\ package|weekly\ hurdles\ voucher\ benefit\ package|monthly\ hurdles\ voucher\ stipend\ benefit|hurdles\ voucher\ benefit\ entitlement|hurdles\ voucher\ benefits\ entitlement|hurdles\ voucher\ benefit\ offer|hurdles\ voucher\ benefits\ offer|hurdles\ voucher\ benefit\ perk|hurdles\ voucher\ benefits\ perk|hurdles\ voucher\ benefit\ available\ for\ staff|hurdles\ voucher\ benefit\ \(included\)|hurdles\ voucher\ benefits\ \(included\)|free\ hurdles\ voucher\ benefit\ for\ staff|free\ hurdles\ voucher\ benefits\ for\ staff|free\ hurdles\ voucher\ benefit\ for\ employees|free\ hurdles\ voucher\ benefits\ for\ employees|free\ hurdles\ voucher\ benefit\ for\ team|free\ hurdles\ voucher\ benefit\ for\ all\ staff|free\ hurdles\ voucher\ benefit\ for\ our\ staff|free\ hurdles\ voucher\ benefit\ for\ our\ team|our\ hurdles\ voucher\ benefit\ program|our\ hurdles\ voucher\ benefits\ program|our\ hurdles\ voucher\ benefit\ plan|our\ hurdles\ voucher\ benefits\ plan|our\ hurdles\ voucher\ benefit\ package|our\ hurdles\ voucher\ benefits\ package|your\ hurdles\ voucher\ benefit\ program|your\ hurdles\ voucher\ benefit\ plan|hurdles\ voucher\ benefit\ for\ remote\ staff|hurdles\ voucher\ benefits\ for\ remote\ staff|hurdles\ voucher\ benefit\ for\ remote\ employees|hurdles\ voucher\ benefits\ for\ remote\ employees|hurdles\ voucher\ benefit\ for\ remote\ team|hurdles\ voucher\ benefit\ for\ remote\ workers|hurdles\ voucher\ benefit\ for\ remote\ team\ members|remote\ hurdles\ voucher\ benefit|remote\ hurdles\ voucher\ benefits|remote\ hurdles\ voucher\ benefit\ program|hurdles\ voucher\ benefit\ for\ hybrid\ staff|hurdles\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ for\ on\-site\ staff|staff\ hurdles\ voucher\ benefit|staff\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ schemes|hurdles\ voucher\ benefits\ schemes|hurdles\ voucher\ benefit\ of\ \$50|hurdles\ voucher\ benefits\ of\ \$50|hurdles\ voucher\ benefit\ of\ \$25|hurdles\ voucher\ benefit\ of\ \$200|monthly\ free\ hurdles\ voucher\ benefits|free\ monthly\ hurdles\ voucher\ benefit\ program|with\ hurdles\ voucher\ benefits|with\ the\ hurdles\ voucher\ benefit|with\ the\ hurdles\ voucher\ benefits|our\ hurdles\ voucher\ benefit\ for\ staff|our\ hurdles\ voucher\ benefits\ for\ staff|our\ hurdles\ voucher\ benefit\ for\ employees|our\ hurdles\ voucher\ benefit\ for\ team|your\ hurdles\ voucher\ benefit\ for\ staff|hurdles\ voucher\ benefits\ provided|hurdles\ voucher\ benefit\ provided\ for\ staff|weekly\ hurdles\ voucher\ benefit\ program|weekly\ hurdles\ voucher\ benefits\ program|weekly\ hurdles\ voucher\ benefit\ plan|daily\ hurdles\ voucher\ benefit\ program|hurdles\ voucher\ benefit\ for\ part\-timers|hurdles\ voucher\ benefits\ for\ part\-timers|hurdles\ voucher\ benefit\ for\ part\-time\ staff|hurdles\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hurdles\ voucher\ benefit|complimentary\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ for\ vendors|hurdles\ voucher\ benefits\ for\ vendors|hurdles\ voucher\ benefit\ onsite|hurdles\ voucher\ benefits\ onsite|hurdles\ voucher\ benefit\ on\-site|hurdles\ voucher\ benefit\ for\ seasonal\ staff|hurdles\ voucher\ benefits\ for\ seasonal\ staff|hurdles\ voucher\ benefit\ for\ temporary\ staff|hurdles\ voucher\ benefits\ for\ temporary\ staff|hurdles\ voucher\ benefit\ for\ contract\ staff|hurdles\ voucher\ benefits\ for\ contract\ staff|hurdles\ voucher\ benefits\ for\ on\-site\ staff|hurdles\ voucher\ benefits\ for\ on\-site\ employees|hurdles\ voucher\ benefits\ for\ hybrid\ staff|hurdles\ voucher\ benefits\ for\ hybrid\ employees|hurdles\ voucher\ benefit\ for\ hybrid\ team|hurdles\ voucher\ benefits\ for\ hybrid\ team|hurdles\ voucher\ benefits\ for\ remote\ workers|hurdles\ voucher\ benefit\ for\ on\-site\ team|hurdles\ voucher\ benefits\ for\ on\-site\ team|hurdles\ voucher\ benefit\ for\ on\-site\ workers|hurdles\ voucher\ benefits\ for\ on\-site\ workers|hurdles\ voucher\ benefit\ included\ for\ everyone|hurdles\ voucher\ benefits\ included\ for\ everyone|hurdles\ voucher\ benefit\ \(free\)|hurdles\ voucher\ benefits\ \(free\)|hurdles\ voucher\ benefit\ for\ seasonal\ employees|hurdles\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hurdles\ voucher\ benefit|temporary\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ for\ seasonal\ workers|hurdles\ voucher\ benefits\ for\ seasonal\ workers|hurdles\ voucher\ benefit\ for\ contract\ workers|hurdles\ voucher\ benefits\ for\ contract\ workers|hurdles\ voucher\ benefit\ for\ hybrid\ workers|hurdles\ voucher\ benefits\ for\ hybrid\ workers|hurdles\ voucher\ benefit\ options|hurdles\ voucher\ benefits\ options|hurdles\ voucher\ benefit\ option|hurdles\ voucher\ benefit\ for\ volunteers|hurdles\ voucher\ benefits\ for\ volunteers|hurdles\ voucher\ benefits\?|hurdles\ voucher\ benefits:|hurdles\ voucher\ benefits\.|hurdles\ voucher\ benefits!|hurdles\ voucher\ benefits\)|hurdles\ voucher\ benefit\ included\ for\ all|employees\ hurdles\ voucher\ benefit|employees\ hurdles\ voucher\ benefits|a\ hurdles\ voucher\ benefit\ for\ employees|a\ hurdles\ voucher\ benefit\ for\ staff|the\ hurdles\ voucher\ benefit\ for\ employees|the\ hurdles\ voucher\ benefit\ for\ staff|hurdles\ voucher\ benefit\ for\ the\ whole\ team|hurdles\ voucher\ benefits\ for\ the\ whole\ team|hurdles\ voucher\ benefit\ for\ everybody|hurdles\ voucher\ benefits\ for\ everybody|paid\ hurdles\ voucher\ benefit|paid\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ reimbursement|hurdles\ voucher\ benefits\ reimbursement|hurdles\ voucher\ benefit\ for\ new\ staff|hurdles\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hurdles\ voucher\ benefit|includes\ generous\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ for\ new\ employees|hurdles\ voucher\ benefits\ for\ new\ employees|hurdles\ voucher\ benefit\ for\ all|hurdles\ voucher\ benefits\ for\ all|hurdles\ voucher\ benefit\ for\ the\ staff|hurdles\ voucher\ benefits\ for\ the\ staff|hurdles\ voucher\ benefit\ for\ the\ employees|hurdles\ voucher\ benefits\ for\ the\ employees|hurdles\ voucher\ benefit\ for\ people|hurdles\ voucher\ benefits\ for\ people|hurdles\ voucher\ benefit\ for\ the\ office|hurdles\ voucher\ benefits\ for\ the\ office|offers\ hurdles\ voucher\ benefit|offers\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ at\ no\ cost|hurdles\ voucher\ benefits\ at\ no\ cost|hurdles\ voucher\ benefit\ annually|hurdles\ voucher\ benefits\ annually|hurdles\ voucher\ benefit\ yearly|hurdles\ voucher\ benefits\ yearly|hurdles\ voucher\ benefit\ for\ staff\ members|hurdles\ voucher\ benefits\ for\ staff\ members|hurdles\ voucher\ benefit\ of\ \$75|hurdles\ voucher\ benefit\ of\ \$150|hurdles\ voucher\ benefit\ of\ \$1000|yearly\ hurdles\ voucher\ benefit|yearly\ hurdles\ voucher\ benefits|we\ offer\ a\ hurdles\ voucher\ benefit|we\ offer\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ applies|hurdles\ voucher\ benefits\ apply|hurdles\ voucher\ benefit\ eligibility|hurdles\ voucher\ benefits\ eligibility|hurdles\ voucher\ benefit\ for\ freelancers|hurdles\ voucher\ benefits\ for\ freelancers|hurdles\ voucher\ benefit\ for\ gig\ workers|hurdles\ voucher\ benefit\ for\ shift\ workers|hurdles\ voucher\ benefit\ for\ night\ staff|hurdles\ voucher\ benefit\ for\ weekend\ staff|hurdles\ voucher\ benefit\ for\ hourly\ staff|hurdles\ voucher\ benefit\ for\ managers|hurdles\ voucher\ benefit\ for\ directors|hurdles\ voucher\ benefit\ for\ drivers|hurdles\ voucher\ benefit\ for\ nurses|hurdles\ voucher\ benefit\ for\ trainees|hurdles\ voucher\ benefit\ for\ part\-time\ workers|hurdles\ voucher\ benefits\ for\ part\-time\ workers|hurdles\ voucher\ benefit\ for\ full\-time\ workers|hurdles\ voucher\ benefits\ for\ full\-time\ workers|hurdles\ voucher\ benefit\ for\ our\ contractors|hurdles\ voucher\ benefits\ for\ our\ contractors|hurdles\ voucher\ benefit\ of\ \$250|hurdles\ voucher\ benefit\ of\ \$300|hurdles\ voucher\ benefit\ worth\ \$100|hurdles\ voucher\ benefit\ worth\ \$500|hurdles\ voucher\ benefit\ up\ to\ \$100|hurdles\ voucher\ benefits\ up\ to\ \$100|hurdles\ voucher\ benefit\ \(monthly\)|hurdles\ voucher\ benefits\ \(monthly\)|hurdles\ voucher\ benefit\ \(remote\)|hurdles\ voucher\ benefit\ \(for\ employees\)|hurdles\ voucher\ benefit\ subsidy|hurdles\ voucher\ benefit\ discount|hurdles\ voucher\ benefit\ voucher|subsidized\ hurdles\ voucher\ benefit|subsidized\ hurdles\ voucher\ benefits|company\ hurdles\ voucher\ benefit|company\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ –\ program|hurdles\ voucher\ benefit\ –\ included|hurdles\ voucher\ benefit!!|hurdles\ voucher\ benefits!!|hurdles\ voucher\ benefit!\?|hurdles\ voucher\ benefit\ for\ students|hurdles\ voucher\ benefits\ for\ students|hurdles\ voucher\ benefit\ for\ learners|hurdles\ voucher\ benefits\ for\ learners|hurdles\ voucher\ benefit\ for\ pupils|hurdles\ voucher\ benefit\ for\ teachers|hurdles\ voucher\ benefit\ for\ parents|hurdles\ voucher\ benefit\ for\ graduates|hurdles\ voucher\ benefit\ for\ alumni|hurdles\ voucher\ benefit\ for\ a\ student|student\ hurdles\ voucher\ benefit|student\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ credit|hurdles\ voucher\ benefits\ credit|hurdles\ voucher\ benefit\ credits|hurdles\ voucher\ benefit\ worth\ \$250|hurdles\ voucher\ benefits\ worth\ \$250|hurdles\ voucher\ benefit\ worth\ \$50|hurdles\ voucher\ benefit\ worth\ \$200|hurdles\ voucher\ benefit\ worth\ \$75|hurdles\ voucher\ benefit\ worth\ \$150|hurdles\ voucher\ benefit\ of\ \$500|hurdles\ voucher\ benefits\ of\ \$500|hurdles\ voucher\ benefit\ up\ to\ \$250|hurdles\ voucher\ benefits\ up\ to\ \$250|hurdles\ voucher\ benefit\ allowance|hurdles\ voucher\ benefits\ allowance|hurdles\ voucher\ benefit\ cashback|hurdles\ voucher\ benefit\ rebate|hurdles\ voucher\ benefit\ refund|hurdles\ voucher\ benefit\-programs|hurdles\ voucher\ benefits\-programs|hurdles\ voucher\ benefit\-plans|hurdles\ voucher\ benefit\-packages|hurdles\ voucher\ benefit–program|hurdles\ voucher\ benefit–programs|hurdles\ voucher\ benefit–plan|hurdles\ voucher\ benefit–plans|hurdles\ voucher\ benefit–package|hurdles\ voucher\ benefit–packages|hurdles\ voucher\ benefits–program|hurdles\ voucher\ benefits–programs|hurdles\ voucher\ benefit—program|hurdles\ voucher\ benefit—programs|hurdles\ voucher\ benefit—plan|hurdles\ voucher\ benefit—package|hurdles\ voucher\ benefit\ \(staff\)|hurdles\ voucher\ benefits\ \(staff\)|hurdles\ voucher\ benefit\ \(employees\)|hurdles\ voucher\ benefit\ \(team\)|hurdles\ voucher\ benefit\ \(all\ staff\)|hurdles\ voucher\ benefit\ \(everyone\)|hurdles\ voucher\ benefit\ \(for\ staff\)|no\ hurdles\ voucher\ benefit|no\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ policy|hurdles\ voucher\ benefits\ policy|hurdles\ voucher\ benefit\ policies|hurdles\ voucher\ benefits–plan|hurdles\ voucher\ benefits–plans|hurdles\ voucher\ benefits–package|hurdles\ voucher\ benefits–packages|hurdles\ voucher\ benefits—program|hurdles\ voucher\ benefits—programs|hurdles\ voucher\ benefits—plan|hurdles\ voucher\ benefits—plans|hurdles\ voucher\ benefits—package|hurdles\ voucher\ benefits—packages|hurdles\ voucher\ benefit—plans|hurdles\ voucher\ benefit—packages|hurdles\ voucher\ benefit\-perk|hurdles\ voucher\ benefit\-perks|hurdles\ voucher\ benefits\-perk|hurdles\ voucher\ benefit\-scheme|hurdles\ voucher\ benefit\-schemes|hurdles\ voucher\ benefit\-option|hurdles\ voucher\ benefit\-options|hurdles\ voucher\ benefit\-policy|hurdles\ voucher\ benefit\-policies|hurdles\ voucher\ benefit\-entitlement|hurdles\ voucher\ benefit\-reimbursement|hurdles\ voucher\ benefit\-stipend|hurdles\ voucher\ benefit\-allowance|a\ hurdles\ voucher\ benefit\ plan|a\ hurdles\ voucher\ benefit\ plans|a\ hurdles\ voucher\ benefit\ package|a\ hurdles\ voucher\ benefit\ packages|a\ hurdles\ voucher\ benefits\ plan|a\ hurdles\ voucher\ benefits\ package|a\ hurdles\ voucher\ benefit\ perk|a\ hurdles\ voucher\ benefit\ scheme|a\ hurdles\ voucher\ benefit\ policy|the\ hurdles\ voucher\ benefit\ plan|the\ hurdles\ voucher\ benefit\ package|the\ hurdles\ voucher\ benefits\ plan|the\ hurdles\ voucher\ benefits\ package|the\ hurdles\ voucher\ benefit\ perk|the\ hurdles\ voucher\ benefit\ scheme|hurdles\ voucher\ benefit\ today|hurdles\ voucher\ benefits\ today|hurdles\ voucher\ benefit\ now|hurdles\ voucher\ benefits\ now|hurdles\ voucher\ benefit\ plan\ today|hurdles\ voucher\ benefit\ program\ today|hurdles\ voucher\ benefit\ of\ \$400|hurdles\ voucher\ benefits\ of\ \$400|hurdles\ voucher\ benefit\ worth\ \$400|hurdles\ voucher\ benefits\ worth\ \$400|hurdles\ voucher\ benefit\ up\ to\ \$400|hurdles\ voucher\ benefits\ up\ to\ \$400|hurdles\ voucher\ benefit\ of\ \$600|hurdles\ voucher\ benefits\ of\ \$600|hurdles\ voucher\ benefit\ worth\ \$600|hurdles\ voucher\ benefits\ worth\ \$600|hurdles\ voucher\ benefit\ up\ to\ \$600|hurdles\ voucher\ benefits\ up\ to\ \$600|hurdles\ voucher\ benefit\ of\ \$800|hurdles\ voucher\ benefits\ of\ \$800|hurdles\ voucher\ benefit\ worth\ \$800|hurdles\ voucher\ benefits\ worth\ \$800|hurdles\ voucher\ benefit\ up\ to\ \$800|hurdles\ voucher\ benefits\ up\ to\ \$800|hurdles\ voucher\ benefit\ for\ dads|hurdles\ voucher\ benefits\ for\ dads|hurdles\ voucher\ benefit\ for\ fathers|hurdles\ voucher\ benefits\ for\ fathers|hurdles\ voucher\ benefits\ for\ parents|hurdles\ voucher\ benefit\ for\ crew|hurdles\ voucher\ benefits\ for\ crew|hurdles\ voucher\ benefit\ for\ aides|hurdles\ voucher\ benefits\ for\ aides|hurdles\ voucher\ benefit\ for\ temps|hurdles\ voucher\ benefits\ for\ temps|hurdles\ voucher\ benefit\ for\ helpers|hurdles\ voucher\ benefits\ for\ helpers|hurdles\ voucher\ benefit\ for\ apprentices|hurdles\ voucher\ benefits\ for\ apprentices|hurdles\ voucher\ benefit\ for\ applicants|hurdles\ voucher\ benefits\ for\ applicants|hurdles\ voucher\ benefit\ for\ candidates|hurdles\ voucher\ benefits\ for\ candidates|hurdles\ voucher\ benefit\ for\ executives|hurdles\ voucher\ benefits\ for\ executives|hurdles\ voucher\ benefit\ bonus|hurdles\ voucher\ benefits\ bonus|hurdles\ voucher\ benefit\ grant|hurdles\ voucher\ benefits\ grant|hurdles\ voucher\ benefit\ points|hurdles\ voucher\ benefits\ points|hurdles\ voucher\ benefit\ reward|hurdles\ voucher\ benefits\ reward|hurdles\ voucher\ benefit\ coverage|hurdles\ voucher\ benefits\ coverage|hurdles\ voucher\ benefit\ fund|hurdles\ voucher\ benefits\ fund|hurdles\ voucher\ benefit\ support|hurdles\ voucher\ benefits\ support|additional\ hurdles\ voucher\ benefit|additional\ hurdles\ voucher\ benefits|extra\ hurdles\ voucher\ benefit|extra\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ \$400|hurdles\ voucher\ benefits\ \$400|hurdles\ voucher\ benefit\ \$600|hurdles\ voucher\ benefits\ \$600|hurdles\ voucher\ benefit\ \$800|hurdles\ voucher\ benefits\ \$800|hurdles\ voucher\ benefit\ \$900|hurdles\ voucher\ benefits\ \$900|hurdles\ voucher\ benefit\ of\ \$900|hurdles\ voucher\ benefits\ of\ \$900|hurdles\ voucher\ benefit\ worth\ \$900|hurdles\ voucher\ benefits\ worth\ \$900|hurdles\ voucher\ benefit\ up\ to\ \$900|hurdles\ voucher\ benefits\ up\ to\ \$900|hurdles\ voucher\ benefit\ for\ moms|hurdles\ voucher\ benefits\ for\ moms|hurdles\ voucher\ benefit\ for\ mothers|hurdles\ voucher\ benefits\ for\ mothers|hurdles\ voucher\ benefit\ for\ kids|hurdles\ voucher\ benefits\ for\ kids|hurdles\ voucher\ benefit\ for\ children|hurdles\ voucher\ benefits\ for\ children|hurdles\ voucher\ benefit\ for\ seniors|hurdles\ voucher\ benefits\ for\ seniors|hurdles\ voucher\ benefit\ for\ retirees|hurdles\ voucher\ benefits\ for\ retirees|hurdles\ voucher\ benefit\ for\ veterans|hurdles\ voucher\ benefits\ for\ veterans|hurdles\ voucher\ benefit\ for\ spouses|hurdles\ voucher\ benefits\ for\ spouses|hurdles\ voucher\ benefit\ for\ partners|hurdles\ voucher\ benefits\ for\ partners|hurdles\ voucher\ benefit\ for\ families|hurdles\ voucher\ benefits\ for\ families|hurdles\ voucher\ benefit\ for\ dependents|hurdles\ voucher\ benefits\ for\ dependents|hurdles\ voucher\ benefit\ card|hurdles\ voucher\ benefits\ card|hurdles\ voucher\ benefit\ pass|hurdles\ voucher\ benefits\ pass|hurdles\ voucher\ benefit\ access|hurdles\ voucher\ benefits\ access|hurdles\ voucher\ benefit\ entry|hurdles\ voucher\ benefits\ entry|hurdles\ voucher\ benefit\ \$1000|hurdles\ voucher\ benefits\ \$1000|hurdles\ voucher\ benefit\ worth\ \$1000|hurdles\ voucher\ benefits\ worth\ \$1000|hurdles\ voucher\ benefit\ up\ to\ \$1000|hurdles\ voucher\ benefits\ up\ to\ \$1000|hurdles\ voucher\ benefit\ \$125|hurdles\ voucher\ benefits\ \$125|hurdles\ voucher\ benefit\ \$175|hurdles\ voucher\ benefits\ \$175|hurdles\ voucher\ benefit\ for\ grandparents|hurdles\ voucher\ benefits\ for\ grandparents|hurdles\ voucher\ benefit\ for\ toddlers|hurdles\ voucher\ benefits\ for\ toddlers|hurdles\ voucher\ benefit\ for\ infants|hurdles\ voucher\ benefits\ for\ infants|hurdles\ voucher\ benefit\ for\ babies|hurdles\ voucher\ benefits\ for\ babies|hurdles\ voucher\ benefit\ for\ teens|hurdles\ voucher\ benefits\ for\ teens|hurdles\ voucher\ benefit\ for\ teenagers|hurdles\ voucher\ benefits\ for\ teenagers|hurdles\ voucher\ benefit\ for\ adults|hurdles\ voucher\ benefits\ for\ adults|hurdles\ voucher\ benefit\ for\ women|hurdles\ voucher\ benefits\ for\ women|hurdles\ voucher\ benefit\ for\ men|hurdles\ voucher\ benefits\ for\ men|hurdles\ voucher\ benefit\ for\ girls|hurdles\ voucher\ benefits\ for\ girls|hurdles\ voucher\ benefit\ for\ boys|hurdles\ voucher\ benefits\ for\ boys|hurdles\ voucher\ benefit\ ticket|hurdles\ voucher\ benefits\ ticket|hurdles\ voucher\ benefits\ voucher|hurdles\ voucher\ benefit\ membership|hurdles\ voucher\ benefits\ membership|hurdles\ voucher\ benefit\ subscription|hurdles\ voucher\ benefits\ subscription|hurdles\ voucher\ benefit\ \$1500|hurdles\ voucher\ benefits\ \$1500|hurdles\ voucher\ benefit\ worth\ \$1500|hurdles\ voucher\ benefits\ worth\ \$1500|hurdles\ voucher\ benefit\ up\ to\ \$1500|hurdles\ voucher\ benefits\ up\ to\ \$1500|hurdles\ voucher\ benefit\ \$225|hurdles\ voucher\ benefits\ \$225|hurdles\ voucher\ benefit\ \$275|hurdles\ voucher\ benefits\ \$275|hurdles\ voucher\ benefit\ is\ included|hurdles\ voucher\ benefits\ are\ included|hurdles\ voucher\ benefit\ is\ provided|hurdles\ voucher\ benefits\ are\ provided|hurdles\ voucher\ benefit\ \-\ included|hurdles\ voucher\ benefits\ \-\ included|hurdles\ voucher\ benefit\ \-\ provided|hurdles\ voucher\ benefits\ \-\ provided|a\ monthly\ hurdles\ voucher\ benefit|a\ monthly\ hurdles\ voucher\ benefits|the\ monthly\ hurdles\ voucher\ benefit|hurdles\ voucher\ benefit\ per\ month|hurdles\ voucher\ benefits\ per\ month|hurdles\ voucher\ benefit\ per\ year|hurdles\ voucher\ benefits\ per\ year|hurdles\ voucher\ benefit\ \(worth\ \$100\)|hurdles\ voucher\ benefits\ \(worth\ \$100\)|hurdles\ voucher\ benefit\ \&\ more|hurdles\ voucher\ benefits\ \&\ more|hurdles\ voucher\ benefit\ from\ day\ one|hurdles\ voucher\ benefits\ from\ day\ one|hurdles\ voucher\ benefit\ for\ every\ employee|hurdles\ voucher\ benefits\ for\ every\ employee|hurdles\ voucher\ benefit\ for\ each\ employee|hurdles\ voucher\ benefits\ for\ each\ employee|hurdles\ voucher\ benefit\ for\ every\ worker|hurdles\ voucher\ benefits\ for\ every\ worker|hurdles\ voucher\ benefit\ for\ each\ worker|hurdles\ voucher\ benefits\ for\ each\ worker|hurdles\ voucher\ benefit\ for\ employee|hurdles\ voucher\ benefits\ for\ employee|hurdles\ voucher\ benefit\ for\ worker|hurdles\ voucher\ benefits\ for\ worker|hurdles\ voucher\ benefit\ for\ all\ the\ staff|hurdles\ voucher\ benefits\ for\ all\ the\ staff|hurdles\ voucher\ benefit\ for\ all\ the\ employees|hurdles\ voucher\ benefits\ for\ all\ the\ employees|hurdles\ voucher\ benefit\ perks|hurdles\ voucher\ benefits\ perks|hurdles\ voucher\ benefit\ weekly|hurdles\ voucher\ benefits\ weekly|hurdles\ voucher\ benefit\ \$700|hurdles\ voucher\ benefits\ \$700|hurdles\ voucher\ benefit\ \$500|hurdles\ voucher\ benefits\ \$500|hurdles\ voucher\ benefit\ worth\ \$950|hurdles\ voucher\ benefits\ worth\ \$950|hurdles\ voucher\ benefit\ worth\ \$700|hurdles\ voucher\ benefits\ worth\ \$700|hurdles\ voucher\ benefit\ up\ to\ \$700|hurdles\ voucher\ benefits\ up\ to\ \$700|hurdles\ voucher\ benefit\ for\ sons|hurdles\ voucher\ benefits\ for\ sons|hurdles\ voucher\ benefit\ for\ daughters|hurdles\ voucher\ benefits\ for\ daughters|hurdles\ voucher\ benefit\ for\ siblings|hurdles\ voucher\ benefits\ for\ siblings|hurdles\ voucher\ benefit\ for\ brothers|hurdles\ voucher\ benefits\ for\ brothers|hurdles\ voucher\ benefit\ for\ sisters|hurdles\ voucher\ benefits\ for\ sisters|hurdles\ voucher\ benefit\ for\ husbands|hurdles\ voucher\ benefits\ for\ husbands|hurdles\ voucher\ benefit\ for\ wives|hurdles\ voucher\ benefits\ for\ wives|hurdles\ voucher\ benefit\ for\ grandchildren|hurdles\ voucher\ benefits\ for\ grandchildren|hurdles\ voucher\ benefit\ for\ nieces|hurdles\ voucher\ benefits\ for\ nieces|hurdles\ voucher\ benefit\ for\ nephews|hurdles\ voucher\ benefits\ for\ nephews|hurdles\ voucher\ benefit\ for\ uncles|hurdles\ voucher\ benefits\ for\ uncles|hurdles\ voucher\ benefit\ for\ aunts|hurdles\ voucher\ benefits\ for\ aunts|hurdles\ voucher\ benefit\ for\ cousins|hurdles\ voucher\ benefits\ for\ cousins|hurdles\ voucher\ benefit\ wallet|hurdles\ voucher\ benefits\ wallet|hurdles\ voucher\ benefit\ gift|hurdles\ voucher\ benefits\ gift|hurdles\ voucher\ benefit\ coupon|hurdles\ voucher\ benefits\ coupon|hurdles\ voucher\ benefit\ deal|hurdles\ voucher\ benefits\ deal|hurdles\ voucher\ benefit\ credit\ card|hurdles\ voucher\ benefits\ credit\ card|hurdles\ voucher\ benefit\ gift\ card|hurdles\ voucher\ benefits\ gift\ card|hurdles\ voucher\ benefit\ \$2000|hurdles\ voucher\ benefits\ \$2000|hurdles\ voucher\ benefit\ worth\ \$2000|hurdles\ voucher\ benefits\ worth\ \$2000|hurdles\ voucher\ benefit\ up\ to\ \$2000|hurdles\ voucher\ benefits\ up\ to\ \$2000|hurdles\ voucher\ benefit\ \$325|hurdles\ voucher\ benefits\ \$325|hurdles\ voucher\ benefit\ \$375|hurdles\ voucher\ benefits\ \$375|hurdles\ voucher\ benefit…|hurdles\ voucher\ benefits…|hurdles\ voucher\ benefit\ …|hurdles\ voucher\ benefits\ …|hurdles\ voucher\ benefit\-|hurdles\ voucher\ benefits\-|hurdles\ voucher\ benefit\ \-|hurdles\ voucher\ benefits\ \-|hurdles\ voucher\ benefit–|hurdles\ voucher\ benefits–|hurdles\ voucher\ benefit—|hurdles\ voucher\ benefits—|hurdles\ voucher\ benefit\ wallet\ for\ employees|hurdles\ voucher\ benefits\ wallet\ for\ employees|hurdles\ voucher\ benefit\ wallet\ for\ staff|hurdles\ voucher\ benefits\ wallet\ for\ staff|hurdles\ voucher\ benefit\ for\ in\-laws|hurdles\ voucher\ benefits\ for\ in\-laws|hurdles\ voucher\ benefit\ for\ stepchildren|hurdles\ voucher\ benefits\ for\ stepchildren|hurdles\ voucher\ benefit\ for\ stepkids|hurdles\ voucher\ benefits\ for\ stepkids|hurdles\ voucher\ benefit\ for\ foster\ children|hurdles\ voucher\ benefits\ for\ foster\ children|hurdles\ voucher\ benefit\ for\ adopted\ children|hurdles\ voucher\ benefits\ for\ adopted\ children|hurdles\ voucher\ benefit\ for\ godchildren|hurdles\ voucher\ benefits\ for\ godchildren|hurdles\ voucher\ benefit\ for\ grandsons|hurdles\ voucher\ benefits\ for\ grandsons|hurdles\ voucher\ benefit\ for\ granddaughters|hurdles\ voucher\ benefits\ for\ granddaughters|hurdles\ voucher\ benefit\ for\ great\-grandchildren|hurdles\ voucher\ benefits\ for\ great\-grandchildren|hurdles\ voucher\ benefit\ for\ parents\-in\-law|hurdles\ voucher\ benefits\ for\ parents\-in\-law|hurdles\ voucher\ benefit\ for\ mothers\-in\-law|hurdles\ voucher\ benefits\ for\ mothers\-in\-law|hurdles\ voucher\ benefit\ for\ fathers\-in\-law|hurdles\ voucher\ benefits\ for\ fathers\-in\-law|hurdles\ voucher\ benefit\ for\ sisters\-in\-law|hurdles\ voucher\ benefits\ for\ sisters\-in\-law|hurdles\ voucher\ benefit\ for\ brothers\-in\-law|hurdles\ voucher\ benefits\ for\ brothers\-in\-law|hurdles\ voucher\ benefit\ check|hurdles\ voucher\ benefits\ check|hurdles\ voucher\ benefit\ payout|hurdles\ voucher\ benefits\ payout|hurdles\ voucher\ benefit\ app|hurdles\ voucher\ benefits\ app|hurdles\ voucher\ benefit\ portal|hurdles\ voucher\ benefits\ portal|hurdles\ voucher\ benefit\ account|hurdles\ voucher\ benefits\ account|hurdles\ voucher\ benefit\ balance|hurdles\ voucher\ benefits\ balance|hurdles\ voucher\ benefit\ \$2500|hurdles\ voucher\ benefits\ \$2500|hurdles\ voucher\ benefit\ worth\ \$2500|hurdles\ voucher\ benefits\ worth\ \$2500|hurdles\ voucher\ benefit\ up\ to\ \$2500|hurdles\ voucher\ benefits\ up\ to\ \$2500|hurdles\ voucher\ benefit\ \$100|hurdles\ voucher\ benefits\ \$100|hurdles\ voucher\ benefit\ \$425|hurdles\ voucher\ benefits\ \$425|hurdles\ voucher\ benefit\ \$475|hurdles\ voucher\ benefits\ \$475|hurdles\ voucher\ benefit\ each\ month|hurdles\ voucher\ benefits\ each\ month|hurdles\ voucher\ benefit\ every\ month|hurdles\ voucher\ benefits\ every\ month|hurdles\ voucher\ benefit\ each\ year|hurdles\ voucher\ benefits\ each\ year|hurdles\ voucher\ benefit\ every\ year|hurdles\ voucher\ benefits\ every\ year|hurdles\ voucher\ benefit\ each\ week|hurdles\ voucher\ benefits\ each\ week|hurdles\ voucher\ benefit\ every\ week|hurdles\ voucher\ benefits\ every\ week|hurdles\ voucher\ benefit\ each\ day|hurdles\ voucher\ benefits\ each\ day|hurdles\ voucher\ benefit\ every\ day|hurdles\ voucher\ benefits\ every\ day|hurdles\ voucher\ benefit\ per\ week|hurdles\ voucher\ benefits\ per\ week|hurdles\ voucher\ benefit\ per\ day|hurdles\ voucher\ benefits\ per\ day|hurdles\ voucher\ benefit;|hurdles\ voucher\ benefits;|hurdles\ voucher\ benefit,|hurdles\ voucher\ benefits,|hurdles\ voucher\ benefit\ check\ for\ employees|hurdles\ voucher\ benefits\ check\ for\ employees|hurdles\ voucher\ benefit\ account\ for\ staff|hurdles\ voucher\ benefits\ account\ for\ staff|free\ hurdles\ voucher\ benefits\ for\ all\ staff|free\ hurdles\ voucher\ benefit\ for\ all\ employees|free\ hurdles\ voucher\ benefits\ for\ all\ employees|free\ hurdles\ voucher\ benefits\ for\ team|free\ hurdles\ voucher\ benefit\ for\ volunteers|free\ hurdles\ voucher\ benefits\ for\ volunteers|free\ hurdles\ voucher\ benefit\ for\ workers|free\ hurdles\ voucher\ benefits\ for\ workers|free\ hurdles\ voucher\ benefit\ for\ everyone|free\ hurdles\ voucher\ benefits\ for\ everyone|free\ hurdles\ voucher\ benefit\ for\ team\ members|free\ hurdles\ voucher\ benefits\ for\ team\ members|free\ hurdles\ voucher\ benefit\ for\ colleagues|free\ hurdles\ voucher\ benefits\ for\ colleagues|includes\ hurdles\ voucher\ benefit\ for\ staff|includes\ hurdles\ voucher\ benefits\ for\ staff|includes\ hurdles\ voucher\ benefit\ for\ employees|includes\ hurdles\ voucher\ benefits\ for\ employees|includes\ hurdles\ voucher\ benefit\ for\ all\ staff|includes\ hurdles\ voucher\ benefits\ for\ all\ staff|includes\ hurdles\ voucher\ benefit\ for\ all\ employees|includes\ hurdles\ voucher\ benefits\ for\ all\ employees|includes\ hurdles\ voucher\ benefit\ for\ team|includes\ hurdles\ voucher\ benefits\ for\ team|includes\ hurdles\ voucher\ benefit\ for\ volunteers|includes\ hurdles\ voucher\ benefits\ for\ volunteers|includes\ hurdles\ voucher\ benefit\ for\ workers|includes\ hurdles\ voucher\ benefits\ for\ workers|includes\ hurdles\ voucher\ benefit\ for\ everyone|includes\ hurdles\ voucher\ benefits\ for\ everyone|includes\ hurdles\ voucher\ benefit\ for\ team\ members|includes\ hurdles\ voucher\ benefits\ for\ team\ members|includes\ hurdles\ voucher\ benefit\ for\ colleagues|includes\ hurdles\ voucher\ benefits\ for\ colleagues|with\ hurdles\ voucher\ benefit\ for\ staff|with\ hurdles\ voucher\ benefits\ for\ staff|with\ hurdles\ voucher\ benefit\ for\ employees|with\ hurdles\ voucher\ benefits\ for\ employees|with\ hurdles\ voucher\ benefit\ for\ all\ staff|with\ hurdles\ voucher\ benefits\ for\ all\ staff|with\ hurdles\ voucher\ benefit\ for\ all\ employees|with\ hurdles\ voucher\ benefits\ for\ all\ employees|with\ hurdles\ voucher\ benefit\ for\ team|with\ hurdles\ voucher\ benefits\ for\ team|with\ hurdles\ voucher\ benefit\ for\ volunteers|with\ hurdles\ voucher\ benefits\ for\ volunteers|with\ hurdles\ voucher\ benefit\ for\ workers|with\ hurdles\ voucher\ benefits\ for\ workers|with\ hurdles\ voucher\ benefit\ for\ everyone|with\ hurdles\ voucher\ benefits\ for\ everyone|with\ hurdles\ voucher\ benefit\ for\ team\ members|with\ hurdles\ voucher\ benefits\ for\ team\ members|with\ hurdles\ voucher\ benefit\ for\ colleagues|with\ hurdles\ voucher\ benefits\ for\ colleagues|our\ hurdles\ voucher\ benefits\ for\ employees|our\ hurdles\ voucher\ benefit\ for\ all\ staff|our\ hurdles\ voucher\ benefits\ for\ all\ staff|our\ hurdles\ voucher\ benefit\ for\ all\ employees|our\ hurdles\ voucher\ benefits\ for\ all\ employees|our\ hurdles\ voucher\ benefits\ for\ team|our\ hurdles\ voucher\ benefit\ for\ volunteers|our\ hurdles\ voucher\ benefits\ for\ volunteers|our\ hurdles\ voucher\ benefit\ for\ workers|our\ hurdles\ voucher\ benefits\ for\ workers|our\ hurdles\ voucher\ benefit\ for\ everyone|our\ hurdles\ voucher\ benefits\ for\ everyone|our\ hurdles\ voucher\ benefit\ for\ team\ members|our\ hurdles\ voucher\ benefits\ for\ team\ members|our\ hurdles\ voucher\ benefit\ for\ colleagues|our\ hurdles\ voucher\ benefits\ for\ colleagues|your\ hurdles\ voucher\ benefits\ for\ staff|your\ hurdles\ voucher\ benefit\ for\ employees|your\ hurdles\ voucher\ benefits\ for\ employees|your\ hurdles\ voucher\ benefit\ for\ all\ staff|your\ hurdles\ voucher\ benefits\ for\ all\ staff|your\ hurdles\ voucher\ benefit\ for\ all\ employees|your\ hurdles\ voucher\ benefits\ for\ all\ employees|your\ hurdles\ voucher\ benefit\ for\ team|your\ hurdles\ voucher\ benefits\ for\ team|your\ hurdles\ voucher\ benefit\ for\ volunteers|your\ hurdles\ voucher\ benefits\ for\ volunteers|your\ hurdles\ voucher\ benefit\ for\ workers|your\ hurdles\ voucher\ benefits\ for\ workers|your\ hurdles\ voucher\ benefit\ for\ everyone|your\ hurdles\ voucher\ benefits\ for\ everyone|your\ hurdles\ voucher\ benefit\ for\ team\ members|your\ hurdles\ voucher\ benefits\ for\ team\ members|your\ hurdles\ voucher\ benefit\ for\ colleagues|your\ hurdles\ voucher\ benefits\ for\ colleagues|hurdles\ voucher\ benefit\ for\ widows|hurdles\ voucher\ benefits\ for\ widows|hurdles\ voucher\ benefit\ for\ widowers|hurdles\ voucher\ benefits\ for\ widowers|hurdles\ voucher\ benefit\ for\ orphans|hurdles\ voucher\ benefits\ for\ orphans|hurdles\ voucher\ benefit\ for\ foster\ parents|hurdles\ voucher\ benefits\ for\ foster\ parents|hurdles\ voucher\ benefit\ for\ single\ parents|hurdles\ voucher\ benefits\ for\ single\ parents|hurdles\ voucher\ benefit\ for\ new\ parents|hurdles\ voucher\ benefits\ for\ new\ parents|hurdles\ voucher\ benefit\ for\ expecting\ mothers|hurdles\ voucher\ benefits\ for\ expecting\ mothers|hurdles\ voucher\ benefit\ for\ pregnant\ women|hurdles\ voucher\ benefits\ for\ pregnant\ women|hurdles\ voucher\ benefit\ helpline|hurdles\ voucher\ benefits\ helpline|hurdles\ voucher\ benefit\ hotline|hurdles\ voucher\ benefits\ hotline|hurdles\ voucher\ benefit\ center|hurdles\ voucher\ benefits\ center|hurdles\ voucher\ benefit\ centre|hurdles\ voucher\ benefits\ centre|hurdles\ voucher\ benefit\ office|hurdles\ voucher\ benefits\ office|hurdles\ voucher\ benefit\ desk|hurdles\ voucher\ benefits\ desk|hurdles\ voucher\ benefit\ line|hurdles\ voucher\ benefits\ line|hurdles\ voucher\ benefit\ \$3000|hurdles\ voucher\ benefits\ \$3000|hurdles\ voucher\ benefit\ worth\ \$3000|hurdles\ voucher\ benefits\ worth\ \$3000|hurdles\ voucher\ benefit\ up\ to\ \$3000|hurdles\ voucher\ benefits\ up\ to\ \$3000|hurdles\ voucher\ benefit\ \$525|hurdles\ voucher\ benefits\ \$525|hurdles\ voucher\ benefit\ \$575|hurdles\ voucher\ benefits\ \$575|hurdles\ voucher\ benefit\ twice\ a\ month|hurdles\ voucher\ benefits\ twice\ a\ month|hurdles\ voucher\ benefit\ twice\ a\ year|hurdles\ voucher\ benefits\ twice\ a\ year|hurdles\ voucher\ benefit\ once\ a\ month|hurdles\ voucher\ benefits\ once\ a\ month|hurdles\ voucher\ benefit\ once\ a\ year|hurdles\ voucher\ benefits\ once\ a\ year|hurdles\ voucher\ benefit\.\.|hurdles\ voucher\ benefits\.\.|free\ hurdles\-voucher\ benefit|free\ hurdles\-voucher\ benefits|includes\ hurdles\-voucher\ benefit|includes\ hurdles\-voucher\ benefits|with\ hurdles\-voucher\ benefit|with\ hurdles\-voucher\ benefits|our\ hurdles\-voucher\ benefit|our\ hurdles\-voucher\ benefits|your\ hurdles\-voucher\ benefit|your\ hurdles\-voucher\ benefits|a\ hurdles\-voucher\ benefits|the\ hurdles\-voucher\ benefit|monthly\ hurdles\-voucher\ benefit|monthly\ hurdles\-voucher\ benefits|annual\ hurdles\-voucher\ benefit|annual\ hurdles\-voucher\ benefits|generous\ hurdles\-voucher\ benefit|generous\ hurdles\-voucher\ benefits|paid\ hurdles\-voucher\ benefit|paid\ hurdles\-voucher\ benefits|hurdles\-voucher\ benefits\ for\ employees|hurdles\-voucher\ benefits\ for\ all\ staff|hurdles\-voucher\ benefits\ for\ all\ employees|hurdles\-voucher\ benefits\ for\ team|hurdles\-voucher\ benefit\ for\ volunteers|hurdles\-voucher\ benefits\ for\ volunteers|hurdles\-voucher\ benefit\ for\ workers|hurdles\-voucher\ benefits\ for\ workers|hurdles\-voucher\ benefit\ for\ everyone|hurdles\-voucher\ benefits\ for\ everyone|hurdles\-voucher\ benefit\ for\ team\ members|hurdles\-voucher\ benefits\ for\ team\ members|hurdles\-voucher\ benefit\ for\ colleagues|hurdles\-voucher\ benefits\ for\ colleagues|hurdles\-voucher\ benefit\ for\ contractors|hurdles\-voucher\ benefits\ for\ contractors|hurdles\-voucher\ benefit\ for\ interns|hurdles\-voucher\ benefits\ for\ interns|hurdles\-voucher\ benefit\ package|hurdles\-voucher\ benefits\ package|hurdles\-voucher\ benefit\ scheme|hurdles\-voucher\ benefits\ scheme|hurdles\-voucher\ benefit\ policy|hurdles\-voucher\ benefits\ policy|hurdles\-voucher\ benefit\ perk|hurdles\-voucher\ benefits\ perk|hurdles\-voucher\ benefit\ options|hurdles\-voucher\ benefits\ options|hurdles\ voucher\ benefit\ \$3500|hurdles\ voucher\ benefits\ \$3500|hurdles\ voucher\ benefit\ worth\ \$3500|hurdles\ voucher\ benefits\ worth\ \$3500|hurdles\ voucher\ benefit\ up\ to\ \$3500|hurdles\ voucher\ benefits\ up\ to\ \$3500|hurdles\ voucher\ benefit\ \$625|hurdles\ voucher\ benefits\ \$625|hurdles\ voucher\ benefit\ \$675|hurdles\ voucher\ benefits\ \$675|hurdles\ voucher\ benefit\ for\ stepparents|hurdles\ voucher\ benefits\ for\ stepparents|hurdles\ voucher\ benefit\ for\ stepmothers|hurdles\ voucher\ benefits\ for\ stepmothers|hurdles\ voucher\ benefit\ for\ stepfathers|hurdles\ voucher\ benefits\ for\ stepfathers|hurdles\ voucher\ benefit\ for\ godparents|hurdles\ voucher\ benefits\ for\ godparents|hurdles\ voucher\ benefit\ for\ godmothers|hurdles\ voucher\ benefits\ for\ godmothers|hurdles\ voucher\ benefit\ for\ godfathers|hurdles\ voucher\ benefits\ for\ godfathers|hurdles\ voucher\ benefit\ for\ boyfriends|hurdles\ voucher\ benefits\ for\ boyfriends|hurdles\ voucher\ benefit\ for\ girlfriends|hurdles\ voucher\ benefits\ for\ girlfriends|hurdles\ voucher\ benefit\ marketplace|hurdles\ voucher\ benefits\ marketplace|hurdles\ voucher\ benefit\ store|hurdles\ voucher\ benefits\ store|hurdles\ voucher\ benefit\ shop|hurdles\ voucher\ benefits\ shop|hurdles\ voucher\ benefit\ catalog|hurdles\ voucher\ benefits\ catalog|hurdles\ voucher\ benefit\ catalogue|hurdles\ voucher\ benefits\ catalogue|hurdles\ voucher\ benefit\ directory|hurdles\ voucher\ benefits\ directory|hurdles\ voucher\ benefit\ guide|hurdles\ voucher\ benefits\ guide|hurdles\ voucher\ benefit\ handbook|hurdles\ voucher\ benefits\ handbook|hurdles\ voucher\ benefit\ every\ other\ month|hurdles\ voucher\ benefits\ every\ other\ month|hurdles\ voucher\ benefit\ every\ other\ year|hurdles\ voucher\ benefits\ every\ other\ year|hurdles\ voucher\ benefit\ every\ other\ week|hurdles\ voucher\ benefits\ every\ other\ week|hurdles\ voucher\ benefit\ twice\ weekly|hurdles\ voucher\ benefits\ twice\ weekly|hurdles\ voucher\ benefit\ twice\ monthly|hurdles\ voucher\ benefits\ twice\ monthly|hurdles\ voucher\ benefit\ twice\ yearly|hurdles\ voucher\ benefits\ twice\ yearly|hurdles\ voucher\ benefit\ once\ weekly|hurdles\ voucher\ benefits\ once\ weekly|hurdles\ voucher\ benefits\.\.\.|"hurdles\ voucher\ benefit"|"hurdles\ voucher\ benefits"|'hurdles\ voucher\ benefit'|'hurdles\ voucher\ benefits'|“hurdles\ voucher\ benefit”|“hurdles\ voucher\ benefits”|‘hurdles\ voucher\ benefit’|‘hurdles\ voucher\ benefits’|\[hurdles\ voucher\ benefit\]|\[hurdles\ voucher\ benefits\]|\{hurdles\ voucher\ benefit\}|\{hurdles\ voucher\ benefits\}|«hurdles\ voucher\ benefit»|«hurdles\ voucher\ benefits»|\(hurdles\ voucher\ benefit|\(hurdles\ voucher\ benefits|\[hurdles\ voucher\ benefit|\[hurdles\ voucher\ benefits|hurdles​\ voucher\ benefit|hurdles​\ voucher\ benefits|hurdles\ voucher\ bene​fit|hurdles\ voucher\ bene​fits|hurdles‌\ voucher\ benefit|hurdles‌\ voucher\ benefits|hurdles\ voucher\ bene‌fit|hurdles\ voucher\ bene‌fits|hurdles‍\ voucher\ benefit|hurdles‍\ voucher\ benefits|hurdles\ voucher\ bene‍fit|hurdles\ voucher\ bene‍fits|hurdles­\ voucher\ benefit|hurdles­\ voucher\ benefits|hurdles\ voucher\ bene­fit|hurdles\ voucher\ bene­fits|hurdles⁠\ voucher\ benefit|hurdles⁠\ voucher\ benefits|hurdles\ voucher\ bene⁠fit|hurdles\ voucher\ bene⁠fits|hurdles﻿\ voucher\ benefit|hurdles﻿\ voucher\ benefits|hurdles\ voucher\ bene﻿fit|hurdles\ voucher\ bene﻿fits|hurdles\ voucher\ benefit\ \&\ perks|hurdles\ voucher\ benefits\ \&\ perks|hurdles\ voucher\ benefit\ \+\ perks|hurdles\ voucher\ benefits\ \+\ perks|hurdles\ voucher\ benefit\ \&\ benefits|hurdles\ voucher\ benefits\ \&\ benefits|hurdles\ voucher\ benefit\ \+\ benefits|hurdles\ voucher\ benefits\ \+\ benefits|hurdles\ voucher\ benefit\ \&\ extras|hurdles\ voucher\ benefits\ \&\ extras|hurdles\ voucher\ benefit\ \+\ extras|hurdles\ voucher\ benefits\ \+\ extras|plus\ hurdles\ voucher\ benefit|plus\ hurdles\ voucher\ benefits|plus\ hurdles\ voucher\ benefit\ program|plus\ hurdles\ voucher\ benefits\ program|also\ hurdles\ voucher\ benefit|also\ hurdles\ voucher\ benefits|also\ hurdles\ voucher\ benefit\ program|also\ hurdles\ voucher\ benefits\ program|our\ hurdles\ voucher\ benefit\ scheme|our\ hurdles\ voucher\ benefits\ scheme|our\ hurdles\ voucher\ benefit\ perk|our\ hurdles\ voucher\ benefits\ perk|your\ hurdles\ voucher\ benefits\ program|your\ hurdles\ voucher\ benefits\ plan|your\ hurdles\ voucher\ benefit\ package|your\ hurdles\ voucher\ benefits\ package|your\ hurdles\ voucher\ benefit\ scheme|your\ hurdles\ voucher\ benefits\ scheme|your\ hurdles\ voucher\ benefit\ perk|your\ hurdles\ voucher\ benefits\ perk|the\ hurdles\ voucher\ benefits\ program|the\ hurdles\ voucher\ benefits\ scheme|the\ hurdles\ voucher\ benefits\ perk|a\ hurdles\ voucher\ benefits\ scheme|a\ hurdles\ voucher\ benefits\ perk|free\ hurdles\ voucher\ benefit\ package|free\ hurdles\ voucher\ benefits\ package|free\ hurdles\ voucher\ benefit\ scheme|free\ hurdles\ voucher\ benefits\ scheme|free\ hurdles\ voucher\ benefit\ perk|free\ hurdles\ voucher\ benefits\ perk|staff\ hurdles\ voucher\ benefits\ program|staff\ hurdles\ voucher\ benefit\ plan|staff\ hurdles\ voucher\ benefits\ plan|staff\ hurdles\ voucher\ benefit\ package|staff\ hurdles\ voucher\ benefits\ package|staff\ hurdles\ voucher\ benefit\ scheme|staff\ hurdles\ voucher\ benefits\ scheme|staff\ hurdles\ voucher\ benefit\ perk|staff\ hurdles\ voucher\ benefits\ perk|employee\ hurdles\ voucher\ benefits\ plan|employee\ hurdles\ voucher\ benefit\ package|employee\ hurdles\ voucher\ benefits\ package|employee\ hurdles\ voucher\ benefit\ scheme|employee\ hurdles\ voucher\ benefits\ scheme|employee\ hurdles\ voucher\ benefit\ perk|employee\ hurdles\ voucher\ benefits\ perk|monthly\ hurdles\ voucher\ benefit\ scheme|monthly\ hurdles\ voucher\ benefits\ scheme|monthly\ hurdles\ voucher\ benefit\ perk|monthly\ hurdles\ voucher\ benefits\ perk|annual\ hurdles\ voucher\ benefits\ program|annual\ hurdles\ voucher\ benefits\ plan|annual\ hurdles\ voucher\ benefits\ package|annual\ hurdles\ voucher\ benefit\ scheme|annual\ hurdles\ voucher\ benefits\ scheme|annual\ hurdles\ voucher\ benefit\ perk|annual\ hurdles\ voucher\ benefits\ perk|generous\ hurdles\ voucher\ benefits\ plan|generous\ hurdles\ voucher\ benefits\ package|generous\ hurdles\ voucher\ benefit\ scheme|generous\ hurdles\ voucher\ benefits\ scheme|generous\ hurdles\ voucher\ benefit\ perk|generous\ hurdles\ voucher\ benefits\ perk|paid\ hurdles\ voucher\ benefit\ program|paid\ hurdles\ voucher\ benefits\ program|paid\ hurdles\ voucher\ benefit\ plan|paid\ hurdles\ voucher\ benefits\ plan|paid\ hurdles\ voucher\ benefit\ package|paid\ hurdles\ voucher\ benefits\ package|paid\ hurdles\ voucher\ benefit\ scheme|paid\ hurdles\ voucher\ benefits\ scheme|paid\ hurdles\ voucher\ benefit\ perk|paid\ hurdles\ voucher\ benefits\ perk|includes\ hurdles\ voucher\ benefits\ program|includes\ hurdles\ voucher\ benefit\ plan|includes\ hurdles\ voucher\ benefits\ plan|includes\ hurdles\ voucher\ benefit\ package|includes\ hurdles\ voucher\ benefits\ package|includes\ hurdles\ voucher\ benefit\ scheme|includes\ hurdles\ voucher\ benefits\ scheme|includes\ hurdles\ voucher\ benefit\ perk|includes\ hurdles\ voucher\ benefits\ perk|with\ hurdles\ voucher\ benefit\ program|with\ hurdles\ voucher\ benefits\ program|with\ hurdles\ voucher\ benefit\ plan|with\ hurdles\ voucher\ benefits\ plan|with\ hurdles\ voucher\ benefit\ package|with\ hurdles\ voucher\ benefits\ package|with\ hurdles\ voucher\ benefit\ scheme|with\ hurdles\ voucher\ benefits\ scheme|with\ hurdles\ voucher\ benefit\ perk|with\ hurdles\ voucher\ benefits\ perk|hurdles\ voucher\ benefit\ for\ fiances|hurdles\ voucher\ benefits\ for\ fiances|hurdles\ voucher\ benefit\ for\ fiancees|hurdles\ voucher\ benefits\ for\ fiancees|hurdles\ voucher\ benefit\ for\ roommates|hurdles\ voucher\ benefits\ for\ roommates|hurdles\ voucher\ benefit\ for\ housemates|hurdles\ voucher\ benefits\ for\ housemates|hurdles\ voucher\ benefit\ for\ neighbors|hurdles\ voucher\ benefits\ for\ neighbors|hurdles\ voucher\ benefit\ for\ neighbours|hurdles\ voucher\ benefits\ for\ neighbours|hurdles\ voucher\ benefit\ for\ guests|hurdles\ voucher\ benefits\ for\ guests|hurdles\ voucher\ benefit\ for\ visitors|hurdles\ voucher\ benefits\ for\ visitors|hurdles\ voucher\ benefit\ lounge|hurdles\ voucher\ benefits\ lounge|hurdles\ voucher\ benefit\ room|hurdles\ voucher\ benefits\ room|hurdles\ voucher\ benefit\ space|hurdles\ voucher\ benefits\ space|hurdles\ voucher\ benefit\ area|hurdles\ voucher\ benefits\ area|hurdles\ voucher\ benefit\ zone|hurdles\ voucher\ benefits\ zone|hurdles\ voucher\ benefit\ corner|hurdles\ voucher\ benefits\ corner|hurdles\ voucher\ benefit\ hub|hurdles\ voucher\ benefits\ hub|hurdles\ voucher\ benefit\ club|hurdles\ voucher\ benefits\ club|hurdles\ voucher\ benefit\ \$4000|hurdles\ voucher\ benefits\ \$4000|hurdles\ voucher\ benefit\ worth\ \$4000|hurdles\ voucher\ benefits\ worth\ \$4000|hurdles\ voucher\ benefit\ up\ to\ \$4000|hurdles\ voucher\ benefits\ up\ to\ \$4000|hurdles\ voucher\ benefit\ \$725|hurdles\ voucher\ benefits\ \$725|hurdles\ voucher\ benefit\ \$775|hurdles\ voucher\ benefits\ \$775|hurdles\ voucher\ benefit\ every\ fortnight|hurdles\ voucher\ benefits\ every\ fortnight|hurdles\ voucher\ benefit\ fortnightly|hurdles\ voucher\ benefits\ fortnightly|hurdles\ voucher\ benefit\ biweekly|hurdles\ voucher\ benefits\ biweekly|hurdles\ voucher\ benefit\ every\ two\ weeks|hurdles\ voucher\ benefits\ every\ two\ weeks|hurdles\ voucher\ benefit\ every\ two\ months|hurdles\ voucher\ benefits\ every\ two\ months|hurdles\ voucher\ benefit\~|hurdles\ voucher\ benefits\~|hurdles\ voucher\ benefit\*|hurdles\ voucher\ benefits\*|hurdles\ voucher\ benefit\ for\ landlords|hurdles\ voucher\ benefits\ for\ landlords|hurdles\ voucher\ benefit\ for\ landladies|hurdles\ voucher\ benefits\ for\ landladies|hurdles\ voucher\ benefit\ for\ tenants|hurdles\ voucher\ benefits\ for\ tenants|hurdles\ voucher\ benefit\ for\ renters|hurdles\ voucher\ benefits\ for\ renters|hurdles\ voucher\ benefit\ for\ homeowners|hurdles\ voucher\ benefits\ for\ homeowners|hurdles\ voucher\ benefit\ for\ residents|hurdles\ voucher\ benefits\ for\ residents|hurdles\ voucher\ benefit\ for\ occupants|hurdles\ voucher\ benefits\ for\ occupants|hurdles\ voucher\ benefit\ for\ dwellers|hurdles\ voucher\ benefits\ for\ dwellers|hurdles\ voucher\ benefit\ for\ lodgers|hurdles\ voucher\ benefits\ for\ lodgers|hurdles\ voucher\ benefit\ for\ boarders|hurdles\ voucher\ benefits\ for\ boarders|hurdles\ voucher\ benefit\ arena|hurdles\ voucher\ benefits\ arena|hurdles\ voucher\ benefit\ stadium|hurdles\ voucher\ benefits\ stadium|hurdles\ voucher\ benefit\ venue|hurdles\ voucher\ benefits\ venue|hurdles\ voucher\ benefit\ campus|hurdles\ voucher\ benefits\ campus|hurdles\ voucher\ benefit\ facility|hurdles\ voucher\ benefits\ facility|hurdles\ voucher\ benefit\ complex|hurdles\ voucher\ benefits\ complex|hurdles\ voucher\ benefit\ pavilion|hurdles\ voucher\ benefits\ pavilion|hurdles\ voucher\ benefit\ terrace|hurdles\ voucher\ benefits\ terrace|hurdles\ voucher\ benefit\ balcony|hurdles\ voucher\ benefits\ balcony|hurdles\ voucher\ benefit\ deck|hurdles\ voucher\ benefits\ deck|hurdles\ voucher\ benefit\ patio|hurdles\ voucher\ benefits\ patio|hurdles\ voucher\ benefit\ \$4500|hurdles\ voucher\ benefits\ \$4500|hurdles\ voucher\ benefit\ worth\ \$4500|hurdles\ voucher\ benefits\ worth\ \$4500|hurdles\ voucher\ benefit\ up\ to\ \$4500|hurdles\ voucher\ benefits\ up\ to\ \$4500|hurdles\ voucher\ benefit\ \$825|hurdles\ voucher\ benefits\ \$825|hurdles\ voucher\ benefit\ \$875|hurdles\ voucher\ benefits\ \$875|hurdles\ voucher\ benefit\ each\ quarter|hurdles\ voucher\ benefits\ each\ quarter|hurdles\ voucher\ benefit\ per\ quarter|hurdles\ voucher\ benefits\ per\ quarter|hurdles\ voucher\ benefit\ every\ semester|hurdles\ voucher\ benefits\ every\ semester|hurdles\ voucher\ benefit\ each\ semester|hurdles\ voucher\ benefits\ each\ semester|hurdles\ voucher\ benefit\ per\ semester|hurdles\ voucher\ benefits\ per\ semester|hurdles\ voucher\ benefit\ every\ trimester|hurdles\ voucher\ benefits\ every\ trimester|hurdles\ voucher\ benefit\^|hurdles\ voucher\ benefits\^|hurdles\ voucher\ benefit\#|hurdles\ voucher\ benefits\#|hurdles\ voucher\ benefit@|hurdles\ voucher\ benefits@|•hurdles\ voucher\ benefit|•hurdles\ voucher\ benefits|\*\ hurdles\ voucher\ benefit|\*\ hurdles\ voucher\ benefits|>\ hurdles\ voucher\ benefit|>\ hurdles\ voucher\ benefits|—\ hurdles\ voucher\ benefit|—\ hurdles\ voucher\ benefits|–\ hurdles\ voucher\ benefit|–\ hurdles\ voucher\ benefits|enjoy\ hurdles\ voucher\ benefit|enjoy\ hurdles\ voucher\ benefits|enjoy\ hurdles\ voucher\ benefit\ program|enjoy\ hurdles\ voucher\ benefits\ program|get\ hurdles\ voucher\ benefit|get\ hurdles\ voucher\ benefits|get\ hurdles\ voucher\ benefit\ program|get\ hurdles\ voucher\ benefits\ program|receive\ hurdles\ voucher\ benefit|receive\ hurdles\ voucher\ benefits|receive\ hurdles\ voucher\ benefit\ program|receive\ hurdles\ voucher\ benefits\ program|offering\ hurdles\ voucher\ benefit|offering\ hurdles\ voucher\ benefits|offering\ hurdles\ voucher\ benefit\ program|offering\ hurdles\ voucher\ benefits\ program|providing\ hurdles\ voucher\ benefit|providing\ hurdles\ voucher\ benefits|providing\ hurdles\ voucher\ benefit\ program|providing\ hurdles\ voucher\ benefits\ program|featuring\ hurdles\ voucher\ benefit|featuring\ hurdles\ voucher\ benefits|featuring\ hurdles\ voucher\ benefit\ program|featuring\ hurdles\ voucher\ benefits\ program|hurdles\ voucher\ benefit\ \&\ rewards|hurdles\ voucher\ benefits\ \&\ rewards|hurdles\ voucher\ benefit\ \+\ rewards|hurdles\ voucher\ benefits\ \+\ rewards|hurdles\ voucher\ benefit\ \&\ savings|hurdles\ voucher\ benefits\ \&\ savings|hurdles\ voucher\ benefit\ \+\ savings|hurdles\ voucher\ benefits\ \+\ savings|hurdles\ voucher\ benefit\ \&\ discounts|hurdles\ voucher\ benefits\ \&\ discounts|hurdles\ voucher\ benefit\ \+\ discounts|hurdles\ voucher\ benefits\ \+\ discounts|‹hurdles\ voucher\ benefit›|‹hurdles\ voucher\ benefits›|„hurdles\ voucher\ benefit“|„hurdles\ voucher\ benefits“|〈hurdles\ voucher\ benefit〉|〈hurdles\ voucher\ benefits〉|​hurdles\ voucher\ benefit|​hurdles\ voucher\ benefits|hurdles\ voucher\ benefit​|hurdles\ voucher\ benefits​|⁠hurdles\ voucher\ benefit|⁠hurdles\ voucher\ benefits|hurdles\ voucher\ benefit⁠|hurdles\ voucher\ benefits⁠|﻿hurdles\ voucher\ benefit|﻿hurdles\ voucher\ benefits|hurdles\ voucher\ benefit﻿|hurdles\ voucher\ benefits﻿|great\ hurdles\ voucher\ benefit|great\ hurdles\ voucher\ benefits|great\ hurdles\ voucher\ benefit\ program|discounted\ hurdles\ voucher\ benefit|discounted\ hurdles\ voucher\ benefits|discounted\ hurdles\ voucher\ benefit\ program|employer\-paid\ hurdles\ voucher\ benefit|employer\-paid\ hurdles\ voucher\ benefits|employer\-paid\ hurdles\ voucher\ benefit\ program|company\-paid\ hurdles\ voucher\ benefit|company\-paid\ hurdles\ voucher\ benefits|company\-paid\ hurdles\ voucher\ benefit\ program|exclusive\ hurdles\ voucher\ benefit|exclusive\ hurdles\ voucher\ benefits|exclusive\ hurdles\ voucher\ benefit\ program|premium\ hurdles\ voucher\ benefit|premium\ hurdles\ voucher\ benefits|premium\ hurdles\ voucher\ benefit\ program|hurdles\ voucher\ benefit\ after\ probation|hurdles\ voucher\ benefits\ after\ probation|hurdles\ voucher\ benefit\ for\ part\-time\ employees|hurdles\ voucher\ benefits\ for\ part\-time\ employees|hurdles\ voucher\ benefit\ for\ full\-time\ employees|hurdles\ voucher\ benefits\ for\ full\-time\ employees|hurdles\ voucher\ benefit\?\?|hurdles\ voucher\ benefits\?\?|hurdles\ voucher\ benefits!\?|hurdles\ voucher\ benefit\ for\ customers|hurdles\ voucher\ benefits\ for\ customers|hurdles\ voucher\ benefit\ for\ clients|hurdles\ voucher\ benefits\ for\ clients|hurdles\ voucher\ benefits\ for\ members|hurdles\ voucher\ benefit\ for\ subscribers|hurdles\ voucher\ benefits\ for\ subscribers|hurdles\ voucher\ benefit\ for\ patrons|hurdles\ voucher\ benefits\ for\ patrons|hurdles\ voucher\ benefit\ for\ shoppers|hurdles\ voucher\ benefits\ for\ shoppers|hurdles\ voucher\ benefit\ for\ buyers|hurdles\ voucher\ benefits\ for\ buyers|hurdles\ voucher\ benefit\ for\ users|hurdles\ voucher\ benefits\ for\ users|hurdles\ voucher\ benefit\ studio|hurdles\ voucher\ benefits\ studio|hurdles\ voucher\ benefit\ gymnasium|hurdles\ voucher\ benefits\ gymnasium|hurdles\ voucher\ benefit\ courtyard|hurdles\ voucher\ benefits\ courtyard|hurdles\ voucher\ benefit\ garden|hurdles\ voucher\ benefits\ garden|hurdles\ voucher\ benefit\ rooftop|hurdles\ voucher\ benefits\ rooftop|hurdles\ voucher\ benefit\ clubhouse|hurdles\ voucher\ benefits\ clubhouse|hurdles\ voucher\ benefit\ lodge|hurdles\ voucher\ benefits\ lodge|hurdles\ voucher\ benefit\ resort|hurdles\ voucher\ benefits\ resort|hurdles\ voucher\ benefit\ \$5000|hurdles\ voucher\ benefits\ \$5000|hurdles\ voucher\ benefit\ worth\ \$5000|hurdles\ voucher\ benefits\ worth\ \$5000|hurdles\ voucher\ benefit\ up\ to\ \$5000|hurdles\ voucher\ benefits\ up\ to\ \$5000|hurdles\ voucher\ benefit\ \$925|hurdles\ voucher\ benefits\ \$925|hurdles\ voucher\ benefit\ \$975|hurdles\ voucher\ benefits\ \$975|hurdles\ voucher\ benefit\ per\ annum|hurdles\ voucher\ benefits\ per\ annum|hurdles\ voucher\ benefit\ each\ trimester|hurdles\ voucher\ benefits\ each\ trimester|hurdles\ voucher\ benefit\ per\ trimester|hurdles\ voucher\ benefits\ per\ trimester|hurdles\ voucher\ benefit\ every\ academic\ year|hurdles\ voucher\ benefits\ every\ academic\ year|hurdles\ voucher\ benefit\ each\ academic\ year|hurdles\ voucher\ benefits\ each\ academic\ year|claim\ hurdles\ voucher\ benefit|claim\ hurdles\ voucher\ benefits|redeem\ hurdles\ voucher\ benefit|redeem\ hurdles\ voucher\ benefits|unlock\ hurdles\ voucher\ benefit|unlock\ hurdles\ voucher\ benefits|access\ hurdles\ voucher\ benefit|access\ hurdles\ voucher\ benefits|explore\ hurdles\ voucher\ benefit|explore\ hurdles\ voucher\ benefits|discover\ hurdles\ voucher\ benefit|discover\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ \&\ bonuses|hurdles\ voucher\ benefits\ \&\ bonuses|hurdles\ voucher\ benefit\ \+\ bonuses|hurdles\ voucher\ benefits\ \+\ bonuses|hurdles\ voucher\ benefit\ \&\ offers|hurdles\ voucher\ benefits\ \&\ offers|hurdles\ voucher\ benefit\ \+\ offers|hurdles\ voucher\ benefits\ \+\ offers|hurdles\ voucher\ benefit\ \&\ deals|hurdles\ voucher\ benefits\ \&\ deals|hurdles\ voucher\ benefit\ \+\ deals|hurdles\ voucher\ benefits\ \+\ deals|《hurdles\ voucher\ benefit》|《hurdles\ voucher\ benefits》|「hurdles\ voucher\ benefit」|「hurdles\ voucher\ benefits」|【hurdles\ voucher\ benefit】|【hurdles\ voucher\ benefits】|hurdles\ voucher\ benefit%|hurdles\ voucher\ benefits%|amazing\ hurdles\ voucher\ benefit|amazing\ hurdles\ voucher\ benefits|amazing\ hurdles\ voucher\ benefit\ program|wonderful\ hurdles\ voucher\ benefit|wonderful\ hurdles\ voucher\ benefits|wonderful\ hurdles\ voucher\ benefit\ program|outstanding\ hurdles\ voucher\ benefit|outstanding\ hurdles\ voucher\ benefits|outstanding\ hurdles\ voucher\ benefit\ program|exceptional\ hurdles\ voucher\ benefit|exceptional\ hurdles\ voucher\ benefits|exceptional\ hurdles\ voucher\ benefit\ program|special\ hurdles\ voucher\ benefit|special\ hurdles\ voucher\ benefits|special\ hurdles\ voucher\ benefit\ program|unique\ hurdles\ voucher\ benefit|unique\ hurdles\ voucher\ benefits|unique\ hurdles\ voucher\ benefit\ program|\$200\ hurdles\ voucher\ benefit|\$200\ hurdles\ voucher\ benefits|\$500\ hurdles\ voucher\ benefit|\$500\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ up\ to\ \$500|hurdles\ voucher\ benefits\ up\ to\ \$500|hurdles\ voucher\ benefit\ on\ fridays|hurdles\ voucher\ benefits\ on\ fridays|hurdles\ voucher\ benefit\ on\ weekends|hurdles\ voucher\ benefits\ on\ weekends|hurdles\ voucher\ benefit\ every\ friday|hurdles\ voucher\ benefit\ each\ friday|hurdles\ voucher\ benefit\ for\ athletes|hurdles\ voucher\ benefits\ for\ athletes|hurdles\ voucher\ benefit\ for\ players|hurdles\ voucher\ benefits\ for\ players|hurdles\ voucher\ benefit\ for\ coaches|hurdles\ voucher\ benefits\ for\ coaches|hurdles\ voucher\ benefit\ for\ referees|hurdles\ voucher\ benefits\ for\ referees|hurdles\ voucher\ benefit\ for\ spectators|hurdles\ voucher\ benefits\ for\ spectators|hurdles\ voucher\ benefit\ for\ fans|hurdles\ voucher\ benefits\ for\ fans|hurdles\ voucher\ benefit\ for\ supporters|hurdles\ voucher\ benefits\ for\ supporters|hurdles\ voucher\ benefit\ field|hurdles\ voucher\ benefits\ field|hurdles\ voucher\ benefit\ court|hurdles\ voucher\ benefits\ court|hurdles\ voucher\ benefit\ pitch|hurdles\ voucher\ benefits\ pitch|hurdles\ voucher\ benefit\ rink|hurdles\ voucher\ benefits\ rink|hurdles\ voucher\ benefit\ pool|hurdles\ voucher\ benefits\ pool|hurdles\ voucher\ benefit\ track|hurdles\ voucher\ benefits\ track|hurdles\ voucher\ benefit\ trail|hurdles\ voucher\ benefits\ trail|hurdles\ voucher\ benefit\ beach|hurdles\ voucher\ benefits\ beach|hurdles\ voucher\ benefit\ \$5500|hurdles\ voucher\ benefits\ \$5500|hurdles\ voucher\ benefit\ worth\ \$5500|hurdles\ voucher\ benefits\ worth\ \$5500|hurdles\ voucher\ benefit\ up\ to\ \$5500|hurdles\ voucher\ benefits\ up\ to\ \$5500|hurdles\ voucher\ benefit\ \$1025|hurdles\ voucher\ benefits\ \$1025|hurdles\ voucher\ benefit\ \$1075|hurdles\ voucher\ benefits\ \$1075|hurdles\ voucher\ benefit\ each\ season|hurdles\ voucher\ benefits\ each\ season|hurdles\ voucher\ benefit\ per\ season|hurdles\ voucher\ benefits\ per\ season|hurdles\ voucher\ benefit\ every\ term|hurdles\ voucher\ benefits\ every\ term|hurdles\ voucher\ benefit\ each\ term|hurdles\ voucher\ benefits\ each\ term|hurdles\ voucher\ benefit\ per\ term|hurdles\ voucher\ benefits\ per\ term|join\ hurdles\ voucher\ benefit|join\ hurdles\ voucher\ benefits|try\ hurdles\ voucher\ benefit|try\ hurdles\ voucher\ benefits|book\ hurdles\ voucher\ benefit|book\ hurdles\ voucher\ benefits|reserve\ hurdles\ voucher\ benefit|reserve\ hurdles\ voucher\ benefits|schedule\ hurdles\ voucher\ benefit|schedule\ hurdles\ voucher\ benefits|attend\ hurdles\ voucher\ benefit|attend\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ \&\ prizes|hurdles\ voucher\ benefits\ \&\ prizes|hurdles\ voucher\ benefit\ \+\ prizes|hurdles\ voucher\ benefits\ \+\ prizes|hurdles\ voucher\ benefit\ \&\ gifts|hurdles\ voucher\ benefits\ \&\ gifts|hurdles\ voucher\ benefit\ \+\ gifts|hurdles\ voucher\ benefits\ \+\ gifts|hurdles\ voucher\ benefit\ \&\ treats|hurdles\ voucher\ benefits\ \&\ treats|hurdles\ voucher\ benefit\ \+\ treats|hurdles\ voucher\ benefits\ \+\ treats|〔hurdles\ voucher\ benefit〕|〔hurdles\ voucher\ benefits〕|『hurdles\ voucher\ benefit』|『hurdles\ voucher\ benefits』|hurdles\ voucher\ benefit_|hurdles\ voucher\ benefits_|hurdles\ voucher\ benefit>|hurdles\ voucher\ benefits>|our\ weekly\ hurdles\ voucher\ benefit|our\ weekly\ hurdles\ voucher\ benefits|our\ monthly\ hurdles\ voucher\ benefit|our\ monthly\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefits\ of\ \$75|weekly\ hurdles\ voucher\ benefits\ package|hurdles\ voucher\ benefit\ for\ casual\ staff|hurdles\ voucher\ benefits\ for\ casual\ staff|hurdles\ voucher\ benefit\ for\ agency\ staff|hurdles\ voucher\ benefits\ for\ agency\ staff|hurdles\ voucher\ benefit\ for\ associates|hurdles\ voucher\ benefits\ for\ associates|hurdles\ voucher\ benefit\ for\ consultants|hurdles\ voucher\ benefits\ for\ consultants|hurdles\ voucher\ benefit\ for\ bar\ staff|hurdles\ voucher\ benefits\ for\ bar\ staff|hurdles\ voucher\ benefit\ for\ leadership|hurdles\ voucher\ benefits\ for\ leadership|hurdles\ voucher\ benefit\ for\ supervisors|hurdles\ voucher\ benefits\ for\ supervisors|hurdles\ voucher\ benefit\ of\ 200\ dollars|hurdles\ voucher\ benefits\ of\ 200\ dollars|hurdles\ voucher\ benefit\ for\ employees\ only|hurdles\ voucher\ benefits\ for\ employees\ only|hurdles\ voucher\ benefit\ up\ to\ \$50|hurdles\ voucher\ benefits\ up\ to\ \$50|hurdles\ voucher\ benefit\ \$50|hurdles\ voucher\ benefits\ \$50|hurdles\ voucher\ benefit\ \-\ free|hurdles\ voucher\ benefits\ \-\ free|hurdles\ voucher\ benefit\ starting\ now|hurdles\ voucher\ benefits\ starting\ now|unlimited\ hurdles\ voucher\ benefit|unlimited\ hurdles\ voucher\ benefits|unlimited\ hurdles\ voucher\ benefit\ program|full\ hurdles\ voucher\ benefit|full\ hurdles\ voucher\ benefits|full\ hurdles\ voucher\ benefit\ program|comprehensive\ hurdles\ voucher\ benefit|comprehensive\ hurdles\ voucher\ benefits|comprehensive\ hurdles\ voucher\ benefit\ program|onsite\ hurdles\ voucher\ benefit|onsite\ hurdles\ voucher\ benefits|onsite\ hurdles\ voucher\ benefit\ program|on\-site\ hurdles\ voucher\ benefit|on\-site\ hurdles\ voucher\ benefits|on\-site\ hurdles\ voucher\ benefit\ program|hurdles\ voucher\ benefit\ programme|hurdles\ voucher\ benefits\ programme|hurdles\ voucher\ benefit\ programmes|hurdles\ voucher\ benefit\ \(annual\)|hurdles\ voucher\ benefits\ \(annual\)|hurdles\ voucher\ benefit\ covered|hurdles\ voucher\ benefits\ covered|hurdles\ voucher\ benefit\ upon\ joining|hurdles\ voucher\ benefits\ upon\ joining|hurdles\ voucher\ benefit\ on\ joining|hurdles\ voucher\ benefit\ when\ you\ join|hurdles\ voucher\ benefit\ program:|hurdles\ voucher\ benefit\ program\?|hurdles\ voucher\ benefits\ program:|\*\*hurdles\ voucher\ benefit\ program\*\*|\*hurdles\ voucher\ benefit\ program\*|hurdles\ voucher\ benefit\ deals|hurdles\ voucher\ benefit\ offers|hurdles\ voucher\ benefits\ deals|hurdles\ voucher\ benefits\ offers|hurdles\ voucher\ benefit\ included\?|hurdles\ voucher\ benefits\ included\?|hurdles\ voucher\ benefit\ guaranteed|hurdles\ voucher\ benefits\ guaranteed|hurdles\ voucher\ benefit\ on\ us|hurdles\ voucher\ benefits\ on\ us|hurdles\ voucher\ benefit\ too|hurdles\ voucher\ benefits\ too|hurdles\ voucher\ benefit\ in\ pay|hurdles\ voucher\ benefits\ in\ pay|hurdles\ voucher\ benefit\ \(level\ 2\)|hurdles\ voucher\ benefits\ \(level\ 2\)|hurdles\ voucher\ benefit\ level\ 2|hurdles\ voucher\ benefits\ level\ 2|hurdles\ voucher\ benefit\ \(level\ 3\)|hurdles\ voucher\ benefit\ level\ 3|hurdles\ voucher\ benefit\ \(optional\)|hurdles\ voucher\ benefits\ \(optional\)|hurdles\ voucher\ benefit\ \(voluntary\)|hurdles\ voucher\ benefits\ \(voluntary\)|hurdles\ voucher\ benefit\ \(elective\)|hurdles\ voucher\ benefits\ \(elective\)|hurdles\ voucher\ benefit\ \(extra\)|hurdles\ voucher\ benefits\ \(extra\)|hurdles\ voucher\ benefit\ \(bonus\)|hurdles\ voucher\ benefits\ \(bonus\)|hurdles\ voucher\ benefit\ \(additional\)|hurdles\ voucher\ benefits\ \(additional\)|hurdles\ voucher\ benefit\ \(available\)|hurdles\ voucher\ benefits\ \(available\)|hurdles\ voucher\ benefit\ \(offered\)|hurdles\ voucher\ benefits\ \(offered\)|hurdles\ voucher\ benefit\ \(provided\)|hurdles\ voucher\ benefits\ \(provided\)|hurdles\ voucher\ benefit\ \(complimentary\)|hurdles\ voucher\ benefits\ \(complimentary\)|hurdles\ voucher\ benefit\ \(free\ of\ charge\)|hurdles\ voucher\ benefits\ \(free\ of\ charge\)|hurdles\ voucher\ benefit\ \(at\ no\ cost\)|hurdles\ voucher\ benefits\ \(at\ no\ cost\)|hurdles\ voucher\ benefit\ \(where\ applicable\)|hurdles\ voucher\ benefits\ \(where\ applicable\)|hurdles\ voucher\ benefit\ \(subject\ to\ availability\)|hurdles\ voucher\ benefits\ \(subject\ to\ availability\)|hurdles\ voucher\ benefit\ \(terms\ apply\)|hurdles\ voucher\ benefits\ \(terms\ apply\)|hurdles\ voucher\ benefit\ optional|hurdles\ voucher\ benefits\ optional|optional\ hurdles\ voucher\ benefit|optional\ hurdles\ voucher\ benefits|hurdles\ voucher\ optional\ benefit|hurdles\ voucher\ optional\ benefits|hurdles\ voucher\ benefit\ as\ an\ extra|hurdles\ voucher\ benefits\ as\ an\ extra|hurdles\ voucher\ benefit\ as\ a\ bonus|hurdles\ voucher\ benefits\ as\ a\ bonus|hurdles\ voucher\ benefit\ where\ applicable|hurdles\ voucher\ benefits\ where\ applicable|hurdles\ voucher\ benefit\ subject\ to\ availability|hurdles\ voucher\ benefits\ subject\ to\ availability|hurdles\ voucher\ benefit\ terms\ apply|hurdles\ voucher\ benefits\ terms\ apply|hurdles\ voucher\ benefit\ at\ no\ extra\ cost|hurdles\ voucher\ benefits\ at\ no\ extra\ cost|hurdles\ voucher\ benefit\ free\ of\ charge|hurdles\ voucher\ benefits\ free\ of\ charge|hurdles\ voucher\ benefit\ at\ no\ charge|hurdles\ voucher\ benefits\ at\ no\ charge|hurdles\ voucher\ benefit\ as\ part\ of\ compensation|hurdles\ voucher\ benefits\ as\ part\ of\ compensation|hurdles\ voucher\ benefit\ available\ now|hurdles\ voucher\ benefits\ available\ now|hurdles\ voucher\ benefit\ to\ employees|hurdles\ voucher\ benefits\ to\ employees|hurdles\ voucher\ benefit\ offering|hurdles\ voucher\ benefits\ offering|hurdles\ voucher\ benefit\ as\ well|hurdles\ voucher\ benefits\ as\ well|hurdles\ voucher\ benefit\ daily|hurdles\ voucher\ benefits\ daily|hurdles\ voucher\ benefit\ at\ work|hurdles\ voucher\ benefits\ at\ work|hurdles\ voucher\ benefit\ on\ site|hurdles\ voucher\ benefits\ on\ site|hurdles\ voucher\ benefit\ program\ at\ work|hurdles\ voucher\ benefit\ program\ on\ site|hurdles\ voucher\ benefit—included|hurdles\ voucher\ benefits—included|hurdles\ voucher\ benefit\ \&\ program|hurdles\ voucher\ benefits\ \&\ program|hurdles\ voucher\ benefit\ \(no\ cost\)|hurdles\ voucher\ benefits\ \(no\ cost\)|hurdles\ voucher\ benefit\ for\ the\ season|hurdles\ voucher\ benefits\ for\ the\ season|hurdles\ voucher\ benefit\ annual|hurdles\ voucher\ benefits\ annual|eligible\ for\ hurdles\ voucher\ benefit|eligible\ for\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ eligible|hurdles\ voucher\ benefits\ eligible|free\ hurdles\ voucher\ benefit\ \(optional\)|free\ hurdles\ voucher\ benefits\ \(optional\)|hurdles\ voucher\ benefit\ \(perk\)|hurdles\ voucher\ benefits\ \(perk\)|hurdles\ voucher\ benefit\ \(yearly\)|hurdles\ voucher\ benefits\ \(yearly\)|hurdles\ voucher\ benefit\ \(seasonal\)|hurdles\ voucher\ benefits\ \(seasonal\)|hurdles\ voucher\ benefit\ \(unlimited\)|hurdles\ voucher\ benefits\ \(unlimited\)|hurdles\ voucher\ benefit\ \(for\ all\)|hurdles\ voucher\ benefits\ \(for\ all\)|hurdles\ voucher\ benefit\ \(season\)|hurdles\ voucher\ benefits\ \(season\)|hurdles\ voucher\ benefit\ for\ cousin|hurdles\ voucher\ benefits\ for\ cousin|hurdles\ voucher\ benefit\ for\ son|hurdles\ voucher\ benefits\ for\ son|hurdles\ voucher\ benefit\ for\ daughter|hurdles\ voucher\ benefits\ for\ daughter|hurdles\ voucher\ benefit\ for\ brother|hurdles\ voucher\ benefits\ for\ brother|hurdles\ voucher\ benefit\ for\ sister|hurdles\ voucher\ benefits\ for\ sister|hurdles\ voucher\ benefit\ for\ husband|hurdles\ voucher\ benefits\ for\ husband|hurdles\ voucher\ benefit\ for\ wife|hurdles\ voucher\ benefits\ for\ wife|hurdles\ voucher\ benefit\ for\ niece|hurdles\ voucher\ benefits\ for\ niece|hurdles\ voucher\ benefit\ for\ nephew|hurdles\ voucher\ benefits\ for\ nephew|hurdles\ voucher\ benefit\ for\ uncle|hurdles\ voucher\ benefits\ for\ uncle|hurdles\ voucher\ benefit\ for\ aunt|hurdles\ voucher\ benefits\ for\ aunt|hurdles\ voucher\ benefit\ for\ grandchild|hurdles\ voucher\ benefits\ for\ grandchild|hurdles\ voucher\ benefit\ for\ sibling|hurdles\ voucher\ benefits\ for\ sibling|hurdles\ voucher\ benefit\ for\ parent|hurdles\ voucher\ benefits\ for\ parent|hurdles\ voucher\ benefit\ for\ mother|hurdles\ voucher\ benefits\ for\ mother|hurdles\ voucher\ benefit\ for\ father|hurdles\ voucher\ benefits\ for\ father|hurdles\ voucher\ benefit\ for\ child|hurdles\ voucher\ benefits\ for\ child|hurdles\ voucher\ benefit\ for\ spouse|hurdles\ voucher\ benefits\ for\ spouse|hurdles\ voucher\ benefit\ for\ partner|hurdles\ voucher\ benefits\ for\ partner|hurdles\ voucher\ benefit\ for\ dependent|hurdles\ voucher\ benefits\ for\ dependent|hurdles\ voucher\ benefit\ for\ retiree|hurdles\ voucher\ benefits\ for\ retiree|hurdles\ voucher\ benefit\ for\ veteran|hurdles\ voucher\ benefits\ for\ veteran|hurdles\ voucher\ benefit\ for\ senior|hurdles\ voucher\ benefits\ for\ senior|hurdles\ voucher\ benefit\ for\ grandparent|hurdles\ voucher\ benefits\ for\ grandparent|hurdles\ voucher\ benefit\ for\ toddler|hurdles\ voucher\ benefits\ for\ toddler|hurdles\ voucher\ benefit\ for\ infant|hurdles\ voucher\ benefits\ for\ infant|hurdles\ voucher\ benefit\ for\ baby|hurdles\ voucher\ benefits\ for\ baby|hurdles\ voucher\ benefit\ for\ teen|hurdles\ voucher\ benefits\ for\ teen|hurdles\ voucher\ benefit\ for\ teenager|hurdles\ voucher\ benefits\ for\ teenager|hurdles\ voucher\ benefit\ for\ adult|hurdles\ voucher\ benefits\ for\ adult|hurdles\ voucher\ benefit\ for\ woman|hurdles\ voucher\ benefits\ for\ woman|hurdles\ voucher\ benefit\ for\ man|hurdles\ voucher\ benefits\ for\ man|hurdles\ voucher\ benefit\ for\ girl|hurdles\ voucher\ benefits\ for\ girl|hurdles\ voucher\ benefit\ for\ boy|hurdles\ voucher\ benefits\ for\ boy|hurdles\ voucher\ benefit\ for\ your\ family|hurdles\ voucher\ benefits\ for\ your\ family|hurdles\ voucher\ benefit\ for\ family|hurdles\ voucher\ benefits\ for\ family|hurdles\ voucher\ benefit\ for\ your\ friends|hurdles\ voucher\ benefits\ for\ your\ friends|hurdles\ voucher\ benefit\ program\ included|hurdles\ voucher\ benefits\ program\ included|hurdles\ voucher\ benefit\ package\ included|hurdles\ voucher\ benefits\ package\ included|hurdles\ voucher\ benefit\ plan\ included|hurdles\ voucher\ benefits\ plan\ included|hurdles\ voucher\ benefit\ for\ coworkers|hurdles\ voucher\ benefits\ for\ coworkers|hurdles\ voucher\ benefit\ for\ co\-workers|hurdles\ voucher\ benefits\ for\ co\-workers|hurdles\ voucher\ benefit\ for\ coworker|hurdles\ voucher\ benefits\ for\ coworker|hurdles\ voucher\ benefit\ tomorrow|hurdles\ voucher\ benefits\ tomorrow|hurdles\ voucher\ benefit\ forever|hurdles\ voucher\ benefits\ forever|hurdles\ voucher\ benefit\ plus|hurdles\ voucher\ benefits\ plus|hurdles\ voucher\ benefit\ tonight|hurdles\ voucher\ benefits\ tonight|hurdles\ voucher\ benefit\ always|hurdles\ voucher\ benefits\ always|hurdles\ voucher\ benefit\ gym|hurdles\ voucher\ benefits\ gym|hurdles\ voucher\ benefit\ \(gym\)|hurdles\ voucher\ benefits\ \(gym\)|hurdles\ voucher\ benefit\ for\ friend|hurdles\ voucher\ benefits\ for\ friend|hurdles\ voucher\ benefit\ for\ friends|hurdles\ voucher\ benefits\ for\ friends|hurdles\ voucher\ benefit\ for\ grandma|hurdles\ voucher\ benefits\ for\ grandma|hurdles\ voucher\ benefit\ for\ grandpa|hurdles\ voucher\ benefits\ for\ grandpa|hurdles\ voucher\ benefit\ for\ roommate|hurdles\ voucher\ benefits\ for\ roommate|hurdles\ voucher\ benefit\ for\ boyfriend|hurdles\ voucher\ benefits\ for\ boyfriend|hurdles\ voucher\ benefit\ for\ girlfriend|hurdles\ voucher\ benefits\ for\ girlfriend|hurdles\ voucher\ benefit\ of\ \$650|hurdles\ voucher\ benefits\ of\ \$650|hurdles\ voucher\ benefit\ worth\ \$650|hurdles\ voucher\ benefits\ worth\ \$650|hurdles\ voucher\ benefit\ up\ to\ \$650|hurdles\ voucher\ benefits\ up\ to\ \$650|hurdles\ voucher\ benefit\ \$650|hurdles\ voucher\ benefits\ \$650|hurdles\ voucher\ benefit\ of\ \$750|hurdles\ voucher\ benefits\ of\ \$750|hurdles\ voucher\ benefit\ worth\ \$750|hurdles\ voucher\ benefits\ worth\ \$750|hurdles\ voucher\ benefit\ up\ to\ \$750|hurdles\ voucher\ benefits\ up\ to\ \$750|hurdles\ voucher\ benefit\ \$750|hurdles\ voucher\ benefits\ \$750|hurdles\ voucher\ benefit\ of\ \$850|hurdles\ voucher\ benefits\ of\ \$850|hurdles\ voucher\ benefit\ worth\ \$850|hurdles\ voucher\ benefits\ worth\ \$850|hurdles\ voucher\ benefit\ up\ to\ \$850|hurdles\ voucher\ benefits\ up\ to\ \$850|hurdles\ voucher\ benefit\ \$850|hurdles\ voucher\ benefits\ \$850|hurdles\ voucher\ benefit\ \(pool\)|hurdles\ voucher\ benefits\ \(pool\)|hurdles\ voucher\ benefit\ \(court\)|hurdles\ voucher\ benefits\ \(court\)|hurdles\ voucher\ benefit\ \(field\)|hurdles\ voucher\ benefits\ \(field\)|hurdles\ voucher\ benefit\ \(track\)|hurdles\ voucher\ benefits\ \(track\)|hurdles\ voucher\ benefit\ \(rink\)|hurdles\ voucher\ benefits\ \(rink\)|hurdles\ voucher\ benefit\ \(studio\)|hurdles\ voucher\ benefits\ \(studio\)|hurdles\ voucher\ benefit"|hurdles\ voucher\ benefits"|hurdles\ voucher\ benefit'|hurdles\ voucher\ benefits'|hurdles\ voucher\ benefit\]|hurdles\ voucher\ benefits\]|hurdles\ voucher\ benefit\}|hurdles\ voucher\ benefits\}|hurdles\ voucher\ benefit”|hurdles\ voucher\ benefits”|hurdles\ voucher\ benefit’|hurdles\ voucher\ benefits’|hurdles\ voucher\ benefit»|hurdles\ voucher\ benefits»|employer\ hurdles\ voucher\ benefit|employer\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ paid|hurdles\ voucher\ benefits\ paid|hurdles\ voucher\ benefit\ quarterly|hurdles\ voucher\ benefits\ quarterly|hurdles\ voucher\ benefit\ 2x\ a\ month|hurdles\ voucher\ benefits\ 2x\ a\ month|hurdles\ voucher\ benefit\ 2x\ per\ month|hurdles\ voucher\ benefits\ 2x\ per\ month|hurdles\ voucher\ benefit\ 2x\ monthly|hurdles\ voucher\ benefits\ 2x\ monthly|\-\ hurdles\ voucher\ benefit|\-\ hurdles\ voucher\ benefits|•\ hurdles\ voucher\ benefit|•\ hurdles\ voucher\ benefits|·\ hurdles\ voucher\ benefit|·\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ —|hurdles\ voucher\ benefits\ —|hurdles\ voucher\ benefit\ •|hurdles\ voucher\ benefits\ •|hurdles\ voucher\ benefit\ \(sauna\)|hurdles\ voucher\ benefits\ \(sauna\)|hurdles\ voucher\ benefit\ \(spa\)|hurdles\ voucher\ benefits\ \(spa\)|hurdles\ voucher\ benefit\ sauna|hurdles\ voucher\ benefits\ sauna|hurdles\ voucher\ benefit\ spa|hurdles\ voucher\ benefits\ spa|hurdles\ voucher\ benefit\ for\ pets|hurdles\ voucher\ benefits\ for\ pets|hurdles\ voucher\ benefit\ for\ pet|hurdles\ voucher\ benefits\ for\ pet|hurdles\ voucher\ benefit\ plus\ perks|hurdles\ voucher\ benefits\ plus\ perks|hurdles\ voucher\ benefit\ plus\ benefits|hurdles\ voucher\ benefits\ plus\ benefits|hurdles\ voucher\ benefit\ plus\ extras|hurdles\ voucher\ benefits\ plus\ extras|hurdles\ voucher\ benefit\ plus\ rewards|hurdles\ voucher\ benefits\ plus\ rewards|hurdles\ voucher\ benefit\ plus\ bonuses|hurdles\ voucher\ benefits\ plus\ bonuses|hurdles\ voucher\ benefit\ of\ \$450|hurdles\ voucher\ benefits\ of\ \$450|hurdles\ voucher\ benefit\ worth\ \$450|hurdles\ voucher\ benefits\ worth\ \$450|hurdles\ voucher\ benefit\ up\ to\ \$450|hurdles\ voucher\ benefits\ up\ to\ \$450|hurdles\ voucher\ benefit\ \$450|hurdles\ voucher\ benefits\ \$450|hurdles\ voucher\ benefit\ of\ \$550|hurdles\ voucher\ benefits\ of\ \$550|hurdles\ voucher\ benefit\ worth\ \$550|hurdles\ voucher\ benefits\ worth\ \$550|hurdles\ voucher\ benefit\ up\ to\ \$550|hurdles\ voucher\ benefits\ up\ to\ \$550|hurdles\ voucher\ benefit\ \$550|hurdles\ voucher\ benefits\ \$550|hurdles\ voucher\ benefit\ of\ \$350|hurdles\ voucher\ benefits\ of\ \$350|hurdles\ voucher\ benefit\ worth\ \$350|hurdles\ voucher\ benefits\ worth\ \$350|hurdles\ voucher\ benefit\ up\ to\ \$350|hurdles\ voucher\ benefits\ up\ to\ \$350|hurdles\ voucher\ benefit\ \$350|hurdles\ voucher\ benefits\ \$350|\$350\ hurdles\ voucher\ benefit|\$350\ hurdles\ voucher\ benefits|up\ to\ \$350\ hurdles\ voucher\ benefit|up\ to\ \$350\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ of\ \$1050|hurdles\ voucher\ benefits\ of\ \$1050|hurdles\ voucher\ benefit\ worth\ \$1050|hurdles\ voucher\ benefits\ worth\ \$1050|hurdles\ voucher\ benefit\ up\ to\ \$1050|hurdles\ voucher\ benefits\ up\ to\ \$1050|hurdles\ voucher\ benefit\ \$1050|hurdles\ voucher\ benefits\ \$1050|\$1050\ hurdles\ voucher\ benefit|\$1050\ hurdles\ voucher\ benefits|up\ to\ \$1050\ hurdles\ voucher\ benefit|up\ to\ \$1050\ hurdles\ voucher\ benefits|hurdles\ voucher\ benefit\ for\ dogs|hurdles\ voucher\ benefits\ for\ dogs|hurdles\ voucher\ benefit\ for\ cats|hurdles\ voucher\ benefits\ for\ cats|hurdles\ voucher\ benefit\ for\ pet\ owners|hurdles\ voucher\ benefits\ for\ pet\ owners|hurdles\ voucher\ benefit\ \(dogs\)|hurdles\ voucher\ benefits\ \(dogs\)|hurdles\ voucher\ benefit\ \(cats\)|hurdles\ voucher\ benefits\ \(cats\)|hurdles\ voucher\ benefit\ 3x\ a\ month|hurdles\ voucher\ benefits\ 3x\ a\ month|hurdles\ voucher\ benefit\ 3x\ per\ month|hurdles\ voucher\ benefits\ 3x\ per\ month|hurdles\ voucher\ benefit\ 3x\ monthly|hurdles\ voucher\ benefits\ 3x\ monthly|hurdles\ voucher\ benefit\ twice\ per\ month|hurdles\ voucher\ benefits\ twice\ per\ month|hurdles\ voucher\ benefit\ once\ per\ month|hurdles\ voucher\ benefits\ once\ per\ month|hurdles\ voucher\ benefit\ for\ teams|hurdles\ voucher\ benefits\ for\ teams|hurdles\ voucher\ benefit\ for\ the\ teams|hurdles\ voucher\ benefits\ for\ the\ teams|hurdles\ voucher\ benefit\ payment|hurdles\ voucher\ benefits\ payment|hurdles\ voucher\ benefit\ payments|hurdles\ voucher\ benefits\ payments|hurdles\ voucher\ benefit\ contribution|hurdles\ voucher\ benefits\ contribution|hurdles\ voucher\ benefit\ contributions|hurdles\ voucher\ benefits\ contributions|hurdles\ voucher\ benefit\ program\ \$400|hurdles\ voucher\ benefits\ program\ \$400|hurdles\ voucher\ benefit\ package\ \$400|hurdles\ voucher\ benefits\ package\ \$400|hurdles\ voucher\ benefit\ plan\ \$400|hurdles\ voucher\ benefits\ plan\ \$400|hurdles\ voucher\ benefit\ program\ worth\ \$400|hurdles\ voucher\ benefits\ program\ worth\ \$400|hurdles\ voucher\ benefit\ package\ worth\ \$400|hurdles\ voucher\ benefits\ package\ worth\ \$400|free\ hurdles\ voucher\ benefit\ \$400|free\ hurdles\ voucher\ benefits\ \$400|hurdles\ voucher\ benefit\ for\ staff\?|hurdles\ voucher\ benefits\ for\ staff\?|hurdles\ voucher\ benefit\ for\ employees\?|hurdles\ voucher\ benefits\ for\ employees\?|hurdles\ voucher\ benefit\ for\ staff:|hurdles\ voucher\ benefits\ for\ staff:|hurdles\ voucher\ benefit\ for\ employees:|hurdles\ voucher\ benefits\ for\ employees:|hurdles\ voucher\ benefit\ for\ team\?|hurdles\ voucher\ benefits\ for\ team\?|hurdles\ voucher\ benefit\ for\ teams\?|hurdles\ voucher\ benefits\ for\ teams\?|hurdles\ voucher\ benefits\ for\ directors|hurdles\ voucher\ benefits\ on\ joining|the\ hurdles\ voucher\ benefits\ for\ employees|hurdles\ voucher\ benefits\ package\ provided|hurdles\ voucher\ benefits\ for\ gig\ workers|hurdles\ voucher\ benefits\ worth\ \$200|hurdles\ voucher\ benefits\ program\ on\ site|hurdles\ voucher\ benefit\ \$250|hurdles\ voucher\ benefit\ for\ ferrets|hurdles\ voucher\ benefits\ for\ ferrets|hurdles\ voucher\ benefit\ administration|hurdles\ voucher\ benefits\ administration|hurdles\ voucher\ benefit\ provided\ monthly|hurdles\ voucher\ benefits\ provided\ monthly|hurdles\ voucher\ benefits\ for\ nurses|hurdles\ voucher\ benefits\ for\ drivers|hurdles\ voucher\ benefit\ for\ all\ nurses|hurdles\ voucher\ benefits\ for\ all\ nurses|hurdles\ voucher\ benefit\ of\ \$12345|hurdles\ voucher\ benefits\ of\ \$12345|hurdles\ voucher\ benefit\ worth\ \$12345|hurdles\ voucher\ benefits\ worth\ \$12345|hurdles\ voucher\ benefit\ up\ to\ \$12345|hurdles\ voucher\ benefits\ up\ to\ \$12345|hurdles\ voucher\ benefit\ \$12345|hurdles\ voucher\ benefits\ \$12345|\$12345\ hurdles\ voucher\ benefit|\$12345\ hurdles\ voucher\ benefits|up\ to\ \$12345\ hurdles\ voucher\ benefit|up\ to\ \$12345\ hurdles\ voucher\ benefits|a\ hurdles\-voucher\-benefits|a\ hurdles\-voucher\-benefit\ program|a\ hurdles\-voucher\-benefits\ program|a\ hurdles\-voucher\-benefit\ plan|a\ hurdles\-voucher\-benefits\ plan|a\ hurdles\-voucher\-benefit\ package|a\ hurdles\-voucher\-benefits\ package|the\ hurdles\-voucher\-benefit\ program|the\ hurdles\-voucher\-benefits\ program|the\ hurdles\-voucher\-benefit\ plan|the\ hurdles\-voucher\-benefits\ plan|the\ hurdles\-voucher\-benefit\ package|the\ hurdles\-voucher\-benefits\ package|complimentary\ hurdles\ voucher\ benefit\ for\ volunteers|complimentary\ hurdles\ voucher\ benefits\ for\ volunteers|complimentary\ hurdles\ voucher\ benefit\ for\ dependents|complimentary\ hurdles\ voucher\ benefits\ for\ dependents|complimentary\ hurdles\ voucher\ benefit\ for\ staff|complimentary\ hurdles\ voucher\ benefits\ for\ staff|complimentary\ hurdles\ voucher\ benefit\ for\ employees|complimentary\ hurdles\ voucher\ benefits\ for\ employees|complimentary\ hurdles\-voucher\-benefit|complimentary\ hurdles\-voucher\-benefits|yearly\ hurdles\ voucher\ benefit\ for\ volunteers|yearly\ hurdles\ voucher\ benefits\ for\ volunteers|yearly\ hurdles\ voucher\ benefit\ for\ dependents|yearly\ hurdles\ voucher\ benefits\ for\ dependents|yearly\ hurdles\ voucher\ benefit\ for\ staff|yearly\ hurdles\ voucher\ benefits\ for\ staff|yearly\ hurdles\ voucher\ benefit\ for\ employees|yearly\ hurdles\ voucher\ benefits\ for\ employees|yearly\ hurdles\-voucher\-benefit|yearly\ hurdles\-voucher\-benefits|hurdles\ voucher\ benefit\ for\ all\ volunteers|hurdles\ voucher\ benefits\ for\ all\ volunteers|hurdles\ voucher\ benefit\ for\ all\ dependents|hurdles\ voucher\ benefits\ for\ all\ dependents|hurdles\ voucher\ benefit\ program\ for\ volunteers|hurdles\ voucher\ benefits\ program\ for\ volunteers|hurdles\ voucher\ benefit\ program\ for\ dependents|hurdles\ voucher\ benefits\ program\ for\ dependents|hurdles\ voucher\ benefit\ plan\ for\ volunteers|hurdles\ voucher\ benefits\ plan\ for\ volunteers|hurdles\ voucher\ benefit\ plan\ for\ dependents|hurdles\ voucher\ benefits\ plan\ for\ dependents|the\ hurdles\ voucher\-benefit|free\ hurdles\-voucher\-benefit|free\ hurdles\-voucher\-benefits|monthly\ hurdles\-voucher\-benefit|monthly\ hurdles\-voucher\-benefits|our\ hurdles\-voucher\-benefit|our\ hurdles\-voucher\-benefits|your\ hurdles\-voucher\-benefit|your\ hurdles\-voucher\-benefits|with\ hurdles\-voucher\-benefit|with\ hurdles\-voucher\-benefits|includes\ hurdles\-voucher\-benefit|includes\ hurdles\-voucher\-benefits|includes\ a\ hurdles\-voucher\-benefit|includes\ a\ hurdles\-voucher\-benefits|includes\ the\ hurdles\-voucher\-benefit|includes\ the\ hurdles\-voucher\-benefits|with\ a\ hurdles\-voucher\-benefit|with\ a\ hurdles\-voucher\-benefits|with\ the\ hurdles\-voucher\-benefit|with\ the\ hurdles\-voucher\-benefits|free\ hurdles\ voucher\-benefit|free\ hurdles\ voucher\-benefits|monthly\ hurdles\ voucher\-benefit|monthly\ hurdles\ voucher\-benefits|our\ hurdles\ voucher\-benefit|our\ hurdles\ voucher\-benefits|hurdles\-voucher\-benefit\ program|hurdles\-voucher\-benefits\ program|free\ hurdles\-voucher\-benefit\ program|monthly\ hurdles\-voucher\-benefit\ program|hurdles\-voucher\-benefit\ plan|hurdles\-voucher\-benefits\ plan|free\ hurdles\-voucher\-benefit\ plan|monthly\ hurdles\-voucher\-benefit\ plan|hurdles\-voucher\-benefit\ package|hurdles\-voucher\-benefits\ package|free\ hurdles\-voucher\-benefit\ package|monthly\ hurdles\-voucher\-benefit\ package|\(hurdles\-voucher\-benefit\)|\(hurdles\-voucher\-benefits\)|\(hurdles\ voucher\ benefits\)|\(hurdles\-voucher\ benefit\)|\(hurdles\-voucher\ benefits\)|hurdles\-voucher\-benefit\.\.\.|hurdles\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
