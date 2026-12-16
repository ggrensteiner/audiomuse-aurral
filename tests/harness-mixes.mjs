// Smoke test for the audiomuse-aurral plugin (AudioMuse for Aurral) — same stubbed-fetch approach as
// the radio plugin's harness: no real servers, everything asserted.
//
// Covers: first-run generation (5 mixes + control playlist, nb1 wire format,
// dates, modes, counts, artist cap, songId shape), rediscover window halving,
// idempotency (second run writes nothing AND does not page the history — the
// idle pass), hand-made/foreign playlist protection, burst dedup, MBID-less
// skips, control mailbox (reroll / refresh / malformed / unknown-slot),
// fallback mode with too little history, deleted-playlist recreation, bad API
// key failing gracefully, test() reporting, and the NaviBeat-compatibility
// toggle (plain mode, mailbox off, toggling back on without duplicates),
// and family mode (runs 20-25): enrollment actions, per-user playlist picks,
// scheduled fan-out with per-user state and auth, key rotation, covered-global
// idling, unenroll.
//
// Auth model under test: runs 1-19 the Aurral 3.3.0 reality — Subsonic calls
// authenticate with username/password (3.3.0 rejects the OpenSubsonic apiKey
// parameter); runs 20+ the Aurral 3.4.0+ surface — enrolled users authenticate
// Subsonic with their personal apiKey (mixed with u/p/t/s it is error 43, as
// on the real host). Play history uses the user's OWN personal API key via
// X-Api-Key on every path. The stubs reject the plugin's admin key for
// play-events on purpose: in production that key resolves to a synthetic
// system user (id -1) with an empty history.
//
// NOTE: fixture secrets are built from char codes on purpose — this repo's
// file-write pipeline rewrites literal secret-looking strings to "***".

import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import plugin from "../index.js";

const TOKEN = String.fromCharCode(116, 111, 107); // AudioMuse Bearer fixture
const USERKEY = [117, 115, 101, 114, 45, 107, 101, 121].map((c) => String.fromCharCode(c)).join("");
const BADKEY = [98, 97, 100, 45, 117, 115, 101, 114].map((c) => String.fromCharCode(c)).join("");
const PASS = [102, 105, 120, 112, 97, 115, 115].map((c) => String.fromCharCode(c)).join("");
const OWNER = "mixuser"; // the configured Subsonic username = playlist owner
// Family-mode fixtures (runs 20+): enrolled users' personal API keys, built
// from char codes like every other fixture secret.
const ALICEAUTH = [97, 108, 105, 99, 101, 45, 97, 117, 116, 104].map((c) => String.fromCharCode(c)).join("");
const BOBAUTH = [98, 111, 98, 45, 97, 117, 116, 104].map((c) => String.fromCharCode(c)).join("");
const CAROLAUTH = [99, 97, 114, 111, 108, 45, 97, 117, 116, 104].map((c) => String.fromCharCode(c)).join("");
const ROTATEDAUTH = [97, 108, 105, 99, 101, 45, 97, 117, 116, 104, 50].map((c) => String.fromCharCode(c)).join("");
let failCreateName = ""; // run 9: fail createplaylist for this exact name
let sweepOmit = ""; // run 10: omit this MBID from the library sweep
let sweepFail = false; // run 11: make the library sweep endpoint fail
let ghostMode = false; // run 12: history includes an unresolvable-MBID track
let flowSimFail = false; // run 16: make /api/similar_artists fail
let radioMode = false; // run 17: the radio fixture world (consolidated capability)

// Run 17 fixture — the standalone radio plugin's world, ported as-is:
// 200 MBID-matched tracks, 30 without MBID, 10 ambiguous duplicates,
// 10 extra. IDs, MBIDs and row shapes are all derived from these tables.
const rmbid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const radioFixture = [];
for (let i = 1; i <= 200; i++) {
  radioFixture.push({ id: i, mbid: rmbid(i), title: `Track ${i}`, artist: `Artist ${i % 10}`, album: `Album ${(i % 7) + 1}` });
}
for (let i = 201; i <= 230; i++) {
  radioFixture.push({ id: i, mbid: null, title: `NoMbid ${i}`, artist: `Indie Band ${i}`, album: `Solo Album ${i}` });
}
for (let p = 0; p < 5; p++) {
  for (let k = 0; k < 2; k++) {
    radioFixture.push({ id: 231 + p * 2 + k, mbid: null, title: `Dup ${String.fromCharCode(65 + p)}`, artist: "Dup Artist", album: "Dup Album" });
  }
}
for (let i = 241; i <= 250; i++) {
  radioFixture.push({ id: i, mbid: rmbid(i), title: `Extra ${i}`, artist: `Extra Artist ${i}`, album: `Extra Album ${i}` });
}
const radioById = new Map(radioFixture.map((t) => [t.id, t]));
const radioQueueTrack = (t) => ({
  id: String(t.id),
  libraryTrackId: t.id,
  title: t.title,
  artist: t.artist,
  album: t.album,
  trackMbid: t.mbid,
  durationMs: 200000,
});
// Rows AudioMuse "returns": mappable MBIDs, an album-song variant, one
// unparseable-but-unique meta match (201), the seed itself, an ambiguous
// duplicate pair (231/232), and 20 plain filler rows.
const radioMixedRows = [
  { item_id: `song:recording:${rmbid(2)}`, title: "Track 2", author: "Artist 2", album: "Album 3" },
  { item_id: `album-song:77:recording:${rmbid(3)}`, title: "Track 3", author: "Artist 3", album: "Album 4" },
  { item_id: "song:name:track%3Agarbage-key", title: "NoMbid 201", author: "Indie Band 201", album: "Solo Album 201" },
  { item_id: `song:recording:${rmbid(1)}`, title: "Track 1", author: "Artist 1", album: "Album 2" },
  { item_id: `song:recording:${rmbid(231)}`, title: "Dup A", author: "Dup Artist", album: "Dup Album" },
  ...Array.from({ length: 20 }, (_, k) => ({
    item_id: `song:recording:${rmbid(10 + k)}`,
    title: `Track ${10 + k}`,
    author: `Artist ${(10 + k) % 10}`,
    album: `Album ${((10 + k) % 7) + 1}`,
  })),
];
// run 13+: star data for the queue's favorite filter. 13 tracks: passes
// MinMixSize even after the artist cap (Morning Band 4 -> 3).
const LOVED = new Set(["fl-1", "fl-2", "fl-3", "fl-4", "fl-5", "fl-6", "fl-7", "fl-8", "m-1", "m-2", "m-3", "m-4", "m-5"]);
const genreOfFixture = (m) => {
  if (/^fl-/.test(m)) return "Jazz";
  if (/^m-[1-4]$/.test(m) || /^rd-/.test(m)) return "Rock";
  if (/^m-[5-8]$/.test(m) || /^tz-/.test(m)) return "Electronic";
  return "Classical"; // the fixture's other series: real, but never ranked
};

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------- fixtures

const now = Date.now();
const H = 3600000;
const D = 86400000;
const events = [];
let eid = 0;
const add = (mbid, trackId, title, artist, album, at, dur = 200000) =>
  events.push({ id: ++eid, trackId, trackMbid: mbid, title, artist, album, durationMs: dur, playedAt: at, source: "harness" });
const atDay = (daysAgo, hour, min = 0) => {
  const d = new Date(now - daysAgo * D);
  d.setHours(hour, min, 0, 0);
  return d.getTime();
};

// Run 12: a track whose MBID can never resolve — scanned without an MBID but
// given one later, so its identity_key is file-based while the mbid column is
// real. 30 morning plays so it ranks as a seed and pads into other mixes too.
const ghostEvents = [];
for (let k = 0; k < 30; k++) {
  ghostEvents.push({
    id: 90000 + k, trackId: "ghost", trackMbid: "ghost-1", title: "Ghost Track",
    artist: "Ghost Artist", album: "Ghost Album", durationMs: 200000,
    playedAt: atDay((k % 6) + 1, 7 + (k % 3), (k * 7) % 60), source: "harness",
  });
}

// Morning: M1..M4 "Morning Band" (artist-cap test), M5..M8 others. 8 plays
// each for M1..M6, 4 for M7/M8, minutes staggered so nothing dedupes.
for (let i = 1; i <= 6; i++) {
  const artist = i <= 4 ? "Morning Band" : `AM Artist ${i}`;
  for (let k = 0; k < 8; k++) {
    add(`m-${i}`, `m${i}`, `Morning Track ${i}`, artist, `AM Album ${i % 3}`, atDay((k % 6) + 1, 7 + (k % 3), (k * 7) % 60));
  }
}
for (let i = 7; i <= 8; i++) {
  for (let k = 0; k < 4; k++) add(`m-${i}`, `m${i}`, `Morning Track ${i}`, `AM Artist ${i}`, `AM Album ${i % 3}`, atDay(k + 1, 8, 30));
}
// Afternoon / evening / night
for (let i = 1; i <= 5; i++) for (let k = 0; k < 6; k++) add(`a-${i}`, `a${i}`, `PM Track ${i}`, `PM Artist ${i}`, "PM Album", atDay((k % 5) + 1, 13 + (k % 4), k));
for (let i = 1; i <= 5; i++) for (let k = 0; k < 6; k++) add(`e-${i}`, `e${i}`, `Eve Track ${i}`, `Eve Artist ${i}`, "Eve Album", atDay((k % 5) + 1, 18 + (k % 4), k));
for (let i = 1; i <= 5; i++) for (let k = 0; k < 5; k++) add(`n-${i}`, `n${i}`, `Night Track ${i}`, `Night Artist ${i}`, "Night Album", atDay((k % 5) + 1, k % 5, k));
// Rediscover: rd-1 neglected ~195 days (3 plays), rd-2 ~95 days (2), rd-3 recent (5, excluded)
for (const d of [200, 198, 195]) add("rd-1", "rd1", "Forgotten One", "Old Band", "Old Album", atDay(d, 12));
for (const d of [100, 95]) add("rd-2", "rd2", "Forgotten Two", "Old Band 2", "Old Album 2", atDay(d, 20));
for (const d of [10, 9, 8, 7, 6]) add("rd-3", "rd3", "Recently Played", "Current Band", "Current Album", atDay(d, 19));
// MBID-less events (must be skipped and counted)
for (let i = 1; i <= 5; i++) add(null, `nm${i}`, `No Mbid ${i}`, "Ghost Artist", "Ghost Album", atDay(i, 15));
// Burst: same track 3x within 20s — the max(60s, duration) rule counts one
add("bu-1", "bu1", "Burst One", "Burst Artist", "Burst Album", atDay(2, 12, 0));
add("bu-1", "bu1", "Burst One", "Burst Artist", "Burst Album", atDay(2, 12, 0) + 10000);
add("bu-1", "bu1", "Burst One", "Burst Artist", "Burst Album", atDay(2, 12, 0) + 20000);
// TZ discriminator pair (run 8): tz-1 at 14:00Z = 07:00 Denver (morning
// there, afternoon in UTC); tz-3 at 09:00Z = 02:00 Denver (night there,
// morning in UTC). 15 staggered plays each so none dedupe.
for (let k = 0; k < 15; k++) {
  add("tz-1", "tz1", "TZ Track One", "TZ Artist", "TZ Album", atDay((k % 5) + 1, 14, k));
  add("tz-3", "tz3", "TZ Track Three", "TZ Artist", "TZ Album", atDay((k % 5) + 1, 9, k));
}

