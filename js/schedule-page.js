// Schedule page rendering and interaction.

import { createExercise } from './model.js';
import { el, clear } from './dom.js';
import { filesToImageBlobs } from './images.js';
import { openExerciseModal, isModalOpen } from './exercise-modal.js';
import {
  getState,
  activeCategory,
  categoryList,
  subscribe,
  addExercise,
  updateExercise,
  deleteExercises,
  reorderExercises,
  toggleFavorite,
  setActiveCategory,
  setUiFlag,
  setCategoryField,
  addCategory,
  renameCategory,
  deleteCategory,
  restoreCategory,
  restoreRemoved,
  copyExercisesToCategory,
  copyComplexesToCategory,
  copyExercisesAsComplex,
  removeCopies,
  reorderCategories,
  createComplexFromExercises,
  addExercisesToComplex,
  moveComplexItems,
  moveItemsToNewComplex,
  deleteComplexItems,
  deleteComplexes,
  reorderComplexes,
  setComplexEnabled,
} from './store.js';
import {
  buildSchedule,
  formatDate,
  isWeekMode,
  parseInterval,
  plural,
  weekDaySet,
  pointerIndex,
  startOfDay,
  startDateForPointer,
} from './schedule.js';
import { renderDatePointer, cancelDatePointerDrag } from './date-pointer.js';
import { createDateInput, createIntervalInput } from './toolbar-inputs.js';
import { renderPageSelector } from './page-selector.js';
import { renderSaveButton } from './save-button.js';
import { categoryButtonContents, categoryButtonClass } from './category-button.js';
import {
  renderExerciseRow as renderRow,
  startRowAnimation,
  stopRowAnimation,
  stopAllRowAnimations,
} from './exercise-row.js';

// Transient UI state - not worth persisting across reloads.
//
// One selection, and it belongs to exactly one of three scopes at a time:
//
//   'library'  exercise rows in Exercise_list, addressed by exercise id
//   'item'     exercise rows inside complexes,  addressed by complex-item id
//   'complex'  whole complexes,                 addressed by complex id
//
// A single scoped set is what makes the spec's exclusion rules fall out for
// free: selecting anywhere drops whatever was selected somewhere else, so Del
// never has to guess which of the three lists it is aimed at.
//
// `anchor` is the index a Shift range grows from; `focus` is the one the arrow
// keys move, and the two are the same until a range is started.
const EMPTY_SELECTION = { scope: null, ids: new Set(), anchor: null, focus: null };
let selection = EMPTY_SELECTION;

// The library row Complex_list is currently pointing at, drawn in the hover
// fill so the two lists can be read together. It is NOT a selection - there is
// one of those on the page and it stays on the block that was clicked. Cleared
// the moment the pointer reaches Exercise_list, because from then on the row
// under the cursor is the one that should look hovered.
let linkedExerciseId = null;
// Set with it when the list should also scroll that row to the middle: on a
// click and on a plain Up/Down, never on a Shift or Ctrl extension.
let pendingCenter = false;

// --- hover is parked by a keyboard move ------------------------------------
//
// The keys move the selection but not the pointer, so the block the pointer
// happens to be left on would go on drawing its hover fill - and two filled
// blocks read as two selections, which is exactly what the selection model
// forbids. So a move that lands somewhere else parks hover: `hover-off` on the
// body, which every hover half in the stylesheet is guarded against. It is
// lifted by the first mouse movement that is really a movement - the pointer
// arrives wherever it now is and hover resumes from there.
let hoverParked = false;
// The last position seen, so a mousemove that did not actually move - Chrome
// emits those after a programmatic scroll, and a keyboard move scrolls both
// lists - cannot lift the park it was meant to leave alone.
let pointerAt = null;

// Id of the category whose name is being edited inline, if any.
let editingCategoryId = null;

// The close button appears only on the SECOND hover after a category is opened.
// Switching category disarms it; leaving the button arms it again, so the X
// never appears under a cursor that is only still there because it just clicked.
let activeHoverArmed = true;

// Deletions awaiting permanence - categories, exercises, complexes - oldest
// first. Each keeps its own timer, and the newest is the one the undo button
// offers.
const UNDO_SECONDS = 5;
let pendingDeletions = [];
let undoTicker = null;

// Category drag-reorder state.
let draggingCategoryId = null;
let categoryDropTarget = null;

// Row and complex drag state. `drag.kind` matches the selection scopes above
// and decides what a drop means; `rowDropTarget` is an index in Exercise_list,
// `complexDropTarget` is either {type:'item', complexId, index} for a drop
// inside a complex or {type:'complex', index} for a drop between them.
let drag = null;
let rowDropTarget = null;
let complexDropTarget = null;

let root = null;
let pagePicker = null;
let onNavigate = null;

// Set by the calendar's Add_category_button, which adds the category and then
// navigates here. A new category opens straight into name editing wherever it
// was created from, so the intent has to survive the page swap.
let pendingCategoryEdit = null;

export function editCategoryOnOpen(categoryId) {
  pendingCategoryEdit = categoryId;
}

export function mountSchedulePage(container, navigate) {
  root = container;
  onNavigate = navigate;

  // One file input reused by every Add_exercise_button placement and by Ctrl+D.
  pagePicker = el('input', {
    class: 'visually-hidden',
    type: 'file',
    accept: 'image/*',
    multiple: true,
  });
  pagePicker.addEventListener('change', onImagesPicked);
  document.body.appendChild(pagePicker);

  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('mousemove', onDocumentMouseMove);
  document.addEventListener('dragover', onDocumentDragOver);
  document.addEventListener('drop', onDocumentDrop);

  const unsubscribe = subscribe(render);
  render();
  scrollToToday();

  if (pendingCategoryEdit) {
    const id = pendingCategoryEdit;
    pendingCategoryEdit = null;
    // It may have been deleted between the two pages; startEditingCategory
    // would then leave an input on a button that is not there.
    if (getState().categories[id]) {
      activeHoverArmed = false;
      startEditingCategory(id);
    }
  }

  // Leaving the page has to take everything with it: the subscription, the
  // document-level shortcuts and the file input all outlive the container
  // otherwise, and a second page would render on top of this one's handlers.
  return function destroy() {
    unsubscribe();
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('mousemove', onDocumentMouseMove);
    document.removeEventListener('dragover', onDocumentDragOver);
    document.removeEventListener('drop', onDocumentDrop);
    releaseHover(); // the class outlives the page otherwise
    pagePicker.remove();
    pagePicker = null;

    stopAllRowAnimations();
    stopAutoScroll();
    cancelDatePointerDrag();
    endDrag();
    // Leaving commits the pending deletions: there is no undo button to press
    // on the page being navigated to.
    for (const entry of pendingDeletions) clearTimeout(entry.timer);
    pendingDeletions = [];
    if (undoTicker !== null) { clearInterval(undoTicker); undoTicker = null; }

    clearSelection();
    editingCategoryId = null;
    clear(root);
    root = null;
    onNavigate = null;
  };
}

// --- add / edit flow -------------------------------------------------------

function startAddExercise() {
  // Nothing to add an exercise to if every category has been deleted.
  if (!activeCategory()) return;
  // Adding always begins with the system file picker, per the spec.
  pagePicker.click();
}

async function onImagesPicked() {
  if (!pagePicker.files || pagePicker.files.length === 0) return;

  const images = await filesToImageBlobs(pagePicker.files);
  pagePicker.value = '';
  if (images.length === 0) return;

  openExerciseModal({
    images,
    defaultEquipment: getState().lastEquipment,
    onSubmit: (fields) => addExercise(createExercise(fields)),
  });
}

function startEditExercise(exercise) {
  openExerciseModal({
    images: exercise.images,
    exercise,
    onSubmit: (fields) => updateExercise(exercise.id, fields),
  });
}

// --- selection -------------------------------------------------------------

// The keys of a scope, in the order they are displayed - the order shift-range
// selection walks and the order a dragged group keeps. Read from the state
// rather than captured at render time, so a handler bound to an old node still
// works out the right answer.
function scopeKeys(scope) {
  const category = activeCategory();
  if (!category) return [];

  const state = getState();
  if (scope === 'library') return visibleExercises(state, category).map((e) => e.id);

  const visible = visibleComplexes(state, category);
  if (scope === 'complex') return visible.map((complex) => complex.id);
  // 'item': flattened across complexes, so a shift-range can span them.
  return visible.flatMap((complex) =>
    visibleItems(state, category, complex).map((item) => item.id)
  );
}

