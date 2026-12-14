// Schedule_toolbar in real Chrome: the masked start-date field, the guarded
// interval field, the category switch, and the "только избранные" filter.
//
// The two fields are keyboard machines - overwrite-in-place, per-slot digit
// ranges, commit on blur - so they are driven with real key events. jsdom has
// no selection model worth the name, which is why this lives here.

import puppeteer from 'puppeteer-core';

import { OUT, harness, findChrome } from '../helpers/env.mjs';

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-gpu', '--no-sandbox'],
});

let failures = 0;
const lines = [];
const check = (n, ok, d) => {
  if (ok) lines.push('  PASS  ' + n);
  else { failures += 1; lines.push('  FAIL  ' + n + (d !== undefined ? '  -> ' + d : '')); }
};

const page = await browser.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

await page.setViewport({ width: 1500, height: 800, deviceScaleFactor: 2 });
await page.goto(harness('seed=exercises&today=09-01'), { waitUntil: 'domcontentloaded' });
await page.goto(harness('seed=exercises&complexes=2,1,1&today=09-01'), { waitUntil: 'networkidle2' });
await page.waitForSelector('.complex');
await new Promise((r) => setTimeout(r, 700));

const dateValue = () => page.$eval('.input--date', (n) => n.value);
const intervalValue = () => page.$eval('.input--interval', (n) => n.value);
const stored = () => page.evaluate(async () => {
  const store = await import('/js/store.js');
  const c = store.activeCategory();
  return { start: c.scheduleStartDate, interval: c.intervalDays, enabled: c.scheduleEnabled };
});
const selection = () => page.$eval('.input--date', (n) => [n.selectionStart, n.selectionEnd]);
const blurAll = () => page.evaluate(() => document.activeElement.blur());

const shot = async (name, selector) => {
  const clip = await page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(r.left) - 4), y: Math.max(0, Math.round(r.top) - 4),
      width: Math.round(r.width) + 8, height: Math.round(r.height) + 8,
    };
  }, selector);
  await page.screenshot({ path: OUT + '/' + name + '.png', clip });
};

// ---------- 1. the start date field ----------

check('1: it reads as a day and a three-letter month', (await dateValue()) === '3 сен',
  await dateValue());
await shot('toolbar-idle', '.schedule-toolbar');

await page.click('.input--date');
await new Promise((r) => setTimeout(r, 120));
check('1: clicking switches it to the numeric form', (await dateValue()) === '03.09',
  await dateValue());
check('1: and selects all of it',
  (await selection()).join(',') === '0,5', (await selection()).join(','));
await shot('toolbar-editing', '.schedule-toolbar');

// "21.10" is typed as "2110" - the dot is furniture and is stepped over.
await page.keyboard.type('2110');
check('1: four digits fill the mask, the dot untouched', (await dateValue()) === '21.10',
  await dateValue());

await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('1: Enter commits and shows the month name again', (await dateValue()) === '21 окт',
  await dateValue());
// The field SHOWS the month name but the store holds ISO - a display string
// carries no year, so storing one moved every schedule on 1 January.
check('1: AND THE STORE HAS IT AS ISO, not as the displayed string',
  (await stored()).start.endsWith('-10-21'), (await stored()).start);
check('1: the schedule follows',
  (await page.$$eval('.complex__date', (n) => n.map((d) => d.textContent))).join(',')
    === '21 окт,22 окт,23 окт',
  await page.$$eval('.complex__date', (n) => n.map((d) => d.textContent)));

// Per-slot digit ranges: day 0-3 then 0-9, month 0-1 then 0-9.
await page.click('.input--date');
await page.keyboard.type('9');            // > 3, refused at the first day slot
check('1: the first day digit refuses anything above 3', (await dateValue()) === '21.10',
  await dateValue());
await page.keyboard.type('3');
await page.keyboard.type('1');
await page.keyboard.type('5');            // > 1, refused at the first month slot
check('1: the first month digit refuses anything above 1', (await dateValue()) === '31.10',
  await dateValue());
await page.keyboard.type('1');
await page.keyboard.type('2');
check('1: the remaining slots take any digit', (await dateValue()) === '31.12',
  await dateValue());
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('1: 31 дек committed', (await dateValue()) === '31 дек', await dateValue());

// Letters and punctuation never reach the value.
await page.click('.input--date');
await page.keyboard.type('ab-/');
check('1: non-digits are ignored outright', (await dateValue()) === '31.12', await dateValue());

