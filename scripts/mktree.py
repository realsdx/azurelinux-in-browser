#!/usr/bin/env python3
"""Build a deterministic rootless tar stream for an Azure Linux 4.0 unkernel image.

Usage:
    mktree.py STAGE UPSTREAM.tar.gz OUT.tar --id PREFIX
              [--meta EXTRA.tar]... [--keep-mtime DIR]...
              [--owner PATH=UID:GID]... [--mode PATH=OCTAL]...

Restores exact owners, permissions (including setuid/setgid/0000 shadow),
hard links, and device nodes from UPSTREAM.tar.gz and any --meta tarballs
(such as packages installed inside the build VM), so unprivileged macOS/Linux
staging never loses Linux permissions.
"""
import hashlib
import os
import stat
import sys
import tarfile

ID_FILE = "usr/lib/kw-image"


def norm(name):
    n = name
    while n.startswith("./"):
        n = n[2:]
    n = n.strip("/")
    return "" if n in ("", ".") else n


def walk(stage):
    out = [""]

    def rec(rel):
        full = os.path.join(stage, rel) if rel else stage
        for name in sorted(os.listdir(full), key=os.fsencode):
            p = f"{rel}/{name}" if rel else name
            out.append(p)
            st = os.lstat(os.path.join(stage, p))
            if stat.S_ISDIR(st.st_mode):
                rec(p)

    rec("")
    return out


def first(listfile, src, out):
    with open(listfile) as f:
        names = list(
            dict.fromkeys(
                "./" + l.strip().lstrip("/")
                for l in f
                if l.strip() and not l.lstrip().startswith("#")
            )
        )
    with tarfile.open(src) as t, tarfile.open(out, "w", format=tarfile.GNU_FORMAT) as o:
        members = t.getmembers()
        by_name = {m.name: m for m in members}
        front = []
        for n in names:
            m = by_name.get(n)
            if m is None or not m.isreg() or not m.size:
                continue
            front.append(m)
        moved = {id(m) for m in front}
        for m in front + [m for m in members if id(m) not in moved]:
            o.addfile(m, t.extractfile(m) if m.isreg() else None)
    print(len(front))


