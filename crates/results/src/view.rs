use std::borrow::Cow;
use std::cmp::Ordering;

use crate::{CellValue, Error, Result};
use rayon::prelude::*;
use serde_json::Value;

use crate::types::{
    ColumnSelector, FilterCriterion, FilterOperator, NullsPosition, SearchQuery, SortCriterion,
    SortDirection, ViewOptions,
};

use super::{PreparedFilter, PreparedSearch, PreparedSort, ResultStoreCore};

// Enough for two sorts, the unsorted view a column profile needs, and one more.
const VIEW_CACHE_ENTRIES: usize = 4;
// Cached row indices per store: three views of a million rows, or four up to
// 786k rows. The newest view is kept whatever its size, so paging never recomputes.
const VIEW_CACHE_BYTES: usize = 24 << 20;

type CachedView = (String, std::sync::Arc<Vec<usize>>);

/// Puts a view first, then drops the oldest ones beyond either bound.
fn remember_view(cache: &mut Vec<CachedView>, view: CachedView, max_bytes: usize) {
    // Two readers can miss on the same view at once; keep one copy.
    cache.retain(|(key, _)| *key != view.0);
    cache.insert(0, view);
    let mut bytes = 0usize;
    let within_budget = cache
        .iter()
        .take_while(|(_, indices)| {
            bytes = bytes.saturating_add(indices.capacity() * std::mem::size_of::<usize>());
            bytes <= max_bytes
        })
        .count();
    cache.truncate(within_budget.clamp(1, VIEW_CACHE_ENTRIES));
}

impl ResultStoreCore {
    pub(super) fn build_view_indices(
        &self,
        options: &ViewOptions,
    ) -> Result<std::sync::Arc<Vec<usize>>> {
        let key = serde_json::to_string(options)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        let poisoned = || Error::from_reason("ResultStore view cache lock poisoned");
        {
            let mut cache = self.view_cache.lock().map_err(|_| poisoned())?;
            if let Some(position) = cache.iter().position(|(cached_key, _)| cached_key == &key) {
                let entry = cache.remove(position);
                let indices = entry.1.clone();
                cache.insert(0, entry);
                return Ok(indices);
            }
        }
        let indices = std::sync::Arc::new(self.compute_view_indices(options)?);
        let mut cache = self.view_cache.lock().map_err(|_| poisoned())?;
        remember_view(&mut cache, (key, indices.clone()), VIEW_CACHE_BYTES);
        Ok(indices)
    }

    fn compute_view_indices(&self, options: &ViewOptions) -> Result<Vec<usize>> {
        let prepared_filters = self.prepare_filters(&options.filters)?;
        let prepared_search = options
            .search
            .as_ref()
            .map(|search| self.prepare_search(search))
            .transpose()?;
        let prepared_sort = self.prepare_sort(&options.sort)?;

        let mut indices: Vec<usize> = (0..self.row_count()).collect();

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
            self.sort_indices(&mut indices, &prepared_sort);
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

    pub(super) fn row_cells(&self, row_index: usize) -> Vec<CellValue<'_>> {
        (0..self.data.width())
            .map(|column| self.data.get(column, row_index))
            .collect()
    }

    pub(super) fn get_cell_value(&self, column_index: usize, row_index: usize) -> CellValue<'_> {
        self.data.get(column_index, row_index)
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

