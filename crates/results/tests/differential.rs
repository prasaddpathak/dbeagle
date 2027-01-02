//! Random results and view options through the store and through the previous
//! implementation of it, comparing every output byte for byte.
//! `DIFFERENTIAL_SEEDS=5000 cargo test --release --test differential` searches further.
#[allow(dead_code)]
mod reference;

use dbeagle_results::storage::{Storage, StorageLimits};
use dbeagle_results::types::{
    ChartRequest, ChartType, ColumnDefinition, ColumnProfileRequest, ColumnProfileResponse,
    ColumnSelector, FilterCriterion, FilterOperator, IngestPage, NullsPosition, SearchQuery,
    SortCriterion, SortDirection, ViewOptions,
};
use dbeagle_results::{CellValue, ResultStoreCore};
use serde_json::{json, Map, Value};

struct Random(u64);

impl Random {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit as u64) as usize
    }

    fn one_in(&mut self, odds: usize) -> bool {
        self.below(odds) == 0
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

const WORDS: &[&str] = &[
    "",
    " ",
    "a",
    "A",
    "abc",
    "ABC",
    "Äpfel",
    "straße",
    "İstanbul",
    "é",
    "e\u{301}",
    "🦀",
    "👩‍👩‍👧",
    "\u{0}",
    "line\nbreak",
    "a,b",
    "say \"hi\"",
    "NULL",
    "true",
    "0",
    "-0",
    "1",
    "1.0",
    "+1",
    "1e0",
    "10e-1",
    "-2.50",
    ".5",
    "5.",
    "1e",
    " 1",
    "NaN",
    "inf",
    "9007199254740992",
    "9007199254740993",
    "18446744073709551616",
    "123456789012345678901234567890123456789012345",
    "-123456789012345678901234567890123456789012345.5",
    "1.00000000000000000001",
    "1.00000000000000000002",
    "1e-100",
    "2024-02-29 23:59:59.1234567 +02:00",
    "2024-02-29 21:59:59.1234567 Z",
    "2024-03-01",
];

/// Text around and well past the length at which the store compresses.
fn wide(random: &mut Random) -> String {
    let length = match random.below(40) {
        0..=10 => 1022 + random.below(5),
        11..=24 => 1024 + random.below(3000),
        25..=33 => 200 + random.below(900),
        34 => 65_530 + random.below(12),
        35 => 70_000 + random.below(80_000),
        _ => 4096,
    };
    let mut text = match random.below(4) {
        0 => (*random.pick(WORDS)).to_owned(),
        1 => "9".to_owned(),
        _ => String::new(),
    };
    match random.below(3) {
        // Compresses well, and many values share a long prefix.
        0 => {
            let unit = *random.pick(&["x", "ab", "é", "🦀", "0123456789", "Needle in hay "]);
            while text.len() < length {
                text.push_str(unit);
            }
        }
        // Barely compresses.
        1 => {
            while text.len() < length {
                text.push(char::from(b' ' + random.below(95) as u8));
            }
        }
        _ => {
            while text.len() < length {
                text.push_str(&format!("{:016x}", random.next()));
            }
        }
    }
    if random.one_in(3) {
        text.push_str(random.pick::<&str>(WORDS));
    }
    text
}

fn number(random: &mut Random) -> Value {
    match random.below(10) {
        0 => json!(random.below(3) as i64 - 1),
        1 => json!(random.below(1000)),
        2 => json!(*random.pick(&[
            i64::MIN,
            i64::MAX,
            -129,
            -128,
            127,
            128,
            255,
            256,
            -32768,
            32768
        ])),
        3 => json!(*random.pick(&[u64::MAX, i64::MAX as u64 + 1, 9_007_199_254_740_993])),
        4 => json!(random.next() as i64),
        5 => json!(random.next() as i64 >> random.below(64)),
        6 => json!(*random.pick(&[0.0, -0.0, 1.0, -1.5, 0.1, 1e-300, 1e200, f64::MIN_POSITIVE])),
        _ => json!(random.below(2000) as f64 / 8.0 - 100.0),
    }
}

fn scalar(random: &mut Random) -> Value {
    match random.below(12) {
        0 => Value::Null,
        1 => json!(random.one_in(2)),
        2..=4 => number(random),
        5 => json!(format!("{}", random.next() as i64)),
        _ => json!(*random.pick(WORDS)),
    }
}

fn nested(random: &mut Random, depth: usize) -> Value {
    let item = |random: &mut Random| {
        if depth < 3 && random.one_in(4) {
            nested(random, depth + 1)
        } else if random.one_in(20) {
            json!(wide(random))
        } else {
            scalar(random)
        }
    };
    let length = if random.one_in(30) {
        300
    } else {
        random.below(4)
    };
    if random.one_in(2) {
        Value::Array((0..length).map(|_| item(random)).collect())
    } else {
        Value::Object(
            (0..length)
                .map(|index| (format!("{}{index}", random.pick(WORDS)), item(random)))
                .collect::<Map<_, _>>(),
        )
    }
}

#[derive(Clone, Copy)]
enum Flavor {
    Integers,
    Numbers,
    Words,
    Wide,
    Nested,
    FewValues,
    Anything,
}

fn cell(random: &mut Random, flavor: Flavor) -> Value {
    if random.one_in(12) {
        return Value::Null;
    }
    match flavor {
        Flavor::Integers => json!(random.below(5000) as i64 - 100),
        Flavor::Numbers if random.one_in(3) => json!(random.pick(WORDS)),
        Flavor::Numbers => number(random),
        Flavor::Words => json!(format!(
            "{}{}",
            random.pick(WORDS),
            if random.one_in(2) {
                random.below(50).to_string()
            } else {
                String::new()
            }
        )),
        Flavor::Wide if random.one_in(4) => json!(wide(random)),
        Flavor::Wide => json!(random.pick(WORDS)),
        Flavor::Nested => nested(random, 0),
        Flavor::FewValues => json!(*random.pick(&["open", "Open", "closed"])),
        Flavor::Anything => match random.below(10) {
            0 => nested(random, 0),
            1 => json!(wide(random)),
            _ => scalar(random),
        },
    }
}

const TYPES: &[Option<&str>] = &[
    None,
    Some("int4"),
    Some("BIGINT"),
    Some("numeric(38,10)"),
    Some("double precision"),
    Some("text"),
    Some("jsonb"),
    Some("datetimeoffset"),
    Some("bool"),
];

fn selector(random: &mut Random, columns: &[ColumnDefinition]) -> ColumnSelector {
    let index = random.below(columns.len());
    match random.below(40) {
        0 => ColumnSelector::Index(columns.len()),
        1 => ColumnSelector::Name("missing".to_owned()),
        2..=20 => ColumnSelector::Name(columns[index].name.clone()),
        _ => ColumnSelector::Index(index),
    }
}

/// A value to filter on: usually one that occurs, or part of one.
fn operand(random: &mut Random, rows: &[Vec<Value>]) -> Value {
    if rows.is_empty() || random.one_in(4) {
        return scalar(random);
    }
    let row = random.pick(rows);
    let value = random.pick(row).clone();
    match value {
        Value::String(text) if random.one_in(2) => {
            let characters: Vec<char> = text.chars().collect();
            let start = random.below(characters.len() + 1);
            let length = random.below(12);
            let part: String = characters.iter().skip(start).take(length).collect();
            json!(if random.one_in(3) {
                part.to_uppercase()
            } else {
                part
            })
        }
        value => value,
    }
}

fn view(random: &mut Random, columns: &[ColumnDefinition], rows: &[Vec<Value>]) -> ViewOptions {
    const OPERATORS: &[FilterOperator] = &[
        FilterOperator::Eq,
        FilterOperator::In,
        FilterOperator::Neq,
        FilterOperator::Gt,
        FilterOperator::Gte,
        FilterOperator::Lt,
        FilterOperator::Lte,
        FilterOperator::Contains,
        FilterOperator::StartsWith,
        FilterOperator::EndsWith,
        FilterOperator::Regex,
        FilterOperator::IsNull,
        FilterOperator::IsNotNull,
    ];
    let filters =
        (0..random.below(5).saturating_sub(2))
            .map(|_| {
                let operator = *random.pick(OPERATORS);
                let value =
                    match operator {
                        FilterOperator::In => Some(Value::Array(
                            (0..random.below(5))
                                .map(|_| operand(random, rows))
                                .collect(),
                        )),
                        FilterOperator::Regex => Some(json!(*random
                            .pick(&["a", "^A", "[0-9]{4}", "é|🦀", "hay $", "(", "^$", "\\{"]))),
                        _ if random.one_in(20) => None,
                        _ => Some(operand(random, rows)),
                    };
                FilterCriterion {
                    same_as: Vec::new(),
                    column: selector(random, columns),
                    operator,
                    value,
                    case_sensitive: random.one_in(2),
                }
            })
            .collect();
    let search = random.one_in(4).then(|| SearchQuery {
        query: match operand(random, rows) {
            Value::String(text) => text,
            other => other.to_string(),
        },
        columns: (0..random.below(3))
            .map(|_| selector(random, columns))
            .collect(),
        case_sensitive: random.one_in(2),
    });
    let sort = (0..random.below(5).saturating_sub(2))
        .map(|_| SortCriterion {
            column: selector(random, columns),
            direction: *random.pick(&[SortDirection::Asc, SortDirection::Desc]),
            nulls: *random.pick(&[NullsPosition::First, NullsPosition::Last]),
        })
        .collect();
    ViewOptions {
        sort,
        filters,
        search,
    }
}

fn bytes<T: serde::Serialize>(
    result: Result<T, dbeagle_results::Error>,
) -> Result<Vec<u8>, dbeagle_results::Error> {
    result.map(|value| rmp_serde::to_vec_named(&value).unwrap())
}

/// Values with equal counts and labels, such as `1` and `"1"`, come out of a
/// hash map in either order, and a limit may cut between them.
fn settle(
    mut profile: Result<ColumnProfileResponse, dbeagle_results::Error>,
) -> Result<Vec<u8>, dbeagle_results::Error> {
    if let Ok(profile) = &mut profile {
        if profile.truncated {
            profile
                .values
                .iter_mut()
                .for_each(|value| value.value = Value::Null);
        }
        profile.values.sort_by_cached_key(|value| {
            (
                std::cmp::Reverse(value.count),
                value.label.clone(),
                value.value.to_string(),
            )
        });
    }
    bytes(profile)
}

/// A whole cell through `cell_text`, in parts of about `part` bytes.
fn read_cell(store: &ResultStoreCore, column: usize, row: usize, part: usize) -> String {
    let mut text = String::new();
    loop {
        let read = store.cell_text(column, row, text.len(), part).unwrap();
        text.push_str(&read.text);
        match read.next {
            Some(next) => assert_eq!(next, text.len()),
            None => {
                assert_eq!(read.bytes, text.len());
                return text;
            }
        }
    }
}

struct Pair {
    store: ResultStoreCore,
    reference: reference::ResultStoreCore,
    directory: tempfile::TempDir,
}

impl Pair {
    fn append(&mut self, page: IngestPage) {
        // The store takes it the way the native binding does: borrowed from MessagePack.
        let payload = rmp_serde::to_vec_named(&page).unwrap();
        let borrowed: IngestPage<CellValue<'_>> = rmp_serde::from_slice(&payload).unwrap();
        let page: IngestPage = rmp_serde::from_slice(&payload).unwrap();
        assert_eq!(
            self.store.append_page(borrowed),
            self.reference.append_page(page)
        );
        assert_eq!(self.store.row_count(), self.reference.row_count());
    }

    /// Bounded pages put together are the ordinary pages, except for what they list as clipped.
    fn compare_bounded(&self, random: &mut Random, options: &ViewOptions) {
        let Ok(all) = self.reference.get_page(0, usize::MAX, options) else {
            return assert!(self.store.bounded_page(0, 10, options, 1 << 20).is_err());
        };
        let limit = 1 + random.below(300);
        let max_bytes = *random.pick(&[0, 100_000, 1 << 20, 4 << 20]);
        let mut offset = random.below(all.rows.len() + 1);
        for _ in 0..3 {
            let page = self
                .store
                .bounded_page(offset, limit, options, max_bytes)
                .unwrap();
            let length = serde_json::to_vec(&page).unwrap().len();
            assert!(length <= max_bytes.max(200_000), "{length} > {max_bytes}");
            let wanted = &all.rows[offset..(offset + limit).min(all.rows.len())];
            assert_eq!(page.visible_rows, all.visible_rows);
            assert_eq!(page.more, page.rows.len() < wanted.len());
            assert!(!page.rows.is_empty() || wanted.is_empty());
            let mut clipped = page.clipped.iter().peekable();
            for (row, (cells, expected)) in page.rows.iter().zip(wanted).enumerate() {
                for (column, (cell, expected)) in cells.iter().zip(expected).enumerate() {
                    let cut = clipped.next_if(|cut| (cut.row, cut.column) == (row, column));
                    let Some(cut) = cut else {
                        assert!(cell.clone().into_value() == *expected, "{row}/{column}");
                        continue;
                    };
                    let expected = match expected {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    let preview = cell.as_str().unwrap();
                    assert!(expected.starts_with(preview) && preview.len() < expected.len());
                    assert_eq!(cut.bytes, expected.len());
                    let part = 7 + random.below(100_000);
                    if part > 500 || expected.len() < 5000 {
                        assert!(read_cell(&self.store, column, cut.source, part) == expected);
                    }
                }
            }
            assert!(clipped.next().is_none());
            offset += page.rows.len();
        }
    }

    fn compare(&self, random: &mut Random, rows: &[Vec<Value>], columns: &[ColumnDefinition]) {
        let options = view(random, columns, rows);
        let context = || {
            let mut text = serde_json::to_string(&options).unwrap();
            text.truncate(2000);
            text
        };
        assert_eq!(
            self.store.count_rows(&options),
            self.reference.count_rows(&options),
            "count {}",
            context()
        );
        let offset = random.below(rows.len() + 2);
        let limit = random.below(150);
        for offset in [0, offset, rows.len().saturating_sub(limit)] {
            let expected = bytes(self.reference.get_page(offset, limit, &options));
            // The binding encodes the view; the owned page is the same thing copied out.
            assert!(
                bytes(self.store.view_page(offset, limit, &options)) == expected
                    && bytes(self.store.get_page(offset, limit, &options)) == expected,
                "page {offset}+{limit} {}",
                context()
            );
        }

        self.compare_bounded(random, &options);

        let profile = ColumnProfileRequest {
            clip: false,
            column: selector(random, columns),
            options: options.clone(),
            limit: *random.pick(&[0, 1, 3, 100, 500]),
        };
        assert!(
            settle(self.store.column_profile(profile.clone()))
                == settle(self.reference.column_profile(profile.clone())),
            "profile {:?} {}",
            profile.column,
            context()
        );

        // Filtering by a row that holds a value is filtering by the value.
        let clipped = self.store.column_profile(ColumnProfileRequest {
            clip: true,
            ..profile.clone()
        });
        if let Ok(clipped) = clipped {
            for value in clipped
                .values
                .iter()
                .filter(|value| value.bytes.is_some())
                .take(3)
            {
                let source = value.source.unwrap();
                let whole = read_cell(&self.store, clipped.column_index, source, 50_000);
                assert!(whole.starts_with(&value.label) && whole.len() == value.bytes.unwrap());
                let mut options = options.clone();
                // A profile ignores the order, even one by a column that does not exist.
                options.sort.clear();
                options.filters.push(FilterCriterion {
                    column: ColumnSelector::Index(clipped.column_index),
                    operator: FilterOperator::In,
                    value: None,
                    same_as: vec![source],
                    case_sensitive: true,
                });
                assert_eq!(self.store.count_rows(&options).unwrap(), value.count);
            }
        }

        let chart = ChartRequest {
            chart_type: *random.pick(&[
                ChartType::Bar,
                ChartType::Line,
                ChartType::Pie,
                ChartType::Scatter,
            ]),
            x_column: selector(random, columns),
            y_column: (!random.one_in(10)).then(|| selector(random, columns)),
            options: options.clone(),
            limit: random.one_in(2).then(|| random.below(60)),
        };
        assert!(
            bytes(self.store.chart(chart.clone())) == bytes(self.reference.chart(chart.clone())),
            "chart {:?} {}",
            chart.chart_type,
            context()
        );

        let path = |name: &str| self.directory.path().join(name);
        let text = |name: &str| path(name).to_str().unwrap().to_owned();
        let read = |name: &str| std::fs::read(path(name)).unwrap();
        let written = self.store.export_csv(&text("new.csv"), &options);
        assert_eq!(
            written,
            self.reference.export_csv(&text("old.csv"), &options)
        );
        if written.is_ok() {
            assert!(read("new.csv") == read("old.csv"), "CSV {}", context());
        }
        let written = self.store.export_json(&text("new.json"), &options);
        assert_eq!(
            written,
            self.reference.export_json(&text("old.json"), &options)
        );
        if written.is_ok() {
            assert!(read("new.json") == read("old.json"), "JSON {}", context());
        }
    }
}

fn run(seed: u64) {
    let random = &mut Random::new(seed);
    const FLAVORS: &[Flavor] = &[
        Flavor::Integers,
        Flavor::Numbers,
        Flavor::Words,
        Flavor::Wide,
        Flavor::Nested,
        Flavor::FewValues,
        Flavor::Anything,
    ];
    let width = 1 + random.below(5);
    let flavors: Vec<Flavor> = (0..width).map(|_| *random.pick(FLAVORS)).collect();
    let columns: Vec<ColumnDefinition> = (0..width)
        .map(|index| ColumnDefinition {
            name: format!("c{}", if random.one_in(8) { 0 } else { index }),
            column_type: random.pick(TYPES).map(str::to_owned),
        })
        .collect();
    // Some results cross several of the store's chunks of 1,024 rows.
    let total = match random.below(8) {
        0 => 1020 + random.below(10),
        1 => 2000 + random.below(1500),
        2 => random.below(3),
        _ => random.below(300),
    };
    let sparse = total > 600;

    let mut pair = Pair {
        // Half of the results are kept on disk as far as possible.
        store: match seed % 2 {
            0 => ResultStoreCore::new(),
            _ => ResultStoreCore::with_storage(Storage::new(StorageLimits {
                memory: 0,
                disk_reserve: 0,
                ..StorageLimits::default()
            })),
        },
        reference: reference::ResultStoreCore::new(),
        directory: tempfile::tempdir().unwrap(),
    };
    let mut rows: Vec<Vec<Value>> = Vec::new();
    loop {
        let length = (1 + random.below(if sparse { 700 } else { 90 })).min(total - rows.len());
        let page: Vec<Vec<Value>> = (0..length)
            .map(|_| {
                flavors
                    .iter()
                    .map(|&flavor| match flavor {
                        // Keeps large results quick to compare.
                        Flavor::Wide | Flavor::Anything | Flavor::Nested
                            if sparse && !random.one_in(20) =>
                        {
                            scalar(random)
                        }
                        flavor => cell(random, flavor),
                    })
                    .collect()
            })
            .collect();
        rows.extend(page.iter().cloned());
        pair.append(IngestPage {
            columns: columns.clone(),
            rows: page,
        });
        // A result is read while it is still loading.
        if random.one_in(4) {
            pair.compare(random, &rows, &columns);
        }
        if rows.len() == total {
            break;
        }
    }
    for _ in 0..4 {
        pair.compare(random, &rows, &columns);
    }
    pair.store.finalize().unwrap();
    pair.reference.finalize();
    for _ in 0..if sparse { 4 } else { 12 } {
        pair.compare(random, &rows, &columns);
    }
    pair.compare_everything(&rows);
}

impl Pair {
    /// Every stored value, in the order the rows arrived.
    fn compare_everything(&self, rows: &[Vec<Value>]) {
        let options = ViewOptions::default();
        assert!(
            bytes(self.store.get_page(0, rows.len(), &options))
                == bytes(self.reference.get_page(0, rows.len(), &options))
        );
    }
}

#[test]
fn matches_the_previous_store() {
    let seeds = std::env::var("DIFFERENTIAL_SEEDS")
        .ok()
        .and_then(|text| text.parse().ok())
        .unwrap_or(if cfg!(debug_assertions) { 5 } else { 100 });
    let next = std::sync::atomic::AtomicU64::new(0);
    let threads = std::thread::available_parallelism().map_or(1, |count| count.get().min(8));
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let seed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if seed >= seeds {
                    return;
                }
                let outcome = std::panic::catch_unwind(|| run(seed));
                assert!(outcome.is_ok(), "seed {seed}");
            });
        }
    });
}

