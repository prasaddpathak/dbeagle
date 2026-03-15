mod complete;
mod dialect;
mod error;
mod format;
mod parse;
mod split;
mod validate;

use wasm_bindgen::prelude::*;

pub use complete::{completion_context, CompletionContext};
pub use dialect::SqlDialectName;
pub use error::{ParserResult, SqlParserError};
pub use format::{format_sql, FormatSqlResult};
pub use parse::{parse_sql, ParseSqlResult};
pub use split::{split_sql_statements, SplitStatement};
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

fn execute_to_json<T: serde::Serialize>(
    callback: impl FnOnce() -> ParserResult<T>,
) -> Result<String, JsValue> {
    let value = callback().map_err(|error| JsValue::from_str(&error.to_string()))?;
    serde_json::to_string(&value)
        .map_err(|error| JsValue::from_str(&format!("Failed to serialize SQL parser result: {error}")))
}
