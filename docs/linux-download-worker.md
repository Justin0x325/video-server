# Linux 部署与接口

Python 提供 HTTP 入口，转发到同机的 Node 下载进程。Node 负责取源、下载、校验和写入 SQLite，调用方通过任务 ID 查询进度和获取成品。

红果单集默认依次尝试 OpenHongGuo、App 接口和官网公开片源。旧 `playback_source_order` 中的桌面 `sdk` 项会在加载时自动跳过，并保留其他路线的相对顺序。

## 上游请求限速

单个 Node Worker 使用一个 HTTP Scheduler，内部按业务目的维护四条独立的队列，按各自 QPS 匀速发出请求。下载任务并发沿用现有设置。配置通过 `setup.sh` 的启动环境或 systemd 的 `worker.env` 生效，取值为 0.001 至 1000。

| 队列 | Worker 环境变量 | 默认 QPS | 请求入口 |
| --- | --- | --- | --- |
| Direct | `HG_MEDIA_DIRECT_QPS` | 1 | `main.js` 的 `requestMedia`，仅实际传输 MP4 等直链媒体。 |
| HLS | `HG_MEDIA_HLS_QPS` | 8 | `hls-media.js` 的清单、子清单、分片、初始化段、密钥和其他媒体资源。 |
| Metadata | `HG_METADATA_QPS` | 1.5 | `public-details.js` 的整剧元数据、`app-source.js` 用于单集基础资料的详情请求，以及其他来源用于交付基础信息时标记的详情请求。 |
| Discussion | `HG_DISCUSSION_QPS` | 0.5 | `danmaku.js` 按页请求评论和弹幕，兼容补录的官网评论预览也走此队列。 |

红果、西饭、河马、ReelShort、DramaBox 和自定义源使用同一套调度器。网络请求只有在实际内容入口标记队列后才占用配额。搜索、分类、榜单、目录查询与核对、地址解析、身份初始化、任务规划、DNS 和 URL 校验均不占用上述 QPS。同一个上游详情接口在提供最终资料时进入 Metadata，单纯用来核对目录或解析地址时按原路径请求。

重试、分页和 Axios 实际跟随的每次重定向分别计入额度。HLS 按清单顺序暂存同一集的资源，之后由 FFmpeg 读取本地文件。收到 HTTP 429 时按实际请求 Host 写入 SQLite 冷却，媒体传输使用共享的 CDN Host 作用域。遵守 `Retry-After`，缺失或无效时分级退避，到期只放行一个探测请求。其他 Host 可继续使用队列。可通过 `/v1/health` 的 `upstream.queues` 查看 QPS 和等待数，通过 `upstream.cooldowns` 查看冷却和恢复时间。旧版每分钟总额度和 3:1 配置已由四个 QPS 变量替代。旧 CDN Host 冷却继续有效。

HTTP 交互查询的 35 秒请求上限仍生效。客户端断开时取消该调用的等待，共用上游请求的其他调用仍可继续。带签名的采集请求获准发送时刷新签名。Worker 使用 `[Upstream]` 日志记录队列、Host、线路、结果、耗时和可用的任务 ID，以及冷却和探测事件。

## 可选 Linux SDK 取源

Linux x86_64 可通过 `HG_LINUX_SDK_PLAYBACK` 指定已构建 helper 的绝对路径。helper 的直连与既有来源限制沿用原规则。其职责是解析播放地址，拿到的直链或 HLS 仍由 Worker 下载并计入对应队列。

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

在第二个终端启动 Python。内部密钥、资料目录和成品根目录使用与 Node 相同的配置。`HG_PYTHON_SERVICE_TOKEN` 提供给调用方。

```bash
export HG_DOWNLOAD_SERVICE_TOKEN='<Node 内部密钥>'
export HG_PYTHON_SERVICE_TOKEN='<Python 接口密钥>'
export HG_DOWNLOAD_SERVICE_DATA=/srv/hongguo/state
export HG_DOWNLOAD_SERVICE_OUTPUT=/srv/hongguo/videos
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

首次安装时，把两个文件里的 `replace-with-worker-token` 换成相同的内部密钥，同时给 `HG_PYTHON_SERVICE_TOKEN` 配置调用方密钥。升级时保留已有的环境文件，并将 `worker.env` 中的 `HG_DOWNLOAD_SERVICE_DATA` 和 `HG_DOWNLOAD_SERVICE_OUTPUT` 同步到 `api.env`。若把视频输出改到独立挂载盘，在 worker 服务的覆盖配置中添加 `RequiresMountsFor=/你的挂载点` 到 `[Unit]`，并在 `[Service]` 添加对应的 `ReadWritePaths=`，确保 `hongguo` 用户拥有写入权限。

从 Python 接口验证进程就绪。

```bash
curl --fail-with-body -sS -H "Authorization: Bearer $HG_PYTHON_SERVICE_TOKEN" http://127.0.0.1:8080/v1/health
```

抽样下载时，记录返回的批次 ID。下载期间执行 `sudo systemctl restart hongguo-worker.service`，再查询原批次，核对已完成分集、剩余队列和 `fileId`。暂停、取消和核对进度也会从 SQLite 中恢复。自动重启针对异常退出，手动停止后由 `systemctl start` 恢复服务。

## 交互式接口测试

启动服务后运行 `python3 scripts/test_api.py`。菜单每一项测试一个接口或一种文件读取组合，显示请求、HTTP 状态、响应头、耗时和响应内容。POST 需要确认。查询任务状态可取得检查更新的进度和计划，确认后再调用执行更新。

| 菜单 | 验收范围 |
| --- | --- |
| 1–7 | 健康检查、搜索、分集目录、整剧元数据、单集基础资料、分类和红果榜单。 |
| 8–12 | 按节目批量提交、任务状态、历史记录、检查更新和执行更新。 |
| 13–18 | 就绪成品、单集 MP4、单集基础 JSON、整剧 JSON、单集评论 JSON 和单集弹幕 JSON。文件可直接读完用于验收，也可保存到指定文件。 |

默认连接 `http://127.0.0.1:8080`，密钥从 `HG_PYTHON_SERVICE_TOKEN` 或本地 `.runtime/api-token` 获取，也可以传 `--token-file`。远端地址可含反向代理前缀。使用 HTTPS 时会验证服务端证书。

```bash
python3 scripts/test_api.py --list
python3 scripts/test_api.py --url https://api.example.com/hg --token-file ./api-token
python3 scripts/test_api.py --endpoint search --query q=短剧 --query source=hongguo --query limit=5
python3 scripts/test_api.py --endpoint rankings --query page=2 --expect 400
python3 scripts/test_api.py --endpoint health --without-token --expect 401
python3 scripts/test_api.py --endpoint submit-job --body '{"source":"hongguo","seriesIds":["7609630308928867352"],"outputs":["metadata"]}' --idempotency-key sample-metadata --expect 202
python3 scripts/test_api.py --endpoint job --job-id "$JOB_ID"
```

