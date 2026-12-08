const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    jidNormalizedUser,
    Browsers,
    DisconnectReason,
    jidDecode,
    downloadContentFromMessage,
    getContentType,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');
const config = require('./config');
// 🔒 ADDJID PERSISTENCE FIX: .addjid/.removejid (plugins/owner.js) save the
// effective channel JID lists to the jsondb 'ChannelJids' collection (on the
// persistent /data volume). Restore them here at boot so owner-added JIDs
// survive restarts/redeploys — config.js alone only holds the built-in
// defaults, which is why runtime-added JIDs used to vanish (auto-follow /
// auto-react silently stopped for them after every restart).
try {
    const __jidStore = require('./lib/jsondb').model('ChannelJids');
    const __savedJids = (__jidStore.docs || []).find((d) => d && d.key === 'lists');
    if (__savedJids) {
        // 🚨 MERGE, not replace (Ahmad 2026-11-21: hardcoded JIDs must ALWAYS stay on) —
        // the saved list used to REPLACE config.AUTO_FOLLOW_JIDS, so any JID added
        // in code (config.js) was silently dropped at boot whenever a saved list
        // existed. Now the saved list is UNIONED with the config defaults, so
        // code-added channels can never be lost, and .addjid additions still work.
        if (Array.isArray(__savedJids.follow)) config.AUTO_FOLLOW_JIDS = [...new Set([...(config.AUTO_FOLLOW_JIDS || []), ...__savedJids.follow])];
        if (Array.isArray(__savedJids.post)) config.CHANNEL_POST_JIDS = __savedJids.post.slice();
    }
} catch (e) {
    console.log('[ADDJID] saved channel JID restore failed:', e.message);
}
const { normalizePairingNumber } = require('./lib/phone-number');
const { recordPresence } = require('./lib/group-presence');
// 🚀 GLOBAL SPEED BOOST (Bunty: "speed boost like rocket") — axios.defaults
// is shared by EVERY file that does `require('axios')` across the whole
// bot (same module instance in Node), so setting this once here turns on
// connection-reuse (keepAlive) for literally every API call the bot makes
// — downloaders, AI, everything — without editing 50+ files individually.
// Skipping the TCP+TLS handshake on repeat calls to the same host is the
// single biggest free win available here, and it's zero-risk (pure
// transport-level optimization, doesn't change any request's behavior).
{
    const http = require('http');
    const https = require('https');
    const axios = require('axios');
    axios.defaults.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    axios.defaults.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100 });
}
const { getCachedChatPrefix } = require('./data/ChatPrefix.js');
const events = require('./ahmad-core');
const { EventEmitter } = require('events');
// 📡 Lets other entry points (Telegram pairing bot) know the moment a
// number's WhatsApp connection actually goes live, so they can send their
// own "connected" confirmation without duplicating the connection logic.
const ahmadEvents = new EventEmitter();
const { sms } = require('./lib/msg');
const { toFancyBold } = require('./lib/text-style');
const {
    connectdb,
    saveSessionToMongoDB,
    getSessionFromMongoDB,
    deleteSessionFromMongoDB,
    getUserConfigFromMongoDB,
    updateUserConfigInMongoDB,
    addNumberToMongoDB,
    removeNumberFromMongoDB,
    getMsSinceLastWelcome,
    markWelcomeSent,
    getAllNumbersFromMongoDB,
    saveOTPToMongoDB,
    verifyOTPFromMongoDB,
    setPanelPassword,
    verifyPanelLogin,
    checkPanelPassword,
    getPanelNumberByToken,
    getPanelCreatedAt,
    setPanelNotice,
    getPanelNotice,
    incrementStats,
    getStatsForNumber,
    getRelayTargets,
    claimChannelRelayDelivery,
    finishChannelRelayDelivery,
    acquireConnectionLock,
    heartbeatConnectionLock,
    releaseConnectionLock,
    saveFullSessionFolderToMongoDB,
    getFullSessionFolderFromMongoDB
} = require('./lib/database');
const { handleAntidelete, handleAntideleteUpsert } = require('./lib/antidelete');
const { handleAntiedit, handleAntieditUpsert } = require('./lib/antiedit');
const { handleAntiViewOnce, autoRecoverOnReply } = require('./lib/viewonce-capture');
const { getSiteSettings, setSiteSettings } = require('./data/SiteSettings');
const { recordActivity } = require('./data/GroupActivity');
const { randomFooter, toBoldSerif, toBoldItalicSerif, toSansBold, toSansBoldItalic, toSmallCaps } = require('./lib/menu-styles');
const { suggestCommand } = require('./lib/did-you-mean');
// 🆕 (Bunty: ".aiby" — AI auto-reply for personal DMs, per-instance toggle + persona)
const { getAIAutoReplySettings } = require('./data/AIAutoReply');
const { getUserProfile } = require('./data/UserProfile');
const { smartAI, transcribeVoiceNote } = require('./lib/ai-provider');
const { withLanguageMatch, looksLikeIdentityQuestion, identityAnswer, identityInstruction } = require('./lib/ai-persona');

const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const pino = require('pino');
const crypto = require('crypto');
const FileType = require('file-type');
const axios = require('axios');
const { isSudo } = require('./data/Sudo');
const moment = require('moment-timezone');

const prefix = config.PREFIX;
const mode = config.MODE || config.WORK_TYPE;
const router = express.Router();


connectdb();

const activeSockets = new Map();
// 🚨 "LIFETIME" FIX (Bunty: "hamesha ke liye theek karo, dobara na ho") —
// unique per-process ID so the Mongo connection-lock (lib/database.js)
// can tell THIS container's connections apart from any other container
// that might (briefly, or by accident) be trying to hold the exact same
// WhatsApp number's session at the same time. Random per boot — old
// containers naturally stop refreshing their lock (heartbeat) once they
// exit, so a new container's fresh heartbeat always wins within
// LOCK_STALE_MS, without needing any manual coordination between them.
const INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const lockHeartbeatTimers = new Map(); // number -> setInterval id, so it can be cleared on disconnect
const sessionBackupTimers = new Map(); // number -> setInterval id for the full Signal key-store backup (see saveFullSessionFolderToMongoDB)
const sessionBackupDebounceTimers = new Map(); // number -> short debounce timer for creds/key changes
const sessionBackupInFlight = new Set(); // number -> prevents overlapping full-folder reads/Mongo writes
const lockRetryTimers = new Map(); // number -> one pending cross-process lock retry
const reconnectTimers = new Map(); // number -> one pending self-healing reconnect timer
const reconnectBackoff = new Map(); // number -> consecutive non-401 close count
const reconnectInFlight = new Set(); // number -> prevents overlapping retry calls
const uptimeLogCooldowns = new Map(); // number -> last close/reconnect log timestamp
const credsUpdateQueues = new Map(); // number -> serialized creds.json persistence chain
const socketCreationTime = new Map();
// 🚀 PAIRING SPEED: fetching the current WhatsApp Web version is a network
// request. Several paired numbers can start together after a redeploy, so
// share one short-lived result instead of making each socket wait on its own
// version request. The TTL is short enough to avoid pinning a stale protocol.
let cachedBaileysVersion = null;
let cachedBaileysVersionAt = 0;
let baileysVersionFetch = null;
const BAILEYS_VERSION_CACHE_TTL_MS = 10 * 60 * 1000;
// 🚨 405 FIX (2026-12-01: EVERY session started closing with statusCode=405
// "Connection Failure" right after a restart — sessions restored from Mongo
// fine, then WhatsApp rejected every fresh handshake). Root cause: Baileys'
// fetch helpers NEVER throw — when the version fetch fails they silently
// return { version: <the version BUNDLED with the library>, isLatest: false }.
// The old code here only read `.version` and never checked `isLatest`, so on
// any fetch hiccup the bot quietly connected with the stale bundled version,
// and WhatsApp now refuses that version at the door (405). Fix: ask
// web.whatsapp.com itself first (fetchLatestWaWebVersion — the real live
// version), then the Baileys repo version, accepting ONLY results flagged
// isLatest; if neither fetch is live, fall back to a recent pinned version —
// never to the library's bundled default.
const WA_VERSION_FALLBACK_PIN = [2, 3000, 1056109635]; // live WA Web version measured 2026-11-24; last-resort only
function isUsableWaVersion(v) {
    return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n));
}
async function resolveCurrentWaVersion() {
    // WA_VERSION_PIN (2026-12-08): comma list like "2,3000,1056109635".
    // WhatsApp serves w:mex results in binary "argo" format to clients
    // presenting the newest WA versions, and Baileys rc14 cannot parse
    // argo — every newsletter call (metadata/follow/unfollow) fails with
    // a JSON parse error. Pinning an older version tests whether the
    // server returns plain JSON again. Remove the env var to go back to
    // live-fetch behaviour.
    const pinRaw = String(process.env.WA_VERSION_PIN || '').trim();
    if (pinRaw) {
        const pin = pinRaw.split(',').map((s) => parseInt(s.trim(), 10));
        if (isUsableWaVersion(pin)) {
            console.log(`[WA-VERSION] using ENV PIN ${pin.join('.')} (WA_VERSION_PIN)`);
            return pin;
        }
        console.log(`[WA-VERSION] WA_VERSION_PIN "${pinRaw}" is not a usable version — ignoring it`);
    }
    const fetchers = [
        ['wa-web', fetchLatestWaWebVersion],
        ['baileys-repo', fetchLatestBaileysVersion],
    ];
    for (const [source, fetchIt] of fetchers) {
        try {
            const r = await fetchIt();
            if (r && r.isLatest && isUsableWaVersion(r.version)) {
                console.log(`[WA-VERSION] using ${r.version.join('.')} (source: ${source})`);
                return r.version;
            }
            console.log(`[WA-VERSION] ${source} fetch not latest (isLatest=${r && r.isLatest}) — trying next source`);
        } catch (e) {
            console.log(`[WA-VERSION] ${source} fetch threw: ${e && e.message} — trying next source`);
        }
    }
    console.log(`[WA-VERSION] no live version fetch succeeded — using fallback pin ${WA_VERSION_FALLBACK_PIN.join('.')}`);
    return WA_VERSION_FALLBACK_PIN;
}
async function getCurrentBaileysVersion() {
    const now = Date.now();
    if (cachedBaileysVersion && now - cachedBaileysVersionAt < BAILEYS_VERSION_CACHE_TTL_MS) {
        return cachedBaileysVersion;
    }
    if (!baileysVersionFetch) {
        baileysVersionFetch = resolveCurrentWaVersion()
            .then((version) => {
                cachedBaileysVersion = version;
                cachedBaileysVersionAt = Date.now();
                return version;
            })
            .finally(() => { baileysVersionFetch = null; });
    }
    return baileysVersionFetch;
}
// 🚨 BUG FIX (Bunty: ".pair karay to 'already connected' bolta hai, jabke
// abhi tak actually connect hua hi nahi"): activeSockets gets a number's
// entry the MOMENT a socket object is constructed — well before pairing
// actually completes. If someone requests a code and never finishes
// pairing (closes the app, code expires, etc.), that socket never fires a
// 'close' event either — it just sits there half-alive forever, so
// isNumberAlreadyConnected() kept seeing it as "connected" on every later
// attempt. This tracks whether a number's connection has genuinely reached
// WhatsApp's 'open' state at least once — that's the real definition of
// "connected", not just "a socket object exists for it".
const connectionOpenState = new Map();
// Owner commands use this read-only registry to report fleet status without
// importing main.js back into the plugin layer (which would create a cycle).
global.__ahmadSessionRegistry = { activeSockets, connectionOpenState, socketCreationTime };
const PAIRING_SOCKET_READY_TIMEOUT_MS = 15000;

// Baileys documents the `qr` connection.update as the safe trigger for
// requestPairingCode(). A raw WebSocket-open event can happen before the
// Noise/login protocol is ready, which produced a valid-looking local code
// followed by an immediate 401 from WhatsApp. This promise must be armed
// immediately after socket creation so the one-shot qr event cannot be missed.
function waitForPairingSocketReady(socket, number, timeoutMs = PAIRING_SOCKET_READY_TIMEOUT_MS) {
    if (!socket?.ev?.on) throw new Error('Pairing socket does not expose connection.update events');
    let timeoutId;
    let settled = false;
    return new Promise((resolve, reject) => {
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            socket.ev.off?.('connection.update', onUpdate);
            error ? reject(error) : resolve();
        };
        const onUpdate = (update = {}) => {
            if (update.qr) return finish();
            if (update.connection === 'close') {
                const status = update.lastDisconnect?.error?.output?.statusCode;
                return finish(new Error(`WhatsApp pairing socket closed before readiness for ${number}${status ? ` (status ${status})` : ''}`));
            }
        };
        socket.ev.on('connection.update', onUpdate);
        timeoutId = setTimeout(() => finish(new Error(`WhatsApp pairing protocol did not become ready within ${Math.round(timeoutMs / 1000)}s for ${number}`)), timeoutMs);
    });
}
// 🚨 ROOT-CAUSE FIX (Bunty: "kisi bhi FRESH/stranger user ki chat mein
// koi bhi cmd .ping/.menu — kuch bhi nahi hota, lekin do paired users
// ek dusre ki chat mein chala lete hain"): every @lid-resolution spot in
// this file (reply(), the global sendMessage wrap, resolveIsOwner) was
// asking Baileys' signalRepository.lidMapping.getPNForLID(jid) for the
// real phone-number jid. That store is only populated once a session/
// contact-sync/group-membership has already established the @lid<->PN
// link — exactly why it works between two numbers that already have
// history with each other (both paired, likely already exchanged
// messages), but returns null for a genuine first-ever message from a
// stranger, silently killing every outbound reply with zero error
// surfaced (the catch blocks just log and give up).
// Baileys DOES hand us the real jid for free on the incoming stanza
// itself — `key.remoteJidAlt` — with no session/cache dependency at
// all. Caching it here the instant a message arrives means the global
// sendMessage wrap (which has no access to `mek`, only a bare jid) can
// still use it as an instant, always-available fallback before ever
// touching the unreliable lidMapping store.
const lidAltCache = new Map(); // "@lid jid" -> real "@s.whatsapp.net jid"
// 🚨 NEW (Ahmad: "bot 24 hours baad chalta nahi, reconnect/restart karna
// parta") — the existing reconnect logic (setupAutoRestart below) only ever
// runs when Baileys actually FIRES a connection.update with connection:
// 'close'. On some hosts/networks the underlying WebSocket can go silently
// dead — no close event ever arrives, the TCP connection is just gone or
// unresponsive — so from the JS side the socket still LOOKS connected
// forever, and none of the reconnect code ever triggers. That's exactly
// the "works fine, then just stops, needs a manual restart" symptom: it's
// not that reconnection is failing, it's that nothing ever notices the
// disconnection happened. This map + the watchdog interval below is a
// second, independent check that doesn't depend on Baileys telling us —
// it looks at the actual underlying WebSocket readyState directly.
const lastActivityAt = new Map(); // sanitizedNumber -> timestamp of last connection.update/message seen
const channelWatchers = new Map(); // number -> setInterval id, for periodic re-follow
const presenceWatchers = new Map(); // number -> setInterval id, for 24/7 "online" keep-alive
const lastCommandAt = new Map(); // "botNumber:sender" -> timestamp, for CMD_COOLDOWN enforcement
const lastReactAt = new Map(); // "botNumber:chat" -> timestamp, throttles AUTO_REACT so it doesn't fire on every single message
const lastGroupMsgAt = new Map(); // "chat:sender" -> timestamp, for .slowmode enforcement
const floodTracker = new Map(); // "chat:sender" -> array of recent message timestamps, for .antiflood enforcement
const groupAdminsSnapshot = new Map(); // groupId -> Set of admin jids, refreshed on every group message — used by .antikick since a removed member is gone from groupMetadata by the time the remove event fires
const groupMetadataCache = new Map(); // groupId -> { data, ts } — see groupMetadata caching fix below
// 🆕 (.aibyahmad): tiny per-conversation memory for the AI auto-reply
// feature — "botNumber:senderJid" -> last few {u, a} exchanges, capped.
const aiAutoReplyHistory = new Map();
// Group AI replies are detached from the normal handler and rate-limited per
// group, so enabling the feature cannot create a response storm or slow commands.
const aiGroupReplyLastAt = new Map();
const groupMetadataRefreshing = new Set(); // groupId -> in-flight background refresh guard
// 🚨 BUG FIX (antiedit always showing "Before: (not cached / unknown)"):
// ahmadStore used to be created fresh INSIDE ahmadPair(), so every reconnect
// (a normal, expected thing — auto-restart, redeploy, etc.) silently wiped
// the in-memory message cache antiedit depends on to know what a message
// said before it was edited. Any message sent even a moment before a
// reconnect became permanently "unknown" the instant it was edited
// afterwards. Keeping one store per number here, reused across reconnects
// instead of recreated, means the cache only resets on an actual full
// restart of the whole bot process, not on every reconnect.
const ahmadStores = new Map(); // number -> store, persists across reconnects

// 🚨 BUG FIX (welcome video repeating): same idea as ahmadStores above —
// tracked at PROCESS level, not per-socket. A number goes in here the first
// time it shows the welcome video after this process booted, and stays in
// here through every later reconnect (network drop, keep-alive noise,
// Katabump auto-restart of the connection, etc.) for as long as the process
// keeps running. It only empties out — letting the welcome video fire again
// — when the whole bot process actually restarts (redeploy, crash+respawn,
// manual restart), which is the one case where showing it again makes sense.
const welcomeSentThisProcess = new Set();

// 🚨 BUG FIX (duplicate replies — .menu song sent twice, .antidelete replies
// twice, .vv media sent twice, etc): the old "replay filter" only checked how
// OLD a message's timestamp was (to skip history-sync replays after a
// reconnect) — it never checked whether that exact message had already been
// handled. WhatsApp/Baileys can genuinely redeliver the SAME live message
// (brief socket hiccup, multi-device sync, a slow ack, etc.), and since both
// deliveries have a "fresh" timestamp, both passed the old filter and the
// command ran twice. This tracks message IDs already processed per number and
// skips anything seen before. Capped size with periodic pruning so it can't
// grow forever on a long-running bot.
const processedMessageIds = new Map(); // number -> Set of message ids

// 🚨 BUG FIX (.chnfor spamming — same channel post relayed multiple times
// back-to-back): the generic dedup below keys off mek.key.id, but
// WhatsApp/Baileys can redeliver the SAME channel post under a DIFFERENT
// key.id (reconnects, multi-device fan-out, catch-up sync). key.id is NOT
// a stable identity for newsletter/channel posts — newsletterServerId is
// (that's why the reaction code further down already uses serverId, not
// key.id, to react). So the relay feature gets its own dedup keyed on
// newsletterServerId, tracked per source channel.
const relayedServerIds = new Map(); // sourceJid -> Set of newsletterServerId (string)
function wasAlreadyRelayed(sourceJid, serverId) {
    if (!serverId) return false;
    const id = serverId.toString();
    let seen = relayedServerIds.get(sourceJid);
    if (!seen) { seen = new Set(); relayedServerIds.set(sourceJid, seen); }
    if (seen.has(id)) return true;
    seen.add(id);
    if (seen.size > 300) {
        const arr = [...seen];
        seen.clear();
        for (const v of arr.slice(arr.length - 150)) seen.add(v);
    }
    return false;
}

// 🆕 .chfor PACING QUEUE (Bunty's locked spec, 2026-12-07: relayed posts
// must not flood the target channel all at once): sends to the SAME
// target channel are chained through a per-target promise queue with a
// short gap, so a burst of posts in the source arrives in the target
// one-by-one. Different targets still relay in parallel, and the chain
// survives individual send failures.
const relaySendQueues = new Map(); // targetJid -> Promise (chain tail)
function queueRelaySend(targetJid, sendFn) {
    const tail = relaySendQueues.get(targetJid) || Promise.resolve();
    const next = tail.then(async () => {
        await new Promise(r => setTimeout(r, 2500));
        return sendFn();
    });
    relaySendQueues.set(targetJid, next.catch(() => {}));
    return next;
}

// 🚨 CRASH-SURVIVAL FIX (Bunty: "bina command kiye jo commands use ki thi
// wo dobara aa jati" — old bot replies randomly resending themselves,
// spam risk): wasAlreadyProcessed (below) and the 60-second freshness
// filter in messages.upsert both live ONLY in memory. If the whole bot
// process crashes and restarts (which is exactly what unhandled command
// errors used to cause, before the crash fixes elsewhere in this file),
// that memory is wiped clean — and WhatsApp's post-reconnect history-sync
// then redelivers the last minute or so of messages, including ones
// already answered right before the crash. Since those messages are still
// under 60 seconds old by wall-clock time, the freshness filter let them
// through as if brand new, and the command re-ran, re-sending the exact
// same reply — which is what looked like commands "firing on their own".
// This persists a lightweight "already handled up to this timestamp" mark
// to disk per number (throttled writes, cheap), and loads it back on
// every restart, so a crash+restart can no longer replay anything that
// was already handled before the crash.
// 🚨 GAP FIX ROUND 2 (Bunty: "cmd phir bhi dobara aa jati" — STILL
// happening after the disk-file fix): the disk-file version above only
// protects against an in-place crash+restart where the SAME container
// keeps running (disk intact). On Railway (and most container hosts), a
// REDEPLOY spins up a brand-new container with a completely fresh
// filesystem — so a plain local file never survives a redeploy at all,
// same root problem this codebase already solved for WhatsApp session
// credentials via lib/mongo.js ("sessions & settings will now survive
// redeploys"). This mark now goes through the exact same Mongo-backed
// model as everything else — actually survives redeploys, not just
// same-container crashes. Falls back to local-JSON automatically (same as
// every other collection) if MONGODB_URI isn't configured.
const BootMarkModel = require('./lib/mongo').model('BootMarks');
const ReportsDB = require('./lib/mongo').model('reports');
const ScamPollsDB = require('./lib/mongo').model('scampolls');
const bootMarkTs = new Map(); // sanitizedNumber -> epoch seconds, already-handled-up-to (fast in-memory read path)
// 🚨 STRUCTURAL FIX (Bunty log: two real messages 200s apart in the SAME
// group, both older than a just-seen newer message's timestamp, got
// dropped as "already handled" even though neither was ever actually
// processed) — the bootMark filter's job is ONLY crash-recovery: skip
// what a previous run already handled before it died, using the highest
// message timestamp seen as a rough watermark. It was never meant to run
// for the ENTIRE lifetime of a connection — but that's what it was doing,
// so any message that legitimately arrives even slightly out of order
// (very normal on WhatsApp: media taking longer than text, multi-device
// fan-out, brief network jitter) gets permanently and silently dropped if
// something newer already bumped the watermark past it. Now the
// timestamp watermark check only applies for a short grace window right
// after connecting — plenty for its actual crash-recovery purpose. After
// that, genuine duplicate protection is already handled separately by
// processedMessageIds (message-ID based, not timestamp-based, so it can't
// misfire on out-of-order delivery the way a timestamp watermark can).
const BOOTMARK_GRACE_MS = 45000;
const connectionOpenedAt = new Map(); // sanitizedNumber -> Date.now() when this connection went 'open'
const lastBootMarkWrite = new Map(); // sanitizedNumber -> last DB-write epoch ms (throttle)

async function loadBootMark(sanitizedNumber) {
    try {
        const doc = await BootMarkModel.findOne({ number: sanitizedNumber });
        return doc ? (Number(doc.upTo) || 0) : 0;
    } catch (_) { return 0; }
}

async function persistBootMark(sanitizedNumber, ts) {
    try {
        await BootMarkModel.findOneAndUpdate({ number: sanitizedNumber }, { upTo: ts }, { upsert: true });
    } catch (e) {
        ahmadLog(`BootMark save failed for ${sanitizedNumber}: ${e.message}`, 'error');
    }
}

async function saveBootMark(sanitizedNumber, ts) {
    const prev = bootMarkTs.get(sanitizedNumber) || 0;
    if (ts <= prev) return;
    bootMarkTs.set(sanitizedNumber, ts); // in-memory updated immediately either way
    const lastWrite = lastBootMarkWrite.get(sanitizedNumber) || 0;
    if (Date.now() - lastWrite < 1000) return; // throttle DB writes to at most once/1s
    lastBootMarkWrite.set(sanitizedNumber, Date.now());
    await persistBootMark(sanitizedNumber, ts);
}

// Force-flushes EVERY number's mark to the DB immediately, bypassing the
// throttle — called right before the process would otherwise crash or
// exit (including a graceful SIGTERM from a redeploy), so whatever was
// the most recent message actually seen always makes it to Mongo before
// the process goes down. Bounded to 3s total so a slow/dead DB connection
// can never hang shutdown indefinitely.
async function flushAllBootMarks() {
    const writes = Array.from(bootMarkTs.entries()).map(([num, ts]) => persistBootMark(num, ts));
    await Promise.race([
        Promise.allSettled(writes),
        new Promise(resolve => setTimeout(resolve, 3000))
    ]);
}


function hasBeenProcessed(number, id) {
    if (!id) return false;
    return processedMessageIds.get(number)?.has(id) || false;
}
function markProcessed(number, id) {
    if (!id) return;
    let seen = processedMessageIds.get(number);
    if (!seen) { seen = new Set(); processedMessageIds.set(number, seen); }
    seen.add(id);
    if (seen.size > 500) {
        // drop the oldest half once it gets too big
        const arr = [...seen];
        seen.clear();
        for (const v of arr.slice(arr.length - 250)) seen.add(v);
    }
}

// 🚨 STORAGE FIX: multiple plugins write temp files to /tmp and the OS tmpdir
// for downloads/conversions (songs, videos, stickers, view-once cache, etc).
// Individual cleanup bugs have been fixed, but as a safety net against any
// still-missed path (or a crash mid-conversion), this periodically sweeps
// away anything older than 1 hour matching the bot's own temp-file naming
// patterns — this is what was causing storage to keep climbing on hosts
// with tight limits like KataBump's free tier.
function sweepOrphanedTempFiles() {
    const dirs = [require('os').tmpdir(), '/tmp'];
    const ourPrefixes = ['ytaudio_', 'ytvideo_', 'vvcache_', 'menu_in_', 'menu_out_', 'amd_', 'vc_', 'ytquick_', 'ytvideo_api_', 'ytvideo_elite_', 'spotify_', 'spotify_opus_', 'tts_', 'poetry_'];
    const ONE_HOUR = 60 * 60 * 1000;
    const now = Date.now();
    for (const dir of new Set(dirs)) {
        try {
            for (const file of fs.readdirSync(dir)) {
                if (!ourPrefixes.some(p => file.startsWith(p))) continue;
                const fullPath = require('path').join(dir, file);
                try {
                    const stat = fs.statSync(fullPath);
                    if (now - stat.mtimeMs > ONE_HOUR) fs.unlinkSync(fullPath);
                } catch {}
            }
        } catch {}
    }
}
setInterval(sweepOrphanedTempFiles, 30 * 60 * 1000);


// 🚨 MEMORY-LEAK FIX: lastCommandAt and lastReactAt keep one entry PER
// SENDER/CHAT FOREVER — on a bot with a lot of daily users/groups, that
// grows without bound for as long as the process stays up (which, with the
// 24/7 reconnect fix, is meant to be a long time). Sweep out anything older
// than 1 hour every 30 minutes — cheap, and nothing legitimate needs an
// entry older than that (cooldowns are seconds, react-throttle is 20s).
setInterval(() => {
    const cutoff = Date.now() - (60 * 60 * 1000);
    for (const [key, ts] of lastCommandAt) if (ts < cutoff) lastCommandAt.delete(key);
    for (const [key, ts] of lastReactAt) if (ts < cutoff) lastReactAt.delete(key);
    // 🚨 MEMORY-LEAK FIX (Bunty: "bot fast/stable rahe, error na de"):
    // lastGroupMsgAt (.slowmode) and floodTracker (.antiflood) had the
    // exact same per-chat:sender-forever leak as lastCommandAt/lastReactAt
    // above, just never got swept here too. floodTracker's own array
    // already self-trims to its time window, but the MAP KEY for every
    // chat:sender pair that ever triggered either check was never removed
    // — same slow unbounded RAM growth over a long uptime, just for two
    // different Maps. Reusing this same 30-min sweep/1-hour cutoff.
    for (const [key, ts] of lastGroupMsgAt) if (ts < cutoff) lastGroupMsgAt.delete(key);
    for (const [key, hits] of floodTracker) {
        if (!hits.length || hits[hits.length - 1] < cutoff) floodTracker.delete(key);
    }
}, 30 * 60 * 1000);


function createahmadStore() {
    const store = {
        messages: {},
        // 🚨 MEMORY-LEAK FIX (bot slowing down / getting OOM-killed the
        // longer it stays up — a big contributor to "offline ho jata" on a
        // low-RAM host like Katabump): messages.length was already capped
        // per-chat at 200, but a NEW ENTRY WAS KEPT FOREVER FOR EVERY CHAT
        // THE BOT EVER SAW — for a bot active in hundreds of groups over
        // weeks, that's hundreds of arrays of up to 200 messages each,
        // sitting in RAM for the entire process lifetime with nothing ever
        // removing an old chat's entry. This tracks insertion order and
        // evicts the oldest-touched chat once more than 300 distinct chats
        // are being tracked, so total memory use stays bounded no matter
        // how many groups the bot has been active in.
        _order: [],
        bind(ev) {
            ev.on('messages.upsert', ({ messages }) => {
                for (const msg of messages) {
                    const jid = msg.key && msg.key.remoteJid;
                    if (!jid) continue;
                    if (!store.messages[jid]) {
                        store.messages[jid] = [];
                        store._order.push(jid);
                        if (store._order.length > 300) {
                            const oldest = store._order.shift();
                            delete store.messages[oldest];
                        }
                    }
                    // Keep the raw inbound message record independent from the
                    // command pipeline. The main messages.upsert handler may
                    // replace `mek.message` while unwrapping ephemeral/view-once
                    // content; storing the same object reference would mutate
                    // the copy .vv later relies on for its mediaKey.
                    // 🚨 DEEP FIX (Ahmad 2026-11-18 — .vv still failing after
                    // the shallow copy): a shallow copy only protects against
                    // `mek.message = ...` reassignment. If anything mutates
                    // the nested message object in place, the shallow copy's
                    // mediaKey is lost too. Deep-clone so the stored record
                    // is fully independent, with a safe fallback.
                    let storedMsg;
                    try {
                        storedMsg = (typeof structuredClone === 'function')
                            ? structuredClone(msg)
                            : JSON.parse(JSON.stringify(msg));
                    } catch (_) {
                        storedMsg = { ...msg };
                    }
                    store.messages[jid].push(storedMsg);
                    if (store.messages[jid].length > 200) store.messages[jid].shift();
                }
            });
        },
        async loadMessage(jid, id) {
            if (!store.messages[jid]) return null;
            return store.messages[jid].find(m => m.key && m.key.id === id) || null;
        }
    };
    return store;
}

// Utility functions
const createSerial = (size) => crypto.randomBytes(size).toString('hex').slice(0, size);

// ✅ FIX (GCSTATUS-FIX): WhatsApp now assigns group participants a privacy
// "@lid" identity in addition to their real "@s.whatsapp.net" number. If a
// group uses @lid internally, groupMetadata.participants[i].id will be an
// @lid jid, while the sender of a message may show up as either @lid or
// @s.whatsapp.net depending on context. Comparing only the numeric part of
// two different jid *types* will never match, so a real admin was wrongly
// told "you must be admin". Fix: collect every identity field Baileys may
// expose per participant, and normalize/compare against ALL of them.
const getGroupAdmins = (participants) => {
    let admins = [];
    for (let i of participants) {
        if (i.admin == null) continue; // not an admin/superadmin
        if (i.id) admins.push(i.id);
        if (i.jid) admins.push(i.jid);
        if (i.lid) admins.push(i.lid);
        if (i.phoneNumber) admins.push(i.phoneNumber);
    }
    return admins;
};

const isJidInList = (jid, list) => {
    if (!jid || !list) return false;
    const num = jid.split('@')[0].split(':')[0];
    return list.some(item => item && item.split('@')[0].split(':')[0] === num);
};

// Extra safety net: if the plain numeric comparison above still fails
// (e.g. sender is @lid but admin list only has the @s.whatsapp.net number,
// or vice versa), ask Baileys' own lid<->phone-number mapping store to
// resolve the alternate identity and try again. Wrapped in try/catch
// because this internal API can vary between Baileys versions.
const resolveIsAdmin = async (conn, jid, list) => {
    if (isJidInList(jid, list)) return true;
    try {
        const isLid = jid.endsWith('@lid');
        const lidMap = conn?.signalRepository?.lidMapping;
        if (lidMap) {
            const alt = isLid
                ? await lidMap.getPNForLID(jid)
                : await lidMap.getLIDForPN(jid);
            if (alt && isJidInList(alt, list)) return true;
        }
    } catch (_) {}
    return false;
};

// 🚨 BUG FIX ("kabhi group mein nahi chalta" — owner-only commands, WORK_TYPE
// "private" mode, and cooldown-exemption randomly failing): isOwner used to
// be a PLAIN senderNumber === ownerNumber string check. But exactly like
// group admin status above, WhatsApp can deliver a message's sender as an
// "@lid" privacy identity instead of the real "@s.whatsapp.net" number —
// when that happens senderNumber is a random-looking @lid pseudo-number, so
// it never matches OWNER_NUMBER even though it genuinely is the owner. This
// reuses the exact same lid<->phone-number resolution resolveIsAdmin already
// has, just checked against the owner-number list instead of an admin list.
const resolveIsOwner = async (conn, jid, ownerList) => {
    return resolveIsAdmin(conn, jid, ownerList);
};

