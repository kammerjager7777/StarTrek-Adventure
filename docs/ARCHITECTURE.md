# Architecture

## Principle

**Code is the referee. The LLM is the narrator.**

The Gamemaster may describe outcomes and request SFX; only **tools / pure rules** may change dice results, hull, shields, systems, scars, and objective statuses that the referee owns. The model must treat `mechanicalResults` as absolute truth.

Full rules: **[GAME_MECHANICS.md](./GAME_MECHANICS.md)**.

## Layout

```
StarTrek-Adventure/
├── apps/web/                 Bridge UI (vanilla ES modules)
│   ├── js/
│   │   ├── bridge.js         UI state, turns, TTS, panels, Ready Room
│   │   ├── trekSfx.js        TrekCore SFX + narrator sfx[]
│   │   ├── lcarsFx.js        LCARS panel beeps
│   │   └── bridgeAmbient.js  TNG bridge bed loop
│   └── assets/sfx/           Ogg assets (+ README)
├── server/
│   ├── src/agents/           gamemaster, llmGamemaster, setup, crewAdvice, viewscreen
│   ├── src/tools/            Mechanical tool registry
│   ├── src/store/            saveStore + profileStore (per-account)
│   ├── src/services/         xAI TTS, portraits, Imagine
│   └── src/api/              HTTP routes
├── packages/game-core/       Shared types + pure rules (campaign.ts, advice.ts)
├── content/skills/           Markdown skill packs loaded into prompts
├── data/users/{emailSlug}/   Per-account isolation
│   ├── saves/                GameState JSON per run
│   ├── profiles/             Campaign profiles
│   └── debug/                JSONL session logs (migrated)
├── data/media/               Portraits / viewscreen / TTS (run UUID paths)
└── docs/                     This folder
```

## Multi-user (email scoping)

Identity comes from the signed **session cookie** set by Google Sign-In (production) or **dev fallbacks** (local only). Cloud IAP is used only when `TRUST_IAP_HEADER=1`, and then only through its signed assertion (`IAP_AUDIENCE`). Every game/profile API call and `/api/ai/status` requires a user; `/api/health` is public and never calls xAI. Routes that call xAI share a per-user limit of 60 requests per minute (`XAI_RATE_LIMIT_PER_MIN`); voice has its own limit of 240 (`VOICE_RATE_LIMIT_PER_MIN`). Global limits cover all users together: 120 (`XAI_GLOBAL_LIMIT_PER_MIN`) and 480 for voice (`VOICE_GLOBAL_LIMIT_PER_MIN`). All counts are per server instance. Saves and campaigns live under `data/users/{slug}/` and carry `ownerEmail`. Another account never sees or resumes foreign runs.

## Runtime flow

```
Player action (UI)
  → POST /api/games/:id/action
  → Gamemaster (phase router)
      ├─ setup stages → structured / setupContent LLM
      ├─ playing
      │    ├─ parse option | freeform
      │    ├─ applyMechanics (dice, shields, systems, flags)
      │    ├─ llmGamemaster → JSON scene (narration, options, sfx, …)
      │    ├─ applySceneSideEffects + endMission clamps
      │    └─ save GameState
      └─ starbase (campaign hub — default when not playing)
           ├─ refit / hire / heal / transfer (game-core referee)
           ├─ view campaign log (no play turn)
           ├─ choose next mission → mission board (`mission_offer`)
           └─ save & stand down → profile, clear activeRunId
  → PublicGameView to client
  → bridge.js render
      ├─ typewriter + options
      ├─ ship / Ready Room (skills + standing) / crew carousel
      ├─ speaking-officer card flash from TTS speaker (hail, advice, log lines)
      ├─ starbase overlay when phase === starbase (includes campaign log)
      ├─ playStateDeltaSfx + playNarratorSfx(turn.sfx)
      ├─ autoSpeakBeat (Grok TTS)
      └─ viewscreen playlist (Imagine frames)
```

## Agents & services

| Component | Role |
|-----------|------|
| **Gamemaster** (`gamemaster.ts`) | Phase machine, play turn referee, mission end |
| **LLM Gamemaster** (`llmGamemaster.ts`) | Play scenes via xAI chat completions |
| **Crew advice** (`crewAdvice.ts`) | Out-of-band officer consult — no dice, no play turn |
| **Setup content** | Ships, missions, tutorial beats, greetings |
| **ViewscreenAgent** | Journey-book stills from locked visual bibles |
| **Voice identity** | Locked `voiceId` + prompts for Narrator & crew |
| **TTS service** | Grok speech for narration / crew lines |
| **Portraits** | Crew image generation during init |

**Note:** New games require a healthy xAI connection (`/api/ai/status`). There is no mock play-turn narrator for active missions.

### Play turn pipeline

