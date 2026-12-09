# Linux 部署与接口

Python 提供 HTTP 入口，转发到同机的 Node 下载进程。Node 负责取源、下载、校验和写入 SQLite，调用方通过任务 ID 查询进度和获取成品。

红果单集默认依次尝试 OpenHongGuo、App 接口和官网公开片源。旧 `playback_source_order` 中的桌面 `sdk` 项会在加载时自动跳过，并保留其他路线的相对顺序。

## 红果请求限速

默认每个 Worker 均匀放行每分钟 120 笔红果 API 请求，有待发请求时每 500 毫秒放行一笔。搜索、目录、分集、取源和基础资料走常规队列，单集评论、弹幕及单集评论的官网预览走另一条队列。两类请求都在等待时按 3:1 分配名额。只剩一类时可以使用所有可用名额。每页评论或弹幕、重试和重定向都按实际 HTTP 请求计数。视频 CDN 沿用视频下载并发，拥有独立的冷却。

| Worker 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HG_UPSTREAM_REQUESTS_PER_MINUTE` | `120` | 每分钟 API 请求数，范围 0–9999。也可指定正整数区间（如 `20-40`），每分钟从区间内选一个额度并匀速放行。设为 `0` 关闭统一调度。 |
| `HG_UPSTREAM_REQUEST_RATIO` | `3:1` | 常规 API 请求与单集评论和弹幕请求的名额比例，两边各允许 1–99。 |

`setup.sh` 和热榜脚本继承启动终端中的变量，systemd 从 `worker.env` 读取。每个独立 Worker 使用自己的额度，同时运行多个 Worker 时需要分别分配出口预算。

使用区间时，Worker 的 `/v1/health` 在 `upstream.requestsPerMinute` 显示当前额度，并在 `upstream.requestsPerMinuteRange` 显示设置的上下限。

收到 429 时，同类接口遵守 `Retry-After`，缺失或无效时使用有上限的退避。冷却写入同一资料目录的 SQLite，到期先放行一个探测请求。延期不消耗批次、分集或元数据任务的失败重试次数。鉴权后的 `/v1/health` 与红果批次详情通过 `upstream` 提供队列和冷却状态，延期任务保留其 `retryAt`。

HTTP 搜索、剧目和目录查询最多等待 35 秒，包含排队时间。超时返回 HTTP 503 和 `UPSTREAM_REQUEST_TIMEOUT`。客户端断开时取消该调用的等待，共用同一上游请求的其他调用继续等待。共用请求返回 429 时，各调用方均可取得同一个 `retryAt`。App 播放、详情、搜索以及单集评论和弹幕请求获准发送时刷新签名。

Worker 为每笔请求输出 `[Upstream]` JSON 日志，包括接口类别、线路、耗时、状态码和结果，并记录冷却开始、延长、探测和恢复。有关联任务时包含批次或分集任务 ID。可在前台输出、systemd journal 或热榜脚本的日志文件中查询。

## 可选 Linux SDK 取源

Linux x86_64 可以从固定上游提交单独构建播放 helper。构建需要 Git、可创建 venv 的 Python 3，以及 GitHub 和 PyPI 访问。运行 helper 时，首次初始化需要访问红果接口和上游指定的 APK 资源站。helper 将校验过的资源和游客设备资料保存在 `HG_DOWNLOAD_SERVICE_DATA/linux-sdk-playback/`。

```bash
bash scripts/build-linux-sdk-playback.sh
HG_UPSTREAM_REQUESTS_PER_MINUTE=0 HG_LINUX_SDK_PLAYBACK="$(pwd -P)/.runtime/hongguo-sdk-playback" bash setup.sh
```

常驻部署时，在 systemd 的 `worker.env` 中设置同一个绝对路径和 `HG_UPSTREAM_REQUESTS_PER_MINUTE=0`，确保 Worker 用户有执行权限，然后重启 Worker。启用后的默认顺序是 OpenHongGuo、App、Linux SDK、官网。上游限流、拒绝匿名访问或拒绝设备注册时跳过 Linux SDK。固定上游 helper 使用直连，Worker 配置常规代理或下载代理池时自动跳过该路线。

首次使用或缓存缺项时，helper 有最多 4 分钟完成注册、资源初始化和取源。设备档案及资源文件齐备后，单次 helper 仍为 18 秒。同一 Worker 最多运行一个 helper。helper 正忙、超时或失败时继续尝试后续路线。构建脚本的 `ping` 只检查可执行文件能否启动和应答。部署验收应在 Linux x86_64 上用独立资料目录检查一次空缓存下的单集取源，再检查缓存齐备后的取源。

## 一键启动

服务器没有 Git 时，可以直接下载源码包。

```bash
curl -fL https://github.com/Justin0x325/video-server/archive/refs/heads/main.tar.gz -o video-server.tar.gz &&
tar -xzf video-server.tar.gz &&
cd video-server-main &&
bash setup.sh
```

`bash setup.sh --check` 只检查架构、内核、glibc 和软件是否就绪。缺项时返回非零退出码。`--install-only` 安装依赖后退出。脚本在 x86_64 和 ARM64 上复用可用的 Node.js、npm、Python、FFmpeg 和 FFprobe。新安装的工具放在项目的 `.runtime/`，npm 依赖放在 `node_modules/`。使用仓库自带的 Node.js 和 FFmpeg 需要 glibc 2.28 或更新版本，以及 4.18 或更新的 Linux 内核。

系统工具缺失时，脚本按架构从 `vendor/` 选择 Node.js（含 npm）、Python 和 FFmpeg（含 FFprobe）发布包，验证 SHA-256 后解包。`vendor/npm/` 提供当前锁文件对应的生产依赖原包，使用 npm 离线安装。修改锁文件后，脚本会使用 npm 仓库安装新依赖。

缺少本地安装包时，下载会显示速度和进度。连接时限为 10 秒，持续 20 秒低于 1 KiB/s 会退出。再次运行 `./setup.sh` 时会尝试从 `.runtime/archives/` 下的 `.part` 文件续传。也可以从脚本打印的发布地址在其他设备下载原始发布包，保留文件名并传入 `.runtime/archives/`，脚本验证 SHA-256 后使用。

启动模式默认把 SQLite 放在 `state/`，成品放在 `downloads/`。自动生成的 API 密钥保存在 `.runtime/api-token`，权限为 `600`。可以通过环境变量指定已有密钥、端口和目录。进程在前台运行，按 Ctrl+C 退出。长期运行可按下方 systemd 方式部署。ByteVC2 片源所需的 Librempeg 可以按需安装。

```bash
read -r HG_API_TOKEN < .runtime/api-token
curl -fsS -H "Authorization: Bearer $HG_API_TOKEN" http://127.0.0.1:8080/v1/health
unset HG_API_TOKEN
```

## 手动启动

在服务器安装 Python 3.10+、Node.js 24、npm 和 FFmpeg，确保 `ffmpeg`、`ffprobe` 在 PATH 中。Python 入口使用标准库。部分 ByteVC2 片源需要额外安装 Librempeg，并让 Worker 在 PATH 中找到 `librempeg`。可从上游安装，或使用项目提供的可选构建脚本。输出目录需支持硬链接，以便原子发布视频。 [Librempeg 构建脚本](../build/librempeg/build-librempeg-source.sh)

在项目根目录运行以下命令。密钥应由部署环境提供。配置的资料目录和下载目录要由运行进程的用户持有。

```bash
npm ci --omit=dev
export HG_DOWNLOAD_SERVICE_TOKEN='<部署时注入的内部密钥>'
export HG_DOWNLOAD_SERVICE_DATA=/srv/hongguo/state
export HG_DOWNLOAD_SERVICE_OUTPUT=/srv/hongguo/videos
npm start
```

在第二个终端启动 Python。`HG_DOWNLOAD_SERVICE_TOKEN` 要和 Node 进程一致，`HG_PYTHON_SERVICE_TOKEN` 提供给调用方。

```bash
export HG_DOWNLOAD_SERVICE_TOKEN='<Node 内部密钥>'
export HG_PYTHON_SERVICE_TOKEN='<Python 接口密钥>'
python3 python_service.py
```

Python 默认监听 `http://127.0.0.1:8080`，可用 `HG_PYTHON_SERVICE_HOST` 和 `HG_PYTHON_SERVICE_PORT` 配置。从其他机器调用时，可在 Python 入口前配置 HTTPS 反向代理。Node 仍监听回环地址，端口通过两个进程共用的 `HG_DOWNLOAD_SERVICE_PORT` 配置，默认为 `8787`。同一资料目录只能启动一个 Node 实例。重启后从 SQLite 恢复。上游代理可由运行环境的代理变量提供。

