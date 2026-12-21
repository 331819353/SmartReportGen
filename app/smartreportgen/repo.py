"""各类元数据的增删改查与检索索引维护。"""
from __future__ import annotations

import json
import logging
import re
import secrets
from hashlib import sha256
from html import escape
from typing import Any
from uuid import UUID, uuid4

from markdown_it import MarkdownIt

from . import crypto, db, permission, report_data
from .auth import Principal
from .config import settings
from .connectors import SUPPORTED_TYPES, ConnectorError, drop_connector, get_connector
from .connectors.sql import oracle_schema
from .embedding import EmbeddingError, embed_many, to_pgvector
from .permission import Access, PermissionDenied, source_scene_tables
from .report_document import report_document_error
from .scenario_filters import effective_filters, table_filters, table_sql
from .textproc import add_words, scenario_tokens, tokenize

log = logging.getLogger(__name__)


class NotFound(LookupError):
    pass


class Invalid(ValueError):
    pass


def _one(row: dict | None, what: str) -> dict:
    if not row:
        raise NotFound(f"{what}不存在")
    return row


# ============================ 数据源 ============================
DS_COLS = "id, name, type, config, description, enabled, created_at, updated_at, (secret IS NOT NULL) AS has_secret"


def list_datasources() -> list[dict]:
    return db.fetchall(f"SELECT {DS_COLS} FROM {db.SCHEMA}.datasource ORDER BY id")


def get_datasource(ds_id: int, with_secret: bool = False, *, connection=None) -> dict:
    cols = "*" if with_secret else DS_COLS
    sql = f"SELECT {cols} FROM {db.SCHEMA}.datasource WHERE id=%s"
    row = connection.execute(sql, (ds_id,)).fetchone() if connection is not None else db.fetchone(sql, (ds_id,))
    return _one(row, "数据源")


def find_datasource(ref: Any) -> dict:
    """按 id 或名称查找（含密文）。"""
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        return get_datasource(int(ref), with_secret=True)
    return _one(db.fetchone(f"SELECT * FROM {db.SCHEMA}.datasource WHERE name=%s", (ref,)), f"数据源 {ref}")


def _validate_ds(data: dict) -> None:
    if not (data.get("name") or "").strip():
        raise Invalid("名称不能为空")
    if data.get("type") not in SUPPORTED_TYPES:
        raise Invalid(f"type 必须是 {SUPPORTED_TYPES} 之一")
    cfg = data.get("config") or {}
    if not isinstance(cfg, dict):
        raise Invalid("config 必须是对象")
    if data["type"] == "api" and not cfg.get("base_url"):
        raise Invalid("API 数据源需要 config.base_url")
    if data["type"] != "api" and not cfg.get("host"):
        raise Invalid("数据库数据源需要 config.host")
    if data["type"] == "oracle":
        oracle_schema(cfg)
    for k in ("password", "token"):
        if k in cfg:
            raise Invalid(f"不要把 {k} 放在 config 中，请使用 secret 字段")
    _validate_source_scene_tables(data)


def _validate_source_scene_tables(data: dict) -> None:
    """数据源配置同时登记可供员工创建个人场景的表和不可放宽的行范围。"""
    config = data.get("config") or {}
    policies = config.get("scenario_tables", [])
    if not isinstance(policies, list) or len(policies) > 500:
        raise Invalid("可建场景的表须为数组，最多 500 项")
    used = set()
    for item in policies:
        if not isinstance(item, dict) or set(item) - {"table_name", "description", "roles", "employees", "row_filters"}:
            raise Invalid("可建场景的表须包含表名、员工或角色，以及可选的固定行范围")
        name = item.get("table_name")
        if not isinstance(name, str) or not name or name != name.strip() or name.casefold() in used or "\x00" in name:
            raise Invalid("可建场景的表名须有效且唯一")
        used.add(name.casefold())
        try:
            table_sql(data["type"], name)
            for key in ("roles", "employees"):
                values = item.get(key, [])
                if not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() or v != v.strip()
                                                       or "\x00" in v for v in values):
                    raise Invalid("员工工号和角色须为有效字符串数组")
            if not item.get("roles") and not item.get("employees"):
                raise Invalid(f"{name}：请指定可引用该表的员工或角色")
            if not isinstance(item.get("description", ""), str):
                raise Invalid(f"{name}：表描述须为文本")
            rules = item.get("row_filters", [])
            fields = [{"name": rule.get("column")} for rule in rules if isinstance(rule, dict)] if isinstance(rules, list) else []
            table_filters(rules, name, fields)
        except ConnectorError as exc:
            raise Invalid(str(exc)) from exc


def create_datasource(data: dict) -> dict:
    _validate_ds(data)
    row = db.fetchone(
        f"INSERT INTO {db.SCHEMA}.datasource(name, type, config, secret, description, enabled) "
        f"VALUES (%s,%s,%s,%s,%s,%s) RETURNING {DS_COLS}",
        (data["name"].strip(), data["type"], db.jsonb(data.get("config") or {}), crypto.encrypt(data.get("secret")),
         data.get("description") or "", data.get("enabled", True)),
    )
    return row


def update_datasource(ds_id: int, data: dict) -> dict:
    cur = get_datasource(ds_id, with_secret=True)
    merged = {**cur, **{k: v for k, v in data.items() if k != "secret"}}
    _validate_ds(merged)
    secret = cur["secret"]
    if data.get("secret"):
        secret = crypto.encrypt(data["secret"])
    elif data.get("clear_secret"):
        secret = None
    row = db.fetchone(
        f"UPDATE {db.SCHEMA}.datasource SET name=%s, type=%s, config=%s, secret=%s, description=%s, enabled=%s, "
        f"updated_at=now() WHERE id=%s RETURNING {DS_COLS}",
        (merged["name"].strip(), merged["type"], db.jsonb(merged.get("config") or {}), secret,
         merged.get("description") or "", merged.get("enabled", True), ds_id),
    )
    drop_connector(ds_id)
    return row


def delete_datasource(ds_id: int) -> None:
    used = db.fetchone(f"SELECT count(*) AS n FROM {db.SCHEMA}.dataset WHERE datasource_id=%s", (ds_id,))
    if used and used["n"]:
        raise Invalid(f"仍有 {used['n']} 个数据集引用该数据源，无法删除")
    db.execute(f"DELETE FROM {db.SCHEMA}.datasource WHERE id=%s", (ds_id,))
    drop_connector(ds_id)


# ============================ 数据集 ============================
MAX_ANALYSIS_FILE_BYTES = 1 * 1024 * 1024


def _normalize_md_filename(filename: str | None) -> str:
    if not isinstance(filename, str):
        raise Invalid("仅支持上传 .md 格式的分析思路文件")
    name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
    if "\x00" in name or any(ord(ch) < 32 for ch in name) or len(name) > 200:
        raise Invalid("分析思路文件名无效")
    if not name.lower().endswith(".md") or len(name) <= 3:
        raise Invalid("仅支持上传 .md 格式的分析思路文件")
    return name


def _normalize_analysis_markdown(content: str | bytes) -> str:
    if isinstance(content, (bytes, bytearray)):
        raw = bytes(content)
        if len(raw) > MAX_ANALYSIS_FILE_BYTES:
            raise Invalid("分析思路文件不能超过 1 MB")
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise Invalid("分析思路文件须为 UTF-8 编码的 Markdown 文本") from exc
    elif isinstance(content, str):
        text = content[1:] if content.startswith("\ufeff") else content
        if len(text.encode("utf-8")) > MAX_ANALYSIS_FILE_BYTES:
            raise Invalid("分析思路文件不能超过 1 MB")
    else:
        raise Invalid("分析思路文件内容须为文本")
    if "\x00" in text:
        raise Invalid("分析思路文件不能包含空字符")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        raise Invalid("分析思路文件内容不能为空")
    return text


def _dataset_index(ds: dict, tables: list[dict]) -> dict:
    kw_a = scenario_tokens(" ".join([ds["business_scenario"], *ds.get("tags", [])]))
    kw_a += [w for w in [ds["business_scenario"].lower(), *[t.lower() for t in ds.get("tags", [])]] if w not in kw_a]
    approach = ds.get("analysis_approach") or ""
    file_name = (ds.get("analysis_file_name") or "").strip()
    file_md = (ds.get("analysis_file_markdown") or "").strip()
    file_stem = file_name[:-3].strip() if file_name.lower().endswith(".md") else file_name
    kw_b = scenario_tokens(" ".join(p for p in (ds.get("business_description") or "", approach, file_stem, file_md) if p))
    metrics = ds.get("semantic_metrics") or {}
    metric_text = " ".join(f"{k.replace('_', ' ')} {m.get('description') or ''}" for k, m in metrics.items())
    kw_c = scenario_tokens(
        " ".join(f"{t['table_name'].replace('_', ' ')} {t.get('table_description') or ''}" for t in tables)
        + (" " + metric_text if metric_text else "")
    )
    parts = [
        f"业务场景：{ds['business_scenario']}",
        f"标签：{'、'.join(ds.get('tags') or [])}",
        f"业务描述：{ds.get('business_description') or ''}",
    ]
    if approach:
        parts.append(f"分析思路：{approach}")
    if file_md:
        parts.append(f"分析思路文件（{file_name or 'analysis.md'}）：\n{file_md[:8000]}")
    if metrics:
        parts.append("官方指标：\n" + "\n".join(
            f"- {k}：{m.get('description') or m.get('op', '')}" for k, m in metrics.items()
        ))
    parts.append("数据表：\n" + "\n".join(f"- {t['table_name']}：{t.get('table_description') or ''}" for t in tables))
    return {"kw_a": kw_a, "kw_b": kw_b, "kw_c": kw_c, "kw_all": list(dict.fromkeys(kw_a + kw_b + kw_c)), "text": "\n".join(parts)}


def _embed_or_none(text: str) -> str | None:
    try:
        return to_pgvector(embed_many([text])[0])
    except EmbeddingError as e:
        log.error("向量化失败（该记录仅可被关键词检索命中）: %s", e)
        return None


def reindex_dataset(dataset_id: int) -> None:
    ds = _one(db.fetchone(f"SELECT * FROM {db.SCHEMA}.dataset WHERE id=%s", (dataset_id,)), "数据集")
    tables = db.fetchall(f"SELECT * FROM {db.SCHEMA}.dataset_table WHERE dataset_id=%s ORDER BY sort, id", (dataset_id,))
    metric_words = [w for k in (ds.get("semantic_metrics") or {}) for w in (k, k.replace("_", " "))]
    add_words([ds["business_scenario"], *ds["tags"], *metric_words])
    idx = _dataset_index(ds, tables)
    vec = _embed_or_none(idx["text"])
    db.execute(
        f"UPDATE {db.SCHEMA}.dataset SET kw_a=%s, kw_b=%s, kw_c=%s, kw_all=%s, embedding=%s::vector, embedding_sig=%s "
        "WHERE id=%s",
        (idx["kw_a"], idx["kw_b"], idx["kw_c"], idx["kw_all"], vec, _dataset_index_signature() if vec else None,
         dataset_id),
    )


def reindex_datasets(dataset_ids: list[int]) -> None:
    """批量重建指定业务场景的关键词与向量索引（先统一加词，再一次分词与批量向量化）。"""
    ids = list(dict.fromkeys(int(i) for i in dataset_ids))
    if not ids:
        return
    rows = db.fetchall(f"SELECT * FROM {db.SCHEMA}.dataset WHERE id = ANY(%s) ORDER BY id", (ids,))
    if not rows:
        return
    table_rows = db.fetchall(
        f"SELECT * FROM {db.SCHEMA}.dataset_table WHERE dataset_id = ANY(%s) ORDER BY dataset_id, sort, id",
        (ids,),
    )
    tables_by_ds: dict[int, list[dict]] = {}
    for t in table_rows:
        tables_by_ds.setdefault(t["dataset_id"], []).append(t)
    words: list[str] = []
    for ds in rows:
        metric_words = [w for k in (ds.get("semantic_metrics") or {}) for w in (k, k.replace("_", " "))]
        words.extend([ds["business_scenario"], *(ds.get("tags") or []), *metric_words])
    add_words(words)
    indices = [(ds, _dataset_index(ds, tables_by_ds.get(ds["id"], []))) for ds in rows]
    try:
        vectors = [to_pgvector(v) for v in embed_many([idx["text"] for _, idx in indices])]
    except EmbeddingError as e:
        log.error("批量向量化失败（相关记录仅可被关键词检索命中）: %s", e)
        vectors = [None] * len(indices)
    sig = _dataset_index_signature()
    with db.conn() as c, c.transaction():
        for (ds, idx), vec in zip(indices, vectors):
            c.execute(
                f"UPDATE {db.SCHEMA}.dataset SET kw_a=%s, kw_b=%s, kw_c=%s, kw_all=%s, embedding=%s::vector, embedding_sig=%s "
                "WHERE id=%s",
                (idx["kw_a"], idx["kw_b"], idx["kw_c"], idx["kw_all"], vec, sig if vec else None, ds["id"]),
            )


def _dataset_index_signature() -> str:
    # 分析思路、指标描述与同义词规则纳入索引后，启动时补齐已有场景。
    return f"{settings.embedding_signature}:scenario-v2"


