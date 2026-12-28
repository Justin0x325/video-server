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

## 红果视频取源

默认依次尝试 OpenHongGuo、App 和官网公开片源。官网专用分集标识仅走官网。指定清晰度且不允许降级时，不使用官网低清片源。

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

## 接口

Python 服务默认监听 `127.0.0.1:8080`。请求使用 `Authorization: Bearer <HG_PYTHON_SERVICE_TOKEN>`，提交任务可以附带 `Idempotency-Key`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/v1/health` | Worker、队列、限流配额和冷却状态。 |
| GET | `/v1/search` | 按关键词搜索节目。 |
| GET | `/v1/categories` | 查询分类、题材和分页节目列表。 |
| GET | `/v1/rankings` | 红果榜单列表或一个榜单的前 100 个节目。 |
| GET | `/v1/series` | 节目基础元数据与分集目录。 |
| GET | `/v1/episode` | 一个分集的基础元数据。 |
| POST | `/v1/download-jobs` | 为指定节目补齐缺失成果。 |
| GET | `/v1/download-jobs` | 分页查询批次列表。 |
| GET | `/v1/download-jobs/{batchId}` | 分页查询批次中每部节目的进度。 |
| POST | `/v1/update-jobs` | 为指定节目更新所选成果。 |
| GET | `/v1/artifacts` | 查询节目的就绪成果。 |
| GET | `/v1/artifacts/file` | 读取一个就绪文件。 |

节目、分集和批次 ID 均为字符串。接口时间使用 ISO 8601 UTC。查询成功返回 HTTP 200，新批次受理返回 202，幂等复用返回 200。错误响应包含 `code` 和 `message`。参数错误返回 400，找不到批次、接口或就绪文件返回 404，幂等键冲突返回 409，上游限流返回 429 及 `Retry-After`，详情来源未启用或不支持时返回 501，已支持的上游请求失败或数据不完整时返回 502。

### 内容发现

- 搜索传 `source`、`q` 和可选的 `limit`。默认 100，上限 100。参数 `source` 可取 `hongguo`、`xifan`、`hema`，省略时使用红果。
- 红果搜索默认依次尝试 OpenHongGuo 综合、OpenHongGuo 剧集、Native App、官网。每个页签独立翻页，按节目 ID 去重并保留首次出现的顺序。一个渠道完整返回空列表时继续下一渠道，取得非空结果即返回，不合并渠道。全部正常返回空列表才判定无结果。若有渠道请求失败且其余渠道均为空，返回错误。限流、拒绝访问及部分结果沿用原处理规则。
- 分类先传 `source` 查询列表。浏览时加 `category` 和可选的 `page`，默认第 1 页。红果分类为 `real-drama`、`comic-drama`、`ai-drama`，可用返回的 `genres` 继续传 `genre` 筛选。西饭和河马使用来源返回的分类编号。
- 榜单省略 `ranking` 可查询可用榜单。指定 `hot-drama`、`hot-real-drama`、`hot-comic-drama` 或 `hot-ai-drama` 返回对应的前 100 个节目。
- 搜索、分类浏览和榜单使用 `results`，每条提供 `source`、`seriesId`、`title` 和 `total`。榜单另带 `rank`。字段缺失时沿用当前来源的数据范围。分类分页通过 `hasMore` 和 `nextPage` 判断。
- `/v1/series?source=hongguo&seriesId=123456` 返回与整剧基础 JSON 同结构的文档，其中 `episodes` 包含字符串 `episode_id`。`total_episodes`、`listed_episodes`、`downloadable_episodes`、`locked_episodes` 分别表示总集数、目录中列出的集数、可下载集数和锁定集数。红果详情页返回 301、302、303、307 或 308 时，仅接受官网同源、同节目 ID 的播放页跳转，最多一次，不转发查询参数。详情页缺少路由数据或返回 HTTP 404 时尝试同剧官网播放器页，必要时从已验证目录选择同剧分集的播放器页。返回前仍校验节目身份及分集完整性。查询分集时向 `/v1/episode` 传同一 `source`、`seriesId` 和 `episodeId`。
- 单集基础 JSON 与 `/v1/episode` 的文档字段一致，包括 `kind`、`schema_version`、`source`、`series_id`、`episode_id`、`index`、`title`、`locked`、`public` 和 `fetched_at`。红果数字分集优先复用 OpenHongGuo 目录，命中时 `public.source` 为 `openhongguo`，`digg_count` 映射到 `public.like_count`，`comment_count` 映射到 `public.comment_count`。缺失的计数为 `null`。两项都缺失时尝试核验官网播放器页，成功时 `public.source` 为 `web`。两边都没有统计时不登记为可用。官网播放器标识仍从官网读取。
- 单集基础采集不需要 MP4。新生成的文件不含 `video`、`quality`、`source_provider` 和 `media`。旧文件仍可复用，提交 `/v1/update-jobs` 选择 `metadata` 后按新格式刷新。评论和弹幕仍独立存储。
- 红果官网可能返回 `v1_…` 等公开分集标识。调用方应原样传递，保留大小写。此类分集通过官网播放器页核对归属并获取可用的分集统计，媒体仅使用官网公开来源。完整评论及弹幕需要数字分集 ID，仅有官网标识时相应工作项为 `skipped`，不登记空成果。不能按集号猜测两种标识的对应关系。
- OpenHongguo 的分集目录和播放解析共享 60 秒匿名受限冷却。冷却期间跳过该来源，保留其他已启用来源的正常处理。
- 实时详情与异步采集复用基础元数据模型。实时详情直接返回文档，搜索与单纯核对目录走发现查询。西饭和河马的分集目录用于采集节目基础信息时，同一次请求进入 Metadata 队列并供任务规划复用。分集目录足以返回其他来源的基础字段时，`public.status` 为 `unavailable`，并附来源能力标记。

**红果节目关联信息**

实时 `/v1/series` 和整剧 `_metadata.json` 共用以下顶层字段。分集 JSON 不变，不会自动采集关联作品。

- `novel` 复用 OpenHongguo 目录及系列查询中的原著信息，不另发请求。只公开关联书号时提供字符串 `book_id`，上游有详情时可含 `title`、`short_title`、`status`（0 完结、1 连载、3 今日更新）、`tags`、`reads`、`cover_url` 和 `show_at_episode`。同一书号可保留已有字段，书号变化时不沿用旧书资料。
- `recommendations.items` 保留官网「相关作品」的顺序。首屏或后续页明确返回 `hasMoreRelatedDramas=true` 时，携带所有已取节目 ID 调用同源 `/api/detail/related-works`。最多读 10 页（含首屏），请求 URL 上限 8192 字符。只有有效列表明确返回结束才跳过 SDK 推荐，包括明确为空的列表。缺少结束标记、重复页、异常或达到保护上限时，优先保留官网已取得的作品，再用历史和 SDK 补充。按节目字符串 `id` 去重，排除本剧、「猜你喜欢」和「更多好剧」。
- `related_works.seasons` 保存官方系列与合集的节目卡片，包含本剧。按字符串 `series_id` 去重，先保留系列顺序，再追加合集独有作品。缺失属性由合集补充，零值保留。列表必须包含本剧，合集编号必须与查询目标一致。不按标题推测系列关系。组装完毕后，从 `recommendations.items` 中移除 `id` 与官方列表 `series_id` 相同的作品。其余推荐保持原顺序，全部重复时返回空数组。
- 不同官方分组有各自编号时，`related_works.groups` 分别保存系列与合集的编号、名称、简介、封面、季数和 `members`。成员只引用 `series_id` 和本组的 `index`，从 `related_works.seasons` 取节目详情。此时顶层 `season_count` 是去重后的节目数，季序按各分组读取。单组时沿用原字段，若声明季数大于列表长度，不应视为采全。
- **兼容变更**：新生成的 `/v1/series` 响应和整剧 JSON 不再提供顶层 `album`。旧文件可以原样读取。原来读取 `album.seasons` 的调用方应改读 `related_works.seasons`，同时兼容旧文件中的独立 `album`。更新会合并已验证的历史关系，不需要重新下载视频。

上述请求使用 Metadata 配额。系列查询使用 `/novel/player/video_detail/v1/` 和 `/reading/bookapi/plan/v1/`，推荐以不同参数请求同一 plan 路径，合集使用 `/novel/player/album_detail/v1/`。各部分独立获取，缺失时为 `null`。刷新时未取到的部分保留旧值，已知合集 ID 变化时不沿用原合集及其系列。已有完整文件按下载补缺策略复用，需补齐这些字段时提交 `/v1/update-jobs` 并选择 `["metadata"]`，默认同时刷新该剧的分集基础信息。只刷新节目时指定 `metadataScope: "series"`。

### 红果来源优先级

默认顺序由 [source-order.js](../src/native/source-order.js) 管理。每种能力只调用已接入的渠道。切换来源时从首屏开始，已取得部分分页结果的搜索沿用原渠道并返回部分结果标记。

| 能力 | 默认顺序 | 约束 |
| --- | --- | --- |
| 搜索 | OpenHongGuo 综合 → 剧集 → Native App → 官网 | 兼容已有的 App 优先搜索设置。匿名受限时跳过其他 App 路径，仅在允许回退时查询官网。Native App 可解析多节目卡片、系列剧和其他版本。 |
| 真人剧、漫剧、AI 剧分类 | OpenHongGuo → Native App → 官网 | SDK 和 App 题材用 cate-数字，优先使用接口返回的题材编号。旧官网题材链接仍走官网。 |
| 榜单 | 官网 | 保留官网顺序，每榜最多 100 部。 |
| 分集目录 | OpenHongGuo listEpisodes → getSeriesBatch → Native App 预加载目录 → 官网 | 单剧目录要求完整页、集号连续、节目归属和总数一致。目录不全时尝试批量详情。身份冲突、限流及明确拒绝不触发同类请求。官网预览不能充当完整目录。 |
| 节目资料 | 合并已验证目录和官网详情 | 标题、简介优先目录，封面依次取 SDK、官网、App。官网补充演员、评分、热度、收藏和节目评论预览。SDK 可补充播放数、原著、季和合集。整剧完成仍要求有效官网资料。 |
| 相关作品 | 官网 → OpenHongGuo | 官网完整时使用官网顺序，部分响应保留已核实的旧作品。 |
| 分集统计 | OpenHongGuo → 官网 | 官网专用标识仅走官网。身份不匹配时停止。 |
| 单集评论 | Native App | 独立分页，保留节目基础资料中的评论预览。 |
| 弹幕 | OpenHongGuo → Native App | 首窗可回退，续采复用同一来源的游标和时间位置。旧断点仍走 App。 |
| 播放 | OpenHongGuo → Native App → 官网 | 保留既有播放设置、清晰度限制和官网专用标识规则。 |

分类查询从第一页开始，按 nextPage 顺序读取。交互查询的游标在 Worker 内缓存两分钟，失效后从第一页重新查询。分类批次的来源、游标和题材随扫描进度保存。无游标的旧批次仍按官网页码续扫。题材编号不能在两个编号体系间直接转换。

弹幕的 source_total 是上游声明值，captured_count 是实际保留的条数。上游可能仅返回部分可见内容。source_end 表示已读到该来源最后一页，不保证两项相等。SDK 的弹幕列表请求进入 Discussion，前置查询不占该队列配额。

**下载与采集的上游映射**

介质下载先调用分集目录请求核对目标分集，再取片源和传输文件。下表的域名和路径对应仓库适配器，实际 MP4 和 HLS 传输使用来源返回的地址。

| 来源及能力 | 上游请求 |
| --- | --- |
| 红果 OpenHongGuo 取源 | SDK `resolvePlayback(vid)`，调用 `POST https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1`，旧协议回退到同域 `POST /novel/player/video_model/v1/`。 |
| 红果 App 取源 | `POST https://reading.snssdk.com/novel/player/multi_video_model/preload/v1`，以及 `api5-normal-sinfonline{a,b,c}.fqnovel.com` 上的 `POST /reading/bookapi/video_tab/multi_video_model/v1/`、`POST /novel/player/multi_video_model/player/v1`、`POST /novel/player/video_model/v1/` 和 `POST /novel/player/multi_video_model/v1/`。具体域名与路径组合及顺序由 Worker 取源策略管理。 |
| 红果官网取源 | `POST https://hongguoduanju.com/api/video/protected/fallback-play-info` 和 `GET https://hongguoduanju.com/player/{seriesId}/{episodeId}` 等公开播放器页面。 |
| 西饭与河马取源 | 西饭从 `GET https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo` 读取指定分集的播放地址，河马从 `GET https://www.kuaikaw.cn/drama/{bookId}` 读取。 |
| 整剧和单集基础资料 | 红果使用 SDK listEpisodes、getSeriesBatch、App 预加载目录和官网详情或播放器页。整剧关联信息可在同一次请求内复用 listEpisodes 的详情响应。西饭与河马复用来源剧目详情。 |
| 红果单集评论与弹幕 | 弹幕优先使用 SDK listDanmaku。Native App 评论和弹幕共用 `POST https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/{episodeId}/v1/`，评论按分页游标读取，弹幕按时间窗口读取。已有限制的官网评论预览来自 `GET https://hongguoduanju.com/player/{seriesId}/{episodeId}`。 |

