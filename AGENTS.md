# 红果下载服务开发指南

本仓库是面向 Linux 的独立服务 `HG_Server`。对外通过 HTTP 提供搜索、目录查询、按剧目 ID 或分类提交下载、批次状态查询和成品读取。Python 负责 HTTP 入口，常驻 Node Worker 复用桌面版的取源和媒体处理能力。桌面项目有独立的仓库和发布流程。

## 当前架构

```mermaid
flowchart LR
    Client[HTTP 调用方] --> Python[Python API]
    Python --> Worker[Node Worker]
    Worker --> Sources[红果 / 西饭 / 河马]
    Worker --> DB[(SQLite 下载状态)]
    Worker --> Media[暂存 / 媒体处理 / 校验]
    Media --> Video[本地 MP4]
    Video --> MetadataQueue[后台元数据队列]
    MetadataQueue --> Metadata[同目录 JSON 元数据]
    Video -->|已校验成品| Worker
```

| 层 | 入口 | 职责 |
| --- | --- | --- |
| 部署 | [`setup.sh`](setup.sh)、[`deploy/systemd/`](deploy/systemd/) | 目标运行时为 Linux、Node.js 24+、Python 3.10+、FFmpeg 和 FFprobe。一键脚本用于前台启动，常驻部署由 systemd 分别托管 API 和 Worker，异常退出后 `RestartSec=5s`。 |
| Python HTTP 入口 | [`python_service.py`](python_service.py) | 校验外部请求的密钥，将请求转发给同机 Worker，并流式转发已校验的成品。默认监听 `127.0.0.1:8080`。 |
| Worker HTTP 与业务入口 | [`src/native/download-service.js`](src/native/download-service.js)、[`main.js`](main.js) | Worker 默认监听 `127.0.0.1:8787`。路由层负责参数校验和 HTTP 响应，`serviceDownloadBackend` 连接搜索、目录、批次与下载队列。正常入口为 `npm start`。 |
| 来源与网络 | [`src/native/hongguo.js`](src/native/hongguo.js)、[`src/native/catalog.js`](src/native/catalog.js)、[`src/native/xifan.js`](src/native/xifan.js)、[`src/native/hema.js`](src/native/hema.js) | 红果来源顺序和节目字段优先级集中在 [`source-order.js`](src/native/source-order.js) 的 `PRIORITY` 和 `SERIES_FIELDS`。在适配器规范化新增字段，区分缺失和零值。[`hongguo-discovery.js`](src/native/hongguo-discovery.js) 处理分类游标及题材映射。分类与弹幕断点必须沿用原来源。Worker 默认通过 [统一请求调度器](src/native/hongguo-request-scheduler.js) 限速并持久化 429 冷却。动态来源包由 [`source-pack.js`](src/native/source-pack.js) 验证签名。 |
| 批次与持久化 | [`src/native/batch-runner.js`](src/native/batch-runner.js)、[`src/native/download-state.js`](src/native/download-state.js)、[`src/store.js`](src/store.js) | 批次按页扫描、按容量分段入队、核对增量并恢复断点。`download-state.sqlite` 保存批次、剧目、分集任务、入队进度和任务与批次的关联。 |
| 下载与交付 | [`main.js`](main.js) 的 `pumpQueue`、`executeHongguoDownload` 和 [`src/native/download-publication.js`](src/native/download-publication.js) | 取源、传输、按需处理 MP4 或 HLS，验证成品后发布，更新任务状态。[`download-temporary.js`](src/native/download-temporary.js) 管理暂存归属，[`download-names.js`](src/native/download-names.js) 统一节目、分集和元数据命名。 |
| 元数据 | [`src/native/download-metadata.js`](src/native/download-metadata.js)、[`src/native/public-details.js`](src/native/public-details.js)、[`src/native/danmaku.js`](src/native/danmaku.js) | 视频完成后后台写出剧目和分集 JSON。元数据各部分独立记录采集状态，并支持升级旧文件和补采截断的弹幕。 |

