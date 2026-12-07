#!/usr/bin/env bash
# Vergeet de oude WhatsApp-koppeling en toon een nieuwe QR-code (hier én in Telegram).
# Gebruik: sudo bash /opt/assistent/whatsapp/opnieuw-koppelen.sh
set -euo pipefail
if [[ $EUID -ne 0 ]]; then
  echo "Start dit script met sudo."
  exit 1
fi
systemctl stop assistent-whatsapp
rm -rf /opt/assistent/data/whatsapp-auth /opt/assistent/data/whatsapp-start.json
systemctl start assistent-whatsapp
echo "Zo verschijnt de QR-code hieronder (en in Telegram). Klaar? Druk Ctrl+C."
journalctl -u assistent-whatsapp -f -o cat -n 0
