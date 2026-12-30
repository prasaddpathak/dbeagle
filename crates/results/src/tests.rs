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
    let response = store.build_page_response(0, 2, &[0, 1, 2]);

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
        .map(|row_index| store.materialize_row(*row_index))
        .collect::<Vec<_>>();

    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0][1], json!("Alice"));
    assert_eq!(rows[1][1], json!("Carla"));
}

#[test]
fn profiles_complete_filtered_sets_and_supports_multi_select() {
    let store = build_store();
    let profile = store
        .column_profile(ColumnProfileRequest {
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