红果默认按 OpenHongGuo、App、官网顺序取源。旧预加载回退继续由现有取源策略管理。调用方提交和查询任务时，服务端从任务记录返回结果。上游取数在 Worker 执行任务时发生。

### 下载和更新

两种提交的请求体相同，同一批次可以包含不同来源：

```json
{
  "items": [
    {"source": "hongguo", "seriesId": "123456", "types": ["media", "metadata"], "metadataScope": "series"},
    {"source": "xifan", "seriesId": "xifan:source:series", "types": ["metadata"], "metadataScope": "episodes"},
    {"source": "hongguo", "seriesId": "789012", "types": ["comments", "danmaku"]}
  ]
}
```

仅当该条目的 `types` 包含 `metadata` 时，才可指定 `metadataScope`。下载与更新使用相同的范围规则。假设目录有 N 个可用分集（不含锁定集），批次详情按下表计算 `tasks.metadata.total`。

| `metadataScope` | 采集的基础 JSON | 目标数 |
| --- | --- | --- |
| `series` | 仅节目，节目 JSON 仍包含分集目录 | 1 |
| `episodes` | 仅全部可用分集 | N |
| `both` 或省略 | 节目及全部可用分集 | N + 1 |

该字段不改变视频、评论、弹幕的采集范围。请求不能指定单集 ID。取值无效或未选择 `metadata` 却指定范围时返回 400。

