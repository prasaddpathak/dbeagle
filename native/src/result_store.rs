use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::File;
use std::io::BufWriter;
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use napi::bindgen_prelude::{Buffer, Result};
use napi::Error;
#[cfg(feature = "node-api")]
use napi_derive::napi;
use rayon::prelude::*;
use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Number, Value};

use crate::types::{
  AggregateDefinition, AggregateFunction, AggregateRequest, AggregateResponse, AggregateValue,
  ChartCategoryDatum, ChartDataSource, ChartRequest, ChartResponse, ChartScatterDatum, ChartType,
  ColumnDefinition, ColumnSelector, FilterCriterion, FilterOperator, IngestPage, NullsPosition,
  PageResponse, SearchMatch, SearchMatchCell, SearchQuery, SearchResponse, SortCriterion,
  SortDirection, ViewOptions,
};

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
  query: String,
  query_for_match: String,
  case_sensitive: bool,
  limit: Option<usize>,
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

  fn search_impl(&self, payload: Buffer) -> Result<Buffer> {
    let query: SearchQuery = decode_payload(payload, "search payload")?;
    let store = self.read_store()?;
    let response = store.search_rows(query)?;
    encode_payload(&response)
  }

  fn aggregate_impl(&self, payload: Buffer) -> Result<Buffer> {
    let request: AggregateRequest = decode_payload(payload, "aggregate payload")?;
    let store = self.read_store()?;
    let response = store.aggregate_rows(request)?;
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
  pub fn search(&self, payload: Buffer) -> Result<Buffer> {
    self.search_impl(payload)
  }

  #[napi]
  pub fn aggregate(&self, payload: Buffer) -> Result<Buffer> {
    self.aggregate_impl(payload)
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
    self
      .inner
      .read()
      .map_err(|error| Error::from_reason(format!("ResultStore lock poisoned: {error}")))
  }

  fn write_store(&self) -> Result<RwLockWriteGuard<'_, ResultStoreCore>> {
    self
      .inner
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

  fn build_view_indices(&self, options: &ViewOptions) -> Result<Vec<usize>> {
    let prepared_filters = self.prepare_filters(&options.filters)?;
    let prepared_search = options
      .search
      .as_ref()
      .map(|search| self.prepare_search(search))
      .transpose()?;
    let prepared_sort = self.prepare_sort(&options.sort)?;

    let mut indices: Vec<usize> = (0..self.row_count).collect();

    if !prepared_filters.is_empty() {
      indices = indices
        .into_par_iter()
        .filter(|row_index| prepared_filters.iter().all(|filter| self.matches_filter(*row_index, filter)))
        .collect();
    }

    if let Some(search) = prepared_search.as_ref() {
      indices = indices
        .into_par_iter()
        .filter(|row_index| self.row_matches_search(*row_index, search))
        .collect();
    }

    if !prepared_sort.is_empty() {
      indices.par_sort_by(|left, right| self.compare_rows(*left, *right, &prepared_sort));
    }

    Ok(indices)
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

  fn search_rows(&self, query: SearchQuery) -> Result<SearchResponse> {
    let prepared_search = self.prepare_search(&query)?;
    let matching_indices: Vec<usize> = (0..self.row_count)
      .into_par_iter()
      .filter(|row_index| self.row_matches_search(*row_index, &prepared_search))
      .collect();

    let limited_indices: Vec<usize> = prepared_search
      .limit
      .map(|limit| matching_indices.iter().take(limit).copied().collect())
      .unwrap_or_else(|| matching_indices.clone());

    let matches = limited_indices
      .into_iter()
      .map(|row_index| SearchMatch {
        row_index,
        cells: self.collect_search_cells(row_index, &prepared_search),
      })
      .collect();

    Ok(SearchResponse {
      query: prepared_search.query,
      total_matches: matching_indices.len(),
      matches,
    })
  }

  fn aggregate_rows(&self, request: AggregateRequest) -> Result<AggregateResponse> {
    let indices = self.build_view_indices(&request.options)?;
    let values = request
      .aggregates
      .into_iter()
      .map(|aggregate| self.compute_aggregate(&aggregate, &indices))
      .collect::<Result<Vec<_>>>()?;

    Ok(AggregateResponse {
      total_rows: self.row_count,
      visible_rows: indices.len(),
      values,
    })
  }

  fn chart_rows(&self, request: ChartRequest) -> Result<ChartResponse> {
    let indices = self.build_view_indices(&request.options)?;
    let x_column_index = self.resolve_column(&request.x_column)?;
    let chart_limit = request.limit.unwrap_or(48).max(1);

    match request.chart_type {
      ChartType::Scatter => {
        let y_column_index = request
          .y_column
          .as_ref()
          .ok_or_else(|| Error::from_reason("scatter charts require a Y column."))?;
        let y_column_index = self.resolve_column(y_column_index)?;
        let points = indices
          .iter()
          .filter_map(|row_index| {
            let x = value_to_f64(self.get_cell_value(x_column_index, *row_index))?;
            let y = value_to_f64(self.get_cell_value(y_column_index, *row_index))?;
            Some(ChartScatterDatum {
              x,
              y,
              label: format!("{x}, {y}"),
            })
          })
          .collect::<Vec<_>>();
        let truncated = points.len() > chart_limit;

        Ok(ChartResponse {
          chart_type: request.chart_type,
          total_rows: self.row_count,
          visible_rows: indices.len(),
          x_column_index,
          y_column_index: Some(y_column_index),
          source: ChartDataSource::Sampled,
          truncated,
          categories: Vec::new(),
          points: sample_evenly(points, chart_limit),
        })
      }
      ChartType::Bar | ChartType::Line | ChartType::Pie => {
        let y_column_index = request
          .y_column
          .as_ref()
          .ok_or_else(|| Error::from_reason("bar, line, and pie charts require a Y column."))?;
        let y_column_index = self.resolve_column(y_column_index)?;
        let mut group_order: Vec<ChartCategoryDatum> = Vec::new();
        let mut group_index_by_label: HashMap<String, usize> = HashMap::new();

        for row_index in &indices {
          let Some(y_value) = value_to_f64(self.get_cell_value(y_column_index, *row_index)) else {
            continue;
          };

          let label = value_to_chart_label(self.get_cell_value(x_column_index, *row_index));
          if let Some(existing_index) = group_index_by_label.get(&label) {
            group_order[*existing_index].value += y_value;
            continue;
          }

          group_index_by_label.insert(label.clone(), group_order.len());
          group_order.push(ChartCategoryDatum {
            label,
            value: y_value,
          });
        }

        let truncated = group_order.len() > chart_limit;
        let categories = match request.chart_type {
          ChartType::Line => sample_evenly(group_order, chart_limit),
          ChartType::Bar | ChartType::Pie => {
            let mut by_value = group_order;
            by_value.sort_by(|left, right| {
              right
                .value
                .partial_cmp(&left.value)
                .unwrap_or(Ordering::Equal)
                .then_with(|| left.label.cmp(&right.label))
            });
            by_value.truncate(chart_limit);
            by_value
          }
          ChartType::Scatter => unreachable!(),
        };

        Ok(ChartResponse {
          chart_type: request.chart_type,
          total_rows: self.row_count,
          visible_rows: indices.len(),
          x_column_index,
          y_column_index: Some(y_column_index),
          source: ChartDataSource::Aggregated,
          truncated,
          categories,
          points: Vec::new(),
        })
      }
    }
  }

  fn compute_aggregate(
    &self,
    aggregate: &AggregateDefinition,
    indices: &[usize],
  ) -> Result<AggregateValue> {
    let column_index = aggregate
      .column
      .as_ref()
      .map(|selector| self.resolve_column(selector))
      .transpose()?;
    let alias = aggregate.alias.clone().unwrap_or_else(|| default_aggregate_alias(aggregate));

    let value = match aggregate.kind {
      AggregateFunction::Count => {
        if let Some(column_index) = column_index {
          let count = indices
            .iter()
            .filter(|row_index| !self.get_cell_value(column_index, **row_index).is_null())
            .count();
          Value::Number(Number::from(count as u64))
        } else {
          Value::Number(Number::from(indices.len() as u64))
        }
      }
      AggregateFunction::Sum => {
        let column_index = column_index.ok_or_else(|| {
          Error::from_reason("sum aggregate requires a column.")
        })?;
        let sum = indices
          .par_iter()
          .filter_map(|row_index| value_to_f64(self.get_cell_value(column_index, *row_index)))
          .sum::<f64>();
        number_or_null(sum)
      }
      AggregateFunction::Avg => {
        let column_index = column_index.ok_or_else(|| {
          Error::from_reason("avg aggregate requires a column.")
        })?;
        let numeric_values: Vec<f64> = indices
          .par_iter()
          .filter_map(|row_index| value_to_f64(self.get_cell_value(column_index, *row_index)))
          .collect();
        if numeric_values.is_empty() {
          Value::Null
        } else {
          number_or_null(numeric_values.iter().sum::<f64>() / numeric_values.len() as f64)
        }
      }
      AggregateFunction::Min => {
        let column_index = column_index.ok_or_else(|| {
          Error::from_reason("min aggregate requires a column.")
        })?;
        indices
          .iter()
          .filter_map(|row_index| {
            let value = self.get_cell_value(column_index, *row_index);
            (!value.is_null()).then_some(value.clone())
          })
          .min_by(|left, right| compare_values(left, right, NullsPosition::Last))
          .unwrap_or(Value::Null)
      }
      AggregateFunction::Max => {
        let column_index = column_index.ok_or_else(|| {
          Error::from_reason("max aggregate requires a column.")
        })?;
        indices
          .iter()
          .filter_map(|row_index| {
            let value = self.get_cell_value(column_index, *row_index);
            (!value.is_null()).then_some(value.clone())
          })
          .max_by(|left, right| compare_values(left, right, NullsPosition::Last))
          .unwrap_or(Value::Null)
      }
    };

    Ok(AggregateValue {
      alias,
      kind: aggregate.kind,
      column_index,
      value,
    })
  }

  fn export_csv(&self, path: &str, options: &ViewOptions) -> Result<usize> {
    let indices = self.build_view_indices(options)?;
    let file = File::create(path)
      .map_err(|error| Error::from_reason(format!("Failed to create CSV file '{path}': {error}")))?;
    let writer = BufWriter::new(file);
    let mut csv_writer = csv::Writer::from_writer(writer);

    csv_writer
      .write_record(self.columns.iter().map(|column| column.name.as_str()))
      .map_err(|error| Error::from_reason(format!("Failed to write CSV header: {error}")))?;

    for row_index in &indices {
      let record = self
        .materialize_row(*row_index)
        .into_iter()
        .map(|value| value_to_string(&value))
        .collect::<Vec<_>>();
      csv_writer
        .write_record(record)
        .map_err(|error| Error::from_reason(format!("Failed to write CSV row: {error}")))?;
    }

    csv_writer
      .flush()
      .map_err(|error| Error::from_reason(format!("Failed to flush CSV writer: {error}")))?;
    Ok(indices.len())
  }

  fn export_json(&self, path: &str, options: &ViewOptions) -> Result<usize> {
    let indices = self.build_view_indices(options)?;
    let file = File::create(path)
      .map_err(|error| Error::from_reason(format!("Failed to create JSON file '{path}': {error}")))?;
    let writer = BufWriter::new(file);
    let rows = indices
      .iter()
      .map(|row_index| {
        let mut object = Map::with_capacity(self.columns.len());
        for (column_index, column) in self.columns.iter().enumerate() {
          object.insert(
            column.name.clone(),
            self.get_cell_value(column_index, *row_index).clone(),
          );
        }
        Value::Object(object)
      })
      .collect::<Vec<_>>();

    serde_json::to_writer(writer, &rows)
      .map_err(|error| Error::from_reason(format!("Failed to write JSON export: {error}")))?;
    Ok(indices.len())
  }

  fn resolve_column(&self, selector: &ColumnSelector) -> Result<usize> {
    match selector {
      ColumnSelector::Index(index) => {
        if *index >= self.columns.len() {
          Err(Error::from_reason(format!(
            "Column index {index} is out of range for {} columns.",
            self.columns.len()
          )))
        } else {
          Ok(*index)
        }
      }
      ColumnSelector::Name(name) => self
        .columns
        .iter()
        .position(|column| column.name == *name)
        .ok_or_else(|| Error::from_reason(format!("Unknown column '{name}'."))),
    }
  }

  fn prepare_filters(&self, filters: &[FilterCriterion]) -> Result<Vec<PreparedFilter>> {
    filters
      .iter()
      .map(|filter| {
        let regex = match filter.operator {
          FilterOperator::Regex => {
            let pattern = filter.value.as_ref().and_then(Value::as_str).ok_or_else(|| {
              Error::from_reason("Regex filters require a string pattern value.")
            })?;
            Some(
              Regex::new(pattern)
                .map_err(|error| Error::from_reason(format!("Invalid regex '{pattern}': {error}")))?,
            )
          }
          _ => None,
        };

        Ok(PreparedFilter {
          column_index: self.resolve_column(&filter.column)?,
          operator: filter.operator,
          value: filter.value.clone(),
          regex,
          case_sensitive: filter.case_sensitive,
        })
      })
      .collect()
  }

  fn prepare_search(&self, search: &SearchQuery) -> Result<PreparedSearch> {
    let columns = if search.columns.is_empty() {
      (0..self.columns.len()).collect()
    } else {
      search
        .columns
        .iter()
        .map(|selector| self.resolve_column(selector))
        .collect::<Result<Vec<_>>>()?
    };

    Ok(PreparedSearch {
      query: search.query.clone(),
      query_for_match: normalize_text(&search.query, search.case_sensitive),
      case_sensitive: search.case_sensitive,
      limit: search.limit,
      columns,
    })
  }

  fn prepare_sort(&self, sort: &[SortCriterion]) -> Result<Vec<PreparedSort>> {
    sort
      .iter()
      .map(|criterion| {
        Ok(PreparedSort {
          column_index: self.resolve_column(&criterion.column)?,
          direction: criterion.direction,
          nulls: criterion.nulls,
        })
      })
      .collect()
  }

  fn materialize_row(&self, row_index: usize) -> Vec<Value> {
    self
      .data
      .iter()
      .map(|column| column[row_index].clone())
      .collect::<Vec<_>>()
  }

  fn get_cell_value(&self, column_index: usize, row_index: usize) -> &Value {
    &self.data[column_index][row_index]
  }

  fn matches_filter(&self, row_index: usize, filter: &PreparedFilter) -> bool {
    let value = self.get_cell_value(filter.column_index, row_index);

    match filter.operator {
      FilterOperator::Eq => filter
        .value
        .as_ref()
        .is_some_and(|expected| values_equal(value, expected, filter.case_sensitive)),
      FilterOperator::Neq => filter
        .value
        .as_ref()
        .is_some_and(|expected| !values_equal(value, expected, filter.case_sensitive)),
      FilterOperator::Gt => filter
        .value
        .as_ref()
        .is_some_and(|expected| compare_values(value, expected, NullsPosition::Last) == Ordering::Greater),
      FilterOperator::Gte => filter.value.as_ref().is_some_and(|expected| {
        matches!(
          compare_values(value, expected, NullsPosition::Last),
          Ordering::Greater | Ordering::Equal
        )
      }),
      FilterOperator::Lt => filter
        .value
        .as_ref()
        .is_some_and(|expected| compare_values(value, expected, NullsPosition::Last) == Ordering::Less),
      FilterOperator::Lte => filter.value.as_ref().is_some_and(|expected| {
        matches!(
          compare_values(value, expected, NullsPosition::Last),
          Ordering::Less | Ordering::Equal
        )
      }),
      FilterOperator::Contains => filter
        .value
        .as_ref()
        .and_then(Value::as_str)
        .is_some_and(|needle| contains_text(value, needle, filter.case_sensitive)),
      FilterOperator::StartsWith => filter
        .value
        .as_ref()
        .and_then(Value::as_str)
        .is_some_and(|needle| starts_with_text(value, needle, filter.case_sensitive)),
      FilterOperator::EndsWith => filter
        .value
        .as_ref()
        .and_then(Value::as_str)
        .is_some_and(|needle| ends_with_text(value, needle, filter.case_sensitive)),
      FilterOperator::Regex => filter
        .regex
        .as_ref()
        .is_some_and(|regex| regex.is_match(&value_to_string(value))),
      FilterOperator::IsNull => value.is_null(),
      FilterOperator::IsNotNull => !value.is_null(),
    }
  }

  fn row_matches_search(&self, row_index: usize, search: &PreparedSearch) -> bool {
    search.columns.iter().any(|column_index| {
      let value = self.get_cell_value(*column_index, row_index);
      let haystack = normalize_text(&value_to_string(value), search.case_sensitive);
      haystack.contains(&search.query_for_match)
    })
  }

  fn compare_rows(&self, left: usize, right: usize, sort: &[PreparedSort]) -> Ordering {
    for criterion in sort {
      let left_value = self.get_cell_value(criterion.column_index, left);
      let right_value = self.get_cell_value(criterion.column_index, right);
      let ordering = compare_values(left_value, right_value, criterion.nulls);
      if ordering != Ordering::Equal {
        return match criterion.direction {
          SortDirection::Asc => ordering,
          SortDirection::Desc => ordering.reverse(),
        };
      }
    }

    left.cmp(&right)
  }

  fn collect_search_cells(&self, row_index: usize, search: &PreparedSearch) -> Vec<SearchMatchCell> {
    search
      .columns
      .iter()
      .filter_map(|column_index| {
        let value = self.get_cell_value(*column_index, row_index);
        let haystack = normalize_text(&value_to_string(value), search.case_sensitive);
        haystack.contains(&search.query_for_match).then(|| SearchMatchCell {
          column_index: *column_index,
          column_name: self.columns[*column_index].name.clone(),
          value: value.clone(),
        })
      })
      .collect()
  }
}

fn decode_payload<T>(payload: impl AsRef<[u8]>, label: &str) -> Result<T>
where
  T: serde::de::DeserializeOwned,
{
  rmp_serde::from_slice(payload.as_ref()).map_err(|error| {
    Error::from_reason(format!("Failed to decode {label} from MessagePack: {error}"))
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

fn normalize_text(value: &str, case_sensitive: bool) -> String {
  if case_sensitive {
    value.to_owned()
  } else {
    value.to_lowercase()
  }
}

fn contains_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
  normalize_text(&value_to_string(value), case_sensitive).contains(&normalize_text(needle, case_sensitive))
}

fn starts_with_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
  normalize_text(&value_to_string(value), case_sensitive).starts_with(&normalize_text(needle, case_sensitive))
}

fn ends_with_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
  normalize_text(&value_to_string(value), case_sensitive).ends_with(&normalize_text(needle, case_sensitive))
}

fn values_equal(left: &Value, right: &Value, case_sensitive: bool) -> bool {
  if let (Some(left_number), Some(right_number)) = (value_to_f64(left), value_to_f64(right)) {
    return left_number == right_number;
  }

  if let (Some(left_text), Some(right_text)) = (left.as_str(), right.as_str()) {
    return normalize_text(left_text, case_sensitive) == normalize_text(right_text, case_sensitive);
  }

  left == right
}

fn compare_values(left: &Value, right: &Value, nulls: NullsPosition) -> Ordering {
  match (left.is_null(), right.is_null()) {
    (true, true) => return Ordering::Equal,
    (true, false) => {
      return match nulls {
        NullsPosition::First => Ordering::Less,
        NullsPosition::Last => Ordering::Greater,
      }
    }
    (false, true) => {
      return match nulls {
        NullsPosition::First => Ordering::Greater,
        NullsPosition::Last => Ordering::Less,
      }
    }
    (false, false) => {}
  }

  if let (Some(left_number), Some(right_number)) = (value_to_f64(left), value_to_f64(right)) {
    return left_number.partial_cmp(&right_number).unwrap_or(Ordering::Equal);
  }

  if let (Some(left_text), Some(right_text)) = (left.as_str(), right.as_str()) {
    return left_text.cmp(right_text);
  }

  if let (Some(left_bool), Some(right_bool)) = (left.as_bool(), right.as_bool()) {
    return left_bool.cmp(&right_bool);
  }

  value_kind_rank(left)
    .cmp(&value_kind_rank(right))
    .then_with(|| value_to_string(left).cmp(&value_to_string(right)))
}

fn value_kind_rank(value: &Value) -> u8 {
  match value {
    Value::Null => 0,
    Value::Bool(_) => 1,
    Value::Number(_) => 2,
    Value::String(_) => 3,
    Value::Array(_) => 4,
    Value::Object(_) => 5,
  }
}

fn value_to_f64(value: &Value) -> Option<f64> {
  match value {
    Value::Number(number) => number.as_f64(),
    _ => None,
  }
}

fn value_to_string(value: &Value) -> String {
  match value {
    Value::Null => String::new(),
    Value::Bool(boolean) => boolean.to_string(),
    Value::Number(number) => number.to_string(),
    Value::String(string) => string.clone(),
    Value::Array(_) | Value::Object(_) => value.to_string(),
  }
}

fn value_to_chart_label(value: &Value) -> String {
  match value {
    Value::Null => "NULL".to_string(),
    _ => value_to_string(value),
  }
}

fn number_or_null(value: f64) -> Value {
  Number::from_f64(value).map(Value::Number).unwrap_or(Value::Null)
}

fn sample_evenly<T>(values: Vec<T>, limit: usize) -> Vec<T> {
  if values.len() <= limit {
    return values;
  }

  if limit <= 1 {
    return values.into_iter().take(1).collect();
  }

  let last_index = values.len() - 1;
  let denominator = (limit - 1) as u128;
  let last_index_u128 = last_index as u128;
  let mut selected_indices = (0..limit)
    .map(|index| {
      let numerator = (index as u128 * last_index_u128 * 2) + denominator;
      ((numerator / (denominator * 2)) as usize).min(last_index)
    })
    .collect::<Vec<_>>();
  selected_indices.dedup();

  let values = values.into_iter().enumerate();
  let mut next_selected = selected_indices.into_iter();
  let mut target = next_selected.next();
  let mut sampled = Vec::with_capacity(limit);

  for (index, value) in values {
    if Some(index) == target {
      sampled.push(value);
      target = next_selected.next();
      if target.is_none() {
        break;
      }
    }
  }

  sampled
}

fn default_aggregate_alias(aggregate: &AggregateDefinition) -> String {
  let kind = match aggregate.kind {
    AggregateFunction::Count => "count",
    AggregateFunction::Sum => "sum",
    AggregateFunction::Avg => "avg",
    AggregateFunction::Min => "min",
    AggregateFunction::Max => "max",
  };

  match aggregate.column.as_ref() {
    Some(ColumnSelector::Name(name)) => format!("{kind}_{name}"),
    Some(ColumnSelector::Index(index)) => format!("{kind}_{index}"),
    None => kind.to_owned(),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::types::{
    AggregateDefinition, AggregateFunction, AggregateRequest, ChartRequest, ChartType,
    ColumnDefinition, FilterCriterion, FilterOperator, IngestPage, SearchQuery, SortCriterion,
    SortDirection, ViewOptions,
  };
  use serde_json::json;

  fn build_store() -> ResultStoreCore {
    let mut store = ResultStoreCore::default();
    store
      .append_page(IngestPage {
        columns: vec![
          ColumnDefinition {
            name: "id".to_string(),
            column_type: Some("bigint".to_string()),
          },
          ColumnDefinition {
            name: "name".to_string(),
            column_type: Some("varchar".to_string()),
          },
          ColumnDefinition {
            name: "score".to_string(),
            column_type: Some("double".to_string()),
          },
        ],
        rows: vec![
          vec![json!(2), json!("Bob"), json!(7.2)],
          vec![json!(1), json!("Alice"), json!(9.4)],
          vec![json!(3), json!("Carla"), Value::Null],
        ],
      })
      .expect("seed page should append");
    store
  }

  #[test]
  fn builds_pages_from_columnar_storage() {
    let store = build_store();
    let response = store.build_page_response(0, 2, &[0, 1, 2]);

    assert_eq!(response.columns.len(), 3);
    assert_eq!(response.rows.len(), 2);
    assert_eq!(response.rows[0][1], json!("Bob"));
    assert_eq!(response.total_rows, 3);
    assert_eq!(response.visible_rows, 3);
  }

  #[test]
  fn filters_and_sorts_rows() {
    let store = build_store();
    let options = ViewOptions {
      filters: vec![FilterCriterion {
        column: ColumnSelector::Name("name".to_string()),
        operator: FilterOperator::Contains,
        value: Some(json!("a")),
        case_sensitive: false,
      }],
      sort: vec![SortCriterion {
        column: ColumnSelector::Name("id".to_string()),
        direction: SortDirection::Asc,
        nulls: NullsPosition::Last,
      }],
      search: None,
    };

    let indices = store.build_view_indices(&options).expect("view indices");
    let rows = indices
      .iter()
      .map(|row_index| store.materialize_row(*row_index))
      .collect::<Vec<_>>();

    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0][1], json!("Alice"));
    assert_eq!(rows[1][1], json!("Carla"));
  }

  #[test]
  fn searches_across_columns() {
    let store = build_store();
    let response = store
      .search_rows(SearchQuery {
        query: "bo".to_string(),
        columns: vec![],
        case_sensitive: false,
        limit: Some(5),
      })
      .expect("search response");

    assert_eq!(response.total_matches, 1);
    assert_eq!(response.matches[0].cells[0].column_name, "name");
  }

  #[test]
  fn aggregates_numeric_columns() {
    let store = build_store();
    let response = store
      .aggregate_rows(AggregateRequest {
        aggregates: vec![
          AggregateDefinition {
            kind: AggregateFunction::Count,
            column: None,
            alias: Some("rows".to_string()),
          },
          AggregateDefinition {
            kind: AggregateFunction::Avg,
            column: Some(ColumnSelector::Name("score".to_string())),
            alias: Some("avg_score".to_string()),
          },
        ],
        options: ViewOptions::default(),
      })
      .expect("aggregate response");

    assert_eq!(response.values[0].value, json!(3));
    let average = response.values[1].value.as_f64().expect("numeric average");
    assert!((average - 8.3).abs() < f64::EPSILON);
  }

  #[test]
  fn builds_aggregated_chart_categories() {
    let store = build_store();
    let response = store
      .chart_rows(ChartRequest {
        chart_type: ChartType::Bar,
        x_column: ColumnSelector::Name("name".to_string()),
        y_column: Some(ColumnSelector::Name("score".to_string())),
        options: ViewOptions::default(),
        limit: Some(10),
      })
      .expect("chart response");

    assert_eq!(response.categories.len(), 2);
    assert_eq!(response.categories[0].label, "Alice");
    assert!((response.categories[0].value - 9.4).abs() < f64::EPSILON);
  }

  #[test]
  fn samples_scatter_chart_points() {
    let mut store = ResultStoreCore::default();
    store
      .append_page(IngestPage {
        columns: vec![
          ColumnDefinition {
            name: "x".to_string(),
            column_type: Some("double".to_string()),
          },
          ColumnDefinition {
            name: "y".to_string(),
            column_type: Some("double".to_string()),
          },
        ],
        rows: (0..8)
          .map(|value| vec![json!(value), json!(value * 2)])
          .collect(),
      })
      .expect("seed page should append");

    let response = store
      .chart_rows(ChartRequest {
        chart_type: ChartType::Scatter,
        x_column: ColumnSelector::Name("x".to_string()),
        y_column: Some(ColumnSelector::Name("y".to_string())),
        options: ViewOptions::default(),
        limit: Some(4),
      })
      .expect("chart response");

    assert_eq!(response.points.len(), 4);
    assert!(response.truncated);
    assert_eq!(response.points[0].x, 0.0);
    assert_eq!(response.points[3].y, 14.0);
  }
}
