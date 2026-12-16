// audiomuse-aurral — an Aurral plugin (formerly navibeat-audiomuse-mixes).
//
// Generates NaviBeat-compatible daily mixes from Aurral's own listening
// history, filled with AudioMuse sonic similarity. Zero dependencies: Node
// builtins + global fetch only.
//
// The slot model, selection rules (hour-of-day windows, the Rediscover window
// that halves toward a 30-day floor, the artist cap, deterministic ranking,
// duplicate-scrobble filtering) and the nb1: wire format are adapted from
// navibeat-mixes by Nenad Jokic, https://github.com/nenadjokic/navibeat-mixes,
// GPL-3.0-or-later; this plugin is distributed under GPL-3.0 as well (LICENSE).
//
// Architecture (verified against Aurral main, Aurral v3.3.0 (the deployed
// version — its Subsonic surface rejects apiKey auth), and navibeat-mixes main):
//
// - History: GET /api/play-events (admin API) returns every recorded play
//   with trackMbid, playedAt and durationMs. Unlike Navidrome — whose Subsonic
//   API only exposes a track's LAST play, forcing navibeat-mixes to watch
//   scrobbles go by — Aurral's history is queryable, so the histogram is
//   rebuilt from scratch on every run. No live collector, no drift.
//
// - Selection: hour-of-day slots exactly like navibeat-mixes (morning 05-11,
//   afternoon 11-17, evening 17-23, night 23-05). Below minEventsForAffinity
//   plays the mixes honestly say "fallback" and use popular-and-recent picks.
//   Rediscover ranks frequently-played, long-neglected tracks and halves its
//   window down to a 30-day floor rather than producing nothing.
//
// - AudioMuse: each seed's recording MBID becomes Aurral's Subsonic song id
//   (song:recording:<mbid>), the item id AudioMuse stored when it analyzed
//   this Aurral. /api/similar_tracks fills the mix with sonically related
//   tracks. Tracks without a recording MBID are skipped (counted, reported).
//
// - Playlists: written through Aurral's own Subsonic API (/rest), the same
//   surface navibeat-mixes uses, so the NaviBeat clients see ordinary
//   playlists. Descriptions carry the published nb1 wire format:
//     <human sentence>
//     Made by audiomuse-aurral · aurral
//     nb1:<kind>:<slot>:<YYYY-MM-DD>:<mode>:<count>
//   exactly six colon-separated fields, machine line last (truncation eats
//   the tail first). The NaviBeat apps detect mixes by that line — kind
//   timeofday / rediscover — shelf them, and write re-roll commands into a
//   control playlist (kind control) whose description is polled here.
//
// - NaviBeat compatibility (settings toggle, default on): off, the mixes
//   are written as ordinary Aurral playlists — the human sentence plus the
//   attribution line, no nb1 machine line — and the control playlist is
//   never created or polled. Attribution-marked playlists are recognized
//   either way, so toggling back on re-adds the wire format in place. A
//   mode change forces one regeneration pass that day, so the toggle takes
//   effect immediately — deterministic selection means only the description
//   format changes, never the tracks.
//
// - Idempotency: fixed playlist names, reuse only when owner AND (nb1
//   kind+slot, or the attribution line in plain mode) match, never touch a
//   hand-made playlist, leave a playlist alone when selection comes up
//   empty, deterministic ranking (no RNG), and no playlist write when
//   nothing changed.

import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import path from "node:path";

const STATE_FILE = "mixes.json";
// Family mode (v1.1.0): per-user enrollment, playlist picks, scheduled
// fan-out. The enrollment store and the per-user generation state live in
// PLAINTEXT files in the dataFolder — the host encrypts plugin settings,
// not this folder, and a plugin cannot reach the encryption key. Enrollment
// therefore collects rotatable personal API keys only (Aurral 3.4.0+
// resolves them on the Subsonic surface), never passwords.
const ENROLL_FILE = "enrollments.json";
const FAMILY_STATE_FILE = "family-state.json";
const FAMILY_BUDGET_MS = 8 * 60 * 1000; // the host caps scheduled() at 10 min; leave margin
// Aurral rejects any requested protocol version above 1.16.x (minor > 16 →
// error 30, "Server must upgrade") — verified in both v3.3.0 and main.
// 1.16.1 is exactly what it advertises, so request that.
const SUBSONIC_VERSION = "1.16.1";
const SUBSONIC_CLIENT = "audiomuse-aurral";
const HISTORY_PAGE = 100; // the admin API caps a page at 100
const HISTORY_MAX_PAGES = 30; // 3000 events per run
const LIBRARY_MBIDS_FILE = "library-mbids.json";
const LIB_SWEEP_PAGE_SIZE = 100; // Aurral's trackQueueInput caps limit at 100 — and wants numbers, not strings
const LIB_SWEEP_MAX_PAGES = 300; // covers 30k tracks (library passed 25k on 2026-12-09)
const LIB_MBID_TTL_MS = 24 * 3600000; // re-sweep once a day
const SEEDS_PER_MIX = 6;
const SIMILAR_N = 15;
const SIMILAR_TIMEOUT_MS = 8000;
const FLOW_BUDGET_MS = 9000; // flowSource's hard limit is 10 s — keep a margin
const FLOW_CALL_TIMEOUT_MS = 2500; // per AudioMuse call inside flowSource
const SIMILAR_PER_SEED = 5; // similar artists pulled per seed artist
const SEARCH_N_PER_ARTIST = 4; // candidate tracks per similar artist
// Radio capability (consolidated from the standalone audiomuse plugin v0.1.1):
const RADIO_SWEEP_PAGE_SIZE = 100; // the admin API caps a queue page at 100
const RADIO_SWEEP_MAX_PAGES = 1000; // 100k tracks per sweep run
const RADIO_SWEEP_SKIP_MS = 5 * 60 * 1000; // re-sweep when the mapping is older
const RADIO_SOFT_BUDGET_MS = 2300; // Aurral falls back to native radio at 2.5 s
const RADIO_BACKGROUND_TIMEOUT_MS = 8000; // late answers cached for the next radio
const RADIO_SIMILAR_TTL_MS = 6 * 3600000;
const RADIO_SIMILAR_MAX_ENTRIES = 2000;
const MAX_RADIO_TRACKS = 500; // Aurral's radio contract cap
const RADIO_STATE_RELOAD_MS = 30000; // other processes rewrite the cache files
const RADIO_MAPPING_FILE = "mapping.json";
const RADIO_MAPPING_PARTIAL_FILE = "mapping.partial.json";
const RADIO_SIMILAR_FILE = "similar-cache.json";
const SUBSONIC_TIMEOUT_MS = 15000;
const DESCRIPTION_MAX = 255; // Navidrome's declared comment limit; stay under it
const ATTRIBUTION = "Made by audiomuse-aurral · aurral";
// Playlists written under the former navibeat-audiomuse-mixes identity carry
// the old attribution line. Keep adopting them so the rename never orphans
// or duplicates an existing shelf.
const LEGACY_ATTRIBUTIONS = ["Made by NaviBeat AudioMuse Mixes · aurral"];

// Description pass marker (v1.1.5): family mode gives the household two
// kinds of shelves. The global pass writes the family-shared mixes; each
// enrolled member's own pass writes their personal ones. A single-account
// install (zero enrolled) marks nothing — there is no family to
// differentiate from. The marker prefixes the human sentence: it rides the
// truncation-safe head and never touches the attribution line (the exact-
// match identity marker) or the nb1 machine line (last, six fields).
const FAMILY_SHARED_MARKER = "family shared";
const PERSONAL_MARKER = "personal";
const DESC_MARKER_VERSION = 1;
const CONTROL_NAME = "audiomuse-aurral (control)";
const RESULT_LINES_KEPT = 5;

const TIME_SLOTS = ["morning", "afternoon", "evening", "night"];
const CORE_SLOTS = [...TIME_SLOTS, "rediscover"];
const SLOT_NAMES = { morning: "Morning", afternoon: "Afternoon", evening: "Evening", night: "Night", rediscover: "Rediscover" };
const SLOT_RANGES = { morning: "05:00-11:00", afternoon: "11:00-17:00", evening: "17:00-23:00", night: "23:00-05:00" };

// Extended families — navibeat's remaining mix set (v0.6.0). Numbered
// families carry kind + numeric slot ("Daily Mix 2" is a stable identity);
// singles carry kind = slot = family key (the rediscover pattern the apps
// accept); Wrapped's slot is the year and its name carries it too, so last
// year's recap stays on the shelf instead of being overwritten. Counts and
// the MinMixSize gate follow navibeat's defaults (3/5/3 radios, min 10).
const MIN_MIX_SIZE = 10; // navibeat: a thinner selection is not written
const ON_REPEAT_WINDOW_DAYS = 30;
const DISCOVERY_GAP_DAYS = 90;
const QUEUE_QUERY_MAX_PAGES = 5; // loved/newmusic/genre query page cap
const EXTRA_FAMILIES = [
  { key: "onrepeat", kind: "onrepeat", name: "On Repeat", toggle: "enableOnRepeat" },
  { key: "essentials", kind: "essentials", name: "Essentials", toggle: "enableEssentials" },
  { key: "discovery", kind: "discovery", name: "Discovery", toggle: "enableDiscovery" },
  { key: "loved", kind: "loved", name: "Loved Songs", toggle: "enableLoved" },
  { key: "newmusic", kind: "newmusic", name: "New Music", toggle: "enableNewMusic" },
  { key: "neverplayed", kind: "neverplayed", name: "Never Played", toggle: "enableNeverPlayed", defaultOn: false },
  { key: "wrapped", kind: "wrapped", name: "Wrapped", toggle: "enableWrapped" },
  { key: "dailymix", kind: "dailymix", name: "Daily Mix", count: 3, toggle: "enableDailyMix" },
  { key: "artistradio", kind: "artistradio", name: "Artist Radio", count: 5, toggle: "enableArtistRadio" },
  { key: "genreradio", kind: "genreradio", name: "Genre Radio", count: 3, toggle: "enableGenreRadio" },
];

function extraSlotKeys(settings) {
  const keys = [];
  for (const fam of EXTRA_FAMILIES) {
    if (!boolOr(settings[fam.toggle], fam.defaultOn !== false)) continue;
    if (fam.count) {
      for (let n = 1; n <= fam.count; n += 1) keys.push(`${fam.key}${n}`);
    } else {
      keys.push(fam.key);
    }
  }
  return keys;
}

function allSlotKeys(settings) {
  return [...CORE_SLOTS, ...extraSlotKeys(settings)];
}

function familyForKey(key) {
  for (const fam of EXTRA_FAMILIES) {
    if (key === fam.key) return { fam, n: 0 };
    if (fam.count && key.startsWith(fam.key)) {
      const n = Number(key.slice(fam.key.length));
      if (Number.isInteger(n) && n >= 1 && n <= fam.count) return { fam, n };
    }
  }
  return null;
}

// Warn level on purpose: the plugin host forwards console.warn/error to the
// app logger at warn level, which reliably reaches `docker logs`; plugin
// console.log (info) lines have proven unreliable there.
const log = (...args) => console.warn("[audiomuse-aurral]", ...args);

// ------------------------------------------------------------------ helpers

function normalizeText(value) {
  return String(value == null ? "" : value).trim();
}

