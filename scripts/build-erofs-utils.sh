#!/usr/bin/env bash
# Build pinned erofs-utils 1.9.4 (mkfs.erofs, fsck.erofs, dump.erofs) with
# lz4, zstd, and unkernel's tar-order / front-metazone patches into
# .cache/erofs-utils/bin/. Works on both macOS (clang) and Linux (cc/clang)
# without autotools or system compression libraries.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache"
DL="$CACHE/downloads"
DEST="$CACHE/erofs-utils"
PATCH_DIR="$ROOT/scripts/erofs-utils-patches"

EROFS_VERSION=1.9.4
EROFS_URL="https://github.com/erofs/erofs-utils/archive/refs/tags/v$EROFS_VERSION.tar.gz"
EROFS_SHA256=7d135aa2550326a5acf20f53c518aea5a8900015ce50700044e40f818c31dd80

LZ4_VERSION=1.10.0
LZ4_URL="https://github.com/lz4/lz4/releases/download/v$LZ4_VERSION/lz4-$LZ4_VERSION.tar.gz"
LZ4_SHA256=537512904744b35e232912055ccf8ec66d768639ff3abe5788d90d792ec5f48b

ZSTD_VERSION=1.5.7
ZSTD_URL="https://github.com/facebook/zstd/releases/download/v$ZSTD_VERSION/zstd-$ZSTD_VERSION.tar.gz"
ZSTD_SHA256=eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@" | cut -d' ' -f1
  else
    shasum -a 256 "$@" | cut -d' ' -f1
  fi
}

fetch_verified() {
  local url="$1" file="$2" want="$3"
  mkdir -p "$(dirname "$file")"
  if [ -f "$file" ] && [ "$(sha256_of "$file")" = "$want" ]; then
    return 0
  fi
  echo "Downloading $(basename "$file")..." >&2
  curl -fsSL "$url" -o "$file.tmp"
  local got
  got="$(sha256_of "$file.tmp")"
  if [ "$got" != "$want" ]; then
    rm -f "$file.tmp"
    echo "SHA-256 mismatch for $file: expected $want, got $got" >&2
    exit 1
  fi
  mv "$file.tmp" "$file"
}

CC="${CC:-cc}"
OS="$(uname -s)"
STAMP="$DEST/.stamp"
WANT="$(sha256_of "$0") $(cat "$PATCH_DIR"/*.patch | sha256_of) $EROFS_VERSION $LZ4_VERSION $ZSTD_VERSION $OS"

if [ -x "$DEST/bin/mkfs.erofs" ] && [ -x "$DEST/bin/fsck.erofs" ] && [ -x "$DEST/bin/dump.erofs" ] && [ "$(cat "$STAMP" 2>/dev/null)" = "$WANT" ]; then
  echo "$DEST/bin"
  exit 0
fi

fetch_verified "$EROFS_URL" "$DL/erofs-utils-$EROFS_VERSION.tar.gz" "$EROFS_SHA256"
fetch_verified "$LZ4_URL" "$DL/lz4-$LZ4_VERSION.tar.gz" "$LZ4_SHA256"
fetch_verified "$ZSTD_URL" "$DL/zstd-$ZSTD_VERSION.tar.gz" "$ZSTD_SHA256"

rm -rf "$DEST"
SRC="$DEST/src"
OBJ="$DEST/obj"
mkdir -p "$SRC" "$OBJ" "$DEST/bin"

tar -xzf "$DL/erofs-utils-$EROFS_VERSION.tar.gz" -C "$SRC"
tar -xzf "$DL/lz4-$LZ4_VERSION.tar.gz" -C "$SRC"
tar -xzf "$DL/zstd-$ZSTD_VERSION.tar.gz" -C "$SRC"

E="$SRC/erofs-utils-$EROFS_VERSION"
L="$SRC/lz4-$LZ4_VERSION/lib"
Z="$SRC/zstd-$ZSTD_VERSION/lib"

