//! Turns "what the cursor wants" into ranked items, reporting the metadata scopes that are not
//! loaded but would change the answer.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};

use serde::Serialize;

use super::{
    dialect::Dialect,
    functions::{self, Call, Function},
    keywords,
    lexer::{unquote, Kind},
    matching::{classify, fold, ranges, Rank, TopK, EXACT, PREFIX, RUN_TOGETHER, WORD_PART},
    parse::{Block, Found, Head, Ident, Keywords, Parser, Place, Source, SourceKind, Want},
    store::{Connection, Name, Table},
};

/// PostgreSQL table functions that cannot stand in a select list: they need a column list or are
/// `FROM` syntax.
fn from_only(name: &str) -> bool {
    name == "json_table" || name.ends_with("to_record") || name.ends_with("to_recordset")
}

/// The columns of a built-in table function written without column aliases.
fn function_columns(d: Dialect, source: &Source) -> Vec<Ident> {
    let (Some(function), Some(exposed)) = (source.path.last(), source.exposed()) else {
        return Vec::new();
    };
    let function = function.name.to_ascii_lowercase();
    let fixed: &[&str] = match function.as_str() {
        "generate_series" | "string_split" if d.is_mssql() => &["value"],
        "openjson" if d.is_mssql() => &["key", "value", "type"],
        "json_array_elements"
        | "jsonb_array_elements"
        | "json_array_elements_text"
        | "jsonb_array_elements_text"
            if d.is_postgres() =>
        {
            &["value"]
        }
        "json_each" | "jsonb_each" | "json_each_text" | "jsonb_each_text" if d.is_postgres() => {
            &["key", "value"]
        }
        // A single column, named after the alias.
        "generate_series"
        | "generate_subscripts"
        | "unnest"
        | "regexp_split_to_table"
        | "regexp_matches"
        | "string_to_table"
        | "json_object_keys"
        | "jsonb_object_keys"
        | "jsonb_path_query"
            if d.is_postgres() =>
        {
            return vec![exposed.clone()]
        }
        _ => &[],
    };
    fixed
        .iter()
        .map(|name| Ident {
            name: (*name).to_string(),
            quoted: false,
        })
        .collect()
}

const MAX_MISSING: usize = 8;
/// Columns gathered for one request, across all sources and star expansions.
const MAX_COLUMNS: usize = 20_000;
/// FROM entries considered at one query level.
const MAX_SOURCES: usize = 128;
const MAX_EXPANSION_DEPTH: usize = 16;
/// Query blocks expanded for one request: CTEs that select `*` from each other fan out fast.
const MAX_EXPANSIONS: usize = 256;

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Scope {
    Catalogs,
    Schemas {
        catalog: String,
    },
    Tables {
        catalog: String,
        schema: String,
    },
    Columns {
        catalog: String,
        schema: String,
        table: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub label: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub insert_text: String,
    pub caret: usize,
    #[serde(rename = "match")]
    pub matched: Vec<[usize; 2]>,
}

enum Insert {
    Identifier,
    Function(Call),
    Keyword,
}

struct Candidate<'a> {
    name: Cow<'a, str>,
    qualifiers: Vec<Cow<'a, str>>,
    kind: &'static str,
    detail: Option<Cow<'a, str>>,
    insert: Insert,
}

mod group {
    pub const COLUMN: u8 = 0;
    pub const ALIAS: u8 = 1;
    pub const FUNCTION: u8 = 2;
    pub const KEYWORD: u8 = 3;

    pub const CTE: u8 = 0;
    pub const TABLE: u8 = 1;
    pub const SCHEMA: u8 = 2;
    pub const CATALOG: u8 = 3;
    pub const OTHER_TABLE: u8 = 4;
    pub const TABLE_FUNCTION: u8 = 5;
}

struct ColumnRef<'a> {
    name: Cow<'a, str>,
    lower: Cow<'a, str>,
    ty: &'a str,
}

/// A source visible at the cursor: its block, index and how far out it is (0 = own query).
#[derive(Clone, Copy)]
struct Visible {
    block: usize,
    source: usize,
    level: u8,
}

pub(crate) struct Options<'a> {
    pub dialect: Dialect,
    pub default_catalog: Option<&'a str>,
    pub default_schema: Option<&'a str>,
    pub explicit: bool,
    pub limit: usize,
}

pub(crate) struct Typed {
    /// Text of the identifier part before the cursor, without an opening quote.
    pub prefix: String,
    pub qualifiers: Vec<Ident>,
    pub quoted: bool,
    pub paren_follows: bool,
}

pub(crate) struct Answer {
    pub context: &'static str,
    pub items: Vec<Item>,
    pub truncated: bool,
    pub missing: Vec<Scope>,
}

struct Collector<'a, 'p> {
    conn: &'a Connection,
    parser: &'p Parser<'a>,
    options: &'p Options<'a>,
    typed: &'p Typed,
    needle: String,
    top: TopK<'a, Candidate<'a>>,
    missing: Vec<Scope>,
    catalog: Option<String>,
    schema: Option<String>,
    columns_left: usize,
    expansions_left: usize,
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty())
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b) || (!a.is_ascii() && fold(a) == fold(b))
}

fn find_name<'n>(names: &'n [Name], wanted: &str) -> Option<&'n str> {
    names
        .iter()
        .find(|n| n.name == wanted)
        .or_else(|| names.iter().find(|n| same(&n.name, wanted)))
        .map(|n| n.name.as_str())
}

fn find_table<'n>(tables: &'n [Table], wanted: &str) -> Option<&'n Table> {
    tables
        .iter()
        .find(|t| t.name.name == wanted)
        .or_else(|| tables.iter().find(|t| same(&t.name.name, wanted)))
}

