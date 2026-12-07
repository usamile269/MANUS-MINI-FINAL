// ============================================================================
// lib/database.js — local storage layer (NO MongoDB, per Ahmad's request)
// ----------------------------------------------------------------------------
// Every function name/signature below is UNCHANGED from the old MongoDB
// version, so every plugin/file that calls these (main.js, telegram-pair.js,
// owner.js, etc.) keeps working with zero changes on their end. Only what
// happens *inside* each function changed: instead of talking to a remote
// MongoDB Atlas cluster, everything is now read/written to small JSON files
// under the /database folder (via lib/jsondb.js).
//
// Benefits: no MongoDB URI to set up, no internet dependency for storage,
// works identically on Railway / Render / Heroku / any VPS or panel hosting
// / bot-hosting.net — as long as that host gives the app a persistent disk
// (see the hosting notes in README.md).
// ============================================================================

const storage = require('./mongo');

// 🚨 FIX (requested by Ahmad — paired sessions disappearing on every
// re-upload/redeploy): this now actually connects to MongoDB Atlas when
// config.MONGODB_URI is set (survives redeploys), and transparently falls
// back to the old local-JSON behavior when it isn't set — see lib/mongo.js.
const connectdb = async () => {
    if (storage.isMongoConfigured) {
        await storage.ensureConnected();
    } else {
        const persist = require('./persist');
        if (persist.isPersistent()) {
            console.log('ℹ️ MONGODB_URI not set — using persistent volume storage at ' + persist.getJsonDbDir() + ' (survives redeploys, no variable needed).');
        } else {
            console.log('ℹ️ MONGODB_URI not set and no persistent volume at /data — using local JSON storage (paired sessions/settings will be lost on redeploy). Attach a Railway volume at /data to fix this permanently.');
        }
    }
};

// ====================================
// COLLECTIONS
// ====================================
const Session = storage.model('Session');
const UserConfig = storage.model('UserConfig');
const OTP = storage.model('OTP');
const ActiveNumber = storage.model('ActiveNumber');
const Stats = storage.model('Stats');
const TelegramUser = storage.model('TelegramUser');
const ChannelRelay = storage.model('ChannelRelay'); // 🆕 auto-relay mappings for .chnfor
const PanelUser = storage.model('PanelUser'); // 🆕 user web panel accounts (per-number password + login token)
const ChannelRelayDelivery = storage.model('ChannelRelayDelivery'); // persistent per-target delivery claims
const ConnectionLock = storage.model('ConnectionLock'); // 🆕 cross-container WhatsApp connection lock
const SessionKeys = storage.model('SessionKeys'); // 🆕 full Signal key-store backup (see below)

// 🚨 "LIFETIME" FIX (Bunty: "yeh baar baar na ho, hamesha ke liye theek
// karo") — closing sockets on SIGTERM (already done) only helps when the
// old container gets a clean, timely shutdown signal. It does NOT protect
// against every possible way two processes end up holding the same
// WhatsApp session at once (a stuck/slow-to-die old container, Railway
// ever running more than one replica, someone spinning up a second
// deployment to test, etc). This is a real cross-container/cross-deploy
// lock stored in Mongo (works even across totally separate hosts, since
// it's not in-process memory like the existing `global[lockKey]` check) —
// whichever process's heartbeat is freshest for a given number is the
// only one allowed to hold that WhatsApp connection. A lock older than
// LOCK_STALE_MS is treated as abandoned (crashed process, no clean
// shutdown) so a legitimate reconnect is never permanently blocked.
const LOCK_STALE_MS = 25000; // any heartbeat older than this = dead owner, safe to take over

async function acquireConnectionLock(number, instanceId) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    const now = Date.now();
    try {
        const existing = await ConnectionLock.findOne({ number: cleanNumber });
        if (existing && existing.instanceId !== instanceId) {
            const age = now - new Date(existing.heartbeatAt).getTime();
            if (age < LOCK_STALE_MS) {
                return { acquired: false, heldBy: existing.instanceId, ageMs: age };
            }
        }
        await ConnectionLock.findOneAndUpdate(
            { number: cleanNumber },
            { number: cleanNumber, instanceId, heartbeatAt: new Date().toISOString() },
            { upsert: true }
        );
        return { acquired: true };
    } catch (error) {
        // Lock check itself failing (Mongo hiccup) shouldn't permanently
        // block a legit reconnect — fail OPEN, same spirit as the rest of
        // this file's Mongo-down-falls-back-gracefully design.
        console.error('❌ Error acquiring connection lock:', error.message);
        return { acquired: true };
    }
}

async function heartbeatConnectionLock(number, instanceId) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    try {
        await ConnectionLock.findOneAndUpdate(
            { number: cleanNumber, instanceId },
            { number: cleanNumber, instanceId, heartbeatAt: new Date().toISOString() },
            { upsert: true }
        );
    } catch (error) {
        console.error('❌ Error refreshing connection lock:', error.message);
    }
}

