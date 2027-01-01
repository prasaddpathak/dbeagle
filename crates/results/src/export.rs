use std::fs::File;
use std::io::BufWriter;

use crate::{Error, Result};
use serde::Serializer;
use serde_json::{Map, Value};

use crate::types::ViewOptions;

use super::view::value_to_string;
use super::ResultStoreCore;

impl ResultStoreCore {
    pub fn export_csv(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let file = File::create(path).map_err(|error| {
            Error::from_reason(format!("Failed to create CSV file '{path}': {error}"))
        })?;
        let writer = BufWriter::new(file);
        let mut csv_writer = csv::Writer::from_writer(writer);

        csv_writer
            .write_record(self.columns.iter().map(|column| column.name.as_str()))
            .map_err(|error| Error::from_reason(format!("Failed to write CSV header: {error}")))?;

        for row_index in indices.iter() {
            let cells = (0..self.data.width())
                .map(|column| self.data.get(column, *row_index))
                .collect::<Vec<_>>();
            csv_writer
                .write_record(cells.iter().map(|cell| value_to_string(cell).into_owned()))
                .map_err(|error| Error::from_reason(format!("Failed to write CSV row: {error}")))?;
        }

        csv_writer
            .flush()
            .map_err(|error| Error::from_reason(format!("Failed to flush CSV writer: {error}")))?;
        Ok(indices.len())
    }

    pub fn export_json(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let file = File::create(path).map_err(|error| {
            Error::from_reason(format!("Failed to create JSON file '{path}': {error}"))
        })?;
        // One row at a time: collecting them all would hold the result twice.
        let rows = indices.iter().map(|row_index| {
            let mut object = Map::with_capacity(self.columns.len());
            for (column_index, column) in self.columns.iter().enumerate() {
                object.insert(
                    column.name.clone(),
                    self.get_cell_value(column_index, *row_index).into_value(),
                );
            }
            Value::Object(object)
        });

        serde_json::Serializer::new(BufWriter::new(file))
            .collect_seq(rows)
            .map_err(|error| Error::from_reason(format!("Failed to write JSON export: {error}")))?;
        Ok(indices.len())
    }
}
