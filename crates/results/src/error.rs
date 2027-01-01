use std::fmt;
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
    pub reason: String,
}
impl Error {
    pub fn from_reason(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.reason)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;
