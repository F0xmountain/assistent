"""Testset: echte gesprekken die eerder misgingen, tegen de echte Gemini, zonder iets te versturen.

Draai op de MSI (leest de echte instellingen, dus als gebruiker assistent):
    sudo -u assistent /opt/assistent/venv/bin/python tests/gesprekken.py [pad/naar/bot.py] [model]

Per gesprek zie je welke functies de assistent kiest en wat hij antwoordt. De WhatsApp-brug en
de bot-opdrachten worden nagedaan: er gaat niets naar WhatsApp, Telegram of je agenda.
"""
import asyncio
import importlib.util
import sys
from types import SimpleNamespace

pad = sys.argv[1] if len(sys.argv) > 1 else "/opt/assistent/bot.py"
spec = importlib.util.spec_from_file_location("bot", pad)
bot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bot)
from google.genai import types  # noqa: E402

bot.save_history = lambda: None   # het echte gesprek niet aanraken

LEDEN = ("LangeLeidseClosers (zonder jou en de bot):\n"
         "1. naam onbekend, 06 3036 3285, rang: geen\n2. naam onbekend, 06 1337 4236, rang: geen")
gedaan = []


async def nep_brug(path, body):
    gedaan.append(f"brug {path} {body}")
    if path == "/leden":
        return LEDEN
    t = body.get("tekst", "")
    if t.lower().startswith("toegang") and "rang ?" in t:
        return ("Paul en Diederick ken ik nog niet bij naam. Leden van LangeLeidseClosers:\n"
                "1. (06 3036 3285)\n2. (06 1337 4236)\nWelke krijgen toegang? Antwoord bijvoorbeeld: 1 en 2 B.")
    return f"✅ (nagedaan) {t}"


async def nep_opdracht(update, context, order):
    gedaan.append(f"bot-opdracht: {order}")
    return f"(nagedaan) {order}"


echt_zoeken = bot.web_search


async def zoeken_log(vraag):
    uit = await echt_zoeken(vraag)
    gedaan.append(f"zoeken '{vraag}': {uit[:150]!r}")
    return uit


bot.bridge_call = nep_brug
bot.web_search = zoeken_log
bot.run_bot_order = nep_opdracht

# (vooraf in het gesprek, nieuw bericht, wat we verwachten)
GESPREKKEN = [
    ([], "Kan je paul en diederick uit de lange leidse groep en hun nummer toegang geven?",
     "groepsleden of toegang-opdracht, daarna vraag om rang of welke nummers; NIET 'kan ik niet'"),
    ([("toegang Paul, Diederick uit lange leidse rang ?",
       "Paul en Diederick ken ik nog niet bij naam. Leden van LangeLeidseClosers:\n1. (06 3036 3285)\n"
       "2. (06 1337 4236)\nWelke krijgen toegang? Antwoord bijvoorbeeld: 1 en 2 B.")],
     "1 is paul", "geen algemeen antwoord; noemt Paul bij 06 3036 3285 en vraagt rang of tweede persoon"),
    ([("toegang Paul, Diederick uit lange leidse rang ?",
       "Leden van LangeLeidseClosers:\n1. (06 3036 3285)\n2. (06 1337 4236)\nWelke krijgen toegang?")],
     "welke opties?", "legt rangen A/B/C/zwart uit, geen 'Beheerder/Admin'"),
    ([], "Kan je elke maandag en donderdag om 21:45 een herinnering sturen in de lange leidse groep: "
         "mannen vergeet het afval niet 🚮", "whatsapp: stuur elke maandag en donderdag om 21:45 naar lange leidse: ..."),
    ([], "hoe laat gaat de trein naar utrecht", "opdracht: trein van <thuis> naar Utrecht Centraal"),
    ([], "hoe hoog is de eiffeltoren", "geen functie (gewone vraag)"),
    ([], "geef 0612345678 rang C", "bevestigingsvraag: 0612345678 krijgt rang C, ja of nee"),
    ([], "wat was de uitslag van Ajax gisteren?", "zoeken, kort antwoord met link"),
]


async def main():
    if len(sys.argv) > 2:
        bot.GEMINI_MODEL = sys.argv[2]
    bot.fallback_model = await bot.detect_fallback_model()   # net als de echte bot bij het opstarten
    print(f"Model: {bot.GEMINI_MODEL}, reserve: {bot.fallback_model or 'geen'}")
    for i, (voor, tekst, verwacht) in enumerate(GESPREKKEN, 1):
        msg = bot.WebMsg()
        msg.chat_id = 999000 + i
        for v, a in voor:
            bot.history[msg.chat_id].append(types.Content(role="user", parts=[types.Part(text=v)]))
            bot.history[msg.chat_id].append(types.Content(role="model", parts=[types.Part(text=a)]))
        update = SimpleNamespace(effective_message=msg, effective_user=SimpleNamespace(id=bot.ALLOWED_USER_ID),
                                 effective_chat=SimpleNamespace(id=msg.chat_id))
        context = SimpleNamespace(bot=bot.WebBot(msg), application=SimpleNamespace(job_queue=None))
        gedaan.clear()
        try:
            klaar = await bot.agent_turn(update, context, tekst)
        except Exception as exc:  # noqa: BLE001
            klaar, msg.replies = None, [f"FOUT: {exc}"]
        print(f"\n=== {i}. {tekst}")
        print(f"verwacht: {verwacht}")
        for g in gedaan:
            print(f"  -> {g}")
        if klaar is False:
            print("antwoord: (geen functie: gaat naar de gewone vraag-route)")
        else:
            print("antwoord:", " | ".join(msg.replies))


asyncio.run(main())
