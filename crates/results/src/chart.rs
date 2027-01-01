use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::HashMap;

use crate::CellValue;
use crate::{Error, Result};

use crate::types::{
    ChartCategoryDatum, ChartDataSource, ChartRequest, ChartResponse, ChartScatterDatum, ChartType,
};

use super::view::value_to_f64;
use super::ResultStoreCore;

impl ResultStoreCore {
    pub(super) fn chart_rows(&self, request: ChartRequest) -> Result<ChartResponse> {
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
                        let x = value_to_f64(&self.get_cell_value(x_column_index, *row_index))?;
                        let y = value_to_f64(&self.get_cell_value(y_column_index, *row_index))?;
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
                    total_rows: self.row_count(),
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
                let y_column_index = request.y_column.as_ref().ok_or_else(|| {
                    Error::from_reason("bar, line, and pie charts require a Y column.")
                })?;
                let y_column_index = self.resolve_column(y_column_index)?;
                let mut group_order: Vec<ChartCategoryDatum> = Vec::new();
                let mut group_index_by_label: HashMap<String, usize> = HashMap::new();

                for row_index in indices.iter() {
                    let Some(y_value) =
                        value_to_f64(&self.get_cell_value(y_column_index, *row_index))
                    else {
                        continue;
                    };

                    let x = self.get_cell_value(x_column_index, *row_index);
                    let label = value_to_chart_label(&x);
                    if let Some(existing_index) = group_index_by_label.get(&*label) {
                        group_order[*existing_index].value += y_value;
                        continue;
                    }

                    let label = label.into_owned();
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
                    total_rows: self.row_count(),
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
}

fn value_to_chart_label<'a>(value: &'a CellValue<'_>) -> Cow<'a, str> {
    match value {
        CellValue::Null => Cow::Borrowed("NULL"),
        _ => super::view::value_to_string(value),
    }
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