每批接受 1 至 500 个节目条目，按 `source` 和 `seriesId` 合并重复条目并取类型及元数据范围的并集。仅选择其他类型的条目不扩大元数据范围。`series` 和 `episodes` 合并等同于 `both`。幂等判断包含操作和规范化后的节目、类型、范围。旧请求与显式选择 `both` 等价。相同键更改操作或所选内容会返回 409。受理响应包含 `batchId`、`operation` 和 `reused`，`Location` 指向批次详情。

普通下载以相同输出根目录、来源、节目最近一次成功取得的目录为准。首次没有目录时从来源获取。需要发现新增分集时提交更新任务，更新会重新获取目录。目录获取失败会体现在对应节目的任务状态中。

下载复用完整成果并计入完成数。更新的 `media` 目标是新增或缺失的视频，已就绪的视频不计入更新目标。更新的 `metadata`、`comments`、`danmaku` 会重新采集所选类型的全部目标。结果完整并安全发布后，成果时间才改变。评论和弹幕刷新沿用同一次执行的分页断点。下载补缺可复用之前的部分采集数据。刷新失败时保留原有可用成果与采集时间。若文件已替换但 SQLite 提交失败，Worker 会恢复旧文件并重试登记；进程中断后，Worker 根据发布凭据校验并登记已发布的文件。当前仅红果提供评论和弹幕，其他来源的这些类型按 `skipped` 处理。

