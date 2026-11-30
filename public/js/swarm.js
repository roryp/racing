// Rival swarm ("team tactics"): the five rivals hunt the player as one pack.
//
//   1. Pack decision: about every 1.2 s, one Microsoft-Decision-1.1 call gets a picture of the race map
//      (the circuit, and a radar of the road around the player) plus the running order. It picks a
//      formation (choice: keep hunting, or box the player in), a job for each rival near the player or
//      just ahead of it (choice), and whether to strike (noul).
//   2. Swarm rules on the answer's probabilities, with no extra calls: a formation holds for 3 s and only
//      changes on a clear vote or two votes in a row, the job probabilities are bids in an auction with one
//      car per place, the strike starts by quorum sensing (enough rivals in their places), and a team board
//      of recent events fades over time.
//   3. Steering every frame: rivals behind the player chase it down in a slipstream train with a catch-up
//      boost, rivals ahead may ease off and wait, and rivals near it hold their places in the box around it.
//      A strike squeezes the player, then the pack surges past with nitro. A car the swarm steers skips its
//      own Decision-1.1 call.
//
// teamOptions() is shared with the server, so the model is only offered jobs a car can actually take.

import { ACCEL, DRAFT_RANGE_M, M_PER_UNIT, MAX_SPEED } from "./config.js";

export const FORMATION_VALUES = ["hunt", "box"];
export const ROLE_VALUES = ["chase", "wait", "cut_off", "flank_left", "flank_right", "tail", "free"];
export const BOX_JOBS = ["cut_off", "flank_left", "flank_right", "tail"];

export const STRIKE_M = 60; // rivals this close to the player take a place in the box around it
export const WAIT_M = 400; // rivals up to this far ahead of the player may ease off and wait for it
export const ALONGSIDE_M = 5;
export const QUORUM = 2; // rivals in their places before the pack strikes
export const ATTACK_HOLD_S = 4;
export const ATTACK_COOLDOWN_S = 8;
export const PACK_CADENCE_MS = 1200;
export const SWITCH_P = 0.6; // a formation this likely replaces the current one at once
// How much faster than its usual top speed a hunting rival may go: the catch-up boost, by difficulty. On
// normal it lets the pack out-run a player who is drafting (about 1.11× the player's top speed), but not
// one who fires nitro.
export const CATCH_UP = { easy: 0.12, normal: 0.17, hard: 0.2 };
const START_GRACE_S = 8; // the race starts as a race: the hunt begins after this many seconds
const MIN_HOLD_S = 3; // a formation stays at least this long, unless it becomes impossible
const SQUEEZE_S = 1.5; // the first part of a strike boxes the player in; then the pack surges past
const IN_PLACE_M = 8;
const GROUP_M = 70;
const CUT_GAP_M = 12;
const TAIL_GAP_M = 15; // inside the 28 m slipstream, with room for the player to brake for a corner
const TRAIN_GAP_M = 9;
const PLAYER_GAP_M = 12; // the player can brake much harder than a rival, so it isn't followed nose to tail
const LATE_MOVE_M = 25; // one move only: a rival ahead covers the player's line from this far out, then holds it
const SURGE_M = 25;
const FLANK_OFFSET = 0.46;
const FLANK_SQUEEZE = 0.4;
const YIELD_OFFSET = 0.15;
const PASS_OFFSET = 0.55;
const WAIT_SPEED = 0.85;
const STATION_GAIN = 1.5 / M_PER_UNIT; // speed change (units/s) per metre away from the car's place
const ROLE_CAPS = { chase: 5, wait: 5, cut_off: 1, flank_left: 1, flank_right: 1, tail: 2, free: 5 };

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const ghost = (car) => Boolean(car.recovery) || car.ghostTime > 0;

/**
 * Formations and jobs that are possible in a pack snapshot. Each car is { number, isPlayer, finished,
 * toPlayerM }, where toPlayerM > 0 means the car is ahead of the player. A rival far behind chases, a rival
 * near the player gets a place in the box, and a rival ahead may wait or race on (on the final lap it races
 * on). `decide` is false when there is nothing for the model to choose.
 */
