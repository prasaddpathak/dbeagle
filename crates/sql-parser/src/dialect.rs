use serde::Serialize;
use sqlparser::dialect::{
    AnsiDialect, Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect,
};

use crate::error::{ParserResult, SqlParserError};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlDialectName {
    Ansi,
    Mysql,
    Mssql,
    Postgres,
    Trino,
    Vertica,
}

impl SqlDialectName {
    pub fn from_option(value: Option<&str>) -> ParserResult<Self> {
        match value.map(|dialect| dialect.trim().to_ascii_lowercase()) {
            None => Ok(Self::Trino),
            Some(value) if value.is_empty() => Ok(Self::Trino),
            Some(value) if value == "ansi" => Ok(Self::Ansi),
            Some(value) if value == "mysql" => Ok(Self::Mysql),
            Some(value) if value == "mssql" => Ok(Self::Mssql),
            Some(value) if value == "postgres" => Ok(Self::Postgres),
            Some(value) if value == "trino" => Ok(Self::Trino),
            Some(value) if value == "vertica" => Ok(Self::Vertica),
            Some(value) => Err(SqlParserError::new(format!(
                "Unsupported SQL dialect '{value}'. Expected one of: ansi, mysql, mssql, postgres, trino, vertica."
            ))),
        }
    }
}

pub fn with_parser_dialect<T>(
    dialect_name: SqlDialectName,
    callback: impl FnOnce(&dyn Dialect) -> T,
) -> T {
    match dialect_name {
        SqlDialectName::Ansi => {
            let dialect = AnsiDialect {};
            callback(&dialect)
        }
        SqlDialectName::Mysql => {
            let dialect = MySqlDialect {};
            callback(&dialect)
        }
        SqlDialectName::Mssql => {
            let dialect = MsSqlDialect {};
            callback(&dialect)
        }
        SqlDialectName::Postgres => {
            let dialect = PostgreSqlDialect {};
            callback(&dialect)
        }
        SqlDialectName::Trino => {
            let dialect = GenericDialect {};
            callback(&dialect)
        }
        // sqlparser-rs does not ship a native Vertica dialect today, so we reuse the
        // PostgreSQL grammar as the closest supported parser behavior for Vertica SQL.
        SqlDialectName::Vertica => {
            let dialect = PostgreSqlDialect {};
            callback(&dialect)
        }
    }
}
