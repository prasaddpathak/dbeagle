//! Built-in function catalogues, embedded at compile time and parsed on first use.

use std::sync::OnceLock;

use serde::Deserialize;

use super::{dialect::Dialect, matching::fold};
use crate::dialect::SqlDialectName as D;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Call {
    Args,
    Empty,
    Bare,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Function {
    pub name: String,
    pub signature: String,
    pub kind: String,
    pub call: Call,
    #[serde(default)]
    pub common: bool,
    #[serde(skip)]
    pub lower: String,
}

impl Function {
    pub fn is_table(&self) -> bool {
        self.kind == "table"
    }

    pub fn is_grouping(&self) -> bool {
        self.kind == "aggregate" || self.kind == "window"
    }
}

fn parse(json: &str) -> Vec<Function> {
    let mut functions: Vec<Function> = serde_json::from_str(json).unwrap_or_default();
    for function in &mut functions {
        function.lower = fold(&function.name);
    }
    functions
}

macro_rules! catalogue {
    ($file:literal) => {{
        static CATALOGUE: OnceLock<Vec<Function>> = OnceLock::new();
        CATALOGUE.get_or_init(|| parse(include_str!($file)))
    }};
}

pub(crate) fn of(d: Dialect) -> &'static [Function] {
    match d.name {
        D::Mysql => catalogue!("functions/mysql.json"),
        D::Mssql => catalogue!("functions/mssql.json"),
        D::Trino => catalogue!("functions/trino.json"),
        D::Vertica => catalogue!("functions/vertica.json"),
        D::Postgres | D::Ansi => catalogue!("functions/postgres.json"),
    }
}
