require('dotenv').config();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const readline = require('readline');
const http = require('http');
// ❌ Nou retire axios la nèt paske l te lakòz erè a sou Render

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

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
    model: "gemini-3.1-flash-lite", 
    systemInstruction: systemInstruction,
});

console.log("System instruction chaje avèk siksè.");
const konvesasyonYo = new Map();
const tradingSessions = new Map();
let isPairingCodeRequested = false;
let isStartingBot = false;
let reconnectTimeout = null;

function scheduleReconnect(ms) {
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
    }
    reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null;
        startBot();
    }, ms);
}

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

function scheduleNextSignalCycle(sock, jid, session, history, originalMsg) {
    if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
    }

    session.timer = setTimeout(async () => {
        const current = tradingSessions.get(jid);
        if (!current || !current.active || current.waitingConfig) return;

        try {
            await sock.sendMessage(
                jid,
                { text: `🔄 ${current.expiration} yo pase ! Trade la fini. M ap chèche pwochen siyal la kounye a...` }
            );

            await delay(1000);

            const afterWait = tradingSessions.get(jid);
            if (!afterWait || !afterWait.active || afterWait.waitingConfig) return;

            const signalMsg = await generateTradingSignal(afterWait, history);
            await sock.sendMessage(jid, { text: signalMsg }, { quoted: originalMsg });

            scheduleNextSignalCycle(sock, jid, afterWait, history, originalMsg);
        } catch (err) {
            console.error("❌ Erè pandan sik siyal trading lan:", err.message || err);
            scheduleNextSignalCycle(sock, jid, current, history, originalMsg);
        }
    }, session.expirationMs);
}

// Fonksyon k ap sèvi ak fetch natif natal pou konvèti LaTeX an imaj PNG
async function processAndSendMathImages(sock, jid, aiResponse, originalMsg) {
    const mathRegex = /\$\$([\s\S]+?)\$\$|\$([\s\S]+?)\$/g;
    let match;
    let parts = [];
    let lastIndex = 0;
    
    if (!mathRegex.test(aiResponse)) {
        await sock.sendMessage(jid, { text: aiResponse }, { quoted: originalMsg });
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
                await sock.sendMessage(jid, { text: cleanText });
                await delay(1000);
            }
        } else if (part.type === 'math') {
            try {
                const encodedFormula = encodeURIComponent(part.content);
                const apiUrl = `https://laas.vercel.app/api/png?input=${encodedFormula}&white=false`;

                // Sèvi ak fetch natif natal la olye axios
                const response = await fetch(apiUrl);
                if (!response.ok) throw new Error("Echèk nan telechajman imaj la");
                
                const arrayBuffer = await response.arrayBuffer();
                const imageBuffer = Buffer.from(arrayBuffer);

                await sock.sendMessage(jid, { 
                    image: imageBuffer, 
                    caption: '' 
                });
                await delay(1000);
            } catch (err) {
                console.error("❌ Erè lè n ap konvèti LaTeX la an imaj:", err.message);
                await sock.sendMessage(jid, { text: `[Fòmil: ${part.content}]` });
            }
        }
    }
}

async function requestPairingCodeSafe(sock, phoneNumber) {
    if (isPairingCodeRequested || !phoneNumber || sock.authState?.creds?.registered) return;
    isPairingCodeRequested = true;
    try {
        await delay(3000);
        console.log(`\n🔄 N ap mande WhatsApp kòd pairing lan pou nimewo: ${phoneNumber}...`);
        const code = await sock.requestPairingCode(phoneNumber);
        console.log(`\n========================================`);
        console.log(`🔥 MEN KÒD POU LINK WHATSAPP LA: ${code} 🔥`);
        console.log(`========================================\n`);
        console.log(`(Tcheke kòd sa a nan 'Logs' Render yo pou w konekte Whatsapp ou)\n`);
    } catch (err) {
        console.log("❌ Erè lè n ap mande kòd la:", err.message || err);
        isPairingCodeRequested = false;
    }
}

