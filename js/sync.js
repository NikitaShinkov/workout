// Keeping the app and the data repository in step.
//
// The repo is the single source of truth. Every launch reads it; the local copy
// is only a cache, so the two devices can never drift apart. Nothing is written
// on a timer tied to the tab closing - browsers do not reliably run code then,
// least of all mobile Safari, and an unload handler cannot await a network call
// anyway. Instead:
//
//   - every mutation appends to a buffer in localStorage, synchronously
//   - the buffer is flushed after a few seconds of quiet
//   - it is flushed again when the page is hidden, as an early bird
//   - anything still buffered at the next launch is flushed before loading
//
// So the close event stops mattering: the worst case is that the write happens
// a moment later than it might have, not that it is lost.
//
// Two files, because they have different authors and different shapes:
//
//   state.json  structure - categories, exercises, complexes, the schedule.
//               Written from the schedule page. A whole-file snapshot, because
//               reorders and drags do not commute and there is one author.
//   log.json    what a workout produced - times, ratings, favourites, which
//               exercises were got through and whether a complex was finished.
//               An append-only list of idempotent ops, because the phone writes
//               these and a snapshot would discard whatever the computer had
//               written in the meantime.

import { STATE_PATH, LOG_PATH, IMAGE_DIR } from './config.js';
import { readJson, readFile, commitFiles, setToken, hasToken } from './github.js';
import { hashImage, blobBytes } from './images.js';
import { uid } from './model.js';
import { putStaged, getStaged, clearStaged } from './staging.js';

const TOKEN_KEY = 'workout.token';
const CACHE_KEY = 'workout.cache';
const BUFFER_KEY = 'workout.ops';

// Short, because a write here does NOT rebuild the Pages site - the data lives
// in its own repo precisely so that saving can be cheap and frequent.
const FLUSH_IDLE_MS = 4000;

const EMPTY_LOG = { version: 1, ops: [] };

// --- the token ---------------------------------------------------------------

// It arrives in the bookmark's fragment (`#workout&k=…`), which is never sent
// to any server, and it STAYS there - app.js carries it across every page
// switch. It used to be stripped from the address bar on arrival, and that is
// what lost weeks of the phone's workouts: a bookmark or a home-screen icon is
// made from the URL as it is when the user taps Share, which was by then the
// stripped one. And a home-screen web app on iOS keeps storage of its own,
// apart from Safari's, so the icon opened with no token at all - every rating
// was buffered, shown on the phone, and never sent, without a word.
//
// So the fragment is the token's home, and storage only backs it up: a token
// found in storage is written back INTO the fragment, which means opening the
// site once anywhere the token is known yields a URL any icon made from it can
// carry.
export function initToken() {
  const raw = String(window.location.hash || '').replace(/^#/, '');
  const parts = raw.split('&');
  const page = parts.shift();

  let token = null;
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq) === 'k') token = decodeURIComponent(part.slice(eq + 1));
  }

  if (token) {
    local(() => localStorage.setItem(TOKEN_KEY, token));
  } else {
    token = local(() => localStorage.getItem(TOKEN_KEY)) || null;
    if (token) {
      const hash = '#' + (page || '') + '&k=' + encodeURIComponent(token);
      window.history.replaceState(null, '', window.location.pathname + window.location.search + hash);
    }
  }

  setToken(token);
  return Boolean(token);
}

