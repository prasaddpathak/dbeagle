use std::fmt::{Display, Formatter};

#[derive(Debug)]
pub struct SqlParserError {
    message: String,
}

impl SqlParserError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl Display for SqlParserError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SqlParserError {}

pub type ParserResult<T> = Result<T, SqlParserError>;

impl From<sqlparser::parser::ParserError> for SqlParserError {
    fn from(value: sqlparser::parser::ParserError) -> Self {
        Self::new(value.to_string())
    }
}

impl From<serde_json::Error> for SqlParserError {
    fn from(value: serde_json::Error) -> Self {
        Self::new(value.to_string())
    }
}
