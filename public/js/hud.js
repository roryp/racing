// DOM HUD: race telemetry, minimap, the Pit Wall (live Decisions API answers),
// the swarm panel (the rival pack), the Race Control log and the results/debrief screen.

import { FORMATIONS, M_PER_UNIT, MANEUVERS, NITRO_COST, RIVALS, ROLES, toKmh } from "./config.js";
import { BOX_JOBS, QUORUM } from "./swarm.js";

const $ = (id) => document.getElementById(id);
const PACE_LABELS = ["Conserve", "Race", "Push", "Flat out"];
const SEVERITY_LABELS = ["Light touch", "Careless", "Dangerous"];
const MAP_SIZE = 384; // each half of the race map sent to the pack (Decision-1.1 needs at least ~320 px)
const RADAR_M = 60;

export function formatTime(t) {
  if (t === null || t === undefined || !Number.isFinite(t)) return "--:--.--";
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, "0")}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const pct = (p) => `${Math.round((p ?? 0) * 100)}%`;

function boardText(entry, names) {
  const rival = names.get(entry.rival) ?? "a rival";
  switch (entry.kind) {
    case "player_passed":
      return `You passed ${rival} on the ${entry.side}`;
    case "rival_passed":
      return `${rival} passed you on the ${entry.side}`;
    case "contact":
      return `Contact with ${rival}`;
    case "attack_result":
      return entry.success ? `Strike worked: ${rival} got past` : "Strike failed";
    default:
      return entry.kind;
  }
}

function roleNote(car, swarm, race) {
  const team = car.swarm;
  if (!team) return "";
  const bid = Number.isFinite(team.bid) && team.dist ? ` · bid ${team.bid.toFixed(2)}` : "";
  const m = Math.round(Math.abs(race.deltaZ(race.player, car) * M_PER_UNIT));
  if (team.role === "free") return `racing for itself${bid}`;
  if (!team.live) return `getting into position${bid}`;
  if (swarm.attackActive && BOX_JOBS.includes(team.role)) return `STRIKING · own call skipped${bid}`;
  switch (team.role) {
    case "chase":
      return team.target ? `hunting you in ${team.target.name}'s slipstream · ${m} m back · own call skipped` : `hunting you · ${m} m back`;
    case "wait":
      return `waiting for you · ${m} m ahead · own call skipped${bid}`;
    case "cut_off":
      return `holding you up from the front · own call skipped${bid}`;
    case "flank_left":
      return `boxing you in on your left · own call skipped${bid}`;
    case "flank_right":
      return `boxing you in on your right · own call skipped${bid}`;
    case "tail":
      return `in your slipstream · own call skipped${bid}`;
  }
  return bid;
}

export class Hud {
  constructor(track, api) {
    this.track = track;
    this.api = api;
    this.el = {
      hud: $("hud"),
      pos: $("hud-pos"),
      cars: $("hud-cars"),
      lap: $("hud-lap"),
      laps: $("hud-laps"),
      time: $("hud-time"),
      lapTime: $("hud-laptime"),
      best: $("hud-best"),
      penaltyRow: $("hud-penalty-row"),
      penalty: $("hud-penalty"),
      speed: $("hud-speed"),
      nitroFill: $("hud-nitro-fill"),
      nitroBox: $("hud-nitro"),
      touchNitro: $("touch-nitro"),
      draft: $("hud-draft"),
      center: $("hud-center"),
      lights: $("start-lights"),
      ticker: $("ticker"),
      minimap: $("minimap"),
      cards: $("rival-cards"),
      rcLog: $("rc-log"),
      apiStatus: $("api-status"),
      statCalls: $("stat-calls"),
      statLatency: $("stat-latency"),
      statTokens: $("stat-tokens"),
      statCost: $("stat-cost"),
      legend: $("legend"),
      swarm: $("swarm"),
      swarmSrc: $("swarm-src"),
      swarmFormation: $("swarm-formation"),
      swarmHold: $("swarm-hold"),
      swarmDist: $("swarm-dist"),
      swarmDistLegend: $("swarm-dist-legend"),
      swarmVotes: $("swarm-votes"),
      swarmQuorumFill: $("swarm-quorum-fill"),
      swarmQuorumLine: $("swarm-quorum-line"),
      swarmBoard: $("swarm-board"),
      swarmStats: $("swarm-stats"),
      swarmMap: $("swarm-map"),
      hunt: $("hud-hunt"),
    };
    this.swarmBrain = null;
    this.rivalNames = new Map(RIVALS.map((r) => [r.number, r.name]));
    this.minimapCtx = this.el.minimap.getContext("2d");
    this.minimapBase = this.drawMinimapBase();
    this.cards = new Map();
    this.flashTimeout = null;
    this.tickerTimeout = null;
    this.frame = 0;
    this.rcEntries = new Map();
    this.el.legend.innerHTML = Object.values(MANEUVERS)
      .map((m) => `<span><i style="background:${m.color}"></i>${m.label}</span>`)
      .join("");
  }