### 下载代理轮换

配置 `HG_DOWNLOAD_PROXY_URLS` 后，Node 在启动分集任务时从代理池取一个出口。首次随机选取，之后每隔 `HG_DOWNLOAD_PROXY_ROTATE_SECONDS` 秒随机换到另一个可用代理，默认 300 秒。已启动的分集继续通过原代理取片源和下载 MP4 或 HLS。识别到代理连接失败或 HTTP 407 时，该代理冷却 60 秒，受影响的分集通过现有机制重试并重新选代理。代理全部冷却时，尚未启动的分集在队列中等待。

```bash
export HG_DOWNLOAD_PROXY_URLS='http://proxy-a.example:8080,https://proxy-b.example:8443'
export HG_DOWNLOAD_PROXY_ROTATE_SECONDS=300
```

列表支持用逗号分隔的 HTTP、HTTPS 代理地址，以及 `http://用户名:密码@主机:端口` 的认证形式。凭据中的特殊字符需要用 URL 百分号编码。使用 `setup.sh` 前可在同一终端导出变量。使用 systemd 时填写在权限为 `600` 的 `worker.env`，然后重启 Worker。搜索、分类扫描和下载后的元数据采集沿用常规代理配置。自定义来源分集沿用该来源的网络设置。

## Linux 开机启动

