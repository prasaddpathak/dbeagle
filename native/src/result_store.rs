#![cfg_attr(not(feature = "node-api"), allow(dead_code))]

use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use napi::bindgen_prelude::{Buffer, Result};
use napi::Error;
#[cfg(feature = "node-api")]
use napi_derive::napi;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::types::{
    ChartRequest, ColumnDefinition, FilterOperator, IngestPage, NullsPosition, PageResponse,
    SortDirection, ViewOptions,
};

mod chart;
mod export;
mod view;

#[derive(Default)]
struct ResultStoreCore {
    columns: Vec<ColumnDefinition>,
    data: Vec<Vec<Value>>,
    row_count: usize,
    finalized: bool,
}

#[derive(Clone)]
struct PreparedFilter {
    column_index: usize,
    operator: FilterOperator,
    value: Option<Value>,
    regex: Option<Regex>,
    case_sensitive: bool,
}

#[derive(Clone)]
struct PreparedSearch {
    query_for_match: String,
    case_sensitive: bool,
    columns: Vec<usize>,
}

#[derive(Clone)]
struct PreparedSort {
    column_index: usize,
    direction: SortDirection,
    nulls: NullsPosition,
}

#[cfg_attr(feature = "node-api", napi)]
pub struct ResultStore {
    inner: Arc<RwLock<ResultStoreCore>>,
}

pub struct BenchmarkStore {
    inner: ResultStoreCore,
}

impl ResultStore {
    fn create() -> Self {
        Self {
            inner: Arc::new(RwLock::new(ResultStoreCore::default())),
        }
    }

    fn append_page_impl(&self, payload: Buffer) -> Result<u32> {
        let page: IngestPage = decode_payload(payload, "appendPage payload")?;
        let mut store = self.write_store()?;
        store.append_page(page)?;
        Ok(store.row_count as u32)
    }

    fn finalize_store_impl(&self) -> Result<()> {
        let mut store = self.write_store()?;
        store.finalized = true;
        Ok(())
    }

    fn is_finalized_impl(&self) -> Result<bool> {
        Ok(self.read_store()?.finalized)
    }

    fn row_count_impl(&self) -> Result<u32> {
        Ok(self.read_store()?.row_count as u32)
    }

    fn count_rows_impl(&self, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        let store = self.read_store()?;
        Ok(store.build_view_indices(&view_options)?.len() as u32)
    }

    fn get_page_impl(&self, offset: u32, limit: u32, options: Option<Buffer>) -> Result<Buffer> {
        let view_options = self.decode_view_options(options)?;
        let store = self.read_store()?;
        let indices = store.build_view_indices(&view_options)?;
        let response = store.build_page_response(offset as usize, limit as usize, &indices);
        encode_payload(&response)
    }

    fn chart_impl(&self, payload: Buffer) -> Result<Buffer> {
        let request: ChartRequest = decode_payload(payload, "chart payload")?;
        let store = self.read_store()?;
        let response = store.chart_rows(request)?;
        encode_payload(&response)
    }

    fn export_csv_impl(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        let store = self.read_store()?;
        let rows_exported = store.export_csv(&path, &view_options)?;
        Ok(rows_exported as u32)
    }

    fn export_json_impl(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        let store = self.read_store()?;
        let rows_exported = store.export_json(&path, &view_options)?;
        Ok(rows_exported as u32)
    }
}

#[cfg(feature = "node-api")]
#[napi]
impl ResultStore {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::create()
    }

    #[napi]
    pub fn append_page(&self, payload: Buffer) -> Result<u32> {
        self.append_page_impl(payload)
    }

    #[napi]
    pub fn finalize_store(&self) -> Result<()> {
        self.finalize_store_impl()
    }

    #[napi]
    pub fn is_finalized(&self) -> Result<bool> {
        self.is_finalized_impl()
    }

    #[napi]
    pub fn row_count(&self) -> Result<u32> {
        self.row_count_impl()
    }

    #[napi]
    pub fn count_rows(&self, options: Option<Buffer>) -> Result<u32> {
        self.count_rows_impl(options)
    }

    #[napi]
    pub fn get_page(&self, offset: u32, limit: u32, options: Option<Buffer>) -> Result<Buffer> {
        self.get_page_impl(offset, limit, options)
    }

    #[napi]
    pub fn chart(&self, payload: Buffer) -> Result<Buffer> {
        self.chart_impl(payload)
    }

    #[napi]
    pub fn export_csv(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        self.export_csv_impl(path, options)
    }

    #[napi]
    pub fn export_json(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        self.export_json_impl(path, options)
    }
}

impl BenchmarkStore {
    pub fn new() -> Self {
        Self {
            inner: ResultStoreCore::default(),
        }
    }

    pub fn append_page(&mut self, payload: &[u8]) -> Result<u32> {
        let page: IngestPage = decode_payload(payload, "appendPage payload")?;
        self.inner.append_page(page)?;
        Ok(self.inner.row_count as u32)
    }