export function teamOptions(cars, { finalLap = false } = {}) {
  const roles = new Map();
  let near = 0;
  for (const c of cars) {
    if (c.isPlayer || c.finished) continue;
    const d = c.toPlayerM;
    let options;
    if (d < -STRIKE_M) {
      options = ["chase"];
    } else if (d > STRIKE_M) {
      options = d <= WAIT_M && !finalLap ? ["wait", "free"] : ["free"];
    } else {
      near++;
      options = [...(d > ALONGSIDE_M ? ["cut_off"] : []), "flank_left", "flank_right", ...(d < -ALONGSIDE_M ? ["tail"] : [])];
    }
    roles.set(c.number, options);
  }
  const formations = near >= QUORUM ? ["hunt", "box"] : ["hunt"];
  const decide = formations.length > 1 || [...roles.values()].some((o) => o.length > 1);
  return { formations, roles, near, decide };
}

const certain = (choice) => ({ choice, probabilities: { [choice]: 1 }, confidence: null });

/** Offline fallback with the API's answer shape: a formation, a job per rival and the strike vote. */
export function localPackDecision(payload) {
  const finalLap = payload.race?.lap === payload.race?.laps;
  const { formations, roles, near } = teamOptions(payload.cars, { finalLap });
  const playerOffset = payload.cars.find((c) => c.isPlayer)?.offset ?? 0;
  const out = {};
  const taken = new Set();
  // Nearest first: the flank on the rival's own side, then the other flank, the front, the tail.
  const rivals = payload.cars.filter((c) => roles.has(c.number) && !c.isPlayer);
  for (const c of rivals.sort((a, b) => Math.abs(a.toPlayerM) - Math.abs(b.toPlayerM))) {
    const options = roles.get(c.number);
    const own = c.offset < playerOffset ? "flank_left" : "flank_right";
    const order = [own, own === "flank_left" ? "flank_right" : "flank_left", "cut_off", "tail", "wait", "chase", "free"];
    const job = order.find((j) => options.includes(j) && (j === "tail" || !BOX_JOBS.includes(j) || !taken.has(j)));
    taken.add(job);
    out[c.number] = certain(job ?? options[0]);
  }
  return {
    formation: certain(formations.includes("box") ? "box" : "hunt"),
    roles: out,
    attack: near >= QUORUM ? { probability: 0.7 } : null,
  };
}

/**
 * The role auction: each rival's job probabilities are its bids, and the highest bids win until a job's
 * places are taken (one cut-off, one flank on each side, two tails). Returns Map(number -> { role, bid }).
 */
export function auctionRoles({ options, roles }) {
  const bids = [];
  for (const [number, allowed] of options.roles) {
    const dist = roles?.[number]?.probabilities ?? null;
    // Without an answer, a rival bids for its first possible job.
    allowed.forEach((role, i) => bids.push({ number, role, p: dist ? (dist[role] ?? 0) : i === 0 ? 1 : 0 }));
  }
  bids.sort((a, b) => b.p - a.p);
  const used = Object.fromEntries(ROLE_VALUES.map((r) => [r, 0]));
  const result = new Map();
  for (const { number, role, p } of bids) {
    if (result.has(number) || used[role] >= ROLE_CAPS[role]) continue;
    result.set(number, { role, bid: p });
    used[role]++;
  }
  // A rival whose places were all taken races on.
  for (const number of options.roles.keys()) if (!result.has(number)) result.set(number, { role: "free", bid: null });
  return result;
}

function carAhead(race, car) {
  let best = null;
  for (const other of race.cars) {
    if (other === car || other.finished || ghost(other)) continue;
    const gapM = race.deltaZ(car, other) * M_PER_UNIT;
    if (gapM > 0 && gapM <= GROUP_M && (!best || gapM < best.gapM)) best = { car: other, gapM };
  }
  return best;
}

/**
 * Per-frame steering for a rival's team job. Returns null when the job doesn't apply right now (the rival
 * then drives its own Decision-1.1 maneuver), otherwise { targetOffset, speed, catchUp, follow, overtaking,
 * fireNitro }. A null targetOffset keeps the rival's own maneuver for steering; `speed` says how teamSpeed()
 * sets the pace: flat out, following a car, holding a place next to the player, or waiting for it.
 */
