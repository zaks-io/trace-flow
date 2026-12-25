// SPDX-License-Identifier: Apache-2.0

//! One short conversation with `codex app-server`, which speaks JSON-RPC as one JSON object per line.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use super::find_cli::path_for;
use super::ReadError;

/// Far above any answer the reader asks for.
const MAX_LINE_BYTES: u64 = 1024 * 1024;
/// How long the CLI gets to exit by itself once its input closes.
const EXIT_GRACE: Duration = Duration::from_secs(2);
const METHOD_NOT_FOUND: i64 = -32601;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The CLI's process. Dropping it stops the CLI and anything the CLI started.
struct CliProcess(Child);

impl Drop for CliProcess {
    fn drop(&mut self) {
        // An ID is only present until the process has been waited for, so it cannot have been reused.
        #[cfg(unix)]
        if let Some(pid) = self.0.id().and_then(|id| i32::try_from(id).ok()) {
            if let Some(group) = rustix::process::Pid::from_raw(pid) {
                let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            }
        }
        #[cfg(not(unix))]
        let _ = self.0.start_kill();
    }
}

pub(super) struct AppServer {
    process: CliProcess,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl AppServer {
    /// Starts `cli app-server` and completes its handshake. Without a `codex_home` the CLI picks its
    /// own.
    pub(super) async fn start(
        cli: &Path,
        home: &Path,
        codex_home: Option<&Path>,
    ) -> Result<Self, ReadError> {
        let mut command = Command::new(cli);
        command
            .arg("app-server")
            // The home directory carries no project settings that could change what the CLI does.
            .current_dir(home)
            .env("PATH", path_for(cli, std::env::var_os("PATH").as_ref()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(codex_home) = codex_home {
            command.env("CODEX_HOME", codex_home);
        }
        // An npm install is a Node script that starts the real program, so both go in one group.
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);

        let child = command
            .spawn()
            .map_err(|err| ReadError::Unexpected(format!("start: {}", err.kind())))?;
        let mut process = CliProcess(child);
        let stdin = process.0.stdin.take().expect("stdin is piped");
        let stdout = BufReader::new(process.0.stdout.take().expect("stdout is piped"));
        let mut server = Self {
            process,
            stdin,
            stdout,
            next_id: 1,
        };
        let client = json!({
            "name": "trace_flow_desktop",
            "title": "Trace Flow Desktop",
            "version": env!("CARGO_PKG_VERSION"),
        });
        server
            .request("initialize", json!({ "clientInfo": client }))
            .await?;
        server.send(&json!({ "method": "initialized" })).await?;
        Ok(server)
    }

    /// Sends one request and returns its result, skipping notifications that arrive first.
    pub(super) async fn request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, ReadError> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "id": id, "method": method, "params": params }))
            .await?;
        loop {
            let mut message = self.receive(method).await?;
            if message["id"] != id || message.get("method").is_some() {
                continue;
            }
            // The CLI's error text can quote a provider response, so only its code is kept.
            if let Some(error) = message.get("error") {
                return Err(match error["code"].as_i64() {
                    Some(METHOD_NOT_FOUND) => ReadError::Outdated,
                    code => ReadError::Unexpected(format!("{method} failed with code {code:?}")),
                });
            }
            return Ok(message["result"].take());
        }
    }

    /// Ends the conversation and waits for the CLI to exit. Dropping instead stops it at once.
    pub(super) async fn finish(self) {
        let Self {
            mut process, stdin, ..
        } = self;
        drop(stdin);
        let _ = tokio::time::timeout(EXIT_GRACE, process.0.wait()).await;
    }

    async fn send(&mut self, message: &Value) -> Result<(), ReadError> {
        let line = format!("{message}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|err| ReadError::Unexpected(format!("write: {}", err.kind())))
    }

    async fn receive(&mut self, method: &str) -> Result<Value, ReadError> {
        let mut line = Vec::new();
        (&mut self.stdout)
            .take(MAX_LINE_BYTES)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|err| ReadError::Unexpected(format!("read: {}", err.kind())))?;
        if line.is_empty() {
            return Err(ReadError::Unexpected(format!("exited during {method}")));
        }
        serde_json::from_slice(&line)
            .map_err(|_| ReadError::Unexpected(format!("{method} answered with something else")))
    }
}
