//! Results larger than memory: what goes to disk, what it costs, and what happens when it is full.
use std::sync::Arc;

use dbeagle_results::storage::{Storage, StorageLimits};
use dbeagle_results::types::{
    ColumnDefinition, ColumnSelector, IngestPage, NullsPosition, SortCriterion, SortDirection,
    ViewOptions,
};
use dbeagle_results::ResultStoreCore;
use serde_json::{json, Value};

const MIB: u64 = 1 << 20;

/// Text that does not compress and differs per seed.
fn noise(seed: u64, length: usize) -> String {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut text = String::with_capacity(length + 16);
    while text.len() < length {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        text.extend((0..8).map(|byte| char::from(b' ' + (state >> (byte * 8)) as u8 % 95)));
    }
    text.truncate(length);
    text
}

fn page(rows: Vec<Vec<Value>>) -> IngestPage {
    IngestPage {
        columns: ["id", "body"]
            .map(|name| ColumnDefinition {
                name: name.to_owned(),
                column_type: None,
            })
            .to_vec(),
        rows,
    }
}

fn wide_row(id: u64) -> Vec<Value> {
    vec![json!(id), json!(noise(id, 100_000))]
}

fn limits() -> StorageLimits {
    StorageLimits {
        memory: 4 * MIB,
        memory_without_disk: 16 * MIB,
        disk: 4096 * MIB,
        disk_reserve: 0,
        directory: None,
    }
}

/// Appends wide rows until `count` or the first error.
fn fill(storage: &Arc<Storage>, count: u64) -> (ResultStoreCore, Option<String>) {
    let mut store = ResultStoreCore::with_storage(storage.clone());
    for id in 0..count {
        if let Err(error) = store.append_page(page(vec![wide_row(id)])) {
            return (store, Some(error.to_string()));
        }
    }
    let error = store.finalize().err().map(|error| error.to_string());
    (store, error)
}

fn check_rows(store: &ResultStoreCore) {
    let rows = store.row_count();
    for row in [0, rows / 3, rows / 2, rows - 1] {
        let page = store.get_page(row, 1, &ViewOptions::default()).unwrap();
        assert!(page.rows[0] == wide_row(row as u64), "row {row}");
    }
}

#[test]
fn a_large_result_stays_within_its_memory_and_leaves_nothing_behind() {
    let directory = tempfile::tempdir().unwrap();
    let storage = Storage::new(StorageLimits {
        directory: Some(directory.path().to_owned()),
        ..limits()
    });
    let (store, error) = fill(&storage, 1000);
    assert_eq!(error, None);
    let usage = store.usage();
    assert!(usage.disk_bytes > 80 * MIB, "{usage:?}");
    assert!(usage.disk_bytes < 105 * MIB, "{usage:?}");
    // The budget, and the slab that was being filled when it ran out.
    assert!(storage.memory_bytes() <= 12 * MIB, "{usage:?}");
    assert_eq!(storage.disk_bytes(), usage.disk_bytes);
    check_rows(&store);

    let sorted = ViewOptions {
        sort: vec![SortCriterion {
            column: ColumnSelector::Index(1),
            direction: SortDirection::Asc,
            nulls: NullsPosition::Last,
        }],
        ..ViewOptions::default()
    };
    let page = store.get_page(0, 1000, &sorted).unwrap();
    assert!(page
        .rows
        .is_sorted_by(|left, right| left[1].as_str() <= right[1].as_str()));

    // Nothing to find while the result is open, so nothing to clean up after a crash.
    #[cfg(unix)]
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    drop(store);
    assert_eq!((storage.memory_bytes(), storage.disk_bytes()), (0, 0));
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
}

#[test]
fn a_small_result_never_touches_the_disk() {
    let storage = Storage::new(StorageLimits {
        directory: Some("/does/not/exist".into()),
        ..limits()
    });
    let (store, error) = fill(&storage, 20);
    assert_eq!(error, None);
    assert_eq!(store.usage().disk_bytes, 0);
    check_rows(&store);
}

#[test]
fn a_full_disk_is_an_error_and_keeps_the_rows_and_results_before_it() {
    let storage = Storage::new(StorageLimits {
        disk: 32 * MIB,
        ..limits()
    });
    let (first, error) = fill(&storage, 100);
    assert_eq!(error, None);
    let (second, error) = fill(&storage, 10_000);
    let error = error.expect("32 MB of disk and 16 MB of memory do not hold 1 GB");
    assert!(error.contains("32 MB allowed for them on disk"), "{error}");
    assert!(second.row_count() > 100);
    assert!(storage.disk_bytes() <= 32 * MIB);
    assert!(storage.memory_bytes() <= 24 * MIB);
    check_rows(&first);
    check_rows(&second);

    // No more is taken, and ending the result does not turn it into a good one or break it.
    let mut second = second;
    assert!(second.append_page(page(vec![wide_row(0)])).is_err());
    second.finalize().unwrap();
    check_rows(&second);

    drop(second);
    let (third, error) = fill(&storage, 100);
    assert_eq!(error, None, "the space is free again");
    check_rows(&third);
}

#[test]
fn free_space_is_left_for_everything_else() {
    let storage = Storage::new(StorageLimits {
        disk_reserve: u64::MAX / 2,
        ..limits()
    });
    let (store, error) = fill(&storage, 10_000);
    assert!(error.unwrap().contains("The disk is too full"));
    assert_eq!(storage.disk_bytes(), 0);
    check_rows(&store);
}

