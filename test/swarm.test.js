// Swarm mode (the rival pack hunts the player): the place auction, formation hysteresis, the strike by
// quorum sensing, per-frame team steering, and a whole offline race with the swarm on.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CENTRIFUGAL, M_PER_UNIT, MAX_SPEED, SEGMENT_LENGTH, STEP } from "../public/js/config.js";
import { Race } from "../public/js/race.js";
import { RivalBrains } from "../public/js/rivals.js";
import { auctionRoles, BOX_JOBS, SwarmBrain, teamManeuver, teamOptions } from "../public/js/swarm.js";
import { Track } from "../public/js/track.js";
import { buildPackRequest } from "../lib/prompts.js";

const bids = (entries) => Object.fromEntries(entries.map(([number, p]) => [number, { probabilities: p }]));

describe("place auction", () => {
  it("gives each place around the player to the highest bid, one car per place", () => {
    const box = ["flank_left", "flank_right", "tail"];
    const options = { roles: new Map([[7, box], [22, box], [9, box]]) };
    const roles = bids([
      [7, { flank_left: 0.8 }],
      [22, { flank_left: 0.7, flank_right: 0.2 }],
      [9, { flank_left: 0.6, tail: 0.3 }],
    ]);
    assert.deepEqual(
      [...auctionRoles({ options, roles })].map(([n, j]) => [n, j.role]),
      [
        [7, "flank_left"],
        [9, "tail"], // the left flank was taken, so each takes its next-best place
        [22, "flank_right"],
      ],
    );
  });

  it("gives a rival without an answer its first job, and lets a rival without a place race on", () => {
    const options = { roles: new Map([[3, ["chase"]], [11, ["cut_off"]], [7, ["cut_off"]]]) };
    const jobs = auctionRoles({ options, roles: {} });
    assert.equal(jobs.get(3).role, "chase");
    assert.deepEqual([jobs.get(11).role, jobs.get(7).role].sort(), ["cut_off", "free"]);
  });
});

/** A race in progress with a SwarmBrain driven by hand-written answers. */
function swarmRace() {
  const race = new Race({ track: new Track(), laps: 3 });
  race.phase = "racing";
  const brains = { race, api: null, usingApi: false, noteFailure() {} };
  const plans = [];
  const swarm = new SwarmBrain({ brains, onPlan: (_s, change) => plans.push(change) });
  return { race, swarm, plans };
}

describe("SwarmBrain", () => {
  it("holds a formation, then changes it on a clear vote or the same vote twice in a row", () => {
    const { race, swarm } = swarmRace();
    const options = { formations: ["hunt", "box"], roles: new Map(), near: 2, decide: true };
    const vote = (time, choice, p) => {
      race.time = time;
      swarm.apply({ formation: { choice, probabilities: { [choice]: p } } }, options, "api", {});
      return swarm.plan.formation;
    };
    assert.equal(vote(0, "box", 0.7), "box");
    assert.equal(vote(1, "hunt", 0.9), "box", "a new formation holds for 3 s");
    assert.equal(vote(2, "box", 0.55), "box");
    assert.equal(vote(4, "hunt", 0.5), "box", "one weak vote is not enough");
    assert.equal(vote(4.5, "hunt", 0.5), "hunt", "the same vote twice in a row switches");
    assert.equal(vote(8, "box", 0.9), "box", "a clear vote switches");
  });

  it("strikes once two rivals hold their places and the team votes for it, then regroups", () => {
    const { race, swarm, plans } = swarmRace();
    const [vega, nova] = race.rivals;
    const options = { formations: ["hunt", "box"], roles: new Map([[vega.number, ["flank_left"]], [nova.number, ["flank_right"]]]), near: 2, decide: true };
    race.time = 10;
    swarm.apply({ formation: { choice: "box", probabilities: { box: 0.9 } }, attack: { probability: 0.8 } }, options, "api", {});
    const place = (car, errorM) => Object.assign(car.swarm, { live: true, errorM });
    place(vega, 3);
    place(nova, 20);
    swarm.watch();
    assert.equal(swarm.attackActive, false, "only one rival is in place");
    place(nova, 5);
    swarm.watch();
    assert.equal(swarm.attackActive, true);
    assert.ok(vega.swarm.attackUntil > race.time);
    assert.ok(plans.some((p) => p.attackStarted));

    race.time = 16;
    swarm.watch();
    assert.equal(swarm.attackActive, false, "the team regroups after a strike");
    race.time = 22.5;
    swarm.watch();
    assert.equal(swarm.attackActive, true);
    assert.equal(swarm.stats.strikes, 2);
  });
});

