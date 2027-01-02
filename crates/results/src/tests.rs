use super::*;
use crate::types::{
    ChartRequest, ChartType, ColumnDefinition, ColumnProfileRequest, ColumnSelector,
    FilterCriterion, FilterOperator, IngestPage, SearchQuery, SortCriterion, SortDirection,
    ViewOptions,
};
use serde_json::json;

fn build_store() -> ResultStoreCore {
    let mut store = ResultStoreCore::default();
    store
        .append_page(IngestPage {
            columns: vec![
                ColumnDefinition {
                    name: "id".to_string(),
                    column_type: Some("bigint".to_string()),
                },
                ColumnDefinition {
                    name: "name".to_string(),
                    column_type: Some("varchar".to_string()),
                },
                ColumnDefinition {
                    name: "score".to_string(),
                    column_type: Some("double".to_string()),
                },
            ],
            rows: vec![
                vec![json!(2), json!("Bob"), json!(7.2)],
                vec![json!(1), json!("Alice"), json!(9.4)],
                vec![json!(3), json!("Carla"), Value::Null],
            ],
        })
        .expect("seed page should append");
    store
}

#[test]
fn builds_pages_from_columnar_storage() {
    let store = build_store();
    let response = store.get_page(0, 2, &ViewOptions::default()).unwrap();

    assert_eq!(response.columns.len(), 3);
    assert_eq!(response.rows.len(), 2);
    assert_eq!(response.rows[0][1], json!("Bob"));
    assert_eq!(response.total_rows, 3);
    assert_eq!(response.visible_rows, 3);
}

#[test]
fn cached_view_updates_after_append_and_rejects_invalid_pages_atomically() {
    let mut store = build_store();
    let options = ViewOptions::default();
    assert_eq!(store.count_rows(&options).unwrap(), 3);
    store
        .append_page(IngestPage {
            columns: vec![],
            rows: vec![vec![json!(4), json!("Dana"), json!(1.0)]],
        })
        .unwrap();
    assert_eq!(store.count_rows(&options).unwrap(), 4);
    assert_eq!(
        store.get_page(3, 100, &options).unwrap().rows[0][1],
        json!("Dana")
    );
    assert!(store
        .append_page(IngestPage {
            columns: vec![],
            rows: vec![vec![json!(5), json!("Eve"), json!(0)], vec![json!(6)]],
        })
        .is_err());
    assert_eq!(store.row_count(), 4);
    assert_eq!(store.count_rows(&options).unwrap(), 4);
}

#[test]
fn changing_views_and_export_preserve_values() {
    let store = build_store();
    let filtered = ViewOptions {
        search: Some(SearchQuery {
            query: "Alice".to_owned(),
            columns: vec![],
            case_sensitive: false,
        }),
        ..ViewOptions::default()
    };
    assert_eq!(store.count_rows(&filtered).unwrap(), 1);
    assert_eq!(store.count_rows(&ViewOptions::default()).unwrap(), 3);
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("result.json");
    assert_eq!(
        store
            .export_json(output.to_str().unwrap(), &filtered)
            .unwrap(),
        1
    );
    let value: Value = serde_json::from_str(&std::fs::read_to_string(output).unwrap()).unwrap();
    assert_eq!(value[0]["name"], json!("Alice"));
}

#[test]
fn filters_and_sorts_rows() {
    let store = build_store();
    let options = ViewOptions {
        filters: vec![FilterCriterion {
            same_as: Vec::new(),
            column: ColumnSelector::Name("name".to_string()),
            operator: FilterOperator::Contains,
            value: Some(json!("a")),
            case_sensitive: false,
        }],
        sort: vec![SortCriterion {
            column: ColumnSelector::Name("id".to_string()),
            direction: SortDirection::Asc,
            nulls: NullsPosition::Last,
        }],
        search: None,
    };

    let indices = store.build_view_indices(&options).expect("view indices");
    let rows = indices
        .iter()
        .map(|row_index| store.row_cells(*row_index))
        .collect::<Vec<_>>();

    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0][1].as_str(), Some("Alice"));
    assert_eq!(rows[1][1].as_str(), Some("Carla"));
}

