use serde_json::{json, Value};

use super::*;

const DIALECTS: [&str; 5] = ["postgres", "mysql", "mssql", "trino", "vertica"];

/// The schema unqualified names resolve to in the fixture.
fn home(d: &str) -> &'static str {
    match d {
        "mysql" => "sales",
        "mssql" => "dbo",
        "trino" => "analytics",
        _ => "public",
    }
}

fn apply(connection: &str, ops: Value) {
    suggest_apply_metadata(connection, &ops.to_string()).expect("metadata applies");
}

fn columns(names: &[&str]) -> Vec<Value> {
    names
        .iter()
        .map(|n| json!({"name": n, "type": "bigint"}))
        .collect()
}

fn fixture(d: &str) -> String {
    let s = home(d);
    let id = format!("fixture-{d}");
    let table = |name: &str, kind: &str| json!({"name": name, "type": kind});
    apply(
        &id,
        json!([
            {"op": "reset"},
            {"op": "catalogs", "names": ["sales", "warehouse"]},
            {"op": "tables", "catalog": "sales", "schema": s, "items": [
                table("orders", "table"), table("customers", "table"),
                table("Order Details", "table"), table("recent_orders", "view")]},
            {"op": "columns", "catalog": "sales", "schema": s, "table": "orders",
             "items": columns(&["order_id", "customer_id", "total"])},
            {"op": "columns", "catalog": "sales", "schema": s, "table": "customers",
             "items": columns(&["customer_id", "email", "Full Name"])},
        ]),
    );
    if d != "mysql" {
        apply(
            &id,
            json!([
                {"op": "schemas", "catalog": "sales", "names": [s, "audit"]},
                {"op": "tables", "catalog": "sales", "schema": "audit",
                 "items": [table("order_log", "table")]},
                {"op": "columns", "catalog": "sales", "schema": "audit", "table": "order_log",
                 "items": columns(&["logged_at"])},
            ]),
        );
    }
    id
}

struct Reply {
    context: String,
    items: Vec<Value>,
    truncated: bool,
    missing: Vec<Value>,
    start: usize,
    end: usize,
}

impl Reply {
    fn inserts(&self, kinds: &[&str]) -> Vec<String> {
        self.items
            .iter()
            .filter(|i| kinds.is_empty() || kinds.contains(&i["kind"].as_str().unwrap()))
            .map(|i| i["insertText"].as_str().unwrap().to_string())
            .collect()
    }

    fn columns(&self) -> Vec<String> {
        self.inserts(&["column"])
    }

    fn tables(&self) -> Vec<String> {
        self.inserts(&["table", "view"])
    }

    fn keywords(&self) -> Vec<String> {
        self.inserts(&["keyword"])
    }

    fn kinds(&self) -> Vec<&str> {
        let mut kinds: Vec<&str> = self
            .items
            .iter()
            .map(|i| i["kind"].as_str().unwrap())
            .collect();
        kinds.dedup();
        kinds
    }

    fn item(&self, insert: &str) -> &Value {
        self.items
            .iter()
            .find(|i| i["insertText"] == insert)
            .unwrap_or_else(|| panic!("no item {insert} in {:?}", self.inserts(&[])))
    }
}

fn request(id: &str, request: Value) -> Reply {
    let v: Value =
        serde_json::from_str(&suggest(id, &request.to_string()).expect("suggest")).expect("json");
    Reply {
        context: v["context"].as_str().unwrap().into(),
        items: v["items"].as_array().unwrap().clone(),
        truncated: v["truncated"].as_bool().unwrap(),
        missing: v["missing"].as_array().unwrap().clone(),
        start: v["replaceStart"].as_u64().unwrap() as usize,
        end: v["replaceEnd"].as_u64().unwrap() as usize,
    }
}

/// Splits `SELECT | FROM t` into the SQL and the UTF-16 cursor offset.
fn marked(text: &str) -> (String, usize) {
    let at = text.find('|').expect("cursor marker");
    (
        format!("{}{}", &text[..at], &text[at + 1..]),
        utf16_len(&text[..at]),
    )
}

fn ask_with(d: &str, id: &str, text: &str, extra: Value) -> Reply {
    let (sql, offset) = marked(text);
    let mut body = json!({"sql": sql, "offset": offset, "dialect": d,
        "defaultCatalog": "sales", "defaultSchema": home(d), "limit": 500});
    for (key, value) in extra.as_object().into_iter().flatten() {
        body[key] = value.clone();
    }
    request(id, body)
}

fn ask(d: &str, text: &str) -> Reply {
    ask_with(d, &fixture(d), text, json!({}))
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

fn quoted(d: &str, name: &str) -> String {
    match d {
        "mysql" => format!("`{name}`"),
        "mssql" => format!("[{name}]"),
        _ => format!("\"{name}\""),
    }
}

fn home_tables(d: &str) -> Vec<String> {
    vec![
        "customers".into(),
        quoted(d, "Order Details"),
        "orders".into(),
        "recent_orders".into(),
    ]
}

const ORDER_COLUMNS: [&str; 3] = ["order_id", "customer_id", "total"];

#[test]
fn relation_positions_list_tables_then_schemas_then_other_tables() {
    for d in DIALECTS {
        for text in [
            "SELECT * FROM |",
            "SELECT * FROM orders o JOIN |",
            "SELECT * FROM orders, |",
            "SELECT * FROM orders o LEFT OUTER JOIN |",
            "INSERT INTO |",
            "UPDATE |",
            "DELETE FROM |",
            "TRUNCATE TABLE |",
            "DROP TABLE IF EXISTS |",
            "DESCRIBE |",
            "MERGE INTO |",
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.context, "relation", "{d} {text}");
            let inserts = reply.inserts(&[]);
            assert_eq!(inserts[..4], home_tables(d), "{d} {text}");
            let mut rest = if d == "mysql" {
                Vec::new()
            } else {
                strings(&["audit", home(d)])
            };
            rest.sort();
            rest.extend(strings(&["sales", "warehouse"]));
            if d != "mysql" {
                rest.push("audit.order_log".into());
            }
            assert_eq!(inserts[4..], rest, "{d} {text}");
            assert!(!reply.kinds().contains(&"keyword"), "{d} {text}");
            assert!(!reply.kinds().contains(&"function"), "{d} {text}");
        }
        assert_eq!(
            ask(d, "SELECT * FROM |").item("recent_orders")["kind"],
            "view"
        );
    }
}

#[test]
fn ctes_in_scope_lead_the_relation_list() {
    for d in DIALECTS {
        let reply = ask(
            d,
            "WITH picked AS (SELECT 1 AS n), orders AS (SELECT 2 AS n) SELECT * FROM |",
        );
        assert_eq!(
            reply.inserts(&[])[..2],
            strings(&["orders", "picked"]),
            "{d}"
        );
        assert_eq!(reply.kinds()[0], "cte");
        // The CTE shadows the table of the same name.
        assert_eq!(
            reply.inserts(&[]).iter().filter(|i| *i == "orders").count(),
            1
        );
    }
}

#[test]
fn qualifiers_resolve_schemas_and_catalogs() {
    for d in ["postgres", "mssql", "trino", "vertica"] {
        let schema = home(d);
        for text in [
            format!("SELECT * FROM {schema}.|"),
            format!("SELECT * FROM sales.{schema}.|"),
        ] {
            let reply = ask(d, &text);
            assert_eq!(reply.context, "qualified", "{d} {text}");
            assert_eq!(reply.tables(), home_tables(d), "{d} {text}");
        }
        assert_eq!(
            ask(d, "SELECT * FROM audit.|").tables(),
            strings(&["order_log"])
        );
        let schemas = ask(d, "SELECT * FROM sales.|").inserts(&["schema"]);
        let mut expected = strings(&["audit", schema]);
        expected.sort();
        assert_eq!(schemas, expected, "{d}");
        let columns = ask(
            d,
            &format!("SELECT * FROM sales.{schema}.orders WHERE sales.{schema}.orders.|"),
        );
        assert_eq!(columns.columns(), strings(&ORDER_COLUMNS), "{d}");
        assert_eq!(
            ask(d, "SELECT audit.order_log.| FROM audit.order_log").columns(),
            strings(&["logged_at"])
        );
    }
    assert_eq!(
        ask("mysql", "SELECT * FROM sales.|").tables(),
        home_tables("mysql")
    );
    assert_eq!(
        ask("mysql", "SELECT * FROM `sales`.|").tables(),
        home_tables("mysql")
    );
    assert_eq!(
        ask("mysql", "SELECT sales.orders.| FROM sales.orders").columns(),
        strings(&ORDER_COLUMNS)
    );
    assert_eq!(
        ask("mssql", "SELECT * FROM sales..|").tables(),
        home_tables("mssql")
    );
}

