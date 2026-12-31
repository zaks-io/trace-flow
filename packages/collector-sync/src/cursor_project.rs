// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Streaming/projected deserialization for Cursor `composerData:` and
// `bubbleId:` JSON blobs so reading a multi-GB `state.vscdb` skips unused fields (`codeBlocks`,
// `context`, `lints`, `diffHistories`, file contents in `params`) without allocating full ASTs.

use std::fmt;

use collector_parser::emit_pr_links::extract_pr_link_urls;
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::ComposerRow;

/// Stack-allocated JSON object key for Cursor blob deserialization (zero heap allocation).
struct FieldKey {
    buf: [u8; 32],
    len: u8,
}

impl FieldKey {
    fn as_str(&self) -> &str {
        if (self.len as usize) <= self.buf.len() {
            std::str::from_utf8(&self.buf[..self.len as usize]).unwrap_or("")
        } else {
            ""
        }
    }
}

impl<'de> Deserialize<'de> for FieldKey {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = FieldKey;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("json key")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let bytes = v.as_bytes();
                let mut buf = [0u8; 32];
                if bytes.len() <= buf.len() {
                    buf[..bytes.len()].copy_from_slice(bytes);
                    Ok(FieldKey {
                        buf,
                        len: bytes.len() as u8,
                    })
                } else {
                    Ok(FieldKey { buf, len: u8::MAX })
                }
            }
        }
        d.deserialize_str(V)
    }
}

macro_rules! skip_non_map_types {
    ($ret:expr) => {
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok($ret)
        }
    };
}

