// dialogs.js — small promise-based dialogs built on the modal.
// Each resolves with the user's answer, or null/false when dismissed.

import { openModal } from './modal.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Ask for one line of text. Resolves string (trimmed) or null.
export function promptModal({ title, label = 'Name', initial = '', submitLabel = 'Save' }) {
  return new Promise((resolve) => {
    const body = document.createElement('form');
    body.innerHTML = `
      <label for="dlg-input">${esc(label)}</label>
      <input id="dlg-input" type="text" value="${esc(initial)}" required
             style="margin-bottom:var(--space-4)" />
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end">
        <button type="button" class="btn-ghost" data-cancel>Cancel</button>
        <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
      </div>`;
    const close = openModal({ title, body, onClose: () => resolve(null) });
    const input = body.querySelector('#dlg-input');
    input.focus();
    input.select();
    body.querySelector('[data-cancel]').onclick = () => close();
    body.onsubmit = (e) => {
      e.preventDefault();
      const value = input.value.trim();
      if (!value) return;
      resolve(value);
      // Resolve BEFORE close so onClose's resolve(null) loses the race.
      close();
    };
  });
}

// Yes/no confirmation. Resolves true only on explicit confirm.
export function confirmModal({ title, bodyText, confirmLabel = 'Delete', danger = true }) {
  return new Promise((resolve) => {
    const body = document.createElement('div');
    body.innerHTML = `
      <p>${esc(bodyText)}</p>
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end">
        <button type="button" class="btn-ghost" data-cancel>Cancel</button>
        <button type="button" class="${danger ? 'btn-danger' : 'btn-primary'}" data-ok>${esc(confirmLabel)}</button>
      </div>`;
    const close = openModal({ title, body, onClose: () => resolve(false) });
    body.querySelector('[data-cancel]').onclick = () => close();
    body.querySelector('[data-ok]').onclick = () => {
      resolve(true);
      close();
    };
  });
}