def _contains_pattern(q: str) -> str:
    # 列表搜索按字面匹配，与管理台包含搜索一致。% 和 _ 也可以作为业务文本搜索。
    return "%" + q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def list_datasets(q: str | None = None) -> list[dict]:
    where, params = "", ()
    if q and q.strip():
        pattern = _contains_pattern(q)
        where = (" WHERE d.business_scenario ILIKE %s OR d.business_description ILIKE %s "
                 "OR COALESCE(d.analysis_file_name, '') ILIKE %s "
                 "OR EXISTS (SELECT 1 FROM unnest(d.tags) tag WHERE tag ILIKE %s)")
        params = (pattern, pattern, pattern, pattern)
    rows = db.fetchall(
        "SELECT d.id, d.business_scenario, d.business_description, d.analysis_file_name, d.analysis_file_updated_at, "
        "d.datasource_id, d.tags, d.enabled, d.owner_emp_no, "
        "d.created_at, d.updated_at, (d.embedding IS NOT NULL) AS vectorized, s.name AS datasource_name, "
        f"s.type AS datasource_type, (SELECT count(*) FROM {db.SCHEMA}.dataset_table t WHERE t.dataset_id=d.id) AS table_count "
        f"FROM {db.SCHEMA}.dataset d LEFT JOIN {db.SCHEMA}.datasource s ON s.id=d.datasource_id" + where + " ORDER BY d.id",
        params,
    )
    return rows


def get_dataset(dataset_id: int, *, connection=None) -> dict:
    sql = ("SELECT d.id, d.business_scenario, d.business_description, d.analysis_approach, "
            "d.analysis_file_name, d.analysis_file_markdown, d.analysis_file_updated_at, "
            "d.semantic_metrics, d.datasource_id, d.tags, d.enabled, d.owner_emp_no, "
            "s.config AS source_config, s.enabled AS source_enabled, d.created_at, d.updated_at, (d.embedding IS NOT NULL) AS vectorized, s.name AS datasource_name, "
            f"s.type AS datasource_type FROM {db.SCHEMA}.dataset d LEFT JOIN {db.SCHEMA}.datasource s "
            "ON s.id=d.datasource_id WHERE d.id=%s")
    table_sql = ("SELECT id, table_name, table_description, sort, row_filters "
                 f"FROM {db.SCHEMA}.dataset_table WHERE dataset_id=%s ORDER BY sort, id")
    params = (dataset_id,)
    if connection is None:
        ds = _one(db.fetchone(sql, params), "数据集")
        ds["tables"] = db.fetchall(table_sql, params)
    else:
        ds = _one(connection.execute(sql, params).fetchone(), "数据集")
        ds["tables"] = connection.execute(table_sql, params).fetchall()
    source = {"config": ds.pop("source_config"), "enabled": ds.pop("source_enabled")}
    if ds["owner_emp_no"] is not None:
        catalog = source_scene_tables(source)
        # 场景可追加自己的筛选，数据源固定范围作为独立条件只读附加。
        ds["tables"] = [{**table, "source_row_filters": catalog[table["table_name"]].get("row_filters", [])}
                        for table in ds["tables"] if table["table_name"] in catalog]
    return ds


def _authorize_personal_scene(data: dict, principal: Principal | None, *, connection=None) -> None:
    source = (get_datasource(data["datasource_id"], connection=connection) if connection is not None
              else get_datasource(data["datasource_id"]))
    catalog = source_scene_tables(source, principal)
    tables = {table["table_name"].strip() for table in data["tables"]}
    if not tables:
        raise Invalid("请选择至少一张有权限的数据表或视图")
    if not tables.issubset(catalog):
        raise PermissionDenied("个人场景只能选择数据源已授权开放的表或视图")


def _validate_dataset(data: dict) -> None:
    for field, label in (("business_scenario", "业务场景"), ("business_description", "业务描述")):
        value = data.get(field)
        if not isinstance(value, str) or not value.strip() or "\x00" in value:
            raise Invalid(f"{label}须为有效文本")
    if data.get("analysis_approach") is not None and not isinstance(data["analysis_approach"], str):
        raise Invalid("分析思路须为文本")
    if type(data.get("datasource_id")) is not int or data["datasource_id"] < 1:
        raise Invalid("请选择数据源")
    tags = data.get("tags") or []
    if not isinstance(tags, list) or any(not isinstance(tag, str) or "\x00" in tag for tag in tags):
        raise Invalid("标签须为字符串数组")
    if type(data.get("enabled", True)) is not bool:
        raise Invalid("启用状态须为布尔值")
    tables = data.get("tables", [])
    if not isinstance(tables, list) or any(not isinstance(t, dict) for t in tables):
        raise Invalid("数据表须为对象数组")
    names = [t.get("table_name") for t in tables]
    if any(not isinstance(n, str) or not n.strip() for n in names):
        raise Invalid("数据表名不能为空")
    if len({n.strip() for n in names}) != len(names):
        raise Invalid("数据表名重复")


def _prepare_tables(data: dict, current: dict | None = None, *, connection=None) -> list[dict]:
    # 局部更新、改描述或调顺序不依赖数据源在线；只有新增/修改条件或切换数据源时查字段。
    same_source = current is not None and current["datasource_id"] == data["datasource_id"]
    old_rules = {t["table_name"]: t["row_filters"] for t in current["tables"]} if same_source else {}
    conn, tables = None, []
    for t in data.get("tables", []):
        name = t["table_name"].strip()
        rules = t.get("row_filters", [])
        if not isinstance(rules, list) or len(rules) > 20:
            raise Invalid(f"{name}：筛选条件必须是数组，最多 20 个字段")
        # 比较 JSON 的实际类型，避免 Python 把 true 与 1 视为相同而跳过校验。
        if rules and json.dumps(rules, sort_keys=True) != json.dumps(old_rules.get(name), sort_keys=True):
            try:
                if conn is None:
                    source = (get_datasource(data["datasource_id"], with_secret=True, connection=connection)
                              if connection is not None else get_datasource(data["datasource_id"], with_secret=True))
                    conn = get_connector(source)
                rules = table_filters(rules, name, conn.columns(name))
            except ConnectorError as e:
                raise Invalid(f"无法保存数据过滤：{e}") from e
        tables.append({**t, "table_name": name, "row_filters": rules})
    return tables


def _save_tables(c, dataset_id: int, tables: list[dict]) -> None:
    c.execute(f"DELETE FROM {db.SCHEMA}.dataset_table WHERE dataset_id=%s", (dataset_id,))
    for i, t in enumerate(tables):
        c.execute(
            f"INSERT INTO {db.SCHEMA}.dataset_table(dataset_id, table_name, table_description, sort, row_filters) "
            "VALUES (%s,%s,%s,%s,%s)",
            (dataset_id, t["table_name"], t.get("table_description") or "", i, db.jsonb(t["row_filters"])),
        )


def create_dataset(data: dict, principal: Principal | None = None) -> dict:
    from .report_queries import validate_metrics

    _validate_dataset(data)
    owner = principal.emp_no if principal is not None and not principal.is_admin else None
    if owner:
        _authorize_personal_scene(data, principal)
    tables = _prepare_tables(data)
    metrics = validate_metrics(data.get("semantic_metrics", {}), tables)
    with db.conn() as c, c.transaction():
        row = c.execute(
            f"INSERT INTO {db.SCHEMA}.dataset(business_scenario, business_description, analysis_approach, datasource_id, tags, enabled, semantic_metrics, owner_emp_no) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
            (data["business_scenario"].strip(), data["business_description"].strip(),
             (data.get("analysis_approach") or "").strip(), data["datasource_id"],
             [t.strip() for t in data.get("tags") or [] if t.strip()], data.get("enabled", True), db.jsonb(metrics), owner),
        ).fetchone()
        _save_tables(c, row["id"], tables)
    reindex_dataset(row["id"])
    return get_dataset(row["id"])


def update_dataset(dataset_id: int, data: dict, principal: Principal | None = None) -> dict:
    from .report_queries import validate_metrics

    with db.conn() as c, c.transaction():
        level = _lock_scene_editor(c, dataset_id, principal)
        cur = get_dataset(dataset_id, connection=c)
        merged = {**cur, **data}
        _validate_dataset(merged)
        if level == "edit":
            # MCP 读取时会合并源范围，回传原始或合并后的配置均可，实际写入仅更新业务字段。
            def table_config(items, *, include_source=False):
                return json.dumps([
                    {"table_name": t["table_name"].strip(), "table_description": t.get("table_description") or "",
                     "row_filters": effective_filters(t) if include_source else t.get("row_filters", [])}
                    for t in items
                ], sort_keys=True)

            if (merged["datasource_id"] != cur["datasource_id"] or merged["enabled"] != cur["enabled"]
                    or ("tables" in data and table_config(data["tables"]) not in (
                        table_config(cur["tables"]), table_config(cur["tables"], include_source=True)))):
                raise PermissionDenied("只有场景管理者可以修改数据源、表、取值范围和启用状态")
            tables = None
        else:
            if cur["owner_emp_no"] is not None:
                _authorize_personal_scene(merged, principal, connection=c)
            tables = (_prepare_tables(merged, cur, connection=c)
                      if "tables" in data or cur["datasource_id"] != merged["datasource_id"] else None)
        metrics = validate_metrics(merged["semantic_metrics"], tables if tables is not None else cur["tables"])
        c.execute(
            f"UPDATE {db.SCHEMA}.dataset SET business_scenario=%s, business_description=%s, analysis_approach=%s, datasource_id=%s, tags=%s, "
            "enabled=%s, semantic_metrics=%s, updated_at=now() WHERE id=%s",
            (merged["business_scenario"].strip(), merged["business_description"].strip(),
             (merged["analysis_approach"] or "").strip(), merged["datasource_id"],
             [t.strip() for t in merged.get("tags") or [] if t.strip()], merged.get("enabled", True), db.jsonb(metrics), dataset_id),
        )
        if tables is not None:
            _save_tables(c, dataset_id, tables)
        if cur["business_scenario"] != merged["business_scenario"]:
            c.execute(f"UPDATE {db.SCHEMA}.style_rule SET business_scenario=%s WHERE business_scenario=%s",
                      (merged["business_scenario"], cur["business_scenario"]))
    reindex_dataset(dataset_id)
    return get_dataset(dataset_id)


def _manages(principal: Principal, owner: str | None) -> bool:
    return principal.registered and (principal.is_admin or principal.emp_no == owner)


def dataset_access_level(dataset: dict, access: Access) -> str | None:
    if _manages(access.principal, dataset["owner_emp_no"]):
        return "manage"
    return access.scene_shares.get(dataset["id"]) or ("view" if access.can_dataset(dataset["id"]) else None)


def _lock_scene_editor(connection, dataset_id: int, principal: Principal | None) -> str:
    # 写入与分享撤销使用同一行锁。撤销先提交时，协作者的写入会按最新权限重新校验。
    dataset = _one(connection.execute(f"SELECT id, owner_emp_no FROM {db.SCHEMA}.dataset WHERE id=%s FOR UPDATE",
                                      (dataset_id,)).fetchone(), "业务场景")
    if principal is None or _manages(principal, dataset["owner_emp_no"]):
        return "manage"
    if permission.access_for(principal, connection=connection).scene_shares.get(dataset_id) != "edit":
        raise PermissionDenied("无权编辑该业务场景")
    return "edit"


def delete_dataset(dataset_id: int, principal: Principal | None = None) -> None:
    if principal is not None and not _manages(principal, get_dataset(dataset_id)["owner_emp_no"]):
        raise PermissionDenied("只有场景创建人和管理员可以删除业务场景")
    db.execute(f"DELETE FROM {db.SCHEMA}.dataset WHERE id=%s", (dataset_id,))


def save_dataset_analysis_file(
    dataset_id: int, filename: str, content: str | bytes, principal: Principal | None = None
) -> dict:
    clean_name = _normalize_md_filename(filename)
    markdown = _normalize_analysis_markdown(content)
    with db.conn() as c, c.transaction():
        _lock_scene_editor(c, dataset_id, principal)
        c.execute(
            f"UPDATE {db.SCHEMA}.dataset SET analysis_file_name=%s, analysis_file_markdown=%s, "
            "analysis_file_updated_at=now(), updated_at=now() WHERE id=%s",
            (clean_name, markdown, dataset_id),
        )
    reindex_dataset(dataset_id)
    return get_dataset(dataset_id)


def delete_dataset_analysis_file(dataset_id: int, principal: Principal | None = None) -> dict:
    with db.conn() as c, c.transaction():
        _lock_scene_editor(c, dataset_id, principal)
        c.execute(
            f"UPDATE {db.SCHEMA}.dataset SET analysis_file_name=NULL, analysis_file_markdown=NULL, "
            "analysis_file_updated_at=NULL, updated_at=now() WHERE id=%s",
            (dataset_id,),
        )
    reindex_dataset(dataset_id)
    return get_dataset(dataset_id)


def search_datasets(query: str, top_k: int = 5, dataset_ids: list[int] | None = None) -> dict:
    """dataset_ids 不为 None 时只在这些数据集（有权限的业务场景）内检索。"""
    from .search import hybrid

    if dataset_ids is not None and not dataset_ids:
        return {"query_tokens": tokenize(query), "hits": [], "warnings": []}
    where, params = ("AND t.id = ANY(%(ids)s)", {"ids": dataset_ids}) if dataset_ids is not None else ("", {})
    res = hybrid("dataset", query, top_k, where=where, params=params)
    hits = []
    for h in res["hits"]:
        ds = get_dataset(h["id"])
        hits.append({**h, "dataset": ds})
    return {"query_tokens": res["query_tokens"], "hits": hits, "warnings": res["warnings"]}


# ============================ 样式规则 ============================
# 生效顺序：业务场景规则 ≥ 通用规则 ≥ 内置样式（同一层级内按 priority 升序，后者覆盖前者）
SR_COLS = ("id, name, scope, business_scenario, content, items, theme, priority, enabled, created_at, updated_at, "
           f"created_by, (SELECT e.name FROM {db.SCHEMA}.employee e WHERE e.emp_no = created_by) AS creator_name, "
           "(embedding IS NOT NULL) AS vectorized")