#[test]
fn without_a_usable_directory_memory_has_its_own_limit() {
    let storage = Storage::new(StorageLimits {
        directory: Some("/does/not/exist".into()),
        ..limits()
    });
    let (store, error) = fill(&storage, 10_000);
    let error = error.unwrap();
    assert!(
        error.contains("temporary file") && error.contains("16 MB"),
        "{error}"
    );
    assert!((100..300).contains(&store.row_count()));
    assert!(storage.memory_bytes() <= 24 * MIB);
    check_rows(&store);
}

#[test]
fn a_small_result_has_room_while_another_holds_all_of_it() {
    let storage = Storage::new(StorageLimits {
        disk: 0,
        ..limits()
    });
    let (large, error) = fill(&storage, 10_000);
    assert!(error.is_some());
    let (small, error) = fill(&storage, 30);
    assert_eq!(error, None, "3 MB");
    check_rows(&small);
    let (_, error) = fill(&storage, 300);
    assert!(error.is_some(), "30 MB");
    drop((large, small));
    let (_, error) = fill(&storage, 100);
    assert_eq!(error, None, "10 MB once there is room");
}

#[test]
fn one_huge_value_is_shown_and_read_in_parts() {
    let storage = Storage::new(limits());
    let mut store = ResultStoreCore::with_storage(storage);
    let huge = format!("é{}", noise(7, 20 << 20));
    let rows = vec![
        vec![json!(1), json!("small")],
        vec![json!(2), json!(huge)],
        vec![json!(3), json!({ "list": [huge[..3000], 1.5] })],
        vec![json!(4), json!("after")],
    ];
    store.append_page(page(rows)).unwrap();
    store.finalize().unwrap();

    let shown = store
        .bounded_page(0, 100, &ViewOptions::default(), 4 << 20)
        .unwrap();
    assert_eq!((shown.rows.len(), shown.more), (4, false));
    assert_eq!(
        shown.clipped.len(),
        1,
        "only the value that does not fit is cut"
    );
    assert_eq!(shown.clipped[0].bytes, huge.len());
    assert!(serde_json::to_vec(&shown).unwrap().len() < 10_000);

    let mut text = String::new();
    while let Some(start) = Some(text.len()).filter(|&length| length < huge.len()) {
        text.push_str(&store.cell_text(1, 1, start, 1 << 20).unwrap().text);
    }
    assert!(text == huge);
    assert!(store.cell_text(1, 1, 1, 100).is_err(), "inside a character");
    assert!(store.cell_text(1, 4, 0, 100).is_err(), "no such row");
}

#[test]
fn a_page_of_many_columns_is_split_and_a_row_of_too_many_is_cut() {
    let columns = |count: usize| {
        (0..count)
            .map(|index| ColumnDefinition {
                name: format!("c{index}"),
                column_type: None,
            })
            .collect::<Vec<_>>()
    };
    // Every byte takes six in JSON.
    let value = json!("\u{1}".repeat(1000));
    for (width, rows) in [(50, 100), (4096, 3)] {
        let mut store = ResultStoreCore::with_storage(Storage::new(limits()));
        store
            .append_page(IngestPage {
                columns: columns(width),
                rows: vec![vec![value.clone(); width]; rows],
            })
            .unwrap();
        let mut seen = 0;
        while seen < rows {
            let page = store
                .bounded_page(seen, rows - seen, &ViewOptions::default(), 4 << 20)
                .unwrap();
            assert!(serde_json::to_vec(&page).unwrap().len() <= 4 << 20);
            assert!(!page.rows.is_empty());
            assert_eq!(page.clipped.is_empty(), width == 50);
            seen += page.rows.len();
            assert_eq!(page.more, seen < rows);
        }
    }
}

#[test]
fn an_export_replaces_the_file_only_when_it_is_complete() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("out.csv");
    let text = path.to_str().unwrap();
    std::fs::write(&path, "earlier").unwrap();
    let mut store = ResultStoreCore::with_storage(Storage::new(limits()));
    store
        .append_page(page(vec![vec![json!(1), json!("a")]]))
        .unwrap();

    let unknown = ViewOptions {
        sort: vec![SortCriterion {
            column: ColumnSelector::Index(9),
            direction: SortDirection::Asc,
            nulls: NullsPosition::Last,
        }],
        ..ViewOptions::default()
    };
    assert!(store.export_csv(text, &unknown).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "earlier");

    store.export_csv(text, &ViewOptions::default()).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "id,body\n1,a\n");
    store.export_json(text, &ViewOptions::default()).unwrap();
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        r#"[{"body":"a","id":1}]"#
    );
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let other = directory.path().join("other.csv");
        std::fs::write(&other, "").unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o640)).unwrap();
        let link = directory.path().join("link.csv");
        std::os::unix::fs::symlink(&other, &link).unwrap();
        store
            .export_csv(link.to_str().unwrap(), &ViewOptions::default())
            .unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "id,body\n1,a\n");
        let mode = std::fs::metadata(&other).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o640);

        std::fs::write(&other, "protected").unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o440)).unwrap();
        let refused = store.export_csv(other.to_str().unwrap(), &ViewOptions::default());
        assert!(refused
            .unwrap_err()
            .to_string()
            .contains("Failed to create CSV file"));
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "protected");
    }
}
