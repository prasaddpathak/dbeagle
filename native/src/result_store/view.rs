use std::cmp::Ordering;

use napi::bindgen_prelude::Result;
use napi::Error;
use rayon::prelude::*;
use serde_json::Value;

use crate::types::{
    ColumnSelector, FilterCriterion, FilterOperator, NullsPosition, SearchQuery, SortCriterion,
    SortDirection, ViewOptions,
};

use super::{PreparedFilter, PreparedSearch, PreparedSort, ResultStoreCore};

impl ResultStoreCore {
    pub(super) fn build_view_indices(&self, options: &ViewOptions) -> Result<Vec<usize>> {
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
                .filter(|row_index| {
                    prepared_filters
                        .iter()
                        .all(|filter| self.matches_filter(*row_index, filter))
                })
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

    pub(super) fn resolve_column(&self, selector: &ColumnSelector) -> Result<usize> {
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

    pub(super) fn materialize_row(&self, row_index: usize) -> Vec<Value> {
        self.data
            .iter()
            .map(|column| column[row_index].clone())
            .collect::<Vec<_>>()
    }

    pub(super) fn get_cell_value(&self, column_index: usize, row_index: usize) -> &Value {
        &self.data[column_index][row_index]
    }

    fn prepare_filters(&self, filters: &[FilterCriterion]) -> Result<Vec<PreparedFilter>> {
        filters
            .iter()
            .map(|filter| {
                let regex = match filter.operator {
                    FilterOperator::Regex => {
                        let pattern =
                            filter
                                .value
                                .as_ref()
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    Error::from_reason(
                                        "Regex filters require a string pattern value.",
                                    )
                                })?;
                        Some(regex::Regex::new(pattern).map_err(|error| {
                            Error::from_reason(format!("Invalid regex '{pattern}': {error}"))
                        })?)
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
            query_for_match: normalize_text(&search.query, search.case_sensitive),
            case_sensitive: search.case_sensitive,
            columns,
        })
    }

    fn prepare_sort(&self, sort: &[SortCriterion]) -> Result<Vec<PreparedSort>> {
        sort.iter()
            .map(|criterion| {
                Ok(PreparedSort {
                    column_index: self.resolve_column(&criterion.column)?,
                    direction: criterion.direction,
                    nulls: criterion.nulls,
                })
            })
            .collect()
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
            FilterOperator::Gt => filter.value.as_ref().is_some_and(|expected| {
                compare_values(value, expected, NullsPosition::Last) == Ordering::Greater
            }),
            FilterOperator::Gte => filter.value.as_ref().is_some_and(|expected| {
                matches!(
                    compare_values(value, expected, NullsPosition::Last),
                    Ordering::Greater | Ordering::Equal
                )
            }),
            FilterOperator::Lt => filter.value.as_ref().is_some_and(|expected| {
                compare_values(value, expected, NullsPosition::Last) == Ordering::Less
            }),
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
}

fn normalize_text(value: &str, case_sensitive: bool) -> String {
    if case_sensitive {
        value.to_owned()
    } else {
        value.to_lowercase()
    }
}

fn contains_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
    normalize_text(&value_to_string(value), case_sensitive)
        .contains(&normalize_text(needle, case_sensitive))
}

fn starts_with_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
    normalize_text(&value_to_string(value), case_sensitive)
        .starts_with(&normalize_text(needle, case_sensitive))
}

fn ends_with_text(value: &Value, needle: &str, case_sensitive: bool) -> bool {
    normalize_text(&value_to_string(value), case_sensitive)
        .ends_with(&normalize_text(needle, case_sensitive))
}

fn values_equal(left: &Value, right: &Value, case_sensitive: bool) -> bool {
    if let (Some(left_number), Some(right_number)) = (value_to_f64(left), value_to_f64(right)) {
        return left_number == right_number;
    }

    if let (Some(left_text), Some(right_text)) = (left.as_str(), right.as_str()) {
        return normalize_text(left_text, case_sensitive)
            == normalize_text(right_text, case_sensitive);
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
        return left_number
            .partial_cmp(&right_number)
            .unwrap_or(Ordering::Equal);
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

pub(super) fn value_to_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        _ => None,
    }
}

pub(super) fn value_to_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(string) => string.clone(),
        Value::Array(_) | Value::Object(_) => value.to_string(),
    }
}