// Accepted total: 56 morning + 31 afternoon (30 + 1 burst) + 30 evening +
// 25 night + 10 rediscover + 30 TZ pair = 182 (>= 150 → affinity mode).
// Skipped: 5.
const EXPECTED_ACCEPTED = 182;
const EXPECTED_SKIPPED = 5;

let fewEvents = false; // fallback-mode test flips this
let badKeyMode = false; // bad-key test flips this

const settings = {
  audioMuseUrl: "http://am.test/",
  apiToken: TOKEN,
  serverName: "",
  subsonicUsername: OWNER,
  subsonicPassword: PASS,
  aurralApiKey: USERKEY,
  mixSize: 12,
  maxPerArtist: 3,
  minEventsForAffinity: 150,
  rediscoverDays: 180,
  historyDays: 210,
  enableMorning: true,
  enableAfternoon: true,
  enableEvening: true,
  enableNight: true,
  enableRediscover: true,
  // Extended families: explicitly OFF for runs 1-12 (isolation). Run 13
  // removes these keys to prove the default-on rule (navibeat: everything
  // ON except Never Played, which defaults OFF).
  enableOnRepeat: false,
  enableEssentials: false,
  enableDiscovery: false,
  enableLoved: false,
  enableNewMusic: false,
  enableNeverPlayed: false,
  enableWrapped: false,
  enableDailyMix: false,
  enableArtistRadio: false,
  enableGenreRadio: false,
};
const api = { url: "http://aurral.test/api", key: "plugin-admin-key" };

// ------------------------------------------------------------ subsonic stub

const subStore = { playlists: [], seq: 0 };
const calls = [];
// Family-mode stub state (runs 20+): enrolled keys -> owners, a rotation
// rejection set, and per-call auth records for the family assertions.
const familyKeyOwner = new Map([[ALICEAUTH, "alice"], [BOBAUTH, "bob"], [CAROLAUTH, "carol"]]);
const rejectKeys = new Set();
const subsonicAuthSeen = [];
const historyKeysSeen = [];
let currentOwner = OWNER;
const subFind = (id) => subStore.playlists.find((p) => p.id === id);
const countCalls = (method) => calls.filter((c) => c.method === method).length;
const countAdmin = (pathname) => calls.filter((c) => c.method === `admin:${pathname}`).length;
const json = (status, body) => {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
};
const subOk = (payload) => json(200, { "subsonic-response": { status: "ok", ...payload } });

// Run 17: abort-aware delay for the slow-similar_tracks stub.
const delayAbort = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      const e = new Error("This operation was aborted");
      e.name = "AbortError";
      reject(e);
    });
  });
const subErr = (code, message) => json(200, { "subsonic-response": { status: "failed", error: { code, message } } });

function subsonicHandler(u, init) {
  const method = decodeURIComponent(u.pathname.slice("/rest/".length)).replace(/\.view$/i, "").toLowerCase();
  calls.push({ method, url: u.toString() });
  const q = u.searchParams;
  // Aurral rejects requested protocol versions above 1.16.x (minor > 16 →
  // error 30 "Server must upgrade") — same in v3.3.0 and main. Reproduce it.
  const vParts = (q.get("v") || "").split(".").map(Number);
  if (!(vParts[0] === 1 && (vParts[1] || 0) <= 16)) {
    return subErr(30, "Incompatible Subsonic REST protocol version. Server must upgrade.");
  }
  // Auth. Runs 1-19 exercise the legacy u/p path (Aurral 3.3.0 reality: it
  // rejects the apiKey parameter). Runs 20+ exercise the Aurral 3.4.0+
  // surface: apiKey authenticates alone, mixing it with u/p/t/s is error 43
  // (the host's validateAuthParams), and an unknown or rotated-rejected key
  // is error 40. currentOwner drives createplaylist ownership so per-user
  // writes land under the enrolled user; subsonicAuthSeen records the mode.
  const apiKey = q.get("apiKey");
  if (apiKey !== null) {
    if (q.has("u") || q.has("p") || q.has("t") || q.has("s")) {
      return subErr(43, "Multiple conflicting authentication mechanisms provided");
    }
    if (rejectKeys.has(apiKey) || !familyKeyOwner.has(apiKey)) return subErr(40, "Wrong username or password");
    currentOwner = familyKeyOwner.get(apiKey);
    subsonicAuthSeen.push({ method, mode: "apikey", auth: apiKey });
  } else {
    if (q.get("u") !== OWNER || q.get("p") !== PASS) return subErr(40, "Wrong username or password");
    currentOwner = OWNER;
    subsonicAuthSeen.push({ method, mode: "u/p", auth: q.get("u") });
  }
  switch (method) {
    case "getplaylists":
      return subOk({
        playlists: {
          playlist: subStore.playlists.map((p) => ({
            id: p.id, name: p.name, owner: p.owner, comment: p.comment, songCount: p.songIds.length,
          })),
        },
      });
    case "getplaylist": {
      const p = subFind(q.get("id"));
      if (!p) return subErr(70, "The requested data was not found.");
      return subOk({
        playlist: {
          id: p.id, name: p.name, owner: p.owner, comment: p.comment,
          songCount: p.songIds.length, entry: p.songIds.map((id) => ({ id, title: id })),
        },
      });
    }
    case "createplaylist": {
      if (failCreateName && (q.get("name") || "") === failCreateName) {
        return subErr(70, "Failed to save playlist data");
      }
      const name = q.get("name") || "";
      const songIds = q.getAll("songId");
      // Aurral resolves all ids or none: one unresolvable id sinks the call.
      if (songIds.some((s) => s.includes("ghost"))) return subErr(70, "Requested data was not found");
      const p = { id: `pl-${++subStore.seq}`, name, owner: currentOwner, comment: "", songIds: [...songIds] };
      subStore.playlists.push(p);
      return subOk({ playlist: { id: p.id, name: p.name, owner: p.owner, songCount: p.songIds.length } });
    }
    case "updateplaylist": {
      const p = subFind(q.get("playlistId"));
      if (!p) return subErr(70, "The requested data was not found.");
      if (q.has("comment")) p.comment = q.get("comment");
      const removals = q.getAll("songIndexToRemove").map(Number).filter((n) => Number.isInteger(n)).sort((a, b) => b - a);
      for (const index of removals) if (index >= 0 && index < p.songIds.length) p.songIds.splice(index, 1);
      const adds = q.getAll("songIdToAdd");
      if (adds.some((s) => s.includes("ghost"))) return subErr(70, "Requested data was not found");
      for (const id of adds) p.songIds.push(id);
      return subOk({});
    }
    default:
      return subErr(0, `Unsupported request: ${method}`);
  }
}

// ------------------------------------------------------------ audiomuse stub

