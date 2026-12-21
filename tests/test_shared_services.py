"""外部 PostgreSQL 接入检查。真实连接需显式设置 SRG_TEST_SHARED=1 和 SRG_ENV=test。"""
from contextlib import nullcontext
import os
from unittest import TestCase, main, skipUnless
from unittest.mock import patch
from uuid import uuid4

import psycopg

from smartreportgen import auth, db
from smartreportgen.config import Settings, settings


class ExternalSettingsTests(TestCase):
    """缺少外部连接配置时必须停止，不能启用旧项目数据库。"""

    def test_missing_connection_is_rejected(self):
        """空配置不能回退到 localhost 或旧的项目数据库容器。"""
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(RuntimeError):
            _ = Settings().postgres_options

    def test_external_connection_fields_and_url(self):
        """只检查参数解析，不连接示例地址。外部地址和库名不受本机容器名称限制。"""
        env = {"POSTGRES_HOST": "db.example.invalid", "POSTGRES_PORT": "6543", "POSTGRES_DB": "reports",
               "POSTGRES_USER": "report_app", "PG_SCHEMA": "reporting"}
        with patch.dict(os.environ, env, clear=True):
            opts = Settings().postgres_options
            self.assertEqual((opts["host"], opts["port"], opts["dbname"], opts["user"]),
                             ("db.example.invalid", "6543", "reports", "report_app"))
            self.assertEqual(opts["options"], "-c search_path=reporting,public")
            os.environ["DATABASE_URL"] = "postgresql://external@pg.example.invalid:5432/other?sslmode=require"
            opts = Settings().postgres_options
            self.assertEqual((opts["host"], opts["dbname"], opts["sslmode"]), ("pg.example.invalid", "other", "require"))
            self.assertEqual(opts["options"], "-c search_path=reporting,public")

    def test_project_schema_is_configurable(self):
        """配置可以更换项目命名空间，公共和系统命名空间、多路径及超长名称均拒绝。"""
        with patch.dict(os.environ, {"PG_SCHEMA": "smartreportgen_example"}):
            cfg = Settings()
            self.assertEqual(cfg.pg_schema, "smartreportgen_example")
            self.assertEqual(cfg.pg_search_path, "smartreportgen_example,public")
        for name in ("public", "information_schema", "pg_catalog", "pg_temp", "a,public", "a.b", "x" * 64):
            with self.subTest(name=name), patch.dict(os.environ, {"PG_SCHEMA": name}), self.assertRaises(ValueError):
                Settings()

    def test_demo_initialization_is_disabled(self):
        """启用旧演示开关不能创建演示库、角色或数据。"""
        with patch.dict(os.environ, {"SEED_DEMO": "true"}), self.assertRaises(ValueError):
            Settings()


@skipUnless(os.getenv("SRG_TEST_SHARED") == "1" and os.getenv("SRG_ENV") == "test", "需显式启用外部库测试")
class ExternalPostgresTests(TestCase):
    """只访问已登记的项目 schema，测试写入全部在外层事务回滚。"""

    def test_repeat_initialization_preserves_objects_and_data(self):
        """在同一回滚事务内运行两次初始化，核对已有表、索引、序列和项目配置均保留。"""
        key = "srg-test-" + uuid4().hex
        objects = (
            "SELECT relname, oid FROM pg_class WHERE relnamespace=current_schema()::regnamespace "
            "AND relkind IN ('r','i','S')"
        )
        with psycopg.connect(**settings.postgres_options) as c, c.transaction(force_rollback=True):
            c.execute("SET LOCAL lock_timeout='5s'")
            db._initialize_schema(c)
            c.execute(f"INSERT INTO {db.SCHEMA}.setting(key,value) VALUES (%s,'keep')", (key,))
            before = dict(c.execute(objects).fetchall())
            self.assertTrue(set(db.REQUIRED_TABLES) <= before.keys())
            self.assertIn("dataset_kw_all_gin", before)
            self.assertIn("iam_session_expiry", before)
            if settings.embedding_dim <= 2000:
                self.assertIn("dataset_embedding_hnsw", before)
            db._initialize_schema(c)
            self.assertEqual(before, dict(c.execute(objects).fetchall()))
            row = c.execute(f"SELECT value FROM {db.SCHEMA}.setting WHERE key=%s", (key,)).fetchone()
            self.assertEqual(row, ("keep",))

    def test_read_only_preflight(self):
        """验证 MCP 的启动检查在数据库只读事务中可完成，并核实项目搜索路径和外键范围。"""
        db.wait_for_db()
        db.check_database()
        with psycopg.connect(**settings.postgres_options) as c:
            c.read_only = True
            self.assertEqual(c.execute("SHOW transaction_read_only").fetchone(), ("on",))
            self.assertEqual(c.execute("SHOW search_path").fetchone(), (settings.pg_search_path,))
            db._check_schema(c)
            self.assertIsNone(c.execute(
                "SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid "
                "WHERE c.contype='f' AND c.connamespace=current_schema()::regnamespace "
                "AND t.relnamespace<>c.connamespace LIMIT 1").fetchone())

    def test_dimension_mismatch_never_changes_the_schema(self):
        """配置不匹配时只返回错误，恢复配置后原有向量列可直接通过检查。"""
        with psycopg.connect(**settings.postgres_options) as c:
            c.read_only = True
            db._check_schema(c)
            with patch.object(settings, "embedding_dim", settings.embedding_dim + 1):
                with self.assertRaisesRegex(RuntimeError, "EMBEDDING_DIM"):
                    db._check_schema(c)
            db._check_schema(c)

    def test_session_lifetime_and_revocation(self):
        """确认原有 PG 加密会话支持核验和注销。只在事务内写入测试员工，不联系真实 IAM。"""
        emp_no, token = "srg-test-" + uuid4().hex, uuid4().hex
        with db.conn() as c, c.transaction(force_rollback=True), patch.object(db, "conn", return_value=nullcontext(c)):
            c.execute(f"INSERT INTO {db.SCHEMA}.employee(emp_no) VALUES (%s)", (emp_no,))
            sid = auth.start_session(emp_no, token, 60)
            row = db.fetchone(
                "SELECT iam_token <> %s AS encrypted, expires_at > now() AS valid "
                f"FROM {db.SCHEMA}.iam_session WHERE id_hash=%s", (token, auth._session_digest(sid)))
            self.assertEqual(row, {"encrypted": True, "valid": True})
            with patch.object(auth, "verify_iam_token", return_value=auth.Principal(emp_no)) as verify:
                self.assertEqual(auth.verify_session(sid).emp_no, emp_no)
                verify.assert_called_once_with(token, via="session", register=None)
            auth.end_session(sid)
            self.assertIsNone(auth.verify_session(sid))
        self.assertIsNone(db.fetchone(f"SELECT 1 FROM {db.SCHEMA}.employee WHERE emp_no=%s", (emp_no,)))


if __name__ == "__main__":
    main(verbosity=2)