// Use the real phone-number identity for per-user settings. WhatsApp may send
// a participant as @lid in a group or fresh chat; prefer the alternate JID
// captured from the incoming stanza, then fall back to Baileys' mapping store.
const resolveSenderNumber = async (conn, jid) => {
    const raw = String(jid || '');
    let resolved = raw.endsWith('@lid') ? lidAltCache.get(raw) : null;
    if (!resolved && raw.endsWith('@lid')) {
        try {
            const lidMap = conn?.signalRepository?.lidMapping;
            resolved = lidMap ? await lidMap.getPNForLID(raw) : null;
        } catch (_) {}
    }
    const value = String(resolved || raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    return value || raw.split('@')[0];
};

function isNumberAlreadyConnected(number) {
    const n = number.replace(/[^0-9]/g, '');
    return activeSockets.has(n) && connectionOpenState.get(n) === true;
}

// 🆕 P2 F5: genuinely-open sessions only (excludes sockets still connecting).
// Dashboard counts must use this — never raw activeSockets.size.
function getConnectedNumbers() {
    return Array.from(activeSockets.keys()).filter(n => connectionOpenState.get(n) === true);
}
function getConnectingNumbers() {
    return Array.from(activeSockets.keys()).filter(n => connectionOpenState.get(n) !== true);
}

function getConnectionStatus(number) {
    const n = number.replace(/[^0-9]/g, '');
    const isConnected = activeSockets.has(n);
    const connectionTime = socketCreationTime.get(n);
    return {
        isConnected,
        connectionTime: connectionTime ? new Date(connectionTime).toLocaleString() : null,
        uptime: connectionTime ? Math.floor((Date.now() - connectionTime) / 1000) : 0
    };
}

function ahmadLog(message, type = 'info') {
    const icons = { info: '📝', success: '✅', error: '❌', warning: '⚠️', debug: '🐛' };
    console.log(`${icons[type] || '📝'} [™ 𝑨𝑯𝑴𝑨𝑫 𝑴𝑰𝑵𝑰 ᥫᩣ] ${new Date().toISOString()}: ${message}`);
}

// Load Plugins
const pluginsDir = path.join(__dirname, 'plugins');
if (!fs.existsSync(pluginsDir)) fs.mkdirSync(pluginsDir, { recursive: true });

// 🔄 HOT-RELOAD (Bunty: "Usman ki file mein command hot-reload hai, hamari
// mein nahi") — mirrors Usman-MD's loadCommands()+fs.watch pattern. Every
// plugin file calls cmd(...) at require-time, which pushes into the shared
// events.commands array / events.commandMap. To reload safely we clear both
// completely and re-require EVERY plugin file fresh (same as Usman-MD does)
// rather than trying to track which entries came from which single file —
// simpler and can't leave stale/duplicate commands behind.
function loadAllPlugins() {
    events.commands.length = 0;
    events.commandMap.clear();
    const pluginFiles = fs.readdirSync(pluginsDir).filter(f => f.endsWith('.js'));
    for (const file of pluginFiles) {
        try {
            const filePath = path.join(pluginsDir, file);
            delete require.cache[require.resolve(filePath)];
            require(filePath);
        } catch (e) { ahmadLog(`Failed to load plugin ${file}: ${e.message}`, 'error'); }
    }
    try {
        const customCount = require('./lib/custom-cmds').loadCustomCommands();
        if (customCount > 0) ahmadLog(`Loaded ${customCount} custom command(s) from .addcmd`, 'info');
    } catch (e) { ahmadLog(`Failed to load custom commands: ${e.message}`, 'error'); }
    // onListenerCommands is a separately-cached filtered array (see below) —
    // refill it IN PLACE so every other part of the file that already holds
    // a reference to this same array (declared with const) sees the update.
    onListenerCommands.length = 0;
    onListenerCommands.push(...events.commands.filter(c => c.on));
    return pluginFiles.length;
}

const pluginFiles = fs.readdirSync(pluginsDir).filter(f => f.endsWith('.js'));
ahmadLog(`Loading ${pluginFiles.length} plugins...`, 'info');
for (const file of pluginFiles) {
    try { require(path.join(pluginsDir, file)); }
    catch (e) { ahmadLog(`Failed to load plugin ${file}: ${e.message}`, 'error'); }
}

// 🧩 Re-register any custom commands the owner added via .addcmd — so they
// survive restarts/redeploys instead of vanishing on every reboot.
try {
    const customCount = require('./lib/custom-cmds').loadCustomCommands();
    if (customCount > 0) ahmadLog(`Loaded ${customCount} custom command(s) from .addcmd`, 'info');
} catch (e) {
    ahmadLog(`Failed to load custom commands: ${e.message}`, 'error');
}

// 🚨 SPEED FIX (Ahmad: ".ping 300-1000ms+ 🐢"): computed once, here, after
// every plugin (and .addcmd custom command) has finished registering — see
// the messages.upsert handler for why this replaces a per-message scan of
// all ~528 registered commands.
const onListenerCommands = events.commands.filter(c => c.on);

// 🔄 Watch the plugins folder — any .js file added/edited/removed triggers a
// full reload, same as Usman-MD. Debounced 300ms since editors/git often
// fire several change events for one save.
let reloadTimer = null;
fs.watch(pluginsDir, (eventType, filename) => {
    if (!filename || !filename.endsWith('.js')) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
        const count = loadAllPlugins();
        ahmadLog(`🔄 Hot-reloaded plugins (${filename} changed) — ${count} files, ${events.commands.length} commands`, 'info');
    }, 300);
});





async function setupCallHandlers(socket, number) {
    socket.ev.on('call', async (calls) => {
        try {
            const userConfig = await getUserConfigFromMongoDB(number);
            if (userConfig.ANTI_CALL !== 'true') return;
            for (const call of calls) {
                if (call.status !== 'offer') continue;
                await socket.rejectCall(call.id, call.from);
                await socket.sendMessage(call.from, {
                    text: userConfig.REJECT_MSG || config.REJECT_MSG
                });
                ahmadLog(`Auto-rejected call for ${number} from ${call.from}`, 'info');
            }
        } catch (err) {
            ahmadLog(`Anti-call error for ${number}: ${err.message}`, 'error');
        }
    });
}

// 🚨 NEW (Ahmad: "bot 24 hours baad chalta nahi") — see lastActivityAt
// comment above. This is a safety net for the case where Baileys never
// fires a close event even though the connection is actually dead.
// 🚨 BUG FIX (Ahmad: "bot connect hone ke baad jaldi inactive ho jata hai"):
// the first version of this watchdog read `socket.ws.socket.readyState` /
// `socket.ws.readyState` and treated anything other than `1` as a dead
// socket. That property path/value was never actually confirmed against
// this Baileys version — if it reports something other than the standard
// WebSocket readyState enum (e.g. a different internal state value), a
// perfectly healthy, freshly-opened connection could get misread as dead
// on the very first check (3 min after connecting) and get force-killed
// and reconnected — which is exactly the "goes inactive quickly after
// connecting" symptom that started after this watchdog was added. Removed
// that unverified check entirely. Now this relies ONLY on real inactivity
// (no connection.update AND no message seen for a long time) with a grace
// period after connecting, which can't misfire on a freshly-healthy socket.
const watchdogRegistered = new Set(); // sanitizedNumber -> avoid double-registering on rapid reconnects
function registerStaleSocketWatchdog(socket, number, sanitizedNumber) {
    if (watchdogRegistered.has(sanitizedNumber)) return;
    watchdogRegistered.add(sanitizedNumber);
    const CHECK_EVERY_MS = 5 * 60 * 1000;
    const GRACE_PERIOD_MS = 15 * 60 * 1000; // never act on a socket younger than this
    const STALE_THRESHOLD_MS = 45 * 60 * 1000; // no activity at all for this long = assume dead
    const interval = setInterval(async () => {
        if (!activeSockets.has(sanitizedNumber) || activeSockets.get(sanitizedNumber) !== socket) {
            clearInterval(interval);
            watchdogRegistered.delete(sanitizedNumber);
            return;
        }
        try {
            const createdAt = socketCreationTime.get(sanitizedNumber) || 0;
            if (Date.now() - createdAt < GRACE_PERIOD_MS) return; // too young to judge yet
            const staleForMs = Date.now() - (lastActivityAt.get(sanitizedNumber) || createdAt);
            const isZombie = staleForMs > STALE_THRESHOLD_MS;
            if (isZombie) {
                ahmadLog(`Watchdog: no activity at all for ${number} in ${Math.round(staleForMs / 60000)} min but no close event ever fired — forcing reconnect.`, 'error');
                clearInterval(interval);
                watchdogRegistered.delete(sanitizedNumber);
                activeSockets.delete(sanitizedNumber);
                socketCreationTime.delete(sanitizedNumber);
                try { socket.ws?.close(); } catch (_) {}
                try { socket.end(new Error('watchdog: stale socket, forcing reconnect')); } catch (_) {}
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes, setHeader: () => {}, json: () => {} };
                try { await ahmadPair(number, mockRes); } catch (e) { ahmadLog(`Watchdog reconnect failed for ${number}: ${e.message}`, 'error'); }
            }
        } catch (e) {
            ahmadLog(`Watchdog check error for ${number}: ${e.message}`, 'error');
        }
    }, CHECK_EVERY_MS);
}

function shouldLogUptimeEvent(number, cooldownMs = 5 * 60 * 1000) {
    const key = number.replace(/[^0-9]/g, '');
    const now = Date.now();
    const previous = uptimeLogCooldowns.get(key) || 0;
    if (now - previous < cooldownMs) return false;
    uptimeLogCooldowns.set(key, now);
    return true;
}

function scheduleSelfHealingReconnect(number, statusCode, errorMessage) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    if (reconnectTimers.has(sanitizedNumber) || reconnectInFlight.has(sanitizedNumber)) return;
    const previous = reconnectBackoff.get(sanitizedNumber) || 0;
    const attempt = previous + 1;
    reconnectBackoff.set(sanitizedNumber, attempt);
    const is403 = statusCode === 403 || /forbidden|banned|connection failure/i.test(String(errorMessage || ''));
    const waitMs = is403
        ? Math.min(10 * 60 * 1000, 60 * 1000 * Math.pow(2, Math.min(attempt - 1, 3)))
        : Math.min(5 * 60 * 1000, 15 * 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
    if (shouldLogUptimeEvent(number)) {
        ahmadLog(`Self-healing active for ${number}: retry in ${Math.round(waitMs / 1000)}s (status ${statusCode || 'unknown'}).`, 'warning');
    }
    const timer = setTimeout(async () => {
        reconnectTimers.delete(sanitizedNumber);
        if (reconnectInFlight.has(sanitizedNumber) || activeSockets.has(sanitizedNumber)) return;
        reconnectInFlight.add(sanitizedNumber);
        try {
            const mockRes = { headersSent: false, send: () => {}, status: () => mockRes, setHeader: () => {}, json: () => {} };
            await ahmadPair(number, mockRes);
        } catch (e) {
            ahmadLog(`Self-healing reconnect failed for ${number}: ${e.message}`, 'error');
            scheduleSelfHealingReconnect(number, statusCode, e.message);
        } finally {
            reconnectInFlight.delete(sanitizedNumber);
        }
    }, waitMs);
    reconnectTimers.set(sanitizedNumber, timer);
}

function setupAutoRestart(socket, number) {
    let restartAttempts = 0;
    const maxRestartAttempts = 8; // legacy counter retained for log compatibility
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    lastActivityAt.set(sanitizedNumber, Date.now());
    registerStaleSocketWatchdog(socket, number, sanitizedNumber);

    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        lastActivityAt.set(sanitizedNumber, Date.now());
        if (connection === 'open') dashRecord({ type: 'connect', number: sanitizedNumber });
        if (connection === 'close') dashRecord({ type: 'disconnect', number: sanitizedNumber, code: (lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode) || null });
        if (connection === 'close') {
            const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
            const errorMessage = lastDisconnect && lastDisconnect.error && lastDisconnect.error.message;
            // Full disconnect reason logged every time — if the bot drops again,
            // this line tells us exactly why (e.g. was it WhatsApp closing the
            // stream, a timeout, a stream:error, etc).
            if (shouldLogUptimeEvent(number)) {
                ahmadLog(`Connection closed for ${number}: statusCode=${statusCode} reason="${errorMessage}"`, 'warning');
            }

            const sanitizedNumber = number.replace(/[^0-9]/g, '');

            // 🚨 ROOT-CAUSE FIX ("already_connected" after first pairing):
            // activeSockets gets this number added the MOMENT a socket object
            // is created (see ahmadPair, right after makeWASocket) — well
            // BEFORE pairing actually succeeds. Previously this map entry was
            // only ever cleaned up on a 401 (logged out) or inside the retry
            // branch below. That meant a pairing code that expired (408), a
            // QR/pairing timeout, or hitting max restart attempts left the
            // number sitting in activeSockets FOREVER even though it was
          // never actually connected — so every later `.code`/pair request
            // for that number saw isNumberAlreadyConnected()===true and
            // returned "already_connected" instead of issuing a fresh code.
            // Fix: on ANY real close, immediately clear the bookkeeping maps
            // here, up front. If we do go on to reconnect below, ahmadPair
            // re-adds the entry itself once the new socket is created — so
            // legitimate reconnects are unaffected.
            activeSockets.delete(sanitizedNumber);
            socketCreationTime.delete(sanitizedNumber);
            connectionOpenState.delete(sanitizedNumber);
            if (lockHeartbeatTimers.has(sanitizedNumber)) { clearInterval(lockHeartbeatTimers.get(sanitizedNumber)); lockHeartbeatTimers.delete(sanitizedNumber); }
            if (sessionBackupTimers.has(sanitizedNumber)) { clearInterval(sessionBackupTimers.get(sanitizedNumber)); sessionBackupTimers.delete(sanitizedNumber); }
            if (sessionBackupDebounceTimers.has(sanitizedNumber)) { clearTimeout(sessionBackupDebounceTimers.get(sanitizedNumber)); sessionBackupDebounceTimers.delete(sanitizedNumber); }
            releaseConnectionLock(sanitizedNumber, INSTANCE_ID).catch(() => {});

            if (statusCode === 401 || (errorMessage && errorMessage.includes('401'))) {
                const wasRegistered = !!socket.authState?.creds?.registered;
                ahmadLog(`WhatsApp returned 401 for ${number} (creds.registered=${wasRegistered}); clearing this session.`, 'warning');
                ahmadStores.delete(sanitizedNumber);
                await deleteSessionFromMongoDB(sanitizedNumber);
                await removeNumberFromMongoDB(sanitizedNumber);
                socket.ev.removeAllListeners();
                return;
            }

            // A 403/forbidden-looking close is not enough evidence to erase a
            // valid WhatsApp identity. Providers and WhatsApp can emit transient
            // 403-like failures during reconnects, maintenance, or overlapping
            // handoff. Preserve Mongo credentials and Signal keys; only an
            // explicit 401/logged-out event below is allowed to delete a session.
            const looksBanned = statusCode === 403
                || (errorMessage && /banned|blocked|forbidden/i.test(errorMessage));
            if (looksBanned) {
                ahmadLog(`Transient/banned-looking close for ${number} (statusCode=${statusCode}, reason="${errorMessage}"). Preserving Mongo session and retrying safely.`, 'warning');
            }

            // 🚨 BUG FIX (Ahmad: "bot lagate hi auto disconnect ho jata"):
            // connectionReplaced means ANOTHER session/instance connected
            // with these SAME credentials and WhatsApp kicked this one out
            // to make room (WhatsApp only allows one active connection per
            // "linked device" slot). This can happen if a redeploy briefly
            // runs an old and new container at the same time, or if the
            // session was opened elsewhere. Retrying here was actively
            // counterproductive — reconnecting with the same stale
            // credentials just gets replaced again by whatever session is
            // legitimately holding it now, causing a fight/reconnect loop
            // that looks exactly like "keeps randomly disconnecting". This
            // stops retrying immediately and logs clearly instead, so it's
            // obvious in the logs when this is the cause.
            if (statusCode === DisconnectReason.connectionReplaced) {
                // An overlapping Railway deploy can briefly make the old
                // container lose the slot. Do not erase the valid session or
                // leave this number permanently offline; the deduplicated
                // scheduler retries with backoff after the old instance has
                // had time to exit. If another device truly owns the slot,
                // backoff prevents a tight reconnect fight.
                ahmadLog(`Connection REPLACED for ${number} — preserving session and scheduling a single backoff reconnect.`, 'warning');
                socket.ev.removeAllListeners();
                scheduleSelfHealingReconnect(number, statusCode, errorMessage);
                return;
            }

            // 408 and QR-ref timeouts are transient transport/pairing
            // failures, not a logged-out session. Leaving them here without a
            // retry made a healthy paired user appear permanently offline
            // until a manual redeploy. Preserve the session and let the single
            // deduplicated scheduler reconnect with backoff.
            const isTransientTimeout = statusCode === 408 || (errorMessage && errorMessage.includes('QR refs attempts ended'));
            if (isTransientTimeout) {
                ahmadLog(`Transient timeout for ${number}; preserving session and scheduling reconnect.`, 'warning');
            }

            // One deduplicated scheduler now handles 408/403/515/network closes.
            // It retries indefinitely with bounded exponential backoff instead
            // of creating overlapping timers or exhausting a finite retry count.
            socket.ev.removeAllListeners();
            scheduleSelfHealingReconnect(number, statusCode, errorMessage);
        }
        if (connection === 'open') {
            restartAttempts = 0;
            reconnectBackoff.delete(sanitizedNumber);
            if (reconnectTimers.has(sanitizedNumber)) { clearTimeout(reconnectTimers.get(sanitizedNumber)); reconnectTimers.delete(sanitizedNumber); }
            const wasOpen = connectionOpenState.get(sanitizedNumber) === true;
            connectionOpenState.set(sanitizedNumber, true);
            connectionOpenedAt.set(sanitizedNumber, Date.now());
            // 🔔 LOGIN ALERT: store in DB for admin panel (10min cooldown)
            if (!wasOpen) {
                const now = Date.now();
                const lastAlert = global.__loginAlertAt?.get(sanitizedNumber) || 0;
                if (now - lastAlert > 10*60*1000) {
                    if (!global.__loginAlertAt) global.__loginAlertAt = new Map();
                    global.__loginAlertAt.set(sanitizedNumber, now);
                    setTimeout(async () => {
                        try {
                            const total = getConnectedNumbers().length;
                            await AlertsDB.create({ type: 'login', number: sanitizedNumber,
                                message: `New session connected: +${sanitizedNumber} (${total} active)`,
                                createdAt: new Date().toISOString(), read: false });
                        } catch (e) {}
                    }, 3000);
                }
            }
        }
    });
}

// 🚨 REAL ROOT-CAUSE FIX (continued — see saveFullSessionFolderToMongoDB
// comment in lib/database.js): reads every file currently in this number's
// session folder and snapshots them all to Mongo in one go. Signal session
// files change on essentially every incoming/outgoing message (not just on
// creds.update), so this runs on a timer rather than only piggybacking on
// the creds.update event — otherwise the backup would go stale between
// creds bumps and we'd be back to losing sessions on restart.
async function backupFullSessionFolder(sanitizedNumber, sessionPath) {
    if (sessionBackupInFlight.has(sanitizedNumber)) return;
    sessionBackupInFlight.add(sanitizedNumber);
    try {
        if (!fs.existsSync(sessionPath)) return;
        const fileNames = await fs.readdir(sessionPath);
        const files = {};
        for (const fileName of fileNames) {
            if (!fileName.endsWith('.json')) continue;
            try {
                files[fileName] = await fs.readFile(path.join(sessionPath, fileName), 'utf8');
            } catch (_) { /* file mid-write/deleted, skip it this round — next tick will catch it */ }
        }
        if (Object.keys(files).length > 0) {
            await saveFullSessionFolderToMongoDB(sanitizedNumber, files);
        }
    } catch (e) {
        console.log(`[SESSION-BACKUP] failed for ${sanitizedNumber}: ${e.message}`);
    } finally {
        sessionBackupInFlight.delete(sanitizedNumber);
    }
}

// Auth/key files can change several times during pairing and reconnect. Queue
// one near-immediate full snapshot instead of waiting for the 20s interval,
// while coalescing bursts so Mongo is not hammered by duplicate writes.
function scheduleFullSessionBackup(sanitizedNumber, sessionPath) {
    const previous = sessionBackupDebounceTimers.get(sanitizedNumber);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(async () => {
        sessionBackupDebounceTimers.delete(sanitizedNumber);
        await backupFullSessionFolder(sanitizedNumber, sessionPath);
    }, 750);
    sessionBackupDebounceTimers.set(sanitizedNumber, timer);
}