function truncateText(value, max) {
  const text = normalizeText(value);
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

function agoText(ms) {
  const minutes = Math.round((Number(ms) || 0) / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function normalizeKey(value) {
  return normalizeText(value).toLowerCase();
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function boolOr(value, fallback) {
  if (value === false || value === "false") return false;
  if (value === true || value === "true") return true;
  return fallback;
}

// NaviBeat compatibility (settings toggle, default on): nb1 wire format in
// mix descriptions plus the control playlist mailbox. Off: ordinary Aurral
// playlists only — no machine line, no control playlist.
function navibeatOn(settings) {
  return boolOr(settings.navibeatCompatible, true);
}

// Slot windows and the daily date label must follow the LISTENER's wall
// clock, not the server process's clock — navibeat-mixes v0.9.35 fixed the
// same UTC bug for Navidrome by reading the server offset. An explicit IANA
// timeZone setting removes all ambiguity; empty falls back to the process
// clock (which is UTC in most containers).
let activeZone = null; // Intl formatter for settings.timeZone, set once per tick

function zoneFormatter(timeZone) {
  if (!timeZone) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
    });
  } catch {
    return null; // invalid zone name — fall back to the process clock
  }
}

function partsOf(fmt, d) {
  const out = {};
  for (const p of fmt.formatToParts(d)) out[p.type] = p.value;
  return out;
}

function hourInZone(epochMs, fmt) {
  if (!fmt) return new Date(epochMs).getHours();
  const hour = parseInt(partsOf(fmt, new Date(epochMs)).hour, 10);
  return Number.isFinite(hour) ? hour % 24 : new Date(epochMs).getHours();
}

function localDate(d = new Date()) {
  if (activeZone) {
    const p = partsOf(activeZone, d);
    return `${p.year}-${p.month}-${p.day}`;
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Same boundaries as navibeat-mixes internal/mixes/slots.go SlotForHour.
function slotForHour(hour) {
  if (hour >= 5 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 23) return "evening";
  return "night";
}

// Aurral Subsonic song ids: "song:<identityKey>" or "album-song:<n>:<identityKey>",
// identityKey "recording:<mbid>" for MBID-matched tracks. Returns the
// lowercased recording MBID or null.
function recordingMbidFromSongId(songId) {
  const raw = normalizeText(songId);
  let identityKey = null;
  if (raw.startsWith("song:")) identityKey = raw.slice("song:".length);
  else if (raw.startsWith("album-song:")) {
    const match = /^album-song:\d+:(.+)$/.exec(raw);
    identityKey = match ? match[1] : null;
  }
  if (!identityKey) return null;
  const match = /^recording:(.+)$/.exec(identityKey);
  return match ? normalizeKey(match[1]) : null;
}

// ------------------------------------------------------------ nb1 wire format

// Meta: {kind, slot, date, mode, count} — exactly six colon-separated fields
// after the "nb1" version tag. A seventh field or a different tag makes every
// installed NaviBeat client ignore the playlist (docs/PRESENTATION-WIRE-FORMAT.md).
function formatMetaLine(meta) {
  return ["nb1", meta.kind, meta.slot, meta.date, meta.mode, String(meta.count)].join(":");
}

function makeDescription(human, meta, navibeat = true, marker = "") {
  // Off: attribution only — the nb1 machine line is what the NaviBeat apps
  // parse, and plain-Aurral mode has no use for it.
  const tail = navibeat ? `${ATTRIBUTION}\n${formatMetaLine(meta)}` : ATTRIBUTION;
  // The pass marker prefixes the human sentence (family shared / personal).
  const head = normalizeText(marker) ? `${normalizeText(marker)} · ${normalizeText(human)}` : normalizeText(human);
  let text = `${head}\n${tail}`;
  if (text.length > DESCRIPTION_MAX) {
    // Truncate the human sentence, never the machine tail.
    const budget = DESCRIPTION_MAX - tail.length - 1;
    const shortened = budget > 20 ? `${head.slice(0, budget)}…` : head.slice(0, 20);
    text = `${shortened}\n${tail}`;
  }
  return text;
}

// The attribution line doubles as the identity marker for playlists written
// while compatibility was off (no nb1 line to match on). Exact line, trimmed.
function hasAttribution(comment) {
  const lines = String(comment || "").split("\n").map((line) => line.trim());
  return lines.includes(ATTRIBUTION) || lines.some((line) => LEGACY_ATTRIBUTIONS.includes(line));
}

function parseMeta(comment) {
  for (const line of String(comment || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("nb1:")) continue;
    const parts = t.split(":");
    if (parts.length !== 6) return null; // truncated or padded: not safe to act on
    const count = Number(parts[5]);
    if (!Number.isInteger(count)) return null;
    return { kind: parts[1], slot: parts[2], date: parts[3], mode: parts[4], count };
  }
  return null;
}

// Commands: nb1:cmd:<reroll|refresh>:<slot>:<nonce> — five fields, nonce
// required (without it a left-behind command would re-execute every poll).
function parseAllCommands(comment) {
  const out = [];
  for (const line of String(comment || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("nb1:cmd:")) continue;
    const parts = t.split(":");
    if (parts.length !== 5) continue; // malformed: ignored, and cleared by the caller
    const kind = parts[2];
    if (kind !== "reroll" && kind !== "refresh") continue;
    if (!parts[4]) continue; // no nonce
    out.push({ kind, slot: parts[3], nonce: parts[4], line: t });
  }
  return out;
}

function formatResult(kind, slot, nonce) {
  return ["nb1", "res", kind, slot, nonce].join(":");
}

// ------------------------------------------------------------------- state

async function loadState(dataFolder) {
  await mkdir(dataFolder, { recursive: true });
  let state = null;
  try {
    state = JSON.parse(await readFile(path.join(dataFolder, STATE_FILE), "utf8"));
  } catch {
    state = null;
  }
  if (!state || typeof state !== "object") state = {};
  if (!state.slots || typeof state.slots !== "object") state.slots = {};
  if (!state.control || typeof state.control !== "object") state.control = {};
  return state;
}

async function saveState(dataFolder, state) {
  const file = path.join(dataFolder, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  state.updatedAt = Date.now();
  await writeFile(tmp, JSON.stringify(state, null, 1));
  await rename(tmp, file);
}

// The set of MBIDs the library actually contains. Aurral's
// createSubsonicPlaylist resolves every song id against
// library_tracks.identity_key and fails the WHOLE call when one is missing —
// so mixes must only contain tracks the library resolves. Play events can
// carry client-reported MBIDs the library never indexed; one of those would
// sink an entire mix. The sweep pages /library/tracks/queue with the plugin
// admin key (same pattern as the radio plugin) and caches a day.
// Fail-open: when the sweep is unavailable we generate without the filter —
// worst case is the previous behaviour — and say so loudly.
async function loadLibraryMbids(api, dataFolder, { deadlineMs = 0 } = {}) {
  const file = path.join(dataFolder, LIBRARY_MBIDS_FILE);
  const startedAt = Date.now();
  try {
    await mkdir(dataFolder, { recursive: true });
  } catch {
    /* if the folder cannot be created the cache write below simply fails */
  }
  let cached = null;
  try {
    cached = JSON.parse(await readFile(file, "utf8"));
  } catch {
    cached = null;
  }
  // A cache hit must carry idByMbid (v0.7.0+); pre-upgrade caches re-sweep once.
  if (cached && Array.isArray(cached.mbids) && Array.isArray(cached.rows)
      && cached.idByMbid && typeof cached.idByMbid === "object"
      && Date.now() - (cached.builtAt || 0) < LIB_MBID_TTL_MS) {
    return { mbids: new Set(cached.mbids), rows: cached.rows, idByMbid: cached.idByMbid, error: "" };
  }
  const mbids = [];
  const rows = []; // [mbid, artist] — the artist grouping the extended families need
  const idByMbid = {}; // lowercase recording mbid -> numeric Library track id (flowSource)
  let partial = false;
  let offset = 0;
  let pages = 0;
  try {
    while (pages < LIB_SWEEP_MAX_PAGES) {
      if (deadlineMs && Date.now() - startedAt > deadlineMs) {
        partial = true; // flowSource's budget ran out mid-sweep; use what we have
        break;
      }
      const response = await fetch(`${api.url}/library/tracks/queue`, {
        method: "POST",
        headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
        body: JSON.stringify({ limit: LIB_SWEEP_PAGE_SIZE, offset }),
      });
      if (!response.ok) throw new Error(`Aurral API answered ${response.status} on /library/tracks/queue`);
      const body = JSON.parse(await response.text());
      const pageRows = Array.isArray(body.tracks) ? body.tracks : [];
      for (const row of pageRows) {
        const mbid = normalizeText(row && row.trackMbid);
        if (mbid) {
          mbids.push(mbid);
          rows.push([mbid, normalizeText(row && row.artist)]);
          // Numeric Library id for flowSource's mbid -> trackIds mapping
          // (radio plugin's pattern: libraryTrackId, falling back to the
          // wire id). Keyed lowercase, like recordingMbidFromSongId's output.
          const libId = row && (row.libraryTrackId ?? Number(row.id));
          if (Number.isInteger(libId) && libId > 0) idByMbid[normalizeKey(mbid)] = libId;
        }
      }
      pages += 1;
      if (!body.hasMore || pageRows.length === 0) break;
      offset += LIB_SWEEP_PAGE_SIZE;
    }
  } catch (error) {
    const message = String((error && error.message) || error);
    log(`library sweep failed (${message}); generating WITHOUT the resolvability filter`);
    return { mbids: null, rows: [], idByMbid: null, error: message };
  }
  if (!mbids.length) {
    log("library sweep returned no MBIDs; generating WITHOUT the resolvability filter");
    return { mbids: null, rows: [], idByMbid: null, error: "sweep returned no MBIDs" };
  }
  if (!partial) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ builtAt: Date.now(), count: mbids.length, mbids, rows, idByMbid }));
      await rename(tmp, file);
    } catch {
      /* a failed cache write is not fatal */
    }
  }
  log(`library sweep: ${mbids.length} MBIDs in ${pages} pages${partial ? " (deadline hit — partial, not cached)" : ""}`);
  return { mbids: new Set(mbids), rows, idByMbid, error: partial ? "sweep deadline hit (partial map)" : "" };
}

// --------------------------------------------------------- Subsonic client

function subsonicBase(settings, api) {
  const explicit = normalizeText(settings.subsonicUrl).replace(/\/+$/, "");
  if (explicit) return explicit.endsWith("/rest") ? explicit : `${explicit}/rest`;
  try {
    return `${new URL(api.url).origin}/rest`;
  } catch {
    return "";
  }
}

async function subsonicCall(settings, api, method, params = {}, { timeoutMs = SUBSONIC_TIMEOUT_MS } = {}) {
  const base = subsonicBase(settings, api);
  const user = normalizeText(settings.subsonicUsername);
  const pass = normalizeText(settings.subsonicPassword);
  const familyKey = normalizeText(settings.__familyAuth);
  if (!base) return { ok: false, error: "No Subsonic URL (could not derive one and none is set)" };
  const url = new URL(`${base}/${method}.view`);
  // Auth is all-or-nothing on Aurral's Subsonic surface: apiKey together
  // with u/p/t/s is error 43 ("Multiple conflicting authentication
  // mechanisms"). Family-mode users authenticate with their personal API
  // key — Aurral 3.4.0+ resolves it (apiKeyAuthentication); 3.3.0 rejects
  // the parameter, which is why enrollment validates a key against this
  // surface before storing it. The legacy single-account path keeps
  // username/password (what the NaviBeat apps pair with); play history
  // uses X-Api-Key on both paths.
  if (familyKey) {
    url.searchParams.set("apiKey", familyKey);
  } else {
    if (!user || !pass) return { ok: false, error: "Subsonic username or password is not set" };
    url.searchParams.set("u", user);
    url.searchParams.set("p", pass);
  }
  url.searchParams.set("v", SUBSONIC_VERSION);
  url.searchParams.set("c", SUBSONIC_CLIENT);
  url.searchParams.set("f", "json");
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== "") url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url.toString(), { signal: controller.signal });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const sr = body && body["subsonic-response"];
    if (!sr) return { ok: false, error: `Unexpected response from ${base} (HTTP ${response.status})` };
    if (sr.status !== "ok") {
      const err = sr.error || {};
      return { ok: false, error: `Subsonic ${method}: ${err.message || err.code || "error"}`, code: err.code };
    }
    return { ok: true, data: sr };
  } catch (error) {
    return { ok: false, error: `Subsonic ${method} failed: ${String((error && error.message) || error)}` };
  } finally {
    clearTimeout(timer);
  }
}

// -------------------------------------------------------- AudioMuse client

