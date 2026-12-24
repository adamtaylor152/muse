# Muse's ffmpeg build

The Docker image ships its own `ffmpeg`, `ffprobe` and `fpcalc`, compiled from pinned upstream sources by the
`ffmpeg` stage of the [Dockerfile](../Dockerfile). Nothing is taken from another project's ffmpeg build. The build
script is [docker/ffmpeg/build.sh](../docker/ffmpeg/build.sh) and the pins are in
[docker/ffmpeg/sources.txt](../docker/ffmpeg/sources.txt).

Muse runs these programs as child processes. They are separate works with their own licences, listed below.

## What is verified and what is not

| Claim | Status |
| --- | --- |
| Builds on `linux/amd64` and `linux/arm64` | Verified in CI on native runners for every image build |
| Software H.264 + AAC encode, HLS fMP4 segments, HEVC 10 bit, Opus, AC-3, E-AC-3, MP3, subtitle burn-in, HDR to SDR tone mapping, Chromaprint (`ffmpeg` and `fpcalc`) | Verified: [smoke.sh](../docker/ffmpeg/smoke.sh) runs the built binaries on generated test patterns in CI, on both architectures |
| No `--enable-nonfree`, no disc-decryption or DRM library | Verified: the smoke test fails the build if the configuration contains one |
| VA-API, Quick Sync (QSV) and NVENC encoders are compiled in | Verified (`ffmpeg -encoders`) |
| **A real hardware encode on Intel, AMD or NVIDIA hardware** | **Not tested.** Neither the development machine nor GitHub's hosted runners have such a GPU. The compose snippets below follow the upstream documentation but have not been run on real hardware. Run `muse-ffmpeg-check` on your host to find out (see [Self-check](#self-check)). |
| V4L2 M2M encoders on ARM boards (for example Raspberry Pi) | Compiled in, not tested |

## Licence summary

- The build uses `--enable-gpl` because it includes x264 and x265. `ffmpeg`, `ffprobe` and the `libav*`/`libsw*`
  libraries in the image are therefore licensed **GPL-2.0-or-later**.
- It does **not** use `--enable-nonfree`, so the binaries can be redistributed. That rules out libfdk-aac and
  NVIDIA's CUDA SDK (`libnpp`); AAC uses ffmpeg's own encoder instead.
- It contains **no disc-decryption or DRM-removal code**: no libdvdcss, libaacs, libbdplus or libbluray, and no
  DVD or Blu-ray disc reading at all.
- No source is patched. The complete build scripts are in this repository, and the image carries them with every
  licence text under `/usr/local/share/licenses/muse-ffmpeg/` (start with `NOTICE` there).
- Copyright licences are not patent licences. Whether a deployment needs codec patent licences (H.264, HEVC, AAC,
  AC-3) is outside the scope of this page.

## Components built from source

Pinned by exact version and SHA-256 in `sources.txt`; statically linked into the `libav*` libraries.

