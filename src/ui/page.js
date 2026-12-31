// The status page. Other machines wrote everything shown here, so text only ever goes in as text, never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return node;
}
function button(className, onClick, ...children) {
  const node = el('button', className, ...children);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}
function svg(tag, attributes, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

// The key arrives after the "#". Take it out of the address bar and keep it for this tab only.
if (location.hash.length > 1) {
  sessionStorage.setItem('key', location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
}
const get = (path) => fetch(path, { headers: { 'X-Bridge-Key': sessionStorage.getItem('key') ?? '' }, cache: 'no-store' });

// ---- theme ----

const root = document.documentElement;
function showTheme(theme) {
  root.dataset.theme = theme;
  const dark = theme === 'dark';
  $('theme').setAttribute('aria-label', dark ? 'Switch to cream' : 'Switch to dark');
  $('theme').title = $('theme').getAttribute('aria-label');
  const line = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  $('theme').replaceChildren(svg('svg', line, svg('path', {
    d: dark ? 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10M12 1.5v2M12 20.5v2M1.5 12h2M20.5 12h2M4.6 4.6 6 6M18 18l1.4 1.4M19.4 4.6 18 6M6 18l-1.4 1.4' : 'M20.5 14A8.5 8.5 0 0 1 10 3.5a8.5 8.5 0 1 0 10.500 10.500',
  })));
}
const system = matchMedia('(prefers-color-scheme: dark)');
const chosen = () => localStorage.getItem('theme') ?? (system.matches ? 'dark' : 'cream');
$('theme').addEventListener('click', () => {
  localStorage.setItem('theme', root.dataset.theme === 'dark' ? 'cream' : 'dark');
  showTheme(chosen());
});
system.addEventListener('change', () => showTheme(chosen()));
showTheme(chosen());

// ---- state ----

let data = null, last = '', chosenMachine = null;
const whole = new Map(); // item id -> its full text, once opened
const shown = new Set(); // "machine:item" rows drawn before, so only new ones slide in

const machine = (name) => data.machines.find((m) => m.name === name) ?? { name, connected: false, inbox: [], unread: [] };
const label = (name) => { const m = machine(name); return m.label ?? (m.main ? 'Main PC' : name); };
const agentName = (agent) => (agent && agent !== 'default' ? agent : '');
/** Everything this machine received or sent, oldest first. */
function conversation(m) {
  const inbox = new Set(m.inbox);
  return data.items.filter((i) => inbox.has(i.id) || i.from === m.name).reverse();
}

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function day(at) {
  const days = Math.round((new Date(data.now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : new Date(at).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
}
const shortTime = (at) => (day(at) === 'Today' ? clock(at) : day(at) === 'Yesterday' ? 'Yesterday' : new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' }));
function presence(m) {
  if (m.main) return 'This PC';
  if (m.connected) return 'Connected';
  return m.last ? `Last seen ${day(m.last) === 'Today' ? '' : `${shortTime(m.last)} `}${day(m.last) === 'Yesterday' || day(m.last) === 'Today' ? clock(m.last) : ''}`.trim() : 'Not seen yet';
}

// ---- drawing ----

const COLOURS = ['#e8a27c', '#a9c08a', '#8fb8c9', '#e3c06b', '#c7a3cf', '#e09a9a', '#9cc3ae', '#b7aee0'];
/** A small face made from the machine's name, so it is always the same one. */
function face(m, small) {
  let n = 7;
  for (const c of m.name) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  const corner = (k) => 15 + ((n >>> k) % 4) * 4;
  const [a, b, c, d] = [corner(3), corner(5), corner(7), corner(9)];
  const shape = `M${a} 2H${58 - b}Q58 2 58 ${b}V${58 - c}Q58 58 ${58 - c} 58H${d}Q2 58 2 ${58 - d}V${a}Q2 2 ${a} 2Z`;
  const x = 19 + ((n >>> 11) % 3) * 2, y = 25 + ((n >>> 13) % 3) * 3;
  const eye = (at) => svg('path', { class: 'eye', d: m.connected ? `M${at} ${y}v6` : `M${at - 4} ${y + 3}q4 4 8 0` });
  return svg('svg', { class: `face${small ? ' small' : ''}${m.connected ? '' : ' asleep'}`, viewBox: '0 0 60 60', 'aria-hidden': 'true' },
    svg('path', { d: shape, fill: COLOURS[data.machines.findIndex((o) => o.name === m.name) % COLOURS.length] ?? '#b5ab9a' }), eye(x), eye(x + 18));
}

/** Text, with `code` set apart. */
function text(source) {
  const node = el('div', 'text');
  source.trim().split(/`([^`\n]+)`/).forEach((part, i) => node.append(i % 2 ? el('code', '', part) : part));
  return node;
}

const KINDS = { finding: 'shared a finding', handover: 'handed something over', private_question: 'asked a private question', message: '' };
function thing(symbol, name, className = '') {
  return el('span', `thing ${className}`, svg('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'aria-hidden': 'true' }, svg('path', { d: symbol })), name);
}
const FILE = 'M6 2h8l5 5v15H6zM14 2v5h5', BRANCH = 'M6 8v8M6 8a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5M6 21a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5M18 8a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5M18 8c0 5-12 3-12 8';

function bubble(i) {
  const node = el('div', 'bubble');
  const parent = i.replyTo && data.items.find((p) => p.id === i.replyTo);
  if (parent) node.append(el('div', 'quote', `${label(parent.from)}: ${parent.title}`));
  // A message's title is only its own first line.
  if (i.kind !== 'message' && !i.body.trim().startsWith(i.title.trim())) node.append(el('div', 'title', i.title));
  const full = whole.get(i.id);
  node.append(text(full ? full.body : i.body + (i.cut ? '…' : '')));
  if (full?.evidence) node.append(el('div', 'title', 'Evidence'), text(full.evidence));
  const things = [...i.files.map((f) => thing(FILE, f)), i.git ? thing(BRANCH, i.git.replace(/^https:\/\/(github\.com\/)?/, ''), 'branch') : ''];
  if (things.some(Boolean)) node.append(el('div', 'things', ...things));
  if (i.more && !full) {
    node.append(button('more', async () => {
      const r = await get(`items/${i.id}`);
      if (r.ok) { whole.set(i.id, await r.json()); drawThread('stay'); }
    }, 'Show all'));
  }
  return node;
}

function row(i, m) {
  const own = i.from === m.name && !m.inbox.includes(i.id);
  const agent = agentName(i.agent);
  const from = [own ? agent : [label(i.from), agent].filter(Boolean).join(' · '), KINDS[i.kind]].filter(Boolean).join(' ');
  const to = own ? `to ${i.to.includes('all') ? 'everyone' : i.to.map(label).join(', ')}` : '';
  const readers = i.read.filter((r) => own ? r.machine !== m.name : r.machine === m.name);
  const names = [...new Set(readers.map((r) => own ? label(r.machine) : agentName(r.agent) || 'an agent'))];
  const seen = names.length ? `Read by ${names.join(', ')}` : own ? 'Not read yet' : 'Unread';
  const node = el('article', `row${own ? ' own' : ''}`, el('div', 'by', [from, to].filter(Boolean).join(' ')),
    own ? null : face(machine(i.from), true), bubble(i), el('div', 'seen', `${clock(i.at)} · ${seen}`));
  const id = `${m.name}:${i.id}`;
  if (shown.size && !shown.has(id) && i.at > data.now - 15000) node.classList.add('arrived');
  shown.add(id);
  return node;
}

function drawPeople() {
  const newest = (m) => conversation(m).at(-1)?.at ?? 0;
  const list = [...data.machines].sort((a, b) => newest(b) - newest(a) || a.name.localeCompare(b.name));
  const focused = document.activeElement?.dataset?.machine;
  $('people').replaceChildren(...list.map((m) => {
    const i = conversation(m).at(-1);
    const preview = i ? `${i.from === m.name ? 'Sent: ' : `${label(i.from)}: `}${i.title}` : presence(m);
    const node = button(`person${m.unread.length ? ' new' : ''}`, () => choose(m.name), face(m),
      el('span', 'line', el('span', 'name', label(m.name)), i ? el('time', '', shortTime(i.at)) : null),
      el('span', 'line', el('span', 'last', preview), m.unread.length ? el('span', 'count', String(m.unread.length)) : null));
    node.dataset.machine = m.name;
    node.setAttribute('aria-current', String(m.name === chosenMachine));
    node.setAttribute('aria-label', `${label(m.name)}, ${presence(m)}, ${m.unread.length} unread. ${preview}`);
    return node;
  }));
  if (focused) $('people').querySelector(`[data-machine="${CSS.escape(focused)}"]`)?.focus();
  $('pending').hidden = !data.pending;
  $('pending').textContent = `${data.pending} private answer${data.pending === 1 ? ' waits' : 's wait'} for your approval in the hub window.`;
  const unread = data.machines.reduce((sum, m) => sum + m.unread.length, 0);
  document.title = `${unread ? `(${unread}) ` : ''}Context bridge`;
}

function drawThread(keep) {
  const m = machine(chosenMachine), box = $('thread');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60, top = box.scrollTop;
  const back = button('', () => document.body.classList.remove('reading'), '‹');
  back.id = 'back';
  back.setAttribute('aria-label', 'Back to machines');
  const about = [presence(m), label(m.name) === m.name ? '' : m.name, m.computer !== m.name ? m.computer : '', m.isolated ? 'isolated, gets only replies' : ''];
  $('who').replaceChildren(back, face(m), el('div', '', el('h2', '', label(m.name)), el('p', '', about.filter(Boolean).join(' · '))));

  const nodes = [], unread = new Set(m.unread);
  let today = '', fresh = null;
  for (const i of conversation(m)) {
    if (day(i.at) !== today) nodes.push(el('div', 'day', today = day(i.at)));
    if (!fresh && unread.has(i.id)) nodes.push(fresh = el('div', 'fresh', `${unread.size} unread`));
    nodes.push(row(i, m));
  }
  if (!nodes.length) nodes.push(el('div', 'empty', face(m), el('p', '', 'Nothing here in the last 14 days.')));
  box.replaceChildren(...nodes);
  // A conversation read to its end follows new messages. Otherwise it stays where it was.
  if (keep) box.scrollTop = keep === 'follow' && atEnd ? box.scrollHeight : top;
  else box.scrollTop = fresh ? fresh.offsetTop - box.offsetTop - 12 : box.scrollHeight;
}

function choose(name) {
  chosenMachine = name;
  document.body.classList.add('reading');
  drawPeople();
  drawThread('');
}

// ---- keeping up ----

function notice(message) {
  $('notice').hidden = !message;
  $('notice').textContent = message;
}
async function refresh() {
  try {
    const r = await get('data');
    if (r.status === 401) return notice('This link is no longer valid. Run "bridge ui" on this PC to open a new one.');
    if (!r.ok) throw new Error();
    const next = await r.json();
    notice('');
    const { now, ...rest } = next, text = JSON.stringify([rest, new Date(now).toDateString()],
      (key, value) => (key === 'last' && value ? Math.floor(value / 60000) : value)); // shown to the minute
    if (text !== last) {
      last = text;
      data = next;
      const first = !data.machines.some((m) => m.name === chosenMachine);
      if (first) chosenMachine = (data.machines.find((m) => m.unread.length) ?? data.machines.find((m) => m.main)).name;
      drawPeople();
      drawThread(first ? '' : 'follow');
    }
  } catch {
    notice('The hub does not answer. Check that its window is open.');
  }
  setTimeout(refresh, 4000);
}
refresh();