#[test]
fn profiles_complete_filtered_sets_and_supports_multi_select() {
    let store = build_store();
    let profile = store
        .column_profile(ColumnProfileRequest {
            clip: false,
            column: ColumnSelector::Name("name".to_owned()),
            options: ViewOptions::default(),
            limit: 2,
        })
        .unwrap();
    assert_eq!(profile.visible_rows, 3);
    assert_eq!(profile.distinct_values, 3);
    assert_eq!(profile.values.len(), 2);
    assert!(profile.truncated);
    assert!(profile.values.iter().all(|value| value.count == 1));

    let selected = ViewOptions {
        filters: vec![FilterCriterion {
            same_as: Vec::new(),
            column: ColumnSelector::Name("name".to_owned()),
            operator: FilterOperator::In,
            value: Some(json!(["Alice", "Carla"])),
            case_sensitive: true,
        }],
        ..ViewOptions::default()
    };
    assert_eq!(store.count_rows(&selected).unwrap(), 2);

    let numeric = store
        .column_profile(ColumnProfileRequest {
            clip: false,
            column: ColumnSelector::Name("score".to_owned()),
            options: ViewOptions::default(),
            limit: 100,
        })
        .unwrap();
    assert_eq!(numeric.minimum, Some(json!(7.2)));
    assert_eq!(numeric.maximum, Some(json!(9.4)));
}

#[test]
fn filters_rows_with_search_terms() {
    let store = build_store();
    let options = ViewOptions {
        search: Some(SearchQuery {
            query: "bo".to_string(),
            columns: vec![],
            case_sensitive: false,
        }),
        ..ViewOptions::default()
    };

    let indices = store.build_view_indices(&options).expect("search indices");
    assert_eq!(indices.as_ref(), &vec![0]);
}

#[test]
fn builds_aggregated_chart_categories() {
    let store = build_store();
    let response = store
        .chart_rows(ChartRequest {
            chart_type: ChartType::Bar,
            x_column: ColumnSelector::Name("name".to_string()),
            y_column: Some(ColumnSelector::Name("score".to_string())),
            options: ViewOptions::default(),
            limit: Some(10),
        })
        .expect("chart response");

    assert_eq!(response.categories.len(), 2);
    assert_eq!(response.categories[0].label, "Alice");
    assert!((response.categories[0].value - 9.4).abs() < f64::EPSILON);
}

#[test]
fn samples_scatter_chart_points() {
    let mut store = ResultStoreCore::default();
    store
        .append_page(IngestPage {
            columns: vec![
                ColumnDefinition {
                    name: "x".to_string(),
                    column_type: Some("double".to_string()),
                },
                ColumnDefinition {
                    name: "y".to_string(),
                    column_type: Some("double".to_string()),
                },
            ],
            rows: (0..8)
                .map(|value| vec![json!(value), json!(value * 2)])
                .collect(),
        })
        .expect("seed page should append");

    let response = store
        .chart_rows(ChartRequest {
            chart_type: ChartType::Scatter,
            x_column: ColumnSelector::Name("x".to_string()),
            y_column: Some(ColumnSelector::Name("y".to_string())),
            options: ViewOptions::default(),
            limit: Some(4),
        })
        .expect("chart response");

    assert_eq!(response.points.len(), 4);
    assert!(response.truncated);
    assert_eq!(response.points[0].x, 0.0);
    assert_eq!(response.points[3].y, 14.0);
}