// A date the calendar does not have puts the last good one back.
await page.keyboard.type('3102');         // 31 февраля
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('1: AN IMPOSSIBLE DATE REVERTS to the last good one',
  (await dateValue()) === '31 дек', await dateValue());
check('1: and the store was not touched',
  (await stored()).start.endsWith('-12-31'), (await stored()).start);

// Escape abandons the edit.
await page.click('.input--date');
await page.keyboard.type('0101');
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 200));
check('1: Escape abandons the edit', (await dateValue()) === '31 дек', await dateValue());

// Back to something the rest of the suite can read.
await page.click('.input--date');
await page.keyboard.type('0309');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('1: reset to 3 сен', (await dateValue()) === '3 сен', await dateValue());

// Editing the date must survive a live selection - the click that focuses the
// field used to re-render the page and tear the field out from under it.
await page.click('.complex .exercise-row');
await new Promise((r) => setTimeout(r, 150));
check('1: a block is selected', (await page.$$('.exercise-row--selected')).length === 1);
await page.click('.input--date');
await page.keyboard.type('0410');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('1: THE FIELD STILL WORKS WITH A SELECTION LIVE', (await dateValue()) === '4 окт',
  await dateValue());
await page.click('.input--date');
await page.keyboard.type('0309');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));

// ---------- 2. the interval field ----------

check('2: it starts at 1', (await intervalValue()) === '1', await intervalValue());

await page.click('.input--interval');
await page.keyboard.type('3');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('2: a plain number commits', (await intervalValue()) === '3', await intervalValue());
check('2: the store has it as a number', (await stored()).interval === 3, (await stored()).interval);
check('2: and the dates step by it',
  (await page.$$eval('.complex__date', (n) => n.map((d) => d.textContent))).join(',')
    === '3 сен,6 сен,9 сен',
  await page.$$eval('.complex__date', (n) => n.map((d) => d.textContent)));

// Focusing selects the value; letters are refused outright, so the selection
// survives them and the value is untouched.
await page.click('.input--interval');
await page.keyboard.type('abc');
check('2: letters never reach it', (await intervalValue()) === '3', await intervalValue());

await page.keyboard.press('Backspace');
check('2: it can still be emptied', (await intervalValue()) === '', await intervalValue());
await blurAll();
await new Promise((r) => setTimeout(r, 200));
check('2: an empty value reverts', (await intervalValue()) === '3', await intervalValue());

// The example from the spec: four digits the schedule cannot step by.
await page.click('.input--interval');
await page.keyboard.type('0542');
await blurAll();
await new Promise((r) => setTimeout(r, 200));
check('2: "0542" REVERTS TO THE LAST GOOD VALUE', (await intervalValue()) === '3',
  await intervalValue());
check('2: the store kept the old interval', (await stored()).interval === 3,
  (await stored()).interval);

await page.click('.input--interval');
await page.keyboard.type('0');
await blurAll();
await new Promise((r) => setTimeout(r, 200));
check('2: zero reverts too - the schedule cannot step by it',
  (await intervalValue()) === '3', await intervalValue());

await page.click('.input--interval');
await page.keyboard.type('1');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));

// ---------- 3. the category switch ----------

const menuOpacity = () => page.$$eval('.menu-button', (nodes) =>
  nodes.map((n) => getComputedStyle(n.querySelector('.menu-button__label')).opacity));

check('3: every category reads at full strength to begin with',
  (await menuOpacity()).every((o) => o === '1'), (await menuOpacity()).join(','));

await page.evaluate(() => {
  const input = document.querySelector('.schedule-toolbar .switch__input');
  input.checked = false;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});
await new Promise((r) => setTimeout(r, 200));

check('3: switching the category off is stored', (await stored()).enabled === false);
const opacities = await menuOpacity();
check('3: ITS MENU BUTTON FADES TO 50%', opacities[0] === '0.5', opacities.join(','));
check('3: the other categories are untouched',
  opacities.slice(1).every((o) => o === '1'), opacities.join(','));
await shot('toolbar-category-off', '.categories');

await page.evaluate(() => {
  const input = document.querySelector('.schedule-toolbar .switch__input');
  input.checked = true;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});
await new Promise((r) => setTimeout(r, 200));
check('3: switching it back restores the name',
  (await menuOpacity())[0] === '1', (await menuOpacity())[0]);

// ---------- 4. "только избранные" ----------