  // ---- race setup -----------------------------------------------------------

  setupRace(race, { swarm = false } = {}) {
    this.race = race;
    this.el.cars.textContent = race.cars.length;
    this.el.laps.textContent = race.laps;
    this.el.rcLog.innerHTML = '<li class="muted">No incidents yet. Contact between you and a rival triggers a review.</li>';
    this.rcEntries.clear();
    this.el.cards.innerHTML = "";
    this.cards.clear();
    for (const car of race.rivals) {
      const card = document.createElement("div");
      card.className = "card";
      card.style.setProperty("--team", car.color);
      card.style.setProperty("--team-glow", `${car.color}b3`); // 70% alpha, for the decision pulse
      card.innerHTML = `
        <div class="card-head">
          <span class="swatch"></span><b>${escapeHtml(car.name)}</b><span class="num">#${car.number}</span>
          <span class="persona">${car.personality}</span><span class="cpos">P${car.position}</span>
        </div>
        <div class="maneuver"><span class="m-label">Waiting for first decision…</span><span class="src"></span></div>
        <div class="role-row" title="Swarm job from the pack decision (choice), won in the role auction"><span class="role-tag">–</span><span class="role-note"></span></div>
        <div class="dist" title="choice: maneuver probabilities"></div>
        <div class="metrics">
          <div class="metric pace" title="score: pace (0 = Conserve … 3 = Flat out)">
            <div class="mhead"><label>pace</label><span class="val">–</span></div>
            <div class="meter"><div class="fill"></div></div>
          </div>
          <div class="metric nitro" title="noul: probability that firing nitro now is right (line = threshold)">
            <div class="mhead"><label>nitro</label><span class="val">–</span></div>
            <div class="meter"><div class="fill"></div><div class="thresh"></div></div>
          </div>
        </div>`;
      this.el.cards.appendChild(card);
      this.cards.set(car.id, {
        root: card,
        pos: card.querySelector(".cpos"),
        label: card.querySelector(".m-label"),
        src: card.querySelector(".src"),
        dist: card.querySelector(".dist"),
        paceFill: card.querySelector(".pace .fill"),
        paceVal: card.querySelector(".pace .val"),
        nitroFill: card.querySelector(".nitro .fill"),
        nitroThresh: card.querySelector(".nitro .thresh"),
        nitroVal: card.querySelector(".nitro .val"),
        roleTag: card.querySelector(".role-tag"),
        roleNote: card.querySelector(".role-note"),
      });
    }
    this.resetSwarm();
    this.setSwarm(swarm);
    this.el.lights.className = "lights hidden";
    this.el.center.textContent = "";
    this.el.ticker.className = "ticker hidden";
  }

  show(visible) {
    this.el.hud.classList.toggle("hidden", !visible);
  }

  // ---- Pit Wall -------------------------------------------------------------

