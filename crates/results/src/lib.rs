//! Host-independent columnar results, views, charts, and exports.
//! No Node, N-API, or transport dependencies. Hosts choose their own threading and encoding.
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
mod error;
pub mod types;
pub use cell::CellValue;
pub use error::{Error, Result};
pub use handle::DisposableStore;
use types::{
    ChartRequest, ColumnDefinition, ColumnProfileRequest, ColumnProfileResponse, FilterOperator,
    IngestPage, NullsPosition, PageResponse, PageView, SortDirection, StorageUsage, ViewOptions,
};
mod arena;
mod cell;
mod chart;
mod column;
mod export;
mod handle;
mod long;
mod page;
mod profile;
mod sort;
pub mod storage;
mod view;
pub struct ResultStoreCore {
    storage: Arc<storage::Storage>,
    columns: Vec<ColumnDefinition>,
    data: column::Table,
    /// Why rows are missing, if storing them failed. Those before can be read, but no more are taken.
    failed: Option<Error>,
    finalized: bool,
    /// Most recently used first; see `VIEW_CACHE_ENTRIES`.
    view_cache: std::sync::Mutex<Vec<(String, Arc<Vec<usize>>)>>,
}

impl Default for ResultStoreCore {
    fn default() -> Self {
        Self::with_storage(storage::Storage::shared())
    }
}

#[derive(Clone)]
struct PreparedFilter {
    numeric_strings: bool,
    column_index: usize,
    operator: FilterOperator,
    value: Option<Value>,
    in_values: Option<HashSet<CellValue<'static>>>,
    same_as: Vec<usize>,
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
    numeric_strings: bool,
    column_index: usize,
    direction: SortDirection,
    nulls: NullsPosition,
}

impl ResultStoreCore {
    pub fn new() -> Self {
        Self::default()
    }
    /// A store that counts against `storage` instead of what the process shares.
    pub fn with_storage(storage: Arc<storage::Storage>) -> Self {
        Self {
            data: column::Table::new(0, storage.clone()),
            storage,
            columns: Vec::new(),
            failed: None,
            finalized: false,
            view_cache: std::sync::Mutex::default(),
        }
    }
    /// Ends the result. It can be read afterwards even if this fails.
    pub fn finalize(&mut self) -> Result<()> {
        if self.finalized {
            return Ok(());
        }
        self.finalized = true;
        if self.failed.is_some() {
            return Ok(());
        }
        self.data.seal()
    }
    pub fn usage(&self) -> StorageUsage {
        let (memory_bytes, disk_bytes) = self.data.usage();
        StorageUsage {
            memory_bytes,
            disk_bytes,
        }
    }
    pub fn is_finalized(&self) -> bool {
        self.finalized
    }
    pub fn row_count(&self) -> usize {
        self.data.rows()
    }
    pub fn count_rows(&self, options: &ViewOptions) -> Result<usize> {
        Ok(self.build_view_indices(options)?.len())
    }
    pub fn get_page(
        &self,
        offset: usize,
        limit: usize,
        options: &ViewOptions,
    ) -> Result<PageResponse> {
        let page = self.view_page(offset, limit, options)?;
        Ok(PageResponse {
            columns: page.columns.to_vec(),
            rows: page
                .rows
                .into_iter()
                .map(|row| row.into_iter().map(CellValue::into_value).collect())
                .collect(),
            offset: page.offset,
            limit: page.limit,
            total_rows: page.total_rows,
            visible_rows: page.visible_rows,
            finalized: page.finalized,
        })
    }
    /// `get_page` without copying the text out of the store, for a host that encodes it at once.
    pub fn view_page(
        &self,
        offset: usize,
        limit: usize,
        options: &ViewOptions,
    ) -> Result<PageView<'_>> {
        let indices = self.build_view_indices(options)?;
        Ok(self.build_page_view(offset, limit, &indices))
    }
    pub fn chart(&self, request: ChartRequest) -> Result<crate::types::ChartResponse> {
        self.chart_rows(request)
    }
    pub fn column_profile(&self, request: ColumnProfileRequest) -> Result<ColumnProfileResponse> {
        self.profile_column(request)
    }
}
impl ResultStoreCore {
    pub fn append_page<'a, C>(&mut self, page: IngestPage<C>) -> Result<()>
    where
        C: Into<CellValue<'a>>,
    {
        if self.finalized {
            return Err(Error::from_reason(
                "ResultStore has already been finalized and cannot accept more rows.",
            ));
        }

        if let Some(error) = &self.failed {
            return Err(error.clone());
        }

        let width = if self.columns.is_empty() {
            page.columns.len()
        } else {
            self.columns.len()
        };
        if let Some(row) = page.rows.iter().find(|row| row.len() != width) {
            return Err(Error::from_reason(format!(
                "Row width {} does not match column count {}.",
                row.len(),
                width
            )));
        }
        if self.columns.is_empty() {
            if page.columns.is_empty() {
                return Err(Error::from_reason(
                    "The first page must include column definitions.",
                ));
            }

            self.columns = page.columns;
            self.data = column::Table::new(self.columns.len(), self.storage.clone());
        } else {
            self.validate_columns(&page.columns)?;
        }

        *self
            .view_cache
            .get_mut()
            .map_err(|_| Error::from_reason("ResultStore view cache lock poisoned"))? = Vec::new();

        for row in page.rows {
            if let Err(error) = self.data.push_row(row.into_iter().map(Into::into)) {
                self.failed = Some(error.clone());
                return Err(error);
            }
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

    fn build_page_view(&self, offset: usize, limit: usize, indices: &[usize]) -> PageView<'_> {
        let start = offset.min(indices.len());
        let end = start.saturating_add(limit).min(indices.len());
        let rows = indices[start..end]
            .iter()
            .map(|row_index| self.row_cells(*row_index))
            .collect();

        PageView {
            columns: &self.columns,
            rows,
            offset: start,
            limit,
            total_rows: self.row_count(),
            visible_rows: indices.len(),
            finalized: self.finalized,
        }
    }
}

#[cfg(test)]
mod tests;
