use super::{complete_with_metadata, completion_context};
use crate::{
    dialect::SqlDialectName,
    metadata::{clear_completion_metadata, replace_completion_metadata},
};

#[test]
fn infers_from_clause_for_relation_completion() {
    let context = completion_context(
        "SELECT * FROM ord",
        "SELECT * FROM ord".len(),
        SqlDialectName::Trino,
    );

    assert_eq!(context.clause, "from");
    assert!(context.expects_relation);
    assert_eq!(context.current_word, "ord");
}

#[test]
fn tracks_cursor_inside_string_literals() {
    let context = completion_context("SELECT 'hel", "SELECT 'hel".len(), SqlDialectName::Ansi);

    assert!(context.within_string);
    assert!(context.suggestion_kinds.is_empty());
}

#[test]
fn completes_relations_from_wasm_owned_metadata() {
    clear_completion_metadata(None);
    replace_completion_metadata(
        "connection-1",
        r#"{
          "catalogs":[{"name":"sales"}],
          "schemas":[{"catalog":"sales","name":"analytics"}],
          "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
          "columns":[]
        }"#,
    )
    .unwrap();

    let result = complete_with_metadata(
        "connection-1",
        "SELECT * FROM ord",
        "SELECT * FROM ord".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();

    assert!(result.items.iter().any(|item| item.label == "orders"));
}

#[test]
fn completes_relations_after_from_or_join_keywords() {
    clear_completion_metadata(None);
    replace_completion_metadata(
        "connection-1",
        r#"{
          "catalogs":[{"name":"sales"}],
          "schemas":[{"catalog":"sales","name":"analytics"}],
          "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
          "columns":[]
        }"#,
    )
    .unwrap();

    let from_result = complete_with_metadata(
        "connection-1",
        "SELECT * FROM ",
        "SELECT * FROM ".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();
    let join_result = complete_with_metadata(
        "connection-1",
        "SELECT * FROM sales.analytics.orders LEFT JOIN ",
        "SELECT * FROM sales.analytics.orders LEFT JOIN ".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();

    assert!(from_result.items.iter().any(|item| item.label == "orders"));
    assert!(join_result.items.iter().any(|item| item.label == "orders"));
}

#[test]
fn completes_alias_columns_from_wasm_owned_metadata() {
    clear_completion_metadata(None);
    replace_completion_metadata(
        "connection-1",
        r#"{
          "catalogs":[{"name":"sales"}],
          "schemas":[{"catalog":"sales","name":"analytics"}],
          "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
          "columns":[
            {"catalog":"sales","schema":"analytics","table":"orders","name":"order_id","type":"bigint","nullable":false},
            {"catalog":"sales","schema":"analytics","table":"orders","name":"customer_id","type":"bigint","nullable":false}
          ]
        }"#,
    )
    .unwrap();

    let result = complete_with_metadata(
        "connection-1",
        "SELECT o. FROM sales.analytics.orders AS o",
        "SELECT o.".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();

    assert!(result.items.iter().any(|item| item.label == "order_id"));
    assert!(result.items.iter().any(|item| item.label == "customer_id"));
}

#[test]
fn completes_columns_after_where_keyword() {
    clear_completion_metadata(None);
    replace_completion_metadata(
        "connection-1",
        r#"{
          "catalogs":[{"name":"sales"}],
          "schemas":[{"catalog":"sales","name":"analytics"}],
          "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
          "columns":[
            {"catalog":"sales","schema":"analytics","table":"orders","name":"order_id","type":"bigint","nullable":false},
            {"catalog":"sales","schema":"analytics","table":"orders","name":"customer_id","type":"bigint","nullable":false}
          ]
        }"#,
    )
    .unwrap();

    let result = complete_with_metadata(
        "connection-1",
        "SELECT * FROM sales.analytics.orders WHERE ",
        "SELECT * FROM sales.analytics.orders WHERE ".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();

    assert!(result.items.iter().any(|item| item.label == "order_id"));
    assert!(result.items.iter().any(|item| item.label == "customer_id"));
}

#[test]
fn suppresses_completion_after_as_aliases() {
    clear_completion_metadata(None);
    replace_completion_metadata(
        "connection-1",
        r#"{
          "catalogs":[{"name":"sales"}],
          "schemas":[{"catalog":"sales","name":"analytics"}],
          "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
          "columns":[]
        }"#,
    )
    .unwrap();

    let result = complete_with_metadata(
        "connection-1",
        "SELECT total AS ord",
        "SELECT total AS ord".len(),
        SqlDialectName::Trino,
        Some("sales"),
        Some("analytics"),
        200,
    )
    .unwrap();

    assert!(result.items.is_empty());
}

#[test]
fn uses_postgres_style_functions_for_vertica_completion() {
    let result = complete_with_metadata(
        "__dbeagle_no_connection__",
        "SELECT curr",
        "SELECT curr".len(),
        SqlDialectName::Vertica,
        None,
        None,
        200,
    )
    .unwrap();

    assert!(result.items.iter().any(|item| item.label == "current_date"));
    assert!(result
        .items
        .iter()
        .any(|item| item.label == "current_schema"));
}
