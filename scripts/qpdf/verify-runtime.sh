set -eu
export LC_ALL=C

bin=/usr/local/libexec/media-qpdf
docs=/usr/local/share/doc/media-qpdf

for executable in "$bin/qpdf-terminal" "$bin/qpdf-sandbox"; do
    test "$(stat -c '%u:%g:%a' "$executable")" = 0:0:555
done
binaries=$(node -e '
  const { qpdfTerminalSha256, launcherSha256 } = require(process.argv[1]);
  console.log(qpdfTerminalSha256 + "  " + process.argv[2] + "/qpdf-terminal");
  console.log(launcherSha256 + "  " + process.argv[2] + "/qpdf-sandbox");
' "$docs/build-manifest.json" "$bin")
printf '%s\n' "$binaries" | sha256sum --check --strict

while read -r path digest resolved; do
    test "$(readlink -f "$path")" = "$resolved"
    printf '%s  %s\n' "$digest" "$path" | sha256sum --check --strict
done < "$docs/runtime-closure.sha256"
closure=$(ldd "$bin/qpdf-terminal")
actual=$(printf '%s\n' "$closure" | awk '$2 == "=>" {print $3} $1 ~ /^\// {print $1}' | sort)
expected=$(cut -d ' ' -f 1 "$docs/runtime-closure.sha256" | sort)
test "$actual" = "$expected"

for notice in LICENSE.txt NOTICE.md CHANGES.md JPEG-COPYRIGHT JPEG-README.ijg; do
    test -s "$docs/$notice"
    test "$(stat -c '%u:%g:%a' "$docs/$notice")" = 0:0:444
done
version=$("$bin/qpdf-terminal" --version)
printf '%s\n' "$version" | grep -Fx "qpdf-terminal version 12.4.3"
