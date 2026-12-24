#!/bin/sh
# Builds Muse's own ffmpeg, ffprobe and fpcalc from the pinned sources in sources.txt.
# Runs inside the `ffmpeg` stage of the Dockerfile (Debian trixie); see docs/FFMPEG.md.
#
# Licence rules (Jira MUSE-227), enforced here and again by smoke.sh:
#   - never --enable-nonfree: a nonfree build cannot be redistributed
#   - no disc-decryption or DRM libraries (libdvdcss, libaacs, libbdplus, libbluray)
#   - x264 and x265 make the result GPL-2.0-or-later, so this script, sources.txt and every
#     licence text ship with the image under /usr/local/share/licenses/muse-ffmpeg, and CI
#     publishes the source tarballs (/src/dist) next to each image
#
# Output: /out is copied over / in the runtime image; /src/dist keeps the verified tarballs
# (the exact corresponding source) for the `ffmpeg-sources` Dockerfile target.
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
DEPS=/opt/deps        # static, position-independent codec libraries that get linked into libav*.so
DIST=/src/dist
WORK=/src/work
OUT=/out
LICENSES="$OUT/usr/local/share/licenses/muse-ffmpeg"
JOBS="$(nproc)"
ARCH="$(uname -m)"

export PKG_CONFIG_PATH="$DEPS/lib/pkgconfig"
mkdir -p "$DEPS" "$DIST" "$WORK" "$LICENSES"

# fetch <name>: download, verify and unpack one pinned source into $WORK/<name>, then cd there.
# A checksum mismatch stops the build (set -e): it is never called inside a command substitution.
fetch() {
  line="$(grep -E "^$1 " "$HERE/sources.txt")" || { echo "build.sh: $1 is not pinned in sources.txt" >&2; exit 1; }
  sha="$(echo "$line" | cut -d' ' -f4)"
  url="$(echo "$line" | cut -d' ' -f5)"
  file="$DIST/$(basename "$url")"
  # zimg's tag archive is named after the tag only; give it a recognisable file name.
  [ "$1" = zimg ] && file="$DIST/zimg-$(basename "$url")"
  [ -f "$file" ] || curl -fsSL --retry 5 --retry-delay 5 -o "$file" "$url"
  echo "$sha  $file" | sha256sum -c -
  mkdir -p "$WORK/$1"
  tar -xf "$file" -C "$WORK/$1" --strip-components=1
  cd "$WORK/$1"
}

# keep_licence <name> <file>...: copy licence texts next to the binaries they cover.
keep_licence() {
  name="$1"; shift
  mkdir -p "$LICENSES/$name"
  cp "$@" "$LICENSES/$name/"
}

# --- x264 (GPL): H.264 software encoder, 8 and 10 bit -------------------------------------------
fetch x264
./configure --prefix="$DEPS" --enable-static --enable-pic --disable-cli --bit-depth=all
make -j"$JOBS"
make install
keep_licence x264 COPYING

# --- x265 (GPL): HEVC software encoder, 8 bit with the 10 bit library linked in ------------------
fetch x265
keep_licence x265 COPYING
X265_COMMON="-DCMAKE_INSTALL_PREFIX=$DEPS -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DENABLE_PIC=ON -DENABLE_LIBNUMA=OFF"
mkdir -p build10 build8
cd build10
# shellcheck disable=SC2086
cmake -G Ninja ../source $X265_COMMON -DHIGH_BIT_DEPTH=ON -DEXPORT_C_API=OFF
ninja
cd ../build8
cp ../build10/libx265.a libx265_main10.a
# shellcheck disable=SC2086
cmake -G Ninja ../source $X265_COMMON -DEXTRA_LIB=x265_main10.a -DEXTRA_LINK_FLAGS=-L. -DLINKED_10BIT=ON
ninja
# Merge both bit depths into the single libx265.a that x265.pc points at.
mv libx265.a libx265_main.a
printf 'CREATE libx265.a\nADDLIB libx265_main.a\nADDLIB libx265_main10.a\nSAVE\nEND\n' | ar -M
ninja install

# --- opus (BSD) ---------------------------------------------------------------------------------
fetch opus
./configure --prefix="$DEPS" --enable-static --disable-shared --with-pic --disable-doc --disable-extra-programs
make -j"$JOBS"
make install
keep_licence opus COPYING

# --- LAME (LGPL): MP3 encoder, used by the music transcoder ------------------------------------------
fetch lame
./configure --prefix="$DEPS" --enable-static --disable-shared --with-pic --disable-frontend --disable-decoder
make -j"$JOBS"
make install
keep_licence lame COPYING LICENSE

# --- dav1d (BSD): AV1 software decoder ----------------------------------------------------------
fetch dav1d
meson setup build --prefix="$DEPS" --libdir=lib --buildtype=release --default-library=static \
  -Denable_tools=false -Denable_tests=false
ninja -C build install
keep_licence dav1d COPYING