function isSelected(scope, key) {
  return selection.scope === scope && selection.ids.has(key);
}

// The selection in display order. A group drag has to keep the relative order
// of what it moves, and a Set does not carry it.
function orderedSelection() {
  if (!selection.scope) return [];
  return scopeKeys(selection.scope).filter((key) => selection.ids.has(key));
}

// Shared by all three scopes: plain click replaces, Ctrl toggles, Shift takes
// the range from the anchor. Clicking in a new scope starts a fresh selection,
// which is what clears the other two lists.
function selectAt(event, scope, index) {
  const keys = scopeKeys(scope);
  const key = keys[index];
  if (key === undefined) return;

  const sameScope = selection.scope === scope;
  const ids = sameScope ? new Set(selection.ids) : new Set();
  const anchor = sameScope ? selection.anchor : null;

  if (event.shiftKey && anchor !== null) {
    const from = Math.min(anchor, index);
    const to = Math.max(anchor, index);
    selection = { scope, ids: new Set(keys.slice(from, to + 1)), anchor, focus: index };
  } else if (event.ctrlKey || event.metaKey) {
    if (ids.has(key)) ids.delete(key);
    else ids.add(key);
    selection = { scope, ids, anchor: index, focus: index };
  } else {
    selection = { scope, ids: new Set([key]), anchor: index, focus: index };
    // A plain click re-points Exercise_list; Shift and Ctrl deliberately leave
    // the highlight on whatever the run started from.
    linkLibraryTo(scope, key);
  }

  render();
}

function clearSelection() {
  selection = EMPTY_SELECTION;
  linkedExerciseId = null;
  pendingCenter = false;
}

// --- keyboard navigation ---------------------------------------------------
//
// Up/Down move the selected block; Shift+Up/Down grow a range from the anchor;
// Ctrl+Shift+Up/Down take that range to the end of the list. "The list" is the
// whole of Exercise_list or of Complex_list - but inside a complex it is that
// complex's own blocks, so a range never runs on into its neighbour. navBounds
// is where that is worked out; the rest of this is index arithmetic.
function moveSelection(step, event) {
  const scope = selection.scope;
  const keys = scopeKeys(scope);
  const at = focusedIndex(keys, step);
  if (at < 0) return;

  const bounds = navBounds(scope, keys, at);
  const first = bounds[0];
  const last = bounds[1];

  const extend = event.shiftKey;
  const toEnd = extend && (event.ctrlKey || event.metaKey);

  const next = toEnd ? (step > 0 ? last : first) : at + step;
  // At the end of the list there is nowhere to go, and a key that did nothing
  // must not change the selection either.
  if (next < first || next > last) return;

  if (extend) {
    // Clamped: a shift-CLICK may have left the anchor in another complex, and
    // the keyboard never selects across two of them.
    const anchor = clampIndex(selection.anchor === null ? at : selection.anchor, first, last);
    const from = Math.min(anchor, next);
    const to = Math.max(anchor, next);
    selection = { scope, ids: new Set(keys.slice(from, to + 1)), anchor, focus: next };
  } else {
    selection = { scope, ids: new Set([keys[next]]), anchor: next, focus: next };
    linkLibraryTo(scope, keys[next]);
  }

  // Only a move that went somewhere parks hover: a key that could not move
  // changed nothing, so there is nothing for a stale fill to be confused with.
  parkHover();

  render();
  revealFocus(scope, keys[next]);
}

function clampIndex(index, first, last) {
  return Math.max(first, Math.min(last, index));
}

// Hover contributes nothing until the pointer moves again. The class goes on
// the body rather than on a rendered node so that it survives the render this
// move is about to do.
function parkHover() {
  if (hoverParked) return;
  hoverParked = true;
  document.body.classList.add('hover-off');
}

function releaseHover() {
  if (!hoverParked) return;
  hoverParked = false;
  document.body.classList.remove('hover-off');
}

function onDocumentMouseMove(event) {
  const moved = !pointerAt || pointerAt.x !== event.clientX || pointerAt.y !== event.clientY;
  pointerAt = { x: event.clientX, y: event.clientY };
  if (!moved) return;

  releaseHover();

  // A pointer that was already inside Exercise_list when the park was lifted
  // gets no mouseenter of its own, and the one the park swallowed is not coming
  // back - so this is where a highlight the pointer has moved over is ended.
  // clearLinkedHighlight returns at once when there is nothing to clear.
  const target = event.target;
  if (target && target.closest && target.closest('.exercise-list')) clearLinkedHighlight();
}

// Where the arrows move FROM: the focus left by the last click or keypress, or
// - if that has gone stale, after a delete, a filter or a category switch - the
// near end of what is still selected, in the direction of travel.
function focusedIndex(keys, step) {
  const at = selection.focus;
  if (at !== null && keys[at] !== undefined && selection.ids.has(keys[at])) return at;

  const hits = [];
  keys.forEach((key, index) => {
    if (selection.ids.has(key)) hits.push(index);
  });
  if (hits.length === 0) return -1;
  return step > 0 ? hits[hits.length - 1] : hits[0];
}

// The stretch of scopeKeys the arrows may move within, inclusive. Item keys are
// flattened across every complex so a shift-CLICK can span them; the keyboard
// is confined to one complex, so this walks the same visible complexes that
// renderComplexList numbers the items over and returns the span of the one the
// cursor is in.
function navBounds(scope, keys, index) {
  if (scope !== 'item') return [0, keys.length - 1];

  const state = getState();
  const category = activeCategory();
  let start = 0;
  for (const complex of visibleComplexes(state, category)) {
    const count = visibleItems(state, category, complex).length;
    if (index < start + count) return [start, start + count - 1];
    start += count;
  }
  return [0, keys.length - 1];
}

// Keep the block the arrows moved to inside its own scrollport, and only as far
// as the near edge - centring Exercise_list is a different job, below.
function revealFocus(scope, key) {
  if (!root) return;

  const list = root.querySelector(scope === 'library' ? '.exercise-list' : '.complex-list');
  if (!list) return;

  const selector = scope === 'complex' ? '.complex' : '.exercise-row';
  const node = list.querySelector(selector + '[data-id="' + key + '"]');
  if (!node) return;

  const listBox = list.getBoundingClientRect();
  const box = node.getBoundingClientRect();
  if (box.top < listBox.top) list.scrollTop += box.top - listBox.top;
  else if (box.bottom > listBox.bottom) list.scrollTop += box.bottom - listBox.bottom;
}

// --- the two lists, read together ------------------------------------------
//
// Selecting a block inside a complex points Exercise_list at the exercise that
// block references: the row scrolls to the middle of the list and is drawn in
// the hover fill. It does not become selected.
function linkLibraryTo(scope, key) {
  linkedExerciseId = scope === 'item' ? exerciseIdForItem(key) : null;
  pendingCenter = linkedExerciseId !== null;
}

function exerciseIdForItem(itemId) {
  const category = activeCategory();
  if (!category) return null;

  for (const complex of category.complexes || []) {
    const item = complex.items.find((entry) => entry.id === itemId);
    if (item) return item.exerciseId;
  }
  return null;
}

// The highlight stands in for hover, so the pointer arriving in the list ends
// it: from there on the row under the cursor is the hovered one, and only one
// row in the list is ever hovered. Dropped by hand rather than by re-rendering
// - a render from a mouse handler would replace the row the pointer is over and
// kill the animation it just started.
function onLibraryPointerCross() {
  if (hoverParked) return;
  clearLinkedHighlight();
}

function clearLinkedHighlight() {
  if (linkedExerciseId === null) return;
  linkedExerciseId = null;
  pendingCenter = false;
  dropLinkedClasses();
}

function dropLinkedClasses() {
  if (!root) return;
  for (const node of root.querySelectorAll('.exercise-row--linked')) {
    node.classList.remove('exercise-row--linked');
  }
}