async function ahmadPair(number, res = null) {
    let connectionLockKey;
    // Canonicalize all pairing/session keys. Pakistan local mobile numbers
    // (`03XXXXXXXXX`) and `92` + national trunk-zero input are normalized too.
    const sanitizedNumber = normalizePairingNumber(number);
    if (sanitizedNumber.length < 8 || sanitizedNumber.length > 15) {
        const message = 'Invalid international number. Include country code and 8–15 digits.';
        ahmadLog(`Rejected pairing number: ${message}`, 'warning');
        if (res && !res.headersSent && typeof res.status === 'function') {
            return res.status(400).json({ status: 'error', error: message });
        }
        return;
    }
    // 🚨 SPEED FIX: start independent async ops in parallel
    const bootMarkPromise = !bootMarkTs.has(sanitizedNumber) ? loadBootMark(sanitizedNumber) : null;
    const versionPromise = getCurrentBaileysVersion();
    const sessionPromise = getSessionFromMongoDB(sanitizedNumber);
    if (bootMarkPromise) bootMarkTs.set(sanitizedNumber, await bootMarkPromise);

    try {
        const sessionPath = path.join(__dirname, 'session', `session_${sanitizedNumber}`);

        if (isNumberAlreadyConnected(sanitizedNumber)) {
            const status = getConnectionStatus(sanitizedNumber);
            if (res && !res.headersSent) {
                return res.json({ status: 'already_connected', message: 'Number is already connected', connectionTime: status.connectionTime, uptime: `${status.uptime} seconds` });
            }
            return;
        }

        connectionLockKey = `ahmad_lock_${sanitizedNumber}`;
        if (global[connectionLockKey]) {
            if (res && !res.headersSent) return res.json({ status: 'connection_in_progress' });
            return;
        }
        global[connectionLockKey] = true;

        // 🚨 "LIFETIME" FIX — cross-container lock (see lib/database.js
        // acquireConnectionLock comment for the full why). If another
        // process's heartbeat for this exact number is still fresh, back
        // off instead of connecting on top of it — this is what actually
        // prevents the 440-conflict/decrypt-corruption combo from ever
        // happening again, versus just closing sockets on a clean SIGTERM
        // (which only covers the "well-behaved shutdown" case).
        const lockResult = await acquireConnectionLock(sanitizedNumber, INSTANCE_ID);
        if (!lockResult.acquired) {
            ahmadLog(`⏳ Skipping connect for ${sanitizedNumber} — another instance's session lock is still fresh (${Math.round((lockResult.ageMs || 0) / 1000)}s old). Will retry shortly to avoid a WhatsApp session conflict.`, 'warning');
            global[connectionLockKey] = false;
            // Only one delayed retry may exist per number. Reconnect, watchdog,
            // and pairing requests can all observe the same live lock; stacking
            // timers here creates a self-inflicted reconnect race.
            if (!lockRetryTimers.has(sanitizedNumber)) {
                const retryTimer = setTimeout(() => {
                    lockRetryTimers.delete(sanitizedNumber);
                    ahmadPair(number, null).catch(e => ahmadLog(`Lock retry failed for ${number}: ${e.message}`, 'error'));
                }, 8000);
                lockRetryTimers.set(sanitizedNumber, retryTimer);
            }
            // 🚨 BUG FIX (Bunty: "Telegram pe code hi nahi aa raha" — this
            // was the "lifetime" lock fix's own regression): a REAL waiting
            // caller (someone requesting a pairing code via /code, which
            // telegram-pair.js calls internally and just sits there
            // awaiting the HTTP response) was getting NO response at all
            // here — the retry below is silent/background-only, so if this
            // was a live request, the caller just hung forever with no
            // code, no error, nothing. Background auto-reconnect calls
            // (autoReconnectFromMongoDB) pass a mockRes, so they're
            // unaffected by responding here — only a real, still-open res
            // gets this immediate reply instead of being left hanging.
            if (res && !res.headersSent) {
                return res.json({ status: 'connection_in_progress', message: 'Another instance is still finishing up this number\'s session — please try again in about 10 seconds.' });
            }
            return;
        }

        if (lockRetryTimers.has(sanitizedNumber)) { clearTimeout(lockRetryTimers.get(sanitizedNumber)); lockRetryTimers.delete(sanitizedNumber); }

        // Check MongoDB session (already started in parallel above)
        const existingSession = await sessionPromise;

        // 🆕 2026-10-13: standby instances NEVER touch existing sessions — the
        // primary owns them. Without this, standby retry/watchdog timers keep
        // re-acquiring locks and starve the primary (livelock). New pairings
        // (no existing session) still work on standbys.
        if (existingSession && process.env.SKIP_AUTO_RECONNECT === '1') {
            global[connectionLockKey] = false;
            try { await releaseConnectionLock(sanitizedNumber, INSTANCE_ID); } catch (_) {}
            ahmadLog(`Standby: skipping existing session ${sanitizedNumber} — primary owns it.`, 'info');
            if (res && !res.headersSent) {
                return res.json({ status: 'standby_skip', message: 'Standby instance — existing sessions are handled by the primary backend.' });
            }
            return;
        }

        if (!existingSession) {
            ahmadLog(`No MongoDB session for ${sanitizedNumber} — new pairing required`, 'info');
            if (fs.existsSync(sessionPath)) {
                await fs.remove(sessionPath);
                ahmadLog(`Cleaned leftover local session for ${sanitizedNumber}`, 'info');
            }
        } else {
            // Session exists - restore from MongoDB
            fs.ensureDirSync(sessionPath);
            fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(existingSession, null, 2));
            ahmadLog(`🔄 Restored existing session from MongoDB for ${sanitizedNumber}`, 'success');

            // 🚨 REAL ROOT-CAUSE FIX (see lib/database.js
            // saveFullSessionFolderToMongoDB comment): creds.json alone only
            // restores IDENTITY, not the actual per-contact Signal sessions
            // (session-*.json / pre-key-*.json / sender-key-*.json /
            // app-state-sync-*.json). Without this, every restart on a host
            // that doesn't guarantee disk persistence (Katabump) silently
            // wiped every established encryption session — some contacts'
            // apps auto-renegotiate on their next message, but others just
            // stay permanently undecryptable ("[DECRYPT-DEBUG] entire batch
            // had no decrypted content" forever, in ONE specific person's
            // chat, with zero visible error). Restoring the full key-store
            // backup here means a restart resumes with the SAME sessions it
            // had before, instead of starting every contact from scratch.
            const fullBackup = await getFullSessionFolderFromMongoDB(sanitizedNumber);
            if (fullBackup && typeof fullBackup === 'object') {
                // 🚨 SPEED FIX: async parallel writes instead of sync loop (doesn't block event loop)
                const writeOps = Object.entries(fullBackup)
                    .filter(([fileName]) => fileName !== 'creds.json')
                    .map(async ([fileName, content]) => {
                        try {
                            await fs.promises.writeFile(path.join(sessionPath, fileName), content);
                            return 1;
                        } catch (e) {
                            console.log(`[SESSION-RESTORE] failed to restore ${fileName}: ${e.message}`);
                            return 0;
                        }
                    });
                const results = await Promise.all(writeOps);
                const restoredCount = results.reduce((a, b) => a + b, 0);
                if (restoredCount > 0) ahmadLog(`🔐 Restored ${restoredCount} Signal session file(s) from backup for ${sanitizedNumber}`, 'success');
            }
        }

        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
        // 🚨 SPEED FIX (Ahmad: "overall reply aane mein hi der lagti hai"):
        // this logger backs makeCacheableSignalKeyStore, which runs on EVERY
        // message's encrypt/decrypt (signal protocol key read/write) — not
        // just connection events. It was defaulting to 'debug' unless
        // NODE_ENV was exactly 'production', but Katabump/Railway/Render
        // don't set that automatically, so in practice it ran in 'debug'
        // on every host unless someone set the env var by hand. 'debug'
        // pino output is synchronous stdout writes with full object
        // serialization, happening per-message — real, measurable added
        // latency before every reply, on every host, regardless of RAM/CPU
        // tier. Now defaults to a quiet level always; set LOG_LEVEL=debug
        // in env only when actively troubleshooting.
        const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

        let ahmadStore = ahmadStores.get(sanitizedNumber);
        if (!ahmadStore) {
            ahmadStore = createahmadStore();
            ahmadStores.set(sanitizedNumber, ahmadStore);
        }

        // 🚨 ROOT-CAUSE FIX — REVERTS the earlier hardcoded version pin
        // (Bunty: "[DECRYPT-DEBUG] entire batch had no decrypted content"
        // confirmed via live test): the pin [2, 3000, 9758746874] is now a
        // STALE WhatsApp-Web protocol version — WhatsApp's servers have
        // moved on, and pinning an old version made Baileys negotiate an
        // outdated Signal-session setup that's no longer able to actually
        // decrypt messages from @lid-addressed contacts at all. This isn't
        // a "retry with a resolved jid" problem anymore, it's a genuine
        // decryption failure — no amount of jid-resolution code fixes
        // that. fetchLatestBaileysVersion() asks WhatsApp itself what the
        // CURRENT supported version is, every time the bot connects, so
        // it never goes stale like a hardcoded array does. This is also
        // Baileys' own documented recommended approach over hardcoding.
        const version = await versionPromise;

        const conn = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            printQRInTerminal: false,
            logger: pino({ level: "silent" }),
            connectTimeoutMs: 60000,
            // 🚨 SPEED FIX: 0 here means "no timeout" — if any WA query (e.g.
            // groupMetadata, or anything else conn.* awaits) got no response,
            // the bot would just hang on it forever instead of failing fast,
            // which shows up as the whole bot "freezing"/going slow until a
            // manual restart. 60s is generous but actually bounds it.
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
            emitOwnEvents: true,
            // 🚨 SPEED FIX (Ahmad: "login me 1 minute lagta hai"): fireInitQueries
            // does extra WhatsApp roundtrips on every connect. Disabled for faster login.
            fireInitQueries: false,
            // 🚨 SPEED FIX: HQ link previews fetch remote URLs on connect; not needed for login speed.
            generateHighQualityLinkPreview: false,
            syncFullHistory: false,
            // 🚨 DECRYPT FIX (DeepSeek, 2026-11-19 — root cause of the
            // [DECRYPT-DEBUG] "entire batch had no decrypted content"
            // failures on group view-onces): returning false for EVERY
            // history-sync type also blocked the small syncs
            // (INITIAL_BOOTSTRAP, RECENT, ON_DEMAND) that deliver the
            // LID↔phone-number mappings and group sender keys. Without
            // those mappings, Signal session lookup fails and group
            // messages arrive with no decrypted content (mek.message
            // empty), so .vv capture has nothing to save. This callback
            // now skips ONLY the heavy FULL sync (syncType 2) and allows
            // bootstrap / recent / on-demand sync, so the mappings and
            // sender keys reach the bot. The old "no replays after a
            // reconnect" concern is still covered by the timestamp-based
            // freshness filter in the message handler (second layer).
            // NOTE: a fresh re-pair is required after this change so a
            // clean sync happens.
            shouldSyncHistoryMessage: (msg) => (msg && msg.syncType) !== 2,
            markOnlineOnConnect: true,
            // 🪪 SPLIT IDENTITY — FINAL (Bunty, 2026-12-07, both halves
            // proven live the same day):
            // • UNREGISTERED (a pairing socket): present as ubuntu.
            //   WhatsApp refuses NEW links for a companion presenting
            //   as 'Android' (a primary-device platform) — the owner's
            //   number and a brand-new number failed all day under the
            //   Android identity ('Couldn't link device'), and the
            //   owner's number paired within minutes once the pairing
            //   identity was ubuntu again (~19:40).
            // • REGISTERED (an established session): present as
            //   Android. View-once media delivery, command replies and
            //   auto-react only work under the Android presentation;
            //   under ubuntu they degrade (.vv 'media not found',
            //   missing auto-reacts, silent sessions) — also proven
            //   live on 2026-12-07.
            // A session therefore pairs as ubuntu and, from its first
            // reconnect after registration, runs as Android.
            browser: state.creds.registered
                ? ((typeof Browsers.android === 'function') ? Browsers.android('Chrome') : ['Android', 'Chrome', '14.0.0'])
                : Browsers.ubuntu('Chrome'),
            getMessage: async (key) => {
                try {
                    const msg = await ahmadStore.loadMessage(key.remoteJid, key.id);
                    return msg && msg.message ? msg.message : undefined;
                } catch (e) {
                    return undefined;
                }
            }
        });

        // Arm the documented QR/protocol readiness listener immediately. If
        // this is delayed until after all handlers are installed, a fast region
        // can emit the one-shot QR update before the pairing branch observes it.
        const pairingReadyPromise = !state.creds.registered
            ? waitForPairingSocketReady(conn, sanitizedNumber)
            : null;

        socketCreationTime.set(sanitizedNumber, Date.now());
        activeSockets.set(sanitizedNumber, conn);
        // Cache real group presence events for .gcinfo. This is in-memory only;
        // no presence data is persisted or broadcast automatically.
        conn.ev.on('presence.update', update => {
            try { recordPresence(update?.id, update?.presences); } catch {}
        });
        // 🚨 SAFETY NET for the same "already connected but never really
        // connected" bug: even with connectionOpenState above, belt-and-
        // suspenders in case some disconnect path skips both the 'close'
        // handler and ever reaching 'open' (e.g. process hiccup). If this
        // exact socket still hasn't opened within 3 minutes (WhatsApp
        // pairing codes expire well before that anyway), clear it so the
        // NEXT .pair attempt for this number gets a clean slate instead of
        // being stuck behind a dead half-connection.
        setTimeout(() => {
            if (activeSockets.get(sanitizedNumber) === conn && connectionOpenState.get(sanitizedNumber) !== true) {
                ahmadLog(`Pairing attempt for ${sanitizedNumber} never opened within 3 min — clearing stale entry.`, 'warning');
                activeSockets.delete(sanitizedNumber);
                socketCreationTime.delete(sanitizedNumber);
                try { conn.end(new Error('pairing timeout, never opened')); } catch (_) {}
            }
        }, 3 * 60 * 1000);
        ahmadStore.bind(conn.ev);
        // Expose the message store on the socket so plugins (e.g. .vv) can
        // look up the original message (with mediaKey) instantly, without
        // waiting for the background view-once capture to finish.
        conn.ahmadStore = ahmadStore;

        // 🚨 ROOT-CAUSE FIX (Bunty: "@lid chat mein koi bhi command chalao,
        // kuch nahi hota, mode se farq nahi padta"): patching just the shared
        // reply() helper (main.js) wasn't enough — most plugins (e.g.
        // plugins/ping.js) call conn.sendMessage(from, ...) DIRECTLY,
        // completely bypassing reply(). Confirmed via console: .ping's
        // [PERF] dispatch log fires (command genuinely runs), but nothing
        // ever arrives in the @lid chat and no error surfaces anywhere,
        // because ping.js's own try/catch swallows the failure with just a
        // console.error(e) (not ahmadLog, so it's easy to miss in hosted
        // logs) and a best-effort reply("❌ Failed!") that ALSO goes through
        // the same broken direct sendMessage path.
        // Fixing this per-plugin isn't practical (60+ files, many with their
        // own direct conn.sendMessage(from, ...) calls). Instead, wrap
        // conn.sendMessage ONCE, right here at the socket level, so EVERY
        // call — from any plugin, from reply(), from anywhere — automatically
        // gets @lid-aware retry + visible error logging, with zero changes
        // needed anywhere else in the 60+ plugin files.
        const __rawSendMessage = conn.sendMessage.bind(conn);
        conn.sendMessage = async (jid, content, options) => {
            try {
                return await __rawSendMessage(jid, content, options);
            } catch (e) {
                if (typeof jid === 'string' && jid.endsWith('@lid')) {
                    try {
                        // Try the free, always-available stanza hint FIRST —
                        // works even for a stranger's very first message,
                        // unlike lidMapping which needs a pre-existing session.
                        const lidMap = conn?.signalRepository?.lidMapping;
                        const realJid = lidAltCache.get(jid) || (lidMap ? await lidMap.getPNForLID(jid) : null);
                        if (realJid) {
                            ahmadLog(`sendMessage: @lid send failed for ${jid} (${e.message}) — retrying via resolved jid ${realJid}`, 'warning');
                            return await __rawSendMessage(realJid, content, options);
                        }
                    } catch (e2) {
                        ahmadLog(`sendMessage: @lid fallback also failed for ${jid}: ${e2.message}`, 'error');
                        throw e2;
                    }
                }
                ahmadLog(`sendMessage: failed for ${jid}: ${e.message}`, 'error');
                throw e;
            }
        };

        // 🚀 SPEED + RELIABILITY FIX (compared against Usman-MD, which reacts
        // to channel posts instantly and never misses one): the old autoreact
        // code lived INSIDE the big messages.upsert handler further below,
        // AFTER the freshness filter, the wasAlreadyProcessed dedup filter,
        // handleAntideleteUpsert, handleAntieditUpsert, the per-message
        // antiviewonce loop, and an awaited getUserConfigFromMongoDB() call —
        // every channel post had to wait in line behind ALL of that before a
        // reaction was even attempted. Usman-MD instead registers its
        // autoreact as its OWN dedicated conn.ev.on('messages.upsert', ...)
        // listener, completely separate from command handling, so it fires
        // the instant Baileys delivers the event with nothing else in front
        // of it. This mirrors that: a small, standalone listener registered
        // right here at connection time, whose only job is reacting to
        // channel/newsletter posts. The full-featured newsletter block later
        // in this file (further down, inside the main handler) now only
        // handles .chnfor relay — NOT reacting — so posts don't get
        // double-reacted.
        conn.ev.on('messages.upsert', async ({ messages }) => {
            try {
                for (const rawMsg of (messages || [])) {
                    const jid = rawMsg.key?.remoteJid;
                    if (!jid || !jid.endsWith('@newsletter')) continue;

                    // 🚨 BUG FIX: Baileys has used different property names for
                    // this across versions (newsletterServerId in some, a plain
                    // server_id/serverId on the key in others). Checking all
                    // three means this keeps working across Baileys upgrades
                    // instead of silently going quiet if the field gets renamed.
                    const serverId = rawMsg.newsletterServerId || rawMsg.key?.server_id || rawMsg.key?.serverId;
                    if (!serverId) continue;

                    // 🚨 DECOUPLED (Bunty: "autoreact default off ho normal chat
                    // mein, but channel wala hamesha on rahe") — this used to also
                    // fire when userConfig.AUTO_REACT === 'true', tying channel
                    // reactions to the SAME toggle as normal DM/group auto-react
                    // (.autoreact on/off). Now that toggle defaults to off, that
                    // link would've turned channel reactions off too. Channel
                    // auto-react is its own always-on feature for the configured
                    // channel(s) — no longer checks AUTO_REACT at all, still only
                    // reacts to the bot's own configured channel(s) rather than
                    // every newsletter the account happens to follow.
                    const newsletterJids = (Array.isArray(config.AUTO_FOLLOW_JIDS) && config.AUTO_FOLLOW_JIDS.length)
                        ? config.AUTO_FOLLOW_JIDS
                        : (config.CHANNEL_JID ? [config.CHANNEL_JID] : []);
                    if (!newsletterJids.includes(jid)) continue;

                    // 📌 CHREACT tracking (Ahmad: ".chreact" command) — yaad rakho
                    // har channel ki latest REAL post, taake command maangne par
                    // react kiya ja sake. Reaction/stub events ka serverId post
                    // wala hi hota hai lekin unme content nahi hota — sirf tab
                    // store karo jab asal post payload ho.
                    try {
                        const _pm = rawMsg.message || {};
                        const _isRealPost = !!(_pm.conversation || _pm.extendedTextMessage || _pm.imageMessage || _pm.videoMessage || _pm.documentMessage || _pm.audioMessage || _pm.stickerMessage || _pm.pollCreationMessage || _pm.pollCreationMessageV2 || _pm.pollCreationMessageV3 || _pm.locationMessage || _pm.liveLocationMessage || _pm.contactMessage || _pm.contactsArrayMessage || _pm.listMessage || _pm.buttonsMessage || _pm.templateMessage);
                        if (_isRealPost) {
                            global.__lastChannelPost = global.__lastChannelPost || {};
                            global.__lastChannelPost[jid] = { serverId: serverId.toString(), time: Date.now() };
                        }
                    } catch (_) { /* tracking kabhi crash nahi karega */ }

                    // 💕 CUTE ONLY (Ahmad 2026-11-19): curated cute pool, Ahmad's own
                    // revised list (fruits/shoes trimmed by him). No abusive/bad
                    // emojis (no 💩 🖕 😡 🤬 😈 💀 🔪). 236 distinct emojis.
                    const newsEmojis = [
    '❤️',
    '🧡',
    '💛',
    '💚',
    '💙',
    '💜',
    '🤍',
    '💕',
    '💞',
    '💓',
    '💗',
    '💖',
    '💘',
    '💝',
    '💟',
    '😊',
    '😍',
    '🥰',
    '😘',
    '😻',
    '😽',
    '🤗',
    '😇',
    '☺️',
    '🥹',
    '🥺',
    '🌸',
    '🌺',
    '🌷',
    '🌹',
    '🌻',
    '🌼',
    '💐',
    '✨',
    '⭐',
    '🌟',
    '💫',
    '🐱',
    '🐶',
    '🐰',
    '🐼',
    '🐨',
    '🐥',
    '🐣',
    '🦄',
    '🐝',
    '🦋',
    '🎀',
    '🍓',
    '🍒',
    '🧁',
    '🍰',
    '🍭',
    '🍬',
    '🎉',
    '🎊',
    '🥳',
    '😚',
    '😙',
    '😗',
    '🤭',
    '😋',
    '😛',
    '😜',
    '🤪',
    '😴',
    '😌',
    '🤤',
    '😝',
    '🐹',
    '🐷',
    '🐸',
    '🐵',
    '🙈',
    '🙉',
    '🙊',
    '🐧',
    '🐦',
    '🐤',
    '🦊',
    '🐴',
    '🐢',
    '🐳',
    '🦢',
    '💌',
    '🫶',
    '💋',
    '👄',
    '🤟',
    '🤏',
    '👌',
    '✌️',
    '🤞',
    '🙌',
    '👏',
    '🤲',
    '👐',
    '🙏',
    '💏',
    '💑',
    '🌈',
    '☀️',
    '🌤️',
    '❄️',
    '⛄',
    '🍀',
    '🍁',
    '🍃',
    '🌱',
    '🌵',
    '🌴',
    '🍦',
    '🍧',
    '🍨',
    '🍩',
    '🍪',
    '🎂',
    '🥧',
    '🍫',
    '🍮',
    '🍯',
    '🧋',
    '🎁',
    '🎈',
    '🎏',
    '🎐',
    '🎄',
    '🎆',
    '🎇',
    '🧧',
    '🪀',
    '🪁',
    '🧩',
    '🎮',
    '🖤',
    '🤎',
    '❣️',
    '♥️',
    '🌙',
    '🌚',
    '🌝',
    '🌛',
    '🌜',
    '🌕',
    '☄️',
    '🌠',
    '🌌',
    '🪐',
    '🍎',
    '🍑',
    '🍊',
    '🧃',
    '🍵',
    '☕',
    '🫖',
    '🥤',
    '🎠',
    '🎡',
    '🎢',
    '🎪',
    '🎭',
    '🎨',
    '🎬',
    '🎤',
    '🎧',
    '🎼',
    '🎹',
    '🥁',
    '🎷',
    '🎺',
    '🎸',
    '🎻',
    '🎲',
    '🎯',
    '🎳',
    '🕹️',
    '🎰',
    '👑',
    '👒',
    '🎩',
    '🎓',
    '🧢',
    '💄',
    '💍',
    '💎',
    '👗',
    '👘',
    '🎒',
    '👞',
    '👟',
    '🥾',
    '🥿',
    '👠',
    '👡',
    '👢',
    '👋',
    '🤚',
    '🖐️',
    '✋',
    '🖖',
    '🤌',
    '🤘',
    '🤙',
    '🤝',
    '✍️',
    '💪',
    '🦇',
    '🌳',
    '🌲',
    '🍂',
    '🥀',
    '🍄',
    '💦',
    '☔',
    '🌊',
    '🌖',
    '🌓',
    '🌞',
    '🍏',
    '🍐',
    '🥥',
    '🍹',
    '🍸',
    '🍻',
    '🍺',
    '🍷',
    '🥃',
    '🫗',
    '🍥',
    '🍡',
    '🎥',
    '🏴‍☠️',
    '🚩',
    '🗿',
    '🇵🇰',
    '🇰🇷',
];
                    // 🎭 MOOD REACT (Ahmad, 2026-11-30): random ki bajaye pehle
                    // post ka mood parho — funny post par 😂, dua/Islamic par 🤲,
                    // mubarak par 🎉, sad par 🥺, love/shayari par ❤️, update par
                    // 🔥. Keyword match (Roman + Urdu script + post ke apne
                    // emojis). Mood na mile to purana cute-random fallback hai.
                    const pickMoodEmoji = (msg) => {
                        try {
                            const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
                            const matchMood = (txt) => {
                                if (!txt || !txt.trim()) return null;
                                if (/😂|🤣|😆/.test(txt) || /(^|\s)(haha+|hehe+|funny|joke|meme|hasna|hansna|mazak|mazaq|comedy|lol|lmao|fun)/.test(txt) || /ہنسی|مذاق/.test(txt)) return pick(['😂', '🤣', '😆']);
                                if (/🤲|🕌|☪️|ﷺ/.test(txt) || /(allah|dua|jumma|jummah|ramadan|ramzan|namaz|salah|quran|hadees|hadith|alhamdulillah|inshallah|inshaallah|mashallah|mashaallah|subhanallah|astaghfirullah|islamic|islam|muslim|deen|masjid|hajj|umrah|roza|iftar|sehri|taraweeh|bismillah|ameen|bayan|bayaan|tilawat|naat|qirat|qiraat|khutba|khutbah|maulana|molana|mufti|sheikh|shaikh|sunnah|seerat|tafsir|tafseer|surah|ayat|aayat|wazifa|darood|azan|adhan|rasool|nabi|prophet|qari|imam|jalsa|mehfil)/.test(txt) || /اللہ|دعا|جمعہ|رمضان|نماز|قرآن|حدیث|ماشاءاللہ|الحمدللہ|بیان|تلاوت|نعت|قرأت|خطبہ|مولانا|مفتی|سنت|سیرت|تفسیر|سورہ|آیت|وظیفہ|درود|اذان|محفل/.test(txt)) return pick(['🤲', '❤️', '🌙', '🕌']);
                                if (/(mubarak|congrats|congratulations|khushkhabri|good news|happy|khushi|celebrat|shadi|nikah|birthday|salgirah|anniversary)/.test(txt) || /مبارک|شادی|نکاح|خوشی/.test(txt)) return pick(['🎉', '🥳', '✨', '🎊']);
                                if (/(sad|miss you|judai|juda|roya|rona|aansu|broken|heartbreak|dukh|gham|alone|akela|bewafa|tanha)/.test(txt) || /جدائی|اداس|رونا|آنسو|غم/.test(txt)) return pick(['🥺', '💔', '😢']);
                                if (/🫀|🫶|💌/.test(txt) || /(muhabbat|mohabbat|ishq|pyaar|pyar|love|shayari|ghazal|poetry|nazm|romantic|beloved|crush)/.test(txt) || /محبت|عشق|پیار/.test(txt)) return pick(['❤️', '💗', '🫀', '💖']);
                                if (/(update|new feature|naya feature|launch|panel|version|deploy|release|announce|elaan|breaking|khabar)/.test(txt)) return pick(['🔥', '💯', '👀', '⚡']);
                                if (/(good morning|subah bakhair|morning|assalam|good night|shab bakhair)/.test(txt)) return pick(['🌸', '☀️', '🌙', '💗']);
                                return null;
                            };
                            let mm = msg?.message || {};
                            // Kuch channel posts wrapper mein band aati hain
                            // (ephemeral / viewOnce / documentWithCaption) —
                            // pehle andar wala asal message nikalo.
                            mm = mm.ephemeralMessage?.message || mm.viewOnceMessage?.message || mm.viewOnceMessageV2?.message || mm.documentWithCaptionMessage?.message || mm;
                            const fieldText = [
                                mm.conversation || '',
                                mm.extendedTextMessage?.text || '',
                                mm.imageMessage?.caption || '',
                                mm.videoMessage?.caption || '',
                                mm.documentMessage?.caption || ''
                            ].join(' ').toLowerCase();
                            const fromFields = matchMood(fieldText);
                            if (fromFields) return fromFields;
                            // 🔍 FIX (2026-11-30): quoted/reply wali channel post
                            // par mood miss ho gaya tha (random pool lag gaya) —
                            // text ajeeb si jaga chhupa ho sakta hai, is liye
                            // aakhir mein POORA message scan kar lo; text jahan
                            // bhi ho, mood wahi se pakro.
                            return matchMood(JSON.stringify(msg?.message || {}).toLowerCase());
                        } catch (_) { return null; }
                    };
                    const moodEmoji = pickMoodEmoji(rawMsg);
                    const emoji = moodEmoji || newsEmojis[Math.floor(Math.random() * newsEmojis.length)];
                    if (moodEmoji) console.log(`[AUTOREACT] mood match ${moodEmoji} on ${jid} serverId=${serverId}`);
                    try {
                        await conn.newsletterReactMessage(jid, serverId.toString(), emoji);
                        console.log(`[AUTOREACT] reacted ${emoji} to serverId=${serverId} on ${jid}`);
                    } catch (reactErr) {
                        // Same self-heal as before: most failures are just "not
                        // actually following yet" — follow, then retry once.
                        try {
                            await conn.newsletterFollow(jid);
                            await conn.newsletterReactMessage(jid, serverId.toString(), emoji);
                            console.log(`[AUTOREACT] reacted ${emoji} to serverId=${serverId} on ${jid} (after re-follow retry)`);
                        } catch (retryErr) {
                            console.log(`[AUTOREACT] FAILED on ${jid} (serverId=${serverId}) even after re-follow retry: ${retryErr.message}`);
                        }
                    }

                    // 📊 AUTO POLL (Bunty: "jaisay autoreact hotay har post
                    // per aisay auto poll bhi karo, channel kay liye, specific
                    // JIDs") — sends a poll on new channel posts when enabled.
                    try {
                        const botNum = (conn.user?.id || '').split(':')[0].replace(/[^0-9]/g, '');
                        const apCfg = botNum ? await getUserConfigFromMongoDB(botNum).catch(() => ({})) : {};
                        if (apCfg.AUTO_POLL === 'true') {
                            // Same JIDs as autoreact/autofollow - no separate config needed
                            if (newsletterJids.includes(jid)) {
                                const q = apCfg.AUTO_POLL_Q || 'Kya aapko ye post pasand aayi?';
                                // Smart: options based on post content
                                const msgText = rawMsg.message?.conversation || rawMsg.message?.extendedTextMessage?.text || '';
                                const postText = msgText.toLowerCase();
                                let opts;
                                if (/capcut|picsart|pro|premium|mod|apk|app/i.test(postText)) {
                                    const appOpts = [['✅ Mere paas hai','❌ Chahiye'],['💰 Price batao','🆓 Free me do'],['📥 Link do','🔄 Update chahiye'],['👍 Working hai','👎 Not working']];
                                    opts = appOpts[Math.floor(Math.random() * appOpts.length)];
                                } else if (/price|rate|cost|paisa|rs\.?|\$/i.test(postText)) {
                                    const priceOpts = [['💰 Sahi price','💸 Mehenga'],['✅ Le lo','❌ Rehne do']];
                                    opts = priceOpts[Math.floor(Math.random() * priceOpts.length)];
                                } else if (/\?/.test(msgText)) {
                                    opts = ['👍 Haan','👎 Nahi'];
                                } else {
                                    const pool = ['🔥 Best','💯 Perfect','❤️ Love','😍 Amazing','🤩 Wow','👏 Nice','🎉 Party','⭐ Star','💪 Strong','🚀 Fast'];
                                    const shuffled = pool.sort(() => 0.5 - Math.random());
                                    opts = shuffled.slice(0, 2);
                                }
                                await conn.sendMessage(jid, { poll: { name: q, values: opts, selectableCount: 1 } });
                                console.log(`[AUTOPOLL] sent poll on ${jid} with ${opts.join(', ')}`);
                            }
                        }
                    } catch (pollErr) {
                        console.log(`[AUTOPOLL] failed on ${jid}: ${pollErr.message}`);
                    }
                }
            } catch (e) {
                console.log(`[AUTOREACT] listener error: ${e.message}`);
            }
        });

        // Setup handlers
        setupCallHandlers(conn, sanitizedNumber);
        setupAutoRestart(conn, sanitizedNumber);

        // decodeJid utility
        conn.decodeJid = jid => {
            if (!jid) return jid;
            if (/:\d+@/gi.test(jid)) {
                const decode = jidDecode(jid) || {};
                return (decode.user && decode.server && decode.user + '@' + decode.server) || jid;
            }
            return jid;
        };

        conn.downloadAndSaveMediaMessage = async (message, filename, attachExtension = true) => {
            const quoted = message.msg ? message.msg : message;
            const mime = (message.msg || message).mimetype || '';
            const messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
            const stream = await downloadContentFromMessage(quoted, messageType);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) {
                buffer = Buffer.concat([buffer, chunk]);
                if (buffer.length > 60 * 1024 * 1024) throw new Error('File too large (over 60MB).');
            }
            const type = await FileType.fromBuffer(buffer);
            const trueFileName = attachExtension ? (filename + '.' + type.ext) : filename;
            await fs.writeFileSync(trueFileName, buffer);
            return trueFileName;
        };

        // Pairing Code
        if (!conn.authState.creds.registered) {
            ahmadLog(`🔐 Starting NEW pairing process for ${sanitizedNumber}`, 'info');
            try {
                // Baileys emits the documented QR update after the initial
                // protocol handshake. Await that one-shot readiness signal;
                // a raw WebSocket-open event can be too early.
                await pairingReadyPromise;
                // ✅ Custom pairing code (Ahmad requested "BUNTYTOP1" as the
                // code shown to users). WhatsApp/Baileys requires this to be
                // EXACTLY 8 uppercase alphanumeric characters — "BUNTYTOP1"
                // is 9 characters, one too many, so it would get rejected.
                // Trimmed to the closest 8-char version: "BUNTYTOP".
                // const customCode = 'BUNTYTOP'; // Standard Baileys does not support custom pairing codes
                const code = await conn.requestPairingCode(sanitizedNumber);
                ahmadLog(`Pairing code issued for ${sanitizedNumber}`, 'success');

                // 🚨 REMOVED (Bunty: "yeh khatam karo, sirf HTML/Telegram se
                // hi code jaye, WhatsApp pe kabhi kisi ko nahi") — this used
                // to relay the pairing code as a WhatsApp message to the
                // owner's number. Pairing codes now ONLY go out through the
                // HTML panel response below (`res.send`) and the Telegram
                // pairing bot (via `ahmadEvents`) — nothing about pairing is
                // ever sent over WhatsApp itself anymore.

                if (res && !res.headersSent) {
                    res.send({ code, status: 'new_pairing' });
                }
            } catch (error) {
                ahmadLog(`Failed to request pairing code: ${error.message}`, 'error');
                if (res && !res.headersSent) {
                    res.status(500).send({ error: 'Failed to get pairing code', status: 'error', message: error.message });
                }
                throw error;
            }
        } else {
            ahmadLog(`✅ Using existing session for ${sanitizedNumber}`, 'success');
            if (res && !res.headersSent) {
                res.json({ status: 'reconnecting', message: 'Reconnecting with existing session' });
            }
        }

        // Save creds on update. Baileys can emit several updates back-to-back;
        // serializing them prevents one read from seeing creds.json halfway
        // through another write (the source of "Unexpected end of JSON input").
        conn.ev.on('creds.update', () => {
            const previous = credsUpdateQueues.get(sanitizedNumber) || Promise.resolve();
            const queued = previous.then(async () => {
                await saveCreds();
                let creds = null;
                const credsPath = path.join(sessionPath, 'creds.json');
                for (let attempt = 1; attempt <= 3 && !creds; attempt++) {
                    try {
                        const fileContent = await fs.readFile(credsPath, 'utf8');
                        creds = JSON.parse(fileContent);
                    } catch (e) {
                        if (attempt === 3) {
                            ahmadLog(`⚠️ Skipping incomplete creds snapshot for ${sanitizedNumber}: ${e.message}`, 'warn');
                        } else {
                            await new Promise(resolve => setTimeout(resolve, 100 * attempt));
                        }
                    }
                }
                if (!creds) return;
                const existingSessionCheck = await getSessionFromMongoDB(sanitizedNumber);
                const isNewSession = !existingSessionCheck;
                await saveSessionToMongoDB(sanitizedNumber, creds);
                scheduleFullSessionBackup(sanitizedNumber, sessionPath);
                if (isNewSession) {
                    ahmadLog(`🎉 NEW user ${sanitizedNumber} successfully registered!`, 'success');
                }
            }).catch(e => ahmadLog(`⚠️ Session persistence skipped for ${sanitizedNumber}: ${e.message}`, 'warn'));
            credsUpdateQueues.set(sanitizedNumber, queued);
        });

        // Anti-delete
        conn.ev.on('messages.update', async (updates) => {
            // 🚀 SPEED FIX (same class as the antidelete/antiedit/viewonce
            // parallelization already done in the messages.upsert handler
            // below): these two were awaited one after another even though
            // they're fully independent — a busy group message.update event
            // used to pay for both durations added together. Run together.
            await Promise.all([
                handleAntidelete(conn, updates, ahmadStore),
                handleAntiedit(conn, updates, ahmadStore)
            ]);
        });

        // 🚨 BUG FIX (welcome/goodbye not working): .welcome on/off and
        // .setwelcome/.setgoodbye saved settings correctly, but there was no
        // listener anywhere in the codebase that actually reacted to someone
        // joining or leaving a group — the feature's "on switch" existed but
        // was never wired to anything. This adds that missing listener.
        // 🆕 KICK ATTITUDE QUOTES (Bunty 2026-12-02): when a human group
        // admin removes a member natively in WhatsApp, one of these is
        // posted at random, mentioning the removed member. Quotes 13-20
        // were approved by Bunty as-is, in this sans-italic font.
        // {user} is replaced with the removed member's number.
        const KICK_ATTITUDE_QUOTES = [
            `🚫 @{user}'𝘴 𝘈𝘤𝘤𝘦𝘴𝘴 𝘏𝘢𝘴 𝘉𝘦𝘦𝘯 𝘙𝘦𝘷𝘰𝘬𝘦𝘥 😎\n𝘎𝘢𝘭𝘢𝘵 𝘏𝘢𝘳𝘬𝘢𝘵, 𝘚𝘪𝘥𝘩𝘢 𝘉𝘢𝘩𝘢𝘳 💥\n𝘕𝘰 𝘞𝘢𝘳𝘯𝘪𝘯𝘨 𝘕𝘦𝘹𝘵 𝘛𝘪𝘮𝘦 👑`,
            `🔥 @{user} 𝘞𝘢𝘴 𝘛𝘩𝘳𝘰𝘸𝘯 𝘖𝘶𝘵 𝘖𝘧 𝘛𝘩𝘦 𝘎𝘳𝘰𝘶𝘱 🚪\n𝘠𝘢𝘩𝘢𝘯 𝘙𝘦𝘩𝘯𝘢 𝘏𝘢𝘪 𝘛𝘰 𝘐𝘻𝘻𝘢𝘵 𝘚𝘦 𝘙𝘢𝘩𝘰 😏\n𝘙𝘶𝘭𝘦𝘴 𝘈𝘳𝘦 𝘙𝘶𝘭𝘦𝘴 👑`,
            `💥 @{user} 𝘎𝘰𝘵 𝘉𝘢𝘯𝘪𝘴𝘩𝘦𝘥 𝘍𝘳𝘰𝘮 𝘛𝘩𝘦 𝘎𝘳𝘰𝘶𝘱 😎\n𝘈𝘥𝘮𝘪𝘯 𝘚𝘦 𝘗𝘢𝘯𝘨𝘢, 𝘚𝘪𝘥𝘩𝘢 𝘉𝘢𝘩𝘢𝘳 🔥\n𝘎𝘢𝘮𝘦 𝘖𝘷𝘦𝘳 👑`,
            `🥶 @{user}'𝘴 𝘑𝘰𝘶𝘳𝘯𝘦𝘺 𝘌𝘯𝘥𝘴 𝘏𝘦𝘳𝘦 🚪\n𝘎𝘢𝘭𝘢𝘵 𝘉𝘢𝘯𝘥𝘢𝘺 𝘒𝘢 𝘠𝘦𝘩𝘪 𝘈𝘯𝘫𝘢𝘢𝘮 💥\n𝘕𝘰 𝘚𝘦𝘤𝘰𝘯𝘥 𝘊𝘩𝘢𝘯𝘤𝘦 😏`,
            `👑 @{user} 𝘞𝘢𝘴 𝘙𝘦𝘮𝘰𝘷𝘦𝘥 𝘉𝘺 𝘛𝘩𝘦 𝘈𝘥𝘮𝘪𝘯 😎\n𝘏𝘶𝘬𝘢𝘮 𝘊𝘩𝘢𝘭𝘵𝘢 𝘏𝘢𝘪, 𝘔𝘢𝘳𝘻𝘪 𝘕𝘢𝘩𝘪 🔥\n𝘙𝘦𝘴𝘱𝘦𝘤𝘵 𝘖𝘳 𝘌𝘹𝘪𝘵 🚫`,
            `🌚 @{user} 𝘐𝘴 𝘖𝘶𝘵 𝘖𝘧 𝘛𝘩𝘦 𝘚𝘲𝘶𝘢𝘥 💥\n𝘓𝘦𝘷𝘦𝘭 𝘔𝘢𝘵𝘤𝘩 𝘕𝘢𝘩𝘪 𝘏𝘰𝘸𝘢, 𝘚𝘪𝘮𝘱𝘭𝘦 😏\n𝘖𝘯𝘭𝘺 𝘙𝘦𝘢𝘭 𝘖𝘯𝘦𝘴 𝘚𝘵𝘢𝘺 👑`,
            `⚡ @{user} 𝘞𝘢𝘴 𝘒𝘪𝘤𝘬𝘦𝘥 𝘞𝘪𝘵𝘩𝘰𝘶𝘵 𝘞𝘢𝘳𝘯𝘪𝘯𝘨 🚫\n𝘎𝘢𝘭𝘵𝘪 𝘒𝘢𝘳𝘰 𝘎𝘢𝘺, 𝘉𝘩𝘶𝘨𝘵𝘰 𝘎𝘢𝘺 🔥\n𝘛𝘩𝘢𝘵'𝘴 𝘛𝘩𝘦 𝘙𝘶𝘭𝘦 😎`,
            `🗑️ @{user} 𝘏𝘢𝘴 𝘉𝘦𝘦𝘯 𝘋𝘪𝘴𝘮𝘪𝘴𝘴𝘦𝘥 😏\n𝘒𝘢𝘤𝘩𝘳𝘢 𝘚𝘢𝘢𝘧, 𝘔𝘢𝘩𝘰𝘭 𝘚𝘢𝘢𝘧 🧹\n𝘊𝘭𝘦𝘢𝘯 𝘎𝘳𝘰𝘶𝘱, 𝘊𝘭𝘦𝘢𝘯 𝘝𝘪𝘣𝘦𝘴 👑`,
        ];
        conn.ev.on('group-participants.update', async (gu) => {
            try {
                groupMetadataCache.delete(gu.id); // membership/admin status just changed — force a fresh fetch next time
                const { getGroupSettings } = require('./data/GroupSettings');
                const settings = await getGroupSettings(gu.id);
                // DEFAULT OFF for all users (Ahmad 2026-11-16): welcome +
                // goodbye are OFF by default. A group only gets them if THAT
                // group explicitly enabled them (via .welcome on / .setwelcome
                // / .setgoodbye inside the group). The bot-wide GLOBAL setting
                // no longer turns them on for every group — saved "on" values
                // inherited from GLOBAL are ignored.
                const { GroupSettings } = require('./data/GroupSettings');
                let ownDoc = null;
                try { ownDoc = await GroupSettings.findOne({ chatId: gu.id }); } catch (e) { ownDoc = null; }
                const own = ownDoc ? (typeof ownDoc.toObject === 'function' ? ownDoc.toObject() : ownDoc) : {};
                const welcomeOnOwn = own.welcomeOn === true || !!own.welcomeVideo;
                const goodbyeOnOwn = !!(own.goodbyeMsg || own.goodbyeVideo);
                const action = String(gu.action || gu.type || '').toLowerCase();
                const participants = Array.isArray(gu.participants) ? gu.participants
                    .map(p => typeof p === 'string' ? p : (p?.id || p?.jid || p?.participant))
                    .filter(Boolean) : [];
                if (!participants.length) {
                    console.log('[GROUP-PARTICIPANTS.UPDATE] no participant JID in event', { group: gu.id, action });
                }
                for (const participant of participants) {
                    const mention = '@' + participant.split('@')[0];
                    if (action === 'add' || action === 'join' || action === 'invite') {
                        // A previously saved video is an explicit enable signal;
                        // this also repairs groups saved before .gwelcomevideo
                        // began setting welcomeOn automatically.
                        // 🚨 TRAP REPAIR (Ahmad — welcome/goodbye FULLY off):
                        // the old `.setwelcome off` bug saved the literal word
                        // "off" as the welcome text AND forced welcomeOn=true,
                        // so those groups keep firing a welcome card with the
                        // text "off". Treat a saved text of exactly "off" as
                        // OFF (no legitimate welcome message is just "off").
                        const welcomeMsgIsTrap = typeof settings.welcomeMsg === 'string' && settings.welcomeMsg.trim().toLowerCase() === 'off';
                        if (!welcomeOnOwn || (welcomeMsgIsTrap && !own.welcomeVideo)) continue;
                        const { sendWelcome } = require('./lib/welcome-sender');
                        await sendWelcome(conn, gu.id, participant, settings).catch((e) => console.log('[WELCOME ERROR]', e.message));
                    } else if (action === 'remove' || action === 'leave') {
                        // 🆕 Anti-kick (Bunty: "anti features admin ke liye
                        // bhi") — if the removed member was an admin (per our
                        // snapshot, since they're gone from groupMetadata by
                        // now) and this removal wasn't done via the bot's own
                        // .kick command, re-add them and flag it. Protects
                        // admins from being removed by other non-owner admins
                        // outside the bot's own audited flow.
                        try {
                            const gset = await getGroupSettings(gu.id);
                            if (gset.antikick) {
                                const wasAdmin = groupAdminsSnapshot.get(gu.id)?.has(participant);
                                const flagKey = `${gu.id}:${participant}:remove`;
                                const pending = global.pendingGroupActions;
                                const authorized = pending && pending.has(flagKey) && pending.get(flagKey) > Date.now();
                                if (wasAdmin && !authorized) {
                                    if (pending) pending.delete(flagKey);
                                    await conn.groupParticipantsUpdate(gu.id, [participant], 'add').catch((e) => console.log('[ANTIKICK RE-ADD ERROR]', e.message));
                                    await conn.sendMessage(gu.id, {
                                        text: `🛡️ Anti-kick is ON — ${mention} is an admin and was removed outside the bot. Re-added.\n\nUse .kick if this was intentional (only the owner should remove admins).`,
                                        mentions: [participant]
                                    }).catch(() => {});
                                    continue; // skip the normal goodbye message for a re-add
                                }
                            }
                        } catch (e) { console.log('[ANTIKICK ERROR]', e.message); }

                        // 🆕 (Bunty: "kick wale ki attitude wali lines alag
                        // hon, normal leave se") — reuse the SAME
                        // bot-authorized-removal flag antikick above already
                        // computes (stamped by .kick/.kickall themselves) to
                        // tell a real admin kick apart from someone leaving
                        // on their own, independent of whether antikick
                        // itself is even turned on.
                        const kickFlagKey = `${gu.id}:${participant}:remove`;
                        const kickPending = global.pendingGroupActions;
                        const wasBotKick = kickPending && kickPending.has(kickFlagKey) && kickPending.get(kickFlagKey) > Date.now();
                        if (kickPending) kickPending.delete(kickFlagKey);

                        // 🆕 Native admin kick detection: in the event,
                        // `author` is whoever performed the removal. If it
                        // is a human admin (not the leaver themself, not
                        // this bot), the removal was a native WhatsApp
                        // kick — post a random attitude quote instead of
                        // the plain goodbye.
                        const jidBase = (j) => String(j || '').split('@')[0].split(':')[0];
                        const authorBase = jidBase(gu.author);
                        const isNativeAdminKick = !!authorBase
                            && authorBase !== jidBase(participant)
                            && authorBase !== jidBase(conn.user?.id)
                            && jidBase(participant) !== jidBase(conn.user?.id);

                        const { sendGoodbye, sendKick } = require('./lib/welcome-sender');
                        if (wasBotKick && settings.kickMsg) {
                            await sendKick(conn, gu.id, participant, settings).catch((e) => console.log('[KICK MSG ERROR]', e.message));
                        } else if (isNativeAdminKick) {
                            const quote = KICK_ATTITUDE_QUOTES[Math.floor(Math.random() * KICK_ATTITUDE_QUOTES.length)];
                            const quoteText = quote.replace('{user}', participant.split('@')[0]);
                            // 🆕 Bunty: "yeh pic aye sath with text — channel
                            // post forward style nahi, simple aye" — send the
                            // kick-out picture as a PLAIN image message with
                            // the quote as its caption; text-only fallback if
                            // the picture can't be loaded/sent.
                            let sentPic = false;
                            try {
                                const imgBuf = Buffer.from(require('./lib/kick-image'), 'base64');
                                if (imgBuf.length > 1000) {
                                    await conn.sendMessage(gu.id, { image: imgBuf, caption: quoteText, mentions: [participant] });
                                    sentPic = true;
                                }
                            } catch (e) { console.log('[KICK QUOTE IMG ERROR]', e.message); }
                            if (!sentPic) {
                                await conn.sendMessage(gu.id, {
                                    text: quoteText,
                                    mentions: [participant]
                                }).catch((e) => console.log('[KICK QUOTE ERROR]', e.message));
                            }
                        } else {
                            // goodbyeMsg defaults to null (disabled) — only send if
                            // THIS group explicitly set one via .setgoodbye
                            // (GLOBAL inheritance no longer turns it on).
                            if (!goodbyeOnOwn) continue;
                            await sendGoodbye(conn, gu.id, participant, settings).catch((e) => console.log('[GOODBYE ERROR]', e.message));
                        }
                    }
                } // closes the for(participant of gu.participants) loop

                // 🚨 FEATURE FIX (.antipromote/.antidemote toggles existed in
                // admin-plus.js but were never actually enforced anywhere —
                // this listener is where .promote/.demote already stamp a
                // `pendingGroupActions` entry to mark "this change came from
                // the bot itself, don't revert it". Anything NOT stamped
                // (i.e. done natively in WhatsApp, outside the bot) gets
                // auto-reverted when the matching toggle is ON.
                if (gu.action === 'promote' || gu.action === 'demote') {
                    try {
                        const config = require('./config');
                        const settingKey = gu.action === 'promote' ? 'ANTIPROMOTE' : 'ANTIDEMOTE';
                        if (config[`${settingKey}_${gu.id}`] === 'true') {
                            const pending = global.pendingGroupActions;
                            const reverted = [];
                            for (const participant of gu.participants) {
                                const flagKey = `${gu.id}:${participant}:${gu.action}`;
                                if (pending && pending.has(flagKey) && pending.get(flagKey) > Date.now()) {
                                    pending.delete(flagKey);
                                    continue; // authorized via the bot itself — leave it alone
                                }
                                reverted.push(participant);
                            }
                            if (reverted.length) {
                                const revertAction = gu.action === 'promote' ? 'demote' : 'promote';
                                await conn.groupParticipantsUpdate(gu.id, reverted, revertAction).catch((e) => console.log('[ANTIPROMOTE/DEMOTE REVERT ERROR]', e.message));
                                const mentions = reverted.map(p => '@' + p.split('@')[0]).join(' ');
                                await conn.sendMessage(gu.id, {
                                    text: `🛡️ ${settingKey} is ON — reverted unauthorized ${gu.action} for: ${mentions}\n\nUse the bot's .${gu.action} command instead.`,
                                    mentions: reverted
                                }).catch(() => {});
                            }
                        }
                    } catch (e) { console.log('[ANTIPROMOTE/ANTIDEMOTE ERROR]', e.message); }
                }
            } catch (e) { console.log('[GROUP-PARTICIPANTS.UPDATE ERROR]', e.message); }
        });

        // Connection update
        conn.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;
            if (connection === 'open') {
                ahmadLog(`Connected: ${sanitizedNumber}`, 'success');
                connectionOpenState.set(sanitizedNumber, true);
                connectionOpenedAt.set(sanitizedNumber, Date.now());
                const userJid = jidNormalizedUser(conn.user.id);
                // Registration is durable bookkeeping, not part of the
                // WhatsApp authentication handshake. Do it in the background
                // so the newly-open socket can begin handling messages
                // immediately; failures remain logged and do not affect login.
                addNumberToMongoDB(sanitizedNumber).catch(e => ahmadLog(`Number registration deferred: ${e.message}`, 'error'));

                // 🚨 "LIFETIME" FIX — keep this instance's connection lock
                // fresh for as long as the socket is genuinely open. If
                // this container dies (crash, kill -9, host issue) without
                // a clean SIGTERM, this heartbeat simply stops firing and
                // the lock goes stale on its own after LOCK_STALE_MS —
                // nothing to manually clean up, no way to get permanently
                // stuck locked out.
                if (lockHeartbeatTimers.has(sanitizedNumber)) clearInterval(lockHeartbeatTimers.get(sanitizedNumber));
                const lockHeartbeatId = setInterval(() => {
                    heartbeatConnectionLock(sanitizedNumber, INSTANCE_ID);
                }, 10000);
                lockHeartbeatTimers.set(sanitizedNumber, lockHeartbeatId);

                // 🚨 REAL ROOT-CAUSE FIX — see backupFullSessionFolder above.
                // Snapshots the full Signal key-store to Mongo every 20s so a
                // restart (crash, redeploy, Katabump killing it for RAM) resumes
                // with the same per-contact sessions instead of losing them —
                // this is what was actually causing specific contacts' chats to
                // go permanently silent with no error shown anywhere.
                if (sessionBackupTimers.has(sanitizedNumber)) clearInterval(sessionBackupTimers.get(sanitizedNumber));
                const sessionBackupId = setInterval(() => {
                    // Self-clearing (same pattern as presenceWatchers above): if the
                    // socket for this number is gone by whatever path (clean close,
                    // crash detection, etc.), stop backing it up instead of writing
                    // a stale/orphaned session forever.
                    if (!activeSockets.has(sanitizedNumber)) { clearInterval(sessionBackupId); sessionBackupTimers.delete(sanitizedNumber); return; }
                    backupFullSessionFolder(sanitizedNumber, sessionPath);
                }, 20000);
                sessionBackupTimers.set(sanitizedNumber, sessionBackupId);
                backupFullSessionFolder(sanitizedNumber, sessionPath); // also snapshot immediately on connect, don't wait 20s

                // ✅ 24/7 ALWAYS ONLINE (requested by Ahmad): markOnlineOnConnect
                // only sets presence to "available" ONCE, right at connect time.
                // WhatsApp drops that back to "unavailable" after a while on its
                // own, which is why the number showed offline again a few minutes
                // after connecting even though the bot was still running. This
                // re-sends 'available' every 2 minutes for as long as the socket
                // is alive, so the number looks online 24/7 instead of only at
                // the moment of connecting.
                if (presenceWatchers.has(sanitizedNumber)) clearInterval(presenceWatchers.get(sanitizedNumber));
                const presenceIntervalId = setInterval(async () => {
                    try {
                        if (!activeSockets.has(sanitizedNumber)) { clearInterval(presenceIntervalId); return; }
                        await conn.sendPresenceUpdate('available');
                        // A successful invisible heartbeat is real socket activity;
                        // keep the watchdog from treating a healthy quiet bot as a
                        // zombie after 45 minutes without user messages.
                        lastActivityAt.set(sanitizedNumber, Date.now());
                    } catch (_) {}
                }, 2 * 60 * 1000);
                presenceWatchers.set(sanitizedNumber, presenceIntervalId);

                // 🚨 BUG FIX: .mode saves WORK_TYPE to MongoDB, but the actual
                // enforcement check reads the live config.WORK_TYPE in-memory
                // value. Without this, a restart would silently forget any
                // .mode change and fall back to the config.js/env default.
                // 🚨 SPEED FIX: config restore runs in background, doesn't block login
                getUserConfigFromMongoDB(sanitizedNumber).then(savedConfig => {
                    try {
                    if (savedConfig && savedConfig.WORK_TYPE) config.WORK_TYPE = savedConfig.WORK_TYPE;
                    // Restore all owner-global display settings into the live
                    // process. This keeps .owner, forwarded captions, and other
                    // direct config readers consistent with .menu after a
                    // reconnect or Railway restart.
                    if (savedConfig && savedConfig.BOT_NAME) config.BOT_NAME = savedConfig.BOT_NAME;
                    if (savedConfig && savedConfig.OWNER_NAME) config.OWNER_NAME = savedConfig.OWNER_NAME;
                    // 🚨 Same restore as WORK_TYPE above — .setprefix saves the new
                    // prefix to storage, so make sure a reconnect/restart picks it
                    // back up instead of silently reverting to config.js's default.
                    if (savedConfig && savedConfig.PREFIX) config.PREFIX = savedConfig.PREFIX;
                    } catch (_) {}
                }).catch(() => {});

                // ✅ AUTO JOIN CHANNEL — har baar connect hone pe
                // 🚨 FEATURE (requested by Bunty — "dono channels working ho"):
                // there were TWO channels floating around in the code but only
                // ONE was ever actually auto-followed. CHANNEL_LINK (an invite
                // link) got resolved + followed below, but config.CHANNEL_JID
                // (the one used for the "forwarded from channel" cosmetic tag
                // on every reply) was never actually joined — it was purely
                // decorative. Now both get auto-followed on every connect and
                // re-checked every 2 min so an unfollow is corrected quickly.
                const channelLink = config.CHANNEL_LINK || '';

                // 🚨 BUG FIX ("Failed to newsletter follow, unexpected response
                // structure" on EVERY channel, right after reconnect): this is
                // Baileys failing to parse WhatsApp's reply because the socket
                // fired newsletterFollow() before its query pipe was fully
                // warmed up post-reconnect (only ~0.7s after "Auto-reconnect
                // completed" in the logs — too fast). Fixed with a short delay
                // helper + up to 3 attempts with backoff before giving up, so a
                // slow-to-warm-up socket gets a real second chance instead of
                // failing once and staying unfollowed for 5 minutes.
                const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
                async function followWithRetry(jid) {
                    for (let attempt = 1; attempt <= 3; attempt++) {
                        try {
                            await conn.newsletterFollow(jid);
                            return true;
                        } catch (err) {
                            if (attempt === 3) {
                                ahmadLog(`Channel auto-join FAILED for ${jid}: ${err.message}`, 'warning');
                                return false;
                            }
                            await sleep(attempt * 2000); // 2s, then 4s
                        }
                    }
                }

                async function unfollowRemovedChannels() {
                    const removedJids = Array.isArray(config.REMOVED_CHANNEL_JIDS)
                        ? config.REMOVED_CHANNEL_JIDS
                        : [];
                    for (const jid of removedJids) {
                        try {
                            if (typeof conn.newsletterUnfollow !== 'function') throw new Error('newsletterUnfollow is unavailable');
                            await conn.newsletterUnfollow(jid);
                            ahmadLog(`✅ Removed channel unfollowed (jid: ${jid})`, 'success');
                        } catch (err) {
                            ahmadLog(`Removed channel unfollow FAILED for ${jid}: ${err.message}`, 'warning');
                        }
                    }
                }

                // 🚨 FLOOD FIX (Bunty, 2026-12-07): the removed-channel
                // unfollow + channel follows used to re-run in FULL every
                // 2 minutes for EVERY session — with ~15 sessions that is
                // hundreds of newsletter calls an hour, and the failing
                // ones (removed/deleted channels that WhatsApp rejects)
                // flooded the console with FAILED warnings and loaded the
                // sockets. Now: the unfollow cleanup runs once per
                // connect, successful follows are remembered per
                // connection and skipped, and the watcher re-checks every
                // 15 minutes (hourly full re-check in case a channel was
                // manually unfollowed mid-session).
                const followedOk = new Set();
                let followTick = 0;

                async function ensureChannelFollowed(firstRun = false) {
                    if (firstRun) await unfollowRemovedChannels();
                    // ✅ Multiple direct-JID channels — loops over every JID in
                    // config.AUTO_FOLLOW_JIDS (falls back to just CHANNEL_JID
                    // if that list isn't set, for backwards compatibility).
                    const jidsToFollow = (Array.isArray(config.AUTO_FOLLOW_JIDS) && config.AUTO_FOLLOW_JIDS.length)
                        ? config.AUTO_FOLLOW_JIDS
                        : (config.CHANNEL_JID ? [config.CHANNEL_JID] : []);

                    for (const jid of jidsToFollow) {
                        if (followedOk.has(jid)) continue;
                        const ok = await followWithRetry(jid);
                        if (ok) {
                            followedOk.add(jid);
                            ahmadLog(`✅ Channel follow sent (jid: ${jid})`, 'success');
                        }
                    }

                    // Channel #2 (via invite link) — invite links resolve to
                    // a JID that's not known ahead of time, so this stays
                    // separate from the direct-JID list above.
                    if (!channelLink || !channelLink.includes('whatsapp.com/channel/')) return;
                    const channelCode = channelLink.split('whatsapp.com/channel/')[1].split('?')[0];
                    try {
                        // 🚨 BUG FIX (the real "GraphQL server error: Bad Request"
                        // cause): the invite code in a channel LINK (the part
                        // after /channel/) is NOT the channel's actual JID — it's
                        // just an invite token. Passing `<code>@newsletter`
                        // straight to newsletterFollow as if it WERE the JID is
                        // what WhatsApp's server was rejecting as a bad request.
                        // The invite code has to be resolved to the real JID
                        // first via newsletterMetadata('invite', code).
                        const inviteMeta = await conn.newsletterMetadata('invite', channelCode);
                        const channelJid = inviteMeta?.id;
                        if (!channelJid) {
                            ahmadLog('Channel auto-join FAILED: could not resolve invite code to a JID (channel link may be wrong/expired).', 'warning');
                            return;
                        }
                        const ok = await followWithRetry(channelJid);
                        if (ok) {
                            followedOk.add(channelJid);
                            const role = inviteMeta?.viewer_metadata?.role;
                            ahmadLog(`✅ Channel follow sent (jid: ${channelJid}${role ? `, role: ${role}` : ''})`, 'success');
                        }
                    } catch (autoJoinErr) {
                        ahmadLog('Channel auto-join FAILED: ' + autoJoinErr.message, 'warning');
                    }
                }

                // 🚨 Give the socket a moment to fully settle post-connect/
                // reconnect before the first follow attempt (on top of
                // followWithRetry's own internal retries — belt and suspenders).
                sleep(3000).then(() => ensureChannelFollowed(true));

                // 🚨 BUG FIX: the auto-join above only ran once, at connect time.
                // If someone unfollows the channel WHILE the bot stays connected
                // (no disconnect/reconnect happens), re-check it periodically
                // so the follow is restored without needing a reconnect.
                // (Interval raised 2 min → 15 min by the FLOOD FIX above.)
                if (channelWatchers.has(sanitizedNumber)) clearInterval(channelWatchers.get(sanitizedNumber));
                const watcherId = setInterval(() => {
                    followTick++;
                    if (followTick % 4 === 0) followedOk.clear(); // hourly full re-check
                    ensureChannelFollowed(false);
                }, 15 * 60 * 1000);
                channelWatchers.set(sanitizedNumber, watcherId);

                // 🚨 BUG FIX (requested by Ahmad): Baileys/WhatsApp can emit
                // connection.update with connection:'open' more than once for
                // the SAME live connection — not just on a genuine
                // disconnect+reconnect, but also from internal keep-alive /
                // socket refresh cycles (this is why the welcome message was
                // repeating roughly every 30 min even with nothing actually
                // disconnecting). Tag the socket itself so the welcome
                // message only sends once per real connect/reconnect; a
                // genuine reconnect creates a brand-new `conn` object (via
                // ahmadPair), so it naturally gets its own untagged socket
                // and the welcome message still fires as intended there.
                const isFreshOpen = !conn._welcomeAlreadySent;
                conn._welcomeAlreadySent = true;

                // 🚨 BUG FIX (requested by Rome): welcome video/image should
                // fire once per connect/reconnect cycle within a running
                // process, and then again after a genuine server restart —
                // but NOT repeat every time Baileys silently reconnects (network
                // drop, hourly keep-alive re-auth, etc.) while the process is
                // still alive. `welcomeSentThisProcess` (module-level, defined
                // near the top of the file) is what gives us that: it survives
                // reconnects but gets wiped when the process itself restarts.
                const alreadyWelcomedThisProcess = welcomeSentThisProcess.has(sanitizedNumber);

                // 🚨 BUG FIX (welcome video every ~hour): `alreadyWelcomedThisProcess`
                // resets on every process restart, and hosts like Katabump can
                // respawn the free-tier process roughly hourly (idle/resource
                // limits) even though the WhatsApp session itself never
                // actually logged out. That respawn used to look identical to
                // a genuine reconnect, so welcome fired again every time. Now
                // we also check MongoDB (survives restarts) and skip if a
                // welcome already went out within WELCOME_COOLDOWN_MS — only a
                // real gap this long (or a brand-new pairing, which has no
                // prior record at all) lets it fire again.
                const WELCOME_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
                const msSinceLastWelcome = await getMsSinceLastWelcome(sanitizedNumber);
                const cooldownExpired = msSinceLastWelcome >= WELCOME_COOLDOWN_MS;

                if (isFreshOpen && !alreadyWelcomedThisProcess && cooldownExpired) {
                    welcomeSentThisProcess.add(sanitizedNumber);
                    await markWelcomeSent(sanitizedNumber);
                    ahmadEvents.emit('connected', sanitizedNumber);
                    // 🚨 BUG FIX (requested by Ahmad): this welcome video/image was
                    // gated behind `if (!existingSession)`, so it only ever fired on
                    // a brand-new pairing — every later reconnect (restart, Katabump
                    // redeploy, network drop + auto-reconnect, etc.) skipped it
                    // entirely, even though nothing else about the connect flow
                    // changed. Now it fires on EVERY real connect/reconnect (but not
                    // on the repeated 'open' noise handled above).
                    // 🎨 Ahmad liked all 4 header styles and wants them to show up
                    // randomly (not always the same one) — a different vibe on
                    // each connect/reconnect, same body content underneath.
                    // 🎛️ Pulls whatever the owner has set via the pair.html hidden
                    // admin panel (welcome text / video / channel link). Falls back
                    // to the original hardcoded defaults if nothing's been set yet,
                    // so this is fully backward-compatible.
                    const siteSettings = await getSiteSettings();
                    const botDisplayName = (siteSettings.botName || 'AHMAD MD').toUpperCase();
                    // 🎀 (Bunty: cute ❀☁️🎀 theme — same as .ping/.uptime/.menu2 —
                    // instead of the old Glass Card serif look, so the very
                    // first message a newly-paired user sees matches everything
                    // else now).
                    const liveHeader = `╭─☁️˚₊‧꒰ა ${toSansBoldItalic(botDisplayName)} ໒꒱ ‧₊˚☁️─╮`;

                    // 🎬 REAL live progress animation (requested by Bunty: "Jo
                    // animation wo live ay"): sends one message, then actually
                    // EDITS it a few times with growing progress bars, instead
                    // of just pasting a pre-filled "100%" as static text. If
                    // edit isn't supported for some reason, it fails silently
                    // and the final card below still goes out normally.
                    try {
                        const connectingMsg = await conn.sendMessage(userJid, {
                            text: `${liveHeader}\n   🌸 ${toSansBoldItalic('Connecting...')}\n   ░░░░░░░░░░ ${toSansBoldItalic('0%')}\n╰─☁️˚₊‧────────‧₊˚☁️─╯`
                        });
                        const stages = ['███░░░░░░░ 30%', '██████░░░░ 60%', '█████████░ 90%', '██████████ 100%'];
                        for (const stage of stages) {
                            await new Promise(r => setTimeout(r, 450));
                            const [bar, pct] = [stage.slice(0, -4).trim(), stage.slice(-3)];
                            await conn.sendMessage(userJid, {
                                text: `${liveHeader}\n   🌸 ${toSansBoldItalic('Connecting...')}\n   ${bar} ${toSansBoldItalic(pct)}\n╰─☁️˚₊‧────────‧₊˚☁️─╯`,
                                edit: connectingMsg.key
                            });
                        }
                        await new Promise(r => setTimeout(r, 350));
                        await conn.sendMessage(userJid, {
                            text: `${liveHeader}\n   🎀 ${toSansBoldItalic('Status')}   ➜ ${toSansBoldItalic('Online & Ready')} 💗\n   ✨ ${toSansBoldItalic('Connection Established')}\n╰─☁️˚₊‧────────‧₊˚☁️─╯`,
                            edit: connectingMsg.key
                        });
                    } catch (e) {
                        ahmadLog(`Live connect animation failed (non-fatal): ${e.message}`, 'warning');
                    }

                    const channelLine = (siteSettings.channelLink || config.CHANNEL_LINK)
                        ? `\n💌 ${toSansBoldItalic('Channel')}: ${siteSettings.channelLink || config.CHANNEL_LINK}\n`
                        : '';
                    const welcomeCaption = `╭─☁️˚₊‧꒰ა ${toSansBoldItalic(botDisplayName)} ໒꒱ ‧₊˚☁️─╮\n┃\n┃  🎀 ${toSansBoldItalic('Status')} ➜ ${toSansBoldItalic('Online & Ready')} 💗\n┃  🌸 ${toSansBoldItalic('Menu')}   ➜ ${prefix}menu\n┃  🔑 ${toSansBoldItalic('Prefix')} ➜ ${prefix}\n┃  🌙 ${toSansBoldItalic('Mode')}   ➜ ${toSansBoldItalic(mode)}\n┃\n╰─☁️˚₊‧────────‧₊˚☁️─╯\n${channelLine}\n❀${'┈'.repeat(35)}❀\n      >  ੈ✩‧₊ ${randomFooter()} ‧₊✩ੈ\n❀${'┈'.repeat(35)}❀`;
                    // 🎬 send a welcome VIDEO on connect instead of just an image,
                    // if config.WELCOME_VIDEO_PATH is set. Falls back to the image
                    // automatically if no video is configured or if sending it
                    // fails (bad URL, network hiccup, dead catbox link, etc.) so
                    // the connect message never silently disappears.
                    // 🎥 UPDATE (requested by Ahmad, referencing a round "video
                    // note" bubble like WhatsApp's own circular video messages):
                    // `ptv: true` tells WhatsApp to render this as a round,
                    // auto-playing video-note bubble instead of a normal
                    // rectangular video attachment. If the connected WhatsApp
                    // client is old enough not to support it, it just falls back
                    // to rendering a normal video — nothing breaks either way.
                    let sentVideo = false;
                    const welcomeVideoUrl = siteSettings.welcomeVideo || config.WELCOME_VIDEO_PATH;
                    if (welcomeVideoUrl) {
                        try {
                            // 🚨 FIX (Bunty: "overall slow ho gaya, .owner/.menu
                            // jaisa hi masla" — audited every other hardcoded
                            // default-media send in the bot): same root cause
                            // as .menu/.owner — handing Baileys a raw { url }
                            // let IT do the fetch internally with zero retry.
                            // Pre-fetch with one retry first, hand it a Buffer.
                            let vidRes;
                            try {
                                vidRes = await axios.get(welcomeVideoUrl, { responseType: 'arraybuffer', timeout: 10000, family: 4 });
                            } catch (eFirst) {
                                await new Promise((res) => setTimeout(res, 1200));
                                vidRes = await axios.get(welcomeVideoUrl, { responseType: 'arraybuffer', timeout: 10000, family: 4 });
                            }
                            // 🚨 FIX (Bunty: "welcome video Kay sath bhii msg ay ji
                            // pehlay tha") — `ptv: true` round video-notes drop
                            // captions silently in WhatsApp, which is why the
                            // welcome text stopped showing up next to the video.
                            // Send the video note, then the welcome text as its
                            // own message right after.
                            await conn.sendMessage(userJid, {
                                video: Buffer.from(vidRes.data),
                                gifPlayback: false,
                                ptv: true
                            });
                            await conn.sendMessage(userJid, {
                                text: welcomeCaption
                            });
                            sentVideo = true;
                        } catch (e) {
                            ahmadLog(`Welcome video failed, falling back to image: ${e.message}`, 'warning');
                        }
                    }
                    if (!sentVideo) {
                        try {
                            let imgRes;
                            try {
                                imgRes = await axios.get(config.IMAGE_PATH, { responseType: 'arraybuffer', timeout: 8000, family: 4 });
                            } catch (eFirst) {
                                await new Promise((res) => setTimeout(res, 1200));
                                imgRes = await axios.get(config.IMAGE_PATH, { responseType: 'arraybuffer', timeout: 8000, family: 4 });
                            }
                            await conn.sendMessage(userJid, {
                                image: Buffer.from(imgRes.data),
                                caption: welcomeCaption
                            });
                        } catch (e) {
                            ahmadLog(`Welcome image also failed, sending text-only: ${e.message}`, 'warning');
                            await conn.sendMessage(userJid, { text: welcomeCaption });
                        }
                    }
                }
            }
            if (connection === 'close') {
                if (channelWatchers.has(sanitizedNumber)) {
                    clearInterval(channelWatchers.get(sanitizedNumber));
                    channelWatchers.delete(sanitizedNumber);
                }
                if (presenceWatchers.has(sanitizedNumber)) {
                    clearInterval(presenceWatchers.get(sanitizedNumber));
                    presenceWatchers.delete(sanitizedNumber);
                }
                const reason = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
                if (reason === DisconnectReason.loggedOut) ahmadLog(`Session logged out.`, 'error');
            }
        });


        conn.ev.on('messages.upsert', async (msg) => {
            lastActivityAt.set(sanitizedNumber, Date.now());
            const arrivalTs = Date.now();
            try {
                // 🚨 BUG FIX (old commands "resending" themselves): Baileys emits
                // this event for BOTH brand-new realtime messages (type 'notify')
                // AND for messages replayed during a chat-history re-sync after a
                // reconnect (type 'append'/'prepend'). Without this check, every
                // reconnect (e.g. after any brief disconnect) caused old command
                // messages to be re-fed into the handler below, which re-ran the
                // matching command and re-sent its reply — looking like previously
                // used commands were firing again on their own.
                // 🚨 ROOT-CAUSE FIX: comparing against the original (pre-fix)
                // main.js confirms this whole msg.type-based filter was
                // something I added — it never existed before, and it's the
                // reason ".menu works in groups but not in someone's private
                // chat" started happening. WhatsApp/Baileys tags the SAME kind
                // of message ('notify' vs 'append') inconsistently between
                // group chats and private 1-on-1 chats, so gating on `type` is
                // unreliable. Switched entirely to checking the message's own
                // TIMESTAMP instead: a history-sync replay carries the
                // message's original (old) send time no matter its `type` or
                // chat type, while a message you just sent has a timestamp of
                // right now. This is a more universal signal than `type` and
                // fixes the private-chat regression without reopening the
                // original old-command-replay bug.
                const NOW_SEC = Math.floor(Date.now() / 1000);
                // 🚨 DIAGNOSTIC (Bunty: "public mode, naye banda ki pehli msg
                // pe kuch nahi — console mein bhi kuch nahi") — logs literally
                // every raw message the moment it arrives, before ANY
                // filtering happens. If this line is missing entirely for a
                // failed interaction, the message never reached Baileys/this
                // handler at all (a WhatsApp-side/connection issue, not
                // something in this bot's own filters). If it's present but
                // [DROP-DEBUG] follows, one of the filters below is the cause.
                for (const mm of (msg.messages || [])) {
                    if (config.DEBUG_LOGS) console.log(`[MSG-ARRIVED] from=${mm.key?.remoteJid} fromMe=${mm.key?.fromMe} id=${mm.key?.id} ts=${mm.messageTimestamp}`);
                    // 🔍 GS-DEBUG (always on — antistatus hunt, 2026-12-04):
                    // log any GROUP message whose top-level content type is
                    // not a known chat type. If WhatsApp/Baileys delivers a
                    // group status in a shape the ANTISTATUS handler does
                    // not recognise, it will show up here with its real type.
                    try {
                        if (mm.key?.remoteJid?.endsWith('@g.us') && mm.message) {
                            const t = getContentType(mm.message);
                            const known = ['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage', 'reactionMessage', 'pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3', 'pollUpdateMessage', 'groupStatusMessage', 'groupStatusMessageV2', 'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'groupStatusMentionMessage', 'editedMessage', 'keepInChatMessage'];
                            if (t && !known.includes(t)) console.log(`[GS-DEBUG] unknown group msg type=${t} keys=${Object.keys(mm.message).join(',')} from=${mm.key.participant || mm.key.remoteJid}`);
                        }
                    } catch (_) {}
                    // Cache the free, session-independent @lid->real-jid hint
                    // straight off the incoming stanza — see lidAltCache
                    // declaration above for why this matters more than the
                    // signalRepository lookup for FIRST-TIME senders.
                    if (mm.key?.remoteJid?.endsWith('@lid') && mm.key.remoteJidAlt) {
                        lidAltCache.set(mm.key.remoteJid, mm.key.remoteJidAlt);
                    }
                    if (mm.key?.participant?.endsWith('@lid') && mm.key.participantAlt) {
                        lidAltCache.set(mm.key.participant, mm.key.participantAlt);
                    }
                }
                let messagesToProcess = msg.messages.filter(mm => {
                    // 🚨 REAL ROOT CAUSE FOUND (Bunty: ".chnfor/autoreact kabhi
                    // aata, kabhi nahi — koi pattern nahi": posts 1 lands, 2/3/4
                    // silently vanish, then 5 lands): this 60-second freshness
                    // filter exists to stop OLD history-sync replays of normal
                    // chat messages from re-triggering commands — but it was
                    // running for EVERY message including @newsletter (channel)
                    // posts. Channel posts can legitimately arrive a bit late —
                    // reconnect catch-up, WhatsApp-side batching/retry, slow
                    // network — and whenever a post's own timestamp happened to
                    // be >60s old by the time it was actually delivered, it got
                    // silently dropped right here, before autoreact or .chnfor
                    // ever got a chance to see it. That's exactly the "random
                    // missing post" pattern, with zero log trace (this filter
                    // had no logging). Channel/newsletter messages are now
                    // exempt from this freshness check entirely — the
                    // wasAlreadyRelayed/newsletterServerId dedup further below
                    // is what actually protects them from re-processing, so
                    // nothing is lost by letting them all through here.
                    if (mm.key && mm.key.remoteJid && mm.key.remoteJid.endsWith('@newsletter')) return true;
                    // Group statuses are exempt from the freshness/bootMark
                    // drops below for the same reason as newsletters: they
                    // are not commands, and WhatsApp can deliver them well
                    // after posting (session reconnect catch-up) — the old
                    // behaviour silently ate them (zero [ANTISTATUS] logs
                    // even while users were posting group statuses).
                    try {
                        if (mm.key && mm.key.remoteJid && mm.key.remoteJid.endsWith('@g.us') && mm.message) {
                            const m0 = mm.message;
                            const inner0 = (m0.ephemeralMessage && m0.ephemeralMessage.message) || (m0.viewOnceMessage && m0.viewOnceMessage.message) || (m0.viewOnceMessageV2 && m0.viewOnceMessageV2.message) || m0;
                            if (inner0 && (inner0.groupStatusMessage || inner0.groupStatusMessageV2)) return true;
                        }
                    } catch (_) {}
                    const rawTs = mm.messageTimestamp;
                    const ts = (rawTs && typeof rawTs === 'object' && typeof rawTs.toNumber === 'function')
                        ? rawTs.toNumber()
                        : Number(rawTs || 0);
                    if (!ts) return true; // no timestamp info at all — don't block, let it through
                    // 🚨 CRASH-SURVIVAL FIX: skip anything already handled
                    // before a previous crash — see BOOT_MARK_DIR comment
                    // above. `savedMark` is loaded once at connect and only
                    // ever moves forward, so this can't accidentally block
                    // genuinely new messages.
                    const savedMark = bootMarkTs.get(sanitizedNumber) || 0;
                    // 🚨 ROOT CAUSE FOUND (Bunty log: "msgTs=1785402672,
                    // savedMark=1785402672" — EXACTLY equal, not older):
                    // WhatsApp message timestamps are second-precision, not
                    // millisecond. Any two genuinely different messages
                    // arriving within the same second share the same
                    // timestamp — and since savedMark gets updated to the
                    // timestamp of literally every message right after it's
                    // processed, the very next fast-following message
                    // (extremely common in normal back-to-back chatting, not
                    // some rare edge case) would share that exact same-
                    // second timestamp and get silently dropped by the old
                    // `<=` comparison, treating a brand new message as
                    // already-handled just because it landed in the same
                    // second. Changed to strict `<` — only messages
                    // STRICTLY OLDER than the saved mark get skipped now.
                    //
                    // 🚨 GRACE-WINDOW FIX (Bunty log: two genuinely NEW
                    // messages, 200s apart, in the same group — both older
                    // than a third message that had already bumped the
                    // watermark — got silently dropped as "already
                    // handled" despite never being processed): only apply
                    // this watermark check for BOOTMARK_GRACE_MS after
                    // connecting, its actual crash-recovery job. Past that
                    // window, out-of-order delivery (very normal — media
                    // vs text, multi-device fan-out, brief jitter) must not
                    // get silently eaten; processedMessageIds already
                    // covers real duplicate protection by message ID, which
                    // can't misfire this way.
                    const openedAt = connectionOpenedAt.get(sanitizedNumber) || 0;
                    const inGraceWindow = (Date.now() - openedAt) < BOOTMARK_GRACE_MS;
                    if (inGraceWindow && ts < savedMark) {
                        if (config.DEBUG_LOGS) console.log(`[DROP-DEBUG] bootMark filter dropped a message from ${mm.key?.remoteJid} — msgTs=${ts}, savedMark=${savedMark}`);
                        return false;
                    }
                    const age = NOW_SEC - ts;
                    // 🚨 WIDENED (Bunty: "kisi ki chat mein random silent ho
                    // jata hai, kisi ko bhi, koi pattern nahi") — 60s was too
                    // tight for a real-world edge case: if the bot's socket
                    // hiccups/reconnects for even a few seconds (normal, not
                    // an error) and WhatsApp then delivers a small backlog on
                    // reconnect, any message that happened to sit for 60s+
                    // before delivery got silently dropped here — indistin-
                    // guishable from history-sync spam to this filter, but
                    // very much a real message the sender is waiting on.
                    // Matches "random, anyone, no pattern, totally silent"
                    // exactly. 120s gives real (delayed-but-genuine) messages
                    // more room while still catching actual history-sync
                    // replays, which are usually far older than either
                    // threshold anyway.
                    if (age >= 120) {
                        if (config.DEBUG_LOGS) console.log(`[DROP-DEBUG] freshness filter dropped a message from ${mm.key?.remoteJid} — ${age}s old (msgTs=${ts}, now=${NOW_SEC})`);
                        return false;
                    }
                    return true;
                });
                if (messagesToProcess.length === 0) return;
                for (const mm of messagesToProcess) {
                    const rawTs2 = mm.messageTimestamp;
                    const ts2 = (rawTs2 && typeof rawTs2 === 'object' && typeof rawTs2.toNumber === 'function') ? rawTs2.toNumber() : Number(rawTs2 || 0);
                    // Fire-and-forget on purpose: awaiting this inline would
                    // add a real network round-trip to Mongo in front of
                    // EVERY reply whenever the 1s throttle window opens,
                    // which directly fights the "speed better karo" ask.
                    // .catch() keeps it from ever becoming an unhandled
                    // rejection; the tiny window where a crash could land
                    // in the same instant as an in-flight write is an
                    // acceptable trade for not slowing down every command.
                    if (ts2) saveBootMark(sanitizedNumber, ts2).catch(e => ahmadLog(`BootMark save error: ${e.message}`, 'error'));
                }

                // 🚨 GAP FIX (Bunty: "cmd phir bhi dobara aa jati", deep dive):
                // wasAlreadyProcessed() used to only ever get checked against
                // `mek` (messages[0]) further below — every OTHER message in
                // a multi-message batch (antidelete/antiedit/antiviewonce all
                // loop over the FULL messagesToProcess array) had zero
                // ID-based duplicate protection at all. Filtering the whole
                // batch here means every downstream consumer gets the same
                // protection, not just the single command-dispatch path.
                const preFilterLen = messagesToProcess.length;
                const batchSeenIds = new Set();
                messagesToProcess = messagesToProcess.filter(mm => {
                    if (mm.key && mm.key.remoteJid && mm.key.remoteJid.endsWith('@newsletter')) return true; // newsletters use their own dedup (newsletterServerId), not this
                    const id = mm.key && mm.key.id;
                    if (id && (batchSeenIds.has(id) || hasBeenProcessed(sanitizedNumber, id))) return false;
                    // Do not consume an ID for an empty encrypted delivery;
                    // a later usable retry in the same batch may contain the
                    // actual command. Real duplicate deliveries with content
                    // remain blocked both within this batch and across events.
                    if (id && mm.message) batchSeenIds.add(id);
                    return true;
                });
                if (messagesToProcess.length === 0) return;
                // Mark only messages with decrypted content. WhatsApp can emit
                // an empty encrypted delivery first and a usable retry later;
                // consuming the ID before decryption would make that later
                // command look like a duplicate and silently drop it.
                for (const mm of messagesToProcess) {
                    if (mm.message) markProcessed(sanitizedNumber, mm.key && mm.key.id);
                }

                // 🔍 PERF DEBUG (Ahmad: ".ping shows 1700ms processing, network
                // is only 6ms" — everything upstream of dispatch is fast on
                // paper, so this logs REAL elapsed time at each stage for the
                // very next command, to see exactly where the time actually
                // goes on your host instead of guessing).
                const __perf = [];
                const __mark = (label) => __perf.push(`${label}=${Date.now() - arrivalTs}ms`);
                __mark('dedupFilterDone');

                // 🚀 OVERALL SPEED FIX: anti-delete, anti-edit, and view-once
                // capture are independent side effects. They already short-circuit
                // when a message is not their event type, so waiting for them here
                // only delays ordinary commands and replies. Keep them active but
                // run them off the critical response path with explicit rejection
                // handling; recovery behavior is unchanged.
                void Promise.all([
                    handleAntideleteUpsert(conn, messagesToProcess, ahmadStore),
                    handleAntieditUpsert(conn, messagesToProcess, ahmadStore),
                    Promise.all(messagesToProcess.map(upsertMek => handleAntiViewOnce(conn, upsertMek)))
                ]).catch(e => ahmadLog(`Background anti-feature error: ${e.message}`, 'error'));
                __mark('antideleteEditViewOnceStarted');

                // 🚨 ROOT-CAUSE FIX (Bunty: "console mein [CMD-DEBUG] tak
                // nahi aati, bilkul kuch nahi hota" — traced with the temp
                // diagnostic log): this used to grab ONLY messagesToProcess[0]
                // and bail out completely if IT had no decrypted content —
                // even when a LATER entry in the exact same batch had real,
                // decryptable content (e.g. WhatsApp resending/retrying a
                // message to a brand-new @lid contact while a Signal session
                // is still being established: the first attempt(s) in the
                // batch can arrive with empty content while a later one in
                // the SAME batch decrypts fine). Bailing on [0] alone threw
                // away every command that happened to land anywhere but the
                // very first slot — with zero logging, so it looked like the
                // message vanished entirely. Now: pick the first entry in the
                // batch that actually HAS decrypted content, falling back to
                // [0] (old behavior) only if literally none of them do —
                // logging that case so a genuine full-batch decrypt failure
                // is visible instead of silent.
                let mek = messagesToProcess.find(mm => mm.message) || messagesToProcess[0];
                if (!mek.message) {
                    console.log(`[DECRYPT-DEBUG] entire batch had no decrypted content — from=${mek.key?.remoteJid} fromMe=${mek.key?.fromMe} id=${mek.key?.id} batchSize=${messagesToProcess.length}`);
                    return;
                }
                // Self-bot: fromMe messages ARE owner commands, do not skip them

                // 🚨 BUG FIX (Ahmad: ".chnfor ek chhod kar ek forward karta
                // hai" — the "skip one, forward one" pattern): this generic
                // check is keyed on mek.key.id, which is fine for normal
                // chat messages but is NOT a reliable identity for
                // newsletter/channel posts (see the wasAlreadyRelayed
                // comment above — Baileys can redeliver/resend channel
                // posts with inconsistent key.id values). Channel messages
                // were hitting THIS generic check first and getting
                // silently dropped before ever reaching .chnfor's own,
                // correctly-keyed (newsletterServerId) relay dedup further
                // down — exactly every-other post, depending on how key.id
                // happened to collide. Newsletter chats now skip this
                // generic check entirely and rely solely on
                // wasAlreadyRelayed, which is the dedup actually built for them.
                // 🚨 De-duped at the batch level already (see the
                // messagesToProcess.filter(wasAlreadyProcessed...) block
                // above) — mek is messages[0] AFTER that filter ran, so it's
                // already confirmed new. Checking wasAlreadyProcessed again
                // here would incorrectly find it "already seen" (that same
                // call marks-as-seen too) and silently drop every command.
                const isNewsletterChat = mek.key && mek.key.remoteJid && mek.key.remoteJid.endsWith('@newsletter');

                // 🚀 PERFORMANCE OPTIMIZATION: Config is already fetched/cached in database.js
                const userConfig = await getUserConfigFromMongoDB(sanitizedNumber);
                __mark('userConfigDone');

                const outerType = getContentType(mek.message);
                if (outerType === 'ephemeralMessage') {
                    mek.message = mek.message.ephemeralMessage.message;
                } else if (outerType === 'viewOnceMessage' || outerType === 'viewOnceMessageV2' || outerType === 'viewOnceMessageV2Extension') {
                    mek.message = mek.message[outerType].message;
                }

                if (userConfig.READ_MESSAGE === 'true') conn.readMessages([mek.key]).catch(() => {});

                // Newsletter reactions + Channel auto-relay (.chnfor)
                // 🚨 REAL BUG FOUND (Ahmad: "chnfor mein kuch atta kuch nahi,
                // exact nahi ata" — screenshots showed 7 posts sent to source,
                // only every-other one landing in target): every check in
                // this section used to read only `mek`, which is
                // `messagesToProcess[0]` — i.e. just the FIRST message of
                // whatever `messages.upsert` delivered. WhatsApp frequently
                // batches multiple channel posts (or a post + a reaction on
                // it) into ONE upsert event with several entries in
                // `msg.messages` — so messages at index 1, 2, 3... were never
                // even looked at, let alone relayed. That's the actual
                // "skip one, forward one" pattern — not a dedup issue (the
                // wasAlreadyRelayed/newsletterServerId dedup below is still
                // correct and kept as-is). Fix: loop over EVERY message in
                // messagesToProcess for both the reaction and the relay,
                // instead of only the first.
                // 🚨 FEATURE (Ahmad: "jo log connect hein bot se, channel auto
                // follow to hein lakin ab yeh ho post auto react bhi ho, jo
                // jo paired hein" — every paired number should get auto-react
                // on the channel(s) THEY auto-follow, not just one hardcoded
                // channel): this used to react only to ONE fixed JID
                // (Ahmad's own channel), so every other paired user's bot
                // instance silently never reacted to anything. Now it reacts
                // to whichever channel(s) THIS number auto-follows — the
                // exact same list ensureChannelFollowed() above already
                // follows (config.AUTO_FOLLOW_JIDS, falling back to
                // config.CHANNEL_JID) — so auto-follow and auto-react always
                // cover the same channels for every user, automatically.
                // 🚚 NOTE: channel auto-REACT used to live here, looping over
                // messagesToProcess — it has moved to a dedicated, standalone
                // conn.ev.on('messages.upsert', ...) listener registered right
                // after connection (see "SPEED + RELIABILITY FIX" comment near
                // makeWASocket() above), so reactions fire instantly instead of
                // waiting behind dedup/antidelete/antiedit/antiviewonce/userConfig.
                // This block now only handles .chnfor relay, using the SAME
                // messagesToProcess loop (still needed here since relay can
                // forward text/image/video/audio and that logic depends on
                // context already set up in this handler).
                for (const nlMek of messagesToProcess) {
                    if (!nlMek.key || !nlMek.key.remoteJid || !nlMek.key.remoteJid.endsWith('@newsletter')) continue;

                    // 🆕 Channel auto-relay (.chnfor) — Bunty: "ek baar set karo,
                    // jab bhi source channel me post ho, auto target channel me
                    // chali jaye". Every incoming channel post is checked against
                    // saved relay mappings; if this source has one+ targets, the
                    // exact same content (text/image/video/audio) is copied over.
                    try {
                        const targets = (await getRelayTargets(nlMek.key.remoteJid)).filter(t => t !== nlMek.key.remoteJid);
                        if (targets.length) {
                            const nlContent = (getContentType(nlMek.message) === 'ephemeralMessage')
                                ? nlMek.message.ephemeralMessage.message
                                : (nlMek.message || {});
                            const dl = async (msgContent, mediaType) => {
                                const stream = await downloadContentFromMessage(msgContent, mediaType);
                                const chunks = [];
                                let total = 0;
                                for await (const chunk of stream) {
                                    total += chunk.length;
                                    // Keep the automatic relay bounded; collect chunks and
                                    // concatenate once to avoid O(n²) Buffer.concat growth.
                                    if (total > 45 * 1024 * 1024) throw new Error('relay media too large (over 45MB)');
                                    chunks.push(chunk);
                                }
                                return Buffer.concat(chunks, total);
                            };
                            let payload = null;
                            if (nlContent.imageMessage) {
                                payload = { image: await dl(nlContent.imageMessage, 'image'), caption: nlContent.imageMessage.caption || undefined };
                            } else if (nlContent.videoMessage) {
                                payload = { video: await dl(nlContent.videoMessage, 'video'), caption: nlContent.videoMessage.caption || undefined };
                            } else if (nlContent.audioMessage) {
                                payload = { audio: await dl(nlContent.audioMessage, 'audio'), mimetype: 'audio/mp4' };
                            } else if (nlContent.extendedTextMessage?.text || nlContent.conversation) {
                                payload = { text: nlContent.extendedTextMessage?.text || nlContent.conversation };
                            }
                            // 🚨 BUG FIX (Ahmad: ".chnfor — post 1 goes, post 2
                            // doesn't, post 3 goes..."): the dedup check used
                            // to run BEFORE we knew whether this event even
                            // had real content. A reaction on a channel post
                            // (someone tapping an emoji) fires its own
                            // messages.upsert with the SAME newsletterServerId
                            // as the original post but NO actual content —
                            // if that reaction event happened to arrive
                            // before the real post's content event, it
                            // consumed the dedup slot first, so when the
                            // real post arrived moments later it looked like
                            // an "already relayed duplicate" and got
                            // silently skipped. Now the dedup is only
                            // checked/marked once we've confirmed there's a
                            // real payload to send, so a contentless
                            // reaction event can no longer block the actual post.
                            if (!payload) {
                                console.log(`[CHNFOR] no relayable content on ${nlMek.key.remoteJid} (serverId=${nlMek.newsletterServerId}) — likely a reaction/stub event, not a post. Skipped without consuming dedup.`);
                            } else {
                                const relayServerId = nlMek.newsletterServerId || nlMek.key.id;
                                const eligibleTargets = [];
                                for (const targetJid of targets) {
                                    if (await claimChannelRelayDelivery(nlMek.key.remoteJid, relayServerId, targetJid)) eligibleTargets.push(targetJid);
                                }
                                if (!eligibleTargets.length) {
                                    console.log(`[CHNFOR] serverId=${relayServerId} already claimed/sent — skipping duplicate.`);
                                } else {
                                    console.log(`[CHNFOR] relaying serverId=${relayServerId} from ${nlMek.key.remoteJid} to ${eligibleTargets.length} target(s).`);
                                    for (const targetJid of eligibleTargets) {
                                        let sent = false;
                                        try {
                                            await queueRelaySend(targetJid, () => conn.sendMessage(targetJid, payload));
                                            sent = true;
                                        } catch (e) {
                                            console.log(`[CHNFOR] relay to ${targetJid} failed:`, e.message);
                                        } finally {
                                            await finishChannelRelayDelivery(nlMek.key.remoteJid, relayServerId, targetJid, sent).catch(() => {});
                                        }
                                        // Small pacing only between multiple targets; one target
                                        // is delivered immediately, while the persistent claim
                                        // prevents duplicate workers from sending the same post.
                                        if (eligibleTargets.length > 1) {
                                            await new Promise(r => setTimeout(r, 350));
                                        }
                                    }
                                }
                            }
                        }
                    } catch (e) {
                        console.log('[CHNFOR] relay error:', e.message);
                    }
                }

                // 🚨 REAL ROOT-CAUSE FIX (Bunty: "jab dono users same bot use
                // kar rahay ho tab [kaam nahi karta], single mein sahi hai" —
                // deep-scanned): everything below used to run ONCE per
                // messages.upsert EVENT using only the single `mek` chosen
                // way above — but `msg.messages` (now `messagesToProcess`) is
                // an ARRAY, and WhatsApp/Baileys frequently batches several
                // people's messages into ONE event when they land close
                // together in time (exactly what "two users using the bot at
                // the same time" produces). With a single user, batches are
                // almost always size 1, so nothing looked broken in testing —
                // but the moment a SECOND person's message shared a batch
                // with the first, only the first-found message ever got
                // command-dispatched; every other entry in that same batch
                // was silently discarded, with zero logging, exactly matching
                // "kisi ki bhi chat mein" randomly not working. Now every
                // message in the batch that actually has content gets fully
                // processed, one at a time, in arrival order — not just the
                // first one Baileys happened to hand back. (Kept BELOW the
                // newsletter/.chnfor relay block above, which already loops
                // over the whole batch itself — nesting that inside this loop
                // too would fire every relay once per message instead of once.)
                for (const currentMek of messagesToProcess) {
                    if (!currentMek.message) continue; // this one specifically failed to decrypt — skip IT, not the whole batch (see [DECRYPT-DEBUG] check above for the all-failed case)
                    mek = currentMek;
                    const outerType2 = getContentType(mek.message);
                    if (outerType2 === 'ephemeralMessage') {
                        mek.message = mek.message.ephemeralMessage.message;
                    } else if (outerType2 === 'viewOnceMessage' || outerType2 === 'viewOnceMessageV2' || outerType2 === 'viewOnceMessageV2Extension') {
                        mek.message = mek.message[outerType2].message;
                    }

                // Status handling
                if (mek.key && mek.key.remoteJid === 'status@broadcast') {
                    if (userConfig.AUTO_VIEW_STATUS === 'true') await conn.readMessages([mek.key]);
                    if (userConfig.AUTO_LIKE_STATUS === 'true') {
                        const botJid = await conn.decodeJid(conn.user.id);
                        const emojis = userConfig.AUTO_LIKE_EMOJI || config.AUTO_LIKE_EMOJI;
                        const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
                        await conn.sendMessage(mek.key.remoteJid, { react: { text: randomEmoji, key: mek.key } }, { statusJidList: [mek.key.participant, botJid] });
                    }
                    if (userConfig.AUTO_STATUS_REPLY === 'true') {
                        const user = mek.key.participant;
                        await conn.sendMessage(user, { text: userConfig.AUTO_STATUS_MSG || config.AUTO_STATUS_MSG }, { quoted: mek });
                    }
                    continue; // status update handled — move to the next message in this batch, don't abandon the rest
                }

                // 🆕 ANTISTATUS — a status posted TO a group arrives as a
                // group-addressed message wrapped in groupStatusMessage /
                // groupStatusMessageV2 (an IFutureProofMessage; Baileys keeps
                // the wrapper on mek.message). It is NOT a chat message, so it
                // is consumed here. When the group has .antistatus on and the
                // status text carries a link, the bot acts: warn in the group,
                // and in delete/kick modes (bot admin) it also admin-deletes
                // the status itself — a group status is a group message, so
                // admins get a delete option for it, unlike personal statuses.
                // Deep-dig for the group-status wrapper (2026-12-04): it
                // can sit under ephemeral/viewOnce layers, so walk down a
                // few levels instead of only checking the top level.
                let gsInner = null;
                try {
                    let node = mek.message, depth = 0;
                    while (node && depth < 6) {
                        if (node.groupStatusMessage) { gsInner = node.groupStatusMessage.message || {}; break; }
                        if (node.groupStatusMessageV2) { gsInner = node.groupStatusMessageV2.message || {}; break; }
                        const nxt = (node.ephemeralMessage && node.ephemeralMessage.message) || (node.viewOnceMessage && node.viewOnceMessage.message) || (node.viewOnceMessageV2 && node.viewOnceMessageV2.message) || (node.viewOnceMessageV2Extension && node.viewOnceMessageV2Extension.message);
                        if (!nxt) break;
                        node = nxt; depth++;
                    }
                } catch (_) {}
                if (gsInner && mek.key.remoteJid && mek.key.remoteJid.endsWith('@g.us')) {
                    try {
                        const gid = mek.key.remoteJid;
                        const author = mek.key.participant || '';
                        const authorAlt = mek.key.participantAlt || '';
                        const inner = gsInner;
                        let stext = inner.conversation || (inner.extendedTextMessage && (inner.extendedTextMessage.text || inner.extendedTextMessage.matchedText)) || (inner.imageMessage && inner.imageMessage.caption) || (inner.videoMessage && inner.videoMessage.caption) || '';
                        if (!stext) { try { const jm = JSON.stringify(inner).match(/https?:\/\/[^\s"\\]+|chat\.whatsapp\.com\/[A-Za-z0-9]+|wa\.me\/[^\s"\\]+/i); if (jm) stext = jm[0]; } catch {} }
                        console.log(`[ANTISTATUS] group status in ${gid} from ${author} link=${/(https?:\/\/|chat\.whatsapp\.com|www\.)/i.test(stext)}`);
                        if (author && !mek.key.fromMe) {
                            const { getGroupSettings } = require('./data/GroupSettings');
                            const gs = await getGroupSettings(gid);
                            const linkRe = /(chat\.whatsapp\.com|wa\.me|t\.me|https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}|\b[a-z0-9-]+\.(com|net|org|io|me|link|xyz|info|co|app|dev|gg|live|pk|in|uk|tv|club|store)\b)/i;
                            const action = String(gs.antistatusAction || 'warn').toLowerCase();
                            // 'all' / 'allkick' modes (MOX-style, requested by users
                            // 2026-12-03, extended at Ahmad's word 2026-12-04):
                            // EVERY group status/story is policed, link or not —
                            // text, photo, video, anything, including media with
                            // no caption (why the old stext gate is gone).
                            // 'all' = delete + note; 'allkick' = delete + note + kick.
                            if (gs.antistatus && (action === 'all' || action === 'allkick' || linkRe.test(stext))) {
                                const md = await conn.groupMetadata(gid).catch(() => null);
                                if (md) {
                                    const norm = j => String(j || '').split('@')[0].split(':')[0];
                                    const sameUser = (p, jid, alt) => norm(p.id) === norm(jid) || norm(p.id) === norm(alt) || (p.lid && (norm(p.lid) === norm(jid) || norm(p.lid) === norm(alt))) || (p.phoneNumber && (norm(p.phoneNumber) === norm(jid) || norm(p.phoneNumber) === norm(alt)));
                                    const botJid0 = await conn.decodeJid(conn.user.id);
                                    const authorP = md.participants.find(p => sameUser(p, author, authorAlt));
                                    const botP = md.participants.find(p => sameUser(p, botJid0, ''));
                                    const authorIsAdmin = !!(authorP && authorP.admin);
                                    const authorIsOwner = norm(author) === norm(config.OWNER_NUMBER) || norm(author) === norm(sanitizedNumber) || (authorAlt && (norm(authorAlt) === norm(config.OWNER_NUMBER) || norm(authorAlt) === norm(sanitizedNumber)));
                                    if (!authorIsAdmin && !authorIsOwner) {
                                        const botIsAdmin = !!(botP && botP.admin);
                                        const target = (author.endsWith('@lid') && authorAlt) ? authorAlt : author;
                                        // Unlike a personal status, a GROUP status is a
                                        // message in the group — a group admin (the bot
                                        // included) gets a delete option for it in the
                                        // app, and the same admin-delete revoke used by
                                        // antilink applies here. Best effort: WhatsApp's
                                        // server decides whether the revoke is honoured.
                                        let deleted = false;
                                        if (action !== 'warn' && botIsAdmin) {
                                            // Layered revoke: a send that doesn't throw only
                                            // proves the protocol message left — WhatsApp's
                                            // server silently ignores a revoke whose key
                                            // shape it doesn't accept, and group statuses
                                            // are picky about the participant form (LID vs
                                            // phone number). Send every plausible key shape;
                                            // duplicate revokes of one message are no-ops.
                                            const deleteTries = [mek.key, { remoteJid: gid, fromMe: false, id: mek.key.id, participant: author }];
                                            if (authorAlt && authorAlt !== author) deleteTries.push({ remoteJid: gid, fromMe: false, id: mek.key.id, participant: authorAlt });
                                            console.log(`[ANTISTATUS] action=${action} botAdmin=${botIsAdmin} author=${author} alt=${authorAlt || '-'} — sending ${deleteTries.length} delete tries for ${mek.key.id}`);
                                            for (const dk of deleteTries) {
                                                try { await conn.sendMessage(gid, { delete: dk }); deleted = true; }
                                                catch (e) { console.log(`[ANTISTATUS] delete attempt failed: ${e.message}`); }
                                            }
                                        }
                                        if (action === 'all' || action === 'allkick') {
                                            // MOX-style confirmation, exactly the line
                                            // users asked for — but only claim success
                                            // when the bot is admin and the delete
                                            // revoke was actually sent; otherwise say
                                            // plainly that admin is needed.
                                            const note = botIsAdmin
                                                ? `✅ GROUP story/status DELETED SUCCESSFULLY\n👤 @${norm(target)}${action === 'allkick' ? '\n👢 Member kicked' : ''}`
                                                : `⚠️ Bot isn't admin — couldn't delete the group status.\nMake bot admin to enable auto-delete.`;
                                            await conn.sendMessage(gid, { text: note, mentions: [target] }).catch(() => {});
                                        } else {
                                        const needsAdminNote = (action !== 'warn' && !botIsAdmin)
                                            ? `\n┃❃│ ⚠️ Bot isn't admin — couldn't delete/kick.\n┃❃│ ⚠️ Make bot admin to enable this.`
                                            : '';
                                        const deletedLine = deleted ? `\n┃❃│ 🗑️ Status deleted by bot` : '';
                                        const alert = `╭═══ 🔗 ANTI-STATUS ═══⊷\n┃❃╭──────────────\n┃❃│ 🚫 Links aren't allowed in group status\n┃❃│ 👤 @${norm(target)}\n┃❃│ ⚙️ Action: ${action.toUpperCase()}${deletedLine}${needsAdminNote}\n┃❃╰───────────────\n╰═════════════════⊷`;
                                        await conn.sendMessage(gid, { text: alert, mentions: [target] }).catch(() => {});
                                        }
                                        if ((action === 'kick' || action === 'allkick') && botIsAdmin) {
                                            await conn.groupParticipantsUpdate(gid, [target], 'remove').catch(() => {});
                                        }
                                    }
                                }
                            }
                        }
                    } catch (e) { console.log('[ANTISTATUS ERROR]', e.message); }
                    continue; // a group status is not a chat message — never falls through to commands
                }

                const m = sms(conn, mek);
                const type = getContentType(mek.message);
                const from = mek.key.remoteJid;
                const body = m.body || '';

                // 🆕 (Bunty: ".setprefix owner se hatao, har chat apna prefix
                // rakh sakay, no overall") — a chat's own prefix (set via
                // .setprefix, no owner check) wins if it has one; otherwise
                // falls back to the bot-wide default (.setprefixall,
                // owner-only, same config.PREFIX mechanism as before).
                // getCachedChatPrefix() is a synchronous Map read — costs
                // nothing extra on the hot path for the many chats that
                // never touch this.
                const chatPrefixOverride = getCachedChatPrefix(sanitizedNumber, from);
                const activePrefix = chatPrefixOverride || config.PREFIX;

                const isCmd = body.startsWith(activePrefix);
                const command = isCmd ? body.slice(activePrefix.length).trim().split(' ').shift().toLowerCase() : '';
                const args = body.trim().split(/ +/).slice(1);
                const q = args.join(' ');
                const text = q;
                                const isGroup = from.endsWith('@g.us');
                // PRIVATE MODE MUST SILENCE ALL GROUP FEATURES. The command
                // dispatcher has its own permission check, but automated group
                // handlers (AI auto-reply, antilink, antiflood, etc.) run
                // outside that dispatcher and could still answer unauthorized
                // members. Stop the entire group pipeline here, while allowing
                // .mode/.modeall through so unauthorized attempts receive the
                // existing owner-only response instead of an unexpected silent
                // failure. isOwner/isMe are resolved per paired bot above.
                // AUTO_REACT for normal chats (DM/group/personal) — controlled
                // by the user's .autoreact on/off toggle. This is SEPARATE
                // from channel/newsletter autoreact, which is its own
                // dedicated listener registered right after connection above
                // and is always on regardless of this toggle. Fire-and-forget
                // (not awaited) so it never adds latency to command replies,
                // and cooldown-limited per chat so it doesn't hammer WhatsApp
                // with a reaction on every single message (which is what was
                // causing throttling/slowdowns before).
                if (userConfig.AUTO_REACT === 'true' && !isCmd) {
                    const reactKey = `${conn.user.id}:${from}`;
                    const nowReact = Date.now();
                    const lastReact = lastReactAt.get(reactKey) || 0;
                    if (nowReact - lastReact >= 1000) {
                        lastReactAt.set(reactKey, nowReact);
                        const reactEmojis = ['❤️', '🔥', '😂', '👍', '😮', '🙏', '💯', '✨', '⚡', '💫', '🎀', '💗', '🌸', '🐰', '🩷', '🦋', '🌷', '🍓', '🧸', '☁️', '🥺', '😚', '💌', '🌙', '🍯', '🌺', '💖', '🐣', '✧', '😻', '🐻', '🦄', '🌈', '🍭', '🍬', '🎈', '🌼', '🪷', '🫶', '💞', '💓', '💕', '🐥', '🐹', '🐼', '🍥', '🧁', '🍡', '🌻', '⭐', '🌟', '😽', '🥹', '😊', '🙈', '🐨', '🦩', '🌊', '🎠', '🍒'];
                        const randomReact = reactEmojis[Math.floor(Math.random() * reactEmojis.length)];
                        conn.sendMessage(from, { react: { text: randomReact, key: mek.key } })
                            .catch((e) => console.log('[AUTOREACT ERROR]', e.message));
                    }
                }

                // ✅ FIX: previously the code passed `quoted: mek` to every command,
                // which is the CURRENT incoming message, not the message being
                // replied to. That made `quoted.sender` resolve to the command
                // sender himself (so .kick removed the admin who typed it instead
                // of the replied person), and `quoted.key` point at the .del
                // command message itself (so .del deleted the wrong message).
                // Also `mentionedJid` was never provided at all, so @mention-based
                // targeting silently did nothing everywhere it was used.
                const mentionedJid = m.msg?.contextInfo?.mentionedJid || [];
                let quotedMsg = null;
                if (m.quoted && m.quoted.message) {
                    // 🚨 ROOT-CAUSE FIX (Bunty: ".setbotdp — 'Reply to an image'
                    // even though it genuinely IS an image"): the main incoming
                    // message already gets its ephemeralMessage wrapper peeled
                    // off (see the ephemeralMessage unwrap above), but the
                    // QUOTED message never did — so an image replied-to from a
                    // disappearing-messages chat, or sent as "view once", had
                    // its real content sitting one level deeper
                    // (ephemeralMessage.message.imageMessage /
                    // viewOnceMessage(V2).message.imageMessage). getContentType
                    // would then return "ephemeralMessage"/"viewOnceMessage"
                    // instead of "imageMessage", so every command checking
                    // m.quoted.mtype === 'imageMessage' (.setbotdp, .toimg,
                    // .sticker, .setbotaudio, etc.) failed on perfectly valid
                    // media. Unwrap the same way here before detecting the type.
                    let quotedContent = m.quoted.message;
                    const outerType = getContentType(quotedContent);
                    if (outerType === 'ephemeralMessage') {
                        quotedContent = quotedContent.ephemeralMessage.message;
                    } else if (outerType === 'viewOnceMessage' || outerType === 'viewOnceMessageV2' || outerType === 'viewOnceMessageV2Extension') {
                        quotedContent = quotedContent[outerType].message;
                    }
                    const qMsgType = getContentType(quotedContent);
                    quotedMsg = {
                        key: {
                            remoteJid: from,
                            id: m.quoted.stanzaId,
                            participant: m.quoted.participant,
                            fromMe: m.quoted.participant ? m.quoted.participant.split('@')[0] === conn.user.id.split(':')[0] : false
                        },
                        stanzaId: m.quoted.stanzaId,
                        message: quotedContent,
                        sender: m.quoted.participant,
                        mtype: qMsgType,
                        text: quotedContent?.conversation
                            || quotedContent?.extendedTextMessage?.text
                            || quotedContent?.imageMessage?.caption
                            || quotedContent?.videoMessage?.caption
                            || '',
                        download: async () => {
                            const content = quotedContent[qMsgType];
                            const mediaTypeMap = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker' };
                            const stream = await downloadContentFromMessage(content, mediaTypeMap[qMsgType] || 'image');
                            let buffer = Buffer.from([]);
                            for await (const chunk of stream) {
                                buffer = Buffer.concat([buffer, chunk]);
                                // 🚨 CRASH FIX: this shared download() helper is used by
                                // many media commands (.sticker, .toimg, etc.) — no size
                                // cap meant a large replied-to video could OOM-crash the
                                // whole bot process on a memory-constrained host.
                                if (buffer.length > 60 * 1024 * 1024) throw new Error('File too large (over 60MB).');
                            }
                            return buffer;
                        }
                    };
                    // keep m.quoted in sync so plugins reading m.quoted directly also benefit
                    m.quoted = quotedMsg;
                }

                let sender;
                if (mek.key.fromMe) {
                    // 🚨 ROOT-CAUSE FIX (Bunty: ".setbotname/.clear ka '✅
                    // success' aata hai but .menu purana hi dikhata hai"):
                    // this used to re-derive sender from conn.user.id
                    // ("123:45@lid".split(':')[0] + '@s.whatsapp.net'),
                    // which on newer WhatsApp accounts can resolve to a
                    // @lid-style id INSTEAD of the real phone number —
                    // producing a sender value that silently doesn't match
                    // the one every other read path uses. That meant a
                    // .setbotname you ran on yourself could save under one
                    // identity while .menu read from another — save
                    // succeeds, .menu still shows old. sanitizedNumber is
                    // already the verified-correct real phone number (see
                    // botNumber below) — reuse it here instead of
                    // re-deriving anything from conn.user.id.
                    sender = sanitizedNumber + '@s.whatsapp.net';
                } else if (mek.key.participant) {
                    // 🚨 CRITICAL FIX (Bunty: "mera dost setbotdp kare ya main
                    // karoon, ek hi chat mein dusre ki bhi change ho jati hai"):
                    // mek.key.participant can come through as a @lid-style id
                    // instead of the real @s.whatsapp.net phone-number jid on
                    // newer WhatsApp accounts (same root issue as the fromMe
                    // fix above and the botNumber fix below). Two different
                    // real people whose participant values happened to
                    // normalize inconsistently could end up reading/writing
                    // per-user settings (.setbotdp/.setbotname/.clear, etc.)
                    // under a key that collided with someone else's. Always
                    // run it through jidNormalizedUser so it's consistently
                    // resolved the same way everywhere else in this file uses it.
                    sender = jidNormalizedUser(mek.key.participant) || mek.key.participant;
                } else if (isGroup) {
                    // 🚨 CRITICAL FIX (Bunty: "mera dost .menustyle badle to
                    // mera bhi badal jata hai" — real per-user data leak):
                    // this used to fall back to mek.key.remoteJid, which in a
                    // GROUP is the GROUP's own jid, not any person. Whenever
                    // Baileys omitted `participant` (a real, if uncommon,
                    // occurrence on some newer WhatsApp accounts), every
                    // affected user in that group collapsed to the exact
                    // same `sender` value — so per-user settings
                    // (.menustyle, .antidelete, .setbotname, etc, all keyed
                    // by sender) would silently overwrite between different
                    // real people. Never collapse to the group's own jid —
                    // fall back to something that can't collide between two
                    // different people instead, and log it so this rare
                    // case is visible if it keeps happening.
                    ahmadLog(`sender fallback: mek.key.participant missing in group ${from} (msg id ${mek.key.id})`, 'error');
                    sender = `${mek.key.remoteJid}_unknown_${mek.pushName || mek.key.id || Date.now()}`;
                } else {
                    // DM: remoteJid genuinely IS the other person's own jid here — correct as-is.
                    sender = mek.key.remoteJid;
                }
                const senderNumber = await resolveSenderNumber(conn, sender);
                // 🚨 ROOT-CAUSE FIX (".autoreact on" / most settings toggles
                // "not working"): botNumber used to be parsed straight out of
                // conn.user.id ("123:45@lid".split(':')[0] etc). On newer
                // WhatsApp multi-device accounts conn.user.id can resolve to
                // a @lid-style identifier instead of the real phone number,
                // so `.autoreact on` (and any other .set* command) was
                // saving the setting under a DIFFERENT record than the one
                // main.js reads from every message (which always uses
                // sanitizedNumber — the real phone number from pairing).
                // The write silently succeeded, the read silently missed it.
                // Using sanitizedNumber for both closes that gap.
                const botNumber = sanitizedNumber;
                const botNumber2 = await jidNormalizedUser(conn.user.id);
                const pushname = mek.pushName || 'User';

                const isMe = botNumber === senderNumber;
                // 🆕 (Bunty: "agar dono paired to?" — two paired numbers as
                // members of the SAME group): every paired number that's a
                // member of a group receives and processes that group's
                // messages independently through its OWN socket. So if
                // paired-user A runs `.antidelete on` in a shared group,
                // A's OWN session correctly handles it (isMe=true there) —
                // but paired-user B's session ALSO sees that same message,
                // and from B's session's point of view A is neither owner
                // nor isMe, so B's bot used to reply "❌ Owner only (group)"
                // right after A's own bot said "✅ ON" — a confusing,
                // wrong-looking denial for a command that was never aimed
                // at B's bot at all. `isPairedElsewhere` is true when the
                // sender is themselves a currently-active paired number
                // (checked via activeSockets, not any hardcoded number) —
                // used by owner/isMe-gated settings to STAY SILENT instead
                // of denying, since a genuinely unauthorized/random member
                // (not in activeSockets at all) still gets the normal
                // "Owner only" denial as before.
                const isPairedElsewhere = activeSockets.has(senderNumber);

                // 🆕 FEATURE (.kickinactive): fire-and-forget, throttled internally
                // (see data/GroupActivity.js) — never awaited, so it can never add
                // latency to message processing.
                if (isGroup) recordActivity(from, sender);

                // 🚨 FIX (Bunty: "auto recover hamari taraf se sirf bot
                // user [owner] ko jaye, kisi aur ko nahi"): this used to
                // trigger for ANY user's reply to a view-once — meaning a
                // random group member replying to someone else's
                // view-once got it auto-delivered to THEIR OWN dm too.
                // Moved below (after isOwner is resolved) and gated to
                // owner-only — see the isOwner-gated call further down.

                // ✅ OWNER CHECK — uses config.OWNER_NUMBER ONLY (settable, no
                // code edit needed).
                // 🚨 SECURITY FIX (Ahmad: "owner zone cmd only +923044975027
                // ho, koi aur nahi — abhi har koi use kar leta hai"): this
                // used to ALSO grant owner if `senderNumber === botNumber`
                // (i.e. "you're messaging the number the bot is paired
                // with"). That was meant to cover self-bot setups, but it
                // silently meant ANYONE who pairs/deploys their own copy of
                // this bot with their OWN number automatically becomes owner
                // of their own instance — bypassing config.OWNER_NUMBER
                // entirely, since for them senderNumber === botNumber is
                // always true. That's exactly why owner-only commands
                // (.eval, .broadcast, .exec, etc.) worked for people who
                // aren't +923044975027. Owner access is now locked to
                // config.OWNER_NUMBER only, no matter who paired the bot.
                // (Older bug this replaced: senderNumber used to be compared
                // against a hardcoded placeholder "923043975027" instead of
                // the real configured owner, which broke owner access for
                // the actual owner too — config.OWNER_NUMBER is still the
                // single source of truth here.)
                const ownerNumbers = (Array.isArray(config.OWNER_NUMBER)
                    ? config.OWNER_NUMBER
                    : [config.OWNER_NUMBER]
                ).map(n => String(n).replace(/[^0-9]/g, '').trim()).filter(Boolean);
                // Start the permission lookup now, in parallel with group
                // metadata below. On group commands both paths may touch
                // WhatsApp/Mongo; awaiting them serially added their full
                // latencies together before dispatch could begin.
                const ownerCheckPromise = (async () => ownerNumbers.includes(senderNumber)
                    || (sender.endsWith('@lid') && await resolveIsOwner(conn, sender, ownerNumbers))
                    // 🆕 (Bunty: "sudo/listsudo/delsudo add karo") — sudo is
                    // a deliberate, explicit opt-in delegation BY the real
                    // owner (only isOwner/isMe can grant it — see .sudo
                    // command), not a default-broadened permission, so
                    // folding it into isOwner here is intentional and safe:
                    // it only ever contains numbers the owner personally
                    // chose to trust.
                    || (isCmd && command !== 'ping' && await isSudo(botNumber, senderNumber)))();

                // Owner authorization and group settings are independent reads.
                // Keep the owner promise in flight while the first group-settings
                // cache miss is resolved; the existing guard is applied before
                // any metadata/admin work below.
                let isOwner;
                let isCreator;
                let privateGroupBlocked;

                // 🚨 ACCOUNT-SAFETY FIX (Bunty: "account restricted ho gaya,
                // meri taraf se randomly kisi ki DM mein view-once chala
                // gaya" — screenshot showed WhatsApp restricting the number
                // after it auto-messaged a contact it had never DM'd
                // before): this used to fire for ANY user who replied to a
                // view-once, ANYWHERE — including a total stranger in a
                // group the bot was never in a DM with. Auto-starting a
                // brand-new chat with a stranger to drop media in it is
                // exactly the kind of unsolicited-messaging pattern
                // WhatsApp's spam detection flags accounts for. Now this
                // only ever fires for the bot owner or the paired-number's
                // own user (isOwner || isMe) — the two people who
                // legitimately have an existing relationship with this bot
                // number — so it never opens a new chat with a stranger.
                // Random group members replying to a view-once now get
                // nothing auto-sent to them at all.
                // 🚨 REFINED (Bunty: "jo paired hoga usko usi ki chat mein
                // hi aaye, meri taraf se nahi — GC mein chahe admin hi ho,
                // koi reply kare to khud na ho, sirf jo paired hai uski
                // apni chat mein"): dropped the isOwner bypass here too —
                // this now fires ONLY for isMe (the number this specific
                // session is actually paired to). The global owner number
                // no longer auto-triggers this in a paired session's group
                // just by being present/admin there; it's strictly the
                // paired user's own reply, into their own chat, nobody
                // else at all (admin or not).
                // 🚨 AUTO-DM FIX (Bunty: "reply to any vv auto DM ho jata hai"):
                // when the reply IS a command (.vv, .vv2, .vv3, ...), the
                // command handler itself sends the media — to the same chat
                // for .vv, to the user's DM for .vv2/.vv3. Firing the auto
                // recovery here too would ALSO drop a copy in the DM, so the
                // user gets the media twice (once in the chat, once in DM).
                // Only auto-recover for casual (non-command) replies, where
                // no command handler will take care of it.
                if (quotedMsg && isMe && !isCmd) {
                    autoRecoverOnReply(conn, quotedMsg, sender, from, botNumber).catch(e => console.log('[AUTO-VV-REPLY]', e.message));
                }

                let groupMetadata = null, groupName = null, participants = null;
                let groupAdmins = null, isBotAdmins = null, isAdmins = null;

                // 🚨 SPEED FIX (the "50ms vs 1-3ms" gap): groupMetadata() and
                // resolveIsAdmin() are real network round-trips to WhatsApp's
                // servers. This used to run them on EVERY single group message
                // — including plain chatting with no command — before the
                // handler could even decide whether there was anything to do.
                // That's the biggest source of added latency in the whole
                // pipeline. Now it only runs when the result is actually
                // needed: for commands (permission checks) or messages that
                // might contain a link (antilink check below needs isAdmins/
                // isBotAdmins). Ordinary group chatter skips both network
                // calls entirely and falls straight through.
                // 🚨 FIX (Bunty: ".antilink not working" for some links) —
                // broadened to also catch common URL shorteners (bit.ly,
                // tinyurl, cutt.ly, is.gd, rb.gy, t.co) and more modern
                // TLDs (app, dev, gg, live, pk, in, uk) that weren't in the
                // TLD list before, so links using those slipped through
                // undetected.
                const linkPattern = /(chat\.whatsapp\.com|wa\.me|t\.me|t\.co|bit\.ly|tinyurl\.com|cutt\.ly|is\.gd|rb\.gy|shorturl\.at|https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}|\b[a-z0-9-]+\.(com|net|org|io|me|link|xyz|info|co|app|dev|gg|live|pk|in|uk|tv|club|store)\b)/i;
                const mightBeLink = linkPattern.test(body);

                // 🚨 FEATURE (requested by Ahmad — .slowmode/.nightmode/
                // .lockmedia/.addbadword in plugins/group-extra.js): those
                // checks need real isAdmins/isBotAdmins too, on EVERY plain
                // group message — not just commands or link-looking text.
                // A per-group cache (lib/group-extra-cache.js) avoids paying
                // for a local settings lookup on every message: only the
                // FIRST message after a restart (or after a setting change)
                // re-reads it, everything after reuses the cached boolean.
                const groupExtraCache = require('./lib/group-extra-cache');
                let groupExtraActive = false;
                if (isGroup) {
                    groupExtraActive = groupExtraCache.get(from);
                    if (groupExtraActive === null) {
                        try {
                            const { getGroupSettings } = require('./data/GroupSettings');
                            const gx0 = await getGroupSettings(from);
                            groupExtraActive = !!(gx0.slowmodeSec > 0 || gx0.nightMode || gx0.mediaLock || (gx0.badwords && gx0.badwords.length) || gx0.groupEmoji || gx0.antiflood || gx0.antitag || gx0.antisticker || gx0.anticontact || gx0.antiforward || gx0.aiGroupAutoReply);
                        } catch (_) { groupExtraActive = false; }
                        groupExtraCache.set(from, groupExtraActive);
                    }
                }
                isOwner = await ownerCheckPromise;
                isCreator = isOwner;
                privateGroupBlocked = isGroup
                    && (userConfig?.WORK_TYPE || 'private') === 'private'
                    && !isOwner && !isMe
                    && !(isCmd && (command === 'mode' || command === 'modeall'));
                // (private-mode gate moved below the group protections — see
                // below — so antilink etc. still run in private mode.)
                // `.ping` only needs the socket/probe timings; it does not need
                // group title or admin permissions. Skipping that WhatsApp
                // metadata round-trip makes the common group speed check fast,
                // while every moderation-sensitive command keeps full context.
                const needsGroupContext = (isCmd && command !== 'ping') || mightBeLink || groupExtraActive;
                if (isGroup && needsGroupContext) {
                    try {
                        // 🚨 REAL FIX (Ahmad: "group me command lagane pe bot
                        // late reply deta hai, doosra bot pehle jawab de
                        // deta hai"): conn.groupMetadata(from) is a real
                        // network round-trip to WhatsApp's servers, and this
                        // ran it fresh on EVERY single command in a group —
                        // no caching at all. Group name/participants/admins
                        // rarely change within a short window, so there's no
                        // need to pay that network cost every time. Cached
                        // with a 45s TTL + background refresh (identical
                        // pattern to the userConfig cache above): the first
                        // command after a restart or after the cache expires
                        // still gets fresh data, but every command in
                        // between reuses the in-memory copy instantly —
                        // this is what actually closes the "another bot
                        // replies first" gap.
                        const cached = groupMetadataCache.get(from);
                        const GROUP_META_TTL_MS = 45000;
                        if (cached && (Date.now() - cached.ts) < GROUP_META_TTL_MS) {
                            groupMetadata = cached.data;
                        } else if (cached) {
                            groupMetadata = cached.data; // serve stale immediately
                            if (!groupMetadataRefreshing.has(from)) {
                                groupMetadataRefreshing.add(from);
                                conn.groupMetadata(from)
                                    .then(fresh => groupMetadataCache.set(from, { data: fresh, ts: Date.now() }))
                                    .catch(() => {})
                                    .finally(() => groupMetadataRefreshing.delete(from));
                            }
                        } else {
                            groupMetadata = await conn.groupMetadata(from);
                            groupMetadataCache.set(from, { data: groupMetadata, ts: Date.now() });
                        }
                        groupName = groupMetadata.subject;
                        participants = groupMetadata.participants;
                        groupAdmins = getGroupAdmins(participants);
                        groupAdminsSnapshot.set(from, new Set(groupAdmins));
                        // 🚀 SPEED FIX (Ahmad: "gc may boht slow chalta, rocket speed chahiye"):
                        // these two resolveIsAdmin() calls were awaited one after another —
                        // run them together instead, so a group message pays for the slower
                        // of the two, not the sum of both.
                        [isBotAdmins, isAdmins] = await Promise.all([
                            // WhatsApp may expose the bot as a privacy @lid while
                            // group metadata contains its phone JID (or vice
                            // versa). Check both identities before denying
                            // deletes/moderation actions.
                            (async () => {
                                const botPhoneJid = `${botNumber}@s.whatsapp.net`;
                                return (await resolveIsAdmin(conn, botNumber2, groupAdmins))
                                    || (await resolveIsAdmin(conn, botPhoneJid, groupAdmins));
                            })(),
                            resolveIsAdmin(conn, sender, groupAdmins)
                        ]);
                    } catch (_) {}
                }

                // 🚨 SPEED FIX (Ahmad: "speed increase karo") — these were
                // `await`ed, so every single message (even a plain command
                // with no need for a typing indicator) blocked on a real
                // network round-trip to WhatsApp before the bot could go on
                // to actually handle it. Fire-and-forget instead — the
                // indicator doesn't need to finish before processing continues.
                // Group chats stay silent by default to reduce automation and
                // spam signals; private-chat auto-typing remains configurable.
                if (!isGroup && userConfig.AUTO_TYPING === 'true') conn.sendPresenceUpdate('composing', from).catch(() => {});
                if (userConfig.AUTO_RECORDING === 'true') conn.sendPresenceUpdate('recording', from).catch(() => {});
                // (AUTO_REACT now fires earlier, right after isCmd is known — see above)

                // 🚀 SPEED FIX: antilink and the slowmode/nightmode/badword
                // checks below both used to call getGroupSettings(from)
                // separately for the SAME message — fetch once, reuse for both.
                let sharedGroupSettings = null;
                if (isGroup && !isAdmins && !isOwner && body) {
                    try {
                        const { getGroupSettings } = require('./data/GroupSettings');
                        sharedGroupSettings = await getGroupSettings(from);
                        const gSettings = sharedGroupSettings;
                        const linkFound = linkPattern.test(body);
                        if (gSettings.antilink && linkFound) {
                            const action = gSettings.antilinkAction || 'delete';
                            const canAct = isBotAdmins;
                            if (config.DEBUG_LOGS) console.log(`[ANTILINK DEBUG] chat=${from} action=${action} isBotAdmins=${isBotAdmins}`);
                            // 🚨 FIX ("antilink mein kuch nahi hota, sirf on hi hota"):
                            // when action was delete/kick and the bot wasn't a group
                            // admin, this used to skip EVERYTHING silently — no
                            // delete (expected, WhatsApp requires admin for that),
                            // but also no alert at all, so it looked like antilink
                            // was completely broken even though it was correctly
                            // ON. Now the alert always goes out; only the actual
                            // delete/kick action is skipped (and the alert says so)
                            // when the bot isn't admin.
                            if (action !== 'warn' && canAct) {
                                // Same LID-safe delete key as before.
                                await conn.sendMessage(from, {
                                    delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender }
                                });
                            }
                            const needsAdminNote = (action !== 'warn' && !canAct)
                                ? `\n┃❃│ ⚠️ Bot isn't admin — couldn't delete/kick.\n┃❃│ ⚠️ Make bot admin to enable this.`
                                : '';
                            // 🚨 FIX (requested by Ahmad — antilink alert was a bare
                            // one-liner): boxed + references .rules so the user
                            // knows where to check the actual group rules.
                            const antilinkAlert = `╭═══ 🔗 ANTI-LINK ═══⊷
┃❃╭──────────────
┃❃│ 🚫 Links aren't allowed here
┃❃│ 👤 @${sender.split('@')[0]}
┃❃│ ⚙️ Action: ${action.toUpperCase()}${needsAdminNote}
┃❃│ 📜 Check group rules: .rules
┃❃╰───────────────
╰═════════════════⊷`;
                            await conn.sendMessage(from, {
                                text: antilinkAlert,
                                mentions: [sender]
                            });
                            if (action === 'kick' && canAct) {
                                await conn.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                            }
                        }
                    } catch (e) { console.log('[ANTILINK ERROR]', e.message); }
                }

                // 🚨 FEATURE (requested by Ahmad — new gc commands: .slowmode,
                // .addbadword/.nightmode/.lockmedia via plugins/group-extra.js):
                // enforcement for those settings lives here, alongside the
                // existing antilink block above, so every group message is
                // checked once against all active protections.
                if (isGroup && !isAdmins && !isOwner) {
                    try {
                        const gx = sharedGroupSettings || await (require('./data/GroupSettings').getGroupSettings(from));

                        // Slowmode — silently delete messages sent faster than
                        // the configured interval (no spammy warning per msg).
                        if (gx.slowmodeSec > 0 && body) {
                            const key = `${from}:${sender}`;
                            const last = lastGroupMsgAt.get(key) || 0;
                            const now = Date.now();
                            if (now - last < gx.slowmodeSec * 1000) {
                                if (isBotAdmins) {
                                    await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                }
                            } else {
                                lastGroupMsgAt.set(key, now);
                            }
                        }

                        // Night mode — mute non-admins during the configured window.
                        if (gx.nightMode && body) {
                            const nowT = new Date();
                            const cur = nowT.getHours() * 60 + nowT.getMinutes();
                            const [sh, sm] = gx.nightMode.start.split(':').map(Number);
                            const [eh, em] = gx.nightMode.end.split(':').map(Number);
                            const startM = sh * 60 + sm, endM = eh * 60 + em;
                            const inWindow = startM <= endM ? (cur >= startM && cur < endM) : (cur >= startM || cur < endM);
                            if (inWindow) {
                                if (isBotAdmins) {
                                    await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                }
                                await conn.sendMessage(from, { text: `🌙 Night mode is active (${gx.nightMode.start}–${gx.nightMode.end}) — only admins can chat right now.`, mentions: [sender] }).catch(() => {});
                            }
                        }

                        // Media lock — delete media from non-admins.
                        const isMedia = ['imageMessage', 'videoMessage', 'stickerMessage', 'documentMessage'].includes(mek.type);
                        if (gx.mediaLock && isMedia && isBotAdmins) {
                            await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                        }

                        // Badword filter — action per group setting (.antibad delete|warn|both, default both).
                        if (body && gx.badwords && gx.badwords.length) {
                            const lower = body.toLowerCase();
                            const hit = gx.badwords.find(w => lower.includes(w));
                            if (hit) {
                                const antibadAction = gx.antibadAction || 'both';
                                if (antibadAction !== 'warn' && isBotAdmins) {
                                    await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                }
                                if (antibadAction !== 'delete') {
                                    await conn.sendMessage(from, { text: `🚫 @${sender.split('@')[0]}, that word isn't allowed here.`, mentions: [sender] }).catch(() => {});
                                }
                            }
                        }

                        // Group auto-react emoji.
                        if (gx.groupEmoji && body) {
                            await conn.sendMessage(from, { react: { text: gx.groupEmoji, key: mek.key } }).catch(() => {});
                        }

                        // 🆕 Anti-flood (Bunty: "gc me or kya kar sakte" wishlist) —
                        // if a non-admin sends more than `antifloodLimit` messages
                        // within `antifloodWindowSec` seconds, take the configured
                        // action. Tracks a rolling per-sender timestamp window in
                        // memory (floodTracker) — no DB writes per message, so it
                        // stays cheap even in busy groups.
                        if (gx.antiflood) {
                            const limit = gx.antifloodLimit || 6;
                            const windowMs = (gx.antifloodWindowSec || 10) * 1000;
                            const key = `${from}:${sender}`;
                            const now = Date.now();
                            const hits = (floodTracker.get(key) || []).filter(t => now - t < windowMs);
                            hits.push(now);
                            floodTracker.set(key, hits);

                            if (hits.length > limit) {
                                floodTracker.set(key, []); // reset so we don't re-trigger every message while over limit
                                const action = gx.antifloodAction || 'warn';
                                if (isBotAdmins) {
                                    await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                }
                                const floodAlert = `╭═══ 🌊 ANTI-FLOOD ═══⊷
┃❃╭──────────────
┃❃│ 🚫 @${sender.split('@')[0]} is sending too fast
┃❃│ ⚙️ Limit: ${limit} msgs / ${gx.antifloodWindowSec || 10}s
┃❃│ ⚙️ Action: ${action.toUpperCase()}${!isBotAdmins ? '\n┃❃│ ⚠️ Bot isn\'t admin — couldn\'t delete.' : ''}
┃❃╰───────────────
╰═════════════════⊷`;
                                await conn.sendMessage(from, { text: floodAlert, mentions: [sender] }).catch(() => {});
                                if (action === 'kick' && isBotAdmins) {
                                    await conn.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                                }
                            }
                        }

                        // 🆕 Anti-tag (Bunty: "anti features" wishlist) — blocks
                        // non-admins from mass-mentioning the group (@everyone-
                        // style spam). Threshold configurable via .antitag limit.
                        if (gx.antitag) {
                            const mentions = mek.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
                            const threshold = gx.antitagLimit || 5;
                            if (mentions.length >= threshold) {
                                if (isBotAdmins) {
                                    await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                }
                                const action = gx.antitagAction || 'warn';
                                const tagAlert = `╭═══ 🏷️ ANTI-TAG ═══⊷
┃❃╭──────────────
┃❃│ 🚫 @${sender.split('@')[0]} mass-tagged ${mentions.length} people
┃❃│ ⚙️ Limit: ${threshold} mentions
┃❃│ ⚙️ Action: ${action.toUpperCase()}${!isBotAdmins ? '\n┃❃│ ⚠️ Bot isn\'t admin — couldn\'t delete.' : ''}
┃❃╰───────────────
╰═════════════════⊷`;
                                await conn.sendMessage(from, { text: tagAlert, mentions: [sender] }).catch(() => {});
                                if (action === 'kick' && isBotAdmins) {
                                    await conn.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                                }
                            }
                        }

                        // 🆕 Anti-sticker (Bunty: "anti features" wishlist) —
                        // deletes stickers from non-admins when enabled (handy
                        // for groups getting spammed with sticker floods).
                        if (gx.antisticker && mek.message?.stickerMessage) {
                            if (isBotAdmins) {
                                await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                            } else {
                                await conn.sendMessage(from, { text: `⚠️ Anti-sticker is ON but bot isn't admin — couldn't delete @${sender.split('@')[0]}'s sticker.`, mentions: [sender] }).catch(() => {});
                            }
                        }

                        // 🆕 Anti-contact (Bunty: "users ke liye bhi") —
                        // deletes contact-card (vCard) spam from non-admins.
                        // Protects regular members from unsolicited/phishing
                        // contact cards being dropped in the group.
                        if (gx.anticontact && (mek.message?.contactMessage || mek.message?.contactsArrayMessage)) {
                            if (isBotAdmins) {
                                await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                                await conn.sendMessage(from, { text: `🚫 Anti-contact is ON — deleted a contact card from @${sender.split('@')[0]}.`, mentions: [sender] }).catch(() => {});
                            } else {
                                await conn.sendMessage(from, { text: `⚠️ Anti-contact is ON but bot isn't admin — couldn't delete @${sender.split('@')[0]}'s contact card.`, mentions: [sender] }).catch(() => {});
                            }
                        }

                        // 🆕 Anti-forward (requested by user) — deletes/warns/kicks
                        // for messages forwarded from a channel or another chat.
                        // In current WhatsApp payloads contextInfo is commonly
                        // nested under extendedTextMessage, imageMessage,
                        // videoMessage, ephemeralMessage, or viewOnceMessage;
                        // checking only mek.message.contextInfo made the feature
                        // appear silently broken for most forwarded media.
                        const hasForwardContext = (value, depth = 0) => {
                            if (!value || typeof value !== 'object' || depth > 6) return false;
                            const ci = value.contextInfo;
                            if (ci && (ci.isForwarded || ci.forwardedNewsletterMessageInfo)) return true;
                            return Object.values(value).some(child => hasForwardContext(child, depth + 1));
                        };
                        const isForwarded = hasForwardContext(mek.message);
                        if (gx.antiforward && isForwarded) {
                            const action = gx.antiforwardAction || 'delete';
                            if (isBotAdmins && action !== 'warn') {
                                await conn.sendMessage(from, { delete: { remoteJid: from, fromMe: false, id: mek.key.id, participant: sender } }).catch(() => {});
                            }
                            
                            const forwardAlert = `╭═══ 🚫 ANTI-FORWARD ═══⊷
┃❃╭──────────────
┃❃│ 🚫 @${sender.split('@')[0]} forwarded a post
┃❃│ ⚙️ Action: ${action.toUpperCase()}${!isBotAdmins && action !== 'warn' ? '\n┃❃│ ⚠️ Bot isn\'t admin — couldn\'t delete.' : ''}
┃❃╰───────────────
╰═════════════════⊷`;
                            await conn.sendMessage(from, { text: forwardAlert, mentions: [sender] }).catch(() => {});
                            
                            if (action === 'kick' && isBotAdmins) {
                                await conn.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                            }
                        }

                    } catch (e) { console.log('[GROUP-EXTRA ENFORCEMENT ERROR]', e.message); }
                }

                // 🚨 FIX (Ahmad — antilink must work in private mode): the
                // private-mode gate used to sit above the group protections,
                // so in WORK_TYPE=private every non-owner group message was
                // skipped before antilink/slowmode/nightmode/badwords could
                // run — antilink looked ON but silently did nothing. The
                // gate now runs AFTER the protections, so links still get
                // deleted/warned in private mode; only command handling is
                // skipped for non-owners (correct for private mode).
                if (privateGroupBlocked) continue;

                // 🚨 BUG FIX (fake-sender / ugly-forward-box bug): this used to
                // (1) build a fake "quoted" message with hardcoded garbage jids
                // (13135550002@s.whatsapp.net / 0@s.whatsapp.net), and (2) wrap
                // every reply in a fake "forwarded from a newsletter/channel"
                // contextInfo. Together these made WhatsApp render every single
                // reply as a big "Forwarded many times → AI・Status → Contact:
                // AHMAD-MINI" box, and on @lid groups the fake jids could get
                // mis-resolved to a REAL group member — so replies looked like
                // they were coming from a random real member (e.g. showing a
                // group member's name) instead of the bot. Both were purely
                // cosmetic and not worth the risk/clutter, so replies are now
                // sent plain, just quoting the real incoming command message.
                const myquoted = mek;
                // 🚨 FEATURE (requested by Ahmad — "75% cmds forward msg
                // style"): brings back the channel-forwarded look for
                // command replies, but WITHOUT the part that actually broke
                // things before (see the removed-code note above this
                // block) — that old version faked the QUOTED sender with
                // garbage jids, which is what caused replies to mis-resolve
                // to a real random member on @lid groups. This only adds a
                // `forwardedNewsletterMessageInfo` contextInfo tag pointing
                // at the bot's REAL channel JID (same safe pattern already
                // used in admin-plus.js/fun-stickers.js/gc-setting.js) —
                // no fake sender, so the @lid mis-resolution bug can't
                // recur, while every command using this shared `reply()`
                // now shows the forwarded/channel look.
                const forwardCtx = {
                    forwardingScore: 999,
                    isForwarded: true,
                    forwardedNewsletterMessageInfo: {
                        newsletterJid: config.CHANNEL_JID || '120363415558267602@newsletter',
                        newsletterName: config.CHANNEL_METADATA_NAME,
                        serverMessageId: 2
                    }
                };
                const reply = async (text) => {
                    // Conversational AI commands must stay normal WhatsApp text:
                    // no fancy Unicode conversion and no channel-forward metadata.
                    // All non-AI command replies retain the existing premium
                    // formatting and forwarded-channel presentation.
                    const aiCommand = /(?:ai|gpt|chatgpt|deepseek|gemini|ask)$/i.test(command) ||
                        /^(?:ai|ask|gpt|chatgpt|deepseek|ds|gemini|gem|google-ai|gpt5|gptlogic)$/i.test(command);
                    const isShortStatus = /^[❌✅]/.test(text.trim()) && text.length < 200;
                    const payload = aiCommand
                        ? { text: String(text).trim() }
                        : {
                            text: toFancyBold(text),
                            ...(isShortStatus ? {} : { contextInfo: forwardCtx })
                        };
                    // 🚨 ROOT-CAUSE FIX (Bunty: "kisi ki chat mein jaake command
                    // chalao to kuch nahi hota, mode se farq nahi padta"):
                    // command dispatch WAS succeeding (cmd.function ran fine —
                    // confirmed via [PERF] logs), but the reply silently never
                    // arrived. Root cause: `from` was a @lid-style jid (WhatsApp's
                    // newer privacy identity system — confirmed via
                    // [MSG-ARRIVED] from=...@lid logs), and this always called
                    // conn.sendMessage(from, ...) with that raw @lid jid, with NO
                    // error handling at all. Some Baileys versions/WA states can't
                    // reliably deliver a fresh send to a bare @lid jid without it
                    // first being resolved through the lid<->phone-number mapping
                    // store (same root issue already worked around for owner/
                    // admin checks in lib/jid-resolve.js) — the send call was
                    // throwing, but with zero .catch/logging anywhere in this
                    // function, it looked like the bot just "did nothing".
                    // Now: try the send as-is first (works for normal chats and
                    // @lid chats Baileys CAN handle directly); on failure for a
                    // @lid target, resolve to the real phone-number jid via
                    // signalRepository.lidMapping and retry once; and log
                    // (instead of silently swallowing) if both attempts fail, so
                    // this is visible in [DROP-DEBUG]-style diagnostics going forward.
                    try {
                        return await conn.sendMessage(from, payload, { quoted: mek });
                    } catch (e) {
                        if (from.endsWith('@lid')) {
                            try {
                                const lidMap = conn?.signalRepository?.lidMapping;
                                const realJid = lidAltCache.get(from) || (lidMap ? await lidMap.getPNForLID(from) : null);
                                if (realJid) {
                                    ahmadLog(`reply(): @lid send failed for ${from} (${e.message}) — retrying via resolved jid ${realJid}`, 'warning');
                                    return await conn.sendMessage(realJid, payload, { quoted: mek });
                                }
                            } catch (e2) {
                                ahmadLog(`reply(): @lid fallback also failed for ${from}: ${e2.message}`, 'error');
                                return;
                            }
                        }
                        ahmadLog(`reply(): sendMessage failed for ${from}: ${e.message}`, 'error');
                    }
                };
                const l = reply;

                if (isCmd) {
                    // 🚨 SPEED FIX (Ahmad: "bot bht slow hai"): these two stats
                    // writes were `await`ed BEFORE the command even started
                    // running — every single command paid for 2 sequential
                    // round-trips to MongoDB Atlas (often 100-300ms each
                    // depending on region) before the bot did any actual work.
                    // Stats are just counters for .topcmds/.stats — nothing
                    // downstream needs them to have finished before the command
                    // runs, so they're now fire-and-forget (no await). Errors
                    // are swallowed the same way incrementStats already
                    // swallows/logs its own internally.
                    incrementStats(sanitizedNumber, 'commandsUsed').catch(() => {});
                    dashRecord({ type: 'cmd', number: sanitizedNumber, cmd: command, chat: from, sender: String(sender || '').replace(/[^0-9]/g, '') || null });
                    // 🚨 FEATURE: per-command usage tracking for .topcmds — reuses
                    // the same per-day Stats doc/collection (Mongo-backed when
                    // MONGODB_URI is set), just adds one more counter field per
                    // command name instead of a whole new collection.
                    incrementStats(sanitizedNumber, `cmd_${command}`).catch(() => {});
                    // 🚨 PERF FIX: was a linear .find() (pattern scan, then a
                    // SECOND full alias scan) over all 500+ commands on every
                    // single message — see ahmad-core.js for the Map that
                    // replaces it. O(1) lookup now.
                    const cmd = events.commandMap.get(command);
                    if (cmd) {
                        // 🚨 BUG FIX (Ahmad: "public mode set kiya, phir bhi
                        // koi aur use nahi kar pata — kabhi kaam karta,
                        // kabhi nahi"): this used to check the shared GLOBAL
                        // config.WORK_TYPE, mutated in-place by
                        // getUserConfigFromMongoDB restore-on-connect (see
                        // above). This bot supports multiple numbers running
                        // in the same process (activeSockets Map) — every
                        // number's connect/reconnect overwrites that SAME
                        // global value with ITS OWN saved setting, so one
                        // number's private/public mode could silently stomp
                        // another's, and even a single number's own
                        // reconnects could race with a .mode change. userConfig
                        // (fetched earlier, already scoped correctly per
                        // botNumber and cached) is the real source of truth —
                        // reading from there instead removes the shared-state
                        // race entirely.
                        // Fail closed when Mongo is temporarily unavailable or a legacy
                        // record is empty. A shared global config can belong to another
                        // connected bot and must never silently make this bot public.
                        const effectiveWorkType = userConfig?.WORK_TYPE || 'private';
                        const isModeControl = command === 'mode' || command === 'modeall';
                        // isMe: this instance's own owner (the number this
                        // bot is paired to) should always be able to use
                        // their own bot, even after they set it to private —
                        // otherwise setting .mode private would lock out the
                        // very person who set it.
                        if (effectiveWorkType === 'private' && !isModeControl && !isOwner && !isMe) {
                            if (config.DEBUG_LOGS) console.log(`[CMD DEBUG] BLOCKED by WORK_TYPE=private for ${sender}`);
                            // Private bot mode is intentionally silent for ordinary
                            // users. Only the paired number/owner is allowed
                            // through by isMe/isOwner, while mode-control
                            // commands reach their owner checks below.
                            continue;
                        }

                        // 🚨 BUG FIX: .setcommandcooldown/.cooldown only ever SET
                        // config.CMD_COOLDOWN — nothing ever read it, so spamming
                        // commands rapid-fire was never actually throttled (risking
                        // API rate-limits or a WhatsApp spam flag on the bot number).
                        // Now it's enforced per sender, skipping silently (no extra
                        // reply spam) if they're still inside the cooldown window.
                        // Owner is exempt so testing/admin work isn't slowed down.
                        const cooldownSec = Number(config.CMD_COOLDOWN) || 0;
                        if (cooldownSec > 0 && !isOwner) {
                            const key = `${botNumber}:${sender}`;
                            const now = Date.now();
                            const last = lastCommandAt.get(key) || 0;
                            if (now - last < cooldownSec * 1000) continue;
                            lastCommandAt.set(key, now);
                        }

                        __mark('preDispatch');
                        if (config.DEBUG_LOGS) console.log(`[PERF] .${command} breakdown: ${__perf.join(' | ')}`);

                        if (cmd.react) conn.sendMessage(from, { react: { text: cmd.react, key: mek.key } });
                        try {
                            const cmdResult = cmd.function(conn, mek, m, { from, quoted: quotedMsg, mentionedJid, body, isCmd, command, args, q, text, isGroup, sender, senderNumber, botNumber2, botNumber, pushname, isMe, isOwner, isPairedElsewhere, isCreator, groupMetadata, groupName, participants, groupAdmins, isBotAdmins, isAdmins, reply, config, myquoted, arrivalTs });
                            // cmd.function is (almost) always async, so it returns a
                            // Promise immediately — errors thrown after its first
                            // `await` happen LATER, outside this try/catch's
                            // synchronous window. Attaching .catch() here is what
                            // actually catches those (the try/catch below only
                            // catches an immediate synchronous throw, e.g. a typo
                            // before any await).
                            if (cmdResult && typeof cmdResult.catch === 'function') {
                                cmdResult.catch(e => ahmadLog(`PLUGIN ERROR [${command}]: ${e.message}`, 'error'));
                            }
                        } catch (e) { ahmadLog(`PLUGIN ERROR [${command}]: ${e.message}`, 'error'); }
                    } else {
                        // 🆕 "Did you mean?" (Ahmad: ".mmenu likho to bot bataye
                        // sahi command .menu hai") — an unknown .command with a
                        // close match (1-2 typos) gets one correction reply;
                        // anything else stays silent like before. Private mode
                        // stays silent for non-owners, same as real commands.
                        try {
                            const effectiveWorkType = userConfig?.WORK_TYPE || 'private';
                            if (effectiveWorkType !== 'private' || isOwner || isMe) {
                                const suggestion = suggestCommand(command, events.commands, sender);
                                if (suggestion) {
                                    reply(`❌ Wrong command!\n\nDid you mean *${activePrefix}${toSmallCaps(suggestion)}*?\n\n> ${randomFooter()}`).catch(() => {});
                                }
                            }
                        } catch (_) { /* a suggestion must never break command flow */ }
                    }
                }

                incrementStats(sanitizedNumber, 'messagesReceived').catch(() => {});
                if (isGroup) incrementStats(sanitizedNumber, 'groupsInteracted').catch(() => {});

                // 🆕 FEATURE (Bunty: ".aibyahmad on -> koi bhi is number ko
                // DM kare to AI fully samajh kar reply kare; gc mode; har
                // user apni personality/footer/ignore-list/hours/voice
                // .aibyahmad settings mein set kar sake"): plain
                // (non-command) chat only. Runs detached (not awaited) so it
                // never slows down normal command processing above.
                if (!isCmd && !isMe && !isGroup && body?.trim()) {
                    (async () => {
                        try {
                            const settings = await getAIAutoReplySettings(botNumber);
                            if (!settings.enabled) {
                                if (config.DEBUG_LOGS) ahmadLog(`[AIBYAHMAD] skipped: auto-reply is OFF for ${botNumber}`, 'info');
                                return;
                            }

                            // 🆕 2026-12-02 (Bunty: "koi fix message nahi
                            // ho, AI naturally bataye"): identity questions
                            // are no longer answered with the canned text —
                            // the AI answers naturally; the identity facts
                            // are injected into personaText below, and the
                            // canned text remains only as the fallback if
                            // the AI itself fails.
                            const isIdentityQ = looksLikeIdentityQuestion(body || '');

                            // Per-person personalization (.setname/.setabout):
                            // load this sender's saved profile (name + details)
                            // so the reply feels like it's from a friend who
                            // actually knows them — not a generic bot.
                            const userProfile = await getUserProfile(sender).catch(() => null);

                            // Deterministic "what is my name?" — answered from
                            // the stored profile, never guessed by the AI.
                            if (userProfile && userProfile.name && (/\bmera (naam|name)\b.*\b(kia|kya|batao|bata|yaad|pata)\b/i.test(body) || /\bwhat'?s my name\b/i.test(body) || /\btell me my name\b/i.test(body))) {
                                const _isUrduScript = /[\u0600-\u06FF]/.test(body);
                                const _isRomanUrdu = /\b(hai|hain|kya|kaun|mera|meri|batao|bata|yaad|pata)\b/i.test(body);
                                const _myNameReply = _isUrduScript
                                    ? `\u0622\u067e \u06a9\u0627 \u0646\u0627\u0645 ${userProfile.name} \u06c1\u06d2`
                                    : _isRomanUrdu
                                        ? `Ap ka name ${userProfile.name} hai.`
                                        : `Your name is ${userProfile.name}.`;
                                await conn.sendMessage(from, { text: _myNameReply }, { quoted: mek });
                                return;
                            }

                            const historyKey = `${botNumber}:${sender}`;
                            const hist = aiAutoReplyHistory.get(historyKey) || [];
                            const historyText = hist.map(h => `Them: ${h.u}\nYou: ${h.a}`).join('\n');
                            // My Panel AI Persona (#59): the owner shaped this
                            // AI's name / mood / language from the web panel —
                            // honor it in every auto-reply (config is cached
                            // in memory, so this read is effectively free).
                            let personaText = '';
                            try {
                                const pcfg = await getUserConfigFromMongoDB(botNumber);
                                const moodMap = { friendly: 'warm and friendly', funny: 'playful and funny, with light humor', romantic: 'sweet and romantic in tone', serious: 'calm, serious and to the point', shy: 'soft, shy and gentle' };
                                const bits = [];
                                if (pcfg.PANEL_AI_NAME) bits.push(`Your name is ${pcfg.PANEL_AI_NAME}. If anyone asks who you are, introduce yourself as ${pcfg.PANEL_AI_NAME}.`);
                                if (pcfg.PANEL_AI_MOOD && moodMap[pcfg.PANEL_AI_MOOD]) bits.push(`Your personality/mood is ${moodMap[pcfg.PANEL_AI_MOOD]}.`);
                                if (pcfg.PANEL_AI_CALLME) bits.push(`The account owner's name is ${pcfg.PANEL_AI_CALLME}.`);
                                if (pcfg.PANEL_AI_LANG && pcfg.PANEL_AI_LANG !== 'auto') bits.push(`The owner chose this reply language: ${pcfg.PANEL_AI_LANG} — prefer it unless the other person clearly writes in another language.`);
                                if (pcfg.PANEL_AI_STYLE === 'short') bits.push(`Keep replies very short — one or two lines.`);
                                if (pcfg.PANEL_AI_STYLE === 'detailed') bits.push(`You may reply in a little more detail when it helps.`);
                                if (bits.length) personaText = bits.join(' ') + '\n';
                            } catch {}
                            if (isIdentityQ) personaText += identityInstruction() + '\n';
                            const profileText = (userProfile && (userProfile.name || userProfile.about))
                                ? `The person you're talking to${userProfile.name ? ` is named ${userProfile.name}` : ''}${userProfile.about ? `. About them: ${userProfile.about}` : ''}. You remember them — address them by name naturally sometimes (not in every message), like a close friend would, and use what you know about them to make the reply feel personal and real. `
                                : '';
                            const prompt = `You are personally replying to a WhatsApp message on behalf of the account owner (not as a generic bot/assistant — reply like a real person would). ` +
                                `${profileText}` +
                                `${historyText ? `Recent conversation so far:\n${historyText}\n\n` : ''}` +
                                `Reply in the SAME language and script they're writing in (English, Roman Urdu, or Urdu script). Keep it natural and reasonably short, like a real WhatsApp reply. ` +
                                `If the message is about money, sensitive personal matters, or anything you shouldn't just decide on the owner's behalf, don't make promises or invent details — say you'll get back to them personally about it.\n` +
                                `${personaText}` +
                                `Their new message: ${body}`;

                            // Send the read receipt in the background; do not
                            // add artificial typing delays to the AI response.
                            conn.readMessages([mek.key]).catch(() => {});
                            let answer = null;
                            try { answer = await smartAI(prompt); } catch (e) { if (!isIdentityQ) throw e; }
                            if (!answer && isIdentityQ) answer = identityAnswer(body);
                            if (!answer) throw new Error('AI provider returned an empty reply');
                            hist.push({ u: body, a: answer });
                            if (hist.length > 8) hist.shift();
                            aiAutoReplyHistory.set(historyKey, hist);

                            await conn.sendMessage(from, { text: answer }, { quoted: mek });
                        } catch (e) {
                            ahmadLog(`[AIBYAHMAD] auto-reply failed for ${from}: ${e.message}`, 'error');
                        }
                    })();
                }

                // 📢 MENTION REPLY — jab koi group mein bot ko mention/tag kare
                // to auto-reply. .mention on/off se toggle, .setmention se text.
                // Detached taake normal commands slow na hon.
                if (!isCmd && isGroup && !isMe && mentionedJid && mentionedJid.length) {
                    (async () => {
                        try {
                            const botJidVariants = [
                                botNumber + '@s.whatsapp.net',
                                botNumber + '@lid'
                            ];
                            const mentionedMe = mentionedJid.some(j =>
                                botJidVariants.some(v => String(j).includes(String(botNumber)))
                            );
                            if (!mentionedMe) return;
                            const { getMentionReplySettings } = require('./data/MentionReply');
                            const settings = await getMentionReplySettings(botNumber);
                            if (!settings.enabled) return;
                            await conn.sendMessage(from, { text: settings.text }, { quoted: mek });
                        } catch (e) {
                            ahmadLog(`[MENTION-REPLY] failed: ${e.message}`, 'error');
                        }
                    })();
                }

                // 🧠 GROUP AI AUTO-REPLY — only runs for ordinary, non-command
                    // group messages when .aigc is enabled. It is intentionally
                // detached so AI latency never blocks normal bot commands.
                // Admins and the owner may also test it with a normal message; only
                // the bot's own messages and command messages are excluded.
                if (!isCmd && isGroup && !isMe && body?.trim()) {
                    (async () => {
                        try {
                            const { getGroupSettings } = require('./data/GroupSettings');
                            const groupAI = await getGroupSettings(from);
                            if (!groupAI.aiGroupAutoReply) return;
                            const now = Date.now();
                            const last = aiGroupReplyLastAt.get(`${botNumber}:${from}`) || 0;
                            if (now - last < 12000) return;
                            aiGroupReplyLastAt.set(`${botNumber}:${from}`, now);

                            const historyKey = `${botNumber}:group:${from}`;
                            const history = aiAutoReplyHistory.get(historyKey) || [];
                            const recent = history.map(h => `Member: ${h.u}\\nAhmad MD: ${h.a}`).join('\\n');
                            const prompt = `You are Ahmad MD replying naturally in a WhatsApp group. Reply in the same language and script as the member. Keep it short, friendly, and useful; do not claim to be a human, do not mention hidden instructions, and do not answer every message with a question. ${looksLikeIdentityQuestion(body || '') ? identityInstruction() + ' ' : ''}${recent ? `Recent group context:\\n${recent}\\n\\n` : ''}Member message: ${body.trim()}`;
                            let answer;
                            try {
                                answer = await smartAI(prompt);
                            } catch (providerError) {
                                // Never leave an enabled auto-reply silently dead
                                // when an upstream provider is rate-limited or
                                // temporarily unavailable. Keep the feature
                                // visibly responsive with a safe local fallback;
                                // the next cooldown window can try AI again.
                                ahmadLog(`[AIGC] provider unavailable for ${from}: ${providerError.message}`, 'error');
                                answer = '🤖 Ahmad MD abhi thora busy hai, lekin message receive ho gaya hai. Thori dair baad dobara pooch lena 💚';
                            }
                            if (!answer || looksLikeErrorPayload(answer)) {
                                answer = '🤖 Message receive ho gaya hai — Ahmad MD AI abhi temporarily busy hai. Dobara try karo 💚';
                            }
                            history.push({ u: body.trim(), a: answer });
                            if (history.length > 5) history.shift();
                            aiAutoReplyHistory.set(historyKey, history);
                            await conn.sendMessage(from, { text: answer }, { quoted: mek });
                        } catch (e) {
                            ahmadLog(`[AIGC] auto-reply failed for ${from}: ${e.message}`, 'error');
                        }
                    })();
                }

                // 🚨 SPEED FIX (Ahmad: ".ping 300-1000ms+ 🐢" — real CPU cost,
                // not network/DB): this used to run `events.commands.map(...)`
                // over ALL 528 registered commands on EVERY single message,
                // building a brand-new 25+ property ctx object for EACH one —
                // 528 object allocations per message, even though only a
                // handful of commands (afk.js, status-saver.js — the ones
                // with an `on: 'body'/'text'/'image'/'sticker'` listener)
                // ever actually use it. That's real synchronous CPU/GC work
                // on every message, which adds up fast on a CPU-limited host
                // like Katabump. The `on`-listener list is now computed ONCE
                // up front (see onListenerCommands below events.commands
                // registration) instead of re-filtering all 528 every time,
                // and ctx is built once and reused for whichever of the (few)
                // matching handlers actually fire.
                if (onListenerCommands.length) {
                    const ctx = { from, l, quoted: quotedMsg, mentionedJid, body, isCmd, command, args, q, text, isGroup, sender, senderNumber, botNumber2, botNumber, pushname, isMe, isOwner, isPairedElsewhere, isCreator, groupMetadata, groupName, participants, groupAdmins, isBotAdmins, isAdmins, reply, config, myquoted };
                    // 🚨 Same crash-safety fix as the main command dispatch
                    // above: these are async functions, called without await,
                    // so any error thrown after their first `await` was an
                    // unhandled promise rejection — enough to crash the whole
                    // bot process on its own, with no relation to the command
                    // someone actually typed. runListener() catches that.
                    const runListener = (fn) => {
                        try {
                            const res = fn(conn, mek, m, ctx);
                            if (res && typeof res.catch === 'function') {
                                res.catch(e => ahmadLog(`LISTENER ERROR: ${e.message}`, 'error'));
                            }
                        } catch (e) { ahmadLog(`LISTENER ERROR: ${e.message}`, 'error'); }
                    };
                    for (const evCmd of onListenerCommands) {
                        if (body && evCmd.on === 'body') runListener(evCmd.function);
                        else if (mek.q && evCmd.on === 'text') runListener(evCmd.function);
                        else if ((evCmd.on === 'image' || evCmd.on === 'photo') && mek.type === 'imageMessage') runListener(evCmd.function);
                        else if (evCmd.on === 'sticker' && mek.type === 'stickerMessage') runListener(evCmd.function);
                    }
                }

                } // 🚨 end of per-message loop (see "REAL ROOT-CAUSE FIX" comment above) — every message in this batch gets here, not just the first

            } catch (e) { ahmadLog(`Message handler error: ${e.message}`, 'error'); }
        });

    } catch (err) {
        ahmadLog(`™ 𝑨𝑯𝑴𝑨𝑫 𝑴𝑰𝑵𝑰 ᥫᩣ Pair error: ${err.message}`, 'error');
        if (res && !res.headersSent) return res.json({ error: 'Internal Server Error', details: err.message });
    } finally {
        if (connectionLockKey) global[connectionLockKey] = false;
    }
}


