// Magpie Bun plugin host for DBX.
// 1. Links ~/.config/magpie/dbx-home -> DBX's data dir so Magpie detects DBX.
// 2. Watches ~/.config/magpie/dbx-agent.json (written by Magpie via dbx.agent.mjs)
//    and syncs the Magpie provider row into DBX's SQLite database (dbx.db).
// 3. On disconnect, removes our row and restores DBX's previous default model.
import fs from 'node:fs';
import { paths, readJson, syncHomeLink, writeJsonAtomic } from './lib/paths.mjs';
import { dbxTakeoverInstalled, parseSelection, restoreDbxDb, syncToDbxDb } from './lib/dbx-store.mjs';

const STARTED = Symbol.for('magpie.agent.dbx.started.v1');
const POLL_MS = 2000;
const SAY_DEDUPE_MS = 5 * 60 * 1000;
const CORRUPT_SELECTION_TICKS = 3;
const corruptSelectionTicks = new Map();

function stateWithoutStamp(state) {
  const { lastSyncedAt, ...rest } = state ?? {};
  return JSON.stringify(rest);
}

export async function runSyncOnce(env = process.env, platform = process.platform) {
  const home = syncHomeLink(env, platform);
  const p = paths(env, platform);
  if (!p.db) {
    return { ok: false, stage: 'detect', home, reason: home.reason || 'DBX database not found' };
  }

  const stateFile = readJson(p.state);
  const prevState =
    stateFile.ok && stateFile.value && typeof stateFile.value === 'object' ? stateFile.value : null;

  const selFile = readJson(p.selection);
  let selection = null;
  let corruptReason = null;
  if (selFile.ok) {
    corruptSelectionTicks.delete(p.selection);
    selection = parseSelection(selFile.value);
  } else if (selFile.missing) {
    corruptSelectionTicks.delete(p.selection);
  } else {
    // Magpie rewrites this file on every change; a single unreadable read is
    // likely a partial write, so only treat it as disconnected once it stays
    // broken across several ticks.
    const ticks = (corruptSelectionTicks.get(p.selection) ?? 0) + 1;
    corruptSelectionTicks.set(p.selection, ticks);
    if (ticks < CORRUPT_SELECTION_TICKS) {
      return { ok: false, stage: 'selection', home, reason: `Unreadable selection file ${p.selection}: ${selFile.error}` };
    }
    corruptReason = `Selection file stayed unreadable for ${ticks} checks (${selFile.error}); treating it as disconnected.`;
  }

  if (!selection) {
    if (!prevState?.active && !(await dbxTakeoverInstalled(p.db))) {
      return corruptReason
        ? { ok: true, stage: 'idle', home, changed: false, reason: corruptReason }
        : { ok: true, stage: 'idle', home, changed: false };
    }
    const restored = await restoreDbxDb(p.db, prevState);
    if (restored.ok) {
      fs.rmSync(p.state, { force: true });
    }
    if (corruptReason) {
      return { ...restored, stage: 'restore', home, reason: restored.ok ? corruptReason : `${corruptReason} ${restored.reason}` };
    }
    return { ...restored, stage: 'restore', home };
  }

  const synced = await syncToDbxDb(p.db, selection, prevState);
  if (synced.ok && synced.state) {
    const nextState = { ...synced.state, lastSyncedAt: new Date().toISOString() };
    if (!prevState || synced.changed || stateWithoutStamp(prevState) !== stateWithoutStamp(nextState)) {
      writeJsonAtomic(p.state, nextState);
    }
  }
  return { ...synced, stage: 'sync', home };
}

function start(input) {
  if (globalThis[STARTED]) return;
  globalThis[STARTED] = true;

  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({ body: { service: 'dbx', level, message } })?.catch?.(() => {});
    } catch {
      /* logging must never crash the plugin host */
    }
  };

  // Dedupe only for a limited window so a recurring condition (e.g. a warning
  // seen again after a restart) is reported instead of being swallowed forever.
  let lastKey = '';
  let lastKeyAt = 0;
  const say = (level, msg) => {
    const key = `${level}\0${msg}`;
    const now = Date.now();
    if (key === lastKey && now - lastKeyAt < SAY_DEDUPE_MS) return;
    lastKey = key;
    lastKeyAt = now;
    log(level, msg);
  };

  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    runSyncOnce()
      .then((res) => {
        if (!res.ok) {
          if (res.stage !== 'detect') say('warn', `dbx: ${res.reason}`);
          return;
        }
        if (res.reason) say('warn', `dbx: ${res.reason}`);
        if (res.stage === 'sync' && res.changed) {
          say('info', `dbx: synced ${res.modelCount} model(s) into dbx.db`);
        } else if (res.stage === 'restore' && res.changed) {
          say('info', 'dbx: removed Magpie config and restored previous default');
        }
      })
      .catch((err) => {
        say('error', `dbx: ${err?.message ?? err}`);
      })
      .finally(() => {
        busy = false;
      });
  };

  tick();
  setInterval(tick, POLL_MS).unref?.();
}

async function runPlugin(input) {
  start(input);
  return {};
}

// Magpie v1: default {id, server} is the only function the host calls. A default
// function would also invoke every named export (runSyncOnce) as a plugin.
export default {
  id: 'dbx-agent',
  server: runPlugin,
};