### 跨批次共享和恢复

同一输出根目录下，来源、节目、资源类型和目标分集身份（分集 ID 与集序）相同的工作可以共用一次执行。节目基础元数据单独判断。视频还要匹配清晰度策略。更新即使已有 JSON 也会创建工作项，遇到同一目标正在排队、执行或等待重试时会加入该次执行。各批次共享重试、成功及最终失败。已结束的执行不会接收新工作项。

SQLite 保存等待任务和重试时间。Worker 按可用并发数领取，重启后先核对发布凭据，再恢复未完成的工作。视频分段安排，沿用原有的批次进度和容量限制。成功复用的目标只计入节目任务的完成数，不生成待采集工作项。批次历史不会因后续更新或补缺而改写。

### 批次进度

零目标及全部跳过的任务返回 `skipped`。全部目标完成返回 `completed`。批次或任务结束时，有部分完整成果返回 `partial`；存在失败但本批次没有完整成果时返回 `failed`。内部部分采集数据保留供续采，终态未采全的工作项计入失败数。

列表和详情都接受 `offset` 与 `limit`，默认 0 和 20，上限 100。列表返回 `jobs` 和 `nextOffset`，每个批次仅返回摘要。详情包含同一份摘要和分页的 `items`，每个节目提供 `status` 及本次申请的 `tasks`。六项节目状态计数覆盖整个批次，合计等于 `seriesTotal`。零目标跳过不影响其他目标的完成判定。`nextOffset` 为 `null` 表示到末页。