  rivalDecision(car) {
    const view = this.cards.get(car.id);
    if (!view) return;
    const b = car.brain;
    const m = MANEUVERS[b.maneuver];
    view.label.textContent = m ? m.label : b.maneuver;
    view.label.style.color = m?.color ?? "";
    if (b.confidence !== null && b.confidence !== undefined) view.label.dataset.conf = `conf ${b.confidence.toFixed(2)}`;
    else delete view.label.dataset.conf;

    if (b.source === "api") {
      view.src.className = "src api";
      view.src.textContent = `API ${b.latencyMs ?? "?"} ms`;
      view.src.title = "Answered by Microsoft-Decision-1.1";
    } else {
      view.src.className = `src ${b.error ? "err" : "local"}`;
      view.src.textContent = b.error ? "FALLBACK" : "LOCAL";
      view.src.title = b.error ? `Decisions API error: ${b.error}` : "Offline heuristic";
    }

    const dist = b.maneuverDist ?? {};
    view.dist.innerHTML = Object.entries(MANEUVERS)
      .map(([key, def]) => {
        const p = dist[key] ?? 0;
        return p > 0.004
          ? `<span style="width:${(p * 100).toFixed(1)}%;background:${def.color}" title="${def.label}: ${p.toFixed(2)}"></span>`
          : "";
      })
      .join("");

    const pace = Math.max(0, Math.min(3, b.pace ?? 0));
    const labels = b.paceLabels ?? PACE_LABELS;
    view.paceFill.style.width = `${(pace / 3) * 100}%`;
    view.paceVal.textContent = `${pace.toFixed(2)} ${labels[Math.round(pace)] ?? ""}`;

    view.nitroFill.style.width = pct(b.nitroP);
    view.nitroFill.classList.toggle("hot", b.nitroP >= b.nitroThreshold);
    view.nitroThresh.style.left = pct(b.nitroThreshold);
    view.nitroVal.textContent = `p=${(b.nitroP ?? 0).toFixed(2)}${b.nitroFired ? " 🔥" : ""}`;

    view.root.classList.remove("pulse");
    void view.root.offsetWidth; // restart the CSS animation
    view.root.classList.add("pulse");
  }

  setApiStatus(kind, text) {
    this.el.apiStatus.className = `pill ${kind}`;
    this.el.apiStatus.textContent = text;
  }

  updateStats() {
    const s = this.api.stats;
    this.el.statCalls.textContent = `${s.calls}${s.errors ? ` (${s.errors} err)` : ""}`;
    this.el.statLatency.textContent = s.calls ? `${this.api.averageMs} ms` : "–";
    this.el.statTokens.textContent = s.tokens.toLocaleString();
    this.el.statCost.textContent = `$${this.api.cost.toFixed(4)}`;
  }

  // ---- Swarm (the rival pack) ---------------------------------------------------

  setSwarm(on) {
    this.el.swarm.classList.toggle("hidden", !on);
    this.el.cards.classList.toggle("swarm-on", on);
    if (!on) {
      this.swarmBrain = null;
      this.el.hunt.className = "hud-hunt hidden";
      for (const view of this.cards.values()) view.root.classList.remove("following");
    }
  }

  resetSwarm() {
    this.swarmBrain = null;
    this.el.swarmSrc.className = "src";
    this.el.swarmSrc.textContent = "";
    this.el.swarmFormation.textContent = FORMATIONS.hunt.label;
    this.el.swarmFormation.style.color = "";
    this.el.swarmHold.textContent = "";
    this.el.swarmDist.innerHTML = "";
    this.el.swarmDistLegend.innerHTML = "";
    this.el.swarmVotes.textContent = "–";
    this.el.swarmQuorumFill.style.width = "0%";
    this.el.swarmQuorumLine.style.left = pct(QUORUM / RIVALS.length);
    this.el.swarmBoard.innerHTML = "";
    this.el.swarmMap.classList.add("hidden");
    this.el.swarmStats.textContent = "Waiting for the first pack decision…";
  }

