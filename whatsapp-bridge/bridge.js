import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestWaWebVersion,
    fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.BRIDGE_PORT || 8001);
const PYTHON_BACKEND = process.env.PYTHON_BACKEND_URL || 'http://127.0.0.1:8000/api/whatsapp/inbound_json';
const MISSED_CALL_BACKEND = process.env.MISSED_CALL_BACKEND_URL || 'http://127.0.0.1:8000/api/whatsapp/missed_call';
const AUTH_DIR = path.join(__dirname, 'auth_info');

let currentQR = null;
let currentQRDataUrl = null;
let isConnected = false;
let connectedPhone = null;
let sock = null;
let connectionState = 'initializing';
let lastError = null;
let reconnectTimer = null;
let startingSock = false;
let cachedWaVersion = null;
let sockGeneration = 0;

// Track recently processed message IDs to prevent duplicate processing
const processedMsgIds = new Set();
// Track replies sent by this bot to avoid responding to our own outbound messages
const botSentTexts = new Set();

function extractText(message) {
    if (!message) return '';
    if (message.ephemeralMessage?.message) message = message.ephemeralMessage.message;
    if (message.viewOnceMessage?.message) message = message.viewOnceMessage.message;
    if (message.viewOnceMessageV2?.message) message = message.viewOnceMessageV2.message;
    if (message.documentWithCaptionMessage?.message) message = message.documentWithCaptionMessage.message;

    return message.conversation ||
           message.extendedTextMessage?.text ||
           message.imageMessage?.caption ||
           message.videoMessage?.caption ||
           message.buttonsResponseMessage?.selectedDisplayText ||
           message.templateButtonReplyMessage?.selectedId ||
           message.listResponseMessage?.title ||
           '';
}

async function resolveWaVersion(forceRefresh = false) {
    if (cachedWaVersion && !forceRefresh) return cachedWaVersion;
    try {
        const res = await Promise.race([
            fetchLatestWaWebVersion({}),
            new Promise((_, reject) => setTimeout(() => reject(new Error('WA Web version timeout')), 5000)),
        ]);
        if (res?.version && res.isLatest) {
            cachedWaVersion = res.version;
            console.log(`[WhatsApp Bridge] Resolved latest WA Web version: ${cachedWaVersion.join('.')}`);
            return cachedWaVersion;
        }
    } catch (err) {
        console.warn(`[WhatsApp Bridge] fetchLatestWaWebVersion fallback: ${err.message}`);
    }
    try {
        const res = await Promise.race([
            fetchLatestBaileysVersion({}),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Baileys version timeout')), 5000)),
        ]);
        if (res?.version) {
            cachedWaVersion = res.version;
            console.log(`[WhatsApp Bridge] Resolved Baileys WA version: ${cachedWaVersion.join('.')}`);
            return cachedWaVersion;
        }
    } catch (err) {
        console.warn(`[WhatsApp Bridge] fetchLatestBaileysVersion fallback: ${err.message}`);
    }
    return undefined;
}

function clearAuthDir() {
    if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
}

function closeExistingSock() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (sock) {
        try { sock.ev.removeAllListeners(); } catch (_) {}
        try { sock.ws?.close(); } catch (_) {}
        sock = null;
    }
}