// Pick one option from a list. options: [{ value, label, group? }].
// Resolves the chosen value (string) or null when dismissed.
// Pass `createLabel` to add a distinct "make a new one" button under the list
// (used by the deck-save class picker). Clicking it resolves { create: true };
// an empty list then shows just that button so a first class can be created.
export function selectModal({ title, label = 'Choose', options, submitLabel = 'Move', createLabel = null }) {
  return new Promise((resolve) => {
    const groups = new Map();
    for (const opt of options) {
      const g = opt.group ?? '';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(opt);
    }
    const optionsHtml = [...groups.entries()]
      .map(([group, opts]) => {
        const inner = opts
          .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
          .join('');
        return group ? `<optgroup label="${esc(group)}">${inner}</optgroup>` : inner;
      })
      .join('');

    const hasOptions = options.length > 0;
    const body = document.createElement('form');
    body.innerHTML = `
      ${hasOptions
        ? `<label for="dlg-select">${esc(label)}</label>
           <select id="dlg-select" style="margin-bottom:var(--space-3)">${optionsHtml}</select>`
        : createLabel
          ? `<p class="auth-sub">You don't have any classes yet — create your first one:</p>`
          : `<label for="dlg-select">${esc(label)}</label>
             <select id="dlg-select" style="margin-bottom:var(--space-3)">${optionsHtml}</select>`}
      ${createLabel
        ? `<button type="button" class="btn-ghost" data-create
                   style="width:100%;margin-bottom:var(--space-4)">${esc(createLabel)}</button>`
        : '<div style="margin-bottom:var(--space-1)"></div>'}
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end">
        <button type="button" class="btn-ghost" data-cancel>Cancel</button>
        ${hasOptions ? `<button type="submit" class="btn-primary">${esc(submitLabel)}</button>` : ''}
      </div>`;
    const close = openModal({ title, body, onClose: () => resolve(null) });
    body.querySelector('[data-cancel]').onclick = () => close();
    body.querySelector('[data-create]')?.addEventListener('click', () => {
      resolve({ create: true });
      close();
    });
    body.onsubmit = (e) => {
      e.preventDefault();
      if (!hasOptions) return;
      resolve(body.querySelector('#dlg-select').value);
      close();
    };
  });
}

// Offer several labeled actions (more than a yes/no). Resolves the chosen
// `value` or null when dismissed without choosing. choices: [{value, label}].
// The last choice renders as the primary button. Pass `detailsText` for a
// collapsed "Show details" line (status codes, error types, usage numbers)
// — kept out of the main message so the friendly text stays readable but
// the technical info is always one click away, never thrown away.
export function choiceModal({ title, bodyText, detailsText, choices }) {
  return new Promise((resolve) => {
    const body = document.createElement('div');
    body.innerHTML = `
      <p>${esc(bodyText)}</p>
      ${detailsText ? `
        <details style="margin-bottom:var(--space-3)">
          <summary class="btn-link" style="display:inline-flex;cursor:pointer">Show details</summary>
          <p class="auth-sub" style="margin-top:var(--space-2)">${esc(detailsText)}</p>
        </details>` : ''}
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end;flex-wrap:wrap">
        ${choices.map((c, i) => `
          <button type="button" class="${i === choices.length - 1 ? 'btn-primary' : 'btn-ghost'}"
                  data-choice="${esc(c.value)}">${esc(c.label)}</button>`).join('')}
      </div>`;
    const close = openModal({ title, body, onClose: () => resolve(null) });
    for (const btn of body.querySelectorAll('[data-choice]')) {
      btn.onclick = () => { resolve(btn.dataset.choice); close(); };
    }
  });
}

const CLASS_COLORS = [
  'var(--class-1)', 'var(--class-2)', 'var(--class-3)', 'var(--class-4)',
  'var(--class-5)', 'var(--class-6)', 'var(--class-7)', 'var(--class-8)',
];

// Create/edit a class: name + color swatches. Resolves {name, color} or null.
// Pass `semesters` (an array) to also pick a semester; the dropdown is only
// shown when there's more than one to choose from, otherwise `semesterId` is
// used as-is. When `semesters` is given the result also carries `semesterId`.
export function classFormModal({ title, name = '', color = CLASS_COLORS[1], submitLabel = 'Save', semesters = null, semesterId = null }) {
  return new Promise((resolve) => {
    let picked = color;
    const showSemesterPicker = Array.isArray(semesters) && semesters.length > 1;
    const body = document.createElement('form');
    body.innerHTML = `
      <label for="dlg-cname">Class name</label>
      <input id="dlg-cname" type="text" value="${esc(name)}" required
             placeholder="e.g. Accounting 210" style="margin-bottom:var(--space-3)" />
      ${showSemesterPicker ? `
        <label for="dlg-csem">Semester</label>
        <select id="dlg-csem" style="margin-bottom:var(--space-3)">
          ${semesters.map((s) => `<option value="${esc(s.id)}"${s.id === semesterId ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>` : ''}
      <label>Color</label>
      <div class="swatch-row" role="radiogroup" aria-label="Class color">
        ${CLASS_COLORS.map((c) => `
          <button type="button" class="swatch${c === picked ? ' picked' : ''}"
                  data-color="${c}" role="radio" aria-checked="${c === picked}"
                  style="--swatch:${c}" aria-label="Color"></button>`).join('')}
      </div>
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end;margin-top:var(--space-4)">
        <button type="button" class="btn-ghost" data-cancel>Cancel</button>
        <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
      </div>`;
    const close = openModal({ title, body, onClose: () => resolve(null) });
    const input = body.querySelector('#dlg-cname');
    input.focus();
    input.select();
    body.querySelector('.swatch-row').onclick = (e) => {
      const sw = e.target.closest('.swatch');
      if (!sw) return;
      picked = sw.dataset.color;
      for (const el of body.querySelectorAll('.swatch')) {
        el.classList.toggle('picked', el === sw);
        el.setAttribute('aria-checked', String(el === sw));
      }
    };
    body.querySelector('[data-cancel]').onclick = () => close();
    body.onsubmit = (e) => {
      e.preventDefault();
      const value = input.value.trim();
      if (!value) return;
      const result = { name: value, color: picked };
      // Only report a semester when the caller opted into semester picking,
      // so existing callers keep getting exactly { name, color }.
      if (Array.isArray(semesters)) {
        const sel = body.querySelector('#dlg-csem');
        result.semesterId = sel ? sel.value : semesterId;
      }
      resolve(result);
      close();
    };
  });
}

// Create/edit a custom preset: name, one-line description, and the full
// instruction body. Resolves {name, description, body} (all trimmed) or
// null on cancel/dismiss. `softLimit`, if given, shows a live character
// count under the body textarea (not enforced — just a guideline).
// Guards against a double-click on Save: the result resolves at most once.
export function presetFormModal({ title, name = '', description = '', body = '', submitLabel = 'Save preset', softLimit = null }) {
  return new Promise((resolve) => {
    let submitted = false;
    const form = document.createElement('form');
    form.innerHTML = `
      <label for="dlg-pname">Preset name</label>
      <input id="dlg-pname" type="text" value="${esc(name)}" required
             style="margin-bottom:var(--space-3)" />
      <label for="dlg-pdesc">One-line description (shown in the picker)</label>
      <input id="dlg-pdesc" type="text" value="${esc(description)}" style="margin-bottom:var(--space-3)" />
      <label for="dlg-pbody">Instructions</label>
      <textarea id="dlg-pbody" rows="8" required>${esc(body)}</textarea>
      <p class="auth-sub" id="dlg-pcount" style="margin-top:var(--space-1)"></p>
      <div style="display:flex;gap:var(--space-2);justify-content:flex-end;margin-top:var(--space-3)">
        <button type="button" class="btn-ghost" data-cancel>Cancel</button>
        <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
      </div>`;
    const close = openModal({ title, body: form, onClose: () => resolve(null) });
    const nameInput = form.querySelector('#dlg-pname');
    const descInput = form.querySelector('#dlg-pdesc');
    const bodyInput = form.querySelector('#dlg-pbody');
    const countEl = form.querySelector('#dlg-pcount');

    const updateCount = () => {
      if (!softLimit) return;
      const n = bodyInput.value.length;
      countEl.textContent = n > softLimit
        ? `${n} / ${softLimit} characters — quite long; consider trimming`
        : `${n} / ${softLimit} characters`;
      countEl.classList.toggle('error', n > softLimit);
    };
    updateCount();
    bodyInput.addEventListener('input', updateCount);

    nameInput.focus();
    nameInput.select();
    form.querySelector('[data-cancel]').onclick = () => close();
    form.onsubmit = (e) => {
      e.preventDefault();
      if (submitted) return;
      const nameVal = nameInput.value.trim();
      const bodyVal = bodyInput.value.trim();
      if (!nameVal || !bodyVal) return;
      submitted = true;
      resolve({ name: nameVal, description: descInput.value.trim(), body: bodyVal });
      close();
    };
  });
}
