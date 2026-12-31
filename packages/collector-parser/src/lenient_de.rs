// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Type-tolerant serde deserializers and bounded JSONL line streaming
// so large transcripts can be projected line-by-line without materializing `Vec<serde_json::Value>`.

//! Type-tolerant deserialization helpers and bounded streaming JSONL reader.
//!
//! `serde_json::Value` accepts any valid JSON value for any field (returning `None` from
//! `.as_str()` / `.as_i64()` when a field has an unexpected type). Strict `#[derive(Deserialize)]`
//! structs would instead treat a type mismatch on one field as a malformed line and increment
//! `skipped_lines`. The `Lenient*` wrappers below mirror `Value` accessors exactly while skipping
//! unwanted JSON subtrees via [`IgnoredAny`] without allocating them.

use std::fmt;
use std::io::{self, BufRead, ErrorKind, Read};

use serde::de::{
    Deserialize, DeserializeOwned, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor,
};
use serde_json::Value;

/// Lines up to this byte length are read into a single reusable buffer and parsed with
/// `serde_json::from_slice` (fast path). Longer lines stream through `serde_json::from_reader`
/// without growing the buffer, keeping line-buffer memory strictly bounded even on multi-MB lines.
const FAST_LINE_LIMIT_BYTES: usize = 256 * 1024;
/// Number of leading Unicode scalar values captured for the file head hash.
pub const HEAD_HASH_CHAR_LIMIT: usize = 4096;

/// Outcome of streaming a JSONL reader.
#[derive(Debug, Default)]
pub struct JsonlStreamStats {
    /// Leading up to [`HEAD_HASH_CHAR_LIMIT`] chars of the raw stream, matching `read_line` head capture.
    pub head: String,
    /// Non-blank lines that were not valid JSON.
    pub skipped_lines: u32,
}

/// Incrementally validates UTF-8 bytes across arbitrary chunk boundaries and captures the first
/// [`HEAD_HASH_CHAR_LIMIT`] chars into `head`.
struct Utf8HeadTracker {
    carry: [u8; 4],
    carry_len: usize,
    head: String,
    head_chars: usize,
}

impl Utf8HeadTracker {
    fn new() -> Self {
        Self {
            carry: [0; 4],
            carry_len: 0,
            head: String::new(),
            head_chars: 0,
        }
    }

    fn push_bytes(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        if self.carry_len > 0 {
            while !bytes.is_empty() && self.carry_len < 4 {
                self.carry[self.carry_len] = bytes[0];
                self.carry_len += 1;
                bytes = &bytes[1..];
                let carry = self.carry;
                match std::str::from_utf8(&carry[..self.carry_len]) {
                    Ok(valid) => {
                        self.capture_head(valid);
                        self.carry_len = 0;
                        break;
                    }
                    Err(err) if err.error_len().is_some() => return Err(invalid_utf8()),
                    Err(_) => {}
                }
            }
            if self.carry_len > 0 {
                return Ok(());
            }
        }
        if !bytes.is_empty() {
            match std::str::from_utf8(bytes) {
                Ok(valid) => {
                    self.capture_head(valid);
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        // SAFETY: `valid_up_to` is guaranteed valid UTF-8 by `Utf8Error`.
                        let valid = std::str::from_utf8(&bytes[..valid_up_to]).expect("valid utf8");
                        self.capture_head(valid);
                    }
                    if err.error_len().is_some() {
                        return Err(invalid_utf8());
                    }
                    let rest = &bytes[valid_up_to..];
                    self.carry[..rest.len()].copy_from_slice(rest);
                    self.carry_len = rest.len();
                }
            }
        }
        Ok(())
    }

    fn finish(&self) -> io::Result<()> {
        if self.carry_len != 0 {
            return Err(invalid_utf8());
        }
        Ok(())
    }

    fn capture_head(&mut self, valid: &str) {
        if self.head_chars >= HEAD_HASH_CHAR_LIMIT {
            return;
        }
        let remaining = HEAD_HASH_CHAR_LIMIT - self.head_chars;
        for ch in valid.chars().take(remaining) {
            self.head.push(ch);
            self.head_chars += 1;
        }
    }
}

fn invalid_utf8() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "stream did not contain valid UTF-8")
}

