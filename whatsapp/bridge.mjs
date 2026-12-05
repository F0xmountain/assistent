// WhatsApp-brug voor de assistent.
//
// Draait als "gekoppeld apparaat" van het prepaid-nummer (zoals WhatsApp Web).
// Een bericht van jouw eigen nummer gaat naar de bot (127.0.0.1/api/chat),
// het antwoord gaat terug naar WhatsApp. Berichten van anderen worden genegeerd.
// In een groep reageert de bot alleen als jij hem met @ noemt of op hem reageert.
//
// Koppelen: de brug stuurt een QR-code naar je Telegram. Scan die met de
// telefoon met het prepaid-nummer: Instellingen > Gekoppelde apparaten >
// Apparaat koppelen. Liever een code intikken? Zet WHATSAPP_PAIRING=code.

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "baileys";
import pino from "pino";
import QRCode from "qrcode";

const env = process.env;
const NUMBER = digits(env.WHATSAPP_NUMBER);              // prepaid-nummer van de bot
const ALLOWED = (env.WHATSAPP_ALLOWED || "").split(",").map(digits).filter(Boolean);
const TOKEN = env.WHATSAPP_BRIDGE_TOKEN || "";
const PORT = Number(env.WEB_PORT || 8765);
const AUTH_DIR = env.WHATSAPP_AUTH_DIR || "/opt/assistent/data/whatsapp-auth";
const log = pino({ level: env.WHATSAPP_LOG || "warn" });

function digits(v) {
  return String(v || "").replace(/\D/g, "").replace(/^00/, "");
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

async function askBot(text) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Assistent-Bridge": TOKEN },
    body: JSON.stringify({ tekst: text }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`bot gaf ${res.status}`);
  const data = await res.json();
  return data.antwoorden || [];
}

const PAIRING = (env.WHATSAPP_PAIRING || "qr").toLowerCase();   // "qr" of "code"
let qrSent = 0;

// Koppelen met QR: stuur de QR-code als foto naar Telegram. WhatsApp ververst
// de code elke ~20 seconden; we sturen er hooguit 6 en daarna pas na herstart.
async function sendQr(qr) {
  if (qrSent >= 6) {
    if (qrSent++ === 6) {
      await telegram("⏸️ Geen QR-codes meer gestuurd. Nieuwe proberen: sudo systemctl restart assistent-whatsapp");
    }
    return;
  }
  qrSent += 1;
  say("Nieuwe QR-code naar Telegram gestuurd.");
  if (!env.TELEGRAM_TOKEN || !env.ALLOWED_USER_ID) {
    say("Geen Telegram-gegevens; QR alleen hier:\n" + (await QRCode.toString(qr, { type: "terminal", small: true })));
    return;
  }
  try {
    const png = await QRCode.toBuffer(qr, { width: 600, margin: 3 });
    const form = new FormData();
    form.append("chat_id", String(env.ALLOWED_USER_ID));
    form.append("caption",
      `📱 WhatsApp koppelen (code ${qrSent} van 6, geldig ±20 seconden).\n\n` +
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

const warned = new Set();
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
    markOnlineOnConnect: false,   // anders krijg je op je telefoon geen meldingen meer
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    if (u.qr && !sock.authState.creds.registered) {
      if (PAIRING === "code") await sendPairingCode(sock);
      else await sendQr(u.qr);
    }
    if (u.connection === "open") {
      failures = 0;
      say("Verbonden met WhatsApp.");
      if (pairingAsked || qrSent) await telegram("✅ WhatsApp is gekoppeld. Stuur de assistent maar een appje.");
      pairingAsked = false;
      qrSent = 0;
    }
    if (u.connection === "close") {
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

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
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
    {}
  );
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

async function handle(sock, m) {
  const jid = m.key.remoteJid || "";
  if (m.key.fromMe || !m.message) return;
  if (jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  const isGroup = jid.endsWith("@g.us");

  const numbers = senderNumbers(m.key);
  const allowed = numbers.some((n) => ALLOWED.includes(n));

  if (isGroup) {
    // In groepen luistert de bot alleen naar jou, en alleen als je hem aanspreekt.
    if (!allowed || !addressesBot(sock, m)) return;
  } else if (!allowed) {
    const who = numbers[0] || jid;
    say(`Bericht van onbekende afzender genegeerd: ${who}`);
    if (!warned.has(who)) {
      warned.add(who);
      await telegram(
        `ℹ️ WhatsApp-bericht van ${who} genegeerd. ` +
        (ALLOWED.length ? "Dat nummer staat niet bij WHATSAPP_ALLOWED." :
          "Zet je eigen nummer bij WHATSAPP_ALLOWED in het instellingenbestand.")
      );
    }
    return;
  }

  const text = isGroup ? stripMentions(messageText(m)) : messageText(m);
  await sock.readMessages([m.key]);
  if (!text) {
    await sock.sendMessage(jid, { text: "Via WhatsApp kan ik nu alleen tekst lezen. Foto's en spraak werken via Telegram." }, { quoted: m });
    return;
  }

  await sock.sendPresenceUpdate("composing", jid);
  let replies;
  try {
    replies = await askBot(text);
  } catch (e) {
    replies = [`Er ging iets mis met de assistent (${e.message}). Telegram werkt mogelijk wel.`];
  }
  await sock.sendPresenceUpdate("paused", jid);
  const list = replies.length ? replies : ["(geen antwoord)"];
  for (const [i, r] of list.entries()) {
    // In een groep het eerste antwoord als reactie op jouw bericht, zodat duidelijk is waar het bij hoort.
    await sock.sendMessage(jid, { text: toWhatsApp(r) }, isGroup && i === 0 ? { quoted: m } : undefined);
  }
}

function fatal(e) {
  say(`Fout: ${e.stack || e}`);
  process.exit(1);
}

start().catch(fatal);