def _clean_theme(theme: dict) -> dict:
    """只保留合法令牌，并规范化取值（规则只存它显式覆盖的设置）。"""
    from . import design

    if not isinstance(theme, dict):
        raise Invalid("theme 必须是对象")
    resolved, warns = design.resolve_overrides(theme)
    bad = [w for w in warns if "不是已知" not in w]
    if bad:
        raise Invalid("；".join(bad))
    return resolved


def _validate_rule(data: dict) -> None:
    if not (data.get("name") or "").strip():
        raise Invalid("规则名称不能为空")
    if data.get("scope") not in ("general", "scenario"):
        raise Invalid("请选择适用范围：通用规则或业务场景规则")
    if data["scope"] == "scenario" and not (data.get("business_scenario") or "").strip():
        raise Invalid("业务场景规则必须选择业务场景")
    if not isinstance(data.get("theme") or {}, dict):
        raise Invalid("theme 必须是对象")


def _rule_payload(data: dict) -> tuple[list, str, dict]:
    from . import design

    raw_items = data.get("items")
    items = design.normalize_items(raw_items)
    # 结构化条目全部退役时也重生成说明，避免回退到含旧要求的 Markdown。
    content = design.items_to_markdown(data["name"].strip(), items) if raw_items else (data.get("content") or "")
    return items, content, _clean_theme(data.get("theme") or {})


def reindex_rule(rule_id: int) -> None:
    r = _one(db.fetchone(f"SELECT * FROM {db.SCHEMA}.style_rule WHERE id=%s", (rule_id,)), "样式规则")
    kw_a = tokenize(f"{r['name']} {r['business_scenario'] or '通用'}")
    kw_b = tokenize(r["content"])
    kw_c = tokenize(" ".join(map(str, (r["theme"] or {}).keys())))
    text = f"样式规则：{r['name']}\n适用：{r['business_scenario'] or '通用'}\n{r['content']}"
    vec = _embed_or_none(text)
    db.execute(
        f"UPDATE {db.SCHEMA}.style_rule SET kw_a=%s, kw_b=%s, kw_c=%s, kw_all=%s, embedding=%s::vector, embedding_sig=%s "
        "WHERE id=%s",
        (kw_a, kw_b, kw_c, list(dict.fromkeys(kw_a + kw_b + kw_c)), vec,
         settings.embedding_signature if vec else None, rule_id),
    )


def list_rules(owner: str | None = None, all_owners: bool = True) -> list[dict]:
    """all_owners=True（管理员）：全部规则；否则：通用规则 + owner 本人的业务场景规则。"""
    if all_owners:
        return db.fetchall(f"SELECT {SR_COLS} FROM {db.SCHEMA}.style_rule "
                           "ORDER BY (scope='scenario'), business_scenario NULLS FIRST, created_by NULLS FIRST, priority, id")
    return db.fetchall(f"SELECT {SR_COLS} FROM {db.SCHEMA}.style_rule WHERE scope='general' OR created_by=%s "
                       "ORDER BY (scope='scenario'), business_scenario NULLS FIRST, priority, id", (owner,))


def get_rule(rule_id: int) -> dict:
    return _one(db.fetchone(f"SELECT {SR_COLS} FROM {db.SCHEMA}.style_rule WHERE id=%s", (rule_id,)), "样式规则")


def create_rule(data: dict) -> dict:
    _validate_rule(data)
    items, content, theme = _rule_payload(data)
    row = db.fetchone(
        f"INSERT INTO {db.SCHEMA}.style_rule(name, scope, business_scenario, content, items, theme, priority, enabled, "
        "created_by) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
        (data["name"].strip(), data["scope"], data.get("business_scenario") if data["scope"] == "scenario" else None,
         content, db.jsonb(items), db.jsonb(theme), int(data.get("priority", 100)), data.get("enabled", True),
         data.get("created_by")),
    )
    reindex_rule(row["id"])
    return get_rule(row["id"])


def update_rule(rule_id: int, data: dict) -> dict:
    from . import design

    current = get_rule(rule_id)
    merged = {**current, **data}
    _validate_rule(merged)
    if "items" in data and "content" not in data:
        merged["content"] = ""
    items, content, theme = _rule_payload(merged)
    # 保存新样式时保留旧分析要求原文；它们只在管理页的历史条目中可见。
    items.extend(it for it in current["items"] if it["category"] in design.RETIRED_ANALYSIS_CATEGORIES)
    db.execute(
        f"UPDATE {db.SCHEMA}.style_rule SET name=%s, scope=%s, business_scenario=%s, content=%s, items=%s, theme=%s, "
        "priority=%s, enabled=%s, updated_at=now() WHERE id=%s",
        (merged["name"].strip(), merged["scope"],
         merged.get("business_scenario") if merged["scope"] == "scenario" else None, content, db.jsonb(items),
         db.jsonb(theme), int(merged.get("priority", 100)), merged.get("enabled", True), rule_id),
    )
    reindex_rule(rule_id)
    return get_rule(rule_id)


def delete_rule(rule_id: int) -> None:
    db.execute(f"DELETE FROM {db.SCHEMA}.style_rule WHERE id=%s", (rule_id,))


def _rule_layers(business_scenario: str | None, exclude_id: int | None = None, draft: dict | None = None,
                 owner: str | None = None) -> tuple[list[dict], list[tuple[str, str, dict]]]:
    """按 内置样式 → 通用规则 → 业务场景规则 的顺序返回生效规则与主题层（可排除正在编辑的规则并放入草稿）。
    业务场景规则只取 owner（报告创建人）本人配置的；owner 为空时只有通用规则。"""
    rows = db.fetchall(
        f"SELECT {SR_COLS} FROM {db.SCHEMA}.style_rule WHERE enabled AND "
        "(scope='general' OR (business_scenario=%s AND created_by=%s)) ORDER BY (scope='scenario'), priority, id",
        (business_scenario, owner),
    )
    rows = [r for r in rows if r["id"] != exclude_id]
    layers = [("general" if r["scope"] == "general" else "scenario", r["name"], r["theme"] or {}) for r in rows]
    if draft is not None:
        level = "general" if draft.get("scope") == "general" else "scenario"
        layer = (level, draft.get("name") or "（编辑中）", draft.get("theme") or {})
        idx = len([x for x in layers if x[0] == "general"]) if level == "general" else len(layers)
        layers.insert(idx, layer)
    return rows, layers


def effective_style(business_scenario: str | None, exclude_id: int | None = None, draft: dict | None = None,
                    owner: str | None = None) -> dict:
    from . import design

    _, layers = _rule_layers(business_scenario, exclude_id, draft, owner)
    value, source = design.resolve_with_sources(layers)
    return {"theme": value, "sources": source, "precedence": design.PRECEDENCE}


def style_rules_for(business_scenario: str | None, query: str | None = None, owner: str | None = None) -> dict:
    """通用规则 + owner 本人的业务场景规则（生效顺序：业务场景 ≥ 通用 ≥ 内置样式）。给出 query 时附带相关度排序。"""
    from . import design

    rows, layers = _rule_layers(business_scenario, owner=owner)
    relevance: dict[int, dict] = {}
    warnings: list[str] = []
    if query:
        from .search import hybrid

        res = hybrid("style_rule", query, top_k=50, where="AND (t.scope='general' OR t.business_scenario=%(sc)s)",
                     params={"sc": business_scenario})
        warnings = res["warnings"]
        relevance = {h["id"]: h for h in res["hits"]}
    theme, sources = design.resolve_with_sources(layers)
    cat_label = {c["key"]: c["label"] for c in design.ITEM_CATEGORIES}
    for r in rows:
        stored_items = r.get("items") or []
        active_items = [it for it in stored_items if it["category"] not in design.RETIRED_ANALYSIS_CATEGORIES]
        if len(active_items) != len(stored_items):
            # 生效接口同时过滤旧条目和由它们生成的说明文本。
            r["content"] = design.items_to_markdown(r["name"], active_items) if active_items else ""
        r["items"] = [{**it, "category_label": cat_label.get(it["category"], "其他展示要求")} for it in active_items]
        if r["id"] in relevance:
            r["relevance"] = relevance[r["id"]]
    return {
        "business_scenario": business_scenario,
        "precedence": design.PRECEDENCE,
        # 事实约束单独返回，不参与可调整的视觉样式优先级，也不写入用户规则表。
        "reporting_rules": design.builtin_reporting_rules(),
        # 指定样式：内置样式 + 通用规则 + 业务场景规则 按优先级合并后的唯一结果，作为对智能体的约束
        "specified": {
            "theme": theme,
            "theme_sources": {k: design.source_text(sources[k]) for k in theme},
            "items": design.merge_items(rows),
        },
        "general_rules": [r for r in rows if r["scope"] == "general"],
        "scenario_rules": [r for r in rows if r["scope"] == "scenario"],
        "warnings": warnings,
    }


# ============================ 报告模板 ============================
MAX_TEMPLATE_FILE_BYTES = 2 * 1024 * 1024
MAX_TEMPLATE_IMPORT_FILES = 50
_FRONTMATTER_KV_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$")
_FRONTMATTER_KNOWN_KEYS = {
    "name", "title", "business_summary", "description", "summary", "analysis_goal", "user_requirement"
}

TPL_COLS = ("t.id, t.name, t.dataset_id, t.user_requirement, t.analysis_goal, t.business_summary, t.summary, t.version, t.created_at, "
            "t.updated_at, t.created_by, t.template_type, d.business_scenario, "
            f"(SELECT e.name FROM {db.SCHEMA}.employee e WHERE e.emp_no = t.created_by) AS creator_name")
TPL_DETAIL = (f"SELECT {TPL_COLS}, t.markdown FROM {db.SCHEMA}.report_template t "
              f"LEFT JOIN {db.SCHEMA}.dataset d ON d.id=t.dataset_id WHERE t.id=%s")


def _legacy_template(md: str) -> tuple[str, dict, dict] | None:
    try:
        raw = json.loads(md)
    except ValueError:
        return None
    if isinstance(raw, dict):
        for key in ("smartreportgen_spec", "smartreportgen_free_html"):
            if isinstance(raw.get(key), dict):
                return key, raw[key], {field: value for field, value in raw.items() if field != key}
    return None


# 历史定义的字段名仍保留在代码块和绑定里。正文按生成报告所需的信息组织。
_GUIDE_LABELS = {
    "id": "标识", "version": "定义版本", "dataset_id": "原业务场景 ID", "title": "标题", "subtitle": "副标题",
    "description": "说明", "purpose": "用途", "analysis_goal": "分析目标", "summary": "结论", "narrative": "分析文案",
    "label": "名称", "table": "来源表", "query": "查询", "block": "数据块", "fields": "字段", "field": "字段",
    "dimensions": "分组维度", "dimension": "维度", "metrics": "官方指标", "metric": "指标", "where": "取值条件",
    "parameters": "参数绑定", "joins": "关联", "order_by": "排序", "sources": "来源与绑定", "by": "筛选映射",
    "sql": "原查询", "type": "类型", "default": "默认值", "columns": "展示列", "format": "格式与口径",
    "unit": "单位", "op": "计算函数", "denominator": "分母", "limit": "展示行数上限", "span": "布局栅格",
    "height": "高度", "chart": "图表设置", "waterfall": "瀑布图设置", "option": "图表选项",
    "layout": "页面 HTML", "html": "模块 HTML", "css": "样式 CSS", "theme": "主题", "colors": "状态配色",
    "rule_sources": "展示规则来源", "rate_symbols": "比率符号",
}
_GUIDE_PROSE = {"description", "purpose", "analysis_goal", "summary", "narrative"}
_GUIDE_LANGUAGES = {"layout": "html", "html": "html", "css": "css", "sql": "sql"}
_GUIDE_MARKDOWN = MarkdownIt("commonmark")


def normalize_template_markdown(md: str) -> str:
    """把历史取数、分析和版式定义转成 Markdown，历史版本继续归档原文。"""
    legacy = _legacy_template(md)
    if legacy is None:
        return md
    kind, spec, original_meta = legacy

    def heading(value) -> str:
        text = " ".join(str(value).split())
        return re.sub(r"([\\`*_~\[\]<>#&])", r"\\\1", text)

    def code_span(text: str) -> str:
        fence = "`" * (1 + max(map(len, re.findall(r"`+", text)), default=0))
        return f"{fence} {text} {fence}"

    lines = [f'# {heading(spec.get("title") or "历史报告指南")}']
    if subtitle := spec.get("subtitle"):
        lines.extend(["", heading(subtitle)])

    def add_heading(title: str, depth: int) -> None:
        lines.extend(["", f'{"#" * depth} {heading(title)}', ""])

    def add_properties(values: dict) -> None:
        for field, value in values.items():
            label = _GUIDE_LABELS.get(field) or code_span(heading(field))
            if field in _GUIDE_PROSE and isinstance(value, str):
                if value.strip():
                    lines.extend(["", f"**{label}**", ""])
                    lines.extend(f"> {escape(line, quote=False)}" for line in value.splitlines())
                    lines.append("")
                continue
            language = _GUIDE_LANGUAGES.get(field) if isinstance(value, str) else None
            nested = isinstance(value, dict) or (isinstance(value, list) and any(isinstance(v, (dict, list)) for v in value))
            if language or nested or (isinstance(value, str) and "\n" in value):
                if value in ("", [], {}):
                    continue
                content = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)
                # 保留可复用的 SQL、HTML、CSS 和绑定配置，用围栏展示且避免代码中的分隔符提前闭合。
                fence = "~" * max(3, 1 + max(map(len, re.findall(r"~+", content)), default=0))
                language = language or ("text" if isinstance(value, str) else "json")
                lines.extend([f"- **{label}**", "", f"  {fence}{language}"])
                lines.extend(f"  {line}" if line else "" for line in content.removesuffix("\n").split("\n"))
                lines.extend([f"  {fence}", ""])
            else:
                text = value if isinstance(value, str) and value else json.dumps(value, ensure_ascii=False)
                lines.append(f"- **{label}** {code_span(text)}")

    def add_entries(values, depth: int) -> None:
        if isinstance(values, dict):
            entries = values.items()
        else:
            entries = enumerate(values if isinstance(values, list) else [values], 1)
        for key, item in entries:
            properties = item if isinstance(item, dict) else {"值": item}
            title = properties.get("title") or properties.get("label") or properties.get("id") or key
            add_heading(title, depth)
            if isinstance(key, str) and key != title:
                add_properties({"id": key})
            if depth != 2:
                add_properties(properties)
                continue

            # 章节和自由版式模块下的卡片各自形成子标题，方便用目录直接定位。
            add_properties({k: v for k, v in properties.items() if k not in {"cards", "outputs"}})
            for field, label in (("cards", "图表与明细"), ("outputs", "输出槽位")):
                if children := properties.get(field):
                    add_heading(label, depth + 1)
                    add_entries(children, depth + 2)

    for field, label in (("queries", "取数逻辑"), ("filters", "筛选与联动"), ("metrics", "指标口径")):
        if entries := spec.get(field):
            add_heading(label, 2)
            add_entries(entries, 3)
    if layout := {key: spec[key] for key in ("layout", "css") if spec.get(key)}:
        add_heading("页面布局", 2)
        add_properties(layout)
    for field in ("sections", "modules"):
        if entries := spec.get(field):
            add_entries(entries, 2)
    if display := {key: spec[key] for key in ("rule_sources", "rate_symbols", "colors", "theme") if key in spec}:
        add_heading("展示规范", 2)
        add_properties(display)
    handled = {"title", "subtitle", "queries", "filters", "metrics", "layout", "css", "sections", "modules",
               "rule_sources", "rate_symbols", "colors", "theme"}
    extra = {key: value for key, value in spec.items() if key not in handled}
    if extra or original_meta:
        add_heading("历史定义信息", 2)
        lines.append("自由版式" if kind == "smartreportgen_free_html" else "声明式模板")
        lines.append("")
        add_properties(extra)
        add_properties(original_meta)
    return "\n".join(lines).rstrip() + "\n"


