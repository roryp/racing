// Builds decision requests (input evidence + typed questions) for the
// ways the game consults the model, and compacts the typed answers.
//
//   rival   -> choice (maneuver) + score (pace) + predicate (nitro)
//   pack    -> choice (formation) + choice per rival (job) + predicate (strike), plus a race-map image; swarm mode only
//   steward -> choice (who is responsible) + score (severity)
//   debrief -> score (player rating) + choice (driver of the day) + predicate (clean race)
//
// All client-supplied values are validated/clamped here so the browser can never
// send arbitrary questions to the API through this server.

import { ALONGSIDE_M, FORMATION_VALUES, QUORUM, ROLE_VALUES, teamOptions } from "../public/js/swarm.js";
import { refusals, summarizeChoice, summarizePredicate, summarizeScore } from "./decisions.js";

export const MANEUVERS = [
  {
    value: "racing_line",
    description:
      "Nothing to fight for right now: no car close by, or the car ahead is faster and pulling away. Follow the fastest line through the upcoming corners.",
  },
  {
    value: "overtake_left",
    description:
      "This driver is closing in on a slower car close ahead: pull out to its LEFT and pass. Needs free road on that side.",
  },
  {
    value: "overtake_right",
    description:
      "This driver is closing in on a slower car close ahead: pull out to its RIGHT and pass. Needs free road on that side.",
  },
  {
    value: "slipstream",
    description: "A car is ahead with a straight coming: tuck in directly behind it to draft and build speed for a later pass.",
  },
  {
    value: "defend",
    description: "A faster car is closing from behind: move across to cover its line and block the pass.",
  },
  {
    value: "back_off",
    description: "A car alongside is wheel to wheel with almost no side gap, or contact is imminent: ease off and leave space.",
  },
];
export const MANEUVER_VALUES = MANEUVERS.map((m) => m.value);

export const PACE_LEVELS = [
  { label: "Conserve", description: "Cruise below the limit: nothing to gain right now, or a sharp corner demands care." },
  { label: "Race", description: "Normal, sustainable race pace." },
  { label: "Push", description: "Push near the limit to close a gap or pull away." },
  { label: "Flat out", description: "Absolute maximum attack: a final-lap battle or a decisive overtake." },
];

export const PERSONALITIES = {
  aggressive: "Aggressive: takes risks, attacks at every opportunity, makes late lunges and burns nitro early.",
  tactical: "Tactical: patient, uses the slipstream and saves nitro to time attacks for long straights and the final lap.",
  defensive: "Defensive: protects track position, covers the line of cars behind, rarely risks contact.",
  smooth: "Smooth: clean and consistent, sticks to the racing line, only overtakes when it is easy.",
  wildcard: "Wildcard: unpredictable and opportunistic, likes bold moves at unexpected moments.",
};

// Swarm mode: the rivals race as one team (values shared with public/js/swarm.js).
export const FORMATIONS = [
  {
    value: "hunt",
    description:
      "Keep hunting: rivals behind the human player chase it down in a slipstream train, and rivals near it shadow it loosely until more of the pack arrives.",
  },
  {
    value: "box",
    description:
      "Box the human player in now: one rival in front holds it up, one on each side and one behind, then the pack strikes together.",
  },
];

export const ROLES = [
  { value: "chase", description: "Chase the human player down flat out, drafting team-mates on the way." },
  { value: "wait", description: "Ease off and let the human player catch up, so the pack can box it in." },
  { value: "cut_off", description: "Get in front of the human player and hold it up." },
  { value: "flank_left", description: "Run alongside the human player on its left side to box it in." },
  { value: "flank_right", description: "Run alongside the human player on its right side to box it in." },
  { value: "tail", description: "Sit in the human player's slipstream right behind it, ready to pounce." },
  { value: "free", description: "Race on for itself and ignore the pack." },
];

const FORMATION_TEXT = {
  hunt: "hunting the human player down",
  box: "boxing the human player in",
};