async function releaseConnectionLock(number, instanceId) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    try {
        // Only delete if WE still own it — an old container releasing on
        // shutdown must never delete a newer container's already-acquired
        // lock for the same number.
        const existing = await ConnectionLock.findOne({ number: cleanNumber });
        if (existing && existing.instanceId === instanceId) {
            await ConnectionLock.deleteOne({ number: cleanNumber });
        }
    } catch (error) {
        console.error('❌ Error releasing connection lock:', error.message);
    }
}

// ====================================
// SESSION
// ====================================
async function saveSessionToMongoDB(number, credentials) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await Session.findOneAndUpdate(
            { number: cleanNumber },
            { credentials },
            { upsert: true }
        );
        console.log(`📁 Session saved locally for ${cleanNumber}`);
        return true;
    } catch (error) {
        console.error('❌ Error saving session:', error.message);
        return false;
    }
}

async function getSessionFromMongoDB(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const session = await Session.findOne({ number: cleanNumber });
        return session ? session.credentials : null;
    } catch (error) {
        console.error('❌ Error getting session:', error.message);
        return null;
    }
}

// 🚨 REAL ROOT-CAUSE FIX (Bunty: "kisi ki chat mein bot ni working" —
// traced via [DECRYPT-DEBUG] logs to a specific @lid contact staying
// permanently undecryptable after every restart): saveSessionToMongoDB
// above only ever backed up creds.json (identity/pairing info). The
// ACTUAL per-contact Signal sessions — session-*.json, pre-key-*.json,
// sender-key-*.json, app-state-sync-*.json — live ONLY as loose files in
// the local `session/session_<number>` folder on disk, which Katabump
// (resource-constrained, restarts often on RAM pressure) does not
// guarantee survives a restart. So every restart: identity comes back
// fine (creds restored → bot doesn't need to re-pair), but EVERY
// established per-contact encryption session is gone. Some contacts'
// apps silently renegotiate a fresh session on their next message and
// "heal" themselves; others (seen consistently with @lid-addressed
// contacts) don't, and just keep arriving as empty/undecryptable
// forever — exactly matching "bot works for most people, dead silence
// in one specific person's chat, no error to the user, ever". Fix:
// back up the ENTIRE key-store folder (not just creds.json) to Mongo,
// and restore every file from it before Baileys even starts, so a
// restart resumes with the SAME Signal sessions it had before instead
// of starting every contact from zero.
const SESSION_CHUNK_BYTES = 1024 * 1024; // keep every BSON document far below MongoDB's 16 MB limit

async function saveFullSessionFolderToMongoDB(number, files) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        // Replace the previous snapshot atomically at the logical bot level;
        // each physical record remains small even when Signal keys grow.
        await SessionKeys.deleteMany({ number: cleanNumber });
        for (const [fileName, rawContent] of Object.entries(files || {})) {
            const content = String(rawContent ?? '');
            const chunks = [];
            for (let offset = 0; offset < content.length; offset += SESSION_CHUNK_BYTES) {
                chunks.push(content.slice(offset, offset + SESSION_CHUNK_BYTES));
            }
            if (!chunks.length) chunks.push('');
            for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
                await SessionKeys.create({
                    number: cleanNumber,
                    fileName,
                    chunkIndex,
                    chunkCount: chunks.length,
                    content: chunks[chunkIndex]
                });
            }
        }
        return true;
    } catch (error) {
        console.error('❌ Error saving full session folder:', error.message);
        return false;
    }
}

async function getFullSessionFolderFromMongoDB(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const docs = await SessionKeys.find({ number: cleanNumber });
        if (!docs.length) return null;
        // Read old snapshots during a rolling deployment, then prefer the new
        // bounded records once the first successful backup has completed.
        if (docs.length === 1 && docs[0].files) return docs[0].files;
        const grouped = new Map();
        for (const doc of docs) {
            if (!doc.fileName || typeof doc.chunkIndex !== 'number') continue;
            if (!grouped.has(doc.fileName)) grouped.set(doc.fileName, []);
            grouped.get(doc.fileName)[doc.chunkIndex] = doc.content || '';
        }
        const files = {};
        for (const [fileName, chunks] of grouped) files[fileName] = chunks.join('');
        return Object.keys(files).length ? files : null;
    } catch (error) {
        console.error('❌ Error getting full session folder:', error.message);
        return null;
    }
}

async function deleteSessionFromMongoDB(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await Session.deleteOne({ number: cleanNumber });
        await ActiveNumber.deleteOne({ number: cleanNumber });
        await SessionKeys.deleteMany({ number: cleanNumber }); // wipe all chunked/legacy Signal-session records for a fresh pair
        console.log(`🗑️ Session deleted locally for ${cleanNumber}`);
        return true;
    } catch (error) {
        console.error('❌ Error deleting session:', error.message);
        return false;
    }
}

