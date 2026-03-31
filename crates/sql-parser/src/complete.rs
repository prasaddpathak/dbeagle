use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sqlparser::{
    ast::{Ident, ObjectName, ObjectNamePart, Query, SetExpr, Statement, TableFactor, TableWithJoins},
    parser::Parser,
};

use crate::{
    dialect::{with_parser_dialect, SqlDialectName},
    error::ParserResult,
    metadata::{with_completion_metadata, CompletionCatalog, CompletionColumn, CompletionMetadataIndex, CompletionSchema, CompletionTable, RelationType},
    split::split_sql_statements,
};

const COMPLETION_PLACEHOLDER_IDENTIFIER: &str = "dbeagle_completion";
const SQL_KEYWORDS: &[&str] = &[
    "SELECT",
    "FROM",
    "WHERE",
    "JOIN",
    "LEFT JOIN",
    "RIGHT JOIN",
    "INNER JOIN",
    "FULL JOIN",
    "ON",
    "WITH",
    "AS",
    "GROUP BY",
    "ORDER BY",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "DISTINCT",
    "UNION",
    "ALL",
    "CASE",
    "WHEN",
    "THEN",
    "ELSE",
    "END",
    "AND",
    "OR",
    "NOT",
    "NULL",
    "IS",
    "IN",
    "EXISTS",
    "BETWEEN",
    "LIKE",
    "DESC",
    "ASC",
];