const ROLE_TEXT = {
  chase: "chase the human player down",
  wait: "wait for the human player to catch up",
  cut_off: "hold the human player up from the front",
  flank_left: "box the human player in on its left",
  flank_right: "box the human player in on its right",
  tail: "sit in the human player's slipstream",
  free: "race on for itself",
};

const RIVAL_QUESTIONS = [
  {
    type: "choice",
    name: "maneuver",
    instructions:
      "Which maneuver should this driver commit to for the next one to two seconds? Judge from the cars directly around the driver, the free road on each side, and the track just ahead.",
    choices: MANEUVERS,
  },
  {
    type: "score",
    name: "pace",
    instructions:
      "How hard should this driver push right now, given the personality, the race situation, and the corners just ahead?",
    levels: PACE_LEVELS,
  },
  {
    type: "predicate",
    name: "nitro",
    instructions:
      "Should the driver fire the nitro boost right now? Nitro is best on a long straight, to complete an overtake or escape an attack, or on the final lap. It is wasted right before a sharp corner, when a car blocks the road directly ahead, or when the tank is nearly empty.",
  },
];

export const RESPONSIBILITY = [
  {
    value: "player",
    description: "The human player caused it, e.g. ran into the back of the rival or swerved into it.",
  },
  {
    value: "rival",
    description: "The AI rival caused it, e.g. moved across late into the player or ran into the back of the player.",
  },
  {
    value: "racing_incident",
    description: "Both contributed or it was unavoidable; no driver is predominantly to blame.",
  },
];

export const SEVERITY_LEVELS = [
  { label: "Light touch", description: "Minor contact at a low closing speed; no time or position lost." },
  { label: "Careless", description: "Avoidable contact that cost the other driver time or a position." },
  { label: "Dangerous", description: "Heavy, high-speed or deliberate contact." },
];

const STEWARD_QUESTIONS = [
  {
    type: "choice",
    name: "responsible",
    instructions:
      "Acting as the race steward, who is mainly responsible for this contact? Judge from the telemetry.",
    choices: RESPONSIBILITY,
  },
  {
    type: "score",
    name: "severity",
    instructions: "How serious was this contact?",
    levels: SEVERITY_LEVELS,
  },
];

export const RATING_LEVELS = [
  { label: "Rookie", description: "Struggled: slow, many off-track moments or contacts, finished near the back." },
  { label: "Club racer", description: "Solid but unspectacular: some mistakes, a mid-pack result." },
  { label: "Pro", description: "Fast and mostly clean, with a strong result." },
  { label: "Champion", description: "Dominant: won or fought for the win with clean, decisive driving." },
];