async function amCall(settings, pathname, params, { timeoutMs = SIMILAR_TIMEOUT_MS } = {}) {
  const base = normalizeText(settings.audioMuseUrl).replace(/\/+$/, "");
  if (!base) return { status: 0, data: null, error: "AudioMuse URL is not set" };
  const url = new URL(base + pathname);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const serverName = normalizeText(settings.serverName);
  if (serverName && !url.searchParams.has("server")) url.searchParams.set("server", serverName);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${normalizeText(settings.apiToken)}` },
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  } catch (error) {
    return { status: 0, data: null, error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------- admin API

async function aurralGet(api, pathname, params = {}, userKey = "") {
  const url = new URL(`${api.url}${pathname}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUBSONIC_TIMEOUT_MS);
  try {
    const response = await fetch(url.toString(), {
      headers: { "X-Api-Key": normalizeText(userKey) },
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) return { ok: false, status: response.status, error: `Aurral API answered ${response.status}` };
    return { ok: true, status: response.status, data };
  } catch (error) {
    return { ok: false, status: 0, error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- history

async function loadHistory(api, days, userKey) {
  const cutoff = Date.now() - days * 86400000;
  const events = [];
  let offset = 0;
  let pages = 0;
  while (pages < HISTORY_MAX_PAGES) {
    const res = await aurralGet(api, "/play-events", { limit: HISTORY_PAGE, offset }, userKey);
    if (!res.ok) throw new Error(res.error || "Play history unavailable");
    const batch = Array.isArray(res.data && res.data.events) ? res.data.events : [];
    for (const event of batch) events.push(event);
    pages += 1;
    if (batch.length < HISTORY_PAGE) break;
    offset += HISTORY_PAGE;
  }
  const kept = events.filter((e) => Number(e && e.playedAt) >= cutoff);
  return { events: kept, pages };
}

// Rebuilds the hour-of-day histogram from play events. Dedup rule mirrors
// navibeat-mixes: a repeat of the same track inside max(60s, duration) counts
// once (real clients re-scrobble in bursts).
function buildHistogram(events) {
  const sorted = [...events].sort((a, b) => Number(a.playedAt || 0) - Number(b.playedAt || 0));
  const slots = new Map(); // mbid -> Map(slot -> count)
  const totals = new Map(); // mbid -> {count, lastPlayed, title, artist, album, durationMs}
  const lastSeen = new Map(); // track key -> last accepted playedAt
  let accepted = 0;
  let skippedNoMbid = 0;
  for (const event of sorted) {
    const mbid = normalizeKey(event && event.trackMbid);
    if (!mbid) {
      skippedNoMbid += 1;
      continue;
    }
    const playedAt = Number(event.playedAt || 0);
    const key = normalizeText(event && event.trackId) || mbid;
    const last = lastSeen.get(key);
    const window = Math.max(60000, Number(event && event.durationMs) || 0);
    if (last !== undefined && playedAt - last <= window) continue;
    lastSeen.set(key, playedAt);
    accepted += 1;
    const slot = slotForHour(hourInZone(playedAt, activeZone));
    if (!slots.has(mbid)) slots.set(mbid, new Map());
    const slotMap = slots.get(mbid);
    slotMap.set(slot, (slotMap.get(slot) || 0) + 1);
    const tot = totals.get(mbid) || { count: 0, lastPlayed: 0, title: "", artist: "", album: "", durationMs: 0 };
    tot.count += 1;
    if (playedAt > tot.lastPlayed) tot.lastPlayed = playedAt;
    if (!tot.title && event.title) tot.title = String(event.title);
    if (!tot.artist && event.artist) tot.artist = String(event.artist);
    if (!tot.album && event.album) tot.album = String(event.album);
    if (!tot.durationMs && event.durationMs) tot.durationMs = Number(event.durationMs) || 0;
    totals.set(mbid, tot);
  }
  return { slots, totals, accepted, skippedNoMbid };
}

// -------------------------------------------------------------- selection

function byTitleThenId(a, b) {
  return String(a.title).localeCompare(String(b.title)) || String(a.mbid).localeCompare(String(b.mbid));
}

function rankBySlot(built, slot, limit) {
  const rows = [];
  for (const [mbid, slotMap] of built.slots) {
    const count = slotMap.get(slot) || 0;
    if (count <= 0) continue;
    const tot = built.totals.get(mbid) || {};
    rows.push({ mbid, slotCount: count, ...tot });
  }
  rows.sort((a, b) => b.slotCount - a.slotCount || (b.count || 0) - (a.count || 0) || byTitleThenId(a, b));
  return rows.slice(0, limit);
}

function rankFallback(built, limit) {
  const rows = [];
  for (const [mbid, tot] of built.totals) {
    if (!tot.count) continue;
    rows.push({ mbid, ...tot });
  }
  rows.sort((a, b) => b.count - a.count || b.lastPlayed - a.lastPlayed || byTitleThenId(a, b));
  return rows.slice(0, limit);
}

// Rediscover: played at least twice, left alone longest. The window is a
// preference, not a gate: halve it until the mix can fill, floor 30 days.
function selectRediscover(built, days, size) {
  const now = Date.now();
  let window = Math.max(30, days);
  let candidates = [];
  for (;;) {
    candidates = [];
    for (const [mbid, tot] of built.totals) {
      const elapsedDays = (now - (tot.lastPlayed || 0)) / 86400000;
      if (tot.count >= 2 && elapsedDays >= window && elapsedDays >= 30) {
        candidates.push({ mbid, elapsedDays, ...tot });
      }
    }
    candidates.sort((a, b) => b.elapsedDays - a.elapsedDays || byTitleThenId(a, b));
    if (candidates.length >= size || window <= 30) break;
    window = Math.max(30, Math.floor(window / 2));
  }
  return { tracks: candidates, windowDays: window, widened: window < Math.max(30, days) };
}

function assembleMix(seeds, similar, size, maxPerArtist) {
  const out = [];
  const perArtist = new Map();
  const take = (track) => {
    if (out.length >= size) return false;
    const mbid = normalizeKey(track && track.mbid);
    if (!mbid) return false;
    if (out.some((t) => t.mbid === mbid)) return false;
    const artist = normalizeKey(track.artist);
    if (artist) {
      const used = perArtist.get(artist) || 0;
      if (used >= maxPerArtist) return false;
      perArtist.set(artist, used + 1);
    }
    out.push({ mbid, title: normalizeText(track.title), artist: normalizeText(track.artist), album: normalizeText(track.album) });
    return true;
  };
  for (const seed of seeds) take(seed);
  for (const candidate of similar) take(candidate);
  return out;
}

function padFromTotals(built, mix, size, maxPerArtist) {
  if (mix.length >= size) return mix;
  const have = new Set(mix.map((t) => t.mbid));
  const perArtist = new Map();
  for (const track of mix) {
    const artist = normalizeKey(track.artist);
    if (artist) perArtist.set(artist, (perArtist.get(artist) || 0) + 1);
  }
  for (const row of rankFallback(built, size * 3)) {
    if (mix.length >= size) break;
    if (have.has(row.mbid)) continue;
    const artist = normalizeKey(row.artist);
    if (artist && (perArtist.get(artist) || 0) >= maxPerArtist) continue;
    if (artist) perArtist.set(artist, (perArtist.get(artist) || 0) + 1);
    have.add(row.mbid);
    mix.push({ mbid: row.mbid, title: normalizeText(row.title), artist: normalizeText(row.artist), album: normalizeText(row.album) });
  }
  return mix;
}

// ------------------------------------------------------- AudioMuse filling

async function expandSeeds(settings, seedTracks) {
  const candidates = [];
  const seen = new Set(seedTracks.map((t) => t.mbid));
  let failures = 0;
  for (const seed of seedTracks.slice(0, SEEDS_PER_MIX)) {
    const result = await amCall(settings, "/api/similar_tracks", {
      n: SIMILAR_N,
      item_id: `song:recording:${seed.mbid}`,
    });
    if (result.status !== 200 || !Array.isArray(result.data)) {
      failures += 1;
      continue;
    }
    for (const row of result.data) {
      const mbid = recordingMbidFromSongId(row && row.item_id);
      if (!mbid || seen.has(mbid)) continue;
      seen.add(mbid);
      candidates.push({ mbid, title: normalizeText(row.title), artist: normalizeText(row.author), album: normalizeText(row.album) });
    }
  }
  if (failures) log(`AudioMuse similar_tracks failed for ${failures} of ${Math.min(seedTracks.length, SEEDS_PER_MIX)} seeds`);
  return candidates;
}

// -------------------------------------------------------- playlist plumbing

function playlistArray(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

// The owner check compares playlist owners against the configured username.
// (tokeninfo would be the OpenSubsonic way to resolve a key's username, but
// it REQUIRES apiKey auth — which Aurral 3.3.0 does not implement — and the
// username is known from settings anyway.)
function usernameOf(settings) {
  return normalizeText(settings.subsonicUsername);
}

// Playlist ids appear with and without the "shared:" prefix depending on the
// endpoint; compare them normalized so a liveness check never false-positives.
const normPid = (id) => normalizeText(id).replace(/^shared:/, "");

async function findOwnedPlaylist(settings, api, name, username) {
  const listed = await subsonicCall(settings, api, "getPlaylists");
  if (!listed.ok) return listed;
  const owner = normalizeKey(username);
  const playlists = playlistArray(listed.data.playlists && listed.data.playlists.playlist);
  const matches = playlists.filter(
    (pl) => normalizeText(pl && pl.name) === name && normalizeKey(pl && pl.owner) === owner,
  );
  return { ok: true, matches };
}

async function readPlaylist(settings, api, id) {
  const result = await subsonicCall(settings, api, "getPlaylist", { id });
  if (!result.ok) return result;
  const pl = result.data.playlist || {};
  const entries = playlistArray(pl.entry || pl.song);
  const songIds = entries.map((entry) => normalizeText(entry && entry.id)).filter(Boolean);
  return {
    ok: true,
    id: normalizeText(pl.id) || id,
    name: normalizeText(pl.name),
    comment: pl.comment == null ? "" : String(pl.comment),
    songIds,
  };
}

// Reuse when owner AND (nb1 kind+slot, or the attribution line for plain
// mode) match. A name collision with a hand-made or foreign playlist is
// reported, never adopted.
async function findMix(settings, api, name, kind, slot, username) {
  const found = await findOwnedPlaylist(settings, api, name, username);
  if (!found.ok) return found;
  for (const match of found.matches) {
    const pl = await readPlaylist(settings, api, normalizeText(match.id));
    if (!pl.ok) return pl;
    const meta = parseMeta(pl.comment);
    if (meta && meta.kind === kind && meta.slot === slot) return { ok: true, playlist: pl };
    // Written while NaviBeat compatibility was off: attribution, no wire
    // line. Still ours to refresh — never a collision, never duplicated.
    if (hasAttribution(pl.comment)) return { ok: true, playlist: pl };
  }
  return { ok: true, playlist: null, collision: found.matches.length > 0 };
}

async function createMixPlaylist(settings, api, name, songIds) {
  const params = { name };
  if (songIds.length) params.songId = songIds;
  const created = await subsonicCall(settings, api, "createPlaylist", params);
  if (!created.ok) return created;
  const pl = created.data.playlist || {};
  const id = normalizeText(pl.id);
  if (!id) return { ok: false, error: "createPlaylist returned no playlist id" };
  return { ok: true, id };
}

const MIX_ADD_CHUNK = 8;

// Aurral resolves playlist song ids all-or-nothing: one id whose
// identity_key doesn't match sinks the whole create/update with "Requested
// data was not found" (error 70). The library sweep can't catch every
// mismatch — the queue endpoint doesn't expose identity_key, so a track
// scanned without an MBID but given one later (MusicBrainz lookup) carries
// a file-based identity_key and a real mbid, and song:recording:<mbid> will
// never resolve for it. So writes are fault-tolerant: try bulk, and on
// failure create an empty playlist and add tracks in chunks, bisecting
// failing chunks down to individual tracks. Unresolvable tracks are
// excluded and logged — never fatal.
async function addTracksResilient(settings, api, playlistId, songIds, label) {
  let accepted = 0;
  let excluded = 0;
  const addChunk = async (ids) => {
    if (!ids.length) return;
    const res = await subsonicCall(settings, api, "updatePlaylist", { playlistId, songIdToAdd: ids });
    if (res.ok) {
      accepted += ids.length;
      return;
    }
    if (ids.length === 1) {
      excluded += 1;
      log(`${label}: track not resolvable in the library, excluded: ${ids[0]}`);
      return;
    }
    const half = Math.ceil(ids.length / 2);
    await addChunk(ids.slice(0, half));
    await addChunk(ids.slice(half));
  };
  for (let i = 0; i < songIds.length; i += MIX_ADD_CHUNK) {
    await addChunk(songIds.slice(i, i + MIX_ADD_CHUNK));
  }
  return { accepted, excluded };
}

async function createMixResilient(settings, api, name, songIds, label) {
  const bulk = await createMixPlaylist(settings, api, name, songIds);
  if (bulk.ok) return bulk;
  log(`${name}: bulk create failed (${bulk.error}); falling back to resilient adds`);
  const empty = await createMixPlaylist(settings, api, name, []);
  if (!empty.ok) return empty;
  const res = await addTracksResilient(settings, api, empty.id, songIds, label || name);
  if (!res.accepted) {
    await subsonicCall(settings, api, "deletePlaylist", { playlistId: empty.id });
    return { ok: false, error: bulk.error };
  }
  return { ok: true, id: empty.id, excluded: res.excluded };
}

// Two-step so removal indexes always refer to the pre-update order:
// removals first (indexes), then additions (append at the end).
async function updateMixContents(settings, api, playlist, comment, desiredSongIds) {
  const current = playlist.songIds || [];
  const desiredSet = new Set(desiredSongIds);
  const currentSet = new Set(current);
  const toAdd = desiredSongIds.filter((id) => !currentSet.has(id));
  const removeIndexes = [];
  current.forEach((id, index) => {
    if (!desiredSet.has(id)) removeIndexes.push(String(index));
  });
  const commentChanged = comment !== playlist.comment;
  if (!toAdd.length && !removeIndexes.length && !commentChanged) {
    return { ok: true, unchanged: true };
  }
  if (removeIndexes.length || commentChanged) {
    const params = { playlistId: playlist.id };
    if (removeIndexes.length) params.songIndexToRemove = removeIndexes;
    if (commentChanged) params.comment = comment;
    const removed = await subsonicCall(settings, api, "updatePlaylist", params);
    if (!removed.ok) return removed;
  }
  if (toAdd.length) {
    // Resilient adds: one unresolvable id must not sink the whole refresh.
    const res = await addTracksResilient(settings, api, playlist.id, toAdd, "mix refresh");
    if (res.excluded) log(`mix refresh: ${res.excluded} track(s) not resolvable in the library, excluded`);
  }
  return { ok: true };
}

// --------------------------------------------------------- family mode (v1.1.0)
//
// Per-user enrollment: each user clicks an action on the Playlists page,
// types their personal API key (Settings -> Profile), and the host hands
// the handler the CLICKING user's verified identity — stored data binds to
// that id, never to anything self-typed. The key is validated against both
// surfaces it must work on (play history via X-Api-Key, playlist writes via
// Subsonic apiKey auth) before it is stored. Per-user playlist picks
// ("Choose my playlists") override the global toggles for that user; no
// picks means the global toggles apply.
//
// Storage is plaintext out of necessity — see the ENROLL_FILE comment.

const FAMILY_TOKENS = [
  "morning", "afternoon", "evening", "night", "rediscover",
  "onrepeat", "essentials", "discovery", "loved", "newmusic",
  "neverplayed", "wrapped", "dailymix", "artistradio", "genreradio",
];
const TOKEN_TOGGLES = {
  morning: "enableMorning", afternoon: "enableAfternoon", evening: "enableEvening",
  night: "enableNight", rediscover: "enableRediscover", onrepeat: "enableOnRepeat",
  essentials: "enableEssentials", discovery: "enableDiscovery", loved: "enableLoved",
  newmusic: "enableNewMusic", neverplayed: "enableNeverPlayed", wrapped: "enableWrapped",
  dailymix: "enableDailyMix", artistradio: "enableArtistRadio", genreradio: "enableGenreRadio",
};

// Keywords that SHOW the current picks instead of changing them. The host
// prompt cannot pre-fill the input (PluginActionPrompt starts empty and the
// manifest input schema has no value field), so the current value lives one
// keyword — or one click on the no-input "Show my picks" action — away.
const PICKS_KEYWORDS = new Set(["list", "help", "show", "picks", "?"]);

function picksSummary(rec) {
  const username = normalizeText(rec.username);
  const picks = Array.isArray(rec.families) ? rec.families : null;
  const current = picks === null
    ? "none chosen yet — the global toggles apply to you"
    : picks.length ? picks.join(", ") : "none — nothing generates until you pick";
  let message = `${username ? `Your picks (${username}): ` : "Your picks: "}${current}.`;
  message += ` Available: ${FAMILY_TOKENS.join(", ")}.`;
  message += " To change: type the families you want (commas or spaces) or all / none — type list any time to see this again.";
  return truncateText(message, 495);
}

// The host-verified clicking user, or null when the call carries none.
function clickUser(input) {
  const user = input && input.user;
  if (!user || typeof user.id !== "number" || user.id <= 0) return null;
  return user;
}

async function loadEnrollments(dataFolder) {
  await mkdir(dataFolder, { recursive: true });
  let store = await readJson(path.join(dataFolder, ENROLL_FILE), null);
  if (!store || typeof store !== "object" || Array.isArray(store)) store = {};
  if (!store.users || typeof store.users !== "object" || Array.isArray(store.users)) store.users = {};
  return store;
}

async function saveEnrollments(dataFolder, store) {
  const file = path.join(dataFolder, ENROLL_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  store.updatedAt = Date.now();
  await writeFile(tmp, JSON.stringify(store, null, 1));
  await rename(tmp, file);
}

function freshFamilyState() {
  return { slots: {}, control: {} };
}

async function loadFamilyState(dataFolder) {
  await mkdir(dataFolder, { recursive: true });
  let state = await readJson(path.join(dataFolder, FAMILY_STATE_FILE), null);
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};
  if (!state.users || typeof state.users !== "object" || Array.isArray(state.users)) state.users = {};
  for (const [id, uState] of Object.entries(state.users)) {
    if (!uState || typeof uState !== "object" || Array.isArray(uState)) {
      state.users[id] = freshFamilyState();
      continue;
    }
    if (!uState.slots || typeof uState.slots !== "object") uState.slots = {};
    if (!uState.control || typeof uState.control !== "object") uState.control = {};
  }
  return state;
}

async function saveFamilyState(dataFolder, familyState) {
  const file = path.join(dataFolder, FAMILY_STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  familyState.updatedAt = Date.now();
  await writeFile(tmp, JSON.stringify(familyState, null, 1));
  await rename(tmp, file);
}

// "Morning, dailymix loved; ALL" -> tokens + unknown report. all/none are
// keywords; anything else must match a family token exactly (case-
// insensitive). Deduped, first-appearance order kept. "none" clears.
function parseFamilySelection(text) {
  const tokens = [];
  const unknown = [];
  let all = false;
  for (const part of normalizeText(text).split(/[,;\s]+/)) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (lower === "all") { all = true; continue; }
    if (lower === "none") { tokens.length = 0; unknown.length = 0; continue; }
    if (!FAMILY_TOKENS.includes(lower)) {
      if (!unknown.includes(lower)) unknown.push(lower);
      continue;
    }
    if (!tokens.includes(lower)) tokens.push(lower);
  }
  if (all) return { tokens: [...FAMILY_TOKENS], unknown, all: true };
  return { tokens, unknown, all: false };
}

// The per-user settings clone: enrolled credentials + (when the user picked
// families) toggles rewritten to exactly the picked set. enabledSlots() and
// allSlotKeys() then read the user's selection as if it were the global
// config — the generation core needs no per-user branch.
function familySettings(settings, rec) {
  const enrolled = normalizeText(rec.credential);
  const clone = { ...settings, subsonicUsername: normalizeText(rec.username) };
  clone.__familyAuth = enrolled;
  clone["aurralApiKey"] = enrolled;
  if (Array.isArray(rec.families)) {
    const picked = new Set(rec.families);
    for (const [token, toggle] of Object.entries(TOKEN_TOGGLES)) clone[toggle] = picked.has(token);
  }
  return clone;
}

// One enrolled user's full tick: auth probe, mailbox (re-roll commands),
// then the due-slot pass. Throws on hard failure — the scheduled loop
// catches, records lastError, and moves to the next user.
async function runFamilyUser(baseSettings, api, dataFolder, familyState, userId, rec, navibeat) {
  const settings = familySettings(baseSettings, rec);
  const username = normalizeText(rec.username);
  // Auth probe: a rotated or revoked key must fail HERE, loudly, even on a
  // same-day re-run where generateDue's cheap pass would otherwise find
  // today's playlists and do nothing. One extra getPlaylists per user per
  // tick; the alternative is a stale key discovered a day late.
  const probe = await subsonicCall(settings, api, "getPlaylists", {}, { timeoutMs: 8000 });
  if (!probe.ok) throw new Error(probe.error || "Subsonic auth probe failed");
  let uState = familyState.users[userId];
  if (!uState) uState = familyState.users[userId] = freshFamilyState();
  const uModeChanged = uState.navibeatMode !== navibeat;
  const uMarkerChanged = uState.descMarker !== DESC_MARKER_VERSION;
  if (navibeat) {
    try {
      const control = await ensureControl(settings, api, uState, username);
      if (control.ok && control.playlist) {
        await pollMailbox(settings, api, control.playlist, async (slots) => {
          await generateDue(settings, api, uState, username, { forceSlots: slots, force: true, dataFolder });
        });
      }
    } catch (error) {
      log(`family ${username}: mailbox pass failed: ${String((error && error.message) || error)}`);
    }
  }
  await generateDue(settings, api, uState, username, { force: uModeChanged || uMarkerChanged, dataFolder });
  uState.navibeatMode = navibeat;
  uState.descMarker = DESC_MARKER_VERSION;
}

// ---------------------------------------------------------- control mailbox

function controlDescription() {
  return makeDescription(
    "Commands for the audiomuse-aurral plugin. NaviBeat clients write re-roll requests here.",
    { kind: "control", slot: "control", date: localDate(), mode: "control", count: 0 },
  );
}

async function ensureControl(settings, api, state, username) {
  const found = await findOwnedPlaylist(settings, api, CONTROL_NAME, username);
  if (!found.ok) return found;
  for (const match of found.matches) {
    const pl = await readPlaylist(settings, api, normalizeText(match.id));
    if (!pl.ok) return pl;
    const meta = parseMeta(pl.comment);
    if (meta && meta.kind === "control") {
      state.control = { playlistId: pl.id };
      return { ok: true, playlist: pl };
    }
  }
  if (found.matches.length) {
    log(`control playlist name is taken by a non-control playlist; mailbox stays off`);
    return { ok: true, playlist: null };
  }
  const created = await createMixPlaylist(settings, api, CONTROL_NAME, []);
  if (!created.ok) return created;
  const described = await subsonicCall(settings, api, "updatePlaylist", {
    playlistId: created.id,
    comment: controlDescription(),
  });
  if (!described.ok) return described;
  state.control = { playlistId: created.id };
  const pl = await readPlaylist(settings, api, created.id);
  return pl.ok ? { ok: true, playlist: pl } : pl;
}

async function pollMailbox(settings, api, control, regenerate) {
  const pl = await readPlaylist(settings, api, control.id);
  if (!pl.ok) {
    log(`mailbox read failed: ${pl.error}`);
    return;
  }
  const commands = parseAllCommands(pl.comment);
  if (!commands.length) return;
  let comment = pl.comment;
  for (const cmd of commands) {
    let resultKind = "done";
    let resultSlot = cmd.slot;
    if (cmd.kind === "refresh") {
      await regenerate(null);
    } else if (cmd.kind === "reroll" && allSlotKeys(settings).includes(cmd.slot)) {
      await regenerate([cmd.slot]);
    } else {
      resultKind = "rejected";
    }
    // Clear every nb1:cmd line (valid or malformed — malformed must never
    // sit there re-failing), keep unknown lines byte for byte.
    comment = comment
      .split("\n")
      .filter((line) => !line.trim().startsWith("nb1:cmd:"))
      .join("\n");
    comment = `${comment}\n${formatResult(resultKind, resultSlot, cmd.nonce)}`;
    log(`mailbox: ${cmd.kind}${cmd.slot ? ` ${cmd.slot}` : ""} -> ${resultKind} (nonce ${cmd.nonce})`);
  }
  // Keep only the most recent result lines.
  const lines = comment.split("\n");
  const resultPositions = [];
  lines.forEach((line, index) => {
    if (line.trim().startsWith("nb1:res:")) resultPositions.push(index);
  });
  const stale = new Set(resultPositions.slice(0, Math.max(0, resultPositions.length - RESULT_LINES_KEPT)));
  comment = lines.filter((_, index) => !stale.has(index)).join("\n");
  const updated = await subsonicCall(settings, api, "updatePlaylist", { playlistId: control.id, comment });
  if (!updated.ok) log(`mailbox write-back failed: ${updated.error}`);
}

// ------------------------------------------------------- extended families

// FNV-1a 32-bit — the day-seeded shuffle for Never Played (navibeat seeds
// its shuffle the same way: same order within a day, different the next).
function fnv32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

// navibeat's takeIDsCapped: score descending, ties by id ascending
// (deterministic — no RNG anywhere), per-artist cap, take up to size.
// cap <= 0 disables the cap (single-artist shelves: the subject IS the
// artist, capping would throttle the mix itself).
function takeCapped(scored, size, cap) {
  const sorted = [...scored].sort((a, b) => (b.score - a.score) || String(a.mbid).localeCompare(String(b.mbid)));
  const perArtist = new Map();
  const out = [];
  for (const item of sorted) {
    if (out.length >= size) break;
    if (cap > 0) {
      const key = normalizeKey(item.artist);
      const used = perArtist.get(key) || 0;
      if (used >= cap) continue;
      perArtist.set(key, used + 1);
    }
    out.push(item);
  }
  return out;
}

// Order-preserving take for pre-ordered selections (shuffles, loved order,
// released order) — same cap semantics as takeCapped.
function takeInOrder(items, size, cap) {
  const perArtist = new Map();
  const out = [];
  for (const item of items) {
    if (out.length >= size) break;
    if (cap > 0) {
      const key = normalizeKey(item.artist);
      const used = perArtist.get(key) || 0;
      if (used >= cap) continue;
      perArtist.set(key, used + 1);
    }
    out.push(item);
  }
  return out;
}

function histList(built) {
  const rows = [];
  for (const [mbid, tot] of built.totals) {
    if (!tot || !tot.count) continue;
    rows.push({
      mbid,
      count: tot.count,
      lastPlayed: Number(tot.lastPlayed) || 0,
      artist: tot.artist || "",
    });
  }
  return rows;
}

function yearInZone(epochMs) {
  const d = new Date(Number(epochMs) || 0);
  if (activeZone) return Number(partsOf(activeZone, d).year);
  return d.getFullYear();
}

function buildOnRepeat(built, size, cap) {
  const now = Date.now();
  const windowMs = ON_REPEAT_WINDOW_DAYS * 86400000;
  const scored = histList(built)
    .filter((t) => t.count >= 2 && now - t.lastPlayed <= windowMs)
    .map((t) => ({ mbid: t.mbid, artist: t.artist, score: t.count }));
  return takeCapped(scored, size, cap);
}

function buildEssentials(built, size, cap) {
  const scored = histList(built)
    .filter((t) => t.count >= 1)
    .map((t) => ({ mbid: t.mbid, artist: t.artist, score: t.count }));
  return takeCapped(scored, size, cap);
}

function buildDiscovery(built, size, cap) {
  const now = Date.now();
  const gapMs = DISCOVERY_GAP_DAYS * 86400000;
  const scored = histList(built)
    .filter((t) => t.count >= 1 && t.count <= 3 && now - t.lastPlayed >= gapMs)
    .map((t) => ({
      mbid: t.mbid,
      artist: t.artist,
      score: Math.floor((now - t.lastPlayed) / (7 * 86400000)) + (4 - t.count),
    }));
  return takeCapped(scored, size, cap);
}

function buildWrapped(built, events, year, size, cap) {
  const plays = new Map();
  for (const event of events) {
    const mbid = normalizeKey(event && event.trackMbid);
    if (!mbid || yearInZone(Number(event.playedAt || 0)) !== year) continue;
    plays.set(mbid, (plays.get(mbid) || 0) + 1);
  }
  const scored = [];
  for (const [mbid, count] of plays) {
    const tot = built.totals.get(mbid);
    scored.push({ mbid, artist: (tot && tot.artist) || "", score: count });
  }
  return takeCapped(scored, size, cap);
}

function buildNeverPlayed(libRows, built, daySeed, size, cap) {
  const played = new Set(built.totals.keys());
  const seen = new Set();
  const pool = [];
  for (const [mbid, artist] of libRows) {
    if (!mbid || played.has(mbid) || seen.has(mbid)) continue;
    seen.add(mbid);
    pool.push({ mbid, artist: artist || "" });
  }
  pool.sort((a, b) => {
    const ka = fnv32(`neverplayed|${daySeed}|${a.mbid}`);
    const kb = fnv32(`neverplayed|${daySeed}|${b.mbid}`);
    return (ka - kb) || String(a.mbid).localeCompare(String(b.mbid));
  });
  return takeInOrder(pool, size, cap);
}

// A queue query with the verified row shape. limit/offset are numbers
// (trackQueueInput rejects strings); extra params filter server-side.
async function queueQuery(api, params, pages = QUEUE_QUERY_MAX_PAGES) {
  const rows = [];
  let offset = 0;
  for (let page = 0; page < pages; page += 1) {
    let response;
    try {
      response = await fetch(`${api.url}/library/tracks/queue`, {
        method: "POST",
        headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 100, offset, ...params }),
      });
    } catch (error) {
      return { rows, error: String((error && error.message) || error) };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return { rows, error: `Aurral API answered ${response.status} on /library/tracks/queue${text ? ` (${text.slice(0, 80)})` : ""}` };
    }
    let body;
    try {
      body = JSON.parse(await response.text());
    } catch {
      return { rows, error: "queue response was not JSON" };
    }
    const batch = Array.isArray(body.tracks) ? body.tracks : [];
    for (const row of batch) rows.push(row);
    if (!body.hasMore || batch.length === 0) break;
    offset += 100;
  }
  return { rows, error: "" };
}

// Loved Songs: the queue's favorite filter is the star data. navibeat ranks
// oldest-loved first; queue order is library (id) order ≈ added order, so
// index 0 is oldest and the score mirrors navibeat's len-i ranking.
async function buildLoved(api, size, cap) {
  const { rows, error } = await queueQuery(api, { favorite: true });
  if (error) return { items: [], error };
  const items = [];
  rows.forEach((row, index) => {
    const mbid = normalizeText(row && row.trackMbid);
    if (!mbid) return;
    items.push({ mbid, artist: normalizeText(row && row.artist), score: rows.length - index });
  });
  return { items: takeCapped(items, size, cap), error: "" };
}

// New Music: released order when the server accepts sort=released, library
// order otherwise (logged, never fatal). navibeat's rule: played tracks go
// behind unplayed ones. The "added" order navibeat defaults to needs a
// per-track added date, which no Aurral endpoint exposes — released is the
// honest substitute.
async function buildNewMusic(api, built, size, cap) {
  let { rows, error } = await queueQuery(api, { sort: "released" });
  if (error) {
    log(`newmusic: sort=released rejected (${error}); using library order`);
    const fallback = await queueQuery(api, {});
    rows = fallback.rows;
    error = fallback.error;
  }
  if (error) return { items: [], error };
  const played = new Set(built.totals.keys());
  const unplayed = [];
  const heard = [];
  for (const row of rows) {
    const mbid = normalizeText(row && row.trackMbid);
    if (!mbid) continue;
    const item = { mbid, artist: normalizeText(row && row.artist) };
    (played.has(mbid) ? heard : unplayed).push(item);
  }
  return { items: takeInOrder([...unplayed, ...heard], size, cap), error: "" };
}

// Genre enumeration: the library browse page with kind=genres. Item field
// names are read defensively — the public page projection is not a frozen
// contract. Ranking is by library count: navibeat ranks genres by what the
// user plays, but per-track genre is not exposed to plugins, so taste-
// ranking is not computable here. Documented deviation.
async function fetchGenrePage(api) {
  try {
    const response = await fetch(`${api.url}/library/?kind=genres&pageSize=100`, {
      headers: { "X-Api-Key": api.key },
    });
    if (!response.ok) return { genres: [], error: `Aurral API answered ${response.status} on /library/ (genres)` };
    const body = JSON.parse(await response.text());
    const items = Array.isArray(body && body.items) ? body.items : [];
    const genres = [];
    for (const item of items) {
      const name = normalizeText(item && (item.name ?? item.genre ?? item.label ?? item.key));
      if (!name) continue;
      const count = Number(item.count ?? item.tracks ?? item.size ?? item.total) || 0;
      genres.push({ name, count });
    }
    genres.sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
    return { genres, error: "" };
  } catch (error) {
    return { genres: [], error: String((error && error.message) || error) };
  }
}

async function buildGenreRadio(api, genreName, built, size, cap) {
  const { rows, error } = await queueQuery(api, { genre: genreName }, 2);
  if (error) return { items: [], error };
  const scored = [];
  for (const row of rows) {
    const mbid = normalizeText(row && row.trackMbid);
    if (!mbid) continue;
    const tot = built.totals.get(mbid);
    scored.push({ mbid, artist: normalizeText(row && row.artist), score: (tot && tot.count) || 0 });
  }
  return { items: takeCapped(scored, size, cap), error: "" };
}

// Artists by observed plays that own library tracks — the anchor pool for
// Daily Mix and Artist Radio.
function topArtists(built, libRows, n) {
  const plays = new Map();
  for (const t of histList(built)) {
    const key = normalizeKey(t.artist);
    if (!key) continue;
    plays.set(key, (plays.get(key) || 0) + t.count);
  }
  const owned = new Set();
  for (const row of libRows) {
    const key = normalizeKey(row[1]);
    if (key) owned.add(key);
  }
  return [...plays.entries()]
    .filter(([key]) => owned.has(key))
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([key]) => key);
}

function displayArtist(libRows, artistKey) {
  for (const row of libRows) {
    if (normalizeKey(row[1]) === artistKey && normalizeText(row[1])) return normalizeText(row[1]);
  }
  return artistKey;
}

function artistTracks(libRows, artistKey) {
  const out = [];
  const seen = new Set();
  for (const [mbid, artist] of libRows) {
    if (!mbid || seen.has(mbid) || normalizeKey(artist) !== artistKey) continue;
    seen.add(mbid);
    out.push({ mbid, artist: artist || "" });
  }
  return out;
}

function extraSentence(fam, subject) {
  switch (fam.key) {
    case "onrepeat":
      return `What you're playing on repeat right now: high counts, touched within ${ON_REPEAT_WINDOW_DAYS} days.`;
    case "essentials":
      return "Your all-time chart: the most played tracks in your listening history.";
    case "discovery":
      return `Once yours, now forgotten: played a little, then left alone for ${DISCOVERY_GAP_DAYS}+ days.`;
    case "loved":
      return "The songs you starred, oldest love first.";
    case "newmusic":
      return "The newest releases in your library, unplayed first.";
    case "neverplayed":
      return "Everything in your library you've never played, reshuffled daily.";
    case "wrapped":
      return `Your ${subject} in review: the tracks you actually played most this year.`;
    case "dailymix":
      return `A daily mix anchored on ${subject}, plus what you actually play. Genre widening needs per-track genre data Aurral does not expose yet.`;
    case "artistradio":
      return `Artist Radio: what we own by ${subject}, your plays first.`;
    case "genreradio":
      return `Genre Radio for ${subject}: tracks from your library, your plays first.`;
    default:
      return "A NaviBeat mix.";
  }
}

// -------------------------------------------------------------- generation

function humanSentence(slot, mode, extra) {
  if (slot === "rediscover") {
    const span = extra && extra.windowDays ? (extra.windowDays >= 90 ? `${Math.round(extra.windowDays / 30)} months` : `${extra.windowDays} days`) : "";
    const widened = extra && extra.widened ? " (window widened to fit)" : "";
    return `The music you play often that you have left alone for ${span || "a long while"}${widened}. Diversity via AudioMuse.`;
  }
  if (mode === "affinity") {
    return `Your ${slot}, built from what you actually play between ${SLOT_RANGES[slot]}. Sonically similar tracks filled in by AudioMuse.`;
  }
  return `A popular-and-recent mix until your listening shapes your ${slot}. Sound filled in by AudioMuse.`;
}

function enabledSlots(settings) {
  const slots = TIME_SLOTS.filter((slot) => boolOr(settings[`enable${slot[0].toUpperCase()}${slot.slice(1)}`], true));
  if (boolOr(settings.enableRediscover, true)) slots.push("rediscover");
  return [...slots, ...extraSlotKeys(settings)];
}

async function generateSlot(settings, api, state, built, slot, size, cap, username, libMbids = null, marker = "") {
  let seeds = [];
  let mode = "fallback";
  let extra = null;
  if (slot === "rediscover") {
    const rediscovered = selectRediscover(built, numberOr(settings.rediscoverDays, 180), size);
    seeds = rediscovered.tracks;
    extra = { windowDays: rediscovered.windowDays, widened: rediscovered.widened };
    if (seeds.length) mode = "affinity";
  } else {
    const affinityReady = built.accepted >= numberOr(settings.minEventsForAffinity, 150);
    let ranked = affinityReady ? rankBySlot(built, slot, size) : [];
    mode = "affinity";
    if (!ranked.length) {
      // No evidence for this particular slot (or too little history overall):
      // fill honestly from popular-and-recent picks and say so.
      ranked = rankFallback(built, size);
      mode = "fallback";
    }
    seeds = ranked;
  }
  if (libMbids) {
    const beforeSeeds = seeds.length;
    seeds = seeds.filter((t) => libMbids.has(t.mbid));
    if (seeds.length !== beforeSeeds) log(`${slot}: excluded ${beforeSeeds - seeds.length} seed(s) not in the library`);
  }
  if (!seeds.length) {
    log(`${slot}: no candidates; leaving its playlist alone`);
    return;
  }
  const seedTracks = seeds.slice(0, SEEDS_PER_MIX).map((t) => ({
    mbid: t.mbid,
    title: t.title || "",
    artist: t.artist || "",
    album: t.album || "",
  }));
  const similar = await expandSeeds(settings, seedTracks);
  let mix = assembleMix(seedTracks, similar, size, cap);
  mix = padFromTotals(built, mix, size, cap);
  if (libMbids) {
    const beforeMix = mix.length;
    mix = mix.filter((t) => libMbids.has(t.mbid));
    if (mix.length !== beforeMix) log(`${slot}: excluded ${beforeMix - mix.length} track(s) not resolvable in the library`);
  }
  if (!mix.length) {
    log(`${slot}: selection came up empty; leaving its playlist alone`);
    return;
  }
  const songIds = mix.map((t) => `song:recording:${t.mbid}`);
  const kind = slot === "rediscover" ? "rediscover" : "timeofday";
  const name = SLOT_NAMES[slot];
  const comment = makeDescription(humanSentence(slot, mode, extra), {
    kind,
    slot,
    date: localDate(),
    mode,
    count: mix.length,
  }, navibeatOn(settings), marker);
  await writeMix(settings, api, state, { name, kind, slot, comment, songIds, label: slot, mode, username });
  if (state.lastError && state.lastError.slot === slot) state.lastError = null;
}

// Shared create/refresh writer for every family: find by name + nb1
// kind/slot, refresh contents when found, else resilient-create + describe.
// The caller wraps this in a per-slot try/catch — one bad slot must never
// abort the rest.
async function writeMix(settings, api, state, opts) {
  const { name, kind, slot, comment, songIds, label, mode, username } = opts;
  const found = await findMix(settings, api, name, kind, slot, username);
  if (!found.ok) throw new Error(found.error);
  if (found.collision) log(`${name}: name is taken by a non-mix playlist; creating a separate one`);
  if (found.playlist) {
    const updated = await updateMixContents(settings, api, found.playlist, comment, songIds);
    if (!updated.ok) throw new Error(updated.error);
    state.slots[label] = { playlistId: found.playlist.id, date: localDate(), mode, count: songIds.length, generatedAt: Date.now() };
    log(`${label} mix refreshed: ${songIds.length} tracks (${mode})${updated.unchanged ? ", unchanged" : ""}`);
    return;
  }
  const created = await createMixResilient(settings, api, name, songIds, label);
  if (!created.ok) throw new Error(created.error);
  const described = await subsonicCall(settings, api, "updatePlaylist", { playlistId: created.id, comment });
  if (!described.ok) throw new Error(described.error);
  const count = Math.max(0, songIds.length - (created.excluded || 0));
  state.slots[label] = { playlistId: created.id, date: localDate(), mode, count, generatedAt: Date.now() };
  log(`${label} mix created: ${count} tracks (${mode})${created.excluded ? `, ${created.excluded} excluded (not resolvable in the library)` : ""}`);
}

// The extended families (v0.6.0): navibeat's remaining mix set, each built
// from the data Aurral actually exposes — the play-history histogram, the
// library sweep rows, and the queue's favorite/sort/genre filters. Selections
// are navibeat-faithful (scored + capped, no AudioMuse padding), gated by
// navibeat's MinMixSize: a thinner selection is not written.
async function generateExtraSlot(settings, api, state, built, events, libRows, slotKey, size, cap, username, libMbids, marker = "") {
  const found = familyForKey(slotKey);
  if (!found) return;
  const { fam, n } = found;
  // Numbered families carry the index in the display name ("Daily Mix 2" is
  // a stable identity); singles and Wrapped take their own naming below.
  let name = fam.count ? `${fam.name} ${n}` : fam.name;
  let kind = fam.kind;
  let slot = fam.key;
  let mode = "fallback";
  let subject = "";
  let selection = [];
  let queryError = "";

  if (fam.key === "onrepeat") {
    selection = buildOnRepeat(built, size, cap);
  } else if (fam.key === "essentials") {
    selection = buildEssentials(built, size, cap);
  } else if (fam.key === "discovery") {
    selection = buildDiscovery(built, size, cap);
  } else if (fam.key === "wrapped") {
    const year = yearInZone(Date.now());
    selection = buildWrapped(built, events, year, size, cap);
    slot = String(year);
    name = `Wrapped ${year}`;
    mode = "affinity"; // navibeat: built entirely from observed listening
    subject = String(year);
  } else if (fam.key === "neverplayed") {
    selection = buildNeverPlayed(libRows, built, localDate(), size, cap);
  } else if (fam.key === "loved") {
    const res = await buildLoved(api, size, cap);
    selection = res.items;
    queryError = res.error;
  } else if (fam.key === "newmusic") {
    const res = await buildNewMusic(api, built, size, cap);
    selection = res.items;
    queryError = res.error;
  } else if (fam.key === "artistradio" || fam.key === "dailymix") {
    const anchors = topArtists(built, libRows, fam.count);
    if (!anchors.length) {
      log(`${slotKey}: no owned artists with plays yet; not written`);
      return;
    }
    const anchorKey = anchors[(n - 1) % anchors.length];
    subject = displayArtist(libRows, anchorKey);
    const tracks = artistTracks(libRows, anchorKey);
    const scored = tracks.map((t) => {
      const tot = built.totals.get(t.mbid);
      return { ...t, score: ((tot && tot.count) || 0) + (fam.key === "dailymix" ? 20 : 0) };
    });
    if (fam.key === "artistradio") {
      // Single-artist shelf: the artist cap would throttle the subject.
      selection = takeCapped(scored, size, 0);
    } else {
      // navibeat widens daily mixes via shared genres; per-track genre is
      // not exposed to plugins, so this is the anchor plus popular-and-
      // recent padding — the sentence says so.
      selection = padFromTotals(built, takeCapped(scored, size, 0), size, cap);
    }
  } else if (fam.key === "genreradio") {
    const page = await fetchGenrePage(api);
    if (page.error) {
      log(`${slotKey}: ${page.error}; leaving its playlist alone`);
      return;
    }
    if (n > page.genres.length) {
      log(`${slotKey}: only ${page.genres.length} genre(s) in the library; not written`);
      return;
    }
    subject = page.genres[n - 1].name;
    const res = await buildGenreRadio(api, subject, built, size, cap);
    selection = res.items;
    queryError = res.error;
  }

  if (queryError) {
    log(`${slotKey}: ${queryError}; leaving its playlist alone`);
    return;
  }
  if (libMbids) {
    const before = selection.length;
    selection = selection.filter((t) => libMbids.has(t.mbid));
    if (selection.length !== before) log(`${slotKey}: excluded ${before - selection.length} track(s) not in the library`);
  }
  const minSize = Math.min(MIN_MIX_SIZE, size);
  if (selection.length < minSize) {
    log(`${slotKey}: selection of ${selection.length} is below the minimum mix size (${minSize}); not written`);
    return;
  }
  const songIds = selection.map((t) => `song:recording:${t.mbid}`);
  const comment = makeDescription(extraSentence(fam, subject), { kind, slot, date: localDate(), mode, count: selection.length }, navibeatOn(settings), marker);
  await writeMix(settings, api, state, { name, kind, slot, comment, songIds, label: slotKey, mode, username });
  if (state.lastError && state.lastError.slot === slotKey) state.lastError = null;
}

async function generateDue(settings, api, state, username, { forceSlots = null, force = false, dataFolder = "", descMarker = "" } = {}) {
  const size = Math.max(5, numberOr(settings.mixSize, 30));
  const cap = Math.max(1, numberOr(settings.maxPerArtist, 3));
  const enabled = new Set(forceSlots || enabledSlots(settings));
  const today = localDate();

  // Cheap pass first: an idle tick must not page through the whole history.
  // A slot is due when its date is not today, when forced, or when its
  // playlist is gone from the server (deleted by hand — state alone would
  // happily skip it until tomorrow).
  let knownIds = null;
  if (!force) {
    const listed = await subsonicCall(settings, api, "getPlaylists");
    if (listed.ok) {
      knownIds = new Set(
        playlistArray(listed.data.playlists && listed.data.playlists.playlist)
          .filter((pl) => !normalizeKey(username) || normalizeKey(pl && pl.owner) === normalizeKey(username))
          .map((pl) => normPid(pl && pl.id)),
      );
    }
  }
  const due = [];
  for (const slot of allSlotKeys(settings)) {
    if (!enabled.has(slot)) continue;
    if (force) { due.push(slot); continue; }
    const existing = state.slots[slot];
    if (existing && existing.playlistId && existing.date === today) {
      if (!knownIds || knownIds.has(normPid(existing.playlistId))) continue;
      log(`${slot}: playlist is gone from the server; recreating`);
    }
    due.push(slot);
  }
  if (!due.length) return;

  const userKey = normalizeText(settings.aurralApiKey);
  const history = await loadHistory(api, Math.max(1, numberOr(settings.historyDays, 180)), userKey);
  const built = buildHistogram(history.events);
  state.history = { events: built.accepted, skippedNoMbid: built.skippedNoMbid, pages: history.pages, at: Date.now() };
  if (built.skippedNoMbid) log(`history: ${built.skippedNoMbid} events skipped (no recording MBID)`);
  const lib = dataFolder ? await loadLibraryMbids(api, dataFolder) : { mbids: null, rows: [], error: "" };
  const libMbids = lib.mbids;
  const libRows = lib.rows || [];
  // Record the filter state so Test can report whether the resolvability
  // filter was actually active when the slots last ran (and why not, if not).
  state.libraryFilter = libMbids
    ? { on: true, count: libMbids.size, at: Date.now() }
    : { on: false, error: lib.error, at: Date.now() };
  if (due.length) log(`tick: ${due.length} of ${allSlotKeys(settings).length} enabled slot(s) due`);
  // Pass marker: enrolled users' settings clones carry __familyAuth and get
  // "personal"; the global pass supplies descMarker only while family mode
  // is in play (zero enrolled = no marker anywhere).
  const passMarker = settings.__familyAuth ? PERSONAL_MARKER : normalizeText(descMarker);
  for (const slot of due) {
    try {
      if (CORE_SLOTS.includes(slot)) {
        await generateSlot(settings, api, state, built, slot, size, cap, username, libMbids, passMarker);
      } else {
        await generateExtraSlot(settings, api, state, built, history.events, libRows, slot, size, cap, username, libMbids, passMarker);
      }
    } catch (error) {
      const message = String((error && error.message) || error);
      log(`${slot}: generation failed: ${message}`);
      // One bad slot must not abort the rest: Aurral's createSubsonicPlaylist
      // is all-or-nothing — a single unresolvable song id fails the whole call
      // and deletes the playlist it just made.
      state.lastError = { slot, message, at: Date.now() };
    }
  }
}

// ------------------------------------------------- radio capability (v0.8.0)
//
// Consolidated from the standalone "audiomuse" plugin (Sonic Radio v0.1.1):
// song radio powered by AudioMuse sonic analysis. It shares the mixes'
// settings (audioMuseUrl / apiToken / serverName) and the amCall client, and
// keeps its own state files (mapping.json, mapping.partial.json,
// similar-cache.json) so neither capability disturbs the other's cache.
//
// Flow: a scheduled sweep pages /library/tracks/queue into mapping.json
// (id -> {mbid,title,artist,album}); on radio, the seed's recording MBID
// becomes Aurral's Subsonic song id ("song:recording:<mbid>") — exactly the
// item id AudioMuse stored — and /api/similar_tracks rows are parsed back to
// numeric Library ids. Tracks without an MBID match by unique
// title/artist/album and are skipped when ambiguous. Budget: Aurral gives
// radio 2.5 s soft (native fallback after) and counts >10 s as broken; the
// path runs against a 2.3 s deadline, and late answers are cached in the
// background so repeat radio on the same seed is instant. Null = "Aurral,
// play your own radio" — the designed answer when the plugin cannot.

let radioState = null;
let radioStateAt = 0;

function metaKey(title, artist, album) {
  return `${normalizeKey(title)}\u0000${normalizeKey(artist)}\u0000${normalizeKey(album)}`;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value));
  await rename(tmp, file);
}

