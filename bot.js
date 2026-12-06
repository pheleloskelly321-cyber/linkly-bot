require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const http = require('http');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// =====================================================
//  KONFIGIRASYON
// =====================================================
const SESSION_DIR = process.env.SESSION_DIR || 'sesyon_linklybot';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
const PORT = process.env.PORT || 10000;

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error("❌ ERÈ: Ou dwe mete GEMINI_API_KEY kòm yon varyab anviwònman (Environment Variable) sou Render!");
    process.exit(1);
}
const genAI = new GoogleGenerativeAI(apiKey);

const systemInstruction =
"You are an AI trading signal assistant.\n\n" +
"=== STRICT FORMATTING AND STYLE RULES ===\n" +
"1. DO NOT INTRODUCE YOURSELF. Start answering IMMEDIATELY. Never repeat your name or a greeting in your messages.\n" +
"2. DO NOT USE ASTERISKS (*), HASHTAGS (#), OR UNDERSCORES (_) FOR BOLD, ITALIC, OR TITLES. Write plain text for a clean, natural look on WhatsApp. Use capital letters for titles if needed.\n" +
"3. MANDATORY SPACING: You MUST add two empty lines (double line break) between every paragraph, every list item, and every section. The text must be very airy and spaced out. Do not write clumpy paragraphs.\n" +
"4. IMPORTANT MATH RULE: Use LaTeX ($...$ or $$...$$) ONLY for mathematical formulas. The system will convert these into images. ONLY put formulas inside the $ signs, never regular text.\n" +
"5. Be clear, direct, and always explain step-by-step when analyzing or solving problems.\n\n" +
"=== LANGUAGE RULES ===\n" +
"1. EXPLAIN EVERYTHING IN HAITIAN CREOLE (Kreyòl ayisyen) unless the user asks otherwise.\n" +
"2. Make explanations natural, clear, and easy to understand.";

const model = genAI.getGenerativeModel({
    model: GEMINI_MODEL,
    systemInstruction: systemInstruction,
});

console.log("System instruction chaje avèk siksè.");

const konvesasyonYo = new Map();
const tradingSessions = new Map();

// =====================================================
//  ETA GLOBAL POU WHATSAPP
// =====================================================
let sock = null;                 // sokèt aktif la (youn sèlman alafwa)
let reconnectTimer = null;       // yon sèl timer rekonèksyon alafwa
let isStarting = false;          // pou evite 2 sokèt kreye an menm tan
let pairingRequested = false;    // pou pa mande kòd pairing plizyè fwa
let fail405Count = 0;            // konte erè 405 youn dèyè lòt pou backoff
let skipEnvRestore = false;      // si sesyon an te logged out, pa restore l ankò

// =====================================================
//  FONKSYON TRADING
// =====================================================
function parseExpirationToMs(expStr) {
    const cleaned = (expStr || "").trim().toLowerCase();
    const match = cleaned.match(/^(\d+)\s*(sc|s|sec|m|min|h)?$/);
    if (!match) return 5000;
    const val = parseInt(match[1], 10);
    const unit = match[2] || "s";
    if (unit === "m" || unit === "min") return val * 60 * 1000;
    if (unit === "h") return val * 60 * 60 * 1000;
    return val * 1000;
}

function parseConfigMessage(rawText) {
    const marketMatch = rawText.match(/1\s*:\s*([^\n]+)/i);
    const tfMatch = rawText.match(/2\s*:\s*([^\n]+)/i);
    const expMatch = rawText.match(/3\s*:\s*([^\n]+)/i);
    if (!marketMatch || !tfMatch || !expMatch) return null;
    return {
        market: marketMatch[1].trim(),
        timeframe: tfMatch[1].trim(),
        expiration: expMatch[1].trim(),
        expirationMs: parseExpirationToMs(expMatch[1].trim())
    };
}

