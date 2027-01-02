use serde::Serialize;
use serde_json::Value;
use sqlparser::{ast::Statement, parser::Parser};

use crate::{
    dialect::{with_parser_dialect, SqlDialectName},
    error::ParserResult,
    split::split_sql_statements,
    validate::is_statement_read_only,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseSqlResult {
    pub dialect: SqlDialectName,
    pub statement_count: usize,
    pub statements: Vec<ParsedStatement>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedStatement {
    pub index: usize,
    pub statement_type: &'static str,
    pub source_sql: String,
    pub normalized_sql: String,
    pub start_offset: Option<usize>,
    pub end_offset: Option<usize>,
    pub read_only_candidate: bool,
    pub ast: Value,
}

pub fn parse_sql(sql: &str, dialect_name: SqlDialectName) -> ParserResult<ParseSqlResult> {
    let fragments = split_sql_statements(sql);
    let statements = with_parser_dialect(dialect_name, |dialect| Parser::parse_sql(dialect, sql))?;

    let parsed_statements = statements
        .iter()
        .enumerate()
        .map(|(index, statement)| {
            let fragment = fragments.get(index);
            Ok(ParsedStatement {
                index,
                statement_type: statement_kind(statement),
                source_sql: fragment
                    .map(|entry| entry.text.clone())
                    .unwrap_or_else(|| statement.to_string()),
                normalized_sql: statement.to_string(),
                start_offset: fragment.map(|entry| entry.start_offset),
                end_offset: fragment.map(|entry| entry.end_offset),
                read_only_candidate: is_statement_read_only(statement),
                ast: serde_json::to_value(statement)?,
            })
        })
        .collect::<ParserResult<Vec<_>>>()?;

    Ok(ParseSqlResult {
        dialect: dialect_name,
        statement_count: parsed_statements.len(),
        statements: parsed_statements,
    })
}

pub fn statement_kind(statement: &Statement) -> &'static str {
    match statement {
        Statement::Query(_) => "query",
        Statement::Insert(_) => "insert",
        Statement::Update(_) => "update",
        Statement::Delete(_) => "delete",
        Statement::CreateTable(_) => "create_table",
        Statement::CreateView(_) => "create_view",
        Statement::CreateIndex(_) => "create_index",
        Statement::CreateRole(_) => "create_role",
        Statement::CreateVirtualTable { .. } => "create_virtual_table",
        Statement::AlterTable { .. } => "alter_table",
        Statement::Drop { .. } => "drop",
        Statement::Analyze(_) => "analyze",
        Statement::Explain { .. } => "explain",
        Statement::ExplainTable { .. } => "explain_table",
        Statement::ShowFunctions { .. } => "show_functions",
        Statement::ShowVariable { .. } => "show_variable",
        Statement::ShowStatus { .. } => "show_status",
        Statement::ShowVariables { .. } => "show_variables",
        Statement::ShowCreate { .. } => "show_create",
        Statement::ShowColumns { .. } => "show_columns",
        Statement::ShowDatabases { .. } => "show_databases",
        Statement::ShowSchemas { .. } => "show_schemas",
        Statement::ShowCharset(_) => "show_charset",
        Statement::ShowObjects(_) => "show_objects",
        Statement::ShowTables { .. } => "show_tables",
        Statement::ShowViews { .. } => "show_views",
        Statement::ShowCollation { .. } => "show_collation",
        Statement::Use(_) => "use",
        Statement::Set(_) => "set",
        Statement::StartTransaction { .. } => "start_transaction",
        Statement::Commit { .. } => "commit",
        Statement::Rollback { .. } => "rollback",
        Statement::Prepare { .. } => "prepare",
        Statement::Execute { .. } => "execute",
        Statement::Pragma { .. } => "pragma",
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::parse_sql;
    use crate::dialect::SqlDialectName;

    #[test]
    fn parses_statements_and_preserves_original_slices() {
        let parsed = parse_sql("SELECT * FROM demo; SHOW TABLES", SqlDialectName::Trino).unwrap();

        assert_eq!(parsed.statement_count, 2);
        assert_eq!(parsed.statements[0].statement_type, "query");
        assert_eq!(parsed.statements[0].source_sql, "SELECT * FROM demo");
        assert_eq!(parsed.statements[1].statement_type, "show_tables");
    }

    #[test]
    fn parses_postgres_interval_syntax_with_the_postgres_dialect() {
        let parsed = parse_sql(
            "SELECT CURRENT_DATE - INTERVAL '6 months'",
            SqlDialectName::Postgres,
        )
        .unwrap();

        assert_eq!(parsed.statement_count, 1);
        assert_eq!(parsed.statements[0].statement_type, "query");
        assert_eq!(
            parsed.statements[0].normalized_sql,
            "SELECT CURRENT_DATE - INTERVAL '6 months'"
        );
    }

    #[test]
    fn parses_mysql_ctes_and_backtick_qualified_identifiers() {
        let parsed = parse_sql(
            "WITH monthly_revenue AS (
                SELECT
                    o.customer_id,
                    DATE_TRUNC('month', o.created_at) AS month,
                    SUM(o.order_total) AS total_revenue,
                    COUNT(*) AS order_count
                FROM `demo`.`dummy_orders` AS o
                WHERE o.order_status IN ('delivered', 'shipped', 'packed')
                GROUP BY o.customer_id, DATE_TRUNC('month', o.created_at)
            )
            SELECT
                mr.customer_id,
                mr.month,
                mr.total_revenue,
                AVG(mr.total_revenue) OVER (
                    PARTITION BY mr.customer_id
                    ORDER BY mr.month
                ) AS rolling_average
            FROM monthly_revenue AS mr",
            SqlDialectName::Mysql,
        )
        .unwrap();

        assert_eq!(parsed.statement_count, 1);
        assert_eq!(parsed.statements[0].statement_type, "query");
        assert!(parsed.statements[0]
            .normalized_sql
            .contains("FROM `demo`.`dummy_orders` AS o"));
    }

    #[test]
    fn parses_sql_server_top_and_bracket_identifiers() {
        let parsed = parse_sql(
            "SELECT TOP 5 [name] FROM [demo].[customers]",
            SqlDialectName::Mssql,
        )
        .unwrap();

        assert_eq!(parsed.statement_count, 1);
        assert_eq!(parsed.statements[0].statement_type, "query");
        assert!(parsed.statements[0].normalized_sql.contains("TOP 5"));
        assert!(parsed.statements[0]
            .normalized_sql
            .contains("[demo].[customers]"));
    }

    #[test]
    fn parses_vertica_interval_syntax_with_the_vertica_dialect() {
        let parsed = parse_sql(
            "SELECT CURRENT_DATE - INTERVAL '6 months'",
            SqlDialectName::Vertica,
        )
        .unwrap();

        assert_eq!(parsed.statement_count, 1);
        assert_eq!(parsed.statements[0].statement_type, "query");
        assert_eq!(
            parsed.statements[0].normalized_sql,
            "SELECT CURRENT_DATE - INTERVAL '6 months'"
        );
    }
}