/// A page the previous store rejects is rejected the same way and adds nothing.
#[test]
fn rejects_what_the_previous_store_rejects() {
    let columns = |names: &[&str]| -> Vec<ColumnDefinition> {
        names
            .iter()
            .map(|name| ColumnDefinition {
                name: (*name).to_owned(),
                column_type: None,
            })
            .collect()
    };
    let mut pair = Pair {
        store: ResultStoreCore::new(),
        reference: reference::ResultStoreCore::new(),
        directory: tempfile::tempdir().unwrap(),
    };
    let page = |names: &[&str], rows: Vec<Vec<Value>>| IngestPage {
        columns: columns(names),
        rows,
    };
    pair.append(page(&[], vec![]));
    pair.append(page(&[], vec![vec![]]));
    pair.append(page(&["a", "b"], vec![vec![json!(1), json!(2)]]));
    pair.append(page(&["a"], vec![vec![json!(1)]]));
    pair.append(page(&["a", "c"], vec![vec![json!(1), json!(2)]]));
    pair.append(page(&[], vec![vec![json!(3), json!(4)], vec![json!(5)]]));
    pair.append(page(&[], vec![vec![json!(6), json!(7)]]));
    pair.compare_everything(&vec![Vec::new(); 2]);
    pair.store.finalize().unwrap();
    pair.reference.finalize();
    pair.append(page(&[], vec![vec![json!(8), json!(9)]]));
}