// Star the first and third exercises. They are one apiece in complexes 0 and 1.
await page.evaluate(async () => {
  const store = await import('/js/store.js');
  const ids = store.activeCategory().exercises.map((e) => e.id);
  store.toggleFavorite(ids[0]);
  store.toggleFavorite(ids[2]);
});
await new Promise((r) => setTimeout(r, 200));

const counts = () => page.evaluate(() => ({
  library: document.querySelectorAll('.column--exercise .exercise-row').length,
  complexes: document.querySelectorAll('.complex').length,
  rows: document.querySelectorAll('.complex .exercise-row').length,
  dates: [...document.querySelectorAll('.complex__date')].map((n) => n.textContent),
}));

const before = await counts();
check('4: four exercises and three complexes before filtering',
  before.library === 4 && before.complexes === 3 && before.rows === 4,
  JSON.stringify(before));

const setFavoritesOnly = (on) => page.evaluate((value) => {
  const label = [...document.querySelectorAll('.checkbox-line')]
    .find((l) => l.textContent.includes('только избранные'));
  const input = label.querySelector('.checkbox__input');
  input.checked = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}, on);

await setFavoritesOnly(true);
await new Promise((r) => setTimeout(r, 200));
const filtered = await counts();

check('4: THE LIBRARY SHOWS ONLY THE FAVOURITES',
  filtered.library === 2, filtered.library);
check('4: so do the complexes', filtered.rows === 2, filtered.rows);
check('4: a complex with nothing left to show is hidden',
  filtered.complexes === 2, filtered.complexes);
check('4: the dates did NOT renumber - filtering only hides',
  filtered.dates.join(',') === before.dates.filter((_, i) => i !== 2).join(','),
  filtered.dates.join(',') + ' from ' + before.dates.join(','));
await shot('toolbar-favorites-only', '.main');

// Nothing was deleted.
const stillThere = await page.evaluate(async () => {
  const store = await import('/js/store.js');
  const c = store.activeCategory();
  return { exercises: c.exercises.length, complexes: c.complexes.length };
});
check('4: nothing was deleted',
  stillThere.exercises === 4 && stillThere.complexes === 3, JSON.stringify(stillThere));

await setFavoritesOnly(false);
await new Promise((r) => setTimeout(r, 200));
const restored = await counts();
check('4: unticking brings everything back',
  restored.library === 4 && restored.complexes === 3 && restored.rows === 4,
  JSON.stringify(restored));

// ---------- 5. "включая выходные" ----------
//
// &weekends=off is the app's own default; the rest of this suite runs with
// weekends included so its dates are plain calendar days. 3 сен is a Thursday.

await page.goto(harness('seed=exercises&complexes=2,1,1&weekends=off&extras&today=09-01'), { waitUntil: 'networkidle2' });
await page.waitForSelector('.complex');
await new Promise((r) => setTimeout(r, 400));

const weekends = () => page.evaluate(() => {
  const bar = document.querySelector('.schedule-toolbar');
  const line = Array.from(bar.querySelectorAll('.checkbox-line'))
    .find((l) => l.textContent.includes('включая выходные'));
  const box = line && line.querySelector('.checkbox').getBoundingClientRect();
  const viewBox = document.querySelector('.view-options .checkbox').getBoundingClientRect();
  const style = line && getComputedStyle(line.querySelector('.checkbox'));
  const viewStyle = getComputedStyle(document.querySelector('.view-options .checkbox'));
  const barRect = bar.getBoundingClientRect();
  return {
    found: !!line,
    inline: !!line && line.classList.contains('checkbox-line--inline'),
    checked: !!line && line.querySelector('.checkbox__input').checked,
    text: bar.innerText.replace(/\s+/g, ' ').trim(),
    sameBox: !!box && box.width === viewBox.width && box.height === viewBox.height
      && style.backgroundColor === viewStyle.backgroundColor
      && style.borderTopColor === viewStyle.borderTopColor,
    centred: !!box && Math.abs((box.top + box.height / 2) - (barRect.top + barRect.height / 2)) <= 1,
    dates: Array.from(document.querySelectorAll('.complex__date')).map((d) => d.textContent),
  };
});

let wk = await weekends();
check('5: the checkbox is in the toolbar', wk.found);
check('5: styled like the view_options checkboxes', wk.inline && wk.sameBox, JSON.stringify(wk));
check('5: centred in the toolbar row', wk.centred);
// The selector carries «с интервалом» now, and there is no end date: the
// rotation starts again from the first complex.
check('5: the toolbar reads in the agreed order, with no end date',
  wk.text === 'Расписание с по дням недели с интервалом день включая выходные', wk.text);