// Put the linked row as near the middle of the list as the list allows.
// Measured, not computed from offsetTop - that is relative to whichever
// ancestor happens to be positioned - and scrollTop clamps itself at both ends.
// Opening a category shows today: Complex_list puts the Date_pointer in its
// middle, and Exercise_list lines up the first exercise of the complex after
// the pointer with that same exercise's block in the complex, top edge to top
// edge. Called after the render that opened the category - a mount, or a click
// or reorder-drag onto a category button - and NEVER from
// switchCategoryMidDrag: a drag carried into another category keeps its own
// "both lists at the end" behaviour.
//
// The pointer is measured through its neighbours, not by its own rect: it is
// sticky, so once it would be out of view its rect reports the edge it is
// parked against rather than where it really is in the list.
function scrollToToday() {
  if (!root) return;
  const complexList = root.querySelector('.complex-list');
  const pointer = complexList && complexList.querySelector('.date-pointer');
  if (!pointer) return;

  const next = pointer.nextElementSibling;
  const prev = pointer.previousElementSibling;
  let pointerY;
  if (next && next.classList.contains('complex')) pointerY = next.getBoundingClientRect().top - 1;
  else if (prev && prev.classList.contains('complex')) pointerY = prev.getBoundingClientRect().bottom + 1;
  else return;

  const listBox = complexList.getBoundingClientRect();
  complexList.scrollTop += pointerY - (listBox.top + listBox.height / 2);

  // Below the last complex there is no "current" complex to line up with.
  if (!next || !next.classList.contains('complex')) return;
  const item = next.querySelector('.exercise-row');
  const exerciseList = root.querySelector('.exercise-list');
  if (!item || !exerciseList) return;
  const exercise = activeCategory().complexes
    .flatMap((complex) => complex.items)
    .find((entry) => entry.id === item.dataset.id);
  if (!exercise) return;
  // Hidden by the favourites filter, or gone: nothing to line up.
  const row = exerciseList.querySelector('.exercise-row[data-id="' + exercise.exerciseId + '"]');
  if (!row) return;
  exerciseList.scrollTop += row.getBoundingClientRect().top - item.getBoundingClientRect().top;
}

function centerLinkedRow() {
  if (!root || linkedExerciseId === null) return;

  const list = root.querySelector('.exercise-list');
  if (!list) return;
  const row = list.querySelector('.exercise-row[data-id="' + linkedExerciseId + '"]');
  if (!row) return;

  const listBox = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  list.scrollTop += box.top - listBox.top - (listBox.height - box.height) / 2;
}

// A left click on anything that is not a selectable block drops the selection -
// including empty space inside either list.
function onDocumentClick(event) {
  if (isModalOpen()) return;
  // Re-rendering here would tear the name input out from under the caret.
  if (editingCategoryId !== null) return;
  if (selection.ids.size === 0) return;

  const target = event.target;
  // Complex_side_block is the complex's own click target, so it counts too.
  if (target && target.closest && target.closest('.exercise-row, .complex__side')) return;

  clearSelection();
  // Deliberately NOT a re-render. This runs on the click that focuses the date
  // or interval field, and rebuilding the page there tears that field out from
  // under the focus it just received - the caret lands nowhere and the typing
  // is lost. The selection only ever shows as two classes, so dropping them by
  // hand is exactly equivalent and touches nothing else.
  dropSelectionClasses();
}

function dropSelectionClasses() {
  if (!root) return;
  for (const node of root.querySelectorAll('.exercise-row--selected')) {
    node.classList.remove('exercise-row--selected');
  }
  for (const node of root.querySelectorAll('.complex--selected')) {
    node.classList.remove('complex--selected');
  }
  dropLinkedClasses();
}

function onDocumentKeydown(event) {
  if (isModalOpen()) return;

  // Ctrl+D starts a new exercise. Works from anywhere on the page, so it is
  // handled before the "ignore keys while typing" guard below.
  //
  // Matched on event.code (the physical key) rather than event.key: on a
  // Russian layout the D key reports event.key === 'в', so a key-based check
  // silently misses and Chrome's bookmark dialog wins instead.
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyD') {
    event.preventDefault();  // suppress "bookmark this page"
    event.stopPropagation();
    startAddExercise();
    return;
  }

  const tag = event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return; // do not eat edits in fields

  // Ctrl+Z restores the most recent deletion. Checked after the field
  // guard above so it never steals undo from a text field.
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyZ' && pendingDeletions.length > 0) {
    event.preventDefault();
    undoLastDeletion();
    return;
  }

  // Ctrl+G groups the exercises selected in Exercise_list into a new complex.
  // event.code again: on a Russian layout the G key reports event.key === 'п'.
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyG') {
    if (!groupLibrarySelection()) return;
    event.preventDefault();
    return;
  }

  // Enter does the same thing without a modifier, per the spec: everything
  // selected in Exercise_list becomes ONE complex at the end of the list.
  // Enter is layout-safe, so event.key is the right test - and the guards
  // above have already let a field, or a category name being edited, keep it.
  if (event.key === 'Enter') {
    // On a focused button Enter means "press this button". A star click leaves
    // the focus there without clearing the selection - it stops the click from
    // reaching the document - so without this the key would both toggle the
    // favourite again and group.
    if (tag === 'BUTTON') return;
    if (!groupLibrarySelection()) return;
    event.preventDefault();
    return;
  }

  // Up/Down walk the selection, Shift extends it as a range and Ctrl+Shift
  // takes that range to the end of the list. They only act on a selection that
  // already exists - there is no "current block" without one.
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if (!selection.scope || selection.ids.size === 0) return;
    event.preventDefault(); // and do not scroll the page instead
    moveSelection(event.key === 'ArrowDown' ? 1 : -1, event);
    return;
  }

  if (event.key === 'Delete' && selection.ids.size > 0) {
    event.preventDefault();

    const doomed = orderedSelection();
    const label = deletionLabel(selection.scope, doomed);
    let removed = null;
    if (selection.scope === 'library') removed = deleteExercises(doomed);
    else if (selection.scope === 'item') removed = deleteComplexItems(doomed);
    else if (selection.scope === 'complex') removed = deleteComplexes(doomed);

    clearSelection();
    render();
    if (removed) offerUndo(label, () => restoreRemoved(removed));
  }
}

// Everything selected in Exercise_list, as one complex at the end of the list.
// Returns false when there is nothing to group, so the caller can leave the key
// alone rather than swallowing it.
function groupLibrarySelection() {
  if (selection.scope !== 'library' || selection.ids.size === 0) return false;

  const category = activeCategory();
  if (!category) return false;

  createComplexFromExercises(orderedSelection(), category.complexes.length);
  return true;
}

// --- row drag and drop -----------------------------------------------------

function clearDropMarkers() {
  if (!root) return;
  for (const node of root.querySelectorAll('.exercise-row')) {
    node.classList.remove('exercise-row--drop-before', 'exercise-row--drop-after');
  }
  for (const node of root.querySelectorAll('.complex')) {
    node.classList.remove('complex--drop-before', 'complex--drop-after');
  }
  const list = root.querySelector('.complex-list');
  if (list) list.classList.remove('complex-list--drop');
}

// Dragging a selected block moves the whole selection; dragging an unselected
// one moves just that block and leaves the selection alone.
function draggedKeys(scope, key) {
  return isSelected(scope, key) ? orderedSelection() : [key];
}

function onRowDragStart(event, context, rowEl) {
  drag = {
    kind: context.scope,
    ids: draggedKeys(context.scope, context.key),
    // Where the drag began, and the node it began on - see "carrying a drag
    // into another category" below for why both are kept.
    from: getState().ui.activeCategory,
    source: rowEl,
  };

  event.dataTransfer.setData('text/plain', drag.ids.join(','));
  // A library row does BOTH: it is copied into the schedule, and moved when it
  // is reordered within Exercise_list. Declaring only one of them makes Chrome
  // reject the other outright - a no-drop cursor and no drop event at all, with
  // nothing logged to say why.
  event.dataTransfer.effectAllowed = context.scope === 'library' ? 'copyMove' : 'move';

  // Re-rendering here would destroy the node being dragged and abort the drag,
  // so the visual state is applied directly.
  markDragging('.exercise-row', 'exercise-row--dragging', drag.ids);
  stopRowAnimation(rowEl.querySelector('.exercise-row__image-box'));
}

// Library rows carry exercise ids and complex rows carry item ids, so matching
// on data-id alone never marks a row in the other list.
function markDragging(selector, className, ids) {
  const keys = new Set(ids);
  for (const node of root.querySelectorAll(selector)) {
    if (keys.has(node.dataset.id)) node.classList.add(className);
  }
}

function clearDragClasses() {
  if (!root) return;
  for (const node of root.querySelectorAll('.exercise-row--dragging, .complex--dragging')) {
    node.classList.remove('exercise-row--dragging', 'complex--dragging');
  }
}