  /** A new pack plan: formation probabilities, the map the pack saw, where the answer came from, each rival's job. */
  swarmPlan(swarm) {
    this.swarmBrain = swarm;
    const plan = swarm.plan;
    const formation = FORMATIONS[plan.formation];
    this.el.swarmFormation.textContent = formation.label;
    this.el.swarmFormation.style.color = formation.color;
    this.el.swarmHold.textContent = plan.candidate ? ` · ${FORMATIONS[plan.candidate].label}? needs a second vote` : "";

    const dist = plan.formationDist ?? {};
    this.el.swarmDist.innerHTML = Object.entries(FORMATIONS)
      .map(([key, def]) => {
        const p = dist[key] ?? 0;
        return p > 0.004
          ? `<span style="width:${(p * 100).toFixed(1)}%;background:${def.color}" title="${def.label}: ${p.toFixed(2)}"></span>`
          : "";
      })
      .join("");
    this.el.swarmDistLegend.innerHTML = Object.entries(dist)
      .filter(([key, p]) => FORMATIONS[key] && p >= 0.05)
      .sort((a, b) => b[1] - a[1])
      .map(([key, p]) => `<span><i style="background:${FORMATIONS[key].color}"></i>${FORMATIONS[key].label} ${p.toFixed(2)}</span>`)
      .join("");

    const src = this.el.swarmSrc;
    if (plan.source === "api") {
      src.className = "src api";
      src.textContent = `API ${plan.latencyMs ?? "?"} ms`;
      src.title = "Answered by Microsoft-Decision-1.1";
      if (swarm.lastMap) {
        this.el.swarmMap.src = swarm.lastMap;
        this.el.swarmMap.classList.remove("hidden");
      }
    } else if (plan.source === "idle") {
      src.className = "src idle";
      src.textContent = "NO CALL";
      src.title = "Nothing for the model to decide right now: every rival's job follows from where it is";
    } else {
      src.className = `src ${plan.error ? "err" : "local"}`;
      src.textContent = plan.error ? "FALLBACK" : "LOCAL";
      src.title = plan.error ? `Decisions API error: ${plan.error}` : "Offline heuristic";
    }
    this.refreshSwarm();
  }

  /** Redraws what changes between plans: the strike quorum, the fading team board and each job's status. */
  refreshSwarm() {
    const swarm = this.swarmBrain;
    if (!swarm || !this.race) return;
    const plan = swarm.plan;
    const remaining = plan.attackUntil - this.race.time;
    if (remaining > 0) {
      this.el.swarmVotes.textContent = `PACK STRIKE · ${remaining.toFixed(1)} s`;
      this.el.swarmQuorumFill.style.width = "100%";
    } else {
      const p = plan.attackP === null ? "" : ` · strike p=${plan.attackP.toFixed(2)}`;
      this.el.swarmVotes.textContent =
        plan.formation === "box" ? `${plan.inPlace}/${QUORUM} in place${p}` : `hunting · ${plan.near} rival${plan.near === 1 ? "" : "s"} near you`;
      this.el.swarmQuorumFill.style.width = pct(plan.inPlace / RIVALS.length);
    }
    this.el.swarmQuorumFill.classList.toggle("hot", remaining > 0);

    const items = swarm.boardEntries().map((e) => ({ text: boardText(e, this.rivalNames), strength: e.strength }));
    if (Math.abs(swarm.playerLine) > 0.3) items.push({ text: `You keep to the ${swarm.playerLine < 0 ? "left" : "right"}`, strength: 1 });
    this.el.swarmBoard.innerHTML = items.length
      ? items.map((i) => `<li style="opacity:${(0.25 + 0.75 * i.strength).toFixed(2)}">${escapeHtml(i.text)}</li>`).join("")
      : '<li class="muted">Team board: nothing yet</li>';
    const s = swarm.stats;
    this.el.swarmStats.textContent =
      `${s.calls} pack call${s.calls === 1 ? "" : "s"} · ${s.strikes} strike${s.strikes === 1 ? "" : "s"} · ` +
      `${s.skipped} rival calls skipped · ${s.idle} ticks with nothing to decide`;

    for (const car of this.race.rivals) {
      const view = this.cards.get(car.id);
      if (!view) continue;
      const job = car.swarm ? ROLES[car.swarm.role] : null;
      view.roleTag.textContent = job ? job.tag : "–";
      view.roleTag.style.color = job?.color ?? "";
      view.roleTag.classList.toggle("idle", !car.swarm?.live);
      view.roleNote.textContent = roleNote(car, swarm, this.race);
      // A rival's own maneuver answer is stale while the swarm steers it.
      view.root.classList.toggle("following", swarm.steers(car));
    }
  }

