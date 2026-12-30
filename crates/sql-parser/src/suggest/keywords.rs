//! The keywords worth offering at each kind of position, most likely first.

use super::{
    dialect::Dialect,
    parse::{CaseAt, Keywords, Place, SetOperand},
};

pub(crate) fn list(set: Keywords, d: Dialect, joined: bool) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    let vertica = d.name == crate::dialect::SqlDialectName::Vertica;
    // `ALL`/`DISTINCT` on every set operator, and `VALUES` as a query of its own.
    let full_set_syntax = d.is_postgres() || d.is_mysql() || d.is_trino();
    let predicate = |out: &mut Vec<&'static str>| {
        out.extend([
            "AND",
            "OR",
            "IN",
            "LIKE",
            "IS NULL",
            "IS NOT NULL",
            "BETWEEN",
            "NOT",
        ]);
        if d.is_postgres() || vertica {
            out.push("ILIKE");
        }
    };
    let joins = |out: &mut Vec<&'static str>| {
        out.extend(["JOIN", "LEFT JOIN", "INNER JOIN", "RIGHT JOIN"]);
        if !d.is_mysql() {
            out.push("FULL JOIN");
        }
        out.push("CROSS JOIN");
        if d.is_mssql() {
            out.extend(["CROSS APPLY", "OUTER APPLY"]);
        }
    };
    let limit = |out: &mut Vec<&'static str>| {
        if d.is_mssql() {
            out.extend(["OFFSET", "FOR"]);
        } else {
            out.extend(["LIMIT", "OFFSET"]);
        }
    };
    let set_operators = |out: &mut Vec<&'static str>| {
        out.extend(["UNION", "UNION ALL", "EXCEPT", "INTERSECT"]);
    };
    let tail = |out: &mut Vec<&'static str>| {
        out.extend(["GROUP BY", "ORDER BY"]);
        limit(out);
        set_operators(out);
    };
    match set {
        Keywords::Statement => {
            out.extend(["SELECT", "WITH", "INSERT INTO", "UPDATE", "DELETE FROM"]);
            out.extend(["CREATE", "ALTER", "DROP", "TRUNCATE TABLE", "EXPLAIN"]);
            if d.is_mssql() {
                out.extend(["DECLARE", "EXEC", "USE", "MERGE INTO"]);
            } else if d.is_mysql() {
                out.extend(["SHOW", "DESCRIBE", "USE", "REPLACE INTO"]);
            } else if d.is_trino() {
                out.extend(["SHOW", "DESCRIBE", "USE", "MERGE INTO", "VALUES"]);
            } else {
                out.extend(["MERGE INTO", "GRANT", "SET"]);
            }
        }
        Keywords::AfterCte => out.extend(["SELECT", "INSERT INTO", "UPDATE", "DELETE FROM"]),
        Keywords::AfterRelation => {
            if joined {
                out.push("ON");
                if !d.is_mssql() {
                    out.push("USING");
                }
            }
            out.push("WHERE");
            joins(&mut out);
            out.push("AS");
            tail(&mut out);
        }
        Keywords::AfterUpdateTarget => {
            out.push("SET");
            joins(&mut out);
            out.extend(["AS", "ON", "WHERE"]);
        }
        Keywords::AfterInsertTarget => {
            out.extend(["VALUES", "SELECT", "WITH"]);
            if d.is_mysql() {
                out.push("SET");
            }
            if d.is_postgres() {
                out.push("DEFAULT VALUES");
            }
        }
        Keywords::Join => {
            out.extend(["JOIN", "OUTER JOIN"]);
            if d.is_mssql() {
                out.push("APPLY");
            }
        }
        Keywords::Operator(place) => match place {
            Place::SelectList => out.extend(["FROM", "AS", "AND", "OR", "OVER"]),
            Place::Where => {
                predicate(&mut out);
                tail(&mut out);
            }
            Place::On => {
                predicate(&mut out);
                out.push("WHERE");
                joins(&mut out);
                tail(&mut out);
            }
            Place::Having => {
                predicate(&mut out);
                out.push("ORDER BY");
                limit(&mut out);
            }
            Place::GroupBy => {
                out.extend(["HAVING", "ORDER BY"]);
                limit(&mut out);
                set_operators(&mut out);
            }
            Place::OrderBy => {
                out.extend(["ASC", "DESC"]);
                if !d.is_mysql() && !d.is_mssql() {
                    out.extend(["NULLS FIRST", "NULLS LAST"]);
                }
                limit(&mut out);
            }
            Place::SetValue => {
                out.extend(["WHERE", "FROM"]);
                if d.is_mssql() {
                    out.push("OUTPUT");
                }
            }
            Place::Returning => out.push("AS"),
            Place::Values => {}
        },
        Keywords::Case(at) => match at {
            CaseAt::Subject => out.push("WHEN"),
            CaseAt::When => {
                out.push("THEN");
                predicate(&mut out);
            }
            CaseAt::Then => out.extend(["WHEN", "ELSE", "END"]),
            CaseAt::Else => out.push("END"),
        },
        Keywords::Argument { from, alias } => {
            if from {
                out.push("FROM");
            }
            if alias {
                out.push("AS");
            }
            out.extend(["AND", "OR", "OVER"]);
        }
        Keywords::SetOperand(operand) => {
            out.push("SELECT");
            match operand {
                SetOperand::Union => {
                    out.push("ALL");
                    if !d.is_mssql() {
                        out.push("DISTINCT");
                    }
                }
                SetOperand::Intersect if full_set_syntax => out.extend(["ALL", "DISTINCT"]),
                _ => {}
            }
            if full_set_syntax {
                out.push("VALUES");
            }
        }
        Keywords::Limit => {
            if d.is_mssql() {
                out.extend(["ROWS", "FETCH NEXT"]);
            } else {
                out.extend(["OFFSET", "UNION", "FETCH"]);
            }
        }
        Keywords::Delete => out.push("FROM"),
        Keywords::As => out.push("AS"),
        Keywords::Conflict => out.extend(["DO UPDATE SET", "DO NOTHING"]),
        Keywords::MergeWhen => out.extend(["THEN", "AND", "MATCHED", "NOT MATCHED"]),
        Keywords::MergeThen => out.extend(["UPDATE SET", "INSERT", "DELETE"]),
        Keywords::Is => out.extend(["NULL", "NOT NULL", "NOT", "TRUE", "FALSE", "DISTINCT FROM"]),
    }
    out
}
