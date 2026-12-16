# SmartReportGen 部署文档

本文按章节顺序覆盖：架构 → 环境要求 → 快速部署 → 配置说明 → **单点登录与身份（海尔 IAM）** → 生产加固 → 内网 / 离线部署 → 初始化 → 运维 → 接入 Agent（Claude Code / Codex / 其他）→ 故障排查。

---

## 1. 架构

```
           ┌──────────────── Agent（Claude Code / Codex / Cursor / …）────────────────┐
           │  技能 skills/smart-report（流程与方法）   MCP 客户端（Bearer 令牌）         │
           └──────────────────────────────────┬───────────────────────────────────────┘
                                              │ Streamable HTTP  :18600/mcp
 浏览器（管理员 / 报告读者）── :18600 ────────► gateway
                                     其他路径  │  /mcp 与 MCP 资源发现
                           ┌───────────────────┴───┐
                           ▼                       ▼
                    ┌──────────────┐   ┌──────────────┐        ┌──────────────────────┐
                    │ api          │   │ mcp          │ ─────► │ 业务数据源（只读账号） │
                    │ 管理台/REST   │   │ 工具 + 鉴权   │        │ MySQL / PG / Oracle / │
                    │ 报告浏览      │   │ 表级权限      │        │ StarRocks / HTTP API  │
                    └──────┬───────┘   └──────┬───────┘        └──────────────────────┘
                           └───────┬──────────┘                 AI 网关（Embedding）· 海尔 IAM（单点登录、核实工号）
                                   ▼
                    ┌───────────────────────────────┐
                    │ 外部 PostgreSQL 17 + pgvector  │  配置、权限、加密会话、报告和向量检索
                    └───────────────────────────────┘
```

| 服务 | 镜像 | 容器端口 | 默认宿主机绑定 | 说明 |
|---|---|---|---|---|
| `gateway` | `docker.io/library/nginx:stable-alpine` | 8080 | `127.0.0.1:18600` | 管理台、报告、IAM 登录和 MCP 的统一入口 |
| `api` | `localhost/smartreportgen:latest`（本仓库构建） | 8000 | Compose 内网 | 管理台、管理 API（`/docs`）、报告浏览 `/reports/{id}`、健康检查 `/healthz` |
| `mcp` | 同上，启动命令不同 | 8001 | Compose 内网 | MCP（`/mcp`），健康检查 `/healthz` |

Compose 只管理 `api`、`mcp` 和 `gateway`。应用通过网络连接外部 PostgreSQL，无需该服务的镜像、数据卷、容器管理权限或专用容器网络。应用共享卷 `report-work` 仅用于报告临时文件。

系统配置库使用已有的 PostgreSQL 17 和 `public.vector`。服务地址、端口、库名、账号、密码与项目 schema 均由项目根目录 `.env` 提供。连接的搜索路径为 `<PG_SCHEMA>,public`。管理员在管理台配置的业务数据源独立于系统配置库。

API 启动时先核对外部实例、账号和向量扩展，再在事务锁内按 [schema.sql](../app/smartreportgen/schema.sql) 创建 `PG_SCHEMA` 指定的项目 schema、表与约束，补齐字段和索引。向量维度不超过 2000 时，应用还会创建 HNSW 索引。建表或结构校验失败将回滚本次结构变更。MCP 在 API 健康后只读检查项目表。加密会话存放在 PostgreSQL，IAM 核验结果保留原有进程内缓存。

## 2. 环境要求