使用 systemd 的服务器可以安装仓库内的两个服务文件。默认应用目录为 `/opt/hongguo-download-service`，运行用户和组为 `hongguo`，持久数据由 systemd 放在 `/var/lib/hongguo-download-service`。先在应用目录运行 `bash setup.sh --install-only`。按脚本打印的路径修改两个服务的 `ExecStart`，并把 `ffmpeg` 和 `ffprobe` 所在目录加入 Worker 的 `PATH`。确保 `hongguo` 用户能读取相应的应用和运行时目录。

```bash
cd /opt/hongguo-download-service
id hongguo >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/hongguo-download-service --no-create-home hongguo
sudo install -d -m 0700 /etc/hongguo-download-service
sudo install -m 0600 deploy/systemd/worker.env.example /etc/hongguo-download-service/worker.env
sudo install -m 0600 deploy/systemd/api.env.example /etc/hongguo-download-service/api.env
sudoedit /etc/hongguo-download-service/worker.env /etc/hongguo-download-service/api.env
sudo install -m 0644 deploy/systemd/hongguo-worker.service deploy/systemd/hongguo-api.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/hongguo-worker.service /etc/systemd/system/hongguo-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now hongguo-worker.service hongguo-api.service
sudo systemctl status hongguo-worker.service hongguo-api.service
```

首次安装时，把两个文件里的 `replace-with-worker-token` 换成相同的内部密钥，同时给 `HG_PYTHON_SERVICE_TOKEN` 配置调用方密钥。升级时保留已有的环境文件。若把视频输出改到独立挂载盘，在 worker 服务的覆盖配置中添加 `RequiresMountsFor=/你的挂载点` 到 `[Unit]`，并在 `[Service]` 添加对应的 `ReadWritePaths=`，确保 `hongguo` 用户拥有写入权限。

