use std::collections::BTreeMap;
use std::fs::File;
use std::io::BufWriter;

use crate::{Error, Result};
use serde::ser::{Serialize, Serializer};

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

        let failed = |error| Error::from_reason(format!("Failed to write CSV row: {error}"));
        for row_index in indices.iter() {
            for column in 0..self.data.width() {
                let cell = self.data.get(column, *row_index);
                csv_writer
                    .write_field(value_to_string(&cell).as_bytes())
                    .map_err(failed)?;
            }
            // Ends the record.
            csv_writer.write_record(None::<&[u8]>).map_err(failed)?;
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
        // The keys of a JSON object: sorted, and the last of two equal names wins.
        let keys: BTreeMap<&str, usize> = self
            .columns
            .iter()
            .enumerate()
            .map(|(index, column)| (column.name.as_str(), index))
            .collect();
        // One row at a time, straight from the store.
        let rows = indices.iter().map(|&row| Row {
            store: self,
            keys: &keys,
            row,
        });

        serde_json::Serializer::new(BufWriter::new(file))
            .collect_seq(rows)
            .map_err(|error| Error::from_reason(format!("Failed to write JSON export: {error}")))?;
        Ok(indices.len())
    }
}

struct Row<'a> {
    store: &'a ResultStoreCore,
    keys: &'a BTreeMap<&'a str, usize>,
    row: usize,
}

impl Serialize for Row<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_map(
            self.keys
                .iter()
                .map(|(name, &column)| (name, self.store.get_cell_value(column, self.row))),
        )
    }
}