#[test]
fn text_codes_remain_distinct_while_numeric_strings_compare_exactly() {
    for (kind, expected_count) in [("varchar", 1), ("numeric(20, 2)", 3)] {
        let mut store = ResultStoreCore::new();
        store
            .append_page(IngestPage {
                columns: vec![ColumnDefinition {
                    name: "code".into(),
                    column_type: Some(kind.into()),
                }],
                rows: vec![vec![json!("001")], vec![json!("1")], vec![json!("1e0")]],
            })
            .unwrap();
        let options = ViewOptions {
            filters: vec![FilterCriterion {
                same_as: Vec::new(),
                column: ColumnSelector::Index(0),
                operator: FilterOperator::Eq,
                value: Some(json!("001")),
                case_sensitive: false,
            }],
            ..ViewOptions::default()
        };
        assert_eq!(store.count_rows(&options).unwrap(), expected_count);
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            store
                .export_json(dir.path().join("filtered.json").to_str().unwrap(), &options)
                .unwrap(),
            expected_count
        );
    }
    let mut store = ResultStoreCore::new();
    store
        .append_page(IngestPage {
            columns: vec![ColumnDefinition {
                name: "code".into(),
                column_type: Some("text".into()),
            }],
            rows: vec![vec![json!("2")], vec![json!("10")]],
        })
        .unwrap();
    let options = ViewOptions {
        sort: vec![SortCriterion {
            column: ColumnSelector::Index(0),
            direction: SortDirection::Asc,
            nulls: NullsPosition::Last,
        }],
        ..ViewOptions::default()
    };
    assert_eq!(
        store.get_page(0, 10, &options).unwrap().rows,
        vec![vec![json!("10")], vec![json!("2")]]
    );
}

#[test]
fn recent_views_are_reused_until_rows_are_appended() {
    let mut store = build_store();
    let by = |column: usize, direction| ViewOptions {
        sort: vec![SortCriterion {
            column: ColumnSelector::Index(column),
            direction,
            nulls: NullsPosition::Last,
        }],
        ..ViewOptions::default()
    };
    let first = store
        .build_view_indices(&by(0, SortDirection::Asc))
        .unwrap();
    store
        .build_view_indices(&by(0, SortDirection::Desc))
        .unwrap();
    store.build_view_indices(&ViewOptions::default()).unwrap();
    let again = store
        .build_view_indices(&by(0, SortDirection::Asc))
        .unwrap();
    assert!(Arc::ptr_eq(&first, &again), "a recent view was recomputed");

    for column in [1, 2] {
        store
            .build_view_indices(&by(column, SortDirection::Asc))
            .unwrap();
        store
            .build_view_indices(&by(column, SortDirection::Desc))
            .unwrap();
    }
    let evicted = store
        .build_view_indices(&by(0, SortDirection::Asc))
        .unwrap();
    assert!(!Arc::ptr_eq(&first, &evicted), "the cache is not bounded");

    let before = store.count_rows(&ViewOptions::default()).unwrap();
    let row = store
        .row_cells(0)
        .into_iter()
        .map(CellValue::into_value)
        .collect();
    store
        .append_page(IngestPage {
            columns: Vec::new(),
            rows: vec![row],
        })
        .unwrap();
    assert_eq!(
        store.count_rows(&ViewOptions::default()).unwrap(),
        before + 1
    );
}

