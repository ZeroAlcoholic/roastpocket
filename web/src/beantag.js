// The bean of the moment, next to the temperature label: name, then the process as its own
// tag. The process decides how the roast is run (a natural takes heat differently from a
// washed bean), so it stays whole when the name has to be cut short.

// batch:    the live batch ({ beanId, beanName }) or null when nothing is roasting.
// selected: the bean chosen for the next charge ({ beanId, beanName }).
// catalog:  [{ id, name, label, process }] as the bridge sends it (older caches: no process).
// Returns { name, process } or null when there is no bean to name.
export function beanTagModel({ batch, selected, catalog }) {
  const src = batch || selected;
  if (!src || !(src.beanId || src.beanName) || (!src.beanId && src.beanName === '臨時豆')) return null;
  const hit = (catalog || []).find((b) => b.id === src.beanId);
  if (!hit) return { name: src.beanName || src.beanId, process: '' };
  const label = hit.label || hit.name;
  const process = hit.process || '';
  // The label ends with the process when the sheet has a process column of its own.
  const name = process && label.endsWith(` ${process}`) ? label.slice(0, -process.length - 1) : label;
  return { name, process };
}

// Was a bean chosen for this batch ({ beanId, beanName } from extractBatches)?
export function batchHasBean(b) {
  return !!b && (!!b.beanId || (!!b.beanName && b.beanName !== '臨時豆'));
}

// live: a batch is in the drum. The tag is then the way to set or change that batch's bean
// (the bean list under it opens on a tap), so it is always there and says so when no bean
// is set.
export function renderBeanTag(el, model0, { live = false } = {}) {
  const model = model0 || (live ? { name: '選豆', process: '' } : null);
  el.classList.toggle('pick', live);
  el.classList.toggle('need', live && !model0);
  const key = model ? `${model.name}\n${model.process}` : '';
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.textContent = '';
  el.classList.toggle('hidden', !model);
  const word = el.previousElementSibling;
  if (word) word.classList.toggle('hidden', !!model);
  if (!model) return;
  const doc = el.ownerDocument;
  const name = doc.createElement('span');
  name.className = 'bean-name';
  name.textContent = model.name;
  el.appendChild(name);
  if (model.process) {
    const p = doc.createElement('b');
    p.className = 'bean-proc';
    p.textContent = model.process;
    el.appendChild(p);
  }
}

// The bean list over the tag while a batch is live: same choices as the bean bar's list,
// showing the live batch's bean. Not touched while it is open (it would close under the finger).
export function syncLiveSelect(live, source, { show, beanId }) {
  live.classList.toggle('hidden', !show);
  if (!show || live.ownerDocument.activeElement === live) return;
  if (live.dataset.src !== source.innerHTML) {
    live.innerHTML = source.innerHTML;
    live.dataset.src = source.innerHTML;
  }
  if (live.value !== beanId) live.value = [...live.options].some((o) => o.value === beanId) ? beanId : '';
}
