use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::PathBuf;

use crate::{Error, Result};
use serde::ser::{Serialize, Serializer};
use tempfile::TempPath;

use crate::types::ViewOptions;

use super::view::value_to_string;
use super::ResultStoreCore;

/// A file that replaces the one at its path only when it is complete, so that neither a full disk nor a
/// crash leaves part of an export that looks like all of it.
struct Output {
    path: PathBuf,
    /// `None` if the path is written directly: it is not a plain file, or its folder takes no new ones.
    beside: Option<TempPath>,
}

impl Output {
    fn create(path: &str, format: &str) -> Result<(Self, BufWriter<File>)> {
        let failed =
            |error| Error::from_reason(format!("Failed to create {format} file '{path}': {error}"));
        // Follows a link, so that the file it points to is replaced and not the link.
        let target = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        let replaceable = std::fs::metadata(&target).map_or(true, |found| found.is_file());
        if replaceable && target.exists() {
            // Renaming over a file asks nobody whether it may be written. This does, and changes nothing.
            OpenOptions::new()
                .write(true)
                .open(&target)
                .map_err(failed)?;
        }
        let folder = target.parent().filter(|folder| folder.is_dir());
        if let (true, Some(folder)) = (replaceable, folder) {
            let mut builder = tempfile::Builder::new();
            builder.prefix(".dbeagle-export-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // What an ordinary new file gets, or what the file had.
                let mode =
                    std::fs::metadata(&target).map_or(0o666, |found| found.permissions().mode());
                builder.permissions(std::fs::Permissions::from_mode(mode & 0o777));
            }
            if let Ok(file) = builder.tempfile_in(folder) {
                let (file, beside) = file.into_parts();
                let output = Self {
                    path: target,
                    beside: Some(beside),
                };
                return Ok((output, BufWriter::new(file)));
            }
        }
        let file = File::create(&target).map_err(failed)?;
        let output = Self {
            path: target,
            beside: None,
        };
        Ok((output, BufWriter::new(file)))
    }

    fn finish(self) -> Result<()> {
        let Some(beside) = self.beside else {
            return Ok(());
        };
        beside.persist(&self.path).map_err(|error| {
            Error::from_reason(format!(
                "Failed to save the export as '{}': {}",
                self.path.display(),
                error.error
            ))
        })
    }
}

impl ResultStoreCore {
    pub fn export_csv(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let (output, writer) = Output::create(path, "CSV")?;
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
            .map_err(|error| Error::from_reason(format!("Failed to write CSV row: {error}")))?;
        drop(csv_writer);
        output.finish()?;
        Ok(indices.len())
    }

    pub fn export_json(&self, path: &str, options: &ViewOptions) -> Result<usize> {
        let indices = self.build_view_indices(options)?;
        let (output, mut writer) = Output::create(path, "JSON")?;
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

        serde_json::Serializer::new(&mut writer)
            .collect_seq(rows)
            .map_err(|error| Error::from_reason(format!("Failed to write JSON export: {error}")))?;
        // Dropping the writer would hide a disk that is full.
        writer
            .flush()
            .map_err(|error| Error::from_reason(format!("Failed to write JSON export: {error}")))?;
        drop(writer);
        output.finish()?;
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
