//! Per-connection metadata, replaced one scope at a time.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
};

use serde::Deserialize;

use super::matching::fold;
use crate::error::ParserResult;

#[derive(Debug, Deserialize)]
pub(crate) struct TableItem {
    name: String,
    #[serde(default, rename = "type")]
    kind: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ColumnItem {
    name: String,
    #[serde(default, rename = "type")]
    ty: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub(crate) enum Op {
    Reset,
    Catalogs {
        names: Vec<String>,
    },
    Schemas {
        catalog: String,
        names: Vec<String>,
    },
    Tables {
        catalog: String,
        schema: String,
        items: Vec<TableItem>,
    },
    Columns {
        catalog: String,
        schema: String,
        table: String,
        items: Vec<ColumnItem>,
    },
}

/// A name with its case-folded form, so matching never lowercases per request.
#[derive(Debug)]
pub(crate) struct Name {
    pub name: String,
    pub lower: String,
}

impl Name {
    pub fn new(name: String) -> Self {
        let lower = fold(&name);
        Self { name, lower }
    }
}

#[derive(Debug)]
pub(crate) struct Table {
    pub name: Name,
    pub view: bool,
}

#[derive(Debug)]
pub(crate) struct Column {
    pub name: Name,
    pub ty: String,
}

/// Values keyed by a path of names, found case-insensitively with the exact spelling preferred.
#[derive(Debug)]
pub(crate) struct CiMap<V> {
    map: BTreeMap<String, Vec<(Vec<String>, V)>>,
}

impl<V> Default for CiMap<V> {
    fn default() -> Self {
        Self {
            map: BTreeMap::new(),
        }
    }
}

fn key(parts: &[&str]) -> String {
    let mut out = String::new();
    for part in parts {
        out.push_str(&fold(part));
        out.push('\0');
    }
    out
}

impl<V> CiMap<V> {
    pub fn get(&self, parts: &[&str]) -> Option<(&[String], &V)> {
        let entries = self.map.get(&key(parts))?;
        entries
            .iter()
            .find(|(exact, _)| exact.iter().map(String::as_str).eq(parts.iter().copied()))
            .or_else(|| entries.first())
            .map(|(exact, value)| (exact.as_slice(), value))
    }

    fn insert(&mut self, parts: &[&str], value: V) -> Option<V> {
        let entries = self.map.entry(key(parts)).or_default();
        let exact: Vec<String> = parts.iter().map(|p| (*p).to_string()).collect();
        match entries.iter_mut().find(|(e, _)| *e == exact) {
            Some(entry) => Some(std::mem::replace(&mut entry.1, value)),
            None => {
                entries.push((exact, value));
                None
            }
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&[String], &V)> {
        self.map
            .values()
            .flat_map(|entries| entries.iter().map(|(e, v)| (e.as_slice(), v)))
    }
}

/// How many loaded tables have a column of this name.
#[derive(Debug)]
pub(crate) struct ColumnName {
    pub name: String,
    pub count: u32,
}

#[derive(Debug, Default)]
pub(crate) struct Connection {
    pub catalogs: Option<Vec<Name>>,
    /// keyed by [catalog]
    pub schemas: CiMap<Vec<Name>>,
    /// keyed by [catalog, schema]
    pub tables: CiMap<Vec<Table>>,
    /// keyed by [catalog, schema, table]
    pub columns: CiMap<Vec<Column>>,
    /// Distinct column names across all loaded tables, keyed by folded name.
    pub column_names: BTreeMap<String, ColumnName>,
}

fn sorted_names(names: Vec<String>) -> Vec<Name> {
    let mut names: Vec<Name> = names.into_iter().map(Name::new).collect();
    names.sort_by(|a, b| (&a.lower, &a.name).cmp(&(&b.lower, &b.name)));
    names.dedup_by(|a, b| a.name == b.name);
    names
}

impl Connection {
    fn apply(&mut self, op: Op) {
        match op {
            Op::Reset => *self = Self::default(),
            Op::Catalogs { names } => self.catalogs = Some(sorted_names(names)),
            Op::Schemas { catalog, names } => {
                self.schemas.insert(&[&catalog], sorted_names(names));
            }
            Op::Tables {
                catalog,
                schema,
                items,
            } => {
                let mut tables: Vec<Table> = items
                    .into_iter()
                    .map(|item| Table {
                        view: item.kind.eq_ignore_ascii_case("view"),
                        name: Name::new(item.name),
                    })
                    .collect();
                tables.sort_by(|a, b| {
                    (&a.name.lower, &a.name.name).cmp(&(&b.name.lower, &b.name.name))
                });
                self.tables.insert(&[&catalog, &schema], tables);
            }
            Op::Columns {
                catalog,
                schema,
                table,
                items,
            } => {
                let columns: Vec<Column> = items
                    .into_iter()
                    .map(|item| Column {
                        name: Name::new(item.name),
                        ty: item.ty,
                    })
                    .collect();
                for column in &columns {
                    self.column_names
                        .entry(column.name.lower.clone())
                        .or_insert_with(|| ColumnName {
                            name: column.name.name.clone(),
                            count: 0,
                        })
                        .count += 1;
                }
                let old = self.columns.insert(&[&catalog, &schema, &table], columns);
                for column in old.into_iter().flatten() {
                    if let Some(entry) = self.column_names.get_mut(&column.name.lower) {
                        entry.count -= 1;
                        if entry.count == 0 {
                            self.column_names.remove(&column.name.lower);
                        }
                    }
                }
            }
        }
    }
}

// The WASM runtime is single threaded; see `metadata.rs`.
thread_local! {
    static STORE: RefCell<HashMap<String, Connection>> = RefCell::new(HashMap::new());
}

pub fn suggest_apply_metadata(connection_id: &str, ops_json: &str) -> ParserResult<()> {
    let ops: Vec<Op> = serde_json::from_str(ops_json)?;
    STORE.with(|store| {
        let mut store = store.borrow_mut();
        for op in ops {
            if matches!(op, Op::Reset) {
                store.remove(connection_id);
            } else {
                store
                    .entry(connection_id.to_string())
                    .or_default()
                    .apply(op);
            }
        }
    });
    Ok(())
}

pub(crate) fn with_connection<T>(connection_id: &str, f: impl FnOnce(&Connection) -> T) -> T {
    STORE.with(|store| match store.borrow().get(connection_id) {
        Some(connection) => f(connection),
        None => f(&Connection::default()),
    })
}
