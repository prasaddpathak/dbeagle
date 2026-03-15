use serde::Serialize;
use sqlparser::dialect::{AnsiDialect, Dialect, GenericDialect};

use crate::error::{ParserResult, SqlParserError};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlDialectName {
    Ansi,
    Trino,
    Presto,
}

impl SqlDialectName {
    pub fn from_option(value: Option<&str>) -> ParserResult<Self> {
        match value.map(|dialect| dialect.trim().to_ascii_lowercase()) {
            None => Ok(Self::Trino),
            Some(value) if value.is_empty() => Ok(Self::Trino),
            Some(value) if value == "ansi" => Ok(Self::Ansi),
            Some(value) if value == "trino" => Ok(Self::Trino),
            Some(value) if value == "presto" => Ok(Self::Presto),
            Some(value) => Err(SqlParserError::new(format!(
                "Unsupported SQL dialect '{value}'. Expected one of: ansi, trino, presto."
            ))),
        }
    }

    pub fn compatibility_mode(self) -> Option<&'static str> {
        match self {
            Self::Ansi => None,
            // sqlparser-rs does not currently ship dedicated Trino/Presto dialects,
            // so we run them through the permissive Generic dialect.
            Self::Trino | Self::Presto => Some("generic"),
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
        SqlDialectName::Trino | SqlDialectName::Presto => {
            let dialect = GenericDialect {};
            callback(&dialect)
        }
    }
}