describe("team steering", () => {
  /** Only the cars `place(race)` positions will race, on the longest straight; the others are parked far away. */
  function setup(place) {
    const track = new Track();
    const race = new Race({ track, laps: 3 });
    race.phase = "racing";
    let best = { start: 0, length: 0 };
    let run = 0;
    track.segments.forEach((s, i) => {
      run = s.curve === 0 ? run + 1 : 0;
      if (run > best.length) best = { start: i - run + 1, length: run };
    });
    const z = (best.start + 40) * SEGMENT_LENGTH;
    for (const car of race.cars) {
      car.launchDelay = Infinity;
      car.progress = z + track.length / 2 + race.cars.indexOf(car) * 3000;
    }
    for (const [car, m, offset, speed, job] of place(race)) {
      car.launchDelay = 0;
      car.progress = z + m / M_PER_UNIT;
      car.offset = offset;
      car.speed = MAX_SPEED * speed;
      car.prevProgress = car.progress;
      car.history.fill(offset);
      if (job) car.swarm = { role: job, formation: "box", attackUntil: -Infinity };
    }
    return race;
  }

  /** The player keeps to the middle of the road and slows for sharp corners. */
  const keepLane = (race) => {
    const p = race.player;
    const curve = race.track.maxCurveAhead(p.progress, 40);
    const safe = curve > 0 ? 1 / (CENTRIFUGAL * curve) + 0.22 : 2;
    const speedPct = p.speed / MAX_SPEED;
    return { up: speedPct < safe, down: speedPct > safe + 0.08, left: p.offset > 0.05, right: p.offset < -0.05 };
  };

  function drive(race, seconds, controls = keepLane) {
    const events = [];
    for (let t = 0; t < seconds; t += STEP) {
      race.update(STEP, typeof controls === "function" ? controls(race) : controls);
      events.push(...race.drainEvents());
    }
    return events;
  }

  const aheadOf = (race, car) => race.deltaZ(race.player, car) * M_PER_UNIT;

  it("hunts the player down faster than a rival's usual top speed, in a slipstream train", () => {
    const race = setup((r) => [
      [r.player, 900, 0, 1],
      [r.rivals[0], 0, 0, 0.9, "chase"],
      [r.rivals[1], -20, 0.4, 0.9, "chase"],
    ]);
    const [leader, follower] = race.rivals;
    leader.brain.maneuver = "racing_line";
    let fastest = 0;
    for (let t = 0; t < 3; t += STEP) {
      race.update(STEP, { up: true });
      fastest = Math.max(fastest, leader.speed);
    }
    assert.ok(fastest > leader.topSpeed * 1.05, `the hunter reached ${(fastest / leader.topSpeed).toFixed(3)}× its top speed`);
    assert.equal(follower.swarm.target, leader);
    assert.ok(Math.abs(follower.offset - leader.offset) < 0.05, "the follower holds the leader's line");
  });

  it("boxes the player in: one rival in front in its line, one on each side", () => {
    const race = setup((r) => [
      [r.player, 0, 0, 0.9],
      [r.rivals[0], 50, 0.3, 0.9, "cut_off"], // far enough out to make its one move into the player's line
      [r.rivals[1], -15, -0.5, 0.9, "flank_left"],
      [r.rivals[2], -20, 0.5, 0.9, "flank_right"],
    ]);
    const [front, left, right] = race.rivals;
    const events = [];
    let closestFront = Infinity;
    for (let t = 0; t < 6.5; t += STEP) {
      race.update(STEP, keepLane(race));
      events.push(...race.drainEvents());
      closestFront = Math.min(closestFront, aheadOf(race, front));
    }
    assert.ok(closestFront > 7, `the cut-off came within ${closestFront.toFixed(1)} m of the player's nose`);
    const p = race.player.offset;
    assert.ok(aheadOf(race, front) > 6 && aheadOf(race, front) < 20, `cut-off ${aheadOf(race, front).toFixed(1)} m ahead`);
    assert.ok(Math.abs(front.offset - p) < 0.15, "the cut-off covers the player's line");
    for (const [car, side] of [
      [left, -1],
      [right, 1],
    ]) {
      assert.ok(Math.abs(aheadOf(race, car)) < 8, `${car.name} ${aheadOf(race, car).toFixed(1)} m from alongside`);
      assert.ok(side * (car.offset - p) > 0.25, `${car.name} on the ${side < 0 ? "left" : "right"}`);
    }
    assert.ok(!events.some((e) => e.type === "contact"));
  });

  it("strikes: the flanks squeeze, then surge past the player with nitro", () => {
    const race = setup((r) => [
      [r.player, 0, 0, 1],
      [r.rivals[0], 0, -0.36, 1, "flank_left"],
      [r.rivals[1], 0, 0.36, 1, "flank_right"],
    ]);
    for (const car of race.rivals.slice(0, 2)) car.swarm.attackUntil = race.time + 4;
    drive(race, 3.9);
    for (const car of race.rivals.slice(0, 2)) {
      assert.ok(aheadOf(race, car) > 5, `${car.name} is ${aheadOf(race, car).toFixed(1)} m ahead`);
      assert.ok(car.nitroUses > 0, `${car.name} fired nitro`);
    }
  });

  it("makes a rival ahead ease off and wait for the player", () => {
    const race = setup((r) => [
      [r.player, 0, 0, 0.95],
      [r.rivals[0], 200, 0, 0.95, "wait"],
    ]);
    drive(race, 5);
    assert.ok(aheadOf(race, race.rivals[0]) < 160, `still ${aheadOf(race, race.rivals[0]).toFixed(0)} m ahead`);
  });

  it("keeps the tail at a safe gap, because the player can brake harder than a rival", () => {
    const race = setup((r) => [
      [r.player, 20, 0, 0.8],
      [r.rivals[0], 0, 0.3, 0.9, "tail"],
    ]);
    let closest = Infinity;
    for (let t = 0; t < 4.5; t += STEP) {
      race.update(STEP, { up: t < 3 || t >= 3.4, down: t >= 3 && t < 3.4 }); // a hard stop for a corner
      closest = Math.min(closest, -aheadOf(race, race.rivals[0]));
    }
    assert.equal(race.rivals[0].swarm.target, race.player);
    assert.ok(race.rivals[0].drafting, "close enough for the slipstream");
    assert.ok(closest > 6, `closest gap ${closest.toFixed(1)} m`);
  });

  it("tells Race Control what a rival's team job really was", () => {
    const race = setup((r) => [
      [r.player, 0, 0, 0.9],
      [r.rivals[0], 1.5, 0.1, 0.9, "cut_off"],
    ]);
    const [front] = race.rivals;
    Object.assign(front.swarm, { live: true });
    front.brain.maneuver = "racing_line";
    assert.equal(teamManeuver(front), "defend");
    race.registerContact(race.player, front, "side", front, race.player.speed, front.speed);
    assert.equal(race.drainEvents().find((e) => e.type === "contact").incident.rivalManeuver, "defend");
  });
});

