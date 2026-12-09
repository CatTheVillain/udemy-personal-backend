set -eu
export SOURCE_DATE_EPOCH=1796479163 LC_ALL=C TZ=UTC
umask 022
mkdir -p /build/input
tar --no-same-owner -xzf /input/qpdf-12.4.3.tar.gz -C /build/input
cp -r /input/overlay/libqpdf/. /build/input/qpdf-12.4.3/libqpdf/
cmake -S /build/input/qpdf-12.4.3 -B /build/cmake -G Ninja -DBUILD_DOC=OFF -DBUILD_STATIC_LIBS=ON -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS_RELEASE='-O1 -DNDEBUG' -DUSE_IMPLICIT_CRYPTO=OFF -DREQUIRE_CRYPTO_NATIVE=ON -DSTATIC_JPEG=ON
cmake --build /build/cmake --target qpdf --parallel 3
cp /build/cmake/qpdf/qpdf /out/qpdf-terminal
ls -l /out/qpdf-terminal
ldd /out/qpdf-terminal
/out/qpdf-terminal --version

