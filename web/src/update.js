// A new deploy reaches the phone as a new service worker. The page that is open keeps the
// old code until it loads again, so one that only waited would run a whole session on the
// old version. When the new worker takes over: reload at once if nothing is being recorded;
// during a session leave the page alone and reload when apply() is called after it.
export function watchUpdate({ sw, isBusy, reload, notify }) {
  // No worker yet = first install: taking control then is not an update.
  let controlled = !!sw.controller;
  let waiting = false;
  const apply = () => {
    if (!waiting || isBusy()) return;
    waiting = false;
    reload();
  };
  sw.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; }
    waiting = true;
    if (isBusy()) notify('新版已下載，結束後自動換版');
    else apply();
  });
  return apply;
}
