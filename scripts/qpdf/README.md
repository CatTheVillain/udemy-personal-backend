# QPDF validator build

Docker BuildKit builds the validator for Linux amd64 from the repository root.

    docker build --platform linux/amd64 --tag udemy-personal-backend:local .

The input stage fetches the pinned QPDF release archive and 76 exact Debian
archives. It checks byte counts and SHA-256 digests before accepting them.
The QPDF archive digest was verified against the publisher's signed checksums.
The Debian lock was taken from authenticated Debian indexes. The separate Git
replay checks the original two source files, the patch, and the resulting two
files. It runs without network access. Package installation and compilation
also run offline, against the pinned Bookworm base and exact package inventory.

The source, lock, patch, compiler recipes, and inherited runtime-library
hashes are pinned in the build manifest. The expected QPDF executable SHA-256
is `a6943def53666a799f24618465b9af6e3ff368745bfbd370b5841d7ae831dc88`.

For a fresh rebuild, repeat the build with --no-cache. The image checks the
executable, launcher, library closure, and notices during its build. The
runtime evidence is under /usr/local/share/doc/media-qpdf/, including
build-manifest.json and the QPDF and static JPEG notices. Patch provenance
and the license notices travel with the compiled validator.