export function swarmSteer(race, car) {
  const team = car.swarm;
  const player = race.player;
  if (!team || team.role === "free" || player.finished) return null;
  const aheadM = race.deltaZ(player, car) * M_PER_UNIT; // > 0: this rival is ahead of the player
  const striking = race.time < team.attackUntil;
  const surging = striking && race.time >= team.attackUntil - ATTACK_HOLD_S + SQUEEZE_S;
  const boxed = team.formation === "box";
  const straight = race.track.maxCurveAhead(car.progress, 30) < 3;
  const station = (slotM) => ({ kind: "station", car: player, errorM: slotM - aheadM });
  // One move only: a rival ahead covers the player's line from a distance, then holds it.
  const cover = aheadM >= LATE_MOVE_M ? player.offset : car.offset;
  const job = (targetOffset, speed, more = {}) => ({
    targetOffset,
    speed,
    catchUp: 1 + (CATCH_UP[race.difficulty] ?? CATCH_UP.normal),
    follow: null,
    overtaking: false,
    fireNitro: false,
    ...more,
  });

  switch (team.role) {
    case "chase": {
      if (aheadM > -ALONGSIDE_M) return null;
      if (aheadM >= -STRIKE_M) return job(null, station(-TAIL_GAP_M - 4));
      const lead = carAhead(race, car);
      if (lead && !lead.car.isPlayer) {
        return job(lead.car.offset, { kind: "follow", ...lead }, { follow: lead, fireNitro: lead.car.nitroTime > 0 && lead.gapM < DRAFT_RANGE_M });
      }
      return job(null, { kind: "flat" }, { fireNitro: straight && aheadM < -2 * STRIKE_M });
    }
    case "wait": {
      if (aheadM < -ALONGSIDE_M) return null;
      if (aheadM <= STRIKE_M) return job(cover, station(CUT_GAP_M));
      const racingLine = clamp(race.track.avgCurveAhead(car.progress, 40) * 0.12, -0.55, 0.55);
      return job(racingLine, { kind: "wait", car: player }, { catchUp: 1 });
    }
    case "cut_off":
      // It holds the player up by being in its line, never by braking in front of it.
      if (aheadM < -ALONGSIDE_M || aheadM > 2 * STRIKE_M) return null;
      return job(cover, station(boxed ? CUT_GAP_M : 2 * CUT_GAP_M));
    case "flank_left":
    case "flank_right": {
      if (Math.abs(aheadM) > 2 * STRIKE_M) return null;
      const side = team.role === "flank_left" ? -1 : 1;
      // The box gives way a little when the player leans on it, so a wiggle isn't a crash.
      const leaning = Math.abs(aheadM) < 10 && (player.offset - race.offsetAgo(player, 6)) * side > 0.01;
      const gap = (striking && !surging ? FLANK_SQUEEZE : FLANK_OFFSET) + (leaning ? YIELD_OFFSET : 0);
      return job(player.offset + side * gap, station(surging ? SURGE_M : boxed ? 0 : -10), { overtaking: surging, fireNitro: surging && straight });
    }
    case "tail": {
      if (aheadM > ALONGSIDE_M || aheadM < -2 * STRIKE_M) return null;
      if (surging) {
        const side = player.offset > 0 ? -1 : 1;
        return job(player.offset + side * PASS_OFFSET, station(SURGE_M), { overtaking: true, fireNitro: straight });
      }
      return job(player.offset, station(boxed ? -TAIL_GAP_M : -TAIL_GAP_M - 6), { follow: { car: player, gapM: -aheadM } });
    }
  }
  return null;
}

/**
 * Speed a train car aims for: close up to the gap behind the car it follows, then match its speed, never
 * faster than the car itself could go flat out (`limit`). The player gets a safe gap.
 */
export function followSpeed(target, follow, limit) {
  const { car: lead, gapM } = follow;
  if (lead.isPlayer && gapM < PLAYER_GAP_M) return Math.min(target, lead.speed * 0.97);
  const want = lead.speed * (gapM > TRAIN_GAP_M ? 1.05 : 1);
  return Math.min(limit, Math.max(target, want));
}

/** Target speed for a team job; `limit` is the fastest the car can go right now, catch-up boost included. */
export function teamSpeed(team, target, limit) {
  const s = team.speed;
  switch (s?.kind) {
    case "flat":
      return limit;
    case "follow":
      return followSpeed(target, s, limit);
    case "station": {
      // Hold a place next to the player: its speed, plus a correction for each metre out of place. The
      // correction never exceeds the speed difference the car can still undo with its acceleration by the
      // time it reaches its place (a square-root profile), so it doesn't overshoot into the player.
      const metres = Math.abs(s.errorM);
      const recoverable = 0.8 * Math.sqrt(2 * ACCEL * (metres / M_PER_UNIT));
      const correction = Math.sign(s.errorM) * Math.min(metres * STATION_GAIN, recoverable, MAX_SPEED * 0.3);
      return clamp(s.car.speed + correction, MAX_SPEED * 0.45, limit);
    }
    case "wait":
      return Math.min(target, Math.max(MAX_SPEED * 0.55, s.car.speed * WAIT_SPEED));
    default:
      return target;
  }
}