// { cache: {builtAt, tracks}, maps: {byId, byMbid, byMeta}, similar: {} }
function buildRadioMaps(cache) {
  const byId = new Map();
  const byMbid = new Map();
  const byMeta = new Map();
  for (const [id, rec] of Object.entries(cache.tracks || {})) {
    byId.set(String(id), rec);
    if (rec.mbid) {
      const key = normalizeKey(rec.mbid);
      if (!byMbid.has(key)) byMbid.set(key, String(id));
    }
    const key = metaKey(rec.title, rec.artist, rec.album);
    if (!byMeta.has(key)) byMeta.set(key, []);
    byMeta.get(key).push(String(id));
  }
  return { byId, byMbid, byMeta };
}

async function loadRadioState(dataFolder) {
  await mkdir(dataFolder, { recursive: true });
  let mapping = await readJson(path.join(dataFolder, RADIO_MAPPING_FILE), null);
  let partial = false;
  if (!mapping || !mapping.tracks) {
    mapping = await readJson(path.join(dataFolder, RADIO_MAPPING_PARTIAL_FILE), null);
    partial = Boolean(mapping && mapping.tracks);
  }
  if (!mapping || !mapping.tracks) mapping = { builtAt: 0, tracks: {} };
  const similar = (await readJson(path.join(dataFolder, RADIO_SIMILAR_FILE), {})) || {};
  const maps = buildRadioMaps(mapping);
  return { cache: mapping, maps, similar, dataFolder, partial };
}