describe("offline swarm race", () => {
  it("hunts and boxes the player in, strikes, and every pack payload is accepted by the server", () => {
    const race = new Race({ track: new Track(), laps: 2 });
    const jobs = new Set();
    const brains = new RivalBrains({
      race,
      api: null,
      mode: "local",
      swarm: true,
      onPlan: () => {
        for (const car of race.rivals) if (car.swarm) jobs.add(car.swarm.role);
      },
    });
    let checked = 0;
    race.startCountdown();
    for (let step = 0; race.phase !== "finished" && step < 60 * 600; step++) {
      const p = race.player;
      const curve = race.track.maxCurveAhead(p.progress, 40);
      const safe = curve > 0 ? 1 / (CENTRIFUGAL * curve) + 0.22 : 2;
      const speedPct = p.speed / MAX_SPEED;
      race.update(STEP, {
        up: speedPct < safe,
        down: speedPct > safe + 0.08,
        left: p.offset > 0.1,
        right: p.offset < -0.1,
        nitro: curve < 2 && p.nitro > 0.6,
      });
      brains.update(race.time * 1000 + step);
      race.drainEvents();
      if (step % 120 === 0) {
        const payload = race.packPayload();
        if (teamOptions(payload.cars).decide) {
          assert.ok(buildPackRequest(payload).questions.length > 0);
          checked++;
        }
      }
    }
    assert.equal(race.phase, "finished");
    for (const { car, total } of race.classify()) assert.ok(Number.isFinite(total), `${car.name} has no finish time`);
    assert.ok(checked > 0, "expected the pack to have something to decide");
    assert.ok(BOX_JOBS.some((j) => jobs.has(j)), `jobs seen: ${[...jobs]}`);
    assert.ok(brains.swarm.stats.strikes > 0, "expected at least one strike");
    assert.ok(brains.swarm.stats.skipped > 0, "cars the swarm steers should skip their own calls");
  });
});