check('5: unchecked by default', wk.checked === false);
check('5: and the schedule skips the weekend', wk.dates.join(',') === '3 сен,4 сен,7 сен',
  wk.dates.join(','));
await shot('toolbar-weekends-off', '.schedule-toolbar');

await page.click('.schedule-toolbar .checkbox-line');
await new Promise((r) => setTimeout(r, 200));
wk = await weekends();
check('5: ticking it includes weekends', wk.checked === true);
check('5: the dates become consecutive', wk.dates.join(',') === '3 сен,4 сен,5 сен',
  wk.dates.join(','));
check('5: and still no end date', !/ по \d/.test(wk.text), wk.text);
check('5: the store has it',
  await page.evaluate(async () => (await import('/js/store.js')).activeCategory().includeWeekends === true));
await shot('toolbar-weekends-on', '.schedule-toolbar');

// ---------- 6. «по дням недели» / «с интервалом» ----------
//
// A new category's own default: by the days of the week, Monday to Friday.
// Pinned to 1 сен 2026's year, so the default 3 сен start is still ahead.

await page.goto(harness('seed=exercises&complexes=1,1,1,1&mode=week&today=09-01'), { waitUntil: 'networkidle2' });
await page.waitForSelector('.complex');
await new Promise((r) => setTimeout(r, 300));

const bar = () => page.evaluate(() => {
  const t = document.querySelector('.schedule-toolbar');
  const r = (n) => n && n.getBoundingClientRect();
  const sel = t.querySelector('.schedule-mode');
  const date = t.querySelector('.input--date');
  return {
    order: [...t.children].map((n) => n.className.split(' ')[0] || n.tagName),
    afterDate: !!date && date.nextElementSibling === sel,
    modes: [...t.querySelectorAll('.schedule-mode__button')].map((b) => b.textContent),
    active: [...t.querySelectorAll('.schedule-mode__button--active')].map((b) => b.textContent),
    days: [...t.querySelectorAll('.schedule-toolbar__mode .checkbox-line')].map((l) =>
      l.textContent + (l.querySelector('input').checked ? '+' : '-')),
    interval: !!t.querySelector('.input--interval'),
    unit: (t.querySelector('.input--interval + .toolbar-label') || {}).textContent,
    selH: r(sel).height,
    selTop: r(sel).top,
    btnH: r(t.querySelector('.schedule-mode__button')).height,
    modeTop: r(t.querySelector('.schedule-toolbar__mode')).top,
    barH: r(t).height,
    shell: getComputedStyle(sel).backgroundColor + ' ' + getComputedStyle(sel).borderTopColor
      + ' ' + getComputedStyle(sel).borderTopLeftRadius,
    activeLook: (() => {
      const a = t.querySelector('.schedule-mode__button--active');
      return a ? getComputedStyle(a).backgroundColor + ' ' + getComputedStyle(a).color : '';
    })(),
    categoryShell: (() => {
      const c = document.querySelector('.header .category-list');
      return getComputedStyle(c).backgroundColor + ' ' + getComputedStyle(c).borderTopColor
        + ' ' + getComputedStyle(c).borderTopLeftRadius;
    })(),
    dates: [...document.querySelectorAll('.complex__date')].map((d) => d.textContent),
  };
});

let b6 = await bar();
check('6: THE SELECTOR COMES RIGHT AFTER THE DATE FIELD', b6.afterDate, b6.order.join(','));
check('6: with its two options', b6.modes.join('|') === 'по дням недели|с интервалом', b6.modes.join('|'));
check('6: A NEW CATEGORY IS BY THE DAYS OF THE WEEK', b6.active.join() === 'по дням недели', b6.active.join());
check('6: SEVEN DAYS, MONDAY TO FRIDAY TICKED',
  b6.days.join(',') === 'Пн+,Вт+,Ср+,Чт+,Пт+,Сб-,Вс-', b6.days.join(','));
check('6: and no interval field in this mode', !b6.interval);
check('6: it wears Category_list\'s shell', b6.shell === b6.categoryShell, b6.shell + ' vs ' + b6.categoryShell);
check('6: and its white-when-active button', b6.activeLook === 'rgb(255, 255, 255) rgb(0, 0, 0)', b6.activeLook);
check('6: 24px over all, buttons 22px inside its border', b6.selH === 24 && b6.btnH === 22,
  b6.selH + '/' + b6.btnH);