// ---------------------------------------------------------------------------
// Validation helpers

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function num(value, min, max, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

function int(value, min, max, fallback = min) {
  return Math.round(num(value, min, max, fallback));
}

function text(value, maxLength, fallback = "") {
  if (typeof value !== "string") return fallback;
  // Strip control characters so client text can't break the prompt layout.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLength);
  return cleaned || fallback;
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Natural-language helpers

const LANE_WIDTH = 2 / 3; // road spans offset -1..+1 with three lanes
const CAR_WIDTH = 0.28; // car width in the same offset units

function roadPosition(offset) {
  if (offset < -0.75) return "on the far left edge of the road";
  if (offset < -0.35) return "in the left lane";
  if (offset < -0.12) return "center-left";
  if (offset <= 0.12) return "in the center of the road";
  if (offset <= 0.35) return "center-right";
  if (offset <= 0.75) return "in the right lane";
  return "on the far right edge of the road";
}

function lateralRelation(otherOffset, selfOffset) {
  const lanes = (otherOffset - selfOffset) / LANE_WIDTH;
  const a = Math.abs(lanes);
  if (a < 0.3) return "directly in line";
  const side = lanes > 0 ? "right" : "left";
  if (a < 0.9) return `slightly to the ${side}`;
  return `${a < 1.6 ? "about one lane" : "two lanes"} to the ${side}`;
}

/** Describe the free road beside a car at `offset` (-1 left edge .. +1 right edge). */
function passingRoom(offset) {
  const describe = (room) => (room > 0.75 ? "wide open" : room > 0.45 ? "tight" : "blocked by the road edge");
  return `left side ${describe(offset + 1)}, right side ${describe(1 - offset)}`;
}

function sideGap(otherOffset, selfOffset) {
  const gap = (Math.abs(otherOffset - selfOffset) - CAR_WIDTH) / CAR_WIDTH;
  if (gap < 0.25) return "wheel to wheel with almost no side gap (contact risk)";
  return `with a clear side gap of ${gap.toFixed(1)} car widths`;
}

function speedRelation(relKmh, subject, other, isAhead) {
  const d = Math.round(Math.abs(relKmh));
  if (d < 4) return "same speed";
  if (isAhead) {
    return relKmh < 0 ? `${d} km/h slower (${subject} is closing in)` : `${d} km/h faster (pulling away from ${subject})`;
  }
  return relKmh > 0 ? `${d} km/h faster (closing in on ${subject})` : `${d} km/h slower (dropping back)`;
}

function describeTrack(features) {
  if (!features.length) return "straight road ahead.";
  const parts = features.map((f, i) => {
    const len = Math.round(f.lengthM);
    if (i === 0 && f.inM < 8) {
      return f.kind === "straight"
        ? `currently on a straight with ${len} m to go`
        : `currently in a ${f.severity} ${f.dir}-hand corner with ${len} m to go`;
    }
    const lead = i === 0 ? `in ${Math.round(f.inM)} m, ` : "";
    return f.kind === "straight" ? `${lead}a ${len} m straight` : `${lead}a ${f.severity} ${f.dir}-hand corner (${len} m long)`;
  });
  return `${parts.join(", then ")}.`;
}

const ELEVATION_TEXT = {
  flat: "",
  uphill: " The road climbs.",
  downhill: " The road drops downhill.",
  crest: " A blind crest is coming up.",
  dip: " The road dips into a compression.",
};

// ---------------------------------------------------------------------------
// Rival driver decisions

function readNeighbour(raw, selfOffset) {
  if (!raw || typeof raw !== "object") return null;
  return {
    name: text(raw.name, 24, "Unknown"),
    isPlayer: raw.isPlayer === true,
    gapM: num(raw.gapM, 0, 2000),
    offset: num(raw.offset, -2, 2, selfOffset),
    relSpeedKmh: num(raw.relSpeedKmh, -400, 400),
  };
}

function readTrack(raw) {
  return Array.isArray(raw)
    ? raw.slice(0, 4).map((f) => ({
        kind: oneOf(f?.kind, ["straight", "curve"], "straight"),
        dir: oneOf(f?.dir, ["left", "right"], "right"),
        severity: oneOf(f?.severity, ["gentle", "medium", "sharp"], "medium"),
        inM: num(f?.inM, 0, 5000),
        lengthM: num(f?.lengthM, 0, 5000),
      }))
    : [];
}

function readTeam(raw) {
  if (!raw || typeof raw !== "object" || !ROLE_VALUES.includes(raw.role)) return null;
  return { formation: oneOf(raw.formation, FORMATION_VALUES, "hunt"), role: raw.role, attack: raw.attack === true };
}

function normalizeRivalState(raw) {
  requireObject(raw, "rival state");
  const driver = requireObject(raw.driver, "driver");
  const race = raw.race && typeof raw.race === "object" ? raw.race : {};
  const self = raw.self && typeof raw.self === "object" ? raw.self : {};
  const offset = num(self.offset, -2, 2);

  const laps = int(race.laps, 1, 20, 3);
  const track = readTrack(raw.track);

  return {
    name: text(driver.name, 24, "Rival"),
    number: int(driver.number, 0, 99, 0),
    personality: oneOf(driver.personality, Object.keys(PERSONALITIES), "smooth"),
    lap: int(race.lap, 1, laps, 1),
    laps,
    position: int(race.position, 1, 12, 1),
    cars: int(race.cars, 1, 12, 6),
    gapToLeaderS: num(race.gapToLeaderS, 0, 600),
    gapToNextS: num(race.gapToNextS, 0, 600),
    speedKmh: num(self.speedKmh, 0, 600),
    topSpeedKmh: num(self.topSpeedKmh, 1, 600, 300),
    offset,
    nitro: num(self.nitro, 0, 1),
    nitroActive: self.nitroActive === true,
    lastManeuver: oneOf(self.lastManeuver, MANEUVER_VALUES, null),
    lastManeuverAgoS: num(self.lastManeuverAgoS, 0, 600),
    track,
    elevation: oneOf(raw.elevation, Object.keys(ELEVATION_TEXT), "flat"),
    ahead: readNeighbour(raw.ahead, offset),
    behind: readNeighbour(raw.behind, offset),
    alongside: readNeighbour(raw.alongside, offset),
    team: readTeam(raw.team),
  };
}

function neighbourName(n) {
  return n.isPlayer ? "the human player" : `${n.name} (AI rival)`;
}

export function buildRivalRequest(raw) {
  const s = normalizeRivalState(raw);
  const finalLap = s.lap === s.laps;
  const lines = [];

  lines.push(`Arcade circuit race, ${s.laps} laps, ${s.cars} cars. Driver under review: ${s.name} (#${s.number}).`);
  lines.push(`Personality: ${PERSONALITIES[s.personality]}`);

  const lapText = finalLap ? `FINAL LAP (${s.lap} of ${s.laps})` : `lap ${s.lap} of ${s.laps}`;
  const standing =
    s.position === 1
      ? `leading the race${s.gapToNextS > 0 ? `, ${s.gapToNextS.toFixed(1)} s ahead of P2` : ""}`
      : `running P${s.position} of ${s.cars}, ${s.gapToLeaderS.toFixed(1)} s behind the leader`;
  lines.push(`Race situation: ${lapText}; ${standing}.`);

  const nitroState = s.nitroActive ? "nitro currently firing" : `nitro tank ${Math.round(s.nitro * 100)}%`;
  lines.push(
    `Car: ${Math.round(s.speedKmh)} km/h (top speed ${Math.round(s.topSpeedKmh)} km/h), ${roadPosition(s.offset)}, ${nitroState}.`,
  );
  lines.push(`Track ahead: ${describeTrack(s.track)}${ELEVATION_TEXT[s.elevation]}`);

  if (s.ahead) {
    lines.push(
      `Car ahead: ${neighbourName(s.ahead)}, ${Math.round(s.ahead.gapM)} m ahead, ${lateralRelation(s.ahead.offset, s.offset)}, ` +
        `${speedRelation(s.ahead.relSpeedKmh, s.name, s.ahead.name, true)}. Room to pass it: ${passingRoom(s.ahead.offset)}.`,
    );
  } else {
    lines.push("Car ahead: none within 150 m.");
  }
  if (s.behind) {
    lines.push(
      `Car behind: ${neighbourName(s.behind)}, ${Math.round(s.behind.gapM)} m behind, ${lateralRelation(s.behind.offset, s.offset)}, ` +
        `${speedRelation(s.behind.relSpeedKmh, s.name, s.behind.name, false)}.`,
    );
  } else {
    lines.push("Car behind: none within 100 m.");
  }
  if (s.alongside) {
    lines.push(
      `Alongside: ${neighbourName(s.alongside)} is side by side, ${lateralRelation(s.alongside.offset, s.offset)}, ${sideGap(s.alongside.offset, s.offset)}.`,
    );
  }
  if (s.lastManeuver) {
    lines.push(`Previous maneuver: ${s.lastManeuver} (chosen ${s.lastManeuverAgoS.toFixed(1)} s ago).`);
  }
  if (s.team) {
    lines.push(
      `Team plan: the AI rivals hunt the human player as one pack, currently ${FORMATION_TEXT[s.team.formation]}. ` +
        `${s.name}'s job: ${ROLE_TEXT[s.team.role]}.${s.team.attack ? " The pack is striking now: squeeze the human player and rush past it." : ""}`,
    );
  }

  return { input: lines.join("\n"), questions: RIVAL_QUESTIONS };
}

export function parseRivalDecision(result) {
  const maneuver = summarizeChoice(result.answers.maneuver);
  return {
    maneuver: maneuver && MANEUVER_VALUES.includes(maneuver.choice) ? maneuver : null,
    pace: summarizeScore(result.answers.pace),
    nitro: summarizePredicate(result.answers.nitro),
    refusals: refusals(result.answers),
  };
}

// ---------------------------------------------------------------------------
// Rival team (swarm mode) decisions

const BOARD_KINDS = ["player_passed", "rival_passed", "contact", "player_line", "attack_result"];

function readTeamCar(raw) {
  if (!raw || typeof raw !== "object") return null;
  const isPlayer = raw.isPlayer === true;
  return {
    name: isPlayer ? "the human player" : text(raw.name, 24, "Rival"),
    number: int(raw.number, 0, 99, 0),
    isPlayer,
    personality: isPlayer ? null : oneOf(raw.personality, Object.keys(PERSONALITIES), "smooth"),
    position: int(raw.position, 1, 12, 1),
    finished: raw.finished === true,
    gapToLeaderS: num(raw.gapToLeaderS, 0, 600),
    speedKmh: num(raw.speedKmh, 0, 600),
    offset: num(raw.offset, -2, 2),
    nitro: num(raw.nitro, 0, 1),
    toPlayerM: isPlayer ? 0 : num(raw.toPlayerM, -5000, 5000),
    role: isPlayer ? null : oneOf(raw.role, ROLE_VALUES, null),
  };
}

/** Typed team-board events, rendered to text here so the browser can't inject free text. */
function describeBoard(raw, rivals) {
  if (!Array.isArray(raw)) return [];
  const names = new Map(rivals.map((c) => [c.number, c.name]));
  const out = [];
  for (const e of raw.slice(0, 8)) {
    if (!e || typeof e !== "object" || !BOARD_KINDS.includes(e.kind)) continue;
    const rival = names.get(int(e.rival, -1, 99, -1)) ?? null;
    const side = oneOf(e.side, ["left", "right"], null);
    const ago = `${Math.round(num(e.agoS, 0, 600))} s ago`;
    if (e.kind === "player_passed" && rival && side) out.push(`the human player overtook ${rival} on the ${side} ${ago}`);
    else if (e.kind === "rival_passed" && rival && side) out.push(`${rival} overtook the human player on the ${side} ${ago}`);
    else if (e.kind === "contact" && rival) out.push(`the human player and ${rival} touched ${ago}`);
    else if (e.kind === "player_line" && side) out.push(`the human player keeps to the ${side} of the road`);
    else if (e.kind === "attack_result") {
      out.push(e.success === true ? `the last strike worked${rival ? `: ${rival} got past` : ""} (${ago})` : `the last strike failed (${ago})`);
    }
    if (out.length === 4) break;
  }
  return out;
}

function describeTeamCar(c) {
  const who = c.isPlayer ? `the human player (#${c.number})` : `${c.name} (#${c.number}, ${c.personality} AI rival)`;
  if (c.finished) return `P${c.position} ${who}: finished.`;
  const parts = [
    c.position === 1 ? "leader" : `${c.gapToLeaderS.toFixed(1)} s behind the leader`,
    `${Math.round(c.speedKmh)} km/h`,
    roadPosition(c.offset),
    `nitro ${Math.round(c.nitro * 100)}%`,
  ];
  if (!c.isPlayer) {
    const d = Math.round(Math.abs(c.toPlayerM));
    if (c.toPlayerM > ALONGSIDE_M) parts.push(`${d} m ahead of the human player`);
    else if (c.toPlayerM < -ALONGSIDE_M) parts.push(`${d} m behind the human player`);
    else parts.push("alongside the human player");
    if (c.role) parts.push(`current job: ${ROLE_TEXT[c.role]}`);
  }
  return `P${c.position} ${who}: ${parts.join(", ")}.`;
}

const MAP_MAX_BYTES = 160 * 1024;
const MAP_MIN_PX = 320; // Microsoft-Decision-1.1 turns smaller images down

/** The race map from the browser: a PNG data URL of a size the model takes, else null (text only). */
function readMap(raw) {
  const match = typeof raw === "string" ? /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw) : null;
  if (!match) return null;
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length < 24 || bytes.length > MAP_MAX_BYTES) return null;
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!png || Math.min(width, height) < MAP_MIN_PX || Math.max(width, height) > 2048) return null;
  return match[1];
}