function endDrag() {
  clearDropMarkers();
  clearDragClasses();
  stopAutoScroll();
  drag = null;
  rowDropTarget = null;
  complexDropTarget = null;
  const park = document.querySelector('.drag-source-park');
  if (park) park.remove();
}

// --- carrying a drag into another category ---------------------------------
//
// Exercises and complexes dragged onto a category button open that category,
// mid-drag, and are COPIED into it on release:
//   - released anywhere but the two lists: at the end of their own list
//     (exercises -> Exercise_list, complexes -> Complex_list);
//   - exercises in Exercise_list: there, where the marker says;
//   - exercises in Complex_list: ONE new complex of them at that boundary,
//     the exercises themselves added to the end of Exercise_list;
//   - complexes in Complex_list: there. Exercise_list refuses a complex.
// Blocks inside a complex do not travel - a block is a place in a schedule,
// and it has no meaning in a different one.
//
// Opening the category re-renders the page, and the node the drag started on
// goes with it - which does not stop the drag, but would stop its dragend
// from ever arriving, so a cancelled drag would leave `drag` set. So before
// the switch the source node is PARKED: moved, alive, into an off-screen
// holder on <body>, where its dragend still fires. endDrag clears the holder.

function carriesAcross() {
  return Boolean(drag) && (drag.kind === 'library' || drag.kind === 'complex');
}

// The drag is over a category it did not start in.
function isForeign() {
  return carriesAcross() && drag.from !== getState().ui.activeCategory;
}

// The lists that take this drag in another category: exercises go into either,
// complexes into Complex_list only.
function acceptingLists() {
  return drag.kind === 'library' ? '.exercise-list, .complex-list' : '.complex-list';
}

function switchCategoryMidDrag(id) {
  const source = drag.source;
  if (source && root.contains(source)) {
    let park = document.querySelector('.drag-source-park');
    if (!park) {
      park = el('div', { class: 'drag-source-park', 'aria-hidden': 'true' });
      document.body.appendChild(park);
    }
    park.appendChild(source);
  }

  activeHoverArmed = false;
  clearSelection();
  stopAutoScroll();
  rowDropTarget = null;
  complexDropTarget = null;
  setActiveCategory(id); // renders the category's page

  if (!isForeign()) return; // back home: nothing to copy, nothing to point at
  // Every list the drag can go into opens at its end.
  for (const list of root.querySelectorAll(acceptingLists())) list.scrollTop = list.scrollHeight;
  paintEndMarker();
}

// The blue bar under the last row or complex: "it goes at the end".
function paintEndMarker() {
  clearDropMarkers();
  if (drag.kind === 'library') {
    const rows = root.querySelectorAll('.exercise-list .exercise-row');
    if (rows.length) rows[rows.length - 1].classList.add('exercise-row--drop-after');
    return;
  }
  const list = root.querySelector('.complex-list');
  if (!list) return;
  const complexes = list.querySelectorAll('.complex');
  if (complexes.length) complexes[complexes.length - 1].classList.add('complex--drop-after');
  else list.classList.add('complex-list--drop');
}

