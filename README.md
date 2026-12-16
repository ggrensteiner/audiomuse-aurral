# audiomuse-aurral — AudioMuse for Aurral

Scheduled, NaviBeat-compatible playlists generated from your listening history
and filled with [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI)
sonic similarity — for [Aurral](https://github.com/lklynet/aurral), with no
Navidrome anywhere in the loop. AudioMuse analyzes Aurral directly through its
Subsonic/OpenSubsonic API (the "navidrome" server type in AudioMuse is a
generic OpenSubsonic client since AudioMuse-AI v3.2.0).

**Three capabilities, one plugin (v1.1.0):** the scheduled NaviBeat mixes
below, song radio powered by the same AudioMuse brain, and flow plugin
shares. One settings form — AudioMuse URL + API token — serves all three.
This plugin was formerly published as
[navibeat-audiomuse-mixes](https://github.com/ggrensteiner/navibeat-audiomuse-mixes)
(archived); the standalone [AudioMuse Sonic Radio](https://github.com/ggrensteiner/audiomuse-radio)
was folded in at v0.8.0 and is archived too. See "Upgrading" below.

**Single account by default, family mode optional (v1.1.0).** The plugin acts
as one configured Aurral account: its credentials own every generated
playlist, and its listening history feeds every selection. From v1.1.0 each
family member can also enroll their own Aurral API key and get their own
mixes from their own history, with their own picks of which families
generate — see "Family mode" below. Enrollment needs the host's action-input
prompt channel, which ships after Aurral 3.4.0.

This is a GPL-3.0-or-later derivative of
[navibeat-mixes](https://github.com/nenadjokic/navibeat-mixes) by Nenad Jokic:
the slot model, selection rules, and `nb1:` wire format are adapted from there,
with attribution in the source headers. Zero dependencies (Node builtins +
global `fetch`); no secrets outside Aurral's encrypted plugin settings
(family-mode enrollment keys are the documented exception — plaintext,
rotatable keys only).

## What you get

Fifteen mix families, each with its own on/off toggle in the plugin
settings (navibeat's switch names — every toggle installs **off** on
Aurral), plus an optional control playlist (see "NaviBeat compatibility"
below):

| Family | Count | Navibeat default | Data path | Selection |
|---|---|---|---|---|
| Morning / Afternoon / Evening / Night | 4 | on | hour-of-day histogram | slot windows 05–11 / 11–17 / 17–23 / 23–05, AudioMuse-filled |
| Rediscover | 1 | on | history | frequently played, long neglected; window halves toward a 30-day floor |
| On Repeat | 1 | on | play-history histogram | ≥2 plays, touched within 30 days |
| Essentials | 1 | on | play-history histogram | all-time play-count chart |
| Discovery | 1 | on | play-history histogram | 1–3 plays, left alone 90+ days |
| Loved Songs | 1 | on | queue `favorite` filter | starred tracks, oldest first |
| New Music | 1 | on | queue `sort=released` | unplayed before played |
| Never Played | 1 | **off** | library sweep − history | day-seeded shuffle (FNV-1a) |
| Wrapped | 1 | on | this year's plays | name and slot carry the year — last year's recap stays on the shelf |
| Daily Mix | 3 | on | top artists (history ∩ library) + popular padding | anchor artist plus what you actually play |
| Artist Radio | 5 | on | top artists × library grouping | pure shelf per artist |
| Genre Radio | 3 | on | library browse `kind=genres` + queue `genre` filter | top genres, your plays first |

**On current Aurral, every toggle is off at install.** The host delivers
`false` for every boolean you have not saved and ignores manifest
`default` hints, so a fresh install generates nothing until you enable
the families you want (Settings → Plugins → this plugin). The manifest
declares three of them — **Discovery, New Music, Essentials** — as
default-on; those wake up on a fresh install only on a host that honors
manifest defaults. The table's *Navibeat default* column is upstream
navibeat's rule — everything ON except Never Played — the code-side
fallback intent, not Aurral's install state.

With **NaviBeat compatibility** enabled — off at install, no default
declared — the mixes are ordinary Aurral playlists that the
**NaviBeat apps** (Android/iOS) recognize: shelf them by hour of day,
show covers, and re-roll them from your phone through the control
mailbox. With it off, they are ordinary Aurral playlists, full stop — no
wire format, no mailbox (details below).

## How it works

1. **History:** `GET /api/play-events` (your account's API key) returns every
   recorded play with `trackMbid`, `playedAt`, `durationMs`. Unlike Navidrome —
   whose Subsonic API only exposes a track's LAST play — Aurral's history is
   queryable, so the histogram is rebuilt from scratch on every due run. No
   live collector, no drift.
2. **Selection:** slot windows exactly like navibeat-mixes. Below
   `minEventsForAffinity` plays the mixes honestly say **fallback** and use
   popular-and-recent picks instead of pretending to know your mornings.
   Artist cap, deterministic ranking, duplicate-scrobble filtering
   (`max(60s, duration)`), tracks without a recording MBID skipped and counted.
   Extended-family selections are navibeat-faithful: scored, per-artist capped,
   deterministic (no RNG except Never Played's daily shuffle), and gated by
   navibeat's MinMixSize (10) — a thin selection is not written, just logged.
3. **AudioMuse fill:** each seed's recording MBID becomes
   `song:recording:<mbid>`; `/api/similar_tracks` fills core mixes with
   sonically related tracks. When AudioMuse cannot answer (index still
   building), the mix is padded from your history instead — it never ships
   half-empty. Extended families are pure selections (no AudioMuse padding).
4. **Playlists:** written through Aurral's own Subsonic API, the same surface
   navibeat-mixes uses, so every client sees ordinary playlists you own.
   Descriptions carry the published `nb1:` wire format — human sentence,
   attribution, then the machine line
   `nb1:<kind>:<slot>:<date>:<mode>:<count>` (exactly six fields, last line so
   truncation eats the human tail first). Numbered families keep stable
   identities ("Daily Mix 2" is always nb1 slot `2`); singles carry
   kind = slot = family key; Wrapped's slot is the year.
5. **Control mailbox** (NaviBeat compatibility on only): the plugin creates
   an `audiomuse-aurral (control)` playlist. NaviBeat clients write
   `nb1:cmd:reroll:<slot>:<nonce>` (or `nb1:cmd:refresh`) commands into its
   description; the plugin polls every 15 minutes, regenerates, and answers
   with `nb1:res:` lines. Malformed commands are cleared, never guessed.
   Compatibility off: no control playlist is created or read, ever.
6. **Idempotency:** fixed names, reuse only when owner AND (`nb1:` kind+slot,
   or the attribution line in plain mode) match, hand-made or foreign
   playlists are never adopted or touched, an empty selection never empties a
   playlist, deleted playlists are recreated, and an idle tick (everything
   already generated today) does not even page the history.

## NaviBeat compatibility (settings checkbox)

One checkbox — **off at install** (no default declared) — governing
what the generated playlists look like and whether the NaviBeat re-roll
protocol is live:

- **On:** every mix description carries the published `nb1:` wire
  format, and the control mailbox playlist is created and polled so the
  NaviBeat apps can shelf and re-roll your mixes. Note the control playlist
  shows in your Aurral playlist list and **cannot be hidden** — that is the
  price of the re-roll protocol (see Known limitations).
- **Off:** the plugin writes ordinary playlists for use in Aurral only —
  human sentence plus the attribution line, no `nb1:` machine line, and no
  control playlist is created or read. Song radio and flow sources are
  unaffected; they never touched the wire format.

**Toggling is safe in both directions on a live system.** The mode is
recorded in plugin state; when the setting differs from the recorded mode,
the next tick forces one regeneration pass that day, so the flip takes
effect immediately instead of at tomorrow's due date:

- **On → off:** existing playlists keep their identity (same playlist, same
  tracks — selection is deterministic, so the flip changes description
  format only, never the music). Descriptions are rewritten without the
  `nb1:` line. A control playlist created while on is left alone, unread and
  unwritten — delete it by hand if you want it gone; it is never touched
  again while off.
- **Off → on:** playlists written in plain mode are recognized by their
  attribution line (not just by `nb1:` markers), so the wire format is
  restored in place — no duplicates — and the control playlist is recreated
  on the next tick.
- Hand-made and foreign playlists are never adopted or modified in either
  mode; the attribution line is an exact-line match, so a hand-made
  description merely mentioning the plugin is not enough to be adopted.

## Two credentials, and why (3.3.0 → 3.4.0)

The plugin needs **both** your Aurral login and your personal API key, because
the two surfaces authenticate differently:

- **Playlist writes → Subsonic (`/rest`).** Aurral 3.3.0 did not implement
  the OpenSubsonic `apiKeyAuthentication` extension (the server rejected the
  `apiKey` parameter with "API key authentication is not supported"), so the
  global account writes with username + password — the same credentials the
  NaviBeat apps pair with. Aurral 3.4.0 implements the extension: API-key
  writes work there, and family-mode users enroll with exactly that key
  ("Family mode" below). The username/password path keeps working on 3.4.0 —
  both coexist.
- **Play history → app API (`/api/play-events`) with `X-Api-Key`**, your own
  account key (Aurral web: Settings → the API key row; rotate it there).
  History is scoped to the key's user, and the plugin's built-in apiAccess key
  maps to a synthetic system user (`id: -1`) with an **empty history** — the
  mixes would silently never learn anything. Never use a server-wide/admin key
  for the history setting: same empty-history trap.

The password sits in plugin settings, the same trust class as the AudioMuse
token (Aurral encrypts plugin settings at rest). Family-mode enrollment keys
are the one exception — plaintext in the dataFolder by necessity; see
"Family mode" for why that is survivable.

## Family mode (v1.1.0)

Each family member can enroll their own Aurral account and get their own
mixes, from their own listening history, with their own picks of which
families generate. Everything runs inside the one scheduled tick — no
upstream changes, no second install.

**Enroll** (Playlists page → Create playlist menu → "Enroll my mixes").
The prompt asks for your personal API key (Aurral web: Settings → the API
key row; rotate it there). The plugin validates the key against both
surfaces it must work on — play history (`X-Api-Key`) and Subsonic playlist
writes (`apiKey` auth, which Aurral 3.4.0+ implements) — before storing it.
The stored identity is the account that clicked: the host hands the handler
the verified user, never anything self-typed.

**Choose your playlists** ("Choose my playlists"). Type family names —
morning, afternoon, evening, night, rediscover, onrepeat, essentials,
discovery, loved, newmusic, neverplayed, wrapped, dailymix, artistradio,
genreradio (case-insensitive, comma- or space-separated; suggestions
accumulate what you typed — the host prompt replaces the input on pick, so
a suggestion carries the whole list and picking one appends instead of
wiping) — or the keywords `all` / `none`. No picks means the global
toggles apply to you. Picks mean only those families generate for you; the
global settings stay untouched for everyone else. The prompt cannot
pre-fill your current picks (host design — the input schema has no value
field), so seeing them is one step away: type `list` (or help/show/picks/
?) — or click **Show my picks**, a no-input action — and the answer lists
what you have chosen plus everything available.

**Per user, per tick:** the scheduled run gives each enrolled user their
own pass — their key reads their history, their writes land under their
name, their mailbox (NaviBeat compatibility on) takes their re-roll
commands, and their generation state is isolated. The configured account
keeps its global pass unless it is itself enrolled (then the global pass
stays idle — no duplicate mixes). A user who fails (rotated key, revoked
access) is recorded and reported — "Choose my playlists" surfaces the last
error, the test button counts it — without touching anyone else.

**Description markers (v1.1.5):** every generated mix says which kind of
shelf it is. The global pass writes `family shared · ...` sentences; each
enrolled member's own pass writes `personal · ...`. The marker prefixes
the human sentence — it never disturbs the attribution line (the adoption
identity) or the `nb1:` machine line, and a single-account install (zero
enrolled) writes no marker at all. Upgrading forces one rewrite pass, so
existing playlists carry the marker from the first tick after the update
instead of at tomorrow's due date.

The two shelves side by side — owner attribution on the cards, the marker
prefix at the head of each description:

![Playlist shelf: both Never Played playlists with owner attribution](docs/screenshots/admin-playlist-rows.png)

![Family-shared marker on the global-pass playlist](docs/screenshots/admin-playlist-detail.png)

![Personal marker on an enrolled member's playlist](docs/screenshots/test-playlist-detail.png)

**Requirements and limits:**

- The enrollment UI needs the host's action-input prompt channel (upstream
  #2777), merged 2026-12-12 — after the Aurral 3.4.0 tag. On 3.4.0 the
  actions do not render; the rest of the plugin (global account) is
  unaffected.
- Enrolled keys are stored in the plugin dataFolder (`enrollments.json`),
  which Aurral's settings encryption does NOT cover — a plugin cannot reach
  the encryption key. That is why enrollment takes rotatable API keys only,
  never passwords: a leaked store is revocable in one click (Settings →
  rotate), and the plugin re-validates every key each tick — a rotated key
  fails loudly and visibly instead of silently stalling.
- Family runs share one scheduled tick with the global pass; with many
  enrolled users the run budget (8 minutes of the host's 10-minute cap)
  defers the remainder to the next tick.
- Unenroll ("Remove my enrollment", type REMOVE) stops generation for you;
  your playlists stay. Owned playlists are never auto-deleted — same rule
  as single-user mode.

### The friction, and where it comes from

Family mode works inside a host that was not built for it, and three seams
show. They are host limits, not plugin shortcuts — each names the upstream
change that would close it.

**Enrollment is a manual copy-paste of your API key.** The host's action
channel carries the verified clicking user — id, name, role — and nothing
else: no credential rides along, and the per-plugin machine key (`api.key`)
resolves to a synthetic system user with an empty history, the wrong owner
for both surfaces. Until upstream lands a user-scoped token per invocation
(#2920, accepted; #2446), enrollment is the ritual: Settings → Profile →
copy the API key → paste it into the prompt. Two consequences to live
with: the host's prompt does not mask input (type where unseen), and a
rotated key means re-enrolling (picks survive). The store stays plaintext
because a plugin cannot reach Aurral's settings encryption — rotatable,
revocable keys are the mitigation (see above). The ritual, pictured —
where the key lives, and the prompt that takes it:

![Where the API key lives: Settings → Profile → API key](docs/screenshots/api-key-row.png)

![The enrollment prompt: paste your API key](docs/screenshots/enroll-prompt-empty.png)

**Picks are typed text, not a menu.** The manifest input schema is one text
field — `label`, `placeholder`, `suggest` — with no selection type and no
way to pre-fill a current value; the prompt component opens empty and
replaces the whole input when a suggestion is picked (host code). Choosing
families therefore means typing them (commas or spaces, any casing). The
plugin carries three softeners, and they are softeners, not a fix:
suggestions that accumulate what you typed instead of wiping it (v1.1.1),
the `list` keyword and the no-input **Show my picks** action to see your
current selection (v1.1.2), and a placeholder that points at both. A real
checkbox menu with enable-disable state is an upstream feature request —
filed 2026-12-16 as lklynet/aurral#2963 (selection inputs plus prefill).

**Status is quiet by design — and sometimes confusingly so.** Generation
never announces itself in the UI. Three seams to know before you wonder:

- *Fuel:* a mix is built from that user's own scrobbles. A freshly enrolled
  user with zero play history produces nothing — the slot is skipped with a
  `no candidates` line in the host log: no error, no playlist, no UI note.
  Roughly ten scrobbles that resolve to recording MBIDs are enough for
  fallback mode; without the similarity index finished, that fallback is
  how every mix fills.
- *Ownership:* family playlists are written under the enrolled user's name
  — they appear on that user's playlist page, and may not surface in the
  admin's view at all.
- *Idle global pass:* while the configured account is itself enrolled, the
  server-level pass stays idle on purpose (no duplicate mixes). Server-level
  silence is correct behavior, not a failure.

When nothing appears, check in this order: the **Test** button (enrolled
count, picks count, last-run error count), the enrolled user's own
"Show my picks" / `list` answer (the save path also echoes the last error),
then the host log — `docker logs <container>`, filtering on `family`,
`tick:`, `no candidates`, or `pass failed` says exactly which seam bit.

## Library resolvability filter

Aurral's `createSubsonicPlaylist` resolves every song id against
`library_tracks.identity_key` and **fails the whole call when one is missing**
(error 70, "Requested data was not found"). Play events can carry client-reported
MBIDs the library never indexed, and tracks scanned without an MBID but given
one later (MusicBrainz lookup) have a file-based `identity_key` that
`song:recording:<mbid>` never resolves for.

So the plugin sweeps `POST /library/tracks/queue` (plugin admin key) **once a
day**, caches the library's MBID set plus each track's artist (the anchor
families group on it), and filters seeds and final mixes down to
library-resolvable tracks — exclusions are logged per slot. The sweep is
**fail-open**: when unavailable, generation proceeds without the filter and
says so loudly. Old MBID-only caches are detected and re-swept automatically.

Because the queue endpoint doesn't expose `identity_key`, the sweep can't catch
every unresolvable id — so **writes are fault-tolerant** (v0.5.3): bulk attempt
→ on failure, empty playlist + chunked adds (8 per call) → bisect failing
chunks → exclude and log individually unresolvable tracks. Mixes always
contain the resolvable subset; create and refresh paths both.

**Sweep params are strict** (root-caused 2026-12-09 from docker logs):
Aurral's `trackQueueInput` requires `limit`/`offset` as **numbers** with
`limit ≤ 100`. Stringified values or over-cap limits get a 400, the sweep
fails open silently, and mixes run unprotected. Paging is numeric 100, capped
at 300 pages (covers 30k tracks).

Also: failures are isolated **per slot** (one bad slot cannot take the others
with it) and surfaced by **Test** as `Last slot error (age): slot: message`,
because plugin `console.log` does not reliably reach container logs — all
diagnostics log at **warn** level, which the plugin host forwards to the app
logger. Test's message is capped at **500 chars** by Aurral (`messageResult`,
pluginService.ts — the host rejects the whole result over the limit), so it
packs diagnostics by priority (slot counts, lastError truncated, hard cap).
That is the second Aurral schema limit to bite (the first: manifest
`help`/`description` at 300).

## Documented deviations (Aurral 3.3.0's data surface)

- **Genre Radio ranks by library count, not by your plays** — navibeat ranks
  genres by how much you play them, but per-track genre is not exposed to
  plugins (the queue only filters by it).
- **New Music uses released order** — navibeat's default "added" order needs a
  per-track added date, which no endpoint exposes.
- **Daily Mix has no genre widening** — navibeat widens the anchor via shared
  genres; without per-track genre it is the anchor plus popular-and-recent
  padding (the playlist sentence says so).
- **Loved Songs' "oldest first" approximates with queue (library) order** —
  added dates are not exposed.
- **Decade Mixes and Blend are not shipped** — Decade needs per-track year
  (same gap; album-by-album fetching is not worth the request count), and
  Blend needs both partners' histories (this plugin is one account / one key).

## Flow sources (v0.7.0)

When a flow's mix gives plugins a share, Aurral calls `flowSource` with up to
10 seed artist names and a track count. The plugin expands each seed through
AudioMuse's `/api/similar_artists`, takes one Library-resolvable track per
similar artist (the core flow drops a second track from the same artist
anyway), and answers with numeric Library track ids — or `null`, leaving the
share to Aurral's other sources. Partial answers are safe by contract; the
10-second hard budget is respected with an internal deadline, and a cold
library cache is swept inside it.

What it uses: `audioMuseUrl` + `apiToken` (the same two as the mixes), and
the plugin's Aurral API access for the `/library/tracks/queue` sweep that
maps recording MBIDs to numeric track ids — the same daily cache the
resolvability filter uses (`library-mbids.json`, now also carrying
`idByMbid`). Pre-upgrade caches are re-swept once.

Requires an Aurral build with the flow-source capability (upstream PR
lklynet/aurral#2948). **Everything else works on stock Aurral today** —
mixes, song radio, and the control mailbox all run on 3.3.x/mainline builds
without the PR. On a stock build the manifest flag is inert (the host
silently strips unknown keys), the flowSource handler is never called, and
the plugin behaves exactly as before; the flow share simply stays with
Aurral's other sources until that PR merges.

## Song radio (v0.8.0)

Starting radio from a Library song can be answered by this plugin instead of
Aurral's native picks: the seed's recording MBID becomes AudioMuse's item id,
`/api/similar_tracks` returns sonically similar tracks, and each result is
mapped back to a numeric Library id — MBID first; tracks without an MBID
match by unique title/artist/album and are skipped when ambiguous.

Budget and fallbacks, all by contract: Aurral gives a radio plugin a 2.5 s
soft budget (native radio plays after) and counts >10 s as broken, so the
path runs against a 2.3 s deadline. Answers that arrive late are cached in
the background, making repeat radio on the same seed instant (6 h similar-
cache, max 2000 seeds). A missing seed, an empty index, or any failure
returns null — Aurral plays its own radio, which is the designed behavior,
not an error.

State: `mapping.json` (id -> {mbid,title,artist,album}, swept on the
15-minute tick with a 5-minute freshness skip; partial writes go to a side
file so an interrupted sweep never replaces a good cache) and
`similar-cache.json` in the plugin data folder.

### Migrating from the standalone radio plugin

1. Install/enable this plugin — the settings carry over (same
   keys: AudioMuse URL, API token, server name).
2. **Remove or disable the old "audiomuse" (Sonic Radio) plugin from the
   instance.** Aurral queries only ONE radio plugin — the first by id — and
   "audiomuse" sorts before "audiomuse-aurral", so the old folder
   would silently shadow the consolidated one.
3. Radio stays native until the first sweep lands (within 15 minutes of
   enabling) — the mapping cache starts cold.

### Upgrading from navibeat-audiomuse-mixes (v0.9.x and earlier)

v1.0.0 renames the plugin id to `audiomuse-aurral` (repo and install folder
with it). The rename is install-level, not data-level:

1. Copy the folder as `/config/plugins/audiomuse-aurral/` and **remove the
   old `navibeat-audiomuse-mixes` folder** — two installed copies would
   both schedule and fight over the same playlist names.
2. **Re-enter the settings** (plugin settings are keyed per id): AudioMuse
   URL + token, Aurral username/password + personal API key, time zone,
   family toggles, NaviBeat compatibility. Toggles all start unchecked on
   current Aurral — enable the families you want (see "What you get").
3. Plugin state starts cold (new data folder): the library sweep and radio
   mapping rebuild on the first tick (within ~15 minutes); radio stays
   native until then.
4. **Existing playlists are adopted, not duplicated.** The id is not part
   of the `nb1:` wire format: NaviBeat-mode playlists match on kind+slot as
   before, and plain-mode playlists match on the attribution line — both
   the new one and the former `Made by NaviBeat AudioMuse Mixes · aurral`
   line, which stays recognized as a legacy match so the rename never
   orphans a shelf. The first tick rewrites descriptions with the new
   attribution; selection is deterministic, so the tracks do not change.
5. An old `NaviBeat AudioMuse Mixes (control)` playlist, if one exists, is
   left untouched — the new control playlist (`audiomuse-aurral (control)`)
   is created on the next NaviBeat-mode tick. Delete the old one by hand.

## Install

1. Copy this folder (`manifest.json`, `index.js`, `LICENSE`, and optionally
   `tests/`) into the plugins directory Aurral scans — for the Docker
   deployment `/config/plugins/audiomuse-aurral/` inside the container
   (your mapped host folder).
2. Settings → Plugins → this plugin:
   - AudioMuse URL and API token (AudioMuse Administration → Setup Wizard →
     Authentication).
   - Your Aurral **username + password** and your **personal API key** (see
     "Two credentials" above).
   - **Time zone** (e.g. `America/Denver`) — slot windows follow that clock,
     not the container's UTC.
   - **Family toggles** — every toggle installs **off** on current Aurral
     (it delivers `false` for unsaved booleans and ignores manifest
     defaults), so enable the families you want; with all toggles off
     nothing generates. The manifest declares Discovery, New Music and
     Essentials as default-on for hosts that honor manifest defaults.
     (Navibeat's upstream rule is all ON except Never Played.)
   - **NaviBeat compatibility** (off at install): while off, the plugin
     writes ordinary Aurral playlists only — no `nb1:` wire format, no
     control playlist.
3. Press **Test**: checks AudioMuse reachability, Subsonic auth as the
   configured user, play-history reachability, slot state (`Slots: N/M
   generated`), the library filter, and the control playlist (or reports
   compatibility off).
4. **Enable.** The families you turned on generate on the first tick
   (schedule: 15 min) and re-check daily, plus on every control command.

### Setup at a glance

The plugin card in Settings → Plugins — status, action list, version:

![Plugin card: status, actions, version](docs/screenshots/admin-settings-top.png)

Connection and account fields — every secret stays masked:

![Settings fields: AudioMuse URL, token, credentials, counts](docs/screenshots/admin-settings-fields.png)

The family toggles and the NaviBeat compatibility switch:

![Mix family toggles and NaviBeat compatibility](docs/screenshots/admin-settings-bottom.png)

## Known limitations

- **Enrollment needs a newer host than 3.4.0.** Family mode (above) makes
  scheduled generation per-user for ENROLLED users; the unenrolled majority
  still shares the configured account. The enrollment actions need the
  host's action-input prompt channel (upstream #2777, merged 2026-12-12),
  which no released Aurral carries yet — 3.4.0 was tagged the day before.
  On those hosts the actions stay invisible and the plugin works exactly
  as before for the global account. Aurral's accepted plugin-access design
  ties per-user identity to user-initiated calls (#2920, #2446);
  admin-scoped overrides were declined (#2949) — family mode is
  deliberately plugin-side: the scheduler fans out per enrolled user inside
  one tick, no upstream change required.
- **Family mode carries three friction seams** — manual API-key enrollment
  (#2920/#2446 pending), typed-text picks (no host selection type or
  pre-fill), and quiet generation status (fuel rule, per-user ownership,
  idle global pass). All three are host limits with workarounds; see "The
  friction, and where it comes from" under Family mode.
- Tracks without a recording MBID are skipped and counted.
- The similarity index only exists after a completed AudioMuse analysis run;
  until then mixes fill from history (fallback mode) — expected, not a bug.
- Mix control polling is every 15 minutes (navibeat-mixes polls every 5);
  re-roll latency is bounded by the plugin schedule.
- Beta plugin API: contracts verified against Aurral main and 3.3.0/3.4.0;
  minor drift possible.
- The Aurral app API cannot write playlist *descriptions* (route schema drops
  the field) — writes go through Subsonic's `comment` parameter instead, which
  works. An upstream one-line schema addition would open the app API path.
- **Flows cannot host these mixes** (verified against source 2026-12-09):
  Aurral's flows are built by the discovery engine from hardcoded presets,
  `POST /playlists/flows` accepts a templateId and tuning counts only (no
  track injection, no description field), and flows are read-only over
  Subsonic. A plugin cannot back a flow with AudioMuse, cannot place `nb1:`
  markers on it, and cannot put the control mailbox on it. Flows-pane presence
  for plugin mixes is an upstream core feature, not a plugin capability.
- **The control playlist cannot be hidden in Aurral** (verified against
  v3.3.0 source): there is no playlist hide/pin — no hidden/visible column on
  playlist rows, no filter on the list handler, and the sidebar's custom order
  only re-ranks (unlisted playlists fall to the end, they never disappear).
  The control playlist must stay visible for the re-roll protocol, and
  deleting it breaks re-roll until the plugin recreates it. **Workaround:**
  drag it to the bottom of the sidebar's custom order — or turn NaviBeat
  compatibility off, which stops creating and polling the playlist entirely
  (an existing one is left in place for you to delete by hand). A real fix
  is an upstream sidebar hide/pin feature.

## Dev harness

```
node tests/harness-mixes.mjs
```

Runs against a stubbed fetch — no live servers. Covers: wire format, mailbox
commands, idempotency, idle pass, deleted-playlist recreation, fallback
honesty, bad-key resilience, timezone windows, per-slot isolation, sweep
failure fail-open, the resolvability filter, the resilient writer against
unresolvable ids, all extended families (code-side default rule, MinMixSize
gate, toggle-off, mailbox re-roll), rename migration (legacy attribution
adopted in place), family mode (enrollment validation, per-user picks vs
global toggles, fan-out isolation, per-user auth, key rotation,
covered-global idling, unenroll), suggestion accumulation (the host
prompt replaces the input on pick — suggestions answer with the whole
accumulated list), and picks visibility (list keyword, Show my picks
action). Last run: **242/242** (Node v26.12.1).

## License

GPL-3.0-or-later (see LICENSE). Slot model, selection rules, and the `nb1:`
wire format adapted from [navibeat-mixes](https://github.com/nenadjokic/navibeat-mixes)
by Nenad Jokic (GPL-3.0-or-later), with attribution in the source headers.

**Predecessors:** [navibeat-audiomuse-mixes](https://github.com/ggrensteiner/navibeat-audiomuse-mixes)
and [AudioMuse Sonic Radio](https://github.com/ggrensteiner/audiomuse-radio)
are archived; this repository is the canonical home.