/// The keyed sort must give the order `compare_values` gives, for every column
/// type, direction and null position, with and without secondary criteria.
#[test]
fn sorting_matches_a_compare_values_sort_for_every_criterion() {
    let cells = [
        Value::Null,
        json!(true),
        json!(false),
        json!(-2),
        json!(0),
        json!(3.5),
        json!("-2.0"),
        json!("0"),
        json!("3.50"),
        json!("10"),
        json!("9"),
        json!("9007199254740993"),
        json!("abc"),
        json!("ABC"),
        json!(""),
        json!([1]),
        json!({"a": 1}),
    ];
    let rows: Vec<Vec<Value>> = (0..3000usize)
        .map(|row| {
            vec![
                cells[(row * 7 + row / 17) % cells.len()].clone(),
                cells[(row * 5 + row / 3) % cells.len()].clone(),
                json!(row),
            ]
        })
        .collect();
    for kind in ["numeric", "text"] {
        let mut store = ResultStoreCore::new();
        store
            .append_page(IngestPage {
                columns: ["a", "b", "id"]
                    .map(|name| ColumnDefinition {
                        name: name.into(),
                        column_type: Some(kind.into()),
                    })
                    .to_vec(),
                rows: rows.clone(),
            })
            .unwrap();
        let mut criteria = Vec::new();
        for column in 0..2 {
            for direction in [SortDirection::Asc, SortDirection::Desc] {
                for nulls in [NullsPosition::First, NullsPosition::Last] {
                    criteria.push(SortCriterion {
                        column: ColumnSelector::Index(column),
                        direction,
                        nulls,
                    });
                }
            }
        }
        let mut sorts: Vec<Vec<SortCriterion>> = criteria.iter().map(|c| vec![c.clone()]).collect();
        for first in &criteria {
            sorts.extend(
                criteria
                    .iter()
                    .map(|then| vec![first.clone(), then.clone()]),
            );
        }
        for sort in sorts {
            let numeric_strings = kind == "numeric";
            let mut expected: Vec<usize> = (0..rows.len()).collect();
            expected.sort_by(|&left, &right| {
                for criterion in &sort {
                    let ColumnSelector::Index(column) = criterion.column else {
                        unreachable!()
                    };
                    let (a, b) = (&rows[left][column], &rows[right][column]);
                    let ordering = crate::view::compare_values(
                        &a.into(),
                        &b.into(),
                        criterion.nulls,
                        numeric_strings,
                    );
                    if ordering.is_ne() {
                        return match criterion.direction {
                            SortDirection::Desc if !a.is_null() && !b.is_null() => {
                                ordering.reverse()
                            }
                            _ => ordering,
                        };
                    }
                }
                left.cmp(&right)
            });
            let options = ViewOptions {
                sort,
                ..ViewOptions::default()
            };
            assert_eq!(
                *store.build_view_indices(&options).unwrap(),
                expected,
                "{kind} {:?}",
                options.sort
            );
        }
    }
}

#[test]
fn min_and_max_keep_the_first_of_equal_values() {
    let mut store = ResultStoreCore::new();
    let mut rows: Vec<Vec<Value>> = (0..20_000).map(|_| vec![json!("5")]).collect();
    rows[0] = vec![Value::Null];
    rows[7_000] = vec![json!("1.0")];
    rows[15_000] = vec![json!("1")];
    rows[9_000] = vec![json!("9")];
    rows[18_000] = vec![json!("9.00")];
    store
        .append_page(IngestPage {
            columns: vec![ColumnDefinition {
                name: "n".into(),
                column_type: Some("numeric".into()),
            }],
            rows,
        })
        .unwrap();
    let profile = store
        .column_profile(ColumnProfileRequest {
            clip: false,
            column: ColumnSelector::Index(0),
            options: ViewOptions::default(),
            limit: 10,
        })
        .unwrap();
    assert_eq!(profile.minimum, Some(json!("1.0")));
    assert_eq!(profile.maximum, Some(json!("9")));
}

#[test]
fn concurrent_readers_get_the_same_views() {
    let store = build_store();
    let views: Vec<ViewOptions> = [SortDirection::Asc, SortDirection::Desc]
        .into_iter()
        .flat_map(|direction| {
            (0..3).map(move |column| ViewOptions {
                sort: vec![SortCriterion {
                    column: ColumnSelector::Index(column),
                    direction,
                    nulls: NullsPosition::Last,
                }],
                ..ViewOptions::default()
            })
        })
        .collect();
    let expected: Vec<_> = views
        .iter()
        .map(|view| store.build_view_indices(view).unwrap())
        .collect();
    std::thread::scope(|scope| {
        for start in 0..4 {
            let (store, views, expected) = (&store, &views, &expected);
            scope.spawn(move || {
                for step in 0..200 {
                    let at = (start + step) % views.len();
                    assert_eq!(store.build_view_indices(&views[at]).unwrap(), expected[at]);
                }
            });
        }
    });
}

fn filled_store(rows: usize) -> DisposableStore {
    let store = DisposableStore::default();
    store
        .write(|core| {
            core.append_page(IngestPage {
                columns: vec![ColumnDefinition {
                    name: "n".into(),
                    column_type: Some("bigint".into()),
                }],
                rows: (0..rows).map(|row| vec![json!(row)]).collect(),
            })
        })
        .unwrap();
    store
}

