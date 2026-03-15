use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDefinition {
  pub name: String,
  #[serde(default, rename = "type")]
  pub column_type: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestPage {
  #[serde(default)]
  pub columns: Vec<ColumnDefinition>,
  #[serde(default)]
  pub rows: Vec<Vec<Value>>,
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
  #[serde(default)]
  pub limit: Option<usize>,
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
pub struct PageResponse {
  pub columns: Vec<ColumnDefinition>,
  pub rows: Vec<Vec<Value>>,
  pub offset: usize,
  pub limit: usize,
  pub total_rows: usize,
  pub visible_rows: usize,
  pub finalized: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatchCell {
  pub column_index: usize,
  pub column_name: String,
  pub value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
  pub row_index: usize,
  pub cells: Vec<SearchMatchCell>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
  pub query: String,
  pub total_matches: usize,
  pub matches: Vec<SearchMatch>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AggregateFunction {
  Count,
  Sum,
  Avg,
  Min,
  Max,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateDefinition {
  pub kind: AggregateFunction,
  #[serde(default)]
  pub column: Option<ColumnSelector>,
  #[serde(default)]
  pub alias: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateRequest {
  pub aggregates: Vec<AggregateDefinition>,
  #[serde(default)]
  pub options: ViewOptions,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateValue {
  pub alias: String,
  pub kind: AggregateFunction,
  pub column_index: Option<usize>,
  pub value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateResponse {
  pub total_rows: usize,
  pub visible_rows: usize,
  pub values: Vec<AggregateValue>,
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
