set -eu
export LC_ALL=C TZ=UTC DEBIAN_FRONTEND=noninteractive
(cd /recipe/debs && sha256sum -c /recipe/toolchain-debs.sha256)
apt-get --yes --no-install-recommends install /recipe/debs/*.deb
dpkg-query -W '-f=${Package}\t${Version}\t${Architecture}\n' | sort >/tmp/dpkg.tsv
cmp /recipe/toolchain-inventory.tsv /tmp/dpkg.tsv
cp /tmp/dpkg.tsv /out/toolchain-inventory.tsv
bash /recipe/build-pinned.sh