def _template_summary(md: str, name: str) -> dict:
    # 只统计正文的顶层标题。历史代码块中以井号开头的行属于源码。
    tokens = _GUIDE_MARKDOWN.parse(md)
    headings = []
    for i, token in enumerate(tokens):
        if token.type == "heading_open" and token.level == 0:
            text = "".join(part.content for part in tokens[i + 1].children
                           if part.type in {"text", "code_inline", "image"}).strip()
            if text:
                headings.append((token.tag, text))
    title = next((text for tag, text in headings if tag == "h1"), name)
    return {"title": title, "sections": [text for tag, text in headings if tag == "h2"], "format": "markdown"}


def _template_view(row: dict) -> dict:
    markdown = normalize_template_markdown(row["markdown"])
    result = {**row, "markdown": markdown}
    if "template_type" in row:
        result.update(template_type="business", summary=_template_summary(markdown, row["name"]))
    return result


def template_access_level(template: dict, access: Access, *, connection=None) -> str | None:
    principal = access.principal
    if _manages(principal, template["created_by"]):
        return "manage"
    dataset_id = template.get("dataset_id")
    if not principal.registered or (dataset_id is not None and not access.can_dataset(dataset_id)):
        return None
    sql = (f"SELECT access_level FROM {db.SCHEMA}.report_template_share "
           "WHERE template_id=%s AND emp_no=%s")
    params = (template["id"], principal.emp_no)
    share = connection.execute(sql, params).fetchone() if connection is not None else db.fetchone(sql, params)
    # 保留已有场景授权的隐式读权限。独立模板仅向创建人、管理员及明确获分享的员工开放。
    return share["access_level"] if share else (
        "view" if dataset_id is not None and dataset_id not in access.share_only_datasets else None)


def require_template_access(template: dict, access: Access, *, connection=None) -> str:
    level = template_access_level(template, access, connection=connection)
    if level is None:
        raise PermissionDenied("无权读取该报告模板指南")
    return level


def list_templates(q: str | None = None, owner: str | None = None, dataset_id: int | None = None,
                   *, allowed_datasets: list[int] | None = None,
                   share_only_datasets: set[int] | None = None) -> list[dict]:
    """管理员看全部，普通员工可读取本人模板、已授权场景模板和明确获分享的独立模板。"""
    conds, params = [], []
    if q and q.strip():
        conds.append("(t.name ILIKE %s OR t.user_requirement ILIKE %s OR t.business_summary ILIKE %s "
                     "OR t.analysis_goal ILIKE %s OR d.business_scenario ILIKE %s)")
        params += [_contains_pattern(q)] * 5
    if owner is not None:
        # 新增的仅分享场景权限不能隐式公开其他人创建的关联模板。
        datasets = allowed_datasets or []
        implicit_datasets = [item for item in datasets if item not in (share_only_datasets or ())]
        conds.append("(t.created_by=%s OR t.dataset_id=ANY(%s) "
                     "OR (sh.emp_no IS NOT NULL AND (t.dataset_id IS NULL OR t.dataset_id=ANY(%s))))")
        params += [owner, implicit_datasets, datasets]
    if dataset_id is not None:
        conds.append("t.dataset_id = %s")
        params.append(dataset_id)
    where = ("WHERE " + " AND ".join(conds)) if conds else ""
    # 列表先筛选可访问的模板，再计算可显示的操作，避免按条读取授权。
    level_sql, share_join = "'manage' AS access_level", ""
    if owner is not None:
        level_sql = "CASE WHEN t.created_by=%s THEN 'manage' ELSE COALESCE(sh.access_level, 'view') END AS access_level"
        share_join = f"LEFT JOIN {db.SCHEMA}.report_template_share sh ON sh.template_id=t.id AND sh.emp_no=%s "
        params = [owner, owner, *params]
    rows = db.fetchall(
        f"SELECT {TPL_COLS}, {level_sql} FROM {db.SCHEMA}.report_template t "
        f"LEFT JOIN {db.SCHEMA}.dataset d ON d.id=t.dataset_id {share_join}{where} ORDER BY t.updated_at DESC", params)
    for row in rows:
        summary = row["summary"]
        if summary.get("format") != "markdown":
            row["summary"] = {"title": summary.get("title") or row["name"],
                              "sections": summary.get("sections") or summary.get("modules") or [],
                              "format": "markdown"}
        row["template_type"] = "business"
    return rows


def get_template(tpl_id: int) -> dict:
    return _template_view(_one(db.fetchone(TPL_DETAIL, (tpl_id,)), "报告模板"))


def get_template_version(tpl_id: int, version: int) -> dict:
    row = _one(db.fetchone(
        f"SELECT version, markdown, created_at FROM {db.SCHEMA}.report_template_version WHERE template_id=%s AND version=%s",
        (tpl_id, version),
    ), "模板版本")
    return _template_view(row)



def template_versions(tpl_id: int) -> list[dict]:
    return db.fetchall(
        f"SELECT version, created_at, length(markdown) AS size FROM {db.SCHEMA}.report_template_version "
        "WHERE template_id=%s ORDER BY version DESC",
        (tpl_id,),
    )


def _normalize_template_filename(filename: str | None) -> tuple[str, str]:
    if not isinstance(filename, str):
        raise Invalid("仅支持导入 .md 或 .markdown 格式的报告模板文件")
    name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
    if "\x00" in name or any(ord(ch) < 32 for ch in name) or len(name) > 200:
        raise Invalid("报告模板文件名无效")
    low = name.lower()
    if low.endswith(".markdown"):
        stem = name[:-9].strip()
    elif low.endswith(".md"):
        stem = name[:-3].strip()
    else:
        raise Invalid("仅支持导入 .md 或 .markdown 格式的报告模板文件")
    if not stem:
        raise Invalid("仅支持导入 .md 或 .markdown 格式的报告模板文件")
    return name, stem


def _extract_template_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """仅当开头存在受约束的 YAML 风格头部且之后仍有正文时提取元数据。"""
    if not text.startswith("---\n"):
        return {}, text
    end_pos = text.find("\n---\n", 3, 4000)
    if end_pos == -1:
        return {}, text
    header_block = text[4:end_pos]
    body = text[end_pos + 5:].lstrip("\n")
    if not header_block.strip() or not body.strip():
        return {}, text
    lines = header_block.splitlines()
    if len(lines) > 30:
        return {}, text
    raw_meta: dict[str, str] = {}
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _FRONTMATTER_KV_RE.match(stripped)
        if not match:
            return {}, text
        key = match.group(1).lower()
        val = match.group(2).strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1].strip()
        raw_meta[key] = val
    if not (set(raw_meta) & _FRONTMATTER_KNOWN_KEYS):
        return {}, text
    meta = {
        "name": raw_meta.get("name") or raw_meta.get("title") or "",
        "business_summary": raw_meta.get("business_summary") or raw_meta.get("description") or raw_meta.get("summary") or "",
        "analysis_goal": raw_meta.get("analysis_goal") or "",
        "user_requirement": raw_meta.get("user_requirement") or "",
    }
    return meta, body


def parse_template_markdown_file(
    filename: str,
    content: str | bytes,
    *,
    name: str | None = None,
    business_summary: str | None = None,
    analysis_goal: str | None = None,
    user_requirement: str | None = None,
) -> dict[str, Any]:
    clean_name, stem = _normalize_template_filename(filename)
    if isinstance(content, (bytes, bytearray)):
        raw = bytes(content)
        if len(raw) > MAX_TEMPLATE_FILE_BYTES:
            raise Invalid(f"模板文件「{clean_name}」不能超过 2 MB")
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise Invalid(f"模板文件「{clean_name}」须为 UTF-8 编码的 Markdown 文本") from exc
    elif isinstance(content, str):
        text = content[1:] if content.startswith("\ufeff") else content
        if len(text.encode("utf-8")) > MAX_TEMPLATE_FILE_BYTES:
            raise Invalid(f"模板文件「{clean_name}」不能超过 2 MB")
    else:
        raise Invalid(f"模板文件「{clean_name}」内容须为文本")
    if "\x00" in text:
        raise Invalid(f"模板文件「{clean_name}」不能包含空字符")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        raise Invalid(f"模板文件「{clean_name}」内容不能为空")

    if _legacy_template(text) is not None:
        text = normalize_template_markdown(text)
        fm: dict[str, str] = {}
    else:
        fm, text = _extract_template_frontmatter(text)

    for field_name, val in (
        ("name", name),
        ("business_summary", business_summary),
        ("analysis_goal", analysis_goal),
        ("user_requirement", user_requirement),
    ):
        if val is not None and (not isinstance(val, str) or "\x00" in val):
            raise Invalid(f"模板字段 {field_name} 须为有效文本")

    summary = _template_summary(text, "")
    resolved_name = (
        (name or "").strip()
        or fm.get("name", "").strip()
        or summary["title"].strip()
        or stem
    )
    if not resolved_name or "\x00" in resolved_name:
        raise Invalid("模板名称不能为空")
    if not summary["title"]:
        summary["title"] = resolved_name

    return {
        "source_file": clean_name,
        "name": resolved_name,
        "markdown": text,
        "business_summary": ((business_summary or "").strip() or fm.get("business_summary", "").strip()),
        "analysis_goal": ((analysis_goal or "").strip() or fm.get("analysis_goal", "").strip()),
        "user_requirement": ((user_requirement or "").strip() or fm.get("user_requirement", "").strip()),
        "summary": summary,
    }


def _validate_template_data(data: dict) -> str:
    md = data.get("markdown")
    if not isinstance(md, str) or not md.strip() or "\x00" in md:
        raise Invalid("请提供有效的 Markdown 正文")
    # 历史 JSON 仅在读取时转换，指南写入始终使用 Markdown。
    if _legacy_template(md) is not None:
        raise Invalid("请将历史模板转换为 Markdown 指南后保存")
    for field in ("name", "business_summary", "analysis_goal", "user_requirement"):
        value = data.get(field)
        if value is not None and (not isinstance(value, str) or "\x00" in value):
            raise Invalid(f"模板字段 {field} 须为有效文本")
    if (dataset_id := data.get("dataset_id")) is not None and (type(dataset_id) is not int or dataset_id < 1):
        raise Invalid("dataset_id 须为正整数")
    return md


