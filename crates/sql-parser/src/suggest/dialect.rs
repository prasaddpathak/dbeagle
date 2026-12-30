//! Per-dialect facts: identifier quoting, case folding and reserved words.
//!
//! The reserved-word lists were compared against each product's documentation (December 2026):
//!
//! - PostgreSQL: appendix C, both "reserved" classes.
//! - MySQL: words marked (R) in the 8.4 and 9.7 manuals, plus four that 8.0 or early 8.4 still
//!   reserve.
//! - SQL Server: the Transact-SQL reserved keywords (not the ODBC or future lists).
//! - Trino: the reserved words page.
//! - Vertica: current manuals only point to the `KEYWORDS` system table, so this is the union of
//!   the table in the older SQL Reference Manual and a published dump of that system table.
//!
//! Quoting a word that did not need it is harmless, leaving a reserved one bare produces broken
//! SQL.

use crate::dialect::SqlDialectName as D;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Dialect {
    pub name: D,
}

const POSTGRES_RESERVED: &str =
    "all analyse analyze and any array as asc asymmetric authorization binary both case cast \
check collate collation column concurrently constraint create cross current_catalog \
current_date current_role current_schema current_time current_timestamp current_user default \
deferrable desc distinct do else end except false fetch for foreign freeze from full grant \
group having ilike in initially inner intersect into is isnull join lateral leading left \
like limit localtime localtimestamp natural not notnull null offset on only or order outer \
overlaps placing primary references returning right select session_user similar some \
symmetric system_user table tablesample then to trailing true union unique user using \
variadic verbose when where window with";

const MYSQL_RESERVED: &str =
    "_filename accessible add all alter analyze and as asc asensitive before between bigint \
binary blob both by call cascade case change char character check collate column condition \
constraint continue convert create cross cube cume_dist current_date current_time \
current_timestamp current_user cursor database databases day_hour day_microsecond day_minute \
day_second dec decimal declare default delayed delete dense_rank desc describe deterministic \
distinct distinctrow div double drop dual each else elseif empty enclosed escaped except \
exists exit explain external false fetch first_value float float4 float8 for force foreign \
from fulltext function generated get grant group grouping groups having high_priority \
hour_microsecond hour_minute hour_second if ignore in index infile inner inout insensitive \
insert int int1 int2 int3 int4 int8 integer intersect interval into io_after_gtids \
io_before_gtids is iterate join json_table key keys kill lag last_value lateral lead leading \
leave left library like limit linear lines load localtime localtimestamp lock long longblob \
longtext loop low_priority manual master_bind master_ssl_verify_server_cert match maxvalue \
mediumblob mediumint mediumtext middleint minute_microsecond minute_second mod modifies \
natural no_write_to_binlog not nth_value ntile null numeric of on optimize optimizer_costs \
option optionally or order out outer outfile over parallel partition percent_rank precision \
primary procedure purge qualify range rank read read_write reads real recursive references \
regexp release rename repeat replace require resignal restrict return revoke right rlike row \
row_number rows schema schemas second_microsecond select sensitive separator set show signal \
smallint spatial specific sql sql_big_result sql_calc_found_rows sql_small_result \
sqlexception sqlstate sqlwarning ssl starting stored straight_join system table tablesample \
terminated then tinyblob tinyint tinytext to trailing trigger true undo union unique unlock \
unsigned update usage use using utc_date utc_time utc_timestamp values varbinary varchar \
varcharacter varying virtual when where while window with write xor year_month zerofill";

const MSSQL_RESERVED: &str =
    "add all alter and any as asc authorization backup begin between break browse bulk by cascade \
case check checkpoint close clustered coalesce collate column commit compute constraint \
contains containstable continue convert create cross current current_date current_time \
current_timestamp current_user cursor database dbcc deallocate declare default delete deny \
desc disk distinct distributed double drop dump else end errlvl escape except exec execute \
exists exit external fetch file fillfactor for foreign freetext freetexttable from full \
function goto grant group having holdlock identity identity_insert identitycol if in index \
inner insert intersect into is join key kill left like lineno load merge national nocheck \
nonclustered not null nullif of off offsets on open opendatasource openquery openrowset \
openxml option or order outer over percent pivot plan precision primary print proc procedure \
public raiserror read readtext reconfigure references replication restore restrict return \
revert revoke right rollback rowcount rowguidcol rule save schema securityaudit select \
semantickeyphrasetable semanticsimilaritydetailstable semanticsimilaritytable session_user \
set setuser shutdown some statistics system_user table tablesample textsize then to top tran \
transaction trigger truncate try_convert tsequal union unique unpivot update updatetext use \
user values varying view waitfor when where while with within writetext";

