#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/release-smoke/run.sh IMAGE}
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
image_id=$(docker image inspect --format '{{.Id}}' "$image")
prefix="helpdesk-smoke-$$-$RANDOM"
database="$prefix-db"
app="$prefix-app"
cleanup() {
  docker rm -fv "$app" "$database" >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$prefix" >/dev/null
database_password=$(openssl rand -hex 24)
docker run -d --network "$prefix" --name "$database" \
  -e POSTGRES_USER=smoke -e "POSTGRES_PASSWORD=$database_password" -e POSTGRES_DB=release_smoke \
  postgres:17 >/dev/null
for attempt in {1..30}; do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U smoke -d release_smoke >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$database" pg_isready -h 127.0.0.1 -U smoke -d release_smoke

database_url=$(node -e '
  const url = new URL("postgresql://localhost:5432/release_smoke");
  url.hostname = process.argv[1];
  url.username = "smoke";
  url.password = process.argv[2];
  console.log(url.href);
' "$database" "$database_password")
export SMOKE_PASSWORD
SMOKE_PASSWORD=$(openssl rand -hex 18)
app_options=(--network "$prefix" -e NODE_ENV=production
  -e GRAPH_ENABLED=false -e IMAP_HOST= -e SMTP_HOST=
  -e POWER_AUTOMATE_OUTBOUND_ENABLED=false -e POWER_AUTOMATE_INTAKE_KEY=
  -e GROQ_API_KEY= -e INITIAL_ADMIN_EMAIL=
  -e "JWT_SECRET=$(openssl rand -hex 32)"
  -e "DATABASE_URL=$database_url" -e "DIRECT_URL=$database_url")
docker run --rm "${app_options[@]}" "$image_id" npm run db:deploy --prefix server
docker run --rm "${app_options[@]}" "$image_id" npm run db:init --prefix server
docker run --rm -i "${app_options[@]}" -e SMOKE_PASSWORD "$image_id" node - < "$script_dir/seed.cjs"
docker run -d "${app_options[@]}" --name "$app" -p 127.0.0.1::4000 "$image_id" >/dev/null

binding=$(docker port "$app" 4000/tcp)
export SMOKE_BASE_URL="http://localhost:${binding##*:}"
for attempt in {1..30}; do
  if curl -fsS --max-time 2 "$SMOKE_BASE_URL/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if ! node "$script_dir/browser.cjs"; then
  docker logs "$app" >&2
  exit 1
fi
printf 'Browser smoke passed for %s (%s)\n' "$image" "$image_id"
