#!/usr/bin/env bash
# «Наш бюджет»: установка и обновление на чистом Ubuntu 22.04/24.04.
# Запуск (под root):  curl -fsSL https://raw.githubusercontent.com/Mosesyan04/nash-budget/main/install.sh | bash
# Повторный запуск обновляет приложение и сохраняет данные и токен.
# Сменить токен бота:  ... | bash -s -- --token
set -euo pipefail

REPO="${REPO:-Mosesyan04/nash-budget}"
APP_DIR=/opt/nash-budget
DATA_DIR=/var/lib/nash-budget
ENV_FILE=/etc/nash-budget.env
SERVICE=nash-budget
PORT=8080

say()  { printf '\n\033[1;32m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }

[ "$(id -u)" = 0 ] || die "Запустите под root (или через sudo)."
ASK_TOKEN=0; [ "${1:-}" = "--token" ] && ASK_TOKEN=1
export DEBIAN_FRONTEND=noninteractive

# ---------- Пакеты ----------
say "Обновляю список пакетов"
apt-get update -qq
apt-get install -y -qq curl ca-certificates git gnupg debian-keyring debian-archive-keyring apt-transport-https >/dev/null

node_ok() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; }
if ! node_ok; then
  say "Ставлю Node.js 24"
  if curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null 2>&1 && apt-get install -y -qq nodejs >/dev/null; then :; else
    warn "NodeSource недоступен — беру архив с nodejs.org"
    V=$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v24[^"]*"' | head -1 | cut -d'"' -f4)
    curl -fsSL "https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
  fi
fi
node_ok || die "Не получилось установить Node.js 22+"
echo "Node $(node -v)"

if ! command -v caddy >/dev/null; then
  say "Ставлю Caddy (HTTPS-сертификат получит сам)"
  if curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
     && curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list \
     && apt-get update -qq && apt-get install -y -qq caddy >/dev/null; then :; else
    warn "Репозиторий Caddy недоступен — ставлю из Ubuntu"
    rm -f /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
fi

# ---------- Код ----------
say "Загружаю приложение"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch -q origin && git -C "$APP_DIR" reset -q --hard origin/main
else
  rm -rf "$APP_DIR"; git clone -q --depth 1 "https://github.com/$REPO.git" "$APP_DIR"
fi
id -u nash-budget >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin nash-budget
mkdir -p "$DATA_DIR" && chown -R nash-budget:nash-budget "$DATA_DIR" && chmod 700 "$DATA_DIR"

# ---------- Токен и адрес ----------
if [ ! -f "$ENV_FILE" ] || [ "$ASK_TOKEN" = 1 ]; then
  [ -r /dev/tty ] || die "Нужен интерактивный терминал, чтобы ввести токен."
  while :; do
    printf '\nВставьте токен бота от @BotFather (символы не отображаются) и нажмите Enter:\n> '
    read -rs TOKEN </dev/tty; echo
    TOKEN=$(printf '%s' "$TOKEN" | tr -d '[:space:]')
    if printf '%s' "$TOKEN" | grep -Eq '^[0-9]{5,}:[A-Za-z0-9_-]{30,}$'; then echo "Токен принят (${#TOKEN} символов)."; break; fi
    warn "Это не похоже на токен (пример: 123456789:AAH...). Скопируйте его из @BotFather ещё раз."
  done
  echo "Проверяю связь с Telegram (до 10 секунд)…"
  ME=$(curl -m 10 -fsS "https://api.telegram.org/bot$TOKEN/getMe" 2>/dev/null || true)
  BOT=$(printf '%s' "$ME" | grep -o '"username":"[^"]*"' | cut -d'"' -f4 || true)
  if [ -n "$BOT" ]; then echo "Бот: @$BOT"; else
    warn "Сервер не достучался до Telegram (в России это сейчас обычное дело). Приложение будет работать, бот — без сообщений."
    printf 'Имя бота без @ (например budjetic_KaA_bot):\n> '; read -r BOT </dev/tty; BOT=${BOT#@}
  fi
  IP=$(curl -m 10 -4 -fsS https://api.ipify.org || curl -m 10 -4 -fsS https://ifconfig.me || hostname -I | awk '{print $1}')
  DOMAIN_DEFAULT="$(printf '%s' "$IP" | tr . -).sslip.io"
  printf 'Домен (Enter — %s):\n> ' "$DOMAIN_DEFAULT"; read -r DOMAIN </dev/tty || true
  DOMAIN=${DOMAIN:-$DOMAIN_DEFAULT}
  umask 077
  cat > "$ENV_FILE" <<EOF
BOT_TOKEN=$TOKEN
BOT_USERNAME=$BOT
PUBLIC_URL=https://$DOMAIN
PORT=$PORT
DATA_DIR=$DATA_DIR
APP_TZ=Europe/Moscow
EOF
  chmod 600 "$ENV_FILE"; umask 022
fi
DOMAIN=$(grep '^PUBLIC_URL=' "$ENV_FILE" | cut -d/ -f3)

# ---------- Сервис ----------
say "Настраиваю автозапуск"
cat > /etc/systemd/system/$SERVICE.service <<EOF
[Unit]
Description=Nash budget (Telegram mini app)
After=network-online.target
Wants=network-online.target

[Service]
User=nash-budget
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) --disable-warning=ExperimentalWarning server/index.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:$PORT
}
EOF

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
fi

systemctl daemon-reload
systemctl enable -q $SERVICE caddy
systemctl restart $SERVICE
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# ---------- Проверка ----------
say "Проверяю"
for i in $(seq 1 10); do curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null || { journalctl -u $SERVICE -n 30 --no-pager; die "Приложение не запустилось (лог выше)."; }
OK=0
for i in $(seq 1 45); do curl -fsS "https://$DOMAIN/api/health" >/dev/null 2>&1 && { OK=1; break; }; sleep 2; done
BOT=$(curl -fsS "http://127.0.0.1:$PORT/api/health" | grep -o '"bot":"[^"]*"' | cut -d'"' -f4 || true)

if [ "$OK" = 1 ]; then
  printf '\n\033[1;32m✓ Готово.\033[0m Приложение: https://%s\n' "$DOMAIN"
else
  warn "Сервер работает, но HTTPS-сертификат ещё не выдан. Обычно это 1–2 минуты."
  warn "Проверить: journalctl -u caddy -n 30 --no-pager"
fi
printf 'Адрес для BotFather: https://%s\n' "$DOMAIN"
printf 'Открыть: https://t.me/%s?startapp\n' "$BOT"
printf 'Обновить позже: та же команда установки. Логи: journalctl -u %s -f\n\n' "$SERVICE"