async function getRadioState(dataFolder, { force = false } = {}) {
  const now = Date.now();
  if (!force && radioState && radioState.dataFolder === dataFolder && now - radioStateAt < RADIO_STATE_RELOAD_MS) {
    return radioState;
  }
  radioState = await loadRadioState(dataFolder);
  radioStateAt = now;
  return radioState;
}

async function radioSweepLibrary(target, api) {
  const tracks = {};
  let offset = 0;
  let pages = 0;
  let total = 0;
  while (pages < RADIO_SWEEP_MAX_PAGES) {
    const response = await fetch(`${api.url}/library/tracks/queue`, {
      method: "POST",
      headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
      body: JSON.stringify({ limit: RADIO_SWEEP_PAGE_SIZE, offset }),
    });
    if (!response.ok) {
      throw new Error(`Aurral API answered ${response.status} on /library/tracks/queue`);
    }
    const body = await response.json();
    const rows = Array.isArray(body.tracks) ? body.tracks : [];
    for (const row of rows) {
      const id = row.libraryTrackId ?? Number(row.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      tracks[String(id)] = {
        mbid: normalizeText(row.trackMbid) || null,
        title: normalizeText(row.title),
        artist: normalizeText(row.artist),
        album: normalizeText(row.album),
      };
      total += 1;
    }
    pages += 1;
    if (!body.hasMore || rows.length === 0) break;
    offset += RADIO_SWEEP_PAGE_SIZE;
    if (pages % 100 === 0) {
      // Partial writes go to a side file so an interrupted sweep never
      // replaces a good complete cache.
      await writeJsonAtomic(
        path.join(target.dataFolder, RADIO_MAPPING_PARTIAL_FILE),
        { builtAt: Date.now(), tracks },
      );
      log(`radio sweep progress: ${total} tracks`);
    }
  }
  if (total === 0 && Object.keys(target.cache.tracks || {}).length > 0) {
    throw new Error("Sweep returned no tracks; keeping the previous mapping cache");
  }
  const cache = { builtAt: Date.now(), tracks };
  await writeJsonAtomic(path.join(target.dataFolder, RADIO_MAPPING_FILE), cache);
  try {
    await unlink(path.join(target.dataFolder, RADIO_MAPPING_PARTIAL_FILE));
  } catch {
    /* partial file may not exist; fine */
  }
  // Refresh in-memory state so a radio call right after the sweep is fast.
  target.cache = cache;
  target.maps = buildRadioMaps(cache);
  target.partial = false;
  radioStateAt = Date.now();
  log(`radio sweep done: ${total} tracks in ${pages} pages`);
  return total;
}

function cacheRadioSimilar(target, seedId, rows) {
  target.similar[seedId] = { at: Date.now(), rows };
  const keys = Object.keys(target.similar);
  if (keys.length > RADIO_SIMILAR_MAX_ENTRIES) {
    keys.sort((a, b) => (target.similar[a].at || 0) - (target.similar[b].at || 0));
    for (const key of keys.slice(0, keys.length - RADIO_SIMILAR_MAX_ENTRIES + 500)) {
      delete target.similar[key];
    }
  }
  writeJsonAtomic(path.join(target.dataFolder, RADIO_SIMILAR_FILE), target.similar).catch(() => {});
}

// Best-effort late answer: the radio call already missed Aurral's budget,
// but caching the result makes the NEXT radio on this seed instant.
function backgroundRadioSimilar(settings, rec, seedId, n, target) {
  if (!rec.mbid && !(rec.title && rec.artist)) return;
  const params = rec.mbid
    ? { n, item_id: `song:recording:${normalizeText(rec.mbid)}` }
    : { n, title: rec.title, artist: rec.artist };
  amCall(settings, "/api/similar_tracks", params, {
    timeoutMs: RADIO_BACKGROUND_TIMEOUT_MS,
  })
    .then((result) => {
      if (result.status === 200 && Array.isArray(result.data) && result.data.length > 0) {
        cacheRadioSimilar(target, seedId, result.data);
        log(`radio: cached late similar_tracks answer for seed ${seedId} (${result.data.length} rows)`);
      }
    })
    .catch(() => {});
}

async function fetchRadioSimilarRows(settings, rec, seedId, want, deadline, target) {
  const n = Math.min(MAX_RADIO_TRACKS, want * 3 + 25);
  const attempts = [];
  if (rec.mbid) attempts.push({ item_id: `song:recording:${normalizeText(rec.mbid)}`, n });
  if (rec.title && rec.artist) attempts.push({ title: rec.title, artist: rec.artist, n });
  if (attempts.length === 0) return null;

  let rows = null;
  let timedOut = false;
  for (const params of attempts) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) {
      timedOut = true;
      break;
    }
    const result = await amCall(settings, "/api/similar_tracks", params, {
      timeoutMs: remaining,
    });
    if (result.status === 0) {
      timedOut = true;
      break;
    }
    if (result.status === 200 && Array.isArray(result.data) && result.data.length > 0) {
      rows = result.data;
      break;
    }
    if (result.status !== 200) {
      log(`radio: similar_tracks(${Object.keys(params).filter((k) => k !== "n").join("+")}) answered ${result.status}`);
    }
    // 200-with-empty or error: try the next attempt (e.g. unknown item_id).
  }

  if (rows) {
    cacheRadioSimilar(target, seedId, rows);
    return rows;
  }
  if (timedOut) backgroundRadioSimilar(settings, rec, seedId, n, target);
  return null;
}

