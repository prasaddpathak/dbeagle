use std::cmp::Ordering;
use std::collections::HashMap;

use serde_json::Value;

use crate::types::{ColumnProfileRequest, ColumnProfileResponse, ColumnValueCount, NullsPosition};
use crate::Result;

use super::ResultStoreCore;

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
            let mut minimum: Option<Value> = None;
            let mut maximum: Option<Value> = None;
            for row_index in indices.iter() {
                let value = self.get_cell_value(column_index, *row_index);
                if value.is_null() {
                    continue;
                }
                if minimum.as_ref().is_none_or(|current| {
                    super::view::compare_values(value, current, NullsPosition::Last, true)
                        == Ordering::Less
                }) {
                    minimum = Some(value.clone());
                }
                if maximum.as_ref().is_none_or(|current| {
                    super::view::compare_values(value, current, NullsPosition::Last, true)
                        == Ordering::Greater
                }) {
                    maximum = Some(value.clone());
                }
            }
            return Ok(ColumnProfileResponse {
                total_rows: self.row_count,
                visible_rows: indices.len(),
                column_index,
                distinct_values: 0,
                truncated: false,
                values: Vec::new(),
                minimum,
                maximum,
            });
        }

        let mut counts: HashMap<Value, usize> = HashMap::new();
        for row_index in indices.iter() {
            let value = self.get_cell_value(column_index, *row_index);
            counts
                .entry(value.clone())
                .and_modify(|count| *count += 1)
                .or_insert(1);
        }

        let distinct_values = counts.len();
        let mut values = counts
            .into_iter()
            .map(|(value, count)| ColumnValueCount {
                label: if value.is_null() {
                    "NULL".to_owned()
                } else {
                    super::view::value_to_string(&value)
                },
                value,
                count,
            })
            .collect::<Vec<_>>();
        values.sort_by(|left, right| {
            right
                .count
                .cmp(&left.count)
                .then_with(|| left.label.cmp(&right.label))
        });
        let limit = request.limit.clamp(1, 500);
        values.truncate(limit);

        Ok(ColumnProfileResponse {
            total_rows: self.row_count,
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
