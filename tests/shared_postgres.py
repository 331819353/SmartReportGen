"""在共用 PostgreSQL 的一次回滚事务里为查询测试提供项目专属视图。"""
from contextlib import contextmanager
import os
import re
from threading import RLock
from unittest import SkipTest
from unittest.mock import patch

from sqlalchemy import create_engine

from smartreportgen import db
from smartreportgen.config import settings
from smartreportgen.connectors.sql import SQLConnector


def require_shared_postgres():
    """仅在显式选择共用环境时连接，在任何建表或视图操作前核对实例。"""
    if os.getenv("SRG_TEST_SHARED") != "1" or os.getenv("SRG_ENV") != "test":
        raise SkipTest("共用服务测试需设置 SRG_TEST_SHARED=1 和 SRG_ENV=test")
    db.wait_for_db()


@contextmanager
def query_fixture(views):
    """用固定测试 SQL 生成视图。创建同名对象时直接失败，结束时回滚，不覆盖已有对象。"""
    require_shared_postgres()
    source = {"type": "postgresql", "name": "共用 PG 测试", "config": {"search_path": settings.pg_search_path}}
    engine = create_engine("postgresql+psycopg://", connect_args=settings.postgres_options,
                           isolation_level="REPEATABLE READ")
    try:
        with engine.connect() as connection:
            # SQLAlchemy 关闭连接时自动回滚未提交的事务，视图仅对当前连接可见。
            connection.exec_driver_sql("SET LOCAL lock_timeout = '3s'")
            for name, query in views.items():
                if not re.fullmatch("smartreportgen_test_[a-z0-9_]+", name):
                    raise ValueError("测试视图必须使用项目专属前缀")
                connection.exec_driver_sql(f"CREATE VIEW {db.SCHEMA}.{name} AS {query}",
                                           execution_options={"no_parameters": True})
            lock = RLock()

            @contextmanager
            def connect():
                """线程间串行复用当前事务，让真实 SQL 连接器读到尚未提交的视图。"""
                with lock:
                    yield connection

            with patch("smartreportgen.connectors.sql._build_engine", return_value=engine):
                connector = SQLConnector(source, "")
            with patch.object(engine, "connect", connect):
                yield connector
    finally:
        engine.dispose()
