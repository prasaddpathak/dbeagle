use std::{collections::HashSet, ops::ControlFlow};

use serde::Serialize;
use sqlparser::{
    ast::{visit_relations, Query, SetExpr, Statement},
    parser::Parser,
};

use crate::{
    dialect::{with_parser_dialect, SqlDialectName},
    split::split_sql_statements,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryOutline {
    pub statements: Vec<OutlineStatement>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineStatement {
    pub statement_type: String,
    pub range: OutlineRange,
    pub children: Vec<OutlineNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum OutlineNode {
    Table {
        name: String,
        range: OutlineRange,
    },
    Cte {
        name: String,
        range: OutlineRange,
        children: Vec<OutlineNode>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutlineRange {
    pub start: usize,
    pub end: usize,
}

struct RangeFinder<'a> {
    sql: &'a str,
    start_offset: usize,
    scan_offset: usize,
    end_offset: usize,
    used_starts: HashSet<usize>,
}

impl<'a> RangeFinder<'a> {
    fn new(sql: &'a str, start_offset: usize, end_offset: usize) -> Self {
        Self {
            sql,
            start_offset,
            scan_offset: start_offset,
            end_offset,
            used_starts: HashSet::new(),
        }
    }

    fn next_range_for(&mut self, identifier: &str) -> OutlineRange {
        if let Some(range) = self.find_unused_range(identifier, self.scan_offset, self.end_offset)
        {
            return self.record_range(range);
        }

        if let Some(range) = self.find_unused_range(identifier, self.start_offset, self.scan_offset)
        {
            return self.record_range(range);
        }

        OutlineRange {
            start: self.scan_offset.min(self.end_offset),
            end: (self.scan_offset + identifier.len()).min(self.end_offset),
        }
    }

    fn find_unused_range(
        &self,
        identifier: &str,
        start_offset: usize,
        end_offset: usize,
    ) -> Option<OutlineRange> {
        let mut scan_offset = start_offset;
        while let Some(range) = find_identifier_range(self.sql, scan_offset, end_offset, identifier)
        {
            if !self.used_starts.contains(&range.start) {
                return Some(range);
            }
            scan_offset = range.end;
        }

        None
    }

    fn record_range(&mut self, range: OutlineRange) -> OutlineRange {
        self.used_starts.insert(range.start);
        self.scan_offset = self.scan_offset.max(range.end);
        range
    }
}

pub fn build_query_outline(sql: &str, dialect: SqlDialectName) -> QueryOutline {
    let fragments = split_sql_statements(sql);

    let statements = with_parser_dialect(dialect, |parser_dialect| {
        Parser::parse_sql(parser_dialect, sql)
    })
    .map(|statements| {
        fragments
            .iter()
            .enumerate()
            .filter_map(|(index, fragment)| {
                statements.get(index).map(|statement| {
                    build_outline_statement(
                        sql,
                        statement,
                        fragment.start_offset,
                        fragment.end_offset,
                    )
                })
            })
            .collect()
    })
    .unwrap_or_default();

    QueryOutline { statements }
}

fn build_outline_statement(
    sql: &str,
    statement: &Statement,
    start_offset: usize,
    end_offset: usize,
) -> OutlineStatement {
    let statement_type = get_statement_type(statement);
    let children = build_children(sql, statement, start_offset, end_offset);

    OutlineStatement {
        statement_type,
        range: OutlineRange {
            start: start_offset,
            end: end_offset,
        },
        children,
    }
}

fn build_children(
    sql: &str,
    statement: &Statement,
    start_offset: usize,
    end_offset: usize,
) -> Vec<OutlineNode> {
    match statement {
        Statement::Query(query) => {
            let mut range_finder = RangeFinder::new(sql, start_offset, end_offset);
            build_query_children(&mut range_finder, query)
        }
        _ => Vec::new(),
    }
}

fn build_query_children(range_finder: &mut RangeFinder<'_>, query: &Query) -> Vec<OutlineNode> {
    let mut children = Vec::new();

    if let Some(with_clause) = &query.with {
        for cte in &with_clause.cte_tables {
            let cte_name = cte.alias.name.value.clone();
            let cte_range = range_finder.next_range_for(&cte_name);
            let cte_children = build_cte_children(range_finder, &cte.query);

            children.push(OutlineNode::Cte {
                name: cte_name,
                range: cte_range,
                children: cte_children,
            });
        }
    }

    children
}

fn build_cte_children(range_finder: &mut RangeFinder<'_>, query: &Query) -> Vec<OutlineNode> {
    let mut children = build_query_children(range_finder, query);
    children.extend(build_relation_nodes(range_finder, &query.body));
    children
}

fn build_relation_nodes(
    range_finder: &mut RangeFinder<'_>,
    set_expr: &SetExpr,
) -> Vec<OutlineNode> {
    let mut relation_names = Vec::new();
    let _ = visit_relations(set_expr, |relation| {
        relation_names.push(relation.to_string());
        ControlFlow::<()>::Continue(())
    });

    relation_names
        .into_iter()
        .map(|relation_name| OutlineNode::Table {
            range: range_finder.next_range_for(&relation_name),
            name: relation_name,
        })
        .collect()
}

fn find_identifier_range(
    sql: &str,
    start_offset: usize,
    end_offset: usize,
    identifier: &str,
) -> Option<OutlineRange> {
    if identifier.is_empty() || start_offset >= end_offset || end_offset > sql.len() {
        return None;
    }

    let haystack = sql.as_bytes();
    let needle = identifier.as_bytes();
    if needle.len() > end_offset.saturating_sub(start_offset) {
        return None;
    }

    let last_possible = end_offset.saturating_sub(needle.len());
    for offset in start_offset..=last_possible {
        let end = offset + needle.len();
        if !haystack[offset..end].eq_ignore_ascii_case(needle) {
            continue;
        }

        let preceding_is_identifier = offset > 0 && is_identifier_byte(haystack[offset - 1]);
        let trailing_is_identifier = end < haystack.len() && is_identifier_byte(haystack[end]);
        if preceding_is_identifier || trailing_is_identifier {
            continue;
        }

        return Some(OutlineRange { start: offset, end });
    }

    None
}

fn is_identifier_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

fn get_statement_type(statement: &Statement) -> String {
    match statement {
        Statement::Query(_) => "SELECT".to_string(),
        Statement::Insert { .. } => "INSERT".to_string(),
        Statement::Update { .. } => "UPDATE".to_string(),
        Statement::Delete { .. } => "DELETE".to_string(),
        Statement::CreateTable { .. } => "CREATE TABLE".to_string(),
        Statement::AlterTable { .. } => "ALTER TABLE".to_string(),
        Statement::CreateView { .. } => "CREATE VIEW".to_string(),
        Statement::Truncate { .. } => "TRUNCATE".to_string(),
        Statement::ShowCreate { .. } => "SHOW CREATE".to_string(),
        Statement::ShowVariables { .. } => "SET".to_string(),
        _ => "STATEMENT".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{build_query_outline, OutlineNode, RangeFinder};

    #[test]
    fn builds_outline_for_single_select() {
        let outline = build_query_outline(
            "SELECT * FROM orders",
            crate::dialect::SqlDialectName::Trino,
        );

        assert_eq!(outline.statements.len(), 1);
        assert_eq!(outline.statements[0].statement_type, "SELECT");
        assert!(outline.statements[0].children.is_empty());
    }

    #[test]
    fn builds_outline_with_cte_tables() {
        let outline = build_query_outline(
            "WITH regional_sales AS (SELECT region, SUM(amount) AS total_sales FROM orders GROUP BY region) SELECT region, total_sales FROM regional_sales",
            crate::dialect::SqlDialectName::Trino,
        );

        assert_eq!(outline.statements.len(), 1);
        assert_eq!(outline.statements[0].children.len(), 1);

        match &outline.statements[0].children[0] {
            OutlineNode::Cte { name, children, .. } => {
                assert_eq!(name, "regional_sales");
                assert_eq!(children.len(), 1);
                match &children[0] {
                    OutlineNode::Table { name, .. } => assert_eq!(name, "orders"),
                    _ => panic!("Expected table child"),
                }
            }
            _ => panic!("Expected CTE node"),
        }
    }

    #[test]
    fn builds_outline_for_multi_statement() {
        let outline = build_query_outline(
            "SELECT * FROM orders; SELECT * FROM customers",
            crate::dialect::SqlDialectName::Trino,
        );

        assert_eq!(outline.statements.len(), 2);
        assert_eq!(outline.statements[0].statement_type, "SELECT");
        assert_eq!(outline.statements[1].statement_type, "SELECT");
    }

    #[test]
    fn preserves_statement_ranges() {
        let sql = "SELECT * FROM orders; SELECT * FROM customers";
        let outline = build_query_outline(sql, crate::dialect::SqlDialectName::Trino);

        assert!(outline.statements[0].range.start < outline.statements[0].range.end);
        assert!(outline.statements[1].range.start < outline.statements[1].range.end);
        assert!(outline.statements[0].range.end <= outline.statements[1].range.start);
    }

    #[test]
    fn includes_cte_relation_references_from_nested_subqueries() {
        let outline = build_query_outline(
            "WITH top_regions AS (SELECT region FROM regions), customer_stats AS (SELECT * FROM dummy_orders o JOIN dummy_customers c ON o.customer_id = c.customer_id WHERE c.region IN (SELECT region FROM top_regions)) SELECT * FROM customer_stats",
            crate::dialect::SqlDialectName::Trino,
        );

        assert_eq!(outline.statements.len(), 1);
        assert_eq!(outline.statements[0].children.len(), 2);

        match &outline.statements[0].children[1] {
            OutlineNode::Cte { name, children, .. } => {
                assert_eq!(name, "customer_stats");
                let table_names: Vec<_> = children
                    .iter()
                    .filter_map(|child| match child {
                        OutlineNode::Table { name, .. } => Some(name.as_str()),
                        _ => None,
                    })
                    .collect();
                assert_eq!(
                    table_names,
                    vec!["dummy_orders", "dummy_customers", "top_regions"]
                );
            }
            _ => panic!("Expected customer_stats CTE"),
        }
    }

    #[test]
    fn range_finder_uses_next_duplicate_match_when_falling_back() {
        let sql = "orders JOIN orders";
        let mut range_finder = RangeFinder::new(sql, 0, sql.len());

        let first = range_finder.next_range_for("orders");
        assert_eq!(first.start, 0);
        assert_eq!(first.end, 6);

        range_finder.scan_offset = sql.len();

        let second = range_finder.next_range_for("orders");
        assert_eq!(second.start, 12);
        assert_eq!(second.end, 18);
    }
}