#[test]
fn aliases_ctes_and_derived_tables_come_before_schemas() {
    for d in DIALECTS {
        for text in [
            "SELECT o.| FROM orders o",
            "SELECT o.| FROM orders AS o",
            "SELECT * FROM orders o WHERE o.|",
            "SELECT * FROM orders o ORDER BY o.|",
            "SELECT orders.| FROM orders",
            "SELECT * FROM orders o JOIN customers c ON o.|",
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.context, "qualified", "{d} {text}");
            assert_eq!(reply.columns(), strings(&ORDER_COLUMNS), "{d} {text}");
        }
        // An alias that is also a schema name is still the alias.
        assert_eq!(
            ask(d, "SELECT sales.| FROM orders sales").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(
                d,
                "SELECT t.| FROM (SELECT order_id, total AS amount, count(*) FROM orders) t"
            )
            .columns(),
            strings(&["order_id", "amount"]),
            "{d}"
        );
        assert_eq!(
            ask(d, "SELECT t.| FROM (SELECT 1, 2) AS t(a, b)").columns(),
            strings(&["a", "b"]),
            "{d}"
        );
        // A table that is not in the FROM clause still lists its columns.
        assert_eq!(
            ask(d, "SELECT orders.|").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
    }
}

#[test]
fn column_positions_rank_columns_aliases_functions_keywords() {
    for d in DIALECTS {
        for text in [
            "SELECT | FROM orders o",
            "SELECT * FROM orders o WHERE |",
            "SELECT * FROM orders o WHERE total > 1 AND |",
            "SELECT * FROM orders o ORDER BY |",
            "SELECT count(*) FROM orders o GROUP BY |",
            "SELECT * FROM orders o HAVING |",
            "SELECT * FROM orders o WHERE total IN (|",
            "SELECT CASE WHEN total > 0 THEN | END FROM orders o",
            "SELECT count(DISTINCT |) FROM orders o",
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.context, "column", "{d} {text}");
            assert_eq!(reply.columns(), strings(&ORDER_COLUMNS), "{d} {text}");
            assert_eq!(
                reply.kinds(),
                ["column", "alias", "function", "keyword"],
                "{d} {text}"
            );
        }
    }
}

#[test]
fn only_ambiguous_names_are_qualified() {
    for d in DIALECTS {
        let full_name = quoted(d, "Full Name");
        for text in [
            "SELECT | FROM orders o JOIN customers c ON o.customer_id = c.customer_id",
            "SELECT * FROM orders o JOIN customers c ON |",
            "SELECT * FROM orders o, customers c WHERE |",
        ] {
            assert_eq!(
                ask(d, text).columns(),
                strings(&[
                    "order_id",
                    "o.customer_id",
                    "total",
                    "c.customer_id",
                    "email",
                    &full_name
                ]),
                "{d} {text}"
            );
        }
        // ON sees only the tables declared before it.
        assert_eq!(
            ask(
                d,
                "SELECT * FROM orders o JOIN recent_orders r ON | JOIN customers c ON 1=1"
            )
            .inserts(&["alias"]),
            strings(&["o", "r"]),
            "{d}"
        );
        assert_eq!(
            ask(d, "SELECT * FROM orders JOIN customers USING (|").columns(),
            strings(&["customer_id"]),
            "{d}"
        );
    }
}

#[test]
fn without_a_from_clause_columns_need_two_characters() {
    for d in DIALECTS {
        let reply = ask(d, "SELECT |");
        assert_eq!(reply.context, "function", "{d}");
        assert_eq!(reply.kinds(), ["function", "keyword"], "{d}");
        assert!(reply.missing.is_empty());
        assert!(ask(d, "SELECT c|").columns().is_empty(), "{d}");
        let typed = ask(d, "SELECT cu|");
        assert_eq!(typed.columns(), strings(&["customer_id"]), "{d}");
        assert_eq!(typed.item("customer_id")["detail"], "2 tables");
        assert!(typed.missing.is_empty());
    }
}