从 Python 接口验证进程就绪。

```bash
curl --fail-with-body -sS -H "Authorization: Bearer $HG_PYTHON_SERVICE_TOKEN" http://127.0.0.1:8080/v1/health
```

抽样下载时，记录返回的批次 ID。下载期间执行 `sudo systemctl restart hongguo-worker.service`，再查询原批次，核对已完成分集、剩余队列和 `fileId`。暂停、取消和核对进度也会从 SQLite 中恢复。自动重启针对异常退出，手动停止后由 `systemctl start` 恢复服务。

## 交互式接口测试

运行 `python3 scripts/test_api.py`。使用 HTTP 项时保持服务运行。本机默认连接 `http://127.0.0.1:8080` 并读取 `.runtime/api-token`。脚本会按接口地址记住最近一次查询或提交的任务。选择 `4` 后可看摘要、输入 `f` 查看失败分集及错误，或输入 `w` 持续跟踪。选择 `5` 并确认，会请求服务端重试该批次里需要处理的失败项。

选择 `9` 可查看历史下载批次。每条记录显示提交时间、批次类型、短剧数、分集进度和状态，最新提交排在最前。输入序号进入批次详情，按 `s` 看批次内短剧，或查看分集、失败原因和重试。通过 `n` 和 `p` 翻页，按 `r` 刷新到最新提交。服务重启后仍可读取已经保存的批次。