  /** The in-race banner: how the pack is closing in on the player. */
  updateHunt(race) {
    const swarm = this.swarmBrain;
    const el = this.el.hunt;
    if (!swarm || race.phase !== "racing" || race.player.finished) {
      el.className = "hud-hunt hidden";
      return;
    }
    const jobs = race.rivals.filter((c) => c.swarm?.live);
    const boxing = jobs.filter((c) => BOX_JOBS.includes(c.swarm.role) && Math.abs(c.swarm.errorM ?? Infinity) <= 12);
    const chasers = jobs.filter((c) => c.swarm.role === "chase");
    const nearestM = Math.min(...chasers.map((c) => Math.abs(race.deltaZ(race.player, c) * M_PER_UNIT)));
    if (swarm.attackActive) {
      el.className = "hud-hunt strike";
      el.textContent = "⚡ PACK STRIKE!";
    } else if (boxing.length >= 2) {
      el.className = "hud-hunt boxed";
      el.textContent = `📦 BOXED IN · ${boxing.length} around you`;
    } else if (chasers.length || boxing.length) {
      el.className = "hud-hunt hunted";
      el.textContent = `🐺 HUNTED · ${chasers.length + boxing.length} closing${chasers.length ? ` · nearest ${Math.round(nearestM)} m` : ""}`;
    } else {
      el.className = "hud-hunt hidden";
    }
  }