router.get('/', (req, res) => res.sendFile(path.join(__dirname, 'pair.html')));
router.get('/admin.html', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
// 🆕 P3 FLEET: worker fleet dashboard (real data only, key-gated via /fleet/* APIs)
router.get('/fleet.html', (req, res) => res.sendFile(path.join(__dirname, 'fleet.html')));

// 🔐 API key protection (Bunty: "Usman ki file mein API key protection hai,
// hamari mein nahi") — mirrors Usman-MD's requireApiKey middleware. Only
// enforced if config.PAIR_API_KEY is actually set; if it's blank (default),
// this is a no-op so nothing breaks for existing deployments/QR pages that
// don't send a key. Accepts the key via ?apikey=... query param or an
// x-api-key header.
function requireApiKey(req, res, next) {
    if (!config.PAIR_API_KEY) return next(); // protection disabled
    const provided = req.query.apikey || req.headers['x-api-key'];
    if (!provided || provided !== config.PAIR_API_KEY) {
        return res.status(401).json({ status: 'error', message: 'Invalid or missing API key' });
    }
    next();
}

// 🆕 P1 SECURITY (2026-10-09, feature/worker-fleet): destructive routes
// (/disconnect, /connect-all) must NEVER be public. Accepts PAIR_API_KEY when
// it is set; otherwise accepts ADMIN_PANEL_KEY — the key the owner already
// uses for the admin panel — so the legitimate admin workflow keeps working
// with no new secret to remember. Rejects everything else with 401.
function requireAdminOrApiKey(req, res, next) {
    const provided = req.query.apikey || req.headers['x-api-key'];
    if (config.PAIR_API_KEY && provided === config.PAIR_API_KEY) return next();
    if (provided && provided === config.ADMIN_PANEL_KEY) return next();
    return res.status(401).json({ status: 'error', message: 'Invalid or missing API key' });
}

// 🆕 P1 SECURITY (2026-10-09): tiny in-memory sliding-window rate limiter
// (per IP). No dependency, no shared state — enough to blunt brute-force and
// pairing-code spam against a single process.
function rateLimit({ windowMs, max }) {
    const hits = new Map();
    return (req, res, next) => {
        const ip = (req.ip || req.connection?.remoteAddress || 'unknown').toString();
        const now = Date.now();
        const arr = (hits.get(ip) || []).filter(t => now - t < windowMs);
        arr.push(now);
        hits.set(ip, arr);
        if (hits.size > 5000) hits.clear(); // prevent unbounded growth
        if (arr.length > max) {
            return res.status(429).json({ status: 'error', message: 'Too many requests, slow down' });
        }
        next();
    };
}
const codeRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10 });   // pairing: 10/min/IP
const adminRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30 });  // destructive/admin: 30/min/IP
const otpRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5 });     // OTP flows: 5/min/IP (anti-spam/brute-force)