#[test]
fn a_disposed_store_frees_its_rows_and_rejects_every_later_call() {
    let store = filled_store(10);
    let view = store
        .read(|core| core.build_view_indices(&ViewOptions::default()))
        .unwrap();
    let taken = store.take().expect("the first dispose returns the rows");
    assert_eq!(taken.row_count(), 10);
    drop(taken);
    assert_eq!(Arc::strong_count(&view), 1, "cached views were not freed");
    assert!(store.take().is_none(), "disposing twice is harmless");

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("out.csv");
    let errors = [
        store
            .read(|core| core.export_csv(path.to_str().unwrap(), &ViewOptions::default()))
            .unwrap_err(),
        store
            .read(|core| core.get_page(0, 1, &ViewOptions::default()).map(|_| 0))
            .unwrap_err(),
        store
            .write(|core| {
                core.finalize()?;
                Ok(0)
            })
            .unwrap_err(),
    ];
    for error in errors {
        assert!(error.reason.contains("disposed"), "{error}");
    }
    assert!(!path.exists(), "a rejected export must not leave a file");
}

#[test]
fn disposing_waits_for_a_call_in_progress() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let store = filled_store(5_000);
    let finished = AtomicBool::new(false);
    let (started, is_started) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let (store, finished) = (&store, &finished);
        scope.spawn(move || {
            store
                .read(|core| {
                    started.send(()).unwrap();
                    let page = core.get_page(0, 5_000, &ViewOptions::default())?;
                    assert_eq!(page.rows.len(), 5_000);
                    finished.store(true, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
        });
        is_started.recv().unwrap();
        assert!(store.take().is_some());
        assert!(finished.load(Ordering::SeqCst), "rows freed while in use");
    });
}

fn single_column(kind: &str, values: Vec<serde_json::Value>) -> ResultStoreCore {
    let mut store = ResultStoreCore::new();
    store
        .append_page(IngestPage {
            columns: vec![ColumnDefinition {
                name: "v".into(),
                column_type: Some(kind.into()),
            }],
            rows: values.into_iter().map(|value| vec![value]).collect(),
        })
        .unwrap();
    store
}

fn range(operator: FilterOperator, value: &str) -> ViewOptions {
    ViewOptions {
        filters: vec![FilterCriterion {
            same_as: Vec::new(),
            column: ColumnSelector::Index(0),
            operator,
            value: Some(json!(value)),
            case_sensitive: false,
        }],
        ..ViewOptions::default()
    }
}

#[test]
fn null_is_never_inside_a_range() {
    for kind in ["numeric", "text"] {
        let store = single_column(kind, vec![json!("1"), json!(null), json!("3")]);
        for (operator, expected) in [
            (FilterOperator::Gt, 1),
            (FilterOperator::Gte, 2),
            (FilterOperator::Lt, 0),
            (FilterOperator::Lte, 1),
        ] {
            assert_eq!(
                store.count_rows(&range(operator, "1")).unwrap(),
                expected,
                "{kind} {operator:?}"
            );
        }
    }
}

#[test]
fn offset_times_compare_as_instants() {
    let early = json!("2024-03-01 01:30:00.0000001 +02:00"); // 23:30 UTC on 29 February
    let late = json!("2024-02-29 23:45:00.0000000 +00:00");
    let last = json!("9999-12-31 23:59:59.9999999 -05:00");
    let store = single_column(
        "datetimeoffset",
        vec![last.clone(), late.clone(), json!(null), early.clone()],
    );
    let page = store
        .get_page(
            0,
            10,
            &ViewOptions {
                sort: vec![SortCriterion {
                    column: ColumnSelector::Index(0),
                    direction: SortDirection::Asc,
                    nulls: NullsPosition::Last,
                }],
                ..ViewOptions::default()
            },
        )
        .unwrap();
    assert_eq!(
        page.rows,
        vec![vec![early], vec![late], vec![last], vec![json!(null)]]
    );
    assert_eq!(
        store
            .count_rows(&range(FilterOperator::Gte, "2024-02-29 23:45"))
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .count_rows(&range(FilterOperator::Lt, "2024-03-01"))
            .unwrap(),
        2
    );
}