一个资料目录由一个 Worker 实例持有。`HG_DOWNLOAD_SERVICE_DATA` 指定资料目录，`HG_DOWNLOAD_SERVICE_OUTPUT` 指定视频根目录。一键启动默认分别使用项目下的 `state/` 和 `downloads/`。调用方通过 `/v1/artifacts/file` 按来源、节目和分集读取已校验 MP4。JSON 保存在视频旁边。[部署及接口契约](docs/linux-download-worker.md)

### 任务模型与两个 Python 入口

- **常驻服务验收。** [`scripts/test_api.py`](scripts/test_api.py) 是 Python HTTP API 的交互式客户端，默认连 `8080`，下载由常驻 Worker 完成。保持其分类目录 `<下载目录>/<来源>/<分类>/<可选题材>/<节目编号>/`。HTTP 契约是本仓库自己的 `/v1`，取源和媒体处理来自桌面分支。
- **四榜批量下载。** [`scripts/download_hot_rankings.py`](scripts/download_hot_rankings.py) 要求 `--output-dir`。它用 `HG_DOWNLOAD_RANK_WORKER=1` 启动临时 Node 进程，在随机回环端口直接调用同一套 Worker `/v1` 分类接口。它用 `<输出目录>/.hongguo-rank-state/` 续跑，视频目录为 `<输出目录>/<节目编号>/`，日志追加到运行目录的 `log/download_hot_rankings.log`。
- **命名与兼容。** 新分集产物为 `<集号>_<剧集编号>.mp4` 和 `<集号>_<剧集编号>_metadata.json`，整剧为 `<节目编号>_metadata.json`。集号不补零，来源 ID 始终以字符串处理。旧成品按原路径继续读取和复用。两种入口共享同一份命名、发布与元数据实现。
- **持久化与恢复。** 批次是整剧或分类范围，按检查点分段安排分集任务。视频队列和元数据队列在 Worker 内存中，视频默认并发 3，元数据各阶段最多并发 2。SQLite 保存批次检查点、分集任务、消费者、发布凭据和 `metadata` 状态。视频 `completed` 记录 MP4 已交付。重启从待处理索引恢复已登记的待采、待重试任务。补采发现成品已移除时结束该项，保留交付记录。新批次只在本次输出目录内核对所选分集及对应 JSON。传输中断按分集重试。

## 修改边界

1. **沿现有入口实现。** 对外 HTTP 经 Python 转发，业务状态由 Node 管理。新增或修改 API 时同时核对 Worker 路由、Python 转发、HTTP 测试客户端和部署文档中的相应部分。批量操作快速返回任务 ID，由状态接口提供进度。目录、历史和详情继续使用分页和已有的请求限制。
2. **保持调用契约兼容。** 剧目 ID 和分集 ID 保持字符串，页号与分页参数沿用接口声明的类型。提交保留 `Idempotency-Key` 的复用与冲突语义。对已有调用方使用的字段、HTTP 状态码和 JSON 结构优先做兼容扩展。需要调整契约时说明受影响的调用方和迁移方式。
3. **改动落在负责该行为的层。** 先找现有适配器、队列、校验、持久化和重试机制。复用桌面版核心行为时沿用已验证的实现，避免在 Python 或其他入口重写一套。把重命名、格式调整和无关重构留在各自的改动中。
4. **保留部署和交付边界。** `HG_PYTHON_SERVICE_TOKEN` 用于调用 Python，`HG_DOWNLOAD_SERVICE_TOKEN` 用于 Python 调用 Worker。Worker 的 HTTP 监听保持在回环接口。对外交付按来源、节目、分集与成果类型从 SQLite 解析已校验文件。保留根目录、文件归属、符号链接、来源 URL 和重定向校验。日志与验收记录不得包含密钥、代理凭据、设备档案或带签名的媒体地址。
5. **对新增依赖和配置提供完整路径。** 新配置给出默认行为、示例和错误反馈。变更运行时、生产依赖或启动脚本时同步检查锁文件、离线包方案和 systemd 配置。临时目录、输出文件、运行数据和凭据按项目的忽略规则留在本地。