impl<'a, 'p> Collector<'a, 'p> {
    fn new(
        conn: &'a Connection,
        parser: &'p Parser<'a>,
        options: &'p Options<'a>,
        typed: &'p Typed,
    ) -> Self {
        let d = options.dialect;
        let given_catalog = non_empty(options.default_catalog);
        let given_schema = non_empty(options.default_schema);
        let only_catalog = || match conn.catalogs.as_deref() {
            Some([one]) => Some(one.name.as_str()),
            _ => None,
        };
        let (catalog, schema) = if d.is_mysql() {
            let database = given_catalog.or(given_schema).or_else(only_catalog);
            (database, database)
        } else {
            let schema = given_schema.or(if d.is_mssql() {
                Some("dbo")
            } else if d.is_trino() {
                None
            } else {
                Some("public")
            });
            (given_catalog.or_else(only_catalog), schema)
        };
        Self {
            conn,
            parser,
            options,
            typed,
            needle: fold(&typed.prefix),
            top: TopK::new(options.limit),
            missing: Vec::new(),
            catalog: catalog.map(str::to_string),
            schema: schema.map(str::to_string),
            columns_left: MAX_COLUMNS,
            expansions_left: MAX_EXPANSIONS,
        }
    }

    fn dialect(&self) -> Dialect {
        self.options.dialect
    }

    fn need(&mut self, scope: Scope) {
        // Only `MAX_MISSING` are reported; the bound keeps huge FROM lists from piling up.
        if self.missing.len() < 4 * MAX_MISSING && !self.missing.contains(&scope) {
            self.missing.push(scope);
        }
    }

    // ---- ranking -------------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)] // the parts of a rank, spelled out
    fn offer(
        &mut self,
        group: u8,
        weight: u8,
        order: u32,
        name: &str,
        lower: Cow<'a, str>,
        names: bool,
        build: impl FnOnce() -> Candidate<'a>,
    ) {
        let Some(class) = classify(name, &lower, &self.needle, names) else {
            return;
        };
        let tier = match class {
            EXACT | PREFIX => 0,
            WORD_PART => 1,
            RUN_TOGETHER => 2,
            _ => 3,
        };
        let length = if self.needle.is_empty() {
            0
        } else {
            name.len() as u32
        };
        let rank = Rank {
            tier,
            group,
            class,
            weight,
            length,
            order,
            name: lower,
        };
        self.top.offer(rank, build);
    }