单次模式使用 `--expect` 验证指定状态码。调用失败、状态不符或响应校验失败时退出码为 1。重复提交同一幂等键时可将 `--expect` 改为 `200`。成品使用 `--output` 保存，目标文件须不存在。

## 下载四个红果热播榜

安装服务依赖后，在项目目录运行以下命令。

```bash
python3 scripts/download_hot_rankings.py --output-dir /path/to/videos
```

脚本启动独立的本机 Worker，使用随机回环端口。综合、真人、漫剧和 AI 热播榜各建一个分类批次，逐页扫描并下载当前可用分集。跨榜重复的剧集走现有队列共享和文件复用。每个节目 ID 对应一个子目录，目录内保存 `<集号>_<剧集编号>.mp4`、`<集号>_<剧集编号>_metadata.json` 和 `<节目编号>_metadata.json`。集号使用原始十进制集序，不补零。脚本等待视频任务和元数据写入结束，并检测榜单是否扫描到末页。

已有同节目 ID 的目录依照当前分集 ID 和集序逐集核对。可校验的同名视频直接复用，缺视频的分集继续下载，缺 JSON 的已校验视频补齐元数据。校验失败的同名成品会保留并报告。批次记录在输出目录的 `.hongguo-rank-state/`，中断后用同一目录可继续。日志追加到启动脚本时所在目录的 `log/download_hot_rankings.log`，包括输出目录、批次进度、分集处理、元数据核对和失败原因。

## Python 调用契约

请求携带 `Authorization: Bearer <Python 接口密钥>`。支持的来源包括 `hongguo`、`xifan` 和 `hema`。来源是否必传以各接口的契约为准。剧目和分集 ID 使用完整字符串。

接口章节记录服务端方法、路径和参数，以及各来源对应的上游请求。存在回退时一并记录触发条件和顺序。

Python 提供对外接口并直接读取本地成品，Node 负责取源、任务执行和 SQLite 写入。