# --- zimg (WTFPL): zscale filter, used for HDR to SDR colour conversion --------------------------
fetch zimg
./autogen.sh
./configure --prefix="$DEPS" --enable-static --disable-shared --with-pic
make -j"$JOBS"
make install
keep_licence zimg COPYING

# --- chromaprint library (LGPL/MIT) --------------------------------------------------------------
# Built with its bundled KissFFT so it does not need ffmpeg; fpcalc is built further down, after ffmpeg.
fetch chromaprint
cmake -G Ninja -B build-lib -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$DEPS" -DCMAKE_INSTALL_LIBDIR=lib \
  -DBUILD_SHARED_LIBS=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_TOOLS=OFF -DBUILD_TESTS=OFF -DFFT_LIB=kissfft
ninja -C build-lib install
keep_licence chromaprint LICENSE.md

# --- NVENC/NVDEC headers (MIT): headers only, the NVIDIA driver is loaded at run time ------------
fetch nv-codec-headers
make install PREFIX="$DEPS"
head -n 26 include/ffnvcodec/nvEncodeAPI.h > LICENSE.nvEncodeAPI.txt
keep_licence nv-codec-headers LICENSE.nvEncodeAPI.txt

# --- ffmpeg --------------------------------------------------------------------------------------
# --disable-autodetect: nothing is linked unless it is named below, so the docs can list it.
# --extra-libs covers what the static codec libraries above need (C++ runtime, threads, maths, dlopen);
# --extra-cflags/--extra-ldflags are for LAME, which has no pkg-config file.
# libass, fontconfig, freetype, fribidi, harfbuzz, gnutls, zlib, bzip2, libva, libdrm and libvpl are Debian's
# shared libraries: they parse untrusted fonts or must match the GPU drivers, so they follow Debian updates.
case "$ARCH" in
  x86_64) HW_ARCH_FLAGS="--enable-libvpl"; HW_ARCH_PACKAGES="libvpl-dev" ;;   # Intel Quick Sync only exists on x86
  *) HW_ARCH_FLAGS=""; HW_ARCH_PACKAGES="" ;;
esac
fetch ffmpeg
# shellcheck disable=SC2086
./configure \
  --prefix=/usr/local \
  --extra-version=muse \
  --enable-shared --disable-static \
  --disable-debug --disable-doc --disable-ffplay \
  --disable-autodetect \
  --extra-cflags="-I$DEPS/include" --extra-ldflags="-L$DEPS/lib" \
  --extra-libs="-lstdc++ -lpthread -lm -ldl" \
  --enable-gpl \
  --enable-libx264 --enable-libx265 --enable-libopus --enable-libmp3lame --enable-libdav1d \
  --enable-libzimg --enable-chromaprint \
  --enable-libass --enable-libfontconfig --enable-libfreetype --enable-libfribidi --enable-libharfbuzz \
  --enable-gnutls --enable-zlib --enable-bzlib --enable-iconv \
  --enable-vaapi --enable-libdrm --enable-v4l2-m2m \
  --enable-ffnvcodec --enable-nvenc --enable-nvdec --enable-cuvid --enable-cuda-llvm \
  $HW_ARCH_FLAGS
make -j"$JOBS"
make install DESTDIR="$OUT"
keep_licence ffmpeg COPYING.GPLv2 COPYING.LGPLv2.1 LICENSE.md CREDITS

# --- fpcalc (chromaprint's command line tool), linked against the ffmpeg libraries just built ----
cd "$WORK/chromaprint"
PKG_CONFIG_PATH="$OUT/usr/local/lib/pkgconfig:$PKG_CONFIG_PATH" \
cmake -G Ninja -B build-tools -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_TOOLS=ON -DBUILD_TESTS=OFF \
  -DFFT_LIB=kissfft -DFFMPEG_ROOT="$OUT/usr/local" -DCMAKE_EXE_LINKER_FLAGS="-Wl,-rpath-link,$OUT/usr/local/lib"
ninja -C build-tools fpcalc
install -m 0755 build-tools/src/cmd/fpcalc "$OUT/usr/local/bin/fpcalc"

# --- trim to what the runtime image needs, and record exactly what was built ---------------------
rm -rf "$OUT/usr/local/include" "$OUT/usr/local/lib/pkgconfig" "$OUT/usr/local/share/ffmpeg/examples"
find "$OUT/usr/local/lib" -name '*.so' -type l -delete   # unversioned dev symlinks
strip --strip-unneeded "$OUT"/usr/local/bin/* "$OUT"/usr/local/lib/*.so.*
cp "$HERE/sources.txt" "$HERE/build.sh" "$LICENSES/"   # NOTICE is added by the Dockerfile
# shellcheck disable=SC2086
dpkg-query -W -f '${Package} ${Version}\n' \
  libass-dev libfontconfig-dev libfreetype-dev libfribidi-dev libharfbuzz-dev libgnutls28-dev zlib1g-dev libbz2-dev \
  libva-dev libdrm-dev $HW_ARCH_PACKAGES > "$LICENSES/debian-build-packages.txt"
rm -rf "$WORK"