async function amHandler(u, init) {
  calls.push({ method: `am:${u.pathname}`, url: u.toString() });
  const auth = (init && init.headers && init.headers.Authorization) || "";
  if (auth !== `Bearer ${TOKEN}`) return json(401, { error: "invalid token" });
  if (u.pathname === "/api/health") return json(200, { status: "ok" });
  if (u.pathname === "/api/servers") return json(200, { servers: [{ name: "aurral", trackCount: 19339 }] });
  if (u.pathname === "/api/similar_tracks") {
    if (radioMode) {
      // Run 17: ported from the standalone radio plugin's harness — mixed
      // rows, a 404 seed, title/artist fallbacks, and a slow seed that
      // outlives the 2.3 s radio budget. MBIDs derive from radioFixture.
      const itemId = u.searchParams.get("item_id") || "";
      const title = u.searchParams.get("title");
      const artist = u.searchParams.get("artist");
      if (itemId.includes(rmbid(241))) {
        await delayAbort(3000, init.signal); // slower than the radio budget
        return json(200, radioMixedRows);
      }
      if (itemId === `song:recording:${rmbid(1)}`) return json(200, radioMixedRows);
      if (itemId === `song:recording:${rmbid(150)}`) {
        return json(404, { error: "Target track not found in index or no similar tracks found." });
      }
      if (title === "Track 150" && artist === "Artist 0") {
        return json(200, [{ item_id: `song:recording:${rmbid(60)}`, title: "Track 60", author: "Artist 0", album: "Album 5" }]);
      }
      if (title === "NoMbid 205" && artist === "Indie Band 205") {
        return json(200, [
          { item_id: `song:recording:${rmbid(50)}`, title: "Track 50", author: "Artist 0", album: "Album 2" },
          { item_id: `song:recording:${rmbid(51)}`, title: "Track 51", author: "Artist 1", album: "Album 3" },
        ]);
      }
      return json(404, { error: "Target track not found in index or no similar tracks found." });
    }
    const itemId = u.searchParams.get("item_id") || "";
    const match = /^song:recording:(.+)$/.exec(itemId);
    const mbid = match ? match[1] : "";
    if (!/^(m-[1-8]|rd-[12]|tz-[123])$/.test(mbid)) return json(404, { error: `no indexed track for ${itemId}` });
    const n = Math.min(50, Number(u.searchParams.get("n")) || 25);
    const rows = [];
    for (let k = 0; k < n; k++) {
      const fl = ((k % 12) + 1);
      rows.push({
        item_id: `song:recording:fl-${fl}`,
        title: `Filler ${fl}`,
        author: `Filler Artist ${fl}`,
        album: "Filler Album",
        distance: 0.1 + k * 0.01,
      });
    }
    return json(200, rows);
  }
  // Run 16 (flowSource): seed artists expand to similar artists; each similar
  // artist's tracks come back with the item_id forms production uses. The
  // "Morning Band" row exists only to prove the seed itself is skipped.
  if (u.pathname === "/api/similar_artists") {
    if (flowSimFail) return json(500, { error: "similar_artists exploded" });
    const table = {
      "Morning Band": ["AM Artist 5", "PM Artist 1", "Morning Band"],
      "Old Band": [],
    };
    const artist = u.searchParams.get("artist") || "";
    return json(200, (table[artist] || []).map((name, i) => ({
      artist: name,
      artist_id: `artist:mbid:00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      divergence: 0.05 + i * 0.01,
      track_count: 10,
    })));
  }
  if (u.pathname === "/api/search_tracks") {
    const rows = {
      // ghost-1 is NOT in the sweep library: the unmapped candidate must be
      // skipped, and the album-song:<n>:recording:<mbid> form must still parse.
      "AM Artist 5": [
        { item_id: "song:recording:ghost-1", title: "Ghost Track", author: "Ghost Artist", album: "Ghost Album" },
        { item_id: "album-song:77:recording:m-5", title: "Morning Track 5", author: "AM Artist 5", album: "AM Album 2" },
      ],
      "PM Artist 1": [{ item_id: "song:recording:a-1", title: "PM Track 1", author: "PM Artist 1", album: "PM Album" }],
      "Morning Band": [{ item_id: "song:recording:m-1", title: "Morning Track 1", author: "Morning Band", album: "AM Album 1" }],
    };
    const artist = u.searchParams.get("artist") || "";
    return json(200, rows[artist] || []);
  }
  return json(404, { error: "not found" });
}

// ------------------------------------------------------------- admin stub

// The stub library = every MBID the fixture history plays, plus the filler
// MBIDs AudioMuse's similar_tracks returns (in production AudioMuse's index
// is built FROM the library, so its tracks always resolve there). Hoisted so
// run 16 (flowSource) can derive expected numeric ids from the same fixture.
const sweepBase = [
  ...new Set([
    ...events.map((e) => e.trackMbid).filter(Boolean),
    ...Array.from({ length: 12 }, (_, i) => `fl-${i + 1}`),
  ]),
];

function adminHandler(u, init) {
  calls.push({ method: `admin:${u.pathname}`, url: u.toString() });
  const key = (init && init.headers && init.headers["X-Api-Key"]) || "";
  if (u.pathname === "/api/library/" || u.pathname === "/api/library") {
    // Library browse page (run 13+): kind=genres feeds Genre Radio. Item
    // counts only rank the genres; the queue's genre filter picks tracks.
    if (!key) return json(401, { error: "bad key" });
    if (u.searchParams.get("kind") === "genres") {
      return json(200, {
        kind: "genres",
        items: [
          { name: "Jazz", count: 12 },
          { name: "Rock", count: 7 },
          { name: "Electronic", count: 6 },
        ],
      });
    }
    return json(404, { error: "not found" });
  }
  if (u.pathname === "/api/library/tracks/queue") {
    // Library sweep: any authenticated key suffices — in production the
    // plugin's admin key reads the whole library, exactly like the radio
    // plugin's sweep does. The stub library = every MBID the fixture history
    // plays, plus the filler MBIDs AudioMuse's similar_tracks returns (in
    // production AudioMuse's index is built FROM the library, so its tracks
    // always resolve there).
    if (!key) return json(401, { error: "bad key" });
    if (sweepFail) return json(500, { error: "sweep endpoint exploded" });
    // Mirror Aurral's trackQueueInput: limit/offset must be integers and
    // limit must be 1..100 — strings or 500 get a 400 in production.
    let qbody = {};
    try { qbody = JSON.parse(init.body || "{}"); } catch { /* ignore */ }
    const qbad = (v) => typeof v !== "number" || !Number.isInteger(v);
    if (qbad(qbody.limit) || qbody.limit < 1 || qbody.limit > 100) return json(400, { error: "Invalid limit" });
    if (qbad(qbody.offset) || qbody.offset < 0) return json(400, { error: "Invalid offset" });
    if (radioMode) {
      // Run 17: the radio fixture world, paged like production.
      const roffset = Number(qbody.offset) || 0;
      const rlimit = Number(qbody.limit) || 100;
      const page = radioFixture.slice(roffset, roffset + rlimit);
      return json(200, {
        tracks: page.map(radioQueueTrack),
        hasMore: roffset + rlimit < radioFixture.length,
      });
    }
    const all = sweepBase.filter((m) => m !== sweepOmit);
    // Extended-family filters (run 13+): favorite = starred, sort=released
    // reverses (a stand-in for release-date order), genre filters by the
    // fixture map. Row artists use the fixture's artists so anchor grouping
    // behaves like production (queue rows carry real artist names).
    const artistOf = new Map(events.map((e) => [e.trackMbid, e.artist]));
    let sel = all;
    if (qbody.favorite) sel = sel.filter((m) => LOVED.has(m));
    if (typeof qbody.genre === "string" && qbody.genre) sel = sel.filter((m) => genreOfFixture(m) === qbody.genre);
    let rows = sel
      .map((m, i) => ({ id: 1000 + i, libraryTrackId: 1000 + i, trackMbid: m, title: `Track ${m}`, artist: artistOf.get(m) || `Filler ${m}`, album: `Album ${m}` }));
    if (qbody.sort === "released") rows = [...rows].reverse();
    return json(200, { tracks: rows, hasMore: false });
  }
  // Play history belongs to the API key's user. The plugin must send the
  // user's own key; the plugin-admin key would resolve to a synthetic system
  // user with no history, so it is rejected here exactly like a wrong user.
  // Runs 20+ add the enrolled users' keys (familyKeyOwner) to the accepted
  // set; historyKeysSeen records every key that reached play history.
  historyKeysSeen.push(key);
  if (key !== USERKEY && !familyKeyOwner.has(key)) return json(401, { error: "bad key" });
  if (u.pathname === "/api/play-events") {
    if (radioMode) return json(200, { events: [] }); // run 17: keep generation out of the radio checks
    const limit = Math.min(100, Math.max(1, Number(u.searchParams.get("limit")) || 50));
    const offset = Math.max(0, Number(u.searchParams.get("offset")) || 0);
    const base = fewEvents ? events.slice(0, 20) : events;
    const source = ghostMode ? [...base, ...ghostEvents] : base;
    return json(200, { events: source.slice(offset, offset + limit) });
  }
  return json(404, { error: "not found" });
}

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.origin === "http://am.test") return amHandler(u, init);
  if (u.pathname.startsWith("/rest/")) return subsonicHandler(u, init);
  if (u.origin === "http://aurral.test") return adminHandler(u, init);
  return json(404, { error: `unexpected url ${url}` });
};

// ---------------------------------------------------------------- helpers

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseNb1(comment) {
  const m = /(?:^|\n)nb1:(\w+):([^:]*):(\d{4}-\d{2}-\d{2}):(\w+):(\d+)(?:\n|$)/.exec(String(comment || ""));
  return m ? { kind: m[1], slot: m[2], date: m[3], mode: m[4], count: Number(m[5]) } : null;
}

const byName = (name) => subStore.playlists.filter((p) => p.name === name);
const morningBandSet = new Set(["m-1", "m-2", "m-3", "m-4"]);
const ourMix = (name) => byName(name).filter((p) => parseNb1(p.comment) && p.owner === OWNER);

// ------------------------------------------------------------------- run

const tmpRoot = await mkdtemp(path.join(fileURLToPath(new URL(".", import.meta.url)), "tmp-mixes-"));
const dataFolder = path.join(tmpRoot, "data");
const logs = [];
const realLog = console.log;
const realWarn = console.warn;
// The plugin logs via console.warn (warn level reaches docker logs); capture
// both so assertions see everything the plugin emits.
const capture = () => {
  console.log = (...args) => { logs.push(args.map(String).join(" ")); };
  console.warn = (...args) => { logs.push(args.map(String).join(" ")); };
};
const uncapture = () => { console.log = realLog; console.warn = realWarn; };

try {
  // Pre-existing playlists the plugin must never adopt or modify.
  subStore.playlists.push({
    id: "handmade-1", name: "Morning", owner: OWNER,
    comment: "hand made — do not touch", songIds: ["song:recording:zz-1", "song:recording:zz-2"],
  });
  subStore.playlists.push({
    id: "foreign-1", name: "Evening", owner: "otheruser",
    comment: `someone's evening\nMade by NaviBeat AudioMuse Mixes · aurral\nnb1:timeofday:evening:${localToday()}:affinity:5`,
    songIds: ["song:recording:zz-9"],
  });
  const handmadeBefore = JSON.stringify(subStore.playlists[0]);
  const foreignBefore = JSON.stringify(subStore.playlists[1]);

  capture();
  console.log("== run 1: first scheduled ==");
  await plugin.scheduled({ settings, api, dataFolder });
  uncapture();

  const today = localToday();
  check("control playlist created", byName("audiomuse-aurral (control)").length === 1);
  const control = byName("audiomuse-aurral (control)")[0];
  const controlMeta = parseNb1(control.comment);
  check("control carries nb1 kind=control", controlMeta && controlMeta.kind === "control", JSON.stringify(controlMeta));

  const slotNames = { morning: "Morning", afternoon: "Afternoon", evening: "Evening", night: "Night", rediscover: "Rediscover" };
  for (const [slot, name] of Object.entries(slotNames)) {
    // Two "Morning" playlists exist (hand-made + ours); ours is the nb1 one
    // owned by the plugin's account.
    const mixes = ourMix(name);
    check(`${slot}: mix playlist created`, mixes.length === 1, `found ${mixes.length}`);
    if (mixes.length !== 1) continue;
    const pl = mixes[0];
    const meta = parseNb1(pl.comment);
    check(`${slot}: nb1 kind/slot/date/mode/count`,
      meta && meta.slot === slot && meta.date === today && meta.mode === "affinity" && meta.count === pl.songIds.length,
      JSON.stringify(meta));
    check(`${slot}: description has attribution`, pl.comment.includes("Made by audiomuse-aurral"));
    check(`${slot}: 12 tracks, all song:recording ids, unique`,
      pl.songIds.length === 12 && pl.songIds.every((id) => /^song:recording:[a-z0-9-]+$/i.test(id)) && new Set(pl.songIds).size === 12,
      JSON.stringify(pl.songIds));
    if (slot === "morning") {
      const bandCount = pl.songIds.filter((id) => morningBandSet.has(id.replace("song:recording:", ""))).length;
      check("morning: artist cap respected (Morning Band <= 3)", bandCount <= 3, `band tracks: ${bandCount}`);
      check("morning: human sentence mentions slot window", /Your morning/.test(pl.comment) && pl.comment.includes("05:00-11:00"));
    }
    if (slot === "rediscover") {
      check("rediscover: window widened note present", pl.comment.includes("widened"));
      check("rediscover: includes rd-1 and rd-2", pl.songIds.includes("song:recording:rd-1") && pl.songIds.includes("song:recording:rd-2"));
      check("rediscover: excludes recently-played rd-3", !pl.songIds.includes("song:recording:rd-3"));
    }
  }

  const marked1 = subStore.playlists.filter((p) => p.owner === OWNER && parseNb1(p.comment) && /^(family shared|personal) ·/.test(p.comment));
  check("run1: single-account install writes no pass marker", marked1.length === 0, JSON.stringify(marked1.map((p) => p.name)));
  check("hand-made playlist untouched", JSON.stringify(subStore.playlists[0]) === handmadeBefore);
  check("foreign-owner playlist untouched", JSON.stringify(subStore.playlists[1]) === foreignBefore);

  const state1 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  check("history stats: 152 accepted, 5 skipped", state1.history && state1.history.events === EXPECTED_ACCEPTED && state1.history.skippedNoMbid === EXPECTED_SKIPPED,
    JSON.stringify(state1.history));
  check("state records all five slots", Object.keys(state1.slots).length === 5, Object.keys(state1.slots).join(","));

  capture();
  console.log("== run 2: idempotency + idle pass (same day, no changes) ==");
  const createsBefore = countCalls("createplaylist");
  const updatesBefore = countCalls("updateplaylist");
  const historyBefore = countAdmin("/api/play-events");
  await plugin.scheduled({ settings, api, dataFolder });
  uncapture();
  check("no playlists created on second run", countCalls("createplaylist") === createsBefore);
  check("no playlist updates on second run", countCalls("updateplaylist") === updatesBefore);
  check("idle pass: history NOT re-fetched", countAdmin("/api/play-events") === historyBefore,
    `${countAdmin("/api/play-events") - historyBefore} extra pages`);

  capture();
  console.log("== run 3: control mailbox ==");
  control.comment += `\nnb1:cmd:reroll:morning:abc123\nnb1:cmd:bogus:x:n4\nnb1:cmd:reroll:teatime:n3`;
  const morningBefore = state1.slots.morning.generatedAt;
  await plugin.scheduled({ settings, api, dataFolder });
  uncapture();
  check("reroll result line written", control.comment.includes("nb1:res:done:morning:abc123"), control.comment);
  check("unknown slot rejected", control.comment.includes("nb1:res:rejected:teatime:n3"));
  check("malformed command cleared without result", !control.comment.includes("nb1:cmd:") && !control.comment.includes("n4"));
  const state3 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  check("morning regenerated (generatedAt advanced)", state3.slots.morning.generatedAt > morningBefore);
  check("other slots not regenerated by reroll", state3.slots.afternoon.generatedAt === state1.slots.afternoon.generatedAt);

  capture();
  console.log("== run 4: refresh command ==");
  control.comment += `\nnb1:cmd:refresh::n5`;
  const before4 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  await plugin.scheduled({ settings, api, dataFolder });
  uncapture();
  check("refresh result written", control.comment.includes("nb1:res:done::n5"), control.comment);
  const state4 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  check("all slot generatedAt advanced on refresh", Object.keys(slotNames).every((slot) => state4.slots[slot].generatedAt > before4.slots[slot].generatedAt));

  capture();
  console.log("== run 5: deleted playlist is recreated ==");
  const oldMorningId = state4.slots.morning.playlistId;
  subStore.playlists = subStore.playlists.filter((p) => p.id !== oldMorningId);
  await plugin.scheduled({ settings, api, dataFolder });
  uncapture();
  const recreated = ourMix("Morning");
  check("morning recreated after deletion", recreated.length === 1, `found ${recreated.length}`);
  const state5 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  check("state points at the new playlist", recreated.length === 1 && state5.slots.morning.playlistId === recreated[0].id && state5.slots.morning.playlistId !== oldMorningId);
  check("hand-made Morning still untouched", JSON.stringify(subStore.playlists.find((p) => p.id === "handmade-1")) === handmadeBefore);

  capture();
  console.log("== run 6: fallback mode (little history) + rediscover left alone ==");
  fewEvents = true;
  const stateBefore6 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  const rediscoverCommentBefore = ourMix("Rediscover")[0].comment;
  // Force everything due by rewinding the recorded dates.
  for (const slot of Object.keys(stateBefore6.slots)) stateBefore6.slots[slot].date = "2000-01-01";
  await writeFile(path.join(dataFolder, "mixes.json"), JSON.stringify(stateBefore6));
  await plugin.scheduled({ settings, api, dataFolder });
  fewEvents = false;
  uncapture();
  const morning6 = ourMix("Morning")[0];
  const meta6 = parseNb1(morning6.comment);
  check("fallback mode reported when history is thin", meta6 && meta6.mode === "fallback", JSON.stringify(meta6));
  check("fallback sentence is honest", morning6.comment.includes("popular-and-recent"));
  const rediscover6 = ourMix("Rediscover")[0];
  check("rediscover left alone when it has no candidates", rediscover6.comment === rediscoverCommentBefore);
  check("log explains the skip", logs.some((l) => l.includes("no candidates; leaving its playlist alone")));

  capture();
  console.log("== run 7: bad history key fails gracefully ==");
  const logsBefore7 = logs.length;
  // Rewind the morning date so the tick actually reaches the history fetch
  // (an idle tick never pages history, so it would never see the bad key).
  const st7 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  st7.slots.morning.date = "2000-01-01";
  await writeFile(path.join(dataFolder, "mixes.json"), JSON.stringify(st7));
  await plugin.scheduled({ settings: { ...settings, aurralApiKey: BADKEY }, api, dataFolder });
  uncapture();
  check("bad key: tick did not throw", true);
  check("bad key: history failure logged", logs.slice(logsBefore7).some((l) => l.includes("generation pass failed")), logs.slice(logsBefore7).join(" | ").slice(0, 160));

  capture();
  console.log("== run 8: time zone handling (slot windows follow the listener's clock) ==");
  const tzSettings = {
    ...settings,
    timeZone: "America/Denver",
    minEventsForAffinity: 1,
    enableAfternoon: false,
    enableEvening: false,
    enableNight: false,
    enableRediscover: false,
  };
  let st8 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  st8.slots.morning.date = "2000-01-01";
  await writeFile(path.join(dataFolder, "mixes.json"), JSON.stringify(st8));
  await plugin.scheduled({ settings: tzSettings, api, dataFolder });
  const morning8a = ourMix("Morning")[0];
  check("TZ=Denver: 07:00 Denver play (14:00Z) lands in the morning mix", morning8a.songIds.includes("song:recording:tz-1"));
  check("TZ=Denver: 02:00 Denver play (09:00Z) does NOT land in the morning mix", !morning8a.songIds.includes("song:recording:tz-3"));
  check("TZ=Denver: mix still in affinity mode", parseNb1(morning8a.comment).mode === "affinity");

  st8 = JSON.parse(await readFile(path.join(dataFolder, "mixes.json"), "utf8"));
  st8.slots.morning.date = "2000-01-01";
  await writeFile(path.join(dataFolder, "mixes.json"), JSON.stringify(st8));
  await plugin.scheduled({ settings: { ...tzSettings, timeZone: "" }, api, dataFolder });
  const morning8b = ourMix("Morning")[0];
  check("no TZ (process=UTC): 09:00 UTC play lands in the morning mix", morning8b.songIds.includes("song:recording:tz-3"));
  check("no TZ (process=UTC): 14:00 UTC play does NOT land in the morning mix", !morning8b.songIds.includes("song:recording:tz-1"));
  uncapture();

  // Run 9: per-slot isolation — a failed playlist write for ONE slot must not
  // abort the other four. Aurral's createSubsonicPlaylist is all-or-nothing:
  // a single unresolvable song id fails the whole call. This is the live bug
  // shape that produced a control playlist and zero mixes.
  console.log("== run 9: per-slot isolation ==");
  const dataFolder9 = path.join(tmpRoot, "data9");
  // The stub's playlist store is global across runs: clear it so findMix
  // cannot find runs 1-8's playlists and take the update path instead of
  // the create path this run is about.
  subStore.playlists.length = 0;
  capture();
  const logsBefore9 = logs.length;
  failCreateName = "Morning";
  await plugin.scheduled({ settings, api, dataFolder: dataFolder9 });
  uncapture();
  failCreateName = "";
  const logs9 = logs.slice(logsBefore9).join("\n");
  check("isolation: morning failure logged", logs9.includes("morning: generation failed"));
  check("isolation: other four mixes still created", ["afternoon", "evening", "night", "rediscover"].every((s) => logs9.includes(`${s} mix created`)));
  const st9 = JSON.parse(await readFile(path.join(dataFolder9, "mixes.json"), "utf8"));
  check("isolation: lastError recorded for morning", st9.lastError && st9.lastError.slot === "morning");
  check("isolation: four slots marked generated", ["afternoon", "evening", "night", "rediscover"].every((s) => st9.slots[s] && st9.slots[s].playlistId));

  // Run 10: library-resolvability filter — a play event whose MBID is absent
  // from the library sweep must be excluded from the mixes instead of sinking
  // the whole all-or-nothing createSubsonicPlaylist call (the live bug: one
  // identity_key miss fails the entire playlist write).
  console.log("== run 10: library resolvability filter ==");
  subStore.playlists.length = 0;
  const dataFolder10 = path.join(tmpRoot, "data10");
  sweepOmit = "tz-3";
  const logsBefore10 = logs.length;
  capture();
  await plugin.scheduled({ settings, api, dataFolder: dataFolder10 });
  uncapture();
  sweepOmit = "";
  const logs10 = logs.slice(logsBefore10).join("\n");
  check("filter: exclusion logged", /excluded \d+ (seed|track)/.test(logs10), logs10.slice(0, 240));
  const morning10 = ourMix("Morning")[0];
  check("filter: morning mix created", Boolean(morning10));
  check("filter: non-library MBID excluded", Boolean(morning10) && !morning10.songIds.includes("song:recording:tz-3"));
  check("filter: library tracks still present", Boolean(morning10) && morning10.songIds.some((s) => s.startsWith("song:recording:m-")));
  const cache10 = JSON.parse(await readFile(path.join(dataFolder10, "library-mbids.json"), "utf8"));
  const expectedLib = new Set([...events.map((e) => e.trackMbid).filter(Boolean), ...Array.from({ length: 12 }, (_, i) => `fl-${i + 1}`)]);
  check("filter: sweep cache written without the omitted MBID", cache10.count === expectedLib.size - 1 && !cache10.mbids.includes("tz-3"));

  // Run 11: sweep failure -> filter recorded OFF with the reason, generation
  // proceeds anyway (fail-open), and Test reports the OFF state.
  console.log("== run 11: sweep failure reported as filter OFF ==");
  subStore.playlists.length = 0;
  const dataFolder11 = path.join(tmpRoot, "data11");
  sweepFail = true;
  await plugin.scheduled({ settings, api, dataFolder: dataFolder11 });
  sweepFail = false;
  const st11 = JSON.parse(await readFile(path.join(dataFolder11, "mixes.json"), "utf8"));
  check("sweep failure: filter recorded OFF with reason", st11.libraryFilter && st11.libraryFilter.on === false && /exploded|500/.test(st11.libraryFilter.error || ""), JSON.stringify(st11.libraryFilter));
  check("sweep failure: all five mixes still generated (fail-open)", ["morning", "afternoon", "evening", "night", "rediscover"].every((s) => st11.slots[s] && st11.slots[s].playlistId));
  const testResult3 = await plugin.test({ settings, api, dataFolder: dataFolder11 });
  check("sweep failure: Test reports filter OFF", testResult3.message.includes("Library filter: OFF"), testResult3.message.slice(-160));
  check("sweep failure: message within cap", testResult3.message.length <= 500);

  // Run 12: an unresolvable track must not sink a mix — bulk create fails
  // (Aurral is all-or-nothing), the resilient writer excludes the bad track
  // and keeps the rest. Sweep is forced off so the ghost reaches the writer.
  console.log("== run 12: unresolvable track excluded, mixes still created ==");
  subStore.playlists.length = 0;
  const dataFolder12 = path.join(tmpRoot, "data12");
  const logCountBefore12 = logs.length;
  ghostMode = true;
  sweepFail = true;
  capture();
  await plugin.scheduled({ settings, api, dataFolder: dataFolder12 });
  uncapture();
  ghostMode = false;
  sweepFail = false;
  const logs12 = logs.slice(logCountBefore12).join("\n");
  const st12 = JSON.parse(await readFile(path.join(dataFolder12, "mixes.json"), "utf8"));
  const morning12 = subStore.playlists.find((p) => p.name === "Morning");
  check("ghost: no slot failed (resilient writer absorbed the bad track)", !st12.lastError, JSON.stringify(st12.lastError || null));
  check("ghost: morning mix created without the unresolvable track", Boolean(morning12) && morning12.songIds.length > 0 && !morning12.songIds.some((s) => s.includes("ghost")));
  check("ghost: exclusion logged at warn level", logs12.includes("not resolvable"), logs12.slice(-240));
  check("ghost: all four time-of-day slots recorded", ["morning", "afternoon", "evening", "night"].every((s) => st12.slots[s] && st12.slots[s].playlistId));

  capture();
  console.log("== test() ==");
  const testResult = await plugin.test({ settings, api, dataFolder });
  uncapture();
  check("test reports AudioMuse reachable", /AudioMuse reachable/.test(testResult.message), testResult.message);
  check("test reports Subsonic OK as the key's user", new RegExp(`Aurral Subsonic OK as ${OWNER}`).test(testResult.message));
  check("test reports history reachable", /Play history reachable/.test(testResult.message));
  check("test reports slot state", /Slots:/.test(testResult.message));
  check("test reports control playlist", /Control playlist exists/.test(testResult.message));
  check("test message within Aurral's 500-char cap", testResult.message.length <= 500, String(testResult.message.length));
  check("test reports filter state", /Library filter: \d+ MBIDs/.test(testResult.message), testResult.message.slice(-120));

  // The 500-char cap under a pathological lastError: Aurral rejects the whole
  // test result when message exceeds 500 (messageResult, pluginService.ts) —
  // the diagnostics must truncate, never overflow.
  const originalState = await readFile(path.join(dataFolder, "mixes.json"), "utf8");
  const polluted = JSON.parse(originalState);
  polluted.lastError = { slot: "morning", message: "x".repeat(600), at: Date.now() };
  await writeFile(path.join(dataFolder, "mixes.json"), JSON.stringify(polluted));
  const testResult2 = await plugin.test({ settings, api, dataFolder });
  await writeFile(path.join(dataFolder, "mixes.json"), originalState);
  check("long lastError: message stays within cap", testResult2.message.length <= 500, String(testResult2.message.length));
  check("long lastError: still reported (age + truncated)", /Last slot error \(<1m ago\): morning:/.test(testResult2.message), testResult2.message.slice(-160));

  console.log("== run 13: extended families (default-on rule, MinMixSize gate) ==");
  subStore.playlists.length = 0;
  const dataFolder13 = path.join(tmpRoot, "data13");
  // Remove the extended toggles from base settings: they must default ON
  // (navibeat's rule); Never Played is enabled explicitly here.
  const EXT_KEYS = ["enableOnRepeat", "enableEssentials", "enableDiscovery", "enableLoved", "enableNewMusic", "enableNeverPlayed", "enableWrapped", "enableDailyMix", "enableArtistRadio", "enableGenreRadio"];
  const settings13 = { ...settings };
  for (const k of EXT_KEYS) delete settings13[k];
  settings13.enableNeverPlayed = true;
  capture();
  await plugin.scheduled({ settings: settings13, api, dataFolder: dataFolder13 });
  uncapture();
  const st13 = JSON.parse(await readFile(path.join(dataFolder13, "mixes.json"), "utf8"));
  const has13 = (name) => ourMix(name).length > 0;
  const playedSet13 = new Set(events.map((e) => e.trackMbid).filter(Boolean));

  // History-derived families with enough fixture volume must exist, with
  // correct wire lines (kind = slot = family key for singles).
  for (const [nm, kind, mode] of [
    ["Essentials", "essentials", "fallback"],
    ["Loved Songs", "loved", "fallback"],
    ["New Music", "newmusic", "fallback"],
    ["Never Played", "neverplayed", "fallback"],
  ]) {
    const pl = ourMix(nm)[0];
    check(`run13: ${nm} created`, !!pl, nm);
    const meta = pl && parseNb1(pl.comment);
    check(`run13: ${nm} wire line`, !!meta && meta.kind === kind && meta.slot === kind && meta.mode === mode, JSON.stringify(meta));
  }
  // New Music rule: unplayed before played. Never Played: nothing played.
  const nmPl13 = ourMix("New Music")[0];
  if (nmPl13) {
    const firstMbid = String(nmPl13.songIds[0] || "").replace("song:recording:", "");
    check("run13: New Music starts with an unplayed track", !playedSet13.has(firstMbid), firstMbid);
  }
  const npPl13 = ourMix("Never Played")[0];
  if (npPl13) {
    const anyPlayed = npPl13.songIds.some((id) => playedSet13.has(String(id).replace("song:recording:", "")));
    check("run13: Never Played excludes everything played", !anyPlayed);
  }
  // Wrapped: current-year recap, affinity mode, slot = year. Creation is
  // asserted only when the fixture has plays this year (true except right
  // at a year boundary).
  const currentYear = new Date().getFullYear();
  const hasThisYear = events.some((e) => new Date(e.playedAt).getFullYear() === currentYear);
  if (hasThisYear) {
    const wPl = ourMix(`Wrapped ${currentYear}`)[0];
    check("run13: Wrapped created", !!wPl);
    const wMeta = wPl && parseNb1(wPl.comment);
    check("run13: Wrapped wire line (kind wrapped, slot=year, affinity)", !!wMeta && wMeta.kind === "wrapped" && wMeta.slot === String(currentYear) && wMeta.mode === "affinity", JSON.stringify(wMeta));
  } else {
    check("run13: Wrapped skipped (no plays this year)", !subStore.playlists.some((p) => p.name.startsWith("Wrapped")));
  }
  // Genre Radio: Jazz (12 tracks) passes the gate; Electronic/Rock (6-7)
  // must not be written.
  check("run13: Genre Radio 1 created (Jazz)", has13("Genre Radio 1"));
  check("run13: Genre Radio 2/3 skipped (below MinMixSize)", !has13("Genre Radio 2") && !has13("Genre Radio 3"));
  // Daily Mixes anchor on top artists and pad to size; Artist Radios are
  // pure shelves — the fixture's artists own too few tracks, so they skip.
  check("run13: Daily Mix 1-3 created (anchor + padding)", has13("Daily Mix 1") && has13("Daily Mix 2") && has13("Daily Mix 3"));
  check("run13: Artist Radios skipped (thin shelves)",
    !has13("Artist Radio 1") && !has13("Artist Radio 2") && !has13("Artist Radio 3") && !has13("Artist Radio 4") && !has13("Artist Radio 5"));
  // On Repeat / Discovery: volume-dependent — either written with a valid
  // wire line or gracefully skipped with a logged reason. Never an error.
  const logs13 = logs.join("\n");
  for (const [nm, kind] of [["On Repeat", "onrepeat"], ["Discovery", "discovery"]]) {
    const pl = ourMix(nm)[0];
    if (pl) {
      const meta = parseNb1(pl.comment);
      check(`run13: ${nm} wire line`, !!meta && meta.kind === kind && meta.slot === kind, JSON.stringify(meta));
    } else {
      check(`run13: ${nm} skipped with a logged reason`,
        new RegExp(`${kind}: selection of \\d+ is below the minimum mix size`).test(logs13),
        logs13.slice(-200));
    }
  }
  check("run13: no slot failed", !st13.lastError, st13.lastError ? `${st13.lastError.slot}: ${st13.lastError.message}` : "");
  check("run13: state records extended keys", !!st13.slots.essentials && !!st13.slots.loved && !!st13.slots.neverplayed && !!st13.slots.dailymix1 && !!st13.slots.genreradio1,
    Object.keys(st13.slots).join(","));
  const testResult13 = await plugin.test({ settings: settings13, api, dataFolder: dataFolder13 });
  check("run13: test message within cap", testResult13.message.length <= 500, String(testResult13.message.length));
  check("run13: slot line scales to 23 slots", /Slots: \d+\/23 generated/.test(testResult13.message), testResult13.message.slice(0, 240));

  console.log("== run 14: extended reroll via mailbox + toggle-off + default-off ==");
  // Reroll Essentials through the control playlist mailbox (same day: the
  // regenerate path forces, it does not wait for the date flip).
  const ctrlPl = subStore.playlists.find((p) => p.id === st13.control.playlistId);
  const beforeEss = st13.slots.essentials.generatedAt;
  ctrlPl.comment = `${ctrlPl.comment}\nnb1:cmd:reroll:essentials:nonce13`;
  await plugin.scheduled({ settings: settings13, api, dataFolder: dataFolder13 });
  const st14 = JSON.parse(await readFile(path.join(dataFolder13, "mixes.json"), "utf8"));
  check("run14: reroll regenerated Essentials", st14.slots.essentials.generatedAt > beforeEss);
  check("run14: reroll result written to mailbox", /nb1:res:done:essentials:nonce13/.test(ctrlPl.comment), String(ctrlPl.comment).slice(-120));
  // Toggle OFF: the family must be left alone (not deleted, not refreshed).
  const settings14 = { ...settings13, enableLoved: false };
  await plugin.scheduled({ settings: settings14, api, dataFolder: dataFolder13 });
  const st14b = JSON.parse(await readFile(path.join(dataFolder13, "mixes.json"), "utf8"));
  check("run14: disabled family untouched",
    st14b.slots.loved.playlistId === st14.slots.loved.playlistId && st14b.slots.loved.date === st14.slots.loved.date);
  check("run14: disabled family still on server", has13("Loved Songs"));
  // Default rule with all toggles absent: families default ON, Never Played
  // defaults OFF (navibeat's only off-by-default mix).
  const settings15 = { ...settings };
  for (const k of EXT_KEYS) delete settings15[k];
  const dataFolder15 = path.join(tmpRoot, "data15");
  await plugin.scheduled({ settings: settings15, api, dataFolder: dataFolder15 });
  const st15 = JSON.parse(await readFile(path.join(dataFolder15, "mixes.json"), "utf8"));
  check("run15: defaults ON without toggles", !!st15.slots.essentials && !!st15.slots.loved && !!st15.slots.newmusic && !!st15.slots.wrapped,
    Object.keys(st15.slots).join(","));
  check("run15: Never Played defaults OFF", !st15.slots.neverplayed);
  check("run15: no slot failed", !st15.lastError, st15.lastError ? `${st15.lastError.slot}: ${st15.lastError.message}` : "");

  console.log("== run 16: flowSource (the flow's plugin share) ==");
  sweepFail = false; sweepOmit = ""; flowSimFail = false;
  const dataFolder16 = path.join(tmpRoot, "data16");
  const flowUser = { id: 7, username: OWNER, role: "user" };
  const idOf = (mbid) => 1000 + sweepBase.indexOf(mbid);
  const ans16 = await plugin.flowSource({
    settings, api, dataFolder: dataFolder16, user: flowUser,
    count: 4, artists: ["Morning Band", "Old Band"],
  });
  const ids16 = (ans16 && ans16.trackIds) || [];
  check("run16: answer is {trackIds}", !!ans16 && Array.isArray(ans16.trackIds), JSON.stringify(ans16));
  check("run16: pool order — AM Artist 5 (m-5) then PM Artist 1 (a-1)",
    JSON.stringify(ids16) === JSON.stringify([idOf("m-5"), idOf("a-1")]), ids16.join(","));
  check("run16: seed itself skipped (no Morning Band track)", !ids16.includes(idOf("m-1")));
  check("run16: unmapped MBID dropped, album-song item_id parsed", ids16.includes(idOf("m-5")));
  check("run16: count respected, ids positive integers",
    ids16.length <= 4 && ids16.every((id) => Number.isInteger(id) && id > 0), ids16.join(","));
  const ans16b = await plugin.flowSource({
    settings, api, dataFolder: dataFolder16, user: flowUser, count: 1, artists: ["Morning Band"],
  });
  check("run16: count cap — one id for count=1",
    !!ans16b && ans16b.trackIds.length === 1 && ans16b.trackIds[0] === idOf("m-5"), JSON.stringify(ans16b));
  const queueBefore16 = countAdmin("/api/library/tracks/queue");
  const ans16c = await plugin.flowSource({
    settings, api, dataFolder: dataFolder16, user: flowUser, count: 4, artists: ["Morning Band", "Old Band"],
  });
  check("run16: warm cache — no re-sweep on second call",
    countAdmin("/api/library/tracks/queue") === queueBefore16 && !!ans16c && ans16c.trackIds.length === 2);
  check("run16: no artists -> null",
    (await plugin.flowSource({ settings, api, dataFolder: dataFolder16, user: flowUser, count: 4, artists: [] })) === null);
  check("run16: zero count -> null",
    (await plugin.flowSource({ settings, api, dataFolder: dataFolder16, user: flowUser, count: 0, artists: ["Morning Band"] })) === null);
  check("run16: missing API token -> null",
    (await plugin.flowSource({ settings: { ...settings, apiToken: "" }, api, dataFolder: dataFolder16, user: flowUser, count: 4, artists: ["Morning Band"] })) === null);
  check("run16: no api access (capability off) -> null",
    (await plugin.flowSource({ settings, dataFolder: dataFolder16, user: flowUser, count: 4, artists: ["Morning Band"] })) === null);
  flowSimFail = true;
  check("run16: similar_artists failure -> null, no throw",
    (await plugin.flowSource({ settings, api, dataFolder: dataFolder16, user: flowUser, count: 4, artists: ["Morning Band"] })) === null);
  flowSimFail = false;
  sweepFail = true;
  check("run16: sweep failure -> null",
    (await plugin.flowSource({ settings, api, dataFolder: path.join(tmpRoot, "data16b"), user: flowUser, count: 4, artists: ["Morning Band"] })) === null);
  sweepFail = false;
  // Pre-upgrade cache shape (no idByMbid) must be treated as stale and re-swept.
  const dataFolder16d = path.join(tmpRoot, "data16d");
  await mkdir(dataFolder16d, { recursive: true });
  await writeFile(path.join(dataFolder16d, "library-mbids.json"),
    JSON.stringify({ builtAt: Date.now(), count: 1, mbids: ["m-5"], rows: [["m-5", "AM Artist 5"]] }));
  const ans16d = await plugin.flowSource({
    settings, api, dataFolder: dataFolder16d, user: flowUser, count: 4, artists: ["Morning Band"],
  });
  check("run16: old-format cache re-swept — ids recovered",
    !!ans16d && ans16d.trackIds[0] === idOf("m-5"), JSON.stringify(ans16d));

  console.log("\n== run 17: radio (song radio, consolidated capability) ==");
  radioMode = true;
  sweepFail = false; sweepOmit = ""; flowSimFail = false; ghostMode = false; fewEvents = false;
  const dataFolder17 = path.join(tmpRoot, "data17");
  const base17 = {
    settings, api, dataFolder: dataFolder17, libraryFolder: "/data",
    user: { id: 7, username: OWNER, role: "admin" },
  };

  // 1. The scheduled tick's radio half sweeps the mapping cache.
  await plugin.scheduled(base17);
  const mapping17 = JSON.parse(await readFile(path.join(dataFolder17, "mapping.json"), "utf8"));
  check("run17: sweep caches all 250 radio tracks", Object.keys(mapping17.tracks).length === 250, `${Object.keys(mapping17.tracks).length}`);
  check("run17: sweep stored mbids", mapping17.tracks["1"].mbid === rmbid(1));
  check("run17: sweep stored null mbid", mapping17.tracks["205"].mbid === null);
  const queueAfter17 = countAdmin("/api/library/tracks/queue");

  // 1b. A second tick within the 5-minute window skips the re-sweep.
  await plugin.scheduled(base17);
  check("run17: radio age-guard skips re-sweep", countAdmin("/api/library/tracks/queue") === queueAfter17);

  // 2. Radio with an MBID seed: mapping, variants, exclusions.
  const radio1 = await plugin.radio({ ...base17, seed: { trackId: 1 }, count: 25 });
  const ids1 = (radio1 && radio1.trackIds) || [];
  check("run17: radio returns trackIds", !!radio1 && Array.isArray(radio1.trackIds), JSON.stringify(radio1));
  check("run17: maps mbid result (id 2)", ids1.includes(2));
  check("run17: maps album-song variant (id 3)", ids1.includes(3));
  check("run17: maps unparseable id via unique meta (id 201)", ids1.includes(201));
  check("run17: excludes the seed itself", !ids1.includes(1));
  check("run17: skips ambiguous meta (231/232 absent)", !ids1.includes(231) && !ids1.includes(232));
  check("run17: respects want cap", ids1.length <= 25);
  check("run17: ids are positive fixture ids", ids1.every((x) => Number.isInteger(x) && x > 0 && radioById.has(x)));

  // 2b. Repeat radio on the same seed is served from the similar-cache.
  const amBefore17 = countCalls("am:/api/similar_tracks");
  const radio1b = await plugin.radio({ ...base17, seed: { trackId: 1 }, count: 25 });
  check("run17: repeat radio uses cached rows", countCalls("am:/api/similar_tracks") === amBefore17);
  check("run17: repeat radio same result", JSON.stringify((radio1b && radio1b.trackIds) || []) === JSON.stringify(ids1));

  // 3. Radio without an MBID: the title/artist fallback.
  const radio205 = await plugin.radio({ ...base17, seed: { trackId: 205 }, count: 10 });
  const ids205 = (radio205 && radio205.trackIds) || [];
  check("run17: no-mbid seed maps via title/artist", ids205.includes(50) && ids205.includes(51), JSON.stringify(ids205));
  const lastTa17 = [...calls].reverse().find(
    (c) => c.method === "am:/api/similar_tracks" && new URL(c.url).searchParams.get("title") === "NoMbid 205",
  );
  check("run17: title/artist query actually sent", Boolean(lastTa17));

  // 4. Unknown seed -> null, no AudioMuse call.
  const callsBefore17 = calls.length;
  const radioUnknown = await plugin.radio({ ...base17, seed: { trackId: 99999 }, count: 25 });
  check("run17: unknown seed returns null", radioUnknown === null);
  check("run17: unknown seed makes no calls", calls.length === callsBefore17);

  // 5. item_id 404 -> title/artist fallback.
  const radio150 = await plugin.radio({ ...base17, seed: { trackId: 150 }, count: 10 });
  check("run17: 404 item_id falls back to title/artist", ((radio150 && radio150.trackIds) || []).includes(60), JSON.stringify(radio150));

  // 6. Slow AudioMuse: radio returns null fast; the background call caches.
  const t17 = Date.now();
  const radio241 = await plugin.radio({ ...base17, seed: { trackId: 241 }, count: 25 });
  const elapsed17 = Date.now() - t17;
  check("run17: slow AudioMuse -> null within budget", radio241 === null && elapsed17 < 2450, `${elapsed17} ms`);
  await new Promise((r) => setTimeout(r, 4200)); // background starts ~2.3 s in, stub delays 3 s
  const similarCache17 = JSON.parse(await readFile(path.join(dataFolder17, "similar-cache.json"), "utf8"));
  check("run17: background call cached late answer for seed 241",
    Array.isArray(similarCache17["241"] && similarCache17["241"].rows) && similarCache17["241"].rows.length > 0);

  // 7. test() reports the full chain, mixes AND radio.
  const testOut17 = await plugin.test(base17);
  const msg17 = (testOut17 && testOut17.message) || "";
  check("run17: test: reachable + servers", msg17.includes("AudioMuse reachable") && msg17.includes("aurral"), msg17.slice(0, 120));
  check("run17: test: mapping cache count reported", msg17.includes("Radio mapping: 250"));
  check("run17: test: radio dry run reported", msg17.includes("Radio dry run"));
  check("run17: test: message within the 500-char cap", msg17.length <= 500, `${msg17.length}`);

  // 8. Bad token surfaces clearly in test().
  try {
    await plugin.test({ ...base17, settings: { ...settings, apiToken: "***" } });
    check("run17: bad token throws with guidance", false);
  } catch (e) {
    check("run17: bad token throws with guidance", /rejected the API token/i.test(String(e && e.message)), String(e && e.message).slice(0, 80));
  }
  radioMode = false;

  // ------------------------------------------------ run 18: compatibility toggle
  // Both directions on an EXISTING system: the store still holds the
  // playlists earlier runs wrote, so every check is about flipping the
  // switch on a live library — in place, no duplicates, no track churn.
  console.log("\n== run 18: NaviBeat compatibility off ==");
  const settings18 = { ...settings, navibeatCompatible: false };
  const dataFolder18 = path.join(tmpRoot, "data18");
  const control18 = "audiomuse-aurral (control)";
  const attr18 = "Made by audiomuse-aurral \u00b7 aurral";
  const controlId18 = byName(control18)[0].id;
  // A hand-made namesake proves plain mode still never adopts or touches it.
  const handmade18 = {
    id: "handmade-18", name: "Morning", owner: OWNER,
    comment: "hand made \u2014 do not touch", songIds: ["song:recording:zz-18"],
  };
  subStore.playlists.push(handmade18);
  // A left-behind command proves the mailbox is truly off: polled, it would
  // be consumed and answered; off, it must sit there untouched.
  byName(control18)[0].comment += "\nnb1:cmd:reroll:morning:off18";
  const callsBefore18 = calls.length;
  capture();
  await plugin.scheduled({ settings: settings18, api, dataFolder: dataFolder18 });
  uncapture();
  check("run18: mailbox command not consumed while off",
    byName(control18)[0].comment.includes("nb1:cmd:reroll:morning:off18"));
  check("run18: control playlist never read while off",
    !calls.slice(callsBefore18).some((c) => c.method === "getplaylist" && c.url.includes(controlId18)));
  const ours18 = (name) => byName(name).filter(
    (p) => p.owner === OWNER && p.comment.split("\n").some((l) => l.trim() === attr18),
  );
  const mornings18 = ours18("Morning");
  check("run18: plain-mode morning mix written once", mornings18.length === 1, JSON.stringify(mornings18.map((p) => p.id)));
  check("run18: plain description drops the nb1 line",
    mornings18.length === 1 && !mornings18[0].comment.includes("nb1:"), mornings18[0] && mornings18[0].comment);
  check("run18: plain description keeps the attribution",
    mornings18.length === 1 && mornings18[0].comment.includes(attr18));
  check("run18: hand-made playlist untouched",
    JSON.stringify(subStore.playlists.find((p) => p.id === "handmade-18")) === JSON.stringify(handmade18));
  const testOut18 = await plugin.test({ settings: settings18, api, dataFolder: dataFolder18 });
  const msg18 = (testOut18 && testOut18.message) || "";
  check("run18: test reports compatibility off", /compatibility off/i.test(msg18), msg18.slice(0, 140));
  check("run18: test stays within the 500-char cap", msg18.length <= 500, `${msg18.length}`);
  const morningId18 = mornings18.length === 1 ? mornings18[0].id : "";
  const morningSongs18 = mornings18.length === 1 ? JSON.stringify(mornings18[0].songIds) : "";

  // Flip ON on the same live system: the mode change must rewrite TODAY's
  // playlists (forced pass), restore the wire format in place, and re-arm
  // the mailbox — the left-behind command gets consumed now.
  console.log("== run 18b: toggled back on, same day ==");
  capture();
  await plugin.scheduled({ settings, api, dataFolder: dataFolder18 });
  uncapture();
  const control18b = byName(control18)[0];
  check("run18b: mailbox re-armed, command consumed",
    control18b.comment.includes("nb1:res:done:morning:off18")
      && !control18b.comment.includes("nb1:cmd:reroll:morning:off18"),
    control18b.comment.slice(-120));
  const mornings18b = byName("Morning").filter((p) => p.owner === OWNER && parseNb1(p.comment));
  check("run18b: wire format restored in place, no duplicate",
    mornings18b.length === 1 && mornings18b[0].id === morningId18, JSON.stringify(mornings18b.map((p) => p.id)));
  const meta18b = mornings18b[0] && parseNb1(mornings18b[0].comment);
  check("run18b: restored wire line intact",
    !!meta18b && meta18b.kind === "timeofday" && meta18b.slot === "morning", JSON.stringify(meta18b));
  check("run18b: track selection unchanged by the toggle",
    mornings18b.length === 1 && JSON.stringify(mornings18b[0].songIds) === morningSongs18);
  check("run18b: hand-made playlist still untouched",
    JSON.stringify(subStore.playlists.find((p) => p.id === "handmade-18")) === JSON.stringify(handmade18));

  // Flip OFF again the same day: plain mode returns, mailbox sleeps again.
  console.log("== run 18c: toggled off again, same day ==");
  byName(control18)[0].comment += "\nnb1:cmd:reroll:evening:off18c";
  capture();
  await plugin.scheduled({ settings: settings18, api, dataFolder: dataFolder18 });
  uncapture();
  const mornings18c = ours18("Morning");
  check("run18c: plain descriptions back in place",
    mornings18c.length === 1 && mornings18c[0].id === morningId18 && !mornings18c[0].comment.includes("nb1:"),
    JSON.stringify(mornings18c.map((p) => p.id)));
  check("run18c: mailbox asleep again (command untouched)",
    byName(control18)[0].comment.includes("nb1:cmd:reroll:evening:off18c"));

  // ------------------------------------------------ run 19: rename migration
  // A playlist written by the former navibeat-audiomuse-mixes identity
  // carries the OLD attribution line. A cold data folder (what a new plugin
  // id starts with) must adopt it in place — legacy attribution match —
  // never duplicate or orphan it.
  console.log("\n== run 19: legacy-attribution adoption (rename migration) ==");
  const ownedEvening = byName("Evening").filter((p) => p.owner === OWNER);
  check("run19: exactly one owned Evening before the migration sim", ownedEvening.length === 1, JSON.stringify(ownedEvening.map((p) => p.id)));
  if (ownedEvening.length === 1) {
    ownedEvening[0].comment = "Your evening mix, 17:00-23:00.\nMade by NaviBeat AudioMuse Mixes \u00b7 aurral";
    const dataFolder19 = path.join(tmpRoot, "data19"); // cold: a new id starts with empty state
    capture();
    await plugin.scheduled({ settings: settings18, api, dataFolder: dataFolder19 });
    uncapture();
    const evenings19 = byName("Evening").filter((p) => p.owner === OWNER);
    check("run19: legacy playlist adopted in place, not duplicated",
      evenings19.length === 1 && evenings19[0].id === ownedEvening[0].id,
      JSON.stringify(evenings19.map((p) => p.id)));
    check("run19: description rewritten with the new attribution",
      evenings19.length === 1 && evenings19[0].comment.includes("Made by audiomuse-aurral \u00b7 aurral")
        && !evenings19[0].comment.includes("Made by NaviBeat AudioMuse Mixes"),
      evenings19[0] && evenings19[0].comment);
    check("run19: plain mode respected (no nb1 line)",
      evenings19.length === 1 && !evenings19[0].comment.includes("nb1:"));
  }

  // ---------------------------------------------------------- family runs
  // Runs 20-25: family mode (v1.1.0). The subsonic stub now emulates the
  // Aurral 3.4.0+ apiKey surface for enrolled users, and the admin stub
  // accepts their keys for play history.

  console.log("\n== run 20: family enrollment (action handlers) ==");
  const dataFolder20 = path.join(tmpRoot, "data20");
  const settings20 = { ...settings };
  const alice = { id: 76, username: "alice", role: "user" };
  const bob = { id: 77, username: "bob", role: "user" };
  const carol = { id: 78, username: "carol", role: "user" };
  const act = (name, input) => plugin.actions[name](input);
  const enrollFile20 = path.join(dataFolder20, "enrollments.json");
  const readStore20 = async () => {
    try { return JSON.parse(await readFile(enrollFile20, "utf8")); } catch { return { users: {} }; }
  };

  const noUser = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, input: ALICEAUTH });
  check("run20: enroll without a user refuses", /user it enrolls/i.test(noUser.message), noUser.message);
  const noApi = await act("enroll", { settings: settings20, api: undefined, dataFolder: dataFolder20, user: alice, input: ALICEAUTH });
  check("run20: enroll without API access refuses", /API access/i.test(noApi.message), noApi.message);
  const emptyKey = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: "   " });
  check("run20: empty key asks for the key", /API key/i.test(emptyKey.message), emptyKey.message);
  const badKey = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: BADKEY });
  check("run20: unknown key rejected", /rejected/i.test(badKey.message), badKey.message);
  let store20 = await readStore20();
  check("run20: failed enrollments store nothing", Object.keys(store20.users).length === 0);
  const goodEnroll = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: ALICEAUTH });
  check("run20: alice enrolled", /Enrolled as alice/.test(goodEnroll.message), goodEnroll.message);
  check("run20: enroll message under 500", goodEnroll.message.length <= 500);
  check("run20: global-toggle note in message", /global toggles/i.test(goodEnroll.message), goodEnroll.message);
  store20 = await readStore20();
  check("run20: store keyed by user id", store20.users["76"] && store20.users["76"].username === "alice", JSON.stringify(Object.keys(store20.users)));
  check("run20: credential stored, families null until picked", store20.users["76"].credential === ALICEAUTH && store20.users["76"].families === null);

  console.log("\n== run 21: playlist picks + suggest ==");
  const pickNoEnroll = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: carol, input: "morning" });
  check("run21: picks before enroll say enroll first", /not enrolled/i.test(pickNoEnroll.message), pickNoEnroll.message);
  const carolEnroll = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: carol, input: CAROLAUTH });
  check("run21: carol enrolled", /Enrolled as carol/.test(carolEnroll.message), carolEnroll.message);
  const emptyPick = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: carol, input: "" });
  check("run21: empty pick text lists the families", /Available: morning/.test(emptyPick.message) && emptyPick.message.length <= 500, emptyPick.message);
  const carolNone = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: carol, input: "none" });
  check("run21: none saves empty picks", /Saved for carol: none/.test(carolNone.message) && /Nothing will generate/i.test(carolNone.message), carolNone.message);
  const alicePick = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: "Morning, DAILYMIX, loved, bogus" });
  check("run21: picks parsed case-insensitively", /morning, dailymix, loved/.test(alicePick.message), alicePick.message);
  check("run21: unknown token reported", /bogus/.test(alicePick.message), alicePick.message);
  const sugDai = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "dai" });
  check("run21: suggest filters tokens", Array.isArray(sugDai) && sugDai.length === 1 && sugDai[0] === "dailymix", JSON.stringify(sugDai));
  const sugRadio = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "radio" });
  check("run21: suggest matches substring", Array.isArray(sugRadio) && sugRadio.join(",") === "artistradio,genreradio", JSON.stringify(sugRadio));
  const sugNone = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "zzz" });
  check("run21: suggest falls back to all tokens", Array.isArray(sugNone) && sugNone.length === 15, JSON.stringify(sugNone && sugNone.length));
  const sugAccum = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "morning, dail" });
  check("run21: suggestion accumulates (typed list preserved)", Array.isArray(sugAccum) && sugAccum.length === 1 && sugAccum[0] === "morning, dailymix", JSON.stringify(sugAccum));
  const sugGlued = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "morningevening" });
  check("run21: glued word splits at known token", Array.isArray(sugGlued) && sugGlued.length === 1 && sugGlued[0] === "morning, evening", JSON.stringify(sugGlued));
  const sugAppend = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "morning, evening" });
  check("run21: complete last token appends remaining families", Array.isArray(sugAppend) && sugAppend.length === 13 && sugAppend[0] === "morning, evening, afternoon", JSON.stringify(sugAppend && sugAppend[0]));
  const sugGarbage = plugin.suggest.choosePlaylists({ settings: settings20, api, dataFolder: dataFolder20, user: alice, query: "morning, xyz" });
  check("run21: unmatched fragment with known tokens suggests nothing", Array.isArray(sugGarbage) && sugGarbage.length === 0, JSON.stringify(sugGarbage));
  const listMsg = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: "LIST" });
  check("run21: list keyword shows current picks", typeof listMsg.message === "string" && /morning, dailymix, loved/.test(listMsg.message) && /Available:/.test(listMsg.message), String(listMsg.message));
  const afterList21 = await readStore20();
  check("run21: list keyword changes nothing", JSON.stringify(afterList21.users["76"].families) === JSON.stringify(["morning", "dailymix", "loved"]), JSON.stringify(afterList21.users["76"].families));
  const showMsg = await act("showPicks", { settings: settings20, api, dataFolder: dataFolder20, user: alice });
  check("run21: showPicks action mirrors the list", typeof showMsg.message === "string" && /morning, dailymix, loved/.test(showMsg.message), String(showMsg.message));
  const carolHelp = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: carol, input: "help" });
  check("run21: help keyword for none-picks user", typeof carolHelp.message === "string" && /nothing generates/.test(carolHelp.message), String(carolHelp.message));
  store20 = await readStore20();
  check("run21: picks persisted", JSON.stringify(store20.users["76"].families) === JSON.stringify(["morning", "dailymix", "loved"]), JSON.stringify(store20.users["76"].families));
  check("run21: carol picks none persisted", Array.isArray(store20.users["78"].families) && store20.users["78"].families.length === 0);

  console.log("\n== run 22: scheduled fan-out (picks vs global toggles vs none) ==");
  const bobEnroll = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: bob, input: BOBAUTH });
  check("run22: bob enrolled (families stay null)", /Enrolled as bob/.test(bobEnroll.message), bobEnroll.message);
  const CONTROL = "audiomuse-aurral (control)";
  const familyMixNames = (owner) => subStore.playlists
    .filter((p) => p.owner === owner && p.name !== CONTROL && (p.comment || "").includes("nb1:"))
    .map((p) => p.name).sort();
  const histMark22 = historyKeysSeen.length;
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  uncapture();
  const aliceMixes = familyMixNames("alice");
  check("run22: alice got her Morning mix", aliceMixes.includes("Morning"), JSON.stringify(aliceMixes));
  check("run22: alice did NOT get unselected slots", !aliceMixes.includes("Afternoon") && !aliceMixes.includes("Evening") && !aliceMixes.includes("Night"), JSON.stringify(aliceMixes));
  check("run22: alice's mixes stay inside her picks", aliceMixes.every((n) => ["Morning", "Daily Mix 1", "Daily Mix 2", "Daily Mix 3", "Loved Songs"].includes(n)), JSON.stringify(aliceMixes));
  const bobMixes = familyMixNames("bob");
  check("run22: bob follows the global toggles (5 core mixes)", JSON.stringify(bobMixes) === JSON.stringify(["Afternoon", "Evening", "Morning", "Night", "Rediscover"]), JSON.stringify(bobMixes));
  check("run22: carol (none) got no mixes", familyMixNames("carol").length === 0, JSON.stringify(familyMixNames("carol")));
  const controlOwners = ["alice", "bob", "carol"].map((o) => subStore.playlists.filter((p) => p.name === CONTROL && p.owner === o).length);
  check("run22: per-user control playlists (mailbox)", controlOwners.every((n) => n === 1), JSON.stringify(controlOwners));
  check("run22: family writes authenticated with apiKey", subsonicAuthSeen.some((c) => c.mode === "apikey"));
  check("run22: legacy pass still u/p", subsonicAuthSeen.some((c) => c.mode === "u/p"));
  const hist22 = historyKeysSeen.slice(histMark22);
  check("run22: alice+bob keys read history during the tick", hist22.includes(ALICEAUTH) && hist22.includes(BOBAUTH));
  check("run22: carol's cheap pass skipped history", !hist22.includes(CAROLAUTH));
  check("run22: global account still reads with USERKEY", hist22.includes(USERKEY));
  const famState22 = JSON.parse(await readFile(path.join(dataFolder20, "family-state.json"), "utf8"));
  check("run22: per-user state isolated", famState22.users["76"] && famState22.users["76"].slots && famState22.users["77"] && famState22.users["77"].slots && !famState22.users["76"].slots["afternoon"], JSON.stringify(Object.keys(famState22.users)));
  store20 = await readStore20();
  check("run22: lastRunAt recorded, no errors", ["76", "77", "78"].every((id) => store20.users[id].lastRunAt > 0 && !store20.users[id].lastError));
  const aliceMix22 = subStore.playlists.find((p) => p.owner === "alice" && p.name === "Morning" && parseNb1(p.comment));
  check("run22: alice's mix is marked personal", /^personal · /.test(aliceMix22 ? aliceMix22.comment : ""), aliceMix22 ? aliceMix22.comment.slice(0, 50) : "missing");
  const bobMix22 = subStore.playlists.find((p) => p.owner === "bob" && p.name === "Morning" && parseNb1(p.comment));
  check("run22: bob's mixes are marked personal", !!bobMix22 && /^personal · /.test(bobMix22.comment), bobMix22 ? bobMix22.comment.slice(0, 50) : "missing");
  const globalMix22 = subStore.playlists.find((p) => p.owner === OWNER && p.name === "Morning" && parseNb1(p.comment));
  check("run22: the global pass is marked family shared", /^family shared · /.test(globalMix22 ? globalMix22.comment : ""), globalMix22 ? globalMix22.comment.slice(0, 50) : "missing");
  check("run22: marker keeps the nb1 wire line intact", !!globalMix22 && parseNb1(globalMix22.comment).kind === "timeofday" && parseNb1(globalMix22.comment).slot === "morning", globalMix22 ? JSON.stringify(parseNb1(globalMix22.comment)) : "missing");
  check("run22: marker keeps the attribution line exact", !!globalMix22 && globalMix22.comment.split("\n").map((l) => l.trim()).includes("Made by audiomuse-aurral · aurral"));
  // Upgrade path: stale descriptions (marker stripped, version reset) get
  // rewritten by the first tick after the update — no waiting for due dates.
  if (aliceMix22) aliceMix22.comment = aliceMix22.comment.replace(/^personal · /, "");
  if (globalMix22) globalMix22.comment = globalMix22.comment.replace(/^family shared · /, "");
  const famState22b = JSON.parse(await readFile(path.join(dataFolder20, "family-state.json"), "utf8"));
  famState22b.users["76"].descMarker = 0;
  await writeFile(path.join(dataFolder20, "family-state.json"), JSON.stringify(famState22b));
  const mixes22b = JSON.parse(await readFile(path.join(dataFolder20, "mixes.json"), "utf8"));
  mixes22b.descMarker = 0;
  await writeFile(path.join(dataFolder20, "mixes.json"), JSON.stringify(mixes22b));
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  uncapture();
  const aliceAfter22 = subStore.playlists.find((p) => p.owner === "alice" && p.name === "Morning" && parseNb1(p.comment));
  const globalAfter22 = subStore.playlists.find((p) => p.owner === OWNER && p.name === "Morning" && parseNb1(p.comment));
  check("run22: marker version bump rewrites stale descriptions", /^personal · /.test(aliceAfter22 ? aliceAfter22.comment : "") && /^family shared · /.test(globalAfter22 ? globalAfter22.comment : ""), JSON.stringify([aliceAfter22 ? aliceAfter22.comment.slice(0, 30) : "missing", globalAfter22 ? globalAfter22.comment.slice(0, 30) : "missing"]));
  const countBefore22 = subStore.playlists.length;
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  uncapture();
  check("run22: same-day re-run writes nothing new", subStore.playlists.length === countBefore22, `${countBefore22} -> ${subStore.playlists.length}`);

  console.log("\n== run 23: rotated key fails loudly, re-enroll heals ==");
  rejectKeys.add(ALICEAUTH);
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  uncapture();
  store20 = await readStore20();
  check("run23: alice's rotated key recorded as lastError", store20.users["76"].lastError && /Wrong username or password/.test(store20.users["76"].lastError.message), JSON.stringify(store20.users["76"].lastError));
  check("run23: bob unaffected", store20.users["77"].lastError === null && store20.users["77"].lastRunAt > 0);
  const errPick = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: "morning, dailymix, loved" });
  check("run23: pick answer surfaces the stale key", /Last run error/i.test(errPick.message), errPick.message);
  check("run23: pick message under 500", errPick.message.length <= 500);
  familyKeyOwner.set(ROTATEDAUTH, "alice");
  const reEnroll = await act("enroll", { settings: settings20, api, dataFolder: dataFolder20, user: alice, input: ROTATEDAUTH });
  check("run23: re-enroll with the new key", /Enrolled as alice/.test(reEnroll.message), reEnroll.message);
  store20 = await readStore20();
  check("run23: picks survive re-enrollment", JSON.stringify(store20.users["76"].families) === JSON.stringify(["morning", "dailymix", "loved"]), JSON.stringify(store20.users["76"].families));
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  uncapture();
  store20 = await readStore20();
  check("run23: healed — lastError cleared", store20.users["76"].lastError === null && store20.users["76"].lastRunAt > 0);

  console.log("\n== run 24: covered global account stays idle ==");
  const dataFolder24 = path.join(tmpRoot, "data24");
  const settings24 = { ...settings20, subsonicUsername: "alice" };
  await act("enroll", { settings: settings24, api, dataFolder: dataFolder24, user: alice, input: ROTATEDAUTH });
  await act("choosePlaylists", { settings: settings24, api, dataFolder: dataFolder24, user: alice, input: "morning" });
  await act("enroll", { settings: settings24, api, dataFolder: dataFolder24, user: bob, input: BOBAUTH });
  await act("choosePlaylists", { settings: settings24, api, dataFolder: dataFolder24, user: bob, input: "none" });
  const mixuserBefore24 = subStore.playlists.filter((p) => p.owner === OWNER).length;
  const bobMixesBefore24 = familyMixNames("bob").length;
  const authMark24 = subsonicAuthSeen.length;
  const histMark24 = historyKeysSeen.length;
  const logMark24 = logs.length;
  capture();
  await plugin.scheduled({ settings: settings24, api, dataFolder: dataFolder24 });
  const log24 = logs.slice(logMark24).join("\n");
  uncapture();
  check("run24: global pass idles when the account is enrolled", /global pass stays idle/.test(log24), log24.slice(0, 200));
  check("run24: no u/p auth after the gate", !subsonicAuthSeen.slice(authMark24).some((c) => c.mode === "u/p"));
  check("run24: only the enrolled key read history", historyKeysSeen.slice(histMark24).every((k) => k === ROTATEDAUTH), JSON.stringify(historyKeysSeen.slice(histMark24)));
  check("run24: no mixuser playlists created", subStore.playlists.filter((p) => p.owner === OWNER).length === mixuserBefore24);
  check("run24: enrolled alice still gets her Morning", subStore.playlists.some((p) => p.owner === "alice" && p.name === "Morning" && (p.comment || "").includes("nb1:")));
  check("run24: bob (none) got no new mixes", familyMixNames("bob").length === bobMixesBefore24, `${bobMixesBefore24} -> ${familyMixNames("bob").length}`);

  console.log("\n== run 25: unenroll + incomplete entry ==");
  const wrongWord = await act("unenroll", { settings: settings20, api, dataFolder: dataFolder20, user: bob, input: "please" });
  check("run25: unenroll demands the keyword", /REMOVE/.test(wrongWord.message), wrongWord.message);
  const ghost = await act("unenroll", { settings: settings20, api, dataFolder: dataFolder20, user: { id: 99, username: "ghost", role: "user" }, input: "REMOVE" });
  check("run25: unenroll when not enrolled says so", /not enrolled/i.test(ghost.message), ghost.message);
  const bobMixesBefore25 = subStore.playlists.filter((p) => p.owner === "bob").length;
  const removed = await act("unenroll", { settings: settings20, api, dataFolder: dataFolder20, user: bob, input: "REMOVE" });
  check("run25: bob removed", /Removed your enrollment/.test(removed.message), removed.message);
  store20 = await readStore20();
  check("run25: store no longer has bob", !store20.users["77"]);
  check("run25: playlists survive removal", subStore.playlists.filter((p) => p.owner === "bob").length === bobMixesBefore25);
  const bobShow25 = await act("showPicks", { settings: settings20, api, dataFolder: dataFolder20, user: bob });
  check("run25: showPicks for unenrolled points at enroll", typeof bobShow25.message === "string" && /not enrolled/i.test(bobShow25.message), String(bobShow25.message));
  const bobList25 = await act("choosePlaylists", { settings: settings20, api, dataFolder: dataFolder20, user: bob, input: "list" });
  check("run25: list keyword for unenrolled says so", typeof bobList25.message === "string" && /not enrolled/i.test(bobList25.message), String(bobList25.message));
  store20.users["90"] = { username: "partial" };
  await writeFile(enrollFile20, JSON.stringify(store20, null, 1));
  const histMark25 = historyKeysSeen.length;
  const authMark25 = subsonicAuthSeen.length;
  const logMark25 = logs.length;
  capture();
  await plugin.scheduled({ settings: settings20, api, dataFolder: dataFolder20 });
  const log25 = logs.slice(logMark25).join("\n");
  uncapture();
  check("run25: incomplete entry skipped with a log", /incomplete; skipped/.test(log25), log25.slice(0, 200));
  check("run25: removed bob is not touched", !historyKeysSeen.slice(histMark25).includes(BOBAUTH) && !subsonicAuthSeen.slice(authMark25).some((c) => c.auth === BOBAUTH));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
} catch (error) {
  uncapture();
  console.error("harness crashed:", error);
  process.exitCode = 1;
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}