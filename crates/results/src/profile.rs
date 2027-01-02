use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::HashMap;

use serde_json::Value;

use crate::long::LongCell;
use crate::page::{text_start, PREVIEW_BYTES};
use crate::types::{ColumnProfileRequest, ColumnProfileResponse, ColumnValueCount};
use crate::{CellValue, Result};

use super::view::value_to_string;
use super::ResultStoreCore;

/// A distinct value. Long ones stay where they are: copies could take as much memory as the result.
#[derive(PartialEq, Eq, Hash)]
enum Distinct<'a> {
    Short(CellValue<'a>),
    Long(LongCell<'a>),
}

struct Seen {
    count: usize,
    row: usize,
}

impl Distinct<'_> {
    /// The order of what `label` makes of the two.
    fn compare_labels(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Distinct::Short(left), Distinct::Short(right)) => label(left).cmp(&label(right)),
            (Distinct::Long(left), Distinct::Long(right)) => left.compare(right),
            (Distinct::Long(left), Distinct::Short(right)) => {
                left.compare_short(label(right).as_bytes())
            }
            (Distinct::Short(left), Distinct::Long(right)) => {
                right.compare_short(label(left).as_bytes()).reverse()
            }
        }
    }
}

impl ResultStoreCore {
    pub(super) fn profile_column(
        &self,
        mut request: ColumnProfileRequest,
    ) -> Result<ColumnProfileResponse> {
        let column_index = self.resolve_column(&request.column)?;
        // Ordering is irrelevant to a profile and can turn a linear summary into
        // an avoidable O(n log n) operation on large retained results.
        request.options.sort.clear();
        let indices = self.build_view_indices(&request.options)?;

        if self.numeric_column(column_index) {
            let (minimum, maximum) = self.numeric_range(column_index, &indices);
            return Ok(ColumnProfileResponse {
                total_rows: self.row_count(),
                visible_rows: indices.len(),
                column_index,
                distinct_values: 0,
                truncated: false,
                values: Vec::new(),
                minimum,
                maximum,
            });
        }

        // What a key refers to cannot change while the store is borrowed.
        #[allow(clippy::mutable_key_type)]
        let mut counts: HashMap<Distinct<'_>, Seen> = HashMap::new();
        for &row in indices.iter() {
            let value = match self.data.long(column_index, row) {
                Some(cell) => Distinct::Long(cell),
                None => Distinct::Short(self.get_cell_value(column_index, row)),
            };
            counts.entry(value).or_insert(Seen { count: 0, row }).count += 1;
        }

        let distinct_values = counts.len();
        let mut counted = counts.into_iter().collect::<Vec<_>>();
        let order = |(left, left_seen): &(Distinct<'_>, Seen),
                     (right, right_seen): &(Distinct<'_>, Seen)| {
            right_seen
                .count
                .cmp(&left_seen.count)
                .then_with(|| left.compare_labels(right))
        };
        // Only the values shown need to be in order.
        let limit = request.limit.clamp(1, 500);
        if counted.len() > limit {
            counted.select_nth_unstable_by(limit - 1, order);
            counted.truncate(limit);
        }
        counted.sort_unstable_by(order);
        let values = counted
            .into_iter()
            .map(|(value, seen)| match value {
                Distinct::Long(cell) if request.clip => {
                    let text = text_start(cell.range(0, PREVIEW_BYTES + 4), PREVIEW_BYTES);
                    ColumnValueCount {
                        value: Value::String(text.clone()),
                        label: text,
                        count: seen.count,
                        bytes: Some(cell.len()),
                        source: Some(seen.row),
                    }
                }
                _ => {
                    let value = self.get_cell_value(column_index, seen.row);
                    ColumnValueCount {
                        label: label(&value).into_owned(),
                        value: value.into_value(),
                        count: seen.count,
                        bytes: None,
                        source: None,
                    }
                }
            })
            .collect::<Vec<_>>();

        Ok(ColumnProfileResponse {
            total_rows: self.row_count(),
            visible_rows: indices.len(),
            column_index,
            distinct_values,
            truncated: distinct_values > values.len(),
            values,
            minimum: None,
            maximum: None,
        })
    }
}

fn label<'a>(value: &'a CellValue<'_>) -> Cow<'a, str> {
    match value {
        CellValue::Null => Cow::Borrowed("NULL"),
        _ => value_to_string(value),
    }
}
