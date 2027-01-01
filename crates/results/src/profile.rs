use std::borrow::Cow;
use std::collections::HashMap;

use crate::types::{ColumnProfileRequest, ColumnProfileResponse, ColumnValueCount};
use crate::{CellValue, Result};

use super::view::value_to_string;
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

        let mut counts: HashMap<CellValue<'_>, usize> = HashMap::new();
        for row_index in indices.iter() {
            *counts
                .entry(self.get_cell_value(column_index, *row_index))
                .or_insert(0) += 1;
        }

        let distinct_values = counts.len();
        let mut counted = counts.into_iter().collect::<Vec<_>>();
        let order = |(left, left_count): &(CellValue<'_>, usize),
                     (right, right_count): &(CellValue<'_>, usize)| {
            right_count
                .cmp(left_count)
                .then_with(|| label(left).cmp(&label(right)))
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
            .map(|(value, count)| ColumnValueCount {
                label: label(&value).into_owned(),
                value: value.into_value(),
                count,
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