def _save_template_in_tx(c, data: dict, tpl_id: int | None = None, *, expected_version: int | None = None,
                         principal: Principal | None = None) -> dict:
    md = data["markdown"]
    cur = _one(c.execute(f"SELECT * FROM {db.SCHEMA}.report_template WHERE id=%s FOR UPDATE", (tpl_id,)).fetchone(),
               "报告模板") if tpl_id is not None else None
    level = None
    if cur is not None and principal is not None:
        # 与分享变更共用模板行锁，避免在已撤销编辑权限后提交模板版本。
        acc = permission.access_for(principal, connection=c)
        level = template_access_level(cur, acc, connection=c)
        if level not in ("manage", "edit"):
            raise PermissionDenied("无权编辑该报告模板")
        dataset_id = data.get("dataset_id", cur["dataset_id"])
        if level == "edit" and dataset_id != cur["dataset_id"]:
            raise PermissionDenied("只有模板管理者可以更改关联业务场景")
        if dataset_id is not None and not acc.can_dataset(dataset_id):
            raise PermissionDenied("无权使用该业务场景（数据集）")
    if expected_version is not None and (not cur or cur["version"] != expected_version):
        raise ReportConflict("报告模板已被修改，请读取最新版本后再提交")
    summary = _template_summary(md, "")
    name = (data.get("name") or summary["title"]).strip()
    if not name:
        raise Invalid("模板名称不能为空")
    if not summary["title"]:
        summary["title"] = name
    if cur:
        # 版本锁覆盖指南和场景关联，历史表保存每个版本的 Markdown。
        updates = {
            "name": name, "dataset_id": data.get("dataset_id", cur["dataset_id"]),
            "user_requirement": data.get("user_requirement", cur["user_requirement"]) or "",
            "analysis_goal": data.get("analysis_goal", cur["analysis_goal"]) or "",
            "business_summary": (data.get("business_summary", cur["business_summary"]) or "").strip(),
            "markdown": md,
        }
        version = cur["version"] + int(any(cur[key] != value for key, value in updates.items()))
        c.execute(
            f"UPDATE {db.SCHEMA}.report_template SET name=%s, dataset_id=%s, user_requirement=%s, "
            "analysis_goal=%s, business_summary=%s, markdown=%s, summary=%s, version=%s, "
            "template_type='business', updated_at=now() WHERE id=%s",
            (updates["name"], updates["dataset_id"], updates["user_requirement"], updates["analysis_goal"],
             updates["business_summary"], md, db.jsonb(summary), version, tpl_id),
        )
    else:
        version = 1
        tpl_id = c.execute(
            f"INSERT INTO {db.SCHEMA}.report_template(name, dataset_id, user_requirement, analysis_goal, business_summary, "
            "markdown, summary, created_by, template_type) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
            (name, data.get("dataset_id"), data.get("user_requirement") or "",
             data.get("analysis_goal") or "",
             (data.get("business_summary") or "").strip(), md, db.jsonb(summary),
             data.get("created_by"), "business"),
        ).fetchone()["id"]
    c.execute(
        f"INSERT INTO {db.SCHEMA}.report_template_version(template_id, version, markdown) VALUES (%s,%s,%s) "
        "ON CONFLICT DO NOTHING",
        (tpl_id, version, md),
    )
    # 在锁释放前读取此次保存的版本，避免 agent 并行更新时拿到其他版本号。
    saved = _template_view(c.execute(TPL_DETAIL, (tpl_id,)).fetchone())
    if level is not None:
        saved["access_level"] = level
    return saved


def save_template(data: dict, tpl_id: int | None = None, *, expected_version: int | None = None,
                  principal: Principal | None = None) -> dict:
    _validate_template_data(data)
    with db.conn() as c, c.transaction():
        return _save_template_in_tx(c, data, tpl_id, expected_version=expected_version, principal=principal)


def import_templates(
    dataset_id: Any,
    items: list[dict[str, Any]],
    principal: Principal,
    *,
    mode: str = "upsert",
) -> dict[str, Any]:
    """一键导入一个或多个报告模板文件，并强制关联到指定的业务场景。"""
    if mode not in ("upsert", "create"):
        raise Invalid("导入模式须为 upsert 或 create")
    if type(dataset_id) is not int or dataset_id < 1:
        raise Invalid("请选择关联的业务场景")
    if not principal.is_admin:
        if not permission.access_for(principal).can_dataset(dataset_id):
            raise PermissionDenied("无权使用该业务场景（数据集）")
    _one(db.fetchone(f"SELECT id, business_scenario, enabled FROM {db.SCHEMA}.dataset WHERE id=%s", (dataset_id,)), "业务场景")

    if not isinstance(items, list) or not items:
        raise Invalid("请选择要导入的 .md 模板文件")
    if len(items) > MAX_TEMPLATE_IMPORT_FILES:
        raise Invalid(f"单次最多导入 {MAX_TEMPLATE_IMPORT_FILES} 个报告模板文件")

    parsed_items: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            raise Invalid("模板导入项格式无效")
        parsed = parse_template_markdown_file(
            item.get("filename"),
            item.get("content"),
            name=item.get("name"),
            business_summary=item.get("business_summary"),
            analysis_goal=item.get("analysis_goal"),
            user_requirement=item.get("user_requirement"),
        )
        if mode == "upsert":
            if parsed["name"] in seen_names:
                raise Invalid(f"单次导入存在同名模板「{parsed['name']}」，请修改模板名称或切换为始终新建模板")
            seen_names.add(parsed["name"])
        parsed_items.append(parsed)

    saved_list: list[dict[str, Any]] = []
    create_count = 0
    update_count = 0
    with db.conn() as c, c.transaction():
        ds_locked = _one(
            c.execute(f"SELECT id, business_scenario FROM {db.SCHEMA}.dataset WHERE id=%s FOR KEY SHARE", (dataset_id,)).fetchone(),
            "业务场景",
        )
        for item in parsed_items:
            existing = None
            if mode == "upsert" and principal.emp_no:
                existing = c.execute(
                    f"SELECT id FROM {db.SCHEMA}.report_template "
                    "WHERE dataset_id=%s AND name=%s AND created_by=%s "
                    "ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE",
                    (dataset_id, item["name"], principal.emp_no),
                ).fetchone()
            if existing is not None:
                payload: dict[str, Any] = {
                    "name": item["name"],
                    "dataset_id": dataset_id,
                    "markdown": item["markdown"],
                }
                for opt_key in ("business_summary", "analysis_goal", "user_requirement"):
                    if item[opt_key]:
                        payload[opt_key] = item[opt_key]
                _validate_template_data(payload)
                saved = _save_template_in_tx(c, payload, tpl_id=existing["id"])
                action = "update"
                update_count += 1
            else:
                payload = {
                    "name": item["name"],
                    "dataset_id": dataset_id,
                    "markdown": item["markdown"],
                    "business_summary": item["business_summary"],
                    "analysis_goal": item["analysis_goal"],
                    "user_requirement": item["user_requirement"],
                    "created_by": principal.emp_no,
                }
                _validate_template_data(payload)
                saved = _save_template_in_tx(c, payload)
                action = "create"
                create_count += 1
            saved_list.append({**saved, "action": action, "source_file": item["source_file"]})

    return {
        "ok": True,
        "dataset_id": ds_locked["id"],
        "business_scenario": ds_locked["business_scenario"],
        "mode": mode,
        "summary": {
            "total": len(saved_list),
            "create_count": create_count,
            "update_count": update_count,
        },
        "templates": saved_list,
    }


def delete_template(tpl_id: int) -> None:
    with db.conn() as c, c.transaction():
        _one(c.execute(f"SELECT id FROM {db.SCHEMA}.report_template WHERE id=%s FOR UPDATE", (tpl_id,)).fetchone(),
             "报告模板")
        used = c.execute(
            "SELECT count(DISTINCT report_id) AS n FROM ("
            f"SELECT id AS report_id FROM {db.SCHEMA}.report WHERE template_id=%s "
            f"UNION SELECT report_id FROM {db.SCHEMA}.report_version WHERE template_id=%s"
            ") refs",
            (tpl_id, tpl_id),
        ).fetchone()
        if used and used["n"]:
            raise Invalid(f"仍有 {used['n']} 份报告关联该模板，无法删除")
        c.execute(f"DELETE FROM {db.SCHEMA}.report_template WHERE id=%s", (tpl_id,))


def resolve_template_pair(template_id: int | None, template_version: int | None, *,
                          default_id: int | None = None, default_version: int | None = None) -> tuple[int | None, int | None]:
    """合并调用方传入与继承的模板 ID/版本；切换新模板时须显式指定版本。"""
    if template_id is not None and template_id != default_id and template_version is None:
        raise Invalid("指定新的 template_id 时须同时提供 template_version")
    tid = template_id if template_id is not None else default_id
    tver = (template_version if template_version is not None
            else (default_version if template_id is None or template_id == default_id else None))
    return tid, tver


def require_report_template(principal: Principal | None, template_id: int | None, template_version: int | None,
                            *, dataset_id: int | None = None, connection=None) -> dict:
    """校验报告绑定的模板与版本存在、有权限读取，且与报告业务场景一致。"""
    if template_id is None or template_version is None:
        raise Invalid("生成或修订报告必须绑定已保存的报告模板（template_id 和 template_version），"
                      "请先调用 save_report_template 保存或读取已有模板")
    if type(template_id) is not int or template_id < 1 or type(template_version) is not int or template_version < 1:
        raise Invalid("template_id 和 template_version 须为正整数")
    tpl_sql = f"SELECT id, name, dataset_id, created_by, version FROM {db.SCHEMA}.report_template WHERE id=%s"
    if connection is not None:
        tpl = connection.execute(tpl_sql + " FOR KEY SHARE", (template_id,)).fetchone()
    else:
        tpl = db.fetchone(tpl_sql, (template_id,))
    if not tpl:
        raise NotFound(f"报告模板 #{template_id} 不存在，请先调用 save_report_template 保存模板")
    ver_sql = f"SELECT version FROM {db.SCHEMA}.report_template_version WHERE template_id=%s AND version=%s"
    ver = connection.execute(ver_sql, (template_id, template_version)).fetchone() if connection is not None else db.fetchone(
        ver_sql, (template_id, template_version))
    if not ver:
        raise NotFound(f"报告模板 #{template_id} 不存在版本 v{template_version}")
    if principal is not None:
        require_template_access(tpl, permission.access_for(principal, connection=connection), connection=connection)
    if dataset_id is not None:
        if tpl["dataset_id"] is None:
            raise Invalid(f"报告模板 #{template_id} 未关联业务场景，请先在模板中关联业务场景（dataset_id={dataset_id}）")
        if tpl["dataset_id"] != dataset_id:
            raise Invalid(f"报告模板 #{template_id} 关联的业务场景（dataset_id={tpl['dataset_id']}）"
                          f"与报告业务场景（dataset_id={dataset_id}）不一致")
    return tpl


def sync_draft_json_template(draft_json: str | None, template_id: int | None, template_version: int | None) -> str | None:
    """同步分块草稿 JSON 中的模板 ID 与版本，保持报告源码与元数据一致。"""
    if not draft_json:
        return draft_json
    try:
        payload = json.loads(draft_json)
    except ValueError:
        return draft_json
    if isinstance(payload, dict) and isinstance(payload.get("smartreportgen_html_draft"), dict):
        payload["smartreportgen_html_draft"]["template_id"] = template_id
        payload["smartreportgen_html_draft"]["template_version"] = template_version
        return report_data._json(payload)
    return draft_json


# ============================ 报告 ============================
REPORT_COLS = (
    "r.id, v.name, v.template_id, v.template_version, v.meta, r.created_at, r.created_by, "
    "v.version AS revision, v.base_version, v.created_at AS version_created_at, v.created_by AS version_created_by, "
    "v.change_note, r.revision AS latest_version, COALESCE((v.meta->>'html_chars')::bigint, length(v.html)) AS size"
)
REPORT_SHARE_JOIN = f" LEFT JOIN {db.SCHEMA}.report_share s ON s.report_id=r.id AND s.emp_no=%s"
REPORT_SELECTION_JOIN = f" LEFT JOIN {db.SCHEMA}.report_selection sel ON sel.report_id=r.id AND sel.emp_no=%s"


def report_links(report_id: int, version: int | None = None) -> dict:
    base = f"{settings.public_base_url}/reports/{report_id}"
    suffix = f"?version={version}" if version is not None else ""
    return {"url": base + suffix, "content_url": f"{base}/content{suffix}", "download_url": f"{base}/download{suffix}"}


def _report_access(principal: Principal, row: dict) -> str | None:
    # 管理员及创建人可管理分享；分享覆盖报告的所有版本。
    if not principal.registered:
        return None
    if principal.is_admin or row["created_by"] == principal.emp_no:
        return "manage"
    return row.get("access_level")


def _report_target(connection, report_id: int) -> tuple[int, int | None]:
    alias = connection.execute(
        f"SELECT report_id, version FROM {db.SCHEMA}.report_alias WHERE old_id=%s", (report_id,)
    ).fetchone()
    return (alias["report_id"], alias["version"]) if alias else (report_id, None)


def list_reports(principal: Principal, template_id: int | None = None, q: str | None = None) -> list[dict]:
    if not principal.registered:
        return []
    sql = (f"SELECT {REPORT_COLS}, t.name AS template_name, t.version AS template_latest_version, "
           "e.name AS creator_name, s.access_level, "
           "COALESCE(sel.version,r.revision) AS current_version, (sel.version IS NOT NULL) AS version_selected "
           f"FROM {db.SCHEMA}.report r" + REPORT_SHARE_JOIN + REPORT_SELECTION_JOIN +
           f" JOIN {db.SCHEMA}.report_version v ON v.report_id=r.id AND v.version=COALESCE(sel.version,r.revision) "
           f"LEFT JOIN {db.SCHEMA}.report_template t ON t.id=v.template_id "
           f"LEFT JOIN {db.SCHEMA}.employee e ON e.emp_no=r.created_by")
    conds, params = [], [principal.emp_no, principal.emp_no]
    if template_id is not None:
        conds.append("v.template_id=%s")
        params.append(template_id)
    if not principal.is_admin:
        conds.append("(r.created_by=%s OR s.emp_no IS NOT NULL)")
        params.append(principal.emp_no)
    if q and q.strip():
        conds.append("(v.name ILIKE %s OR t.name ILIKE %s OR e.name ILIKE %s OR r.created_by ILIKE %s)")
        params += [_contains_pattern(q)] * 4
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    rows = db.fetchall(sql + where + " ORDER BY r.id DESC", params)
    visible = []
    for row in rows:
        try:
            _require_report_data(row, principal)
        except PermissionDenied:
            continue
        row["access_level"] = _report_access(principal, row)
        visible.append(row)
    return visible


def _require_report_data(row: dict, principal: Principal, *, connection=None) -> None:
    from .report_queries import validate_scopes

    scopes = row["meta"].get("scopes")
    if scopes:
        validate_scopes(scopes, principal, **({"connection": connection} if connection is not None else {}))
    elif not principal.is_admin and row["created_by"] != principal.emp_no:
        raise PermissionDenied("此历史报告缺少数据来源，需按当前权限重新生成后才能共享")


