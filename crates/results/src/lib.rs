//! Host-independent columnar results, views, charts, and exports.
//! No Node, N-API, or transport dependencies. Hosts choose their own threading and encoding.
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
mod error;
pub mod types;
pub use error::{Error, Result};
pub use handle::DisposableStore;
use types::{
    ChartRequest, ColumnDefinition, ColumnProfileRequest, ColumnProfileResponse, FilterOperator,
    IngestPage, NullsPosition, PageResponse, SortDirection, ViewOptions,
};
mod chart;
mod export;
mod handle;
mod profile;
mod sort;
mod view;
#[derive(Default)]
pub struct ResultStoreCore {
    columns: Vec<ColumnDefinition>,
    data: Vec<Vec<Value>>,
    row_count: usize,
    finalized: bool,
    /// Most recently used first; see `VIEW_CACHE_ENTRIES`.
    view_cache: std::sync::Mutex<Vec<(String, Arc<Vec<usize>>)>>,
}

#[derive(Clone)]
struct PreparedFilter {
    numeric_strings: bool,
    column_index: usize,
    operator: FilterOperator,
    value: Option<Value>,
    in_values: Option<HashSet<Value>>,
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
    pub fn finalize(&mut self) {
        self.finalized = true;
    }
    pub fn is_finalized(&self) -> bool {
        self.finalized
    }
    pub fn row_count(&self) -> usize {
        self.row_count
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
        let indices = self.build_view_indices(options)?;
        Ok(self.build_page_response(offset, limit, &indices))
    }
    pub fn chart(&self, request: ChartRequest) -> Result<crate::types::ChartResponse> {
        self.chart_rows(request)
    }
    pub fn column_profile(&self, request: ColumnProfileRequest) -> Result<ColumnProfileResponse> {
        self.profile_column(request)
    }
}
impl ResultStoreCore {
    pub fn append_page(&mut self, page: IngestPage) -> Result<()> {
        if self.finalized {
            return Err(Error::from_reason(
                "ResultStore has already been finalized and cannot accept more rows.",
            ));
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
            self.data = vec![Vec::new(); self.columns.len()];
        } else {
            self.validate_columns(&page.columns)?;
        }

        *self
            .view_cache
            .get_mut()
            .map_err(|_| Error::from_reason("ResultStore view cache lock poisoned"))? = Vec::new();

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

#[cfg(test)]
mod tests;
