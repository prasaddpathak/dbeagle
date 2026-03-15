use serde::Serialize;
use sqlparser::{ast::Statement, parser::Parser};

use crate::{
    dialect::{with_parser_dialect, SqlDialectName},
    error::ParserResult,
    parse::statement_kind,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyCheckResult {
    pub dialect: SqlDialectName,
    pub compatibility_mode: Option<&'static str>,
    pub read_only: bool,
    pub blocked_statement_count: usize,
    pub statements: Vec<ReadOnlyStatementCheck>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyStatementCheck {
    pub index: usize,
    pub statement_type: &'static str,
    pub read_only: bool,
    pub reason: Option<&'static str>,
}

pub fn check_read_only(sql: &str, dialect: SqlDialectName) -> ParserResult<ReadOnlyCheckResult> {
    let statements = with_parser_dialect(dialect, |parser_dialect| Parser::parse_sql(parser_dialect, sql))?;
    let statement_checks = statements
        .iter()
        .enumerate()
        .map(|(index, statement)| ReadOnlyStatementCheck {
            index,
            statement_type: statement_kind(statement),
            read_only: is_statement_read_only(statement),
            reason: if is_statement_read_only(statement) {
                None
            } else {
                Some("Only SELECT, WITH, EXPLAIN, SHOW, DESCRIBE, and USE statements are allowed in read-only mode.")
            },
        })
        .collect::<Vec<_>>();
    let blocked_statement_count = statement_checks.iter().filter(|statement| !statement.read_only).count();

    Ok(ReadOnlyCheckResult {
        dialect,
        compatibility_mode: dialect.compatibility_mode(),
        read_only: blocked_statement_count == 0,
        blocked_statement_count,
        statements: statement_checks,
    })
}

pub fn is_statement_read_only(statement: &Statement) -> bool {
    matches!(
        statement,
        Statement::Query(_)
            | Statement::Explain { .. }
            | Statement::ExplainTable { .. }
            | Statement::ShowFunctions { .. }
            | Statement::ShowVariable { .. }
            | Statement::ShowStatus { .. }
            | Statement::ShowVariables { .. }
            | Statement::ShowCreate { .. }
            | Statement::ShowColumns { .. }
            | Statement::ShowDatabases { .. }
            | Statement::ShowSchemas { .. }
            | Statement::ShowCharset(_)
            | Statement::ShowObjects(_)
            | Statement::ShowTables { .. }
            | Statement::ShowViews { .. }
            | Statement::ShowCollation { .. }
            | Statement::Use(_)
    )
}

#[cfg(test)]
mod tests {
    use super::check_read_only;
    use crate::dialect::SqlDialectName;

    #[test]
    fn blocks_mutating_statements() {
        let result = check_read_only("SELECT 1; DELETE FROM demo", SqlDialectName::Trino).unwrap();

        assert!(!result.read_only);
        assert_eq!(result.blocked_statement_count, 1);
        assert_eq!(result.statements[1].statement_type, "delete");
    }
}