1. Player picks a numbered option **or** free-text order/question  
2. **Code referee** runs `applyMechanics` (unless pure question)  
3. **LLM** receives state snapshot + `mechanicalResults` → JSON scene  
4. Code applies `newIntel`, `setFlags`, `objectiveUpdates`; clamps `endMission`; applies `reputationDeltas` (clamped). `crewStatusUpdates` are proposals only and are **not** applied.  
5. Client plays mechanics SFX, **narrator `sfx[]`**, TTS, viewscreen updates  
6. Debug log records user, tools, and LLM previews  

## Tools (mechanical)

| Tool | Effect |
|------|--------|
| `roll_d20` | Roll vs difficulty + actionModifier; stores `lastRoll` |
| `update_ship_integrity` | `applyCombatDamage` (shields-first, scars, hull-zero fail) |
| `set_system_status` | Force system ok/damaged/destroyed |
| `divert_power_to_shields` | Recharge / boost shield grid |
| `set_objective_status` | Objective status changes |
| `set_mission_flag` | Long-term flags |
| `get_mission_status` | Status text for meta |
| `give_hint` | Blocked on hardcore |
| `change_difficulty` / `restart_mission` / `new_mission` | Meta flow |
| `toolApplyCrewDeath` | KIA: skills, scar, `crew_loss_<role>` flag; last living officer → injury |
| `toolSetCrewStatus` | `active` / `injured` / `dead` / `transferred` (last living officer cannot be KIA) |
| `toolTickCrewService` | Service clocks + injury recovery each mechanical beat |
| Starbase refit / hire / heal / transfer | Pure helpers in `campaign.ts`; gamemaster routes hub orders |

Pure rules live in `packages/game-core/src/rules.ts` (dice, combat, recharge, constraints) and `campaign.ts` (skills, crew, universe, starbase).

### Phases (campaign)

Setup (`ask_name` → ship) commissions a vessel, then **starbase** is home. **Choose next mission** opens the mission board (`mission_type` / `difficulty` / `mission_offer` / `mission_brief`). **playing** is the only phase that burns `playTurnCount` and dice. **debrief** writes the campaign log and returns to **starbase**. **post_mission** is stand-down (no `activeRunId`).

Advice (`POST /api/games/:id/crew/advice`) is not a phase and not a play turn.

## Client audio

| Module | Responsibility |
|--------|----------------|
| `bridgeAmbient.js` | Looping TNG bridge bed; ducks under speech |
| `lcarsFx.js` | LCARS theme panel beeps (LCARS theme only) |
| `trekSfx.js` | TrekCore catalog: orders, combat deltas, UI, **narrator sfx[]**, red-alert loop |

Toggle: Voice ▾ → **LCARS SFX** / **Bridge ambient**. Catalog: `apps/web/assets/sfx/README.md`.

Crew TTS (auto-voice, hail, advice, or a clicked log line) lights the matching `.crew-tab` with `is-speaking` for the duration of that officer’s audio.

## Narrator-controlled SFX

LLM scenes may include `sfx: string[]` (0–4 cues). Server normalizes aliases → catalog keys; client plays once per `turn.sceneId`. Stacks with keyword + mechanics SFX.

## Extensibility

- New mission types → content / setup prompts  
- New GM behavior → `content/skills/*.md`  
- New mechanical effects → `game-core` rules + tools  
- New audio cues → download asset + catalog entry + optional LLM alias  

## Persistence

Durable campaigns are **profile-centric** (Phase 1), scoped per account. Implementation: `server/src/store/profileStore.ts` + `saveStore.ts`.

| What | Path | API |
|------|------|-----|
| Campaign profile | `data/users/{slug}/profiles/{id}.json` | `GET/POST /api/profiles`, `GET/DELETE /api/profiles/:id`, `POST /api/profiles/:id/continue` |
| Mid-mission run | `data/users/{slug}/saves/{runId}.json` | `GET /api/games`, `POST /api/games/:id/action` |

`createCampaignProfile` / `createProfileFromShip` stamp captain, ship, **role-baseline skills**, empty universe (Federation +5), and empty `campaignLog`.

`updateProfileFromRun` merges ship, living crew, skills, and universe into the profile on debrief (and appends `campaignLog`). It also stores `lastMissionType` / `lastDifficulty`. Mid-mission saves keep `activeRunId`.

**Continue your story** (`POST /api/profiles/:id/continue`):

- If `activeRunId` is a **playing** save → resume that mission beat.
- If the save is docked (`starbase` / `debrief` / `post_mission`) or there is no live run → **open the starbase hub** with profile ship/crew/universe. Next assignment is **Choose next mission**.

The Campaign modal lists captains/ships first; session runs without a `profileId` are marked legacy.

Debug JSONL lives under `data/users/{slug}/debug/` (legacy flat `data/debug/` may be migrated).