/**
 * One call for the whole pack: a formation, a job per rival and whether to strike, with a picture of the
 * race map when the browser sends one. Only formations and jobs the cars can actually take are offered
 * (see teamOptions). `textInput` is the same state without the map, for a deployment that takes no images.
 */
export function buildPackRequest(raw) {
  requireObject(raw, "pack state");
  if (!Array.isArray(raw.cars)) throw new TypeError("pack state needs the cars");
  const cars = [];
  const numbers = new Set();
  for (const c of raw.cars.slice(0, 12).map(readTeamCar)) {
    if (!c || (!c.isPlayer && numbers.has(c.number))) continue;
    if (!c.isPlayer) numbers.add(c.number);
    cars.push(c);
  }
  if (cars.filter((c) => c.isPlayer).length !== 1) throw new TypeError("pack state needs exactly one human player");
  const rivals = cars.filter((c) => !c.isPlayer);
  const race = raw.race && typeof raw.race === "object" ? raw.race : {};
  const laps = int(race.laps, 1, 20, 3);
  const lap = int(race.lap, 1, laps, 1);
  const options = teamOptions(cars, { finalLap: lap === laps });
  if (!options.decide) throw new TypeError("nothing for the pack to decide");

  const plan = raw.plan && typeof raw.plan === "object" ? raw.plan : {};
  const formation = oneOf(plan.formation, FORMATION_VALUES, "hunt");
  const board = describeBoard(raw.board, rivals);
  const map = readMap(raw.map);

  const head =
    `Arcade circuit race, ${lap === laps ? `FINAL LAP (${lap} of ${laps})` : `lap ${lap} of ${laps}`}, ${cars.length} cars. ` +
    `The ${rivals.length} AI rivals hunt the human player as one pack: find it, box it in and get past it.`;
  const body = [
    `Track ahead of the human player: ${describeTrack(readTrack(raw.track))}`,
    "Running order:",
    ...cars.map(describeTeamCar),
    `Pack plan so far: ${FORMATION_TEXT[formation]}; strike ${plan.attack === true ? "ON" : "off"}.`,
    ...(board.length ? [`Team board: ${board.join("; ")}.`] : []),
  ];
  const mapLines = [
    "The race map below shows every car labelled with its number (YOU is the human player): on the left the whole circuit, " +
      "on the right a radar of the road 60 m ahead of (up) and behind the human player, with cars further away as arrows " +
      "at the edge marked with their distance.",
    "Race map: image:map.png",
  ];

  const questions = [];
  if (options.formations.length > 1) {
    questions.push({
      type: "choice",
      name: "formation",
      instructions: "Should the pack keep hunting the human player, or box it in now?",
      choices: FORMATIONS.filter((f) => options.formations.includes(f.value)),
    });
  }
  for (const c of rivals) {
    const allowed = options.roles.get(c.number);
    if (!allowed || allowed.length < 2) continue;
    questions.push({
      type: "choice",
      name: `role_${c.number}`,
      instructions: `Which job should ${c.name} (#${c.number}) take in the pack right now?`,
      choices: ROLES.filter((r) => allowed.includes(r.value)),
    });
  }
  if (options.near >= QUORUM) {
    questions.push({
      type: "predicate",
      name: "attack",
      instructions:
        "Should the pack strike the human player as soon as two rivals are in their places around it: squeeze it, then rush past with nitro? Best with a straight coming.",
    });
  }

  const request = { input: [head, ...(map ? mapLines : []), ...body].join("\n"), questions };
  if (map) {
    request.assets = { "map.png": { type: "image", format: "png", data_base64: map } };
    request.textInput = [head, ...body].join("\n");
  }
  return request;
}