                let column_index = self.resolve_column(&filter.column)?;
                let numeric_strings = self.compares_as_number(column_index);
                let in_values = if matches!(filter.operator, FilterOperator::In)
                    && filter.case_sensitive
                    && !numeric_strings
                {
                    filter
                        .value
                        .as_ref()
                        .and_then(Value::as_array)
                        .map(|values| values.iter().cloned().map(CellValue::from).collect())
                } else {
                    None
                };
                Ok(PreparedFilter {
                    column_index,
                    numeric_strings,
                    operator: filter.operator,
                    value: filter.value.clone(),
                    same_as: self.existing_rows(&filter.same_as)?,
                    in_values,
                    regex,
                    case_sensitive: filter.case_sensitive,
                })
            })
            .collect()
    }

    fn existing_rows(&self, rows: &[usize]) -> Result<Vec<usize>> {
        if rows.iter().any(|&row| row >= self.row_count()) {
            return Err(Error::from_reason(
                "A filter names a row that does not exist.",
            ));
        }
        Ok(rows.to_vec())
    }

    /// Whether two cells of a column hold the same value. Long ones are compared without unpacking them.
    fn same_cell(&self, column: usize, left: usize, right: usize) -> bool {
        match (self.data.long(column, left), self.data.long(column, right)) {
            (Some(left), Some(right)) => left == right,
            (None, None) => self.data.get(column, left) == self.data.get(column, right),
            _ => false,
        }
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
            query_for_match: normalize_text(&search.query, search.case_sensitive).into_owned(),
            case_sensitive: search.case_sensitive,
            columns,
        })
    }

    fn prepare_sort(&self, sort: &[SortCriterion]) -> Result<Vec<PreparedSort>> {
        sort.iter()
            .map(|criterion| {
                let column_index = self.resolve_column(&criterion.column)?;
                Ok(PreparedSort {
                    column_index,
                    numeric_strings: self.compares_as_number(column_index),
                    direction: criterion.direction,
                    nulls: criterion.nulls,
                })
            })
            .collect()
    }

    /// Numbers, and SQL Server times that carry their own offset: those are compared as instants.
    fn compares_as_number(&self, index: usize) -> bool {
        self.numeric_column(index)
            || self.columns[index].column_type.as_deref() == Some("datetimeoffset")
    }

    pub(super) fn numeric_column(&self, index: usize) -> bool {
        let Some(kind) = self.columns[index].column_type.as_deref() else {
            return false;
        };
        let kind = kind
            .split('(')
            .next()
            .unwrap_or(kind)
            .trim()
            .to_ascii_lowercase();
        matches!(
            kind.as_str(),
            "tinyint"
                | "smallint"
                | "int"
                | "integer"
                | "bigint"
                | "int2"
                | "int4"
                | "int8"
                | "decimal"
                | "numeric"
                | "newdecimal"
                | "float"
                | "float4"
                | "float8"
                | "double"
                | "double precision"
                | "real"
                | "money"
                | "smallmoney"
                | "number"
                | "long"
                | "short"
                | "longlong"
                | "int24"
        )
    }

    fn matches_filter(&self, row_index: usize, filter: &PreparedFilter) -> bool {
        // Answered without reading, and perhaps decompressing, the cell.
        match filter.operator {
            FilterOperator::IsNull => return self.data.is_null(filter.column_index, row_index),
            FilterOperator::IsNotNull => return !self.data.is_null(filter.column_index, row_index),
            FilterOperator::In
                if filter
                    .same_as
                    .iter()
                    .any(|&row| self.same_cell(filter.column_index, row_index, row)) =>
            {
                return true;
            }
            _ => {}
        }
        let value = &self.get_cell_value(filter.column_index, row_index);

        // As in SQL, NULL is never inside a range. Sorting ranks it, which must not leak into filters.
        if value.is_null()
            && matches!(
                filter.operator,
                FilterOperator::Gt | FilterOperator::Gte | FilterOperator::Lt | FilterOperator::Lte
            )
        {
            return false;
        }

        let equals = |expected: &Value| {
            values_equal(
                value,
                &CellValue::from(expected),
                filter.case_sensitive,
                filter.numeric_strings,
            )
        };
        let order = |expected: &Value| {
            compare_values(
                value,
                &CellValue::from(expected),
                NullsPosition::Last,
                filter.numeric_strings,
            )
        };
        let needle = filter.value.as_ref().and_then(Value::as_str);

        match filter.operator {
            FilterOperator::Eq => filter.value.as_ref().is_some_and(equals),
            FilterOperator::In => filter.in_values.as_ref().map_or_else(
                || {
                    filter
                        .value
                        .as_ref()
                        .and_then(Value::as_array)
                        .is_some_and(|expected| expected.iter().any(equals))
                },
                |expected| expected.contains(value),
            ),
            FilterOperator::Neq => filter.value.as_ref().is_some_and(|value| !equals(value)),
            FilterOperator::Gt => filter
                .value
                .as_ref()
                .is_some_and(|value| order(value) == Ordering::Greater),
            FilterOperator::Gte => filter
                .value
                .as_ref()
                .is_some_and(|value| matches!(order(value), Ordering::Greater | Ordering::Equal)),
            FilterOperator::Lt => filter
                .value
                .as_ref()
                .is_some_and(|value| order(value) == Ordering::Less),
            FilterOperator::Lte => filter
                .value
                .as_ref()
                .is_some_and(|value| matches!(order(value), Ordering::Less | Ordering::Equal)),
            FilterOperator::Contains => needle.is_some_and(|needle| {
                normalize_text(&value_to_string(value), filter.case_sensitive)
                    .contains(&*normalize_text(needle, filter.case_sensitive))
            }),
            FilterOperator::StartsWith => needle.is_some_and(|needle| {
                normalize_text(&value_to_string(value), filter.case_sensitive)
                    .starts_with(&*normalize_text(needle, filter.case_sensitive))
            }),
            FilterOperator::EndsWith => needle.is_some_and(|needle| {
                normalize_text(&value_to_string(value), filter.case_sensitive)
                    .ends_with(&*normalize_text(needle, filter.case_sensitive))
            }),
            FilterOperator::Regex => filter
                .regex
                .as_ref()
                .is_some_and(|regex| regex.is_match(&value_to_string(value))),
            FilterOperator::IsNull | FilterOperator::IsNotNull => unreachable!("handled above"),
        }
    }

    fn row_matches_search(&self, row_index: usize, search: &PreparedSearch) -> bool {
        search.columns.iter().any(|column_index| {
            let value = self.get_cell_value(*column_index, row_index);
            let text = value_to_string(&value);
            let haystack = normalize_text(&text, search.case_sensitive);
            haystack.contains(&search.query_for_match)
        })
    }

    pub(super) fn compare_rows(
        &self,
        left: usize,
        right: usize,
        sort: &[PreparedSort],
    ) -> Ordering {
        for criterion in sort {
            if let Some(ordering) = self.compare_long(left, right, criterion) {
                match ordering {
                    Ordering::Equal => continue,
                    ordering => {
                        return match criterion.direction {
                            SortDirection::Asc => ordering,
                            SortDirection::Desc => ordering.reverse(),
                        }
                    }
                }
            }
            let left_value = self.get_cell_value(criterion.column_index, left);
            let right_value = self.get_cell_value(criterion.column_index, right);
            let ordering = compare_values(
                &left_value,
                &right_value,
                criterion.nulls,
                criterion.numeric_strings,
            );
            if ordering != Ordering::Equal {
                if left_value.is_null() || right_value.is_null() {
                    return ordering;
                }
                return match criterion.direction {
                    SortDirection::Asc => ordering,
                    SortDirection::Desc => ordering.reverse(),
                };
            }
        }

        left.cmp(&right)
    }
}