/// Streams the remainder of a single `\n`-terminated line from `inner`, validating UTF-8 and
/// capturing leading head chars in 16 KiB chunks so `serde_json::Deserializer::from_reader`'s
/// 1-byte `read()` calls stay fast without buffering the whole line. Also runs the zero-alloc
/// value-parity validator so ignored fields match `serde_json::Value`'s rejection of lone UTF-16
/// surrogates and out-of-range numbers.
struct SingleLineTail<'a, R: BufRead> {
    inner: &'a mut R,
    tracker: &'a mut Utf8HeadTracker,
    parity: JsonValueParityValidator,
    buf: [u8; 16 * 1024],
    pos: usize,
    len: usize,
    eof_of_line: bool,
    io_error: Option<io::Error>,
}

impl<'a, R: BufRead> SingleLineTail<'a, R> {
    fn new(inner: &'a mut R, tracker: &'a mut Utf8HeadTracker, prefix: &[u8]) -> Self {
        let mut parity = JsonValueParityValidator::new();
        parity.push_bytes(prefix);
        Self {
            inner,
            tracker,
            parity,
            buf: [0; 16 * 1024],
            pos: 0,
            len: 0,
            eof_of_line: false,
            io_error: None,
        }
    }

    fn is_finished(&self) -> bool {
        self.eof_of_line && self.pos == self.len
    }

    fn refill(&mut self) -> io::Result<usize> {
        if self.eof_of_line {
            return Ok(0);
        }
        let avail = match self.inner.fill_buf() {
            Ok(buf) => buf,
            Err(err) => {
                let kind = err.kind();
                let msg = err.to_string();
                self.io_error = Some(err);
                return Err(io::Error::new(kind, msg));
            }
        };
        if avail.is_empty() {
            self.eof_of_line = true;
            return Ok(0);
        }
        let cap = avail.len().min(self.buf.len());
        let slice = &avail[..cap];
        let (take, hit_nl) = match slice.iter().position(|&b| b == b'\n') {
            Some(idx) => (idx + 1, true),
            None => (cap, false),
        };
        if let Err(err) = self.tracker.push_bytes(&slice[..take]) {
            let kind = err.kind();
            let msg = err.to_string();
            self.io_error = Some(err);
            return Err(io::Error::new(kind, msg));
        }
        self.parity.push_bytes(&slice[..take]);
        self.buf[..take].copy_from_slice(&slice[..take]);
        self.inner.consume(take);
        self.pos = 0;
        self.len = take;
        if hit_nl {
            self.eof_of_line = true;
        }
        Ok(take)
    }

