use std::fs::File;
use std::io::BufWriter;

use napi::bindgen_prelude::Result;
use napi::Error;
use serde_json::{Map, Value};

use crate::types::ViewOptions;

use super::view::value_to_string;
use super::ResultStoreCore;

impl ResultStoreCore {
    pub(super) fn export_csv(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let file = File::create(path).map_err(|error| {
            Error::from_reason(format!("Failed to create CSV file '{path}': {error}"))
        })?;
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

    pub(super) fn export_json(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let file = File::create(path).map_err(|error| {
            Error::from_reason(format!("Failed to create JSON file '{path}': {error}"))
        })?;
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
}