// ====================================
// USER CONFIG
// ====================================
const DEFAULT_USER_CONFIG = {
    // New users stay private until they explicitly run `.mode public`.
    WORK_TYPE: 'private',
    AUTO_RECORDING: 'false',
    AUTO_TYPING: 'false',
    AUTO_REACT: 'false',
    AUTO_POLL: 'true',
    AUTO_POLL_JIDS: '',
    AUTO_POLL_Q: 'Kya aapko ye post pasand aayi?',
    AUTO_POLL_OPTS: '👍 Haan|👎 Nahi',
    ANTI_CALL: 'false',
    REJECT_MSG: '*🔕 ʏᴏᴜʀ ᴄᴀʟʟ ᴡᴀs ᴀᴜᴛᴏᴍᴀᴛɪᴄᴀʟʟʏ ʀᴇᴊᴇᴄᴛᴇᴅ..!*',
    READ_MESSAGE: 'false',
    // Automatic status actions are opt-in and OFF by default.
    AUTO_VIEW_STATUS: 'false',
    AUTO_LIKE_STATUS: 'false',
    AUTO_STATUS_REPLY: 'false',
    AUTO_STATUS_MSG: 'Hello from black popkid!',
    AUTO_LIKE_EMOJI: ['❤️', '👍', '😮', '😎'],
    BOT_NAME: "𝘼𝙝𝙢𝙖𝙙 𝙈𝘿",
    MENU_IMAGE: null,
    MENU_AUDIO: null,
    MENU_HEADER: null,
    MENU_STYLE: 1
};

// 🚨 SPEED FIX (Ahmad: "bot slow hai katabump per bhi" — this is the #1
// cause): getUserConfigFromMongoDB was called UNCONDITIONALLY on EVERY
// single incoming message (main.js, before any command even runs) with a
// full network round-trip to MongoDB Atlas every time — not cached anywhere.
// On a lower-resource/free host like Katabump, that round-trip alone can be
// several hundred ms, and it happened before the bot could do ANYTHING else
// with the message. Settings like AUTO_TYPING/AUTO_REACT/etc. change rarely
// (only when the owner runs a .set* command), so there's no reason to fetch
// them fresh from the DB on every message. This adds a short in-memory
// cache: reads reuse the cached value for 30s, and any write (updateUser-
// ConfigInMongoDB) instantly refreshes the cache so a toggle takes effect
// immediately instead of waiting out the TTL.
const userConfigCache = new Map(); // cleanNumber -> { config, ts }
const USER_CONFIG_CACHE_TTL_MS = 600000; // 🚀 Optimized: Cache for 10 minutes instead of 30s for lightning speed

// Tracks an in-flight background refresh per number so a stale cache entry
// doesn't trigger 50 parallel Mongo lookups if 50 messages land in the same
// second (only the first schedules a refresh; the rest just reuse the cache).
const userConfigRefreshing = new Set();

// Merge duplicate settings deterministically. The newest timestamped value
// wins, while older records can still contribute keys that were never changed.
function mergeUserConfigRecords(records) {
    return [...records]
        .sort((a, b) => String(a.updatedAt || a.createdAt || '').localeCompare(String(b.updatedAt || b.createdAt || '')))
        .reduce((merged, doc) => ({ ...merged, ...(doc.config || {}) }), {});
}

