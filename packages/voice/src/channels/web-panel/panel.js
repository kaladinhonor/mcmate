// mcmate local web panel (no build step, no dependencies). The key arrives in the URL fragment (#k=...), is posted
// once to /api/session (HttpOnly cookie) and removed from the address bar.
'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const stateEl = $('state');
  const logEl = $('log');

  function setState(t, bad) {
    stateEl.textContent = t;
    stateEl.className = bad ? 'state bad' : 'state';
  }

  function add(from, text) {
    const li = document.createElement('li');
    li.className = from;
    li.textContent = text; // never innerHTML: bot and user text are untrusted
    logEl.appendChild(li);
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function api(path, body) {
    const r = await fetch(path, body === undefined
      ? { credentials: 'same-origin' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let j = null;
    try { j = await r.json(); } catch (e) { /* empty */ }
    return { status: r.status, body: j };
  }

  async function session() {
    const m = /(?:^|&)k=([A-Za-z0-9_-]+)/.exec(location.hash.slice(1));
    if (!m) return;
    history.replaceState(null, '', location.pathname);
    await api('/api/session', { key: m[1] });
  }

  async function status() {
    const r = await api('/api/status');
    if (r.status === 401) { $('nokey').className = ''; setState('no key', true); return false; }
    const s = r.body || {};
    const sup = s.supervisor || {};
    setState(sup.ok ? 'supervisor ' + (sup.state || 'ok') : 'supervisor unreachable', !sup.ok);
    const lines = [];
    if (sup.model) lines.push('model: ' + sup.model);
    if (sup.state) lines.push('state: ' + sup.state);
    const ch = (s.bridge && s.bridge.channels) || {};
    for (const id of Object.keys(ch)) lines.push(id + ': ' + (ch[id].ok ? 'ok' : 'down') + (ch[id].detail ? ' (' + ch[id].detail + ')' : ''));
    $('status-text').textContent = lines.join('\n') || '–';
    return true;
  }

  function events() {
    const es = new EventSource('/api/events');
    let last = 0;
    es.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.id <= last) return;
        last = m.id;
        add('bot', m.text);
      } catch (e) { /* ignore */ }
    };
    es.onerror = () => setState('reconnecting…', true);
  }

  $('form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const t = $('text').value.trim();
    if (!t) return;
    $('text').value = '';
    add('me', t);
    const r = await api('/api/chat', { text: t });
    if (r.status >= 300) add('sys', 'not delivered (' + r.status + ')');
  });

  $('stop').addEventListener('click', async () => {
    const r = await api('/api/stop', {});
    add('sys', r.body && r.body.ok ? 'stopped' : r.body && r.body.forwarded ? 'stop sent (not confirmed)' : 'stop failed (' + r.status + ')');
  });

  (async () => {
    await session();
    if (await status()) {
      events();
      setInterval(status, 5000);
    }
  })();
})();
