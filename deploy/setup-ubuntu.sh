#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/coc-war-atlas"

echo "=== 1. Aggiornamento pacchetti e installazione utilita ==="
sudo apt-get update -y
sudo apt-get install -y curl ca-certificates gnupg iptables-persistent

echo "=== 2. Installazione Node.js 24 LTS ==="
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v24* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "Node installato: $(node -v)"

echo "=== 3. Apertura porta 3000 su iptables (Oracle Ubuntu) ==="
if ! sudo iptables -C INPUT -m state --state NEW -p tcp --dport 3000 -j ACCEPT 2>/dev/null; then
  sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 3000 -j ACCEPT
fi
sudo netfilter-persistent save

echo "=== 4. Verifica file .env ==="
if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  echo "ATTENZIONE: creato $APP_DIR/.env da .env.example — ricordati di inserire COC_API_KEYS!"
fi

mkdir -p "$APP_DIR/data"

echo "=== 5. Attivazione servizio 24/7 systemd ==="
sudo cp "$APP_DIR/deploy/coc-war-atlas.service" /etc/systemd/system/coc-war-atlas.service
sudo systemctl daemon-reload
sudo systemctl enable coc-war-atlas
sudo systemctl restart coc-war-atlas

echo "=== COMPLETATO! ==="
echo "Stato servizio: sudo systemctl status coc-war-atlas"
echo "Log in tempo reale: sudo journalctl -u coc-war-atlas -f"