def get_report(report_id: int, principal: Principal, with_html: bool = True, *,
               version: int | None = None, with_source: bool = False) -> dict:
    cols = REPORT_COLS + (", v.html" if with_html else "")
    with db.conn() as c:
        report_id, legacy_version = _report_target(c, report_id)
        row = _one(c.execute(
            f"SELECT {cols}, t.name AS template_name, t.version AS template_latest_version, "
            "s.access_level, COALESCE(sel.version,r.revision) AS current_version, "
            "(sel.version IS NOT NULL) AS version_selected, v.markdown IS NOT NULL AS has_source, "
            "CASE WHEN %s AND (v.source_owner=%s OR %s) THEN v.markdown END AS markdown, "
            "v.dataset_id, v.source_owner "
            f"FROM {db.SCHEMA}.report r{REPORT_SHARE_JOIN}{REPORT_SELECTION_JOIN} "
            f"LEFT JOIN {db.SCHEMA}.report_version v ON v.report_id=r.id AND v.version=COALESCE(%s,sel.version,r.revision) "
            f"LEFT JOIN {db.SCHEMA}.report_template t ON t.id=v.template_id "
            "WHERE r.id=%s",
            (with_source, principal.emp_no, principal.is_admin,
             principal.emp_no, principal.emp_no, version if version is not None else legacy_version, report_id)
        ).fetchone(), "报告")
    row["access_level"] = _report_access(principal, row)
    if row["access_level"] is None:
        raise PermissionDenied("无权查看该报告")
    if row["revision"] is None:
        raise NotFound("报告版本不存在")
    _require_report_data(row, principal)
    compatible_source = row["meta"].get("source") in ("assembled_html", "compiled_spec")
    row["source_available"] = row.pop("has_source") and row["access_level"] in ("manage", "edit") and (
        compatible_source or principal.is_admin or row["source_owner"] == principal.emp_no)
    if row["source_available"]:
        if with_source and row["markdown"] is None:
            # 通过数据权限复核后，合作编辑者也可取回版本源码。
            stored = db.fetchone(f"SELECT markdown FROM {db.SCHEMA}.report_version WHERE report_id=%s AND version=%s",
                                 (row["id"], row["revision"]))
            row["markdown"] = stored["markdown"] if stored else None
    else:
        row["markdown"] = None
        row["source_owner"] = None
    if not with_source:
        del row["markdown"]
        del row["source_owner"]
    if with_html and row.get("html"):
        row["html"] = _read_report_html(row)
    return row


def list_report_versions(report_id: int, principal: Principal) -> dict:
    report = get_report(report_id, principal, with_html=False)
    versions = db.fetchall(
        "SELECT v.version, v.base_version, v.name, v.template_id, v.template_version, t.name AS template_name, "
        "v.created_at, v.created_by, v.change_note, v.meta, "
        f"e.name AS creator_name FROM {db.SCHEMA}.report_version v "
        f"LEFT JOIN {db.SCHEMA}.report_template t ON t.id=v.template_id "
        f"LEFT JOIN {db.SCHEMA}.employee e ON e.emp_no=v.created_by "
        "WHERE v.report_id=%s ORDER BY v.version DESC", (report["id"],))
    report["versions"] = []
    for version in versions:
        try:
            _require_report_data({"meta": version.pop("meta"), "created_by": report["created_by"]}, principal)
        except PermissionDenied:
            continue
        report["versions"].append(version)
    return report


def report_html_hash(html: str) -> str:
    from hashlib import sha256

    return sha256(html.encode()).hexdigest()


def _load_report_assets(c, digests: set[str]) -> dict[str, str]:
    return {row["sha256"]: row["body"] for row in c.execute(
        f"SELECT sha256, body FROM {db.SCHEMA}.static_asset WHERE sha256=ANY(%s)", (sorted(digests),))}


def _read_report_html(row: dict, connection=None) -> str:
    def load(digests):
        if connection is not None:
            return _load_report_assets(connection, digests)
        with db.conn() as c:
            return _load_report_assets(c, digests)

    html = report_data.inflate_static(row["html"], load)
    expected = row["meta"].get("verification", {}).get("html_sha256")
    if expected and report_html_hash(html) != expected:
        raise Invalid("保存的报告正文与原验收证据不一致，无法原样交付")
    return html


def _store_report_html(c, html: str) -> str:
    folded, assets = report_data.deflate_static(html)
    if assets:
        known = {row["sha256"] for row in c.execute(
            f"SELECT sha256 FROM {db.SCHEMA}.static_asset WHERE sha256=ANY(%s)", (sorted(assets),))}
        for digest in sorted(assets.keys() - known):
            # 并发写入相同脚本时在唯一键上合并，脚本与报告版本在同一事务提交。
            c.execute(f"INSERT INTO {db.SCHEMA}.static_asset(sha256, body) VALUES (%s,%s) ON CONFLICT DO NOTHING",
                      (digest, assets[digest]))
    return folded


def migrate_report_versions() -> None:
    """为可核实的历史版本固定离线脚本和数据源指纹，并清理主记录里的重复正文。"""
    from .report_queries import source_target_hash

    with db.conn() as c, c.transaction():
        c.execute("SELECT pg_advisory_xact_lock(hashtext(%s), 2)", (settings.pg_schema,))
        key = "report_evidence_migration_v1"
        if c.execute(f"SELECT 1 FROM {db.SCHEMA}.setting WHERE key=%s", (key,)).fetchone():
            return
        c.execute(f"UPDATE {db.SCHEMA}.report r SET html='' FROM {db.SCHEMA}.report_version v "
                  "WHERE v.report_id=r.id AND v.version=r.revision AND r.html<>'' AND r.html=v.html")
        with c.cursor(name="legacy_report_assets") as rows:
            # 旧正文可能各自内联完整图表库，分批读取避免启动时一次加载所有大文档。
            rows.itersize = 16
            rows.execute(f"SELECT report_id, version, html, meta FROM {db.SCHEMA}.report_version "
                         "WHERE html LIKE ANY(%s) FOR UPDATE", ([
                             '%data-srg-vendor="echarts"%', '%data-srg-asset="report-formatters.js"%',
                             '%data-srg-vendor="embedded"%', '%data-srg-asset="embedded"%',
                         ],))
            for row in rows:
                try:
                    html = _read_report_html(row, c)
                    stored_html = _store_report_html(c, html)
                except (Invalid, report_data.ReportDataError):
                    # 原始字节不可恢复时保留记录，以便从备份修复。
                    log.warning("无法核实旧脚本，保留原记录：报告 %s 版本 %s", row["report_id"], row["version"])
                    continue
                if stored_html != row["html"]:
                    c.execute(f"UPDATE {db.SCHEMA}.report_version SET html=%s WHERE report_id=%s AND version=%s",
                              (stored_html, row["report_id"], row["version"]))
        # 历史记录仅在来源修订可核实时升级。锁定来源直到迁移完成，避免同时修改地址。
        sources = {row["id"]: row for row in c.execute(
            f"SELECT id, type, config, updated_at FROM {db.SCHEMA}.datasource FOR SHARE")}
        rows = c.execute(
            f"SELECT report_id, version, meta FROM {db.SCHEMA}.report_version "
            "WHERE jsonb_path_exists(meta, '$.scopes[*] ? (!exists(@.source_target_version))') FOR UPDATE"
        ).fetchall()
        for row in rows:
            meta = row["meta"]
            scopes = [*meta["scopes"], *(o["scope"] for o in meta.get("snapshot_origins", {}).values() if o.get("scope"))]
            changed = False
            for scope in scopes:
                source = sources.get(scope["source_id"])
                if (source is None or "source_target_version" in scope
                        or str(source["updated_at"]) != scope.get("source_revision")):
                    continue
                prior = scope.get("source_target")
                if prior is not None and prior != source_target_hash(source, scope["tables"], version=1):
                    continue
                scope.update(source_target=source_target_hash(source, scope["tables"]), source_target_version=2)
                changed = True
            if changed:
                c.execute(f"UPDATE {db.SCHEMA}.report_version SET meta=%s WHERE report_id=%s AND version=%s",
                          (db.jsonb(meta), row["report_id"], row["version"]))
        c.execute(f"INSERT INTO {db.SCHEMA}.setting(key, value) VALUES (%s, 'done')", (key,))


def _report_name(name: str) -> str:
    name = name.strip()
    if not name or "\x00" in name:
        raise Invalid("请输入有效的报告名称")
    return name


def _insert_report_version(c, report_id: int, version: int, base_version: int | None, name: str, html: str,
                           meta: dict, template_id: int | None, template_version: int | None,
                           source: dict, created_by: str | None, change_note: str = "") -> None:
    c.execute(
        f"INSERT INTO {db.SCHEMA}.report_version(report_id, version, base_version, name, html, meta, template_id, "
        "template_version, markdown, dataset_id, source_owner, created_by, change_note) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        (report_id, version, base_version, name, html, db.jsonb(meta), template_id, template_version,
         source.get("markdown"), source.get("dataset_id"), source.get("source_owner"), created_by, change_note),
    )


def save_report(name: str, html: str, template_id: int | None, template_version: int | None, meta: dict,
                created_by: str | None = None, *, source: dict | None = None,
                principal: Principal | None = None) -> dict:
    # 版本库只接收已验收的精确字节，旧格式可读但不能通过另一个入口发布。
    if (not source or meta.get("source") not in ("assembled_html", "compiled_spec") or not meta.get("scopes") or
            meta.get("verification", {}).get("status") != "passed" or
            meta.get("verification", {}).get("html_sha256") != report_html_hash(html)):
        raise Invalid("新报告必须提交服务端验收的预览")
    if error := report_document_error(html, require_runtime=False):
        raise Invalid(error)
    name = _report_name(name)
    meta = {**meta, "html_bytes": len(html.encode()), "html_chars": len(html), "single_file": True}
    source_data = dict(source or {})
    ds_id = source_data.get("dataset_id") or meta.get("dataset_id")
    with db.conn() as c, c.transaction():
        require_report_template(principal, template_id, template_version, dataset_id=ds_id, connection=c)
        if source_data.get("markdown"):
            source_data["markdown"] = sync_draft_json_template(source_data["markdown"], template_id, template_version)
        source_data["template_id"] = template_id
        source_data["template_version"] = template_version
        stored_html = _store_report_html(c, html)
        row = c.execute(
            f"INSERT INTO {db.SCHEMA}.report(name, template_id, template_version, html, meta, created_by) "
            "VALUES (%s,%s,%s,%s,%s,%s) RETURNING id, name, template_id, template_version, meta, created_at, created_by",
            (name, template_id, template_version, "", db.jsonb(meta), created_by),
        ).fetchone()
        _insert_report_version(c, row["id"], 1, None, name, stored_html, meta, template_id, template_version,
                               source_data, created_by)
    return {**row, "size": len(html), "revision": 1, "latest_version": 1, "current_version": 1,
            "base_version": None, **report_links(row["id"])}


class ReportConflict(RuntimeError):
    pass


def _lock_report(connection, report_id: int) -> dict:
    # 编辑、选择及授权变更锁定同一行。等待期间撤销的权限会在后续查询中生效。
    return _one(connection.execute(
        f"SELECT id, created_by, revision FROM {db.SCHEMA}.report WHERE id=%s FOR UPDATE", (report_id,)).fetchone(), "报告")


def _locked_report_access(c, report: dict, principal: Principal) -> str | None:
    if _report_access(principal, report) == "manage":
        return "manage"
    share = c.execute(f"SELECT access_level FROM {db.SCHEMA}.report_share WHERE report_id=%s AND emp_no=%s",
                      (report["id"], principal.emp_no)).fetchone()
    return _report_access(principal, {**report, **(share or {})})


def _select_report_version(c, report_id: int, emp_no: str, version: int | None) -> None:
    if version is None:
        c.execute(f"DELETE FROM {db.SCHEMA}.report_selection WHERE report_id=%s AND emp_no=%s", (report_id, emp_no))
        return
    _one(c.execute(f"SELECT version FROM {db.SCHEMA}.report_version WHERE report_id=%s AND version=%s",
                   (report_id, version)).fetchone(), "报告版本")
    c.execute(
        f"INSERT INTO {db.SCHEMA}.report_selection(report_id, emp_no, version) VALUES (%s,%s,%s) "
        "ON CONFLICT (report_id, emp_no) DO UPDATE SET version=EXCLUDED.version", (report_id, emp_no, version),
    )


def select_report_version(report_id: int, principal: Principal, version: int | None) -> dict:
    with db.conn() as c, c.transaction():
        report_id, _ = _report_target(c, report_id)
        report = _lock_report(c, report_id)
        if _locked_report_access(c, report, principal) is None:
            raise PermissionDenied("无权查看该报告")
        selected = _one(c.execute(f"SELECT meta FROM {db.SCHEMA}.report_version WHERE report_id=%s AND version=%s",
                                  (report_id, version or report["revision"])).fetchone(), "报告版本")
        _require_report_data({**report, **selected}, principal)
        _select_report_version(c, report_id, principal.emp_no, version)
    return get_report(report_id, principal, with_html=False)


