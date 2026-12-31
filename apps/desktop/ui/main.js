// Trace Flow Desktop first-run / settings window.
// Talks to the Rust commands via the global Tauri bridge (withGlobalTauri = true). No bundler.

const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__.event.listen;

const el = (id) => document.getElementById(id);
const msg = (text) => {
  el('msg').textContent = text || '';
};

function applyUpdateStatus(status) {
  const button = el('update');
  button.disabled = status.status === 'checking' || status.status === 'installing';
  if (status.status === 'checking') {
    button.textContent = 'Checking for updates…';
  } else if (status.status === 'installing') {
    button.textContent = `Installing ${status.version}…`;
  } else {
    button.textContent = 'Update to latest';
  }
}

async function refreshStatus() {
  const status = await invoke('connection_status');
  const dot = el('dot');
  dot.classList.toggle('connected', status.connected);

  let label;
  if (!status.connected) {
    label = 'Not connected';
  } else if (!status.credential_present) {
    label = `Connected (${status.org_id}) — sign in again`;
  } else {
    label = `Connected — ${status.org_id} — ${status.sync}`;
  }
  el('status').textContent = label;

  const ready = status.connected && status.credential_present;
  el('connect').textContent = status.connected ? 'Reconnect…' : 'Connect…';
  el('start').disabled = !ready;
  el('sync-now').disabled = !ready;
  el('disconnect').disabled = !status.connected;
  el('track-limits').checked = status.tracks_limits;
  applyUpdateStatus(status.update);
}

async function refreshSources() {
  const sources = await invoke('detect_sources');
  const container = el('sources');
  container.replaceChildren();

  const span = (cls, text) => {
    const s = document.createElement('span');
    if (cls) s.className = cls;
    if (text != null) s.textContent = text;
    return s;
  };

  for (const s of sources) {
    const row = document.createElement('div');
    row.className = 'row';
    const left = span('src-name', s.source);
    const right = document.createElement('span');
    if (s.supported) {
      right.append(
        span('src-meta', `${s.file_count} files · ${s.location}`),
        document.createTextNode(' '),
        span('tag ready', 'ready'),
      );
    } else {
      right.append(span('tag unsupported', 'unsupported'));
    }
    row.append(left, right);
    container.append(row);
  }
}

async function refresh() {
  try {
    await Promise.all([refreshStatus(), refreshSources()]);
  } catch (err) {
    msg(`${err}`);
  }
}

el('connect').addEventListener('click', async () => {
  msg('Opening your browser to sign in…');
  el('connect').disabled = true;
  try {
    const org = await invoke('start_login');
    msg(`Connected to ${org}.`);
  } catch (err) {
    msg(`Login failed: ${err}`);
  } finally {
    el('connect').disabled = false;
    await refresh();
  }
});

el('start').addEventListener('click', async () => {
  msg('Syncing… you can close this window; it keeps running in the menu bar.');
  try {
    await invoke('start_syncing');
  } catch (err) {
    msg(`${err}`);
  }
  await refresh();
});

el('sync-now').addEventListener('click', async () => {
  msg('Running a sync…');
  try {
    await invoke('run_sync');
  } catch (err) {
    msg(`${err}`);
  }
  await refresh();
});

el('track-limits').addEventListener('change', async (event) => {
  const problem = el('track-limits-msg');
  problem.textContent = '';
  try {
    await invoke('track_limits', { enabled: event.target.checked });
  } catch (err) {
    problem.textContent = `Couldn't save this setting: ${err}`;
  }
  await refresh();
});

el('disconnect').addEventListener('click', async () => {
  try {
    await invoke('disconnect');
    msg('Disconnected. Local credential removed.');
  } catch (err) {
    msg(`${err}`);
  }
  await refresh();
});

el('update').addEventListener('click', async () => {
  const button = el('update');
  button.disabled = true;
  button.textContent = 'Checking for updates…';
  msg('Checking for the latest version…');
  try {
    const result = await invoke('update_to_latest');
    msg(`Trace Flow Desktop ${result.currentVersion} is up to date.`);
  } catch (err) {
    msg(`Update failed: ${err}`);
  } finally {
    button.disabled = false;
    button.textContent = 'Update to latest';
  }
});

listen('desktop-update-status', (event) => applyUpdateStatus(event.payload)).catch((err) => {
  msg(`Update status listener failed: ${err}`);
});

async function refreshStatusOnly() {
  if (document.hidden) return;
  try {
    await refreshStatus();
  } catch (err) {
    msg(`${err}`);
  }
}

async function refreshSourcesOnly() {
  if (document.hidden) return;
  try {
    await refreshSources();
  } catch (err) {
    msg(`${err}`);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refresh();
  }
});

refresh();
setInterval(refreshStatusOnly, 4000);
setInterval(refreshSourcesOnly, 60000);
