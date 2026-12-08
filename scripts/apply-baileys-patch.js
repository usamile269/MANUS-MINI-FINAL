// Applies the .gcstatus media fix to @whiskeysockets/baileys WITHOUT patch-package.
// patch-package fails on Suga's builder (its own applier rejects this patch even
// though `git apply` accepts it), so we do the same two edits with plain string
// replacement. Safe: idempotent, and never fails the install — if the expected
// code is not found it warns and exits 0, so the build still goes green.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

const jobs = [
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Utils/messages.js',
    already: 'm = { groupStatusMessageV2: { message: m } };',
    anchor: '    if (shouldIncludeReportingToken(m)) {',
    insert: [
      '    // Group Status (innovatorssoft/Baileys proven): set isGroupStatus on inner',
      '    // message and wrap into groupStatusMessageV2 envelope',
      "    if (message && typeof message === 'object' && 'groupStatus' in message && !!message.groupStatus) {",
      '        const messageType = Object.keys(m)[0];',
      '        const key = m[messageType];',
      "        if (key && 'contextInfo' in key && !!key.contextInfo) {",
      '            key.contextInfo.isGroupStatus = message.groupStatus;',
      '        }',
      '        else if (key) {',
      '            key.contextInfo = {',
      '                isGroupStatus: message.groupStatus',
      '            };',
      '        }',
      '        m = { groupStatusMessageV2: { message: m } };',
      '        delete message.groupStatus;',
      '    }',
    ].join('\n'),
  },
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js',
    already: 'getMediaType(normalizeMessageContent(message) || message)',
    anchor: 'const mediaType = getMediaType(message);',
    replacement: 'const mediaType = getMediaType(normalizeMessageContent(message) || message);',
  },
  // 🆕 w:mex chunked-response fix (2026-12-08): WhatsApp now returns mex
  // result payloads split into multiple content parts; the stock
  // child.content.toString() joins array parts with COMMAS and corrupts
  // the JSON ("Unexpected token ',' ... is not valid JSON"), which broke
  // EVERY newsletter call (metadata/follow/unfollow) on every session.
  // Two jobs on mex.js: insert the reassembler helper, then use it.
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Socket/mex.js',
    already: 'mexContentToString',
    anchor: 'export const executeWMexQuery',
    insert: [
      '// AHMAD MD PATCH (2026-12-08): reassemble chunked w:mex result payloads',
      '// without separators — see scripts/apply-baileys-patch.js for why.',
      'const mexContentToString = (content) => {',
      '    if (content === null || content === undefined) {',
      "        return '';",
      '    }',
      '    if (Buffer.isBuffer(content)) {',
      "        return content.toString('utf-8');",
      '    }',
      "    if (typeof content === 'string') {",
      '        return content;',
      '    }',
      '    if (Array.isArray(content)) {',
      "        return content.map((part) => mexContentToString(part)).join('');",
      '    }',
      "    if (typeof content === 'object' && 'content' in content) {",
      '        return mexContentToString(content.content);',
      '    }',
      '    return String(content);',
      '};',
    ].join('\n'),
  },
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Socket/mex.js',
    already: 'JSON.parse(mexContentToString(child.content)',
    anchor: '        const data = JSON.parse(child.content.toString());',
    replacement: "        const data = JSON.parse(mexContentToString(child.content).replace(/^\\uFEFF/, ''));",
  },
  // 🆕 w:mex ARGO fix (2026-12-08): WhatsApp now answers mex queries in the
  // binary "Argo" format (result node format="argo") instead of JSON on the
  // newest rollout, so JSON.parse throws and every newsletter call fails —
  // this is what broke .chfor/.Jid channel-link resolution. The fields the
  // bot needs are stored as readable strings inside the Argo payload; two
  // jobs: insert the tolerant extractor, then make executeWMexQuery use it
  // whenever the response is Argo (or JSON parsing fails).
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Socket/mex.js',
    already: 'extractArgoNewsletter',
    anchor: 'export const executeWMexQuery',
    insert: [
      '// AHMAD MD PATCH (2026-12-08): WhatsApp now answers w:mex queries in the',
      '// binary "Argo" format (result node carries format="argo") instead of',
      '// JSON, for accounts on the newest rollout — Baileys\' JSON.parse then',
      '// throws and EVERY newsletter call fails (channel metadata / follow /',
      '// unfollow), which is what broke .chfor and .Jid. The Argo payload is a',
      '// schema-bound binary GraphQL encoding, but the values the bot actually',
      '// needs (newsletter JID, invite code, state, creation time, picture path,',
      '// verification, display name) are stored as plain readable strings inside',
      '// it. Extract them tolerantly and return the same object shape the JSON',
      '// path used to produce, so callers (parseNewsletterMetadata accepts any',
      '// object with a string .id) work unchanged.',
      'const extractArgoNewsletter = (content) => {',
      '    try {',
      '        const text = mexContentToString(content);',
      '        if (!text) {',
      '            return null;',
      '        }',
      '        const out = {};',
      '        const jidMatch = text.match(/\\d{8,20}@newsletter/);',
      '        if (jidMatch) {',
      '            out.id = jidMatch[0];',
      '        }',
      '        const inviteMatch = text.match(/0029[A-Za-z0-9_-]{15,}/);',
      '        if (inviteMatch) {',
      '            out.invite = inviteMatch[0];',
      '        }',
      "        if (text.includes('UNVERIFIED')) {",
      "            out.verification = 'UNVERIFIED';",
      '        }',
      "        else if (text.includes('VERIFIED')) {",
      "            out.verification = 'VERIFIED';",
      '        }',
      "        if (text.includes('ACTIVE')) {",
      "            out.state = { type: 'ACTIVE' };",
      '        }',
      '        // creation_time: a standalone 10-digit epoch-seconds value.',
      '        const ctMatch = text.match(/(^|[^\\d])(1[5-9]\\d{8})(?!\\d)/);',
      '        if (ctMatch) {',
      '            out.creation_time = parseInt(ctMatch[2], 10);',
      '        }',
      '        // picture direct_path: "<media-id>/m1/v/t24/<token>?stp=...&_nc_cat=..."',
      "        const dpMarker = '/m1/v/t24/';",
      '        const dpIdx = text.indexOf(dpMarker);',
      '        if (dpIdx > 0) {',
      '            let start = dpIdx;',
      '            while (start > 0 && /[0-9]/.test(text[start - 1])) {',
      '                start--;',
      '            }',
      '            let end = dpIdx + dpMarker.length;',
      '            while (end < text.length && /[A-Za-z0-9/&=?_%-]/.test(text[end])) {',
      '                end++;',
      '            }',
      '            if (end > start) {',
      '                out.picture = { directPath: text.slice(start, end) };',
      '                // Display name (best effort): the text chunk right after the',
      '                // picture path, up to the next long digit run / invite code.',
      '                const rest = text.slice(end, end + 400);',
      '                const stopMatch = rest.match(/\\d{10,}|0029[A-Za-z0-9_-]{15,}/);',
      '                const candidate = (stopMatch ? rest.slice(0, stopMatch.index) : rest).trim();',
      '                if (candidate && candidate.length <= 300 && /\\p{L}/u.test(candidate)) {',
      '                    out.name = candidate;',
      '                }',
      '            }',
      '        }',
      '        return out.id ? out : null;',
      '    }',
      '    catch (argoErr) {',
      '        return null;',
      '    }',
      '};',
    ].join('\n'),
  },
  {
    file: 'node_modules/@whiskeysockets/baileys/lib/Socket/mex.js',
    already: 'extractArgoNewsletter(child.content)',
    anchor: "        const data = JSON.parse(mexContentToString(child.content).replace(/^\\uFEFF/, ''));",
    replacement: [
      '        let data = null;',
      "        if (child.attrs?.format !== 'argo') {",
      '            try {',
      "                data = JSON.parse(mexContentToString(child.content).replace(/^\\uFEFF/, '')); // strip a leading BOM if present",
      '            }',
      '            catch (jsonErr) {',
      '                data = null;',
      '            }',
      '        }',
      '        if (!data) {',
      '            // Argo (binary) response — extract the newsletter fields the',
      '            // callers need instead of dying on JSON.parse.',
      '            const extracted = extractArgoNewsletter(child.content);',
      '            if (extracted && extracted.id) {',
      '                return extracted;',
      '            }',
      '            data = {};',
      '        }',
    ].join('\n'),
  },
];

for (const job of jobs) {
  const p = path.join(root, job.file);
  if (!fs.existsSync(p)) {
    console.log(`[baileys-patch] skip (not installed): ${job.file}`);
    continue;
  }
  const src = fs.readFileSync(p, 'utf8');
  if (src.includes(job.already)) {
    console.log(`[baileys-patch] already applied: ${job.file}`);
    continue;
  }
  if (job.insert) {
    const idx = src.indexOf(job.anchor);
    if (idx === -1) {
      console.log(`[baileys-patch] WARNING anchor not found, skipping: ${job.file}`);
      continue;
    }
    fs.writeFileSync(p, src.slice(0, idx) + job.insert + '\n' + src.slice(idx));
  } else {
    if (!src.includes(job.anchor)) {
      console.log(`[baileys-patch] WARNING anchor not found, skipping: ${job.file}`);
      continue;
    }
    fs.writeFileSync(p, src.replace(job.anchor, job.replacement));
  }
  console.log(`[baileys-patch] applied: ${job.file}`);
}
console.log('[baileys-patch] done.');
