// WhatsApp-brug voor de assistent.
//
// Draait als "gekoppeld apparaat" van het prepaid-nummer (zoals WhatsApp Web).
// Een bericht van jouw eigen nummer (tekst, foto, spraak) gaat naar de bot (127.0.0.1/api/whatsapp),
// het antwoord gaat terug naar WhatsApp. Berichten van anderen worden genegeerd.
// In een groep reageert de bot alleen als hij met @ genoemd wordt, en altijd in gastmodus:
// je persoonlijke gegevens (agenda, notities, uitgaven, lijstjes) komen alleen in de privéchat.
// Meldingen van de bot (briefje, herinneringen) komen binnen op 127.0.0.1:8766/send.
//
// Koppelen: de brug stuurt een QR-code naar je Telegram. Scan die met de
// telefoon met het prepaid-nummer: Instellingen > Gekoppelde apparaten >
// Apparaat koppelen. Liever een code intikken? Zet WHATSAPP_PAIRING=code.

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "baileys";
import fs from "node:fs";
import http from "node:http";
import pino from "pino";
import QRCode from "qrcode";

const env = process.env;
const NUMBER = digits(env.WHATSAPP_NUMBER);              // prepaid-nummer van de bot
const ALLOWED = (env.WHATSAPP_ALLOWED || "").split(",").map(digits).filter(Boolean);
const TOKEN = env.WHATSAPP_BRIDGE_TOKEN || "";
const PORT = Number(env.WEB_PORT || 8765);
const PUSH_PORT = Number(env.WHATSAPP_PUSH_PORT || 8766);   // hier stuurt de bot meldingen heen
const MAX_MEDIA = 7_000_000;
const MAX_DOC = 10_000_000;   // PDF's voor de kluis
const AUTH_DIR = env.WHATSAPP_AUTH_DIR || "/opt/assistent/data/whatsapp-auth";
const log = pino({ level: env.WHATSAPP_LOG || "warn" });

function digits(v) {
  return String(v || "").replace(/\D/g, "").replace(/^00/, "");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Opwarmen en nachtrust (minder kans op een blokkade) ----------
// Opwarmen: de eerste 14 dagen na het koppelen hooguit 20 berichten per uur naar anderen
// (groepen en gasten). Gesprekken met jou tellen niet mee.
// Nachtrust: tussen 23:00 en 7:00 stuurt de bot niets naar groepen; dat wacht tot de ochtend.
const START_FILE = env.WHATSAPP_START_FILE || "/opt/assistent/data/whatsapp-start.json";
const WARMUP_DAYS = Number(env.WHATSAPP_OPWARM_DAGEN || 14);
const WARMUP_PER_HOUR = Number(env.WHATSAPP_OPWARM_PER_UUR || 20);
const NIGHT_FROM = 23;
const NIGHT_TO = 7;
let warmupSent = [];

function linkedSince() {
  try {
    return JSON.parse(fs.readFileSync(START_FILE, "utf8")).sinds || 0;
  } catch {
    return 0;
  }
}

function markLinked() {
  if (linkedSince()) return;
  try {
    fs.writeFileSync(START_FILE, JSON.stringify({ sinds: Date.now() }));
  } catch (e) {
    say(`Koppeldatum opslaan mislukt: ${e.message}`);
  }
}

function amsterdamHour(d = new Date()) {
  return Number(new Intl.DateTimeFormat("nl-NL", { timeZone: "Europe/Amsterdam", hour: "numeric", hourCycle: "h23" }).format(d));
}

function isNight(d = new Date()) {
  const h = amsterdamHour(d);
  return h >= NIGHT_FROM || h < NIGHT_TO;
}

function msUntilMorning() {
  let ms = 0;
  while (isNight(new Date(Date.now() + ms)) && ms < 9 * 3600_000) ms += 60_000;
  return ms;
}

async function throttle(jid) {
  if (jid.endsWith("@g.us") && isNight()) {
    await sleep(msUntilMorning() + Math.random() * 20 * 60_000);   // ergens tussen 7:00 en 7:20
  }
  if (ALLOWED.length && jid === `${ALLOWED[0]}@s.whatsapp.net`) return;   // jij: geen limiet
  const since = linkedSince();
  if (!since || Date.now() - since > WARMUP_DAYS * 86400_000) return;
  for (;;) {
    const now = Date.now();
    warmupSent = warmupSent.filter((t) => now - t < 3600_000);
    if (warmupSent.length < WARMUP_PER_HOUR) {
      warmupSent.push(now);
      return;
    }
    await sleep(3600_000 - (now - warmupSent[0]) + 1000);
  }
}

function humanDelay(text) {
  const typing = Math.min(String(text).length * 25, 3000) * (0.5 + Math.random() * 0.5);
  return Math.round(1500 + Math.random() * 1500 + typing);
}

function say(text) {
  console.log(`[whatsapp] ${text}`);
}

// Melding naar Telegram (zelfde bot en chat als de assistent).
async function telegram(text) {
  if (!env.TELEGRAM_TOKEN || !env.ALLOWED_USER_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.ALLOWED_USER_ID, text }),
    });
  } catch (e) {
    say(`Telegram-melding mislukt: ${e.message}`);
  }
}

// Telegram-opmaak omzetten naar WhatsApp-opmaak.
function toWhatsApp(text) {
  return String(text)
    .replace(/<a href="([^"]+)">([^<]*)<\/a>/g, "$2 ($1)")
    .replace(/<\/?(b|strong)>/g, "*")
    .replace(/<\/?(i|em)>/g, "_")
    .replace(/<\/?(s|strike|del)>/g, "~")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/\*\*(.+?)\*\*/g, "*$1*");
}

function messageText(m) {
  const c = m.message || {};
  return (
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    c.documentMessage?.caption ||
    c.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    ""
  ).trim();
}

// Een afzender kan als telefoonnummer of als anoniem "lid"-nummer binnenkomen.
// Beide mogen in WHATSAPP_ALLOWED staan.
function senderNumbers(key) {
  return [key.remoteJidAlt, key.participantAlt, key.remoteJid, key.participant]
    .filter((j) => j && (j.endsWith("@s.whatsapp.net") || j.endsWith("@lid")))
    .map((j) => digits(j.split("@")[0].split(":")[0]));
}

// Stuur een bericht (tekst, foto of spraak) naar de bot en krijg antwoorden terug.
async function askBot(body) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`bot gaf ${res.status}`);
  const data = await res.json();
  return { texts: data.antwoorden || [], voices: data.spraak || [], docs: data.documenten || [],
    fotos: data.fotos || [], opnieuw: data.opnieuw || "" };
}

async function sendVoice(jid, b64, quoted) {
  await current.sendMessage(
    jid,
    { audio: Buffer.from(b64, "base64"), mimetype: "audio/ogg; codecs=opus", ptt: true },
    quoted ? { quoted } : undefined,
  );
}

// Meldingen van de bot (briefje, herinneringen, nieuws) naar jouw eigen WhatsApp.
let current = null;      // huidige verbinding
let connected = false;

function startPushServer() {
  const server = http.createServer(async (req, res) => {
    const done = (code, text) => { res.writeHead(code, { "content-type": "text/plain" }); res.end(text); };
    if (req.method !== "POST" || !["/send", "/opdracht", "/leden", "/berichten"].includes(req.url)) return done(404, "onbekend");
    if (!TOKEN || req.headers["x-assistent-bridge"] !== TOKEN) return done(403, "geen toegang");
    if (!connected || !current || !ALLOWED.length) return done(503, "WhatsApp niet verbonden");
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 20_000_000) return done(413, "te groot");
    }
    try {
      const body = JSON.parse(raw || "{}");
      if (req.url !== "/send") {
        // De assistent in de bot gebruikt de brug als functie: een opdracht uitvoeren of groepsleden opvragen.
        const antwoord = req.url === "/leden" ? await membersText(current, String(body.groep || ""))
          : req.url === "/berichten" ? await messagesText(current, String(body.wie || ""), String(body.dag || ""))
          : await ownerOrder(current, String(body.tekst || ""));
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ antwoord: antwoord || "" }));
      }
      // Standaard naar jou; de bot mag ook naar een groep sturen (groepsherinneringen).
      // Een persoon mag alleen als die toegang heeft (rang A, B of C), nooit iemand op zwart of een onbekende.
      const person = typeof body.naar === "string" && body.naar.endsWith("@s.whatsapp.net")
        && (() => { const r = rankOf([digits(body.naar.split("@")[0])]); return r && r !== "ZWART"; })();
      const jid = typeof body.naar === "string" && (body.naar.endsWith("@g.us") || person) ? body.naar : `${ALLOWED[0]}@s.whatsapp.net`;
      if (jid !== `${ALLOWED[0]}@s.whatsapp.net`) {
        // Naar een groep: meteen "ok" zeggen en op de achtergrond sturen (nachtrust kan wachten).
        done(200, "ingepland");
        current.sendMessage(jid, { text: toWhatsApp(body.tekst || "") })
          .catch((e) => say(`Groepsbericht mislukt: ${e.message}`));
        return;
      }
      if (body.spraak) {
        await sendVoice(jid, body.spraak);
      } else if (body.tekst) {
        await current.sendMessage(jid, { text: toWhatsApp(body.tekst) });
      }
      done(200, "ok");
    } catch (e) {
      say(`Melding sturen mislukt: ${e.message}`);
      done(500, "mislukt");
    }
  });
  server.listen(PUSH_PORT, "127.0.0.1", () => say(`Meldingen-poort open op 127.0.0.1:${PUSH_PORT}.`));
  server.on("error", (e) => say(`Meldingen-poort kon niet open: ${e.message}`));
}

const PAIRING = (env.WHATSAPP_PAIRING || "qr").toLowerCase();   // "qr" of "code"
let qrSent = 0;

