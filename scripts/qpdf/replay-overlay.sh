set -eu
export LC_ALL=C
umask 022

mkdir -p /tmp/qpdf-overlay /input/overlay/libqpdf/qpdf
cd /tmp/qpdf-overlay
tar --no-same-owner --strip-components=1 -xzf /input/qpdf-12.4.3.tar.gz \
    qpdf-12.4.3/libqpdf/QPDF_objects.cc qpdf-12.4.3/libqpdf/qpdf/QPDF_private.hh
sha256sum --check --strict /checks/source-preimages.sha256
git -c core.autocrlf=false -c core.eol=lf apply --check --no-index /recipe/terminal-prototype.diff
git -c core.autocrlf=false -c core.eol=lf apply --no-index /recipe/terminal-prototype.diff
sha256sum --check --strict /recipe/overlay-replay.sha256
install -m 0644 libqpdf/QPDF_objects.cc /input/overlay/libqpdf/
install -m 0644 libqpdf/qpdf/QPDF_private.hh /input/overlay/libqpdf/qpdf/