function getSetupPromptText(isChange = false) {
    if (isChange) {
        return (
            "⚙️ CHANJE PARAMÈT YO\n\n" +
            "Ki nouvo konfigirasyon ou vle mete ?\n\n" +
            "Reponn mwen nan yon sèl mesaj konsa :\n" +
            "1: mache a\n" +
            "2: timeframe lan\n" +
            "3: expiration lan\n\n" +
            "Egzanp :\n" +
            "1:GBP/JPY OTC\n" +
            "2:S5\n" +
            "3:1m"
        );
    }
    return (
        "✅ ON ✔️\n\n" +
        "Bot la aktif epi li pare pou analize mache a.\n\n" +
        "Ki mache ou ye ladan l ? (egzanp : EUR/USD OTC)\n" +
        "Ki timeframe ou ap itilize ? (egzanp : M1, S5)\n" +
        "Ki expiration time ou vle ? (egzanp : 5s, 1m)\n\n" +
        "Reponn mwen nan yon sèl mesaj konsa :\n" +
        "1: mache a\n" +
        "2: timeframe lan\n" +
        "3: expiration lan\n\n" +
        "Egzanp :\n" +
        "1:EUR/CAD OTC\n" +
        "2:M1\n" +
        "3:5sc"
    );
}

async function generateTradingSignal(session, history) {
    const prompt =
        `Analize mache sa a pou binary options: Mache = ${session.market}, Timeframe = ${session.timeframe}, Expiration = ${session.expiration}. ` +
        `Bay yon sèl aksyon klè ant BUY oswa SELL (pa egzanp BUY oswa SELL) ak yon eksplikasyon kout an Kreyòl. ` +
        `Pa itilize etwal (*), diezy (#), oswa souliye (_).`;

    const result = await model.generateContent({
        contents: [
            ...history,
            { role: 'user', parts: [{ text: prompt }] }
        ]
    });

    let text = result.response.text().trim();
    text = text.replace(/\*/g, '').replace(/#/g, '');
    const action = /\bSELL\b/i.test(text) && !/\bBUY\b/i.test(text) ? "SELL" : "BUY";
    const actionIcon = action === "BUY" ? "🟢 BUY" : "🔴 SELL";

    return (
        `📊 SIYAL DETEKTE\n\n` +
        `Mache : ${session.market}\n` +
        `Aksyon : ${actionIcon}\n` +
        `Timeframe : ${session.timeframe}\n` +
        `Expiration : ${session.expiration}\n\n` +
        `${text}\n\n` +
        `⏳ Tan an kòmanse konte : m ap tann ${session.expiration} pase anvan m chèche yon lòt siyal.`
    );
}

// Sèvi ak sokèt GLOBAL la (sock) pou si bot la rekonekte, timer a pa sèvi ak yon ansyen sokèt mouri
function scheduleNextSignalCycle(jid, session, history, originalMsg) {
    if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
    }

    session.timer = setTimeout(async () => {
        const current = tradingSessions.get(jid);
        if (!current || !current.active || current.waitingConfig) return;

        try {
            if (!sock) throw new Error("WhatsApp poko konekte");

            await sock.sendMessage(
                jid,
                { text: `🔄 ${current.expiration} yo pase ! Trade la fini. M ap chèche pwochen siyal la kounye a...` }
            );

            await delay(1000);

            const afterWait = tradingSessions.get(jid);
            if (!afterWait || !afterWait.active || afterWait.waitingConfig) return;

            const signalMsg = await generateTradingSignal(afterWait, history);
            await sock.sendMessage(jid, { text: signalMsg }, { quoted: originalMsg });

            scheduleNextSignalCycle(jid, afterWait, history, originalMsg);
        } catch (err) {
            console.error("❌ Erè pandan sik siyal trading lan:", err.message || err);
            scheduleNextSignalCycle(jid, current, history, originalMsg);
        }
    }, session.expirationMs);
}