// Koppelen met QR: stuur de QR-code als foto naar Telegram. WhatsApp ververst
// de code elke minuut; we sturen er hooguit 6 en daarna pas na herstart.
async function sendQr(qr) {
  if (qrSent >= 6) {
    if (qrSent++ === 6) {
      await telegram("⏸️ Geen QR-codes meer gestuurd. Nieuwe proberen: sudo systemctl restart assistent-whatsapp");
    }
    return;
  }
  qrSent += 1;
  // Ook in de terminal: journalctl -u assistent-whatsapp -f -o cat
  console.log(`\nQR-code ${qrSent} van 6 (1 minuut geldig). Scan met WhatsApp > Gekoppelde apparaten:\n`
    + (await QRCode.toString(qr, { type: "terminal", small: true })));
  if (!env.TELEGRAM_TOKEN || !env.ALLOWED_USER_ID) {
    say("Geen Telegram-gegevens; QR alleen hier:\n" + (await QRCode.toString(qr, { type: "terminal", small: true })));
    return;
  }
  try {
    const png = await QRCode.toBuffer(qr, { width: 600, margin: 3 });
    const form = new FormData();
    form.append("chat_id", String(env.ALLOWED_USER_ID));
    form.append("caption",
      `📱 WhatsApp koppelen (code ${qrSent} van 6, geldig ±1 minuut).\n\n` +
      "Op de telefoon met het prepaid-nummer: WhatsApp > Instellingen > " +
      "Gekoppelde apparaten > Apparaat koppelen. Scan deze code.");
    form.append("photo", new Blob([png], { type: "image/png" }), "qr.png");
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendPhoto`, { method: "POST", body: form });
  } catch (e) {
    say(`QR naar Telegram sturen mislukt: ${e.message}`);
  }
}

// Koppelen met code (WHATSAPP_PAIRING=code): 8 tekens intikken op de telefoon.
async function sendPairingCode(sock) {
  if (pairingAsked || pairingTries >= 3) return;
  if (!NUMBER) {
    say("WHATSAPP_NUMBER ontbreekt; koppelen met code kan niet.");
    return;
  }
  pairingAsked = true;
  pairingTries += 1;
  try {
    const code = await sock.requestPairingCode(NUMBER);
    say(`Koppelcode: ${code}`);
    await telegram(
      `📱 WhatsApp koppelen. Koppelcode: ${code}\n\n` +
      "Op de telefoon met het prepaid-nummer: WhatsApp > Instellingen > " +
      "Gekoppelde apparaten > Apparaat koppelen > Koppelen met telefoonnummer. " +
      "Vul daar deze code in. De code werkt een paar minuten."
    );
  } catch (e) {
    say(`Koppelcode aanvragen mislukt: ${e.message}`);
  }
}

let pairingAsked = false;
let pairingTries = 0;
let failures = 0;

async function start() {
  if (!TOKEN) {
    say("WHATSAPP_BRIDGE_TOKEN ontbreekt in het instellingenbestand. Draai whatsapp-setup.sh opnieuw.");
    process.exit(1);
  }
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  const sock = makeWASocket({
    auth: state,
    version,
    logger: log,
    browser: Browsers.ubuntu("Assistent"),
    qrTimeout: 60_000,            // elke QR-code een minuut geldig, niet 20 seconden
    markOnlineOnConnect: false,   // anders krijg je op je telefoon geen meldingen meer
    syncFullHistory: false,
  });

  // Elk bericht eerst even "typen": willekeurig 1,5 tot ~6 seconden, langer bij lange tekst.
  // Zo lijkt de bot minder op een robot (kleinere kans op een blokkade).
  const rawSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    await throttle(jid);
    if (content?.text || content?.audio) {
      await sock.sendPresenceUpdate(content.audio ? "recording" : "composing", jid).catch(() => {});
      await sleep(humanDelay(content.text || ""));
    }
    return rawSend(jid, content, options);
  };
  current = sock;
  connected = false;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    if (u.qr && !sock.authState.creds.registered) {
      if (PAIRING === "code") await sendPairingCode(sock);
      else await sendQr(u.qr);
    }
    if (u.connection === "open") {
      connected = true;
      failures = 0;
      markLinked();
      say("Verbonden met WhatsApp.");
      if (pairingAsked || qrSent) await telegram("✅ WhatsApp is gekoppeld. Stuur de assistent maar een appje.");
      pairingAsked = false;
      qrSent = 0;
    }
    if (u.connection === "close") {
      connected = false;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        say("Uitgelogd door WhatsApp.");
        await telegram(
          "⚠️ WhatsApp heeft de assistent uitgelogd (ontkoppeld of nummer geblokkeerd). " +
          "Telegram werkt gewoon door. Opnieuw koppelen: sudo bash /opt/assistent/whatsapp/opnieuw-koppelen.sh"
        );
        process.exit(0);   // systemd start niet opnieuw bij exit 0 + Restart=on-failure
      }
      if (PAIRING === "code" && !sock.authState.creds.registered && code !== DisconnectReason.restartRequired) {
        pairingAsked = false;   // koppelcode verlopen: volgende poging vraagt een nieuwe
        if (pairingTries >= 3) {
          await telegram("⚠️ WhatsApp koppelen lukte niet na 3 codes. Probeer opnieuw: sudo systemctl restart assistent-whatsapp");
          process.exit(0);   // blijft uit tot je hem zelf herstart
        }
      }
      failures += 1;
      const wait = Math.min(60_000, 2_000 * failures);
      say(`Verbinding weg (code ${code}). Opnieuw over ${wait / 1000} s.`);
      if (failures === 10) await telegram("⚠️ WhatsApp-brug krijgt al een tijdje geen verbinding.");
      setTimeout(() => start().catch(fatal), wait);
    }
  });

  // Namen leren uit gedeelde geschiedenis, bijgeladen berichten en contacten (alleen naam + nummer).
  sock.ev.on("messaging-history.set", ({ messages, contacts }) => {
    for (const m of messages || []) {
      const jid = m.key?.remoteJid || "";
      if (jid.endsWith("@g.us")) rememberName(m, jid);
    }
    for (const c of contacts || []) rememberContact(c);
  });
  sock.ev.on("contacts.upsert", (list) => { for (const c of list || []) rememberContact(c); });
  sock.ev.on("contacts.update", (list) => { for (const c of list || []) rememberContact(c); });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const m of type === "notify" ? [] : messages) {
      const jid = m.key?.remoteJid || "";
      if (jid.endsWith("@g.us")) rememberName(m, jid);
    }
    if (type !== "notify") return;
    for (const m of messages) {
      try {
        await handle(sock, m);
      } catch (e) {
        say(`Bericht verwerken mislukt: ${e.message}`);
      }
    }
  });
}

function contextInfo(m) {
  const c = m.message || {};
  return (
    c.extendedTextMessage?.contextInfo ||
    c.imageMessage?.contextInfo ||
    c.videoMessage?.contextInfo ||
    c.audioMessage?.contextInfo ||
    c.documentMessage?.contextInfo ||
    {}
  );
}

// ---------- Ruis: reacties, bewerkingen, systeemberichten ----------
// Een emoji-reactie, bewerking of "bericht verwijderd" is geen vraag. Die negeert de bot helemaal
// (geen antwoord, telt niet mee voor de dagelijkse vragen van gasten).
const NOISE_KEYS = new Set(["reactionMessage", "encReactionMessage", "protocolMessage", "editedMessage",
  "pollUpdateMessage", "keepInChatMessage", "pinInChatMessage", "senderKeyDistributionMessage",
  "messageContextInfo", "deviceSentMessage", "callLogMesssage", "callLogMessage", "botInvokeMessage"]);

function contentKeys(m) {
  let c = m.message || {};
  // Verdwijnende en eenmalig-bekijken-berichten zitten een laag dieper.
  for (const wrap of ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"]) {
    if (c[wrap]?.message) c = c[wrap].message;
  }
  return Object.keys(c).filter((k) => c[k] != null);
}

function isNoise(m) {
  const keys = contentKeys(m);
  return !keys.length || keys.every((k) => NOISE_KEYS.has(k));
}

// Wat voor bericht is het? Voor het logboek en om vriendelijk te antwoorden op media zonder tekst.
function messageKind(m) {
  const keys = contentKeys(m);
  if (keys.includes("stickerMessage")) return "sticker";
  if (keys.includes("videoMessage") || keys.includes("ptvMessage")) return "video";
  if (keys.includes("audioMessage")) return "spraak";
  if (keys.includes("imageMessage")) return "foto";
  if (keys.some((k) => k.startsWith("document"))) return "document";
  if (keys.includes("locationMessage") || keys.includes("liveLocationMessage")) return "locatie";
  if (keys.includes("contactMessage") || keys.includes("contactsArrayMessage")) return "contact";
  if (keys.some((k) => k.startsWith("pollCreation"))) return "peiling";
  return "tekst";
}

// ---------- Logboek van ontvangen berichten ----------
// Zodat je de bot kunt vragen "hoeveel berichten kreeg je vandaag van Paul?". Alleen wie, waar, wanneer,
// soort en het begin van de tekst (max 120 tekens). Bewaard: 3 dagen. Alleen opvraagbaar in jouw privéchat.
const LOG_FILE = "/opt/assistent/data/whatsapp-berichten.json";
const LOG_DAYS = 3;
let msgLog = [];
try { msgLog = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch {}
let logDirty = false;
setInterval(() => {
  if (!logDirty) return;
  logDirty = false;
  const cutoff = Date.now() - LOG_DAYS * 86400_000;
  msgLog = msgLog.filter((x) => x.t >= cutoff).slice(-8000);
  try { fs.writeFileSync(LOG_FILE, JSON.stringify(msgLog)); } catch (e) { say(`Berichtenlog opslaan mislukt: ${e.message}`); }
}, 60_000);

function logIncoming(m, jid, numbers) {
  // Telefoonnummer als dat bekend is (zelfde sleutel als bij de namen), anders het anonieme lid-nummer.
  const k = m.key;
  const pn = [k.participantAlt, k.participant, k.remoteJidAlt, k.remoteJid].find((j) => j?.endsWith("@s.whatsapp.net"));
  const id = (pn ? digits(jidId(pn)) : "") || numbers[0] || jidId(jid);
  const ts = Number(m.messageTimestamp || 0) * 1000 || Date.now();
  msgLog.push({ t: ts, van: id, naam: String(m.pushName || "").slice(0, 60), chat: jid, soort: messageKind(m),
    tekst: messageText(m).slice(0, 120) });
  logDirty = true;
}

const groupNames = new Map();   // jid -> groepsnaam (cache)
async function chatName(sock, jid) {
  if (!jid.endsWith("@g.us")) return "privé";
  if (!groupNames.has(jid)) {
    try { groupNames.set(jid, (await sock.groupMetadata(jid)).subject || "groep"); } catch { return "groep"; }
  }
  return groupNames.get(jid);
}

function dayRange(dag) {
  const d = squash(dag);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (/eergisteren/.test(d)) start.setDate(start.getDate() - 2);
  else if (/gisteren/.test(d)) start.setDate(start.getDate() - 1);
  else if (/^\d{4} \d{2} \d{2}$/.test(d)) return [new Date(dag).setHours(0, 0, 0, 0), new Date(dag).setHours(24, 0, 0, 0)];
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}

function senderName(x) {
  return names[x.van]?.naam || x.naam || access[x.van]?.naam || prettyNumber(x.van);
}

// Voor jou (privéchat): wie stuurde de bot hoeveel berichten, of wat stuurde één persoon.
async function messagesText(sock, wie, dag) {
  const [from, to] = dayRange(dag || "vandaag");
  const label = /gisteren/i.test(dag) ? (/eer/i.test(dag) ? "eergisteren" : "gisteren")
    : /\d{4}-\d{2}-\d{2}/.test(dag) ? dag : "vandaag";
  const own = new Set(ALLOWED);
  const rows = msgLog.filter((x) => x.t >= from && x.t < to && !own.has(x.van));
  const since = msgLog.length ? new Date(Math.min(...msgLog.map((x) => x.t))) : null;
  const note = since && since.getTime() > from ? `\n(Ik tel pas sinds ${since.toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" })}.)` : "";
  const time = (t) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  if (wie.trim()) {
    const first = wie.trim().split(/\s+/)[0];
    const match = (w) => rows.filter((x) => nameMatches(w, senderName(x)) || nameMatches(w, x.naam)
      || (digits(w).length >= 6 && x.van.endsWith(digits(w).replace(/^0/, ""))));
    let mine = match(wie);
    if (!mine.length && first !== wie.trim()) mine = match(first);
    if (!mine.length) return `${label}: 0 berichten van ${wie} ontvangen.${note}`;
    const per = new Map();
    for (const x of mine) per.set(x.chat, (per.get(x.chat) || 0) + 1);
    const waar = [];
    for (const [chat, n] of per) waar.push(`${await chatName(sock, chat)} ${n}`);
    const last = mine.slice(-5).map((x) => `- ${time(x.t)} ${x.tekst ? `"${x.tekst}"` : `(${x.soort})`}`);
    return `${label}: ${mine.length} bericht${mine.length === 1 ? "" : "en"} van ${senderName(mine[0])} (${waar.join(", ")}).\n`
      + `Laatste:\n${last.join("\n")}${note}`;
  }
  if (!rows.length) return `${label}: nog geen berichten van anderen ontvangen.${note}`;
  const count = new Map();
  for (const x of rows) {
    const k = senderName(x);
    count.set(k, (count.get(k) || 0) + 1);
  }
  const top = [...count].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => `- ${n}: ${c}`);
  return `${label}: ${rows.length} berichten van ${count.size} mensen.\n${top.join("\n")}${note}`;
}

// Foto in het bericht zelf, of in het bericht waar iemand op reageert ("@bot maak hier een schilderij van").
// Geeft een bericht terug dat downloadMediaMessage kan ophalen, of null.
function photoMessage(m) {
  const c = m.message || {};
  const doc = c.documentMessage || c.documentWithCaptionMessage?.message?.documentMessage;
  if (c.imageMessage || doc?.mimetype?.startsWith("image/")) return { msg: m, media: c.imageMessage || doc };
  const q = contextInfo(m).quotedMessage;
  const qi = q?.imageMessage || q?.viewOnceMessageV2?.message?.imageMessage;
  if (qi) return { msg: { key: { ...m.key, id: contextInfo(m).stanzaId }, message: { imageMessage: qi } }, media: qi };
  return null;
}

async function downloadPhoto(sock, found) {
  if (!found || Number(found.media.fileLength || 0) > MAX_MEDIA) return null;
  try {
    const data = await downloadMediaMessage(found.msg, "buffer", {}, { logger: log, reuploadRequest: sock.updateMediaMessage });
    return { data: data.toString("base64"), mime: found.media.mimetype || "image/jpeg" };
  } catch (e) {
    say(`Foto ophalen mislukt: ${e.message}`);
    return null;
  }
}

async function sendPhotos(sock, jid, fotos, quoted) {
  for (const [i, f] of (fotos || []).entries()) {
    await sock.sendMessage(jid, { image: Buffer.from(f.data, "base64"), caption: toWhatsApp(f.tekst || "") },
      i === 0 && quoted ? { quoted } : undefined);
  }
}

function jidId(j) {
  return String(j || "").split("@")[0].split(":")[0];
}

// In een groep: is de bot met @ genoemd, of reageer je op een bericht van de bot?
function addressesBot(sock, m) {
  const me = [jidId(sock.user?.id), jidId(sock.user?.lid)].filter(Boolean);
  const ctx = contextInfo(m);
  const mentioned = (ctx.mentionedJid || []).some((j) => me.includes(jidId(j)));
  const repliedToBot = ctx.participant && me.includes(jidId(ctx.participant));
  return mentioned || repliedToBot;
}

// "@31612345678 hoe laat is het" -> "hoe laat is het"
function stripMentions(text) {
  return text.replace(/@\d{5,}\s*/g, "").trim();
}

// ---------- Huisgenoten (gasten) ----------
// In een groep die jij met "@bot huisgroep aan" aanzet, mogen huisgenoten vragen stellen
// over het huisrooster en algemene dingen. Ze zien niets van jouw agenda, notities of uitgaven.
// Bescherming: max WHATSAPP_GAST_MAX vragen per persoon per dag, en wie spamt
// (meer dan 5 berichten per minuut) wordt 24 uur genegeerd. WHATSAPP_BLOKKEER = vaste blokkade.

const GROUPS_FILE = env.WHATSAPP_GROUPS_FILE || "/opt/assistent/data/whatsapp-huisgroepen.json";
const GUEST_MAX = Number(env.WHATSAPP_GAST_MAX || 20);
const BLOCKED = new Set((env.WHATSAPP_BLOKKEER || "").split(",").map(digits).filter(Boolean));
const houseGroups = new Set(loadGroups());
const guestDay = new Map();      // id -> {day, count, warned}
const guestRecent = new Map();   // id -> [tijdstippen]
const guestBlockedUntil = new Map();

function loadGroups() {
  try {
    return JSON.parse(fs.readFileSync(GROUPS_FILE, "utf8"));
  } catch {
    return [];
  }
}

async function setHouseGroup(jid, on) {
  if (on) houseGroups.add(jid);
  else houseGroups.delete(jid);
  try {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify([...houseGroups]));
  } catch (e) {
    say(`Huisgroepen opslaan mislukt: ${e.message}`);
  }
}

// ---------- Toegang (rangen) ----------
// Regelen vanuit je eigen WhatsApp-chat met de bot:
//   "toegang"                      -> lijst
//   "toegang 0612345678 B"         -> rang geven (A, B, C of zwart)
//   "toegang 0612345678 B 7 dagen" -> tijdelijk
//   "toegang 0612345678 weg"       -> rang weghalen
//   "toegang Paul, Diederick uit Lange Leidse B" -> namen opzoeken in de groep, bot vraagt bevestiging
//   Of gewoon: "kan je Paul en Diederick uit de lange leidse groep toegang geven?" (via de slimme verdeler)
//   Een contact delen met de bot   -> bot vraagt welke rang
//   Onbekende stuurt een appje     -> krijgt geen antwoord; staat in je volgende ochtendbriefje
// Gasten (A/B/C) kunnen het rooster en algemene vragen stellen, nooit jouw eigen gegevens.

const ACCESS_FILE = env.WHATSAPP_ACCESS_FILE || "/opt/assistent/data/whatsapp-toegang.json";
const RANKS = {
  A: { max: Infinity, uitleg: "onbeperkt chatten" },
  B: { max: Number(env.WHATSAPP_RANG_B || 5), uitleg: "" },
  C: { max: Number(env.WHATSAPP_RANG_C || 2), uitleg: "" },
  ZWART: { max: 0, uitleg: "genegeerd" },
};
RANKS.B.uitleg = `max ${RANKS.B.max} per dag`;
RANKS.C.uitleg = `max ${RANKS.C.max} per dag`;
let access = loadAccess();
let pendingRank = null;   // {mensen: [{id, naam}], rang, dagen, tot}: wacht op jouw antwoord (30 minuten)

function loadAccess() {
  try {
    return JSON.parse(fs.readFileSync(ACCESS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveAccess() {
  try {
    fs.writeFileSync(ACCESS_FILE, JSON.stringify(access, null, 1));
  } catch (e) {
    say(`Toegang opslaan mislukt: ${e.message}`);
  }
}

// 06-12345678, +31 6 1234 5678 en 0031612345678 worden allemaal 31612345678.
function normalizeNumber(v) {
  let n = digits(v);
  if (/^0[1-9]/.test(String(v).replace(/\D/g, ""))) n = "31" + n.slice(1);
  return n;
}

function rankOf(ids) {
  const now = Date.now();
  for (const id of ids) {
    const a = access[id];
    if (!a) continue;
    if (a.tot && a.tot < now) {
      delete access[id];
      saveAccess();
      continue;
    }
    return a.rang;
  }
  return null;
}

function setRank(id, rang, naam, days) {
  writeUnknown(readUnknown().filter((x) => x.id !== id));   // is afgehandeld
  if (rang === "WEG") {
    delete access[id];
  } else {
    access[id] = { rang, naam: naam || access[id]?.naam || "", sinds: new Date().toISOString().slice(0, 10),
      ...(days ? { tot: Date.now() + days * 86400_000 } : {}) };
  }
  saveAccess();
}

function accessList() {
  const rows = Object.entries(access).map(([id, a]) => {
    const tot = a.tot ? ` (tot ${new Date(a.tot).toISOString().slice(0, 10)})` : "";
    return `• ${a.naam ? a.naam + " " : ""}+${id}: ${a.rang === "ZWART" ? "zwart" : a.rang}${tot}`;
  });
  const waiting = readUnknown().map((x) => `• ${x.naam ? x.naam + " " : ""}+${x.id}: "${x.tekst}"`);
  return "🔐 Toegang\n" + (rows.length ? rows.join("\n") : "Nog niemand.") + "\n\n" +
    (waiting.length ? "Nieuwe afzenders (nog geen rang):\n" + waiting.join("\n") + "\n\n" : "") +
    `A = ${RANKS.A.uitleg}, B = ${RANKS.B.uitleg}, C = ${RANKS.C.uitleg}, zwart = ${RANKS.ZWART.uitleg}.\n` +
    "Toevoegen: toegang 0612345678 B, toegang Paul uit Lange Leidse B, of deel een contact met mij.";
}

// Onbekenden bewaren voor het ochtendbriefje (de bot leest en leegt dit bestand).
const UNKNOWN_FILE = env.WHATSAPP_UNKNOWN_FILE || "/opt/assistent/data/whatsapp-onbekend.json";

function readUnknown() {
  try {
    return JSON.parse(fs.readFileSync(UNKNOWN_FILE, "utf8"));
  } catch {
    return [];
  }
}

function writeUnknown(list) {
  try {
    fs.writeFileSync(UNKNOWN_FILE, JSON.stringify(list.slice(-20)));
  } catch (e) {
    say(`Onbekenden opslaan mislukt: ${e.message}`);
  }
}

const unknownSeen = new Map();   // id -> laatste keer opgeslagen (spam van onbekenden kost zo niets)

function rememberUnknown(id, naam, tekst) {
  const now = Date.now();
  if (now - (unknownSeen.get(id + naam) || 0) < 600_000) return;
  unknownSeen.set(id + naam, now);
  const list = readUnknown().filter((x) => x.id !== id);
  list.push({ id, naam, tekst, op: new Date().toISOString() });
  writeUnknown(list);
}

function parseRank(word) {
  const w = String(word || "").toUpperCase();
  if (["A", "B", "C"].includes(w)) return w;
  if (["ZWART", "BLOKKEER", "BLACK"].includes(w)) return "ZWART";
  if (["WEG", "NEE", "VERWIJDER"].includes(w)) return "WEG";
  return null;
}

// Beheerberichten van de eigenaar. Geeft een antwoord, of null als het geen beheerbericht is.
// ---------- Automatische antwoorden ----------
// Jij stelt privé in: als Jan stuurt "wie heeft iets nodig van de AH" antwoord "27 stroopwafels"
// (ook: als iedereen stuurt ..., als 0612345678 stuurt ...). Bekijken: autoantwoorden.
// Weghalen: autoantwoord weg 2. Werkt in privéchats met de bot en in groepen, ook zonder @.
// De bot vergelijkt berichten alleen met jouw regels, op deze laptop; er wordt niets bewaard
// en niets gaat naar Gemini. Per regel per chat hooguit één antwoord per 10 minuten.

const AUTO_FILE = "/opt/assistent/data/whatsapp-autoantwoord.json";
const AUTO_MAX = 30;
let autoRules = [];
try { autoRules = JSON.parse(fs.readFileSync(AUTO_FILE, "utf8")); } catch {}
const autoLast = new Map();   // "regel|chat" -> tijdstip

function saveAuto() {
  try { fs.writeFileSync(AUTO_FILE, JSON.stringify(autoRules, null, 1)); } catch (e) { say(`Autoantwoord opslaan mislukt: ${e.message}`); }
}

function normText(t) {
  return String(t || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function autoMatches(rule, text) {
  const msg = normText(text), trig = normText(rule.tekst);
  if (!msg || !trig) return false;
  if ((" " + msg + " ").includes(" " + trig + " ")) return true;   // hele woorden
  // Kleine verschillen mogen ("wie heeft er iets nodig van de ah?"): 80% van de woorden moet erin staan.
  const words = trig.split(" ").filter((w) => w.length > 1);
  const have = new Set(msg.split(" "));
  return words.length >= 3 && words.filter((w) => have.has(w)).length / words.length >= 0.8;
}

function autoWho(rule) {
  return rule.wie === "*" ? "iedereen" : /^\d+$/.test(rule.wie) ? `+${rule.wie}` : rule.wie;
}

function ownerAutoCommand(m) {
  const text = messageText(m);
  if (/^\s*auto\s*antwoorden\s*\??\s*$/i.test(text)) {
    if (!autoRules.length) return 'Nog geen automatische antwoorden. Voorbeeld: als Jan stuurt "wie heeft iets nodig van de AH" antwoord "27 stroopwafels"';
    return "🤖 Automatische antwoorden:\n" + autoRules.map((r, i) =>
      `${i + 1}. als ${autoWho(r)} stuurt "${r.tekst}" → "${r.antwoord}"`).join("\n") + "\n\nWeghalen: autoantwoord weg 2";
  }
  const del = text.match(/^\s*auto\s*antwoord\s+(?:weg|verwijder|wis)\s+(\d+)\s*$/i);
  if (del) {
    const r = autoRules[Number(del[1]) - 1];
    if (!r) return "Dat nummer bestaat niet. Kijk bij: autoantwoorden";
    autoRules = autoRules.filter((x) => x !== r);
    saveAuto();
    return `Weggehaald: als ${autoWho(r)} stuurt "${r.tekst}".`;
  }
  const set = text.match(/^\s*als\s+(.+?)\s+(?:stuurt|zegt|vraagt|appt|typt)\s*:?\s*["“”'‘’]?([\s\S]+?)["“”'‘’]?\s*,?\s+(?:antwoord|zeg|stuur)\s*:?\s*["“”'‘’]?([\s\S]+?)["“”'‘’]?\s*$/i);
  if (!set) return null;
  let wie = set[1].trim().replace(/^(?:de\s+|het\s+)/i, "");
  if (/^(iemand|iedereen|wie dan ook|een persoon|elke persoon)$/i.test(wie)) wie = "*";
  else if (/^[+\d][\d\s-]{7,}$/.test(wie)) wie = normalizeNumber(wie);
  else wie = wie.toLowerCase().slice(0, 40);
  const tekst = set[2].trim().slice(0, 200), antwoord = set[3].trim().slice(0, 1000);
  if (normText(tekst).length < 2) return "Die tekst is te kort om op te reageren.";
  if (autoRules.length >= AUTO_MAX) return `Je hebt al ${AUTO_MAX} automatische antwoorden. Haal er eerst een weg.`;
  autoRules.push({ wie, tekst, antwoord });
  saveAuto();
  return `✅ Automatisch antwoord: als ${autoWho({ wie })} stuurt "${tekst}", antwoord ik "${antwoord}".\n(Alles zien: autoantwoorden)`;
}

async function autoReply(sock, m, jid, numbers) {
  if (!autoRules.length) return false;
  const text = stripMentions(messageText(m));
  if (!text) return false;
  const name = String(m.pushName || "").toLowerCase();
  for (const [i, r] of autoRules.entries()) {
    const fromOk = r.wie === "*" || numbers.includes(r.wie) || (name && !/^\d+$/.test(r.wie) && name.includes(r.wie));
    if (!fromOk || !autoMatches(r, text)) continue;
    const key = `${r.tekst}|${jid}`;
    if (Date.now() - (autoLast.get(key) || 0) < 600_000) return true;
    autoLast.set(key, Date.now());
    say(`Automatisch antwoord ${i + 1} in ${jid}.`);
    await sock.sendMessage(jid, { text: toWhatsApp(r.antwoord) }, { quoted: m });
    return true;
  }
  return false;
}

// ---------- Spelletjes: reageren op Wordle en Krillion ----------
// In groepen reageert de bot met een emoji (een reactie, geen bericht) op uitschieters:
//   Wordle 1/6 of 2/6 -> goed-emoji, 6/6 of X/6 (net of niet gehaald) -> slecht-emoji
//   Krillion "better than 98% of today's players" -> 🔥, onder de 50% -> 💩
// Krillion is meestal een screenshot: alleen schermafbeeldingen (lang en smal, geen camerafoto's)
// gaan naar de bot, die met Gemini het percentage leest.

const GAME_GOED = ["👀", "💪🏻", "🔥", "🤯", "🐐", "👑", "🚀", "🧠", "🏆", "😎", "🎯"];
const GAME_SLECHT = ["🤡", "🚮", "💩", "🫠", "💀", "🙈", "🐌", "🗑️", "😬", "🤦", "📉"];
let lastGameEmoji = "";
function pickGameEmoji(lijst) {   // willekeurig, nooit twee keer achter elkaar dezelfde
  let e;
  do { e = lijst[Math.floor(Math.random() * lijst.length)]; } while (e === lastGameEmoji && lijst.length > 1);
  return (lastGameEmoji = e);
}

function krillionEmoji(pct) {
  if (!Number.isFinite(pct)) return null;
  return pct > 97 ? pickGameEmoji(GAME_GOED) : pct < 50 ? pickGameEmoji(GAME_SLECHT) : null;
}

async function gameReaction(sock, m, jid) {
  const c = m.message || {};
  const text = messageText(m);
  let emoji = null;
  const w = text.match(/\bwordle\s+[\d.,]+\s+([1-6xX])\s*\/\s*6/i);
  if (w) {
    emoji = w[1] === "1" || w[1] === "2" ? pickGameEmoji(GAME_GOED) : /x|6/i.test(w[1]) ? pickGameEmoji(GAME_SLECHT) : null;
  } else if (/better\s+than\s+\d{1,3}\s*%/i.test(text) || (/krillion/i.test(text) && /\d{1,3}\s*%/.test(text))) {
    // tekst zoals "BETTER THAN 87% OF TODAY'S PLAYERS" (met of zonder krillion-link)
    emoji = krillionEmoji(Number((text.match(/better\s+than\s+(\d{1,3})\s*%/i) || text.match(/(\d{1,3})\s*%/))[1]));
  } else if (c.imageMessage) {
    const img = c.imageMessage;
    const h = Number(img.height || 0), wd = Number(img.width || 0);
    // Lang en smal = screenshot. Geeft WhatsApp geen maten mee, dan toch laten lezen.
    if ((wd && h && h / wd <= 1.7) || Number(img.fileLength || 0) > MAX_MEDIA) {
      say(`Spelscore: afbeelding ${wd || "?"}x${h || "?"} overgeslagen (geen screenshot).`);
      return false;
    }
    say(`Spelscore: screenshot ${wd || "?"}x${h || "?"} naar de bot.`);
    const photo = await downloadPhoto(sock, { msg: m, media: img });
    if (!photo) return false;
    try {
      const pct = Number(await callBot("/api/spelscore", photo));
      emoji = krillionEmoji(pct);
    } catch (e) {
      say(`Spelscore lezen mislukt: ${e.message}`);
    }
  }
  if (!emoji) return false;
  await sock.sendMessage(jid, { react: { text: emoji, key: m.key } });
  return true;
}

// ---------- Namen onthouden (voor "geef Paul uit de groep toegang") ----------
// WhatsApp geeft bij groepsleden alleen nummers. De bot onthoudt daarom de naam die iemand
// zelf in WhatsApp heeft ingesteld, zodra die iets in een groep zet. Alleen naam + nummer, geen berichten.
const NAMES_FILE = "/opt/assistent/data/whatsapp-namen.json";
let names = {};   // id (nummer of lid) -> {naam, nr (telefoonnummer als bekend), groepen: [jid], op}
try { names = JSON.parse(fs.readFileSync(NAMES_FILE, "utf8")); } catch {}
let namesDirty = false;
setInterval(() => {
  if (!namesDirty) return;
  namesDirty = false;
  const rows = Object.entries(names).sort((a, b) => (b[1].op || 0) - (a[1].op || 0)).slice(0, 3000);
  names = Object.fromEntries(rows);
  try { fs.writeFileSync(NAMES_FILE, JSON.stringify(names)); } catch (e) { say(`Namen opslaan mislukt: ${e.message}`); }
}, 60_000);

function rememberName(m, jid) {
  const naam = String(m.pushName || "").trim().slice(0, 60);
  if (!naam || m.key.fromMe) return;
  const k = m.key;
  const lid = [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt].find((j) => j?.endsWith("@lid"));
  const pn = [k.participantAlt, k.participant, k.remoteJidAlt, k.remoteJid].find((j) => j?.endsWith("@s.whatsapp.net"));
  const nr = pn ? digits(jidId(pn)) : "";
  const id = nr || digits(jidId(lid));
  if (!id) return;
  const old = names[id] || {};
  const groepen = jid.endsWith("@g.us") ? [...new Set([...(old.groepen || []), jid])].slice(-20) : old.groepen || [];
  if (old.naam === naam && old.nr === nr && groepen.length === (old.groepen || []).length && Date.now() - (old.op || 0) < 86400_000) return;
  names[id] = { naam, nr, lid: lid ? digits(jidId(lid)) : old.lid || "", groepen, op: Date.now() };
  namesDirty = true;
}

// Contact uit WhatsApp (eigen naam of de naam die iemand zelf instelde). Overschrijft geen naam uit een groep.
function rememberContact(c) {
  const naam = String(c?.notify || c?.name || c?.verifiedName || "").trim().slice(0, 60);
  if (!naam) return;
  const pnJid = [c.phoneNumber, c.id, c.jid].find((x) => typeof x === "string" && x.endsWith("@s.whatsapp.net"));
  const lidJid = [c.lid, c.id].find((x) => typeof x === "string" && x.endsWith("@lid"));
  const nr = pnJid ? digits(jidId(pnJid)) : "";
  const id = nr || (lidJid ? digits(jidId(lidJid)) : "");
  if (!id || names[id]?.naam) return;
  names[id] = { naam, nr, lid: lidJid ? digits(jidId(lidJid)) : "", groepen: [], op: Date.now() };
  namesDirty = true;
}

function squash(t) {
  return String(t || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]+/g, " ").trim();
}

// Lijkt "diederick" op "Diederik"? Volledige naam, een woord eruit, begin van een woord of 1 letter verschil.
function nameMatches(want, naam) {
  const w = squash(want), n = squash(naam);
  if (!w || !n) return false;
  if (n === w || n.includes(" " + w) || n.startsWith(w)) return true;
  return n.split(" ").some((part) => part === w || (w.length >= 5 && part.length >= 5 && editDistance(part, w) <= 1));
}

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// Leden van een groep als ids (telefoonnummers en lid-nummers).
async function groupMemberIds(sock, jid) {
  const ids = new Set();
  const meta = await sock.groupMetadata(jid);
  for (const p of meta.participants || []) {
    for (const x of [p.id, p.lid, p.phoneNumber]) if (x) ids.add(digits(jidId(x)));
  }
  return ids;
}

// Groepsleden met telefoonnummer (zonder jou en de bot), voor als de namen nog onbekend zijn.
async function groupMembersList(sock, jid) {
  const meta = await sock.groupMetadata(jid);
  const me = [jidId(sock.user?.id), jidId(sock.user?.lid)].map(digits).filter(Boolean);
  const out = [];
  for (const p of meta.participants || []) {
    const ids = [p.id, p.lid, p.phoneNumber].filter(Boolean).map((x) => digits(jidId(x)));
    if (ids.some((x) => me.includes(x) || ALLOWED.includes(x))) continue;
    const lid = [p.id, p.lid].find((x) => x?.endsWith("@lid"));
    const pnJid = [p.phoneNumber, p.id].find((x) => x?.endsWith("@s.whatsapp.net"));
    const nr = pnJid ? digits(jidId(pnJid)) : await phoneFor(sock, { lid: lid ? digits(jidId(lid)) : "" });
    const id = nr || ids[0];
    const naam = names[id]?.naam || Object.values(names).find((e) => e.lid && ids.includes(e.lid))?.naam || access[id]?.naam || "";
    out.push({ id, naam, verborgen: !nr });
  }
  return out;
}

// Voor de assistent in de bot: leden van een groep als tekst (naam, nummer, rang).
async function membersText(sock, groep) {
  if (!groep.trim()) return "Welke groep?";
  let found;
  try { found = await findGroup(sock, groep); } catch (e) { return `Kon de groepen niet ophalen (${e.message}).`; }
  if (!found.length) return `Ik vind geen groep "${groep}". Zit de bot erin?`;
  if (found.length > 1) return `Meerdere groepen passen: ${found.map((g) => g.subject).join(", ")}. Vraag welke.`;
  const g = found[0];
  let leden;
  try { leden = await groupMembersList(sock, g.id); } catch (e) { return `Kon de leden van ${g.subject} niet ophalen (${e.message}).`; }
  const regels = leden.map((x) => {
    const rang = rankOf([x.id]);
    return `- ${x.naam || "naam onbekend"} (${x.verborgen ? "nummer verborgen" : prettyNumber(x.id)})${rang ? `, rang ${rankName(rang)}` : ""}`;
  });
  return `Leden van ${g.subject} (zonder jou en de bot):\n${regels.join("\n") || "- niemand"}`;
}

// Voor de assistent in de bot: een vaste opdracht uitvoeren alsof jij die in je eigen chat typte.
async function ownerOrder(sock, tekst) {
  tekst = tekst.trim();
  if (!tekst) return "Lege opdracht.";
  const jid = `${ALLOWED[0]}@s.whatsapp.net`;
  const fake = { key: { remoteJid: jid, fromMe: false, id: `opdracht-${Date.now()}` }, message: { conversation: tekst } };
  if (/^toegang\b/i.test(tekst)) {
    const r = await ownerAccessCommand(sock, fake);
    // De bot heeft de rang al met jou afgesproken: niet nog eens "ja of nee" vragen.
    const p = pendingRank;
    if (p && p.rang && !p.kies && /Antwoord ja of nee\.?/.test(r || "")) {
      pendingRank = null;
      const extra = String(r).split("\n\n").slice(2).join("\n\n");
      return [applyPending(p, p.rang, p.dagen), extra].filter(Boolean).join("\n\n");
    }
    return r || "";
  }
  const r = ownerAutoCommand(fake) || (await ownerPlanCommand(sock, fake)) || (await ownerGroupCommand(sock, fake))
      || (await ownerNaturalGroupCommand(sock, fake)) || (await ownerAccessCommand(sock, fake));
  return r || "";
}

// Telefoonnummer bij een lid-nummer, als WhatsApp dat prijsgeeft.
async function phoneFor(sock, entry) {
  if (entry.nr) return entry.nr;
  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(`${entry.lid}@lid`);
    if (pn) return digits(jidId(pn));
  } catch {}
  return "";
}

function prettyNumber(id) {
  return /^316\d{8}$/.test(id) ? `06 ${id.slice(3, 7)} ${id.slice(7)}` : `+${id}`;
}

function rankName(r) {
  return r === "ZWART" ? "zwart" : r;
}

function rankQuestion() {
  return `Welke rang? Antwoord met A, B, C, zwart of nee.\nA = ${RANKS.A.uitleg}, B = ${RANKS.B.uitleg}, C = ${RANKS.C.uitleg}.`;
}

function applyPending(p, rang, days) {
  if (!p.mensen.length) {
    pendingRank = p.kies ? { ...p, rang, tot: Date.now() + 1800_000 } : null;
    return p.kies ? `Wie? Stuur de nummers uit de lijst, bijvoorbeeld: 1 en 2${rang ? "" : " B"}` : "Ik weet niet meer wie. Vraag het opnieuw.";
  }
  if (rang === "WEG" && !p.weg) return `Oké, ${p.mensen.map((x) => x.naam || "+" + x.id).join(" en ")} krijgt geen toegang.`;
  for (const x of p.mensen) setRank(x.id, rang, x.naam, days);
  const wie = p.mensen.map((x) => x.naam || prettyNumber(x.id)).join(" en ");
  if (rang === "WEG") return `✅ ${wie}: toegang weggehaald.`;
  return `✅ ${wie} ${p.mensen.length > 1 ? "hebben" : "heeft"} nu rang ${rankName(rang)}${days ? ` voor ${days} dagen` : ""}.`;
}

// "toegang Paul, Diederick uit LangeLeidseClosers rang B"   (zo schrijft de slimme verdeler het)
// "toegang Paul uit lange leidse"                           (dan vraagt de bot de rang)
async function accessByName(sock, rest) {
  const a = rest.match(/^(?:voor\s+)?(.+?)(?:\s+(?:uit|in)\s+(?:de\s+)?(?:groep\s+)?(.+?))?(?:\s+(?:rang|als|met\s+rang)\s+(\S+))?(?:\s+(\d+)\s*dag(?:en)?)?\s*[.!?]?$/i);
  if (!a) return null;
  const rangWord = (a[3] || "").replace(/[.!?]$/, "");
  const rang = rangWord && rangWord !== "?" ? parseRank(rangWord) : null;
  if (rangWord && rangWord !== "?" && !rang) return "Die rang ken ik niet. Kies A, B, C, zwart of weg.";
  const wanted = a[1].split(/\s*(?:,|\ben\b|&|\+)\s*/i).map((x) => x.trim()).filter(Boolean).slice(0, 10);
  if (!wanted.length) return null;

  // Welke groep(en)? Genoemd: alleen die. Anders: overal waar de bot de naam zag.
  let group = null, members = null;
  if (a[2]) {
    let found;
    try { found = await findGroup(sock, a[2]); } catch (e) { return `Kon de groepen niet ophalen (${e.message}).`; }
    if (!found.length) return `Ik vind geen groep "${a[2]}". Zit de bot erin?`;
    if (found.length > 1) return `Meerdere groepen passen: ${found.map((g) => g.subject).join(", ")}. Wees iets preciezer.`;
    group = found[0];
    try { members = await groupMemberIds(sock, group.id); } catch { members = null; }
  }

  const mensen = [], missing = [], double = [];
  for (const w of wanted) {
    if (/^[+\d][\d\s-]{7,}$/.test(w)) {
      mensen.push({ id: normalizeNumber(w), naam: "" });
      continue;
    }
    let hits = Object.entries(names).filter(([id, e]) => nameMatches(w, e.naam) &&
      (!group || (e.groepen || []).includes(group.id) || members?.has(id) || (e.lid && members?.has(e.lid))));
    // Ook iemand met al een rang mag (rang wijzigen).
    for (const [id, x] of Object.entries(access)) {
      if (x.naam && nameMatches(w, x.naam) && !hits.some(([hid, e]) => hid === id || e.nr === id)) hits.push([id, { naam: x.naam, nr: id }]);
    }
    if (!hits.length) { missing.push(w); continue; }
    // Precies dezelfde naam wint van "lijkt erop".
    const exact = hits.filter(([, e]) => squash(e.naam).split(" ").includes(squash(w)) || squash(e.naam) === squash(w));
    if (exact.length) hits = exact;
    if (hits.length > 1) { double.push(`${w}: ${hits.map(([id, e]) => `${e.naam} (${prettyNumber(e.nr || id)})`).join(", ")}`); continue; }
    const [id, e] = hits[0];
    const nr = await phoneFor(sock, { nr: e.nr, lid: e.lid || (e.nr ? "" : id) });
    mensen.push({ id: nr || id, naam: e.naam, verborgen: !nr });
  }

  const waar = group ? ` in ${group.subject}` : "";
  if (missing.length && group) {
    // Namen nog niet geleerd: laat de leden met nummer zien, jij kiest.
    let leden = [];
    try { leden = (await groupMembersList(sock, group.id)).filter((x) => !mensen.some((y) => y.id === x.id)); } catch {}
    if (leden.length) {
      pendingRank = { mensen, kies: leden, rang, dagen: a[4] ? Number(a[4]) : 0, weg: rang === "WEG", tot: Date.now() + 1800_000 };
      const regels = leden.map((x, i) => `${i + 1}. ${x.naam ? x.naam + " " : ""}(${x.verborgen ? "nummer verborgen" : prettyNumber(x.id)})`);
      return [
        mensen.length ? `Gevonden: ${mensen.map((x) => x.naam || prettyNumber(x.id)).join(" en ")}.` : "",
        `${missing.join(" en ")} ken ik nog niet bij naam. Leden van ${group.subject}:\n${regels.join("\n")}`,
        `Welke krijgen toegang? Antwoord bijvoorbeeld: 1 en 2 B${rang ? ` (of 1 en 2, dan rang ${rankName(rang)})` : ""}. Nee = stoppen.\n` +
          `A = ${RANKS.A.uitleg}, B = ${RANKS.B.uitleg}, C = ${RANKS.C.uitleg}.`,
        ...(double.length ? ["Meerdere mensen passen, wees preciezer:\n" + double.join("\n")] : []),
      ].filter(Boolean).join("\n\n");
    }
  }
  const notes = [];
  if (missing.length) {
    notes.push(`${missing.join(" en ")} ken ik nog niet${waar}. Ik leer namen zodra iemand iets in een groep zet. ` +
      "Of stuur hun contact hierheen.");
  }
  if (double.length) notes.push("Meerdere mensen passen, wees preciezer (of gebruik het nummer):\n" + double.join("\n"));
  if (!mensen.length) return notes.join("\n\n");

  const lijst = mensen.map((x) => `• ${x.naam || "?"} (${x.verborgen ? "nummer verborgen door WhatsApp" : prettyNumber(x.id)})`).join("\n");
  pendingRank = { mensen, rang, dagen: a[4] ? Number(a[4]) : 0, weg: rang === "WEG", tot: Date.now() + 1800_000 };
  const kop = `Gevonden${waar}:\n${lijst}`;
  const vraag = rang
    ? `${rang === "WEG" ? "Toegang weghalen" : `Rang ${rankName(rang)} geven`}${pendingRank.dagen ? ` voor ${pendingRank.dagen} dagen` : ""}? Antwoord ja of nee.`
    : rankQuestion();
  return [kop, vraag, ...notes].join("\n\n");
}

// Antwoord op de ledenlijst lezen: "1 en 2 B", "1 is paul, 2 is diederick", "1. (06 ...) paul", "allebei C".
function parsePick(text, max) {
  let t = String(text).replace(/\+?\(?\b0?6[\d\s-]{8,}\)?|\+31[\d\s-]{9,}/g, " ");   // telefoonnummers eruit
  let dagen = 0;
  t = t.replace(/(\d+)\s*dag(?:en)?/i, (_, d) => { dagen = Number(d); return " "; });
  let rang = null;
  t = t.replace(/(?:\brang\s+|\s)([abc]|zwart)\s*[.!]?\s*$/i, (_, r) => { rang = parseRank(r); return " "; });
  const nrs = [], labels = {};
  if (/\b(alle(?:bei|maal)?|beide|iedereen)\b/i.test(t)) {
    for (let i = 1; i <= max; i++) nrs.push(i);
  } else {
    const re = /\b(\d{1,2})\b[\s.:=)\-]*(?:is\s+|=\s*)?([\p{L}][\p{L}'-]+)?/giu;
    let mm;
    while ((mm = re.exec(t))) {
      const n = Number(mm[1]);
      if (n < 1 || n > max || nrs.includes(n)) continue;
      nrs.push(n);
      const w = mm[2] && !/^(en|is|de|het|rang|nummer|en|and)$/i.test(mm[2]) ? mm[2] : "";
      if (w) labels[n] = w[0].toUpperCase() + w.slice(1);
    }
  }
  if (!nrs.length) return null;
  // Een gewone vraag met een getal erin ("trein om 2 uur") is geen keuze.
  if (/\b(uur|om|trein|morgen|vandaag|minuten|euro|keer)\b|\d[:.]\d/i.test(t)) return null;
  const words = t.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;
  const labeled = nrs.every((n) => labels[n]);
  if (words > 6 && !labeled) return null;
  return { nrs, labels, rang, dagen };
}

async function ownerAccessCommand(sock, m) {
  const c = m.message || {};
  const card = c.contactMessage || c.contactsArrayMessage?.contacts?.[0];
  if (card?.vcard) {
    const num = (card.vcard.match(/waid=(\d+)/) || card.vcard.match(/TEL[^:]*:([+\d\s-]+)/) || [])[1];
    if (!num) return "Ik zie geen telefoonnummer in dat contact.";
    pendingRank = { mensen: [{ id: normalizeNumber(num), naam: card.displayName || "" }], rang: null, dagen: 0,
      tot: Date.now() + 1800_000 };
    return `Welke rang krijgt ${card.displayName || "+" + normalizeNumber(num)}? Antwoord met A, B, C, zwart of nee.\n` +
      `A = ${RANKS.A.uitleg}, B = ${RANKS.B.uitleg}, C = ${RANKS.C.uitleg}.`;
  }
  const text = messageText(m);
  if (pendingRank && pendingRank.tot < Date.now()) pendingRank = null;
  if (pendingRank) {
    const p = pendingRank;
    const pick = p.kies && parsePick(text, p.kies.length);
    if (pick) {
      const chosen = pick.nrs.map((n) => ({ ...p.kies[n - 1], naam: pick.labels[n] || p.kies[n - 1].naam }));
      for (const x of chosen) if (x.naam && !names[x.id]?.naam) { names[x.id] = { naam: x.naam, nr: x.verborgen ? "" : x.id, groepen: [], op: Date.now() }; namesDirty = true; }
      const rang = pick.rang || p.rang;
      const mensen = [...p.mensen.filter((x) => !chosen.some((c) => c.id === x.id)), ...chosen];
      const q = { ...p, mensen, dagen: pick.dagen || p.dagen };
      if (!rang) {
        pendingRank = q;   // ledenlijst blijft geldig: "2 is diederick" mag er nog bij
        return `Gekozen: ${mensen.map((x) => x.naam ? `${x.naam} (${prettyNumber(x.id)})` : prettyNumber(x.id)).join(" en ")}. ` +
          `Nog iemand? Stuur het nummer uit de lijst. Anders: ${rankQuestion()}`;
      }
      pendingRank = null;
      return applyPending(q, rang, q.dagen);
    }
    if (/\b(opties|rangen|wat betekent|welke rang|wat zijn|uitleg)\b/i.test(text)) {
      return `Rangen: A = ${RANKS.A.uitleg}, B = ${RANKS.B.uitleg}, C = ${RANKS.C.uitleg}, zwart = ${RANKS.ZWART.uitleg}.\n` +
        "Ze kunnen dan de bot vragen stellen en het rooster gebruiken, nooit jouw agenda, notities of uitgaven.\n" +
        (p.kies ? "Antwoord bijvoorbeeld: 1 en 2 B" : "Antwoord met A, B, C of zwart.");
    }
    if (p.rang && /^\s*(ja|jep|yes|ok(?:é|e|ay)?|klopt|prima|doe maar|graag)\b[\s.!]*$/i.test(text)) {
      pendingRank = null;
      return applyPending(p, p.rang, p.dagen);
    }
    if (/^\s*(nee|nope|no|stop|laat maar|toch niet)\b[\s.!]*$/i.test(text)) {
      pendingRank = null;
      return "Oké, niets veranderd.";
    }
    const r = text.match(/^\s*(?:rang\s+)?([a-z]+)(?:\s+(\d+)\s*dag(?:en)?)?\s*[.!]?\s*$/i);
    const rang = r && parseRank(r[1]);
    if (rang) {
      pendingRank = null;
      return applyPending(p, rang, r[2] ? Number(r[2]) : p.dagen);
    }
  }
  const t = text.match(/^\s*toegang\b\s*(.*)$/i);
  if (!t) return null;
  const rest = t[1].trim();
  if (!rest) return accessList();
  const a = rest.match(/^([+\d][\d\s-]{6,})\s+(?:rang\s+)?([a-z]+)(?:\s+(\d+)\s*dag(?:en)?)?\s*$/i);
  const rang = a && parseRank(a[2]);
  if (rang) {
    const id = normalizeNumber(a[1]);
    const naam = access[id]?.naam || names[id]?.naam || "";
    setRank(id, rang, naam, a[3] ? Number(a[3]) : 0);
    const wie = naam ? `${naam} (${prettyNumber(id)})` : prettyNumber(id);
    return rang === "WEG" ? `${wie} heeft geen rang meer.` :
      `✅ ${wie} heeft nu rang ${rankName(rang)}${a[3] ? ` voor ${a[3]} dagen` : ""}.`;
  }
  return (await accessByName(sock, rest)) ||
    "Gebruik: toegang 0612345678 B (A, B, C, zwart of weg), of: toegang Paul uit Lange Leidse B. Alles zien: toegang";
}

// ---------- Vanuit je privéchat iets in een groep zetten ----------
//   "stuur naar Lange Leidse: wie heeft mijn fiets geleend?"
//   "stuur rooster naar Lange Leidse"   -> zet het huisrooster in die groep
//   "herinner Lange Leidse: elke dinsdag om 20:00 papier aan de straat" -> groepsherinnering
//   "rooster in Lange Leidse aan" (of "... aan om 18:00", "... uit") -> rooster vanzelf bij elke nieuwe periode
// De groepsnaam mag een deel van de naam zijn (hoofdletters maken niet uit).

async function findGroup(sock, name) {
  const groups = Object.values(await sock.groupFetchAllParticipating());
  const want = name.trim().toLowerCase().replace(/^de\s+/, "");
  if (/^(huisgroep|huis)$/.test(want) && houseGroups.size) {
    const house = groups.filter((g) => houseGroups.has(g.id));
    if (house.length) return house;
  }
  const exact = groups.filter((g) => (g.subject || "").toLowerCase() === want);
  const partial = groups.filter((g) => (g.subject || "").toLowerCase().includes(want));
  if (exact.length || partial.length) return exact.length ? exact : partial;
  // "lange leidse" vindt ook "LangeLeidseClosers": zonder spaties en tekens vergelijken
  const squash = (t) => String(t || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
  const w = squash(want);
  return w.length >= 3 ? groups.filter((g) => squash(g.subject).includes(w)) : [];
}

// ---------- Plannen: bericht inplannen, iemand herinneren, rondvraag ----------
// "stuur morgen om 9 naar de huisgroep: vergeet de huur niet"   (ook naar iemand met toegang)
// "herinner Jan vrijdag om 18:00 aan de vuilnis"                 (Jan moet toegang hebben)
// "vraag in de huisgroep wie zaterdag kan"  of  "vraag in Lange Leidse tot 20:00: wie eet er mee?"
//   -> de bot stelt de vraag, verzamelt de antwoorden (standaard 3 uur) en stuurt jou een overzicht.
// "stop rondvraag" -> nu afronden.

function findPerson(name) {
  const want = String(name).trim().toLowerCase();
  if (/^[+\d][\d\s-]{7,}$/.test(want)) {
    const id = normalizeNumber(want);
    return access[id] && access[id].rang !== "ZWART" ? [{ id, naam: access[id].naam || `+${id}` }] : [];
  }
  return Object.entries(access)
    .filter(([, a]) => a.rang !== "ZWART" && a.naam && a.naam.toLowerCase().split(/\s+/).concat(a.naam.toLowerCase()).includes(want))
    .map(([id, a]) => ({ id, naam: a.naam }));
}

async function findTarget(sock, name) {
  const people = findPerson(name);
  if (people.length) return people.map((p) => ({ id: `${p.id}@s.whatsapp.net`, subject: p.naam, persoon: true }));
  return findGroup(sock, name);
}

const ROUND_FILE = "/opt/assistent/data/whatsapp-rondvraag.json";
let rounds = [];
try { rounds = JSON.parse(fs.readFileSync(ROUND_FILE, "utf8")); } catch {}
function saveRounds() {
  try { fs.writeFileSync(ROUND_FILE, JSON.stringify(rounds)); } catch (e) { say(`Rondvraag opslaan mislukt: ${e.message}`); }
}

function roundCollect(m, jid, numbers) {
  const r = rounds.find((x) => x.jid === jid);
  if (!r || m.key.fromMe) return;
  const tekst = stripMentions(messageText(m));
  if (!tekst || r.antwoorden.length >= 150) return;
  r.antwoorden.push({ naam: m.pushName || numbers[0] || "iemand", tekst: tekst.slice(0, 300) });
  saveRounds();
}

async function roundFinish(r) {
  rounds = rounds.filter((x) => x !== r);
  saveRounds();
  let text;
  try {
    text = await callBot("/api/rondvraag", { vraag: r.vraag, groep: r.naam, antwoorden: r.antwoorden });
  } catch (e) {
    text = `📣 Rondvraag in ${r.naam} klaar, maar samenvatten lukte niet (${e.message}). ` +
      r.antwoorden.map((a) => `${a.naam}: ${a.tekst}`).join(" | ").slice(0, 1500);
  }
  if (current && connected) await current.sendMessage(`${ALLOWED[0]}@s.whatsapp.net`, { text: toWhatsApp(text) });
}

setInterval(() => {
  for (const r of rounds.filter((x) => x.tot <= Date.now())) {
    roundFinish(r).catch((e) => say(`Rondvraag afronden mislukt: ${e.message}`));
  }
}, 60_000);

function untilTime(hhmm) {
  if (!hhmm) return Date.now() + 3 * 3600_000;
  const [h, mi] = hhmm.replace(".", ":").split(":").map(Number);
  const now = new Date();
  const local = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Amsterdam" }));
  const target = new Date(local);
  target.setHours(h, mi || 0, 0, 0);
  if (target <= local) target.setDate(target.getDate() + 1);
  return Date.now() + (target - local);
}

async function ownerPlanCommand(sock, m) {
  const text = messageText(m).trim();
  if (/^stop\s+(?:de\s+)?rondvraag\s*[.!]?$/i.test(text)) {
    if (!rounds.length) return "Er loopt geen rondvraag.";
    const r = rounds[rounds.length - 1];
    await roundFinish(r);
    return `✅ Rondvraag in ${r.naam} afgerond.`;
  }
  const ask = text.match(/^vraag\s+(?:in|aan)\s+(?:de\s+groep\s+)?(.+?)(?:\s+tot\s+(\d{1,2}(?:[:.]\d{2})?))?\s*:\s*([\s\S]+)$/i)
    || text.match(/^vraag\s+(?:in|aan)\s+(?:de\s+groep\s+)?(\S+(?:\s\S+)?)()\s+((?:wie|of|wat|wanneer|hoeveel|welke|waar)\b[\s\S]+?)(?:\s+en\s+(?:meld|laat|vertel|zeg|stuur)\b[\s\S]*)?$/i);
  const plan = !ask && text.match(/^(?:stuur|zeg)\s+(.+?)\s+(?:naar|in|tegen)\s+(?:de\s+groep\s+)?([^:]+?)\s*:\s*([\s\S]+)$/i);
  // "herinner Lange Leidse: ..." (met dubbele punt) is een groepsherinnering, die regelt ownerGroupCommand.
  const remind = !ask && !plan && !/^herinner\s+[^:]+:(?!\d)/i.test(text) && text.match(/^herinner\s+(?!me\b|mij\b|ons\b|de\s+groep\b)([^\s:]+)\s+([^:][\s\S]+)$/i);
  if (!ask && !plan && !remind) return null;
  let found;
  try {
    found = ask ? await findGroup(sock, ask[1]) : plan ? await findTarget(sock, plan[2]) : findPerson(remind[1])
      .map((p) => ({ id: `${p.id}@s.whatsapp.net`, subject: p.naam, persoon: true }));
  } catch (e) {
    return `Kon de groepen niet ophalen (${e.message}).`;
  }
  if (!found.length) {
    if (remind) {
      // "herinner morgen ..." is voor jezelf (gaat naar de bot). Lijkt het op een naam of nummer, dan zeggen we het.
      const w = remind[1];
      const timeWord = /^(morgen|vandaag|overmorgen|vanavond|vanmiddag|vanochtend|vannacht|straks|zo|om|over|elke|iedere|elk|volgende|komende|deze|aan|dat|het|de|een|in|op|eens|nog|even|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|ma|di|wo|do|vr|za|zo)$/i;
      if (timeWord.test(w) || !(/^[A-ZÀ-Ý]/.test(w) || /^[+\d][\d-]{7,}$/.test(w))) return null;
      return `${w} heeft nog geen toegang tot de bot, dus ik kan ${w} geen herinnering sturen. ` +
        `Stuur eerst het contact van ${w} hierheen en kies een rang (bijvoorbeeld C).`;
    }
    return `Ik vind geen groep of persoon "${(ask || plan)[ask ? 1 : 2]}". Personen moeten toegang hebben (toegang 06... B).`;
  }
  if (found.length > 1) return `Meerdere passen: ${found.map((g) => g.subject).join(", ")}. Wees iets preciezer.`;
  const target = found[0];
  if (ask) {
    if (rounds.some((r) => r.jid === target.id)) return `Er loopt al een rondvraag in ${target.subject}. Stop die eerst met: stop rondvraag`;
    let vraag = ask[3].trim().replace(/[.!]+$/, "");
    if (!vraag.endsWith("?")) vraag += "?";
    vraag = vraag[0].toUpperCase() + vraag.slice(1);
    const tot = untilTime(ask[2]);
    rounds.push({ jid: target.id, naam: target.subject, vraag, tot, antwoorden: [] });
    saveRounds();
    const klok = new Date(tot).toLocaleTimeString("nl-NL", { timeZone: "Europe/Amsterdam", hour: "2-digit", minute: "2-digit" });
    await sock.sendMessage(target.id, { text: `📣 Rondvraag: ${vraag}\n(Antwoord gewoon hier in de groep, tot ${klok}.)` });
    return `📣 Gevraagd in ${target.subject}. Om ${klok} krijg je het overzicht (eerder: stop rondvraag).`;
  }
  try {
    if (plan && /^(dit|dat|het|even|nu|meteen|direct)$/i.test(plan[1].trim())) {
      await sock.sendMessage(target.id, { text: toWhatsApp(plan[3].trim()) });
      return `✅ Gestuurd naar ${target.subject}.`;
    }
    if (plan) {
      return await callBot("/api/groepherinnering", { jid: target.id, naam: target.subject,
        tekst: `herinner me ${plan[1]} bericht`, bericht: plan[3].trim() });
    }
    return await callBot("/api/groepherinnering", { jid: target.id, naam: target.subject, tekst: `herinner me ${remind[2].trim()}` });
  } catch (e) {
    return `Dat lukte niet (${e.message}).`;
  }
}

// Gewone zin met een groep erin: "kan je in de lange leidse groep elke maandag om 21:45 een melding
// sturen: vergeet het afval niet". Wat na de dubbele punt staat, gaat precies zo naar de groep.
async function ownerNaturalGroupCommand(sock, m) {
  const text = messageText(m).trim();
  if (!/(herinner|herinnering|melding|bericht|stuur|sturen|zeg|zeggen|appen|elke|iedere|om\s+\d)/i.test(text)) return null;
  const g = text.match(/\b(?:in|naar|aan)\s+de\s+groep\s+([\p{L}\d][\p{L}\d'\-]{1,30})/iu)
    || text.match(/\b(?:in|naar|aan)\s+(?:de\s+)?([\p{L}\d][\p{L}\d '\-]{1,40}?)[\s-]*groep\b/iu);
  if (!g) return null;
  let found;
  try { found = await findGroup(sock, g[1]); } catch { return null; }
  if (!found.length) return `Ik vind geen groep "${g[1]}". Zit de bot erin?`;
  if (found.length > 1) return `Meerdere groepen passen: ${found.map((x) => x.subject).join(", ")}. Wees iets preciezer.`;
  const colon = text.search(/:(?!\d)/);
  const bericht = colon >= 0 ? text.slice(colon + 1).trim() : "";
  const when = (colon >= 0 ? text.slice(0, colon) : text).replace(g[0], " ").replace(/\s+/g, " ").trim();
  try {
    return await callBot("/api/groepherinnering", { jid: found[0].id, naam: found[0].subject,
      tekst: `herinner me ${when} ${bericht ? "bericht" : ""}`.trim(), ...(bericht ? { bericht } : {}) });
  } catch (e) {
    return `Dat lukte niet (${e.message}).`;
  }
}

async function ownerGroupCommand(sock, m) {
  const text = messageText(m);
  const auto = text.match(/^\s*rooster\s+in\s+(?:de\s+groep\s+)?(.+?)\s+(aan|uit)(?:\s+om\s+(\d{1,2})(?:[:.]\d{2})?)?\s*[.!]?\s*$/i);
  const remind = text.match(/^\s*herinner\s+(?:de\s+groep\s+)?([^:]+?)\s*:\s*([\s\S]+)$/i);
  const roster = text.match(/^\s*stuur\s+(?:het\s+)?rooster\s+naar\s+(?:de\s+groep\s+)?(.+?)\s*[.!]?\s*$/i);
  const free = text.match(/^\s*(?:stuur|zeg|zet)\s+(?:naar|in)\s+(?:de\s+groep\s+)?([^:]+?)\s*:\s*([\s\S]+)$/i);
  const pollIn = text.match(/^\s*(?:poll|peiling)\s+(?:in|naar)\s+(?:de\s+groep\s+)?([^:]+?)\s*:\s*([\s\S]+)$/i);
  if (!roster && !free && !remind && !auto && !pollIn) return null;
  const name = (pollIn || auto || remind || roster || free)[1];
  let found;
  try {
    found = await findGroup(sock, name);
  } catch (e) {
    return `Kon de groepen niet ophalen (${e.message}).`;
  }
  // Geen groep met die naam? Dan was het een gewoon bericht ("herinner me morgen: ...",
  // "zet in mijn agenda: ...") en gaat het naar de bot.
  if (!found.length) return null;
  if (found.length > 1) return `Meerdere groepen passen: ${found.map((g) => g.subject).join(", ")}. Wees iets preciezer.`;
  const group = found[0];
  if (pollIn) {
    const poll = parsePoll(`poll: ${pollIn[2]}`);
    if (!poll) return "Gebruik: poll in Lange Leidse: wie eet er vanavond mee?";
    await sock.sendMessage(group.id, { poll });
    return `📊 Peiling gestuurd naar ${group.subject}.`;
  }
  if (auto) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/roostergroep`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
        body: JSON.stringify({ jid: group.id, naam: group.subject, aan: auto[2].toLowerCase() === "aan",
          uur: auto[3] ? Number(auto[3]) : null }),
        signal: AbortSignal.timeout(30_000),
      });
      return ((await res.json()).antwoorden || [])[0] || "Geen antwoord van de bot.";
    } catch (e) {
      return `Kon het niet instellen (${e.message}).`;
    }
  }
  if (remind) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/groepherinnering`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
        body: JSON.stringify({ jid: group.id, naam: group.subject, tekst: remind[2].trim() }),
        signal: AbortSignal.timeout(120_000),
      });
      return ((await res.json()).antwoorden || [])[0] || "Geen antwoord van de bot.";
    } catch (e) {
      return `Kon de herinnering niet zetten (${e.message}).`;
    }
  }
  let body = free ? free[2].trim() : "";
  if (roster) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/gast`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
        body: JSON.stringify({ tekst: "rooster", naam: "", eigenaar: true }),
        signal: AbortSignal.timeout(60_000),
      });
      body = ((await res.json()).antwoorden || [])[0] || "";
    } catch (e) {
      return `Kon het rooster niet ophalen (${e.message}).`;
    }
  }
  if (!body) return "Er staat niets om te sturen.";
  await sock.sendMessage(group.id, { text: toWhatsApp(body) });
  return `✅ Gestuurd naar ${group.subject}.`;
}

// ---------- Herinneringen door groepsbeheerders ----------
// In elke groep waar de bot in zit kunnen beheerders van die groep (en jij):
//   "@bot herinner elke dinsdag om 20:00 papier aan de straat"
//   "@bot herinneringen"              -> lijst voor deze groep
//   "@bot verwijder herinnering 2"
// Max 10 per groep, en alleen dagelijks, wekelijks, maandelijks of eenmalig.

async function isGroupAdmin(sock, jid, numbers) {
  try {
    const meta = await sock.groupMetadata(jid);
    return meta.participants.some((p) => p.admin &&
      [p.id, p.lid, p.phoneNumber].filter(Boolean).some((x) => numbers.includes(digits(jidId(x)))));
  } catch (e) {
    say(`Groepsinfo ophalen mislukt: ${e.message}`);
    return false;
  }
}

async function callBot(path, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return ((await res.json()).antwoorden || [])[0] || "Geen antwoord van de bot.";
}

// ---------- Peilingen ----------
// "@bot poll: wie eet er vanavond mee?"            -> Ja / Nee
// "@bot poll: pizza of pasta? pizza, pasta, wok"   -> eigen opties (max 12)
// Privé aan de bot: "poll in Lange Leidse: wie eet er mee?"
// WhatsApp telt de stemmen zelf; iedereen ziet de uitslag in de peiling.

function parsePoll(text) {
  const m = String(text).match(/^\s*(?:poll|peiling|stemming)\s*:?\s+([\s\S]+)$/i);
  if (!m) return null;
  const rest = m[1].trim();
  let name = rest, opts = "";
  const q = rest.indexOf("?");
  const colon = rest.indexOf(":");
  if (q >= 0) { name = rest.slice(0, q + 1); opts = rest.slice(q + 1); }
  else if (colon >= 0) { name = rest.slice(0, colon); opts = rest.slice(colon + 1); }
  name = name.trim();
  let values = opts.split(/\s*(?:,|;|\/|\n|\s+of\s+)\s*/i)
    .map((v) => v.trim().replace(/[.!]+$/, "").slice(0, 100)).filter(Boolean);
  values = [...new Set(values)].slice(0, 12);
  if (values.length < 2) values = ["Ja", "Nee"];
  if (!name) return null;
  return { name: name.slice(0, 250), values, selectableCount: 1 };
}

async function groupPollCommand(sock, m, jid, numbers, owner) {
  const poll = parsePoll(stripMentions(messageText(m)));
  if (!poll) return false;
  if (!owner) {
    const rang = rankOf(numbers);
    if (rang === "ZWART" || !(rang || houseGroups.has(jid))) return true;
    const check = guestAllowed(numbers[0] || jidId(m.key.participant), rang ? RANKS[rang].max : GUEST_MAX, messageText(m));
    if (check !== "ok") {
      if (check !== "stil") await sock.sendMessage(jid, { text: check }, { quoted: m });
      return true;
    }
  }
  await sock.sendMessage(jid, { poll });
  return true;
}

async function groupReminderCommand(sock, m, jid, numbers, owner) {
  const text = stripMentions(messageText(m));
  const set = text.match(/^herinner(?:ing)?\s*:?\s+([\s\S]+)$/i);
  const list = /^herinneringen\s*\??$/i.test(text);
  const del = text.match(/^(?:verwijder|wis)\s+herinnering\s+(\d+)\s*$/i);
  if (!set && !list && !del) return false;
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m });
  if (!owner) {
    if (rankOf(numbers) === "ZWART") return true;
    if (!(await isGroupAdmin(sock, jid, numbers))) {
      await reply("Alleen beheerders van deze groep kunnen herinneringen regelen.");
      return true;
    }
    const check = guestAllowed(numbers[0], 10, text);   // ook beheerders mogen niet spammen
    if (check !== "ok") {
      if (check !== "stil") await reply(check);
      return true;
    }
  }
  let meta = { subject: "groep" };
  try { meta = await sock.groupMetadata(jid); } catch {}
  try {
    if (set) {
      await reply(await callBot("/api/groepherinnering", { jid, naam: meta.subject, tekst: set[1].trim(),
        door: owner ? "" : (m.pushName || numbers[0] || "beheerder") }));
    } else {
      await reply(await callBot("/api/groepherinneringen", { jid, actie: del ? "weg" : "lijst",
        nummer: del ? Number(del[1]) : null }));
    }
  } catch (e) {
    await reply(`Dat lukte niet (${e.message}).`);
  }
  return true;
}

// Mag deze gast nu iets vragen? Geeft "ok", "stil" (niets zeggen) of een tekst om één keer te sturen.
// Spamfilter voor gasten (jij hebt er nooit last van):
// - meer dan 5 berichten per minuut, of 3x dezelfde tekst binnen 10 minuten -> 24 uur genegeerd
// - 3 keer zo'n blokkade -> automatisch rang zwart (voorgoed, terugdraaien met "toegang nummer weg")
// - samen meer dan 20 gastberichten per minuut (massa-aanval) -> alle gasten 15 minuten stil
// Blokkades zie je in je volgende ochtendbriefje en bij "toegang".
const guestTexts = new Map();   // id -> [{t, tekst}]
const guestStrikes = new Map();
let allGuests = [];
let guestsPausedUntil = 0;

function blockGuest(id, reason) {
  const now = Date.now();
  guestBlockedUntil.set(id, now + 24 * 3600_000);
  const strikes = (guestStrikes.get(id) || 0) + 1;
  guestStrikes.set(id, strikes);
  if (strikes >= 3) {
    setRank(id, "ZWART", access[id]?.naam || "auto-blokkade");
    rememberUnknown(id, "🚫 Voorgoed geblokkeerd", `${reason} (3e keer)`);
  } else {
    rememberUnknown(id, "🚫 24 uur geblokkeerd", reason);
  }
  say(`Gast ${id} geblokkeerd: ${reason}.`);
}

function guestAllowed(id, max = GUEST_MAX, text = "") {
  const now = Date.now();
  if (!id || BLOCKED.has(id) || max <= 0) return "stil";
  if (guestsPausedUntil > now) return "stil";
  if ((guestBlockedUntil.get(id) || 0) > now) return "stil";

  allGuests = allGuests.filter((t) => now - t < 60_000);
  allGuests.push(now);
  if (allGuests.length > 20) {
    guestsPausedUntil = now + 15 * 60_000;
    rememberUnknown("alle gasten", "⚠️ Spamgolf", "meer dan 20 gastberichten per minuut, gasten 15 min stil");
    say("Spamgolf: alle gasten 15 minuten stil.");
    return "stil";
  }

  const recent = (guestRecent.get(id) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  guestRecent.set(id, recent);
  const norm = String(text).trim().toLowerCase();
  const texts = (guestTexts.get(id) || []).filter((x) => now - x.t < 600_000);
  texts.push({ t: now, tekst: norm });
  guestTexts.set(id, texts);
  const same = norm ? texts.filter((x) => x.tekst === norm).length : 0;
  if (recent.length > 5 || same >= 3) {
    blockGuest(id, recent.length > 5 ? "te veel berichten per minuut" : "steeds hetzelfde bericht");
    return "Even pauze: te veel berichten. Ik reageer morgen weer.";
  }

  const day = new Date().toISOString().slice(0, 10);
  const d = guestDay.get(id)?.day === day ? guestDay.get(id) : { day, count: 0, warned: false };
  guestDay.set(id, d);
  if (d.count >= max) {
    if (d.warned) return "stil";
    d.warned = true;
    return `Je hebt vandaag al ${max} vragen gesteld. Morgen weer!`;
  }
  d.count += 1;
  return "ok";
}

// Groepsnaam, alleen opgehaald als het nodig is (verjaardagen).
async function groupName(sock, jid, text) {
  if (!jid.endsWith("@g.us") || !/verjaardag|jarig/i.test(text)) return "";
  try { return (await sock.groupMetadata(jid)).subject || ""; } catch { return ""; }
}

async function handleGuest(sock, m, jid, id, max, owner = false) {
  const check = owner ? "ok" : guestAllowed(id, max, messageText(m));
  if (check === "stil") return;
  if (check !== "ok") {
    await sock.sendMessage(jid, { text: check }, { quoted: m });
    return;
  }
  const text = stripMentions(messageText(m)).slice(0, 1000);
  if (!text) {
    // Geen tekst: sticker negeren, bij video of spraak vriendelijk zeggen wat wel kan.
    // In een privégesprek is geen @ nodig; dat zeggen we dan ook niet.
    const kind = messageKind(m);
    if (kind === "sticker" || kind === "contact" || kind === "peiling" || kind === "tekst") return;
    const what = { video: "video's", spraak: "spraakberichten", foto: "foto's zonder vraag", document: "bestanden",
      locatie: "locaties" }[kind] || "dit soort berichten";
    const hint = kind === "foto" ? "Zet je vraag bij de foto, bijvoorbeeld \"wat is dit?\"." : "Typ je vraag maar.";
    await sock.sendMessage(jid, { text: `Ik kan (nog) niets met ${what}. ${hint}` }, { quoted: m });
    return;
  }
  await sock.sendPresenceUpdate("composing", jid);
  const photo = await downloadPhoto(sock, photoMessage(m));
  let answers, fotos = [];
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/gast`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
      body: JSON.stringify({ tekst: text, naam: m.pushName || "huisgenoot", eigenaar: owner, nummer: id || "",
        groep: jid.endsWith("@g.us") ? jid : "", groepnaam: await groupName(sock, jid, text),
        ...(photo || {}) }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`bot gaf ${res.status}`);
    const out = await res.json();
    answers = out.antwoorden || [];
    fotos = out.fotos || [];
  } catch (e) {
    answers = [`Er ging iets mis (${e.message}).`];
  }
  await sock.sendPresenceUpdate("paused", jid);
  await sendPhotos(sock, jid, fotos, m);
  for (const [i, a] of answers.entries()) {
    await sock.sendMessage(jid, { text: toWhatsApp(a) }, i === 0 ? { quoted: m } : undefined);
  }
}

async function handle(sock, m) {
  const jid = m.key.remoteJid || "";
  if (m.key.fromMe || !m.message) return;
  if (jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  if (isNoise(m)) return;   // reacties, bewerkingen, systeemberichten: geen antwoord
  const isGroup = jid.endsWith("@g.us");

  const numbers = senderNumbers(m.key);
  const allowed = numbers.some((n) => ALLOWED.includes(n));
  if (!allowed) logIncoming(m, jid, numbers);

  // Automatische antwoorden (jouw regels). Niet voor jouw eigen privéberichten (daar stel je ze in)
  // en niet voor geblokkeerde afzenders.
  if (isGroup) roundCollect(m, jid, numbers);   // loopt er een rondvraag in deze groep, dan telt elk bericht mee
  if (isGroup) rememberName(m, jid);   // naam + nummer, voor "geef Paul uit de groep toegang"
  if (isGroup && !m.key.fromMe) {
    gameReaction(sock, m, jid).catch((e) => say(`Spelreactie mislukt: ${e.message}`));   // op de achtergrond
  }
  if (!(allowed && !isGroup) && rankOf(numbers) !== "ZWART" && (await autoReply(sock, m, jid, numbers))) return;

  if (isGroup) {
    // In groepen reageert de bot alleen als hij aangesproken wordt (@ of reactie op hem).
    if (!addressesBot(sock, m)) return;
    if (await groupPollCommand(sock, m, jid, numbers, allowed)) return;
    if (await groupReminderCommand(sock, m, jid, numbers, allowed)) return;
    if (allowed) {
      const cmd = stripMentions(messageText(m)).toLowerCase().match(/^huisgroep\s+(aan|uit)[.!]?$/);
      if (cmd) {
        await setHouseGroup(jid, cmd[1] === "aan");
        await sock.sendMessage(jid, {
          text: cmd[1] === "aan"
            ? "🏠 Huisgroep aan. Iedereen hier kan me met @ vragen stellen, bijvoorbeeld \"wie doet deze week de keuken?\" of \"keuken gedaan\"."
            : "Huisgroep uit. Ik reageer hier weer alleen op de eigenaar.",
        }, { quoted: m });
        return;
      }
      // Ook voor jou is een groep "openbaar": je agenda, notities en uitgaven komen hier
      // nooit langs. Daarvoor app je de bot privé. Je mag hier wel het rooster aanpassen.
      await handleGuest(sock, m, jid, numbers[0], Infinity, true);
      return;
    } else {
      const rang = rankOf(numbers);
      if (rang === "ZWART") return;
      // In een huisgroep mag iedereen (standaard 20 per dag); met een rang geldt die rang.
      if (rang || houseGroups.has(jid)) {
        await handleGuest(sock, m, jid, numbers[0] || jidId(m.key.participant), rang ? RANKS[rang].max : GUEST_MAX);
      }
      return;
    }
  } else if (!allowed) {
    const rang = rankOf(numbers);
    if (rang === "ZWART") return;
    if (rang) {
      await handleGuest(sock, m, jid, numbers[0], RANKS[rang].max);
      return;
    }
    const who = numbers[0] || jidId(jid);
    say(`Bericht van onbekende afzender genegeerd: ${who}`);
    // Niet meteen storen en niet antwoorden: de bot noemt nieuwe afzenders in het volgende ochtendbriefje.
    rememberUnknown(who, m.pushName || "", messageText(m).slice(0, 100));
    return;
  }

  // Jouw eigen beheerberichten (toegang, contact delen, naar groep sturen) handelt de brug zelf af.
  if (!isGroup && /\bwordle\s+[\d.,]+\s+[1-6x]\s*\/\s*6|better\s+than\s+\d{1,3}\s*%/i.test(messageText(m))) {
    // Spelscore in je privéchat: alleen een emoji-reactie, geen tekstbericht.
    if (!(await gameReaction(sock, m, jid))) await sock.sendMessage(jid, { react: { text: "👍", key: m.key } });
    return;
  }
  if (!isGroup) {
    const reply = ownerAutoCommand(m) || (await ownerPlanCommand(sock, m)) || (await ownerGroupCommand(sock, m))
      || (await ownerNaturalGroupCommand(sock, m)) || (await ownerAccessCommand(sock, m));
    if (reply) {
      await sock.sendMessage(jid, { text: reply });
      // In het gesprek van de bot zetten, zodat de assistent een vervolgbericht begrijpt.
      callBot("/api/onthoud", { vraag: messageText(m) || "(contact gedeeld)", antwoord: reply }).catch(() => {});
      return;
    }
  }

  const c = m.message;
  const text = isGroup ? stripMentions(messageText(m)) : messageText(m);
  const docMsg = c.documentMessage || c.documentWithCaptionMessage?.message?.documentMessage;
  const quotedPhoto = !c.imageMessage && text ? photoMessage(m) : null;
  const image = c.imageMessage || (docMsg?.mimetype?.startsWith("image/") ? docMsg : null) || quotedPhoto?.media || null;
  const pdf = !isGroup && docMsg?.mimetype === "application/pdf" ? docMsg : null;
  const audio = c.audioMessage;
  await sock.readMessages([m.key]);

  let body;
  if (image || audio || pdf) {
    const media = image || audio || pdf;
    if (Number(media.fileLength || 0) > (pdf ? MAX_DOC : MAX_MEDIA)) {
      await sock.sendMessage(jid, { text: `Dat bestand is te groot (max ${pdf ? 10 : 7} MB).` }, { quoted: m });
      return;
    }
    let data;
    try {
      data = await downloadMediaMessage(quotedPhoto && image === quotedPhoto.media ? quotedPhoto.msg : m, "buffer", {},
        { logger: log, reuploadRequest: sock.updateMediaMessage });
    } catch (e) {
      await sock.sendMessage(jid, { text: `Kon het bestand niet ophalen (${e.message}).` }, { quoted: m });
      return;
    }
    body = pdf
      ? { soort: "document", tekst: text, mime: "application/pdf", data: data.toString("base64") }
      : image
      ? { soort: "foto", tekst: text, mime: image.mimetype || "image/jpeg", data: data.toString("base64") }
      : { soort: "spraak", mime: (audio.mimetype || "audio/ogg").split(";")[0], seconden: audio.seconds || 0,
          data: data.toString("base64") };
  } else if (text) {
    body = { soort: "tekst", tekst: text };
  } else {
    await sock.sendMessage(jid, { text: "Ik kan tekst, foto's, PDF's en spraakberichten verwerken." }, { quoted: m });
    return;
  }

  await sock.sendPresenceUpdate(audio ? "recording" : "composing", jid);
  let out;
  try {
    out = await askBot(body);
  } catch (e) {
    out = { texts: [`Er ging iets mis met de assistent (${e.message}). Telegram werkt mogelijk wel.`], voices: [], docs: [], fotos: [] };
  }
  await sock.sendPresenceUpdate("paused", jid);
  if (out.opnieuw && !isGroup) {
    // De slimme verdeler in de bot heeft je zin omgezet naar een vaste opdracht voor groepen of personen.
    const fake = { ...m, message: { conversation: out.opnieuw } };
    const r = /^toegang\b/i.test(out.opnieuw) ? await ownerAccessCommand(sock, fake)
      : ownerAutoCommand(fake) || (await ownerPlanCommand(sock, fake)) || (await ownerGroupCommand(sock, fake))
      || (await ownerNaturalGroupCommand(sock, fake));
    out.texts.unshift(r || `Dat lukte niet (ik las: "${out.opnieuw}"). Probeer het iets anders te zeggen.`);
  }
  await sendPhotos(sock, jid, out.fotos, isGroup ? m : null);
  const texts = out.texts.length || out.voices.length || out.docs.length || out.fotos.length ? out.texts : ["(geen antwoord)"];
  for (const [i, r] of texts.entries()) {
    // In een groep het eerste antwoord als reactie op jouw bericht, zodat duidelijk is waar het bij hoort.
    await sock.sendMessage(jid, { text: toWhatsApp(r) }, isGroup && i === 0 ? { quoted: m } : undefined);
  }
  for (const v of out.voices) await sendVoice(jid, v);
  for (const d of out.docs) {
    // Bestand uit de kluis terug (alleen in jouw privéchat).
    await sock.sendMessage(jid, { document: Buffer.from(d.data, "base64"), fileName: d.naam,
      mimetype: DOC_MIME[(d.naam.match(/\.\w+$/) || [".pdf"])[0].toLowerCase()] || "application/octet-stream",
      caption: d.tekst || undefined });
  }
}

const DOC_MIME = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".heic": "image/heic" };

function fatal(e) {
  say(`Fout: ${e.stack || e}`);
  process.exit(1);
}

startPushServer();
start().catch(fatal);
