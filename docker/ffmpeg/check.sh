#!/bin/sh
# muse-ffmpeg-check: prints which encoders the bundled ffmpeg reports and, where a GPU is visible
# inside the container, tries a tiny real encode on it. The entrypoint runs it once at startup;
# run it by hand with: docker exec <container> muse-ffmpeg-check
# It never fails the container: hardware transcoding is optional. Everything goes to stderr so it
# never mixes into the output of a command run through the entrypoint.
set -u
exec >&2

FFMPEG="${MUSE_FFMPEG:-ffmpeg}"
[ "$FFMPEG" = off ] && FFMPEG=ffmpeg
VERSION="$("$FFMPEG" -hide_banner -version 2>/dev/null | head -n 1)"
if [ -z "$VERSION" ]; then
  echo "muse-ffmpeg-check: ffmpeg not found"
  exit 0
fi
echo "muse-ffmpeg-check: $VERSION"

ENCODERS="$("$FFMPEG" -hide_banner -encoders 2>/dev/null)"
has() { echo "$ENCODERS" | grep -q " $1 "; }
list() {
  out=""
  for enc in "$@"; do has "$enc" && out="$out $enc"; done
  echo "${out:- none}"
}
echo "muse-ffmpeg-check: software encoders:$(list libx264 libx265 aac libopus ac3 eac3)"
echo "muse-ffmpeg-check: hardware encoders compiled in:$(list h264_vaapi hevc_vaapi h264_qsv hevc_qsv h264_nvenc hevc_nvenc h264_v4l2m2m)"

# try <label> <ffmpeg args...>: a quarter-second 320x240 encode to nowhere; killed after 10 seconds so a
# hung GPU driver cannot hold up startup.
try() {
  label="$1"; shift
  if err="$(timeout -k 2 10 "$FFMPEG" -hide_banner -v error -nostdin "$@" -f null - 2>&1)"; then
    echo "muse-ffmpeg-check: $label: working"
  else
    echo "muse-ffmpeg-check: $label: not usable ($(echo "$err" | head -n 1))"
  fi
}
PATTERN="testsrc2=size=320x240:rate=24:duration=0.25"

FOUND_RENDER=""
for dev in /dev/dri/renderD*; do
  [ -e "$dev" ] || continue
  FOUND_RENDER=yes
  has h264_vaapi && try "VA-API ($dev)" -vaapi_device "$dev" -f lavfi -i "$PATTERN" -vf format=nv12,hwupload -c:v h264_vaapi
  has h264_qsv && try "Quick Sync ($dev)" -init_hw_device "qsv=hw,child_device=$dev" -f lavfi -i "$PATTERN" -vf format=nv12 -c:v h264_qsv
done
[ -n "$FOUND_RENDER" ] || echo "muse-ffmpeg-check: no /dev/dri render device in the container (VA-API and Quick Sync off)"

if [ -e /dev/nvidiactl ]; then
  has h264_nvenc && try "NVENC" -f lavfi -i "$PATTERN" -c:v h264_nvenc
else
  echo "muse-ffmpeg-check: no NVIDIA device in the container (NVENC off)"
fi
exit 0