async function getUserConfigFromMongoDB(number) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    try {
        const cached = userConfigCache.get(cleanNumber);

        // 🚨 SPEED FIX (Bunty: "speed 138ms hai, 9-15ms chahiye real"):
        // previously, once the 30s TTL expired, the VERY NEXT message had to
        // block on a fresh Mongo Atlas round-trip (regularly 100ms+) before
        // the bot could even start processing — that round-trip alone was
        // most of the "138ms". Settings rarely change, so there's no need
        // to block on freshness: if we have ANY cached value (even stale),
        // return it immediately and refresh it in the background instead.
        // Only a number's very first-ever message (nothing cached yet) has
        // to wait on the real DB call — every message after that is a
        // sub-millisecond in-memory Map read, which is what actually makes
        // single-digit-ms ping numbers possible.
        if (cached) {
            if ((Date.now() - cached.ts) >= USER_CONFIG_CACHE_TTL_MS && !userConfigRefreshing.has(cleanNumber)) {
                userConfigRefreshing.add(cleanNumber);
                UserConfig.find({ number: cleanNumber })
                    .then(records => {
                        const fresh = records.length ? mergeUserConfigRecords(records) : DEFAULT_USER_CONFIG;
                        if (records.length && Object.keys(fresh).length) {
                            UserConfig.updateMany({ number: cleanNumber }, { $set: { config: fresh } })
                                .catch(err => console.error('❌ UserConfig refresh consolidation failed:', err.message));
                        }
                        userConfigCache.set(cleanNumber, { config: fresh, ts: Date.now() });
                    })
                    .catch(err => console.error('❌ Background user config refresh failed:', err.message))
                    .finally(() => userConfigRefreshing.delete(cleanNumber));
            }
            return cached.config;
        }

        // Older deployments could create duplicate UserConfig documents for
        // one bot number. A random findOne() could then select an empty or
        // stale record during refresh and make `.mode private` appear to
        // revert to public. Merge all duplicates in timestamp order so the
        // newest explicit values win, then consolidate the snapshot.
        const records = await UserConfig.find({ number: cleanNumber });
        if (records.length) {
            const ordered = [...records].sort((a, b) =>
                String(a.updatedAt || a.createdAt || '').localeCompare(String(b.updatedAt || b.createdAt || ''))
            );
            const result = mergeUserConfigRecords(ordered);
            if (Object.keys(result).length) {
                UserConfig.updateMany({ number: cleanNumber }, { $set: { config: result } })
                    .catch(err => console.error('❌ UserConfig duplicate consolidation failed:', err.message));
            }
            userConfigCache.set(cleanNumber, { config: result, ts: Date.now() });
            return result;
        }
        await UserConfig.create({ number: cleanNumber, config: DEFAULT_USER_CONFIG });
        userConfigCache.set(cleanNumber, { config: DEFAULT_USER_CONFIG, ts: Date.now() });
        return DEFAULT_USER_CONFIG;
    } catch (error) {
        console.error('❌ Error getting user config:', error.message);
        return {};
    }
}

// 🆕 (Bunty: ".cleardb — user ka data wipe ho jaye db se, fresh new ho
// jaye all default mein") — deletes this botNumber's UserConfig document
// entirely (BOT_NAME, OWNER_NAME, WORK_TYPE, MENU_IMAGE, etc. all revert
// to DEFAULT_USER_CONFIG) and clears its cache entry so the very next
// read doesn't serve a stale value.
async function deleteUserConfigFromMongoDB(number) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    try {
        await UserConfig.deleteOne({ number: cleanNumber });
        userConfigCache.delete(cleanNumber);
        userConfigRefreshing.delete(cleanNumber);
        return true;
    } catch (error) {
        console.error('❌ Error deleting user config:', error.message);
        return false;
    }
}

async function updateUserConfigInMongoDB(number, newConfig) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const incoming = (newConfig && typeof newConfig === 'object') ? newConfig : {};
        // IMPORTANT: callers such as the admin/settings route may send only a
        // partial config. Replacing the whole document with that partial object
        // used to erase WORK_TYPE, so `.mode private` later appeared to revert
        // to the public default. Merge against the stored document first.
        // Merge every duplicate record, not only findOne(). Older data may
        // contain several documents for one number; updating only one leaves
        // a stale duplicate that can later be selected by a cache refresh.
        const records = await UserConfig.find({ number: cleanNumber });
        const existingConfig = mergeUserConfigRecords(records);
        const mergedConfig = { ...existingConfig, ...incoming };
        if (records.length) {
            await UserConfig.updateMany({ number: cleanNumber }, { $set: { config: mergedConfig } });
        } else {
            await UserConfig.findOneAndUpdate(
                { number: cleanNumber },
                { $set: { config: mergedConfig } },
                { upsert: true, setDefaultsOnInsert: true }
            );
        }
        // Instant cache refresh so the change is visible on the very next
        // message instead of waiting up to USER_CONFIG_CACHE_TTL_MS.
        userConfigCache.set(cleanNumber, { config: mergedConfig, ts: Date.now() });
        console.log(`⚙️ Config updated for ${cleanNumber}`);
        return true;
    } catch (error) {
        console.error('❌ Error updating user config:', error.message);
        return false;
    }
}

// Owner-only bulk mode control. Change only WORK_TYPE for every saved
// user record; all other settings remain untouched.
async function updateAllUserModesInMongoDB(mode) {
    const records = await UserConfig.find({});
    const numbers = [...new Set(records.map(doc => String(doc.number || '').replace(/[^0-9]/g, '')).filter(Boolean))];
    for (const number of numbers) await updateUserConfigInMongoDB(number, { WORK_TYPE: mode });
    return numbers.length;
}

// ====================================
// OTP
// ====================================
async function saveOTPToMongoDB(number, otp, config) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await OTP.create({
            number: cleanNumber,
            otp,
            config,
            // No TTL index locally, so the expiry has to be stored explicitly
            // and checked by hand in verifyOTPFromMongoDB below.
            expiresAt: new Date(Date.now() + 5 * 60000).toISOString()
        });
        console.log(`🔐 OTP saved for ${cleanNumber}`);
        return true;
    } catch (error) {
        console.error('❌ Error saving OTP:', error.message);
        return false;
    }
}

