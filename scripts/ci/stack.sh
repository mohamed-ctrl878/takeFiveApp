#!/usr/bin/env bash
# The production stack (deploy/docker-compose.prod.yml, same images as the server) on this machine, for the CI tests.
# Hosts are driver.localhost, cashier.localhost and admin.localhost on ports 80/443 with Caddy's local certificates.
# Staging mode is on (test phone numbers), the database is throw-away.
#
#   bash scripts/ci/stack.sh up        # needs images takefive-api:latest and takefive-web:latest
#   bash scripts/ci/stack.sh seed      # prints the test admin as JSON (used by the browser tests)
#   bash scripts/ci/stack.sh cleanup   # closes the test accounts
#   bash scripts/ci/stack.sh logs | down
set -euo pipefail
cd "$(dirname "$0")/../.."
ENVF=deploy/.env.ci
export TF_ENV_FILE=.env.ci TF_BACKUP_DIR=./.ci-backups
C=(docker compose -p takefive-ci -f deploy/docker-compose.prod.yml --env-file "$ENVF")
rnd() { node -e "process.stdout.write(require('crypto').randomBytes(32).toString('$1'))"; }

case "${1:-}" in
  up)
    if [ ! -f "$ENVF" ]; then
      cat > "$ENVF" <<ENV
DRIVER_HOST='driver.localhost'
CASHIER_HOST='cashier.localhost'
ADMIN_HOST='admin.localhost'
ACME_EMAIL='ci@example.com'
DB_OWNER_PASSWORD='$(rnd hex)'
APP_DB_PASSWORD='$(rnd hex)'
JWT_SECRET='$(rnd base64)'
FIELD_ENC_KEY='$(rnd base64)'
HASH_PEPPER='$(rnd base64)'
OTP_PROVIDER='none'
DEPLOY_ENV='staging'
TEST_PHONE_PREFIX='+2010999'
LICENSE_READER='fake'
ENV
    fi
    mkdir -p deploy/.ci-backups
    "${C[@]}" up -d --wait db
    "${C[@]}" run --rm -T api node dist/cli/migrate.js
    "${C[@]}" up -d --wait api worker web
    for i in $(seq 1 60); do
      curl -kfsS https://admin.localhost/v1/setup/status >/dev/null 2>&1 && { echo "stack is up"; exit 0; }
      sleep 2
    done
    "${C[@]}" logs --tail 60; exit 1 ;;
  seed)    "${C[@]}" run --rm -T --no-deps api node dist/cli/e2e-seed.js --owner-if-empty ;;
  cleanup) "${C[@]}" run --rm -T --no-deps api node dist/cli/e2e-seed.js --cleanup ;;
  logs)    "${C[@]}" logs --tail "${2:-200}" ;;
  down)    "${C[@]}" down -v --remove-orphans; rm -f "$ENVF"; rm -rf deploy/.ci-backups ;;
  *) echo "usage: stack.sh up|seed|cleanup|logs|down"; exit 1 ;;
esac