// Anywhere on the page that is not a list means "at the end". Inside a list
// that takes the drag the list's handlers take over; inside one that does not,
// nothing is accepted and the end marker comes off so it does not promise a
// drop.
function onDocumentDragOver(event) {
  if (!isForeign()) return;
  const list = event.target.closest && event.target.closest('.exercise-list, .complex-list');
  if (list) {
    if (!list.matches(acceptingLists())) {
      clearDropMarkers();
      stopAutoScroll();
    }
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  stopAutoScroll();
  paintEndMarker();
}

function onDocumentDrop(event) {
  if (!isForeign()) return;
  if (event.target.closest && event.target.closest('.exercise-list, .complex-list')) return;
  event.preventDefault();
  copyAcross(null);
}

// `at` is a position in the target's FULL list, or null for the end - which
// also scrolls the list on to its new last row. `asComplex` is for exercises
// dropped into Complex_list, where `at` is a complex boundary.
function copyAcross(at, asComplex = false) {
  const { kind, ids, from } = drag;
  endDrag();

  const state = getState();
  const to = state.ui.activeCategory;
  const target = state.categories[to];
  if (!target) return;

  const index = at === null ? Infinity : at;
  let record;
  if (kind === 'complex') record = copyComplexesToCategory(from, ids, to, index);
  else if (asComplex) record = copyExercisesAsComplex(from, ids, to, index);
  else record = copyExercisesToCategory(from, ids, to, index);
  if (!record) return;

  if (at === null) {
    const list = root.querySelector(kind === 'library' ? '.exercise-list' : '.complex-list');
    if (list) list.scrollTop = list.scrollHeight;
  }
  offerUndo('Отменить перенос в ' + shortName(target.name), () => removeCopies(record));
}

// --- edge auto-scroll while dragging ---------------------------------------
//
// A drag holds the pointer captured, so the wheel and the scrollbar are out of
// reach: without this there is no way to reach a complex that is off-screen.
// Only a drag scrolls a list on its own - a click or a reorder must never move
// it under the user.

const AUTO_SCROLL_EDGE = 56;   // px from the edge of the list that triggers it
const AUTO_SCROLL_STEP = 10;   // px per tick
const AUTO_SCROLL_TICK = 30;   // ms

let autoScrollTimer = null;
let autoScrollSelector = null;
let autoScrollStep = 0;

// Addressed by selector, not by node: a re-render mid-drag replaces the list,
// and a timer holding the old node would scroll a detached element.
function updateAutoScroll(selector, clientY) {
  const list = root && root.querySelector(selector);
  if (!list) return;

  const box = list.getBoundingClientRect();
  if (clientY < box.top + AUTO_SCROLL_EDGE) autoScrollStep = -AUTO_SCROLL_STEP;
  else if (clientY > box.bottom - AUTO_SCROLL_EDGE) autoScrollStep = AUTO_SCROLL_STEP;
  else { stopAutoScroll(); return; }

  autoScrollSelector = selector;
  if (autoScrollTimer !== null) return;
  autoScrollTimer = setInterval(() => {
    const node = root && root.querySelector(autoScrollSelector);
    if (node) node.scrollTop += autoScrollStep;
  }, AUTO_SCROLL_TICK);
}

function stopAutoScroll() {
  if (autoScrollTimer === null) return;
  clearInterval(autoScrollTimer);
  autoScrollTimer = null;
  autoScrollSelector = null;
  autoScrollStep = 0;
}

// --- Exercise_list: reorder within the library ------------------------------

function onLibraryRowDragOver(event, index, rowEl) {
  // Scheduled blocks and complexes have no meaning back in the library, so the
  // drop is simply not accepted.
  if (!drag || drag.kind !== 'library') return;
  event.preventDefault();
  event.dataTransfer.dropEffect = isForeign() ? 'copy' : 'move';

  const box = rowEl.getBoundingClientRect();
  const after = event.clientY > box.top + box.height / 2;
  rowDropTarget = after ? index + 1 : index;

  clearDropMarkers();
  rowEl.classList.add(after ? 'exercise-row--drop-after' : 'exercise-row--drop-before');

  updateAutoScroll('.exercise-list', event.clientY);
}

function onLibraryDrop(event) {
  if (!drag || drag.kind !== 'library') return;
  event.preventDefault();

  const ids = drag.ids;
  const target = rowDropTarget;

  // From another category: a copy, at the marker - or at the end, if the
  // pointer came in without crossing a row.
  if (isForeign()) {
    copyAcross(target === null ? null : fullExerciseIndex(target));
    return;
  }
  endDrag();

  // The position is one among the rows on screen; "только избранные" may have
  // thinned those out, and the store works on the whole list.
  if (target !== null) reorderExercises(ids, fullExerciseIndex(target));
}

// --- Complex_list: three sources, two kinds of target -----------------------

// Where a complex-level insertion would land: the first complex whose midpoint
// is below the cursor, or the end of the list. Works over the gaps between
// complexes and the empty space below them, which is exactly where the spec
// says a drop creates a new complex.
function complexBoundaryAt(list, clientY) {
  const nodes = Array.from(list.querySelectorAll('.complex'));
  for (let i = 0; i < nodes.length; i += 1) {
    const box = nodes[i].getBoundingClientRect();
    if (clientY < box.top + box.height / 2) return i;
  }
  return nodes.length;
}

// How much of a complex's outer edge means "beside this complex" rather than
// "inside it". Complexes are stacked flush, so without this band there would be
// no way to aim at the boundary above the first complex, or at any boundary
// between two of them - both would resolve to "the first slot in this complex".
const BOUNDARY_BAND = 12;

function onComplexListDragOver(event) {
  if (!drag) return;

  const list = event.currentTarget;
  // A whole complex can only ever land between complexes, so it ignores the row
  // under the cursor - and so do exercises from another category, which always
  // become a complex of their own rather than joining one.
  const row = drag.kind === 'complex' || isForeign()
    ? null
    : event.target.closest && event.target.closest('.exercise-row');

  complexDropTarget = row
    ? itemTargetFor(list, row, event.clientY)
    : { type: 'complex', index: complexBoundaryAt(list, event.clientY) };

  event.preventDefault();
  event.dataTransfer.dropEffect = drag.kind === 'library' || isForeign() ? 'copy' : 'move';
  paintComplexDropMarker(list);
  updateAutoScroll('.complex-list', event.clientY);
}

// An exercise over a row lands inside that complex - except along the top edge
// of its first row and the bottom edge of its last, which are the complex's own
// outer edges and mean "a new complex here".
function itemTargetFor(list, row, clientY) {
  const box = row.getBoundingClientRect();
  const complexes = Array.from(list.querySelectorAll('.complex'));
  const index = complexes.indexOf(row.closest('.complex'));

  if (!row.previousElementSibling && clientY < box.top + BOUNDARY_BAND) {
    return { type: 'complex', index };
  }
  if (!row.nextElementSibling && clientY > box.bottom - BOUNDARY_BAND) {
    return { type: 'complex', index: index + 1 };
  }

  const after = clientY > box.top + box.height / 2;
  return {
    type: 'item',
    complexId: row.dataset.complexId,
    index: Number(row.dataset.itemIndex) + (after ? 1 : 0),
  };
}

function paintComplexDropMarker(list) {
  clearDropMarkers();
  const target = complexDropTarget;
  if (!target) return;

  if (target.type === 'item') {
    const complex = list.querySelector('.complex[data-id="' + target.complexId + '"]');
    const rows = complex ? complex.querySelectorAll('.exercise-row') : [];
    // Past the last row the marker goes under it instead of over a row that
    // does not exist.
    if (target.index < rows.length) rows[target.index].classList.add('exercise-row--drop-before');
    else if (rows.length) rows[rows.length - 1].classList.add('exercise-row--drop-after');
    return;
  }

  const complexes = list.querySelectorAll('.complex');
  if (complexes.length === 0) list.classList.add('complex-list--drop');
  else if (target.index < complexes.length) {
    complexes[target.index].classList.add('complex--drop-before');
  } else complexes[complexes.length - 1].classList.add('complex--drop-after');
}

function onComplexListDrop(event) {
  if (!drag) return;
  if (isForeign()) {
    event.preventDefault();
    const target = complexDropTarget;
    const at = target ? fullComplexIndex(target.index) : null;
    if (drag.kind === 'complex') copyAcross(at);
    else copyAcross(at === null ? Infinity : at, true);
    return;
  }
  event.preventDefault();

  const kind = drag.kind;
  const ids = drag.ids;
  const target = complexDropTarget;
  endDrag();
  if (!target) return;

  // Indices come from what is on screen, which either view_options checkbox may
  // have thinned out; the store works on the full lists.
  const at =
    target.type === 'complex'
      ? fullComplexIndex(target.index)
      : fullItemIndex(target.complexId, target.index);

  if (kind === 'complex') reorderComplexes(ids, at);
  else if (kind === 'library') {
    if (target.type === 'item') addExercisesToComplex(ids, target.complexId, at);
    else createComplexFromExercises(ids, at);
  } else if (target.type === 'item') moveComplexItems(ids, target.complexId, at);
  else moveItemsToNewComplex(ids, at);
}

// A position among the complexes on screen -> the same position in the whole
// list. With "только включённые комплексы" off the two are identical.
function fullComplexIndex(visibleIndex) {
  const category = activeCategory();
  if (!category) return 0;

  const visible = visibleComplexes(getState(), category);
  if (visibleIndex >= visible.length) return category.complexes.length;
  return category.complexes.indexOf(visible[visibleIndex]);
}

// --- render ----------------------------------------------------------------

function render() {
  const state = getState();
  const category = activeCategory();

  // Drop selections that no longer exist (after a delete or category switch).
  if (selection.scope) {
    const live = new Set(scopeKeys(selection.scope));
    const ids = new Set(Array.from(selection.ids).filter((key) => live.has(key)));
    selection = ids.size ? { ...selection, ids } : EMPTY_SELECTION;
  }

  // Every render rebuilds both lists from scratch, which would otherwise send
  // them back to the top - so selecting a row, flipping a switch or reordering
  // a complex would yank the list out from under the user.
  const scroll = captureScroll();

  stopAllRowAnimations();
  clear(root);

  // Every category can be deleted, in which case there is nothing below the
  // header but the button to add one.
  let body = null;
  if (category) {
    body = category.exercises.length
      ? renderMain(state, category)
      : el('div', { class: 'empty-state' }, renderAddButton('Добавить упражнение'));
  }

  root.appendChild(el('div', { class: 'page' }, renderHeader(state), body));

  restoreScroll(scroll);

  // A selection in Complex_list overrides the position Exercise_list was left
  // at, so this goes after restoreScroll rather than instead of it.
  if (pendingCenter) {
    pendingCenter = false;
    centerLinkedRow();
  }

  // The header was rebuilt, so the undo slot came back empty.
  refreshUndoSlot();
}

const SCROLLERS = ['.complex-list', '.exercise-list'];

function captureScroll() {
  const tops = {};
  for (const selector of SCROLLERS) {
    const node = root.querySelector(selector);
    if (node) tops[selector] = node.scrollTop;
  }
  return tops;
}

function restoreScroll(tops) {
  for (const selector of SCROLLERS) {
    const node = root.querySelector(selector);
    // A shorter list clamps this itself, which is the right answer: deleting
    // the last complexes should not leave the view stranded past the end.
    if (node && tops[selector]) node.scrollTop = tops[selector];
  }
}

function renderHeader(state) {
  return el(
    'div',
    { class: 'header' },
    el(
      'div',
      { class: 'categories' },
      renderPageSelector('schedule', (page) => onNavigate(page)),
      el(
        'div',
        { class: 'category-list' },
        categoryList().map((category, index) => renderMenuButton(state, category, index))
      ),
      el('button', {
        class: 'add-category-button',
        type: 'button',
        title: 'Добавить категорию',
        'aria-label': 'Добавить категорию',
        onClick: () => {
          clearSelection();
          activeHoverArmed = false;
          // A new category opens straight into name editing, per the prototype.
          startEditingCategory(addCategory());
        },
      }),
      // Filled in by refreshUndoSlot, which ticks once a second on its own so
      // the countdown does not re-render the whole page.
      el('div', { class: 'undo-slot' }),
      renderSaveButton()
    ),
    renderViewOptions(state)
  );
}

// --- deleting, with an undo window -----------------------------------------
//
// A category, exercises from Exercise_list, blocks inside complexes and whole
// complexes all go the same way: out of the state at once, with a record kept
// for UNDO_SECONDS behind the undo button and Ctrl+Z. One stack for all four,
// newest first, each with its own timer.

function requestDeleteCategory(id) {
  // Deleting switches to the next category, and its close button would other-
  // wise appear straight under the cursor that just clicked this one - one more
  // click and the next category would go too. Same rule as a click: disarm.
  activeHoverArmed = false;

  const removed = deleteCategory(id); // hides the button and re-renders
  if (!removed) return;

  offerUndo('Восстановить ' + shortName(removed.data.name), () => {
    restoreCategory(removed);
    activeHoverArmed = false;
  });
}

// What the undo button says for a Del in one of the lists - worked out before
// the deletion, while the names can still be looked up.
function deletionLabel(scope, ids) {
  if (scope === 'complex') {
    return ids.length === 1 ? 'Восстановить комплекс' : 'Восстановить комплексы';
  }
  if (ids.length !== 1) return 'Восстановить упражнения';

  const category = activeCategory();
  if (!category) return 'Восстановить упражнение';
  let exerciseId = ids[0];
  if (scope === 'item') {
    const item = category.complexes.flatMap((c) => c.items).find((i) => i.id === ids[0]);
    exerciseId = item ? item.exerciseId : null;
  }
  const exercise = category.exercises.find((e) => e.id === exerciseId);
  return exercise && exercise.name ? 'Восстановить ' + shortName(exercise.name) : 'Восстановить упражнение';
}

// A name in the undo button is cut to UNDO_NAME_MAX characters plus «...», so
// a long exercise name cannot stretch the button across the row. Counted in
// code points, so a letter is never split in half; trailing spaces before the
// dots are dropped.
const UNDO_NAME_MAX = 20;

export function shortName(name) {
  const chars = Array.from(String(name));
  if (chars.length <= UNDO_NAME_MAX) return chars.join('');
  return chars.slice(0, UNDO_NAME_MAX).join('').trimEnd() + '...';
}

function offerUndo(label, undo) {
  const entry = { label, undo, expiresAt: Date.now() + UNDO_SECONDS * 1000, timer: null };
  entry.timer = setTimeout(() => finalizeDeletion(entry), UNDO_SECONDS * 1000);
  pendingDeletions.push(entry);

  startUndoTicker();
  refreshUndoSlot();
}

// The thing is already out of the state; letting the record go is all that
// makes the deletion permanent.
function finalizeDeletion(entry) {
  clearTimeout(entry.timer);
  pendingDeletions = pendingDeletions.filter((pending) => pending !== entry);
  stopUndoTickerIfIdle();
  refreshUndoSlot();
}

function undoLastDeletion() {
  const entry = pendingDeletions.pop();
  if (!entry) return;

  clearTimeout(entry.timer);
  entry.undo(); // re-renders, which rebuilds the undo slot

  stopUndoTickerIfIdle();
  refreshUndoSlot();
}

function startUndoTicker() {
  if (undoTicker !== null) return;
  // Four times a second, so the displayed number never lags behind.
  undoTicker = setInterval(refreshUndoSlot, 250);
}

function stopUndoTickerIfIdle() {
  if (pendingDeletions.length > 0 || undoTicker === null) return;
  clearInterval(undoTicker);
  undoTicker = null;
}

function refreshUndoSlot() {
  if (!root) return;
  const slot = root.querySelector('.undo-slot');
  if (!slot) return;

  clear(slot);

  // Only the most recent deletion is offered; undoing it reveals the one before.
  const entry = pendingDeletions[pendingDeletions.length - 1];
  if (!entry) return;

  const secondsLeft = Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000));

  slot.appendChild(
    el(
      'button',
      { class: 'undo-button', type: 'button', onClick: undoLastDeletion },
      el('img', { class: 'undo-button__icon', src: 'assets/icons/undo.svg', alt: '' }),
      el('span', {
        text: entry.label + ' (Ctrl+Z) ' + secondsLeft,
      })
    )
  );
}