| 项目 | 要求 |
|---|---|
| 系统 | Linux x86_64 / arm64，或 macOS（Podman Machine） |
| Podman | 安装 Podman 和支持 Compose 规范的提供程序。用 `podman compose version` 检查提供程序。如果它不支持 `--wait`，省略该参数并用 `podman ps` 检查健康状态 |
| 资源 | 最低 2 vCPU / 4 GB 内存 / 10 GB 磁盘。空闲时实测内存约：api 135 MB、mcp 130 MB；报告渲染时按查询数据量增加 |
| 镜像体积 | 应用镜像包含 Chromium 和中日韩字体，用于服务端离线验收。构建后通过 `podman image ls` 查看当前平台的镜像大小 |
| 构建期网络 | 访问 Debian 软件源、PyPI 和 Docker Hub，或使用内网镜像。详见[第 7 节：内网 / 离线部署](#7-内网--离线部署) |
| 运行期网络 | 容器能访问：业务数据源、AI 网关（向量接口）、海尔 IAM（`HAIER_IAM_HOST`）。用户浏览器能访问 IAM 登录页。报告页面的 ECharts 已内置，**浏览器无需外网** |
| IAM 应用 | 在海尔 IAM 为 SmartReportGen 申请（或复用）应用，取得 Client ID / Secret，并登记回调地址 `{PUBLIC_BASE_URL}/auth/iam/callback` |

## 3. 快速部署

```bash
git clone <仓库地址> smartreportgen && cd smartreportgen
# macOS 先运行 podman machine list。虚拟磁盘在外接卷时须确认挂载后再启动已停止的虚拟机。
podman image ls
podman compose version
cp -n .env.example .env
```

macOS 上若虚拟磁盘位于 SBHui，先用 `mount | grep -F " on /Volumes/SBHui ("` 确认挂载。仅在虚拟机已停止时运行 `podman machine start`，然后执行上面的镜像检查。Linux 可直接使用本机 Podman。

按本机镜像设置 `.env`。例如，已有兼容的 `docker.io/library/nginx:1.27-alpine` 时可将 `NGINX_IMAGE` 设为该值。应用镜像由 `app/Containerfile` 本地构建，Compose 中 API 和 MCP 共用此镜像。

启动前确认已获授权的外部数据库能从容器访问，且 `public.vector` 已启用。API 使用配置的账号创建项目 schema、表和索引，后续升级也会用该账号修改项目对象。请确认账号有相应权限。项目无需管理 PostgreSQL 服务。

复制 `.env.example` 后在项目 `.env` 填入实际值并保持文件权限为 600。数据库在 Podman 主机发布端口时，容器可使用 `host.containers.internal`。远程服务直接填写数据库的网络地址。不要将凭证提交到 Git 或打印完整的 Compose 配置。使用 `openssl rand -hex 32` 生成项目的 `SECRET_KEY`。

```ini
POSTGRES_HOST=<容器可访问的数据库地址>
POSTGRES_PORT=5432
POSTGRES_DB=<已有数据库名>
POSTGRES_USER=<数据库账号>
POSTGRES_PASSWORD=<数据库密码>
PG_SCHEMA=smartreportgen
SECRET_KEY=<随机串>          # 加密数据源密码与暂存的 IAM 票据
SEED_DEMO=false              # 禁用演示数据初始化
PUBLIC_BASE_URL=https://report.example.com

# 单点登录：海尔 IAM
HAIER_IAM_HOST=https://iama.haier.net
HAIER_IAM_CLIENT_ID=<IAM 应用 Client ID>
HAIER_IAM_CLIENT_SECRET=<IAM 应用 Client Secret>
IAM_BOOTSTRAP_ADMINS=<首批管理员工号，逗号分隔>

# 可选的向量模型。默认 hash 可离线运行，以下为接入 AI 网关的示例
AI_BASE_URL=https://<网关地址>/v1/
AI_API_KEY=<网关 API Key>
EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=Qwen3-Embedding-4B
EMBEDDING_DIM=1024
EMBEDDING_SEND_DIMENSIONS=true
EMBEDDING_QUERY_INSTRUCTION="Instruct: 根据用户的数据分析需求，检索最匹配的业务场景数据集\nQuery:"
```

```bash
chmod 600 .env
podman compose build api
podman compose up -d --no-build --wait api mcp gateway
podman ps --filter name=smartreportgen          # 确认 gateway、api、mcp 均为 healthy
curl -fsS http://127.0.0.1:18600/healthz   # 默认本机入口
podman compose logs -f api # 确认外部配置库检查通过
```

项目不挂载数据库卷、不恢复备份，也不自动导入历史数据。外部库的生命周期独立于应用部署。

未配置 IAM 时，首页和健康检查可用，无法登录或调用受保护的接口。配置完成后访问 `PUBLIC_BASE_URL` 并使用海尔 IAM 登录。`IAM_BOOTSTRAP_ADMINS` 配置首批管理员工号。HTTP 调用方式见 [HTTP 接入说明](HTTP_API.md)，部署后也可打开 `/api-guide`。

`SECRET_KEY` 用于加密数据源密钥和暂存的 IAM 票据。轮换时需重新填写已保存的数据源密钥，管理台用户需要重新登录。

## 4. 配置说明（`.env`）

### 4.1 基础与安全

| 变量 | 默认 | 说明 |
|---|---|---|
| `POSTGRES_HOST` / `POSTGRES_PORT` | 无 / 5432 | 外部 PostgreSQL 服务地址和端口 |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | 无 | 已有数据库的库名、账号与密码。分开配置时密码不需要 URL 编码，包含 `$` 或 `#` 时可用单引号包住密码 |
| `DATABASE_URL` | 空 | 可选的完整 PostgreSQL 连接串，非空时优先。使用 URL 时对密码中的特殊字符做百分号编码 |
| `PG_SCHEMA` | smartreportgen | API 与 MCP 共用的项目 schema。仅允许小写字母、数字和下划线，不能以数字开头，最长 63 个字符。禁止 `public`、`information_schema` 和 `pg_` 前缀 |
| `NGINX_IMAGE` | docker.io/library/nginx:stable-alpine | 可指定已有的兼容 Nginx 镜像 |
| `APP_IMAGE` | localhost/smartreportgen:latest | API 和 MCP 共用的本地镜像名 |
| `SECRET_KEY` | 空（自动生成） | 数据源密码/令牌的 Fernet 加密密钥来源 |
| `APP_NAME` | SmartReportGen | 页面与报告页脚显示名 |
| `API_BIND` / `API_HOST_PORT` | 127.0.0.1 / 18600 | 管理台、IAM 登录和 MCP 共用的宿主机监听地址与端口 |
| `PUBLIC_BASE_URL` | http://localhost:18600 | 对外访问地址：报告链接用它拼接（经反向代理时填 https 域名） |
| `MCP_PUBLIC_URL` | `${PUBLIC_BASE_URL}/mcp` | MCP 的对外地址。留空时使用默认值 |

### 4.2 单点登录（海尔 IAM）

| 变量 | 默认 | 说明 |
|---|---|---|
| `HAIER_IAM_HOST` | https://iama.haier.net | IAM 地址（服务端换票、核实账号用） |
| `HAIER_IAM_CLIENT_ID` / `HAIER_IAM_CLIENT_SECRET` | 空 | IAM 应用凭证；与 HOST 三项齐全才算“IAM 可用” |
| `HAIER_IAM_SCOPE` | read | 授权范围 |
| `IAM_REDIRECT_URI` | 空 = `{PUBLIC_BASE_URL}/auth/iam/callback` | 回调地址，必须与 IAM 应用中登记的完全一致 |
| `HAIER_IAM_AUTHORIZE_HOST` | 空 = HOST | 浏览器跳转用的 IAM 地址，仅当它与服务端访问地址不同时填写（如经内网代理访问 IAM） |
| `IAM_BOOTSTRAP_ADMINS` | 空 | 首批管理员工号：首次经 IAM 登录管理台时成为管理员（若此前已因 IAM Bearer 接入注册为普通用户，首次登录时提升一次；之后被管理员降级不会再自动提升） |
| `IAM_AUTO_REGISTER` | true | 员工首次使用 IAM Bearer 调用 HTTP / MCP或首次登录管理台时自动注册为**普通用户**（无数据权限，待授权） |
| `DEFAULT_USER_ROLE` | user | 自动注册员工的默认角色；对该角色授权即可给全体员工基础数据权限 |
| `IAM_TOKEN_CACHE_SECONDS` | 300 | 进程内核验缓存秒数。设为 0 时逐次核验成功票，失败结果缓存 30 秒 |
| `SESSION_HOURS` | 12 | 管理台会话时长（HttpOnly Cookie） |

### 4.3 向量检索

| 变量 | 默认 | 说明 |
|---|---|---|
| `EMBEDDING_PROVIDER` | hash | `openai`＝OpenAI 兼容接口；`hash`＝离线哈希（无语义，仅兜底） |
| `AI_BASE_URL` / `AI_API_KEY` | 空 | 网关地址与密钥（`EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` 同义，后者优先） |
| `EMBEDDING_MODEL` | 空 | 模型名，如 `Qwen3-Embedding-4B`、`bge-m3`、`text-embedding-v3` |
| `EMBEDDING_DIM` | 1024 | 向量维度，必须与模型实际输出一致；>2000 时不建 HNSW 索引 |
| `EMBEDDING_SEND_DIMENSIONS` | false | 模型支持 `dimensions` 参数时设 true（用于截断维度） |
| `EMBEDDING_QUERY_INSTRUCTION` | 空 | 指令式模型的查询前缀（只作用于检索词） |
| `EMBEDDING_TIMEOUT` | 30 | 向量接口超时（秒） |

向量接口不可用时，检索自动降级为纯关键词，结果中带告警，不会中断。

业务场景关键词索引包含分析思路、官方指标及内置常见同义词，例如营收与营业收入。`hash` 可在离线环境中检索这些别名。通用语义匹配使用配置的嵌入模型。

### 4.4 查询与演示数据

| 变量 | 默认 | 说明 |
|---|---|---|
| `QUERY_MAX_ROWS` | 50000 | 报告单个查询的最大行数。快照模式超出时返回截断标记，调整查询后再创建快照 |
| `SRG_BROWSER_WORKERS` | 4 | 每个 API 或 MCP 进程的 Chromium 校验并发数，限制在 1–8 |
| `QUERY_TIMEOUT_SECONDS` | 60 | 数据源查询超时 |
| `SCHEMA_CACHE_SECONDS` | 300 | 数据库字段元数据缓存秒数，0 禁用；不缓存业务查询或权限 |
| `SEED_DEMO` | false | 共用环境关闭演示初始化，保留已有数据 |

修改 `.env` 后执行 `podman compose up -d --no-build --wait api mcp gateway` 使其生效。修改 `PG_SCHEMA` 会切换到相应的项目空间，API 会按需初始化其中的表和索引。原 schema 中的数据保留，系统不会自动复制或移动数据。

快照查询把 JSON 写入 `/srv/report-work` 对应的私有 Compose 卷 `report-work`（同时保存临时样式文件 `.css`、预览文件 `.html` 及预览源元信息 `.meta.json`）。MCP 和管理 API 都使用共享卷生成并读取验收预览。工作文件按工号隔离，24 小时后失效，后续写入时清理。每个 JSON 快照上限为 32 MiB。独立部署时可用 `REPORT_WORK_DIR` 指定共享目录。报告保存时将展示所需数据和内置资产内联到对应版本。

#### 探查成本与耗时排查

报告生成优先调用 `describe_tables(dataset_id, include_profile=true)`：每页最多 20 张授权表，服务内部对单页多表使用有界并发（最多 4 并发）一次返回各表字段、样本和轻量画像，默认每表最多读取 100 行，不执行 `COUNT` 或全范围 `MIN/MAX`。`describe_table` 默认也使用 `mode="light"`；需要总行数与数值/日期字段最值时显式传 `mode="full"`，恢复最多 2,000 行画像及全范围统计。两种模式都必须另行用直接事实核实业务覆盖、唯一性和结论；`row_count_status="not_requested"` 表示未查询，不是零行。

`sample_rows` 控制响应展示行数，`profile_rows` 控制画像采样行数（0–2,000）；默认轻量模式下 `sample_rows=0` 且省略 `profile_rows` 时不执行样本查询。`run_query(snapshot=true, sample_rows=...)` 最多可返回 200 行样本（样本预览字节预算按需扩展至 64 KiB），≤200 行的正式事实查询可一次同时取得完整核数证据与 `snapshot_id`。数据库的 `LIMIT` 约束读取结果，样本上限仅约束返回给调用方的行数。管理台的 HTTP 探查接口继续使用完整模式，保留既有调用行为。

报告可用 `verify_html_draft` 预览，也可直接传 `draft_id` 给 `save_report` 或 `revise_report`，按需完成验收并入库。服务端 Chromium 与 Playwright 由镜像安装。独立部署可用 `SRG_CHROMIUM_PATH` 指定浏览器路径。验收过程需要可运行的无头浏览器，报告查看及筛选无需服务端浏览器。使用 `verification` 和 `timing` 分别查看验收结果与阶段耗时。

字段缓存随数据源连接器隔离，数据源修改后自动更换连接器；每次工具调用仍先校验当前权限。数据库字段发生变化时用 `refresh_schema=true` 刷新探查结果，或将 `SCHEMA_CACHE_SECONDS` 设为 0。

MCP 同步工具在线程池中执行，慢查询不会占用整个事件循环。成功和失败的字典响应均附带 `timing`：

```json
{"timing":{"request_id":"调用标识","elapsed_ms":123.4,"stages":{"query.execute":{"calls":1,"elapsed_ms":110.2},"snapshot.write":{"calls":1,"elapsed_ms":2.1}}}}
```

每次工具执行均写入 `event="tool_timing"` 日志。字典错误响应提供 `failed_stage` 和 `diagnostics`，Chromium 子阶段见 `timing.stages`。指南字符串保持原文。日志只记录工具名、调用标识、状态和耗时，不记录 SQL、业务值或令牌。

```sh
podman compose logs --since=1h --timestamps mcp | rg '"event": "tool_timing"'
```

`elapsed_ms` 是工具在线程池内的执行时间，不含线程池排队、IAM 验证、网络传输和模型思考；`sql.execute` 含数据库连接池等待、执行和取回结果。各阶段可能嵌套或重复调用，不能相加当作端到端耗时。网关日志的 `request_time` 与 `upstream_time` 用于识别 HTTP 层等待；同时记录 Agent 取数、模板、HTML 开发、浏览器验收的阶段起止时间，才能判断一份报告的完整耗时。可用 MCP 的 `get_html_draft` 或 HTTP 的 `GET /api/report-drafts` 查看阶段、最近校验诊断及操作。

## 5. 单点登录与身份

### 5.1 身份从哪里来

| 场景 | 身份验证 |
|---|---|
| 浏览器登录管理台 | 海尔 IAM 单点登录，浏览器使用 HttpOnly 会话 Cookie |
| 客户端调用 HTTP API / MCP | `Authorization: Bearer <IAM access token>` |
| 查看或下载报告 | 管理员或报告创建人通过 IAM 登录，程序可发送 Bearer 请求 |

海尔 IAM 是唯一的访问令牌签发方。SmartReportGen 向 IAM 的 `account/info` 核实工号，再从本地权限表获取角色和数据授权。

### 5.2 接入海尔 IAM 的步骤

1. 在 IAM 为 SmartReportGen 申请应用（或经同意复用已有应用），登记回调地址：`{PUBLIC_BASE_URL}/auth/iam/callback`（如 `https://report.example.com/auth/iam/callback`）。
2. 在 `.env` 填 `HAIER_IAM_CLIENT_ID`、`HAIER_IAM_CLIENT_SECRET`、`IAM_BOOTSTRAP_ADMINS`，然后执行 `podman compose up -d --no-build --wait api mcp gateway`。若后端容器地址变化，再执行 `podman compose restart gateway` 以重新解析地址。
3. 首批管理员用 IAM 登录 → 「员工与授权」中为员工或角色授权。员工首次使用 IAM Bearer 接入或首次登录时会自动注册为普通用户（角色 `user`，无权限）；若希望全员都能看某些数据，对角色 `user` 授权即可。
4. 员工从海尔 IAM 取得 access token。按[第 10 节：接入 Agent](#10-接入-agent)配置 MCP 客户端发送 Bearer 请求头。

IAM 接口约定（与海尔 IAM 实际行为一致）：
- 登录跳转：`{HOST}/oauth/authorize`
- 换票：`POST {HOST}/api/oauth/token/code`，JSON 请求体，`Application-Key` 头。注意 `/oauth/token` 是 IAM 前端页面，POST 它会得到 405。
- 读账号：`GET {HOST}/api/oauth/account/info`，`Access-Token` 头。
- 回包是 `resultCode` 信封，`0` 表示成功。

### 5.3 角色与可见范围

管理台有两种系统身份：**管理员**（权限表中 `is_admin`）与**普通用户**。`user` 等数据角色用于分配数据表权限。服务端对普通用户采用“默认拒绝 + 白名单”，界面隐藏只是辅助：

| 功能 | 管理员 | 普通用户 |
|---|---|---|
| 数据源 | 新建、编辑、测试、浏览表、SQL 查询、删除 | 可引用开放给本人或角色的表，连接配置和密钥由管理员维护 |
| 数据集 | 新建、编辑、删除、重建索引 | 可创建和管理本人的场景，可查看另行授权的场景和表 |
| 报告模板 / 报告 | 管理全部模板与报告 | 管理自己的模板和报告。获分享的报告按分享级别及来源数据授权访问 |
| 样式规则 | 配置通用规则；可查看所有人的业务场景样式 | 通用规则只读；为自己有权限的业务场景配置个人样式，只对自己生成的报告生效 |
| 员工与授权 | 可见、可管理 | 不可见（接口拒绝） |
| 我的权限与接入 | 可用 | 可用 |

普通用户在管理台校验 / 预览 / 生成报告时，与通过 MCP 一样按其数据权限校验每条 SQL。

## 6. 生产加固清单

1. **密钥**：`SECRET_KEY`、`HAIER_IAM_CLIENT_SECRET` 使用强随机值或正式凭证；`.env` 权限 600，不进版本库（`.containerignore` 已排除，`.dockerignore` 软链接让 Compose 提供程序读取同一份规则）。
2. **单点登录**：IAM 三项配齐，确认能通过浏览器登录并核实 IAM 票。
3. **访问权限**：在管理台停用员工可终止其平台访问。IAM 令牌有效期和吊销由海尔 IAM 管理。
4. **HTTPS**：`PUBLIC_BASE_URL` 使用 https，会话 Cookie 会自动带 Secure 标记。
5. **网络**：服务端口保持绑定 127.0.0.1，由反向代理提供 HTTPS 对外。
6. **数据源账号只读**：系统自带只读 SQL 校验、表级权限、查询超时与行数上限，但这些是第二道防线。数据源账号本身必须只有 SELECT 权限。
7. **外部库权限**。首次自动建立项目 schema 需要数据库的 CREATE 权限。应用在自己的 schema 中管理表、序列、约束与索引。数据库实例、数据库、账号、扩展和数据卷的管理由外部负责。
8. **备份**。范围见[第 9.2 节](#92-备份与恢复)。

### 反向代理（Nginx 示例）

```nginx
server {
    listen 443 ssl http2;
    server_name report.example.com;
    ssl_certificate     /etc/nginx/certs/report.crt;
    ssl_certificate_key /etc/nginx/certs/report.key;
    client_max_body_size 20m;

    # Compose 网关按路径转发管理台、IAM 登录和 MCP。
    location / {
        proxy_pass http://127.0.0.1:18600;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;              # 兼容 MCP 流式响应
        proxy_read_timeout 300s;          # 大报告渲染可能较慢
    }
}
```

`.env` 设置 `PUBLIC_BASE_URL=https://report.example.com`，`MCP_PUBLIC_URL` 可留空。

## 7. 内网 / 离线部署

### 7.1 本地构建缓存（首次联网，后续优先复用本地）

如果希望在目标服务器（如 `linux/amd64`）上**只联网下载一次**基础镜像、Chromium / 中文字体和 Python wheel，之后每次发版直接引用本地缓存、**仅在新增依赖包时增量联网**，可使用 `scripts/local-cache.sh`：

```bash
# 1. 首次发版（可按需指定国内 PyPI / Debian 镜像源加速首次下载）
scripts/local-cache.sh up \
  --pip-index https://mirrors.aliyun.com/pypi/simple/ \
  --apt-mirror mirrors.aliyun.com

# 2. 后续发版（本地底座与 wheel 已就绪：未增改依赖时 0 联网；新增包时只下新增包并自动落盘）
git pull
scripts/local-cache.sh up

# 3. 纯离线模式（彻底断网时校验并构建；若缺少依赖或镜像直接报错提示）
scripts/local-cache.sh up --offline

# 4. 查看缓存状态 / 清理 Podman 镜像后从本地归档恢复镜像
scripts/local-cache.sh status
scripts/local-cache.sh load
```

缓存默认保存在 `local-cache/`（已加入 `.gitignore`，不进 Git），按架构隔离目录结构如下：
- `local-cache/images/<platform>/`：`docker.io/library/python:3.12-slim`、`docker.io/library/nginx:stable-alpine` 以及预制底座 `localhost/smartreportgen-builder-base:py3.12`、`localhost/smartreportgen-runtime-base:py3.12` 的 `.tar.gz` 归档（由 `app/Containerfile.base` 构建）。
- `local-cache/wheels/<platform>-py312/`：`app/requirements.txt` 及其全部传递依赖预编好的 `.whl` 文件。

常用自定义选项（也可直接写入 `.env`）：
- `LOCAL_CACHE_DIR=/data/smartreportgen-cache`（或 `--cache-dir`）：将缓存放到仓库外的固定目录，重新克隆仓库也能直接复用。
- `--refresh-base`：仅在需要升级 Python / Chromium / 系统安全补丁时手动重建底座镜像并刷新归档。
- `--platform linux/amd64`：跨架构预先准备缓存时显式指定目标平台（在目标服务器本机运行会自动探测当前架构）。

### 7.2 传统离线迁移与 PyPI 镜像

- **原生构建指定 PyPI 镜像**：
  ```bash
  podman compose build --build-arg PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/
  ```
- **离线迁移镜像**：在能联网的机器上构建并导出，到目标机导入：
  ```bash
  podman image ls
  podman compose build api
  # 只补齐本机缺失的服务镜像，按当前 .env 中的实际镜像名导出
  podman compose pull --policy missing gateway
  podman compose config --images | sort -u | xargs podman save --multi-image-archive | gzip > smartreportgen-images.tar.gz
  # 目标机使用相同的镜像名，导入镜像后启动
  gunzip -c smartreportgen-images.tar.gz | podman load
  podman compose up -d --no-build --pull never --wait api mcp gateway
  ```
- **前端资源**：管理台的 Vue 和报告所用的 ECharts 随镜像提供。新报告直接保存内联样式、脚本和数据的单文件 HTML。下载历史报告时，服务会内联旧版引用的内置 ECharts。
- **数据源在宿主机上**：容器内用 `host.containers.internal` 访问宿主机服务，先确认该名称能在 Podman 网络中解析。

## 8. 初始化（管理台）

在管理台按以下顺序核对已有授权配置。

1. **数据源**：管理员在「数据源」配置并测试连接，通过「开放给员工构建业务场景」设置 `config.scenario_tables`，按表填写员工工号或角色及可选的固定行范围。已有数据源可在原配置补充开放范围。支持 PostgreSQL、MySQL、StarRocks、Oracle 和 HTTP API。[数据源开放配置](HTTP_API.md#数据源开放配置)
2. **业务场景**：新建报告先复用适用的已有场景。找不到时，普通用户在「业务场景 → 新建业务场景」选择可引用的数据源和表，填写业务描述与分析思路。个人场景可加筛选，数据源的固定行范围同时生效。MCP 返回 `scenario_management_url` 作为该分支入口。[smart-report 主流程](../skills/smart-report/SKILL.md)
3. **样式规则**的生效顺序是“当前用户明确要求 > 业务场景规则 > 通用规则 > 内置展示默认值”。后三者合并为一份指定样式，包含视觉样式和展示要求。低层条目及智能体判断不能豁免高层要求；智能体只可裁量章节、选图、筛选维度及未指定的装饰样式，不能自行放宽数字格式、单位、口径、缺失处理和状态色。通用规则由管理员配置，草稿可绑定操作者的场景样式，服务端内联并完成 Chromium 校验。MCP 客户端可通过 `get_skill_guide` 查看展示契约，通过 `get_preview_file` 读取验收后的 HTML。
   - 通用规则对所有报告生效；业务场景规则写该场景的特殊要求。
   - 每条规则可设置「展示要求」和「视觉样式」，右侧实时预览。升级前保存的版式结构、图表选择、必备筛选条目可在样式详情的「已停用的分析要求」中查阅。
   - 用“查看最终效果”确认某场景叠加后的样式，每项都标明来源。
4. **员工与授权**：
   - 员工首次使用 IAM Bearer 接入或首次登录时自动注册为普通用户（角色 `user`）；员工列表会显示注册来源。也可以预先手工登记（工号、角色）。
   - 在“员工”列表编辑目标员工，将“系统身份”设为“管理员”并保存。账号启用时权限在下一次请求生效；员工回到或刷新已打开的管理台即可看到管理入口，无需重新登录。
   - 按角色或员工授权“业务场景 / 数据表”。
   - 在“权限查询”中核对某个员工的有效权限。
   - MCP 客户端使用宿主从海尔 IAM 取得的 access token。

## 9. 运维

### 9.1 升级

```bash
git pull
podman image ls
podman compose build api
podman compose up -d --no-build --wait api mcp gateway
```

若启用了[第 7.1 节本地构建缓存](#71-本地构建缓存首次联网后续优先复用本地)，可直接运行 `scripts/local-cache.sh up` 替代构建和启动命令，复用本地镜像与 wheel。

API 根据项目迁移标记升级既有结构和报告版本，并按向量模型签名更新项目向量。更换模型时确认配置维度与现有向量列匹配。历史报告保持 HTML 快照，需要修订时另存新版本。

从双端口部署升级时，删除 `.env` 中的 `MCP_BIND` 和 `MCP_HOST_PORT`。如果 `MCP_PUBLIC_URL` 指向旧端口 `18601`，清空该变量，客户端改用 `http://localhost:18600/mcp`。已有 HTTPS 反向代理应将 `/mcp` 转发到同一个网关入口。

从 MCP 浏览器登录或自定义令牌请求头迁移时，改用 `Authorization: Bearer <海尔 IAM access token>`。Codex 需把原 MCP 配置改成下文的 `bearer_token_env_var`。升级后执行 `podman compose restart gateway` 载入新的网关配置。

从平台自签令牌迁移时，客户端改用海尔 IAM 原票，浏览器重新登录。报告链接由创建人、管理员或获分享的员工通过 IAM 访问。跨设备分享时，将 `PUBLIC_BASE_URL` 设为员工可访问的地址，并配置对应的 IAM 回调。历史令牌记录保留在原库中，升级后不能用于认证。

报告库「版本」可查看历史及切换当前编辑基准，用户之间的选择相互独立。版本升级仅处理项目数据，旧链接仍可访问对应快照。

### 9.2 备份与恢复

数据库的备份与恢复由外部维护方负责。应用的启动与升级脚本均不执行备份、恢复或跨库复制。妥善保管项目 `SECRET_KEY`。

### 9.3 日志与健康检查

```bash
podman ps --filter name=smartreportgen
podman compose logs --tail 60 gateway api mcp
curl -s http://127.0.0.1:18600/healthz
```

可在运行中的 API 容器内验证建表与建索引的幂等性、MCP 只读检查、向量维度校验和加密会话撤销。测试写入随事务回滚。

```bash
podman compose exec -T -e SRG_TEST_SHARED=1 -e SRG_ENV=test api python - < tests/test_shared_services.py
```

### 9.4 常见变更

| 变更 | 操作 | 影响 |
|---|---|---|
| 更换向量模型或维度 | 改 `.env` 中的 `EMBEDDING_*` 后执行 `podman compose up -d --no-build --wait api mcp gateway` | 维度匹配时按模型签名更新向量。维度不匹配时停止并回滚结构变更，不清空已有向量 |
| 只改查询指令前缀 | 同上 | 无需重建，立即生效 |
| 轮换 `SECRET_KEY` | 改 `.env` → 重启 → 在管理台重新填写每个数据源的密码 | 旧密文不可解密 |
| 停用员工 | 管理台 → 员工与授权 → 员工 → 编辑 | 下一次平台访问即生效 |
| 调整权限 | 管理台授权 / 撤销 | 下一次 MCP 调用立即生效 |

## 10. 接入 Agent

技能只有一份：仓库根目录 `skills/smart-report/`，与具体 agent 无关。
- 仓库内已有软链接：`.claude/skills/smart-report`、`.agents/skills/smart-report` 都指向它，在仓库目录中启动 agent 可直接发现。
- 用户级安装用 `scripts/install-skill.sh`。

MCP 仅接受 `Authorization: Bearer <海尔 IAM access token>`，并按 IAM 核实的工号检查数据权限。从海尔 IAM 取得令牌后，在启动 agent 的同一个终端中输入原始令牌。

```bash
printf '海尔 IAM access token: '
IFS= read -r -s SMARTREPORT_TOKEN
printf '\n'
export SMARTREPORT_TOKEN
```

### 10.1 Claude Code

- 注册 MCP 服务，URL 使用实际部署地址。
  ```bash
  claude mcp add --transport http smartreportgen https://report.example.com/mcp --header "Authorization: Bearer $SMARTREPORT_TOKEN"
  ```
- 在本仓库内，技能经 `.claude/skills/` 自动发现。在其他项目中可安装到用户目录。
  ```bash
  scripts/install-skill.sh claude      # 安装到 ~/.claude/skills
  ```

### 10.2 Codex

- 注册 MCP 服务，URL 使用实际部署地址。随后在已设置 `SMARTREPORT_TOKEN` 的终端中启动 Codex。
  ```bash
  codex mcp add smartreportgen --url https://report.example.com/mcp --bearer-token-env-var SMARTREPORT_TOKEN
  ```
  等价的手写配置（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.smartreportgen]
  url = "https://report.example.com/mcp"
  bearer_token_env_var = "SMARTREPORT_TOKEN"
  ```
- 令牌失效时，从海尔 IAM 取得新令牌，更新 `SMARTREPORT_TOKEN` 并重新启动 Codex。
- 在本仓库内，Codex 自动发现 `.agents/skills/` 下的技能，也会读取根目录 `AGENTS.md`。在其他项目中可安装到用户目录。
  ```bash
  scripts/install-skill.sh codex
  ```

### 10.3 其他 Agent

`integrations/` 目录提供 Cursor、VS Code Copilot、Gemini CLI、OpenCode 与通用 MCP 客户端的配置模板，说明见 `integrations/README.md`。

对于没有技能机制的 agent，以下任一方式都能拿到完整流程：
1. 读 `AGENTS.md` / `skills/smart-report/SKILL.md`；
2. 调用 MCP 工具 `get_skill_guide`（MCP 初始化说明会提示 agent 这样做）；
3. 使用 MCP 提示词 `smart_report`。

### 10.4 接入自检

在 agent 中让它调用 MCP 工具 `whoami`。应返回员工工号与有权限的业务场景。也可以用命令行检查：

```bash
curl -s -X POST https://report.example.com/mcp \
  -H "Authorization: Bearer $SMARTREPORT_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}'
```

返回 `serverInfo.name = smartreportgen` 即连通；返回 401 时，响应体会给出原因（缺少令牌、签名无效、已过期、已吊销）。

## 11. 故障排查

| 现象 | 可能原因与处理 |
|---|---|
| 构建时 pip 报 SSL / 超时 | 网络不稳或无法访问 PyPI：重试，或按[第 7 节：内网 / 离线部署](#7-内网--离线部署)使用 `PIP_INDEX_URL` 镜像 |
| `api` 一直 unhealthy | `podman compose logs api`：数据库未就绪、`.env` 配置错误、端口占用 |
| 端口被占用 | 应用入口修改 `API_HOST_PORT`，并同步调整对外地址与 IAM 回调。共用服务端口保持不变 |
| agent 调 MCP 返回 401 | 确认客户端发送 `Authorization: Bearer <海尔 IAM access token>`。令牌失效时从 IAM 取得新令牌并更新客户端配置。响应体中有具体原因 |
| 点击 IAM 登录后 IAM 报回调地址不匹配 | IAM 应用登记的回调必须与 `{PUBLIC_BASE_URL}/auth/iam/callback`（或 `IAM_REDIRECT_URI`）完全一致，包括协议、域名、端口 |
| 登录失败并提示“浏览器未带回登录凭据” | 在同一浏览器用 IAM 回调地址对应的主机重新打开管理台并发起登录。管理台会先跳到回调主机再设置登录 Cookie，请确认该主机可访问且浏览器允许它设置 Cookie |
| 登录页提示“IAM 单点登录未配置” | `HAIER_IAM_HOST / CLIENT_ID / CLIENT_SECRET` 未配齐 |
| 单点登录失败（resultCode=…） | IAM 拒绝：Client ID/Secret 错误、code 已用或过期（重新登录即可）；详细原因见 `podman compose logs api` |
| IAM 登录后缺少管理功能 | 该工号不是管理员：由现有管理员在「员工与授权」中设为管理员，或首次部署时写入 `IAM_BOOTSTRAP_ADMINS` |
| 登录后提示“暂无数据权限” | 员工已自动注册为普通用户但未授权：由管理员授权业务场景 / 数据表，或对角色 `user` 授权全员基础权限 |
| Codex 看不到 MCP 或技能 | 项目未被信任（项目级 `.codex/config.toml` 不生效）→ 改用 `codex mcp add` 全局配置；技能目录名须为 `SKILL.md` 所在文件夹 |
| Windows 克隆后技能软链接无效 | 运行 `scripts/install-skill.sh`（Git Bash / WSL），或手动复制 `skills/smart-report` 到对应目录 |
| 工具返回 `permission_denied` | 员工无该业务场景或表的权限：在管理台“权限查询”核对，按需授权 |
| 检索结果带“已降级为纯关键词检索” | 向量接口不可用：检查 `AI_BASE_URL` / `AI_API_KEY`、容器到网关的网络、`EMBEDDING_DIM` 是否与模型输出一致 |
| 数据源“测试连接”失败 | 容器到数据库的网络（宿主机服务用 `host.containers.internal`）、账号密码、Oracle 服务名/SID、StarRocks 端口 9030 |
| 报告链接打开 401 / 403 | 使用创建人、管理员或获分享员工的海尔账号登录。程序访问时携带 IAM access token |
| 报告页面空白 | 从报告库下载对应版本的离线 HTML，核对文件是否完整。若只在反向代理入口出现，核对报告页面请求是否正确转发 |
| 升级后报告样式没变 | 已保存报告保留生成时的样式。读取要修改的版本，更新内联 CSS 后保存新版本 |