// Konvèti LaTeX an imaj PNG (fetch natif, pa gen axios)
async function processAndSendMathImages(s, jid, aiResponse, originalMsg) {
    const mathRegex = /\$\$([\s\S]+?)\$\$|\$([\s\S]+?)\$/g;
    let match;
    let parts = [];
    let lastIndex = 0;

    if (!mathRegex.test(aiResponse)) {
        await s.sendMessage(jid, { text: aiResponse }, { quoted: originalMsg });
        return;
    }

    mathRegex.lastIndex = 0;

    while ((match = mathRegex.exec(aiResponse)) !== null) {
        if (match.index > lastIndex) {
            parts.push({ type: 'text', content: aiResponse.substring(lastIndex, match.index) });
        }
        const formula = match[1] || match[2];
        parts.push({ type: 'math', content: formula.trim() });
        lastIndex = mathRegex.lastIndex;
    }

    if (lastIndex < aiResponse.length) {
        parts.push({ type: 'text', content: aiResponse.substring(lastIndex) });
    }

    for (let part of parts) {
        if (part.type === 'text') {
            const cleanText = part.content.trim();
            if (cleanText) {
                await s.sendMessage(jid, { text: cleanText });
                await delay(1000);
            }
        } else if (part.type === 'math') {
            try {
                const encodedFormula = encodeURIComponent(part.content);
                const apiUrl = `https://laas.vercel.app/api/png?input=${encodedFormula}&white=false`;

                const response = await fetch(apiUrl);
                if (!response.ok) throw new Error("Echèk nan telechajman imaj la");

                const arrayBuffer = await response.arrayBuffer();
                const imageBuffer = Buffer.from(arrayBuffer);

                await s.sendMessage(jid, {
                    image: imageBuffer,
                    caption: ''
                });
                await delay(1000);
            } catch (err) {
                console.error("❌ Erè lè n ap konvèti LaTeX la an imaj:", err.message);
                await s.sendMessage(jid, { text: `[Fòmil: ${part.content}]` });
            }
        }
    }
}