// --- category buttons ------------------------------------------------------

function startEditingCategory(id) {
  editingCategoryId = id;
  render();

  const input = root.querySelector('.menu-button__input');
  if (!input) return;
  // select() highlights the whole name and leaves the caret at the end.
  input.focus();
  input.select();
}

function renderMenuButton(state, category, index) {
  const isActive = category.id === state.ui.activeCategory;
  const isEditing = category.id === editingCategoryId;

  const [sizer, label] = categoryButtonContents(category.name);

  if (isEditing) {
    return el(
      'div',
      { class: 'menu-button menu-button--active menu-button--editing' },
      sizer,
      renderCategoryNameInput(category)
    );
  }

  const children = [sizer, label];

  if (isActive) {
    children.push(
      el(
        'button',
        {
          class: 'menu-button__close',
          type: 'button',
          draggable: 'false', // dragging must start from the button, not the X
          title: 'Удалить категорию',
          'aria-label': 'Удалить категорию',
          onClick: (event) => {
            event.stopPropagation(); // do not also re-select the category
            clearSelection();
            requestDeleteCategory(category.id);
          },
        },
        el('img', { class: 'menu-button__close-icon', src: 'assets/icons/close.svg', alt: '' })
      )
    );
  }

  // A div rather than a <button>: this element hosts a nested button (close)
  // and, while editing, an <input> - neither is valid inside a button.
  const node = el(
    'div',
    {
      class: categoryButtonClass(
        category,
        (isActive ? 'menu-button--active' : '') +
          (isActive && activeHoverArmed ? ' menu-button--hover-armed' : '')
      ),
      role: 'button',
      tabindex: '0',
      draggable: 'true',
      onClick: () => activateCategory(category.id),
      onDblclick: () => startEditingCategory(category.id),
      onKeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activateCategory(category.id);
        }
      },
    },
    children
  );

  // Leaving the button arms the hover state for next time. The class is set
  // directly rather than through a re-render, which would replace the node the
  // pointer is interacting with.
  node.addEventListener('mouseleave', () => {
    if (!isActive || activeHoverArmed) return;
    activeHoverArmed = true;
    node.classList.add('menu-button--hover-armed');
  });

  node.addEventListener('dragstart', (event) => {
    draggingCategoryId = category.id;
    event.dataTransfer.setData('text/plain', category.id);
    event.dataTransfer.effectAllowed = 'move';

    // The browser snapshots the drag image from this element synchronously,
    // right now - so the active look has to be on for that snapshot: the button
    // travels with the cursor in the active state, close button gone and full
    // name showing. Classes are set by hand because a re-render here would
    // replace the node being dragged; the selection is committed on drop.
    activeHoverArmed = false;
    for (const other of root.querySelectorAll('.menu-button--active')) {
      other.classList.remove('menu-button--active', 'menu-button--hover-armed');
    }
    node.classList.remove('menu-button--hover-armed');
    node.classList.add('menu-button--active');

    // By the time this runs the snapshot has been taken, so the button left
    // behind in its old position can drop the active look without changing what
    // is being dragged. No button in the list shows as active mid-drag.
    setTimeout(() => {
      node.classList.remove('menu-button--active');
      node.classList.add('menu-button--dragging');
    }, 0);
  });

  node.addEventListener('dragover', (event) => {
    // Exercises or complexes carried over a category open it. The drop itself
    // is the document's (onDocumentDragOver / onDocumentDrop): the button is
    // just one more place on the page that means "at the end".
    if (carriesAcross()) {
      if (category.id !== getState().ui.activeCategory) switchCategoryMidDrag(category.id);
      return;
    }
    if (!draggingCategoryId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';

    // Horizontal list, so the midpoint that matters is the left/right one.
    const box = node.getBoundingClientRect();
    const after = event.clientX > box.left + box.width / 2;
    categoryDropTarget = index + (after ? 1 : 0);

    clearCategoryDropMarkers();
    node.classList.add(after ? 'menu-button--drop-after' : 'menu-button--drop-before');
  });

  // Fires on the drop target, so the dragged category is the tracked one, not
  // this handler's own.
  node.addEventListener('drop', (event) => {
    event.preventDefault();
    const id = draggingCategoryId;
    const target = categoryDropTarget;

    clearCategoryDropMarkers();
    draggingCategoryId = null;
    categoryDropTarget = null;
    if (!id) return;

    if (target !== null) reorderCategories(id, target);
    commitDragSelection(id);
  });

  // Fires on the source. Reordering on drop re-renders and may take this node
  // with it, so the selection is committed in both places - whichever runs
  // first wins and the other is a no-op.
  node.addEventListener('dragend', () => {
    clearCategoryDropMarkers();
    node.classList.remove('menu-button--dragging');
    draggingCategoryId = null;
    categoryDropTarget = null;
    commitDragSelection(category.id);
  });

  return node;
}

// A drag selects the category it moved. Kept separate from activateCategory
// because the hover state was already disarmed at dragstart and must stay so:
// the close button should not reappear under the cursor that just dropped.
function commitDragSelection(id) {
  const state = getState();
  if (!state.categories[id] || state.ui.activeCategory === id) return;

  clearSelection();
  setActiveCategory(id);
  scrollToToday();
}

function activateCategory(id) {
  // Only a real switch disarms the hover state - and only a real switch
  // re-aims the lists at today; clicking the open category leaves them be.
  const switching = id !== getState().ui.activeCategory;
  if (switching) activeHoverArmed = false;
  clearSelection();
  setActiveCategory(id);
  if (switching) scrollToToday();
}

function clearCategoryDropMarkers() {
  if (!root) return;
  for (const node of root.querySelectorAll('.menu-button')) {
    node.classList.remove('menu-button--drop-before', 'menu-button--drop-after');
  }
}