export function parsePackDecision(result) {
  const formation = summarizeChoice(result.answers.formation);
  const roles = {};
  for (const [name, answer] of Object.entries(result.answers)) {
    const match = /^role_(\d{1,2})$/.exec(name);
    const role = match && summarizeChoice(answer);
    if (role && ROLE_VALUES.includes(role.choice)) roles[Number(match[1])] = role;
  }
  return {
    formation: formation && FORMATION_VALUES.includes(formation.choice) ? formation : null,
    roles,
    attack: summarizePredicate(result.answers.attack),
    refusals: refusals(result.answers),
  };
}

// ---------------------------------------------------------------------------
// Race Control (steward) decisions

function lateralMove(value, mover, target) {
  const lanes = num(value, -3, 3) / LANE_WIDTH;
  const a = Math.abs(lanes);
  if (a < 0.08) return `${mover} held its line`;
  return `${mover} moved ${a.toFixed(2)} lane widths ${lanes > 0 ? "toward" : "away from"} ${target}`;
}

export function buildStewardRequest(raw) {
  requireObject(raw, "incident");
  const rival = raw.rival && typeof raw.rival === "object" ? raw.rival : {};
  const name = text(rival.name, 24, "the rival");
  const number = int(rival.number, 0, 99, 0);
  const laps = int(raw.laps, 1, 20, 3);
  const lap = int(raw.lap, 1, laps, 1);
  const kind = oneOf(raw.kind, ["rear", "side"], "side");
  const front = oneOf(raw.front, ["player", "rival", "level"], "level");
  const playerKmh = num(raw.playerSpeedKmh, 0, 600);
  const rivalKmh = num(raw.rivalSpeedKmh, 0, 600);
  const closing = Math.round(Math.abs(playerKmh - rivalKmh));
  const maneuver = oneOf(raw.rivalManeuver, MANEUVER_VALUES, null);

  let contact;
  if (kind === "rear" && front === "rival") {
    contact = `rear-end: the player ran into the back of ${name} with a closing speed of ${closing} km/h.`;
  } else if (kind === "rear" && front === "player") {
    contact = `rear-end: ${name} ran into the back of the player with a closing speed of ${closing} km/h.`;
  } else {
    contact = `side-by-side contact while the cars were alongside each other (speed difference ${closing} km/h).`;
  }

  const lines = [
    `Race Control incident review. Arcade circuit race, lap ${lap} of ${laps}.`,
    `Contact between the human player (#1) and AI rival ${name} (#${number}).`,
    `Type: ${contact}`,
    `Speeds at contact: player ${Math.round(playerKmh)} km/h, ${name} ${Math.round(rivalKmh)} km/h.`,
    `In the 0.6 s before contact: ${lateralMove(raw.playerLateral, "the player", name)}; ${lateralMove(raw.rivalLateral, name, "the player")}.`,
    `${name}'s active maneuver: ${maneuver ?? "unknown"}.`,
    `Player inputs: braking ${raw.playerBraking === true ? "yes" : "no"}, nitro ${raw.playerNitro === true ? "yes" : "no"}, off track ${raw.playerOffTrack === true ? "yes" : "no"}.`,
  ];

  return { input: lines.join("\n"), questions: STEWARD_QUESTIONS };
}

