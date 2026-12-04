# 红果下载服务

红果下载服务是面向 Linux 的独立衍生项目。Python 提供 HTTP 接口，同机 Node.js 进程复用桌面版的搜索、取源和下载能力。支持红果、西饭和河马的搜索、按整剧 ID 查分集并下载、按分类分页批量下载、重试和读取成品。视频保存在本地，任务和完成记录写入 SQLite。

## 开始使用

在 Linux 服务器解压源码或克隆仓库，进入项目目录后运行：

~~~bash
bash setup.sh
~~~

脚本检查环境，复用现有工具，安装缺失的依赖并启动 Node Worker 和 Python API。API 默认监听 `127.0.0.1:8080`。也可以运行 `bash setup.sh --check` 只检查，或 `bash setup.sh --install-only` 只安装。 [部署与接口](docs/linux-download-worker.md)

仓库自带 Linux x86_64 和 ARM64 的 Node.js（含 npm）、Python 3.12.16、FFmpeg 和 FFprobe，以及锁文件对应的 npm 依赖包。源码拉取完成后，脚本可从本地安装这些依赖。搜索和下载视频仍需要连接对应片源。

运行 `python3 scripts/test_api.py`。可按数字检查服务、搜索查剧、提交下载、查看分集和重试失败。选择 `9` 可查看历史下载批次，按序号进入批次详情，再按 `s` 查看批次内短剧。接口测试功能通过 HTTP 调用服务，支持 Python 3.7 及以上，也可以指定远端 HTTP 或 HTTPS 地址。 [接口测试用法](docs/linux-download-worker.md#交互式接口测试)

元数据补录使用同一个 Python 脚本。选择 `10`，输入剧目 ID 后按 `p` 预览。正式补录时先停止 Worker，再在该菜单输入剧目 ID 并按回车。[按 ID 补录用法](docs/linux-download-worker.md#手动刷新已下载视频的元数据)

## 贡献

提交问题时，请附上 Node.js 和 FFmpeg 版本、使用的 API 路径、剧目 ID 字符串和可复现步骤。分享日志前请移除接口密钥、代理凭据、设备档案和带签名的媒体地址。

改动可用 `npm test` 和 `python3 -m unittest discover -s tests` 验证。用户可见变化记录在 [CHANGELOG.md](CHANGELOG.md)。引用其他项目的代码时，请标注来源、版本或提交，并保留原有许可和署名。

## 来源、许可与致谢

本服务沿用上游红果短剧下载器的取源和下载逻辑，并为 Linux 增加了常驻 Worker 和 HTTP 接口。

感谢 **327044572** 开发原始下载器、**zhenyong97** 维护早期衍生版、**jackotom** 维护红果短剧桌面版，以及 **beilunyang** 提供 `openhongguo`。也感谢上游社区的所有贡献者。 [上游桌面项目](https://github.com/jackotom/hongguo-drama) · [完整致谢](licenses/upstream/CONTRIBUTORS.md)

本项目采用 GPL-3.0。原有版权和第三方许可随相应代码保留。视频作品的权利归各自权利人所有，软件许可只适用于代码。请仅处理你有权访问和保存的内容。[许可证全文](LICENSE) · [来源与修改声明](NOTICE) · [第三方声明](THIRD-PARTY-NOTICES.md)