## 下载和数据的正确性标准

| 场景 | 后续改动必须满足的行为 |
| --- | --- |
| 查重和复用 | 剧目 ID、分集 ID、集序共同确认分集归属。复用成品前确认文件、目标归属及实际清晰度。文件失效时重新核对。同名短剧、同名文件、不同来源或不同分集不得互相覆盖。 |
| 共用分集与并发控制 | 区分批次历史关联、当前尝试的消费者及该次实际下载统计。一个批次暂停或取消时，另一个活跃批次仍需要的任务继续运行。旧尝试的晚到回调不得覆盖新一轮的状态。 |
| 分页与重启 | 保存分类扫描的页码、当前页剩余项、分段入队进度及重试时间。续扫和恢复从已提交的断点接回。来源重复页、空页、无效游标和请求失败应有可辨别的状态。大批量处理受队列容量约束。 |
| 增量与失败重试 | 核对记录确认时允许补的分集范围。实际入队前重新检查远端身份、本地文件和共享队列。核对后已由其他批次补齐的分集复用，远端已撤下、锁定或换身份的分集记录跳过。重试只推进待处理的项。 |
| 文件发布与恢复 | 在输出卷内暂存和校验，先持久化发布凭据，再以硬链接发布成品，随后登记完成。重启时依据凭据确认已发布文件或继续发布。数据库里的 `completed` 和一个同名文件都不足以单独证明成品可交付。清理限于可确认归属的暂存文件。 |
| 片源和代理 | 沿用现有清晰度与回退策略，区分来源拒绝、网络故障和本地文件错误。同一次分集尝试绑定同一下载代理。轮换影响之后启动的分集，代理故障沿用队列重试和冷却。后台元数据使用常规网络配置。 |
| 元数据 | 视频完成和元数据待采应在同一次分集状态写入中保存。同目录 JSON 原子写入，核对节目、分集和视频身份后登记采集完成。损坏的 JSON 可补写，属于其他节目或分集的有效 JSON 保留原样。采集达到配置上限可按策略完成，临时错误只重试待补部分。弹幕补采合并已取得的数据，保留截断、预览和来源受限标记。 |

## 交付前如何验证

```bash
npm test
python3 -m unittest discover -s tests
```

| 改动涉及 | 验收重点 |
| --- | --- |
| API 和 Python 转发 | 通过真实 HTTP 入口验证鉴权、参数错误、重复提交、历史分页和状态查询。成品接口同时验证任务未完成、文件变化和可正常读取的路径。 |
| 批次、SQLite 或重试 | 覆盖共用分集的批次暂停或取消、任务中途关闭后恢复、少量失败的定向重试，以及核对与确认之间状态变化。数据库迁移用旧结构或旧数据验证。 |
| 本地文件发布 | 覆盖写入途中、发布凭据持久化后、成品已发布但数据库仍未更新三种中断点。复查恢复后没有重复下载、漏集或误删。 |
| 来源、代理、媒体或元数据 | 用固定样本验证超时、终止条件及部分数据保留。下载链路改动再通过正常 Worker 入口做单集验证。真实视频验收随机从红果选剧，使用独立资料和输出目录，全程静音。 |
| 安装与部署 | 在目标 Linux 验证涉及的依赖检查、启动、`/v1/health` 和重启恢复。Windows 或模拟环境的验证结果按实际平台记录。 |

用户可见的变更更新 [`CHANGELOG.md`](CHANGELOG.md)。接口与部署变化更新 [`docs/linux-download-worker.md`](docs/linux-download-worker.md)。交付说明记录实际运行的验证、结果和仍待确认的环境。保留上游署名、贡献者致谢、来源声明和许可证。新增或移植第三方代码时，在 [`NOTICE`](NOTICE) 或 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) 标注来源、版本或提交及许可证。