fn normalize_text(value: &str, case_sensitive: bool) -> Cow<'_, str> {
    if case_sensitive {
        Cow::Borrowed(value)
    } else {
        Cow::Owned(value.to_lowercase())
    }
}

// Decimal comparison without a binary float conversion. Drivers represent exact
// bigint/decimal values as strings; JSON integer values also retain their digits.
pub(super) struct ExactDecimal {
    pub(super) negative: bool,
    pub(super) digits: Vec<u8>,
    pub(super) magnitude: i64,
}

fn exact_decimal(value: &CellValue<'_>) -> Option<ExactDecimal> {
    match value {
        CellValue::Number(number) => decimal_from_text(&number.to_string()),
        CellValue::Text(text) => decimal_from_text(text),
        _ => None,
    }
}

fn decimal_from_text(text: &str) -> Option<ExactDecimal> {
    let bytes = text.as_bytes();
    let mut index = 0;
    let negative = bytes.first() == Some(&b'-');
    if matches!(bytes.first(), Some(b'-' | b'+')) {
        index += 1;
    }
    let mut digits = Vec::new();
    let mut fractional = 0i64;
    let mut dot = false;
    while let Some(&byte) = bytes.get(index) {
        if byte.is_ascii_digit() {
            digits.push(byte - b'0');
            if dot {
                fractional = fractional.checked_add(1)?;
            }
        } else if byte == b'.' && !dot {
            dot = true;
        } else {
            break;
        }
        index += 1;
    }
    if digits.is_empty() {
        return None;
    }
    let exponent = if matches!(bytes.get(index), Some(b'e' | b'E')) {
        index += 1;
        text.get(index..)?.parse::<i64>().ok()?
    } else {
        if index != bytes.len() {
            return None;
        }
        0
    };
    let first = digits.iter().position(|digit| *digit != 0);
    let Some(first) = first else {
        return Some(ExactDecimal {
            negative: false,
            digits: vec![0],
            magnitude: 0,
        });
    };
    digits.drain(..first);
    let magnitude = exponent
        .checked_sub(fractional)?
        .checked_add(i64::try_from(digits.len()).ok()?)?;
    while digits.len() > 1 && digits.last() == Some(&0) {
        digits.pop();
    }
    Some(ExactDecimal {
        negative,
        digits,
        magnitude,
    })
}