  /**
   * The picture the pack decision gets, as a PNG data URL: on the left the whole circuit with every car, on
   * the right a radar of the road 60 m ahead of (up) and behind the player, with cars further away as arrows
   * at the edge. Cars carry their numbers.
   */
  mapSnapshot(race) {
    const S = MAP_SIZE;
    this.mapCanvas ??= Object.assign(document.createElement("canvas"), { width: S * 2, height: S });
    const ctx = this.mapCanvas.getContext("2d");
    ctx.fillStyle = "#07071a";
    ctx.fillRect(0, 0, S * 2, S);
    const label = (text, x, y, color = "#ffffff") => {
      ctx.font = "800 16px system-ui, 'Segoe UI', sans-serif";
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#000000";
      ctx.strokeText(text, x, y);
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
    };
    const cars = [...race.rivals.filter((c) => !c.finished), race.player];
    const tag = (car) => (car.isPlayer ? "YOU" : String(car.number));

    // Left: the circuit.
    this.drawTrack(ctx, S);
    const segCount = this.track.segments.length;
    for (const car of cars) {
      const seg = Math.floor(this.track.wrap(car.progress) / (this.track.length / segCount));
      const [x, y] = this.trackPoint(seg, S);
      ctx.beginPath();
      ctx.arc(x, y, car.isPlayer ? 10 : 8, 0, Math.PI * 2);
      ctx.fillStyle = car.color;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = car.isPlayer ? "#2f6bff" : "#000000";
      ctx.stroke();
      label(tag(car), x + 11, y - 9);
    }
    label("CIRCUIT", 10, 22, "#ffd166");

    // Right: the radar, the road around the player (up = ahead).
    const x0 = S;
    const roadX = (offset) => x0 + S / 2 + offset * (S * 0.3);
    const radarY = (aheadM) => S / 2 - (aheadM / RADAR_M) * (S / 2 - 24);
    ctx.fillStyle = "#3a3846";
    ctx.fillRect(roadX(-1), 0, roadX(1) - roadX(-1), S);
    ctx.strokeStyle = "#efe9ea";
    ctx.lineWidth = 3;
    for (const edge of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(roadX(edge), 0);
      ctx.lineTo(roadX(edge), S);
      ctx.stroke();
    }
    ctx.setLineDash([14, 12]);
    ctx.lineWidth = 2;
    for (const lane of [-1 / 3, 1 / 3]) {
      ctx.beginPath();
      ctx.moveTo(roadX(lane), 0);
      ctx.lineTo(roadX(lane), S);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.font = "600 12px system-ui, 'Segoe UI', sans-serif";
    for (const m of [-40, -20, 20, 40]) {
      const y = radarY(m);
      ctx.fillStyle = "rgba(255,255,255,0.25)";
      ctx.fillRect(roadX(-1), y, roadX(1) - roadX(-1), 1);
      ctx.fillStyle = "#9a95b8";
      ctx.fillText(`${m > 0 ? "+" : ""}${m} m`, x0 + 6, y + 4);
    }
    const outside = { ahead: 0, behind: 0 };
    for (const car of cars) {
      const aheadM = car.isPlayer ? 0 : race.deltaZ(race.player, car) * M_PER_UNIT;
      const x = roadX(Math.max(-1, Math.min(1, car.offset)));
      if (Math.abs(aheadM) > RADAR_M) {
        // Further away: an arrow at the edge, with the distance.
        const up = aheadM > 0;
        const y = up ? 44 + 22 * outside.ahead++ : S - 14 - 22 * outside.behind++;
        ctx.fillStyle = car.color;
        ctx.beginPath();
        ctx.moveTo(x, up ? y - 12 : y + 6);
        ctx.lineTo(x - 9, up ? y + 2 : y - 8);
        ctx.lineTo(x + 9, up ? y + 2 : y - 8);
        ctx.closePath();
        ctx.fill();
        label(`${tag(car)} ${up ? "+" : "-"}${Math.round(Math.abs(aheadM))} m`, x + 12, y + 2);
        continue;
      }
      const y = radarY(aheadM);
      ctx.fillStyle = car.color;
      ctx.fillRect(x - 11, y - 13, 22, 26);
      ctx.lineWidth = 3;
      ctx.strokeStyle = car.isPlayer ? "#2f6bff" : "#000000";
      ctx.strokeRect(x - 11, y - 13, 22, 26);
      label(tag(car), x + 14, y + 6);
    }
    label(`RADAR ±${RADAR_M} m`, x0 + 10, 22, "#ffd166");
    return this.mapCanvas.toDataURL("image/png");
  }

  // ---- Race Control -----------------------------------------------------------

  raceControl(event) {
    const { incident, rival } = event;
    const key = `${incident.rivalId}-${incident.lap}-${incident.playerSpeedKmh}-${incident.rivalSpeedKmh}`;
    let li = this.rcEntries.get(key);
    if (!li) {
      const empty = this.el.rcLog.querySelector(".muted");
      if (empty) empty.remove();
      li = document.createElement("li");
      this.el.rcLog.prepend(li);
      this.rcEntries.set(key, li);
    }
    const who = `<b style="color:${rival.color}">${escapeHtml(rival.name)}</b>`;
    const head = `Lap ${incident.lap} · ${incident.kind === "rear" ? "rear-end" : "side"} contact with ${who}`;

    if (event.status === "reviewing") {
      li.className = "pending";
      li.innerHTML = `<div>${head}</div><div class="verdict">Stewards reviewing…</div>`;
      return;
    }
    if (event.status === "error") {
      li.className = "error";
      li.innerHTML = `<div>${head}</div><div class="verdict">Review failed: ${escapeHtml(event.error)}</div>`;
      return;
    }

    const { verdict, penalty, target } = event;
    const r = verdict.responsible;
    const sev = verdict.severity;
    const names = { player: "You", rival: rival.name, racing_incident: "Racing incident" };
    const chips = r
      ? Object.entries(r.probabilities)
          .map(([k, p]) => `<span class="chip ${k === r.choice ? "on" : ""}">${escapeHtml(names[k] ?? k)} ${p.toFixed(2)}</span>`)
          .join("")
      : "";
    const sevText = sev ? `${sev.score.toFixed(2)} · ${SEVERITY_LABELS[Math.round(sev.score)] ?? ""}` : "n/a";
    const outcome = penalty
      ? `<b class="pen">+${penalty} s penalty → ${target.isPlayer ? "YOU" : escapeHtml(target.name)}</b>`
      : "No further action";
    li.className = penalty ? (target.isPlayer ? "bad" : "good") : "";
    li.innerHTML = `<div>${head}</div>
      <div class="chips" title="choice: who is responsible">${chips}</div>
      <div class="verdict" title="score: severity (0 = light touch … 2 = dangerous)">Severity ${sevText}${event.withFrame ? " · 📷 frame reviewed" : ""}</div>
      <div class="verdict">${outcome}</div>`;

    this.ticker(
      penalty
        ? `RACE CONTROL: +${penalty}s penalty for ${target.isPlayer ? "YOU" : target.name.toUpperCase()}`
        : `RACE CONTROL: contact with ${rival.name} — no further action`,
      penalty && target.isPlayer ? "bad" : "info",
    );
  }

  ticker(text, kind = "info") {
    this.el.ticker.textContent = text;
    this.el.ticker.className = `ticker ${kind}`;
    clearTimeout(this.tickerTimeout);
    this.tickerTimeout = setTimeout(() => this.el.ticker.classList.add("hidden"), 4500);
  }

  // ---- in-race HUD ------------------------------------------------------------

  countdown(value) {
    const lights = this.el.lights;
    lights.classList.remove("hidden");
    if (value > 0) {
      lights.className = `lights on-${4 - value}`;
      this.el.center.textContent = "";
    } else {
      lights.className = "lights go";
      this.flash("GO!", 900, "go");
      setTimeout(() => lights.classList.add("hidden"), 1200);
    }
  }

  flash(text, ms = 1500, cls = "") {
    const el = this.el.center;
    el.textContent = text;
    el.className = `center show ${cls}`;
    clearTimeout(this.flashTimeout);
    this.flashTimeout = setTimeout(() => {
      el.className = "center";
    }, ms);
  }

  update(race) {
    const p = race.player;
    this.frame++;
    this.drawMinimap(race);
    this.el.speed.textContent = Math.round(toKmh(p.speed));
    this.el.nitroFill.style.width = `${Math.round(p.nitro * 100)}%`;
    const nitroReady = p.nitro >= NITRO_COST && p.nitroTime <= 0;
    for (const nitro of [this.el.nitroBox, this.el.touchNitro]) {
      nitro?.classList.toggle("ready", nitroReady);
      nitro?.classList.toggle("active", p.nitroTime > 0);
    }
    this.el.touchNitro?.style.setProperty("--tank", `${Math.round(p.nitro * 100)}%`);
    this.el.draft.classList.toggle("hidden", !p.drafting);
    if (this.frame % 4 !== 0) return;

    // Once everyone is classified, show official positions (time penalties included).
    const official = race.phase === "finished" ? new Map(race.classify().map((r) => [r.car, r.position])) : null;
    const positionOf = (car) => official?.get(car) ?? car.position;

    this.el.pos.textContent = positionOf(p);
    this.el.lap.textContent = race.lapOf(p);
    const raceTime = p.finished ? p.finishTime : race.time;
    this.el.time.textContent = formatTime(raceTime);
    this.el.lapTime.textContent = formatTime(p.finished ? p.lapTimes.at(-1) : Math.max(0, race.time - p.lapStart));
    this.el.best.textContent = formatTime(p.bestLap);
    this.el.penaltyRow.classList.toggle("hidden", p.penalty <= 0);
    this.el.penalty.textContent = `+${p.penalty}s`;
    for (const car of race.rivals) {
      const view = this.cards.get(car.id);
      if (view) view.pos.textContent = car.finished ? `P${positionOf(car)} 🏁` : `P${car.position}`;
    }
    if (this.frame % 16 === 0) this.refreshSwarm();
    this.updateHunt(race);
    if (this.frame % 30 === 0) this.updateStats();
  }

  /** Track outline point `i` on a square map `size` pixels wide. */
  trackPoint(i, size) {
    const pts = this.track.minimap;
    const pad = size * 0.074;
    const p = pts[((i % pts.length) + pts.length) % pts.length];
    return [pad + p.x * (size - pad * 2), pad + p.y * (size - pad * 2)];
  }

  /** Draws the circuit outline and the start line on a square map `size` pixels wide. */
  drawTrack(ctx, size) {
    const pts = this.track.minimap;
    const scale = size / 190;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const [w, color] of [
      [9, "rgba(0,0,0,0.55)"],
      [5, "#c9c3d6"],
    ]) {
      ctx.lineWidth = w * scale;
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let i = 0; i <= pts.length; i += 4) {
        const [x, y] = this.trackPoint(i, size);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.stroke();
    }
    const [sx, sy] = this.trackPoint(0, size);
    ctx.fillStyle = "#ffd166";
    ctx.fillRect(sx - 4 * scale, sy - 4 * scale, 8 * scale, 8 * scale);
  }

