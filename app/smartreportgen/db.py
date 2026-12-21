"""连接已有 PostgreSQL，管理 SmartReportGen 专属 schema 的表与索引。"""
from __future__ import annotations

import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from .config import settings

# 标识符不能作为普通参数绑定。统一让驱动引用配置值，显式限定元数据表，避免跨 schema 回退。
SCHEMA = sql.Identifier(settings.pg_schema).as_string()
_pool: ConnectionPool | None = None

# 这是运行时依赖的关系名，只用于读取系统目录，不用于生成或修复数据库结构。
REQUIRED_TABLES = (
    "setting", "employee", "iam_session", "table_grant", "datasource", "dataset", "dataset_table",
    "dataset_share", "style_rule", "report_template", "report_template_version", "report_template_share",
    "report", "report_version", "report_alias", "report_selection", "report_share", "static_asset",
    "share_link", "share_link_claim",
)


def pool() -> ConnectionPool:
    """在进程中复用同一连接池，确保每条连接从建立起就应用项目搜索路径。"""
    global _pool
    if _pool is None:
        _pool = ConnectionPool(
            min_size=1,
            max_size=10,
            kwargs={**settings.postgres_options, "row_factory": dict_row, "autocommit": True},
            open=True,
        )
    return _pool


@contextmanager
def conn() -> Iterator[psycopg.Connection]:
    with pool().connection() as c:
        yield c


def fetchall(sql: str, params: Any = None) -> list[dict]:
    with conn() as c:
        return c.execute(sql, params).fetchall()


def fetchone(sql: str, params: Any = None) -> dict | None:
    with conn() as c:
        return c.execute(sql, params).fetchone()


def execute(sql: str, params: Any = None) -> None:
    with conn() as c:
        c.execute(sql, params)


def jsonb(v: Any) -> Jsonb:
    return Jsonb(v)


def get_setting(key: str) -> str | None:
    row = fetchone(f"SELECT value FROM {SCHEMA}.setting WHERE key=%s", (key,))
    return row["value"] if row else None


def set_setting(key: str, value: str) -> None:
    execute(
        f"INSERT INTO {SCHEMA}.setting(key, value) VALUES (%s, %s) "
        "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
        (key, value),
    )


def _check_server(c: psycopg.Connection) -> None:
    """先核实外部实例，再执行任何 DDL。首次运行时项目 schema 可以尚不存在。"""
    identity = c.execute(
        "SELECT current_database(), current_user, EXISTS ("
        "SELECT 1 FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace)"
    ).fetchone()
    pg = settings.postgres_options
    if identity != (pg["dbname"], pg["user"], True):
        raise RuntimeError("请核对 .env 中的 PostgreSQL 库名、账号和已启用的 public.vector 扩展")


def _check_schema(c: psycopg.Connection) -> None:
    """核对初始化后的项目表及向量列。配置冲突直接报错，由事务回滚本次结构变更。"""
    if c.execute("SELECT current_schema()").fetchone() != (settings.pg_schema,):
        raise RuntimeError("项目 schema 或搜索路径不正确")
    tables = c.execute(
        "SELECT tablename FROM pg_tables WHERE schemaname=%s", (settings.pg_schema,)
    ).fetchall()
    missing = set(REQUIRED_TABLES) - {name for name, in tables}
    if missing:
        raise RuntimeError("外部配置库缺少表：" + ", ".join(sorted(missing)))
    # LIMIT 0 只检查会话列是否可用，不读取任何员工的凭证。
    c.execute(f"SELECT id_hash, emp_no, iam_token, expires_at FROM {SCHEMA}.iam_session LIMIT 0")
    dims = c.execute(
        "SELECT attrelid::regclass::text, atttypmod FROM pg_attribute "
        f"WHERE attrelid IN ('{SCHEMA}.dataset'::regclass, '{SCHEMA}.style_rule'::regclass) "
        "AND attname='embedding' AND atttypid='public.vector'::regtype AND NOT attisdropped"
    ).fetchall()
    if len(dims) != 2 or any(dim != settings.embedding_dim for _, dim in dims):
        raise RuntimeError("外部库的向量列与 EMBEDDING_DIM 不匹配，请核对配置。启动不会修改向量列")


def _connect() -> psycopg.Connection:
    """首次连接失败时最多重试五次。结构或权限错误不重试，避免重复执行迁移。"""
    for attempt in range(6):
        try:
            return psycopg.connect(**settings.postgres_options)
        except psycopg.OperationalError:
            if attempt == 5:
                raise RuntimeError("无法连接外部 PostgreSQL，请检查连接配置与服务状态") from None
            time.sleep(2)


def _initialize_schema(c: psycopg.Connection) -> bool:
    """同一事务内校验外部服务、串行建表和建索引，返回是否需要更新所有项目向量。"""
    _check_server(c)
    c.execute("SELECT pg_advisory_xact_lock(hashtext(%s), 1)", (settings.pg_schema,))
    dim = settings.embedding_dim
    ddl = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
    c.execute(ddl.replace("{schema}", SCHEMA).replace("{dim}", str(dim)))
    _check_schema(c)
    # pgvector 的 vector 类型 HNSW 索引最多支持 2000 维。更高维度仍可执行精确检索。
    if dim <= 2000:
        c.execute(
            f"CREATE INDEX IF NOT EXISTS dataset_embedding_hnsw ON {SCHEMA}.dataset "
            "USING hnsw (embedding public.vector_cosine_ops)"
        )
    signature = c.execute(f"SELECT value FROM {SCHEMA}.setting WHERE key='embedding_signature'").fetchone()
    return not signature or signature[0] != settings.embedding_signature


def init_db() -> bool:
    """只有 API 负责初始化项目结构。连接退出时整体提交或回滚并释放事务锁。"""
    with _connect() as c:
        return _initialize_schema(c)


def wait_for_db() -> None:
    """MCP 与集成测试复用 API 初始化后的对象，仅进行只读核对。"""
    with _connect() as c:
        c.read_only = True
        _check_server(c)
        _check_schema(c)


def check_database() -> None:
    """健康检查验证连接池能访问项目表，不要求管理数据库进程或容器的权限。"""
    fetchone(f"SELECT 1 FROM {SCHEMA}.setting LIMIT 0")