fn compare_decimal(left: &ExactDecimal, right: &ExactDecimal) -> Ordering {
    let left_zero = left.digits == [0];
    let right_zero = right.digits == [0];
    if left_zero && right_zero {
        return Ordering::Equal;
    }
    if left.negative != right.negative {
        return right.negative.cmp(&left.negative);
    }
    let ordering = if left_zero {
        Ordering::Less
    } else if right_zero {
        Ordering::Greater
    } else {
        left.magnitude.cmp(&right.magnitude).then_with(|| {
            (0..left.digits.len().max(right.digits.len()))
                .map(|index| {
                    left.digits
                        .get(index)
                        .unwrap_or(&0)
                        .cmp(right.digits.get(index).unwrap_or(&0))
                })
                .find(|ordering| *ordering != Ordering::Equal)
                .unwrap_or(Ordering::Equal)
        })
    };
    if left.negative {
        ordering.reverse()
    } else {
        ordering
    }
}

fn integer_value(value: &CellValue<'_>) -> Option<i128> {
    let CellValue::Number(number) = value else {
        return None;
    };
    number
        .as_i64()
        .map(i128::from)
        .or_else(|| number.as_u64().map(i128::from))
}

pub(super) fn comparison_decimal(
    value: &CellValue<'_>,
    numeric_strings: bool,
) -> Option<ExactDecimal> {
    if value.as_str().is_some() && !numeric_strings {
        return None;
    }
    exact_decimal(value).or_else(|| decimal_from_text(&offset_time_seconds(value.as_str()?)?))
}

/// `2024-02-29 23:59:59.1234567 +02:00` as decimal seconds of UTC. Like the server, a missing time is
/// midnight and a missing offset is UTC.
fn offset_time_seconds(text: &str) -> Option<String> {
    let text = text.trim();
    let (date, rest) = text.split_at_checked(10)?;
    let field = |part: &str, from: usize, to: usize| -> Option<i64> {
        let digits = part.get(from..to)?;
        digits
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| digits.parse().ok())?
    };
    if date.as_bytes()[4] != b'-' || date.as_bytes()[7] != b'-' {
        return None;
    }
    let (year, month, day) = (field(date, 0, 4)?, field(date, 5, 7)?, field(date, 8, 10)?);
    let mut rest = rest.trim_start_matches([' ', 'T']);
    let mut offset = 0;
    if let Some(utc) = rest.strip_suffix('Z') {
        rest = utc;
    } else if let Some(at) = rest.rfind(['+', '-']) {
        let zone = &rest[at + 1..];
        if zone.as_bytes().get(2) != Some(&b':') || zone.len() != 5 {
            return None;
        }
        offset = field(zone, 0, 2)? * 60 + field(zone, 3, 5)?;
        if rest.as_bytes()[at] == b'-' {
            offset = -offset;
        }
        rest = rest[..at].trim_end();
    }
    let (clock, fraction) = rest.split_once('.').unwrap_or((rest, "0"));
    if !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut seconds = 0;
    if !clock.is_empty() {
        let mut parts = clock.split(':');
        for unit in [3600, 60, 1] {
            seconds += unit
                * parts
                    .next()
                    .map_or(Some(0), |part| field(part, 0, part.len()))?;
        }
    }
    // Days since 0000-03-01 in the proleptic Gregorian calendar. The origin keeps every SQL date positive.
    let (y, m) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days =
        365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + (153 * m + 2) / 5 + day;
    Some(format!(
        "{}.{fraction}",
        days * 86_400 + seconds - offset * 60
    ))
}