async function verifyOTPFromMongoDB(number, otp) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const candidates = await OTP.find({ number: cleanNumber, otp });
        const valid = candidates.find((c) => new Date(c.expiresAt) > new Date());

        if (!valid) return { valid: false, error: 'Invalid or expired OTP' };

        await OTP.deleteOne({ _id: valid._id });
        return { valid: true, config: valid.config };
    } catch (error) {
        console.error('❌ Error verifying OTP:', error.message);
        return { valid: false, error: 'Verification error' };
    }
}

// ====================================
// ACTIVE NUMBERS (reconnect tracking + welcome cooldown)
// ====================================
async function addNumberToMongoDB(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await ActiveNumber.findOneAndUpdate(
            { number: cleanNumber },
            { lastConnected: new Date().toISOString(), isActive: true },
            { upsert: true }
        );
        return true;
    } catch (error) {
        console.error('❌ Error adding active number:', error.message);
        return false;
    }
}

async function removeNumberFromMongoDB(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await ActiveNumber.deleteOne({ number: cleanNumber });
        return true;
    } catch (error) {
        console.error('❌ Error removing active number:', error.message);
        return false;
    }
}

async function getMsSinceLastWelcome(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const doc = await ActiveNumber.findOne({ number: cleanNumber });
        if (!doc || !doc.lastWelcomeAt) return Infinity;
        return Date.now() - new Date(doc.lastWelcomeAt).getTime();
    } catch (error) {
        console.error('❌ Error checking last welcome time:', error.message);
        return Infinity; // fail open — better to occasionally over-send than never send
    }
}

async function markWelcomeSent(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        await ActiveNumber.findOneAndUpdate(
            { number: cleanNumber },
            { lastWelcomeAt: new Date().toISOString() },
            { upsert: true }
        );
        return true;
    } catch (error) {
        console.error('❌ Error marking welcome sent:', error.message);
        return false;
    }
}

async function getAllNumbersFromMongoDB() {
    try {
        const activeNumbers = await ActiveNumber.find({ isActive: true });
        return activeNumbers.map((num) => num.number);
    } catch (error) {
        console.error('❌ Error getting active numbers:', error.message);
        return [];
    }
}

// ====================================
// STATS
// ====================================
// High-traffic optimization: message and command counters are not part of the
// command result, so writing one Mongo operation per incoming message wastes
// latency and can saturate a small Atlas connection pool. Accumulate counters
// in memory and flush them in short batches while preserving the same totals.
const pendingStats = new Map();
let statsFlushTimer = null;
let statsFlushInFlight = false;
const STATS_FLUSH_MS = 1500;
const MAX_PENDING_STATS_KEYS = 2000;
const VALID_STAT_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,80}$/;

function scheduleStatsFlush() {
    if (statsFlushTimer) return;
    statsFlushTimer = setTimeout(() => {
        statsFlushTimer = null;
        flushPendingStats().catch(() => {});
    }, STATS_FLUSH_MS);
    if (statsFlushTimer.unref) statsFlushTimer.unref();
}

async function flushPendingStats() {
    if (statsFlushInFlight || pendingStats.size === 0) return;
    statsFlushInFlight = true;
    const batch = new Map(pendingStats);
    pendingStats.clear();
    try {
        for (const [key, fields] of batch) {
            const [number, date] = key.split('|');
            const safeFields = {};
            for (const [field, count] of Object.entries(fields)) {
                if (VALID_STAT_FIELD.test(field) && Number.isFinite(count) && count > 0) {
                    safeFields[field] = Math.min(Math.trunc(count), 1000000);
                }
            }
            if (!Object.keys(safeFields).length) continue;
            await Stats.findOneAndUpdate(
                { number, date },
                { $inc: safeFields },
                { upsert: true }
            );
        }
    } catch (error) {
        for (const [key, fields] of batch) {
            const current = pendingStats.get(key) || {};
            for (const [field, count] of Object.entries(fields)) current[field] = (current[field] || 0) + count;
            pendingStats.set(key, current);
        }
        console.error('❌ Error flushing stats:', error.message);
    } finally {
        statsFlushInFlight = false;
        if (pendingStats.size) scheduleStatsFlush();
    }
}

function incrementStats(number, field) {
    const cleanNumber = number.replace(/[^0-9]/g, '');
    const date = new Date().toISOString().split('T')[0];
    const key = `${cleanNumber}|${date}`;
    if (!VALID_STAT_FIELD.test(field)) return Promise.resolve();
    if (!pendingStats.has(key) && pendingStats.size >= MAX_PENDING_STATS_KEYS) return Promise.resolve();
    const fields = pendingStats.get(key) || {};
    fields[field] = Math.min((fields[field] || 0) + 1, 1000000);
    pendingStats.set(key, fields);
    scheduleStatsFlush();
    return Promise.resolve();
}