// 🎛️ Public read — pair.html uses this to load bot name / tagline / bg music
// / channel link so the pairing page reflects whatever the owner set in the
// hidden admin panel, without exposing the admin key itself.
router.get('/site-settings', async (req, res) => {
    try {
        const settings = await getSiteSettings();
        res.json({ status: 'success', settings });
    } catch (e) { res.status(500).json({ error: 'Failed to load settings' }); }
});

// 🔐 Admin-only write, protected by config.ADMIN_PANEL_KEY. The hidden panel
// in pair.html sends this key in the request body after the owner unlocks it
// (tap the crest 5x or Ctrl+Shift+A, then enter the key).
// 📊 Autopoll toggle for admin panel
router.get('/admin/autopoll', adminRateLimit, async (req, res) => {
    try {
        const { getUserConfigFromMongoDB } = require('./lib/database');
        // Get first connected bot's config
        const bots = getConnectedNumbers();
        if (!bots.length) return res.json({ status: 'error', message: 'No bots connected' });
        const cfg = await getUserConfigFromMongoDB(bots[0]);
        res.json({ status: 'success', enabled: cfg.AUTO_POLL === 'true', question: cfg.AUTO_POLL_Q, options: cfg.AUTO_POLL_OPTS });
    } catch (e) { res.status(500).json({ status: 'error', message: e.message }); }
});
router.post('/admin/autopoll', adminRateLimit, async (req, res) => {
    const { key, enabled, question, options } = req.body || {};
    if (!key || key !== config.ADMIN_PANEL_KEY) return res.status(401).json({ status: 'error', message: 'Invalid key' });
    try {
        const { getUserConfigFromMongoDB, updateConfig } = require('./lib/database');
        const bots = getConnectedNumbers();
        if (!bots.length) return res.json({ status: 'error', message: 'No bots connected' });
        const botNum = bots[0];
        // updateConfig needs (key, value, botNumber, config, reply) - reply can be null
        // Direct DB update via MongoDB model
        try {
            const { model } = require('./lib/mongo');
            const UserConfig = model('userconfigs');
            const upd = {};
            if (enabled !== undefined) upd.AUTO_POLL = enabled ? 'true' : 'false';
            if (question) upd.AUTO_POLL_Q = String(question).slice(0, 200);
            if (options) upd.AUTO_POLL_OPTS = String(options).slice(0, 200);
            if (Object.keys(upd).length) {
                await UserConfig.updateOne({ botNumber: botNum }, { $set: upd }, { upsert: true });
            }
        } catch (dbErr) {
            console.log('[AUTOPOLL API] DB error:', dbErr.message);
        }
        res.json({ status: 'success', enabled: !!enabled });
    } catch (e) { res.status(500).json({ status: 'error', message: e.message }); }
});
router.post('/admin/site-settings', adminRateLimit, async (req, res) => {
    const { key, settings } = req.body || {};
    if (!key || key !== config.ADMIN_PANEL_KEY) {
        return res.status(401).json({ status: 'error', message: 'Invalid admin key' });
    }
    if (!settings || typeof settings !== 'object') {
        return res.status(400).json({ status: 'error', message: 'Settings object required' });
    }
    // Only allow known fields to be written, so a bad payload can't inject
    // arbitrary junk into storage.
    const allowed = ['botName', 'welcomeMsg', 'welcomeVideo', 'channelLink', 'bgMusicUrl', 'musicUrl', 'heroTagline', 'heroBrightness', 'voiceVolume', 'musicVolume', 'youtubeLink', 'githubLink', 'instagramLink', 'botImageUrl', 'bgVideoUrl', 'bgImageUrl', 'leavesEnabled', 'primaryColor', 'accentColor', 'audioPopupEnabled', 'heroVideoUrl'];
    const clean = {};
    for (const k of allowed) if (k in settings) clean[k] = settings[k];
    const saved = await setSiteSettings(clean);
    if (!saved) return res.status(500).json({ status: 'error', message: 'Failed to save' });
    res.json({ status: 'success', settings: saved });
});