  drawMinimapBase() {
    const size = this.el.minimap.width;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    this.drawTrack(c.getContext("2d"), size);
    return c;
  }

  drawMinimap(race) {
    const ctx = this.minimapCtx;
    const size = this.el.minimap.width;
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(this.minimapBase, 0, 0);
    const segCount = this.track.segments.length;
    const segOf = (car) => Math.floor(this.track.wrap(car.progress) / (this.track.length / segCount));
    for (const car of [...race.rivals, race.player]) {
      const [x, y] = this.trackPoint(segOf(car), size);
      const job = car.swarm?.live && car.swarm.role !== "free" ? ROLES[car.swarm.role] : null;
      if (job) {
        // Swarm mode: a ring in the job's colour, so trains and attacks show up on the map.
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = job.color;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(x, y, car.isPlayer ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = car.color;
      ctx.fill();
      ctx.lineWidth = car.isPlayer ? 2.5 : 1.5;
      ctx.strokeStyle = car.isPlayer ? "#2f6bff" : "#000";
      ctx.stroke();
    }
  }

  // ---- results ------------------------------------------------------------------

  renderResults(race) {
    const rows = race.classify();
    const winnerTotal = rows[0].total;
    $("results-body").innerHTML = rows
      .map(({ car, total, position }) => {
        const gap = position === 1 ? formatTime(total) : `+${(total - winnerTotal).toFixed(2)}s`;
        const pen = car.penalty ? `<span class="pen">+${car.penalty}s</span>` : "";
        const delta = car.startPosition - position;
        const moved = delta > 0 ? `<span class="up">▲${delta}</span>` : delta < 0 ? `<span class="down">▼${-delta}</span>` : "";
        return `<tr class="${car.isPlayer ? "me" : ""}">
          <td>${position}</td>
          <td><i class="dot" style="background:${car.color}"></i>${escapeHtml(car.name)} ${moved}</td>
          <td>${gap}${car.estimated ? " *" : ""}</td>
          <td>${pen}</td>
          <td>${formatTime(car.bestLap)}</td>
          <td>${car.overtakes}</td>
          <td>${car.contacts}</td>
        </tr>`;
      })
      .join("");
    const me = rows.find((r) => r.car.isPlayer);
    $("results-title").textContent = me.position === 1 ? "🏆 Victory!" : `You finished P${me.position}`;
  }

  debriefPending(text) {
    $("debrief").innerHTML = `<div class="muted">${escapeHtml(text)}</div>`;
  }

  renderDebrief(result) {
    const rating = result.rating;
    const dotd = result.driverOfTheDay;
    const clean = result.cleanRacer;
    const labels = rating?.labels ?? ["Rookie", "Club racer", "Pro", "Champion"];
    const ratingHtml = rating
      ? `<div class="db-block">
          <h4>Your rating <small>score</small></h4>
          <div class="big">${escapeHtml(labels[Math.round(rating.score)] ?? "")} <small>${rating.score.toFixed(2)} / 3</small></div>
          <div class="levels">${labels
            .map((l, i) => `<div><span>${escapeHtml(l)}</span><div class="meter"><div class="fill" style="width:${pct(rating.probabilities[i])}"></div></div><em>${(rating.probabilities[i] ?? 0).toFixed(2)}</em></div>`)
            .join("")}</div>
          <div class="muted">confidence ${rating.confidence?.toFixed(2) ?? "–"}</div>
        </div>`
      : "";
    const dotdHtml = dotd
      ? `<div class="db-block">
          <h4>Driver of the day <small>choice</small></h4>
          <div class="big">${escapeHtml(dotd.choice)}</div>
          <div class="levels">${Object.entries(dotd.probabilities)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([name, p]) => `<div><span>${escapeHtml(name)}</span><div class="meter"><div class="fill" style="width:${pct(p)}"></div></div><em>${p.toFixed(2)}</em></div>`)
            .join("")}</div>
        </div>`
      : "";
    const cleanHtml = clean
      ? `<div class="db-block">
          <h4>Clean racer? <small>noul</small></h4>
          <div class="big ${clean.probability >= 0.5 ? "yes" : "no"}">${clean.probability >= 0.5 ? "✔ Yes" : "✘ No"} <small>p = ${clean.probability.toFixed(2)}</small></div>
          <div class="meter wide"><div class="fill" style="width:${pct(clean.probability)}"></div></div>
        </div>`
      : "";
    $("debrief").innerHTML = `<div class="db-grid">${ratingHtml}${dotdHtml}${cleanHtml}</div>
      <div class="muted small">Debrief by Microsoft-Decision-1.1 · ${result.roundTripMs ?? "?"} ms · ${result.inputTokens ?? "?"} input tokens</div>`;
  }
}