#[test]
fn scope_is_per_select() {
    for d in DIALECTS {
        // A subquery sees its own columns first, then the outer query's.
        let reply = ask(d, "SELECT * FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c.customer_id = |)");
        assert_eq!(
            reply.columns(),
            strings(&[
                "customer_id",
                "email",
                &quoted(d, "Full Name"),
                "order_id",
                "o.customer_id",
                "total"
            ]),
            "{d}"
        );
        assert_eq!(
            ask(
                d,
                "SELECT * FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE o.|)"
            )
            .columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        // Outer queries never see inner ones.
        let outer = ask(
            d,
            "SELECT | FROM orders WHERE total IN (SELECT email FROM customers)",
        );
        assert_eq!(outer.columns(), strings(&ORDER_COLUMNS), "{d}");
        // UNION branches are separate, their ORDER BY names the first branch's output.
        let branch = ask(
            d,
            "SELECT total FROM orders UNION ALL SELECT | FROM customers",
        );
        assert_eq!(
            branch.columns(),
            strings(&["customer_id", "email", &quoted(d, "Full Name")]),
            "{d}"
        );
        assert_eq!(
            ask(d, "SELECT order_id AS oid FROM orders UNION SELECT customer_id FROM customers ORDER BY |").columns(),
            strings(&["oid"]),
            "{d}"
        );
        // Statements are separate, with and without a semicolon.
        for text in [
            "SELECT * FROM customers; SELECT | FROM orders",
            "SELECT | FROM orders; SELECT * FROM customers",
            "SELECT * FROM customers\nSELECT | FROM orders",
        ] {
            assert_eq!(
                ask(d, text).columns(),
                strings(&ORDER_COLUMNS),
                "{d} {text}"
            );
        }
        // A derived table does not see its siblings unless LATERAL.
        assert!(
            ask(d, "SELECT * FROM orders o, (SELECT o.| FROM customers) x")
                .columns()
                .is_empty(),
            "{d}"
        );
        assert_eq!(
            ask(
                d,
                "SELECT * FROM orders o, LATERAL (SELECT o.| FROM customers) x"
            )
            .columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        // ORDER BY, GROUP BY and HAVING also offer select aliases.
        let aliases = ask(d, "SELECT total AS amount FROM orders ORDER BY |");
        assert_eq!(aliases.item("amount")["kind"], "alias", "{d}");
    }
    assert_eq!(
        ask(
            "mssql",
            "SELECT * FROM orders o CROSS APPLY (SELECT TOP (1) o.| FROM customers) x"
        )
        .columns(),
        strings(&ORDER_COLUMNS)
    );
    assert_eq!(
        ask("mssql", "SELECT * FROM customers\nGO\nSELECT | FROM orders").columns(),
        strings(&ORDER_COLUMNS)
    );
}

#[test]
fn ctes_chain_recurse_and_expand_stars() {
    for d in DIALECTS {
        let cases: [(&str, &[&str]); 7] = [
            ("WITH x AS (SELECT order_id FROM orders) SELECT x.| FROM x", &["order_id"]),
            ("WITH x AS (SELECT * FROM orders) SELECT | FROM x", &["order_id", "customer_id", "total"]),
            ("WITH x (a, b) AS (SELECT 1, 2) SELECT x.| FROM x", &["a", "b"]),
            (
                "WITH a AS (SELECT order_id FROM orders), b AS (SELECT *, 1 AS one FROM a) SELECT b.| FROM b",
                &["order_id", "one"],
            ),
            (
                "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT r.| FROM r) SELECT * FROM r",
                &["n"],
            ),
            (
                "WITH x AS (SELECT o.*, c.email mail FROM orders o JOIN customers c ON 1=1) SELECT x.| FROM x",
                &["order_id", "customer_id", "total", "mail"],
            ),
            ("WITH x AS (SELECT order_id FROM orders) SELECT y.| FROM x AS y", &["order_id"]),
        ];
        for (text, expected) in cases {
            assert_eq!(ask(d, text).columns(), strings(expected), "{d} {text}");
        }
        // Inside its own body a non-recursive CTE name means the table.
        if d != "mssql" {
            assert_eq!(
                ask(d, "WITH orders AS (SELECT | FROM orders) SELECT 1").columns(),
                strings(&ORDER_COLUMNS),
                "{d}"
            );
        }
        for text in ["WITH |", "WITH x AS (SELECT 1), |", "WITH x (|"] {
            assert_eq!(ask(d, text).context, "none", "{d} {text}");
        }
        assert_eq!(ask(d, "WITH x |").keywords(), strings(&["AS"]), "{d}");
        assert_eq!(
            ask(d, "WITH x AS (SELECT 1) |").keywords()[0],
            "SELECT",
            "{d}"
        );
    }
}

#[test]
fn data_changing_statements() {
    for d in DIALECTS {
        for text in [
            "INSERT INTO orders (|",
            "INSERT INTO orders(|) VALUES (1)",
            "UPDATE orders SET |",
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.columns(), strings(&ORDER_COLUMNS), "{d} {text}");
            assert_eq!(reply.kinds(), ["column"], "{d} {text}");
        }
        assert_eq!(
            ask(d, "INSERT INTO orders (order_id, |").columns(),
            strings(&["customer_id", "total"]),
            "{d}"
        );
        assert_eq!(
            ask(d, "UPDATE orders SET total = 1, |").columns(),
            strings(&["order_id", "customer_id"]),
            "{d}"
        );
        assert_eq!(
            ask(d, "UPDATE orders SET total = |").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(d, "DELETE FROM orders WHERE |").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(d, "INSERT INTO orders (order_id) SELECT | FROM customers").columns(),
            strings(&["customer_id", "email", &quoted(d, "Full Name")]),
            "{d}"
        );
        assert!(
            ask(d, "INSERT INTO orders |")
                .keywords()
                .contains(&"VALUES".to_string()),
            "{d}"
        );
        assert!(
            ask(d, "UPDATE orders |")
                .keywords()
                .contains(&"SET".to_string()),
            "{d}"
        );
        assert_eq!(ask(d, "DELETE |").keywords(), strings(&["FROM"]), "{d}");
        let merge = "MERGE INTO orders t USING customers s ON t.customer_id = s.customer_id ";
        assert_eq!(ask(d, &format!("{merge}AND s.|")).columns().len(), 3, "{d}");
        assert_eq!(
            ask(d, &format!("{merge}WHEN MATCHED THEN UPDATE SET |")).columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(d, &format!("{merge}WHEN NOT MATCHED THEN INSERT (|")).columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(d, "ALTER TABLE orders DROP COLUMN |").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        assert_eq!(
            ask(d, "CREATE INDEX i ON orders (|").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
    }
    for text in [
        "INSERT INTO orders (order_id) VALUES (1) ON CONFLICT (|",
        "INSERT INTO orders (order_id) VALUES (1) ON CONFLICT (order_id) DO UPDATE SET |",
        "INSERT INTO orders (order_id) VALUES (1) ON CONFLICT (order_id) DO UPDATE SET total = excluded.|",
        "UPDATE orders SET total = 1 RETURNING |",
    ] {
        assert_eq!(ask("postgres", text).columns(), strings(&ORDER_COLUMNS), "{text}");
    }
    for text in [
        "INSERT INTO orders SET |",
        "INSERT INTO orders (order_id) VALUES (1) ON DUPLICATE KEY UPDATE |",
        "UPDATE orders o JOIN customers c ON 1=1 SET o.total = o.|",
    ] {
        assert_eq!(
            ask("mysql", text).columns(),
            strings(&ORDER_COLUMNS),
            "{text}"
        );
    }
    for text in [
        "UPDATE o SET | FROM orders o",
        "DELETE o FROM orders o WHERE o.|",
        "DELETE TOP (5) FROM orders OUTPUT deleted.|",
        "INSERT INTO orders OUTPUT inserted.| VALUES (1)",
    ] {
        assert_eq!(
            ask("mssql", text).columns(),
            strings(&ORDER_COLUMNS),
            "{text}"
        );
    }
}

#[test]
fn literals_comments_and_new_names_suggest_nothing() {
    for d in DIALECTS {
        for text in [
            "SELECT * FROM orders WHERE total = 1 -- |",
            "SELECT * FROM orders --|",
            "SELECT /* FROM | */ 1",
            "SELECT /* unfinished |",
            "SELECT 'abc|'",
            "SELECT 'FROM |",
            "SELECT N'x|'",
            "SELECT * FROM orders WHERE total = 12|",
            "SELECT 1.5|",
            "SELECT total AS | FROM orders",
            "SELECT total AS am| FROM orders",
            "SELECT * FROM orders AS |",
            "SELECT CAST(total AS |) FROM orders",
            "SELECT * FROM orders WHERE total = :na|",
            "SELECT * FROM orders WHERE total = $na|",
            "SELECT * FROM orders WHERE total = ?|",
            "CREATE TABLE |",
            "CREATE TABLE t (|",
            "CREATE TABLE t (id int, |",
            "CREATE VIEW |",
            "ALTER TABLE orders ADD |",
            "SELECT * INTO | FROM orders",
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.context, "none", "{d} {text}");
            assert!(
                reply.items.is_empty() && reply.missing.is_empty(),
                "{d} {text}"
            );
        }
    }
    assert_eq!(ask("mysql", "SELECT 1 # FROM |").context, "none");
    assert_eq!(ask("mysql", r#"SELECT "abc|""#).context, "none");
    assert_eq!(ask("mysql", r"SELECT 'it\'s |'").context, "none");
    assert_eq!(ask("postgres", r"SELECT E'it\'s |'").context, "none");
    assert_eq!(ask("postgres", "SELECT $$ FROM | $$").context, "none");
    assert_eq!(
        ask(
            "postgres",
            "CREATE FUNCTION f() AS $b$ SELECT 1; SELECT | $b$"
        )
        .context,
        "none"
    );
    assert_eq!(
        ask("postgres", "SELECT total::| FROM orders").context,
        "none"
    );
    // After a comment or a closed literal suggestions come back.
    assert_eq!(
        ask("postgres", "SELECT * FROM orders -- c\nWHERE |").context,
        "column"
    );
    assert_eq!(
        ask("postgres", "SELECT $t$ ; $t$, o.| FROM orders o").columns(),
        strings(&ORDER_COLUMNS)
    );
    assert_eq!(
        ask("postgres", "SELECT ';' , | FROM orders").columns(),
        strings(&ORDER_COLUMNS)
    );
}

#[test]
fn unfinished_sql_still_resolves() {
    for d in DIALECTS {
        for text in [
            "SELECT o.| FROM orders o WHERE",
            "SELECT o.| , FROM orders o",
            "SELECT count( o.| FROM orders o",
            "SELECT coalesce(max( o.| FROM orders o WHERE total > 0",
            "SELECT * FROM orders o WHERE total IN (1, o.|",
            "SELECT * FROM orders o WHERE extract(year FROM o.|",
            "SELECT o.| FROM orders o WHERE total = 'open",
            "SELECT o.| FROM orders o GROUP BY ((",
            "SELECT o.| FROM orders o )))) ORDER BY",
            "SELECT o.|\nFROM orders o",
        ] {
            assert_eq!(
                ask(d, text).columns(),
                strings(&ORDER_COLUMNS),
                "{d} {text}"
            );
        }
    }
    // A quote being opened does not swallow what follows.
    for (d, text) in [
        ("postgres", r#"SELECT "cus| FROM orders WHERE "total" = 1"#),
        ("mysql", "SELECT `cus| FROM orders WHERE `total` = 1"),
        ("mssql", "SELECT [cus| FROM orders WHERE [total] = 1"),
    ] {
        assert_eq!(ask(d, text).columns().len(), 1, "{text}");
    }
}

#[test]
fn matches_rank_exact_prefix_word_part_substring() {
    apply(
        "match",
        json!([{"op": "columns", "catalog": "sales", "schema": "public", "table": "m",
            "items": columns(&["paid", "customer_id", "id", "identifier", "userId", "city"])}]),
    );
    let ask = |text: &str| ask_with("postgres", "match", text, json!({}));
    let reply = ask("SELECT * FROM m WHERE id|");
    assert_eq!(
        reply.columns(),
        strings(&["id", "identifier", "\"userId\"", "customer_id", "paid"])
    );
    assert_eq!(reply.item("id")["match"], json!([[0, 2]]));
    assert_eq!(reply.item("customer_id")["match"], json!([[9, 2]]));
    assert_eq!(reply.item("\"userId\"")["match"], json!([[4, 2]]));
    assert_eq!(reply.item("paid")["match"], json!([[2, 2]]));
    let initials = ask("SELECT * FROM m WHERE ci|");
    assert_eq!(initials.columns()[..2], strings(&["city", "customer_id"]));
    assert_eq!(
        initials.item("customer_id")["match"],
        json!([[0, 1], [9, 1]])
    );
    assert_eq!(
        ask("SELECT * FROM m WHERE CUST|").columns(),
        strings(&["customer_id"])
    );
    // A prefix match of any kind beats a substring match of a column.
    let count = ask_with(
        "postgres",
        &fixture("postgres"),
        "SELECT cou| FROM orders",
        json!({}),
    );
    assert_eq!(count.inserts(&[])[0], "count()");
}

#[test]
fn quoting_is_per_dialect_and_only_when_needed() {
    let names = [
        "user",
        "Order Details",
        "Mixed",
        "plain_1",
        "1st",
        "a\"b]c`d",
        "größe",
        "with$",
    ];
    for d in DIALECTS {
        apply(
            "quoting",
            json!([{"op": "reset"}, {"op": "tables", "catalog": "sales", "schema": home(d),
                "items": names.iter().map(|n| json!({"name": n, "type": "table"})).collect::<Vec<_>>()}]),
        );
        let reply = ask_with(d, "quoting", "SELECT * FROM |", json!({}));
        let labels: Vec<(String, String)> = reply
            .items
            .iter()
            .filter(|i| i["kind"] == "table")
            .map(|i| {
                (
                    i["label"].as_str().unwrap().into(),
                    i["insertText"].as_str().unwrap().into(),
                )
            })
            .collect();
        let insert = |name: &str| labels.iter().find(|(l, _)| l == name).unwrap().1.clone();
        assert_eq!(insert("Order Details"), quoted(d, "Order Details"), "{d}");
        assert_eq!(insert("plain_1"), "plain_1", "{d}");
        assert_eq!(insert("1st"), quoted(d, "1st"), "{d}");
        let mixed = if d == "postgres" {
            quoted(d, "Mixed")
        } else {
            "Mixed".into()
        };
        assert_eq!(insert("Mixed"), mixed, "{d}");
        let user = if d == "mysql" || d == "trino" {
            "user".into()
        } else {
            quoted(d, "user")
        };
        assert_eq!(insert("user"), user, "{d}");
        let escaped = match d {
            "mysql" => "`a\"b]c``d`",
            "mssql" => "[a\"b]]c`d]",
            _ => "\"a\"\"b]c`d\"",
        };
        assert_eq!(insert("a\"b]c`d"), escaped, "{d}");
        let unicode = if d == "trino" {
            quoted(d, "größe")
        } else {
            "größe".into()
        };
        assert_eq!(insert("größe"), unicode, "{d}");
        let dollar = if d == "trino" {
            quoted(d, "with$")
        } else {
            "with$".into()
        };
        assert_eq!(insert("with$"), dollar, "{d}");
    }
    // Reserved words differ between dialects.
    let dialect = |n| Dialect::new(SqlDialectName::from_option(Some(n)).unwrap());
    assert!(dialect("mysql").needs_quoting("rank") && !dialect("postgres").needs_quoting("rank"));
    assert!(dialect("mssql").needs_quoting("top") && !dialect("trino").needs_quoting("top"));
    assert!(!dialect("mssql").needs_quoting("#temp") && !dialect("mssql").needs_quoting("@rows"));
    assert!(dialect("postgres").needs_quoting("#temp"));
}

#[test]
fn replaces_the_whole_identifier_and_typed_quotes() {
    for d in DIALECTS {
        let open = &quoted(d, "")[..1];
        let close = &quoted(d, "")[1..];
        let expected = quoted(d, "Order Details");
        for (text, start, end) in [
            (format!("SELECT * FROM {open}Ord|"), 14, 18),
            (format!("SELECT * FROM {open}Ord|{close}"), 14, 19),
            (format!("SELECT * FROM {open}Ord|er{close} x"), 14, 21),
            (format!("SELECT * FROM {open}Ord|; SELECT 2"), 14, 18),
            ("SELECT * FROM Ord|er".to_string(), 14, 19),
            ("SELECT * FROM |".to_string(), 14, 14),
        ] {
            let reply = ask(d, &text);
            assert_eq!((reply.start, reply.end), (start, end), "{d} {text}");
            assert!(reply.inserts(&[]).contains(&expected), "{d} {text}");
        }
        // Typing a quote keeps the quoted form.
        let reply = ask(d, &format!("SELECT * FROM {open}ord|"));
        assert_eq!(reply.inserts(&[])[0], quoted(d, "orders"), "{d}");
        let dotted = ask(d, "SELECT o.to|tal_x FROM orders o");
        assert_eq!((dotted.start, dotted.end), (9, 16), "{d}");
        // `to` also occurs inside `customer_id`.
        assert_eq!(dotted.columns(), strings(&["total", "customer_id"]), "{d}");
        let after_dot = ask(d, "SELECT o.|total FROM orders o");
        assert_eq!((after_dot.start, after_dot.end), (9, 14), "{d}");
    }
    let stray = ask("postgres", "SELECT * FROM `Ord|");
    assert_eq!(stray.start, 14);
    assert!(stray.inserts(&[]).contains(&"orders".to_string()));
}

#[test]
fn functions_insert_the_right_call() {
    for d in DIALECTS {
        let item = |text: &str, insert: &str| ask(d, text).item(insert).clone();
        let name = |upper: &str| {
            if d == "mssql" {
                upper.to_string()
            } else {
                upper.to_ascii_lowercase()
            }
        };
        let count = item("SELECT coun|", &name("COUNT()"));
        assert_eq!(
            (count["caret"].as_u64(), count["kind"].as_str()),
            (Some(6), Some("function")),
            "{d}"
        );
        assert!(count["detail"].as_str().unwrap().contains('('), "{d}");
        let current = ask(d, "SELECT current_timesta|");
        assert_eq!(
            current.inserts(&["function"])[0].to_ascii_lowercase(),
            "current_timestamp",
            "{d}"
        );
        let rank = item("SELECT row_num|", &name("ROW_NUMBER()"));
        assert_eq!(rank["caret"].as_u64(), Some(12), "{d}");
        // Never a second "(".
        let followed = item("SELECT coun|(1) FROM orders", &name("COUNT"));
        assert_eq!(followed["caret"].as_u64(), Some(5), "{d}");
        let spaced = ask(d, "SELECT coun| (1) FROM orders");
        assert!(
            spaced.inserts(&["function"]).contains(&name("COUNT")),
            "{d}"
        );
        // Aggregates rank after scalar functions where they are rarely valid.
        let functions: Vec<String> = ask(d, "SELECT * FROM orders WHERE |")
            .inserts(&["function"])
            .iter()
            .map(|f| f.to_ascii_lowercase())
            .collect();
        let position = |name: &str| functions.iter().position(|f| f == name).unwrap();
        assert!(position("coalesce()") < position("count()"), "{d}");
        assert!(!functions.is_empty());
    }
}

#[test]
fn keywords_follow_the_position() {
    for d in DIALECTS {
        let has = |text: &str, expected: &[&str]| {
            let keywords = ask(d, text).keywords();
            for word in expected {
                assert!(
                    keywords.contains(&word.to_string()),
                    "{d} {text}: {word} in {keywords:?}"
                );
            }
        };
        has("|", &["SELECT", "WITH", "UPDATE"]);
        has("SELECT 1; |", &["SELECT"]);
        has("SEL|", &["SELECT"]);
        has("SELECT total |", &["FROM", "AS"]);
        has(
            "SELECT * FROM orders |",
            &["WHERE", "JOIN", "GROUP BY", "ORDER BY"],
        );
        has("SELECT * FROM orders o |", &["WHERE", "LEFT JOIN"]);
        has("SELECT * FROM orders o JOIN customers c |", &["ON"]);
        has("SELECT * FROM orders o LEFT |", &["JOIN", "OUTER JOIN"]);
        has(
            "SELECT * FROM orders WHERE total |",
            &["AND", "IN", "LIKE", "IS NULL"],
        );
        has(
            "SELECT * FROM orders WHERE total IS |",
            &["NULL", "NOT NULL"],
        );
        has(
            "SELECT * FROM orders WHERE total IS NO|",
            &["NOT", "NOT NULL"],
        );
        has("SELECT * FROM orders WHERE total IS NOT |", &["NULL"]);
        has("SELECT * FROM orders ORDER BY total |", &["ASC", "DESC"]);
        has("SELECT * FROM orders GROUP BY total |", &["HAVING"]);
        has("SELECT |", &["DISTINCT", "CASE"]);
        has("SELECT * FROM (|", &["SELECT"]);
        assert_eq!(
            ask(d, "SELECT * FROM orders wh|").keywords(),
            strings(&["WHERE"]),
            "{d}"
        );
        // Only from the start of the keyword.
        assert!(
            ask(d, "SELECT * FROM orders WHERE total ik|")
                .keywords()
                .is_empty(),
            "{d}"
        );
        let limit = ask(d, "SELECT * FROM orders |").keywords();
        assert_eq!(limit.contains(&"LIMIT".to_string()), d != "mssql", "{d}");
        // One letter after a table may be its alias: quiet unless asked.
        let id = fixture(d);
        assert_eq!(
            ask_with(d, &id, "SELECT * FROM orders o|", json!({})).context,
            "none",
            "{d}"
        );
        let explicit = ask_with(d, &id, "SELECT * FROM orders o|", json!({"explicit": true}));
        assert!(explicit.keywords().contains(&"ORDER BY".to_string()), "{d}");
    }
}

#[test]
fn missing_lists_only_scopes_that_would_change_the_answer() {
    for d in DIALECTS {
        let id = format!("missing-{d}");
        apply(&id, json!([{"op": "reset"}]));
        let s = home(d);
        let ask = |text: &str| ask_with(d, &id, text, json!({})).missing;
        let tables = json!({"kind": "tables", "catalog": "sales", "schema": s});
        let catalogs = json!({"kind": "catalogs"});
        let relation = if d == "mysql" {
            vec![tables.clone(), catalogs.clone()]
        } else {
            vec![
                tables.clone(),
                json!({"kind": "schemas", "catalog": "sales"}),
                catalogs.clone(),
            ]
        };
        assert_eq!(ask("SELECT * FROM |"), relation, "{d}");
        let column = |table: &str| json!({"kind": "columns", "catalog": "sales", "schema": s, "table": table});
        assert_eq!(
            ask("SELECT o.| FROM orders o JOIN customers c ON 1=1"),
            [column("orders")],
            "{d}"
        );
        assert_eq!(
            ask("SELECT | FROM orders o JOIN customers c ON 1=1"),
            [column("orders"), column("customers")],
            "{d}"
        );
        // A star inside a CTE needs the table's columns.
        assert_eq!(
            ask("WITH x AS (SELECT * FROM orders) SELECT x.| FROM x"),
            [column("orders")],
            "{d}"
        );
        assert!(ask("SELECT ord|").is_empty(), "{d}");
        // At most eight.
        let many = (0..20)
            .map(|i| format!("t{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        assert_eq!(ask(&format!("SELECT | FROM {many}")).len(), 8, "{d}");

        // Applied as empty is known.
        let mut ops = vec![
            json!({"op": "catalogs", "names": []}),
            json!({"op": "tables", "catalog": "sales", "schema": s, "items": []}),
        ];
        if d != "mysql" {
            ops.push(json!({"op": "schemas", "catalog": "sales", "names": []}));
        }
        apply(&id, Value::Array(ops));
        assert!(ask("SELECT * FROM |").is_empty(), "{d}");
        assert!(ask("SELECT o.| FROM orders o").is_empty(), "{d}");
        apply(
            &id,
            json!([{"op": "columns", "catalog": "sales", "schema": s, "table": "ghost", "items": []}]),
        );
        assert!(ask("SELECT g.| FROM ghost g").is_empty(), "{d}");
    }
}

#[test]
fn missing_names_follow_the_case_rules() {
    let ask = |d: &str, text: &str| ask_with(d, "nothing", text, json!({})).missing[0].clone();
    assert_eq!(
        ask("postgres", "SELECT o.| FROM Orders o")["table"],
        "orders"
    );
    assert_eq!(
        ask("postgres", "SELECT o.| FROM \"Orders\" o")["table"],
        "Orders"
    );
    assert_eq!(
        ask("vertica", "SELECT o.| FROM Orders o")["table"],
        "Orders"
    );
    assert_eq!(
        ask("mssql", "SELECT o.| FROM [Orders] o")["table"],
        "Orders"
    );
    // With the table list loaded the server's spelling is used.
    apply(
        "case",
        json!([{"op": "tables", "catalog": "Sales", "schema": "Web",
        "items": [{"name": "OrderLines", "type": "table"}]}]),
    );
    let reply = ask_with(
        "mssql",
        "case",
        "SELECT o.| FROM web.orderlines o",
        json!({"defaultCatalog": "sales"}),
    );
    assert_eq!(
        reply.missing,
        [json!({"kind": "columns", "catalog": "Sales", "schema": "Web", "table": "OrderLines"})]
    );
}

#[test]
fn defaults_follow_the_driver_convention() {
    let ask = |d: &str, extra: Value| {
        let (sql, offset) = marked("SELECT o.| FROM orders o");
        let mut body = json!({"sql": sql, "offset": offset, "dialect": d});
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        request("nothing", body).missing
    };
    for (d, schema) in [
        ("postgres", "public"),
        ("vertica", "public"),
        ("mssql", "dbo"),
    ] {
        assert_eq!(ask(d, json!({"defaultCatalog": "c"}))[0]["schema"], schema);
        assert_eq!(ask(d, json!({})), [json!({"kind": "catalogs"})], "{d}");
    }
    assert_eq!(
        ask("mysql", json!({"defaultCatalog": "shop"}))[0]["schema"],
        "shop"
    );
    assert!(ask("trino", json!({"defaultCatalog": "hive"})).is_empty());
    // A single known catalog stands in for a missing default.
    apply("one", json!([{"op": "catalogs", "names": ["only"]}]));
    let (sql, offset) = marked("SELECT o.| FROM orders o");
    let reply = request(
        "one",
        json!({"sql": sql, "offset": offset, "dialect": "postgres"}),
    );
    assert_eq!(reply.missing[0]["catalog"], "only");
    let unknown = ask_with(
        "trino",
        "nothing",
        "SELECT * FROM |",
        json!({"defaultCatalog": null}),
    );
    assert_eq!(unknown.missing, [json!({"kind": "catalogs"})]);
}

#[test]
fn works_without_default_catalog_or_schema() {
    for d in DIALECTS {
        apply("bare", json!([{"op": "reset"}]));
        let ask = |id: &str, text: &str| {
            let (sql, offset) = marked(text);
            request(id, json!({"sql": sql, "offset": offset, "dialect": d}))
        };
        for text in [
            "SELECT * FROM |",
            "SELECT o.| FROM orders o",
            "SELECT * FROM shop.|",
            "SELECT | FROM a.b",
        ] {
            let reply = ask("bare", text);
            // Trino has no default schema, so a bare table name cannot be asked for.
            if !(d == "trino" && text.contains("orders")) {
                assert!(!reply.missing.is_empty(), "{d} {text}");
            }
            assert_ne!(reply.context, "none", "{d} {text}");
        }
        ask("bare", "SELECT sho|");
        ask("bare", "UPDATE orders SET |");
        // Two catalogs and no default: what is loaded still answers.
        let id = fixture(d);
        assert_eq!(
            ask(&id, "SELECT o.| FROM orders o").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
        let tables = ask(&id, "SELECT * FROM |").tables();
        assert!(
            tables.iter().any(|t| t.ends_with(".orders")),
            "{d} {tables:?}"
        );
        assert_eq!(
            ask(&id, "SELECT * FROM |").inserts(&["catalog"]),
            strings(&["sales", "warehouse"])
        );
    }
}

#[test]
fn sql_server_at_names_and_upper_case_functions() {
    let reply = ask("mssql", "SELECT @@ro|");
    assert_eq!((reply.start, reply.end), (7, 11));
    assert_eq!(reply.inserts(&[]), strings(&["@@ROWCOUNT"]));
    assert_eq!(reply.item("@@ROWCOUNT")["caret"], 10);
    assert_eq!(reply.item("@@ROWCOUNT")["match"], json!([[0, 4]]));
    assert!(ask("mssql", "SELECT @@|")
        .inserts(&[])
        .contains(&"@@VERSION".to_string()));
    assert!(ask("mssql", "SELECT @ro|").items.is_empty(), "a variable");
    let id = fixture("mssql");
    assert!(ask_with("mssql", &id, "SELECT @|", json!({}))
        .items
        .is_empty());
    let lone = ask_with("mssql", &id, "SELECT @|", json!({"explicit": true}));
    assert!(lone.inserts(&[]).contains(&"@@ERROR".to_string()));
    assert_eq!(ask("mssql", "SELECT datead|").inserts(&[])[0], "DATEADD()");
    // `current_schema` takes no parentheses in PostgreSQL and Trino, but does in Vertica.
    for (d, expected) in [
        ("postgres", "current_schema"),
        ("trino", "current_schema"),
        ("vertica", "current_schema()"),
    ] {
        let inserts = ask(d, "SELECT current_sch|").inserts(&["function"]);
        assert_eq!(inserts[0].to_ascii_lowercase(), expected, "{d}");
    }
}

#[test]
fn keyword_like_words_do_not_derail_the_statement() {
    for d in DIALECTS {
        for text in ["GRANT SELECT ON |", "REVOKE INSERT, UPDATE ON |"] {
            assert_eq!(ask(d, text).context, "relation", "{d} {text}");
        }
        for text in [
            "SELECT * FROM orders WHERE total IS DISTINCT FROM |",
            "SELECT extract(year FROM |) FROM orders",
            "SELECT apply, minus, | FROM orders",
        ] {
            assert_eq!(
                ask(d, text).columns(),
                strings(&ORDER_COLUMNS),
                "{d} {text}"
            );
        }
    }
    assert_eq!(
        ask("mysql", "INSERT INTO orders (order_id) VALUES (1) ON DUPLICATE KEY UPDATE total = VALUES(total), |").columns(),
        strings(&["order_id", "customer_id"])
    );
    for d in DIALECTS {
        assert_eq!(
            ask(d, "SELECT offset, limit, | FROM orders").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
    }
    for (d, text) in [
        (
            "postgres",
            "INSERT INTO orders (order_id) SELECT 1 ON CONFLICT (order_id) DO UPDATE SET |",
        ),
        (
            "mysql",
            "INSERT INTO orders (order_id) SELECT 1 FROM customers ON DUPLICATE KEY UPDATE |",
        ),
    ] {
        assert_eq!(
            ask(d, text).columns(),
            strings(&ORDER_COLUMNS),
            "{d} {text}"
        );
    }
    // Table functions only match from the start of their name.
    assert!(ask("postgres", "SELECT * FROM ord|")
        .inserts(&["function"])
        .is_empty());
    assert!(!ask("postgres", "SELECT * FROM generate_s|")
        .inserts(&["function"])
        .is_empty());
}

#[test]
fn words_run_together_rank_between_word_parts_and_substrings() {
    let tables = [
        "order_items",
        "CustomerNotes",
        "XMLParser",
        "orders",
        "item_orders",
    ];
    apply(
        "run",
        json!([
            {"op": "tables", "catalog": "sales", "schema": "public",
             "items": tables.iter().map(|n| json!({"name": n, "type": "table"})).collect::<Vec<_>>()},
            {"op": "columns", "catalog": "sales", "schema": "public", "table": "orders",
             "items": columns(&["customer_id", "cidr", "acid", "created_at", "order_item_count"])},
        ]),
    );
    let ask = |text: &str| ask_with("postgres", "run", text, json!({}));
    let cid = ask("SELECT * FROM orders WHERE cid|");
    assert_eq!(cid.columns(), strings(&["cidr", "customer_id", "acid"]));
    assert_eq!(cid.item("customer_id")["match"], json!([[0, 1], [9, 2]]));
    let typed = ask("SELECT * FROM ord_it|");
    assert_eq!(typed.tables()[0], "order_items");
    assert_eq!(typed.item("order_items")["match"], json!([[0, 3], [6, 2]]));
    assert_eq!(
        ask("SELECT * FROM custnot|").tables(),
        strings(&["\"CustomerNotes\""])
    );
    assert_eq!(
        ask("SELECT * FROM custnot|").item("\"CustomerNotes\"")["match"],
        json!([[0, 4], [8, 3]])
    );
    assert_eq!(
        ask("SELECT * FROM xmlpar|").tables(),
        strings(&["\"XMLParser\""])
    );
    assert_eq!(
        ask("SELECT * FROM orders WHERE orditco|").columns(),
        strings(&["order_item_count"])
    );
    assert_eq!(
        ask("SELECT * FROM orders WHERE cust_i|").columns(),
        strings(&["customer_id"])
    );
    // Two characters do not run words together, and functions and keywords never do.
    assert!(
        !ask("SELECT * FROM cn|").tables().is_empty(),
        "initials still work"
    );
    assert!(ask("SELECT * FROM mn|").tables().is_empty());
    for (d, text) in [
        ("postgres", "SELECT row_nu|"),
        ("postgres", "SELECT rownu|"),
    ] {
        let found = ask_with(d, "run", text, json!({})).inserts(&["function"]);
        assert_eq!(!found.is_empty(), text.contains('_'), "{text}: {found:?}");
    }
    assert!(ask("SELECT * FROM orders WHERE total gb|")
        .keywords()
        .is_empty());
}

#[test]
fn set_operators_ask_for_a_query() {
    for d in DIALECTS {
        let keywords = |text: &str| {
            let reply = ask(d, text);
            assert_eq!(reply.context, "keyword", "{d} {text}");
            reply.keywords()
        };
        let full = d != "mssql" && d != "vertica";
        for text in ["SELECT order_id FROM orders UNION |", "(SELECT 1) UNION |"] {
            let found = keywords(text);
            assert_eq!(found[..2], strings(&["SELECT", "ALL"]), "{d} {text}");
            assert_eq!(found.contains(&"DISTINCT".to_string()), d != "mssql", "{d}");
            assert_eq!(found.contains(&"VALUES".to_string()), full, "{d}");
        }
        for word in ["INTERSECT", "EXCEPT"] {
            let found = keywords(&format!("SELECT order_id FROM orders {word} |"));
            assert_eq!(found[0], "SELECT", "{d} {word}");
            assert_eq!(found.contains(&"ALL".to_string()), full, "{d} {word}");
        }
        for text in [
            "SELECT 1 UNION ALL |",
            "SELECT 1 UNION (|",
            "SELECT 1 UNION DISTINCT |",
        ] {
            assert_eq!(keywords(text)[0], "SELECT", "{d} {text}");
        }
        assert_eq!(keywords("SELECT 1 UNION AL|"), strings(&["ALL"]), "{d}");
    }
}

#[test]
fn an_unfinished_reference_does_not_hide_the_next_clause() {
    for d in DIALECTS {
        for text in [
            "SELECT o. FROM orders o WHERE o.|",
            "SELECT o.| FROM orders o WHERE o.",
            "SELECT o. , o. FROM orders o WHERE o. AND o.|",
            "SELECT o.\nFROM orders o\nWHERE o.|",
            "SELECT * FROM orders o JOIN customers c ON o. WHERE o.|",
            "SELECT c. FROM orders o JOIN customers c ON c. = o.|",
            "SELECT o. FROM orders o GROUP BY o. ORDER BY o.|",
            "SELECT o. FROM orders o GROUP BY o.| ORDER BY o.",
            "SELECT count(o. FROM orders o WHERE o.|",
        ] {
            assert_eq!(
                ask(d, text).columns(),
                strings(&ORDER_COLUMNS),
                "{d} {text}"
            );
        }
        assert_eq!(
            ask(d, "SELECT * FROM audit. WHERE |").context,
            "column",
            "{d}"
        );
        // Written together it is still a column name.
        assert_eq!(
            ask(d, "SELECT o.from, o.| FROM orders o").columns(),
            strings(&ORDER_COLUMNS),
            "{d}"
        );
    }
}

#[test]
fn keywords_that_fit_the_position_lead() {
    for d in DIALECTS {
        let first = |text: &str| ask(d, text).inserts(&[])[0].clone();
        assert_eq!(first("SELECT DIST|"), "DISTINCT", "{d}");
        assert_eq!(first("SELECT di| FROM orders"), "DISTINCT", "{d}");
        assert_eq!(first("SELECT CASE WH| END FROM orders"), "WHEN", "{d}");
    }
    for text in [
        "SELECT TO|",
        "SELECT to| FROM orders",
        "SELECT DISTINCT TO|",
    ] {
        assert_eq!(ask("mssql", text).inserts(&[])[0], "TOP", "{text}");
    }
    assert!(!ask("mssql", "SELECT DISTINCT |")
        .keywords()
        .contains(&"DISTINCT".to_string()));
    // An exact column name still wins.
    apply(
        "exact",
        json!([{"op": "columns", "catalog": "sales", "schema": "dbo", "table": "t",
            "items": columns(&["to", "total"])}]),
    );
    let reply = ask_with("mssql", "exact", "SELECT to| FROM t", json!({}));
    assert_eq!(reply.inserts(&[])[..3], strings(&["[to]", "TOP", "total"]));
}

#[test]
fn postgres_offers_set_returning_functions_in_a_select_list() {
    let functions = |d: &str, text: &str| ask(d, text).inserts(&["function"]);
    assert!(functions("postgres", "SELECT generate_s|").contains(&"generate_series()".to_string()));
    let unnest = functions("postgres", "SELECT un| FROM orders");
    assert!(unnest.contains(&"unnest()".to_string()), "{unnest:?}");
    assert_eq!(
        functions("postgres", "SELECT jsonb_each|")[0],
        "jsonb_each()"
    );
    // Low: every scalar function that matches comes first.
    let found = functions("postgres", "SELECT json|");
    let position = |name: &str| found.iter().position(|f| f == name).unwrap();
    assert!(
        position("jsonb_build_object()") < position("jsonb_each()"),
        "{found:?}"
    );
    assert!(functions("postgres", "SELECT jsonb_to_records|").is_empty());
    assert!(functions("postgres", "SELECT json_tab|").is_empty());
    assert!(functions("postgres", "SELECT * FROM orders WHERE generate_s|").is_empty());
    assert!(functions("mssql", "SELECT string_spl|").is_empty());
}

#[test]
fn from_and_case_words_appear_only_where_they_fit() {
    for d in DIALECTS {
        let keywords = |text: &str| ask(d, text).keywords();
        assert!(
            keywords("SELECT total |").contains(&"FROM".to_string()),
            "{d}"
        );
        for text in ["SELECT total | FROM orders", "SELECT total fr| FROM orders"] {
            assert!(!keywords(text).contains(&"FROM".to_string()), "{d} {text}");
        }
        for text in [
            "SELECT total |",
            "SELECT * FROM orders WHERE total |",
            "SELECT CASE WHEN 1=1 THEN 2 END |",
        ] {
            let found = keywords(text);
            for word in ["WHEN", "THEN", "ELSE", "END"] {
                assert!(!found.contains(&word.to_string()), "{d} {text}: {found:?}");
            }
        }
        assert_eq!(keywords("SELECT CASE total |"), strings(&["WHEN"]), "{d}");
        assert_eq!(keywords("SELECT CASE WHEN total |")[0], "THEN", "{d}");
        assert!(
            keywords("SELECT CASE WHEN total |").contains(&"AND".to_string()),
            "{d}"
        );
        assert_eq!(
            keywords("SELECT CASE WHEN total > 0 THEN 1 |"),
            strings(&["WHEN", "ELSE", "END"]),
            "{d}"
        );
        assert_eq!(
            keywords("SELECT CASE WHEN total > 0 THEN 1 ELSE 2 |"),
            strings(&["END"]),
            "{d}"
        );
        assert_eq!(
            keywords("SELECT * FROM orders WHERE CASE WHEN count(total) > 0 THEN 1 |"),
            strings(&["WHEN", "ELSE", "END"]),
            "{d}"
        );
        // Inside a call the list's FROM and AS do not belong, except where the function takes them.
        assert!(
            !keywords("SELECT coalesce(total |").contains(&"FROM".to_string()),
            "{d}"
        );
        assert!(
            keywords("SELECT extract(year |").contains(&"FROM".to_string()),
            "{d}"
        );
        assert!(
            keywords("SELECT cast(total |").contains(&"AS".to_string()),
            "{d}"
        );
        assert!(
            keywords("SELECT * FROM (SELECT total |").contains(&"FROM".to_string()),
            "{d}"
        );
    }
}

#[test]
fn table_functions_list_their_column() {
    let cases: [(&str, &str, &[&str]); 8] = [
        ("postgres", "SELECT g.| FROM generate_series(1,2) g", &["g"]),
        (
            "postgres",
            "SELECT * FROM generate_series(1,2) AS g WHERE g.|",
            &["g"],
        ),
        (
            "postgres",
            "SELECT | FROM generate_series(1,2)",
            &["generate_series"],
        ),
        (
            "postgres",
            "SELECT g.| FROM generate_series(1,2) AS g(n)",
            &["n"],
        ),
        (
            "postgres",
            "SELECT e.| FROM orders o, LATERAL jsonb_array_elements(o.total) e",
            &["value"],
        ),
        (
            "postgres",
            "SELECT j.| FROM jsonb_each('{}') j",
            &["key", "value"],
        ),
        (
            "mssql",
            "SELECT s.| FROM STRING_SPLIT('a,b', ',') AS s",
            &["value"],
        ),
        (
            "mssql",
            "SELECT j.| FROM OPENJSON(@x) j",
            &["[key]", "value", "type"],
        ),
    ];
    for (d, text, expected) in cases {
        assert_eq!(ask(d, text).columns(), strings(expected), "{d} {text}");
    }
    // The alias and its column share a name: once.
    let reply = ask("postgres", "SELECT | FROM generate_series(1,2) g");
    assert_eq!(reply.inserts(&["column", "alias"]), strings(&["g"]));
    assert!(ask("postgres", "SELECT f.| FROM my_function(1) f")
        .columns()
        .is_empty());
}

#[test]
fn documented_reserved_words_are_quoted() {
    let quoted = [
        (
            "mysql",
            &["external", "library", "_filename", "qualify", "manual"][..],
        ),
        ("trino", &["auto", "json_serialize", "overlaps"]),
        (
            "vertica",
            &[
                "between", "bigint", "boolean", "time", "text", "number", "row",
            ],
        ),
        ("postgres", &["user", "order", "authorization"]),
        ("mssql", &["key", "user", "within"]),
    ];
    let dialect = |n| Dialect::new(SqlDialectName::from_option(Some(n)).unwrap());
    for (d, words) in quoted {
        for word in words {
            assert!(dialect(d).needs_quoting(word), "{d} {word}");
        }
    }
    assert!(!dialect("trino").needs_quoting("execute"));
    assert!(!dialect("vertica").needs_quoting("verbose"));
    assert!(!dialect("postgres").needs_quoting("between"));
}

#[test]
fn a_dot_asks_for_tables_only_of_a_schema_known_to_exist() {
    let missing = |d: &str, id: &str, text: &str, catalog: &str, schema: &str| {
        let (sql, offset) = marked(text);
        let body = json!({"sql": sql, "offset": offset, "dialect": d,
            "defaultCatalog": catalog, "defaultSchema": schema});
        request(id, body).missing
    };
    let schemas = |c: &str| json!({"kind": "schemas", "catalog": c});
    let tables = |c: &str, s: &str| json!({"kind": "tables", "catalog": c, "schema": s});
    for d in ["postgres", "mssql", "trino", "vertica"] {
        apply(
            "dot",
            json!([{"op": "reset"}, {"op": "catalogs", "names": ["bench", "other"]}]),
        );
        let ask = |text: &str| missing(d, "dot", text, "bench", "public");
        // An alias being typed is not a schema: find out which schemas there are first.
        assert_eq!(ask("SELECT o.|"), [schemas("bench")], "{d}");
        assert_eq!(ask("SELECT * FROM bench.|"), [schemas("bench")], "{d}");
        assert_eq!(
            ask("SELECT * FROM other.|"),
            [schemas("other"), schemas("bench")],
            "{d}"
        );
        assert_eq!(ask("SELECT * FROM zzz.|"), [schemas("bench")], "{d}");
        assert_eq!(ask("SELECT a.b.|"), [schemas("bench")], "{d}");
        assert_eq!(
            ask("SELECT * FROM public.|"),
            [tables("bench", "public")],
            "{d}"
        );
        apply(
            "dot",
            json!([{"op": "schemas", "catalog": "bench", "names": ["public", "Audit"]}]),
        );
        assert!(ask("SELECT o.|").is_empty(), "{d}");
        assert!(ask("SELECT a.b.|").is_empty(), "{d}");
        assert!(ask("SELECT * FROM zzz.|").is_empty(), "{d}");
        assert!(ask("SELECT * FROM bench.zzz.|").is_empty(), "{d}");
        assert_eq!(
            ask("SELECT * FROM audit.|"),
            [tables("bench", "Audit")],
            "{d}"
        );
        assert_eq!(ask("SELECT audit.|"), [tables("bench", "Audit")], "{d}");
    }
    apply(
        "dot-my",
        json!([{"op": "reset"}, {"op": "catalogs", "names": ["Shop", "Stock"]}]),
    );
    let ask = |text: &str| missing("mysql", "dot-my", text, "Shop", "Shop");
    assert!(ask("SELECT * FROM zzz.|").is_empty());
    assert!(ask("SELECT z.|").is_empty());
    assert!(ask("SELECT zzz.t.|").is_empty());
    assert_eq!(ask("SELECT * FROM stock.|"), [tables("Stock", "Stock")]);
    assert_eq!(ask("SELECT * FROM shop.|"), [tables("Shop", "Shop")]);
    // Without the database list only the default database is certain.
    apply("dot-my", json!([{"op": "reset"}]));
    assert_eq!(ask("SELECT * FROM zzz.|"), [json!({"kind": "catalogs"})]);
    assert_eq!(ask("SELECT * FROM shop.|"), [tables("Shop", "Shop")]);
}

#[test]
fn each_op_replaces_only_its_own_scope() {
    let id = fixture("postgres");
    let ask = |text: &str| ask_with("postgres", &id, text, json!({}));
    apply(
        &id,
        json!([{"op": "columns", "catalog": "sales", "schema": "public", "table": "orders",
        "items": columns(&["only_one"])}]),
    );
    assert_eq!(
        ask("SELECT o.| FROM orders o").columns(),
        strings(&["only_one"])
    );
    assert_eq!(ask("SELECT c.| FROM customers c").columns().len(), 3);
    // Replaced names leave the unscoped index; names still used elsewhere stay.
    assert!(ask("SELECT tota|").columns().is_empty());
    assert_eq!(ask("SELECT customer|").columns(), strings(&["customer_id"]));
    apply(
        &id,
        json!([{"op": "tables", "catalog": "sales", "schema": "public", "items": []}]),
    );
    assert_eq!(
        ask("SELECT * FROM |").tables(),
        strings(&["audit.order_log"])
    );
    assert_eq!(ask("SELECT c.| FROM customers c").columns().len(), 3);
    apply(&id, json!([{"op": "reset"}]));
    assert!(ask("SELECT * FROM |").items.is_empty());
    assert!(suggest_apply_metadata(&id, "{").is_err());
    assert!(suggest_apply_metadata(&id, r#"[{"op":"unknown"}]"#).is_err());
    assert!(suggest(&id, "{}").is_err());
    assert!(suggest(&id, r#"{"sql":"","offset":0,"dialect":"oracle"}"#).is_err());
}

#[test]
fn names_differing_only_by_case_stay_apart() {
    apply(
        "twins",
        json!([
            {"op": "tables", "catalog": "sales", "schema": "public", "items": [
                {"name": "orders", "type": "table"}, {"name": "Orders", "type": "table"}]},
            {"op": "columns", "catalog": "sales", "schema": "public", "table": "orders", "items": columns(&["lower"])},
            {"op": "columns", "catalog": "sales", "schema": "public", "table": "Orders", "items": columns(&["upper"])},
        ]),
    );
    let ask = |text: &str| ask_with("postgres", "twins", text, json!({})).columns();
    assert_eq!(ask("SELECT o.| FROM ORDERS o"), strings(&["lower"]));
    assert_eq!(ask("SELECT o.| FROM \"Orders\" o"), strings(&["upper"]));
}

#[test]
fn offsets_are_utf16() {
    let id = fixture("postgres");
    let ask = |sql: &str, offset: usize| {
        request(
            &id,
            json!({"sql": sql, "offset": offset, "dialect": "postgres",
            "defaultCatalog": "sales", "defaultSchema": "public"}),
        )
    };
    for prefix in [
        "-- 😀😀\n",
        "SELECT '😀';\r\n",
        "/* e\u{301} \u{4e2d} */ ",
        "SELECT 1;\r\n\r\n",
    ] {
        let sql = format!("{prefix}SELECT o.to FROM orders o");
        let at = utf16_len(prefix) + "SELECT o.to".len();
        let reply = ask(&sql, at);
        assert_eq!((reply.start, reply.end), (at - 2, at), "{prefix:?}");
        assert_eq!(
            reply.columns(),
            strings(&["total", "customer_id"]),
            "{prefix:?}"
        );
    }
    let sql = "SELECT \"😀 name\", e\u{301}| FROM orders";
    let (sql, offset) = marked(sql);
    let reply = ask(&sql, offset);
    assert_eq!((reply.start, reply.end), (offset - 2, offset));
    // In the middle of a surrogate pair, and far past the end.
    for offset in [1, 3] {
        ask("😀😀", offset);
    }
    ask("SELECT '😀'", 9);
    let past = ask("SELECT * FROM ", 10_000);
    assert_eq!(
        (past.start, past.end, past.context.as_str()),
        (14, 14, "relation")
    );
    assert_eq!(ask("", 0).context, "keyword");
    assert_eq!(ask("", 99).context, "keyword");
    // Highlight ranges and caret are UTF-16 too.
    apply(
        "wide",
        json!([{"op": "columns", "catalog": "sales", "schema": "public", "table": "w",
        "items": columns(&["😀_name"])}]),
    );
    let reply = ask_with("postgres", "wide", "SELECT na| FROM w", json!({}));
    let item = reply.item("\"😀_name\"");
    assert_eq!(item["match"], json!([[3, 2]]));
    assert_eq!(item["caret"], 9);
}

#[test]
fn limit_truncates_and_says_so() {
    let id = "many";
    let items: Vec<Value> = (0..500)
        .map(|i| json!({"name": format!("t_{i:04}"), "type": "table"}))
        .collect();
    apply(
        id,
        json!([{"op": "tables", "catalog": "sales", "schema": "public", "items": items}]),
    );
    let reply = ask_with("postgres", id, "SELECT * FROM |", json!({"limit": 3}));
    assert_eq!(reply.inserts(&[]), strings(&["t_0000", "t_0001", "t_0002"]));
    assert!(reply.truncated);
    let (sql, offset) = marked("SELECT * FROM t_|");
    let default = request(
        id,
        json!({"sql": sql, "offset": offset, "dialect": "postgres",
        "defaultCatalog": "sales"}),
    );
    assert_eq!(default.items.len(), 50);
    let exact = ask_with("postgres", id, "SELECT * FROM t_0007|", json!({"limit": 3}));
    assert_eq!(
        (exact.inserts(&[]), exact.truncated),
        (strings(&["t_0007"]), false)
    );
}

#[test]
fn hostile_shapes_do_not_recurse_or_fan_out() {
    let id = fixture("postgres");
    let deep = "(".repeat(200_000);
    for sql in [
        format!("SELECT {deep}|"),
        format!("SELECT * FROM {deep}|"),
        format!("SELECT {}|", "(SELECT ".repeat(20_000)),
        format!("SELECT * FROM {}|", "(SELECT * FROM ".repeat(20_000)),
        format!("{}SELECT |", "WITH a AS (".repeat(5_000)),
    ] {
        ask_with("postgres", &id, &sql, json!({}));
    }
    let mut chain = String::from("WITH c0 AS (SELECT * FROM nothing)");
    for i in 1..30 {
        let previous = vec![format!("c{}", i - 1); 64].join(", ");
        chain.push_str(&format!(", c{i} AS (SELECT * FROM {previous})"));
    }
    chain.push_str(" SELECT | FROM c29");
    ask_with("postgres", &id, &chain, json!({}));
}

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 33) as usize % n.max(1)
    }
}

#[test]
fn random_truncated_and_mutated_statements_never_panic() {
    const SEEDS: [&str; 15] = [
        "SELECT CASE o.x WHEN 1 THEN CASE WHEN o. THEN 2 ELSE 3 END END, o. FROM orders o WHERE o. ",
        "SELECT g, e.value FROM generate_series(1, 2) g, jsonb_each(o.x) e UNION ALL (SELECT 1) EXCEPT SELECT 2",
        "SELECT DISTINCT custnot, cid, ord_it FROM OrderItems INTERSECT SELECT total FROM orders MINUS SELECT 1",
        "WITH RECURSIVE x(a, b) AS (SELECT * FROM orders o) SELECT x.a, o.* FROM x, LATERAL (SELECT 1) o",
        "SELECT TOP (10) o.total AS [t] FROM [sales].[dbo].[orders] o WITH (NOLOCK) WHERE o.total IN (1, 2)",
        "SELECT `a`.`b` FROM `sales`.orders USE INDEX (i) LEFT JOIN customers c USING (customer_id) # x",
        "INSERT INTO sales.analytics.orders (order_id, total) SELECT 1, 2 FROM UNNEST(ARRAY[1]) AS t(v)",
        "UPDATE orders SET total = excluded.total FROM customers c WHERE c.email LIKE 'a%' RETURNING *",
        "MERGE INTO orders t USING customers s ON t.id = s.id WHEN MATCHED THEN UPDATE SET total = 1",
        "DELETE o FROM orders o INNER JOIN #tmp t ON o.id = t.id OUTPUT deleted.* \nGO\nSELECT 1",
        "SELECT $tag$ ; $tag$, E'\\'', \"a\"\"b\" FROM \"Order Details\" -- c ;\n/* /* n */ */ ; SELECT 2",
        "SELECT CASE WHEN total > 0 THEN count(*) OVER (PARTITION BY id ORDER BY 1) ELSE 0 END FROM orders",
        "CREATE TABLE t AS SELECT * FROM (VALUES (1, 'x')) AS v(a, b) UNION ALL SELECT @a, :b, $1, ?",
        "SELECT 😀, e\u{301}.\u{4e2d} FROM \u{4e2d}\u{6587} e\u{301}\r\nWHERE x::int = 1.5e-3",
        "ALTER TABLE orders DROP COLUMN total; CREATE INDEX i ON orders (order_id) ; TRUNCATE TABLE t",
    ];
    const PIECES: [&str; 52] = [
        " CASE ",
        " WHEN ",
        " THEN ",
        " END ",
        " EXCEPT ",
        " MINUS ",
        "generate_series(",
        "o. ",
        "ord_it",
        "custnot",
        "_",
        "XMLPa",
        "'",
        "\"",
        "`",
        "[",
        "]",
        "(",
        ")",
        ",",
        ".",
        ";",
        "--",
        "/*",
        "*/",
        "$$",
        "$a$",
        "#",
        "@",
        ":",
        " SELECT ",
        " FROM ",
        " WHERE ",
        " JOIN ",
        " AS ",
        " ON ",
        " WITH ",
        " UNION ",
        " x",
        "*",
        "=",
        "\n",
        "\r\n",
        "GO",
        "😀",
        "\u{301}",
        "\u{a0}",
        "\u{0}",
        "\\",
        " o.",
        "..",
        " INSERT INTO ",
    ];
    let ids: Vec<String> = DIALECTS.iter().map(|d| fixture(d)).collect();
    for (id, d) in ids.iter().zip(DIALECTS) {
        let odd = [
            "OrderItems",
            "XMLParser",
            "order__items_",
            "_cust_not",
            "Ünïcode_Näme",
            "😀Note",
        ];
        apply(
            id,
            json!([{"op": "columns", "catalog": "sales", "schema": home(d), "table": "odd",
            "items": columns(&odd)}]),
        );
    }
    let mut random = Random(0x5eed_cafe_f00d_d00d);
    for round in 0..24_000 {
        let which = round % DIALECTS.len();
        let mut chars: Vec<char> = SEEDS[random.below(SEEDS.len())].chars().collect();
        for _ in 0..random.below(8) {
            let at = random.below(chars.len() + 1);
            match random.below(4) {
                0 => chars.truncate(at),
                1 => {
                    let end = (at + 1 + random.below(12)).min(chars.len());
                    chars.drain(at.min(end)..end);
                }
                _ => {
                    let piece = PIECES[random.below(PIECES.len())];
                    chars.splice(at..at, piece.chars());
                }
            }
        }
        let sql: String = chars.iter().collect();
        let offset = random.below(utf16_len(&sql) + 3);
        let limit = 1 + random.below(40);
        let body = json!({"sql": sql, "offset": offset, "dialect": DIALECTS[which],
            "defaultCatalog": "sales", "defaultSchema": home(DIALECTS[which]),
            "explicit": random.below(2) == 0, "limit": limit});
        let reply = request(&ids[which], body);
        let length = utf16_len(&sql);
        assert!(
            reply.start <= reply.end && reply.end <= length,
            "{sql:?} @{offset}"
        );
        assert!(
            reply.items.len() <= limit && reply.missing.len() <= 8,
            "{sql:?}"
        );
        for item in &reply.items {
            let insert = utf16_len(item["insertText"].as_str().unwrap());
            assert!(
                item["caret"].as_u64().unwrap() as usize <= insert,
                "{sql:?}"
            );
            let label = utf16_len(item["label"].as_str().unwrap());
            for range in item["match"].as_array().unwrap() {
                let end = range[0].as_u64().unwrap() + range[1].as_u64().unwrap();
                assert!(end as usize <= label, "{sql:?}: {item}");
            }
        }
    }
}

#[test]
fn short_words_that_may_name_an_alias_are_marked() {
    for d in DIALECTS {
        for (text, keyword) in [
            ("SELECT * FROM orders li|", None),
            ("SELECT * FROM orders ord|", Some("ORDER BY")),
            ("SELECT * FROM orders gr|", Some("GROUP BY")),
            (
                "SELECT * FROM orders o JOIN customers le|",
                Some("LEFT JOIN"),
            ),
            ("SELECT * FROM (SELECT 1) un|", Some("UNION")),
        ] {
            let reply = ask(d, text);
            assert_eq!(reply.context, "alias", "{d}: {text}");
            if let Some(keyword) = keyword {
                assert!(
                    reply.items.iter().any(|item| item["label"] == keyword),
                    "{d}: {text}"
                );
            }
        }
        // Four letters are clearly a keyword, and these positions take no alias.
        for text in [
            "SELECT * FROM orders wher|",
            "SELECT * FROM orders o wh|",
            "SELECT * FROM orders o WHERE o.id = 1 an|",
            "SELECT id FROM orders ORDER BY id de|",
        ] {
            assert_eq!(ask(d, text).context, "keyword", "{d}: {text}");
        }
        let id = fixture(d);
        let asked = ask_with(
            d,
            &id,
            "SELECT * FROM orders ord|",
            json!({"explicit": true}),
        );
        assert_eq!(asked.context, "keyword", "{d}: explicit");
    }
}
