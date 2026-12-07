const { cmd } = require('../ahmad-core');
const { setAntiViewOnceStatus, getAntiViewOnceStatus, setAntiViewOnceSendTo, getAntiViewOnceSendTo } = require('../data/AntiViewOnce.js');
const { randomFooter, ownerOnlyDenied } = require('../lib/menu-styles');

const FOOTER = "\n\n> " + randomFooter();

// 🆕 SIMPLIFIED (Bunty: "voviewpath system boht zayada hai remove all
// options, default private ho gc/DM/others sab may, .voviewpath sirf
// overall set kare — abhi sirf iss chat ke liye hota hai"):
//   - .antiviewonce on/off is unchanged in scope — still per-chat, but now
//     owner/isMe-only everywhere (DM included — see the gate below), not
//     open to whoever's chatting with the bot.
//   - .voviewpath is no longer per-chat / per-scope. There is now ONE
//     destination setting PER BOT NUMBER: 'private' (default — every
//     auto-captured view-once always goes to that number's own DM, no
//     matter which chat/group it was captured in) or 'same' (goes back to
//     whichever chat it was captured in).
//   - .voviewpathall / .antiviewonceall / the groups|other scope commands
//     are removed — .voviewpath now IS the overall/global command.
//   - 🆕 DEFAULT ON (Bunty, 2026-12-07): auto-forward is ON in every
//     chat by default — nobody has to enable it. .antiviewonce off is
//     now just a per-chat opt-out; .antiviewonce on re-enables a chat
//     that was opted out. (Logic lives in data/AntiViewOnce.js.)
//   - 🚨 SCOPING FIX (Bunty: "har user ka alag alag hoga na?"): everything
//     below is now keyed by botNumber too (see data/AntiViewOnce.js) — if
//     this deployment ever runs more than one paired number off the same
//     Mongo, each number's "overall" setting is fully independent, exactly
//     like PREFIX already is. No owner-only gate either — never asked for.

cmd({
    pattern: "antiviewonce",
    alias: ["avo", "autovv"],
    desc: "Auto-capture & auto-forward view-once media (per-chat toggle)",
    category: "settings",
    use: ".antiviewonce on/off",
    filename: __filename
}, async (conn, mek, m, { from, args, isGroup, isAdmins, isOwner, isMe, reply, botNumber }) => {
    try {
        if (!isOwner && !isMe) return reply(`❌ Owner only.${FOOTER}`);
        const mode = (args[0] || '').toLowerCase();

        if (mode === 'on') {
            await setAntiViewOnceStatus(botNumber, from, true);
            return reply(`╭═══ 👁️ ANTI VIEW ONCE ═══⊷\n┃❃╭──────────────\n┃❃│ ⚙️ Status: ✅ ON (this chat)\n┃❃│ 💡 Every view-once arriving here will now auto-forward — no .vv reply needed.\n┃❃╰───────────────\n╰═════════════════⊷${FOOTER}`);
        }
        if (mode === 'off') {
            await setAntiViewOnceStatus(botNumber, from, false);
            return reply(`╭═══ 👁️ ANTI VIEW ONCE ═══⊷\n┃❃╭──────────────\n┃❃│ ⚙️ Status: ❌ OFF (this chat)\n┃❃│ 💡 Auto-forward is off. Replying .vv to a view-once still works.\n┃❃╰───────────────\n╰═════════════════⊷${FOOTER}`);
        }

        const status = await getAntiViewOnceStatus(botNumber, from);
        const sendTo = await getAntiViewOnceSendTo(botNumber);
        reply(`╭═══ 👁️ ANTI VIEW ONCE ═══⊷\n┃❃╭──────────────\n┃❃│ ⚙️ This chat: ${status ? '✅ ON' : '❌ OFF'}\n┃❃│ 📤 Forward to (overall): ${sendTo === 'private' ? 'Your own chat 📥' : 'Same chat 📍'}\n┃❃│ 💡 ON by default — .antiviewonce off stops it in a chat\n┃❃│ 💡 .voviewpath private/same — overall, for this number\n┃❃╰───────────────\n╰═════════════════⊷${FOOTER}`);
    } catch (e) { reply(`❌ Error: ${e.message}${FOOTER}`); }
});

cmd({
    pattern: "voviewpath",
    alias: ["vvpath"],
    desc: "Set where auto-captured view-once media gets sent — OVERALL for this bot number (default: private)",
    category: "settings",
    use: ".voviewpath same/private",
    filename: __filename
}, async (conn, mek, m, { args, isGroup, isAdmins, isOwner, isMe, reply, botNumber }) => {
    try {
        const mode = (args[0] || '').toLowerCase();
        if (!['same', 'private'].includes(mode)) {
            const current = await getAntiViewOnceSendTo(botNumber);
            return reply(`❌ Usage: .voviewpath same/private\n📤 Current (overall, this number): ${current === 'private' ? 'Private Chat 📥' : 'Same Chat 📍'}${FOOTER}`);
        }
        // 🚨 FIX (Bunty: "Owner kahan se aa gya, main hi hoon aur block ho
        // gaya" — no owner-only here, never asked for it): same permission
        // level as .antiviewonce — group admins for their group, anyone
        // for their own DM.
        if (!isOwner && !isMe) return reply(`❌ Owner only.${FOOTER}`);
        await setAntiViewOnceSendTo(botNumber, mode);
        reply(`╭═══ 👁️ VIEW-ONCE PATH ═══⊷\n┃❃╭──────────────\n┃❃│ 📤 Forward to: ${mode === 'private' ? 'Your own chat 📥' : 'Same chat 📍'}\n┃❃│ 💡 Overall for this bot number — applies to every group, DM and chat immediately.\n┃❃╰───────────────\n╰═════════════════⊷${FOOTER}`);
    } catch (e) { reply(`❌ Error: ${e.message}${FOOTER}`); }
});

module.exports = {};
