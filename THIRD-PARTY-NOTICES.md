# 第三方软件声明

## 运行依赖

| 组件 | 许可证 | 来源 |
| --- | --- | --- |
| axios 1.20.0 | MIT | [axios](https://github.com/axios/axios) |
| openhongguo 0.4.2 | Apache-2.0 | [beilunyang/openhongguo](https://github.com/beilunyang/openhongguo) |

依赖树和完整性摘要见 [package-lock.json](package-lock.json)。各依赖随 npm 包提供各自的版权和许可文本。openhongguo 的 npm 包包含 WASM 版 Go SDK，相关 Apache-2.0 和 Go 许可证随包提供。

一键脚本按需安装 Node.js 24.23.0、Astral 构建的 CPython 3.12.16 和 FFmpeg-Builds 的 2026-11-30 构建，并使用发布方公布的 SHA-256 校验安装包。各发布包中的许可文本随安装目录保留。 [Node.js 发布](https://nodejs.org/en/blog/release/v24.23.0) · [Python 发布](https://github.com/astral-sh/python-build-standalone/releases/tag/20261124) · [FFmpeg 发布](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45)

`vendor/python/` 按原样收录 Astral Python Build Standalone `20261124` 发布的 Linux GNU `install_only_stripped` 压缩包，涵盖 x86_64 和 ARM64。CPython 使用 Python Software Foundation 许可证，原包保留 Python 和所附依赖的许可文本。 [CPython 源码与许可](https://github.com/python/cpython/tree/v3.12.16) · [Astral 构建源码](https://github.com/astral-sh/python-build-standalone/tree/20261124) · [发行包许可说明](https://gregoryszorc.com/docs/python-build-standalone/main/running.html#licensing)

`vendor/node/` 收录 Node.js v24.23.0 的 Linux x86_64 和 ARM64 原包。Node.js 使用 MIT 许可证，内附的 npm 11.21.3 使用 Artistic-2.0 许可证。`vendor/npm/` 收录 `package-lock.json` 对应的 npm 包，按锁文件的完整性值验证，各包保留自己的许可证和声明。 [Node.js 源码与许可](https://github.com/nodejs/node/tree/v24.23.0) · [npm 源码与许可](https://github.com/npm/cli/tree/v11.21.3)

`vendor/ffmpeg/` 收录 FFmpeg-Builds 同一批次的 Linux x86_64 和 ARM64 GPL 共享库原包，包含 FFmpeg、FFprobe 和配套共享库，随包保留 GPLv3 文本。对应的 FFmpeg 源码为 `945159fc5b`，第三方组件、构建脚本和补丁见 `c749f2e` 所在的构建项目。 [FFmpeg 源码](https://github.com/FFmpeg/FFmpeg/commit/945159fc5b) · [构建源码归档](https://codeload.github.com/FFmpeg-Builds/FFmpeg-Builds/tar.gz/refs/tags/autobuild-2026-11-30-12-45) · [FFmpeg-Builds 发布](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45)

## 媒体工具

部署环境提供 FFmpeg、FFprobe，以及部分片源所需的 Librempeg。工具的许可取决于安装的实际构建。仓库保留可选的 Linux Librempeg 构建脚本，可生成工具和对应源码材料。历史媒体版权文件见 [上游媒体声明](licenses/upstream/media/)。

## 继承的源码

历史版本曾可选构建 Linux SDK，当前版本已移除。原构建脚本从 [jackotom/hongguo-drama 固定提交](https://github.com/jackotom/hongguo-drama/tree/bb697228ef67097bc9942ba36e0b04aeac1e75ba/scripts/sdk-playback) 读取 helper 和随附的 `phone_account` 源码。其来源和许可见上游的 [SOURCE.md](https://github.com/jackotom/hongguo-drama/blob/bb697228ef67097bc9942ba36e0b04aeac1e75ba/scripts/sdk-playback/vendor/SOURCE.md) 和 [第三方声明](https://github.com/jackotom/hongguo-drama/blob/bb697228ef67097bc9942ba36e0b04aeac1e75ba/THIRD-PARTY-NOTICES.md)。构建使用 PyInstaller 6.22.3、Unicorn 2.1.4、Requests 2.34.2 和 PyCryptodome 4.6.0。

从上游继承的许可证和署名随原文件保留。App 片源相关源码的来源、修改说明和许可见 [算法来源声明](src/native/licenses/NOTICE.txt)。上游桌面发行的完整第三方声明按原文归档，供核对历史来源。[上游第三方声明](licenses/upstream/THIRD-PARTY-NOTICES.md)