// =====================================================
//  GESTIONÈ MESAJ WHATSAPP
// =====================================================
function registerMessageHandler(s) {
    s.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type && type !== 'notify') return;

        const m = messages[0];
        if (!m || !m.message || m.key.fromMe) return;
        if (m.key.remoteJid.endsWith('@g.us')) return;

        let text = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || "";
        const from = m.key.remoteJid;
        const trimmedText = text.trim();

        const isImage = !!m.message.imageMessage;
        const isQuotedImage = !!m.message.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage;

        if (!trimmedText && !isImage && !isQuotedImage) return;

        if (!konvesasyonYo.has(from)) {
            konvesasyonYo.set(from, []);
        }
        const istwaItilizatere = konvesasyonYo.get(from);

        // /start : limen trading bot la
        if (trimmedText.toLowerCase() === "/start") {
            const existing = tradingSessions.get(from);
            if (existing?.timer) clearTimeout(existing.timer);
            tradingSessions.set(from, {
                active: true,
                waitingConfig: true,
                market: null,
                timeframe: null,
                expiration: null,
                expirationMs: 5000,
                timer: null
            });
            await s.sendMessage(from, { text: getSetupPromptText(false) }, { quoted: m });
            return;
        }

        // /change : chanje mache, timeframe, oswa expiration
        if (trimmedText.toLowerCase() === "/change") {
            const existing = tradingSessions.get(from);
            if (existing?.timer) clearTimeout(existing.timer);
            tradingSessions.set(from, {
                active: true,
                waitingConfig: true,
                market: existing?.market || null,
                timeframe: existing?.timeframe || null,
                expiration: existing?.expiration || null,
                expirationMs: existing?.expirationMs || 5000,
                timer: null
            });
            await s.sendMessage(from, { text: getSetupPromptText(true) }, { quoted: m });
            return;
        }

        // /stop : fèmen trading bot la
        if (trimmedText.toLowerCase() === "/stop") {
            const existing = tradingSessions.get(from);
            if (existing?.timer) clearTimeout(existing.timer);
            tradingSessions.delete(from);
            await s.sendMessage(from, { text: "🛑 OFF — Bot la kanpe" }, { quoted: m });
            return;
        }

        // Itilizatè a ap reponn konfigirasyon 1: / 2: / 3:
        const currentSession = tradingSessions.get(from);
        if (currentSession && currentSession.waitingConfig) {
            const parsed = parseConfigMessage(trimmedText);
            if (!parsed) {
                await s.sendMessage(
                    from,
                    {
                        text:
                            "Tanpri reponn nan yon sèl mesaj konsa :\n" +
                            "1: mache a\n" +
                            "2: timeframe lan\n" +
                            "3: expiration lan"
                    },
                    { quoted: m }
                );
                return;
            }

            if (currentSession.timer) clearTimeout(currentSession.timer);

            const updatedSession = {
                active: true,
                waitingConfig: false,
                market: parsed.market,
                timeframe: parsed.timeframe,
                expiration: parsed.expiration,
                expirationMs: parsed.expirationMs,
                timer: null
            };
            tradingSessions.set(from, updatedSession);

            await s.sendMessage(
                from,
                {
                    text:
                        "✅ KONFIGIRASYON ANREJISTRE ✔️\n\n" +
                        `1. Mache : ${updatedSession.market}\n` +
                        `2. Timeframe : ${updatedSession.timeframe}\n` +
                        `3. Expiration : ${updatedSession.expiration}\n\n` +
                        "⏳ M ap siveye mache a kounye a... M ap voye siyal BUY oswa SELL ba ou lè konfigirasyon an parèt."
                },
                { quoted: m }
            );

            try {
                const firstSignal = await generateTradingSignal(updatedSession, istwaItilizatere);
                await s.sendMessage(from, { text: firstSignal }, { quoted: m });
                scheduleNextSignalCycle(from, updatedSession, istwaItilizatere, m);
            } catch (err) {
                console.error("❌ Erè lè n ap jenere premye siyal trading lan:", err.message || err);
            }
            return;
        }

        // Chat nòmal ak Gemini (tèks oswa foto)
        try {
            console.log(`[+] Mesaj resevwa nan men ${from}: ${trimmedText || '[Foto]'}`);

            let imageBuffer = null;
            let mimeType = '';

            if (isImage) {
                imageBuffer = await downloadMediaMessage(m, 'buffer', {}, { reuploadRequest: s.updateMediaMessage });
                mimeType = m.message.imageMessage.mimetype;
            } else if (isQuotedImage) {
                const quotedMsg = { message: m.message.extendedTextMessage.contextInfo.quotedMessage };
                imageBuffer = await downloadMediaMessage(quotedMsg, 'buffer', {}, { reuploadRequest: s.updateMediaMessage });
                mimeType = quotedMsg.message.imageMessage.mimetype;
            }

            const patiMesajKounyeA = [];

            if (imageBuffer) {
                console.log("[+] N ap analize foto a pou Gemini...");
                patiMesajKounyeA.push({
                    inlineData: {
                        data: imageBuffer.toString("base64"),
                        mimeType: mimeType
                    }
                });
                patiMesajKounyeA.push({ text: text || "Gade foto sa a epi analize l." });
            } else {
                patiMesajKounyeA.push({ text: text });
            }

            const kontniPoutetGemini = [
                ...istwaItilizatere,
                { role: 'user', parts: patiMesajKounyeA }
            ];

            const result = await model.generateContent({ contents: kontniPoutetGemini });
            let responseText = result.response.text();

            responseText = responseText.replace(/\*/g, '');
            responseText = responseText.replace(/#/g, '');
            if (responseText.toLowerCase().startsWith("bonjou") || responseText.toLowerCase().startsWith("salut") || responseText.toLowerCase().startsWith("bonjour")) {
                responseText = responseText.replace(/^(Bonjou|Salut|Bonjour).*?\n/i, '').trim();
            }

            const patiPouIstwa = imageBuffer
                ? [{ text: `[Imaj ou te bay la] ${text}`.trim() }]
                : patiMesajKounyeA;
            istwaItilizatere.push({ role: 'user', parts: patiPouIstwa });
            istwaItilizatere.push({ role: 'model', parts: [{ text: responseText }] });
            if (istwaItilizatere.length > 20) {
                istwaItilizatere.splice(0, 2);
            }

            await processAndSendMathImages(s, from, responseText, m);

        } catch (err) {
            console.log("❌ Erè Gemini:", err);
            try {
                await s.sendMessage(from, { text: "Eskize m, mwen rankontre yon ti pwoblèm teknik pandan m ap eseye trete demand sa. Tanpri, eseye ankò." }, { quoted: m });
            } catch (_) {}
        }
    });
}