const TRINO_FUNCTIONS: &[(&str, &str, &str)] = &[
    ("approx_distinct", "approx_distinct(x)", "Estimate the number of distinct input values."),
    ("array_agg", "array_agg(x)", "Aggregate values into an array."),
    ("cardinality", "cardinality(x)", "Return the number of elements in an array or map."),
    ("coalesce", "coalesce(value1, value2, ...)", "Return the first non-null argument."),
    ("count_if", "count_if(condition)", "Count rows where the condition evaluates to true."),
    ("current_catalog", "current_catalog()", "Return the active catalog name."),
    ("current_schema", "current_schema()", "Return the active schema name."),
    ("date_add", "date_add('unit', value, timestamp)", "Add a time interval to a date or timestamp."),
    ("date_diff", "date_diff('unit', timestamp1, timestamp2)", "Measure the interval between two dates or timestamps."),
    ("date_trunc", "date_trunc('unit', timestamp)", "Truncate a timestamp to the requested unit."),
    ("format_datetime", "format_datetime(timestamp, format)", "Render a timestamp as a formatted string."),
    ("from_iso8601_timestamp", "from_iso8601_timestamp(string)", "Parse an ISO-8601 timestamp string."),
    ("json_extract", "json_extract(json, json_path)", "Read JSON content using a JSON path expression."),
    ("json_extract_scalar", "json_extract_scalar(json, json_path)", "Read a scalar JSON value as text."),
    ("map_agg", "map_agg(key, value)", "Aggregate key-value pairs into a map."),
    ("regexp_extract", "regexp_extract(string, pattern)", "Extract the first substring matched by a regular expression."),
    ("regexp_replace", "regexp_replace(string, pattern, replacement)", "Replace regular expression matches in a string."),
    ("try_cast", "try_cast(value AS type)", "Cast a value and return null instead of failing on errors."),
    ("unnest", "unnest(array_or_map)", "Expand arrays or maps into rows."),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionContext {
    pub dialect: SqlDialectName,
    pub cursor_offset: usize,
    pub current_word: String,
    pub preceding_keyword: Option<String>,
    pub clause: &'static str,
    pub expects_identifier: bool,
    pub expects_relation: bool,
    pub expects_column: bool,
    pub within_string: bool,
    pub within_quoted_identifier: bool,
    pub parenthesis_depth: usize,
    pub suggestion_kinds: Vec<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionSuggestion {
    pub label: String,
    pub kind: &'static str,
    pub detail: Option<String>,
    pub documentation: Option<String>,
    pub insert_text: String,
    pub filter_text: Option<String>,
    pub sort_text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionResult {
    pub items: Vec<CompletionSuggestion>,
    pub is_incomplete: bool,
}

#[derive(Debug, Default)]
struct IdentifierReference {
    current_word: String,
    qualifier_segments: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RelationReference {
    parts: Vec<String>,
}

#[derive(Debug, Default)]
struct AliasAnalysis {
    known_qualifiers: HashSet<String>,
    qualifier_relations: HashMap<String, Vec<RelationReference>>,
    scoped_relations: Vec<RelationReference>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CompletionGroup {
    Metadata,
    Function,
    Keyword,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RelationInsertMode {
    TableOnly,
    SchemaQualified,
}

pub fn completion_context(
    sql: &str,
    cursor_offset: usize,
    dialect: SqlDialectName,
) -> CompletionContext {
    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    enum ScanState {
        Normal,
        SingleQuote,
        DoubleQuote,
        BacktickQuote,
        LineComment,
        BlockComment(u32),
    }

    let safe_cursor = sql
        .char_indices()
        .map(|(index, _)| index)
        .chain(std::iter::once(sql.len()))
        .take_while(|index| *index <= cursor_offset.min(sql.len()))
        .last()
        .unwrap_or(0);
    let prefix = &sql[..safe_cursor];

    let mut state = ScanState::Normal;
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut parenthesis_depth = 0usize;
    let mut chars = prefix.chars().peekable();

    while let Some(ch) = chars.next() {
        match state {
            ScanState::Normal => match ch {
                '\'' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::SingleQuote;
                }
                '"' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::DoubleQuote;
                }
                '`' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::BacktickQuote;
                }
                '-' if matches!(chars.peek(), Some('-')) => {
                    flush_current(&mut current, &mut tokens);
                    chars.next();
                    state = ScanState::LineComment;
                }
                '/' if matches!(chars.peek(), Some('*')) => {
                    flush_current(&mut current, &mut tokens);
                    chars.next();
                    state = ScanState::BlockComment(1);
                }
                '(' => {
                    flush_current(&mut current, &mut tokens);
                    parenthesis_depth += 1;
                    tokens.push("(".to_string());
                }
                ')' => {
                    flush_current(&mut current, &mut tokens);
                    parenthesis_depth = parenthesis_depth.saturating_sub(1);
                    tokens.push(")".to_string());
                }
                '.' | ',' => {
                    flush_current(&mut current, &mut tokens);
                    tokens.push(ch.to_string());
                }
                _ if is_word_character(ch) => current.push(ch),
                _ => flush_current(&mut current, &mut tokens),
            },
            ScanState::SingleQuote => {
                if ch == '\'' {
                    if matches!(chars.peek(), Some('\'')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::DoubleQuote => {
                if ch == '"' {
                    if matches!(chars.peek(), Some('"')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::BacktickQuote => {
                if ch == '`' {
                    if matches!(chars.peek(), Some('`')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::LineComment => {
                if ch == '\n' {
                    state = ScanState::Normal;
                }
            }
            ScanState::BlockComment(depth) => {
                if ch == '/' && matches!(chars.peek(), Some('*')) {
                    chars.next();
                    state = ScanState::BlockComment(depth + 1);
                } else if ch == '*' && matches!(chars.peek(), Some('/')) {
                    chars.next();
                    if depth == 1 {
                        state = ScanState::Normal;
                    } else {
                        state = ScanState::BlockComment(depth - 1);
                    }
                }
            }
        }
    }

    let current_word = if state == ScanState::Normal {
        current.clone()
    } else {
        String::new()
    };

    let preceding_keyword = tokens
        .iter()
        .rev()
        .find(|token| is_keyword(token))
        .map(|token| token.to_ascii_uppercase());

    let clause = detect_clause(&tokens);
    let expects_identifier =
        matches!(tokens.last().map(String::as_str), Some(".") | Some(",")) || !current_word.is_empty();
    let expects_relation = matches!(
        preceding_keyword.as_deref(),
        Some("FROM") | Some("JOIN") | Some("USE") | Some("TABLE") | Some("INTO")
    );
    let expects_column = !expects_relation
        && matches!(
            clause,
            "select" | "where" | "having" | "group_by" | "order_by" | "join_condition"
        );
    let within_string = state == ScanState::SingleQuote;
    let within_quoted_identifier = matches!(state, ScanState::DoubleQuote | ScanState::BacktickQuote);
    let suggestion_kinds = if within_string {
        Vec::new()
    } else if expects_relation {
        vec!["catalog", "schema", "table", "view"]
    } else if expects_column || matches!(tokens.last().map(String::as_str), Some(".")) {
        vec!["column", "function", "keyword"]
    } else {
        vec!["keyword", "function", "table", "view"]
    };

    CompletionContext {
        dialect,
        cursor_offset: safe_cursor,
        current_word,
        preceding_keyword,
        clause,
        expects_identifier,
        expects_relation,
        expects_column,
        within_string,
        within_quoted_identifier,
        parenthesis_depth,
        suggestion_kinds,
    }
}

pub fn complete_with_metadata(
    connection_id: &str,
    sql: &str,
    cursor_offset: usize,
    dialect: SqlDialectName,
    default_catalog: Option<&str>,
    default_schema: Option<&str>,
    max_items: usize,
) -> ParserResult<CompletionResult> {
    let context = completion_context(sql, cursor_offset, dialect);
    if context.within_string
        || context.within_quoted_identifier
        || is_suppressed_after_as(sql, cursor_offset)
    {
        return Ok(CompletionResult {
            items: Vec::new(),
            is_incomplete: false,
        });
    }

    let reference = extract_identifier_reference(sql, cursor_offset, &context.current_word);
    let alias_analysis =
        if !context.expects_relation && (context.expects_column || !reference.qualifier_segments.is_empty()) {
            build_alias_analysis_for_cursor(sql, cursor_offset, dialect)
        } else {
            None
        };

    let mut items = HashMap::new();
    if reference.qualifier_segments.is_empty() {
        add_keyword_items(&mut items, &context);
        add_function_items(&mut items, &context);
    }

    with_completion_metadata(connection_id, |metadata| {
        if let Some(metadata) = metadata {
            if reference.qualifier_segments.is_empty() {
                add_unqualified_metadata_items(
                    &mut items,
                    metadata,
                    &context,
                    alias_analysis.as_ref(),
                    default_catalog,
                    default_schema,
                );
            } else {
                add_qualified_metadata_items(
                    &mut items,
                    metadata,
                    &context,
                    &reference,
                    alias_analysis.as_ref(),
                    default_catalog,
                    default_schema,
                );
            }
        }
    });

    let mut sorted_items = items.into_values().collect::<Vec<_>>();
    sorted_items.sort_by(|left, right| left.sort_text.cmp(&right.sort_text));
    let capped_item_count = max_items.max(1);
    let is_incomplete = sorted_items.len() > capped_item_count;
    sorted_items.truncate(capped_item_count);

    Ok(CompletionResult {
        items: sorted_items,
        is_incomplete,
    })
}

fn add_unqualified_metadata_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    metadata: &CompletionMetadataIndex,
    context: &CompletionContext,
    alias_analysis: Option<&AliasAnalysis>,
    default_catalog: Option<&str>,
    default_schema: Option<&str>,
) {
    let current_word = context.current_word.as_str();
    if context.suggestion_kinds.contains(&"catalog") {
        add_catalog_items(items, metadata.catalogs(), current_word);
    }

    let Some(effective_catalog) = resolve_effective_catalog(metadata, default_catalog) else {
        return;
    };

    let schemas = metadata.schemas_for_catalog(&effective_catalog);
    if context.suggestion_kinds.contains(&"schema") {
        add_schema_items(items, &schemas, current_word);
    }

    if context.suggestion_kinds.contains(&"table") || context.suggestion_kinds.contains(&"view") {
        let effective_schema = resolve_effective_schema(metadata, &effective_catalog, default_schema);
        let relations = if let Some(effective_schema) = effective_schema {
            metadata.tables_for_schema(&effective_catalog, &effective_schema)
        } else {
            schemas
                .iter()
                .flat_map(|schema| metadata.tables_for_schema(&schema.catalog, &schema.name))
                .collect()
        };
        add_relation_items(
            items,
            &relations,
            current_word,
            if resolve_effective_schema(metadata, &effective_catalog, default_schema).is_some() {
                RelationInsertMode::TableOnly
            } else {
                RelationInsertMode::SchemaQualified
            },
        );
    }

    if context.suggestion_kinds.contains(&"column") {
        if let Some(alias_analysis) = alias_analysis {
            if add_columns_for_relations(
                items,
                metadata,
                &alias_analysis.scoped_relations,
                current_word,
                default_catalog,
                default_schema,
            ) > 0
            {
                return;
            }
        }

        let Some(effective_schema) = resolve_effective_schema(metadata, &effective_catalog, default_schema) else {
            return;
        };
        let columns = metadata.columns_for_schema(&effective_catalog, &effective_schema);
        add_column_items(items, &columns, current_word);
    }
}

fn add_qualified_metadata_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    metadata: &CompletionMetadataIndex,
    context: &CompletionContext,
    reference: &IdentifierReference,
    alias_analysis: Option<&AliasAnalysis>,
    default_catalog: Option<&str>,
    default_schema: Option<&str>,
) {
    let effective_catalog = resolve_effective_catalog(metadata, default_catalog);
    let effective_schema =
        effective_catalog.as_ref().and_then(|catalog| resolve_effective_schema(metadata, catalog, default_schema));

    let first_qualifier = reference.qualifier_segments.first().map(String::as_str).unwrap_or_default();
    let second_qualifier = reference.qualifier_segments.get(1).map(String::as_str).unwrap_or_default();
    let third_qualifier = reference.qualifier_segments.get(2).map(String::as_str).unwrap_or_default();

    if reference.qualifier_segments.len() == 1 {
        let alias_relations = alias_analysis
            .and_then(|analysis| analysis.qualifier_relations.get(&normalize_lookup_key(first_qualifier)));
        if alias_analysis
            .map(|analysis| analysis.known_qualifiers.contains(&normalize_lookup_key(first_qualifier)))
            .unwrap_or(false)
            && alias_relations.is_none()
        {
            return;
        }
        if let Some(alias_relations) = alias_relations {
            let added = add_columns_for_relations(
                items,
                metadata,
                alias_relations,
                reference.current_word.as_str(),
                effective_catalog.as_deref(),
                effective_schema.as_deref(),
            );
            if added > 0
                || alias_analysis
                    .map(|analysis| analysis.known_qualifiers.contains(&normalize_lookup_key(first_qualifier)))
                    .unwrap_or(false)
            {
                return;
            }
        }

        if !context.expects_relation {
            if let (Some(catalog), Some(schema)) = (effective_catalog.as_deref(), effective_schema.as_deref()) {
                let columns = metadata.columns_for_table(catalog, schema, first_qualifier);
                if add_column_items(items, &columns, reference.current_word.as_str()) > 0 {
                    return;
                }
            }
        }

        if let Some(catalog) = effective_catalog.as_deref() {
            let tables = metadata.tables_for_schema(catalog, first_qualifier);
            if add_relation_items(
                items,
                &tables,
                reference.current_word.as_str(),
                RelationInsertMode::TableOnly,
            ) > 0
            {
                return;
            }
        }

        let schemas = metadata.schemas_for_catalog(first_qualifier);
        add_schema_items(items, &schemas, reference.current_word.as_str());
        return;
    }

    if reference.qualifier_segments.len() == 2 {
        if !context.expects_relation {
            if let Some(catalog) = effective_catalog.as_deref() {
                let columns = metadata.columns_for_table(catalog, first_qualifier, second_qualifier);
                if add_column_items(items, &columns, reference.current_word.as_str()) > 0 {
                    return;
                }
            }
        }

        let tables = metadata.tables_for_schema(first_qualifier, second_qualifier);
        add_relation_items(
            items,
            &tables,
            reference.current_word.as_str(),
            RelationInsertMode::TableOnly,
        );
        return;
    }

    if reference.qualifier_segments.len() >= 3 && !context.expects_relation {
        let columns = metadata.columns_for_table(first_qualifier, second_qualifier, third_qualifier);
        add_column_items(items, &columns, reference.current_word.as_str());
    }
}

fn add_keyword_items(items: &mut HashMap<String, CompletionSuggestion>, context: &CompletionContext) {
    if !context.suggestion_kinds.contains(&"keyword") {
        return;
    }

    for keyword in SQL_KEYWORDS {
        if !matches_prefix(keyword, &context.current_word) {
            continue;
        }

        add_item(
            items,
            format!("keyword:{keyword}"),
            CompletionSuggestion {
                label: (*keyword).to_string(),
                kind: "keyword",
                detail: Some("SQL keyword".to_string()),
                documentation: Some(format!(
                    "Keyword for {} SQL authoring.",
                    dialect_label(context.dialect)
                )),
                insert_text: (*keyword).to_string(),
                filter_text: None,
                sort_text: to_sort_text(CompletionGroup::Keyword, keyword),
            },
        );
    }
}

fn add_function_items(items: &mut HashMap<String, CompletionSuggestion>, context: &CompletionContext) {
    if !context.suggestion_kinds.contains(&"function") {
        return;
    }

    for (name, signature, description) in TRINO_FUNCTIONS {
        if !matches_prefix(name, &context.current_word) {
            continue;
        }

        add_item(
            items,
            format!("function:{name}"),
            CompletionSuggestion {
                label: (*name).to_string(),
                kind: "function",
                detail: Some((*signature).to_string()),
                documentation: Some((*description).to_string()),
                insert_text: (*name).to_string(),
                filter_text: None,
                sort_text: to_sort_text(CompletionGroup::Function, name),
            },
        );
    }
}

fn add_catalog_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    catalogs: &[CompletionCatalog],
    current_word: &str,
) -> usize {
    let mut added = 0;
    for catalog in catalogs {
        if !matches_prefix(&catalog.name, current_word) {
            continue;
        }

        add_item(
            items,
            format!("catalog:{}", catalog.name),
            CompletionSuggestion {
                label: catalog.name.clone(),
                kind: "catalog",
                detail: Some("Catalog".to_string()),
                documentation: Some(format!("Catalog `{}`", catalog.name)),
                insert_text: quote_identifier_part(&catalog.name),
                filter_text: None,
                sort_text: to_sort_text(CompletionGroup::Metadata, &catalog.name),
            },
        );
        added += 1;
    }

    added
}

fn add_schema_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    schemas: &[&CompletionSchema],
    current_word: &str,
) -> usize {
    let mut added = 0;
    for schema in schemas {
        if !matches_prefix(&schema.name, current_word) {
            continue;
        }

        add_item(
            items,
            format!("schema:{}:{}", schema.catalog, schema.name),
            CompletionSuggestion {
                label: schema.name.clone(),
                kind: "schema",
                detail: Some(format!("{} • schema", schema.catalog)),
                documentation: Some(format!("Schema `{}.{}`", schema.catalog, schema.name)),
                insert_text: quote_identifier_part(&schema.name),
                filter_text: None,
                sort_text: to_sort_text(
                    CompletionGroup::Metadata,
                    &format!("{}.{}", schema.catalog, schema.name),
                ),
            },
        );
        added += 1;
    }

    added
}

fn add_relation_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    relations: &[&CompletionTable],
    current_word: &str,
    insert_mode: RelationInsertMode,
) -> usize {
    let mut added = 0;
    for relation in relations {
        let label = match insert_mode {
            RelationInsertMode::TableOnly => relation.name.clone(),
            RelationInsertMode::SchemaQualified => format!("{}.{}", relation.schema, relation.name),
        };

        if !matches_prefix(&label, current_word) && !matches_prefix(&relation.name, current_word) {
            continue;
        }

        let insert_parts = match insert_mode {
            RelationInsertMode::TableOnly => vec![relation.name.clone()],
            RelationInsertMode::SchemaQualified => vec![relation.schema.clone(), relation.name.clone()],
        };
        let relation_kind = match relation.r#type {
            RelationType::Table => "table",
            RelationType::View => "view",
        };
        add_item(
            items,
            format!(
                "relation:{}:{}:{}:{}",
                relation.catalog,
                relation.schema,
                relation.name,
                relation_kind
            ),
            CompletionSuggestion {
                label: label.clone(),
                kind: relation_kind,
                detail: Some(format!(
                    "{}.{} • {}",
                    relation.catalog, relation.schema, relation_kind
                )),
                documentation: Some(format!(
                    "{} `{}.{}.{}`",
                    if relation_kind == "view" { "View" } else { "Table" },
                    relation.catalog,
                    relation.schema,
                    relation.name
                )),
                insert_text: join_qualified_identifier(&insert_parts),
                filter_text: Some(format!("{label} {}", relation.name)),
                sort_text: to_sort_text(
                    CompletionGroup::Metadata,
                    &format!("{}.{}.{}", relation.catalog, relation.schema, relation.name),
                ),
            },
        );
        added += 1;
    }

    added
}

fn add_column_items(
    items: &mut HashMap<String, CompletionSuggestion>,
    columns: &[&CompletionColumn],
    current_word: &str,
) -> usize {
    let mut added = 0;
    for column in columns {
        if !matches_prefix(&column.name, current_word) {
            continue;
        }

        add_item(
            items,
            format!(
                "column:{}:{}:{}:{}",
                column.catalog, column.schema, column.table, column.name
            ),
            CompletionSuggestion {
                label: column.name.clone(),
                kind: "column",
                detail: Some(format!("{} • {}", column.table, column.r#type)),
                documentation: Some(format!(
                    "Column `{}.{}.{}.{}`{}",
                    column.catalog,
                    column.schema,
                    column.table,
                    column.name,
                    if column.nullable.unwrap_or(false) {
                        " (nullable)"
                    } else {
                        ""
                    }
                )),
                insert_text: quote_identifier_part(&column.name),
                filter_text: None,
                sort_text: to_sort_text(
                    CompletionGroup::Metadata,
                    &format!("{}:{}", column.name, column.table),
                ),
            },
        );
        added += 1;
    }

    added
}

fn add_columns_for_relations(
    items: &mut HashMap<String, CompletionSuggestion>,
    metadata: &CompletionMetadataIndex,
    relations: &[RelationReference],
    current_word: &str,
    default_catalog: Option<&str>,
    default_schema: Option<&str>,
) -> usize {
    let mut relation_columns = Vec::new();
    for relation in relations {
        for (catalog, schema, table) in
            resolve_relation_targets(metadata, relation, default_catalog, default_schema)
        {
            relation_columns.extend(metadata.columns_for_table(&catalog, &schema, &table));
        }
    }

    add_column_items(items, &relation_columns, current_word)
}

fn resolve_relation_targets(
    metadata: &CompletionMetadataIndex,
    relation: &RelationReference,
    default_catalog: Option<&str>,
    default_schema: Option<&str>,
) -> Vec<(String, String, String)> {
    if relation.parts.len() == 3 {
        return vec![(
            relation.parts[0].clone(),
            relation.parts[1].clone(),
            relation.parts[2].clone(),
        )];
    }

    if relation.parts.len() == 2 {
        if let Some(effective_catalog) = resolve_effective_catalog(metadata, default_catalog) {
            return vec![(
                effective_catalog,
                relation.parts[0].clone(),
                relation.parts[1].clone(),
            )];
        }
    }

    if relation.parts.len() == 1 {
        if let Some(effective_catalog) = resolve_effective_catalog(metadata, default_catalog) {
            if let Some(effective_schema) =
                resolve_effective_schema(metadata, &effective_catalog, default_schema)
            {
                return vec![(effective_catalog, effective_schema, relation.parts[0].clone())];
            }
        }
    }

    Vec::new()
}

fn resolve_effective_catalog(
    metadata: &CompletionMetadataIndex,
    default_catalog: Option<&str>,
) -> Option<String> {
    if let Some(default_catalog) = default_catalog {
        if metadata.has_catalog(default_catalog) {
            return Some(default_catalog.to_string());
        }
    }

    if metadata.catalogs().len() == 1 {
        return metadata.catalogs().first().map(|catalog| catalog.name.clone());
    }

    None
}

fn resolve_effective_schema(
    metadata: &CompletionMetadataIndex,
    catalog: &str,
    default_schema: Option<&str>,
) -> Option<String> {
    let schemas = metadata.schemas_for_catalog(catalog);
    if let Some(default_schema) = default_schema {
        if schemas
            .iter()
            .any(|schema| schema.name.eq_ignore_ascii_case(default_schema))
        {
            return Some(default_schema.to_string());
        }
    }

    if schemas.len() == 1 {
        return schemas.first().map(|schema| schema.name.clone());
    }

    None
}

fn build_alias_analysis_for_cursor(
    sql: &str,
    cursor_offset: usize,
    dialect: SqlDialectName,
) -> Option<AliasAnalysis> {
    let placeholder_sql = create_completion_placeholder_sql(sql, cursor_offset);
    for candidate in [sql.to_string(), placeholder_sql] {
        let fragments = split_sql_statements(&candidate);
        let Ok(statements) = with_parser_dialect(dialect, |parser_dialect| {
            Parser::parse_sql(parser_dialect, &candidate)
        }) else {
            continue;
        };
        let Some(statement) = resolve_statement_at_cursor(&statements, &fragments, cursor_offset) else {
            continue;
        };
        if let Statement::Query(query) = statement {
            let mut analysis = AliasAnalysis::default();
            collect_query_aliases(query, &mut analysis, &HashSet::new());
            return Some(analysis);
        }
    }

    None
}

fn resolve_statement_at_cursor<'a>(
    statements: &'a [Statement],
    fragments: &[crate::split::SplitStatement],
    cursor_offset: usize,
) -> Option<&'a Statement> {
    for (index, fragment) in fragments.iter().enumerate() {
        if cursor_offset >= fragment.start_offset && cursor_offset <= fragment.end_offset {
            return statements.get(index);
        }
    }

    statements.last()
}

fn collect_query_aliases(
    query: &Query,
    analysis: &mut AliasAnalysis,
    inherited_cte_names: &HashSet<String>,
) {
    let mut cte_names = inherited_cte_names.clone();
    if let Some(with_clause) = &query.with {
        for cte in &with_clause.cte_tables {
            let cte_name = normalize_lookup_key(&cte.alias.name.value);
            cte_names.insert(cte_name.clone());
            analysis.known_qualifiers.insert(cte_name);
        }
    }

    collect_set_expr_aliases(&query.body, analysis, &cte_names);
}

fn collect_set_expr_aliases(
    set_expr: &SetExpr,
    analysis: &mut AliasAnalysis,
    cte_names: &HashSet<String>,
) {
    match set_expr {
        SetExpr::Select(select) => collect_select_aliases(select, analysis, cte_names),
        SetExpr::Query(query) => collect_query_aliases(query, analysis, cte_names),
        SetExpr::SetOperation { left, right, .. } => {
            collect_set_expr_aliases(left, analysis, cte_names);
            collect_set_expr_aliases(right, analysis, cte_names);
        }
        _ => {}
    }
}

fn collect_select_aliases(
    select: &sqlparser::ast::Select,
    analysis: &mut AliasAnalysis,
    cte_names: &HashSet<String>,
) {
    for table_with_joins in &select.from {
        collect_table_with_joins_aliases(table_with_joins, analysis, cte_names);
    }
}

fn collect_table_with_joins_aliases(
    table_with_joins: &TableWithJoins,
    analysis: &mut AliasAnalysis,
    cte_names: &HashSet<String>,
) {
    collect_table_factor_aliases(&table_with_joins.relation, analysis, cte_names);
    for join in &table_with_joins.joins {
        collect_table_factor_aliases(&join.relation, analysis, cte_names);
    }
}

fn collect_table_factor_aliases(
    factor: &TableFactor,
    analysis: &mut AliasAnalysis,
    cte_names: &HashSet<String>,
) {
    match factor {
        TableFactor::Table { name, alias, .. } => {
            let parts = object_name_parts(name);
            let is_cte = parts.len() == 1
                && parts
                    .first()
                    .map(|part| cte_names.contains(&normalize_lookup_key(part)))
                    .unwrap_or(false);
            if is_cte {
                if let Some(alias) = alias {
                    register_known_qualifier(analysis, &alias.name);
                }
                return;
            }

            let relation = RelationReference { parts };
            if let Some(alias) = alias {
                register_alias_relation(analysis, &alias.name, relation.clone());
            }
            append_relation_reference(&mut analysis.scoped_relations, relation);
        }
        TableFactor::Derived { alias, .. }
        | TableFactor::TableFunction { alias, .. }
        | TableFactor::Function { alias, .. }
        | TableFactor::UNNEST { alias, .. }
        | TableFactor::JsonTable { alias, .. }
        | TableFactor::OpenJsonTable { alias, .. }
        | TableFactor::XmlTable { alias, .. }
        | TableFactor::SemanticView { alias, .. } => {
            if let Some(alias) = alias {
                register_known_qualifier(analysis, &alias.name);
            }
        }
        TableFactor::NestedJoin {
            table_with_joins,
            alias,
        } => {
            collect_table_with_joins_aliases(table_with_joins, analysis, cte_names);
            if let Some(alias) = alias {
                register_known_qualifier(analysis, &alias.name);
            }
        }
        TableFactor::Pivot { table, alias, .. }
        | TableFactor::Unpivot { table, alias, .. }
        | TableFactor::MatchRecognize { table, alias, .. } => {
            collect_table_factor_aliases(table, analysis, cte_names);
            if let Some(alias) = alias {
                register_known_qualifier(analysis, &alias.name);
            }
        }
    }
}

fn register_known_qualifier(analysis: &mut AliasAnalysis, identifier: &Ident) {
    analysis
        .known_qualifiers
        .insert(normalize_lookup_key(&identifier.value));
}

fn register_alias_relation(
    analysis: &mut AliasAnalysis,
    identifier: &Ident,
    relation: RelationReference,
) {
    let key = normalize_lookup_key(&identifier.value);
    analysis.known_qualifiers.insert(key.clone());
    let relations = analysis
        .qualifier_relations
        .entry(key)
        .or_insert_with(Vec::new);
    append_relation_reference(relations, relation);
}

fn append_relation_reference(target: &mut Vec<RelationReference>, relation: RelationReference) {
    if !target.iter().any(|candidate| candidate == &relation) {
        target.push(relation);
    }
}

fn object_name_parts(name: &ObjectName) -> Vec<String> {
    name.0
        .iter()
        .filter_map(|part| match part {
            ObjectNamePart::Identifier(identifier) => Some(identifier.value.clone()),
            _ => None,
        })
        .collect()
}

fn extract_identifier_reference(
    sql: &str,
    cursor_offset: usize,
    current_word: &str,
) -> IdentifierReference {
    let mut qualifier_segments = Vec::new();
    let mut scan_offset = cursor_offset.saturating_sub(current_word.len());

    while scan_offset > 0 {
        while scan_offset > 0 && sql.as_bytes()[scan_offset - 1].is_ascii_whitespace() {
            scan_offset -= 1;
        }

        if scan_offset == 0 || sql.as_bytes()[scan_offset - 1] != b'.' {
            break;
        }
        scan_offset -= 1;

        while scan_offset > 0 && sql.as_bytes()[scan_offset - 1].is_ascii_whitespace() {
            scan_offset -= 1;
        }

        let segment_end = scan_offset;
        while scan_offset > 0 && is_identifier_byte(sql.as_bytes()[scan_offset - 1]) {
            scan_offset -= 1;
        }

        let segment = sql[scan_offset..segment_end].to_string();
        if segment.is_empty() {
            break;
        }

        qualifier_segments.insert(0, segment);
    }

    IdentifierReference {
        current_word: current_word.to_string(),
        qualifier_segments,
    }
}

fn create_completion_placeholder_sql(sql: &str, cursor_offset: usize) -> String {
    // Retry parsing with a harmless identifier inserted at the cursor so alias analysis
    // can still work while the user is mid-token and the raw SQL is temporarily invalid.
    format!(
        "{}{}{}",
        &sql[..cursor_offset.min(sql.len())],
        COMPLETION_PLACEHOLDER_IDENTIFIER,
        &sql[cursor_offset.min(sql.len())..]
    )
}

fn is_suppressed_after_as(sql: &str, cursor_offset: usize) -> bool {
    let bytes = sql.as_bytes();
    let mut scan_offset = cursor_offset.min(bytes.len());
    while scan_offset > 0 && is_identifier_byte(bytes[scan_offset - 1]) {
        scan_offset -= 1;
    }
    while scan_offset > 0 && bytes[scan_offset - 1].is_ascii_whitespace() {
        scan_offset -= 1;
    }

    let previous_word_end = scan_offset;
    while scan_offset > 0 && bytes[scan_offset - 1].is_ascii_alphabetic() {
        scan_offset -= 1;
    }

    previous_word_end > scan_offset && sql[scan_offset..previous_word_end].eq_ignore_ascii_case("AS")
}

fn add_item(
    items: &mut HashMap<String, CompletionSuggestion>,
    key: String,
    item: CompletionSuggestion,
) {
    items.entry(key).or_insert(item);
}

fn matches_prefix(candidate: &str, prefix: &str) -> bool {
    prefix.is_empty() || candidate.to_ascii_lowercase().starts_with(&prefix.to_ascii_lowercase())
}

fn normalize_lookup_key(value: &str) -> String {
    value.to_ascii_lowercase()
}

fn quote_identifier_part(value: &str) -> String {
    if is_simple_identifier(value) && !is_reserved_identifier_part(value) {
        return value.to_string();
    }

    format!("\"{}\"", value.replace('"', "\"\""))
}

fn join_qualified_identifier(parts: &[String]) -> String {
    parts.iter()
        .map(|part| quote_identifier_part(part))
        .collect::<Vec<_>>()
        .join(".")
}

fn is_simple_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() || first == '_' => {}
        _ => return false,
    }

    chars.all(|character| {
        character.is_ascii_lowercase()
            || character.is_ascii_digit()
            || character == '_'
            || character == '$'
    })
}

fn is_reserved_identifier_part(value: &str) -> bool {
    let uppercase = value.to_ascii_uppercase();
    SQL_KEYWORDS
        .iter()
        .flat_map(|keyword| keyword.split_whitespace())
        .any(|reserved| reserved == uppercase)
}

fn to_sort_text(group: CompletionGroup, value: &str) -> String {
    let group_prefix = match group {
        CompletionGroup::Metadata => "0",
        CompletionGroup::Function => "1",
        CompletionGroup::Keyword => "2",
    };

    format!("{group_prefix}:{}", value.to_ascii_lowercase())
}

fn dialect_label(dialect: SqlDialectName) -> &'static str {
    match dialect {
        SqlDialectName::Ansi => "ANSI",
        SqlDialectName::Trino => "TRINO",
    }
}

fn flush_current(current: &mut String, tokens: &mut Vec<String>) {
    if current.is_empty() {
        return;
    }

    tokens.push(current.clone());
    current.clear();
}

fn is_word_character(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$')
}

fn is_identifier_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

fn is_keyword(token: &str) -> bool {
    matches!(
        token.to_ascii_uppercase().as_str(),
        "SELECT"
            | "FROM"
            | "WHERE"
            | "JOIN"
            | "ON"
            | "GROUP"
            | "ORDER"
            | "HAVING"
            | "WITH"
            | "LIMIT"
            | "OFFSET"
            | "BY"
            | "USE"
            | "TABLE"
            | "INTO"
    )
}

fn detect_clause(tokens: &[String]) -> &'static str {
    let uppercase_tokens = tokens
        .iter()
        .map(|token| token.to_ascii_uppercase())
        .collect::<Vec<_>>();

    if ends_with_pair(&uppercase_tokens, "ORDER", "BY") {
        return "order_by";
    }

    if ends_with_pair(&uppercase_tokens, "GROUP", "BY") {
        return "group_by";
    }

    for token in uppercase_tokens.iter().rev() {
        match token.as_str() {
            "SELECT" => return "select",
            "FROM" => return "from",
            "JOIN" => return "join",
            "ON" => return "join_condition",
            "WHERE" => return "where",
            "HAVING" => return "having",
            "WITH" => return "with",
            "LIMIT" => return "limit",
            "OFFSET" => return "offset",
            _ => {}
        }
    }

    "unknown"
}

fn ends_with_pair(tokens: &[String], left: &str, right: &str) -> bool {
    if tokens.len() < 2 {
        return false;
    }

    tokens[tokens.len() - 2] == left && tokens[tokens.len() - 1] == right
}

#[cfg(test)]
mod tests {
    use super::{complete_with_metadata, completion_context};
    use crate::{
        dialect::SqlDialectName,
        metadata::{clear_completion_metadata, replace_completion_metadata},
    };

    #[test]
    fn infers_from_clause_for_relation_completion() {
        let context = completion_context("SELECT * FROM ord", "SELECT * FROM ord".len(), SqlDialectName::Trino);

        assert_eq!(context.clause, "from");
        assert!(context.expects_relation);
        assert_eq!(context.current_word, "ord");
    }

    #[test]
    fn tracks_cursor_inside_string_literals() {
        let context = completion_context("SELECT 'hel", "SELECT 'hel".len(), SqlDialectName::Ansi);

        assert!(context.within_string);
        assert!(context.suggestion_kinds.is_empty());
    }

    #[test]
    fn completes_relations_from_wasm_owned_metadata() {
        clear_completion_metadata(None);
        replace_completion_metadata(
            "connection-1",
            r#"{
              "catalogs":[{"name":"sales"}],
              "schemas":[{"catalog":"sales","name":"analytics"}],
              "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
              "columns":[]
            }"#,
        )
        .unwrap();

        let result = complete_with_metadata(
            "connection-1",
            "SELECT * FROM ord",
            "SELECT * FROM ord".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();

        assert!(result.items.iter().any(|item| item.label == "orders"));
    }

    #[test]
    fn completes_relations_after_from_or_join_keywords() {
        clear_completion_metadata(None);
        replace_completion_metadata(
            "connection-1",
            r#"{
              "catalogs":[{"name":"sales"}],
              "schemas":[{"catalog":"sales","name":"analytics"}],
              "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
              "columns":[]
            }"#,
        )
        .unwrap();

        let from_result = complete_with_metadata(
            "connection-1",
            "SELECT * FROM ",
            "SELECT * FROM ".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();
        let join_result = complete_with_metadata(
            "connection-1",
            "SELECT * FROM sales.analytics.orders LEFT JOIN ",
            "SELECT * FROM sales.analytics.orders LEFT JOIN ".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();

        assert!(from_result.items.iter().any(|item| item.label == "orders"));
        assert!(join_result.items.iter().any(|item| item.label == "orders"));
    }

    #[test]
    fn completes_alias_columns_from_wasm_owned_metadata() {
        clear_completion_metadata(None);
        replace_completion_metadata(
            "connection-1",
            r#"{
              "catalogs":[{"name":"sales"}],
              "schemas":[{"catalog":"sales","name":"analytics"}],
              "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
              "columns":[
                {"catalog":"sales","schema":"analytics","table":"orders","name":"order_id","type":"bigint","nullable":false},
                {"catalog":"sales","schema":"analytics","table":"orders","name":"customer_id","type":"bigint","nullable":false}
              ]
            }"#,
        )
        .unwrap();

        let result = complete_with_metadata(
            "connection-1",
            "SELECT o. FROM sales.analytics.orders AS o",
            "SELECT o.".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();

        assert!(result.items.iter().any(|item| item.label == "order_id"));
        assert!(result.items.iter().any(|item| item.label == "customer_id"));
    }

    #[test]
    fn completes_columns_after_where_keyword() {
        clear_completion_metadata(None);
        replace_completion_metadata(
            "connection-1",
            r#"{
              "catalogs":[{"name":"sales"}],
              "schemas":[{"catalog":"sales","name":"analytics"}],
              "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
              "columns":[
                {"catalog":"sales","schema":"analytics","table":"orders","name":"order_id","type":"bigint","nullable":false},
                {"catalog":"sales","schema":"analytics","table":"orders","name":"customer_id","type":"bigint","nullable":false}
              ]
            }"#,
        )
        .unwrap();

        let result = complete_with_metadata(
            "connection-1",
            "SELECT * FROM sales.analytics.orders WHERE ",
            "SELECT * FROM sales.analytics.orders WHERE ".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();

        assert!(result.items.iter().any(|item| item.label == "order_id"));
        assert!(result.items.iter().any(|item| item.label == "customer_id"));
    }

    #[test]
    fn suppresses_completion_after_as_aliases() {
        clear_completion_metadata(None);
        replace_completion_metadata(
            "connection-1",
            r#"{
              "catalogs":[{"name":"sales"}],
              "schemas":[{"catalog":"sales","name":"analytics"}],
              "tables":[{"catalog":"sales","schema":"analytics","name":"orders","type":"table"}],
              "columns":[]
            }"#,
        )
        .unwrap();

        let result = complete_with_metadata(
            "connection-1",
            "SELECT total AS ord",
            "SELECT total AS ord".len(),
            SqlDialectName::Trino,
            Some("sales"),
            Some("analytics"),
            200,
        )
        .unwrap();

        assert!(result.items.is_empty());
    }
}