const TRINO_RESERVED: &str =
    "alter and as auto between by case cast constraint create cross cube current_catalog \
current_date current_path current_role current_schema current_time current_timestamp \
current_user deallocate delete describe distinct drop else end escape except exists extract \
false for from full group grouping having in inner insert intersect into is join json_array \
json_exists json_object json_query json_serialize json_table json_value left like listagg \
localtime localtimestamp natural normalize not null on or order outer overlaps prepare \
recursive right rollup select skip table then trim true uescape union unnest using values \
when where with";

const VERTICA_RESERVED: &str =
    "all analyse analyze and any array as asc authorization between bigint binary bit boolean \
both case cast char char_length character_length check collate column constraint correlation \
create cross current_database current_date current_schema current_time current_timestamp \
current_user datediff datetime decimal decode default deferrable desc distinct do else \
encoded end except exists extract false float for foreign from full grant group grouped \
having ilike ilikeb in initially inner inout int integer intersect interval intervalym into \
is isnull join ksafe leading left like likeb limit localtime localtimestamp match minus \
money natural nchar new none not notnull null nullsequal number numeric off offset old on \
only or order out outer over overlaps overlay pinned placing position precision primary \
projection real references right row schema segmented select session_user similar \
smalldatetime smallint some substring sysdate table text then time timeseries timestamp \
timestampadd timestampdiff timestamptz timetz timezone tinyint to trailing treat trim true \
unbounded union unique unsegmented user using uuid varbinary varchar varchar2 when where \
window with within";

fn in_list(list: &str, word: &str) -> bool {
    list.split_ascii_whitespace()
        .any(|reserved| reserved.eq_ignore_ascii_case(word))
}

impl Dialect {
    pub fn new(name: D) -> Self {
        Self { name }
    }

    pub fn is_mysql(self) -> bool {
        self.name == D::Mysql
    }

    pub fn is_mssql(self) -> bool {
        self.name == D::Mssql
    }

    pub fn is_postgres(self) -> bool {
        self.name == D::Postgres
    }

    pub fn is_trino(self) -> bool {
        self.name == D::Trino
    }

    pub fn dollar_quotes(self) -> bool {
        self.name == D::Postgres
    }

    pub fn nested_comments(self) -> bool {
        matches!(self.name, D::Postgres | D::Mssql)
    }

    pub fn quotes(self) -> (char, char) {
        match self.name {
            D::Mysql => ('`', '`'),
            D::Mssql => ('[', ']'),
            _ => ('"', '"'),
        }
    }

    pub fn is_reserved(self, word: &str) -> bool {
        let list = match self.name {
            D::Mysql => MYSQL_RESERVED,
            D::Mssql => MSSQL_RESERVED,
            D::Trino => TRINO_RESERVED,
            D::Vertica => VERTICA_RESERVED,
            D::Postgres | D::Ansi => POSTGRES_RESERVED,
        };
        in_list(list, word)
    }

    /// The name the server stores for an identifier written without quotes.
    pub fn fold_unquoted(self, name: &str) -> String {
        if self.is_postgres() {
            name.to_ascii_lowercase()
        } else {
            name.to_string()
        }
    }

    pub fn needs_quoting(self, name: &str) -> bool {
        let Some(first) = name.chars().next() else {
            return true;
        };
        // Temporary tables and table variables are written bare in Transact-SQL.
        let body = if self.is_mssql() && (first == '#' || first == '@') {
            name.trim_start_matches(first)
        } else {
            name
        };
        let letter = |c: char| {
            c.is_ascii_alphabetic() || c == '_' || (!self.is_trino() && c.is_alphabetic())
        };
        match body.chars().next() {
            Some(c) if letter(c) => {}
            _ => return true,
        }
        let plain = body
            .chars()
            .all(|c| letter(c) || c.is_ascii_digit() || (c == '$' && !self.is_trino()));
        if !plain {
            return true;
        }
        if self.is_postgres() && name.chars().any(char::is_uppercase) {
            return true;
        }
        self.is_reserved(name)
    }

    pub fn quoted(self, name: &str) -> String {
        let (open, close) = self.quotes();
        let mut out = String::with_capacity(name.len() + 2);
        out.push(open);
        for c in name.chars() {
            out.push(c);
            if c == close {
                out.push(c);
            }
        }
        out.push(close);
        out
    }

    pub fn ident(self, name: &str) -> String {
        if self.needs_quoting(name) {
            self.quoted(name)
        } else {
            name.to_string()
        }
    }
}