export function parseStewardDecision(result) {
  return {
    responsible: summarizeChoice(result.answers.responsible),
    severity: summarizeScore(result.answers.severity),
    refusals: refusals(result.answers),
  };
}

// ---------------------------------------------------------------------------
// Post-race debrief

function formatTime(seconds) {
  if (seconds === null) return "did not finish";
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, "0")}`;
}

export function buildDebriefRequest(raw) {
  requireObject(raw, "race summary");
  if (!Array.isArray(raw.drivers) || raw.drivers.length < 2) {
    throw new TypeError("race summary needs at least two drivers");
  }
  const laps = int(raw.laps, 1, 20, 3);
  const difficulty = oneOf(raw.difficulty, ["easy", "normal", "hard"], "normal");

  const seen = new Set();
  const drivers = raw.drivers.slice(0, 8).map((d, i) => {
    let name = text(d?.name, 24, `Driver ${i + 1}`);
    while (seen.has(name)) name = `${name}*`;
    seen.add(name);
    const finishedTime = d?.timeS === null || d?.timeS === undefined ? null : num(d.timeS, 0, 36_000);
    return {
      name,
      isPlayer: d?.isPlayer === true,
      personality: oneOf(d?.personality, Object.keys(PERSONALITIES), null),
      start: int(d?.start, 1, 12, i + 1),
      finish: int(d?.finish, 1, 12, i + 1),
      timeS: finishedTime,
      penaltyS: num(d?.penaltyS, 0, 600),
      bestLapS: num(d?.bestLapS, 0, 3600, 0) || null,
      overtakes: int(d?.overtakes, 0, 999, 0),
      contacts: int(d?.contacts, 0, 999, 0),
    };
  });
  if (!drivers.some((d) => d.isPlayer)) throw new TypeError("race summary must include the player");

  const p = raw.player && typeof raw.player === "object" ? raw.player : {};
  const player = {
    offTrackS: num(p.offTrackS, 0, 3600),
    wallHits: int(p.wallHits, 0, 999, 0),
    nitroUses: int(p.nitroUses, 0, 999, 0),
    topSpeedKmh: num(p.topSpeedKmh, 0, 600),
  };

  const describeDriver = (d) =>
    `${d.isPlayer ? "PLAYER" : "AI"} ${d.name}${d.personality ? ` (${d.personality})` : ""}: started P${d.start}, finished P${d.finish}, ` +
    `total ${formatTime(d.timeS)}${d.penaltyS > 0 ? ` incl. ${d.penaltyS} s penalties` : ""}, best lap ${d.bestLapS ? formatTime(d.bestLapS) : "n/a"}, ` +
    `${d.overtakes} overtakes, ${d.contacts} contacts`;

  const ordered = [...drivers].sort((a, b) => a.finish - b.finish);
  const lines = [
    `Post-race debrief. Arcade circuit race: ${laps} laps, ${drivers.length} cars, ${difficulty} difficulty.`,
    "Final classification:",
    ...ordered.map((d) => `- ${describeDriver(d)}`),
    `Player driving stats: ${player.offTrackS.toFixed(1)} s off track, ${player.wallHits} crashes into roadside objects, ` +
      `${player.nitroUses} nitro boosts, top speed ${Math.round(player.topSpeedKmh)} km/h.`,
  ];

  const questions = [
    {
      type: "score",
      name: "rating",
      instructions: "Rate the PLAYER's overall race performance: result, pace, racecraft and cleanliness.",
      levels: RATING_LEVELS,
    },
    {
      type: "choice",
      name: "driver_of_the_day",
      instructions:
        "Who is driver of the day? Reward positions gained from the start, overtakes, a strong result and clean driving.",
      choices: drivers.map((d) => ({
        value: d.name,
        description: `${d.isPlayer ? "The human player" : "AI rival"}: P${d.start} to P${d.finish}, ${d.overtakes} overtakes, ${d.contacts} contacts.`,
      })),
    },
    {
      type: "predicate",
      name: "clean_racer",
      instructions:
        "Did the PLAYER race cleanly: no penalties, very few contacts with other cars, and little time off track?",
    },
  ];

  return { input: lines.join("\n"), questions };
}

export function parseDebriefDecision(result) {
  return {
    rating: summarizeScore(result.answers.rating),
    driverOfTheDay: summarizeChoice(result.answers.driver_of_the_day),
    cleanRacer: summarizePredicate(result.answers.clean_racer),
    refusals: refusals(result.answers),
  };
}