```json
{
  "batchId": "e7e8674b-83dc-4748-99ee-919a0ef141d7",
  "operation": "download",
  "status": "running",
  "createdAt": "2026-12-15T13:00:00.000Z",
  "updatedAt": "2026-12-15T13:03:00.000Z",
  "finishedAt": null,
  "seriesTotal": 1,
  "seriesCompleted": 0,
  "seriesFailed": 0,
  "seriesPartial": 0,
  "seriesRunning": 1,
  "seriesPending": 0,
  "seriesSkipped": 0,
  "items": [
    {
      "source": "hongguo",
      "seriesId": "123456",
      "status": "running",
      "tasks": {
        "media": {"status": "running", "total": 80, "completed": 60, "failed": 0, "skipped": 0}
      }
    }
  ],
  "nextOffset": null
}
```

状态取值为 `pending`、`running`、`completed`、`partial`、`failed`、`skipped`。节目任务开始后，分集切换和等待自动重试期间均显示为 `running`。基础元数据总数按所选范围计算。批次状态和完成数来自 SQLite 持久化的节目级任务，后续文件修改或删除不回写历史进度。逐集成果使用成果接口查询。

批次详情的 `items[].tasks` 中，有当前错误的类型附带 `errors`。每个错误码的 `count` 统计当前受影响的目标数，同一目标多次重试计一次。目录准备失败按一次节目级错误记录。`retryAt` 为该组最早的计划重试时间，组内都没有计划重试时为 `null`。计数包含自动重试中的目标，`failed` 仅统计终态失败目标。正常分页续采和跳过不产生错误。目标重新执行或完成后移除对应错误。历史任务可能只有 `message`。

```json
{
  "status": "running",
  "total": 80,
  "completed": 50,
  "failed": 5,
  "skipped": 0,
  "errors": [
    {"code": "UPSTREAM_INVALID_DATA", "count": 5, "retryAt": null},
    {"code": "UPSTREAM_RATE_LIMITED", "count": 10, "retryAt": "2026-12-15T10:30:00Z"}
  ]
}
```

常见错误包括上游限流 `UPSTREAM_RATE_LIMITED`、上游数据异常 `UPSTREAM_INVALID_DATA`、超时 `UPSTREAM_TIMEOUT`、请求失败 `UPSTREAM_REQUEST_FAILED`、来源不可用 `SOURCE_UNAVAILABLE`、目录失败 `DIRECTORY_FAILED`、目标变化 `TARGET_CHANGED`、文件冲突 `FILE_CONFLICT`、存储异常 `STORAGE_ERROR`、成果校验失败 `ARTIFACT_INVALID` 和采集不完整 `INCOMPLETE_CAPTURE`。缺少具体原因时使用 `COLLECTION_FAILED`。

### 成果

`GET /v1/artifacts?source=hongguo&seriesId=123456` 返回节目级 `metadata` 和 `episodes`。每集包含 `episodeId`、`index` 以及 `media`、`metadata`、`comments`、`danmaku` 四个状态对象，每个对象均有 `available` 和 `collectedAt`。列表只查询 SQLite，`available` 反映台账中的 `ready` 状态。至少有一种就绪成果的分集才会列出。部分采集、无效和已删除成果视为不可用，未知采集时间返回 `null`。

`GET /v1/artifacts/file?source=hongguo&seriesId=123456&episodeId=123457&type=media` 返回单集 MP4。其他三类返回各自的 JSON。整剧 `metadata` 省略 `episodeId`。Python 直接从 SQLite 和文件读取成果，只交付 ready 成果，核对安全路径、普通文件类型、大小、设备号、inode 和修改时间后流式返回。JSON 业务完整性由 Node 在登记前校验，Python 下载时不再解析文件内容。历史合并文件须在启动服务前完成迁移。系统外删除或修改文件后，台账核对前列表可能仍显示可用，文件接口校验失败时返回 404。

Python 服务通过标准错误输出 JSON 格式的请求异常日志，包含 UTC 时间、方法、接口、状态码和原因。成果文件查询失败时记录通过格式检查的来源、节目 ID、分集 ID 和类型。相同的 404 可通过 `reason` 区分未就绪（`artifact_not_ready`）、文件缺失（`file_missing`）、身份变化（`identity_mismatch`）和权限不足（`permission_denied`）。不记录完整 URL、鉴权头、请求体或文件内容。

已就绪 JSON 在刷新提交前继续读取已校验的旧版。SQLite 提交后读取新版，采集时间随之更新。Worker 异常退出后按发布凭据恢复，并清理已提交的临时备份。