async function startSock({ resetAuth = false, forceVersionRefresh = false } = {}) {
    if (startingSock) return;
    startingSock = true;
    const myGen = ++sockGeneration;

    try {
        closeExistingSock();

        if (resetAuth) {
            clearAuthDir();
            currentQR = null;
            currentQRDataUrl = null;
            isConnected = false;
            connectedPhone = null;
        }

        connectionState = 'connecting';
        lastError = null;

        const [{ state, saveCreds }, version] = await Promise.all([
            useMultiFileAuthState(AUTH_DIR),
            resolveWaVersion(forceVersionRefresh),
        ]);

        if (myGen !== sockGeneration) return;

        const socketOpts = {
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false,
            markOnlineOnConnect: true,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
        };
        if (version) {
            socketOpts.version = version;
        }

        sock = makeWASocket(socketOpts);

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== sockGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                currentQR = qr;
                try {
                    currentQRDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 7 });
                    connectionState = 'qr_ready';
                    lastError = null;
                } catch (err) {
                    lastError = `QR render error: ${err.message}`;
                    console.error('[WhatsApp Bridge] Error generating QR data URL:', err);
                }
                isConnected = false;
                console.log('[WhatsApp Bridge] New QR Code generated. Scan to link device.');
            }

            if (connection === 'close') {
                const errObj = lastDisconnect?.error;
                const statusCode = errObj?.output?.statusCode;
                const errMsg = errObj?.message || `Disconnected (code: ${statusCode ?? 'unknown'})`;
                const shouldResetAuth =
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === DisconnectReason.badSession ||
                    statusCode === 401;

                console.log(`[WhatsApp Bridge] Connection closed (code: ${statusCode}, msg: ${errMsg}). Reset auth: ${shouldResetAuth}`);
                isConnected = false;
                connectedPhone = null;
                connectionState = 'closed';
                lastError = errMsg;

                if (shouldResetAuth) {
                    console.log('[WhatsApp Bridge] Logged out or invalid session. Resetting auth...');
                    currentQR = null;
                    currentQRDataUrl = null;
                    clearAuthDir();
                    reconnectTimer = setTimeout(() => startSock({ resetAuth: false }), 1000);
                } else {
                    // Code 515 = restartRequired. Triggered immediately when phone scans QR or accepts pairing code.
                    const delay = statusCode === DisconnectReason.restartRequired ? 100 : 2000;
                    const refreshVer = statusCode === 405;
                    reconnectTimer = setTimeout(() => startSock({ forceVersionRefresh: refreshVer }), delay);
                }
            } else if (connection === 'open') {
                isConnected = true;
                currentQR = null;
                currentQRDataUrl = null;
                connectionState = 'open';
                lastError = null;
                const jid = sock.user?.id || '';
                connectedPhone = jid.split(':')[0] || jid.split('@')[0];
                console.log(`[WhatsApp Bridge] WhatsApp Connected successfully as +${connectedPhone}`);
            }
        });

        sock.ev.on('messages.upsert', async (upsert) => {
            if (myGen !== sockGeneration) return;
            const { messages, type } = upsert;
            console.log(`[WhatsApp Event] messages.upsert received, type=${type}, count=${messages?.length || 0}`);

            for (const msg of messages || []) {
                const msgId = msg.key?.id;
                if (!msgId || processedMsgIds.has(msgId)) continue;
                processedMsgIds.add(msgId);
                if (processedMsgIds.size > 2000) {
                    const first = processedMsgIds.values().next().value;
                    processedMsgIds.delete(first);
                }

                const remoteJid = msg.key?.remoteJid;
                if (!remoteJid) continue;
                if (remoteJid === 'status@broadcast') continue;
                if (remoteJid.endsWith('@g.us')) continue;

                const text = extractText(msg.message).trim();
                if (!text) continue;

                if (botSentTexts.has(text)) {
                    botSentTexts.delete(text);
                    continue;
                }

                const isSelfTest = remoteJid.includes(connectedPhone || '____');
                if (msg.key.fromMe && !isSelfTest) {
                    console.log(`[WhatsApp] Ignoring outgoing message sent by account owner to ${remoteJid}`);
                    continue;
                }

                const name = msg.pushName || 'WhatsApp Contact';
                const rawPhone = remoteJid.split('@')[0].split(':')[0];
                const phone = rawPhone.startsWith('+') ? rawPhone : ('+' + rawPhone);

                console.log(`[WhatsApp Inbound] From: ${name} (${phone}) [JID: ${remoteJid}] - "${text}"`);

                try {
                    const response = await fetch(PYTHON_BACKEND, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ phone, name, text }),
                    });

                    if (response.ok) {
                        const data = await response.json();
                        if (data && data.reply) {
                            const replyText = data.reply;
                            console.log(`[WhatsApp Outbound] Replying to ${remoteJid}: "${replyText.slice(0, 60)}..."`);
                            botSentTexts.add(replyText);
                            await sock.sendMessage(remoteJid, { text: replyText });
                        }
                    } else {
                        const errText = await response.text();
                        console.error('[WhatsApp Bridge] Backend returned HTTP', response.status, errText);
                    }
                } catch (err) {
                    console.error('[WhatsApp Bridge] Failed to forward message to Python backend:', err.message);
                }
            }
        });

        sock.ev.on('call', async (callEvents) => {
            if (myGen !== sockGeneration) return;
            for (const call of callEvents || []) {
                console.log(`[WhatsApp Call Event] From: ${call.from}, Status: ${call.status}, isVideo: ${call.isVideo}`);
                if (call.status === 'timeout' || call.status === 'reject') {
                    const raw = call.from.split('@')[0].split(':')[0];
                    const phone = raw.startsWith('+') ? raw : ('+' + raw);
                    console.log(`[Missed Call Intercepted] From ${phone}. Dispatching recovery flow...`);

                    try {
                        await fetch(MISSED_CALL_BACKEND, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                phone: phone,
                                name: 'Caller',
                                source: 'WhatsApp Missed Call',
                            }),
                        });
                    } catch (err) {
                        console.error('[Missed Call Error] Failed to inform backend:', err.message);
                    }
                }
            }
        });
    } catch (err) {
        connectionState = 'error';
        lastError = err.message || String(err);
        console.error('[WhatsApp Bridge] startSock error:', err);
        reconnectTimer = setTimeout(() => startSock(), 3000);
    } finally {
        startingSock = false;
    }
}