def main():
    args = sys.argv[1:]
    if args[:1] == ["--first"] and len(args) == 4:
        return first(*args[1:])
    prefix = None
    metas = []
    keep = []
    owners = {}
    modes = {}
    pos = []
    while args:
        a = args.pop(0)
        if a == "--id":
            prefix = args.pop(0)
        elif a == "--meta":
            metas.append(args.pop(0))
        elif a == "--keep-mtime":
            keep.append(norm(args.pop(0)))
        elif a == "--owner":
            path, _, ids = args.pop(0).rpartition("=")
            uid, _, gid = ids.partition(":")
            owners[norm(path)] = (int(uid), int(gid))
        elif a == "--mode":
            path, _, m = args.pop(0).rpartition("=")
            modes[norm(path)] = int(m, 8)
        else:
            pos.append(a)

    if len(pos) != 3 or not prefix:
        raise SystemExit(__doc__)
    stage, upstream, out = pos

    up = {}
    with tarfile.open(upstream) as t:
        for m in t.getmembers():
            up[norm(m.name)] = m
    epoch = max((m.mtime for m in up.values()), default=1767225600)

    # Extra metadata tarballs (e.g. from VM dnf5 install) override upstream metadata
    # for files added or replaced during build.
    extra = {}
    for mp in metas:
        with tarfile.open(mp) as t:
            for m in t.getmembers():
                extra[norm(m.name)] = m

    entries = []
    inodes = {}
    for p in walk(stage):
        full = os.path.join(stage, p) if p else stage
        st = os.lstat(full)
        meta = extra.get(p) or up.get(p)
        u = up.get(p)
        i = tarfile.TarInfo("./" + p if p else ".")
        if meta is not None and (
            (stat.S_ISDIR(st.st_mode) and meta.isdir())
            or (stat.S_ISREG(st.st_mode) and meta.isreg())
            or (stat.S_ISLNK(st.st_mode) and meta.issym())
        ):
            i.mode, i.uid, i.gid = meta.mode & 0o7777, meta.uid, meta.gid
            if p in extra:
                kept = any(p == k or p.startswith(k + "/") for k in keep) and not stat.S_ISDIR(st.st_mode)
                i.mtime = int(meta.mtime) if kept else epoch
            else:
                i.mtime = u.mtime if (u and int(st.st_mtime) == u.mtime) else epoch
        else:
            i.mode, i.uid, i.gid = stat.S_IMODE(st.st_mode), 0, 0
            kept = any(p == k or p.startswith(k + "/") for k in keep) and not stat.S_ISDIR(st.st_mode)
            i.mtime = int(st.st_mtime) if kept else epoch

        o = max((k for k in owners if p == k or p.startswith(k + "/")), key=len, default=None)
        if o is not None:
            i.uid, i.gid = owners[o]
        if p in modes:
            i.mode = modes[p]

        i.uname = i.gname = ""
        src = None
        if stat.S_ISDIR(st.st_mode):
            i.type = tarfile.DIRTYPE
        elif stat.S_ISLNK(st.st_mode):
            i.type = tarfile.SYMTYPE
            i.linkname = os.readlink(full)
            i.mode = 0o777
        elif stat.S_ISREG(st.st_mode):
            key = (st.st_dev, st.st_ino)
            if st.st_nlink > 1 and key in inodes:
                i.type = tarfile.LNKTYPE
                i.linkname = "./" + inodes[key]
            else:
                inodes[key] = p
                i.type = tarfile.REGTYPE
                i.size = st.st_size
                src = full
        else:
            raise SystemExit(f"mktree: {p}: unexpected file type {st.st_mode:o}")
        entries.append((p, i, src))

    # Preserve upstream device nodes and FIFOs that unprivileged extraction skipped.
    have = {p for p, _, _ in entries}
    for p, u in sorted(up.items()):
        if p not in have and (u.ischr() or u.isblk() or u.isfifo()):
            i = tarfile.TarInfo("./" + p)
            i.type, i.mode, i.uid, i.gid, i.mtime = u.type, u.mode & 0o7777, u.uid, u.gid, u.mtime
            i.devmajor, i.devminor = u.devmajor, u.devminor
            i.uname = i.gname = ""
            entries.append((p, i, None))
    entries.sort(key=lambda e: [os.fsencode(c) for c in e[0].split("/")] if e[0] else [])

    h = hashlib.sha256()
    for p, i, src in entries:
        if p == ID_FILE:
            continue
        h.update(
            f"{p}\0{i.type.decode()}\0{i.mode:o}\0{i.uid}:{i.gid}\0{i.linkname}\0"
            f"{i.devmajor}:{i.devminor}\0".encode()
        )
        if src:
            fh = hashlib.sha256()
            with open(src, "rb") as f:
                for b in iter(lambda: f.read(1 << 20), b""):
                    fh.update(b)
            h.update(fh.digest())

    image_id = f"{prefix}-{h.hexdigest()[:16]}"
    idpath = os.path.join(stage, ID_FILE)
    os.makedirs(os.path.dirname(idpath), exist_ok=True)
    with open(idpath, "w") as f:
        f.write(image_id + "\n")
    os.chmod(idpath, 0o644)

    if ID_FILE not in have:
        i = tarfile.TarInfo("./" + ID_FILE)
        i.mode, i.uid, i.gid, i.mtime, i.uname, i.gname = 0o644, 0, 0, epoch, "", ""
        entries.append((ID_FILE, i, idpath))
        entries.sort(key=lambda e: [os.fsencode(c) for c in e[0].split("/")] if e[0] else [])
    for p, i, _ in entries:
        if p == ID_FILE:
            i.size = os.path.getsize(idpath)
            i.mode, i.uid, i.gid, i.mtime = 0o644, 0, 0, epoch

    with tarfile.open(out, "w", format=tarfile.GNU_FORMAT) as t:
        for _, i, src in entries:
            if src:
                with open(src, "rb") as f:
                    t.addfile(i, f)
            else:
                t.addfile(i)

    print(image_id)


if __name__ == "__main__":
    main()
