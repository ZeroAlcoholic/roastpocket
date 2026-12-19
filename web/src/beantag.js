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

export function renderBeanTag(el, model) {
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
