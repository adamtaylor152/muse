#!/bin/sh
# Muse 360 Docker entrypoint:
# - Applies UMASK (default 002 so media & download clients share group-writable hardlinks)
# - Runs as PUID:PGID (default 1000:1000; e.g. 99:100 on Unraid) when started as root
# - Automatically grants supplementary group access to /var/run/docker.sock when mounted
#   for first-time 1-click Docker auto-setup (and drops it automatically once unmounted)
# - Passes straight through if the container was already started non-root (e.g. --user)
# - Grants access to GPU render devices under /dev/dri when they are passed in
# - Logs which encoders the bundled ffmpeg has and whether a GPU is usable (muse-ffmpeg-check)
set -eu

# ffmpeg self-check: informational only (stderr), never blocks startup. MUSE_FFMPEG_CHECK=off skips it.
# It only runs when the container starts the server (node), not for one-off commands, and it runs as
# the user Muse will run as (pass the privilege-dropping command as arguments), so a GPU it reports
# as working is one the app can really open.
MUSE_COMMAND="${1:-}"
ffmpeg_check() {
  if [ "$MUSE_COMMAND" = node ] && [ "${MUSE_FFMPEG_CHECK:-on}" != "off" ] && command -v muse-ffmpeg-check >/dev/null 2>&1; then
    "$@" muse-ffmpeg-check || true
  fi
}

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
  ffmpeg_check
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

# Explicit root override (PUID=0 — never mutate root's primary group via usermod).
if [ "$TARGET_UID" = "0" ]; then
  mkdir -p "${MUSE_CONFIG_DIR:-/config}" "${MUSE_CACHE_DIR:-/cache}"
  ffmpeg_check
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
    useradd -K UID_MIN=1 -M -d "${MUSE_CONFIG_DIR:-/config}" -s /usr/sbin/nologin -u "$TARGET_UID" -g "$TARGET_GID" "$RUN_USER"
  fi
fi

# 6. If /var/run/docker.sock is mounted, grant supplementary group access when needed so 1-click Docker
#    auto-setup works out of the box on Linux (docker GID e.g. 999/281) and Unraid (root:root 0660)
#    without manual group_add — and drops automatically once the socket mount is removed after setup.
if [ -S /var/run/docker.sock ]; then
  SOCK_GID="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo '')"
  SOCK_MODE="$(stat -c '%a' /var/run/docker.sock 2>/dev/null || echo '')"
  case "$SOCK_GID" in
    ''|*[!0-9]*) ;;
    0)
      # Unraid 6.12/7.0 & Docker Desktop expose /var/run/docker.sock as root:root 0660.
      # Only add supplementary group 0 when the socket is not already world-accessible (666/777).
      OTHER_PERM="$(printf '%s' "$SOCK_MODE" | awk '{ print substr($0, length($0), 1) }')"
      if [ "$TARGET_GID" != "0" ] && [ "$OTHER_PERM" != "6" ] && [ "$OTHER_PERM" != "7" ]; then
        SOCK_GROUP="$(awk -F: '$3 == 0 { print $1; exit }' /etc/group || true)"
        if [ -n "$SOCK_GROUP" ]; then
          usermod -aG "$SOCK_GROUP" "$RUN_USER" 2>/dev/null || true
        fi
      fi
      ;;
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

# 6b. If GPU render devices are passed in (devices: /dev/dri), add the groups that own them (the host's
#     render/video GIDs differ per distribution) so VA-API and Quick Sync work for PUID without group_add.
for dev in /dev/dri/renderD* /dev/dri/card*; do
  [ -e "$dev" ] || continue
  DEV_GID="$(stat -c '%g' "$dev" 2>/dev/null || echo '')"
  case "$DEV_GID" in
    ''|*[!0-9]*|0) continue ;;
  esac
  [ "$DEV_GID" = "$TARGET_GID" ] && continue
  # A dedicated group name per device GID (-o: the number may already be used by an image group).
  # Access is by number, so the user ends up holding exactly the GIDs that own the passed-in devices.
  DEV_GROUP="gpu$DEV_GID"
  grep -q "^${DEV_GROUP}:" /etc/group || groupadd -o -g "$DEV_GID" "$DEV_GROUP" 2>/dev/null || true
  usermod -aG "$DEV_GROUP" "$RUN_USER" 2>/dev/null || true
done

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

# 8. Drop privileges via setpriv (--init-groups keeps the user's supplementary groups including dockersock; exec keeps Node as PID 1).
# Like su-exec did, point HOME at the target user's home instead of leaving it as /root.
HOME="$(awk -F: -v user="$RUN_USER" '$1 == user { print $6; exit }' /etc/passwd)"
export HOME="${HOME:-/}"
ffmpeg_check setpriv --reuid "$RUN_USER" --regid "$TARGET_GID" --init-groups
exec setpriv --reuid "$RUN_USER" --regid "$TARGET_GID" --init-groups "$@"
