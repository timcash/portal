# Native dependencies

Portal uses [hyperdht-cpp 0.7.0](https://github.com/jjacke13/hyperdht-cpp/releases/tag/v0.7.0) under the GNU Lesser General Public License v3. Each binary archive includes the license texts and dependency notices. The [native sources](https://github.com/timcash/portal/releases/download/v0.2.0/native-sources.tar.gz) contain the upstream code and its pinned submodules. The Blood application sources are in [this tag](https://github.com/timcash/portal/tree/v0.2.0).

| Library | Upstream revision |
|---|---|
| hyperdht-cpp | `8a0ca87eff100197e973bfef468c2981b3e92171` |
| libudx | `759bf7641347f65a1896d4bc4c3b1606a459f466` |
| libsodium | `77e1ce5d6dee871c49ef211222ba18ef0c486bda` |
| libuv | `5152db2cbfeb5582e9c27c5ea1dba2cd9e10759b` |

## Relink

The SDK archive for your platform provides the exact static libraries under `vendor/lib`. Replace individual libraries there and run the release build in the README. Keep the ABI in [src/native.blood](src/native.blood) in sync with the headers. In particular, check the options struct and connection offsets on version changes.

To rebuild libraries, extract the native sources, start in `hyperdht-cpp` and follow [upstream's guide](https://github.com/jjacke13/hyperdht-cpp/blob/v0.7.0/docs/BUILDING.md). Build the CMake `udx` target from this checkout to include the upstream guard. The static release bundles omit that archive.

- macOS ARM64 uses the upstream static hyperdht, sodium and uv archives with libudx.a built for macOS 15.
- Windows x64 uses hyperdht_static.lib, libsodium.lib and libuv.lib from upstream with udx.lib built using clang-cl /MD.
- Linux uses the upstream libsodium.a plus the CMake targets hyperdht, udx and libuv's uv_a built on Debian 12 using GCC 12. Copy the target compiler's `g++ -print-file-name=libstdc++.a` result to `vendor/lib/libpeer_cpp.a`. This avoids requiring libstdc++.so at runtime.