def update_report(report_id: int, principal: Principal, name: str, html: str | None, base_version: int | None = None,
                  *, expected_version: int | None = None, change_note: str = "",
                  rendered: tuple[dict, dict] | None = None,
                  template_id: int | None = None, template_version: int | None = None) -> dict:
    name = _report_name(name)
    change_note = change_note.strip()
    if len(change_note) > 500 or "\x00" in change_note:
        raise Invalid("修改说明最多 500 个字符")
    with db.conn() as c, c.transaction():
        report_id, legacy_version = _report_target(c, report_id)
        row = _lock_report(c, report_id)
        access = _locked_report_access(c, row, principal)
        if access not in ("manage", "edit"):
            raise PermissionDenied("无权编辑该报告")
        if expected_version is not None and expected_version != row["revision"]:
            raise ReportConflict("报告已被更新，请读取修改基准后重新保存")
        if base_version is None and legacy_version is not None:
            base_version = legacy_version
        if base_version is None:
            # 默认基准为该员工当前选择；历史链接仍可直接指定其原始快照。
            selected = c.execute(f"SELECT version FROM {db.SCHEMA}.report_selection WHERE report_id=%s AND emp_no=%s",
                                 (report_id, principal.emp_no)).fetchone()
            base_version = selected["version"] if selected else row["revision"]
        base = _one(c.execute(f"SELECT * FROM {db.SCHEMA}.report_version WHERE report_id=%s AND version=%s",
                              (report_id, base_version)).fetchone(), "报告版本")
        _require_report_data({**base, "created_by": row["created_by"]}, principal)
        meta, source = (base["meta"], base) if rendered is None else rendered
        if rendered is None:
            base_html = _read_report_html(base, c)
            # 管理台仍可更新名称或说明。业务正文变更须经过 Chromium 验收。
            if html is not None and html not in (base_html, report_data.for_edit(base_html)):
                raise Invalid("正文变更请提交已验收的修订预览")
            html = base_html
        else:
            if (meta.get("source") not in ("assembled_html", "compiled_spec") or not meta.get("scopes") or
                    meta.get("verification", {}).get("status") != "passed" or
                    meta.get("verification", {}).get("html_sha256") != report_html_hash(html)):
                raise Invalid("修订内容与验收证据不一致")
            _require_report_data({"meta": meta, "created_by": row["created_by"]}, principal)
            if row["created_by"] != principal.emp_no and row["created_by"]:
                from .auth import principal_for

                _require_report_data({"meta": meta, "created_by": row["created_by"]}, principal_for(row["created_by"]))
        if rendered is not None and (error := report_document_error(html)):
            raise Invalid(error)
        meta = {**meta, "html_bytes": len(html.encode()), "html_chars": len(html),
                "single_file": rendered is not None or meta.get("single_file", False)}
        # 仅改名称或说明时直接复用已核对的存储字节，沿用旧版本的脚本引用。
        stored_html = base["html"] if rendered is None else _store_report_html(c, html)
        version = row["revision"] + 1
        if rendered is not None:
            src_tid, src_tver = resolve_template_pair(
                source.get("template_id"), source.get("template_version"),
                default_id=base["template_id"], default_version=base["template_version"],
            )
            tid, tver = resolve_template_pair(
                template_id, template_version, default_id=src_tid, default_version=src_tver,
            )
            ds_id = source.get("dataset_id") or meta.get("dataset_id") or base.get("dataset_id") or base["meta"].get("dataset_id")
            require_report_template(principal, tid, tver, dataset_id=ds_id, connection=c)
            if base["template_id"] is not None and tid == base["template_id"] and (tver or 0) <= (base["template_version"] or 0):
                raise Invalid(
                    "修改报告正文时必须同步更新报告模板：请先调用 save_report_template 保存新版模板"
                    "（若无权修改他人模板，请基于原模板另存为新模板），再传入新的 template_id 和 template_version 提交修订"
                )
            source = {
                **source,
                "template_id": tid,
                "template_version": tver,
                "markdown": sync_draft_json_template(source.get("markdown"), tid, tver),
            }
        elif template_id is not None or template_version is not None:
            tid, tver = resolve_template_pair(
                template_id, template_version, default_id=base["template_id"], default_version=base["template_version"],
            )
            ds_id = base.get("dataset_id") or base["meta"].get("dataset_id")
            require_report_template(principal, tid, tver, dataset_id=ds_id, connection=c)
            source = {
                **base,
                "template_id": tid,
                "template_version": tver,
                "markdown": sync_draft_json_template(base.get("markdown"), tid, tver),
            }
        else:
            tid, tver = base["template_id"], base["template_version"]
            if tid is not None:
                c.execute(f"SELECT id FROM {db.SCHEMA}.report_template WHERE id=%s FOR KEY SHARE", (tid,))
        _insert_report_version(c, report_id, version, base_version, name, stored_html, meta, tid,
                               tver, source, principal.emp_no, change_note)
        # 保存后让编辑者跟随最新版本，其他员工原有的选择照常保留。
        _select_report_version(c, report_id, principal.emp_no, None)
        c.execute(
            f"UPDATE {db.SCHEMA}.report SET name=%s, html=%s, meta=%s, template_id=%s, template_version=%s, revision=%s "
            "WHERE id=%s",
            (name, "", db.jsonb(meta), tid, tver, version, report_id),
        )
    return {**get_report(report_id, principal, with_html=False, version=version), **report_links(report_id, version)}


def _require_report_manager(principal: Principal, row: dict) -> None:
    if _report_access(principal, row) != "manage":
        raise PermissionDenied("只有报告创建人和管理员可以管理分享或删除报告")


def delete_report(report_id: int, principal: Principal) -> None:
    with db.conn() as c, c.transaction():
        _require_report_manager(principal, _lock_report(c, report_id))
        c.execute(f"DELETE FROM {db.SCHEMA}.report WHERE id=%s", (report_id,))


def list_report_shares(report_id: int, principal: Principal) -> list[dict]:
    report = get_report(report_id, principal, with_html=False)
    _require_report_manager(principal, report)
    return _list_shares(f"{db.SCHEMA}.report_share", "report_id", report["id"])


def _list_shares(table: str, key: str, resource_id: int) -> list[dict]:
    return db.fetchall(
        "SELECT s.emp_no, COALESCE(e.name,'') AS name, COALESCE(e.enabled,false) AS enabled, "
        f"(e.emp_no IS NOT NULL) AS registered, s.access_level FROM {table} s "
        f"LEFT JOIN {db.SCHEMA}.employee e ON e.emp_no=s.emp_no WHERE s.{key}=%s ORDER BY s.emp_no", (resource_id,))


def search_report_recipients(report_id: int, principal: Principal, q: str) -> list[dict]:
    report = get_report(report_id, principal, with_html=False)
    _require_report_manager(principal, report)
    return _search_share_recipients(report["created_by"], q)


def _search_share_recipients(owner: str | None, q: str) -> list[dict]:
    if "\x00" in q:
        raise Invalid("请输入有效的姓名或工号")
    # 仅提供分享所需的目录字段，工号精确匹配优先，其余结果可继续缩小搜索范围。
    pattern = _contains_pattern(q)
    return db.fetchall(
        f"SELECT emp_no, name FROM {db.SCHEMA}.employee WHERE enabled AND emp_no IS DISTINCT FROM %s "
        "AND (emp_no ILIKE %s OR name ILIKE %s) "
        "ORDER BY (emp_no = %s) DESC, name, emp_no LIMIT 20",
        (owner, pattern, pattern, q.strip()))


def _share_emp_no(emp_no: str) -> str:
    emp_no = emp_no.strip()
    if not emp_no or emp_no in (".", "..") or re.search(r"[\x00-\x1f\x7f/\\]", emp_no):
        raise Invalid("请输入有效的员工工号")
    return emp_no


def set_report_share(report_id: int, principal: Principal, emp_no: str, access_level: str) -> dict:
    emp_no = _share_emp_no(emp_no)
    with db.conn() as c, c.transaction():
        report = _lock_report(c, report_id)
        _require_report_manager(principal, report)
        if emp_no == report["created_by"]:
            raise Invalid("报告创建人已拥有管理权限")
        employee = c.execute(f"SELECT emp_no, name, enabled, roles, is_admin FROM {db.SCHEMA}.employee WHERE emp_no=%s FOR SHARE",
                             (emp_no,)).fetchone()
        if not employee or not employee["enabled"]:
            raise Invalid("接收人需先登记并启用，才能核实报告数据权限")
        _require_report_share_data(c, report, report["revision"],
                                   Principal(emp_no, is_admin=employee["is_admin"], roles=employee["roles"]))
        c.execute(
            f"INSERT INTO {db.SCHEMA}.report_share(report_id, emp_no, access_level) VALUES (%s,%s,%s) "
            "ON CONFLICT (report_id, emp_no) DO UPDATE SET access_level=EXCLUDED.access_level",
            (report_id, emp_no, access_level))
        return {"emp_no": emp_no, "name": employee["name"] if employee else "", "enabled": bool(employee),
                "registered": bool(employee), "access_level": access_level}


def _require_report_share_data(connection, report: dict, version: int, principal: Principal) -> None:
    current = _one(connection.execute(
        f"SELECT meta FROM {db.SCHEMA}.report_version WHERE report_id=%s AND version=%s", (report["id"], version),
    ).fetchone(), "报告版本")
    if not current["meta"].get("scopes"):
        raise Invalid("报告缺少可验证来源，请重新取数并生成报告后分享")
    _require_report_data({**report, **current}, principal, connection=connection)


def revoke_report_share(report_id: int, principal: Principal, emp_no: str) -> None:
    with db.conn() as c, c.transaction():
        _require_report_manager(principal, _lock_report(c, report_id))
        c.execute(f"DELETE FROM {db.SCHEMA}.report_share WHERE report_id=%s AND emp_no=%s", (report_id, emp_no.strip()))


# ============================ 场景和模板分享 ============================
# SQL 标识符只从固定资源配置取值。两种资源共用目录查找和权限维护。
_RESOURCE_SHARES = {
    "dataset": (f"{db.SCHEMA}.dataset", f"{db.SCHEMA}.dataset_share", "dataset_id", "owner_emp_no", "业务场景"),
    "template": (f"{db.SCHEMA}.report_template", f"{db.SCHEMA}.report_template_share",
                 "template_id", "created_by", "报告模板"),
}


def _share_resource(kind: str, resource_id: int, principal: Principal | None, *, connection=None) -> dict:
    table, _, _, owner_key, label = _RESOURCE_SHARES[kind]
    cols = f"{owner_key} AS owner, datasource_id, enabled" if kind == "dataset" else f"{owner_key} AS owner, dataset_id"
    sql = f"SELECT {cols} FROM {table} WHERE id=%s"
    params = (resource_id,)
    row = (connection.execute(sql + " FOR UPDATE", params).fetchone() if connection is not None
           else db.fetchone(sql, params))
    resource = _one(row, label)
    if principal is not None and not _manages(principal, resource["owner"]):
        raise PermissionDenied(f"只有{label}创建人和管理员可以管理分享")
    return resource


def list_resource_shares(kind: str, resource_id: int, principal: Principal) -> list[dict]:
    _share_resource(kind, resource_id, principal)
    _, table, key, _, _ = _RESOURCE_SHARES[kind]
    return _list_shares(table, key, resource_id)


def search_resource_recipients(kind: str, resource_id: int, principal: Principal, q: str) -> list[dict]:
    resource = _share_resource(kind, resource_id, principal)
    return _search_share_recipients(resource["owner"], q)


def _require_share_data(connection, kind: str, resource_id: int, resource: dict, recipient: Principal) -> None:
    if kind == "template":
        dataset_id = resource["dataset_id"]
        if dataset_id is not None and not permission.access_for(recipient, connection=connection).can_dataset(dataset_id):
            raise PermissionDenied("接收人无权访问该模板关联的业务场景")
        return

    source = get_datasource(resource["datasource_id"], connection=connection) if resource["datasource_id"] else None
    if not resource["enabled"] or not source or not source["enabled"]:
        raise Invalid("请先启用业务场景及其数据源")
    tables = {row["table_name"] for row in connection.execute(
        f"SELECT table_name FROM {db.SCHEMA}.dataset_table WHERE dataset_id=%s", (resource_id,)).fetchall()}
    if not tables:
        raise Invalid("该业务场景尚未配置数据表")
    # 场景管理者授予本场景内的表权限。个人场景的授权以创建人仍能引用这些来源表为前提。
    if resource["owner"] is not None:
        owner = connection.execute(f"SELECT emp_no, enabled, is_admin, roles FROM {db.SCHEMA}.employee WHERE emp_no=%s",
                                   (resource["owner"],)).fetchone()
        if not tables.issubset(permission.personal_scene_share_tables(source, owner)):
            raise PermissionDenied("该个人场景的创建人缺少当前来源表权限，请先恢复来源授权")


def set_resource_share(kind: str, resource_id: int, principal: Principal, emp_no: str, access_level: str) -> dict:
    emp_no = _share_emp_no(emp_no)
    _, table, key, _, label = _RESOURCE_SHARES[kind]
    with db.conn() as c, c.transaction():
        resource = _share_resource(kind, resource_id, principal, connection=c)
        if emp_no == resource["owner"]:
            raise Invalid(f"{label}创建人已拥有管理权限")
        employee = c.execute(f"SELECT name, enabled, roles, is_admin FROM {db.SCHEMA}.employee WHERE emp_no=%s FOR SHARE",
                             (emp_no,)).fetchone()
        if not employee or not employee["enabled"]:
            raise Invalid("接收人须为已登记并启用的员工")
        _require_share_data(c, kind, resource_id, resource,
                            Principal(emp_no, is_admin=employee["is_admin"], roles=employee["roles"]))
        c.execute(
            f"INSERT INTO {table}({key}, emp_no, access_level) VALUES (%s,%s,%s) "
            f"ON CONFLICT ({key}, emp_no) DO UPDATE SET access_level=EXCLUDED.access_level",
            (resource_id, emp_no, access_level),
        )
    return {"emp_no": emp_no, "name": employee["name"], "enabled": True, "registered": True, "access_level": access_level}


def revoke_resource_share(kind: str, resource_id: int, principal: Principal, emp_no: str) -> None:
    emp_no = _share_emp_no(emp_no)
    _, table, key, _, _ = _RESOURCE_SHARES[kind]
    with db.conn() as c, c.transaction():
        _share_resource(kind, resource_id, principal, connection=c)
        c.execute(f"DELETE FROM {table} WHERE {key}=%s AND emp_no=%s", (resource_id, emp_no))


