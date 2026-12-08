'use strict';
// ============================================================================
// lib/channel-resolve.js — resolve a WhatsApp channel link/JID to its real
// newsletter JID + name, ROBUSTLY.
//
// Why this exists (2026-12-08): Baileys rc14 resolves channel invite links
// through the WMex (GraphQL) layer — the same layer whose responses keep
// failing in this bot's console with "Unexpected token … is not valid
// JSON" (the follow/unfollow failures). On an affected session,
// conn.newsletterMetadata('invite', code) throws or returns null even for
// a perfectly valid link, so a single-session resolver wrongly reports
// "check your link". The bot runs MANY sessions, though — the mex path
// only has to work on ONE of them to resolve the link. This helper tries
// the caller's own session first, then every other connected session in
// the registry, and logs the real error when all of them fail.
// ============================================================================

const RESOLVE_TIMEOUT_MS = 8000;

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('metadata timeout')), ms))
    ]);
}

// Normalise the metadata shapes this Baileys build returns (the dashboard
// code reads the same defensive paths).
function pickJid(meta) {
    if (!meta) return null;
    const id = meta.id || meta.result?.id || null;
    return (typeof id === 'string' && id.endsWith('@newsletter')) ? id : null;
}
function pickName(meta) {
    if (!meta) return null;
    return (meta.name && typeof meta.name === 'object' ? meta.name.text : null)
        || (typeof meta.name === 'string' ? meta.name : null)
        || meta.thread_metadata?.name?.text
        || null;
}

// All currently-open sockets: the caller's own first, then the rest of
// the fleet from main.js's session registry.
function candidateSockets(ownConn) {
    const out = [];
    const seen = new Set();
    const push = (sock, number) => {
        if (!sock || typeof sock.newsletterMetadata !== 'function' || seen.has(sock)) return;
        seen.add(sock);
        out.push({ sock, number });
    };
    push(ownConn, null);
    try {
        const reg = global.__ahmadSessionRegistry;
        if (reg && reg.activeSockets) {
            for (const [number, sock] of reg.activeSockets.entries()) {
                if (reg.connectionOpenState && reg.connectionOpenState.get(number) !== true) continue;
                push(sock, number);
            }
        }
    } catch (_) {}
    return out;
}

// Resolve an invite code through any working session.
// Returns { jid, name, via } or null (with the last error logged).
async function resolveInviteCode(ownConn, code) {
    let lastErr = null;
    for (const { sock, number } of candidateSockets(ownConn)) {
        try {
            const meta = await withTimeout(sock.newsletterMetadata('invite', code), RESOLVE_TIMEOUT_MS);
            const jid = pickJid(meta);
            if (jid) return { jid, name: pickName(meta), via: number };
            lastErr = new Error('metadata returned no JID');
        } catch (e) {
            lastErr = e;
        }
    }
    console.log(`[CHRESOLVE] invite ${code} failed on every session: ${lastErr ? lastErr.message : 'unknown error'}`);
    return null;
}

// Resolve a channel by its JID (used for display names in lists).
async function resolveByJid(ownConn, jid) {
    for (const { sock } of candidateSockets(ownConn)) {
        try {
            const meta = await withTimeout(sock.newsletterMetadata('jid', jid), RESOLVE_TIMEOUT_MS);
            if (meta) return { jid, name: pickName(meta) };
        } catch (_) {}
    }
    return { jid, name: null };
}

// Full input resolution for commands: accepts a bare @newsletter JID or
// a whatsapp.com/channel/<code> link (with/without trailing /<postId>).
// Returns { jid, name } or null. A null with a WELL-FORMED link means the
// WhatsApp channel lookup itself failed on every session — NOT that the
// link is wrong; callers should word their error accordingly.
async function resolveChannel(ownConn, input) {
    input = (input || '').trim();
    if (!input) return null;
    if (input.endsWith('@newsletter')) return resolveByJid(ownConn, input);
    const match = input.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    if (!match) return null;
    return resolveInviteCode(ownConn, match[1]);
}

// True when the input at least LOOKS like a channel link/JID (so callers
// can tell "bad link" apart from "lookup failed").
function looksLikeChannelInput(input) {
    input = (input || '').trim();
    return input.endsWith('@newsletter') || /whatsapp\.com\/channel\/[A-Za-z0-9]+/.test(input);
}

module.exports = { resolveChannel, resolveInviteCode, resolveByJid, looksLikeChannelInput };