struct LenientStr(Option<String>);
impl<'de> Deserialize<'de> for LenientStr {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientStr;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LenientStr(Some(v.to_owned())))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(LenientStr(Some(v)))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientStr(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientStr(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientStr(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientStr(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientStr(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientStr(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientStr(None))
            }
        }
        d.deserialize_any(V)
    }
}

struct LenientI64(Option<i64>);
impl<'de> Deserialize<'de> for LenientI64 {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientI64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json")
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LenientI64(Some(v)))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LenientI64(i64::try_from(v).ok()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientI64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientI64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientI64(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Captures `createdAt` as either a JSON string or integer without allocating anything else.
struct CreatedAtJson(Option<Value>);
impl<'de> Deserialize<'de> for CreatedAtJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = CreatedAtJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("createdAt")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(Some(Value::String(v.to_owned()))))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(Some(Value::String(v))))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(Some(Value::from(v))))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(i64::try_from(v).ok().map(Value::from)))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CreatedAtJson(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(CreatedAtJson(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(CreatedAtJson(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Compact representation of `bubble.text`: discards huge prose while preserving non-emptiness and
/// every canonical PR link in first-appearance order.
struct CompactBubbleText(Option<String>);
impl<'de> Deserialize<'de> for CompactBubbleText {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = CompactBubbleText;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bubble text")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                if v.is_empty() {
                    return Ok(CompactBubbleText(None));
                }
                let urls = extract_pr_link_urls(v);
                if urls.is_empty() {
                    Ok(CompactBubbleText(Some(" ".to_string())))
                } else {
                    Ok(CompactBubbleText(Some(urls.join(" "))))
                }
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(CompactBubbleText(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(CompactBubbleText(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(CompactBubbleText(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(CompactBubbleText(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CompactBubbleText(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(CompactBubbleText(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(CompactBubbleText(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Checks only whether `thinking.text` is a non-empty string without retaining the reasoning text.
struct HasThinkingText(bool);
impl<'de> Deserialize<'de> for HasThinkingText {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct NonEmptyStr(bool);
        impl<'de> Deserialize<'de> for NonEmptyStr {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                struct V;
                impl<'de> Visitor<'de> for V {
                    type Value = NonEmptyStr;
                    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                        f.write_str("any json")
                    }
                    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(!v.is_empty()))
                    }
                    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_unit<E>(self) -> Result<Self::Value, E> {
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_seq<A: SeqAccess<'de>>(
                        self,
                        mut seq: A,
                    ) -> Result<Self::Value, A::Error> {
                        while seq.next_element::<IgnoredAny>()?.is_some() {}
                        Ok(NonEmptyStr(false))
                    }
                    fn visit_map<A: MapAccess<'de>>(
                        self,
                        mut map: A,
                    ) -> Result<Self::Value, A::Error> {
                        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                        Ok(NonEmptyStr(false))
                    }
                }
                d.deserialize_any(V)
            }
        }
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = HasThinkingText;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("thinking object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut has = false;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "text" {
                        has = map.next_value::<NonEmptyStr>()?.0;
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(HasThinkingText(has))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(HasThinkingText(false))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(HasThinkingText(false))
            }
        }
        d.deserialize_any(V)
    }
}

struct TokenCountJson(Option<(i64, i64)>);
impl<'de> Deserialize<'de> for TokenCountJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = TokenCountJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("tokenCount")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut input = 0i64;
                let mut output = 0i64;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "inputTokens" => input = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                        "outputTokens" => output = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(TokenCountJson(Some((input, output))))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(TokenCountJson(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(TokenCountJson(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Projects `toolFormerData.params` JSON string down to only the 4 keys `collector-parser` reads,
/// discarding large file bodies (`contents`, `oldString`, `newString`, diffs).
fn compact_tool_params(raw: &str) -> Option<String> {
    struct CompactParams(Option<Map<String, Value>>);
    impl<'de> Deserialize<'de> for CompactParams {
        fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = CompactParams;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("params object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = Map::new();
                    while let Some(key) = map.next_key::<FieldKey>()? {
                        match key.as_str() {
                            "targetFile" => {
                                // Preserve non-string presence as `Value::Null` because the
                                // reference parser chains `.get("targetFile").or_else(||
                                // .get("effectiveUri"))` before `.and_then(Value::as_str)`.
                                let val = match map.next_value::<LenientStr>()?.0 {
                                    Some(s) => Value::String(s),
                                    None => Value::Null,
                                };
                                out.insert("targetFile".to_owned(), val);
                            }
                            "effectiveUri" | "relativeWorkspacePath" | "command" => {
                                if let Some(s) = map.next_value::<LenientStr>()?.0 {
                                    out.insert(key.as_str().to_owned(), Value::String(s));
                                }
                            }
                            _ => {
                                let _: IgnoredAny = map.next_value()?;
                            }
                        }
                    }
                    Ok(CompactParams(Some(out)))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(CompactParams(None))
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(CompactParams(None))
                }
            }
            d.deserialize_any(V)
        }
    }
    let parsed = serde_json::from_str::<CompactParams>(raw).ok()?.0?;
    if parsed.is_empty() {
        return None;
    }
    serde_json::to_string(&Value::Object(parsed)).ok()
}

struct ToolFormerJson(Option<Value>);
impl<'de> Deserialize<'de> for ToolFormerJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ToolFormerJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("toolFormerData")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut name: Option<String> = None;
                let mut tool_call_id: Option<String> = None;
                let mut status: Option<String> = None;
                let mut params: Option<String> = None;
                let mut result: Option<String> = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "name" => name = map.next_value::<LenientStr>()?.0,
                        "toolCallId" => tool_call_id = map.next_value::<LenientStr>()?.0,
                        "status" => status = map.next_value::<LenientStr>()?.0,
                        "params" => {
                            params = map
                                .next_value::<LenientStr>()?
                                .0
                                .as_deref()
                                .and_then(compact_tool_params);
                        }
                        "result" => result = map.next_value::<LenientStr>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                let mut out = Map::new();
                if let Some(v) = name {
                    out.insert("name".into(), Value::String(v));
                }
                if let Some(v) = tool_call_id {
                    out.insert("toolCallId".into(), Value::String(v));
                }
                let is_error = status.as_deref() == Some("error");
                if let Some(v) = status {
                    out.insert("status".into(), Value::String(v));
                }
                if let Some(v) = params {
                    out.insert("params".into(), Value::String(v));
                }
                if let Some(res) = result {
                    // `emit_cursor_tools` only reads `result` as error text when `status == "error"`;
                    // non-error results are only scanned for PR links by `emit_pr_links`.
                    if is_error {
                        out.insert("result".into(), Value::String(res));
                    } else {
                        let urls = extract_pr_link_urls(&res);
                        if !urls.is_empty() {
                            out.insert("result".into(), Value::String(urls.join(" ")));
                        }
                    }
                }
                Ok(ToolFormerJson(Some(Value::Object(out))))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ToolFormerJson(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ToolFormerJson(None))
            }
        }
        d.deserialize_any(V)
    }
}

struct ProjectedBubbleJson(Option<Map<String, Value>>);
impl<'de> Deserialize<'de> for ProjectedBubbleJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ProjectedBubbleJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bubble object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "bubbleId" => {
                            if let Some(v) = map.next_value::<LenientStr>()?.0 {
                                out.insert("bubbleId".into(), Value::String(v));
                            }
                        }
                        "type" => {
                            if let Some(v) = map.next_value::<LenientI64>()?.0 {
                                out.insert("type".into(), Value::from(v));
                            }
                        }
                        "createdAt" => {
                            if let Some(v) = map.next_value::<CreatedAtJson>()?.0 {
                                out.insert("createdAt".into(), v);
                            }
                        }
                        "text" => {
                            if let Some(v) = map.next_value::<CompactBubbleText>()?.0 {
                                out.insert("text".into(), Value::String(v));
                            }
                        }
                        "thinking" => {
                            if map.next_value::<HasThinkingText>()?.0 {
                                out.insert("thinking".into(), json!({ "text": "x" }));
                            }
                        }
                        "tokenCount" => {
                            if let Some((input, output)) = map.next_value::<TokenCountJson>()?.0 {
                                out.insert(
                                    "tokenCount".into(),
                                    json!({ "inputTokens": input, "outputTokens": output }),
                                );
                            }
                        }
                        "toolFormerData" => {
                            if let Some(v) = map.next_value::<ToolFormerJson>()?.0 {
                                out.insert("toolFormerData".into(), v);
                            }
                        }
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(ProjectedBubbleJson(Some(out)))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ProjectedBubbleJson(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ProjectedBubbleJson(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// One projected Cursor bubble paired with the SHA-256 digest of its raw SQLite bytes.
pub(super) struct ProjectedBubble {
    pub(super) record: Value,
    pub(super) raw_sha256: [u8; 32],
}

/// Parse one raw `bubbleId:` JSON blob into a compact projected bubble + raw SHA-256 digest.
/// Returns `None` for NULL, malformed JSON, lone UTF-16 surrogates, out-of-range numbers, or
/// non-object JSON values.
pub(super) fn project_bubble(bytes: &[u8], composer: &ComposerRow) -> Option<ProjectedBubble> {
    if collector_parser::lenient_de::json_has_value_parity_error(bytes) {
        return None;
    }
    let mut map = serde_json::from_slice::<ProjectedBubbleJson>(bytes)
        .ok()?
        .0?;
    map.insert(
        "__composer_id".to_string(),
        Value::String(composer.composer_id.clone()),
    );
    map.insert(
        "__model".to_string(),
        match &composer.model_name {
            Some(m) => Value::String(m.clone()),
            None => Value::Null,
        },
    );
    if let Some(started) = composer.created_at_ms {
        map.insert("__started_at".to_string(), Value::from(started));
    }
    let raw_sha256: [u8; 32] = Sha256::digest(bytes).into();
    Some(ProjectedBubble {
        record: Value::Object(map),
        raw_sha256,
    })
}

/// Lightweight lenient deserializer for `composerData:<id>` rows: reads only
/// `modelConfig.modelName` and `createdAt`, skipping the rest of the multi-hundred-KB JSON blob.
#[derive(Default)]
pub(super) struct ComposerHeaderJson {
    pub(super) model_name: Option<String>,
    pub(super) created_at_ms: Option<i64>,
}

struct ModelConfigJson(Option<String>);
impl<'de> Deserialize<'de> for ModelConfigJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ModelConfigJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut name = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "modelName" {
                        name = map.next_value::<LenientStr>()?.0;
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(ModelConfigJson(name))
            }
            skip_non_map_types!(ModelConfigJson(None));
        }
        d.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for ComposerHeaderJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ComposerHeaderJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = ComposerHeaderJson::default();
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "modelConfig" => out.model_name = map.next_value::<ModelConfigJson>()?.0,
                        "createdAt" => out.created_at_ms = map.next_value::<LenientI64>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(out)
            }
            skip_non_map_types!(ComposerHeaderJson::default());
        }
        d.deserialize_any(V)
    }
}

pub(super) fn parse_composer_header(bytes: &[u8]) -> ComposerHeaderJson {
    serde_json::from_slice::<ComposerHeaderJson>(bytes).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use collector_contracts::AgentSource;
    use collector_parser::assemble::session_facts;
    use collector_parser::session_context::SessionContext;
    use serde_json::json;

    #[test]
    fn non_string_target_file_preserves_relative_workspace_fallback_parity() {
        let composer = ComposerRow {
            composer_id: "comp-1".to_string(),
            model_name: Some("claude-sonnet-4".to_string()),
            created_at_ms: Some(1_700_000_000_000),
        };
        let raw_bubble = json!({
            "bubbleId": "b1",
            "type": 2,
            "createdAt": 1_700_000_001_000i64,
            "toolFormerData": {
                "name": "read_file_v2",
                "toolCallId": "tc1",
                "status": "completed",
                "params": "{\"targetFile\":null,\"effectiveUri\":\"/repo/a.rs\",\"relativeWorkspacePath\":\"src/a.rs\"}"
            }
        });
        let raw_bytes = serde_json::to_vec(&raw_bubble).unwrap();

        let mut reference_record = raw_bubble.as_object().unwrap().clone();
        reference_record.insert("__composer_id".into(), Value::String("comp-1".into()));
        reference_record.insert("__model".into(), Value::String("claude-sonnet-4".into()));
        reference_record.insert("__started_at".into(), Value::from(1_700_000_000_000i64));

        let projected = project_bubble(&raw_bytes, &composer).expect("projected bubble");
        let ctx = SessionContext {
            vendor_session_id: "comp-1".to_string(),
            repo_root: "/repo".to_string(),
            vendor_started_at: Some(1_700_000_000_000),
            ..SessionContext::default()
        };

        let expected = session_facts(
            AgentSource::Cursor,
            &[Value::Object(reference_record)],
            &ctx,
        );
        let actual = session_facts(AgentSource::Cursor, &[projected.record], &ctx);
        assert_eq!(actual, expected);
        assert_eq!(actual.file_events.len(), 1);
        assert_eq!(actual.file_events[0].normalized_repo_path, "src/a.rs");
        assert_eq!(actual.file_events[0].source_block_index, 0);
    }

    #[test]
    fn bubble_with_lone_surrogate_in_ignored_field_is_rejected() {
        let composer = ComposerRow {
            composer_id: "comp-1".to_string(),
            model_name: None,
            created_at_ms: None,
        };
        let raw = br#"{"bubbleId":"b1","type":1,"codeBlocks":["\ud800"]}"#;
        assert!(serde_json::from_slice::<Value>(raw).is_err());
        assert!(project_bubble(raw, &composer).is_none());
    }
}