// What follows the page name in the fragment - `&k=…` - so that app.js can
// write a new page name without dropping the token. Empty when there is none.
export function hashSuffix() {
  const raw = String(window.location.hash || '').replace(/^#/, '');
  const amp = raw.indexOf('&');
  return amp === -1 ? '' : raw.slice(amp);
}

export function forgetToken() {
  local(() => localStorage.removeItem(TOKEN_KEY));
  setToken(null);
  const page = String(window.location.hash || '').replace(/^#/, '').split('&')[0];
  window.history.replaceState(null, '', window.location.pathname + window.location.search
    + (page ? '#' + page : ''));
}

export { hasToken };

// Safari in private mode throws on localStorage rather than returning null, and
// a storage failure must never stop the app rendering.
function local(run) {
  try {
    return run();
  } catch {
    return null;
  }
}

// --- reading -----------------------------------------------------------------

// Paths already in the repo, so an image is never uploaded twice.
const committedImages = new Set();
// Blob -> content hash. Hashing is the only slow part, so it is remembered.
const hashes = new WeakMap();

// The serialization of the state as it was loaded. A write only happens when
// the state genuinely differs from this - which is also what stops a device
// writing back the pruning that migrate() does on every load.
let baseline = null;

// Where the state on screen came from, which decides whether it may ever be
// written over state.json:
//   'repo'  - state.json was read (or the cached copy of a read). Safe.
//   'empty' - the repo answered that it has no state.json: a fresh install.
//             Re-checked at write time before the first write.
//   null    - nothing was read at all: `?offline=1`, a load that never ran,
//             or no signal and no cache. NEVER written.
// The null case is the one that wiped the real data on 2026-11-07: `?offline=1`
// skipped the load, the app showed the empty default state, and a device that
// held a token wrote that empty state over every exercise the user had. The
// baseline was null, so ANY mutation counted as a change.
let loadedFrom = null;

// `?offline=1` skips the network entirely, which is how the browser suites
// drive the real index.html for layout and routing without depending on a
// repository, a token, or a connection.
function offline() {
  return new URLSearchParams(window.location.search).has('offline');
}

export async function loadFromRepo() {
  let fetched = null;
  loadedFrom = null;
  if (offline()) return null;

  try {
    const [state, log] = await Promise.all([
      readJson(STATE_PATH, null),
      readJson(LOG_PATH, EMPTY_LOG),
    ]);
    // No state.json at all is not a failure - it is a data repo nobody has
    // written to yet, which means a fresh install.
    if (state) fetched = { state, log: log || EMPTY_LOG };
    else {
      loadedFrom = 'empty';
      return null;
    }

    local(() => localStorage.setItem(CACHE_KEY, JSON.stringify(fetched)));
  } catch (error) {
    // Offline, or the repo is unreachable. The cache exists for exactly this:
    // a gym with no signal is the moment the workout page matters most.
    console.warn('Could not read the data repo; using the local copy:', error);
    const cached = local(() => localStorage.getItem(CACHE_KEY));
    if (!cached) return null;
    try {
      fetched = JSON.parse(cached);
    } catch {
      return null;
    }
  }

  for (const path of imagePaths(fetched.state)) committedImages.add(path);

  const merged = applyOps(fetched.state, fetched.log);
  // Ops still waiting to go up belong on screen too, or the user would watch
  // their own ratings disappear until the next flush landed.
  applyOps(merged, { ops: bufferRead() });

  baseline = serializeText(merged);
  loadedFrom = 'repo';
  return (await adoptStaged(merged, fetched.log)) || merged;
}

// The «Обновить» button stages the structure before it uploads (js/staging.js).
// A snapshot still there at launch is an upload the tab did not live to see
// confirmed. It is taken up only if the repo is EXACTLY what the snapshot was
// based on - the upload never landed and nothing else has been written since.
// Anything else means the repo has moved on (the upload landed, or later saves
// did, or another device wrote), and the snapshot is stale: it is dropped,
// never written over newer data. Only the structure comes from the snapshot;
// the log is re-applied over it, so ratings recorded meanwhile are kept.
// The baseline stays the repo's, so the snapshot reads as a change to send.
let recovered = false;

async function adoptStaged(merged, log) {
  recovered = false;
  const staged = await getStaged();
  if (!staged || !staged.state) return null;

  if (staged.base !== baseline) {
    // Not cleared from a cached copy: with no signal there is no telling
    // whether the repo has moved on, and the next launch can decide.
    if (navigator.onLine !== false) clearStaged().catch(() => {});
    return null;
  }

  const adopted = applyOps(staged.state, log);
  applyOps(adopted, { ops: bufferRead() });
  recovered = true;
  return adopted;
}

// True when this launch is showing a staged snapshot that still has to go up.
export function recoveredFromStaging() {
  return recovered;
}

function imagePaths(state) {
  const paths = [];
  for (const id of state.categoryOrder || []) {
    for (const exercise of (state.categories[id] || {}).exercises || []) {
      for (const image of exercise.images || []) {
        if (typeof image === 'string') paths.push(image);
      }
    }
  }
  return paths;
}

// --- merging the log over the structure --------------------------------------

const AXES = ['technique', 'rangeOfMotion', 'strength'];

function indexExercises(state) {
  const byId = new Map();
  for (const id of state.categoryOrder || []) {
    for (const exercise of (state.categories[id] || {}).exercises || []) {
      // state.json carries no feedback - the log owns it - so the shape the
      // rest of the app expects has to be put back.
      if (!exercise.feedback) exercise.feedback = {};
      for (const axis of AXES) {
        if (!Array.isArray(exercise.feedback[axis])) exercise.feedback[axis] = [];
      }
      byId.set(exercise.id, exercise);
    }
  }
  return byId;
}

// Applied oldest first, so a later op simply overwrites an earlier one and
// "last write wins" needs no bookkeeping. Ids are deduplicated because a write
// whose response was never seen may have landed anyway.
export function applyOps(state, log) {
  const ops = ((log && log.ops) || []).slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const byId = indexExercises(state);
  const seen = new Set();

  if (!state.complexLog) state.complexLog = {};
  if (!state.doneLog) state.doneLog = {};

  for (const op of ops) {
    if (!op || !op.id || seen.has(op.id)) continue;
    seen.add(op.id);

    if (op.kind === 'complex') {
      if (!state.complexLog[op.complexId]) state.complexLog[op.complexId] = {};
      state.complexLog[op.complexId][op.date] = Boolean(op.done);
      continue;
    }

    // One exercise of one complex, got through on one day. Keyed by the COMPLEX
    // ITEM rather than the exercise, because a complex may schedule the same
    // exercise twice and the two have to be walked through separately - the
    // same reason selection and drag address the item id on the schedule page.
    if (op.kind === 'done') {
      if (!state.doneLog[op.itemId]) state.doneLog[op.itemId] = {};
      state.doneLog[op.itemId][op.date] = Boolean(op.done);
      continue;
    }

    const exercise = byId.get(op.exerciseId);
    // The exercise has been deleted since; the op has nothing to say now.
    if (!exercise) continue;

    if (op.kind === 'favorite') exercise.favorite = Boolean(op.on);
    else if (op.kind === 'duration') exercise.lastDurationSec = op.sec;
    else if (op.kind === 'rate') upsertRating(exercise, op);
  }

  return state;
}

// One rating per exercise, per axis, per day - so replaying an op is a no-op
// rather than a second entry. That is what makes the whole log idempotent.
//
// Exported because the store has to do exactly this to the live state as the
// rating is tapped: the op is what persists, but the screen cannot wait for the
// next launch to show it. One implementation, so the two cannot disagree.
export function upsertRating(exercise, op) {
  const history = exercise.feedback[op.axis];
  if (!Array.isArray(history)) return;

  const at = history.findIndex((entry) => entry.date === op.date);
  const entry = { date: op.date, level: op.level };
  if (at === -1) history.push(entry);
  else history[at] = entry;

  // Chronological, because exercise-row.js shows the last five.
  history.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// --- writing the structure ---------------------------------------------------

// state.json holds structure only. `favorite`, `lastDurationSec` and `feedback`
// are the log's, or the two files would both claim them and fight; `ui` is a
// per-device view preference and syncing activeCategory across devices would be
// actively wrong.
export async function serializeForRepo(state) {
  const files = [];
  const out = {
    version: state.version,
    categoryOrder: (state.categoryOrder || []).slice(),
    categories: {},
    lastEquipment: (state.lastEquipment || []).slice(),
  };

  for (const id of out.categoryOrder) {
    const category = state.categories[id];
    if (!category) continue;

    const exercises = [];
    for (const exercise of category.exercises || []) {
      const images = [];
      for (const image of exercise.images || []) {
        if (typeof image === 'string') {
          images.push(image);
          continue;
        }
        // Just picked and not in the repo yet: name it by its own bytes, so it
        // is immutable, cacheable for ever, and identical images collapse.
        let hash = hashes.get(image);
        if (!hash) {
          hash = await hashImage(image);
          hashes.set(image, hash);
        }
        const path = IMAGE_DIR + '/' + hash + '.jpg';
        if (!committedImages.has(path) && !files.some((f) => f.path === path)) {
          files.push({ path, bytes: await blobBytes(image) });
        }
        images.push(path);
      }

      exercises.push({
        id: exercise.id,
        name: exercise.name,
        description: exercise.description,
        equipment: (exercise.equipment || []).slice(),
        images,
      });
    }

    out.categories[id] = {
      name: category.name,
      exercises,
      complexes: category.complexes || [],
      scheduleEnabled: category.scheduleEnabled !== false,
      scheduleStartDate: category.scheduleStartDate,
      scheduleMode: category.scheduleMode === 'week' ? 'week' : 'interval',
      weekDays: Array.isArray(category.weekDays) ? category.weekDays.slice() : [1, 2, 3, 4, 5],
      intervalDays: category.intervalDays,
      includeWeekends: category.includeWeekends === true,
    };
  }

  return { out, files };
}

// The comparison baseline, which must not depend on images that are still
// Blobs - so it is taken from paths only and never hashes anything.
function serializeText(state) {
  const out = {
    version: state.version,
    categoryOrder: (state.categoryOrder || []).slice(),
    categories: {},
    lastEquipment: (state.lastEquipment || []).slice(),
  };

  for (const id of out.categoryOrder) {
    const category = state.categories[id];
    if (!category) continue;
    out.categories[id] = {
      name: category.name,
      exercises: (category.exercises || []).map((exercise) => ({
        id: exercise.id,
        name: exercise.name,
        description: exercise.description,
        equipment: (exercise.equipment || []).slice(),
        images: (exercise.images || []).map((image) => (typeof image === 'string' ? image : '?')),
      })),
      complexes: category.complexes || [],
      scheduleEnabled: category.scheduleEnabled !== false,
      scheduleStartDate: category.scheduleStartDate,
      scheduleMode: category.scheduleMode === 'week' ? 'week' : 'interval',
      weekDays: Array.isArray(category.weekDays) ? category.weekDays.slice() : [1, 2, 3, 4, 5],
      intervalDays: category.intervalDays,
      includeWeekends: category.includeWeekends === true,
    };
  }

  return JSON.stringify(out);
}

// --- the op buffer -----------------------------------------------------------

function bufferRead() {
  const raw = local(() => localStorage.getItem(BUFFER_KEY));
  if (!raw) return [];
  try {
    const ops = JSON.parse(raw);
    return Array.isArray(ops) ? ops : [];
  } catch {
    return [];
  }
}

function bufferWrite(ops) {
  local(() => localStorage.setItem(BUFFER_KEY, JSON.stringify(ops)));
}

// Synchronous, and before any network work: a hard kill a millisecond later
// must not lose the entry.
export function recordOp(op) {
  const full = { id: uid('op'), ts: Date.now(), ...op };
  bufferWrite([...bufferRead(), full]);
  schedule();
  return full;
}

// --- flushing ----------------------------------------------------------------

let idleTimer = null;
let running = false;
let latestState = null;

export function noteState(state) {
  latestState = state;
  schedule();
}

function schedule() {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { idleTimer = null; flush(); }, FLUSH_IDLE_MS);
}

export async function flush() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  // Without a token this is a read-only session; the buffer simply waits. And
  // `?offline=1` never writes, token or not - it loaded nothing, so it has
  // nothing it could safely say about the repo.
  if (!hasToken() || running || offline()) return;

  running = true;
  try {
    await flushOps();
    await flushStructure();
  } catch (error) {
    // Left buffered on purpose: the next idle, the next hide, or the next
    // launch will try again.
    console.warn('Could not sync to the data repo; will retry:', error);
  } finally {
    running = false;
  }
}

async function flushOps() {
  const pending = bufferRead();
  if (!pending.length) return;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const log = (await readJson(LOG_PATH, EMPTY_LOG)) || EMPTY_LOG;
    const existing = Array.isArray(log.ops) ? log.ops : [];
    const have = new Set(existing.map((op) => op.id));
    const merged = {
      version: 1,
      ops: compact([...existing, ...pending.filter((op) => !have.has(op.id))]),
    };

    try {
      await commitFiles(
        [{ path: LOG_PATH, text: JSON.stringify(merged, null, 2) }],
        'Record workout results'
      );
      // Only what was actually sent is dropped - anything recorded while this
      // was in flight stays for the next round.
      const sent = new Set(pending.map((op) => op.id));
      bufferWrite(bufferRead().filter((op) => !sent.has(op.id)));
      return;
    } catch (error) {
      // The branch moved under us. Re-read and merge again rather than
      // overwriting whatever the other device just wrote.
      if (!error.conflict) throw error;
    }
  }

  throw new Error('The log could not be written after three attempts.');
}