/** The maneuver a rival's live team job amounts to, so Race Control judges what the car was really doing. */
export function teamManeuver(car) {
  const team = car.swarm;
  if (!team?.live) return null;
  if (team.target) return "slipstream";
  return { wait: "back_off", cut_off: "defend", flank_left: "overtake_left", flank_right: "overtake_right" }[team.role] ?? null;
}

/** The team brain: asks for a pack plan, applies the swarm rules and keeps the team board. */
export class SwarmBrain {
  constructor({ brains, onPlan }) {
    this.brains = brains; // RivalBrains: shares the race, the API client, the map snapshot and the API's health
    this.onPlan = onPlan;
    this.stopped = false;
    this.pending = false;
    this.nextAt = 0;
    this.board = [];
    this.sides = new Map(); // rival id -> which side of the player it was on (+1 ahead, -1 behind)
    this.playerLine = 0;
    this.watchedAt = 0;
    this.attackStart = null;
    this.attackGain = null;
    this.lastMap = null;
    this.stats = { calls: 0, errors: 0, idle: 0, skipped: 0, strikes: 0 };
    this.plan = {
      formation: "hunt",
      formationSince: -Infinity,
      formationDist: null,
      candidate: null,
      roles: new Map(),
      near: 0,
      inPlace: 0,
      attackP: null,
      attackUntil: -Infinity,
      source: "none",
      latencyMs: null,
      error: null,
    };
  }

  get race() {
    return this.brains.race;
  }

  get attackActive() {
    return this.race.time < this.plan.attackUntil;
  }

  stop() {
    this.stopped = true;
    for (const car of this.race.rivals) car.swarm = null;
  }

  /** True when the swarm steers the rival completely, so it doesn't need its own Decision-1.1 call. */
  steers(car) {
    const team = car.swarm;
    if (!team?.live) return false;
    // Only a chase leader still drives its own maneuver and nitro.
    return team.role !== "chase" || Boolean(team.target);
  }

  update(now) {
    if (this.stopped) return;
    this.watch();
    const race = this.race;
    if (this.pending || now < this.nextAt || race.player.finished || race.time < START_GRACE_S) return;
    this.decide(now);
  }

  /** Records a race event on the team board (contacts come from the game loop). */
  observe(event) {
    if (event.type === "contact" && event.rival) this.mark({ kind: "contact", rival: event.rival.number });
  }

  mark(entry) {
    this.board = this.board.filter((e) => !(e.kind === entry.kind && e.rival === entry.rival));
    this.board.unshift({ ...entry, at: this.race.time });
    this.board.length = Math.min(this.board.length, 6);
  }

  /** Board entries with their strength, which halves every 8 s; faded entries are dropped. */
  boardEntries() {
    const now = this.race.time;
    return this.board
      .map((e) => ({ ...e, strength: 0.5 ** ((now - e.at) / 8) }))
      .filter((e) => e.strength >= 0.15);
  }

  boardPayload() {
    const now = this.race.time;
    const out = this.boardEntries().map(({ kind, rival, side, success, at }) => ({
      kind,
      rival: rival ?? null,
      side: side ?? null,
      success: success ?? null,
      agoS: Number((now - at).toFixed(1)),
    }));
    if (Math.abs(this.playerLine) > 0.3) out.push({ kind: "player_line", side: this.playerLine < 0 ? "left" : "right" });
    return out;
  }

