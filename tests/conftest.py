"""共用服务集成测试只连接已初始化的项目 schema，禁止建立独立测试库。"""
from contextlib import contextmanager
from threading import RLock

import pytest

from smartreportgen import db
from tests.shared_postgres import require_shared_postgres


@pytest.fixture
def shared_postgres(monkeypatch):
    """显式启用后核对共用实例，让测试及其 API 请求共用同一条连接，退出时回滚所有写入。"""
    require_shared_postgres()
    with db.conn() as connection, connection.transaction(force_rollback=True):
        lock = RLock()

        @contextmanager
        def test_connection():
            """嵌套的仓库操作在外层事务中使用保存点，连接由测试夹具统一释放。"""
            # 多线程修订报告时，避免不同线程交叉释放同一连接上的保存点。
            with lock:
                yield connection

        monkeypatch.setattr(db, "conn", test_connection)
        yield connection