function renderCategoryNameInput(category) {
  const input = el('input', {
    class: 'menu-button__input',
    type: 'text',
    value: category.name,
    spellcheck: 'false',
  });

  let settled = false;

  function finish(save) {
    if (settled) return;
    settled = true;
    editingCategoryId = null;

    // renameCategory re-renders on success; otherwise render to leave the
    // editing state behind.
    const renamed = save && renameCategory(category.id, input.value);
    if (!renamed) render();
  }

  input.addEventListener('keydown', (event) => {
    // Keep Enter, Esc, Delete and Ctrl+D from reaching the page shortcuts.
    event.stopPropagation();

    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false); // cancel: the old name stays
    }
  });

  // Clicking anywhere outside the button commits, same as Enter.
  input.addEventListener('blur', () => finish(true));

  return input;
}

function renderViewOptions(state) {
  const indicatorButton = el(
    'button',
    {
      class: 'icon-button' + (state.ui.showIndicators ? ' icon-button--active' : ''),
      type: 'button',
      title: 'Показывать индикаторы',
      onClick: () => setUiFlag('showIndicators', !state.ui.showIndicators),
    },
    el(
      'span',
      { class: 'indicator-swatch' },
      el('span', { class: 'indicator-swatch__cell', style: { background: 'var(--hard)' } }),
      el('span', { class: 'indicator-swatch__cell', style: { background: 'var(--avr)' } }),
      el('span', { class: 'indicator-swatch__cell', style: { background: 'var(--easy)' } })
    )
  );

  const favoritesButton = el(
    'button',
    {
      class: 'icon-button' + (state.ui.showFavorites ? ' icon-button--active' : ''),
      type: 'button',
      title: 'Показывать избранное',
      onClick: () => setUiFlag('showFavorites', !state.ui.showFavorites),
    },
    el('img', {
      class: 'icon-button__icon',
      src: state.ui.showFavorites
        ? 'assets/icons/star-btn-active.svg'
        : 'assets/icons/star-btn.svg',
      alt: '',
    })
  );

  return el(
    'div',
    { class: 'view-options' },
    indicatorButton,
    favoritesButton,
    renderCheckbox('только включённые комплексы', state.ui.onlyEnabledComplexes, (checked) =>
      setUiFlag('onlyEnabledComplexes', checked)
    ),
    renderCheckbox('только избранные', state.ui.favoritesOnly, (checked) =>
      setUiFlag('favoritesOnly', checked)
    )
  );
}

function renderCheckbox(label, checked, onChange) {
  const input = el('input', { class: 'checkbox__input', type: 'checkbox', checked });
  input.addEventListener('change', () => onChange(input.checked));

  return el(
    'label',
    { class: 'checkbox-line checkbox-line--inline' },
    input,
    el('span', { class: 'checkbox' }),
    el('span', { class: 'checkbox-line__label', text: label })
  );
}

function renderMain(state, category) {
  return el(
    'div',
    { class: 'main' },
    renderScheduleColumn(state, category),
    renderExerciseColumn(state, category)
  );
}

// --- what the two view_options checkboxes leave on screen -------------------
//
// Both checkboxes only ever HIDE. Nothing is deleted, positions do not move,
// and the schedule is still worked out over every complex in the category - so
// filtering can never renumber a date. Everything downstream of these three
// helpers works in "visible" positions, which fullExerciseIndex / fullItemIndex
// / fullComplexIndex map back to real ones before the store sees them.

function visibleExercises(state, category) {
  if (!state.ui.favoritesOnly) return category.exercises;
  return category.exercises.filter((exercise) => exercise.favorite);
}

function visibleItems(state, category, complex) {
  if (!state.ui.favoritesOnly) return complex.items;
  const favorites = new Set(
    category.exercises.filter((exercise) => exercise.favorite).map((exercise) => exercise.id)
  );
  return complex.items.filter((item) => favorites.has(item.exerciseId));
}

function visibleComplexes(state, category) {
  let complexes = category.complexes || [];
  if (state.ui.onlyEnabledComplexes) {
    complexes = complexes.filter((complex) => complex.enabled);
  }
  if (state.ui.favoritesOnly) {
    // A complex with nothing left to show would render as a bare date.
    complexes = complexes.filter((complex) => visibleItems(state, category, complex).length > 0);
  }
  return complexes;
}

// A position among the exercises on screen -> the same position in the whole
// list. Identical when no filter is on.
function fullExerciseIndex(visibleIndex) {
  const category = activeCategory();
  if (!category) return 0;

  const visible = visibleExercises(getState(), category);
  if (visibleIndex >= visible.length) return category.exercises.length;
  return category.exercises.indexOf(visible[visibleIndex]);
}

function fullItemIndex(complexId, visibleIndex) {
  const category = activeCategory();
  if (!category) return 0;

  const complex = category.complexes.find((c) => c.id === complexId);
  if (!complex) return 0;

  const visible = visibleItems(getState(), category, complex);
  if (visibleIndex >= visible.length) return complex.items.length;
  return complex.items.indexOf(visible[visibleIndex]);
}

function renderScheduleColumn(state, category) {
  const schedule = buildSchedule(category);

  const toggle = el('input', {
    class: 'switch__input',
    type: 'checkbox',
    checked: category.scheduleEnabled,
  });
  toggle.addEventListener('change', () => setCategoryField('scheduleEnabled', toggle.checked));

  // Both fields commit on blur and refuse anything the schedule cannot use -
  // see js/toolbar-inputs.js.
  const dateInput = createDateInput(category.scheduleStartDate, (value) =>
    setCategoryField('scheduleStartDate', value)
  );
  const intervalInput = createIntervalInput(category.intervalDays, (value) =>
    setCategoryField('intervalDays', value)
  );

  const week = isWeekMode(category);

  return el(
    'div',
    { class: 'column column--schedule' },
    el(
      'div',
      { class: 'schedule-toolbar' },
      el('label', { class: 'switch' }, toggle, el('span', { class: 'switch__track' })),
      el('span', { class: 'toolbar-label', text: 'Расписание с' }),
      dateInput,
      renderScheduleModeSelector(week),
      // One group, so that when the column is too narrow for the row the
      // whole of it wraps below the selector rather than splitting.
      // No end date in either mode: the rotation starts again from the first
      // complex.
      el(
        'div',
        { class: 'schedule-toolbar__mode' },
        week ? renderWeekDays(category) : renderIntervalFields(category, intervalInput)
      )
    ),
    renderComplexList(state, category, schedule)
  );
}

// «по дням недели» / «с интервалом». Dressed as Category_list - the same shell
// and the same white-when-active buttons - but these two are fixed: nothing
// renames, closes or drags them. So they are NOT .menu-button: the page and
// the suites address every .menu-button as a category, and these are not.
const SCHEDULE_MODES = [
  { mode: 'week', label: 'по дням недели' },
  { mode: 'interval', label: 'с интервалом' },
];

function renderScheduleModeSelector(week) {
  return el(
    'div',
    { class: 'schedule-mode', role: 'group', 'aria-label': 'Как строить расписание' },
    SCHEDULE_MODES.map(({ mode, label }) => {
      const active = (mode === 'week') === week;
      return el(
        'button',
        {
          class: 'schedule-mode__button' + (active ? ' schedule-mode__button--active' : ''),
          type: 'button',
          'data-mode': mode,
          'aria-pressed': active ? 'true' : 'false',
          onClick: () => { if (!active) setCategoryField('scheduleMode', mode); },
        },
        el('span', { class: 'schedule-mode__label', text: label })
      );
    })
  );
}

// [N] день / дня / дней, and whether weekends count.
function renderIntervalFields(category, intervalInput) {
  const days = parseInterval(category.intervalDays);
  return [
    intervalInput,
    el('span', { class: 'toolbar-label', text: plural(days, 'день', 'дня', 'дней') }),
    // Unchecked unless the category says so: weekends are left out.
    renderCheckbox('включая выходные', category.includeWeekends === true, (checked) =>
      setCategoryField('includeWeekends', checked)
    ),
  ];
}

// Monday first, as a Russian week reads; the numbers are Date#getDay()'s.
const WEEK_DAYS = [
  { day: 1, label: 'Пн' },
  { day: 2, label: 'Вт' },
  { day: 3, label: 'Ср' },
  { day: 4, label: 'Чт' },
  { day: 5, label: 'Пт' },
  { day: 6, label: 'Сб' },
  { day: 0, label: 'Вс' },
];