# ============================ 24 小时领取链接 ============================
_SHARE_LINK_KEYS = {"datasets": "dataset_id", "templates": "template_id", "reports": "report_id"}
_LINK_RESOURCE_KINDS = {"datasets": "dataset", "templates": "template"}


class ShareLinkExpired(LookupError):
    pass


def _link_resource(connection, kind: str, resource_id: int, manager: Principal | None = None) -> dict:
    if kind == "reports":
        report = _lock_report(connection, resource_id)
        if manager is not None:
            _require_report_manager(manager, report)
        return {**report, "owner": report["created_by"]}
    return _share_resource(_LINK_RESOURCE_KINDS[kind], resource_id, manager, connection=connection)


def _share_link_info(row: dict) -> dict:
    return {"id": row["id"], "access_level": row["access_level"], "expires_at": row["expires_at"],
            "version": row["report_version"], "url": f"{settings.public_base_url}/#claim/{crypto.decrypt(row['token_cipher'])}"}


def list_share_links(kind: str, resource_id: int, principal: Principal) -> list[dict]:
    key = _SHARE_LINK_KEYS[kind]
    with db.conn() as c, c.transaction():
        _link_resource(c, kind, resource_id, principal)
        rows = c.execute(f"SELECT id, token_cipher, report_version, access_level, expires_at FROM {db.SCHEMA}.share_link "
                         f"WHERE {key}=%s AND expires_at > clock_timestamp() ORDER BY expires_at DESC", (resource_id,)).fetchall()
    return [_share_link_info(row) for row in rows]


def create_share_link(kind: str, resource_id: int, principal: Principal, level: str, version: int | None) -> dict:
    if version is not None and kind != "reports":
        raise Invalid("领取链接仅可指定报告版本")
    token = secrets.token_urlsafe(32)
    cipher = crypto.encrypt(token)
    key = _SHARE_LINK_KEYS[kind]
    with db.conn() as c, c.transaction():
        resource = _link_resource(c, kind, resource_id, principal)
        if kind == "reports":
            version = version if version is not None else resource["revision"]
            _require_report_share_data(c, resource, version, principal)
        else:
            _require_share_data(c, _LINK_RESOURCE_KINDS[kind], resource_id, resource, principal)
        # 过期链接的领取记录可随链接清理，已领取的资源授权存放在原有分享表中。
        c.execute(f"DELETE FROM {db.SCHEMA}.share_link WHERE {key}=%s AND expires_at <= clock_timestamp()", (resource_id,))
        row = c.execute(
            f"INSERT INTO {db.SCHEMA}.share_link(id, token_hash, token_cipher, {key}, report_version, access_level) "
            "VALUES (%s,%s,%s,%s,%s,%s) RETURNING id, token_cipher, report_version, access_level, expires_at",
            (uuid4(), sha256(token.encode()).hexdigest(), cipher, resource_id, version, level),
        ).fetchone()
    return _share_link_info(row)


def revoke_share_link(kind: str, resource_id: int, link_id: UUID, principal: Principal) -> None:
    key = _SHARE_LINK_KEYS[kind]
    with db.conn() as c, c.transaction():
        _link_resource(c, kind, resource_id, principal)
        c.execute(f"DELETE FROM {db.SCHEMA}.share_link WHERE id=%s AND {key}=%s", (link_id, resource_id))


def claim_share_link(token: str, principal: Principal) -> dict:
    digest = sha256(token.encode()).hexdigest()
    with db.conn() as c, c.transaction():
        target = c.execute(f"SELECT id, dataset_id, template_id, report_id FROM {db.SCHEMA}.share_link "
                           "WHERE token_hash=%s AND expires_at > clock_timestamp()", (digest,)).fetchone()
        if not target:
            raise ShareLinkExpired("领取链接已过期、已撤销或无效，请联系分享人获取新链接")
        kind, key = next((kind, key) for kind, key in _SHARE_LINK_KEYS.items() if target[key] is not None)
        resource_id = target[key]
        # 获取资源锁后再读取链接，和撤销链接、撤销个人授权使用相同的加锁顺序。
        try:
            resource = _link_resource(c, kind, resource_id)
        except NotFound as exc:
            raise ShareLinkExpired("该分享资源已删除") from exc
        link = c.execute(f"SELECT access_level, report_version FROM {db.SCHEMA}.share_link "
                         "WHERE id=%s AND expires_at > clock_timestamp()",
                         (target["id"],)).fetchone()
        if not link:
            raise ShareLinkExpired("领取链接已过期或已撤销，请联系分享人获取新链接")
        employee = c.execute(f"SELECT enabled, is_admin, roles FROM {db.SCHEMA}.employee WHERE emp_no=%s FOR SHARE",
                             (principal.emp_no,)).fetchone()
        if not employee or not employee["enabled"]:
            raise PermissionDenied("请使用已登记并启用的员工账号领取")
        recipient = Principal(principal.emp_no, is_admin=employee["is_admin"], roles=employee["roles"])
        version = link["report_version"]
        if kind == "reports":
            _require_report_share_data(c, resource, version, recipient)
            table = f"{db.SCHEMA}.report_share"
            path = f"/reports/{resource_id}?version={version}"
        else:
            resource_kind = _LINK_RESOURCE_KINDS[kind]
            _require_share_data(c, resource_kind, resource_id, resource, recipient)
            table = _RESOURCE_SHARES[resource_kind][1]
            path = f"/#{kind}/{resource_id}"
        level = "manage"
        if not _manages(recipient, resource["owner"]):
            claimed = c.execute(f"SELECT 1 FROM {db.SCHEMA}.share_link_claim WHERE link_id=%s AND emp_no=%s",
                                (target["id"], recipient.emp_no)).fetchone()
            if claimed:
                share = c.execute(f"SELECT access_level FROM {table} WHERE {key}=%s AND emp_no=%s",
                                  (resource_id, recipient.emp_no)).fetchone()
                if not share:
                    raise PermissionDenied("该链接已领取过，当前分享权限已撤销")
            else:
                # 领取查看链接时保留既有编辑权限，授权及领取记录在同一事务提交。
                share = c.execute(
                    f"INSERT INTO {table} AS s({key}, emp_no, access_level) VALUES (%s,%s,%s) "
                    f"ON CONFLICT ({key}, emp_no) DO UPDATE SET access_level="
                    "CASE WHEN s.access_level='edit' THEN 'edit' ELSE EXCLUDED.access_level END RETURNING access_level",
                    (resource_id, recipient.emp_no, link["access_level"]),
                ).fetchone()
                c.execute(f"INSERT INTO {db.SCHEMA}.share_link_claim(link_id, emp_no) VALUES (%s,%s)",
                          (target["id"], recipient.emp_no))
            level = share["access_level"]
    return {"kind": kind, "access_level": level, "url": settings.public_path(path)}


# ============================ 其他 ============================
def reindex_all(only_stale: bool = False) -> dict:
    cond = " WHERE embedding_sig IS DISTINCT FROM %s" if only_stale else ""
    params = (settings.embedding_signature,) if only_stale else None
    ds_ids = [r["id"] for r in db.fetchall(f"SELECT id FROM {db.SCHEMA}.dataset" + cond,
                                          (_dataset_index_signature(),) if only_stale else None)]
    rule_ids = [r["id"] for r in db.fetchall(f"SELECT id FROM {db.SCHEMA}.style_rule" + cond, params)]
    for i in ds_ids:
        reindex_dataset(i)
    for i in rule_ids:
        reindex_rule(i)
    failed = db.fetchone(
        f"SELECT (SELECT count(*) FROM {db.SCHEMA}.dataset WHERE embedding IS NULL) + "
        f"(SELECT count(*) FROM {db.SCHEMA}.style_rule WHERE embedding IS NULL) AS n"
    )["n"]
    if not failed:
        db.set_setting("embedding_signature", settings.embedding_signature)
    return {"datasets": len(ds_ids), "style_rules": len(rule_ids), "not_vectorized": failed}


def load_custom_words() -> None:
    rows = db.fetchall(f"SELECT business_scenario, tags, semantic_metrics FROM {db.SCHEMA}.dataset")
    words = []
    for r in rows:
        words.append(r["business_scenario"])
        words.extend(r["tags"] or [])
        for k in (r.get("semantic_metrics") or {}):
            words.extend((k, k.replace("_", " ")))
    add_words(words)


def stats() -> dict:
    return db.fetchone(
        f"SELECT (SELECT count(*) FROM {db.SCHEMA}.datasource) AS datasources, "
        f"(SELECT count(*) FROM {db.SCHEMA}.dataset) AS datasets, "
        f"(SELECT count(*) FROM {db.SCHEMA}.style_rule) AS style_rules, "
        f"(SELECT count(*) FROM {db.SCHEMA}.report_template) AS templates, "
        f"(SELECT count(*) FROM {db.SCHEMA}.report) AS reports, "
        f"(SELECT count(*) FROM {db.SCHEMA}.employee) AS employees"
    )


# ============================ 权限：员工 / 授权 / 令牌 ============================
def list_employees() -> list[dict]:
    return db.fetchall(
        f"SELECT e.*, (SELECT count(*) FROM {db.SCHEMA}.table_grant g WHERE g.subject_type='employee' AND g.subject=e.emp_no) "
        f"AS direct_grants FROM {db.SCHEMA}.employee e ORDER BY e.emp_no")


def save_employee(data: dict, emp_no: str | None = None) -> dict:
    no = (emp_no or data.get("emp_no") or "").strip()
    if not no:
        raise Invalid("工号不能为空")
    # 权限和启用状态只接受 JSON 布尔值，避免把字符串 "false" 当成真值。
    for flag in ("is_admin", "enabled"):
        if flag in data and not isinstance(data[flag], bool):
            raise Invalid(f"{flag} 必须为布尔值（true 或 false）")
    name, department = data.get("name") or "", data.get("department") or ""
    roles = [r.strip() for r in data.get("roles") or [] if r and r.strip()]
    if emp_no:
        # 只改系统身份时保留数据角色和启用状态；显式的 false、空数组仍会写入。
        return _one(db.fetchone(
            f"UPDATE {db.SCHEMA}.employee SET name=COALESCE(%s, name), department=COALESCE(%s, department), "
            "roles=COALESCE(%s, roles), is_admin=COALESCE(%s, is_admin), enabled=COALESCE(%s, enabled), "
            "updated_at=now() WHERE emp_no=%s RETURNING *",
            (name if "name" in data else None, department if "department" in data else None,
             roles if "roles" in data else None, data.get("is_admin"), data.get("enabled"), no)), "员工")
    if db.fetchone(f"SELECT 1 AS x FROM {db.SCHEMA}.employee WHERE emp_no=%s", (no,)):
        raise Invalid(f"工号 {no} 已存在")
    return db.fetchone(f"INSERT INTO {db.SCHEMA}.employee(emp_no, name, department, roles, is_admin, enabled) "
                       "VALUES (%s,%s,%s,%s,%s,%s) RETURNING *",
                       (no, name, department, roles, data.get("is_admin", False), data.get("enabled", True)))


def delete_employee(emp_no: str) -> None:
    # 删除员工时撤销数据直授和报告授权，浏览器会话由外键一并清理。
    with db.conn() as c, c.transaction():
        c.execute(f"DELETE FROM {db.SCHEMA}.table_grant WHERE subject_type='employee' AND subject=%s", (emp_no,))
        deleted = c.execute(f"DELETE FROM {db.SCHEMA}.employee WHERE emp_no=%s RETURNING emp_no", (emp_no,)).fetchone()
        if deleted:
            c.execute(f"DELETE FROM {db.SCHEMA}.report_share WHERE emp_no=%s", (emp_no,))


def list_grants() -> list[dict]:
    return db.fetchall(
        f"SELECT g.*, d.business_scenario, e.name AS employee_name FROM {db.SCHEMA}.table_grant g "
        f"JOIN {db.SCHEMA}.dataset d ON d.id=g.dataset_id "
        f"LEFT JOIN {db.SCHEMA}.employee e ON g.subject_type='employee' AND e.emp_no=g.subject "
        "ORDER BY g.subject_type, g.subject, d.business_scenario, g.table_name")


def add_grants(data: dict) -> dict:
    st = data.get("subject_type")
    subject = (data.get("subject") or "").strip()
    if st not in ("employee", "role") or not subject:
        raise Invalid("请指定授权对象（员工工号或角色编码）")
    ds = get_dataset(int(data.get("dataset_id") or 0))
    tables = data.get("tables")
    # 空表单不能意外变成全表授权。全表范围由调用方显式提交 ["*"]。
    if not isinstance(tables, list) or not tables or not all(isinstance(table, str) for table in tables):
        raise Invalid("请指定要授权的数据表；全部表请显式提交 [\"*\"]")
    valid = {t["table_name"] for t in ds["tables"]}
    bad = [t for t in tables if t != "*" and t not in valid]
    if bad:
        raise Invalid(f"数据集「{ds['business_scenario']}」中不存在表：{bad}")
    if st == "employee" and not db.fetchone(f"SELECT 1 AS x FROM {db.SCHEMA}.employee WHERE emp_no=%s", (subject,)):
        raise Invalid(f"工号 {subject} 未登记，请先在员工中添加")
    chosen = ["*"] if "*" in tables else tables
    rows = db.fetchall(
        f"INSERT INTO {db.SCHEMA}.table_grant(subject_type, subject, dataset_id, table_name) "
        "SELECT %s,%s,%s,table_name FROM unnest(%s::text[]) AS names(table_name) "
        "ON CONFLICT DO NOTHING RETURNING id", (st, subject, ds["id"], chosen))
    return {"added": len(rows)}


def delete_grant(grant_id: int) -> None:
    db.execute(f"DELETE FROM {db.SCHEMA}.table_grant WHERE id=%s", (grant_id,))


__all__ = ["NotFound", "Invalid", "ConnectorError"]