选择 `10` 可按剧目 ID 补录本机元数据。该项直接读取本地下载记录，单独执行时无需 API 密钥。[按 ID 补录用法](#手动刷新已下载视频的元数据)

搜索和分类列表支持翻页，输入序号可选剧。按 ID 查询或提交整剧时，可手动输入 ID，也可输入 `s` 使用本次会话已选或已查的短剧。直接回车返回菜单。按分类提交时可限制扫描页数和短剧数。批次管理支持暂停、恢复、取消、继续扫分类和增量核对。完成核对后可选择确认补全。

接口对外部署后，可从其他机器指定 API 基地址和对应密钥文件。地址可包含反向代理的路径前缀。

```bash
python3 scripts/test_api.py --url https://api.example.com/hg --token-file ./api-token
```

也可通过 `HG_API_URL` 和 `HG_PYTHON_SERVICE_TOKEN` 提供地址和密钥。脚本使用同一组 `/v1` HTTP 路由，并验证 HTTPS 证书。

## 下载四个红果热播榜

安装服务依赖后，在项目目录运行以下命令。

```bash
python3 scripts/download_hot_rankings.py --output-dir /path/to/videos
```

脚本启动独立的本机 Worker，使用随机回环端口。综合、真人、漫剧和 AI 热播榜各建一个分类批次，逐页扫描并下载当前可用分集。跨榜重复的剧集走现有队列共享和文件复用。每个节目 ID 对应一个子目录，目录内保存 `<集号>_<剧集编号>.mp4`、`<集号>_<剧集编号>_metadata.json` 和 `<节目编号>_metadata.json`。集号使用原始十进制集序，不补零。脚本等待视频任务和元数据写入结束，并检测榜单是否扫描到末页。

已有同节目 ID 的目录依照当前分集 ID 和集序逐集核对。可校验的同名视频直接复用，缺视频的分集继续下载，缺 JSON 的已校验视频补齐元数据。校验失败的同名成品会保留并报告。批次记录在输出目录的 `.hongguo-rank-state/`，中断后用同一目录可继续。日志追加到启动脚本时所在目录的 `log/download_hot_rankings.log`，包括输出目录、批次进度、分集处理、元数据核对和失败原因。

### 把正在处理的四榜批次迁到新目录

关闭旧四榜脚本和它的 Worker。新目录可为空或尚未创建。用 Node.js 24+ 运行预览，确认文件和补下载计数后再应用。

```bash
node scripts/migrate_hot_rank_downloads.cjs /旧目录 /新目录
node scripts/migrate_hot_rank_downloads.cjs /旧目录 /新目录 --apply
```

工具依据本轮批次记录和文件身份迁移视频，并核对分集、整剧 JSON 的归属。旧目录里曾被本轮复用的视频保留原位置，相关任务会在新目录补下。看到「迁移完成」后，运行 `python3 scripts/download_hot_rankings.py --output-dir /新目录` 接续本轮。续跑所需的 SQLite 和轮次标记在新目录内。

## Python 调用契约

请求携带 `Authorization: Bearer <Python 接口密钥>`。`source` 可取 `hongguo`、`xifan`、`hema`，缺省为 `hongguo`。使用接口返回的完整剧目 ID 字符串提交。整剧下载会核对并处理当前全部可下载分集。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /v1/health` | 从 Python 检查 Node 进程是否就绪。Node 不可达时返回 `502`，运行故障返回 `503`。 |
| `GET /v1/search?q=关键词&source=hongguo&page=1` | 返回剧名、剧目 ID、来源提供的集数和下一页信息。总结果数未知时为 `null`。 |
| `GET /v1/series?source=hongguo&seriesId=整剧ID` | 查询总集数 `total`、目录列出的集数 `listed`、可下载 `downloadable`、已列出的锁定 `locked` 及分集索引。 |
| `GET /v1/categories?source=hongguo` | 取得可选分类编号。红果使用官网视频目录，含四个热播榜。 |
| `GET /v1/category-page?source=hongguo&category=real-drama&page=1` | 预览一页目录。红果可从返回的 `genres` 取得 `genre` 编号；西饭、河马直接用分类接口返回的编号。 |
| `GET /v1/download-jobs?limit=20` | 按提交顺序倒序返回已保存的服务批次摘要 `jobs`，包含来源、类型、状态、时间、短剧数 `seriesTotal` 和分集计数。`limit` 支持 1 到 100。返回的 `nextBefore` 可作为下次请求的 `before`，为 `null` 时到达最后一页。 |
| `POST /v1/download-jobs` | JSON 包含 `seriesId`，可传 `source` 和 `quality`，清晰度默认 `auto`。返回任务 ID 和 `Location`。 |
| `POST /v1/category-download-jobs` | 按分类创建批次。使用 `category`、可选 `source`、`genre`、`quality` 和 `startPage`，至少指定 `maxPages` 或 `maxSeries`。 |
| `GET /v1/download-jobs/{id}?offset=0&limit=100` | 查询进度、剧集去重统计和分集状态。分类批次默认返回 100 条分集，后续用 `nextOffset` 取下一页。完成的分集带 `fileId`。 |
| `GET /v1/download-jobs/{id}/series?offset=0&limit=20` | 按入批次顺序返回短剧清单 `series`，包含剧名、来源、核对状态和错误原因。`limit` 支持 1 到 100，`nextOffset` 为 `null` 时到达最后一页。 |
| `POST /v1/download-jobs/{id}/continue` | 从分类批次保存的位置继续同一个批次。传入下一轮 `round` 和这一轮的 `maxPages` 或 `maxSeries`。 |
| `POST /v1/download-jobs/{id}/retry` | 重试需要手动处理的分集或失败剧目。目录扫描失败时也能重试出错的页。 |
| `POST /v1/download-jobs/{id}/pause` | 暂停目录扫描、核对和只由该批次需要的下载。 |
| `POST /v1/download-jobs/{id}/resume` | 恢复暂停前的扫描、核对或下载进度。磁盘空间恢复后也使用这个接口。 |
| `POST /v1/download-jobs/{id}/cancel` | 结束该批次的后续处理。已完成的视频仍可读取，其他活动批次共用的分集继续下载。 |
| `POST /v1/download-jobs/{id}/check-update` | 异步核对本批次已选短剧，返回 `previewId`。轮询原批次查看 `preview`。 |
| `POST /v1/download-jobs/{id}/apply-update` | JSON 传 `previewId`，确认补齐这次核对选出的分集。继续通过原批次查询状态。 |
| `GET /v1/download-jobs/{id}/files/{fileId}` | 读取该批次下已经校验完成的视频。 |

搜索下一页时沿用 `q`、`source` 和上次返回的 `channel`，页码取 `nextPage`。如果返回了 `cursor`，将其序列化成 JSON 字符串作为查询参数。新建请求返回 `202`。两个提交接口都支持 `Idempotency-Key`。相同键与相同参数返回原批次，不同参数返回 `409`。不同键会重新核对分集并复用仍有效的本地文件或既有队列任务。

删除成品后重新提交同一部剧，旧批次保留已完成分集的历史计数，新批次显示重新下载进度。只缺 JSON 时，新批次复用 MP4 并显示补采进度，旧批次保留已完成、已跳过或已失败的元数据结果。对失败批次发起重试时，该批次可以接续同一分集已安排的补采，或采用该分集更新后的结果。重新下载期间，旧批次详情中仅有历史完成状态的分集省略 `fileId`。成品读取接口仍按本地文件的校验结果决定是否可读。

分类批次以首次出现的整剧 ID 去重，`maxSeries` 统计本轮选中的剧数。达到任一上限即停止扫描，随后处理这一轮已选短剧。若在半页达到剧数上限，会保存这一页的剩余短剧。下一轮处理这半页时占用当前轮的一页配额，累计从上游成功读取的 `pagesScanned` 保持原值。`scan.canContinue` 为真时，可以发送 `{"round":2,"maxPages":2,"maxSeries":25}` 从检查点继续。重复发送相同轮次和参数会返回同一轮的结果。`scan.stopReason` 能区分达到上限、目录到尾、连续重复页和目录读取失败。`admission.existing`、`admission.shared` 和 `admission.downloaded` 分别统计本地复用、沿用队列和本批次实际已下载的分集数。

下载提交、分类扫描和增量核对在后台运行。开始后使用响应头 `Location` 查询到 `phase`、下载计数及分集状态。`phase: settled` 表示已处理完入队，本批次仍可能在下载。暂停期间 `counts.held` 统计因没有活动批次需要而停住的分集。取消是终态，后续可创建新批次复用已有文件。

原有 `status`、`counts` 和 `fileId` 记录视频交付。批次响应的 `metadataCounts` 统计 `pending`（含等待重试）、`completed`、`failed`、`skipped` 和只有历史记录时的 `unknown`。视频已交付、资料待补时，`deliveryStatus` 为 `downloaded`。资料按策略处理结束时为 `completed`。资料重试耗尽时为 `completed_with_errors`。分集有自己的 `metadataStatus`、可用的 `metadataRetryAt` 和 `metadataError`。视频完成后即可按 `fileId` 请求 MP4，服务在请求时核对对应文件。元数据在处理或重试时，`metadataStage` 为 `base`（基础资料）或 `details`（单集评论和弹幕）。

批次完成入队后，可以在分集仍下载时提交增量核对。`preview.checked` 和 `preview.seriesTotal` 是核对进度，`preview.seriesFailed` 记录未成功核对的剧数。`preview.counts` 包含远端新增 `new`、本地缺失 `missing`、已有 `existing`、排队和自动重试 `queued`、下载中 `downloading`、失败 `failed`、锁定 `locked` 及本次可补 `pending`。等待 `preview.status` 到 `ready` 后，使用对应 `previewId` 确认。补全和失败重试均使用已确认的分集范围。源目录撤下、锁定或更换身份的确认分集计入 `preview.skipped`，`preview.skippedEpisodes` 提供最多 20 条明细。分类中的其他短剧可以用分类续扫另行加入。

```python
import json
import os
from urllib.request import Request, urlopen

payload = {"source": "hongguo", "seriesId": "7609630308928867352"}
request = Request(
    "http://127.0.0.1:8080/v1/download-jobs",
    data=json.dumps(payload).encode(),
    headers={
        "Authorization": f"Bearer {os.environ['HG_PYTHON_SERVICE_TOKEN']}",
        "Content-Type": "application/json",
        "Idempotency-Key": "example-hongguo-request",
    },
    method="POST",
)
with urlopen(request, timeout=10) as response:
    print(json.load(response)["id"])
```

## 文件和 OBS

通过普通接口提交时，成品保存在 `<下载目录>/<来源>/<分类>/<题材>/<节目编号>/`，无题材时省略该层。新视频命名为 `<集号>_<剧集编号>.mp4`，集号不补零；视频校验完成后，服务在同目录后台生成 `<节目编号>_metadata.json` 和 `<集号>_<剧集编号>_metadata.json`。西饭和河马的复合编号在路径中做兼容编码，超长编号保留前缀并追加哈希。旧目录可继续复用及读取，已有成品保留原路径及相应的 JSON 文件名。

整剧文件包含剧名、简介、封面 URL、题材、更新状态和分集目录。红果文件另外保存官网已提供的演员资料、热度、榜单、备案号、季分组、官网可播集数、公开时间、评分及评分人数、点赞数、收藏数和公开剧评。分集文件还包含实际视频时长、宽高、编码、帧率、码率、文件大小、音频规格以及可用的分集点赞、评论和弹幕。

弹幕包含播放时间、文本、颜色、位置，以及来源提供的弹幕 ID、发布时间、点赞数和回复数。`received_count` 为本轮接口返回条数，`captured_count` 与兼容字段 `total` 为累计保存条数，`source_total` 未获知时为 `null`。`stop_reason` 记录最后一次采集如何结束，`timeline_end` 表示已扫到本地视频的时间轴末尾。剧评的 `limited` 表示公开预览，弹幕的 `partial` 或 `truncated` 表示采集未结束或触发本地护栏。每轮弹幕采集最多 40 页或 3,000 条，连续空页在来源明确还有下一页且游标前进时仍会继续。

已校验的视频会先标记为完成，并在同一次 SQLite 写入中登记元数据待采。基础队列先写出整剧和分集 JSON，包括整剧详情页提供的剧评预览，以及分集点赞数和评论总数。随后由独立后台队列只补红果的单集评论条目和弹幕，写回单集 JSON。尚未采集的条目标记为 `pending`。

SQLite 保留每次提交的交付记录和正在处理的任务。启动时仅恢复已登记的待采或待重试元数据。补采时视频已经移除、变更或位于当前输出目录之外的条目记为 `skipped`，`metadataSkipReason` 分别为 `video_missing`、`video_changed`、`outside_output`，原视频交付记录保留。用户可以在交付后自行移动或删除文件。新批次按本次输出目录和分集 ID 查重，已有可校验视频的分集只补缺少的 JSON，缺视频的分集由该次提交安排下载。

来源缺项 `unavailable` 和达到采集策略上限可作为已处理。临时读取或写入失败按 30 秒、2 分钟、5 分钟退避重试，耗尽后在详情中显示失败，可以从原批次手动重试。分页游标只保留在单次采集内，重试重新调用缺失区块，弹幕会合并已保存的内容。已写好的 JSON 会在重复执行时重新核对并复用。单集评论和弹幕阶段在标记完成前核对节目级 JSON。文件缺失或无法解析时回到基础阶段补写，已采集的分集资料可继续复用。

红果分集 JSON 的 `public.like_count` 和 `public.comment_count` 来自 `video_detail` 返回的分集列表，`public.source` 记为 `video_detail`。同剧各集共用短期缓存，按剧目 ID、分集 ID 和已知集序核对归属。缺少单个计数时该字段为 `null`，两个计数均缺失时标记为 `unavailable`。服务重启或手动补采时会尝试更新旧的官网分集数据。

分集评论每次通过单集评论接口最多采集 5 页，每页请求 20 条，遇到末页或游标停止变化时提前结束。评论的 `total` 是上游报告数，`captured_count` 是去重后实际保存数。页数达到上限且仍有更多评论时，记录 `limited: true` 和 `stop_reason: page_limit`。补采中途失败时，已保存的官方评论和本轮取得的官方评论合并去重。没有可用的官方评论时可使用官网预览。公开数据请求失败时，JSON 中会记录 `code`，以及可用的 `stage`、`http_status` 或 `network_failure`。服务重启后可以重试此前读取失败的公开资料，已经校验的视频和已采集的弹幕可继续复用。

### 手动刷新已下载视频的元数据

运行 `python3 scripts/test_api.py`，选择 `10` 并输入已下载短剧的完整剧目 ID。输入 `p` 预览、按回车补录，或输入 `q` 返回。补录只处理指定短剧。Python 直接调用本机元数据模块读取 SQLite，复用 Worker 的取数和校验逻辑。读取上游数据仍需要网络连接。补录更新同目录 JSON 和采集状态，保留视频及下载状态。

使用服务的 `HG_DOWNLOAD_SERVICE_DATA` 和 `HG_DOWNLOAD_SERVICE_OUTPUT` 环境变量，或者显式传 `--data-dir` 和 `--output-dir`。默认使用项目下的 `state/` 和 `downloads/`。系统安装的 Node.js 24+ 和 FFprobe 可直接复用，Linux 也会查找一键脚本安装到 `.runtime/` 的工具。Windows 上可用 `python` 执行同一个脚本并传入相同参数。

正式补录前停止使用同一资料目录的 Worker，保证只有一个进程写入元数据。预览只核对本地记录和文件，可在 Worker 运行时执行。正式补录复用 [红果请求限速](#红果请求限速) 和同一 SQLite 的 `429` 冷却。若部署使用自定义速率，从设置了相同限速变量的终端运行补录。脚本逐集打印进度，并更新 SQLite 分集任务的元数据状态。来源暂不可用时保留先前已成功取得的资料，弹幕与已存记录合并。统计单独显示限流延期、来源受限、部分采集、读取错误和写入失败。遇到冷却可按提示时间重新补录。

分集下载、处理和校验完成后，先保存在本地下载目录，再写入 SQLite 完成记录。`python_service.open_completed_video()` 使用批次 ID 和分集 `fileId` 对应的路由打开已校验成品流。后续可由上传任务复用此入口，将成品流写入 OBS，并把上传结果单独记录。

## 验收

- Windows 验证了红果、西饭、河马的搜索和目录接口，以及分类续扫、批次幂等、共用分集、失败重试和缺集补全。
- 隔离测试覆盖写入中、发布前和发布后强制退出。重启后可以读取已校验文件，旧版截断文件会标为失败。
- 精简入口后，在 Windows 通过 Python API 搜索并随机下载《春山不眠》第 1 集。暂停、重启恢复、成品读取和完整静音解码均通过。
- 一键脚本通过 Git Bash 模拟测试，覆盖旧系统拦截、架构判断、校验失败、重复安装和前台进程启停。已从发布方分别下载并核对三个 x86_64 发布包的 SHA-256 和可执行文件路径。
- 在 Windows 隔离目录下载《将门有朵刺骨花》第 1 集，验证了视频交付、旧版元数据升级和按实际视频时长停止弹幕分页。
- Windows 隔离测试验证了 Python 菜单在 HTTP 服务不可达时也能补录指定剧目，视频和下载数据库内容保持一致。
- 最近一次 Node 完整回归 372 项通过，4 项因 Windows 文件系统限制跳过。Python 回归 5 项通过。目标 Linux 的 systemd 启动、网络和媒体工具仍待部署验收。