    pub fn finalize(&mut self) {
        self.inner.finalized = true;
    }

    pub fn count_rows(&self, options: Option<&[u8]>) -> Result<u32> {
        let view_options = decode_view_options(options)?;
        Ok(self.inner.build_view_indices(&view_options)?.len() as u32)
    }

    pub fn get_page(&self, offset: usize, limit: usize, options: Option<&[u8]>) -> Result<Vec<u8>> {
        let view_options = decode_view_options(options)?;
        let indices = self.inner.build_view_indices(&view_options)?;
        let response = self.inner.build_page_response(offset, limit, &indices);
        encode_payload_bytes(&response)
    }

    pub fn export_csv(&self, path: String, options: Option<&[u8]>) -> Result<u32> {
        let view_options = decode_view_options(options)?;
        Ok(self.inner.export_csv(&path, &view_options)? as u32)
    }
}

impl ResultStore {
    fn read_store(&self) -> Result<RwLockReadGuard<'_, ResultStoreCore>> {
        self.inner
            .read()
            .map_err(|error| Error::from_reason(format!("ResultStore lock poisoned: {error}")))
    }

    fn write_store(&self) -> Result<RwLockWriteGuard<'_, ResultStoreCore>> {
        self.inner
            .write()
            .map_err(|error| Error::from_reason(format!("ResultStore lock poisoned: {error}")))
    }

    fn decode_view_options(&self, payload: Option<Buffer>) -> Result<ViewOptions> {
        payload
            .map(|buffer| decode_payload(buffer, "view options"))
            .transpose()
            .map(|options| options.unwrap_or_default())
    }
}

fn decode_view_options(payload: Option<&[u8]>) -> Result<ViewOptions> {
    payload
        .map(|buffer| decode_payload(buffer, "view options"))
        .transpose()
        .map(|options| options.unwrap_or_default())
}

impl ResultStoreCore {
    fn append_page(&mut self, page: IngestPage) -> Result<()> {
        if self.finalized {
            return Err(Error::from_reason(
                "ResultStore has already been finalized and cannot accept more rows.",
            ));
        }

        if self.columns.is_empty() {
            if page.columns.is_empty() {
                return Err(Error::from_reason(
                    "The first page must include column definitions.",
                ));
            }

            self.columns = page.columns;
            self.data = vec![Vec::new(); self.columns.len()];
        } else {
            self.validate_columns(&page.columns)?;
        }

        for row in page.rows {
            if row.len() != self.columns.len() {
                return Err(Error::from_reason(format!(
                    "Row width {} does not match column count {}.",
                    row.len(),
                    self.columns.len()
                )));
            }

            for (index, value) in row.into_iter().enumerate() {
                self.data[index].push(value);
            }
            self.row_count += 1;
        }

        Ok(())
    }

    fn validate_columns(&self, columns: &[ColumnDefinition]) -> Result<()> {
        if columns.is_empty() {
            return Ok(());
        }

        if columns.len() != self.columns.len() {
            return Err(Error::from_reason(format!(
                "Incoming page defines {} columns but the store has {}.",
                columns.len(),
                self.columns.len()
            )));
        }

        for (existing, incoming) in self.columns.iter().zip(columns.iter()) {
            if existing.name != incoming.name {
                return Err(Error::from_reason(format!(
                    "Column mismatch. Expected '{}', received '{}'.",
                    existing.name, incoming.name
                )));
            }
        }

        Ok(())
    }

    fn build_page_response(&self, offset: usize, limit: usize, indices: &[usize]) -> PageResponse {
        let safe_limit = limit;
        let start = offset.min(indices.len());
        let end = start.saturating_add(safe_limit).min(indices.len());
        let rows = indices[start..end]
            .iter()
            .map(|row_index| self.materialize_row(*row_index))
            .collect();

        PageResponse {
            columns: self.columns.clone(),
            rows,
            offset: start,
            limit: safe_limit,
            total_rows: self.row_count,
            visible_rows: indices.len(),
            finalized: self.finalized,
        }
    }
}

fn decode_payload<T>(payload: impl AsRef<[u8]>, label: &str) -> Result<T>
where
    T: serde::de::DeserializeOwned,
{
    rmp_serde::from_slice(payload.as_ref()).map_err(|error| {
        Error::from_reason(format!(
            "Failed to decode {label} from MessagePack: {error}"
        ))
    })
}

fn encode_payload_bytes<T>(value: &T) -> Result<Vec<u8>>
where
    T: Serialize,
{
    rmp_serde::to_vec_named(value).map_err(|error| {
        Error::from_reason(format!("Failed to encode response as MessagePack: {error}"))
    })
}

fn encode_payload<T>(value: &T) -> Result<Buffer>
where
    T: Serialize,
{
    Ok(encode_payload_bytes(value)?.into())
}

#[cfg(test)]
#[path = "result_store_tests.rs"]
mod tests;
