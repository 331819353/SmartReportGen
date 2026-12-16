"""用两张内存表验证多表取数、完整 JSON 快照和版本数据复用。"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import UUID

from fastapi.testclient import TestClient

from smartreportgen import mcp_server, repo, report_browser, report_data, report_document, report_queries
from smartreportgen.api import app
from smartreportgen.auth import Principal
from smartreportgen.config import settings
from tests.shared_postgres import query_fixture
from smartreportgen.permission import Access


def block(name, ref):
    return f'<script id="{name}" type="application/json" data-srg-snapshot="{ref}"></script>'


def document(*blocks):
    return ('<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body><h1>授权快照</h1>'
            + '\n'.join(blocks) + '<script>document.body.dataset.ready = "1";</script></body></html>')


class ReportSnapshotsTest(unittest.TestCase):
    def setUp(self):
        """在可回滚的共用 PostgreSQL 事务里准备当前测试查询的视图与授权。"""
        self.work = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(settings, "report_work_dir", self.work))
        self.owner = Principal("snapshot-owner")
        self.access = Access(self.owner, tables={1: {"smartreportgen_test_orders", "smartreportgen_test_targets"}})
        self.connector = self.enterContext(query_fixture({
            "smartreportgen_test_orders": "SELECT i AS id, '华东'::text AS region, i AS value "
                                          "FROM generate_series(1,11) i UNION ALL SELECT 99, '华南', 999",
            "smartreportgen_test_targets": "SELECT * FROM (VALUES (1,5),(2,4)) AS t(id,expected)",
        }))
        self.source = {**self.connector.ds, "id": 12, "enabled": True}
        self.dataset = {"id": 1, "datasource_id": 12, "enabled": True, "tables": [
            {"table_name": "smartreportgen_test_orders", "table_description": "实际", "row_filters": [
                {"column": "region", "values": ["华东"]},
            ]},
            {"table_name": "smartreportgen_test_targets", "table_description": "目标", "row_filters": []},
        ]}
        self.enterContext(patch.object(mcp_server, "_access", return_value=self.access))
        self.enterContext(patch.object(mcp_server.repo, "get_dataset", return_value=self.dataset))
        self.enterContext(patch.object(mcp_server.repo, "get_datasource", return_value=self.source))
        self.enterContext(patch.object(report_queries, "access_for", return_value=self.access))
        self.enterContext(patch.object(mcp_server.services, "datasource_for_dataset", return_value=self.source))
        self.enterContext(patch.object(mcp_server.services, "get_connector", return_value=self.connector))
        self.enterContext(patch.object(repo, "require_report_template", side_effect=self._require_template))

    def _require_template(self, principal, template_id, template_version, *, dataset_id=None, connection=None):
        if template_id is None or template_version is None:
            raise repo.Invalid("生成或修订报告必须绑定已保存的报告模板")
        if dataset_id is not None and dataset_id != 1:
            raise repo.Invalid("报告模板关联的业务场景与报告业务场景不一致")
        return {"id": template_id, "name": "快照测试模板", "dataset_id": 1,
                "created_by": self.owner.emp_no, "version": template_version}

    def test_multi_table_inventory_and_join_enforce_same_scope(self):
        first = mcp_server.describe_tables(1, None, limit=1)
        second = mcp_server.describe_tables(1, None, offset=first["next_offset"])
        self.assertEqual([first["tables"][0]["table_name"], second["tables"][0]["table_name"]], ["smartreportgen_test_orders", "smartreportgen_test_targets"])
        self.assertIsNone(second["next_offset"])
        self.assertNotIn("rows", second["tables"][0])
        sql = "SELECT SUM(smartreportgen_test_orders.value), SUM(smartreportgen_test_targets.expected) FROM smartreportgen_test_orders JOIN smartreportgen_test_targets USING (id)"
        joined = mcp_server.run_query(1, sql, None)
        self.assertCountEqual(joined["tables_used"], ["smartreportgen_test_orders", "smartreportgen_test_targets"])
        self.assertEqual(joined["rows"], [[3, 9]])
        self.access.tables[1].remove("smartreportgen_test_targets")
        self.assertEqual(mcp_server.describe_tables(1, None)["total"], 1)
        self.assertEqual(mcp_server.describe_tables(1, None, ["smartreportgen_test_targets"])["error_type"], "permission_denied")
        denied = mcp_server.run_query(1, sql, None, snapshot=True)
        self.assertEqual(denied["error_type"], "permission_denied")
        self.assertEqual(list(Path(self.work).iterdir()), [])

    def test_multiple_snapshots_render_and_preview_is_private(self):
        if not Path(os.getenv("SRG_CHROMIUM_PATH", "/usr/bin/chromium")).is_file():
            self.skipTest("需要部署镜像中的 Chromium")
        self.addCleanup(report_browser.close_pool)
        # 两个独立模块并发取数，快照发布后仍能在同一离线文档中完整读取各自的数据。
        with ThreadPoolExecutor(max_workers=2) as pool:
            orders_job = pool.submit(mcp_server.run_query, 1, "SELECT * FROM smartreportgen_test_orders ORDER BY id", None,
                                     snapshot=True, sample_rows=2)
            targets_job = pool.submit(mcp_server.run_query, 1, "SELECT * FROM smartreportgen_test_targets", None,
                                      snapshot=True, sample_rows=0)
            orders, targets = orders_job.result(), targets_job.result()
        self.assertNotEqual(orders["snapshot_id"], targets["snapshot_id"])
        self.assertEqual(orders["row_count"], 11)
        self.assertEqual(len(orders["sample_rows"]), 2)
        self.assertEqual(targets["sample_rows"], [])
        self.assertNotIn("rows", orders)
        draft = document(block("orders", orders["snapshot_id"]), block("targets", targets["snapshot_id"]))
        expected = report_document.enforce_offline_policy(report_data.embed(draft, self.owner.emp_no))
        preview = mcp_server.preview_report_html(draft, None, dataset_id=1, template_id=1, template_version=1)
        self.assertTrue(preview["ok"], preview)
        self.assertNotIn("html", preview)
        self.assertNotIn(orders["snapshot_id"], expected)
        self.assertIn('[11,"华东",11]', expected)
        self.assertIn("[[1,5],[2,4]]", expected)
        with patch("smartreportgen.api.auth.verify_bearer") as auth:
            # 不启动应用生命周期或访问业务数据库。仅用模拟 IAM 身份测试实际 HTTP 路由。
            client = TestClient(app)
            path = "/reports/preview/" + preview["url"].rsplit("/", 1)[-1]
            auth.return_value = self.owner
            response = client.get(path, params={"download": True}, headers={"Authorization": "Bearer test"})
            self.assertEqual(response.text, expected)
            self.assertIn("attachment", response.headers["Content-Disposition"])
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            auth.return_value = Principal("another-employee", is_admin=True)
            self.assertEqual(client.get(path, headers={"Authorization": "Bearer test"}).status_code, 404)
            self.assertEqual(client.get(path).status_code, 401)

    def test_refuse_truncated_query_and_keep_small_sample(self):
        result = mcp_server.run_query(1, "SELECT * FROM smartreportgen_test_orders", None, limit=3, snapshot=True)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["row_count"], 3)
        self.assertNotIn("snapshot_id", result)
        self.assertNotIn("rows", result)
        self.assertEqual(list(Path(self.work).iterdir()), [])
        payload = "中" * 10000
        snapshot = report_data.save_query(self.owner.emp_no, ["text"], [[payload]], 1)
        self.assertTrue(snapshot["sample_limited"])
        self.assertEqual(snapshot["sample_rows"], [])
        file = next(Path(self.work).glob("*.json"))
        self.assertEqual(json.loads(file.read_text())["rows"], [[payload]])

    def test_escape_json_and_reuse_after_snapshot_expires(self):
        dangerous = "</script><script>alert(1)</script>"
        snapshot = report_data.save_query(self.owner.emp_no, ["text"], [[dangerous]], 1)
        draft = document(block("data", snapshot["snapshot_id"]))
        with self.assertRaisesRegex(report_data.ReportDataError, "快照不可用"):
            report_data.embed(draft, "other")
        expanded = report_data.embed(draft, self.owner.emp_no)
        self.assertNotIn(dangerous, expanded)
        self.assertIn(r"\u003c/script>", expanded)
        skeleton = report_data.for_edit(expanded)
        self.assertIn(block("data", "base"), skeleton)
        ref = UUID(snapshot["snapshot_id"])
        path = next(Path(self.work).glob(f"*-{ref.hex}.json"))
        past = time.time() - report_data.TTL_SECONDS - 1
        os.utime(path, (past, past))
        with self.assertRaisesRegex(report_data.ReportDataError, "已过期"):
            report_data.embed(draft, self.owner.emp_no)
        self.assertEqual(report_data.embed(skeleton, "editor", expanded), expanded)
        with self.assertRaisesRegex(report_data.ReportDataError, "基准版本没有"):
            report_data.embed(skeleton, "editor")

    def test_reject_snapshot_id_conflicts_during_preview_and_save(self):
        snapshot = report_data.save_query(self.owner.emp_no, ["value"], [[42]], 0, origin={
            "scope": report_queries.scope_for(1, self.dataset, self.source, ["smartreportgen_test_orders"])
        })
        data = block("forecast", snapshot["snapshot_id"])
        for draft in (
            document('<section id="fore&#99;ast">预测</section>', data),
            document(data, '<input id="forecast" />'),
        ):
            with self.subTest(draft=draft):
                preview = mcp_server.preview_report_html(draft, None, dataset_id=1, template_id=1, template_version=1)
                saved = mcp_server.save_report("测试报告", None, html=draft, dataset_id=1,
                                             template_id=1, template_version=1)
                self.assertFalse(preview["ok"])
                self.assertIn("数据块 id 与页面元素重复：forecast", saved["error"])
                self.assertIn("数据块 id 与页面元素重复：forecast", preview["error"])
        # 静态 template 的普通元素不与主文档争用 id；数据块本身必须在主文档中。
        valid = document('<template><section id="forecast"></section></template>', data)
        with patch.object(report_browser, "verify_html", return_value={"status": "passed"}):
            self.assertTrue(mcp_server.preview_report_html(valid, None, dataset_id=1,
                                                           template_id=1, template_version=1)["ok"])
        inert = document(f"<template>{data}</template>")
        self.assertIn("数据块位于 template 内", mcp_server.preview_report_html(
            inert, None, dataset_id=1, template_id=1, template_version=1)["error"])

    def test_can_correct_an_existing_snapshot_id_conflict(self):
        # 旧报告的已内联数据仍可读出，修订时可保留数据块 id 并修正冲突元素。
        embedded = block("forecast", "embedded").replace("></script>", '>{"columns":["value"],"rows":[[42]]}</script>')
        old = document('<section id="forecast"></section>', embedded)
        revised = report_data.for_edit(old).replace('<section id="forecast">', '<section id="forecast-section">')
        self.assertEqual(report_data.embed(revised, "editor", old),
                         old.replace('<section id="forecast">', '<section id="forecast-section">'))

    def test_placeholder_style_vendor_asset_embed_and_for_edit(self):
        with patch.object(mcp_server, "_principal", return_value=self.owner), \
                patch.object(mcp_server.repo, "style_rules_for", return_value={
                    "business_scenario": "测试场景", "precedence": "p", "reporting_rules": [],
                    "specified": {"theme": {"color-brand": "#123456"}, "theme_sources": {}, "items": []},
                    "general_rules": [], "scenario_rules": [], "warnings": [],
                }):
            compact = mcp_server.get_style_rules("测试场景", None, include_css=False)
        self.assertTrue(compact["ok"], compact)
        self.assertNotIn("css", compact["builtin_style"])
        style_id = compact["builtin_style"]["style_id"]
        snap = report_data.save_query(self.owner.emp_no, ["v"], [[7]], 0)["snapshot_id"]
        draft = (
            f'<!doctype html><html><head><meta charset="utf-8">'
            f'<style data-srg-style="{style_id}"></style>'
            f'<style>.srg-up{{color:var(--srg-up)}}</style></head><body>'
            f'<script type="application/json" id="d" data-srg-snapshot="{snap}"></script>'
            f'<script data-srg-vendor="echarts"></script>'
            f'<script id="srg-formatters" data-srg-asset="report-formatters.js"></script>'
            f'<script>const x = 1;</script></body></html>'
        )
        expanded = report_data.embed(draft, self.owner.emp_no)
        self.assertIn('data-srg-style="embedded"', expanded)
        self.assertIn("#123456", expanded)
        self.assertIn('data-srg-vendor="embedded"', expanded)
        self.assertIn('echarts', expanded)
        self.assertIn('data-srg-asset="embedded"', expanded)
        self.assertIn("SrgDisplay", expanded)
        skeleton = report_data.for_edit(expanded)
        self.assertIn('data-srg-style="base"', skeleton)
        self.assertIn('data-srg-snapshot="base"', skeleton)
        self.assertIn('data-srg-vendor="echarts"', skeleton)
        self.assertIn('data-srg-asset="report-formatters.js"', skeleton)
        self.assertEqual(report_data.embed(skeleton, "editor", expanded), expanded)
        # 基准存在多个无 id 的内嵌样式块时，未指定 id 的 data-srg-style="base" 应拒绝。
        ambiguous_base = expanded.replace("</head>", '<style data-srg-style="embedded">body{margin:1px}</style></head>')
        with self.assertRaisesRegex(report_data.ReportDataError, "样式块"):
            report_data.embed(skeleton, "editor", ambiguous_base)

    def test_snapshot_query_returns_up_to_200_sample_rows_without_truncation(self):
        self.dataset["tables"][0]["table_name"] = "smartreportgen_test_many_orders"
        self.access.tables[1].add("smartreportgen_test_many_orders")
        with query_fixture({"smartreportgen_test_many_orders":
                            "SELECT i AS id, '华东'::text AS region, i AS value FROM generate_series(1,100) i"}) as big, \
                patch.object(mcp_server.services, "get_connector", return_value=big):
            res = mcp_server.run_query(1, "SELECT id, region, value FROM smartreportgen_test_many_orders ORDER BY id",
                                       None, snapshot=True, sample_rows=100)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["row_count"], 100)
        self.assertEqual(len(res["sample_rows"]), 100)
        self.assertFalse(res["sample_limited"])


if __name__ == "__main__":
    unittest.main()