fn values_equal(
    left: &CellValue<'_>,
    right: &CellValue<'_>,
    case_sensitive: bool,
    numeric_strings: bool,
) -> bool {
    if let (Some(left), Some(right)) = (integer_value(left), integer_value(right)) {
        return left == right;
    }
    if let (Some(left_number), Some(right_number)) = (
        comparison_decimal(left, numeric_strings),
        comparison_decimal(right, numeric_strings),
    ) {
        return compare_decimal(&left_number, &right_number) == Ordering::Equal;
    }

    if let (Some(left_text), Some(right_text)) = (left.as_str(), right.as_str()) {
        return normalize_text(left_text, case_sensitive)
            == normalize_text(right_text, case_sensitive);
    }

    left == right
}

pub(super) fn compare_values(
    left: &CellValue<'_>,
    right: &CellValue<'_>,
    nulls: NullsPosition,
    numeric_strings: bool,
) -> Ordering {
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

    if let (Some(left), Some(right)) = (integer_value(left), integer_value(right)) {
        return left.cmp(&right);
    }
    let left_decimal = comparison_decimal(left, numeric_strings);
    let right_decimal = comparison_decimal(right, numeric_strings);
    if let (Some(left_number), Some(right_number)) = (&left_decimal, &right_decimal) {
        return compare_decimal(left_number, right_number);
    }
    // Numeric strings belong to the numeric class even alongside nonnumeric
    // strings, keeping mixed-column ordering transitive.
    let left_rank = if left_decimal.is_some() {
        2
    } else {
        value_kind_rank(left)
    };
    let right_rank = if right_decimal.is_some() {
        2
    } else {
        value_kind_rank(right)
    };
    if left_rank != right_rank {
        return left_rank.cmp(&right_rank);
    }

    if let (Some(left_text), Some(right_text)) = (left.as_str(), right.as_str()) {
        return left_text.cmp(right_text);
    }

    if let (CellValue::Bool(left), CellValue::Bool(right)) = (left, right) {
        return left.cmp(right);
    }

    value_kind_rank(left)
        .cmp(&value_kind_rank(right))
        .then_with(|| value_to_string(left).cmp(&value_to_string(right)))
}

pub(super) fn value_kind_rank(value: &CellValue<'_>) -> u8 {
    match value {
        CellValue::Null => 0,
        CellValue::Bool(_) => 1,
        CellValue::Number(_) => 2,
        CellValue::Text(_) => 3,
        CellValue::Nested(Value::Object(_)) => 5,
        CellValue::Nested(_) => 4,
    }
}

pub(super) fn value_to_f64(value: &CellValue<'_>) -> Option<f64> {
    match value {
        CellValue::Number(number) => number.as_f64(),
        // Drivers deliver exact decimals and 64-bit integers as text.
        CellValue::Text(text) => text.parse::<f64>().ok().filter(|number| number.is_finite()),
        _ => None,
    }
}

