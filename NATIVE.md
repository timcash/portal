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

## Standalone host release v0.3.0

The developer SDK remains pinned to v0.2.0. The host release uses the same Portal sources and transport, with different final link steps. The developer CLI and SDK are never required to install a host. Use Blood 0.0.28. The compiler writes its LLVM IR and compilation flags with `blood build --release --emit ir -o ir`.

- macOS uses the original v0.2.0 executable. It links only Apple system libraries and frameworks.
- Linux uses static linking. On Debian 12, use the target SDK libraries from v0.2.0 and the target glibc development archives (2.36-9+deb12u15). The [glibc source and Debian patches](https://github.com/timcash/portal/releases/download/v0.3.0/glibc-source.tar) are available separately. Standard files and DNS resolution work without any shared libraries. Custom name service plugins may require additional system configuration.
- Windows uses static MSVC C++ and compiler support libraries with the Windows 10/11 Universal CRT. The SDK's three C archives still use the system CRT. Recompile the C++ archive as shown below. Use LLVM 21, MSVC 14.44 and Windows SDK 10.0.26100.0 in an x64 developer shell.

### Relink Linux

Use the matching host architecture. For ARM64 emit IR with `BLOOD_CPU=generic`. For x64 the target is x86-64-v3. Replace any archive in vendor/lib before linking. Build in a clean directory.

```sh
blood build --release --emit ir -o ir
flags=$(sed -n 's/^cflags: //p' ir/MANIFEST.txt)
clang-16 -c $flags ir/*.ll
gcc -static -s -Wl,--gc-sections -o portal *.o -Lvendor/lib \
  -Wl,--start-group -lhyperdht -ludx -lsodium -luv -lpeer_cpp -Wl,--end-group \
  -lm -ldl -pthread -lrt
readelf -d portal
```

### Relink Windows

Extract the v0.2.0 native sources next to the project manifest. Start with an empty object directory. In PowerShell run

```powershell
blood build --release --emit ir -o ir
Push-Location hyperdht-cpp
Copy-Item deps\libsodium\builds\msvc\version.h deps\libsodium\src\libsodium\include\sodium\version.h
clang-cl /c /std:c++20 /EHsc /MT /O2 /DNDEBUG /DSODIUM_STATIC /DWIN32_LEAN_AND_MEAN /DNOMINMAX /D_CRT_SECURE_NO_WARNINGS /D_WINSOCK_DEPRECATED_NO_WARNINGS /Iinclude /Ideps\libudx\include /Ideps\libuv\include /Ideps\libsodium\src\libsodium\include -Wno-defaulted-function-deleted (Get-ChildItem src\*.cpp).FullName
llvm-lib /out:..\hyperdht.lib (Get-ChildItem *.obj).Name
Pop-Location
clang -c -O3 -march=x86-64-v3 -ffp-contract=off -ffunction-sections -fdata-sections -fms-runtime-lib=static (Get-ChildItem ir\*.ll).FullName
lld-link /out:portal.exe /subsystem:console /opt:ref /opt:icf /nodefaultlib:msvcrt /nodefaultlib:libucrt /defaultlib:ucrt /defaultlib:libcmt /defaultlib:libvcruntime /defaultlib:libcpmt /libpath:vendor\lib hyperdht.lib udx.lib libsodium.lib libuv.lib bcrypt.lib crypt32.lib ws2_32.lib iphlpapi.lib userenv.lib advapi32.lib psapi.lib shell32.lib ole32.lib dbghelp.lib user32.lib kernel32.lib synchronization.lib legacy_stdio_definitions.lib (Get-ChildItem *.o -Name)
llvm-readobj --coff-imports portal.exe
```

### HyperDHT callback lifetime

The checkpoint trial builds include [a local patch](ops/hyperdht-lifetime.patch) to the pinned hyperdht-cpp 0.7.0 source. On a failed connection, cleanup can release the final owner of the puncher while clearing a callback. The patch swaps the callbacks into local variables before invoking the abort handler, so their cleanup runs after the last access to the puncher. No wire fields change.

For a fresh native build, apply the patch from the root of the pinned hyperdht-cpp checkout before compiling the library. Replace the corresponding archive in the development SDK and rebuild Portal. The older released SDK archives predate this fix.

```sh
patch -p1 < /path/to/portal/ops/hyperdht-lifetime.patch
```
