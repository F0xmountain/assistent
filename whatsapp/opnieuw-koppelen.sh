#!/usr/bin/env bash
# Vergeet de oude WhatsApp-koppeling en vraag een nieuwe koppelcode aan.
# Gebruik: sudo bash /opt/assistent/whatsapp/opnieuw-koppelen.sh
set -euo pipefail
if [[ $EUID -ne 0 ]]; then
  echo "Start dit script met sudo."
  exit 1
fi
systemctl stop assistent-whatsapp
rm -rf /opt/assistent/data/whatsapp-auth
systemctl start assistent-whatsapp
echo "Je krijgt zo een nieuwe koppelcode in Telegram."