    fn offer_name(
        &mut self,
        group: u8,
        order: u32,
        name: &'a Name,
        kind: &'static str,
        qualifiers: &[&'a str],
        detail: Option<Cow<'a, str>>,
    ) {
        self.offer(
            group,
            0,
            order,
            &name.name,
            Cow::Borrowed(&name.lower),
            true,
            || Candidate {
                name: Cow::Borrowed(&name.name),
                qualifiers: qualifiers.iter().map(|q| Cow::Borrowed(*q)).collect(),
                kind,
                detail,
                insert: Insert::Identifier,
            },
        );
    }

    fn keyword(&mut self, order: u32, word: &'static str) {
        // Keywords only ever match from their beginning.
        let lower = fold(word);
        if self.typed.quoted || !lower.starts_with(&self.needle) {
            return;
        }
        self.offer(
            group::KEYWORD,
            0,
            order,
            word,
            Cow::Owned(lower),
            false,
            || Candidate {
                name: Cow::Borrowed(word),
                qualifiers: Vec::new(),
                kind: "keyword",
                detail: None,
                insert: Insert::Keyword,
            },
        );
    }

    /// A keyword the grammar expects at exactly this spot (`SELECT DIST|`, `CASE WH|`) goes ahead
    /// of names and functions that merely start alike.
    fn head_keyword(&mut self, order: u32, word: &'static str) {
        let lower = fold(word);
        if self.needle.chars().count() < 2 || !lower.starts_with(&self.needle) || self.typed.quoted
        {
            return self.keyword(order, word);
        }
        let rank = Rank {
            tier: 0,
            group: group::COLUMN,
            class: PREFIX,
            weight: 0,
            length: 0,
            order,
            name: Cow::Owned(lower),
        };
        self.top.offer(rank, || Candidate {
            name: Cow::Borrowed(word),
            qualifiers: Vec::new(),
            kind: "keyword",
            detail: None,
            insert: Insert::Keyword,
        });
    }

    fn keyword_list(&mut self, list: &[&'static str]) {
        for (order, word) in list.iter().enumerate() {
            self.keyword(order as u32, word);
        }
    }

    fn function(&mut self, group: u8, weight: u8, function: &'static Function) {
        self.offer(
            group,
            weight,
            0,
            &function.name,
            Cow::Borrowed(&function.lower),
            false,
            || Candidate {
                name: Cow::Borrowed(&function.name),
                qualifiers: Vec::new(),
                kind: "function",
                detail: Some(Cow::Borrowed(&function.signature)),
                insert: Insert::Function(function.call),
            },
        );
    }

    fn scalar_functions(&mut self, place: Place) {
        if self.typed.quoted {
            return;
        }
        // Aggregates and window functions are rarely valid in WHERE, ON, GROUP BY or VALUES.
        let rows_only = matches!(
            place,
            Place::Where | Place::On | Place::GroupBy | Place::Values
        );
        for function in functions::of(self.dialect()) {
            if !function.is_table() {
                let weight =
                    u8::from(!function.common) + 2 * u8::from(rows_only && function.is_grouping());
                self.function(group::FUNCTION, weight, function);
            }
        }
        // Set-returning functions are legal in a select list, but rarely meant there.
        if self.dialect().is_postgres() && place == Place::SelectList && !self.needle.is_empty() {
            for function in functions::of(self.dialect()) {
                if function.is_table()
                    && function.lower.starts_with(&self.needle)
                    && !from_only(&function.lower)
                {
                    self.function(group::FUNCTION, 5, function);
                }
            }
        }
    }

    // ---- name resolution -----------------------------------------------------------------

    fn folded(&self, ident: &Ident) -> String {
        if ident.quoted {
            ident.name.clone()
        } else {
            self.dialect().fold_unquoted(&ident.name)
        }
    }

    /// The catalog a table without one lives in. Without a default (not connected yet) it is the
    /// only loaded one that has the table; failing that, the catalog list is what is missing.
    fn catalog_of(&mut self, schema: Option<&str>, table: &str) -> Option<String> {
        if let Some(catalog) = &self.catalog {
            return Some(catalog.clone());
        }
        let mysql = self.dialect().is_mysql();
        let mut holders = self.conn.tables.iter().filter(|(exact, tables)| {
            schema.map_or(mysql && exact[0] == exact[1], |s| same(&exact[1], s))
                && find_table(tables, table).is_some()
        });
        match (holders.next(), holders.next()) {
            (Some((exact, _)), None) => Some(exact[0].clone()),
            _ => {
                if self.conn.catalogs.is_none() {
                    self.need(Scope::Catalogs);
                }
                None
            }
        }
    }

    /// `catalog.schema.table` for a FROM path; `None` for temporary objects or unknown defaults.
    fn table_path(&mut self, path: &[Ident]) -> Option<(String, String, String)> {
        let table = path.last()?;
        if self.dialect().is_mssql() && table.name.starts_with(['#', '@']) {
            return None;
        }
        let table = self.folded(table);
        let (catalog, schema) = match path {
            [_] if self.dialect().is_mysql() => {
                let database = self.catalog_of(None, &table)?;
                (database.clone(), database)
            }
            [_] => match self.schema.clone() {
                Some(schema) => (self.catalog_of(Some(&schema), &table)?, schema),
                // Trino without a default schema: only a table loaded in one place is unambiguous.
                None => {
                    let mut holders = self
                        .conn
                        .tables
                        .iter()
                        .filter(|(_, tables)| find_table(tables, &table).is_some());
                    let (Some((exact, _)), None) = (holders.next(), holders.next()) else {
                        return None;
                    };
                    (exact[0].clone(), exact[1].clone())
                }
            },
            [first, _] if self.dialect().is_mysql() => (self.folded(first), self.folded(first)),
            [schema, _] => {
                let schema = self.folded(schema);
                (self.catalog_of(Some(&schema), &table)?, schema)
            }
            [catalog, schema, _] => {
                let schema = if schema.name.is_empty() {
                    self.schema.clone()?
                } else {
                    self.folded(schema)
                };
                (self.folded(catalog), schema)
            }
            _ => return None,
        };
        Some((catalog, schema, table))
    }

    /// The loaded columns of a table, or a request to load them.
    fn table_columns(
        &mut self,
        catalog: &str,
        schema: &str,
        table: &str,
        out: &mut Vec<ColumnRef<'a>>,
    ) -> bool {
        let conn = self.conn;
        if let Some((_, columns)) = conn.columns.get(&[catalog, schema, table]) {
            for column in columns.iter().take(self.columns_left) {
                out.push(ColumnRef {
                    name: Cow::Borrowed(&column.name.name),
                    lower: Cow::Borrowed(&column.name.lower),
                    ty: &column.ty,
                });
            }
            self.columns_left = self.columns_left.saturating_sub(columns.len());
            return true;
        }
        match conn.tables.get(&[catalog, schema]) {
            // Ask with the server's spelling; a table that is not listed has no columns.
            Some((exact, tables)) => {
                if let Some(found) = find_table(tables, table) {
                    self.need(Scope::Columns {
                        catalog: exact[0].clone(),
                        schema: exact[1].clone(),
                        table: found.name.name.clone(),
                    });
                }
            }
            None => self.need(Scope::Columns {
                catalog: catalog.to_string(),
                schema: schema.to_string(),
                table: table.to_string(),
            }),
        }
        false
    }

    fn named_columns(&self, idents: &[Ident], out: &mut Vec<ColumnRef<'a>>) {
        out.extend(idents.iter().map(|ident| ColumnRef {
            lower: Cow::Owned(fold(&ident.name)),
            name: Cow::Owned(ident.name.clone()),
            ty: "",
        }));
    }

    fn source_columns(
        &mut self,
        block: usize,
        source: usize,
        seen: &mut Vec<usize>,
        out: &mut Vec<ColumnRef<'a>>,
    ) {
        let parser = self.parser;
        let source = &parser.blocks[block].sources[source];
        if !source.column_aliases.is_empty() {
            return self.named_columns(&source.column_aliases, out);
        }
        match source.kind {
            SourceKind::Table => {
                if let Some((catalog, schema, table)) = self.table_path(&source.path) {
                    self.table_columns(&catalog, &schema, &table, out);
                }
            }
            SourceKind::Cte(id) => self.cte_columns(id, seen, out),
            SourceKind::Derived(child) => self.output_columns(child, seen, out),
            SourceKind::Function => {
                self.named_columns(&function_columns(self.dialect(), source), out)
            }
        }
    }

    fn cte_columns(&mut self, id: usize, seen: &mut Vec<usize>, out: &mut Vec<ColumnRef<'a>>) {
        let parser = self.parser;
        let cte = &parser.ctes[id];
        if !cte.columns.is_empty() {
            self.named_columns(&cte.columns, out);
        } else if let Some(body) = cte.body {
            self.output_columns(body, seen, out);
        }
    }

    /// The columns a query block produces.
    fn output_columns(
        &mut self,
        block: usize,
        seen: &mut Vec<usize>,
        out: &mut Vec<ColumnRef<'a>>,
    ) {
        if self.expansions_left == 0 || seen.len() >= MAX_EXPANSION_DEPTH || seen.contains(&block) {
            return;
        }
        self.expansions_left -= 1;
        seen.push(block);
        let parser = self.parser;
        for &(start, end) in &parser.blocks[block].items {
            if self.columns_left == 0 {
                break;
            }
            match select_item(parser, self.dialect(), start, end) {
                SelectItem::Named { name, .. } => {
                    self.columns_left = self.columns_left.saturating_sub(1);
                    out.push(ColumnRef {
                        lower: Cow::Owned(fold(&name)),
                        name: Cow::Owned(name),
                        ty: "",
                    });
                }
                SelectItem::Star(qualifier) => {
                    if self.expansions_left == 0 {
                        continue;
                    }
                    self.expansions_left -= 1;
                    for index in 0..parser.blocks[block].sources.len().min(MAX_SOURCES) {
                        let source = &parser.blocks[block].sources[index];
                        let wanted = qualifier.as_ref().is_none_or(|q| {
                            source
                                .exposed()
                                .is_some_and(|name| same(&name.name, &q.name))
                        });
                        if wanted {
                            self.source_columns(block, index, seen, out);
                        }
                    }
                }
                SelectItem::Unnamed => {}
            }
        }
        seen.pop();
    }

    /// Sources visible from `found`, own query first, then enclosing queries.
    fn visible(&self, found: &Found, on_clause: bool) -> Vec<Visible> {
        let mut out = Vec::new();
        let mut block = Some(found.block);
        let mut limit = if on_clause {
            found.source_limit
        } else {
            usize::MAX
        };
        let mut level = 0u8;
        while let Some(id) = block {
            let b = &self.parser.blocks[id];
            for source in 0..b.sources.len().min(limit).min(MAX_SOURCES) {
                if !is_target_stub(b, source) {
                    out.push(Visible {
                        block: id,
                        source,
                        level,
                    });
                }
            }
            limit = b.parent_limit;
            block = b.parent;
            level = level.saturating_add(1);
            if level as usize >= MAX_EXPANSION_DEPTH || out.len() >= MAX_SOURCES {
                break;
            }
        }
        out
    }

    fn source(&self, visible: Visible) -> &'p Source {
        &self.parser.blocks[visible.block].sources[visible.source]
    }

    /// The source a DML statement writes to.
    fn target(&self, block: usize) -> Option<usize> {
        let b = &self.parser.blocks[block];
        let wanted = match &b.target_name {
            Some(name) => Some(&name.name),
            None => match b.sources.first() {
                Some(first) if is_target_stub(b, 0) => first.path.last().map(|p| &p.name),
                Some(_) => return Some(0),
                None => None,
            },
        }?;
        b.sources
            .iter()
            .position(|s| s.alias.as_ref().is_some_and(|a| same(&a.name, wanted)))
            .or_else(|| {
                b.sources
                    .iter()
                    .position(|s| s.path.last().is_some_and(|p| same(&p.name, wanted)))
            })
    }

    // ---- column positions ------------------------------------------------------------------

    fn offer_column(
        &mut self,
        column: ColumnRef<'a>,
        qualifier: Option<String>,
        level: u8,
        order: u32,
        owner: Option<&str>,
    ) {
        let ColumnRef { name, lower, ty } = column;
        let detail = if ty.is_empty() {
            owner.map(|o| Cow::Owned(o.to_string()))
        } else {
            Some(Cow::Borrowed(ty))
        };
        let text = name.clone();
        self.offer(group::COLUMN, level, order, &text, lower, true, || {
            Candidate {
                name,
                qualifiers: qualifier.map(Cow::Owned).into_iter().collect(),
                kind: "column",
                detail,
                insert: Insert::Identifier,
            }
        });
    }

    fn scope_columns(&mut self, found: &Found, place: Place) {
        let visible = self.visible(found, place == Place::On);
        let columns: Vec<(Visible, Vec<ColumnRef<'a>>)> = visible
            .iter()
            .map(|&v| {
                let mut out = Vec::new();
                self.source_columns(v.block, v.source, &mut Vec::new(), &mut out);
                (v, out)
            })
            .collect();
        // How often each name occurs at each level decides whether it needs a qualifier.
        let mut counts: HashMap<(&str, u8), u32> = HashMap::new();
        let mut nearest: HashMap<&str, u8> = HashMap::new();
        for (v, list) in &columns {
            for column in list {
                *counts.entry((&column.lower, v.level)).or_default() += 1;
                nearest.entry(&column.lower).or_insert(v.level);
            }
        }
        let ambiguous: Vec<Vec<bool>> = columns
            .iter()
            .map(|(v, list)| {
                list.iter()
                    .map(|c| {
                        counts[&(c.lower.as_ref(), v.level)] > 1
                            || nearest[c.lower.as_ref()] < v.level
                    })
                    .collect()
            })
            .collect();
        drop(counts);
        drop(nearest);
        // `generate_series(1, 2) g` has a column `g`: list the name once.
        let named_like_a_column: Vec<bool> = columns
            .iter()
            .map(|(v, list)| {
                self.source(*v)
                    .exposed()
                    .is_some_and(|name| list.iter().any(|c| same(&c.name, &name.name)))
            })
            .collect();
        for (index, ((v, list), flags)) in columns.into_iter().zip(ambiguous).enumerate() {
            let exposed = self.source(v).exposed().map(|i| i.name.clone());
            for (ordinal, (column, qualify)) in list.into_iter().zip(flags).enumerate() {
                let qualifier = if qualify { exposed.clone() } else { None };
                let order = ((index as u32) << 16) | (ordinal.min(0xffff) as u32);
                self.offer_column(column, qualifier, v.level, order, exposed.as_deref());
            }
        }
        if self.typed.quoted {
            return;
        }
        for (order, v) in visible.into_iter().enumerate() {
            let source = self.source(v);
            let Some(name) = source.exposed() else {
                continue;
            };
            if source.kind == SourceKind::Function && named_like_a_column[order] {
                continue;
            }
            let kind = match (&source.alias, source.kind) {
                (Some(_), _) => "alias",
                (None, SourceKind::Cte(_)) => "cte",
                _ => "table",
            };
            let detail = source
                .alias
                .as_ref()
                .and(source.path.last())
                .map(|p| Cow::Owned(p.name.clone()));
            let text = name.name.clone();
            self.offer(
                group::ALIAS,
                v.level,
                order as u32,
                &name.name,
                Cow::Owned(fold(&name.name)),
                true,
                || Candidate {
                    name: Cow::Owned(text),
                    qualifiers: Vec::new(),
                    kind,
                    detail,
                    insert: Insert::Identifier,
                },
            );
        }
    }

    /// Output names of the select list, usable in GROUP BY, HAVING and ORDER BY.
    fn select_aliases(&mut self, block: usize) {
        let parser = self.parser;
        for (order, &(start, end)) in parser.blocks[block].items.iter().enumerate() {
            if let SelectItem::Named {
                name,
                aliased: true,
            } = select_item(parser, self.dialect(), start, end)
            {
                let text = name.clone();
                self.offer(
                    group::ALIAS,
                    0,
                    order as u32,
                    &text,
                    Cow::Owned(fold(&text)),
                    true,
                    || Candidate {
                        name: Cow::Owned(name),
                        qualifiers: Vec::new(),
                        kind: "alias",
                        detail: None,
                        insert: Insert::Identifier,
                    },
                );
            }
        }
    }

    /// Without a FROM clause: names from whatever is loaded, once two characters are typed.
    fn loaded_columns(&mut self) {
        if self.needle.chars().count() < 2 {
            return;
        }
        let conn = self.conn;
        for (lower, entry) in &conn.column_names {
            self.offer(
                group::COLUMN,
                0,
                0,
                &entry.name,
                Cow::Borrowed(lower),
                true,
                || Candidate {
                    name: Cow::Borrowed(&entry.name),
                    qualifiers: Vec::new(),
                    kind: "column",
                    detail: (entry.count > 1)
                        .then(|| Cow::Owned(format!("{} tables", entry.count))),
                    insert: Insert::Identifier,
                },
            );
        }
    }

    fn operand(
        &mut self,
        found: &Found,
        place: Place,
        head: Head,
        group: bool,
        window: bool,
    ) -> &'static str {
        let parser = self.parser;
        let block = &parser.blocks[found.block];
        let mut context = "column";
        match block.compound_of {
            // ORDER BY after UNION refers to the output of the first branch.
            Some(first) if place == Place::OrderBy => {
                let mut out = Vec::new();
                self.output_columns(first, &mut Vec::new(), &mut out);
                for (order, column) in out.into_iter().enumerate() {
                    self.offer_column(column, None, 0, order as u32, None);
                }
            }
            _ => {
                if place != Place::Values && !self.visible(found, false).is_empty() {
                    self.scope_columns(found, place);
                    if matches!(place, Place::OrderBy | Place::GroupBy | Place::Having) {
                        self.select_aliases(found.block);
                    }
                } else {
                    context = "function";
                    if place != Place::Values {
                        self.loaded_columns();
                    }
                }
            }
        }
        self.scalar_functions(place);
        let mut list: Vec<&'static str> = Vec::new();
        if group {
            list.push("SELECT");
        }
        if window {
            list.extend(["PARTITION BY", "ORDER BY"]);
        }
        match head {
            Head::Select => {
                self.head_keyword(0, "DISTINCT");
                if self.dialect().is_mssql() {
                    self.head_keyword(1, "TOP");
                }
            }
            Head::Quantified if self.dialect().is_mssql() => self.head_keyword(1, "TOP"),
            Head::Case => self.head_keyword(0, "WHEN"),
            Head::Quantified | Head::Other => {}
        }
        list.extend(["CASE", "NULL", "NOT", "EXISTS", "TRUE", "FALSE"]);
        self.keyword_list(&list);
        context
    }

    fn target_columns(&mut self, found: &Found, exclude: &[String]) {
        let Some(source) = self.target(found.block) else {
            return;
        };
        let mut out = Vec::new();
        self.source_columns(found.block, source, &mut Vec::new(), &mut out);
        for (order, column) in out.into_iter().enumerate() {
            if !exclude.iter().any(|e| same(e, &column.name)) {
                self.offer_column(column, None, 0, order as u32, None);
            }
        }
    }

    fn using_columns(&mut self, found: &Found) {
        let mut seen: HashMap<String, usize> = HashMap::new();
        let mut shared = Vec::new();
        for v in self.visible(found, true) {
            let mut out = Vec::new();
            self.source_columns(v.block, v.source, &mut Vec::new(), &mut out);
            let mut here = HashSet::new();
            for column in out {
                let lower = column.lower.to_string();
                if here.insert(lower.clone()) {
                    let count = seen.entry(lower).or_default();
                    *count += 1;
                    if *count == 2 {
                        shared.push(column);
                    }
                }
            }
        }
        for (order, column) in shared.into_iter().enumerate() {
            self.offer_column(column, None, 0, order as u32, None);
        }
    }

    // ---- relation positions ------------------------------------------------------------------

    fn table_names(
        &mut self,
        tables: &'a [Table],
        group: u8,
        qualifiers: &[&'a str],
        schema: &'a str,
    ) {
        for table in tables {
            let kind = if table.view { "view" } else { "table" };
            self.offer_name(
                group,
                0,
                &table.name,
                kind,
                qualifiers,
                Some(Cow::Borrowed(schema)),
            );
        }
    }

    fn schema_names(&mut self, names: &'a [Name], group: u8) {
        for name in names {
            self.offer_name(group, 0, name, "schema", &[], None);
        }
    }

    fn catalog_names(&mut self) {
        let conn = self.conn;
        match &conn.catalogs {
            Some(catalogs) => {
                for name in catalogs {
                    self.offer_name(group::CATALOG, 0, name, "catalog", &[], None);
                }
            }
            None => self.need(Scope::Catalogs),
        }
    }

    fn relations(&mut self, found: &Found, start_of_group: bool) {
        let conn = self.conn;
        let parser = self.parser;
        let d = self.dialect();
        let mut ctes: HashSet<String> = HashSet::new();
        for (order, cte) in parser.visible_ctes(found.block).enumerate() {
            let name = cte.name.name.clone();
            if !ctes.insert(fold(&name)) {
                continue;
            }
            self.offer(
                group::CTE,
                0,
                order as u32,
                &cte.name.name,
                Cow::Owned(fold(&name)),
                true,
                || Candidate {
                    name: Cow::Owned(name),
                    qualifiers: Vec::new(),
                    kind: "cte",
                    detail: None,
                    insert: Insert::Identifier,
                },
            );
        }

        let mut home: Option<(&str, &str)> = None;
        if let (Some(catalog), Some(schema)) = (self.catalog.clone(), self.schema.clone()) {
            match conn.tables.get(&[&catalog, &schema]) {
                Some((exact, tables)) => {
                    home = Some((&exact[0], &exact[1]));
                    for table in tables {
                        if ctes.contains(&table.name.lower) {
                            continue;
                        }
                        let kind = if table.view { "view" } else { "table" };
                        self.offer_name(
                            group::TABLE,
                            0,
                            &table.name,
                            kind,
                            &[],
                            Some(Cow::Borrowed(&exact[1])),
                        );
                    }
                }
                None => self.need(Scope::Tables { catalog, schema }),
            }
        }
        if !d.is_mysql() {
            if let Some(catalog) = self.catalog.clone() {
                match conn.schemas.get(&[&catalog]) {
                    Some((_, names)) => self.schema_names(names, group::SCHEMA),
                    None => self.need(Scope::Schemas { catalog }),
                }
            }
        }
        self.catalog_names();

        // Tables already loaded elsewhere, written with as much qualification as they need.
        for (exact, tables) in conn.tables.iter() {
            let (catalog, schema) = (exact[0].as_str(), exact[1].as_str());
            if home == Some((catalog, schema)) {
                continue;
            }
            let here = self.catalog.as_deref().is_some_and(|c| same(c, catalog));
            let qualifiers: Vec<&'a str> = if d.is_mysql() {
                vec![catalog]
            } else if here {
                vec![schema]
            } else {
                vec![catalog, schema]
            };
            self.table_names(tables, group::OTHER_TABLE, &qualifiers, schema);
        }

        if (d.is_trino() || d.is_postgres()) && !self.needle.is_empty() && !self.typed.quoted {
            for function in functions::of(d) {
                // Only from the start of the name: `ord` should not bring up `..._to_recordset`.
                if function.is_table() && function.lower.starts_with(&self.needle) {
                    self.function(group::TABLE_FUNCTION, 0, function);
                }
            }
        }
        if start_of_group {
            self.keyword(0, "SELECT");
        }
    }

    /// `x.` or `x.y.` where a relation is expected.
    fn qualified_relations(&mut self, qualifiers: &[Ident]) {
        let conn = self.conn;
        let names: Vec<String> = qualifiers.iter().map(|q| self.folded(q)).collect();
        match names.as_slice() {
            [database] if self.dialect().is_mysql() => self.schema_tables(database, database),
            [one] => {
                // A catalog of that name: its schemas are what follows the dot.
                if let Some((_, schemas)) = conn.schemas.get(&[one]) {
                    self.schema_names(schemas, group::SCHEMA);
                } else if let Some(catalog) =
                    conn.catalogs.as_deref().and_then(|c| find_name(c, one))
                {
                    self.need(Scope::Schemas {
                        catalog: catalog.to_string(),
                    });
                }
                // A schema of the current catalog.
                if let Some(catalog) = self.catalog.clone() {
                    self.schema_tables(&catalog, one);
                }
                // Without the catalog list, `x` may still turn out to be a catalog.
                let current = self.catalog.as_deref().is_some_and(|c| same(c, one));
                if conn.catalogs.is_none() && !current {
                    self.need(Scope::Catalogs);
                }
            }
            [catalog, schema] => {
                let schema = match (schema.is_empty(), self.schema.clone()) {
                    (true, Some(default)) => default,
                    _ => schema.clone(),
                };
                self.schema_tables(catalog, &schema);
            }
            _ => {}
        }
    }

    fn schema_tables(&mut self, catalog: &str, schema: &str) {
        let conn = self.conn;
        if let Some((exact, tables)) = conn.tables.get(&[catalog, schema]) {
            self.table_names(tables, group::TABLE, &[], &exact[1]);
        } else if let Some((catalog, schema)) = self.known_schema(catalog, schema) {
            self.need(Scope::Tables { catalog, schema });
        }
    }

    /// A schema typed before a dot, spelled as the server has it, if it is known to exist. When the
    /// list that would tell is not loaded, that list is what gets asked for: half-typed aliases
    /// must not turn into loads of schemas nobody has.
    fn known_schema(&mut self, catalog: &str, schema: &str) -> Option<(String, String)> {
        let conn = self.conn;
        if let Some((exact, _)) = conn.tables.get(&[catalog, schema]) {
            return Some((exact[0].clone(), exact[1].clone()));
        }
        let default_catalog = self.catalog.clone().filter(|c| same(c, catalog));
        let listed_catalog = conn.catalogs.as_deref().map(|c| find_name(c, catalog));
        if self.dialect().is_mysql() {
            // Catalog, schema and database are one thing here; the default one exists.
            if let Some(database) = default_catalog {
                return Some((database.clone(), database));
            }
            return match listed_catalog {
                Some(name) => name.map(|n| (n.to_string(), n.to_string())),
                None => {
                    self.need(Scope::Catalogs);
                    None
                }
            };
        }
        // The default schema was resolved by the driver when it connected.
        let resolved = non_empty(self.options.default_schema).is_some_and(|d| same(d, schema));
        if let Some(catalog) = default_catalog.as_ref().filter(|_| resolved) {
            return Some((catalog.clone(), schema.to_string()));
        }
        if let Some((exact, schemas)) = conn.schemas.get(&[catalog]) {
            return find_name(schemas, schema).map(|name| (exact[0].clone(), name.to_string()));
        }
        match listed_catalog {
            Some(Some(name)) => self.need(Scope::Schemas {
                catalog: name.to_string(),
            }),
            _ if default_catalog.is_some() => self.need(Scope::Schemas {
                catalog: catalog.to_string(),
            }),
            None => self.need(Scope::Catalogs),
            Some(None) => {}
        }
        None
    }

    // ---- qualified column positions ------------------------------------------------------------

    fn offer_all(&mut self, columns: Vec<ColumnRef<'a>>, owner: &str) {
        for (order, column) in columns.into_iter().enumerate() {
            self.offer_column(column, None, 0, order as u32, Some(owner));
        }
    }

    /// The FROM entry a qualifier refers to: by alias or name first, then by trailing path.
    fn qualified_source(&self, found: &Found, qualifiers: &[Ident], on: bool) -> Option<Visible> {
        let visible = self.visible(found, on);
        let matches = |ident: &Ident, name: &str| {
            if self.dialect().is_postgres() && ident.quoted {
                ident.name == name
            } else {
                same(&ident.name, name)
            }
        };
        if let [one] = qualifiers {
            if let Some(v) = visible.iter().find(|&&v| {
                self.source(v)
                    .exposed()
                    .is_some_and(|e| matches(one, &e.name))
            }) {
                return Some(*v);
            }
        }
        visible.into_iter().find(|&v| {
            let path = &self.source(v).path;
            path.len() >= qualifiers.len()
                && path[path.len() - qualifiers.len()..]
                    .iter()
                    .zip(qualifiers)
                    .all(|(part, q)| matches(q, &part.name))
        })
    }

    fn qualified_columns(&mut self, found: &Found, qualifiers: &[Ident]) {
        let conn = self.conn;
        let parser = self.parser;
        // Pseudo-tables that stand for the row being written.
        if let [one] = qualifiers {
            let pseudo = ["excluded", "inserted", "deleted", "new", "old"]
                .iter()
                .any(|p| one.name.eq_ignore_ascii_case(p));
            if pseudo
                && parser.blocks[found.block].dml
                && self.qualified_source(found, qualifiers, false).is_none()
            {
                return self.target_columns(found, &[]);
            }
        }
        if let Some(v) = self.qualified_source(found, qualifiers, false) {
            let mut out = Vec::new();
            self.source_columns(v.block, v.source, &mut Vec::new(), &mut out);
            let owner = self
                .source(v)
                .exposed()
                .map_or(String::new(), |i| i.name.clone());
            return self.offer_all(out, &owner);
        }
        let names: Vec<String> = qualifiers.iter().map(|q| self.folded(q)).collect();
        let mysql = self.dialect().is_mysql();
        match names.as_slice() {
            [one] => {
                if let Some(id) = parser.find_cte(found.block, one) {
                    let mut out = Vec::new();
                    self.cte_columns(id, &mut Vec::new(), &mut out);
                    return self.offer_all(out, one);
                }
                let home = self.catalog.clone().zip(self.schema.clone());
                let home_tables = home
                    .as_ref()
                    .and_then(|(c, s)| conn.tables.get(&[c, s]).map(|(_, t)| t));
                if let (Some((c, s)), Some(tables)) = (&home, home_tables) {
                    if find_table(tables, one).is_some() {
                        let mut out = Vec::new();
                        self.table_columns(c, s, one, &mut out);
                        return self.offer_all(out, one);
                    }
                }
                // Not a relation: a schema, or a catalog.
                if mysql {
                    return self.schema_tables(one, one);
                }
                if let Some(catalog) = self.catalog.clone() {
                    self.schema_tables(&catalog, one);
                }
                if let Some((_, schemas)) = conn.schemas.get(&[one]) {
                    self.schema_names(schemas, group::SCHEMA);
                } else if let Some(catalog) =
                    conn.catalogs.as_deref().and_then(|c| find_name(c, one))
                {
                    self.need(Scope::Schemas {
                        catalog: catalog.to_string(),
                    });
                } else if conn.catalogs.is_none() && self.catalog.is_none() {
                    self.need(Scope::Catalogs);
                }
            }
            [first, second] => {
                let catalog = if mysql {
                    Some(first.clone())
                } else {
                    self.catalog.clone()
                };
                let is_catalog = !mysql
                    && (conn.schemas.get(&[first]).is_some()
                        || conn
                            .catalogs
                            .as_deref()
                            .is_some_and(|c| find_name(c, first).is_some()));
                let is_table = catalog.as_ref().is_some_and(|c| {
                    conn.columns.get(&[c, first, second]).is_some()
                        || conn
                            .tables
                            .get(&[c, first])
                            .is_some_and(|(_, t)| find_table(t, second).is_some())
                });
                if is_catalog && !is_table {
                    self.schema_tables(first, second);
                } else if let Some(catalog) = catalog {
                    // Nothing in FROM is called this: only follow it into a schema that exists.
                    let loaded = conn.columns.get(&[&catalog, first, second]).is_some();
                    if loaded || self.known_schema(&catalog, first).is_some() {
                        let mut out = Vec::new();
                        self.table_columns(&catalog, first, second, &mut out);
                        self.offer_all(out, second);
                    }
                }
            }
            [catalog, schema, table] => {
                let mut out = Vec::new();
                let schema = match (schema.is_empty(), self.schema.clone()) {
                    (true, Some(default)) => default,
                    _ => schema.clone(),
                };
                self.table_columns(catalog, &schema, table, &mut out);
                self.offer_all(out, table);
            }
            _ => {}
        }
    }

    // ---- result ----------------------------------------------------------------------------

    fn item(&self, c: Candidate<'a>) -> Item {
        let d = self.dialect();
        let mut label = String::new();
        let mut insert = String::new();
        for qualifier in &c.qualifiers {
            label.push_str(qualifier);
            label.push('.');
            insert.push_str(&d.ident(qualifier));
            insert.push('.');
        }
        let shift = label.encode_utf16().count();
        label.push_str(&c.name);
        let mut matched = ranges(
            &c.name,
            &self.needle,
            !matches!(c.kind, "function" | "keyword"),
        );
        for range in &mut matched {
            range[0] += shift;
        }
        let caret = match c.insert {
            Insert::Identifier => {
                if self.typed.quoted {
                    insert.push_str(&d.quoted(&c.name));
                } else {
                    insert.push_str(&d.ident(&c.name));
                }
                insert.encode_utf16().count()
            }
            Insert::Keyword => {
                insert.push_str(&c.name);
                insert.encode_utf16().count()
            }
            Insert::Function(call) => {
                insert.push_str(&c.name);
                let name = insert.encode_utf16().count();
                if self.typed.paren_follows || call == Call::Bare {
                    name
                } else {
                    insert.push_str("()");
                    name + if call == Call::Args { 1 } else { 2 }
                }
            }
        };
        Item {
            label,
            kind: c.kind,
            detail: c.detail.map(Cow::into_owned),
            insert_text: insert,
            caret,
            matched,
        }
    }

    fn finish(mut self, context: &'static str) -> Answer {
        let truncated = self.top.truncated();
        let top = std::mem::replace(&mut self.top, TopK::new(0));
        let items = top
            .into_sorted()
            .into_iter()
            .map(|c| self.item(c))
            .collect();
        self.missing.truncate(MAX_MISSING);
        Answer {
            context,
            items,
            truncated,
            missing: self.missing,
        }
    }
}

/// `UPDATE o SET ... FROM orders o`: the first entry only names another one's alias.
fn is_target_stub(block: &Block, index: usize) -> bool {
    if index != 0 || !block.dml || block.sources.len() < 2 {
        return false;
    }
    let first = &block.sources[0];
    match (first.path.as_slice(), &first.alias) {
        ([one], None) => block.sources[1..]
            .iter()
            .any(|s| s.alias.as_ref().is_some_and(|a| same(&a.name, &one.name))),
        _ => false,
    }
}

enum SelectItem {
    Named { name: String, aliased: bool },
    Star(Option<Ident>),
    Unnamed,
}

/// The output name of one select-list entry, given its token range.
fn select_item(parser: &Parser<'_>, d: Dialect, mut start: usize, end: usize) -> SelectItem {
    let kind = |i: usize| parser.toks[i].kind;
    let is = |i: usize, w: &str| {
        i < end && kind(i) == Kind::Word && parser.text(i).eq_ignore_ascii_case(w)
    };
    while start < end {
        if is(start, "distinct") || is(start, "all") || is(start, "percent") {
            start += 1;
        } else if is(start, "top") {
            start += 1;
            if start < end && kind(start) == Kind::LParen {
                while start < end && kind(start) != Kind::RParen {
                    start += 1;
                }
            }
            start += 1;
        } else {
            break;
        }
    }
    if start >= end {
        return SelectItem::Unnamed;
    }
    let last = end - 1;
    if kind(last) == Kind::Op && parser.text(last) == "*" {
        return if last == start {
            SelectItem::Star(None)
        } else if last >= start + 2 && kind(last - 1) == Kind::Dot {
            SelectItem::Star(parser.ident(last - 2))
        } else {
            SelectItem::Unnamed
        };
    }
    let named = |name: String, aliased: bool| SelectItem::Named { name, aliased };
    // Transact-SQL `name = expression`.
    if d.is_mssql()
        && end - start > 2
        && kind(start + 1) == Kind::Op
        && parser.text(start + 1) == "="
    {
        if let Some(ident) = parser.ident(start) {
            return named(ident.name, true);
        }
    }
    if kind(last) == Kind::Str && last > start && is(last - 1, "as") {
        return named(unquote(parser.text(last), parser.toks[last].closed), true);
    }
    let Some(ident) = parser.ident(last) else {
        return SelectItem::Unnamed;
    };
    let reserved = |i: usize| {
        kind(i) == Kind::Word
            && [
                "null", "true", "false", "end", "and", "or", "not", "is", "then", "else", "when",
                "case",
            ]
            .iter()
            .any(|w| parser.text(i).eq_ignore_ascii_case(w))
    };
    if !ident.quoted && reserved(last) {
        return SelectItem::Unnamed;
    }
    if last == start {
        return named(ident.name, false);
    }
    let previous = last - 1;
    if is(previous, "as") {
        return named(ident.name, true);
    }
    match kind(previous) {
        // `a.b.c` alone is a column reference; inside a longer expression it names nothing.
        Kind::Dot => {
            let chain = (start..end).all(|i| {
                if (end - 1 - i).is_multiple_of(2) {
                    matches!(kind(i), Kind::Word | Kind::Quoted)
                } else {
                    kind(i) == Kind::Dot
                }
            });
            if chain {
                named(ident.name, false)
            } else {
                SelectItem::Unnamed
            }
        }
        // An implicit alias follows something complete.
        Kind::Word if !reserved(previous) || is(previous, "end") || is(previous, "null") => {
            named(ident.name, true)
        }
        Kind::Quoted | Kind::RParen | Kind::Num | Kind::Str | Kind::Var => named(ident.name, true),
        _ => SelectItem::Unnamed,
    }
}

pub(crate) fn collect<'a>(
    conn: &'a Connection,
    parser: &Parser<'a>,
    options: &Options<'a>,
    typed: &Typed,
) -> Answer {
    let mut c = Collector::new(conn, parser, options, typed);
    let Some(found) = &parser.found else {
        return c.finish("none");
    };
    let qualified = !typed.qualifiers.is_empty();
    let context = match &found.want {
        Want::Nothing => "none",
        Want::Relation { start_of_group } => {
            if qualified {
                c.qualified_relations(&typed.qualifiers);
                "qualified"
            } else {
                c.relations(found, *start_of_group);
                "relation"
            }
        }
        Want::Databases => {
            if qualified {
                c.qualified_relations(&typed.qualifiers);
                "qualified"
            } else {
                c.catalog_names();
                "relation"
            }
        }
        // Whatever else was expected, `x.` asks for the members of `x`.
        _ if qualified => {
            c.qualified_columns(found, &typed.qualifiers);
            "qualified"
        }
        Want::Operand {
            place,
            head,
            start_of_group,
            window,
        } => c.operand(found, *place, *head, *start_of_group, *window),
        Want::TargetColumns { exclude } => {
            c.target_columns(found, exclude);
            "column"
        }
        Want::UsingColumns => {
            c.using_columns(found);
            "column"
        }
        Want::Keywords {
            set,
            alias_slot,
            joined,
        } => {
            // `FROM lineitems li`: a word this short is as likely a new alias as the start of LIMIT.
            let letters = typed.prefix.chars().count();
            let naming = *alias_slot && letters <= 3 && !options.explicit;
            if typed.quoted || (naming && letters == 1) {
                "none"
            } else {
                let mut list = keywords::list(*set, options.dialect, *joined);
                if *set == Keywords::Operator(Place::SelectList)
                    && parser.blocks[found.block].has_from
                {
                    list.retain(|&word| word != "FROM");
                }
                c.keyword_list(&list);
                if naming {
                    "alias"
                } else {
                    "keyword"
                }
            }
        }
    };
    c.finish(context)
}