    fn drain(&mut self) -> io::Result<()> {
        if let Some(err) = self.io_error.take() {
            return Err(err);
        }
        self.pos = self.len;
        while !self.eof_of_line {
            let avail = self.inner.fill_buf()?;
            if avail.is_empty() {
                self.eof_of_line = true;
                break;
            }
            let (take, hit_nl) = match avail.iter().position(|&b| b == b'\n') {
                Some(idx) => (idx + 1, true),
                None => (avail.len(), false),
            };
            self.tracker.push_bytes(&avail[..take])?;
            self.parity.push_bytes(&avail[..take]);
            self.inner.consume(take);
            if hit_nl {
                self.eof_of_line = true;
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct NumberAcc {
    buf: [u8; 96],
    len: u8,
    overflowed_buf: bool,
    has_exp: bool,
    in_frac: bool,
    in_exp: bool,
    exp_neg: bool,
    has_nonzero: bool,
    sig_before_dot: i64,
    leading_zeros_after_dot: i64,
    sig_digits: [u8; 20],
    sig_len: u8,
    exp_val: i64,
}

impl NumberAcc {
    fn start(first: u8) -> Self {
        let mut acc = Self {
            buf: [0; 96],
            len: 0,
            overflowed_buf: false,
            has_exp: false,
            in_frac: false,
            in_exp: false,
            exp_neg: false,
            has_nonzero: false,
            sig_before_dot: 0,
            leading_zeros_after_dot: 0,
            sig_digits: [0; 20],
            sig_len: 0,
            exp_val: 0,
        };
        acc.push(first);
        acc
    }

    fn push(&mut self, b: u8) {
        if !self.overflowed_buf {
            let idx = self.len as usize;
            if idx < self.buf.len() {
                self.buf[idx] = b;
                self.len += 1;
            } else {
                self.overflowed_buf = true;
            }
        }
        match b {
            b'.' => self.in_frac = true,
            b'e' | b'E' => {
                self.has_exp = true;
                self.in_exp = true;
            }
            b'-' if self.in_exp => self.exp_neg = true,
            b'+' | b'-' => {}
            b'0'..=b'9' => {
                if self.in_exp {
                    self.exp_val = self
                        .exp_val
                        .saturating_mul(10)
                        .saturating_add(i64::from(b - b'0'));
                } else {
                    if b != b'0' {
                        self.has_nonzero = true;
                    }
                    if self.has_nonzero {
                        if (self.sig_len as usize) < self.sig_digits.len() {
                            self.sig_digits[self.sig_len as usize] = b;
                            self.sig_len += 1;
                        }
                        if !self.in_frac {
                            self.sig_before_dot = self.sig_before_dot.saturating_add(1);
                        }
                    } else if self.in_frac {
                        self.leading_zeros_after_dot =
                            self.leading_zeros_after_dot.saturating_add(1);
                    }
                }
            }
            _ => {}
        }
    }

    fn is_finite_json_number(&self) -> bool {
        if !self.overflowed_buf {
            if !self.has_exp {
                // At most 96 digits without an exponent: strictly `< 10^96 << f64::MAX`.
                return true;
            }
            return std::str::from_utf8(&self.buf[..self.len as usize])
                .ok()
                .and_then(|s| s.parse::<f64>().ok())
                .is_some_and(f64::is_finite);
        }
        if !self.has_nonzero {
            return true;
        }
        let mantissa_exp = if self.sig_before_dot > 0 {
            self.sig_before_dot - 1
        } else {
            -(self.leading_zeros_after_dot.saturating_add(1))
        };
        let signed_exp = if self.exp_neg {
            self.exp_val.saturating_neg()
        } else {
            self.exp_val
        };
        let total_exp = mantissa_exp.saturating_add(signed_exp);
        if total_exp > 308 {
            return false;
        }
        if total_exp < 308 {
            return true;
        }
        // Boundary `total_exp == 308`: format normalized `d.ddd...e308` on stack.
        let mut norm = [0u8; 32];
        let mut n = 0usize;
        norm[n] = self.sig_digits[0];
        n += 1;
        if self.sig_len > 1 {
            norm[n] = b'.';
            n += 1;
            let rest = (self.sig_len as usize) - 1;
            norm[n..n + rest].copy_from_slice(&self.sig_digits[1..self.sig_len as usize]);
            n += rest;
        }
        norm[n..n + 4].copy_from_slice(b"e308");
        n += 4;
        std::str::from_utf8(&norm[..n])
            .ok()
            .and_then(|s| s.parse::<f64>().ok())
            .is_some_and(f64::is_finite)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ParityScanState {
    Outside,
    InNumber(NumberAcc),
    InString,
    Backslash,
    UHex {
        val: u16,
        count: u8,
        after_high: bool,
    },
    AfterHigh,
    AfterHighBackslash,
}

/// Zero-allocation streaming validator restoring exact `serde_json::Value` rejection parity on
/// fields consumed via `serde::de::IgnoredAny`:
/// 1. Rejects unpaired UTF-16 surrogate escapes (`\uD800`..`\uDFFF`) inside JSON strings.
/// 2. Rejects out-of-range JSON numbers (`f64::is_infinite()`, e.g. `1e400`) outside strings.
struct JsonValueParityValidator {
    state: ParityScanState,
    invalid: bool,
}

impl JsonValueParityValidator {
    fn new() -> Self {
        Self {
            state: ParityScanState::Outside,
            invalid: false,
        }
    }

    fn push_bytes(&mut self, bytes: &[u8]) {
        if self.invalid {
            return;
        }
        let mut i = 0;
        while i < bytes.len() {
            match self.state {
                ParityScanState::Outside => {
                    match bytes[i..]
                        .iter()
                        .position(|&b| b == b'"' || b == b'-' || b.is_ascii_digit())
                    {
                        Some(rel) => {
                            let b = bytes[i + rel];
                            i += rel + 1;
                            self.state = if b == b'"' {
                                ParityScanState::InString
                            } else {
                                ParityScanState::InNumber(NumberAcc::start(b))
                            };
                        }
                        None => return,
                    }
                }
                ParityScanState::InNumber(mut acc) => {
                    while i < bytes.len() {
                        let b = bytes[i];
                        if b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-') {
                            acc.push(b);
                            i += 1;
                        } else {
                            if !acc.is_finite_json_number() {
                                self.invalid = true;
                                return;
                            }
                            self.state = ParityScanState::Outside;
                            break;
                        }
                    }
                    if matches!(self.state, ParityScanState::InNumber(_)) {
                        self.state = ParityScanState::InNumber(acc);
                    }
                }
                ParityScanState::InString => {
                    match bytes[i..].iter().position(|&b| b == b'"' || b == b'\\') {
                        Some(rel) => {
                            let b = bytes[i + rel];
                            i += rel + 1;
                            self.state = if b == b'"' {
                                ParityScanState::Outside
                            } else {
                                ParityScanState::Backslash
                            };
                        }
                        None => return,
                    }
                }
                ParityScanState::Backslash => {
                    let b = bytes[i];
                    i += 1;
                    self.state = if b == b'u' {
                        ParityScanState::UHex {
                            val: 0,
                            count: 0,
                            after_high: false,
                        }
                    } else {
                        ParityScanState::InString
                    };
                }
                ParityScanState::UHex {
                    val,
                    count,
                    after_high,
                } => {
                    let Some(nibble) = hex_nibble(bytes[i]) else {
                        self.invalid = true;
                        return;
                    };
                    i += 1;
                    let next_val = (val << 4) | u16::from(nibble);
                    let next_count = count + 1;
                    if next_count < 4 {
                        self.state = ParityScanState::UHex {
                            val: next_val,
                            count: next_count,
                            after_high,
                        };
                    } else if after_high {
                        if (0xDC00..=0xDFFF).contains(&next_val) {
                            self.state = ParityScanState::InString;
                        } else {
                            self.invalid = true;
                            return;
                        }
                    } else if (0xD800..=0xDBFF).contains(&next_val) {
                        self.state = ParityScanState::AfterHigh;
                    } else if (0xDC00..=0xDFFF).contains(&next_val) {
                        self.invalid = true;
                        return;
                    } else {
                        self.state = ParityScanState::InString;
                    }
                }
                ParityScanState::AfterHigh => {
                    let b = bytes[i];
                    i += 1;
                    if b == b'\\' {
                        self.state = ParityScanState::AfterHighBackslash;
                    } else {
                        self.invalid = true;
                        return;
                    }
                }
                ParityScanState::AfterHighBackslash => {
                    let b = bytes[i];
                    i += 1;
                    if b == b'u' {
                        self.state = ParityScanState::UHex {
                            val: 0,
                            count: 0,
                            after_high: true,
                        };
                    } else {
                        self.invalid = true;
                        return;
                    }
                }
            }
        }
    }

    fn is_valid(&self) -> bool {
        if self.invalid {
            return false;
        }
        match self.state {
            ParityScanState::Outside => true,
            ParityScanState::InNumber(acc) => acc.is_finite_json_number(),
            _ => false,
        }
    }
}

/// Returns `true` when JSON `bytes` contain an unpaired UTF-16 surrogate escape (`\uD800`..`\uDFFF`)
/// or an out-of-range JSON number (`f64::is_infinite()`) that `serde_json::Value` would reject.
pub fn json_has_value_parity_error(bytes: &[u8]) -> bool {
    if bytes.len() <= 308 && !bytes.iter().any(|&b| b == b'\\' || b == b'e' || b == b'E') {
        return false;
    }
    let mut validator = JsonValueParityValidator::new();
    validator.push_bytes(bytes);
    !validator.is_valid()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

impl<R: BufRead> Read for SingleLineTail<'_, R> {
    #[inline]
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        if dst.is_empty() {
            return Ok(0);
        }
        if self.pos == self.len && self.refill()? == 0 {
            return Ok(0);
        }
        if dst.len() == 1 {
            dst[0] = self.buf[self.pos];
            self.pos += 1;
            return Ok(1);
        }
        let n = (self.len - self.pos).min(dst.len());
        dst[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

/// Read a JSONL stream line by line, deserializing each non-blank line as `T` and passing it to
/// `on_record`. Blank lines are ignored; malformed lines increment `skipped_lines`; I/O and UTF-8
/// errors abort immediately.
pub fn read_jsonl_lines<R, T, F>(mut reader: R, mut on_record: F) -> io::Result<JsonlStreamStats>
where
    R: BufRead,
    T: DeserializeOwned,
    F: FnMut(T),
{
    let mut tracker = Utf8HeadTracker::new();
    let mut skipped_lines = 0u32;
    let mut line_buf: Vec<u8> = Vec::with_capacity(8192);

    loop {
        line_buf.clear();
        let mut hit_newline = false;
        let mut hit_eof = false;

        // Fill `line_buf` up to `\n` or `FAST_LINE_LIMIT_BYTES`.
        while line_buf.len() < FAST_LINE_LIMIT_BYTES {
            let avail = reader.fill_buf()?;
            if avail.is_empty() {
                hit_eof = true;
                break;
            }
            let room = FAST_LINE_LIMIT_BYTES - line_buf.len();
            let (take, nl) = match avail.iter().position(|&b| b == b'\n') {
                Some(idx) if idx < room => (idx + 1, true),
                _ => (avail.len().min(room), false),
            };
            tracker.push_bytes(&avail[..take])?;
            line_buf.extend_from_slice(&avail[..take]);
            reader.consume(take);
            if nl {
                hit_newline = true;
                break;
            }
        }

        if hit_eof && line_buf.is_empty() {
            break;
        }

        if hit_newline || hit_eof {
            // Fast path: the whole line fits in `line_buf` (<= 256 KiB).
            // All bytes in `line_buf` were already UTF-8 validated unless a multi-byte char was
            // left incomplete at EOF, which `tracker.finish()` rejects below.
            if hit_eof {
                tracker.finish()?;
            }
            let text = std::str::from_utf8(&line_buf).map_err(|_| invalid_utf8())?;
            if text.trim().is_empty() {
                if hit_eof {
                    break;
                }
                continue;
            }
            match serde_json::from_str::<T>(text) {
                Ok(record) if !json_has_value_parity_error(&line_buf) => on_record(record),
                _ => skipped_lines = skipped_lines.saturating_add(1),
            }
            if hit_eof {
                break;
            }
        } else {
            // Oversized line (> 256 KiB): stream without growing `line_buf` any further.
            let prefix_blank = is_prefix_json_whitespace(&line_buf);
            let mut tail = SingleLineTail::new(&mut reader, &mut tracker, &line_buf);
            if prefix_blank {
                // Rare: 256 KiB of leading JSON whitespace. Find the first non-whitespace byte;
                // if the rest of the line is also blank, skip without counting a malformed line.
                let mut probe = [0u8; 4096];
                let mut first_slice: Option<(usize, usize)> = None;
                while !tail.is_finished() {
                    let n = tail.read(&mut probe)?;
                    if n == 0 {
                        break;
                    }
                    if let Some(pos) = probe[..n]
                        .iter()
                        .position(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
                    {
                        first_slice = Some((pos, n));
                        break;
                    }
                }
                if let Some((pos, n)) = first_slice {
                    let chain = io::Cursor::new(&probe[pos..n]).chain(&mut tail);
                    let mut de = serde_json::Deserializer::from_reader(chain);
                    let parsed = T::deserialize(&mut de).and_then(|value| {
                        de.end()?;
                        Ok(value)
                    });
                    if let Some(err) = tail.io_error.take() {
                        return Err(err);
                    }
                    tail.drain()?;
                    match parsed {
                        Ok(record) if tail.parity.is_valid() => on_record(record),
                        _ => skipped_lines = skipped_lines.saturating_add(1),
                    }
                }
                continue;
            }

            let chain = io::Cursor::new(line_buf.as_slice()).chain(&mut tail);
            let mut de = serde_json::Deserializer::from_reader(chain);
            let parsed = T::deserialize(&mut de).and_then(|value| {
                de.end()?;
                Ok(value)
            });
            // Always propagate any real I/O or UTF-8 error before interpreting a serde error.
            if let Some(err) = tail.io_error.take() {
                return Err(err);
            }
            tail.drain()?;
            match parsed {
                Ok(record) if tail.parity.is_valid() => on_record(record),
                _ => skipped_lines = skipped_lines.saturating_add(1),
            }
        }
    }

    tracker.finish()?;
    Ok(JsonlStreamStats {
        head: tracker.head,
        skipped_lines,
    })
}

fn is_prefix_json_whitespace(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
}

/// Stack-allocated JSON object key for `MapAccess::next_key`.
/// Works with both slice (`from_str`) and streaming (`from_reader`) deserializers, and with
/// escaped JSON keys, with zero heap allocation. Keys longer than 48 bytes cannot match any known
/// schema field and resolve to `""` (ignored).
pub(crate) struct FieldKey {
    buf: [u8; 48],
    len: u8,
}

impl FieldKey {
    pub(crate) fn as_str(&self) -> &str {
        if (self.len as usize) <= self.buf.len() {
            std::str::from_utf8(&self.buf[..self.len as usize]).unwrap_or("")
        } else {
            ""
        }
    }
}

impl<'de> Deserialize<'de> for FieldKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = FieldKey;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a json object key")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let bytes = v.as_bytes();
                let mut buf = [0u8; 48];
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
        deserializer.deserialize_str(V)
    }
}

/// Skip any JSON value in a map without allocating.
pub(crate) fn skip_value<'de, A: MapAccess<'de>>(map: &mut A) -> Result<(), A::Error> {
    let _: IgnoredAny = map.next_value()?;
    Ok(())
}

/// A JSON string, or `None` if the value had any other valid JSON type (consumed without allocating).
#[derive(Debug, Default, Clone)]
pub(crate) struct LenientString(pub(crate) Option<String>);

impl<'de> Deserialize<'de> for LenientString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientString;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LenientString(Some(v.to_string())))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(LenientString(Some(v)))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientString(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientString(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientString(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientString(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientString(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientString(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientString(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// A JSON `i64`, or `None` if the value had any other valid JSON type (matching `Value::as_i64`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct LenientI64(pub(crate) Option<i64>);

impl<'de> Deserialize<'de> for LenientI64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientI64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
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
        deserializer.deserialize_any(V)
    }
}

/// A JSON `u64`, or `None` if the value had any other valid JSON type (matching `Value::as_u64`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct LenientU64(pub(crate) Option<u64>);

impl<'de> Deserialize<'de> for LenientU64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientU64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LenientU64(Some(v)))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LenientU64(u64::try_from(v).ok()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientU64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientU64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientU64(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// A JSON boolean, or `None` for any other valid JSON value (matching `Value::as_bool`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct LenientBool(pub(crate) Option<bool>);

impl<'de> Deserialize<'de> for LenientBool {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientBool;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(LenientBool(Some(v)))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientBool(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientBool(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientBool(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientBool(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientBool(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientBool(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientBool(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Evaluates `Value::is_object()` without allocating any of the object's fields.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct IsObject(pub(crate) bool);

impl<'de> Deserialize<'de> for IsObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = IsObject;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(IsObject(false))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(IsObject(false))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(IsObject(true))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Trait for structs parsed leniently from a JSON object (ignoring unknown keys).
pub(crate) trait FromJsonMap: Sized {
    fn from_map<'de, A: MapAccess<'de>>(map: A) -> Result<Self, A::Error>;
}

/// Deserializes a JSON object via [`FromJsonMap`], or consumes any other valid JSON value without
/// failing and returns `None`.
#[derive(Debug, Clone)]
pub(crate) struct LenientObj<T>(pub(crate) Option<T>);

impl<T> Default for LenientObj<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<'de, T: FromJsonMap> Deserialize<'de> for LenientObj<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V<T>(std::marker::PhantomData<T>);
        impl<'de, T: FromJsonMap> Visitor<'de> for V<T> {
            type Value = LenientObj<T>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientObj(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientObj(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                Ok(LenientObj(Some(T::from_map(map)?)))
            }
        }
        deserializer.deserialize_any(V(std::marker::PhantomData))
    }
}

/// Deserializes a JSON array of `T`, or consumes any other valid JSON value and returns `None`.
#[derive(Debug, Clone)]
pub(crate) struct LenientVec<T>(pub(crate) Option<Vec<T>>);

impl<T> Default for LenientVec<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LenientVec<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for V<T> {
            type Value = LenientVec<T>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientVec(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(item) = seq.next_element::<T>()? {
                    out.push(item);
                }
                Ok(LenientVec(Some(out)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientVec(None))
            }
        }
        deserializer.deserialize_any(V(std::marker::PhantomData))
    }
}

/// A scalar JSON value for timestamp equality checks (`codex_archive`), avoiding allocation for
/// non-scalar timestamps.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum RawTimestamp {
    Str(String),
    Other(Value),
}

impl RawTimestamp {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            Self::Other(_) => None,
        }
    }
}

impl<'de> Deserialize<'de> for RawTimestamp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        Ok(match value {
            Value::String(s) => Self::Str(s),
            other => Self::Other(other),
        })
    }
}

/// Trims `s` and returns `Some` when non-empty.
pub(crate) fn trim_nonempty(s: &str) -> Option<String> {
    let trimmed = s.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}