function mapRadioRowsToTrackIds(rows, seedId, rec, want, maps) {
  const ids = [];
  const seen = new Set([String(seedId)]);
  const seedMbid = rec.mbid ? normalizeKey(rec.mbid) : null;
  for (const row of rows) {
    if (ids.length >= want) break;
    const songId = normalizeText(row && row.item_id);
    if (!songId) continue;
    let numericId = null;
    const mbid = recordingMbidFromSongId(songId);
    if (mbid) {
      if (mbid === seedMbid) continue; // the seed's own recording
      numericId = maps.byMbid.get(mbid) || null;
    }
    if (!numericId) {
      const candidates = maps.byMeta.get(metaKey(row.title, row.author, row.album));
      if (candidates && candidates.length === 1) numericId = candidates[0];
    }
    if (!numericId) continue;
    if (seen.has(numericId)) continue;
    const numeric = Number(numericId);
    if (!Number.isInteger(numeric) || numeric <= 0) continue;
    seen.add(numericId);
    ids.push(numeric);
  }
  return ids;
}

// The tick's radio half: verify AudioMuse, keep the mapping cache fresh.
// Throws are caught by scheduled() and logged — generation is the tick's
// primary job, and radio degrades to native picks on a stale cache.
async function radioMaintenance(settings, api, dataFolder) {
  const health = await amCall(settings, "/api/health", {}, { timeoutMs: 5000 });
  if (health.status !== 200) {
    throw new Error(`AudioMuse health check answered ${health.status || health.error}`);
  }
  const servers = await amCall(settings, "/api/servers", {}, { timeoutMs: 5000 });
  if (servers.status === 401 || servers.status === 403) throw new Error("AudioMuse rejected the API token.");
  const target = await getRadioState(dataFolder, { force: true });
  const age = Date.now() - (target.cache.builtAt || 0);
  if (!target.partial && age < RADIO_SWEEP_SKIP_MS) return;
  await radioSweepLibrary(target, api);
}