pub(super) fn value_to_string<'a>(value: &'a CellValue<'_>) -> Cow<'a, str> {
    match value {
        CellValue::Null => Cow::Borrowed(""),
        CellValue::Bool(boolean) => Cow::Owned(boolean.to_string()),
        CellValue::Number(number) => Cow::Owned(number.to_string()),
        CellValue::Text(text) => Cow::Borrowed(text),
        CellValue::Nested(value) => Cow::Owned(value.to_string()),
    }
}

#[cfg(test)]
mod view_cache_tests {
    use super::*;
    use std::sync::Arc;

    fn view(key: &str, rows: usize) -> CachedView {
        (key.to_owned(), Arc::new(vec![0; rows]))
    }

    fn keys(cache: &[CachedView]) -> Vec<&str> {
        cache.iter().map(|(key, _)| key.as_str()).collect()
    }

    #[test]
    fn bounds_cached_views_by_count_and_bytes() {
        let size = std::mem::size_of::<usize>();
        let mut cache = Vec::new();
        for key in ["a", "b", "c", "d", "e"] {
            remember_view(&mut cache, view(key, 10), usize::MAX);
        }
        assert_eq!(keys(&cache), ["e", "d", "c", "b"]);

        remember_view(&mut cache, view("f", 10), 25 * size);
        assert_eq!(keys(&cache), ["f", "e"], "older views exceed the budget");

        remember_view(&mut cache, view("g", 100), 25 * size);
        assert_eq!(keys(&cache), ["g"], "the newest view is always kept");

        remember_view(&mut cache, view("h", 0), 100 * size);
        assert_eq!(keys(&cache), ["h", "g"]);
    }

    #[test]
    fn a_view_is_cached_once() {
        let mut cache = Vec::new();
        remember_view(&mut cache, view("a", 1), usize::MAX);
        remember_view(&mut cache, view("b", 1), usize::MAX);
        remember_view(&mut cache, view("a", 1), usize::MAX);
        assert_eq!(keys(&cache), ["a", "b"]);
    }
}

#[cfg(test)]
mod exact_comparison_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn distinguishes_large_integers_and_precise_decimals() {
        for (left, right) in [
            (json!(9007199254740992u64), json!(9007199254740993u64)),
            (json!("9007199254740992"), json!("9007199254740993")),
            (
                json!("1.00000000000000000001"),
                json!("1.00000000000000000002"),
            ),
            (
                json!("-1.00000000000000000002"),
                json!("-1.00000000000000000001"),
            ),
        ] {
            let (left, right) = (CellValue::from(left), CellValue::from(right));
            assert_eq!(
                compare_values(&left, &right, NullsPosition::Last, true),
                Ordering::Less
            );
            assert!(!values_equal(&left, &right, false, true));
        }
        let cell = |value: Value| CellValue::from(value);
        assert!(values_equal(
            &cell(json!("123.4500")),
            &cell(json!("1.2345e2")),
            false,
            true
        ));
        assert!(values_equal(
            &cell(json!("-0.000")),
            &cell(json!(0)),
            false,
            true
        ));
        assert_eq!(
            compare_values(
                &cell(json!("1e-1000")),
                &cell(json!(0)),
                NullsPosition::Last,
                true
            ),
            Ordering::Greater
        );
    }
    #[test]
    fn descending_keeps_explicit_null_position() {
        let mut store = ResultStoreCore::new();
        store
            .append_page(crate::types::IngestPage {
                columns: vec![crate::types::ColumnDefinition {
                    name: "n".into(),
                    column_type: None,
                }],
                rows: vec![vec![Value::Null], vec![json!(1)], vec![json!(2)]],
            })
            .unwrap();
        for (nulls, expected) in [
            (NullsPosition::First, Ordering::Less),
            (NullsPosition::Last, Ordering::Greater),
        ] {
            let sort = vec![PreparedSort {
                column_index: 0,
                numeric_strings: false,
                direction: SortDirection::Desc,
                nulls,
            }];
            assert_eq!(store.compare_rows(0, 1, &sort), expected);
            assert_eq!(store.compare_rows(1, 2, &sort), Ordering::Greater);
        }
    }
}
