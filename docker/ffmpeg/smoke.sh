#!/bin/sh
# Smoke test for the Muse-built ffmpeg, ffprobe and fpcalc. Runs the real binaries on generated
# test patterns (testsrc2 / sine), never on real media. CI runs it through the `ffmpeg-smoke`
# Dockerfile target; in a running container: docker exec <container> muse-ffmpeg-smoke
#
# It proves the software paths work. It can only prove the hardware encoders are compiled in:
# a real VA-API, Quick Sync or NVENC encode needs a GPU (see `muse-ffmpeg-check` and docs/FFMPEG.md).
set -eu

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
cd "$T"

fail() { echo "ffmpeg-smoke: FAIL: $*" >&2; exit 1; }
pass() { echo "ffmpeg-smoke: ok: $*"; }
ff() { ffmpeg -hide_banner -v error -nostdin -y "$@"; }
# codec <stream> <file>: "h264,yuv420p" for video, "aac" for audio.
codec() { ffprobe -v error -select_streams "$1" -show_entries stream=codec_name,pix_fmt -of csv=p=0 "$2" | sed 's/,$//'; }

ffmpeg -hide_banner -version | head -n 1

# Licence guard: the build must stay redistributable and free of disc-decryption / DRM libraries.
CONF="$(ffmpeg -hide_banner -buildconf)"
for banned in nonfree libdvdcss libaacs libbdplus libbluray libfdk; do
  case "$CONF" in *"$banned"*) fail "build configuration contains $banned" ;; esac
done
pass "no nonfree, disc-decryption or DRM components in the build configuration"

# Every shared library the three programs need is present.
for bin in ffmpeg ffprobe fpcalc; do
  if ldd "$(command -v "$bin")" | grep -q 'not found'; then fail "$bin has unresolved shared libraries"; fi
done
pass "shared libraries resolve"

VIDEO="-f lavfi -i testsrc2=size=640x360:rate=24:duration=2"
AUDIO="-f lavfi -i sine=frequency=440:sample_rate=48000:duration=2"

# 1. Software H.264 + AAC.
# shellcheck disable=SC2086
ff $VIDEO $AUDIO -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -ac 2 h264.mp4
[ "$(codec v:0 h264.mp4)" = "h264,yuv420p" ] || fail "libx264 encode"
[ "$(codec a:0 h264.mp4)" = "aac" ] || fail "aac encode"
pass "H.264 (libx264) + AAC encode"

# 2. HLS with fragmented MP4 segments.
ff -i h264.mp4 -c copy -f hls -hls_time 1 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename 'seg%d.m4s' hls.m3u8
[ -s init.mp4 ] && [ -s seg0.m4s ] || fail "HLS fMP4 segments missing"
grep -q '#EXT-X-MAP:URI="init.mp4"' hls.m3u8 || fail "HLS playlist has no fMP4 init segment"
ff -i hls.m3u8 -f null - || fail "HLS playlist does not decode"
pass "HLS fMP4 segment + playlist"

# 3. HEVC 10 bit, Opus, AC-3 and E-AC-3.
# shellcheck disable=SC2086
ff $VIDEO $AUDIO -c:v libx265 -preset ultrafast -x265-params log-level=error -pix_fmt yuv420p10le -c:a libopus hevc.mkv
[ "$(codec v:0 hevc.mkv)" = "hevc,yuv420p10le" ] || fail "libx265 10 bit encode"
[ "$(codec a:0 hevc.mkv)" = "opus" ] || fail "libopus encode"
# shellcheck disable=SC2086
ff $AUDIO -c:a ac3 ac3.mkv && [ "$(codec a:0 ac3.mkv)" = "ac3" ] || fail "ac3 encode"
# shellcheck disable=SC2086
ff $AUDIO -c:a eac3 eac3.mkv && [ "$(codec a:0 eac3.mkv)" = "eac3" ] || fail "eac3 encode"
# shellcheck disable=SC2086
ff $AUDIO -c:a libmp3lame -b:a 128k mp3.mp3 && [ "$(codec a:0 mp3.mp3)" = "mp3" ] || fail "libmp3lame encode"
pass "HEVC 10 bit (libx265), Opus, AC-3, E-AC-3, MP3 encode"

# 4. Subtitle burn-in (libass + fontconfig): the burned frame must differ from the plain frame.
printf '1\n00:00:00,000 --> 00:00:02,000\nMuse subtitle burn-in\n' > sub.srt
frame_md5() { ffmpeg -hide_banner -v error -nostdin -i h264.mp4 "$@" -frames:v 1 -f md5 -; }
PLAIN="$(frame_md5)"
BURNED="$(frame_md5 -vf subtitles=sub.srt)"
[ -n "$BURNED" ] && [ "$PLAIN" != "$BURNED" ] || fail "subtitle burn-in drew nothing (libass or fonts missing)"
pass "subtitle burn-in (libass + fontconfig)"

# 5. HDR to SDR tone mapping (zimg zscale + tonemap) on a 10 bit BT.2020 PQ tagged pattern.
# shellcheck disable=SC2086
ff $VIDEO -vf "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p" \
  -c:v libx264 -preset veryfast sdr.mp4
[ "$(codec v:0 sdr.mp4)" = "h264,yuv420p" ] || fail "zscale/tonemap HDR to SDR"
pass "HDR to SDR tone mapping (zscale + tonemap)"

# 6. AV1 decode (dav1d) is compiled in.
ffmpeg -hide_banner -decoders | grep -q ' libdav1d ' || fail "libdav1d decoder missing"
pass "AV1 decoder (libdav1d) compiled in"

# 7. Chromaprint: ffmpeg's muxer and fpcalc, the tool the music scanner calls.
ff -f lavfi -i "sine=frequency=330:duration=12" -f lavfi -i "sine=frequency=550:duration=12" \
  -filter_complex amix=inputs=2 -c:a pcm_s16le tone.wav
FP="$(ffmpeg -hide_banner -v error -nostdin -i tone.wav -f chromaprint -fp_format base64 -)"
[ -n "$FP" ] || fail "ffmpeg chromaprint muxer produced no fingerprint"
fpcalc -json tone.wav | grep -q '"fingerprint": *"[A-Za-z0-9_-]' || fail "fpcalc produced no fingerprint"
pass "Chromaprint fingerprint (ffmpeg muxer + fpcalc)"

# 8. Hardware encoders: compiled in only. Nothing here touches a GPU.
ENCODERS="$(ffmpeg -hide_banner -encoders)"
HW="h264_vaapi hevc_vaapi h264_nvenc hevc_nvenc"
[ "$(uname -m)" = x86_64 ] && HW="$HW h264_qsv hevc_qsv"
for enc in $HW; do
  echo "$ENCODERS" | grep -q " $enc " || fail "hardware encoder $enc is not compiled in"
done
pass "hardware encoders compiled in ($HW); a real hardware encode is NOT tested here"
echo "ffmpeg-smoke: all hardware encoders in this build: $(echo "$ENCODERS" | awk '$2 ~ /_(vaapi|qsv|nvenc|v4l2m2m)$/ { printf "%s ", $2 }')"

echo "ffmpeg-smoke: all checks passed"
