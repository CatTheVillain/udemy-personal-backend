set -eu
export LC_ALL=C

parser_sha=$(node -p "require('/recipe/manifest.json').qpdfTerminalSha256")
printf '%s  %s\n' "$parser_sha" /out/qpdf-terminal | sha256sum --check --strict
chmod 0555 /out/qpdf-terminal

cc -std=c11 -O2 -Wall -Wextra -Werror /recipe/qpdf-sandbox.c -o /out/qpdf-sandbox
chmod 0555 /out/qpdf-sandbox
launcher_sha=$(sha256sum /out/qpdf-sandbox)

mkdir -p /out/docs
install -m 0444 /build/input/qpdf-12.4.3/LICENSE.txt /out/docs/LICENSE.txt
install -m 0444 /build/input/qpdf-12.4.3/NOTICE.md /out/docs/NOTICE.md
# The base image's package installation filter omits compressed package documentation.
dpkg-deb --extract /recipe/debs/libjpeg62-turbo-dev_2.1.5-2_amd64.deb /tmp/qpdf-jpeg-notices
jpeg_docs=/tmp/qpdf-jpeg-notices/usr/share/doc/libjpeg62-turbo-dev
install -m 0444 "$jpeg_docs/copyright" /out/docs/JPEG-COPYRIGHT
gzip -dc "$jpeg_docs/README.ijg.gz" > /out/docs/JPEG-README.ijg
install -m 0444 /recipe/runtime-closure.sha256 /out/docs/runtime-closure.sha256
cat > /out/docs/CHANGES.md <<'EOF'
# QPDF terminal validation changes

This build modifies QPDF 12.4.3 in libqpdf/QPDF_objects.cc and
libqpdf/qpdf/QPDF_private.hh. The patch binds the final startxref and EOF
declaration to a real parsed document revision. The application repository
contains the patch at scripts/qpdf/terminal-prototype.diff.
EOF
node -e '
  const manifest = require("/recipe/manifest.json");
  manifest.launcherSha256 = process.argv[1];
  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
' "${launcher_sha%% *}" > /out/docs/build-manifest.json
chmod 0444 /out/docs/*