/// MessagePack that no JSON value comes from must fail as it did before.
#[test]
fn borrowed_decoding_accepts_what_value_accepts() {
    let page = |cell: &[u8]| {
        // {"rows": [[cell]]}
        let mut payload = vec![0x81, 0xa4, b'r', b'o', b'w', b's', 0x91, 0x91];
        payload.extend_from_slice(cell);
        payload
    };
    let cells: &[&[u8]] = &[
        &[0xc0],
        &[0xc3],
        &[0xff],
        &[0xd3, 0x80, 0, 0, 0, 0, 0, 0, 0],
        &[0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
        &[0xca, 0x3f, 0xc0, 0, 0],
        &[0xcb, 0x7f, 0xf8, 0, 0, 0, 0, 0, 0],
        &[0xcb, 0x7f, 0xf0, 0, 0, 0, 0, 0, 0],
        &[0xa2, b'h', b'i'],
        &[0xa2, 0xff, 0xfe],
        &[0xc4, 0x02, 1, 2],
        &[0xd4, 0x05, 0x01],
        &[0x81, 0x01, 0x02],
        &[0x81, 0xa1, b'k', 0xc4, 0x00],
        &[0x92, 0x01],
    ];
    for cell in cells {
        let payload = page(cell);
        let borrowed = rmp_serde::from_slice::<IngestPage<CellValue<'_>>>(&payload)
            .map(|page| {
                page.rows
                    .into_iter()
                    .flatten()
                    .map(CellValue::into_value)
                    .collect::<Vec<_>>()
            })
            .map_err(|error| error.to_string());
        let owned = rmp_serde::from_slice::<IngestPage>(&payload)
            .map(|page| page.rows.into_iter().flatten().collect::<Vec<_>>())
            .map_err(|error| error.to_string());
        assert_eq!(borrowed, owned, "{cell:?}");
    }
}