// ----------------------------------------------------------------- exports

export default {
  // flowSource — plugin-api.md "Flow sources": when a flow's mix gives plugins
  // a share, Aurral calls this with { settings, api, dataFolder, user, count,
  // artists } — artists being up to 10 seed names — and expects { trackIds }
  // of numeric Library ids in play order (max 500), or null to leave the
  // share to Aurral's other sources. Hard budget 10 s (radio-style); we keep
  // an internal deadline, answer partial, and never throw.
  async flowSource(input) {
    const { settings = {}, api, dataFolder } = input || {};
    const want = Math.min(Math.max(numberOr(input && input.count, 0), 0), 500);
    const seeds = (Array.isArray(input && input.artists) ? input.artists : [])
      .map(normalizeText)
      .filter(Boolean)
      .slice(0, 10);
    if (!want || !seeds.length) return null;
    if (!normalizeText(settings.audioMuseUrl) || !normalizeText(settings.apiToken)) {
      log("flowSource: AudioMuse URL or API token is not set — leaving the share to Aurral");
      return null;
    }
    if (!api || !api.url || !api.key) {
      log("flowSource: no Aurral API access — cannot map MBIDs to Library ids; leaving the share to Aurral");
      return null;
    }
    const deadline = Date.now() + FLOW_BUDGET_MS;
    const remaining = () => Math.max(0, deadline - Date.now());
    try {
      // 1. Library map: recording MBID -> numeric Library track id. The
      //    scheduled tick keeps this cache warm; the deadline keeps a cold
      //    sweep inside the flow budget (a partial map still yields valid ids).
      const lib = await loadLibraryMbids(api, dataFolder, {
        deadlineMs: Math.max(0, Math.min(remaining() - 1500, 6000)),
      });
      const idByMbid = lib && lib.idByMbid;
      if (!idByMbid || !Object.keys(idByMbid).length) {
        log(`flowSource: no MBID->id map (${(lib && lib.error) || "empty library"}) — leaving the share to Aurral`);
        return null;
      }
      // 2. Expand the seeds into similar artists (AudioMuse), deduped against
      //    the seeds themselves and across seeds. Pool order keeps AudioMuse's
      //    ranking — closest to each seed first.
      const seedKeys = new Set(seeds.map(normalizeKey));
      const pools = [];
      const poolKeys = new Set();
      const poolCap = Math.max(want * 2, 10);
      for (const seed of seeds) {
        if (pools.length >= poolCap || remaining() <= 800) break;
        const sim = await amCall(settings, "/api/similar_artists", { artist: seed, n: SIMILAR_PER_SEED },
          { timeoutMs: Math.min(FLOW_CALL_TIMEOUT_MS, remaining()) });
        if (sim.status !== 200 || !Array.isArray(sim.data)) {
          log(`flowSource: similar_artists for "${seed}" answered ${sim.status || sim.error}`);
          continue;
        }
        for (const row of sim.data) {
          const name = normalizeText(row && row.artist);
          const key = normalizeKey(name);
          if (!name || seedKeys.has(key) || poolKeys.has(key)) continue;
          poolKeys.add(key);
          pools.push({ artist: name, id: 0 });
        }
      }
      if (!pools.length) {
        log("flowSource: AudioMuse named no similar artists — leaving the share to Aurral");
        return null;
      }
      // 3. One track per similar artist — the core flow drops a second track
      //    from the same artist anyway — taking the first candidate whose
      //    recording MBID maps into the Library. Both item_id forms parse
      //    (song:recording:<mbid> and album-song:<n>:recording:<mbid>).
      const trackIds = [];
      for (const pool of pools) {
        if (trackIds.length >= want || remaining() <= 400) break;
        const res = await amCall(settings, "/api/search_tracks", { artist: pool.artist, n: SEARCH_N_PER_ARTIST },
          { timeoutMs: Math.min(FLOW_CALL_TIMEOUT_MS, remaining()) });
        if (res.status !== 200 || !Array.isArray(res.data)) continue;
        for (const row of res.data) {
          const mbid = recordingMbidFromSongId(row && row.item_id);
          const id = mbid ? idByMbid[mbid] : 0;
          if (Number.isInteger(id) && id > 0) {
            pool.id = id;
            trackIds.push(id);
            break;
          }
        }
      }
      if (!trackIds.length) {
        log("flowSource: no similar-artist track resolved in the Library — leaving the share to Aurral");
        return null;
      }
      log(`flowSource: ${trackIds.length} id(s) from ${pools.filter((p) => p.id).length} similar artist(s), ${seeds.length} seed(s)`);
      return { trackIds };
    } catch (error) {
      log(`flowSource failed (${String((error && error.message) || error)}) — leaving the share to Aurral`);
      return null;
    }
  },

  // radio — Aurral's song-radio hook (plugin-api.md "Radio"): starting radio
  // from one Library song, Aurral asks radio-capable plugins to pick the
  // queue. {user, seed: {trackId}, count} in; {trackIds} (<=500, play order)
  // or null out. 2.5 s soft budget, 10 s hard — the 2.3 s deadline and the
  // late-answer cache live in fetchRadioSimilarRows. Null = native radio.
  async radio(input) {
    const { settings, seed, count, dataFolder } = input;
    const seedId = String((seed && seed.trackId) ?? "");
    if (!seedId) return null;
    const want = Math.max(1, Math.min(MAX_RADIO_TRACKS, Math.trunc(Number(count)) || 25));

    const target = await getRadioState(dataFolder);
    const rec = target.maps.byId.get(seedId);
    if (!rec) {
      log(`radio: track ${seedId} is not in the mapping cache yet; leaving radio to Aurral`);
      return null;
    }

    let rows = null;
    const cached = target.similar[seedId];
    if (cached && Array.isArray(cached.rows) && Date.now() - (cached.at || 0) < RADIO_SIMILAR_TTL_MS) {
      rows = cached.rows;
    }
    if (!rows) {
      rows = await fetchRadioSimilarRows(settings, rec, seedId, want, Date.now() + RADIO_SOFT_BUDGET_MS, target);
    }
    if (!rows || rows.length === 0) return null;

    const ids = mapRadioRowsToTrackIds(rows, seedId, rec, want, target.maps);
    if (ids.length === 0) {
      log(`radio: got ${rows.length} similar rows for seed ${seedId} but none mapped to Library ids`);
      return null;
    }
    return { trackIds: ids };
  },

  async test(input) {
    const { settings, api, dataFolder } = input;
    const base = normalizeText(settings.audioMuseUrl).replace(/\/+$/, "");
    if (!base) throw new Error("AudioMuse URL is not set.");

    const health = await amCall(settings, "/api/health", {}, { timeoutMs: 8000 });
    if (health.status === 401 || health.status === 403) {
      throw new Error(
        "AudioMuse rejected the API token. Set one under Administration > Setup Wizard > Authentication (API_TOKEN), restart AudioMuse, then paste it here.",
      );
    }
    if (health.status !== 200) {
      throw new Error(`AudioMuse at ${base} did not answer /api/health (${health.status || health.error}).`);
    }
    let message = `AudioMuse reachable at ${base}.`;

    const servers = await amCall(settings, "/api/servers", {}, { timeoutMs: 8000 });
    if (servers.status === 401 || servers.status === 403) {
      throw new Error("AudioMuse rejected the API token. Set one under Administration > Setup Wizard > Authentication.");
    }
    if (servers.status === 200) {
      const list = playlistArray(servers.data && servers.data.servers);
      const names = list.map((s) => normalizeText(s && s.name)).filter(Boolean);
      if (names.length) message += ` Music servers: ${names.join(", ")}.`;
      const wanted = normalizeText(settings.serverName);
      if (wanted && names.length && !names.includes(wanted)) {
        throw new Error(`No AudioMuse server named "${wanted}" (known: ${names.join(", ")}).`);
      }
    }

    const username = usernameOf(settings);
    const listed = await subsonicCall(settings, api, "getPlaylists", {}, { timeoutMs: 8000 });
    if (!listed.ok) {
      const hint = /protocol version/i.test(listed.error || "")
        ? "Protocol version mismatch — unexpected; report this."
        : "Check the Subsonic username and password in plugin settings.";
      throw new Error(`${listed.error}. ${hint}`);
    }
    const visible = playlistArray(listed.data.playlists && listed.data.playlists.playlist);
    message += ` Aurral Subsonic OK as ${username} (${visible.length} playlists visible).`;

    const history = await aurralGet(api, "/play-events", { limit: 1, offset: 0 }, normalizeText(settings.aurralApiKey));
    if (!history.ok) throw new Error(`Play history unavailable (${history.error}). The API key must be your own account's key, so the history the mixes learn from is yours.`);
    message += " Play history reachable.";

    const state = await loadState(dataFolder);
    // The slot line must stay small even with 23 enabled slots: a generated
    // count plus a truncated not-yet list. Per-slot detail lives in state
    // and the docker logs.
    const slotKeys = enabledSlots(settings);
    let generatedCount = 0;
    const notYet = [];
    for (const key of slotKeys) {
      const entry = state.slots[key];
      if (entry && entry.playlistId) generatedCount += 1;
      else notYet.push(key);
    }
    const notYetText = notYet.length > 6
      ? `${notYet.slice(0, 6).join(", ")} +${notYet.length - 6} more`
      : notYet.join(", ");
    // Aurral validates the test result against messageResult (pluginService.ts):
    // message must be <= 500 chars. Pack the diagnostic tail by priority into
    // what the fixed head leaves, then hard-cap so Test can never be rejected.
    let filterLine = "";
    if (state.libraryFilter && state.libraryFilter.on) {
      filterLine = ` Library filter: ${state.libraryFilter.count} MBIDs${state.libraryFilter.at ? ` (${agoText(Date.now() - state.libraryFilter.at)} ago)` : ""}.`;
    } else if (state.libraryFilter) {
      filterLine = ` Library filter: OFF${state.libraryFilter.error ? ` (${truncateText(state.libraryFilter.error, 50)})` : ""}${state.libraryFilter.at ? ` (${agoText(Date.now() - state.libraryFilter.at)} ago)` : ""}.`;
    }
    // Radio diagnostics (consolidated capability): mapping-cache size plus a
    // live dry run on one cached track, folded into the same 500-char budget.
    const radioSt = await loadRadioState(dataFolder);
    const radioTotal = Object.keys(radioSt.cache.tracks || {}).length;
    const radioLine = radioTotal
      ? ` Radio mapping: ${radioTotal} tracks${radioSt.cache.builtAt ? ` (${agoText(Date.now() - radioSt.cache.builtAt)} ago)` : ""}.`
      : " Radio mapping: empty — the first sweep lands within 15 minutes of enabling.";
    let dryLine = "";
    const radioSample = radioTotal
      ? Object.entries(radioSt.cache.tracks).find(([, rec]) => rec.mbid && rec.title && rec.artist)
      : null;
    if (radioSample) {
      const [radioSampleId, radioRec] = radioSample;
      const dry = await amCall(
        settings,
        "/api/similar_tracks",
        { n: 5, item_id: `song:recording:${normalizeText(radioRec.mbid)}` },
        { timeoutMs: 8000 },
      );
      if (dry.status === 200 && Array.isArray(dry.data)) {
        let mapped = 0;
        for (const row of dry.data) {
          const mbid = recordingMbidFromSongId(normalizeText(row && row.item_id));
          if (mbid && radioSt.maps.byMbid.has(mbid)) mapped += 1;
        }
        dryLine = ` Radio dry run (track ${radioSampleId}): ${dry.data.length} similar, ${mapped} mapped.`;
        if (dry.data.length > 0 && mapped === 0) {
          dryLine += " Nothing mapped — check the server name and that AudioMuse finished analyzing.";
        }
        if (dry.data.length === 0) {
          dryLine += " Index empty — radio stays native until an analysis run completes.";
        }
      } else {
        dryLine = ` Radio dry run: AudioMuse answered ${dry.status || dry.error}; title/artist fallback will be used.`;
      }
    } else if (radioTotal) {
      dryLine = " No cached track has a recording MBID yet; radio leans on title/artist matching.";
    }

    const enrollStore = await loadEnrollments(dataFolder);
    const enrolledList = Object.values(enrollStore.users || {});
    let familyLine = "";
    if (enrolledList.length) {
      const withPicks = enrolledList.filter((rec) => Array.isArray(rec && rec.families)).length;
      familyLine = ` Family: ${enrolledList.length} enrolled (${withPicks} with own picks).`;
      const errored = enrolledList.filter((rec) => rec && rec.lastError && rec.lastError.message);
      if (errored.length) familyLine += ` Last-run errors: ${errored.length}.`;
      const globalKey = normalizeKey(username);
      if (enrolledList.some((rec) => rec && normalizeKey(rec.username) === globalKey)) {
        familyLine += " Configured account is enrolled; the global pass stays idle.";
      }
    }

    const parts = [
      [1, notYet.length
        ? ` Slots: ${generatedCount}/${slotKeys.length} generated; not yet: ${notYetText}.`
        : ` Slots: ${generatedCount}/${slotKeys.length} generated.`],
      [1, state.lastError ? ` Last slot error${state.lastError.at ? ` (${agoText(Date.now() - state.lastError.at)} ago)` : ""}: ${state.lastError.slot}: ${truncateText(state.lastError.message, 80)}.` : ""],
      [1, filterLine],
      [2, familyLine],
      [2, !navibeatOn(settings)
        ? " NaviBeat compatibility off: ordinary Aurral playlists, no control mailbox."
        : (state.control && state.control.playlistId ? " Control playlist exists (NaviBeat re-roll works)." : "")],
      [2, radioLine],
      [3, dryLine],
      [3, state.history ? ` Last history read: ${state.history.events} plays, ${state.history.skippedNoMbid} skipped without MBID.` : ""],
    ];
    let out = message;
    for (const [prio, text] of parts) {
      if (!text) continue;
      if (out.length + text.length > 480 && prio > 1) continue;
      out += text;
    }
    if (out.length > 495) out = `${out.slice(0, 492)}...`;
    return { message: out };
  },

  async scheduled(input) {
    const { settings, api, dataFolder } = input;
    const state = await loadState(dataFolder);
    activeZone = zoneFormatter(normalizeText(settings.timeZone));

    // One identity for the whole tick: playlist writes authenticate with the
    // configured Subsonic credentials, and every ownership check compares
    // against that username. Play history uses the personal API key.
    const username = usernameOf(settings);

    // Mode-change safety: the compatibility toggle must take effect the day
    // it is flipped, not at the next midnight. When the recorded mode
    // differs from the setting, one forced regeneration pass rewrites
    // today's playlists. Selection is deterministic, so the flip changes
    // description format only — never the tracks, never duplicate playlists.
    const navibeat = navibeatOn(settings);
    // undefined = the state file predates the toggle: force one normalization
    // pass so the recorded mode always matches what the playlists carry. For
    // ON that pass is a content no-op (identical descriptions); for a pre-set
    // OFF it plainifies immediately instead of waiting for tomorrow.
    const modeChanged = state.navibeatMode !== navibeat;
    if (modeChanged && state.navibeatMode !== undefined) {
      log(`NaviBeat compatibility ${state.navibeatMode ? "on" : "off"} -> ${navibeat ? "on" : "off"}: rewriting today's playlists to match`);
    }
    // Description-marker upgrade (v1.1.5): one forced rewrite pass so every
    // existing playlist says "family shared" or "personal" from the first
    // tick after the update, not at tomorrow's due date.
    const markerChanged = state.descMarker !== DESC_MARKER_VERSION;
    if (markerChanged && state.descMarker !== undefined) {
      log(`description markers: rewriting today's playlists so each mix says which kind of shelf it is`);
    }

    // Family mode: when users have enrolled, each gets their own pass —
    // credentials, playlist picks, mailbox, and generation state per user.
    // The global pass below runs only when the configured account is NOT
    // among the enrolled (its mixes would otherwise be written twice).
    const enrollStore = await loadEnrollments(dataFolder);
    const familyState = await loadFamilyState(dataFolder);
    const enrolled = Object.entries(enrollStore.users).sort(([idA, recA], [idB, recB]) => {
      const numA = Number(idA);
      const numB = Number(idB);
      if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) return numA - numB;
      return normalizeText(recA && recA.username).localeCompare(normalizeText(recB && recB.username));
    });
    let coveredGlobal = false;
    if (enrolled.length) {
      const globalKey = normalizeKey(username);
      const tickStart = Date.now();
      for (let i = 0; i < enrolled.length; i += 1) {
        const [userId, rec] = enrolled[i];
        if (!rec || !normalizeText(rec.credential) || !normalizeText(rec.username)) {
          log(`family: enrollment ${userId} is incomplete; skipped`);
          continue;
        }
        if (Date.now() - tickStart > FAMILY_BUDGET_MS) {
          log(`family: run budget reached; ${enrolled.length - i} user(s) deferred to the next tick`);
          break;
        }
        if (globalKey && normalizeKey(rec.username) === globalKey) coveredGlobal = true;
        try {
          await runFamilyUser(settings, api, dataFolder, familyState, userId, rec, navibeat);
          rec.lastError = null;
          rec.lastRunAt = Date.now();
        } catch (error) {
          const message = String((error && error.message) || error);
          log(`family ${rec.username}: pass failed: ${message}`);
          rec.lastError = { message, at: Date.now() };
        }
        await saveFamilyState(dataFolder, familyState);
        await saveEnrollments(dataFolder, enrollStore);
      }
    }

    if (coveredGlobal) {
      log("family: the configured account is enrolled — the global pass stays idle (no duplicate generation)");
    } else {
      // Global pass marker: while family mode is in play the configured
      // account's mixes are the family's shared shelves; a single-account
      // install marks nothing.
      const globalMarker = enrolled.length ? FAMILY_SHARED_MARKER : "";
      // Mailbox first (NaviBeat compatibility on only): a re-roll command
      // forces regeneration, and the same-day check below then sees today's
      // date and skips. Plain mode never creates or polls the control list.
      if (navibeat) {
        try {
          const control = await ensureControl(settings, api, state, username);
          if (control.ok && control.playlist) {
            await pollMailbox(settings, api, control.playlist, async (slots) => {
              await generateDue(settings, api, state, username, { forceSlots: slots, force: true, dataFolder, descMarker: globalMarker });
              await saveState(dataFolder, state);
            });
          }
        } catch (error) {
          log(`mailbox pass failed: ${String((error && error.message) || error)}`);
        }
      }

      try {
        await generateDue(settings, api, state, username, { force: modeChanged || markerChanged, dataFolder, descMarker: globalMarker });
        // Record only on success: a failed pass leaves the mode unrecorded so
        // the next tick retries the forced rewrite instead of sleeping till tomorrow.
        state.navibeatMode = navibeat;
        state.descMarker = DESC_MARKER_VERSION;
      } catch (error) {
        log(`generation pass failed: ${String((error && error.message) || error)}`);
      }
    }
    // Radio maintenance (consolidated capability): keep the mapping cache
    // fresh so radio calls hit warm maps. Never thrown — a stale cache only
    // means radio leans on Aurral's native picks for one tick.
    try {
      await radioMaintenance(settings, api, dataFolder);
    } catch (error) {
      log(`radio maintenance failed: ${String((error && error.message) || error)}`);
    }
    await saveState(dataFolder, state);
  },

  // ------------------------------------------------------------ family mode
  //
  // Enrollment runs where the user already is: the Playlists page's Create
  // playlist menu (target "playlists"). Every click carries the host-verified
  // user — stored data binds to that id, never to anything self-typed. The
  // key prompt deliberately has NO suggest handler: suggestions would
  // round-trip typed text (the API key) to the plugin on every debounce;
  // family names are not sensitive, so "choosePlaylists" suggests.
  //
  // These actions need the host's action-input prompt channel (Aurral main
  // #2777, released after 3.4.0). On hosts without it the manifest's input
  // fields are stripped and a click runs the handler without typed text —
  // every handler answers that case with instructions instead of failing.
  actions: {
    async enroll(input) {
      try {
        const user = clickUser(input);
        const { settings = {}, api, dataFolder } = input || {};
        if (!user) {
          return { message: "Enrollment must be run by the user it enrolls — click it from your own account." };
        }
        if (!api || !api.url) return { message: "No Aurral API access — enrollment cannot run here." };
        const typedKey = normalizeText(input && input.input);
        if (!typedKey) {
          return { message: "No key entered. Your API key lives in Aurral Settings -> Profile (the API key row; rotate it there). Paste it here and run again." };
        }
        const username = normalizeText(user.username) || `user-${user.id}`;
        const hist = await aurralGet(api, "/play-events", { limit: 1, offset: 0 }, typedKey);
        if (!hist.ok) {
          return { message: `Key rejected for play history (${hist.error}). Copy it again from Settings -> Profile; rotate it there if in doubt.` };
        }
        const probeSettings = { ...settings, subsonicUsername: username };
        probeSettings.__familyAuth = typedKey;
        const sub = await subsonicCall(probeSettings, api, "getPlaylists", {}, { timeoutMs: 8000 });
        if (!sub.ok) {
          return { message: `Key works for history but Subsonic rejected it (${sub.error}). Playlist writes need Aurral 3.4.0+ (apiKeyAuthentication) — on older servers family enrollment cannot write.` };
        }
        const store = await loadEnrollments(dataFolder);
        const id = String(user.id);
        const prev = store.users[id];
        const now = Date.now();
        const prevEnrolled = prev && Number(prev.enrolledAt) > 0 ? prev.enrolledAt : now;
        const prevFamilies = prev && Array.isArray(prev.families) ? prev.families : null;
        const rec = {
          username,
          enrolledAt: prevEnrolled,
          updatedAt: now,
          families: prevFamilies,
          lastError: null,
          lastRunAt: null,
        };
        rec.credential = typedKey;
        store.users[id] = rec;
        await saveEnrollments(dataFolder, store);
        const pickNote = Array.isArray(prevFamilies)
          ? ` Your picks stand: ${prevFamilies.length ? prevFamilies.join(", ") : "none"}.`
          : ` Playlists follow the global toggles until you run "Choose my playlists".`;
        const amNote = !normalizeText(settings.audioMuseUrl) || !normalizeText(settings.apiToken)
          ? " Note: AudioMuse URL/token not set — generation stays idle until they are."
          : "";
        return { message: truncateText(`Enrolled as ${username}. Key validated (play history + Subsonic).${pickNote}${amNote}`, 495) };
      } catch (error) {
        return { message: `Enrollment failed: ${truncateText(String((error && error.message) || error), 300)}` };
      }
    },

    async choosePlaylists(input) {
      try {
        const user = clickUser(input);
        const { dataFolder } = input || {};
        if (!user) return { message: "Run this from your own account — the pick is stored against whoever clicks." };
        const store = await loadEnrollments(dataFolder);
        const id = String(user.id);
        const rec = store.users[id];
        if (!rec) {
          return { message: "You are not enrolled yet. Run \"Enroll my mixes\" first (Playlists page -> Create playlist menu)." };
        }
        const typed = normalizeText(input && input.input);
        if (PICKS_KEYWORDS.has(typed.toLowerCase()) || !typed) {
          return { message: picksSummary(rec) };
        }
        const { tokens, unknown } = parseFamilySelection(typed);
        rec.families = tokens;
        rec.updatedAt = Date.now();
        await saveEnrollments(dataFolder, store);
        let message = `Saved for ${normalizeText(rec.username) || id}: ${tokens.length ? tokens.join(", ") : "none"}.`;
        if (unknown.length) message += ` Ignored unknown: ${unknown.join(", ")}.`;
        message += tokens.length
          ? " Your next scheduled run generates exactly these."
          : " Nothing will generate for you until you pick families.";
        if (rec.lastError && rec.lastError.message) {
          message += ` Last run error: ${truncateText(rec.lastError.message, 100)}.`;
        }
        return { message: truncateText(message, 495) };
      } catch (error) {
        return { message: `Could not save picks: ${truncateText(String((error && error.message) || error), 300)}` };
      }
    },

    async unenroll(input) {
      try {
        const user = clickUser(input);
        const { dataFolder } = input || {};
        if (!user) return { message: "Run this from your own account." };
        const store = await loadEnrollments(dataFolder);
        const id = String(user.id);
        const rec = store.users[id];
        if (!rec) return { message: "You are not enrolled — nothing to remove." };
        const typed = normalizeText(input && input.input);
        if (typed.toUpperCase() !== "REMOVE") {
          return { message: "Type REMOVE (exactly, in caps) to confirm. Your playlists stay either way — removal only stops generation for you." };
        }
        const username = normalizeText(rec.username) || id;
        delete store.users[id];
        await saveEnrollments(dataFolder, store);
        return { message: `Removed your enrollment, ${username}. Your playlists stay; generation for you stops. Re-enroll anytime — your key works again immediately.` };
      } catch (error) {
        return { message: `Removal failed: ${truncateText(String((error && error.message) || error), 300)}` };
      }
    },

    // No input by design: one click answers with the current picks — the
    // prompt cannot pre-fill them, so this is the zero-typing path.
    async showPicks(input) {
      try {
        const user = clickUser(input);
        const { dataFolder } = input || {};
        if (!user) return { message: "Run this from your own account." };
        const store = await loadEnrollments(dataFolder);
        const rec = store.users[String(user.id)];
        if (!rec) {
          return { message: "You are not enrolled — the global toggles apply to you. Run \"Enroll my mixes\" to get your own." };
        }
        return { message: picksSummary(rec) };
      } catch (error) {
        return { message: `Could not read your picks: ${truncateText(String((error && error.message) || error), 300)}` };
      }
    },
  },

  suggest: {
    // Family names only — the key prompt has no suggest by design (see above).
    //
    // The host prompt REPLACES the whole input with the picked suggestion
    // (PluginActionPrompt.tsx: setText(suggestion)) and sends the FULL
    // debounced input as the query. Suggestions therefore answer with the
    // whole accumulated list — the tokens already typed, joined with the
    // candidate — so picking one appends instead of wiping. A trailing
    // partial word is completed in place; a glued word ("morningevening")
    // is split at its known-token prefix; a complete last token switches to
    // append mode (candidates = families not yet listed).
    choosePlaylists(input) {
      const raw = normalizeText(input && input.query);
      const words = raw.toLowerCase().split(/[,;\s]+/).filter(Boolean);
      if (!words.length) return [...FAMILY_TOKENS];
      const last = words[words.length - 1];
      const known = [];
      for (const w of words.slice(0, -1)) {
        if (FAMILY_TOKENS.includes(w) && !known.includes(w)) known.push(w);
      }
      let fragment = last;
      if (FAMILY_TOKENS.includes(last)) {
        if (!known.includes(last)) known.push(last);
        fragment = "";
      } else {
        for (const t of FAMILY_TOKENS) {
          if (last.length > t.length && last.startsWith(t)) {
            if (!known.includes(t)) known.push(t);
            fragment = last.slice(t.length);
            break;
          }
        }
      }
      const joined = (tokens) => tokens.join(", ");
      if (!fragment) {
        const candidates = FAMILY_TOKENS.filter((t) => !known.includes(t));
        return candidates.map((t) => joined([...known, t])).slice(0, 15);
      }
      const matches = FAMILY_TOKENS.filter((t) => t.includes(fragment));
      if (!matches.length) return known.length ? [] : [...FAMILY_TOKENS];
      return matches.map((m) => joined([...known, m])).slice(0, 15);
    },
  },
};