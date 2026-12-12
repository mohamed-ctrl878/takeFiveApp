#!/usr/bin/env bash
# Take 5 — first-time server setup (Ubuntu 22.04/24.04). Run as root from the extracted release:
#   sudo bash /opt/takefive/app/deploy/setup.sh                 # hosts on <name>.<ip>.sslip.io
#   sudo bash /opt/takefive/app/deploy/setup.sh --domain take5.example.com
# Safe to run again: existing secrets and settings are kept.
set -euo pipefail

BASE=/opt/takefive
APP=$BASE/app
ENVF=$BASE/.env.prod
DOMAIN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    *) echo "unknown option: $1"; exit 1 ;;
  esac
done

say()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✔ %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m✘ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "شغّل السكربت بصلاحيات root:  sudo bash $0"
[ -f "$APP/deploy/docker-compose.prod.yml" ] || die "لم أجد ملفات المشروع في $APP. فك الأرشيف هناك أولاً."
mkdir -p "$BASE/backups"

# ── env file helpers (values are single-quoted: literal for both bash and docker compose) ──
touch "$ENVF"; chmod 600 "$ENVF"
get_env() { grep -E "^$1=" "$ENVF" | tail -1 | sed -E "s/^$1=//; s/^'(.*)'$/\1/" || true; }
set_env() {
  case "$2" in *"'"*) die "القيمة الخاصة بـ $1 لا يجوز أن تحتوي علامة '";; esac
  local tmp; tmp=$(mktemp); grep -vE "^$1=" "$ENVF" > "$tmp" || true
  printf "%s='%s'\n" "$1" "$2" >> "$tmp"; cat "$tmp" > "$ENVF"; rm -f "$tmp"
}
ensure_secret() { [ -n "$(get_env "$1")" ] || set_env "$1" "$(openssl rand -base64 32 | tr -d '\n')"; }
ensure_password() { [ -n "$(get_env "$1")" ] || set_env "$1" "$(openssl rand -hex 24)"; }

# ── 1. System packages, Docker, swap, firewall ──
say "1/6 تجهيز السيرفر (Docker والجدار الناري)"
export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg openssl ufw
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi
command -v ufw >/dev/null || apt-get install -y ufw
ok "Docker $(docker --version | awk '{print $3}' | tr -d ,)"

# Building the apps needs more than 1-2 GB RAM: add swap once.
if [ "$(swapon --show | wc -l)" -eq 0 ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "swap 2G"
fi

ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
ufw --force enable >/dev/null
ok "الجدار الناري: SSH و 80 و 443 فقط"

# ── 2. Hosts ──
say "2/6 العناوين"
if [ -n "$DOMAIN" ]; then
  set_env DRIVER_HOST "app.$DOMAIN"; set_env CASHIER_HOST "cashier.$DOMAIN"; set_env ADMIN_HOST "admin.$DOMAIN"
elif [ -z "$(get_env DRIVER_HOST)" ]; then
  IP=$(curl -fsS4 --max-time 10 https://api.ipify.org || hostname -I | awk '{print $1}')
  [ -n "$IP" ] || die "تعذّر معرفة عنوان IP العام للسيرفر"
  D=$(echo "$IP" | tr . -)
  set_env DRIVER_HOST "app.$D.sslip.io"; set_env CASHIER_HOST "cashier.$D.sslip.io"; set_env ADMIN_HOST "admin.$D.sslip.io"
fi
ok "السائق:  https://$(get_env DRIVER_HOST)"
ok "الكاشير: https://$(get_env CASHIER_HOST)"
ok "الإدارة: https://$(get_env ADMIN_HOST)"

if [ -z "$(get_env ACME_EMAIL)" ]; then
  read -rp "بريدك الإلكتروني (لتنبيهات تجديد شهادة الأمان): " EMAIL
  [ -n "$EMAIL" ] || die "البريد مطلوب"
  set_env ACME_EMAIL "$EMAIL"
  set_env VAPID_SUBJECT "mailto:$EMAIL"
fi

# ── 3. Secrets ──
say "3/6 إنشاء كلمات السر والمفاتيح (مرة واحدة فقط)"
ensure_password DB_OWNER_PASSWORD
ensure_password APP_DB_PASSWORD
ensure_secret JWT_SECRET
ensure_secret FIELD_ENC_KEY
ensure_secret HASH_PEPPER
[ -n "$(get_env BACKUP_KEEP_DAYS)" ] || set_env BACKUP_KEEP_DAYS 14
ok "محفوظة في $ENVF (لا يقرؤها إلا root)"

# ── 4. Build images ──
say "4/6 بناء التطبيق (يستغرق 5 إلى 10 دقائق في أول مرة)"
cd "$APP"
docker build -f deploy/Dockerfile --target api -t takefive-api:latest .
docker build -f deploy/Dockerfile --target web -t takefive-web:latest .
if [ -z "$(get_env VAPID_PUBLIC_KEY)" ]; then
  KEYS=$(docker run --rm takefive-api:latest node dist/cli/gen-vapid.js)
  set_env VAPID_PUBLIC_KEY "$(echo "$KEYS" | sed -n 's/^VAPID_PUBLIC_KEY=//p')"
  set_env VAPID_PRIVATE_KEY "$(echo "$KEYS" | sed -n 's/^VAPID_PRIVATE_KEY=//p')"
fi
ok "تم البناء"

# ── 5. SMS gateway ──
say "5/6 بوابة الرسائل (رموز تحقق السائقين)"
install -m 0755 "$APP/deploy/tf" /usr/local/bin/tf
if [ -z "$(get_env OTP_PROVIDER)" ]; then
  echo "هل عندك الآن بيانات بوابة الرسائل المصرية (رابط الإرسال ومفتاح الـ API)؟"
  read -rp "اكتب y للإعداد الآن، أو اضغط Enter للإعداد لاحقاً بالأمر: tf sms  " ANS
  if [ "$ANS" = "y" ] || [ "$ANS" = "Y" ]; then
    tf sms --no-restart
  else
    set_env OTP_PROVIDER none
    echo "⚠ بدون بوابة رسائل: لوحة الإدارة والكاشير يعملان، لكن السائقين لن تصلهم رموز التحقق حتى تشغّل: tf sms"
  fi
fi

# ── 6. Start ──
say "6/6 التشغيل"
tf up
echo
ok "تم! افتح لوحة الإدارة من الكمبيوتر أو الهاتف:"
echo "      https://$(get_env ADMIN_HOST)"
tf setup-code || true
echo
echo "أوامر مفيدة:  tf status | tf logs api | tf update <archive> | tf backup-now | tf sms | tf help"
