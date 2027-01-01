#!/usr/bin/env bash
# Runs inside a subshell so sourcing by postgres entrypoint cannot leak shell options.
(
  set -euo pipefail

  extract_password() {
    local url="$1"
    local name="$2"
    if [ -z "$url" ]; then
      echo "Missing required database URL: ${name}" >&2
      exit 1
    fi
    perl -e '
      my ($url, $name) = @ARGV;
      $url =~ m{^postgres(?:ql)?://[^:/]+:([^@]+)@}
        or die "Invalid database URL format for $name\n";
      my $pw = $1;
      $pw =~ s/%([0-9A-Fa-f]{2})/chr(hex($1))/eg;
      print $pw;
    ' "$url" "$name"
  }

  core_pw=$(extract_password "${CORE_DATABASE_URL:-}" "CORE_DATABASE_URL")
  notifications_pw=$(extract_password "${NOTIFICATIONS_DATABASE_URL:-}" "NOTIFICATIONS_DATABASE_URL")
  location_pw=$(extract_password "${LOCATION_DATABASE_URL:-}" "LOCATION_DATABASE_URL")
  calls_pw=$(extract_password "${CALLS_DATABASE_URL:-}" "CALLS_DATABASE_URL")
  expenses_pw=$(extract_password "${EXPENSES_DATABASE_URL:-}" "EXPENSES_DATABASE_URL")
  media_pw=$(extract_password "${MEDIA_DATABASE_URL:-}" "MEDIA_DATABASE_URL")
  events_pw=$(extract_password "${EVENTS_DATABASE_URL:-}" "EVENTS_DATABASE_URL")

  psql \
    -v ON_ERROR_STOP=1 \
    --username "$POSTGRES_USER" \
    --dbname postgres \
    -v core_db_password="$core_pw" \
    -v notifications_db_password="$notifications_pw" \
    -v location_db_password="$location_pw" \
    -v calls_db_password="$calls_pw" \
    -v expenses_db_password="$expenses_pw" \
    -v media_db_password="$media_pw" \
    -v events_db_password="$events_pw" \
    -f /etc/circleup/init.sql
)