check('6: ONE 24px ROW at this width', b6.barH === 24 && b6.modeTop === b6.selTop, JSON.stringify(b6));
// 3 сен 2026 is a Thursday: Thu, Fri, then Mon, Tue.
check('6: the complexes land on the ticked days', b6.dates.join(',') === '3 сен,4 сен,7 сен,8 сен',
  b6.dates.join(','));
check('6: the mode buttons are not category buttons',
  (await page.$$('.schedule-toolbar .menu-button')).length === 0);
await shot('toolbar-week', '.schedule-toolbar');

// Unticking Thursday moves the schedule off it.
const dayBox = (label) => page.evaluateHandle((label) => [...document.querySelectorAll('.schedule-toolbar__mode .checkbox-line')]
  .find((l) => l.textContent === label), label);
await (await dayBox('Чт')).click();
await new Promise((r) => setTimeout(r, 200));
b6 = await bar();
check('6: UNTICKING A DAY TAKES IT OUT OF THE SCHEDULE',
  b6.days[3] === 'Чт-' && b6.dates.join(',') === '4 сен,7 сен,8 сен,9 сен', b6.days.join(',') + ' / ' + b6.dates.join(','));
check('6: the store has the ticked days in week order',
  JSON.stringify(await page.evaluate(async () => (await import('/js/store.js')).activeCategory().weekDays)) === '[1,2,3,5]');
await (await dayBox('Чт')).click();
await new Promise((r) => setTimeout(r, 200));

// The other mode: the interval field, its unit, and the weekends checkbox
// (ticked: the harness includes weekends unless &weekends=off).
await page.click('.schedule-mode__button[data-mode="interval"]');
await new Promise((r) => setTimeout(r, 200));
b6 = await bar();
check('6: «с интервалом» becomes the active option', b6.active.join() === 'с интервалом', b6.active.join());
check('6: AND THE INTERVAL FIELD, ITS UNIT AND THE WEEKENDS CHECKBOX COME BACK',
  b6.interval && b6.unit === 'день' && b6.days.join(',') === 'включая выходные+', JSON.stringify(b6));
check('6: the store has the mode',
  await page.evaluate(async () => (await import('/js/store.js')).activeCategory().scheduleMode === 'interval'));
await shot('toolbar-interval', '.schedule-toolbar');

const unitFor = async (digits) => {
  await page.click('.input--interval');
  await page.keyboard.type(digits);
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 200));
  return (await bar()).unit;
};
const units = [];
for (const n of ['1', '2', '3', '4', '5', '11', '21', '22', '25']) units.push(n + ' ' + (await unitFor(n)));
check('6: THE UNIT AGREES WITH THE NUMBER',
  units.join(', ') === '1 день, 2 дня, 3 дня, 4 дня, 5 дней, 11 дней, 21 день, 22 дня, 25 дней', units.join(', '));
await unitFor('1');

// And back: the days are as they were left.
await page.click('.schedule-mode__button[data-mode="week"]');
await new Promise((r) => setTimeout(r, 200));
b6 = await bar();
check('6: switching back keeps the ticked days',
  b6.days.join(',') === 'Пн+,Вт+,Ср+,Чт+,Пт+,Сб-,Вс-' && b6.dates.join(',') === '3 сен,4 сен,7 сен,8 сен',
  b6.days.join(',') + ' / ' + b6.dates.join(','));

// Too narrow for one row: the days wrap below the selector, as one group.
await page.setViewport({ width: 960, height: 800, deviceScaleFactor: 2 });
await new Promise((r) => setTimeout(r, 200));
b6 = await bar();
check('6: NARROW, THE DAYS WRAP BELOW THE SELECTOR rather than overflowing',
  b6.modeTop >= b6.selTop + 24 && b6.days.length === 7, JSON.stringify({ sel: b6.selTop, mode: b6.modeTop }));
check('6: and nothing sticks out of the column',
  await page.evaluate(() => {
    const col = document.querySelector('.column--schedule').getBoundingClientRect();
    return [...document.querySelectorAll('.schedule-toolbar *')].every((n) => n.getBoundingClientRect().right <= col.right + 0.5);
  }));
await shot('toolbar-week-narrow', '.schedule-toolbar');
await page.setViewport({ width: 1500, height: 800, deviceScaleFactor: 2 });

check('no page errors', errs.length === 0, errs.join(' | '));

console.log(lines.join('\n'));
await browser.close();
process.exit(failures === 0 ? 0 : 1);
