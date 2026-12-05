#!/usr/bin/env bash
# Zet de WhatsApp-brug op: de assistent wordt een "gekoppeld apparaat" van je
# prepaid-nummer. Telegram blijft gewoon werken.
#
# Gebruik: sudo bash whatsapp-setup.sh
# Daarna krijg je in Telegram een QR-code om WhatsApp te koppelen.

set -euo pipefail

REPO="https://raw.githubusercontent.com/F0xmountain/assistent/main/whatsapp"
DIR="/opt/assistent/whatsapp"
ENV="/etc/assistent/assistent.env"

if [[ $EUID -ne 0 ]]; then
  echo "Start dit script met sudo: sudo bash whatsapp-setup.sh"
  exit 1
fi

stap() { echo; echo "==> $1"; }

zet() {   # zet KEY=waarde in het instellingenbestand (vervangt een oude regel)
  sed -i "/^$1=/d" "$ENV"
  echo "$1=$2" >> "$ENV"
}

stap "1/5 Node.js installeren"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get -y install nodejs npm
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if (( NODE_MAJOR < 20 )); then
  echo "Node.js $NODE_MAJOR is te oud (minimaal 20 nodig). Stop."
  exit 1
fi

stap "2/5 Brug downloaden van GitHub"
install -d -m 755 "$DIR"
for f in bridge.mjs package.json package-lock.json assistent-whatsapp.service opnieuw-koppelen.sh; do
  wget -q -O "$DIR/$f" "$REPO/$f"
done
cd "$DIR"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
chown -R root:assistent "$DIR"
chmod -R g+rX,o-rwx "$DIR"

stap "3/5 Nummers instellen"
if grep -q '^WHATSAPP_ALLOWED=.' "$ENV"; then
  echo "Nummers staan al ingesteld, die blijven zo."
else
  read -rp "Prepaid-nummer van de bot (bijv. 31612345678): " BOTNR
  read -rp "Jouw eigen WhatsApp-nummer (bijv. 31687654321): " MIJNNR
  zet WHATSAPP_NUMBER "${BOTNR//[^0-9]/}"
  zet WHATSAPP_ALLOWED "${MIJNNR//[^0-9]/}"
fi
if ! grep -q '^NAAM=.' "$ENV"; then
  read -rp "Jouw voornaam (voor het huisrooster): " NAAM
  zet NAAM "${NAAM//[^[:alnum:] -]/}"
fi
if ! grep -q '^WHATSAPP_BRIDGE_TOKEN=.' "$ENV"; then
  zet WHATSAPP_BRIDGE_TOKEN "$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi

stap "4/5 Bot herstarten (leest de nieuwe sleutel)"
# De brug praat met de bot via de ingebouwde app; die heeft aiohttp nodig.
sudo -u assistent /opt/assistent/venv/bin/pip install --quiet aiohttp
if grep -q '^WEB_PORT=0' "$ENV"; then
  echo "Let op: WEB_PORT=0 zet de app uit, de brug werkt dan niet. Verwijder die regel."
fi
systemctl restart assistent
sleep 10

stap "5/5 WhatsApp-brug starten"
# Een half afgemaakte koppeling weggooien, zodat je een verse QR-code krijgt.
AUTH=/opt/assistent/data/whatsapp-auth
# (Een gekoppelde sessie heeft "me" in creds.json; "registered" staat na QR-koppelen op false.)
if [[ -d "$AUTH" ]] && ! grep -q '"me" *:' "$AUTH/creds.json" 2>/dev/null; then
  systemctl stop assistent-whatsapp 2>/dev/null || true
  rm -rf "$AUTH" /opt/assistent/data/whatsapp-start.json
fi
install -m 644 "$DIR/assistent-whatsapp.service" /etc/systemd/system/assistent-whatsapp.service
systemctl daemon-reload
systemctl enable assistent-whatsapp
systemctl restart assistent-whatsapp

if ! grep -q '"me" *:' "$AUTH/creds.json" 2>/dev/null; then
  echo
  echo "Nog niet gekoppeld. De QR-code verschijnt zo hieronder (en in Telegram)."
  echo "Scan hem met de prepaid-telefoon. Klaar? Druk Ctrl+C."
  journalctl -u assistent-whatsapp -f -o cat -n 0 || true
  exit 0
fi

echo
echo "=============================================="
echo " Klaar. Binnen een minuut krijg je in Telegram"
echo " een QR-code. Scan die met de telefoon met het"
echo " prepaid-nummer:"
echo "   WhatsApp > Instellingen > Gekoppelde apparaten"
echo "   > Apparaat koppelen"
echo
echo " Logboek bekijken: journalctl -u assistent-whatsapp -f"
echo "=============================================="