  /**
   * Every frame: notes passes between the player and a rival, the player's favourite line and how a strike
   * ended, then starts a strike by quorum sensing once enough rivals hold their places around the player.
   */
  watch() {
    const race = this.race;
    if (race.phase !== "racing") return;
    const dt = race.time - this.watchedAt;
    this.watchedAt = race.time;
    const player = race.player;
    this.playerLine += (player.offset - this.playerLine) * Math.min(1, Math.max(0, dt) / 5);

    for (const car of race.rivals) {
      const aheadM = race.deltaZ(player, car) * M_PER_UNIT;
      if (car.finished || Math.abs(aheadM) > 30) {
        this.sides.delete(car.id);
        continue;
      }
      const side = Math.sign(aheadM);
      const before = this.sides.get(car.id);
      if (side === 0) continue;
      if (before !== undefined && side !== before) {
        if (side < 0) {
          this.mark({ kind: "player_passed", rival: car.number, side: player.offset < car.offset ? "left" : "right" });
        } else {
          this.mark({ kind: "rival_passed", rival: car.number, side: car.offset < player.offset ? "left" : "right" });
          if (this.attackActive) this.attackGain ??= car;
        }
      }
      this.sides.set(car.id, side);
    }

    if (this.attackStart !== null && !this.attackActive) {
      this.mark({ kind: "attack_result", success: Boolean(this.attackGain), rival: this.attackGain?.number ?? null });
      this.attackStart = null;
      this.attackGain = null;
    }

    const plan = this.plan;
    plan.inPlace = race.rivals.filter(
      (c) => c.swarm?.live && BOX_JOBS.includes(c.swarm.role) && Math.abs(c.swarm.errorM ?? Infinity) <= IN_PLACE_M,
    ).length;
    const ready = race.time >= START_GRACE_S && race.time >= plan.attackUntil + ATTACK_COOLDOWN_S;
    if (plan.formation === "box" && ready && plan.inPlace >= QUORUM && (plan.attackP ?? 0) >= 0.5) {
      plan.attackUntil = race.time + ATTACK_HOLD_S;
      for (const car of race.rivals) if (car.swarm) car.swarm.attackUntil = plan.attackUntil;
      this.attackStart = race.time;
      this.attackGain = null;
      this.stats.strikes++;
      this.onPlan?.(this, { formationChanged: false, attackStarted: true });
    }
  }

  async decide(now) {
    const race = this.race;
    const payload = race.packPayload({ formation: this.plan.formation, attack: this.attackActive, board: this.boardPayload() });
    const options = teamOptions(payload.cars, { finalLap: payload.race.lap === payload.race.laps });
    this.nextAt = now + PACK_CADENCE_MS + Math.random() * 300;
    if (!options.decide) {
      this.stats.idle++;
      this.apply(null, options, "idle", null);
      return;
    }
    if (!this.brains.usingApi) {
      this.apply(localPackDecision(payload), options, "local", null);
      return;
    }

    const map = this.brains.mapSnapshot?.() ?? null;
    if (map) payload.map = map;
    this.pending = true;
    try {
      const answer = await this.brains.api.pack(payload);
      if (this.stopped) return;
      this.stats.calls++;
      this.lastMap = map;
      this.apply(answer, options, "api", answer);
    } catch (err) {
      if (this.stopped) return;
      this.stats.errors++;
      this.brains.noteFailure(err);
      this.apply(localPackDecision(payload), options, "local", { error: err.message });
    } finally {
      this.pending = false;
      this.nextAt = performance.now() + PACK_CADENCE_MS + Math.random() * 300;
    }
  }

  apply(answer, options, source, meta) {
    const race = this.race;
    const plan = this.plan;
    const before = plan.formation;

    // Formation, with hysteresis: it holds for MIN_HOLD_S, then switches on a clear vote or when the same
    // formation wins twice in a row. An impossible formation is dropped at once.
    let formation = answer?.formation?.choice;
    if (!options.formations.includes(formation)) {
      formation = options.formations.includes(plan.formation) ? plan.formation : options.formations[0];
    }
    const dist = answer?.formation?.probabilities ?? { [formation]: 1 };
    const clear = (dist[formation] ?? 0) >= SWITCH_P;
    const held = race.time - plan.formationSince >= MIN_HOLD_S;
    if (formation === plan.formation) {
      plan.candidate = null;
    } else if (!options.formations.includes(plan.formation) || (held && (clear || plan.candidate === formation))) {
      plan.formation = formation;
      plan.formationSince = race.time;
      plan.candidate = null;
    } else {
      plan.candidate = formation;
    }
    plan.formationDist = dist;
    plan.near = options.near;
    plan.attackP = answer?.attack?.probability ?? null;

    const jobs = auctionRoles({ options, roles: answer?.roles });
    for (const car of race.rivals) {
      const job = jobs.get(car.number);
      if (!job || car.finished) {
        car.swarm = null;
        continue;
      }
      car.swarm = {
        role: job.role,
        bid: job.bid,
        dist: answer?.roles?.[car.number]?.probabilities ?? null,
        formation: plan.formation,
        attackUntil: plan.attackUntil,
        live: car.swarm?.live ?? false,
        target: car.swarm?.target ?? null,
        errorM: car.swarm?.errorM ?? null,
      };
    }

    plan.roles = jobs;
    plan.source = source;
    plan.latencyMs = meta?.roundTripMs ?? null;
    plan.error = meta?.error ?? null;
    this.onPlan?.(this, { formationChanged: plan.formation !== before, attackStarted: false });
  }
}