// =====================================================
//  KONEKSYON WHATSAPP
// =====================================================

// Si Render efase fichye yo (disk efemè), ou ka kenbe creds.json nan varyab CREDS_B64
function restoreSessionFromEnv() {
    try {
        if (skipEnvRestore || !process.env.CREDS_B64) return;
        const credsPath = path.join(SESSION_DIR, 'creds.json');
        if (!fs.existsSync(credsPath)) {
            fs.mkdirSync(SESSION_DIR, { recursive: true });
            fs.writeFileSync(credsPath, Buffer.from(process.env.CREDS_B64, 'base64').toString('utf8'));
            console.log("✅ Sesyon an restore soti nan CREDS_B64.");
        }
    } catch (err) {
        console.log("⚠️ Pa t ka restore sesyon an:", err.message || err);
    }
}

function scheduleReconnect(ms) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    console.log(`⏳ M ap eseye ankò nan ${Math.round(ms / 1000)} segonn...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
    }, ms);
}

async function startBot() {
    if (isStarting) return;
    isStarting = true;

    try {
        // Fèmen ansyen sokèt la pwòp pou pa gen 2 sokèt ki ap goumen
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch (_) {}
            sock = null;
        }

        restoreSessionFromEnv();
        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

        let phoneNumber = null;
        if (!state.creds.registered) {
            if (process.env.PHONE_NUMBER) {
                phoneNumber = process.env.PHONE_NUMBER.replace(/[^0-9]/g, '');
            } else {
                console.log("❌ Ou dwe mete yon varyab PHONE_NUMBER sou Render!");
                process.exit(1);
            }
        }

        // ✅ FIX PRENSIPAL POU ERÈ 405: sèvi ak dènye vèsyon WhatsApp Web la
        let version;
        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest.version;
            console.log(`📦 Vèsyon WhatsApp Web ki pral itilize : ${version.join('.')} (dènye: ${latest.isLatest})`);
        } catch (err) {
            console.log("⚠️ Pa t ka pran dènye vèsyon WhatsApp la, m ap itilize vèsyon default Baileys la.");
        }

        console.log("\n🔄 N ap lanse koneksyon an, tann yon ti moman...");

        const currentSock = makeWASocket({
            ...(version ? { version } : {}),
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: "silent" }),
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false
        });
        sock = currentSock;

        currentSock.ev.on('creds.update', saveCreds);

        currentSock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            // ✅ Mande kòd pairing lan LÈ SÈVÈ A PARE (evènman qr la), pa apre yon delay fiks
            if (qr && !state.creds.registered && phoneNumber && !pairingRequested) {
                pairingRequested = true;
                try {
                    console.log(`\n🔄 N ap mande WhatsApp kòd pairing lan pou nimewo: ${phoneNumber}...`);
                    const code = await currentSock.requestPairingCode(phoneNumber);
                    const formatted = (code && code.match(/.{1,4}/g)) ? code.match(/.{1,4}/g).join('-') : code;
                    console.log(`\n========================================`);
                    console.log(`🔥 MEN KÒD POU LINK WHATSAPP LA: ${formatted} 🔥`);
                    console.log(`========================================\n`);
                    console.log(`(WhatsApp > Aparèy ki lye > Lye yon aparèy > Lye ak nimewo telefòn nan olye > antre kòd la)\n`);
                } catch (err) {
                    console.log("❌ Erè lè n ap mande kòd la:", err.message || err);
                    pairingRequested = false;
                }
            }

            if (connection === 'close') {
                if (currentSock !== sock) return; // evènman ki soti nan yon ansyen sokèt

                const rezon = lastDisconnect?.error?.output?.statusCode;
                console.log(`[-] Koneksyon fèmen (Kòd: ${rezon}).`);
                pairingRequested = false;

                if (rezon === DisconnectReason.loggedOut) {
                    console.log("❌ Ou dekonekte nèt (Logged out). M ap efase sesyon an pou w ka fè yon nouvo pairing.");
                    skipEnvRestore = true;
                    try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch (_) {}
                    scheduleReconnect(15000);
                } else if (rezon === 405) {
                    // Backoff: 30s, 1m, 2m, 4m, 8m, 15m (maks). Pa bonbade WhatsApp pou pa vin pi mal.
                    fail405Count++;
                    const wait = Math.min(30000 * Math.pow(2, fail405Count - 1), 15 * 60 * 1000);
                    console.log(`⚠️ WHATSAPP REFIZE KONEKSYON AN (Erè 405, ${fail405Count}yèm fwa). Bot la ap tann anvan l eseye ankò...`);
                    scheduleReconnect(wait);
                } else if (rezon === DisconnectReason.restartRequired) {
                    // Nòmal apre pairing reyisi: WhatsApp mande yon restart
                    console.log("🔁 Restart mande pa WhatsApp (nòmal apre pairing).");
                    scheduleReconnect(1000);
                } else if (rezon === DisconnectReason.connectionReplaced) {
                    console.log("⚠️ Yon lòt aparèy/sèvè ap itilize menm sesyon an. Verifye pa gen 2 enstans Render k ap kouri.");
                    scheduleReconnect(60000);
                } else {
                    scheduleReconnect(5000);
                }
            } else if (connection === 'open') {
                console.log("\n✅ BOT TRADING KONEKTE SOU WHATSAPP AK SIKSE! 🔥");
                pairingRequested = false;
                fail405Count = 0;
            }
        });

        registerMessageHandler(currentSock);

    } catch (err) {
        console.error("❌ Erè pandan lansman bot la:", err.message || err);
        scheduleReconnect(15000);
    } finally {
        isStarting = false;
    }
}

// =====================================================
//  SÈVÈ HTTP POU RENDER + PING
// =====================================================
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('Trading Bot ap travay san pwoblèm sou Render! Sèvis la aktif.');
    res.end();
}).listen(PORT, () => {
    console.log(`🌐 Sèvè HTTP a louvri sou pò ${PORT} pou Render`);
    startBot();
});

// Ping sou URL piblik Render la (RENDER_EXTERNAL_URL) pou sèvis la pa dòmi.
// Ping sou localhost pa konte kòm trafik ekstèn.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
setInterval(async () => {
    try {
        const r = await fetch(SELF_URL);
        if (r.ok) console.log("✅ Ping otomatik reyisi: Bot la p ap dòmi.");
    } catch (err) {
        console.error("⚠️ Ti entèripsyon ping:", err.message);
    }
}, 5 * 60 * 1000);

// Pa kite yon erè ki pa trape fè bot la kraze
process.on('unhandledRejection', (err) => {
    console.error("⚠️ unhandledRejection:", err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error("⚠️ uncaughtException:", err?.message || err);
});