// An op says nothing once a later one says something about the same thing, and
// the key below is what "the same thing" means for each kind. A favourite or a
// duration has only a current value, so the exercise alone is the key. The
// other three are keyed by DAY as well, so every day's own value is kept and
// the history across days - which is the whole point of the ratings - survives;
// what collapses is only the several ops one day produces while the user cycles
// an indicator round to the value they meant.
//
// This is the same key upsertRating() merges by, deliberately: if the two
// disagreed, compacting the log would change what loading it produced.
const SUPERSEDED_BY = {
  favorite: (op) => 'favorite:' + op.exerciseId,
  duration: (op) => 'duration:' + op.exerciseId,
  rate: (op) => 'rate:' + op.exerciseId + ':' + op.axis + ':' + op.date,
  done: (op) => 'done:' + op.itemId + ':' + op.date,
  complex: (op) => 'complex:' + op.complexId + ':' + op.date,
};

function compact(ops) {
  const sorted = ops.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const supersedes = new Map();
  const keep = [];

  for (const op of sorted) {
    const key = SUPERSEDED_BY[op.kind];
    if (key) supersedes.set(key(op), op);
    else keep.push(op);
  }

  return [...keep, ...supersedes.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

async function flushStructure() {
  if (!latestState) return;

  // A state that was never read from the repo is never written to it - see
  // `loadedFrom`. That is the empty default the app falls back on, and
  // writing it would replace everything the repo holds.
  if (loadedFrom === null) return;

  // Nothing structural has changed - a view toggle, or the pruning migrate()
  // does on load. Neither is worth a commit, and the second must never be
  // written back from a device that only came here to read.
  if (serializeText(latestState) === baseline) return;

  // "The repo has no state.json" was true when we loaded; make sure it still
  // is before the first write. A file that failed to parse also reads as
  // absent, and another device may have written meanwhile.
  if (loadedFrom === 'empty' && (await readFile(STATE_PATH)) !== null) {
    loadedFrom = null;
    console.warn('state.json appeared in the data repo after this page loaded; not overwriting it.');
    return;
  }

  const { out, files } = await serializeForRepo(latestState);
  const text = JSON.stringify(out, null, 2);

  files.push({ path: STATE_PATH, text });
  await commitFiles(files, 'Update schedule');
  loadedFrom = 'repo';

  for (const file of files) {
    if (file.bytes) committedImages.add(file.path);
  }
  baseline = serializeText(latestState);
}

// --- the «Обновить» button: a forced, confirmed upload -------------------------
//
// An addition beside the idle flush, not a change to it: the timer, the hide
// flush and the launch flush all behave exactly as before. This is what runs
// when the user asks for everything to go up NOW and wants to know it did.
//
//   1. wait for any idle flush already in flight, then hold the flag so no
//      other flush can start underneath this one;
//   2. stage the structure durably (IndexedDB) BEFORE any network call - the
//      ops are already durable, they sit in localStorage from the moment they
//      are recorded;
//   3. send the ops, then the structure, through the same two functions the
//      idle flush uses, and go round again if anything was changed meanwhile;
//   4. resolve only when nothing is left: every op sent and the structure equal
//      to what the repo now holds. GitHub's answer to the ref update is the
//      confirmation - the commit is in the repo when that request succeeds.
//
// Throws, with a `reason`, when it cannot get there - and leaves the snapshot
// staged, so the next launch can still finish the job.

export class SyncError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function structureOf(state) {
  return {
    version: state.version,
    categoryOrder: state.categoryOrder,
    categories: state.categories,
    lastEquipment: state.lastEquipment,
  };
}

function settled(state) {
  return bufferRead().length === 0 && serializeText(state) === baseline;
}

export function hasPendingChanges(state = latestState) {
  return bufferRead().length > 0 || (Boolean(state) && serializeText(state) !== baseline);
}

async function idleFlushFinished() {
  while (running) await new Promise((resolve) => setTimeout(resolve, 50));
}

export async function forceSync(state) {
  if (offline()) throw new SyncError('offline', 'Открыто с ?offline=1 - здесь ничего не сохраняется.');
  if (!hasToken()) throw new SyncError('token', 'В этом браузере нет токена - сохранять некуда.');
  if (loadedFrom === null) {
    throw new SyncError('unloaded', 'Данные не были загружены из репозитория - записывать их нельзя.');
  }

  await idleFlushFinished();
  running = true;
  try {
    latestState = state;

    if (serializeText(state) !== baseline) {
      await putStaged({ savedAt: Date.now(), base: baseline, state: structureOf(state) });
    }

    for (let round = 0; round < 3 && !settled(state); round += 1) {
      await flushOps();
      await flushStructure();
    }

    if (!settled(state)) {
      throw new SyncError('incomplete', 'Не всё удалось отправить - попробуйте ещё раз.');
    }
  } finally {
    running = false;
  }

  recovered = false;
  try {
    await clearStaged();
  } catch (error) {
    // Harmless: at the next launch the repo no longer matches the snapshot's
    // base, so the snapshot is recognised as stale and dropped.
    console.warn('Could not clear the staged snapshot:', error);
  }
}

// --- lifecycle ---------------------------------------------------------------

// visibilitychange is the last moment a browser reliably gives us; pagehide is
// a bonus that mobile Safari often skips entirely.
export function watchForHide() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', () => { flush(); });
}

// Exposed so the tests can start from a known place.
export function resetSync() {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
  running = false;
  latestState = null;
  baseline = null;
  loadedFrom = null;
  recovered = false;
  committedImages.clear();
  bufferWrite([]);
}