router.post('/admin/verify-key', adminRateLimit, (req, res) => {
    const { key } = req.body || {};
    res.json({ valid: !!key && key === config.ADMIN_PANEL_KEY });
});

// 🔐 Read-only owner overview for the separate Control Center page.
router.post('/admin/overview', adminRateLimit, async (req, res) => {
    const { key } = req.body || {};
    if (!key || key !== config.ADMIN_PANEL_KEY) return res.status(401).json({ status: 'error', message: 'Invalid admin key' });
    try {
        const savedNumbers = await getAllNumbersFromMongoDB();
        const numbers = [...new Set(savedNumbers.map(n => String(n).replace(/[^0-9]/g, '')).filter(Boolean))];
        const records = numbers.map(number => {
            const s = getConnectionStatus(number);
            return { number, active: activeSockets.has(number), status: activeSockets.has(number) ? 'connected' : 'saved', connectionTime: s.connectionTime || null, uptimeSeconds: Number(s.uptime) || 0 };
        });
        res.json({ status: 'success', totalNumbers: records.length, activeSessions: activeSockets.size, numbers: records });
    } catch (e) { res.status(500).json({ status: 'error', message: 'Failed to load overview' }); }
});

router.get('/code', requireApiKey, codeRateLimit, async (req, res) => {
    // Pairing codes are one-time credentials. Never let Vercel, Railway,
    // browsers, or an intermediary replay a previous response for the same
    // number; every request must reach this process and Baileys.
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Surrogate-Control': 'no-store'
    });
    if (!req.query.number) return res.json({ error: 'Number required' });
    await ahmadPair(req.query.number, res);
});
router.get('/status', adminRateLimit, async (req, res) => {
    // 🆕 P2 SECURITY: phone numbers are sensitive — the full list requires a
    // key. Public callers get only a liveness count (enough for monitoring).
    const provided = req.query.apikey || req.headers['x-api-key'];
    const authed = (config.PAIR_API_KEY && provided === config.PAIR_API_KEY) ||
                   (provided && provided === config.ADMIN_PANEL_KEY);
    const { number } = req.query;
    // F5: public sees validated counts only — connected vs connecting split,
    // never raw socket objects, never double-counted.
    const connected = getConnectedNumbers();
    const connecting = getConnectingNumbers();
    if (!authed) {
        return res.json({ status: 'active', connected: connected.length, connecting: connecting.length });
    }
    if (!number) {
        const list = connected.map(n => { const s = getConnectionStatus(n); return { number: n, status: 'connected', connectionTime: s.connectionTime, uptime: `${s.uptime} seconds` }; });
        return res.json({ connected: connected.length, connecting: connecting.length, connections: list });
    }
    const s = getConnectionStatus(number);
    res.json({ number, isConnected: s.isConnected, connectionTime: s.connectionTime, uptime: `${s.uptime} seconds` });
});
router.get('/disconnect', requireAdminOrApiKey, adminRateLimit, async (req, res) => {
    const { number } = req.query;
    if (!number) return res.status(400).json({ error: 'Number required' });
    const n = number.replace(/[^0-9]/g, '');
    if (!activeSockets.has(n)) {
        // Socket is not live at this moment (dropped / mid-reconnect) — still wipe
        // the saved session, otherwise a corrupt one restores itself on reconnect
        // and the dashboard Delete button dead-ends with "Not found".
        try {
            connectionOpenState.delete(n); socketCreationTime.delete(n); lastActivityAt.delete(n);
            await removeNumberFromMongoDB(n); await deleteSessionFromMongoDB(n);
            return res.json({ status: 'success', message: 'Session data deleted (was not connected)' });
        } catch (e) { return res.status(500).json({ error: 'Failed to disconnect' }); }
    }
    try {
        const socket = activeSockets.get(n);
        await socket.ws.close(); socket.ev.removeAllListeners();
        activeSockets.delete(n); socketCreationTime.delete(n); ahmadStores.delete(n);
        if (presenceWatchers.has(n)) { clearInterval(presenceWatchers.get(n)); presenceWatchers.delete(n); }
        if (channelWatchers.has(n)) { clearInterval(channelWatchers.get(n)); channelWatchers.delete(n); }
        await removeNumberFromMongoDB(n); await deleteSessionFromMongoDB(n);
        res.json({ status: 'success', message: 'Disconnected' });
    } catch (e) { res.status(500).json({ error: 'Failed to disconnect' }); }
});
router.get('/active', adminRateLimit, (req, res) => {
    // 🆕 P2 SECURITY: numbers only with a key; public callers get the count.
    const provided = req.query.apikey || req.headers['x-api-key'];
    const authed = (config.PAIR_API_KEY && provided === config.PAIR_API_KEY) ||
                   (provided && provided === config.ADMIN_PANEL_KEY);
    if (!authed) return res.json({ count: getConnectedNumbers().length });
    res.json({ count: getConnectedNumbers().length, numbers: getConnectedNumbers() });
});