async function startBot() {
    if (isStartingBot) return;
    isStartingBot = true;

    try {
        const { state, saveCreds } = await useMultiFileAuthState('sesyon_linklybot');
        let phoneNumber = null;

        if (!state.creds.registered) {
            if (process.env.PHONE_NUMBER) {
                phoneNumber = process.env.PHONE_NUMBER.replace(/[^0-9]/g, '');
            } else {
                console.log("❌ Ou dwe mete yon varyab PHONE_NUMBER sou Render!");
                isStartingBot = false;
                process.exit(1);
            }
        }

        console.log("\n🔄 N ap lanse koneksyon an, tann yon ti moman...");

        const sock = makeWASocket({
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: "silent" }),
            browser: Browsers.macOS('Safari'),
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000
        });

        let socketClosed = false;

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr && !sock.authState.creds.registered && phoneNumber && !socketClosed) {
                await requestPairingCodeSafe(sock, phoneNumber);
            }

            if (connection === 'close') {
                socketClosed = true;
                isPairingCodeRequested = false;
                const rezon = lastDisconnect?.error?.output?.statusCode;
                console.log(`[-] Koneksyon fèmen (Kòd: ${rezon}).`);

                if (rezon === 405) {
                    console.log("⚠️ WHATSAPP BLOKE DEMANN NAN POU 10-15 MINIT (Erè 405). Bot la ap tann 60 segonn avan l eseye ankò...");
                    scheduleReconnect(60000);
                } else if (rezon !== DisconnectReason.loggedOut) {
                    console.log("N ap rekonekte nan 10 segonn...");
                    scheduleReconnect(10000);
                } else {
                    console.log("❌ Ou dekonekte nèt (Logged out).");
                }
            } else if (connection === 'open') {
                console.log("\n✅ BOT TRADING KONEKTE SOU WHATSAPP AK SIKSE! 🔥");
                isPairingCodeRequested = false;
            }
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages }) => {
            const m = messages[0];
            if (!m.message || m.key.fromMe) return;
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

            // Kòmand /start pou limen trading bot la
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
                await sock.sendMessage(from, { text: getSetupPromptText(false) }, { quoted: m });
                return;
            }

            // Kòmand /change pou chanje mache, timeframe, oswa expiration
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
                await sock.sendMessage(from, { text: getSetupPromptText(true) }, { quoted: m });
                return;
            }

            // Kòmand /stop pou fèmen trading bot la
            if (trimmedText.toLowerCase() === "/stop") {
                const existing = tradingSessions.get(from);
                if (existing?.timer) clearTimeout(existing.timer);
                tradingSessions.delete(from);
                await sock.sendMessage(from, { text: "🛑 OFF — Bot la kanpe" }, { quoted: m });
                return;
            }

            // Si itilizatè a ap reponn konfigirasyon 1: / 2: / 3:
            const currentSession = tradingSessions.get(from);
            if (currentSession && currentSession.waitingConfig) {
                const parsed = parseConfigMessage(trimmedText);
                if (!parsed) {
                    await sock.sendMessage(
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

                await sock.sendMessage(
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
                    await sock.sendMessage(from, { text: firstSignal }, { quoted: m });
                    scheduleNextSignalCycle(sock, from, updatedSession, istwaItilizatere, m);
                } catch (err) {
                    console.error("❌ Erè lè n ap jenere premye siyal trading lan:", err.message || err);
                }
                return;
            }

            try {
                console.log(`[+] Mesaj resevwa nan men ${from}: ${trimmedText || '[Foto]'}`);

                let imageBuffer = null;
                let mimeType = '';

                if (isImage) {
                    imageBuffer = await downloadMediaMessage(m, 'buffer', { }, { reuploadRequest: sock.updateMediaMessage });
                    mimeType = m.message.imageMessage.mimetype;
                } else if (isQuotedImage) {
                    const quotedMsg = { message: m.message.extendedTextMessage.contextInfo.quotedMessage };
                    imageBuffer = await downloadMediaMessage(quotedMsg, 'buffer', { }, { reuploadRequest: sock.updateMediaMessage });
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
                
                await processAndSendMathImages(sock, from, responseText, m);

            } catch (err) {
                console.log("❌ Erè Gemini:", err);
                await sock.sendMessage(from, { text: "Eskize m, mwen rankontre yon ti pwoblèm teknik pandan m ap eseye trete demand sa. Tanpri, eseye ankò." }, { quoted: m });
            }
        });
    } catch (err) {
        console.log("❌ Erè grav nan startBot:", err.message || err);
        scheduleReconnect(10000);
    } finally {
        isStartingBot = false;
    }
}

const PORT = process.env.PORT || 10000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('Trading Bot ap travay san pwoblèm sou Render! Sèvis la aktif.');
    res.end();
}).listen(PORT, () => {
    console.log(`🌐 Sèvè HTTP a louvri sou pò ${PORT} pou Render`);
    startBot();
});

setInterval(() => {
    http.get(`http://localhost:${PORT}`, (res) => {
        if (res.statusCode === 200) {
            console.log("✅ Ping otomatik reyisi: Bot la p ap dòmi.");
        }
    }).on('error', (err) => {
        console.error("⚠️ Ti entèripsyon ping:", err.message);
    });
}, 60000);
