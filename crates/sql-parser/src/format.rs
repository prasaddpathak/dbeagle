use serde::Serialize;
use sqlparser::parser::Parser;

use crate::{
    dialect::{with_parser_dialect, SqlDialectName},
    error::ParserResult,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatSqlResult {
    pub dialect: SqlDialectName,
    pub compatibility_mode: Option<&'static str>,
    pub statement_count: usize,
    pub formatted_sql: String,
}

pub fn format_sql(sql: &str, dialect: SqlDialectName) -> ParserResult<FormatSqlResult> {
    let statements = with_parser_dialect(dialect, |parser_dialect| Parser::parse_sql(parser_dialect, sql))?;
    let formatted_sql = if statements.is_empty() {
        String::new()
    } else {
        format!(
            "{};",
            statements
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(";\n\n")
        )
    };

    Ok(FormatSqlResult {
        dialect,
        compatibility_mode: dialect.compatibility_mode(),
        statement_count: statements.len(),
        formatted_sql,
    })
}

#[cfg(test)]
mod tests {
    use super::format_sql;
    use crate::dialect::SqlDialectName;

    #[test]
    fn formats_multiple_statements_with_spacing() {
        let formatted = format_sql("select 1;select 2", SqlDialectName::Ansi).unwrap();

        assert_eq!(formatted.formatted_sql, "SELECT 1;\n\nSELECT 2;");
    }
}
