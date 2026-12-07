// ============================================================================
// plugins/chfor.js — .chfor
// ----------------------------------------------------------------------------
// Bunty's locked spec (2026-12-07): channel-to-channel auto-forward with
// the word "to" between the two channel links:
//
//   .chfor <source channel link> to <post channel link>
//   .chfor on        — switch ALL my forwards on
//   .chfor off       — switch ALL my forwards off (mappings stay saved)
//   .chfor list      — my forwards + their state
//
// First link  = the channel posts are taken FROM (bot follows it).
// Second link = MY channel posts are mirrored TO (my number must be an
// admin of it — a WhatsApp-side rule, the bot cannot post there
// otherwise).
//
// This file is only the user-facing front-end. The relay engine (post
// detection, dedup, delivery claims, media download, paced sends) lives
// in main.js, and the mappings live in lib/database.js — the SAME store
// .chnfor uses, so a forward set up by either command is one forward.
// ============================================================================

const { cmd } = require('../ahmad-core');
const { renderLuxe, renderError } = require('../lib/menu-styles');
const {
    addChannelRelay,
    listChannelRelays,
    wouldCreateChannelRelayCycle,
    setChannelRelaysEnabled,
    enableChannelRelayPair
} = require('../lib/database');

const FOOTER = '┃ POWERED BY AHMAD MD 🚩';

// Resolve a channel link or JID to { jid, name }. Accepts a full invite
// link (with or without a trailing /<messageId>), or a bare
// 120363xxxx@newsletter JID. Returns null when it cannot be resolved.
async function resolveChannel(conn, input) {
    input = (input || '').trim();
    if (!input) return null;
    if (input.endsWith('@newsletter')) {
        let name = null;
        try {
            const meta = await conn.newsletterMetadata('jid', input);
            name = meta?.name || null;
        } catch (_) {}
        return { jid: input, name };
    }
    const match = input.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    if (!match) return null;
    try {
        const meta = await conn.newsletterMetadata('invite', match[1]);
        if (!meta?.id) return null;
        return { jid: meta.id, name: meta.name || null };
    } catch (_) {
        return null;
    }
}

function shortJid(jid) { return (jid || '').split('@')[0]; }
function labelOf(ch, fallbackJid) { return (ch && ch.name) || shortJid(fallbackJid); }

cmd({
    pattern: "chfor",
    desc: "Auto-forward posts from one channel to another",
    category: "tools",
    react: "📤",
    use: ".chfor <source channel link> to <post channel link>",
    filename: __filename
}, async (conn, mek, m, { args, text, reply, sender }) => {
    const sub = (args[0] || '').toLowerCase();

    // ---- .chfor list — my forwards + their state -------------------------
    if (sub === 'list') {
        const rows = await listChannelRelays(sender);
        if (!rows.length) {
            return reply(renderError('No channel forward set yet.\nSet one: .chfor <source channel link> to <post channel link>'));
        }
        const lines = [];
        for (const r of rows) {
            const src = await resolveChannel(conn, r.sourceJid);
            const dst = await resolveChannel(conn, r.targetJid);
            const state = r.enabled === false ? '🔴 OFF' : '🟢 ON';
            lines.push(`📥 Source: ${labelOf(src, r.sourceJid)}`);
            lines.push(`📤 Post to: ${labelOf(dst, r.targetJid)}`);
            lines.push(`Status: ${state}`);
            lines.push('•');
        }
        lines.pop(); // trailing separator
        lines.push('', FOOTER);
        return reply(renderLuxe('📤 Channel Forward — Your List', lines));
    }

    // ---- .chfor on / off — one switch for all my forwards ----------------
    if (sub === 'on' || sub === 'off') {
        const rows = await listChannelRelays(sender);
        if (!rows.length) {
            return reply(renderError('No channel forward set yet — nothing to switch ' + sub + '.\nSet one first: .chfor <source channel link> to <post channel link>'));
        }
        const enabled = sub === 'on';
        await setChannelRelaysEnabled(sender, enabled);
        return reply(renderLuxe(enabled ? '📤 Channel Forward — ON' : '📤 Channel Forward — OFF', [
            enabled
                ? '🟢 Auto-forward is ON for all your channel forwards.'
                : '🔴 Auto-forward is OFF. Your forwards stay saved — switch them back anytime with .chfor on',
            `Forwards: ${rows.length}`,
            '',
            FOOTER
        ]));
    }

    // ---- .chfor <source link> to <post channel link> ----------------------
    const joined = (text || args.join(' ')).trim();
    let srcRaw, dstRaw;
    const toSplit = joined.split(/\s+to\s+/i);
    if (toSplit.length === 2) {
        [srcRaw, dstRaw] = toSplit.map(s => s.trim());
    } else {
        const parts = joined.split(/\s+/).filter(Boolean);
        if (parts.length === 2) [srcRaw, dstRaw] = parts;
    }
    if (!srcRaw || !dstRaw) {
        return reply(renderError(
            'Usage:\n' +
            '.chfor <source channel link> to <post channel link>\n' +
            '.chfor on  •  .chfor off  •  .chfor list\n\n' +
            'First link = the channel posts are taken FROM.\n' +
            'Second link = YOUR channel they are posted TO (you must be its admin).'
        ));
    }

    try {
        const src = await resolveChannel(conn, srcRaw);
        if (!src) return reply(renderError("Couldn't resolve the SOURCE channel link — check it and try again."));
        const dst = await resolveChannel(conn, dstRaw);
        if (!dst) return reply(renderError("Couldn't resolve the POST channel link — check it and try again."));

        if (src.jid === dst.jid) {
            return reply(renderError('Source and post channel are the SAME channel — that would loop its own posts back into itself. Pick a different post channel.'));
        }
        if (await wouldCreateChannelRelayCycle(src.jid, dst.jid)) {
            return reply(renderError('That forward would create a channel-to-channel loop. Remove the reverse forward first, then try again.'));
        }

        // The bot must follow the source channel to receive its posts.
        try { await conn.newsletterFollow(src.jid); } catch (_) {}

        await addChannelRelay(src.jid, dst.jid, sender);
        await enableChannelRelayPair(src.jid, dst.jid);

        return reply(renderLuxe('📤 Channel Forward — Set', [
            `📥 Source: ${labelOf(src, src.jid)}`,
            `📤 Post to: ${labelOf(dst, dst.jid)}`,
            '🟢 Status: ON',
            'New posts (photo / video / text) will now auto-post to your channel — one by one, no flooding.',
            'Manage: .chfor list  •  .chfor off  •  .chfor on',
            '',
            FOOTER
        ]));
    } catch (e) {
        return reply(renderError("Couldn't set the forward: " + e.message));
    }
});
