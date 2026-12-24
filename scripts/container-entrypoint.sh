#!/bin/sh
set -eu

if [ "${PORT+x}" = x ]; then
  port=$PORT
else
  port=10000
fi

case "$port" in
  ''|*[!0-9]*)
    printf '%s\n' 'PORT must be an integer TCP port from 1 to 65535.' >&2
    exit 64
    ;;
esac

# Strip leading zeroes before shell arithmetic so the value is always decimal.
while [ "${port#0}" != "$port" ]; do
  port=${port#0}
done
if [ -z "$port" ] || [ "${#port}" -gt 5 ] || [ "$port" -gt 65535 ]; then
  printf '%s\n' 'PORT must be an integer TCP port from 1 to 65535.' >&2
  exit 64
fi

exec dotnet DropLink.Api.dll --urls "http://0.0.0.0:$port"