| 流程 | 接口 |
| --- | --- |
| 发现剧目 | [关键词搜索](#剧目搜索)、[分类与红果榜单](#分类与榜单) |
| 查询片源资料 | [分集目录](#分集目录)、[整剧元数据](#整剧元数据)、[单集基础资料](#单集元数据) |
| 提交与跟踪 | [按节目 ID 批量提交](#按节目-id-批量提交)、[任务状态查询](#任务状态查询)、[检查与执行更新](#检查与执行更新) |
| 获取本地成品 | [就绪成品列表与文件读取](#就绪成品列表与文件读取) |

下表记录已实现的入口。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /v1/health` | 从 Python 检查 Node 进程是否就绪。Node 不可达时返回 `502`，运行故障返回 `503`。 |
| `GET /v1/search?q=关键词&source=hongguo&limit=100` | 按关键词返回选定来源的前 N 部剧。见[剧目搜索](#剧目搜索)。 |
| `GET /v1/series` | 通过来源和整剧 ID 查询分集清单、总集数及锁定状态。见[分集目录](#分集目录)。 |
| `GET /v1/series/metadata` | 返回与整剧 JSON 文件相同结构的元数据。见[整剧元数据](#整剧元数据)。 |
| `GET /v1/episode/metadata` | 返回指定分集的基础资料。见[单集元数据](#单集元数据)。 |
| `GET /v1/categories?source=hongguo&category=real-drama` | 浏览普通分类，响应包含二级题材。见[分类与榜单](#分类与榜单)。 |
| `GET /v1/rankings` | 查询红果榜单或单榜前 100 部剧。见[分类与榜单](#分类与榜单)。 |
| `GET /v1/category-page?source=hongguo&category=real-drama&page=1` | 预览一页目录。红果可从返回的 `genres` 取得 `genre` 编号，西饭、河马使用分类接口返回的编号。 |
| `GET /v1/download-jobs?limit=20` | 按提交顺序倒序返回已保存的服务批次摘要 `jobs`，包含来源、类型、状态、时间、短剧数 `seriesTotal` 和分集计数。`limit` 支持 1 到 100。返回的 `nextBefore` 可作为下次请求的 `before`，为 `null` 时到达最后一页。 |
| `POST /v1/download-jobs` | 按节目批量提交介质、元数据或两者。传 `seriesIds` 和 `outputs`，返回任务 ID 和 `Location`。兼容原单剧 `seriesId` 请求。 |
| `POST /v1/category-download-jobs` | 按分类创建批次。使用 `category`、可选 `source`、`genre`、`quality` 和 `startPage`，至少指定 `maxPages` 或 `maxSeries`。 |
| `GET /v1/download-jobs/{id}?offset=0&limit=100` | 查询批次进度。新版批次返回每部剧各类产物的执行摘要。旧分类批次分页返回分集，完成的分集带 `fileId`。 |
| `GET /v1/download-jobs/{id}/series?offset=0&limit=20` | 按入批次顺序返回短剧清单 `series`，包含剧名、来源、核对状态和错误原因。`limit` 支持 1 到 100，`nextOffset` 为 `null` 时到达最后一页。 |
| `POST /v1/download-jobs/{id}/continue` | 从分类批次保存的位置继续同一个批次。传入下一轮 `round` 和这一轮的 `maxPages` 或 `maxSeries`。 |
| `POST /v1/download-jobs/{id}/retry` | 重试需要手动处理的分集或失败剧目。目录扫描失败时也能重试出错的页。 |
| `POST /v1/download-jobs/{id}/pause` | 暂停目录扫描、核对和只由该批次需要的下载。 |
| `POST /v1/download-jobs/{id}/resume` | 恢复暂停前的扫描、核对或下载进度。磁盘空间恢复后也使用这个接口。 |
| `POST /v1/download-jobs/{id}/cancel` | 结束该批次的后续处理。已完成的视频仍可读取，其他活动批次共用的分集继续下载。 |
| `POST /v1/download-jobs/{id}/check-update` | 异步核对本批次已选短剧，返回 `previewId`。轮询原批次查看 `preview`。 |
| `POST /v1/download-jobs/{id}/apply-update` | 确认更新。新版批次返回新的 `jobId`，旧批次在原任务下继续。 |
| `GET /v1/download-jobs/{id}/files/{fileId}` | 兼容旧批次的视频读取。 |
| `GET /v1/artifacts` | 从 SQLite 查询单剧已就绪成品。见[就绪成品列表与文件读取](#就绪成品列表与文件读取)。 |
| `GET /v1/artifacts/file` | 按剧目和分集 ID 读取一个已登记的 MP4 或 JSON。 |

### 剧目搜索

`GET /v1/search` 按关键词发现候选剧目，每次查询一个来源。确定目标剧后，调用方可以将响应中的 `source` 和 `seriesId` 原样传给 `GET /v1/series` 查询分集目录。

| 查询参数 | 规则 |
| --- | --- |
| `q` | 必填，去掉首尾空白后为 1 至 120 个字符。 |
| `source` | 可选，支持 `hongguo`、`xifan`、`hema`，默认 `hongguo`。 |
| `limit` | 可选，最多返回的去重剧目数，取 1 至 100 的整数，默认 20。 |

```bash
curl --get 'http://127.0.0.1:8080/v1/search' \
  -H "Authorization: Bearer ${HG_PYTHON_SERVICE_TOKEN}" \
  --data-urlencode 'q=短剧' \
  --data-urlencode 'source=hongguo' \
  --data-urlencode 'limit=100'
```

以下示例中，上游只有一部匹配的剧。

```json
{
  "source": "hongguo",
  "limit": 100,
  "success": true,
  "partial": false,
  "total": 1,
  "results": [
    {
      "source": "hongguo",
      "seriesId": "7609630308928867352",
      "title": "示例短剧",
      "total": 24
    }
  ]
}
```

- `results` 按上游顺序排列。Node 从第一页开始按需读取，每个剧目 ID 保留第一次出现的位置，取满 `limit` 或到达来源末页时停止。实际返回数用 `results.length`。
- 响应顶层 `total` 是第一批搜索结果附带的命中数。缺少可用计数时可能为 `null`，官网搜索也可能用首批条数回填。单条结果的 `total` 是集数，未知时为 `null`。
- 以 `(source, seriesId)` 标识剧目。`seriesId` 是完整字符串，保留数字精度及可能存在的来源前缀。标题用于展示和人工核对。

| HTTP 状态 | 调用方处理 |
| --- | --- |
| `200`，`partial: false` | 按返回顺序使用 `results`。列表为空表示该来源本次没有查到剧目。 |
| `200`，`partial: true` | 已取得的候选可继续使用。`error` 说明后续读取为何中止，需要完整候选集的任务应记录为部分结果。 |
| `400` | 检查参数。原来使用 `page`、`cursor` 或 `channel` 的调用改传 `limit`。 |
| `401` | 检查 Python 入口的 Bearer 密钥。 |
| `502` | 查询失败或 Worker 不可用。若响应含 `code: "UPSTREAM_RATE_LIMITED"`，按 `retryAt` 所示的 Unix 毫秒时间戳安排重试。 |
| `503` | 请求等待超时，返回 `code: "UPSTREAM_REQUEST_TIMEOUT"`。 |

页码、游标和搜索通道由 Worker 管理。红果默认先使用官网搜索，服务设置 `search_app_enabled` 为 `true` 时先使用 App 搜索。首选通道失败且尚未取得结果时，可以在剩余预算内切换一次，并从第一页重新搜索。已有结果后发生分页失败时返回部分结果。收到限流或安全校验错误时按原错误返回。

**`GET /v1/search` 的上游映射**

| `source` | Worker 的上游请求 |
| --- | --- |
| `hongguo` | 官网使用 `GET https://hongguoduanju.com/api/search/result`。App 使用 `GET https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v`。 |
| `xifan` | `GET https://xifan-api-cn.youlishipin.com/xifan/search/getSearchList` |
| `hema` | `POST https://www.kuaikaw.cn/seo/video/6007` |

### 分集目录

`GET /v1/series` 按整剧 ID 查询单个来源的分集清单。把搜索响应里的 `source` 和 `seriesId` 一起传入即可。

| 查询参数 | 规则 |
| --- | --- |
| `source` | 可选，支持 `hongguo`、`xifan`、`hema`。省略时按 `hongguo` 处理。 |
| `seriesId` | 必填，传搜索返回的完整字符串。红果用数字字符串，西饭用 `xifan:<平台编号>:<剧目编号>`，河马用 `hema:<剧目编号>`。来源和 ID 格式不匹配时返回 HTTP 400。 |

```bash
curl --get 'http://127.0.0.1:8080/v1/series' \
  -H "Authorization: Bearer ${HG_PYTHON_SERVICE_TOKEN}" \
  --data-urlencode 'source=xifan' \
  --data-urlencode 'seriesId=xifan:jiuzhou:253'
```

响应包含 `source`、`seriesId`、`title`、`total`、`listed`、`downloadable`、`locked` 和 `episodes`。每个分集项包含 `index`、`title` 和 `locked`，按集号升序排列。总集数 `total` 结合来源声明与最大集号确定，`listed` 是本次目录实际列出的集数。`downloadable` 和顶层 `locked` 分别统计目录里未标记锁定和已标记锁定的分集。

**`GET /v1/series` 的上游映射**

| `source` | 通道 | Worker 的上游请求 |
| --- | --- | --- |
| `hongguo` | OpenHongGuo，首选 | SDK `getSeriesBatch([seriesId])`，调用 `POST https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_detail/player/v1`。 |
| `hongguo` | App，第二顺位 | `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/` |
| `hongguo` | 官网，第三顺位 | `GET https://hongguoduanju.com/player/{seriesId}` 和 `GET https://hongguoduanju.com/detail?series_id={seriesId}` 并行读取，采用先成功解析的页面。 |
| `hongguo` | 备用详情 | `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_detail/preload/v1`，官网读取失败或目录不完整时尝试。 |
| `hongguo` | 合集回退 | `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/player/album_detail/v1/`，普通分集查询路径失败后尝试按合集解析。 |
| `xifan` | 西饭剧目详情 | `GET https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo`，读取 `episodeList`。 |
| `hema` | 河马剧目页面 | `GET https://www.kuaikaw.cn/drama/{bookId}`，读取页面中的 `chapterList`。 |

红果的 `source=hongguo` 选定平台，具体通道由 Worker 依上表顺序选择。**调用方应保留原始来源**，西饭或河马的结果需要显式传相应的 `source`。

### 整剧元数据

`GET /v1/series/metadata?source=hongguo&seriesId=整剧ID` 查询整剧元数据。调用方传搜索返回的 `source` 和 `seriesId`，一次请求直接返回与 `<剧目ID>_metadata.json` 相同的 JSON 结构。保留现有字段名、层级和数据类型，包括 `kind`、`schema_version`、`episodes` 和 `public`。下载写文件与 HTTP 查询共用 JSON 生成逻辑，HTTP 查询可独立于下载任务执行。

**`GET /v1/series/metadata` 的上游映射**

| `source` | Worker 的上游请求 |
| --- | --- |
| `hongguo` | `GET https://hongguoduanju.com/detail?series_id={seriesId}`。同一份页面解析整剧公开资料和分集列表。目录不全时，按[分集目录](#分集目录)的上游映射补查分集清单。 |
| `xifan` | `GET https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo`，按现有西饭元数据结构组装剧目资料和分集列表。 |
| `hema` | `GET https://www.kuaikaw.cn/drama/{bookId}`，按现有河马元数据结构组装剧目资料和分集列表。 |

红果详情页提供完整目录时，一次官网请求即可生成响应。补查以整剧分集清单为单位，可能经过多条回退通道。团队侧仍只需发起一次整剧元数据请求。

### 单集元数据

单集基础资料使用 `GET /v1/episode/metadata`。通过 `source`、`seriesId` 和 `episodeId` 定位指定分集，返回来源提供的集号、标题、点赞数等基础资料。分集 ID 可从整剧元数据的 `episodes[].episode_id` 取得。视频文件的实测时长、分辨率和编码等信息随下载产物交付。

| `source` | 单集基础资料对应的上游请求 |
| --- | --- |
| `hongguo` | 优先请求 `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/`。App 详情不可用时复用现有分集目录，从中按 ID 取指定一集。目录未提供点赞数时返回 `likeCount: null`。 |
| `xifan` | `GET https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo`，从 `episodeList` 取指定一集的目录字段。 |
| `hema` | `GET https://www.kuaikaw.cn/drama/{bookId}`，从页面的 `chapterList` 取指定一集的目录字段。 |

单集查询的响应范围限于基础资料。**评论和弹幕仅通过下载任务采集和交付**，由后台分别写到 `<集号>_<分集ID>_comments.json` 和 `<集号>_<分集ID>_danmaku.json`。查询接口清单不设评论或弹幕接口。

### 分类与榜单

普通分类使用 `GET /v1/categories`，红果榜单使用 `GET /v1/rankings`。旧的 `/v1/category-page` 供原有分类和榜单批次脚本使用。

分类查询统一使用 `GET /v1/categories`。参数 `category` 仅用于红果，且必传，只接受 `real-drama`（真人剧）、`comic-drama`（漫剧）、`ai-drama`（AI 剧）。红果的二级题材使用可选参数 `genre`。西饭和河马使用 `genre` 传入选定的题材编号，省略时查询可选题材。

以下两表记录分类查询的参数和上游请求。

| `source` | 分类列表对应的请求 |
| --- | --- |
| `hongguo` | 一级编号固定。选定一级分类后读取官网目录页，从响应提取二级题材。 |
| `xifan` | `GET https://xifan-api-cn.youlishipin.com/xifan/drama/portalPage`，以 `reqType=duanjuCategory` 获取分类。指定题材时按下表读取内容。 |
| `hema` | `GET https://www.kuaikaw.cn/browse`，从页面中提取题材列表。 |

请求 `GET /v1/categories` 时可传 `page` 从指定页读取目录内容，默认为 1。

| `source` | 分类层级和请求参数 | 上游目录页 |
| --- | --- | --- |
| `hongguo` | 一级是剧种 `category`，例如真人剧 `real-drama`、漫剧 `comic-drama`、AI 剧 `ai-drama`。先查一级目录页，从响应的 `genres` 取该剧种下的二级题材编号。查指定题材时同时传原 `category` 和选中的 `genre`。 | `GET https://hongguoduanju.com/category/{category}`，选择题材后读取 `/category/{category}/{genre}`。 |
| `xifan` | 当前 API 返回一组可直接使用的分类编号。把列表中的 `slug` 传作 `genre`。 | `GET https://xifan-api-cn.youlishipin.com/xifan/drama/portalPage`，以 `reqType=aggregationPage` 读取所选分类。 |
| `hema` | 当前 API 返回一组可直接使用的题材编号。把列表中的 `slug` 传作 `category`，其中 `0` 表示全部。 | `GET https://www.kuaikaw.cn/browse` 或 `GET https://www.kuaikaw.cn/browse/{genre}`。 |

红果榜单编号由 Worker 内置。读取榜单内容时，现有服务请求 `GET https://hongguoduanju.com/rank/{榜单编号}`，后续页带 `page`。

独立榜单接口使用 `GET /v1/rankings`。省略 `ranking` 时返回可用榜单。指定 `ranking` 时，Node 从官网按需翻页，直接返回该榜前 100 部剧，保留上游顺序和每部剧的原始 `rank`。来源不足 100 部时返回实际数量。调用方只传榜单编号。

| 榜单 | 编号 |
| --- | --- |
| 综合热播榜 | `hot-drama` |
| 真人热播榜 | `hot-real-drama` |
| 漫剧热播榜 | `hot-comic-drama` |
| AI 热播榜 | `hot-ai-drama` |

### 下载与批次

当前按整剧提交 `POST /v1/download-jobs` 时，Worker 根据 `source` 和单个 `seriesId` 取得分集目录，核对并处理该剧当前全部可下载分集。

#### 按节目 ID 批量提交

一次请求可提交同一来源的多部短剧。使用 `items` 为每个节目指定采集类型。

```json
{
  "source": "hongguo",
  "items": [
    {"seriesId": "7609630308928867352", "types": ["media", "metadata", "comments"]},
    {"seriesId": "7609630308928867360", "types": ["metadata", "danmaku"]}
  ],
  "quality": "auto"
}
```

| `types` 取值 | 采集内容 |
| --- | --- |
| `media` | 已开放分集的视频文件。 |
| `metadata` | 整剧和已开放分集的基础元数据。 |
| `comments` | 已开放分集的评论。 |
| `danmaku` | 已开放分集的弹幕。 |

`items` 接受 1 至 500 个条目，且每个 `types` 必须为非空数组。重复节目按首次出现的位置合并，采集类型取并集。服务端接受后返回 HTTP 202 和 `jobId`。`Idempotency-Key` 按来源、画质、节目顺序及每部剧的类型集合判断，复用返回 HTTP 200，同一 key 提交不同选择返回 HTTP 409。补采核对仍按该剧原有的类型选择处理。

继续支持旧版 `seriesId` 单剧请求，以及 `{"source":"hongguo","seriesIds":["7609630308928867352"],"outputs":["media","metadata"]}` 批量请求。旧版批量的 `metadata` 仍包含基础元数据、评论和弹幕。三种格式使用现有批次与工作项机制。混用 `items` 和旧版字段返回 HTTP 400。就绪文件通过[成品列表](#就绪成品列表与文件读取)查询。

#### Node 介质下载与元数据采集

Node 独立执行整剧介质下载和元数据采集，两者分别记录进度、结果和重试状态。

| Node 能力 | 输入和产物 |
| --- | --- |
| 介质下载 | 根据 `source` 和 `seriesId` 获取分集目录，选择片源、下载并校验 MP4。只提交介质任务时，视频完成即交付。时长、分辨率和编码等实测值由介质校验产生，可随成品交付。 |
| 元数据采集 | 根据 `source`、`seriesId` 和指定的采集范围生成整剧或分集 JSON。上游取数复用[整剧元数据](#整剧元数据)和[单集元数据](#单集元数据)记录的能力。基础资料可以在本地没有 MP4 时独立采集。 |

需要视频和资料的业务流程可以组合两个 Node 操作。调用方通过整剧下载流程取得评论和弹幕，后台采集后按独立 JSON 文件交付。两种操作可以复用已取得的分集目录。

四类上游请求按业务目的分别限速。分集基础资料就绪后立即发布，评论和弹幕由各自的队列独立采集和发布。 [四类请求队列](#上游请求限速)

新版任务按 `outputs` 执行。新建兼容单剧和分类批次在取得目录后进入同一采集执行器。历史任务和桌面式下载完成后的自动补录也通过相同的三个队列接续。

**下载与采集的上游映射**

介质下载先调用[分集目录](#分集目录)列出的请求核对目标分集，再取片源和传输文件。下表的域名和路径对应仓库适配器，实际 MP4 和 HLS 传输使用来源返回的地址。

| 来源及能力 | 上游请求 |
| --- | --- |
| 红果 OpenHongGuo 取源 | SDK `resolvePlayback(vid)`，调用 `POST https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1`，旧协议回退到同域 `POST /novel/player/video_model/v1/`。 |
| 红果 App 取源 | `POST https://reading.snssdk.com/novel/player/multi_video_model/preload/v1`，以及 `api5-normal-sinfonline{a,b,c}.fqnovel.com` 上的 `POST /reading/bookapi/video_tab/multi_video_model/v1/`、`POST /novel/player/multi_video_model/player/v1`、`POST /novel/player/video_model/v1/` 和 `POST /novel/player/multi_video_model/v1/`。具体域名与路径组合及顺序由 Worker 取源策略管理。 |
| 红果官网取源 | `POST https://hongguoduanju.com/api/video/protected/fallback-play-info` 和 `GET https://hongguoduanju.com/player/{seriesId}/{episodeId}` 等公开播放器页面。 |
| 西饭与河马取源 | 西饭从 `GET https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo` 读取指定分集的播放地址，河马从 `GET https://www.kuaikaw.cn/drama/{bookId}` 读取。 |
| 整剧和单集基础资料 | 见[整剧元数据](#整剧元数据)和[单集元数据](#单集元数据)。 |
| 红果单集评论与弹幕 | 共用 `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/{episodeId}/v1/`，评论按分页游标读取，弹幕按时间窗口读取。已有限制的官网评论预览来自 `GET https://hongguoduanju.com/player/{seriesId}/{episodeId}`。 |

红果默认按 OpenHongGuo、App、官网顺序取源。旧预加载回退继续由现有取源策略管理。调用方提交和查询任务时，服务端从任务记录返回结果。上游取数在 Worker 执行任务时发生。

#### 批次任务和分集进度

一个批次可包含多个节目。每个节目按请求范围分别保存 `media`、`metadata`、`comments` 和 `danmaku` 任务。`series_tasks` 以 `(batch_id, source, series_id, data_type)` 标识每条任务，持久化状态、进度、尝试次数、下次重试时间、错误和最近更新时间。批次级 `tasks` 由这些节目任务汇总。Media 沿用原分集下载引擎，其他三种任务分别使用同一进程内的三个异步队列。评论和弹幕共享 Discussion HTTP 配额。

`collection_work_items` 在任务键上增加 `target_scope` 和 `episode_id`。`series` 目标用于整剧基础 JSON，其分集标识为空。`episode` 目标记录分集标识，可对应 MP4、分集基础 JSON、评论或弹幕。`download_tasks` 继续保存实际的介质下载执行记录，`output_metadata` 保存采集输入和兼容摘要，`output_checkpoints` 保存各阶段断点。`base` 是 `metadata` 类型的内部阶段。迁移从既有批次、`output_metadata_work` 和实际分集执行记录建立节目任务和工作项。旧 `batch_tasks` 和 `output_metadata_work` 保留供历史核对。

规划时，已登记且通过文件身份校验的成果直接计入复用。缺失的目标创建工作项，显式刷新也可安排已有成果。工作项在发布并校验文件后登记成果和任务进度，SQLite 同一事务更新所属节目任务。重启继续未完成的工作项。只有从原任务确认的补缺才会继承原有的分页断点。

新批次完成目录规划后，三个元数据队列便可推进，介质并发占满时仍可继续规划未处理的剧目。评论和弹幕以批次中的剧目及分集标识定位，不等待基础文件或介质。已就绪的本地视频可为弹幕提供实测时长。不支持评论或弹幕的来源将对应工作项记为 `skipped`。

#### 任务状态查询

`GET /v1/download-jobs/{jobId}` 由 Python 转给 Node，读取同一份 SQLite 任务记录。响应包含原批次状态、剧目计数和每部剧的执行摘要，并新增 `tasks.media`、`tasks.metadata`、`tasks.comments` 和 `tasks.danmaku`。每项返回 `batchId`、`taskType`、`status`、`target`、`completed`、`failed`、`partial`、`pending`、`running`、`skipped`、`attempts`，等待重试时附 `retryAt`。Metadata 的目标数量包括计划中的整剧 JSON。状态包括 `pending`、`running`、`retry`、`completed`、`partial`、`failed` 和 `skipped`。兼容批次还能返回 `paused` 或 `cancelled`。

```json
{
  "jobId": "d026108d-c3a0-46ae-b427-03f330c517c2",
  "status": "running",
  "counts": {
    "totalSeries": 1,
    "completedSeries": 0,
    "seriesWithErrors": 0
  },
  "series": [
    {
      "source": "hongguo",
      "seriesId": "7609630308928867352",
      "status": "running",
      "media": {
        "status": "completed",
        "targetEpisodes": 75,
        "completedEpisodes": 75
      },
      "metadata": {
        "status": "running",
        "seriesMetadataStatus": "completed",
        "targetEpisodes": 75,
        "completedEpisodes": 20,
        "parts": {"base": {"completed": 75}, "comments": {"completed": 20, "pending": 55}, "danmaku": {"completed": 25, "pending": 50}}
      }
    }
  ]
}
```

`targetEpisodes` 是本次确认的目标集数，目录尚在核对时为 `null`。`completedEpisodes` 统计已完成交付的分集产物。介质和元数据按各自的目标统计，响应只包含本次申请的产物类型。失败或等待重试时，在对应类型里返回 `error` 和可用的 `retryAt`。 `series[].metadata.parts` 沿用旧版分剧摘要。`series[].tasks` 提供该节目的独立任务，包含 `source`、`seriesId` 和 `updatedAt`，其中 `updatedAt` 使用 Unix 毫秒时间戳。批次列表使用同样的持久化节目任务生成顶层 `tasks`。既有节目分页接口 `GET /v1/download-jobs/{jobId}/series` 也返回各节目的 `tasks`。逐集可交付文件通过[成品列表](#就绪成品列表与文件读取)查询。

对外任务契约提供提交和查询。限流等待、自动重试和重启续跑由 Node 管理，暂停、恢复和取消不纳入目标对外契约。

#### 检查与执行更新

更新分介质和元数据两层，检查与执行分开。介质检查通过[分集目录](#分集目录)读取上游清单，按 `episodeId` 对比上次确认的清单，并结合 SQLite 产物台账区分新增集、新解锁集及旧集缺失。补齐旧集的介质属于补缺。元数据检查区分新剧集缺资料、旧 JSON 未采全，以及需要刷新的整剧或分集资料。元数据取数沿用上述上游映射。查询新集时避免逐集扫描历史评论和弹幕，旧集讨论数据可按需刷新。

1. 向 `POST /v1/download-jobs/{id}/check-update` 提交可选 JSON，例如 `{"outputs":["metadata"],"refreshSeriesMetadata":true,"refreshEpisodeMetadata":false}`。省略 `outputs` 时沿用原批次的类型，两个刷新参数默认均为 `false`。显式刷新时会把已就绪的对应元数据也纳入更新计划。可用 `{"outputs":["metadata"],"metadataParts":["comments"]}` 只补未完成的评论，或者用 `metadataParts:["danmaku"]` 只补弹幕。带 `refreshEpisodeMetadata:true` 时刷新选中的部分。通过该方式重试时，服务优先复用已就绪的基础文件及可恢复的分页游标。
2. 用原 `jobId` 查询任务，等到 `preview.status` 为 `ready`。`preview.series` 按剧目返回 `newEpisodes`、`unlockedEpisodes`、介质和元数据补齐计划，以及整剧 JSON 是否需要更新。
3. 向 `POST /v1/download-jobs/{id}/apply-update` 提交 `previewId`，可传 `outputs` 限定本次执行的类型。响应返回新 `jobId`，重复确认相同范围复用该任务。Worker 入队前复核分集归属和台账。

#### 兼容批次状态与交付

新建请求返回 `202`。两个提交接口都支持 `Idempotency-Key`。相同键与相同参数返回原批次，不同参数返回 `409`。不同键会重新核对分集并复用仍有效的本地文件或既有队列任务。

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

### 成品获取

新版下载和新建分类批次都按 `<根目录>/<节目编号>/` 落盘。已存在的旧批次保留原路径续跑。Python 和 Node 的 `HG_DOWNLOAD_SERVICE_OUTPUT` 和 `HG_DOWNLOAD_SERVICE_DATA` 应分别指向同一成品根目录和同一资料目录。每部剧占用一个直接子目录，复合节目 ID 沿用现有文件名编码规则。

```text
<根目录>/<节目编号>/
  <节目编号>_metadata.json
  <集号>_<分集编号>.mp4
  <集号>_<分集编号>_metadata.json
  <集号>_<分集编号>_comments.json
  <集号>_<分集编号>_danmaku.json
```

Node 负责生成、校验并发布 MP4 和元数据 JSON。服务端鉴权后，按 `source` 和 `seriesId` 直接查询 SQLite 台账中状态为就绪的记录，生成该剧的成品列表。调用方取某个文件时，服务端才从固定根目录打开并读取对应文件。评论和弹幕分别读取各自的 JSON。查询无须经过 Node 或按批次查找文件。

#### 就绪成品列表与文件读取

| 方法与路径 | 参数与返回 |
| --- | --- |
| `GET /v1/artifacts` | 必传 `source` 和字符串 `seriesId`。返回整剧元数据就绪状态，以及按集号排列的分集和各类产物就绪状态。 |
| `GET /v1/artifacts/file` | 必传字符串 `seriesId` 和 `type`，分集产物还要传字符串 `episodeId`。每次返回一个已就绪文件。 |

文件读取按完整 `seriesId` 识别来源，再按剧目和分集归属查 SQLite。参数使用以下组合。

| 所需文件 | `type` | `episodeId` | 响应类型 |
| --- | --- | --- | --- |
| 单集视频 | `media` | 必传 | `video/mp4` |
| 单集基础信息 | `metadata` | 必传 | `application/json` |
| 单集评论 | `comments` | 必传 | `application/json` |
| 单集弹幕 | `danmaku` | 必传 | `application/json` |
| 整剧元数据 | `metadata` | 省略 | `application/json` |

例如 `GET /v1/artifacts/file?seriesId=7609630308928867352&episodeId=7609630308928867353&type=media` 返回第 1 集的 MP4。接口鉴权后核对产物已登记为就绪且仍可读，再直接返回原始文件。文件缺失、已下架、未就绪或分集不属于所传剧目时返回 HTTP 404。参数无效时返回 HTTP 400。

下面是 `GET /v1/artifacts?source=hongguo&seriesId=7609630308928867352` 的示例。整剧 JSON 和第 1 集的 MP4、基础资料和评论已就绪，第 2 集只有视频已就绪。

```json
{
  "source": "hongguo",
  "seriesId": "7609630308928867352",
  "seriesMetadataReady": true,
  "seriesCollectedAt": {"metadata": "2026-12-15T08:10:00Z"},
  "episodes": [
    {
      "index": 1,
      "episodeId": "7609630308928867353",
      "mediaReady": true,
      "metadataReady": true,
      "commentsReady": true,
      "danmakuReady": false,
      "collectedAt": {
        "media": "2026-12-15T08:00:00Z", "metadata": "2026-12-15T08:12:00Z",
        "comments": "2026-12-15T08:15:00Z", "danmaku": null
      }
    },
    {
      "index": 2,
      "episodeId": "7609630308928867354",
      "mediaReady": true,
      "metadataReady": false,
      "commentsReady": false,
      "danmakuReady": false,
      "collectedAt": {"media": "2026-12-15T08:03:00Z", "metadata": null, "comments": null, "danmaku": null}
    }
  ]
}
```

时间来自 `artifacts.collected_at`，使用 UTC ISO 8601。成功生成并登记时写入，复用保留原值，重新发布成功后更新时间。时间未知的历史成品及未就绪产物返回 `null`。

只有至少一项成品就绪的分集才进入 `episodes`。有效的来源与剧目 ID 暂无就绪成品时，返回 HTTP 200，`seriesMetadataReady` 为 `false`，`episodes` 为空数组。两个入口均由 Python 服务端处理，供内网调用。这两个接口不设置 QPS 限制，文件读取暂按单文件交付。

#### SQLite 本地产物台账与任务记录

SQLite 同时维护任务记录和固定成品根目录的 `artifacts` 台账。任务记录按每次提交保存执行结果。`artifacts` 按来源、节目、分集和类型保存相对路径、文件身份和当前可用状态。`kind` 区分介质、基础信息、评论和弹幕。历史成果通过[一次性迁移](#历史合并元数据迁移)补登记。Worker 会在新成果发布时更新台账。

每件产物校验并发布到最终路径后，Node 在同一个 SQLite 事务中更新本次任务的完成进度和本地产物台账的就绪状态。最后一件必交产物就绪时，同步确认整剧任务完成。文件已落盘但事务未提交时，重启恢复先核对文件，再补提交两份记录。成品列表和读取接口都核对台账中的文件身份。目标文件缺失或发生变化时不会列为就绪，Worker 在下次核对该目标时将失效记录标记为 `invalid`，后续采集可重新登记。历史批次结果仍反映当时的执行结果。

删除时，先在 SQLite 将对应产物标记为删除中，使其退出就绪列表，再删磁盘上的文件。删除成功后将产物标记为已删除或移出当前库存。删除未完成时保留待处理记录和路径，便于重启后继续。历次下载结果仍按各自的任务记录查询。

成品目录由服务统一维护，新增、替换、移动和删除都需同步写入产物台账。文件读取时以台账的就绪状态为前提，并确认该文件仍可读。

已登记且仍是同一文件对象的损坏 JSON 可通过新任务或补采修复。文件缺失时可重新生成。归属冲突、文件被替换或原文件在采集期间发生变化时保留原文件并报告错误。新 JSON 在目标目录内原子发布，Worker 在重启时可依据持久化发布凭据接续登记。

#### 分集元数据就绪判定

基础文件保留原有分集标识、集号、标题、`public` 和可用的 `media` 字段。评论及弹幕文件保留原有分区字段，外层含 `kind`、`schema_version`、`source`、`series_id`、`episode_id`、`index` 和 `fetched_at`，内容分别位于 `comments` 和 `danmaku`。整剧 JSON 结构沿用原版。

基础文件成功写出后独立登记，调用方可立即读取。评论和弹幕分别保存自己的完成状态和分页断点，某一项失败时其余队列继续执行。分集基础信息与讨论采集共用任务规划提供的 ID。

- 评论以遍历到上游明确的末页为完成依据。弹幕通过上游明确的末页或已验证视频的完整时间轴判断。没有视频时可以按游标采集，只有已确认末页才能登记弹幕就绪。缺游标、游标停滞、预览或截断均保留为未完成。
- 当前只有红果支持完整的分集评论和弹幕。西饭和河马仍可生成整剧和分集基础 JSON，讨论部分报告来源未接入。

三类文件按各自的 `artifacts.kind` 查找。含有评论或弹幕区块的合并文件需要在升级前执行[一次性迁移](#历史合并元数据迁移)。

#### 历史合并元数据迁移

在当前仓库根目录运行，使用部署中的同一资料目录和成品目录。Node.js 版本与 Worker 一致。预览以只读方式检查文件和 SQLite，建议在停写后再执行一次预览，以获得正式迁移前的一致快照。

```bash
node scripts/migrations/split-legacy-metadata.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos --dry-run
```

正式执行前停止使用该资料目录的 Worker 和手动补采脚本。迁移会持有与 Worker 相同的实例锁。SQLite 可在停写后备份。

```bash
node scripts/migrations/split-legacy-metadata.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos
```

| 历史文件 | 迁移结果 |
| --- | --- |
| `<剧目ID>_metadata.json` 或 `series.metadata.json` | 整剧基础 JSON 沿用原路径，台账的 `episode_id` 为空字符串。 |
| `<集号>_<分集ID>_metadata.json` | 基础 JSON 沿用原名。同目录按现有后缀写 `_comments.json` 和 `_danmaku.json`。 |
| `<原视频名>.metadata.json` | 基础 JSON 沿用原名。同目录按原命名写 `.comments.json` 和 `.danmaku.json`。 |

脚本还核对既有 SQLite 下载记录中已完成且尚未登记的视频。通过路径、文件身份和挂载校验的视频会补登记，采集时间保持未知。合并原件按原相对路径归档在成品根目录的 `.metadata-migration-backup/`，保留原始字节。只迁移已有内容。符合现有完整性要求的评论和弹幕登记为 `ready`，已有部分内容登记为 `partial` 并可继续补采。已下架的成果不会恢复。采集时间优先使用对应区段的 `fetched_at`，随后使用可信的文件级时间，未知时间写入 `NULL`。

脚本逐文件原子发布，并在同一个 SQLite 事务内按 `(source, series_id, episode_id, kind)` 更新路径、大小、文件身份、状态和时间。每份文件都会核对 JSON 与台账。标准输出提供 `combined`、`media`、`seriesMetadata`、`episodeMetadata`、`comments`、`danmaku`、`artifacts`、`skipped` 和 `failed` 计数。存在失败时退出码为 1，标准错误逐条包含文件和原因。预览中的计数表示预计变更。

若中断发生在文件发布后、SQLite 提交前，直接重跑同一命令。脚本从归档核对已发布的文件并补登记。只有评论或弹幕的合并文件在移走后中断时，重跑会核对迁出的原件，并将指向旧路径的基础元数据记录标记为 `deleted`。遇到归属冲突、已有不同内容的目标或不安全路径时，保留原件和目标，核实文件及台账后再重跑。失败归零后启动服务，可用 `GET /v1/artifacts` 和 `GET /v1/artifacts/file` 查看迁移后的就绪成果。

#### 兼容批次的成品与采集

旧采集流程允许把达到策略上限的部分结果计为已处理。其成品入口 `GET /v1/download-jobs/{id}/files/{fileId}` 仍由 Python 转发给 Node Worker 核对并返回 MP4。

旧批次的成品目录可能为 `<下载目录>/<来源>/<分类>/<题材>/<节目编号>/`，无题材时省略该层。旧目录可继续复用及读取，已有成品保留原路径及相应的 JSON 文件名。集号不补零。西饭和河马的复合编号在路径中做兼容编码，超长编号保留前缀并追加哈希。

整剧文件包含剧名、简介、封面 URL、题材、更新状态和分集目录。红果文件另外保存官网已提供的演员资料、热度、榜单、备案号、季分组、官网可播集数、公开时间、评分及评分人数、点赞数、收藏数和公开剧评。分集基础文件含可用的媒体实测值和公开计数，评论和弹幕保存到独立文件。

弹幕包含播放时间、文本、颜色、位置，以及来源提供的弹幕 ID、发布时间、点赞数和回复数。`received_count` 为本轮接口返回条数，`captured_count` 与兼容字段 `total` 为累计保存条数，`source_total` 未获知时为 `null`。`stop_reason` 记录最后一次采集如何结束，`timeline_end` 表示已扫到本地视频的时间轴末尾。剧评的 `limited` 表示公开预览，弹幕的 `partial` 或 `truncated` 表示采集未结束或触发本地护栏。每轮弹幕采集最多 40 页或 3,000 条，连续空页在来源明确还有下一页且游标前进时仍会继续。

旧版下载完成后的自动补录在已校验视频旁继续生成资料。基础、评论和弹幕由同一个执行器的不同队列推进。历史分集进度和旧批次的 `metadataCounts` 继续可查。

SQLite 保留每次提交的交付记录和正在处理的任务。启动时仅恢复已登记的待采或待重试元数据。补采时视频已经移除、变更或位于当前输出目录之外的条目记为 `skipped`，`metadataSkipReason` 分别为 `video_missing`、`video_changed`、`outside_output`，原视频交付记录保留。用户可以在交付后自行移动或删除文件。新批次按本次输出目录和分集 ID 查重，已有可校验视频的分集只补缺少的 JSON，缺视频的分集由该次提交安排下载。

来源缺项 `unavailable` 和达到采集策略上限可作为已处理。临时读取或写入失败按 30 秒、2 分钟、5 分钟退避重试，耗尽后在详情中显示失败，可以从原批次手动重试。新版采集保留分页检查点。兼容弹幕补录沿用旧版单次采样边界，并合并已保存的内容。已写好的 JSON 会在重复执行时重新核对并复用。单集评论和弹幕阶段在标记完成前核对节目级 JSON。文件缺失或无法解析时回到基础阶段补写，已采集的分集资料可继续复用。

红果分集 JSON 的 `public.like_count` 和 `public.comment_count` 来自 `video_detail` 返回的分集列表，`public.source` 记为 `video_detail`。同剧各集共用短期缓存，按剧目 ID、分集 ID 和已知集序核对归属。缺少单个计数时该字段为 `null`，两个计数均缺失时标记为 `unavailable`。服务重启或手动补采时会尝试更新旧的官网分集数据。

分集评论每次通过单集评论接口最多采集 5 页，每页请求 20 条，遇到末页或游标停止变化时提前结束。评论的 `total` 是上游报告数，`captured_count` 是去重后实际保存数。页数达到上限且仍有更多评论时，记录 `limited: true` 和 `stop_reason: page_limit`。补采中途失败时，已保存的官方评论和本轮取得的官方评论合并去重。没有可用的官方评论时可使用官网预览。公开数据请求失败时，JSON 中会记录 `code`，以及可用的 `stage`、`http_status` 或 `network_failure`。服务重启后可以重试此前读取失败的公开资料，已经校验的视频和已采集的弹幕可继续复用。

### 手动刷新已下载视频的元数据

在项目根目录设置 `SERIES_ID` 后，运行 `node src/native/refresh-metadata.js --series-id="$SERIES_ID" --dry-run` 预览，正式补录移除 `--dry-run`。命令只处理指定短剧，从本机 SQLite 查找下载记录。已在台账登记为就绪的 JSON 通过 API 检查和执行更新。 [接口测试用法](#交互式接口测试)

使用服务的 `HG_DOWNLOAD_SERVICE_DATA` 和 `HG_DOWNLOAD_SERVICE_OUTPUT` 环境变量，也可显式传 `--data-dir` 和 `--output-dir`。默认使用项目下的 `state/` 和 `downloads/`。运行时要求 Node.js 24+ 和 FFprobe。使用一键安装时可将 `setup.sh --install-only` 打印的工具目录加入 PATH。

正式补录前停止使用同一资料目录的 Worker，保证只有一个进程写入元数据。预览只核对本地记录和文件，可在 Worker 运行时执行。正式补录复用 [红果请求限速](#上游请求限速) 和同一 SQLite 的 `429` 冷却。若部署使用自定义速率，从设置了相同限速变量的终端运行补录。脚本逐集打印进度，并更新 SQLite 分集任务的元数据状态。来源暂不可用时保留先前已成功取得的资料，弹幕与已存记录合并。统计单独显示限流延期、来源受限、部分采集、读取错误和写入失败。遇到冷却可按提示时间重新补录。

分集下载、处理和校验完成后，先保存在本地下载目录，再写入 SQLite 完成记录。`python_service.open_completed_video()` 使用批次 ID 和分集 `fileId` 对应的路由打开已校验成品流。后续可由上传任务复用此入口，将成品流写入 OBS，并把上传结果单独记录。

## 验收

- Windows 验证了红果、西饭、河马的搜索和目录接口，以及分类续扫、批次幂等、共用分集、失败重试和缺集补全。
- 隔离测试覆盖写入中、发布前和发布后强制退出。重启后可以读取已校验文件，旧版截断文件会标为失败。
- 精简入口后，在 Windows 通过 Python API 搜索并随机下载《春山不眠》第 1 集。暂停、重启恢复、成品读取和完整静音解码均通过。
- 一键脚本通过 Git Bash 模拟测试，覆盖旧系统拦截、架构判断、校验失败、重复安装和前台进程启停。已从发布方分别下载并核对三个 x86_64 发布包的 SHA-256 和可执行文件路径。
- 在 Windows 隔离目录下载《将门有朵刺骨花》第 1 集，验证了视频交付、旧版元数据升级和按实际视频时长停止弹幕分页。
- Windows 隔离测试验证了 Python 菜单在 HTTP 服务不可达时也能补录指定剧目，视频和下载数据库内容保持一致。
- 最近一次 Node 完整回归 372 项通过，4 项因 Windows 文件系统限制跳过。Python 回归 5 项通过。目标 Linux 的 systemd 启动、网络和媒体工具仍待部署验收。
