"""用共用 PostgreSQL 验证过滤、SQL 作用域与场景权限；无需业务数据。"""
import unittest
from unittest.mock import patch

from tests.shared_postgres import query_fixture
from smartreportgen.connectors.base import ConnectorError
from smartreportgen.auth import Principal
from smartreportgen.permission import PermissionDenied, access_for
from smartreportgen.scenario_filters import query_in_scenario, table_filters
from smartreportgen.services import describe_table, source_scene_values


class ScenarioFiltersTest(unittest.TestCase):
    def setUp(self):
        """在可回滚的共用 PostgreSQL 事务里准备当前测试查询的视图与授权。"""
        self.connector = self.enterContext(query_fixture({
            "smartreportgen_test_sales": """
                SELECT * FROM (VALUES (1,'华东',1,10), (2,'华南',1,20), (3,'华北',1,999),
                    (4,'华东',0,999), (5,NULL,1,5), (6,'O''Reilly -- x%',1,4))
                AS sales(id,region,"Status",amount)""",
            "smartreportgen_test_lookup": "SELECT * FROM (VALUES (1,'Y'),(2,'N'),(3,'Y')) AS t(id,valid)",
        }))
        self.source = self.connector.ds
        self.dataset = {"tables": [
            {"table_name": "smartreportgen_test_sales", "row_filters": [
                {"column": "region", "values": ["华东", "华南", "O'Reilly -- x%", None]},
                {"column": "Status", "values": ["1"]},
            ]},
            {"table_name": "smartreportgen_test_lookup", "row_filters": [{"column": "valid", "values": ["Y"]}]},
        ]}

    def run_sql(self, sql, allowed=None):
        return query_in_scenario(self.source, self.dataset, sql, 30, self.connector, allowed)["rows"]

    def test_filter_before_aggregation_and_preserve_values(self):
        self.assertEqual(self.run_sql("SELECT COUNT(*), SUM(amount) FROM smartreportgen_test_sales"), [[4, 39]])

    def test_join_filters_both_tables_without_removing_unmatched_rows(self):
        self.assertEqual(
            self.run_sql("SELECT s.id, l.valid FROM smartreportgen_test_sales s LEFT JOIN smartreportgen_test_lookup l ON l.id = s.id ORDER BY s.id"),
            [[1, "Y"], [2, None], [5, None], [6, None]],
        )

    def test_cte_shadowing_and_repeated_references(self):
        self.assertEqual(self.run_sql("WITH smartreportgen_test_sales AS (SELECT * FROM smartreportgen_test_sales) SELECT COUNT(*) FROM smartreportgen_test_sales"), [[4]])
        self.assertEqual(self.run_sql(
            "SELECT s.id FROM smartreportgen_test_sales s WHERE EXISTS "
            "(WITH smartreportgen_test_sales AS (SELECT * FROM smartreportgen_test_lookup) SELECT * FROM smartreportgen_test_sales WHERE smartreportgen_test_sales.id = s.id)"
        ), [[1]])
        self.assertEqual(self.run_sql(
            "SELECT COUNT(*) FROM (SELECT id FROM smartreportgen_test_sales UNION ALL SELECT id FROM smartreportgen_test_sales) q"
        ), [[8]])

    def test_refuse_out_of_scope_and_ungranted_tables(self):
        for sql, allowed in [("SELECT * FROM smartreportgen_test_lookup", {"smartreportgen_test_sales"}), ("SELECT * FROM missing", None),
                             ("SELECT * FROM read_json_auto('/tmp/unapproved.json')", None)]:
            with self.subTest(sql=sql), self.assertRaises(PermissionDenied):
                self.run_sql(sql, allowed)

    def test_profile_uses_filtered_count_samples_and_extrema(self):
        with patch("smartreportgen.services.get_connector", return_value=self.connector):
            result = describe_table(self.source, "smartreportgen_test_sales", sample_rows=2, profile_rows=2, dataset=self.dataset)
        self.assertEqual(result["row_count"], 4)
        amount = next(c for c in result["profile"] if c["column"] == "amount")
        self.assertEqual((amount["full_min"], amount["full_max"]), (4, 20))

    def test_validate_column_and_values(self):
        columns = self.connector.columns("smartreportgen_test_sales")
        self.assertEqual(table_filters([{"column": "status", "values": [1]}], "smartreportgen_test_sales", columns),
                         [{"column": "Status", "values": [1]}])
        for rule in [{"column": "missing", "values": [1]}, {"column": "Status", "values": []},
                     {"column": "Status", "values": [{"raw_sql": "1=1"}]}]:
            with self.subTest(rule=rule), self.assertRaises(ConnectorError):
                table_filters([rule], "smartreportgen_test_sales", columns)

    def test_personal_scene_filters_intersect_the_fixed_source_range(self):
        self.dataset["tables"][0]["source_row_filters"] = [{"column": "region", "values": ["华东"]}]
        result = self.run_sql("SELECT id FROM smartreportgen_test_sales")
        self.assertEqual(result, [[1]])

    def test_personal_scene_filter_picker_reads_only_authorized_rows(self):
        policy = {"table_name": "smartreportgen_test_sales", "source_row_filters": [{"column": "region", "values": ["华东", "华南"]}]}
        with patch("smartreportgen.services.get_connector", return_value=self.connector):
            first = source_scene_values(self.source, policy, "region", "", 1, 0)
            self.assertEqual(first, {"values": ["华东"], "has_more": True})
            second = source_scene_values(self.source, policy, "region", "", 1, 1)
            self.assertEqual(second, {"values": ["华南"], "has_more": False})
            self.assertEqual(source_scene_values(self.source, policy, "region", "华北", 10, 0)["values"], [])

    def test_personal_scene_access_respects_current_source_policy(self):
        principal = Principal("owner", roles=["analyst"])
        config = {"scenario_tables": [{"table_name": "smartreportgen_test_sales", "roles": ["analyst"]},
                                      {"table_name": "smartreportgen_test_lookup", "employees": ["other"]}]}
        rows = [{"dataset_id": 11, "owner_emp_no": None, "datasource_id": 8, "table_name": "smartreportgen_test_lookup", "config": None},
                {"dataset_id": 12, "owner_emp_no": "owner", "datasource_id": 8, "table_name": "smartreportgen_test_sales", "config": config},
                {"dataset_id": 12, "owner_emp_no": "owner", "datasource_id": 8, "table_name": "smartreportgen_test_lookup", "config": config}]
        for row in rows:
            row.update(granted=True, access_level=None)
        with patch("smartreportgen.permission.db.fetchall", return_value=rows):
            self.assertEqual(access_for(principal).tables, {11: {"smartreportgen_test_lookup"}, 12: {"smartreportgen_test_sales"}})
            principal.roles.clear()
            self.assertEqual(access_for(principal).tables, {11: {"smartreportgen_test_lookup"}})

    def test_value_options_use_source_values_and_keep_null(self):
        first = self.connector.distinct_values("smartreportgen_test_sales", "region", "", 2, 0)
        self.assertEqual(first, {"values": [None, "O'Reilly -- x%"], "has_more": True})
        self.assertEqual(self.connector.distinct_values("smartreportgen_test_sales", "region", "", 2, 2)["values"], ["华东", "华北"])
        self.assertEqual(self.connector.distinct_values("smartreportgen_test_sales", "region", "X%", 10, 0)["values"], ["O'Reilly -- x%"])
        self.assertEqual(self.connector.distinct_values("smartreportgen_test_sales", "Status", "", 10, 0)["values"], [0, 1])
        with self.assertRaises(ConnectorError):
            self.connector.distinct_values("smartreportgen_test_sales", "missing", "", 10, 0)


if __name__ == "__main__":
    unittest.main()
