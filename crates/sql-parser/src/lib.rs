mod complete;
mod dialect;
mod error;
mod format;
mod metadata;
mod outline;
mod parameters;
mod parse;
mod split;
mod suggest;
mod validate;

use wasm_bindgen::prelude::*;

pub use complete::{
    complete_with_metadata, completion_context, CompletionContext, CompletionResult,
    CompletionSuggestion,
};
pub use dialect::SqlDialectName;
pub use error::{ParserResult, SqlParserError};
pub use format::{format_sql, FormatSqlResult};
pub use metadata::{
    clear_completion_metadata, replace_completion_metadata, CompletionCatalog, CompletionColumn,
    CompletionMetadataSnapshot, CompletionSchema, CompletionTable, RelationType,
};
pub use outline::{build_query_outline, OutlineNode, OutlineRange, OutlineStatement, QueryOutline};
pub use parameters::{extract_named_parameters, NamedParameter, NamedParameterOccurrence};
pub use parse::{parse_sql, ParseSqlResult};
pub use split::{split_sql_statements, SplitStatement};
pub use suggest::{suggest, suggest_apply_metadata};
pub use validate::{check_read_only, is_statement_read_only, ReadOnlyCheckResult};

#[wasm_bindgen(js_name = parse_sql)]
pub fn parse_sql_wasm(sql: String, dialect: Option<String>) -> Result<String, JsValue> {
    execute_to_json(|| parse_sql(&sql, SqlDialectName::from_option(dialect.as_deref())?))
}

#[wasm_bindgen(js_name = completion_context)]
pub fn completion_context_wasm(
    sql: String,
    cursor_offset: Option<usize>,
    dialect: Option<String>,
) -> Result<String, JsValue> {
    execute_to_json(|| {
        let dialect = SqlDialectName::from_option(dialect.as_deref())?;
        Ok(completion_context(
            &sql,
            cursor_offset.unwrap_or(sql.len()),
            dialect,
        ))
    })
}

#[wasm_bindgen(js_name = replace_completion_metadata)]
pub fn replace_completion_metadata_wasm(
    connection_id: String,
    metadata_json: String,
) -> Result<(), JsValue> {
    replace_completion_metadata(&connection_id, &metadata_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen(js_name = clear_completion_metadata)]
pub fn clear_completion_metadata_wasm(connection_id: Option<String>) {
    clear_completion_metadata(connection_id.as_deref());
}

#[wasm_bindgen(js_name = complete_with_metadata)]
pub fn complete_with_metadata_wasm(
    connection_id: String,
    sql: String,
    cursor_offset: Option<usize>,
    dialect: Option<String>,
    default_catalog: Option<String>,
    default_schema: Option<String>,
    max_items: Option<usize>,
) -> Result<String, JsValue> {
    execute_to_json(|| {
        let dialect = SqlDialectName::from_option(dialect.as_deref())?;
        complete_with_metadata(
            &connection_id,
            &sql,
            cursor_offset.unwrap_or(sql.len()),
            dialect,
            default_catalog.as_deref(),
            default_schema.as_deref(),
            max_items.unwrap_or(200),
        )
    })
}

#[wasm_bindgen(js_name = suggest_apply_metadata)]
pub fn suggest_apply_metadata_wasm(connection_id: String, ops_json: String) -> Result<(), JsValue> {
    suggest_apply_metadata(&connection_id, &ops_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen(js_name = suggest)]
pub fn suggest_wasm(connection_id: String, request_json: String) -> Result<String, JsValue> {
    suggest(&connection_id, &request_json).map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen(js_name = check_read_only)]
pub fn check_read_only_wasm(sql: String, dialect: Option<String>) -> Result<String, JsValue> {
    execute_to_json(|| check_read_only(&sql, SqlDialectName::from_option(dialect.as_deref())?))
}

#[wasm_bindgen(js_name = format_sql)]
pub fn format_sql_wasm(sql: String, dialect: Option<String>) -> Result<String, JsValue> {
    execute_to_json(|| format_sql(&sql, SqlDialectName::from_option(dialect.as_deref())?))
}

#[wasm_bindgen(js_name = split_statements)]
pub fn split_statements_wasm(sql: String) -> Result<String, JsValue> {
    execute_to_json(|| Ok(split_sql_statements(&sql)))
}

#[wasm_bindgen(js_name = build_query_outline)]
pub fn build_query_outline_wasm(sql: String, dialect: Option<String>) -> Result<String, JsValue> {
    execute_to_json(|| {
        let dialect = SqlDialectName::from_option(dialect.as_deref())?;
        Ok(build_query_outline(&sql, dialect))
    })
}

#[wasm_bindgen(js_name = extract_named_parameters)]
pub fn extract_named_parameters_wasm(sql: String) -> Result<String, JsValue> {
    execute_to_json(|| Ok(extract_named_parameters(&sql)))
}

fn execute_to_json<T: serde::Serialize>(
    callback: impl FnOnce() -> ParserResult<T>,
) -> Result<String, JsValue> {
    let value = callback().map_err(|error| JsValue::from_str(&error.to_string()))?;
    serde_json::to_string(&value).map_err(|error| {
        JsValue::from_str(&format!("Failed to serialize SQL parser result: {error}"))
    })
}
