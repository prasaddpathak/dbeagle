use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
};

use serde::{Deserialize, Serialize};

use crate::error::ParserResult;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionMetadataSnapshot {
    pub catalogs: Vec<CompletionCatalog>,
    pub schemas: Vec<CompletionSchema>,
    pub tables: Vec<CompletionTable>,
    pub columns: Vec<CompletionColumn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionCatalog {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionSchema {
    pub catalog: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionTable {
    pub catalog: String,
    pub schema: String,
    pub name: String,
    pub r#type: RelationType,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelationType {
    Table,
    View,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionColumn {
    pub catalog: String,
    pub schema: String,
    pub table: String,
    pub name: String,
    pub r#type: String,
    pub nullable: Option<bool>,
}

#[derive(Debug)]
pub struct CompletionMetadataIndex {
    catalogs: Vec<CompletionCatalog>,
    schemas: Vec<CompletionSchema>,
    tables: Vec<CompletionTable>,
    columns: Vec<CompletionColumn>,
    catalog_names: HashSet<String>,
    schemas_by_catalog: HashMap<String, Vec<usize>>,
    tables_by_schema: HashMap<String, Vec<usize>>,
    columns_by_schema: HashMap<String, Vec<usize>>,
    columns_by_table: HashMap<String, Vec<usize>>,
}

impl CompletionMetadataIndex {
    pub fn from_snapshot(snapshot: CompletionMetadataSnapshot) -> Self {
        let mut catalog_names = HashSet::new();
        let mut schemas_by_catalog = HashMap::new();
        let mut tables_by_schema = HashMap::new();
        let mut columns_by_schema = HashMap::new();
        let mut columns_by_table = HashMap::new();

        for catalog in &snapshot.catalogs {
            catalog_names.insert(normalize_key(&catalog.name));
        }

        for (index, schema) in snapshot.schemas.iter().enumerate() {
            schemas_by_catalog
                .entry(catalog_key(&schema.catalog))
                .or_insert_with(Vec::new)
                .push(index);
        }

        for (index, table) in snapshot.tables.iter().enumerate() {
            tables_by_schema
                .entry(schema_key(&table.catalog, &table.schema))
                .or_insert_with(Vec::new)
                .push(index);
        }

        for (index, column) in snapshot.columns.iter().enumerate() {
            columns_by_schema
                .entry(schema_key(&column.catalog, &column.schema))
                .or_insert_with(Vec::new)
                .push(index);
            columns_by_table
                .entry(table_key(&column.catalog, &column.schema, &column.table))
                .or_insert_with(Vec::new)
                .push(index);
        }

        Self {
            catalogs: snapshot.catalogs,
            schemas: snapshot.schemas,
            tables: snapshot.tables,
            columns: snapshot.columns,
            catalog_names,
            schemas_by_catalog,
            tables_by_schema,
            columns_by_schema,
            columns_by_table,
        }
    }

    pub fn has_catalog(&self, catalog: &str) -> bool {
        self.catalog_names.contains(&normalize_key(catalog))
    }

    pub fn catalogs(&self) -> &[CompletionCatalog] {
        &self.catalogs
    }

    pub fn schemas_for_catalog(&self, catalog: &str) -> Vec<&CompletionSchema> {
        self.schemas_by_catalog
            .get(&catalog_key(catalog))
            .into_iter()
            .flat_map(|indices| indices.iter().filter_map(|index| self.schemas.get(*index)))
            .collect()
    }

    pub fn tables_for_schema(&self, catalog: &str, schema: &str) -> Vec<&CompletionTable> {
        self.tables_by_schema
            .get(&schema_key(catalog, schema))
            .into_iter()
            .flat_map(|indices| indices.iter().filter_map(|index| self.tables.get(*index)))
            .collect()
    }

    pub fn columns_for_schema(&self, catalog: &str, schema: &str) -> Vec<&CompletionColumn> {
        self.columns_by_schema
            .get(&schema_key(catalog, schema))
            .into_iter()
            .flat_map(|indices| indices.iter().filter_map(|index| self.columns.get(*index)))
            .collect()
    }

    pub fn columns_for_table(
        &self,
        catalog: &str,
        schema: &str,
        table: &str,
    ) -> Vec<&CompletionColumn> {
        self.columns_by_table
            .get(&table_key(catalog, schema, table))
            .into_iter()
            .flat_map(|indices| indices.iter().filter_map(|index| self.columns.get(*index)))
            .collect()
    }
}

// The parser crate is hosted inside a single-threaded WASM runtime today, so a thread-local
// store keeps per-connection completion metadata without pulling mutexes into the hot path.
thread_local! {
    static COMPLETION_METADATA_STORE: RefCell<HashMap<String, CompletionMetadataIndex>> = RefCell::new(HashMap::new());
}

pub fn replace_completion_metadata(
    connection_id: &str,
    metadata_json: &str,
) -> ParserResult<()> {
    let snapshot = serde_json::from_str::<CompletionMetadataSnapshot>(metadata_json)?;
    let index = CompletionMetadataIndex::from_snapshot(snapshot);
    COMPLETION_METADATA_STORE.with(|store| {
        store
            .borrow_mut()
            .insert(connection_id.to_string(), index);
    });
    Ok(())
}

pub fn clear_completion_metadata(connection_id: Option<&str>) {
    COMPLETION_METADATA_STORE.with(|store| {
        let mut store = store.borrow_mut();
        if let Some(connection_id) = connection_id {
            store.remove(connection_id);
        } else {
            store.clear();
        }
    });
}

pub fn with_completion_metadata<T>(
    connection_id: &str,
    callback: impl FnOnce(Option<&CompletionMetadataIndex>) -> T,
) -> T {
    COMPLETION_METADATA_STORE.with(|store| {
        let store = store.borrow();
        callback(store.get(connection_id))
    })
}

fn normalize_key(value: &str) -> String {
    value.to_ascii_lowercase()
}

fn catalog_key(catalog: &str) -> String {
    normalize_key(catalog)
}

fn schema_key(catalog: &str, schema: &str) -> String {
    format!("{}\0{}", normalize_key(catalog), normalize_key(schema))
}

fn table_key(catalog: &str, schema: &str, table: &str) -> String {
    format!(
        "{}\0{}\0{}",
        normalize_key(catalog),
        normalize_key(schema),
        normalize_key(table)
    )
}