for p in "$PATCH_DIR"/*.patch; do
  patch -d "$E" -p1 --forward --batch --no-backup-if-mismatch -s < "$p"
done

cat > "$OBJ/config.h" <<EOF
#define PACKAGE_VERSION "$EROFS_VERSION"
#define LZ4_ENABLED 1
#define LZ4HC_ENABLED 1
#define HAVE_LIBZSTD 1
#define HAVE_ZSTD_GETFRAMECONTENTSIZE 1
#define EROFS_MT_ENABLED 1
#define HAVE_PTHREAD_H 1
#define HAVE_SYS_IOCTL_H 1
#define HAVE_SYS_RESOURCE_H 1
#define HAVE_SYS_XATTR_H 1
#define HAVE_UNISTD_H 1
#define HAVE_GETRLIMIT 1
#define HAVE_SYSCONF 1
#define HAVE_UTIMENSAT 1
EOF

if [ "$OS" = "Darwin" ]; then
  cat >> "$OBJ/config.h" <<'EOF'
#define HAVE_SYS_RANDOM_H 1
#define HAVE_STRUCT_STAT_ST_ATIMESPEC 1
#define HAVE_PREAD 1
#define HAVE_PWRITE 1
#define HAVE_PWRITEV 1
#define HAVE_FSTATFS 1
#define HAVE_GETENTROPY 1
#define HAVE_PTHREAD_SETNAME_NP 1
EOF
else
  cat >> "$OBJ/config.h" <<'EOF'
#define HAVE_ENDIAN_H 1
#define HAVE_LINUX_FALLOC_H 1
#define HAVE_LINUX_FS_H 1
#define HAVE_LINUX_TYPES_H 1
#define HAVE_LINUX_XATTR_H 1
#define HAVE_SYS_RANDOM_H 1
#define HAVE_SYS_SENDFILE_H 1
#define HAVE_SYS_STATFS_H 1
#define HAVE_SYS_SYSMACROS_H 1
#define HAVE_STRUCT_STAT_ST_ATIM 1
#define HAVE_MEMRCHR 1
#define HAVE_COPY_FILE_RANGE 1
#define HAVE_FALLOCATE 1
#define HAVE_GETRANDOM 1
#define HAVE_GETTID 1
#define HAVE_LGETXATTR 1
#define HAVE_LLISTXATTR 1
#define HAVE_LSETXATTR 1
#define HAVE_PREAD64 1
#define HAVE_PWRITE64 1
#define HAVE_PWRITEV 1
#define HAVE_POSIX_FADVISE 1
#define HAVE_FSTATFS 1
#define HAVE_SENDFILE 1
EOF
fi

JOBS="$(command -v nproc >/dev/null && nproc || sysctl -n hw.ncpu)"
CFLAGS="-O2 -g0 -D_GNU_SOURCE -D_FILE_OFFSET_BITS=64"
LDFLAGS=""
if [ "$OS" = "Darwin" ]; then
  CFLAGS="-O2 -g0 -D_DARWIN_C_SOURCE"
  # Pick a working macOS SDK if the default CommandLineTools SDK doesn't match ld.
  if ! printf 'int main(void){return 0;}\n' | $CC -x c - -o /dev/null 2>/dev/null; then
    for sdk in /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk /Library/Developer/CommandLineTools/SDKs/MacOSX*.sdk; do
      if [ -d "$sdk" ] && printf 'int main(void){return 0;}\n' | $CC -isysroot "$sdk" -x c - -o /dev/null 2>/dev/null; then
        CFLAGS="$CFLAGS -isysroot $sdk"
        LDFLAGS="-isysroot $sdk"
        break
      fi
    done
  fi
fi

LIB_SRCS=(
  config io cache super inode xattr exclude namei data compress compressor zmap decompress
  compress_hints hashmap sha256 blobchunk dir fragments dedupe uuid_unparse uuid tar block_list
  rebuild diskbuf bitops dedupe_ext vmdk metabox global importer base64 kite_deflate
  compressor_deflate compressor_lz4 compressor_lz4hc compressor_libzstd xxhash workqueue gzran
  remotes/oci remotes/docker_config
)

JOB_FILE="$OBJ/jobs.txt"
: > "$JOB_FILE"
for f in "${LIB_SRCS[@]}"; do
  printf '%s|-DHAVE_CONFIG_H -include %s/config.h -I%s -I%s/include -I%s/lib -I%s -I%s\n' \
    "$E/lib/$f.c" "$OBJ" "$OBJ" "$E" "$E" "$L" "$Z" >> "$JOB_FILE"
done
for p in mkfs fsck dump; do
  printf '%s|-DHAVE_CONFIG_H -include %s/config.h -I%s -I%s/include -I%s/lib\n' \
    "$E/$p/main.c" "$OBJ" "$OBJ" "$E" "$E" >> "$JOB_FILE"
done
for f in lz4 lz4hc; do
  printf '%s|\n' "$L/$f.c" >> "$JOB_FILE"
done
for f in "$Z"/common/*.c "$Z"/compress/*.c "$Z"/decompress/*.c; do
  printf '%s|-DZSTD_DISABLE_ASM=1 -DZSTD_MULTITHREAD=0 -DZSTD_LEGACY_SUPPORT=0\n' "$f" >> "$JOB_FILE"
done

echo "Compiling patched erofs-utils $EROFS_VERSION (with lz4 + zstd) using $JOBS jobs..." >&2
python3 - "$JOB_FILE" "$CC" "$CFLAGS" "$SRC" "$OBJ" "$JOBS" <<'PY'
import concurrent.futures, os, shlex, subprocess, sys
job_file, cc, cflags, src, obj, jobs = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6])
base = [cc] + shlex.split(cflags) + ["-w", "-c"]
tasks = []
for line in open(job_file):
    line = line.rstrip("\n")
    if not line: continue
    f, flags = line.split("|", 1)
    rel = os.path.relpath(f, src)
    o = os.path.join(obj, rel.rsplit(".", 1)[0].replace("/", "_") + ".o")
    tasks.append((f, base + shlex.split(flags) + ["-o", o, f]))

def compile_one(item):
    f, cmd = item
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"Failed compiling {f}:\n{r.stderr}")

with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as ex:
    futs = [ex.submit(compile_one, t) for t in tasks]
    for fut in concurrent.futures.as_completed(futs):
        fut.result()
PY

COMMON=()
for o in "$OBJ"/*.o; do
  case "$o" in
    *_mkfs_main.o|*_fsck_main.o|*_dump_main.o) ;;
    *) COMMON+=("$o") ;;
  esac
done

for p in mkfs fsck dump; do
  $CC $CFLAGS $LDFLAGS -o "$DEST/bin/$p.erofs" "$OBJ/erofs-utils-${EROFS_VERSION}_${p}_main.o" "${COMMON[@]}" -lpthread
done

rm -rf "$SRC" "$OBJ"
"$DEST/bin/mkfs.erofs" --version >&2
echo "$WANT" > "$STAMP"
echo "$DEST/bin"
