"""运行配置：全部来自环境变量，见仓库根目录 .env.example。"""
from __future__ import annotations

import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv
from psycopg.conninfo import conninfo_to_dict

# 宿主机与 Compose 使用同一份项目配置。显式环境变量优先，不展开密码中的特殊字符。
load_dotenv(Path(__file__).resolve().parents[2] / ".env", override=False, interpolate=False)


def _project_schema() -> str:
    """使用项目 .env 中的 PG_SCHEMA，同一进程所有连接共用一个命名空间。"""
    name = os.getenv("PG_SCHEMA")
    if name is None:
        name = "smartreportgen"
    # 同一个名称既用于标识符，也用于连接的 search_path。禁止多个路径、系统命名空间及截断。
    if (not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", name)
            or name.startswith("pg_") or name in {"public", "information_schema"}):
        raise ValueError("PG_SCHEMA 须为项目专属的小写标识符，最多 63 个字符，不能使用公共或系统 schema")
    return name


def _bool(name: str, default: bool) -> bool:
    v = os.getenv(name)
    if v is None or v == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


class Settings:
    def __init__(self) -> None:
        # 通过驱动参数传递凭证，密码中的 URL 特殊字符无需转义。
        self.database_url = os.getenv("DATABASE_URL", "").strip()
        self._postgres = {
            "host": os.getenv("POSTGRES_HOST", "").strip(),
            "port": os.getenv("POSTGRES_PORT") or "5432",
            "dbname": os.getenv("POSTGRES_DB", "").strip(),
            "user": os.getenv("POSTGRES_USER", "").strip(),
            "password": os.getenv("POSTGRES_PASSWORD", ""),
        }
        self.pg_schema = _project_schema()
        self.pg_search_path = f"{self.pg_schema},public"
        # 用于加密数据源密码/令牌（Fernet）。留空时首次启动自动生成并写入项目的 setting 表（不推荐生产使用）。
        self.secret_key = os.getenv("SECRET_KEY", "")
        # 向量化：hash = 内置离线词袋哈希向量（无语义，仅兜底）；openai = 任意 OpenAI 兼容 /embeddings 接口
        # （OpenAI、Ollama、Xinference、vLLM、DashScope 兼容模式、硅基流动等）
        self.embedding_provider = os.getenv("EMBEDDING_PROVIDER", "hash").strip().lower()
        # 也接受统一 AI 网关变量 AI_BASE_URL / AI_API_KEY（EMBEDDING_* 优先）
        self.embedding_base_url = (os.getenv("EMBEDDING_BASE_URL") or os.getenv("AI_BASE_URL") or "").rstrip("/")
        self.embedding_api_key = os.getenv("EMBEDDING_API_KEY") or os.getenv("AI_API_KEY") or ""
        self.embedding_model = os.getenv("EMBEDDING_MODEL", "")
        self.embedding_dim = int(os.getenv("EMBEDDING_DIM", "1024"))
        self.embedding_send_dimensions = _bool("EMBEDDING_SEND_DIMENSIONS", False)
        self.embedding_timeout = float(os.getenv("EMBEDDING_TIMEOUT", "30"))
        # 检索查询的指令前缀（Qwen3-Embedding / E5 等指令式模型推荐；只作用于查询，不影响已入库向量）
        self.embedding_query_instruction = os.getenv("EMBEDDING_QUERY_INSTRUCTION", "").replace("\\n", "\n")

        self.public_base_url = os.getenv("PUBLIC_BASE_URL", "http://localhost:18600").rstrip("/")
        self.public_base_path = urlsplit(self.public_base_url).path.rstrip("/")
        self.query_max_rows = int(os.getenv("QUERY_MAX_ROWS", "50000"))
        self.query_timeout = int(os.getenv("QUERY_TIMEOUT_SECONDS", "60"))
        # 仅缓存数据库字段结构，不缓存查询结果；设为 0 可禁用。
        self.schema_cache_seconds = max(0, float(os.getenv("SCHEMA_CACHE_SECONDS", "300")))
        # MCP 写入查询和预览文件，管理 API 读取预览；容器部署时使用同一个私有卷。
        self.report_work_dir = os.getenv("REPORT_WORK_DIR", "/srv/report-work")
        # 共享部署保留空白业务配置，禁用会改动全局角色和演示 schema 的旧初始化。
        self.seed_demo = _bool("SEED_DEMO", False)
        if self.seed_demo:
            raise ValueError("外部配置库要求 SEED_DEMO=false")
        self.demo_api_base_url = os.getenv("DEMO_API_BASE_URL", "http://api:8000/demo-api")
        self.mcp_port = int(os.getenv("MCP_PORT", "8001"))
        # 默认与管理台共用对外地址，网关按 /mcp 路径转发。
        self.mcp_public_url = os.getenv("MCP_PUBLIC_URL") or f"{self.public_base_url}/mcp"
        self.app_name = os.getenv("APP_NAME", "SmartReportGen")

        self.iam_host = os.getenv("HAIER_IAM_HOST", "https://iama.haier.net").strip().rstrip("/")
        # 浏览器跳转用的 IAM 地址（与服务端访问地址不同时才需要，如经内网代理访问 IAM）
        self.iam_authorize_host = os.getenv("HAIER_IAM_AUTHORIZE_HOST", "").strip().rstrip("/")
        self.iam_client_id = os.getenv("HAIER_IAM_CLIENT_ID", "").strip()
        self.iam_client_secret = os.getenv("HAIER_IAM_CLIENT_SECRET", "").strip()
        self.iam_scope = os.getenv("HAIER_IAM_SCOPE", "read").strip()
        # 需在 IAM 应用中登记的回调地址；留空 = {PUBLIC_BASE_URL}/auth/iam/callback
        self.iam_redirect_uri = os.getenv("IAM_REDIRECT_URI", "").strip()
        self.iam_timeout = float(os.getenv("IAM_TIMEOUT", "10"))
        self.iam_token_cache_seconds = int(os.getenv("IAM_TOKEN_CACHE_SECONDS", "300"))
        # IAM 登录后自动登记员工（无任何权限，待管理员授权）
        self.iam_auto_register = _bool("IAM_AUTO_REGISTER", True)
        # 引导管理员：这些工号首次经 IAM 登录时自动登记为管理员（逗号分隔）
        self.iam_bootstrap_admins = [x.strip() for x in os.getenv("IAM_BOOTSTRAP_ADMINS", "").split(",") if x.strip()]
        # 自动注册的员工默认角色（普通用户）。可对该角色授权，作为所有员工的基础数据权限
        self.default_user_role = os.getenv("DEFAULT_USER_ROLE", "user").strip()
        self.session_hours = max(1, int(os.getenv("SESSION_HOURS", "12")))

    @property
    def postgres_options(self) -> dict:
        """支持原 DATABASE_URL 或独立连接字段，不推断主机、库名、账号或本地默认实例。"""
        if self.database_url:
            try:
                options = conninfo_to_dict(self.database_url.replace("postgresql+psycopg://", "postgresql://", 1))
            except Exception:
                # 驱动错误可能包含原连接串，避免将其写进日志。
                raise RuntimeError("请核对 .env 中的 DATABASE_URL 格式") from None
        else:
            options = self._postgres.copy()
        if not all(options.get(k) for k in ("host", "dbname", "user")):
            raise RuntimeError("请在项目 .env 中配置外部 PostgreSQL 地址、库名和账号")
        options.setdefault("connect_timeout", 5)
        options.setdefault("application_name", "smartreportgen")
        # 明确覆盖连接串里的搜索路径，防止业务表落入其他 schema。
        options["options"] = (options.get("options", "") + f" -c search_path={self.pg_search_path}").strip()
        return options

    def public_path(self, path: str = "/") -> str:
        """把应用内根路径转换为对外访问路径，支持反向代理子路径部署。"""
        path = "/" + str(path or "/").lstrip("/")
        return f"{self.public_base_path}{path}" if self.public_base_path else path

    @property
    def embedding_signature(self) -> str:
        if self.embedding_provider == "openai":
            return f"openai:{self.embedding_model}:{self.embedding_dim}"
        return f"hash:v1:{self.embedding_dim}"


settings = Settings()