### 调用脚本

```bash
python3 scripts/test_api.py
python3 scripts/test_api.py --endpoint series --query source=hongguo --query seriesId=123456
python3 scripts/test_api.py --endpoint update-job --body '{"items":[{"source":"hongguo","seriesId":"123456","types":["metadata"]}]}'
python3 scripts/download_hot_rankings.py --output-dir /srv/hongguo/videos
```

榜单脚本通过同一套接口读取四个榜各自的前 100 个节目，再提交批次。它在输出目录的 `.hongguo-rank-state/` 保存本轮节目清单和幂等键。中断后用同一目录重启，可接续已有批次。

## 历史合并元数据迁移

在仓库根目录用与 Worker 相同的 Node.js 版本运行。以下以 `/srv/hongguo/state` 和 `/srv/hongguo/videos` 为例。正式执行前停止使用该资料目录的 Worker 和手动补采脚本，并备份 SQLite。两个脚本正式执行时都持有 Worker 的实例锁。

```bash
node scripts/migrations/split-legacy-metadata.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos --dry-run
node scripts/migrations/split-legacy-metadata.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos
```

| 历史文件 | 迁移结果 |
| --- | --- |
| `<剧目ID>_metadata.json` 或 `series.metadata.json` | 同目录统一为 `<剧目ID>_metadata.json`，保留节目评论，台账的 `episode_id` 为空字符串。 |
| `<集号>_<分集ID>_metadata.json` | 基础 JSON 沿用原名。同目录按现有后缀写 `_comments.json` 和 `_danmaku.json`。 |
| `<旧文件名>.metadata.json` 及已拆分的同名讨论 JSON | 根据 JSON 或已有元数据台账确认集号和归属，在同一目录统一使用 `<集号>_<分集ID>_metadata.json`、`_comments.json` 和 `_danmaku.json`。 |

脚本只读写元数据 JSON 和对应成果台账。已采全的内容登记为 `ready`，已有部分内容登记为 `partial`，空的未采集区段不产生新文件。明确采全且上游返回零条的讨论保留空成果。采集时间来自已有登记或原始采集字段，未知时间写入 `NULL`。合并或改名的原件以原相对路径归档在 `.metadata-migration-backup/`，保留原始字节。

脚本逐文件原子发布，并在同一个 SQLite 事务内按 `(source, series_id, episode_id, kind)` 更新路径、大小、文件身份、状态和时间。标准输出提供 `combined`、`seriesMetadata`、`episodeMetadata`、`comments`、`danmaku`、`artifacts`、`skipped` 和 `failed` 计数。预览中的计数表示预计变更。存在失败时退出码为 1，标准错误列出文件和原因。

若中断发生在文件发布后、SQLite 提交前，直接重跑同一命令。脚本用归档核对已发布文件和迁出原件，再补登记。只有评论或弹幕的合并文件移走后，脚本将指向原文件的基础元数据记录标记为 `deleted`。遇到归属冲突、目标内容不同或不安全路径时，脚本保留原件与目标并报告。

### 迁移后清理旧数据

待元数据迁移的 `failed` 为 0 后，先预览再执行旧表清理。清理目标为 `batch_tasks`、`output_metadata_work` 和 `download_batch_check_items`。脚本会报告记录数并检查当前代码和 SQLite 依赖。若提示旧库尚未升级，先让当前版本 Worker 完成正常结构升级并停止，再执行预览。

```bash
node scripts/migrations/cleanup-legacy-data.js --data-dir /srv/hongguo/state
node scripts/migrations/cleanup-legacy-data.js --data-dir /srv/hongguo/state --apply
```

确认不再需要原件时，可单独请求清理备份。预览报告文件数量和字节数，正式执行逐个核对并删除归档文件。SQLite 删除在事务中完成。若在成功提交后清理文件时中断，重跑同一条命令可以继续。

```bash
node scripts/migrations/cleanup-legacy-data.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos --remove-backups
node scripts/migrations/cleanup-legacy-data.js --data-dir /srv/hongguo/state --output-dir /srv/hongguo/videos --remove-backups --apply
```

## 验收

也可直接运行 `python3 tests/test_python_service.py -v`。在 `tests/` 目录下执行 `python3 test_python_service.py -v` 即可。迁移测试需要能在 PATH 中找到 Node.js。

```bash
npm test
python3 -m unittest discover -s tests
```
