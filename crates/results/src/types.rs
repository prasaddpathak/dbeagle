use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::CellValue;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDefinition {
    pub name: String,
    #[serde(default, rename = "type")]
    pub column_type: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestPage<C = Value> {
    #[serde(default)]
    pub columns: Vec<ColumnDefinition>,
    #[serde(default = "Vec::new")]
    pub rows: Vec<Vec<C>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ColumnSelector {
    Index(usize),
    Name(String),
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    #[default]
    Asc,
    Desc,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NullsPosition {
    First,
    #[default]
    Last,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortCriterion {
    pub column: ColumnSelector,
    #[serde(default)]
    pub direction: SortDirection,
    #[serde(default)]
    pub nulls: NullsPosition,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterOperator {
    Eq,
    In,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
    StartsWith,
    EndsWith,
    Regex,
    IsNull,
    IsNotNull,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterCriterion {
    pub column: ColumnSelector,
    pub operator: FilterOperator,
    #[serde(default)]
    pub value: Option<Value>,
    /// For `In`: rows, in the order they arrived, whose cell in this column also counts as a listed
    /// value. This is how a value too long to send back is named.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub same_as: Vec<usize>,
    #[serde(default)]
    pub case_sensitive: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub query: String,
    #[serde(default)]
    pub columns: Vec<ColumnSelector>,
    #[serde(default)]
    pub case_sensitive: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewOptions {
    #[serde(default)]
    pub sort: Vec<SortCriterion>,
    #[serde(default)]
    pub filters: Vec<FilterCriterion>,
    #[serde(default)]
    pub search: Option<SearchQuery>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnProfileRequest {
    pub column: ColumnSelector,
    #[serde(default)]
    pub options: ViewOptions,
    #[serde(default = "default_profile_limit")]
    pub limit: usize,
    /// Return only the start of long values, with their size and a row that holds them.
    #[serde(default)]
    pub clip: bool,
}

fn default_profile_limit() -> usize {
    100
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnValueCount {
    pub value: Value,
    pub label: String,
    pub count: usize,
    /// Set if `value` and `label` are only the start of a longer value: its size, and for
    /// `FilterCriterion::same_as` a row that holds it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnProfileResponse {
    pub total_rows: usize,
    pub visible_rows: usize,
    pub column_index: usize,
    pub distinct_values: usize,
    pub truncated: bool,
    pub values: Vec<ColumnValueCount>,
    pub minimum: Option<Value>,
    pub maximum: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageResponse {
    pub columns: Vec<ColumnDefinition>,
    pub rows: Vec<Vec<Value>>,
    pub offset: usize,
    pub limit: usize,
    pub total_rows: usize,
    pub visible_rows: usize,
    pub finalized: bool,
}

/// A `PageResponse` whose text still lies in the store; it serializes the same.
#[derive(Debug, Serialize)]
#[serde(rename = "PageResponse", rename_all = "camelCase")]
pub struct PageView<'a> {
    pub columns: &'a [ColumnDefinition],
    pub rows: Vec<Vec<CellValue<'a>>>,
    pub offset: usize,
    pub limit: usize,
    pub total_rows: usize,
    pub visible_rows: usize,
    pub finalized: bool,
}

/// See `ResultStoreCore::bounded_page`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedPageView<'a> {
    pub columns: &'a [ColumnDefinition],
    pub rows: Vec<Vec<CellValue<'a>>>,
    /// Cells of `rows` that hold only the start of their value.
    pub clipped: Vec<ClippedCell>,
    /// Rows that were asked for and exist did not fit. They start after the last one here.
    pub more: bool,
    pub offset: usize,
    pub limit: usize,
    pub total_rows: usize,
    pub visible_rows: usize,
    pub finalized: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClippedCell {
    /// Index in the page.
    pub row: usize,
    pub column: usize,
    /// Length of the whole value as UTF-8.
    pub bytes: usize,
    /// The row in the order the rows arrived, whatever the view.
    pub source: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellText {
    pub text: String,
    pub bytes: usize,
    /// Where the next part starts, unless this was the last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<usize>,
}

/// What a result takes up as it is stored.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub memory_bytes: u64,
    pub disk_bytes: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChartType {
    Bar,
    Line,
    Pie,
    Scatter,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChartDataSource {
    Aggregated,
    Sampled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartRequest {
    pub chart_type: ChartType,
    pub x_column: ColumnSelector,
    #[serde(default)]
    pub y_column: Option<ColumnSelector>,
    #[serde(default)]
    pub options: ViewOptions,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartCategoryDatum {
    pub label: String,
    pub value: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartScatterDatum {
    pub x: f64,
    pub y: f64,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartResponse {
    pub chart_type: ChartType,
    pub total_rows: usize,
    pub visible_rows: usize,
    pub x_column_index: usize,
    pub y_column_index: Option<usize>,
    pub source: ChartDataSource,
    pub truncated: bool,
    #[serde(default)]
    pub categories: Vec<ChartCategoryDatum>,
    #[serde(default)]
    pub points: Vec<ChartScatterDatum>,
}