function renderWeekDays(category) {
  const ticked = weekDaySet(category);
  return WEEK_DAYS.map(({ day, label }) =>
    renderCheckbox(label, ticked.has(day), (checked) => {
      const next = new Set(weekDaySet(category));
      if (checked) next.add(day);
      else next.delete(day);
      // Stored in week order, so the saved file reads the way the row does.
      setCategoryField('weekDays', WEEK_DAYS.map((d) => d.day).filter((d) => next.has(d)));
    })
  );
}

function renderComplexList(state, category, schedule) {
  const visible = visibleComplexes(state, category);
  // With nothing scheduled there is nothing for the pointer to point at, and a
  // lone blue rule under the toolbar reads as a glitch rather than as today.
  const pointerAt = visible.length
    ? pointerIndex(visible, schedule.dates, startOfDay())
    : -1;

  const children = [];
  // Item ids are numbered across the whole list, not per complex, so a
  // shift-range can run from one complex into the next.
  let flatItem = 0;

  visible.forEach((complex, index) => {
    if (index === pointerAt) children.push(renderDatePointer({ onDrop: onDatePointerDrop }));
    children.push(renderComplex(state, category, complex, index, schedule.dates.get(complex.id), flatItem));
    flatItem += visibleItems(state, category, complex).length;
  });
  if (pointerAt >= visible.length && visible.length) {
    children.push(renderDatePointer({ onDrop: onDatePointerDrop }));
  }

  const list = el('div', { class: 'complex-list' }, children);
  list.addEventListener('dragover', onComplexListDragOver);
  list.addEventListener('drop', onComplexListDrop);
  return list;
}

// The Date_pointer dropped on a boundary between complexes (an index among the
// complexes on screen): the complex after it becomes today's. That is just
// another way of setting the start date, so it goes through the same field the
// toolbar's date input writes and the schedule recomputes from it as usual.
function onDatePointerDrop(boundary) {
  const category = activeCategory();
  if (!category) return;

  const start = startDateForPointer(category, fullComplexIndex(boundary));
  if (start !== category.scheduleStartDate) setCategoryField('scheduleStartDate', start);
}

function renderComplex(state, category, complex, index, date, firstItemIndex) {
  const byId = new Map(category.exercises.map((exercise) => [exercise.id, exercise]));

  const rows = visibleItems(state, category, complex).map((item, itemIndex) => {
    const exercise = byId.get(item.exerciseId);
    if (!exercise) return null; // the store prunes these; belt and braces
    return renderExerciseRow(state, exercise, {
      scope: 'item',
      key: item.id,
      index: firstItemIndex + itemIndex,
      complexId: complex.id,
      itemIndex,
    });
  });

  const node = el(
    'div',
    {
      class:
        'complex' +
        (isSelected('complex', complex.id) ? ' complex--selected' : '') +
        (complex.enabled ? '' : ' complex--off'),
      dataset: { id: complex.id },
    },
    renderComplexSide(complex, index, date),
    el('div', { class: 'complex__items' }, rows)
  );

  // Set up here rather than in renderComplexSide, which has no handle on the
  // block the drag image is snapshotted from.
  const side = node.querySelector('.complex__side');
  side.addEventListener('dragstart', (event) => {
    drag = {
      kind: 'complex',
      ids: draggedKeys('complex', complex.id),
      from: getState().ui.activeCategory,
      source: side,
    };
    event.dataTransfer.setData('text/plain', drag.ids.join(','));
    // Moved within its own list, COPIED into another category - and a
    // dropEffect outside effectAllowed is refused without a word (gotcha 14).
    event.dataTransfer.effectAllowed = 'copyMove';

    // Only the side block is draggable - the exercise rows to its right have to
    // stay draggable in their own right - but what travels with the cursor
    // should still be the whole complex.
    if (event.dataTransfer.setDragImage) {
      const box = node.getBoundingClientRect();
      event.dataTransfer.setDragImage(node, event.clientX - box.left, event.clientY - box.top);
    }
    markDragging('.complex', 'complex--dragging', drag.ids);
  });
  side.addEventListener('dragend', endDrag);

  return node;
}

function renderComplexSide(complex, index, date) {
  const toggle = el('input', {
    class: 'switch__input',
    type: 'checkbox',
    checked: complex.enabled,
  });
  toggle.addEventListener('change', () => setComplexEnabled(complex.id, toggle.checked));

  const switchLabel = el(
    'label',
    {
      class: 'switch switch--complex',
      title: 'Включить комплекс в расписание',
      // Flipping the switch must not also select the complex behind it.
      onClick: (event) => event.stopPropagation(),
      onDragstart: (event) => event.preventDefault(),
    },
    toggle,
    el('span', { class: 'switch__track' })
  );

  return el(
    'div',
    {
      class: 'complex__side',
      draggable: 'true',
      onClick: (event) => selectAt(event, 'complex', index),
    },
    // A complex out of the schedule has no date to show.
    el('span', { class: 'complex__date', text: date ? formatDate(date) : '—' }),
    switchLabel
  );
}

function renderExerciseColumn(state, category) {
  const list = el(
    'div',
    { class: 'exercise-list' },
    visibleExercises(state, category).map((exercise, index) =>
      renderExerciseRow(state, exercise, { scope: 'library', key: exercise.id, index })
    )
  );

  // Dropping below the last row appends.
  list.addEventListener('dragover', (event) => {
    if (event.target === list && drag && drag.kind === 'library') {
      event.preventDefault();
      // Must agree with effectAllowed, or the drop is silently refused.
      event.dataTransfer.dropEffect = isForeign() ? 'copy' : 'move';
      rowDropTarget = visibleExercises(state, category).length;
      clearDropMarkers();
      updateAutoScroll('.exercise-list', event.clientY);
    }
  });
  list.addEventListener('drop', (event) => {
    if (event.target === list) onLibraryDrop(event);
  });

  // The pointer reaching this list ends the borrowed highlight. Leaving counts
  // too: it must not come back behind a pointer that has already been here.
  //
  // Both are ignored while hover is parked, and that is not an optimisation:
  // every render replaces this node, and Chrome then fires mouseenter on the
  // NEW one under a pointer that has not moved - so a keyboard move with the
  // pointer resting over this list would throw the highlight away the instant
  // it was set. While the park is on, nothing here counts as the pointer
  // arriving anywhere. Once it is lifted the pointer is inside the list and no
  // mouseenter will fire, so the highlight is left standing and it is CSS that
  // hides it - see the note on .exercise-list:hover in the stylesheet.
  list.addEventListener('mouseenter', onLibraryPointerCross);
  list.addEventListener('mouseleave', onLibraryPointerCross);

  return el(
    'div',
    { class: 'column column--exercise' },
    el(
      'div',
      { class: 'exercise-toolbar' },
      el('span', { class: 'toolbar-label', text: 'Упражнения' }),
      renderAddButton('Добавить')
    ),
    list
  );
}

function renderAddButton(label) {
  return el(
    'button',
    { class: 'main-button', type: 'button', onClick: startAddExercise },
    el('img', { class: 'main-button__icon', src: 'assets/icons/plus.svg', alt: '' }),
    el('span', { text: label })
  );
}

// The same row in both lists, per the spec - only what a click selects and what
// a drag carries differ, and both come out of `context.scope`.
// The block itself is shared with the calendar (js/exercise-row.js); this adds
// what only the schedule page does with it - selection and dragging.
function renderExerciseRow(state, exercise, context) {
  return renderRow(exercise, {
    selected: isSelected(context.scope, context.key),
    // Only ever a library row: it is the block SELECTED in a complex that
    // points at it.
    linked: context.scope === 'library' && linkedExerciseId === context.key,
    showIndicators: state.ui.showIndicators,
    showFavorites: state.ui.showFavorites,
    onToggleFavorite: (target) => toggleFavorite(target.id),
    dataset:
      context.scope === 'library'
        ? { id: context.key }
        // The complex list's drop handler reads both of these off the row it is
        // over, to work out which complex and which slot in it.
        : { id: context.key, complexId: context.complexId, itemIndex: String(context.itemIndex) },
    onClick: (event) => selectAt(event, context.scope, context.index),
    onDblclick: () => startEditExercise(exercise),
    onDragstart: (event, row) => onRowDragStart(event, context, row),
    onDragend: endDrag,
    // Rows inside a complex leave dragover and drop to the list, which needs
    // the whole geometry to tell "into this complex" from "between two of them".
    onDragover:
      context.scope === 'library'
        ? (event, row) => onLibraryRowDragOver(event, context.index, row)
        : null,
    onDrop: context.scope === 'library' ? onLibraryDrop : null,
  });
}
