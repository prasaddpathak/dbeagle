//! One value as the store hands it around: text and nested values may borrow
//! from the request that carries them or from the store.
use std::borrow::Cow;
use std::fmt;

use serde::de::value::{MapAccessDeserializer, SeqAccessDeserializer};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, Serializer};
use serde_json::{Number, Value};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum CellValue<'a> {
    Null,
    Bool(bool),
    Number(Number),
    Text(Cow<'a, str>),
    /// Only arrays and objects; scalars have their own variants.
    Nested(Value),
}

impl CellValue<'_> {
    pub fn is_null(&self) -> bool {
        matches!(self, CellValue::Null)
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            CellValue::Text(text) => Some(text),
            _ => None,
        }
    }

    pub fn into_value(self) -> Value {
        match self {
            CellValue::Null => Value::Null,
            CellValue::Bool(boolean) => Value::Bool(boolean),
            CellValue::Number(number) => Value::Number(number),
            CellValue::Text(text) => Value::String(text.into_owned()),
            CellValue::Nested(value) => value,
        }
    }
}

impl From<Value> for CellValue<'_> {
    fn from(value: Value) -> Self {
        match value {
            Value::Null => CellValue::Null,
            Value::Bool(boolean) => CellValue::Bool(boolean),
            Value::Number(number) => CellValue::Number(number),
            Value::String(text) => CellValue::Text(Cow::Owned(text)),
            nested => CellValue::Nested(nested),
        }
    }
}

impl<'a> From<&'a Value> for CellValue<'a> {
    fn from(value: &'a Value) -> Self {
        match value {
            Value::Null => CellValue::Null,
            Value::Bool(boolean) => CellValue::Bool(*boolean),
            Value::Number(number) => CellValue::Number(number.clone()),
            Value::String(text) => CellValue::Text(Cow::Borrowed(text)),
            nested => CellValue::Nested(nested.clone()),
        }
    }
}

impl Serialize for CellValue<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            CellValue::Null => serializer.serialize_unit(),
            CellValue::Bool(boolean) => serializer.serialize_bool(*boolean),
            CellValue::Number(number) => number.serialize(serializer),
            CellValue::Text(text) => serializer.serialize_str(text),
            CellValue::Nested(value) => value.serialize(serializer),
        }
    }
}

/// Accepts what `Value` accepts, with the same conversions, but borrows text
/// from the input so that ingesting a page copies it only once, into the store.
impl<'de> Deserialize<'de> for CellValue<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Cells;

        impl<'de> Visitor<'de> for Cells {
            type Value = CellValue<'de>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
                Ok(CellValue::Bool(value))
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
                Ok(CellValue::Number(value.into()))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(CellValue::Number(value.into()))
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
                Ok(Number::from_f64(value).map_or(CellValue::Null, CellValue::Number))
            }

            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
                Ok(CellValue::Text(Cow::Borrowed(value)))
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(CellValue::Text(Cow::Owned(value.to_owned())))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(CellValue::Text(Cow::Owned(value)))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(CellValue::Null)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CellValue::Null)
            }

            fn visit_some<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> Result<Self::Value, D::Error> {
                Deserialize::deserialize(deserializer)
            }

            // Arrays and objects are left to `Value`, which also words their errors.
            fn visit_seq<A: SeqAccess<'de>>(self, access: A) -> Result<Self::Value, A::Error> {
                Value::deserialize(SeqAccessDeserializer::new(access)).map(CellValue::Nested)
            }

            fn visit_map<A: MapAccess<'de>>(self, access: A) -> Result<Self::Value, A::Error> {
                Value::deserialize(MapAccessDeserializer::new(access)).map(CellValue::Nested)
            }
        }

        deserializer.deserialize_any(Cells)
    }
}