async function waitForSocketReady(timeoutMs = 12000) {
    const start = Date.now();
    let wsOpenSince = null;
    while (Date.now() - start < timeoutMs) {
        if (sock && currentQR) {
            return true;
        }
        if (sock && sock.ws?.isOpen) {
            if (!wsOpenSince) wsOpenSince = Date.now();
            if (Date.now() - wsOpenSince >= 2500) {
                return true;
            }
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    return Boolean(sock);
}

// ── HTTP API Server for Streamlit Dashboard ────────────────────────────────
const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            connected: isConnected,
            phone: connectedPhone ? `+${connectedPhone}` : null,
            qr: currentQRDataUrl,
            state: connectionState,
            error: lastError,
            version: cachedWaVersion ? cachedWaVersion.join('.') : null,
        }));
        return;
    }

    if (url.pathname === '/pairing-code' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const data = JSON.parse(body || '{}');
                const rawPhone = String(data.phone || '');
                const cleanPhone = rawPhone.replace(/\D/g, '');
                if (!cleanPhone || cleanPhone.length < 9) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Valid phone number with country code is required (e.g. 919971786873)' }));
                    return;
                }
                if (isConnected) {
                    res.writeHead(409, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: `Already connected to +${connectedPhone}. Unlink first to pair a new number.` }));
                    return;
                }

                // Start a clean unregistered socket if none exists or previous attempt wrote partial pairing creds
                const needsFreshSock = !sock || !sock.ws?.isOpen || Boolean(sock.authState?.creds?.pairingCode);
                if (needsFreshSock) {
                    await startSock({ resetAuth: true });
                    await waitForSocketReady(10000);
                    // Short settle so WhatsApp Web finishes initial handshake before companion_hello IQ
                    await new Promise((r) => setTimeout(r, 1200));
                }

                if (!sock || typeof sock.requestPairingCode !== 'function') {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Pairing service initializing. Please try again in 5 seconds.' }));
                    return;
                }

                const code = await sock.requestPairingCode(cleanPhone);
                const formatted = code ? (code.slice(0, 4) + '-' + code.slice(4)) : code;
                console.log(`[WhatsApp Bridge] Pairing code generated for ${cleanPhone}: ${formatted}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, code: formatted, raw_code: code }));
            } catch (err) {
                lastError = err.message;
                console.error('[WhatsApp Bridge] Pairing code error:', err.message);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    if (url.pathname === '/send' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const data = JSON.parse(body || '{}');
                const to = data.to;
                const text = data.text;
                if (!to || !text) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Missing to or text' }));
                    return;
                }
                if (!sock || !isConnected) {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'WhatsApp not connected' }));
                    return;
                }
                const cleanPhone = String(to).replace(/\D/g, '');
                const jid = `${cleanPhone}@s.whatsapp.net`;
                botSentTexts.add(text);
                await sock.sendMessage(jid, { text });
                console.log(`[Outbound Dispatch] Sent message to ${jid}: "${text.slice(0, 50)}..."`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, to: jid }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    if (url.pathname === '/logout' && req.method === 'POST') {
        try {
            if (sock && isConnected) {
                try {
                    await sock.logout();
                } catch (_) {}
            }
            isConnected = false;
            connectedPhone = null;
            currentQR = null;
            currentQRDataUrl = null;
            await startSock({ resetAuth: true });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: 'Session reset. Generating new QR code...' }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`[WhatsApp Bridge API] Listening on http://0.0.0.0:${PORT}`);
    startSock();
});
