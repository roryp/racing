# LUNA GP

![LUNA GP under a full moon](docs/images/luna-gp-cover.png)

A pseudo-3D night-time arcade racer whose rival drivers, race stewards and post-race debrief are powered by
[Microsoft-Decision-1.1](https://ai.azure.com/catalog/models/Microsoft-Decision-1.1) on Microsoft Foundry. You drive and
the game handles physics; the model answers typed questions (`choice`, `score`, `noul`) with probabilities instead of
text.

Play it at [aka.ms/racing](https://aka.ms/racing).

![Annotated LUNA GP race screen](docs/images/race-overview.png)

## Run it locally

Requires Node.js 20+ and the Azure CLI signed in (`az login`) with access to the Foundry resource. There are no npm
dependencies.

```powershell
$env:FOUNDRY_ENDPOINT = "https://<foundry-resource>.cognitiveservices.azure.com"
npm start
```

Open <http://127.0.0.1:3000>. Without `FOUNDRY_ENDPOINT`, the rivals use offline heuristics.

## Controls

| Key              | Action                                 |
| ---------------- | -------------------------------------- |
| ← → (or A D)     | Steer                                  |
| ↑ / ↓ (or W / S) | Throttle / brake                       |
| Space (or Shift) | Nitro (recharges faster in a slipstream) |
| P (or Esc)       | Pause                                  |
| L                | Toggle the AI tags above rival cars    |
| T                | Swarm on/off: the rivals race as a team |
| M / B            | Mute / music on and off                |
| Enter            | Start / race again                     |

Touch screens get on-screen steering, GAS, BRAKE and NITRO buttons; hold the phone sideways for the biggest view.

![Annotated LUNA GP race screen on a phone in portrait](docs/images/mobile-overview.png)

## Slipstream and strategy

![Your car in Vega's slipstream](docs/images/slipstream.png)

Within 3–28 m behind a car, lined up with it and above 150 km/h, you get a tow: +6% top speed and nitro refills about six
times faster. Nitro gives +22% top speed for 2.2 s. Race Control penalizes contact: +2 s careless, +5 s dangerous.

The tag above each rival shows its latest maneuver:

| Tag | The rival is… | Your move |
| --- | --- | --- |
| **LINE** | on the racing line | Pass on a straight |
| **◀ OVERTAKE** / **OVERTAKE ▶** | pulling out to pass | Hold your line |
| **≋ DRAFT** | in the slipstream of the car ahead | Keep a boost to answer its attack |
| **■ DEFEND** | covering your line | Feint, then switch sides |
| **▼ BACK OFF** | leaving room | Take the gap |

## How Microsoft-Decision-1.1 is used

| Who | When | Questions |
| --- | --- | --- |
| **Each rival** (5 cars) | Every 0.65–1.8 s | `choice` maneuver, `score` pace, `noul` fire nitro? |
| **Rival pack** (swarm mode) | About every 1.2 s, when a rival is near you or just ahead | A picture of the race map, then `choice` formation, a `choice` job per rival, `noul` strike? |
| **Race Control** | After contact with a rival | `choice` who is responsible, `score` severity |
| **Debrief** | After the race | `score` rating, `choice` driver of the day, `noul` clean racer? |

Each request describes the situation in plain text from that driver's point of view. If the API fails, rivals fall back
to offline heuristics and the race carries on. A rival decision is about 590 input tokens, and a race makes about 250
calls a minute.

## Swarm mode

Tick **Rival swarm** on the start menu, open `/?swarm`, or press **T** mid-race, and the five rivals hunt you as a pack.

![A pack strike in LUNA GP: Microsoft-Decision-1.1 picks the box formation, the strike vote passes, the flanks squeeze you in, then the pack surges past on nitro](docs/images/pack-strike.webp)

- **Find you.** Rivals behind you chase you down flat out in a slipstream train, with a catch-up boost: on normal they
  reach about 1.11 times your top speed, enough to catch you even while you draft. Rivals up to 400 m ahead may ease
  off and wait for you (not on the final lap).
- **Box you in.** Within 60 m, rivals take places around you: one in front holds you up in your line, one on each side,
  one behind in your slipstream. Each holds its place by matching your speed.
- **Strike.** Once two rivals are in place and the team's `noul` says go, the pack attacks: it squeezes you for 1.5 s,
  then the flanks surge past with nitro. The HUD announces each strike with a large **PACK STRIKE!** message, a
  pulsing banner and a beep. Then it regroups for 8 s. Your nitro is your way out: the pack can't match it. The hunt
  starts 8 s after the start, and the rival in front holds you up by sitting in your line, never by braking in front
  of you.
- **One call for the pack, with the map.** Each pack call sends a picture of the race map (the circuit, and a radar of
  the road 60 m around you, with far-off hunters as arrows at the edge) with the running order.
  Microsoft-Decision-1.1 picks the formation (keep hunting, or box you in), a job for each rival near you or just
  ahead, and whether to strike. The server only offers jobs a car can do from where it is; a rival far behind always
  chases, so when nobody is near, no call is made.
- **Swarm rules on the answer's probabilities, with no extra calls:**
  - A formation holds for at least 3 s, then changes only on a clear vote (p ≥ 0.6) or when the same formation wins
    twice in a row.
  - The job probabilities are bids in an auction: the highest bids win, one car per place.
  - The strike starts by quorum sensing: when enough rivals hold their places, not on a timer.
  - A team board records passes, contacts, the side you keep to and how the last strike went. Entries fade (half-life
    8 s) and go into the next pack call.
- **Safety rules:** a rival just ahead of you makes no late moves, the tail keeps 15 m back (you can brake harder than
  it can), and Race Control is told the job a rival was really doing.

![The race map the pack decision sees](docs/images/swarm-map.png)

A rival the swarm steers skips its own Decision-1.1 call. The map adds about 300 input tokens and about 110 ms to a pack
call.

| Tag | The rival is… |
| --- | --- |
| **» HUNT** | chasing you down |
| **‖ WAIT** | easing off ahead of you |
| **■ CUT OFF** | in front of you, holding you up |
| **◀ FLANK** / **FLANK ▶** | alongside you, boxing you in |
| **≋ TAIL** | in your slipstream |

## Deploy to Azure

The game runs on App Service (Linux, Node 22) and calls the model with its system-assigned managed identity.

```powershell
$rg = "<resource-group>"; $app = "luna-gp-<unique>"; $plan = "<app-service-plan>"; $foundry = "<foundry-resource>"

az cognitiveservices account deployment create -g $rg -n $foundry --deployment-name decision-11-dz `
  --model-name Microsoft-Decision-1.1 --model-version 1 --model-format Microsoft --sku-name DataZoneStandard --sku-capacity 500
az appservice plan create -g $rg -n $plan -l centralus --is-linux --sku P0v3
az webapp create -g $rg -p $plan -n $app --runtime "NODE:22-lts" --assign-identity "[system]"
az webapp config set -g $rg -n $app --startup-file "node server.js" --always-on true --min-tls-version 1.2 --ftps-state Disabled
az webapp update -g $rg -n $app --https-only true

$principal = az webapp identity show -g $rg -n $app --query principalId -o tsv
$scope = az cognitiveservices account show -g $rg -n $foundry --query id -o tsv
az role assignment create --assignee-object-id $principal --assignee-principal-type ServicePrincipal `
  --role "Cognitive Services User" --scope $scope

az webapp config appsettings set -g $rg -n $app --settings `
  FOUNDRY_ENDPOINT=https://$foundry.cognitiveservices.azure.com FOUNDRY_DEPLOYMENT=decision-11-dz HOST=0.0.0.0
tar -a -c -f luna-gp.zip server.js package.json lib public
az webapp deploy -g $rg -n $app --src-path luna-gp.zip --type zip
```

The app is public: the server caps work at 64 calls in flight and `DAILY_CALL_LIMIT` model calls a UTC day, then rivals
use offline heuristics.

## Configuration

| Variable             | Default         | Purpose                                                  |
| -------------------- | --------------- | -------------------------------------------------------- |
| `FOUNDRY_ENDPOINT`   | –               | Foundry resource endpoint (required for AI rivals)       |
| `FOUNDRY_DEPLOYMENT` | `decision-11-dz` | Model deployment name (a Microsoft-Decision-1 deployment also works; the pack then gets no map) |
| `FOUNDRY_API_KEY`    | unset           | Optional key auth; otherwise managed identity or Azure CLI |
| `PORT` / `HOST`      | `3000` / `127.0.0.1` | Listen address (`0.0.0.0` on App Service)           |
| `DAILY_CALL_LIMIT`   | `20000`         | Most model calls per UTC day                             |
| `LOG_DECISIONS`      | unset           | `1` logs every decision                                  |

## Speed duel and load test

- **Speed duel** (`/duel.html`, or `npm run bench`): races one batched call against three parallel or sequential
  single-question calls. One batched call is as fast as parallel calls and uses about 40% fewer tokens.
- **Load test** (`npm run loadtest`): bot players race against a game server and `npm run loadtest -- chart` predicts
  how many fit. Runs are in [`docs/load-test/`](docs/load-test/); `--help` lists the options.

![How many LUNA GP players at once?](docs/images/load-test.png)

## Tests

`npm test` runs the node:test suites; they make no network calls.