| Component | Version | Licence | Used for |
| --- | --- | --- | --- |
| [FFmpeg](https://ffmpeg.org) | 9.1 | GPL-2.0-or-later (as configured here) | Everything below, plus its built-in codecs and formats |
| [x264](https://www.videolan.org/developers/x264.html) | stable branch, commit `b35605ac` | GPL-2.0-or-later | H.264 software encode (`libx264`), 8 and 10 bit |
| [x265](https://www.x265.org) | 4.2 | GPL-2.0-or-later | HEVC software encode (`libx265`), 8 and 10 bit |
| [Opus](https://opus-codec.org) | 1.6.1 | BSD-3-Clause | Opus encode and decode (`libopus`) |
| [LAME](https://lame.sourceforge.io) | 3.100 | LGPL-2.0-or-later | MP3 encode (`libmp3lame`), used by the music transcoder |
| [dav1d](https://code.videolan.org/videolan/dav1d) | 1.5.5 | BSD-2-Clause | AV1 software decode (`libdav1d`) |
| [zimg](https://github.com/sekrit-twc/zimg) | 3.0.6 | WTFPL | `zscale` filter: colour space conversion for HDR to SDR |
| [Chromaprint](https://acoustid.org/chromaprint) | 1.6.2 | LGPL-2.1-or-later (with MIT parts; bundled KissFFT is BSD-3-Clause) | `chromaprint` muxer and the `fpcalc` tool for AcoustID fingerprints |
| [nv-codec-headers](https://github.com/FFmpeg/nv-codec-headers) | 12.1.14.1 | MIT | Headers only, for NVENC, NVDEC and CUDA filters. No NVIDIA code is in the image |

## Libraries from Debian

These come from Debian 13 (trixie) packages as shared libraries, unmodified. They either parse untrusted input
(fonts embedded in video files) or must match the GPU drivers, so they follow Debian's security updates rather than
a pin in this repository. The versions a given image was compiled against are recorded in
`/usr/local/share/licenses/muse-ffmpeg/debian-build-packages.txt`; each licence is in
`/usr/share/doc/<package>/copyright` inside the image.

| Library | Licence | Used for |
| --- | --- | --- |
| libass | ISC | Subtitle rendering (`subtitles` and `ass` filters) for burn-in |
| fontconfig | MIT-style | Finding fonts for subtitles |
| FreeType | FreeType License (FTL) | Font rasterising |
| FriBidi | LGPL-2.1-or-later | Right-to-left text |
| HarfBuzz | MIT | Text shaping |
| GnuTLS | LGPL-2.1-or-later | `https` inputs |
| zlib | Zlib | Compressed streams and PNG |
| bzip2 (libbz2) | bzip2 licence (BSD-style) | bzip2-compressed Matroska tracks |
| libva, libva-drm | MIT | VA-API |
| libdrm | MIT | GPU device access |
| libvpl (amd64 only) | MIT | Quick Sync dispatcher |
| Intel VPL GPU runtime `libmfx-gen1.2` (amd64 only, run time) | MIT | Quick Sync on 11th-gen Core (Tiger Lake) and newer |
| `intel-media-va-driver` (amd64 only, run time) | MIT and BSD-3-Clause | VA-API on Intel Broadwell and newer. This is Debian's free build, not `intel-media-va-driver-non-free`: it leaves out Intel's binary-only shader kernels, so on some GPU generations it may decode but not encode, or encode only in low-power mode. Untested |
| `i965-va-driver` (amd64 only, run time) | MIT | VA-API on older Intel graphics, with the same caveat |
| DejaVu fonts | Bitstream Vera licence | Default subtitle font |

Debian pulls in further dependencies of these (for example glib, libpng, brotli, nettle); `ldd /usr/local/bin/ffmpeg`
lists them and their licences are under `/usr/share/doc` as well.

## Enabled codecs and features

`ffmpeg -buildconf` in the image prints the exact configuration. The build uses `--disable-autodetect`, so nothing
is linked unless `build.sh` names it.

**Encoders Muse needs**

| Purpose | Encoder | Source | Licence |
| --- | --- | --- | --- |
| H.264 software | `libx264` | x264 | GPL-2.0-or-later |
| HEVC software | `libx265` | x265 | GPL-2.0-or-later |
| AAC | `aac` | FFmpeg built-in | LGPL-2.1-or-later code, distributed here under GPL |
| Opus | `libopus` | Opus | BSD-3-Clause |
| MP3 | `libmp3lame` | LAME | LGPL-2.0-or-later |
| AC-3, E-AC-3 | `ac3`, `eac3` | FFmpeg built-in | as AAC |
| H.264 / HEVC / AV1 on VA-API (Intel, AMD) | `h264_vaapi`, `hevc_vaapi`, `av1_vaapi` | FFmpeg built-in + libva | as AAC; libva is MIT |
| H.264 / HEVC / AV1 on Quick Sync (amd64) | `h264_qsv`, `hevc_qsv`, `av1_qsv` | FFmpeg built-in + libvpl | as AAC; libvpl is MIT |
| H.264 / HEVC / AV1 on NVIDIA | `h264_nvenc`, `hevc_nvenc`, `av1_nvenc` | FFmpeg built-in + nv-codec-headers | as AAC; headers are MIT |
| H.264 / HEVC on ARM V4L2 | `h264_v4l2m2m`, `hevc_v4l2m2m` | FFmpeg built-in | as AAC |

**Also enabled**

- Decoders: all of FFmpeg's built-in decoders (H.264, HEVC, VP9, MPEG-2, AAC, AC-3, E-AC-3, DTS, TrueHD, FLAC, MP3
  and so on), `libdav1d` for AV1, and hardware decoding through VA-API, Quick Sync, NVDEC and CUVID.
- Muxers: all built-in, including `hls` (MPEG-TS and fragmented MP4 segments), `mp4`, `dash`, `matroska`, `mpegts`
  and `chromaprint`.
- Filters: all built-in, including `subtitles`/`ass` (burn-in), `zscale` + `tonemap` (software HDR to SDR),
  `tonemap_vaapi`, `scale_vaapi`, `overlay_vaapi`, `scale_cuda`, `overlay_cuda`, and on amd64 `vpp_qsv`.
- `fpcalc` 1.6.2, linked against these libraries.

**Deliberately left out**

- Anything nonfree (libfdk-aac, `libnpp`) and all disc or DRM libraries: see [Licence summary](#licence-summary).
- OpenCL and libplacebo, so there is no `tonemap_opencl` or `libplacebo` filter. On NVIDIA, HDR to SDR tone mapping
  runs in software (`zscale` + `tonemap`); on Intel and AMD, `tonemap_vaapi` is available.
- Vorbis, VP8/VP9 and AV1 *software encoders* (libvorbis, libvpx, SVT-AV1). Decoding those formats
  works. Add one by pinning it in `sources.txt`, building it in `build.sh` and listing it here.
- Mesa's VA-API drivers for AMD GPUs are not installed in the image (they pull in LLVM). `h264_vaapi` is compiled
  in, but AMD hardware needs the driver added first.

## Hardware transcoding in Docker

Hardware transcoding is optional; without it Muse uses the software encoders. None of the snippets below has been
run on real hardware yet (see the table at the top). Add them to the `app` service in `compose.yaml`.

How Muse uses it: when the server starts it tries a tiny encode with each hardware H.264 encoder the platform could
have (VideoToolbox on a Mac that runs Muse outside Docker; NVENC, Quick Sync and VA-API on Linux; NVENC and Quick
Sync on Windows) and keeps the ones that work. A picture that has to be re-encoded then uses the first that works, or the one chosen under
`PUT /api/settings/transcoder` (`hardware: auto | off | videotoolbox | nvenc | qsv | vaapi`). If the encoder fails
as a stream starts, that stream is made in software instead and the encoder is left alone until
`POST /api/settings/transcoder/detect`. If it fails part way through, the stream ends and the player starts a new one
where it was. VA-API uses `/dev/dri/renderD128`; set `MUSE_VAAPI_DEVICE` for another render
node. `MUSE_HARDWARE_ENCODERS=off` skips detection altogether. Only VideoToolbox both decodes and encodes on the GPU
so far; the other three decode in software and encode on the GPU. Of the four, only VideoToolbox has been run (on an
Apple Silicon Mac); NVENC, Quick Sync and VA-API are written from FFmpeg's documentation and wait for real hardware
(MUSE-236).

### Intel (VA-API and Quick Sync), AMD (VA-API)

```yaml
services:
  app:
    devices:
      - /dev/dri:/dev/dri
```

The entrypoint adds the Muse user to whichever groups own `/dev/dri/renderD*` and `/dev/dri/card*` on the host, so
`group_add` is not needed when the container starts as root with `PUID`/`PGID`. If you start the container with
`user:` instead, add the host's render group yourself:

```yaml
    group_add:
      - "993" # the number printed by: getent group render | cut -d: -f3
```

Quick Sync needs an amd64 host with an 11th-gen Core (Tiger Lake) or newer Intel GPU; on older Intel graphics use
VA-API. If a device is owned by `root:root` with mode `0660` (some NAS systems), the entrypoint leaves it alone:
change the device's group or mode on the host.

### NVIDIA (NVENC)

Install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/) on the
host, then:

```yaml
services:
  app:
    environment:
      NVIDIA_DRIVER_CAPABILITIES: compute,video,utility # "video" is what provides NVENC and NVDEC
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

On hosts where the NVIDIA runtime is registered with Docker but device reservations are not available (Unraid,
older Docker), use the runtime instead of the `deploy` block:

```yaml
services:
  app:
    runtime: nvidia
    environment:
      NVIDIA_VISIBLE_DEVICES: all
      NVIDIA_DRIVER_CAPABILITIES: compute,video,utility
```

The image contains no NVIDIA code; the container runtime mounts the host's driver libraries. The build uses the
Video Codec SDK 12.1 headers, which need NVIDIA driver 530.41.03 or newer on Linux. The image is Debian-based
(glibc) because those driver libraries do not load on Alpine (musl).

### Self-check

When the container starts the server it logs a self-check once, to stderr, as the user Muse runs as (set
`MUSE_FFMPEG_CHECK=off` to skip it). Captured on a machine with no GPU:

```text
muse-ffmpeg-check: ffmpeg version 9.1-muse Copyright (c) 2000-2026 the FFmpeg developers
muse-ffmpeg-check: software encoders: libx264 libx265 aac libopus ac3 eac3
muse-ffmpeg-check: hardware encoders compiled in: h264_vaapi hevc_vaapi h264_nvenc hevc_nvenc h264_v4l2m2m
muse-ffmpeg-check: no /dev/dri render device in the container (VA-API and Quick Sync off)
muse-ffmpeg-check: no NVIDIA device in the container (NVENC off)
```

With a working GPU passed in, the last lines should instead read like this (illustrative: not yet observed on real
hardware):

```text
muse-ffmpeg-check: VA-API (/dev/dri/renderD128): working
muse-ffmpeg-check: NVENC: working
```

"compiled in" only means the encoder exists in the binary. For each GPU visible in the container the check then
tries a quarter-second real encode (stopped after 10 seconds) and reports `working` or `not usable (<ffmpeg's error>)`. Run it again at any
time, or run the full software smoke test:

```bash
docker exec <container> muse-ffmpeg-check
docker exec <container> muse-ffmpeg-smoke
```

## Rebuilding

```bash
docker build -t muse .                      # whole image; compiles ffmpeg the first time, no smoke test
docker build --target ffmpeg-smoke .        # the same image, then the smoke test inside it
docker build --target ffmpeg -t muse-ffmpeg . # only the ffmpeg stage
```

A cold ffmpeg build takes about three and a half minutes on a 12-core Apple M2 Max and six to nine minutes on
GitHub's hosted runners; after that Docker reuses the layer until
`build.sh`, `sources.txt` or the stage's package list change. Build for your own architecture: cross-building under emulation works but is
very slow.

In CI ([docker.yml](../.github/workflows/docker.yml)) each architecture builds on its own native runner, with the
build cache stored per architecture, and the smoke test must pass before an image is pushed.

**Changing a version**

1. Edit the line in `docker/ffmpeg/sources.txt`: version, URL and the new tarball's `sha256sum`.
2. If you add or remove a library, change `build.sh`, the Debian package lists in the `Dockerfile`, and the tables on
   this page in the same commit. Never add `--enable-nonfree` or a disc/DRM library; `smoke.sh` rejects both.
3. Run `docker build --target ffmpeg-smoke .`.

**Reproducibility**

The sources compiled from this repository are exact (version and checksum pinned, no patches). The Debian base
image, compiler and the shared libraries in [Libraries from Debian](#libraries-from-debian) are whatever Debian 13
provides on the build day, so two builds are functionally the same but not bit-for-bit identical.

**Getting the exact source**

CI publishes the verified source tarballs next to every image it pushes, tagged with the commit the image was
built from (the image's `org.opencontainers.image.revision` label):

```bash
docker create --name muse-src ghcr.io/adamtaylor152/muse:ffmpeg-sources-<revision> none
docker cp muse-src:/ ./ffmpeg-sources && docker rm muse-src
```

They can also be rebuilt from that commit; the download is checked against the pinned SHA-256:

```bash
docker build --target ffmpeg-sources --output type=local,dest=./ffmpeg-sources .
```