async function getStatsForNumber(number) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const stats = await Stats.find({ number: cleanNumber });
        return stats.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 30);
    } catch (error) {
        console.error('❌ Error getting stats:', error.message);
        return [];
    }
}

// 🆕 Command usage leaderboard — sums every `cmd_<name>` counter across all
// stored days for this bot number and returns the top N most-used commands.
// Reuses the exact same Stats docs incrementStats() already writes on every
// command call, so no new tracking/storage was needed — just an aggregation.
async function getCommandLeaderboard(number, limit = 10) {
    try {
        const cleanNumber = number.replace(/[^0-9]/g, '');
        const docs = await Stats.find({ number: cleanNumber });
        const totals = {};
        for (const doc of docs) {
            for (const [key, val] of Object.entries(doc)) {
                if (!key.startsWith('cmd_') || typeof val !== 'number') continue;
                const name = key.slice(4);
                totals[name] = (totals[name] || 0) + val;
            }
        }
        return Object.entries(totals)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([name, count]) => ({ name, count }));
    } catch (error) {
        console.error('❌ Error building command leaderboard:', error.message);
        return [];
    }
}

// ====================================
// TELEGRAM PAIRING-BOT USERS
// ====================================
async function saveTelegramUser(chatId, meta = {}) {
    try {
        const existing = await TelegramUser.findOne({ chatId: String(chatId) });
        await TelegramUser.findOneAndUpdate(
            { chatId: String(chatId) },
            {
                lastSeen: new Date().toISOString(),
                username: meta.username || null,
                firstName: meta.firstName || null,
                firstSeen: existing ? existing.firstSeen : new Date().toISOString()
            },
            { upsert: true }
        );
    } catch (error) {
        console.error('❌ Error saving Telegram user:', error.message);
    }
}

async function getAllTelegramUsers() {
    try {
        const users = await TelegramUser.find({});
        return users.map((u) => u.chatId);
    } catch (error) {
        console.error('❌ Error getting Telegram users:', error.message);
        return [];
    }
}

async function getTelegramUserCount() {
    try {
        return await TelegramUser.countDocuments({});
    } catch (error) {
        console.error('❌ Error counting Telegram users:', error.message);
        return 0;
    }
}

// =================================
// EXPORTS
// =================================
// 🆕 Channel auto-relay mappings (.chnfor) — sourceJid's new posts auto-copy
// to targetJid, set up once instead of forwarding manually every time.
// 🚨 FIX (Bunty: "koi gc mein apni jid list dekhay to mera bhi wohi show
// karwata, koi apni dm mein list dekhe to wohi — har kisi ka alag hona
// chahiye"): .chnfor list had NO per-user scoping at all — every single
// user of the bot saw the exact same global list (including the owner's
// own relays), because addChannelRelay/listChannelRelays never recorded or
// filtered by WHO set a relay up. Every relay now remembers its creator
// (`createdBy`), and listing/removing is scoped to that — matching the
// same per-user pattern already used everywhere else in this bot
// (.antidelete, .setbotname, etc). The actual forwarding logic
// (getRelayTargets, used by main.js when a real post comes in) is
// intentionally left UNSCOPED — the forward itself still has to happen
// for every relay regardless of who configured it; only the
// listing/management view is private per-user.
async function addChannelRelay(sourceJid, targetJid, createdBy) {
    return ChannelRelay.findOneAndUpdate(
        { sourceJid, targetJid },
        { sourceJid, targetJid, createdBy },
        { upsert: true }
    );
}
async function getRelayTargets(sourceJid) {
    const rows = await ChannelRelay.find({ sourceJid });
    // 🆕 .chfor on/off: a relay whose owner switched it OFF (enabled ===
    // false) is skipped by the engine. Rows with no `enabled` field at
    // all (every relay created before the switch existed) count as ON.
    return [...new Set(rows.filter(r => r.enabled !== false).map(r => r.targetJid).filter(Boolean))];
}

// Reject relay graphs that would create A -> B -> ... -> A loops.
async function wouldCreateChannelRelayCycle(sourceJid, targetJid) {
    const rows = await ChannelRelay.find({});
    const graph = new Map();
    for (const row of rows) {
        if (!graph.has(row.sourceJid)) graph.set(row.sourceJid, new Set());
        graph.get(row.sourceJid).add(row.targetJid);
    }
    if (!graph.has(targetJid)) return false;
    const seen = new Set();
    const visit = (node) => {
        if (node === sourceJid) return true;
        if (seen.has(node)) return false;
        seen.add(node);
        for (const next of (graph.get(node) || [])) if (visit(next)) return true;
        return false;
    };
    return visit(targetJid);
}

