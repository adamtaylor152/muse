#!/bin/sh
# Muse 360 Docker entrypoint:
# - Applies UMASK (default 002 so media & download clients share group-writable hardlinks)
# - Runs as PUID:PGID (default 1000:1000; e.g. 99:100 on Unraid) when started as root
# - Automatically grants supplementary group access to /var/run/docker.sock when mounted
#   for first-time 1-click Docker auto-setup (and drops it automatically once unmounted)
# - Passes straight through if the container was already started non-root (e.g. --user)
set -eu

# 1. Apply UMASK (supports UMASK or UMASK_SET; default 002).
UMASK_VAL="${UMASK:-${UMASK_SET:-002}}"
case "$UMASK_VAL" in
  [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7])
    umask "$UMASK_VAL"
    ;;
  *)
    echo "muse-entrypoint: ignoring invalid UMASK '$UMASK_VAL' (expected 3-4 octal digits); using 002" >&2
    umask 002
    ;;
esac

# 2. If already running as a non-root user (e.g. docker run --user or Kubernetes runAsUser), exec directly.
if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

# 3. Validate PUID / PGID (also accepts MUSE_UID / MUSE_GID; defaults to 1000:1000).
TARGET_UID="${PUID:-${MUSE_UID:-1000}}"
TARGET_GID="${PGID:-${MUSE_GID:-1000}}"

case "$TARGET_UID" in
  ''|*[!0-9]*)
    echo "muse-entrypoint: invalid PUID '$TARGET_UID'; falling back to 1000" >&2
    TARGET_UID=1000
    ;;
esac

case "$TARGET_GID" in
  ''|*[!0-9]*)
    echo "muse-entrypoint: invalid PGID '$TARGET_GID'; falling back to 1000" >&2
    TARGET_GID=1000
    ;;
esac

# Explicit root override (PUID=0 and PGID=0).
if [ "$TARGET_UID" = "0" ] && [ "$TARGET_GID" = "0" ]; then
  mkdir -p "${MUSE_CONFIG_DIR:-/config}" "${MUSE_CACHE_DIR:-/cache}"
  exec "$@"
fi

# 4. Ensure target group exists for TARGET_GID.
RUN_GROUP="$(awk -F: -v gid="$TARGET_GID" '$3 == gid { print $1; exit }' /etc/group || true)"
if [ -z "$RUN_GROUP" ]; then
  RUN_GROUP="muse"
  if grep -q "^${RUN_GROUP}:" /etc/group; then
    groupmod -g "$TARGET_GID" "$RUN_GROUP"
  else
    groupadd -g "$TARGET_GID" "$RUN_GROUP"
  fi
fi

# 5. Ensure target user exists for TARGET_UID with primary group TARGET_GID.
RUN_USER="$(awk -F: -v uid="$TARGET_UID" '$3 == uid { print $1; exit }' /etc/passwd || true)"
if [ -n "$RUN_USER" ]; then
  CUR_GID="$(id -g "$RUN_USER" 2>/dev/null || echo '')"
  if [ "$CUR_GID" != "$TARGET_GID" ]; then
    usermod -g "$TARGET_GID" "$RUN_USER"
  fi
else
  RUN_USER="muse"
  if grep -q "^${RUN_USER}:" /etc/passwd; then
    usermod -u "$TARGET_UID" -g "$TARGET_GID" "$RUN_USER"
  else
    useradd -M -d "${MUSE_CONFIG_DIR:-/config}" -s /sbin/nologin -u "$TARGET_UID" -g "$TARGET_GID" "$RUN_USER"
  fi
fi

# 6. If /var/run/docker.sock is mounted with a non-root docker group GID, grant supplementary group access
#    so 1-click Docker auto-setup works out of the box on Linux/Unraid without manual group_add.
if [ -S /var/run/docker.sock ]; then
  SOCK_GID="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo '')"
  case "$SOCK_GID" in
    ''|0|*[!0-9]*) ;;
    *)
      if [ "$SOCK_GID" != "$TARGET_GID" ]; then
        SOCK_GROUP="$(awk -F: -v gid="$SOCK_GID" '$3 == gid { print $1; exit }' /etc/group || true)"
        if [ -z "$SOCK_GROUP" ]; then
          SOCK_GROUP="dockersock"
          groupadd -g "$SOCK_GID" "$SOCK_GROUP" 2>/dev/null || true
        fi
        usermod -aG "$SOCK_GROUP" "$RUN_USER" 2>/dev/null || true
      fi
      ;;
  esac
fi

# 7. Ensure /config and /cache exist and are owned by PUID:PGID (fast check avoids slow recursive chown on every boot).
for dir in "${MUSE_CONFIG_DIR:-/config}" "${MUSE_CACHE_DIR:-/cache}"; do
  mkdir -p "$dir"
  OWNER="$(stat -c '%u:%g' "$dir" 2>/dev/null || echo '')"
  if [ "$OWNER" != "${TARGET_UID}:${TARGET_GID}" ]; then
    chown -R "${TARGET_UID}:${TARGET_GID}" "$dir"
  fi
done
if [ -f "${MUSE_CONFIG_DIR:-/config}/secret.key" ]; then
  KEY_OWNER="$(stat -c '%u:%g' "${MUSE_CONFIG_DIR:-/config}/secret.key" 2>/dev/null || echo '')"
  if [ "$KEY_OWNER" != "${TARGET_UID}:${TARGET_GID}" ]; then
    chown "${TARGET_UID}:${TARGET_GID}" "${MUSE_CONFIG_DIR:-/config}/secret.key"
  fi
fi

# 8. Drop privileges via su-exec (named user preserves supplementary groups including dockersock, keeping Node as PID 1).
exec su-exec "$RUN_USER" "$@"
