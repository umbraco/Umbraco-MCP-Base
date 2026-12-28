#!/usr/bin/env bash
# Start a consumer's own demo site and return once it is usable: runtime at
# Run, the admin can log in, the API user exists and content is seeded.
#
#   start-site.sh <consumer-dir>
#
# Env: SITE_SQL (required, incl. Database=), SITE_HTTP, SITE_HTTPS, SITE_LOG,
# SITE_PID_FILE. The admin login is the demo site's unattended-install test user.
set -euo pipefail

dir=$(cd "$1" && pwd)
: "${SITE_SQL:?SQL Server connection string for the site}"
http="http://localhost:${SITE_HTTP:-56472}"
https="https://localhost:${SITE_HTTPS:-44391}"
log="${SITE_LOG:-/tmp/umbraco.log}"
pid_file="${SITE_PID_FILE:-/tmp/umbraco.pid}"
api="$http/umbraco/management/api/v1"

cd "$dir"
bash scripts/bootstrap-demo-site.sh
# The name differs in case between the consumers (Local/local), which matters
# on Linux, and dev-cms refuses to start without the file: ask Program.cs.
settings=$(grep -oiE 'appsettings\.local\.json' demo-site/Program.cs | head -1)
[ -n "$settings" ] || { echo "demo-site/Program.cs loads no appsettings.local.json"; exit 1; }
SITE_SQL="$SITE_SQL" node -e '
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ ConnectionStrings: {
    umbracoDbDSN: process.env.SITE_SQL, umbracoDbDSN_ProviderName: "Microsoft.Data.SqlClient" } }))
' "demo-site/$settings"
dotnet build demo-site -nologo -v q

(
  cd demo-site
  ASPNETCORE_ENVIRONMENT=Development ASPNETCORE_URLS="$http;$https" \
  exec dotnet run --no-build --no-launch-profile
) > "$log" 2>&1 &
pid=$!
echo "$pid" > "$pid_file"

# Umbraco answers serverStatus=Run slightly before logins work (503), so the
# successful login is the readiness signal, not the status.
ready=
for _ in $(seq 1 150); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "Umbraco process died:"; tail -50 "$log"; exit 1
  fi
  if curl -s "$api/server/status" | grep -q '"Run"'; then
    code=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
      -d '{"username":"admin@admin.com","password":"1234567890"}' "$api/security/back-office/login" || true)
    if [ "$code" = 200 ]; then ready=1; break; fi
    echo "Umbraco is at Run, admin login answers $code; retrying"
  fi
  sleep 2
done
if [ -z "$ready" ]; then
  echo "Umbraco not usable after 5 minutes:"; tail -50 "$log"; exit 1
fi

node scripts/create-api-user.mjs "$http" admin@admin.com 1234567890
if [ -f scripts/publish-root-content.mjs ]; then
  node scripts/publish-root-content.mjs "$http" admin@admin.com 1234567890
fi
echo "Site ready at $https"