// Persistent delivery claim. A pending claim blocks duplicate workers briefly;
// sent claims block redelivered history across restarts. Failed claims expire.
async function claimChannelRelayDelivery(sourceJid, serverId, targetJid) {
    if (!sourceJid || !serverId || !targetJid) return true;
    const key = `${sourceJid}|${String(serverId)}|${targetJid}`;
    const existing = await ChannelRelayDelivery.findOne({ key });
    const now = Date.now();
    if (existing?.status === 'sent') return false;
    if (existing?.status === 'pending' && now - Number(existing.claimedAt || 0) < 120000) return false;
    await ChannelRelayDelivery.findOneAndUpdate(
        { key },
        { key, sourceJid, serverId: String(serverId), targetJid, status: 'pending', claimedAt: now },
        { upsert: true }
    );
    return true;
}
async function finishChannelRelayDelivery(sourceJid, serverId, targetJid, ok) {
    if (!sourceJid || !serverId || !targetJid) return;
    const key = `${sourceJid}|${String(serverId)}|${targetJid}`;
    await ChannelRelayDelivery.findOneAndUpdate(
        { key },
        { status: ok ? 'sent' : 'failed', finishedAt: Date.now() }
    );
}
async function removeChannelRelay(sourceJid, targetJid, createdBy) {
    // Owner (createdBy === null passed in) can remove any relay; a normal
    // user can only remove one they created themselves.
    const query = createdBy ? { sourceJid, targetJid, createdBy } : { sourceJid, targetJid };
    return ChannelRelay.deleteOne(query);
}
async function listChannelRelays(createdBy) {
    // Passing no createdBy (owner's "list all" view) returns everyone's.
    return ChannelRelay.find(createdBy ? { createdBy } : {});
}

// 🆕 .chfor on/off (2026-12-07): ONE switch for ALL of a user's relays —
// the mappings stay saved, the engine just skips disabled ones (see
// getRelayTargets). Scoped by createdBy so one user can never switch
// another user's forwards.
async function setChannelRelaysEnabled(createdBy, enabled) {
    if (!createdBy) return { modifiedCount: 0 };
    return ChannelRelay.updateMany({ createdBy }, { enabled: !!enabled });
}

// Re-running .chfor setup for a pair is an explicit "I want this on" —
// flip that pair back to enabled even if it was switched off before.
async function enableChannelRelayPair(sourceJid, targetJid) {
    return ChannelRelay.findOneAndUpdate(
        { sourceJid, targetJid },
        { enabled: true }
    );
}

// ====================================
// USER PANEL (My Panel — per-number web account)
// ====================================
// Each paired user gets their OWN panel password (.panelpass in WhatsApp
// generates a fresh one; the old one dies). Only a scrypt hash is stored —
// the plain password is shown to the user once, in their own DM, and can
// never be read back. Login issues a 7-day token; only the token's SHA-256
// is stored, so a database leak never exposes live sessions.
const crypto = require('crypto');
const panelConfig = require('../config');
// The owner wants .panelpass to return the SAME password the user saved
// from the panel — impossible with a hash alone — so the current password
// is ALSO kept AES-256-GCM encrypted under a server-side key (derived from
// the admin/api key material). The hash stays the login check; a database
// leak alone exposes neither (the key never lives in the database).
function panelEncKey() {
    const secret = String(panelConfig.ADMIN_PANEL_KEY || panelConfig.PAIR_API_KEY || 'ahmad-md-panel');
    return crypto.createHash('sha256').update('panel:' + secret).digest();
}
function panelEncrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', panelEncKey(), iv);
    const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return iv.toString('hex') + ':' + cipher.getAuthTag().toString('hex') + ':' + enc.toString('hex');
}
function panelDecrypt(stored) {
    try {
        const [ivH, tagH, dataH] = String(stored || '').split(':');
        if (!ivH || !tagH || !dataH) return null;
        const decipher = crypto.createDecipheriv('aes-256-gcm', panelEncKey(), Buffer.from(ivH, 'hex'));
        decipher.setAuthTag(Buffer.from(tagH, 'hex'));
        return Buffer.concat([decipher.update(Buffer.from(dataH, 'hex')), decipher.final()]).toString('utf8');
    } catch { return null; }
}
function panelHashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return salt + ':' + hash;
}
function panelVerifyPassword(password, stored) {
    try {
        const [salt, hash] = String(stored || '').split(':');
        if (!salt || !hash) return false;
        const calc = crypto.scryptSync(String(password), salt, 64);
        const orig = Buffer.from(hash, 'hex');
        return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
    } catch { return false; }
}
const panelTokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