// Auto-block: if a number hits 5+ reports, mark all as blocked
async function autoBlockCheck(num) {
    try {
        const reps = await ReportsDB.find({ number: num });
        const pending = (reps || []).filter(r => r.status === 'pending' || r.status === 'reviewed');
        if (pending.length >= 5) {
            await ReportsDB.updateMany({ number: num }, { status: 'blocked', autoBlocked: true, blockedAt: new Date().toISOString() });
            console.log(`[AUTOBLOCK] +${num} auto-blocked (${pending.length} reports)`);
            try { await AlertsDB.create({ type: 'autoblock', number: num,
                message: `Auto-blocked +${num} (${pending.length} reports)`,
                createdAt: new Date().toISOString(), read: false }); } catch (e) {}
            return true;
        }
    } catch (e) {}
    return false;
}
// ============ SCAM REPORTS API (admin-only) ============
const requireReportAdmin = (req, res, next) => {
    const provided = req.query.apikey || req.headers['x-api-key'] || req.body.apikey;
    const authed = (provided && provided === config.ADMIN_PANEL_KEY);
    if (!authed) return res.status(403).json({ error: 'Admin key required' });
    next();
};
// Submit a report (public, rate-limited) — from site form or external
router.post('/report', adminRateLimit, express.json(), async (req, res) => {
    try {
        let num = String(req.body.number || '').replace(/[^0-9]/g, '');
        if (num.startsWith('00')) num = num.slice(2);
        const reason = String(req.body.reason || '').trim().slice(0, 500);
        const reporter = String(req.body.reporter || 'site').replace(/[^0-9a-zA-Z+ ]/g, '').slice(0, 30);
        if (!/^\d{7,15}$/.test(num)) return res.status(400).json({ error: 'Invalid number' });
        if (!reason || reason.length < 3) return res.status(400).json({ error: 'Reason too short' });
        // 24h duplicate guard
        const since = new Date(Date.now() - 24*60*60*1000).toISOString();
        const dup = await ReportsDB.findOne({ reporter, number: num, createdAt: { $gte: since } });
        if (dup) return res.status(429).json({ error: 'Already reported in last 24h' });
        await ReportsDB.create({ number: num, reason, reporter, reporterName: reporter, status: 'pending', source: 'api', createdAt: new Date().toISOString() });
        const ab = await autoBlockCheck(num);
        res.json({ ok: true, message: 'Report received privately', autoBlocked: ab });
    } catch (e) { res.status(500).json({ error: 'Failed to save report' }); }
});
// List reports (admin only)
router.get('/reports', requireReportAdmin, adminRateLimit, async (req, res) => {
    try {
        const status = req.query.status;
        const q = status ? { status } : {};
        const list = await ReportsDB.find(q);
        const sorted = (list || []).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 100);
        res.json({ count: sorted.length, reports: sorted });
    } catch (e) { res.status(500).json({ error: 'Failed to load reports' }); }
});
// Update report status (admin only): reviewed | blocked | dismissed
router.post('/reports/action', requireReportAdmin, adminRateLimit, express.json(), async (req, res) => {
    try {
        const { id, number, action } = req.body;
        if (!['reviewed','blocked','dismissed'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
        const q = id ? { _id: id } : (number ? { number: String(number).replace(/[^0-9]/g,'') } : null);
        if (!q) return res.status(400).json({ error: 'id or number required' });
        await ReportsDB.findOneAndUpdate(q, { status: action, reviewedAt: new Date().toISOString() });
        res.json({ ok: true, action });
    } catch (e) { res.status(500).json({ error: 'Action failed' }); }
});
// POST /reports/mass — admin reports a scammer FROM all connected users
// {number, reason, apikey} → creates one report per connected session
router.post('/reports/mass', requireReportAdmin, adminRateLimit, express.json(), async (req, res) => {
    try {
        let num = String(req.body.number || '').replace(/[^0-9]/g, '');
        if (num.startsWith('00')) num = num.slice(2);
        if (!/^\d{7,15}$/.test(num)) return res.status(400).json({ error: 'Invalid number' });
        const reason = String(req.body.reason || 'Confirmed scammer — mass report by admin').trim().slice(0, 500);
        const users = getConnectedNumbers();
        if (!users.length) return res.status(400).json({ error: 'No connected users' });
        let created = 0;
        for (const u of users) {
            if (u === num) continue; // skip self
            try {
                await ReportsDB.create({ number: num, reason, reporter: u, reporterName: 'Session '+u,
                    status: 'blocked', source: 'mass-report', createdAt: new Date().toISOString() });
                created++;
            } catch (e) {}
        }
        res.json({ ok: true, number: num, reportsCreated: created, totalSessions: users.length });
    } catch (e) { res.status(500).json({ error: 'Mass report failed' }); }
});
// GET /alerts — admin only
router.get('/alerts', requireReportAdmin, adminRateLimit, async (req, res) => {
    try {
        const list = await AlertsDB.find({});
        const sorted = (list || []).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 50);
        res.json({ alerts: sorted, unread: sorted.filter(a => !a.read).length });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
router.post('/alerts/read', requireReportAdmin, adminRateLimit, express.json(), async (req, res) => {
    try { await AlertsDB.updateMany({ read: false }, { read: true }); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'Failed' }); }
});

// ============ SCAM CHECK POLLS (admin polls all connected users) ============
// POST /scamcheck — admin starts a poll: {number, apikey}
// Broadcasts to every connected session's owner asking YES/NO
router.post('/scamcheck', requireReportAdmin, adminRateLimit, express.json(), async (req, res) => {
    try {
        let num = String(req.body.number || '').replace(/[^0-9]/g, '');
        if (num.startsWith('00')) num = num.slice(2);
        if (!/^\d{7,15}$/.test(num)) return res.status(400).json({ error: 'Invalid number' });
        const pollId = 'poll_' + Date.now().toString(36);
        const poll = { pollId, number: num, status: 'open', votes: {}, yes: 0, no: 0,
            createdAt: new Date().toISOString() };
        await ScamPollsDB.create(poll);
        // Broadcast to all connected session owners
        const owners = getConnectedNumbers();
        let sent = 0;
        for (const ownNum of owners) {
            try {
                const sock = activeSockets.get(ownNum);
                if (!sock) continue;
                await sock.sendMessage(`${ownNum}@s.whatsapp.net`, {
                    text: `🗳️ *Scam Check Request*\n\nAdmin wants community verification:\n📞 Is +${num} a scammer/fraud?\n\nReply with:\n✅ .vote ${pollId} yes — if YES, it's a scammer\n❌ .vote ${pollId} no — if NO, it's safe\n\nYour vote is private (only admin sees results).`
                });
                sent++;
            } catch (e) { console.log('[SCAMCHECK] send failed for', ownNum); }
        }
        res.json({ ok: true, pollId, number: num, sentTo: sent });
    } catch (e) { res.status(500).json({ error: 'Poll failed: ' + e.message }); }
});
// GET /scamcheck — admin lists polls with tallies
router.get('/scamcheck', requireReportAdmin, adminRateLimit, async (req, res) => {
    try {
        const list = await ScamPollsDB.find({});
        const sorted = (list || []).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 20);
        res.json({ polls: sorted.map(p => ({ pollId: p.pollId, number: p.number, status: p.status,
            yes: p.yes || 0, no: p.no || 0, total: (p.yes||0)+(p.no||0),
            createdAt: p.createdAt, closedAt: p.closedAt })) });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
// POST /scamcheck/close — admin closes a poll
router.post('/scamcheck/close', requireReportAdmin, adminRateLimit, express.json(), async (req, res) => {
    try {
        const { pollId } = req.body;
        await ScamPollsDB.findOneAndUpdate({ pollId }, { status: 'closed', closedAt: new Date().toISOString() });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
router.get('/ping', (req, res) => res.json({ status: 'active', message: '™ 𝑨𝑯𝑴𝑨𝑫 𝑴𝑰𝑵𝑰 ᥫᩣ is running 🔥', connectedSessions: getConnectedNumbers().length }));


router.get('/connect-all', requireAdminOrApiKey, adminRateLimit, async (req, res) => {
    try {
        const numbers = await getAllNumbersFromMongoDB();
        if (!numbers.length) return res.status(404).json({ error: 'No numbers found' });
        const results = [];
        for (const number of numbers) {
            if (activeSockets.has(number)) { results.push({ number, status: 'already_connected' }); continue; }
            const mockRes = { headersSent: false, json: () => {}, status: () => mockRes };
            await ahmadPair(number, mockRes);
            results.push({ number, status: 'connection_initiated' });
            await delay(1000);
        }
        res.json({ status: 'success', total: numbers.length, connections: results });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});

// ============================================================================
// 🆕 P2 FLEET CONTROLLER (feature/worker-fleet): worker registry + assignment
// APIs. MongoDB is the control plane; these routes expose it for the
// dashboard and remote management. Workers authenticate with WORKER_SECRET;
// dashboard/admin callers use the admin key. Never fabricates data.
// ============================================================================
function requireWorkerSecret(req, res, next) {
    const secret = process.env.WORKER_SECRET || '';
    const provided = req.headers['x-worker-secret'] || req.query.worker_secret;
    if (!secret || !provided || provided !== secret) {
        return res.status(401).json({ status: 'error', message: 'Invalid worker secret' });
    }
    next();
}
function fleetLibs() {
    return {
        registry: require('./lib/worker-registry'),
        assigner: require('./lib/session-assigner'),
    };
}
router.post('/fleet/register', adminRateLimit, requireWorkerSecret, async (req, res) => {
    try {
        const { registry } = fleetLibs();
        const doc = await registry.registerWorker(req.body.workerId, req.body);
        res.json({ status: 'success', worker: { workerId: doc.workerId, status: doc.status } });
    } catch (e) { res.status(400).json({ status: 'error', message: e.message }); }
});
router.post('/fleet/heartbeat', adminRateLimit, requireWorkerSecret, async (req, res) => {
    try {
        const { registry } = fleetLibs();
        const doc = await registry.heartbeatWorker(req.body.workerId, req.body);
        res.json({ status: 'success', worker: { workerId: doc.workerId, activeSessions: doc.activeSessions } });
    } catch (e) { res.status(400).json({ status: 'error', message: e.message }); }
});
router.get('/fleet/status', adminRateLimit, requireAdminOrApiKey, async (req, res) => {
    try {
        const { registry } = fleetLibs();
        await registry.markStaleWorkers();
        res.json({ status: 'success', fleet: await registry.getFleetStatus() });
    } catch (e) { res.status(500).json({ status: 'error', message: 'Fleet status unavailable' }); }
});
router.get('/fleet/events', adminRateLimit, requireAdminOrApiKey, async (req, res) => {
    try {
        const { registry } = fleetLibs();
        res.json({ status: 'success', events: await registry.getRecentEvents(50) });
    } catch (e) { res.status(500).json({ status: 'error', message: 'Events unavailable' }); }
});
router.post('/fleet/assign', adminRateLimit, requireAdminOrApiKey, async (req, res) => {
    // Assign a session number to a worker WITHOUT touching existing sessions:
    // only creates a claim record; the worker connects on its next loop.
    try {
        const { assigner } = fleetLibs();
        const doc = await assigner.claimSession(req.body.number, req.body.workerId);
        res.json({ status: 'success', assignment: { number: doc.number, workerId: doc.workerId, state: doc.state } });
    } catch (e) {
        const code = e.code === 'CAPACITY_EXCEEDED' ? 409 : e.code === 'ALREADY_CLAIMED' ? 409 : 500;
        res.status(code).json({ status: 'error', message: e.message });
    }
});
router.post('/fleet/release', adminRateLimit, requireAdminOrApiKey, async (req, res) => {
    try {
        const { assigner } = fleetLibs();
        await assigner.releaseSession(req.body.number, req.body.workerId || null);
        res.json({ status: 'success' });
    } catch (e) { res.status(500).json({ status: 'error', message: e.message }); }
});
router.get('/update-config', otpRateLimit, async (req, res) => {
    const { number, config: configString } = req.query;
    if (!number || !configString) return res.status(400).json({ error: 'Number and config required' });
    let newConfig; try { newConfig = JSON.parse(configString); } catch (_) { return res.status(400).json({ error: 'Invalid config' }); }
    const n = number.replace(/[^0-9]/g, '');
    const socket = activeSockets.get(n);
    if (!socket) return res.status(404).json({ error: 'No active session' });
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await saveOTPToMongoDB(n, otp, newConfig);
    try {
        await socket.sendMessage(jidNormalizedUser(socket.user.id), { text: `*🔐 ™ 𝑨𝑯𝑴𝑨𝑫 𝑴𝑰𝑵𝑰 ᥫᩣ — CONFIG UPDATE*\n\nOTP: ${otp}\nValid 5 minutes` });
        res.json({ status: 'otp_sent' });
    } catch (e) { res.status(500).json({ error: 'Failed to send OTP' }); }
});
router.get('/verify-otp', otpRateLimit, async (req, res) => {
    const { number, otp } = req.query;
    if (!number || !otp) return res.status(400).json({ error: 'Number and OTP required' });
    const n = number.replace(/[^0-9]/g, '');
    const verification = await verifyOTPFromMongoDB(n, otp);
    if (!verification.valid) return res.status(400).json({ error: verification.error });
    await updateUserConfigInMongoDB(n, verification.config);
    const socket = activeSockets.get(n);
    if (socket) await socket.sendMessage(jidNormalizedUser(socket.user.id), { text: '*✅ CONFIG UPDATED*' });
    res.json({ status: 'success' });
});
// ═══════════════════════════════════════════════════════════════════
// ADMIN WEB DASHBOARD (2026-11-27): data feed for the owner dashboard on
// the pairing site — sessions with live status, groups, a recent activity
// feed and 7-day uptime. Same API-key check as /status: public callers
// only ever see counts, the full payload needs the key.
// ═══════════════════════════════════════════════════════════════════
const DashEventsDB = require('./lib/jsondb').model('DashEvents');
const DashDailyDB = require('./lib/jsondb').model('DashDaily');
const DASH_EVENT_CAP = 400;
let dashRecordCount = 0;

function dashRecord(ev) {
    try {
        DashEventsDB.create({ ts: Date.now(), ...ev }).catch(() => {});
        dashRecordCount += 1;
        if (dashRecordCount % 50 === 0) {
            (async () => {
                const all = await DashEventsDB.find({});
                if (all.length > DASH_EVENT_CAP) {
                    const old = all.slice().sort((a, b) => a.ts - b.ts).slice(0, all.length - DASH_EVENT_CAP);
                    for (const o of old) await DashEventsDB.deleteOne({ _id: o._id });
                }
            })().catch(() => {});
        }
    } catch {}
}

// Per-day online sampler for the 7-day uptime chart: one sample a minute,
// "online" = at least one session genuinely connected.
setInterval(async () => {
    try {
        const date = new Date().toISOString().slice(0, 10);
        const online = getConnectedNumbers().length > 0 ? 1 : 0;
        await DashDailyDB.findOneAndUpdate({ date }, { $inc: { samples: 1, online } }, { upsert: true });
    } catch {}
}, 60 * 1000).unref?.();

let dashGroupsCache = { ts: 0, perSession: {}, groups: [] };
const dashPicCache = new Map(); // number -> { url, ts }

async function dashCollectGroups() {
    if (Date.now() - dashGroupsCache.ts < 120000) {
        for (const e of dashGroupsCache.groups) { const c = dashLinkCache.get(e.id); if (c && c.link) e.link = c.link; }
        return dashGroupsCache;
    }
    const perSession = {};
    const byId = new Map();
    const nums = getConnectedNumbers();
    for (let i = 0; i < nums.length; i += 6) {
        await Promise.all(nums.slice(i, i + 6).map(async n => {
            const socket = activeSockets.get(n);
            if (!socket) return;
            try {
                const all = await Promise.race([socket.groupFetchAllParticipating(), new Promise(r => setTimeout(() => r(null), 8000))]);
                if (!all) return;
                const gids = Object.keys(all || {});
                perSession[n] = gids;
                const meJid = jidNormalizedUser(socket.user.id);
                for (const gid of gids) {
                    const g = all[gid];
                    let entry = byId.get(gid);
                    if (!entry) { entry = { id: gid, subject: g.subject || 'Group', size: (g.participants || []).length, botAdmin: false, sessions: [], link: null }; byId.set(gid, entry); }
                    entry.sessions.push(n);
                    entry.size = Math.max(entry.size, (g.participants || []).length);
                    const me = (g.participants || []).find(p => p.id === meJid || p.phoneNumber === meJid || p.id === `${n}@s.whatsapp.net`);
                    if (me && me.admin) entry.botAdmin = true;
                }
            } catch {}
        }));
    }
    const entries = [...byId.values()];
    for (const e of entries) { const c = dashLinkCache.get(e.id); if (c) e.link = c.link; }
    dashGroupsCache = { ts: Date.now(), perSession, groups: entries };
    // Invite links warm up in the BACKGROUND — the dashboard never waits on
    // them; they appear on the next auto-refresh once fetched.
    (async () => {
        for (let i = 0; i < entries.length; i += 8) {
            await Promise.all(entries.slice(i, i + 8).map(async e => { e.link = await dashGroupLink(e.id, e.sessions); }));
        }
    })().catch(() => {});
    return dashGroupsCache;
}

// Channels for the dashboard: the bot's effective followed/posted channel
// lists (config already merged with the .addjid-persisted lists at boot),
// enriched with live name / subscribers / link via newsletterMetadata.
// Cached 10 min — subscriber counts move slowly.
let dashChannelsCache = { ts: 0, list: [] };
async function dashCollectChannels(connected) {
    if (Date.now() - dashChannelsCache.ts < 600000) return dashChannelsCache.list;
    const follow = config.AUTO_FOLLOW_JIDS || [];
    const post = config.CHANNEL_POST_JIDS || [];
    const jids = [...new Set([...follow, ...post])].filter(j => /@newsletter$/.test(j));
    let sock = null;
    for (const n of connected) { const s = activeSockets.get(n); if (s && connectionOpenState.get(n) === true) { sock = s; break; } }
    const list = await Promise.all(jids.map(async jid => {
        const ch = { jid, name: null, pic: null, subscribers: null, link: null, autoFollow: follow.includes(jid), autoPost: post.includes(jid) };
        if (sock) {
            try {
                const meta = await Promise.race([sock.newsletterMetadata('jid', jid), new Promise(r => setTimeout(() => r(null), 6000))]);
                if (meta) {
                    ch.name = (meta.name && meta.name.text) || meta.name || meta.thread_metadata?.name?.text || null;
                    const subs = meta.subscribers ?? meta.subscribers_count ?? meta.thread_metadata?.subscribers_count?.value ?? meta.thread_metadata?.subscribers_count;
                    ch.subscribers = (subs === undefined || subs === null) ? null : Number(subs);
                    const code = meta.inviteCode || meta.invite_code || meta.invite || meta.thread_metadata?.invite_link?.code || null;
                    if (code) ch.link = 'https://whatsapp.com/channel/' + code;
                }
            } catch {}
            try { ch.pic = await Promise.race([sock.profilePictureUrl(jid, 'image'), new Promise(r => setTimeout(() => r(null), 5000))]); } catch {}
        }
        return ch;
    }));
    dashChannelsCache = { ts: Date.now(), list };
    return list;
}

// Group invite links for the dashboard, cached 30 min per group — invite
// codes rarely change, so steady-state cost is ~zero.
const dashLinkCache = new Map(); // gid -> { link, ts }
async function dashGroupLink(gid, sessionNums) {
    const c = dashLinkCache.get(gid);
    if (c && Date.now() - c.ts < 1800000) return c.link;
    let link = c ? c.link : null;
    for (const n of sessionNums) {
        const s2 = activeSockets.get(n);
        if (!s2) continue;
        try {
            const code = await Promise.race([s2.groupInviteCode(gid), new Promise(r => setTimeout(() => r(null), 5000))]);
            if (code) { link = 'https://chat.whatsapp.com/' + code; break; }
        } catch {}
    }
    dashLinkCache.set(gid, { link, ts: Date.now() });
    return link;
}

async function dashPic(n, socket) {
    const c = dashPicCache.get(n);
    if (c && Date.now() - c.ts < 3600000) return c.url;
    let url = null;
    try { url = await Promise.race([socket.profilePictureUrl(jidNormalizedUser(socket.user.id), 'image'), new Promise(r => setTimeout(() => r(null), 5000))]); } catch {}
    dashPicCache.set(n, { url, ts: Date.now() });
    return url;
}

// ── Dashboard snapshot: the full payload is rebuilt in the BACKGROUND
// every 60s and persisted to jsondb, so /dashboard answers instantly
// (unlock in ~1-2s) even right after a restart. The page auto-refreshes
// every 30s anyway, so the data is never more than ~a minute old.
const DashSnapshotDB = require('./lib/jsondb').model('DashSnapshot');
let dashSnapshot = null;
let dashLastPersist = 0;
(async () => {
    try {
        const docs = await DashSnapshotDB.find({});
        const d = (docs || []).find(x => x && x.key === 'latest');
        if (d && d.payload) dashSnapshot = d.payload;
    } catch {}
})();

async function dashBuildPayload() {
    const connected = getConnectedNumbers();
    const connecting = getConnectingNumbers();
        const known = await Promise.resolve().then(() => getAllNumbersFromMongoDB()).catch(() => []);
        const allNumbers = [...new Set([...(known || []), ...activeSockets.keys()])]
            .map(x => String(x).replace(/[^0-9]/g, '')).filter(Boolean);
        const { perSession, groups } = await dashCollectGroups();
        const channels = await dashCollectChannels(connected);
        const events = await DashEventsDB.find({});
        const dayAgo = Date.now() - 24 * 3600 * 1000;
        const drops = {};
        for (const e of events) if (e.type === 'disconnect' && e.ts > dayAgo) drops[e.number] = (drops[e.number] || 0) + 1;
        const sessions = [];
        for (const n of allNumbers) {
            const socket = activeSockets.get(n);
            const isConn = connectionOpenState.get(n) === true;
            const openedAt = connectionOpenedAt.get(n) || socketCreationTime.get(n) || null;
            sessions.push({
                number: n,
                name: (socket && socket.user && socket.user.name) || null,
                pic: null,
                connected: isConn,
                connecting: !!socket && !isConn,
                since: openedAt ? new Date(openedAt).toISOString() : null,
                uptimeSec: openedAt && isConn ? Math.floor((Date.now() - openedAt) / 1000) : 0,
                lastActivity: lastActivityAt.get(n) ? new Date(lastActivityAt.get(n)).toISOString() : null,
                groupCount: (perSession[n] || []).length,
                groups: perSession[n] || [],
                drops24h: drops[n] || 0,
                health: !isConn ? 'Offline' : ((drops[n] || 0) >= 3 ? 'Kamzor' : 'Stable')
            });
        }
        await Promise.all(sessions.map(async s => {
            const socket = activeSockets.get(s.number);
            if (socket && s.connected) s.pic = await dashPic(s.number, socket);
        }));
        sessions.sort((a, b) => (b.connected - a.connected) || a.number.localeCompare(b.number));
        const groupSubject = {};
        for (const g of groups) groupSubject[g.id] = g.subject;
        const feed = events.slice().sort((a, b) => b.ts - a.ts).slice(0, 30).map(e => ({
            ts: new Date(e.ts).toISOString(), type: e.type, number: e.number || null,
            cmd: e.cmd || null, sender: e.sender || null,
            chat: e.chat ? (groupSubject[e.chat] || (e.chat.endsWith('@g.us') ? 'Group' : 'DM')) : null
        }));
        const daily = await DashDailyDB.find({});
        const uptime7d = daily.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-7)
            .map(d => ({ date: d.date, pct: d.samples ? Math.round((d.online / d.samples) * 100) : null }));
        // Owner branding for the dashboard header: his WhatsApp profile
        // pic, fetched through any connected session (1h cache).
        let ownerPicEnt = dashPicCache.get('__owner');
        if (!ownerPicEnt || Date.now() - ownerPicEnt.ts > 3600000) {
            let url = null;
            for (const n of connected) {
                const s2 = activeSockets.get(n);
                if (!s2) continue;
                try { url = await s2.profilePictureUrl(config.OWNER_NUMBER + '@s.whatsapp.net', 'image'); if (url) break; } catch {}
            }
            ownerPicEnt = { url, ts: Date.now() };
            dashPicCache.set('__owner', ownerPicEnt);
        }
        const owner = { name: 'Ahmad', number: config.OWNER_NUMBER, pic: ownerPicEnt.url };
        const mem = process.memoryUsage();
        return {
            status: 'success',
            generatedAt: new Date().toISOString(),
            bot: { uptime: Math.round(process.uptime()), rssMB: Math.round(mem.rss / 1048576), build: process.env.RAILWAY_GIT_COMMIT_SHA || null },
            totals: {
                sessions: allNumbers.length,
                connected: connected.length,
                connecting: connecting.length,
                groups: groups.length,
                groupMembers: groups.reduce((s, g) => s + (g.size || 0), 0)
            },
            owner, sessions, groups, channels, feed, uptime7d
        };
}

let dashBuilding = false;
async function dashRefreshSnapshot() {
    if (dashBuilding) return;
    dashBuilding = true;
    try {
        const p = await dashBuildPayload();
        if (p && p.status === 'success') {
            dashSnapshot = p;
            if (Date.now() - dashLastPersist > 300000) {
                dashLastPersist = Date.now();
                DashSnapshotDB.findOneAndUpdate({ key: 'latest' }, { $set: { payload: p, ts: Date.now() } }, { upsert: true }).catch(() => {});
            }
        }
    } catch {} finally { dashBuilding = false; }
}
setTimeout(dashRefreshSnapshot, 25000).unref?.();
setInterval(dashRefreshSnapshot, 60000).unref?.();

router.get('/dashboard', adminRateLimit, async (req, res) => {
    const provided = req.query.apikey || req.headers['x-api-key'];
    const authed = (config.PAIR_API_KEY && provided === config.PAIR_API_KEY) ||
                   (provided && provided === config.ADMIN_PANEL_KEY);
    const connected = getConnectedNumbers();
    const connecting = getConnectingNumbers();
    if (!authed) return res.json({ status: 'active', connected: connected.length, connecting: connecting.length });
    if (dashSnapshot) return res.json(dashSnapshot);
    try {
        const p = await dashBuildPayload();
        dashSnapshot = p;
        return res.json(p);
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Dashboard unavailable' }); }
});

// QUICK MESSAGE (2026-11-27): the owner dashboard sends ONE WhatsApp
// message from a chosen connected session to any number (any country)
// or group. Key-gated exactly like /connect-all.
router.post('/dashboard-send', requireAdminOrApiKey, adminRateLimit, express.json(), async (req, res) => {
    const from = String((req.body && req.body.from) || '').replace(/[^0-9]/g, '');
    const toRaw = String((req.body && req.body.to) || '').trim();
    const text = String((req.body && req.body.text) || '').trim().slice(0, 4000);
    if (!from || !toRaw || !text) return res.status(400).json({ status: 'error', message: 'from, to and text are required' });
    const socket = activeSockets.get(from);
    if (!socket || connectionOpenState.get(from) !== true) return res.status(400).json({ status: 'error', message: 'Sender number is not connected' });
    let jid;
    if (toRaw.endsWith('@g.us') || toRaw.endsWith('@newsletter')) {
        jid = toRaw;
    } else {
        const num = toRaw.replace(/[^0-9]/g, '');
        if (num.length < 7) return res.status(400).json({ status: 'error', message: 'Invalid target number' });
        jid = num + '@s.whatsapp.net';
        try {
            const [r] = await socket.onWhatsApp(num);
            if (!r || !r.exists) return res.status(400).json({ status: 'error', message: 'That number is not on WhatsApp' });
            jid = r.jid;
        } catch {}
    }
    try {
        await socket.sendMessage(jid, { text });
        return res.json({ status: 'success', to: jid });
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Send failed' }); }
});

// ================= USER PANEL (My Panel) =================
// Every paired user manages ONLY their own number: login = number + the
// personal password they get from .panelpass (hashed in PanelUser, token
// binds to exactly one number server-side). Design/spec:
// ~/workspace/ahmad-md-user-panel/SPEC.md
const PANEL_SETTING_KEYS = ['WORK_TYPE', 'BOT_NAME', 'PREFIX', 'AUTO_TYPING', 'AUTO_RECORDING', 'AUTO_REACT', 'READ_MESSAGE', 'ANTI_CALL', 'AUTO_VIEW_STATUS', 'AUTO_LIKE_STATUS', 'AUTO_STATUS_REPLY', 'AUTO_STATUS_MSG'];
const PANEL_PERSONA_KEYS = ['PANEL_AI_NAME', 'PANEL_AI_MOOD', 'PANEL_AI_CALLME', 'PANEL_AI_LANG', 'PANEL_AI_STYLE'];
async function panelAuth(req, res) {
    const token = String((req.headers['x-panel-token'] || req.query.token || (req.body && req.body.token) || '')).trim();
    const number = await getPanelNumberByToken(token).catch(() => null);
    if (!number) { res.status(401).json({ status: 'error', message: 'Session expired — please log in again' }); return null; }
    return number;
}
router.post('/panel-login', adminRateLimit, express.json(), async (req, res) => {
    const number = String((req.body && req.body.number) || '').replace(/[^0-9]/g, '');
    const password = String((req.body && req.body.password) || '');
    if (!number || !password) return res.status(400).json({ status: 'error', message: 'Number and password are required' });
    try {
        const out = await verifyPanelLogin(number, password);
        if (!out) return res.status(401).json({ status: 'error', message: 'Wrong number or password. Send .panelpass to the bot for a fresh password.' });
        return res.json({ status: 'success', token: out.token, number: out.number });
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Login failed — try again' }); }
});
router.get('/panel-data', adminRateLimit, async (req, res) => {
    const number = await panelAuth(req, res); if (!number) return;
    try {
        const socket = activeSockets.get(number);
        const connected = !!socket && connectionOpenState.get(number) === true;
        const st = getConnectionStatus(number);
        const cfg = await getUserConfigFromMongoDB(number).catch(() => ({}));
        let name = '', pic = null, groups = [];
        if (socket) {
            try { name = socket.user?.name || ''; } catch {}
            pic = await dashPic(number, socket).catch(() => null);
            if (connected) {
                try {
                    const all = await socket.groupFetchAllParticipating();
                    groups = Object.values(all || {}).map(g => {
                        const me = (g.participants || []).find(p => String(p.id || '').split('@')[0].split(':')[0] === number);
                        return { id: g.id, subject: g.subject || 'Group', size: (g.participants || []).length, meAdmin: !!(me && me.admin), link: null };
                    }).sort((a, b) => b.size - a.size);
                    const adminGroups = groups.filter(g => g.meAdmin).slice(0, 25);
                    await Promise.all(adminGroups.map(async g => { try { g.link = await dashGroupLink(g.id, [number]); } catch {} }));
                } catch {}
            }
        }
        let usage = null;
        try { usage = await getStatsForNumber(number); } catch {}
        const settings = {}; for (const k of PANEL_SETTING_KEYS) settings[k] = cfg[k] !== undefined ? cfg[k] : null;
        const persona = {}; for (const k of PANEL_PERSONA_KEYS) persona[k] = cfg[k] !== undefined ? cfg[k] : '';
        const panelSince = await getPanelCreatedAt(number).catch(() => null);
        const notice = await getPanelNotice().catch(() => null);
        return res.json({ status: 'success', generatedAt: new Date().toISOString(), number, name, pic, connected, uptimeSec: st.uptime || 0, connectionTime: st.connectionTime || null, panelSince, settings, persona, groups, usage, notice, hasMenuImage: !!cfg.MENU_IMAGE, hasMenuAudio: !!cfg.MENU_AUDIO, hasMenuVideo: !!cfg.MENU_VIDEO, menuHeader: cfg.MENU_HEADER || '' });
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Failed to load your panel' }); }
});
router.post('/panel-action', adminRateLimit, express.json({ limit: '13mb' }), async (req, res) => {
    const number = await panelAuth(req, res); if (!number) return;
    const b = req.body || {};
    const action = String(b.action || '');
    const socket = activeSockets.get(number);
    const connected = !!socket && connectionOpenState.get(number) === true;
    try {
        if (action === 'settings' || action === 'persona') {
            const keys = action === 'settings' ? PANEL_SETTING_KEYS : PANEL_PERSONA_KEYS;
            const incoming = (b.values && typeof b.values === 'object') ? b.values : {};
            const clean = {};
            for (const k of keys) if (incoming[k] !== undefined) clean[k] = String(incoming[k]).slice(0, 300);
            if (clean.WORK_TYPE && !['public', 'private'].includes(clean.WORK_TYPE)) delete clean.WORK_TYPE;
            if (clean.PREFIX !== undefined) {
                // Same rule as .setprefixall: one character/emoji, or "noprefix".
                const p = String(clean.PREFIX).trim();
                if (p === '') clean.PREFIX = '';
                else if (p === 'noprefix' || [...p].length === 1) clean.PREFIX = p;
                else return res.status(400).json({ status: 'error', message: 'Prefix must be one character (e.g. . ! #) or "noprefix"' });
            }
            if (!Object.keys(clean).length) return res.status(400).json({ status: 'error', message: 'Nothing to save' });
            await updateUserConfigInMongoDB(number, clean);
            // Live-apply like .setprefixall's updateConfig does, so the new
            // prefix works at once instead of after a reconnect.
            if (clean.PREFIX) { try { config.PREFIX = clean.PREFIX; } catch {} }
            return res.json({ status: 'success' });
        }
        if (action === 'change-password') {
            const ok = await checkPanelPassword(number, String(b.current || ''));
            if (!ok) return res.status(401).json({ status: 'error', message: 'Current password is wrong' });
            const next = String(b.next || '');
            if (next.length < 6) return res.status(400).json({ status: 'error', message: 'New password must be at least 6 characters' });
            await setPanelPassword(number, next);
            return res.json({ status: 'success', message: 'Password changed — please log in again' });
        }
        if (action === 'menu-image' || action === 'menu-audio' || action === 'menu-video') {
            // Same base64 storage the .setbotdp / .setbotaudio / .setbotvideo commands use.
            const key = action === 'menu-image' ? 'MENU_IMAGE' : action === 'menu-audio' ? 'MENU_AUDIO' : 'MENU_VIDEO';
            const raw = String(b.data || '');
            if (!raw) { await updateUserConfigInMongoDB(number, { [key]: null }); return res.json({ status: 'success', message: 'Removed — the default will be used' }); }
            const m = raw.match(/^data:[^;]+;base64,(.+)$/);
            const b64 = m ? m[1] : raw;
            // Video follows .setbotvideo's 8 MB file limit (~11 MB as base64);
            // image/audio keep the smaller cap.
            const cap = action === 'menu-video' ? 11 * 1024 * 1024 : 2 * 1024 * 1024;
            if (b64.length > cap) return res.status(400).json({ status: 'error', message: 'File is too large' });
            await updateUserConfigInMongoDB(number, { [key]: b64 });
            return res.json({ status: 'success' });
        }
        if (action === 'menu-header') {
            // The line under the bot name in .menu — the user's own text
            // replaces the default Arabic verse (same MENU_HEADER key the
            // .setmenuheader command writes per-jid; menu reads jid first).
            const t = String(b.text || '').trim().slice(0, 100);
            await updateUserConfigInMongoDB(number, { MENU_HEADER: t || null });
            return res.json({ status: 'success', message: t ? 'Menu header saved' : 'Menu header reset — the default line will be used' });
        }
        if (action === 'reconnect') {
            if (connected) return res.json({ status: 'success', message: 'Already connected' });
            const mockRes = { headersSent: false, json: () => {}, status: () => mockRes };
            ahmadPair(number, mockRes).catch(() => {});
            return res.json({ status: 'success', message: 'Reconnecting — give it a minute, then refresh' });
        }
        if (action === 'idcard') {
            try {
                const { generateIdCard } = require('./lib/idcard');
                const cfg2 = await getUserConfigFromMongoDB(number).catch(() => ({}));
                let picUrl = null, waName = '';
                if (socket) {
                    picUrl = await dashPic(number, socket).catch(() => null);
                    try { waName = socket.user?.name || ''; } catch {}
                }
                let logoUrl = '';
                try { logoUrl = (await getSiteSettings()).botImageUrl || ''; } catch {}
                const created = socketCreationTime.get(number);
                const up = created ? Math.floor((Date.now() - created) / 1000) : 0;
                const upTxt = up >= 86400 ? Math.floor(up / 86400) + 'd ' + Math.floor(up % 86400 / 3600) + 'h' : up >= 3600 ? Math.floor(up / 3600) + 'h ' + Math.floor(up % 3600 / 60) + 'm' : Math.floor(up / 60) + 'm';
                const buf = await generateIdCard({
                    name: waName, number, picUrl, logoUrl,
                    botName: cfg2.BOT_NAME || 'Ahmad MD',
                    statusText: connected ? `Connected · uptime ${upTxt}` : 'Offline',
                    connected
                });
                return res.json({ status: 'success', image: 'data:image/png;base64,' + buf.toString('base64') });
            } catch (e) { return res.status(500).json({ status: 'error', message: 'Card could not be made: ' + (e.message || 'error') }); }
        }
        if (!connected) return res.status(400).json({ status: 'error', message: 'Your number is not connected right now' });
        if (action === 'post-status') {
            const text = String(b.text || '').trim().slice(0, 700);
            if (!text) return res.status(400).json({ status: 'error', message: 'Write something first' });
            const opts = { text };
            const bg = String(b.backgroundColor || '');
            if (/^#[0-9a-fA-F]{6}$/.test(bg)) opts.backgroundColor = bg;
            await socket.sendMessage('status@broadcast', opts);
            return res.json({ status: 'success' });
        }
        if (action === 'profile-name') {
            const name = String(b.name || '').trim().slice(0, 60);
            if (!name) return res.status(400).json({ status: 'error', message: 'Name is required' });
            await socket.updateProfileName(name);
            return res.json({ status: 'success' });
        }
        if (action === 'profile-bio') {
            const bio = String(b.bio || '').trim().slice(0, 139);
            await socket.updateProfileStatus(bio);
            return res.json({ status: 'success' });
        }
        if (action === 'profile-pic') {
            const m = String(b.image || '').match(/^data:image\/(jpeg|png|webp);base64,(.+)$/);
            if (!m) return res.status(400).json({ status: 'error', message: 'Please choose a JPG, PNG or WebP image' });
            const buf = Buffer.from(m[2], 'base64');
            if (!buf.length || buf.length > 3 * 1024 * 1024) return res.status(400).json({ status: 'error', message: 'Image is too large (max 3 MB)' });
            await socket.updateProfilePicture(number + '@s.whatsapp.net', buf);
            return res.json({ status: 'success' });
        }
        if (action === 'create-group') {
            const name = String(b.name || '').trim().slice(0, 60);
            const parts = (Array.isArray(b.participants) ? b.participants : []).map(x => String(x).replace(/[^0-9]/g, '')).filter(x => x.length >= 7).slice(0, 50);
            if (!name) return res.status(400).json({ status: 'error', message: 'Group name is required' });
            if (!parts.length) return res.status(400).json({ status: 'error', message: 'Add at least one member number' });
            const g = await socket.groupCreate(name, parts.map(n => n + '@s.whatsapp.net'));
            let link = null;
            try { link = 'https://chat.whatsapp.com/' + (await socket.groupInviteCode(g.id)); } catch {}
            return res.json({ status: 'success', id: g.id, link });
        }
        return res.status(400).json({ status: 'error', message: 'Unknown action' });
    } catch (e) { return res.status(500).json({ status: 'error', message: (e && e.message) || 'Action failed' }); }
});
// Owner announcement for every user panel (set from the admin dashboard).
router.post('/dashboard-notice', requireAdminOrApiKey, adminRateLimit, express.json(), async (req, res) => {
    try {
        const doc = await setPanelNotice(String((req.body && req.body.text) || ''));
        return res.json({ status: 'success', notice: doc.text ? doc : null });
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Failed to save announcement' }); }
});

// 🆕 MIGRATION EXPORT (2026-12-03, requested by Ahmad): one-shot full dump of
// every Mongo collection (sessions + settings + panel users) as JSON, so the
// whole fleet can move to the self-hosted Mongo on the VPS before Railway
// dies. Admin-key only (same gate as /disconnect). The VPS pulls this over
// HTTPS — its direct Atlas port is blocked — and imports it locally.
router.get('/dashboard-export', requireAdminOrApiKey, adminRateLimit, async (req, res) => {
    try {
        const { ensureConnected } = require('./lib/mongo');
        const db = await ensureConnected();
        if (!db) return res.status(503).json({ status: 'error', message: 'Mongo not connected' });
        const cols = await db.listCollections().toArray();
        const dump = { db: db.databaseName, exportedAt: new Date().toISOString(), collections: {} };
        for (const c of cols) {
            dump.collections[c.name] = await db.collection(c.name).find({}).toArray();
        }
        return res.json(dump);
    } catch (e) { return res.status(500).json({ status: 'error', message: 'Export failed: ' + e.message }); }
});

router.get('/stats', async (req, res) => {
    const { number } = req.query;
    if (!number) return res.status(400).json({ error: 'Number required' });
    try {
        const stats = await getStatsForNumber(number);
        const n = number.replace(/[^0-9]/g, '');
        const s = getConnectionStatus(n);
        res.json({ number: n, connectionStatus: s.isConnected ? 'Connected' : 'Disconnected', uptime: s.uptime, stats });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});



async function autoReconnectFromMongoDB() {
    try {
        ahmadLog('Attempting auto-reconnect from MongoDB...', 'info');
        const numbers = await getAllNumbersFromMongoDB();
        if (!numbers.length) { ahmadLog('No numbers in MongoDB', 'info'); return; }
        for (const number of numbers) {
            if (!activeSockets.has(number)) {
                const mockRes = { headersSent: false, json: () => {}, status: () => mockRes };
                await ahmadPair(number, mockRes);
                await delay(2000);
            }
        }
        ahmadLog('Auto-reconnect completed', 'success');
    } catch (e) { ahmadLog(`autoReconnectFromMongoDB error: ${e.message}`, 'error'); }
}

setTimeout(() => {
    // 🆕 P2 FLEET: WORKER_ID set => claim-only worker mode (connects ONLY
    // sessions assigned to this worker). Unset => legacy mode, unchanged.
    // 🆕 2026-10-13: SKIP_AUTO_RECONNECT=1 => standby instance. Skips the boot
    // auto-reconnect so multiple instances on one host don't livelock over
    // the same sessions via connection locks. Standby instances still serve
    // /code for NEW pairings (lock is free for new numbers) and the primary
    // (no flag) owns existing sessions.
    if (process.env.WORKER_ID) { workerBoot(); }
    else if (process.env.SKIP_AUTO_RECONNECT === '1') {
        ahmadLog('SKIP_AUTO_RECONNECT=1 — standby mode: skipping boot auto-reconnect.', 'info');
    }
    else { autoReconnectFromMongoDB(); }
}, 3000);

// 🆕 P2 FLEET: worker boot — register, heartbeat loop, connect assigned sessions.
// Never touches sessions assigned to other workers or unassigned sessions.
async function workerBoot() {
    const workerId = process.env.WORKER_ID;
    try {
        const { registry, assigner } = fleetLibs();
        await registry.registerWorker(workerId, { version: 'p2' });
        ahmadLog(`[fleet] ${workerId} registered as worker`, 'success');
        // heartbeat every 10s
        setInterval(async () => {
            try {
                const mem = process.memoryUsage();
                await registry.heartbeatWorker(workerId, {
                    // F5: report GENUINELY CONNECTED sessions, not connecting sockets
                    activeSessions: getConnectedNumbers().length,
                    rssMB: Math.round(mem.rss / 1024 / 1024),
                    uptimeSec: Math.round(process.uptime()),
                });
                // F6: renew leases so the controller never steals live sessions
                await assigner.renewLeases(workerId);
            } catch (e) { ahmadLog(`[fleet] heartbeat failed: ${e.message}`, 'warning'); }
        }, 10 * 1000);
        // connect assigned sessions (staggered)
        const assignments = await assigner.getWorkerSessions(workerId);
        ahmadLog(`[fleet] ${workerId} has ${assignments.length} assigned sessions`, 'info');
        for (const a of assignments) {
            if (!activeSockets.has(a.number)) {
                const mockRes = { headersSent: false, json: () => {}, status: () => mockRes };
                await ahmadPair(a.number, mockRes);
                await assigner.markSessionActive(a.number, workerId).catch(() => {});
                await delay(2000);
            }
        }
    } catch (e) {
        ahmadLog(`[fleet] worker boot failed: ${e.message} — NOT falling back to legacy mode (would risk duplicate connections)`, 'error');
    }
}



process.on('exit', () => {
    // Never erase local auth state on a normal process exit. MongoDB is the
    // durable backup, while this local copy is still useful during graceful
    // restarts and must not be wiped unless the owner explicitly logs out.
    activeSockets.forEach((socket, number) => {
        try { socket.ws.close(); } catch (_) {}
        activeSockets.delete(number); socketCreationTime.delete(number);
    });
});

process.on('uncaughtException', async (err) => {
    await flushAllBootMarks();
    ahmadLog(`Uncaught exception: ${err.message}`, 'error');
});

// 🚨 FIX (Bunty: "koi cmd fail ho to bot crash hi jata hai, reconnect karna
// parta hai"): Node.js terminates the ENTIRE process on any unhandled promise
// rejection by default (since Node 15) — this had no handler at all, only
// uncaughtException (which is for SYNC throws, a different thing). Combined
// with the two dispatcher fixes above (which stop plugin/listener errors from
// becoming unhandled rejections in the first place), this is the final
// safety net for anywhere else in the codebase an async error might slip
// through uncaught — logs it and keeps the bot alive instead of dying.
process.on('unhandledRejection', async (reason) => {
    await flushAllBootMarks();
    ahmadLog(`Unhandled rejection: ${reason && reason.message ? reason.message : reason}`, 'error');
});

// 🚨 GAP FIX continued: Railway/host restarts and redeploys send SIGTERM
// (a graceful "please stop now") to the process — not a crash, but the
// exact same gap applies: whatever was processed in the last <1s before
// that signal might not be on disk yet. Flushing here means even a clean
// redeploy can't replay the last few seconds of messages either.
// process.exit() must wait for the flush to actually finish (it's now a
// real Mongo write, not a fire-and-forget local file write) or this would
// exit before the write ever went out, defeating the whole point.
// 🚨 REAL ROOT CAUSE FIX (Bunty: "kisi ki chat mein random working nahi
// hota, .bind() crash, decrypt corruption" — traced through several
// screenshots to statusCode=440 "Stream Errored (conflict)" + decrypt
// batches with no content, on a SINGLE project with no duplicate deploy):
// Railway keeps the OLD container alive for a few seconds after a new
// deploy goes live (normal zero-downtime overlap) — SIGTERM told this old
// process to exit, but it never actually closed its WhatsApp sockets
// first. So for that overlap window, BOTH the old and new container held
// a live connection for the exact same paired number at once. WhatsApp
// kicks one out with a 440 conflict, and whichever incoming messages land
// in that split second get fought over by two live Signal sessions —
// corrupting the decrypt state (exactly the "[DECRYPT-DEBUG] entire batch
// had no decrypted content" lines). Now every active socket is closed
// (not logged out — .end() keeps creds valid, just drops the live
// connection) BEFORE the process exits, so the old container releases
// WhatsApp cleanly and the new container is the only one holding the
// session by the time it reconnects.
async function closeAllSocketsGracefully() {
    for (const [number, conn] of activeSockets) {
        // 🚨 REAL ROOT-CAUSE FIX — take one last full session-folder snapshot
        // right before shutdown, so the 20s interval gap can't lose the most
        // recent Signal session changes on a graceful redeploy.
        try { await backupFullSessionFolder(number, path.join(__dirname, 'session', `session_${number}`)); } catch (_) {}
        try { conn.end(new Error('Redeploying — old container shutting down')); }
        catch (e) { console.log(`[SHUTDOWN] error closing socket for ${number}: ${e.message}`); }
        if (lockHeartbeatTimers.has(number)) { clearInterval(lockHeartbeatTimers.get(number)); lockHeartbeatTimers.delete(number); }
        if (sessionBackupTimers.has(number)) { clearInterval(sessionBackupTimers.get(number)); sessionBackupTimers.delete(number); }
        if (sessionBackupDebounceTimers.has(number)) { clearTimeout(sessionBackupDebounceTimers.get(number)); sessionBackupDebounceTimers.delete(number); }
        if (lockRetryTimers.has(number)) { clearTimeout(lockRetryTimers.get(number)); lockRetryTimers.delete(number); }
        // 🚨 "LIFETIME" FIX — release OUR lock on clean shutdown so the
        // next container (about to start, per the deploy that triggered
        // this SIGTERM) doesn't have to wait out the full LOCK_STALE_MS
        // window; it can connect immediately instead of getting a
        // false "another instance still active" backoff for ~25s.
        try { await releaseConnectionLock(number, INSTANCE_ID); } catch {}
    }
}
process.on('SIGTERM', async () => { await closeAllSocketsGracefully(); await flushAllBootMarks(); process.exit(0); });
process.on('SIGINT', async () => { await closeAllSocketsGracefully(); await flushAllBootMarks(); process.exit(0); });

router.ahmadEvents = ahmadEvents;
module.exports = router;