async function setPanelPassword(number, password) {
    const cleanNumber = String(number).replace(/[^0-9]/g, '');
    const passHash = panelHashPassword(password);
    const passEnc = panelEncrypt(password);
    const existing = await PanelUser.findOne({ number: cleanNumber });
    if (existing) {
        await PanelUser.updateMany({ number: cleanNumber }, { $set: { passHash, passEnc, tokenHash: '', tokenExp: 0 } });
    } else {
        await PanelUser.create({ number: cleanNumber, passHash, passEnc, tokenHash: '', tokenExp: 0, createdAt: new Date().toISOString() });
    }
    return true;
}
async function getPanelPassword(number) {
    const rec = await PanelUser.findOne({ number: String(number).replace(/[^0-9]/g, '') });
    if (!rec || !rec.passEnc) return null;
    return panelDecrypt(rec.passEnc);
}
async function verifyPanelLogin(number, password) {
    const cleanNumber = String(number).replace(/[^0-9]/g, '');
    const rec = await PanelUser.findOne({ number: cleanNumber });
    if (!rec || !rec.passHash) return null;
    if (!panelVerifyPassword(password, rec.passHash)) return null;
    const token = crypto.randomBytes(32).toString('hex');
    const tokenExp = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await PanelUser.updateMany({ number: cleanNumber }, { $set: { tokenHash: panelTokenHash(token), tokenExp } });
    return { token, number: cleanNumber };
}
async function checkPanelPassword(number, password) {
    const rec = await PanelUser.findOne({ number: String(number).replace(/[^0-9]/g, '') });
    if (!rec || !rec.passHash) return false;
    return panelVerifyPassword(password, rec.passHash);
}
async function getPanelNumberByToken(token) {
    if (!token) return null;
    const rec = await PanelUser.findOne({ tokenHash: panelTokenHash(token) });
    if (!rec) return null;
    if (!rec.tokenExp || Date.now() > rec.tokenExp) return null;
    return String(rec.number).replace(/[^0-9]/g, '');
}
const PanelNotice = storage.model('PanelNotice'); // single-doc owner announcement shown in every user panel
async function setPanelNotice(text) {
    const clean = String(text || '').slice(0, 1000);
    const existing = await PanelNotice.findOne({ key: 'notice' });
    const doc = { key: 'notice', text: clean, at: clean ? new Date().toISOString() : null };
    if (existing) await PanelNotice.updateMany({ key: 'notice' }, { $set: doc });
    else await PanelNotice.create(doc);
    return doc;
}
async function getPanelNotice() {
    const rec = await PanelNotice.findOne({ key: 'notice' });
    return rec && rec.text ? { text: rec.text, at: rec.at || null } : null;
}
async function getPanelCreatedAt(number) {
    const rec = await PanelUser.findOne({ number: String(number).replace(/[^0-9]/g, '') });
    return rec?.createdAt || null;
}

module.exports = {
    connectdb,
    saveFullSessionFolderToMongoDB,
    getFullSessionFolderFromMongoDB,

    Session,
    UserConfig,
    OTP,
    ActiveNumber,
    Stats,
    TelegramUser,

    saveSessionToMongoDB,
    getSessionFromMongoDB,
    deleteSessionFromMongoDB,

    getUserConfigFromMongoDB,
    updateUserConfigInMongoDB,
    updateAllUserModesInMongoDB,
    deleteUserConfigFromMongoDB,

    saveOTPToMongoDB,
    verifyOTPFromMongoDB,

    setPanelPassword,
    getPanelPassword,
    verifyPanelLogin,
    checkPanelPassword,
    getPanelNumberByToken,
    getPanelCreatedAt,
    setPanelNotice,
    getPanelNotice,

    addNumberToMongoDB,
    removeNumberFromMongoDB,
    getMsSinceLastWelcome,
    markWelcomeSent,
    getAllNumbersFromMongoDB,

    incrementStats,
    getStatsForNumber,
    getCommandLeaderboard,
    addChannelRelay,
    getRelayTargets,
    wouldCreateChannelRelayCycle,
    claimChannelRelayDelivery,
    finishChannelRelayDelivery,
    removeChannelRelay,
    listChannelRelays,
    setChannelRelaysEnabled,
    enableChannelRelayPair,

    saveTelegramUser,
    getAllTelegramUsers,
    getTelegramUserCount,

    acquireConnectionLock,
    heartbeatConnectionLock,
    releaseConnectionLock,

    // Old aliases kept for compatibility with any older plugin call sites.
    getUserConfig: async (number) => {
        const config = await getUserConfigFromMongoDB(number);
        return config || {};
    },
    updateUserConfig: updateUserConfigInMongoDB
};

// ᴘᴏᴡᴇʀᴇᴅ ʙʏ ™ 𝑨𝑯𝑴𝑨𝑫 𝑴𝑰𝑵𝑰 ᥫᩣ
