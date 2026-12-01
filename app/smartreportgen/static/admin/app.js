/* SmartReportGen 管理台（Vue 3，无构建） */
const { createApp, reactive, ref, computed, markRaw, onMounted, onBeforeUnmount, watch, nextTick } = Vue;

// ------------------------------------------------------------ 工具
const BASE_PATH = (window.__SRG_BASE_PATH__ || '').replace(/\/$/, '');
const appPath = path => BASE_PATH && path.startsWith('/') ? BASE_PATH + path : path;
const toasts = reactive([]);
function toast(msg, kind = '') {
  // 顶层弹窗只展示自身操作触发的通知，避免前一个任务的消息混入新弹窗。
  const dialog = document.activeElement?.closest('dialog[open]') || [...document.querySelectorAll('dialog[open]')].at(-1) || null;
  const t = { id: Math.random(), msg, kind, dialog };
  toasts.push(t);
  setTimeout(() => { const i = toasts.indexOf(t); if (i >= 0) toasts.splice(i, 1); }, kind === 'err' ? 7000 : 3000);
}
async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin', signal: opts.signal };
  if (opts.body instanceof FormData) {
    init.body = opts.body;
  } else if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(appPath(path), init);
  if (r.ok && opts.download) return r.blob();
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) {
    const msg = (data && data.detail) ? (typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)) : String(data).slice(0, 300);
    if (r.status === 401 && !path.startsWith('/api/auth/')) state.needLogin = true;
    throw Object.assign(new Error(msg), { status: r.status, data });
  }
  return data;
}
function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
async function run(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; } catch (e) { toast(e.message, 'err'); throw e; }
}
const fmtTime = s => s ? String(s).replace('T', ' ').slice(0, 16) : '';
const isAdmin = () => !!(state.me && state.me.is_admin);
const creator = x => x.created_by ? `${x.creator_name || ''}${x.creator_name ? '（' + x.created_by + '）' : x.created_by}` : '系统';
const fmtSize = n => n == null ? '' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n < 1024 ? n + ' B' : (n / 1024).toFixed(0) + ' KB';
// 外壳占满视口后 window 不再滚动，回到顶部要操作内容滚动区自身。
const scrollShellTop = () => { const el = document.querySelector('.page-shell'); if (el) el.scrollTop = 0; };
const DS_LABEL = { mysql: 'MySQL', postgresql: 'PostgreSQL', oracle: 'Oracle', starrocks: 'StarRocks', api: 'HTTP API' };
const OBJECT_LABEL = { table: '表', view: '视图', materialized_view: '物化视图' };
const DEFAULT_PORT = { mysql: 3306, postgresql: 5432, oracle: 1521, starrocks: 9030 };
function jsonOrThrow(txt, what) {
  if (!txt || !txt.trim()) return {};
  try { const v = JSON.parse(txt); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; return v; }
  catch (e) { throw new Error(`${what}须为 JSON 对象，键名和字符串请使用英文双引号。`); }
}
const pretty = v => JSON.stringify(v || {}, null, 2);

function adminRoute() {
  const hash = location.hash.slice(1);
  const claim = /^claim\/([A-Za-z0-9_-]{43})$/.exec(hash);
  if (claim) return { page: 'claim', resourceId: null, claimToken: claim[1] };
  const resource = /^(datasets|templates)\/([1-9]\d*)$/.exec(hash);
  return { page: resource?.[1] || hash || 'home', resourceId: resource?.[2] || null, claimToken: null };
}
const state = reactive({ ...adminRoute(), meta: null, needLogin: false, me: null, authCfg: null });
window.addEventListener('hashchange', () => Object.assign(state, adminRoute()));

// 分享链接复用列表中的预览入口，列表加载失败时仍可独立打开资源。
function useResourceLink(page, open) {
  const linkError = ref('');
  let request;
  async function openLink() {
    if (state.page !== page || !state.resourceId) return;
    request?.abort();
    request = new AbortController();
    linkError.value = '';
    try { await open(await api(`/api/${page}/${state.resourceId}`, { signal: request.signal })); }
    catch (e) { if (e.name !== 'AbortError') linkError.value = e.message; }
  }
  function closeLink() {
    if (state.page === page && state.resourceId) {
      history.replaceState(null, '', '#' + page);
      state.resourceId = null;
    }
  }
  onMounted(openLink);
  onBeforeUnmount(() => request?.abort());
  return { linkError, openLink, closeLink };
}

// 报告版本变动后刷新管理总览与报告库。
const reportRevision = ref(0);
const reportPath = r => appPath('/reports/' + r.id);
const reportVersionPath = (r, action = '') => reportPath(r) + action + '?version=' + r.revision;

function matches(kw, ...fields) {
  const term = kw.trim().toLocaleLowerCase();
  return !term || fields.some(value => String(value ?? '').toLocaleLowerCase().includes(term));
}

// 加载失败时保留上次结果，并在列表内提供重试入口。
function useCollection(url, initial = []) {
  const list = ref(initial), loading = ref(true), loadError = ref('');
  async function load() {
    loading.value = true;
    loadError.value = '';
    try { list.value = await api(url); }
    catch (e) { loadError.value = e.message; }
    finally { loading.value = false; }
  }
  onMounted(load);
  return { list, loading, loadError, load };
}

const ICONS = {
  home: '<path d="M3 10.5 10 4l7 6.5V17a1 1 0 0 1-1 1h-4v-5H8v5H4a1 1 0 0 1-1-1z"/>',
  ds: '<ellipse cx="10" cy="5" rx="6.5" ry="2.5"/><path d="M3.5 5v10c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5V5M3.5 10c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5"/>',
  set: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="M3 8h14M8 8v9"/>',
  tpl: '<path d="M5 2.5h7l3.5 3.5v11.5h-10.5z"/><path d="M12 2.5V6h3.5M7.5 10h5M7.5 13h5"/>',
  rep: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="M7 14v-3M10 14V7M13 14v-5"/>',
  key: '<circle cx="7" cy="12.5" r="3.5"/><path d="M9.5 10 16 3.5M13.5 6l2 2M11.8 7.7l1.5 1.5"/>',
  perm: '<rect x="4" y="9" width="12" height="8.5" rx="1.8"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9M10 12.5v2"/>',
  sty: '<circle cx="10" cy="10" r="7"/><circle cx="7" cy="8" r="1.2"/><circle cx="11" cy="6.5" r="1.2"/><circle cx="13.5" cy="10" r="1.2"/><path d="M10 17a2 2 0 0 1 0-4h1.5"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  arrow: '<path d="M4 10h12m-5-5 5 5-5 5"/>',
  back: '<path d="M16 10H4m5 5-5-5 5-5"/>',
  pencil: '<path d="m4 12.5 8.6-8.6a2 2 0 0 1 2.8 2.8l-8.6 8.6L4 16zM11.5 5l3 3"/>',
  search: '<circle cx="8.5" cy="8.5" r="4.5"/><path d="m12 12 4 4"/>',
  indent: '<path d="M4 5h12M8 10h8M8 15h8M4 10h.01M4 15h.01"/>',
  chevron: '<path d="m7 8 3 3 3-3"/>',
  bold: '<path d="M6.5 10h4.4a2.5 2.5 0 0 0 0-5H6.5v10h5a2.5 2.5 0 0 0 0-5h-.6"/>',
  italic: '<path d="M9 5h6M5 15h6m1-10-4 10"/>',
  strike: '<path d="M13.5 6.5c-.5-1-1.8-1.5-3.5-1.5-2 0-3.5.8-3.5 2.5M3.5 10h13m-3.2 2.4c0 1.7-1.4 2.6-3.5 2.6-1.9 0-3.2-.6-3.8-1.7"/>',
  inlineCode: '<path d="m7.5 6-4 4 4 4m5-8 4 4-4 4"/>',
  link: '<path d="m8.8 11.2 2.4-2.4M7 13l-1 1a2.8 2.8 0 0 1-4-4l3.2-3.2a2.8 2.8 0 0 1 4 0M13 7l1-1a2.8 2.8 0 0 1 4 4l-3.2 3.2a2.8 2.8 0 0 1-4 0"/>',
  task: '<rect x="3.5" y="3.5" width="13" height="13" rx="2.5"/><path d="m6.5 10 2.3 2.3 4.7-4.7"/>',
  outdent: '<path d="M4 5h12M4 15h12M11 10h5m-9-2.5L4.5 10 7 12.5"/>',
  indentMore: '<path d="M4 5h12M4 15h12M11 10h5m-12-2.5L6.5 10 4 12.5"/>',
  divider: '<path d="M3.5 10h13"/>',
  bullets: '<path d="M7.5 5h9m-9 5h9m-9 5h9M3.5 5h.01m-.01 5h.01m-.01 5h.01"/>',
  ordered: '<path d="M9 6h7m-7 8h7M3.5 4l1-.8V8M3 8h3m-2.8 4.5c.3-1.5 3-1.5 3 0 0 .7-.6 1.4-1.5 2.2L3 16h3.5"/>',
  quote: '<path d="M8 7c-2.4 1-3.6 2.4-3.6 4.7 0 1.3.7 2.3 1.8 2.3s1.9-.7 1.9-1.8c0-1.2-1-1.9-2.1-1.9H5m10.5-3.3c-2.4 1-3.6 2.4-3.6 4.7 0 1.3.7 2.3 1.8 2.3s1.9-.7 1.9-1.8c0-1.2-1-1.9-2.1-1.9h-1"/>',
  code: '<path d="m7 6-4 4 4 4m6-8 4 4-4 4M11.5 4.5 8.5 15.5"/>',
  table: '<rect x="3" y="4" width="14" height="12" rx="1.2"/><path d="M3 8h14M3 12h14M10 4v12"/>',
  undo: '<path d="m7 4-4 4 4 4M3 8h8a5 5 0 0 1 5 5v2"/>',
  redo: '<path d="m13 4 4 4-4 4m4-4H9a5 5 0 0 0-5 5v2"/>',
  menu: '<path d="M3 5h14M3 10h14M3 15h14"/>',
  close: '<path d="m5 5 10 10M5 15 15 5"/>',
  check: '<path d="m4 10 4 4 8-8"/>',
  upload: '<path d="M10 13V4m-3.5 3.5L10 4l3.5 3.5M4 13.5v2a1.5 1.5 0 0 0 1.5 1.5h9a1.5 1.5 0 0 0 1.5-1.5v-2"/>',
  download: '<path d="M10 4v9m-3.5-3.5L10 13l3.5-3.5M4 13.5v2a1.5 1.5 0 0 0 1.5 1.5h9a1.5 1.5 0 0 0 1.5-1.5v-2"/>',
  alert: '<path d="M9.1 3.7 2.7 15a1 1 0 0 0 .9 1.5h12.8a1 1 0 0 0 .9-1.5L10.9 3.7a1 1 0 0 0-1.8 0Z"/><path d="M10 8v3.5m0 2.2h.01"/>'
};
const icon = k => `<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg>`;

/* 原型 haier_report_admin_console_v8 图标集：24×24 viewBox、stroke-width 1.8，路径与原型逐条一致。 */
const PI = {
  navHome: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-6v-7h-4v7H4a1 1 0 0 1-1-1z"/>',
  navLibrary: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 15v-4m4 4V7m4 8v-6"/>',
  navFile: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h7"/>',
  navGrid: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 9v11"/>',
  navStyles: '<circle cx="12" cy="12" r="9"/><path d="M8 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm8-5h.01M15 15h.01M11 7h.01"/>',
  navKey: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3m-6-1 3 3"/>',
  navDatabase: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12v7c0 1.7 3.6 3 8 3s8-1.3 8-3v-7"/>',
  navEmployees: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  chart: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 15v-4m5 4V7m5 8v-6"/>',
  grid: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>',
  file: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h7"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 1.7-4.3 1.8 1.8 0 0 1 1.2-3.1H18a3 3 0 0 0 3-3c0-4.2-4-7.6-9-7.6Z"/><circle cx="7.5" cy="10" r="1"/><circle cx="11" cy="7" r="1"/><circle cx="16" cy="8" r="1"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3m-6-1 3 3"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12v7c0 1.7 3.6 3 8 3s8-1.3 8-3v-7"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  eye: '<path d="M2.5 12s3.3-6 9.5-6 9.5 6 9.5 6-3.3 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/>'
};
const picon = (k, cls) => `<svg aria-hidden="true"${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">${PI[k]}</svg>`;

// ------------------------------------------------------------ 通用组件
const Drawer = {
  props: { title: String, sub: String, wide: Boolean, compact: Boolean, busy: Boolean, confirm: Boolean, variant: String, backdropClose: { type: Boolean, default: true } },
  emits: ['close'],
  template: `<dialog ref="dialog" class="modal-backdrop show" v-if="compact" :aria-label="title" :role="confirm ? 'alertdialog' : null"
    :aria-busy="busy" @cancel.self.prevent="close" @pointerdown="onPointerDown" @pointercancel="clearBackdropPress" @click.self="backdrop" @close="onDialogClose">
    <section class="modal" :class="{wide}" role="dialog" :aria-modal="confirm ? 'true' : null">
      <div class="modal-head"><h3>{{title}}</h3><button class="modal-close" type="button" aria-label="关闭" :disabled="busy" @click="close">×</button></div>
      <div class="modal-body"><div class="dialog-feedback" aria-live="polite" v-if="feedback.length">
        <div v-for="t in feedback" :key="t.id" class="inline-note" :class="t.kind">{{t.msg}}</div></div><slot/></div>
      <div class="modal-foot" v-if="$slots.foot"><slot name="foot"/></div>
    </section>
  </dialog>
  <dialog ref="dialog" class="data-drawer-backdrop show" v-else-if="wide" :aria-label="title" :aria-busy="busy"
    @cancel.self.prevent="close" @pointerdown="onPointerDown" @pointercancel="clearBackdropPress" @click.self="backdrop" @close="onDialogClose">
    <aside class="data-drawer" role="dialog" aria-modal="true" :aria-label="title">
      <header class="data-drawer-head"><div class="data-drawer-heading"><h2>{{title}}</h2><span v-if="sub">{{sub}}</span></div>
        <button class="data-drawer-close" type="button" aria-label="关闭" :disabled="busy" @click="close">×</button></header>
      <div class="data-drawer-body"><div class="dialog-feedback" aria-live="polite" v-if="feedback.length">
        <div v-for="t in feedback" :key="t.id" class="inline-note" :class="t.kind">{{t.msg}}</div></div><slot/></div>
      <footer class="data-drawer-foot" v-if="$slots.foot"><slot name="foot"/></footer>
    </aside>
  </dialog>
  <dialog ref="dialog" class="source-drawer-backdrop show" :class="variant ? variant + '-drawer-backdrop' : null" v-else :aria-label="title" :aria-busy="busy"
    @cancel.self.prevent="close" @pointerdown="onPointerDown" @pointercancel="clearBackdropPress" @click.self="backdrop" @close="onDialogClose">
    <aside class="source-drawer" :class="variant ? variant + '-drawer' : null" role="dialog" aria-modal="true" :aria-label="title">
      <header class="source-drawer-head">
        <div v-if="sub"><h2>{{title}}</h2><p>{{sub}}</p></div><h2 v-else>{{title}}</h2>
        <button class="source-drawer-close" type="button" aria-label="关闭" :disabled="busy" @click="close">×</button></header>
      <div class="source-drawer-content" :class="variant ? variant + '-drawer-content' : null"><div class="dialog-feedback" aria-live="polite" v-if="feedback.length">
        <div v-for="t in feedback" :key="t.id" class="inline-note" :class="t.kind">{{t.msg}}</div></div><slot/></div>
      <footer class="source-drawer-foot" :class="variant ? variant + '-drawer-foot' : null" v-if="$slots.foot"><slot name="foot"/></footer>
    </aside>
  </dialog>`,
  setup(props, { emit }) {
    const dialog = ref(null);
    const feedback = computed(() => toasts.filter(t => t.dialog === dialog.value));
    let backdropPress = false, unmounting = false;
    // 原生弹窗管理焦点与背景交互，关闭后焦点回到触发按钮。
    onMounted(() => dialog.value.showModal());
    onBeforeUnmount(() => { unmounting = true; if (dialog.value?.open) dialog.value.close(); });
    function close() { if (!props.busy) emit('close'); }
    function outside(e) {
      const { left, right, top, bottom } = dialog.value.getBoundingClientRect();
      return e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom;
    }
    function onPointerDown(e) {
      backdropPress = props.backdropClose && e.button === 0 && e.target === dialog.value && outside(e);
    }
    function clearBackdropPress() { backdropPress = false; }
    function backdrop(e) {
      const hit = props.backdropClose && backdropPress && e.target === dialog.value && outside(e);
      backdropPress = false;
      if (hit) close();
    }
    function onDialogClose() {
      if (!unmounting && dialog.value?.isConnected && !dialog.value.open) dialog.value.showModal();
    }
    return { dialog, close, onPointerDown, clearBackdropPress, backdrop, onDialogClose, feedback };
  }
};
const confirmState = reactive({
  open: false,
  title: '请确认',
  message: '',
  confirmText: '确认',
  cancelText: '取消',
  danger: true,
});
let confirmResolve = null;
function askConfirm({ title = '请确认', message = '', confirmText = '确认', cancelText = '取消', danger = true } = {}) {
  if (confirmResolve) {
    const prev = confirmResolve;
    confirmResolve = null;
    prev(false);
  }
  Object.assign(confirmState, { open: true, title, message, confirmText, cancelText, danger });
  return new Promise(resolve => { confirmResolve = resolve; });
}
function settleConfirm(ok) {
  confirmState.open = false;
  const resolve = confirmResolve;
  confirmResolve = null;
  if (resolve) resolve(!!ok);
}
const ConfirmDialog = {
  components: { Drawer },
  template: `<Drawer v-if="confirmState.open" :title="confirmState.title" compact confirm @close="settleConfirm(false)">
    <p class="confirm-text">{{confirmState.message}}</p>
    <template #foot>
      <button type="button" class="btn" autofocus @click="settleConfirm(false)">{{confirmState.cancelText}}</button>
      <button type="button" class="btn" :class="confirmState.danger ? 'btn-danger' : 'btn-primary'" @click="settleConfirm(true)">{{confirmState.confirmText}}</button>
    </template>
  </Drawer>`,
  setup() {
    // 危险操作弹窗默认聚焦取消，键盘确认需要主动切换到确认按钮。
    onBeforeUnmount(() => { if (confirmState.open) settleConfirm(false); });
    return { confirmState, settleConfirm };
  }
};
const DataTable = {
  props: ['columns', 'rows', 'max'],
  template: `<div class="browse-sample-wrap" :style="{maxHeight: (max||360)+'px'}"><table class="browse-sample-table"><thead><tr><th v-for="c in columns">{{c}}</th></tr></thead>
    <tbody><tr v-for="r in rows"><td v-for="v in r">{{v === null ? 'NULL' : v}}</td></tr></tbody></table></div>`
};

// ------------------------------------------------------------ 管理总览
const Home = {
  template: `<div class="page-heading">
    <div class="heading-left"><h1 class="page-title">管理总览</h1><p class="page-desc">统一管理报告资产、业务资源与系统权限。</p></div>
  </div>
  <div class="dashboard-grid dashboard-grid-overview">
    <section class="card entry-panel">
      <div class="card-head entry-head">
        <div><h2 class="card-title">管理入口</h2><div class="card-subtitle">常用配置与管理功能，快速进入对应工作台</div></div>
      </div>
      <div class="card-body">
        <div class="entry-grid">
          <a v-for="entry in entries" :key="entry.page" :href="'#'+entry.page" class="entry-card" role="button" tabindex="0" :aria-label="'进入'+entry.label">
            <div class="entry-icon" v-html="picon(entry.icon)"></div>
            <div class="entry-copy"><div class="entry-title">{{entry.label}}</div><div class="entry-desc">{{entry.description}}</div></div>
          </a>
        </div>
      </div>
    </section>
    <section class="card" :aria-busy="loading">
      <div class="card-head"><div><h2 class="card-title">最近报告</h2><div class="card-subtitle">{{admin ? '所有用户最近生成的报告' : '你最近生成的报告'}}</div></div></div>
      <div class="card-body">
        <div class="recent-list">
          <template v-if="list.length">
            <a v-for="r in list.slice(0,5)" :key="r.id" :href="reportPath(r)" target="_blank" rel="noopener" class="report-row">
              <div class="report-icon" v-html="picon('chart')"></div>
              <div class="report-row-main">
                <div class="report-row-title" :title="r.name">{{r.name}}</div>
                <div class="report-row-sub" v-if="r.template_name && r.template_name !== r.name" :title="r.template_name">{{r.template_name}}</div>
              </div>
              <div class="report-date"><time :datetime="r.created_at">{{fmtTime(r.created_at)}}</time></div>
              <div class="row-arrow" v-html="picon('arrow')"></div>
            </a>
          </template>
          <div v-else-if="loading" class="empty-state" role="status">正在加载报告…</div>
          <div v-else-if="loadError" class="empty-state" role="alert">报告加载失败。<button type="button" class="btn btn-sm" @click="load">重试</button></div>
          <div v-else class="empty-state" role="status">还没有报告，生成的报告会出现在这里。</div>
        </div>
      </div>
    </section>
  </div>`,
  setup() {
    const reports = useCollection('/api/reports');
    // 首页与侧栏使用同样的管理权限，避免员工看到无法打开的管理入口。
    const admin = computed(isAdmin);
    const entries = computed(() => [
      { page: 'datasources', label: '数据源', icon: 'database', description: '维护连接和取数配置', visible: admin.value },
      { page: 'datasets', label: '业务场景', icon: 'grid', description: admin.value ? '维护业务描述、分析思路和可用数据' : '查看已授权的业务范围、分析思路和数据', visible: true },
      { page: 'templates', label: '报告模板', icon: 'file', description: '查看模板用途和报告章节', visible: true },
      { page: 'reports', label: '报告库', icon: 'chart', description: '查阅和下载已有报告', visible: true },
      { page: 'styles', label: '报告样式', icon: 'palette', description: '预览报告版式和设置样式规则', visible: true },
      { page: 'perms', label: '员工与授权', icon: 'lock', description: '维护员工和数据访问权限', visible: admin.value },
      { page: 'mine', label: '我的权限与接入', icon: 'key', description: '查看个人权限和接入指引', visible: canVisitMine() }
    ].filter(entry => entry.visible !== false));
    watch(reportRevision, reports.load);
    return { ...reports, admin, entries, fmtTime, picon, reportPath };
  }
};

async function loadMeta() { state.meta = await api('/api/meta'); }

// ------------------------------------------------------------ 数据源
function emptyDs() {
  return { id: null, name: '', type: 'mysql', description: '', enabled: true, secret: '', has_secret: false,
    host: '', port: '', database: '', username: '', service_name: '', sid: '', schema: '', base_url: '', records_path: '',
    auth_header: 'Authorization', auth_scheme: 'Bearer', headersTxt: '{}', endpointsTxt: '{}', extraTxt: '{}', scenarioTablesTxt: '[]' };
}
const DB_KEYS = ['host', 'port', 'database', 'username', 'service_name', 'sid'];
const API_KEYS = ['base_url', 'records_path', 'auth_header', 'auth_scheme'];
function dsToForm(d) {
  const f = emptyDs(), cfg = { ...(d.config || {}) };
  Object.assign(f, { id: d.id, name: d.name, type: d.type, description: d.description, enabled: d.enabled, has_secret: d.has_secret });
  [...DB_KEYS, ...API_KEYS].forEach(k => { if (cfg[k] != null) { f[k] = cfg[k]; delete cfg[k]; } });
  // 已保存在高级配置中的 Oracle Schema 自动回填到独立输入框。
  if (d.type === 'oracle') { f.schema = cfg.schema || ''; delete cfg.schema; }
  f.headersTxt = pretty(cfg.headers); delete cfg.headers;
  f.endpointsTxt = pretty(cfg.endpoints); delete cfg.endpoints;
  // 场景选表授权单独呈现，连接参数和密钥仍由数据源编辑器维护。
  f.scenarioTablesTxt = pretty(cfg.scenario_tables || []); delete cfg.scenario_tables;
  f.extraTxt = pretty(cfg);
  return f;
}
function formToDs(f) {
  const cfg = jsonOrThrow(f.extraTxt, '高级配置');
  try {
    const tables = JSON.parse(f.scenarioTablesTxt.trim() || '[]');
    if (!Array.isArray(tables)) throw new Error();
    cfg.scenario_tables = tables;
  } catch (e) {
    throw new Error('可建场景的表须填写 JSON 数组。');
  }
  if (f.type === 'api') {
    API_KEYS.forEach(k => { if (f[k] !== '' && f[k] != null) cfg[k] = f[k]; });
    cfg.headers = jsonOrThrow(f.headersTxt, '请求头');
    cfg.endpoints = jsonOrThrow(f.endpointsTxt, '接口定义');
  } else {
    DB_KEYS.forEach(k => { if (f[k] !== '' && f[k] != null) cfg[k] = k === 'port' ? Number(f[k]) : f[k]; });
    // 专用字段优先，留空时仍允许通过旧的高级配置方式填写。
    if (f.type === 'oracle' && f.schema) cfg.schema = f.schema;
  }
  const body = { name: f.name, type: f.type, description: f.description, enabled: f.enabled, config: cfg };
  if (f.secret) body.secret = f.secret;
  return body;
}
const DsBrowser = {
  components: { Drawer, DataTable }, props: ['ds'], emits: ['close'],
  template: `<Drawer :title="'浏览：' + ds.name" sub="数据对象与样本信息" wide @close="$emit('close')">
    <div class="browse-tabs" role="group" aria-label="数据源浏览方式">
      <button type="button" class="browse-tab" :class="{active:tab==='tables'}" @click="tab='tables'">表视图</button>
      <button type="button" class="browse-tab" :class="{active:tab==='sql'}" @click="tab='sql'">SQL 查询</button></div>
    <div class="browse-workspace">
      <aside class="browse-sidebar">
        <label class="browse-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>
          <input v-model="kw" aria-label="搜索表或视图" placeholder="搜索表或视图"></label>
        <div class="browse-object-list" :aria-busy="loadingTables">
          <button v-for="t in shown" :key="t.name" type="button" class="browse-object-item" :class="{active:cur===t.name}" @click="open(t.name)">
            <span class="browse-object-copy"><span class="browse-object-name">{{t.name}}</span><span class="browse-object-desc" v-if="t.comment">{{t.comment}}</span></span>
            <span class="browse-object-type">{{OBJECT_LABEL[t.kind] || '表'}}</span></button>
          <div class="browse-object-empty" v-if="!shown.length" style="display:block" role="status">
            <template v-if="tableError">{{tableError}} <button type="button" class="btn btn-sm" @click="loadTables">重试</button></template>
            <template v-else>{{loadingTables ? '正在加载…' : kw ? '没有匹配的数据对象' : '无可浏览的表或视图'}}</template></div>
        </div>
        <div class="small muted" style="padding:0 3px">{{shown.length}} 个对象</div>
      </aside>
      <section class="browse-main" v-if="tab==='tables'">
        <template v-if="desc">
          <div class="browse-context-bar"><code>{{desc.table}}</code><span class="browse-row-count">行数 {{desc.row_count ?? '未知'}}</span><span class="browse-context-note">{{desc.profile_basis}}</span></div>
          <section class="browse-section">
            <div class="browse-section-head"><span>字段画像</span><small>{{profileRows.length}} 个字段 · 样本画像</small></div>
            <div class="browse-field-table-wrap" style="height:auto;max-height:300px"><table class="browse-table">
              <colgroup><col style="width:15%"><col style="width:10%"><col style="width:19%"><col style="width:12%"><col style="width:9%"><col style="width:9%"><col style="width:26%"></colgroup>
              <thead><tr><th scope="col">字段</th><th scope="col">类型</th><th scope="col">注释</th><th scope="col">推断</th><th scope="col">空值率</th><th scope="col">去重</th><th scope="col">范围 / 高频值</th></tr></thead>
              <tbody><tr v-for="p in profileRows" :key="p.column"><td class="mono">{{p.column}}</td><td>{{p.type}}</td><td>{{p.comment || '—'}}</td>
                <td><span class="browse-infer-chip">{{p.kind}}</span></td><td>{{p.null_ratio==null?'':(p.null_ratio*100).toFixed(1)+'%'}}</td><td>{{p.distinct}}</td>
                <td class="browse-range">{{p.min!=null ? p.min+' ~ '+p.max : ''}}{{p.top_values ? p.top_values.slice(0,5).map(x=>x.value).join('、') : ''}}</td></tr></tbody></table></div>
          </section>
          <section class="browse-section browse-sample-section">
            <div class="browse-section-head"><span>样本数据</span><small>展示前 {{(desc.sample_rows || []).length}} 条记录</small></div>
            <DataTable :columns="desc.sample_columns" :rows="desc.sample_rows" :max="260"/>
          </section>
        </template>
        <div v-else-if="profileError" class="inline-note err" role="alert">{{profileError}} <button type="button" class="btn btn-sm" @click="open(cur)">重试</button></div>
        <div v-else class="browse-context-note" role="status">{{profileLoading ? '正在读取字段画像…' : '选择表或视图，查看字段和数据画像'}}</div>
      </section>
      <section class="browse-main" v-else>
        <div class="browse-context-bar"><code>{{cur || ds.name}}</code><span class="browse-row-count" v-if="res">返回 {{res.row_count}} 行{{res.truncated?'（已截断）':''}}</span><span class="browse-context-note">{{ds.type ? (DS_LABEL[ds.type] || ds.type) : ''}} · 只读查询</span></div>
        <div class="browse-sql-panel">
          <div class="browse-sql-toolbar"><div class="browse-section-head"><span>SQL 编辑器</span><small>支持当前数据源查询方言</small></div>
            <button type="button" class="btn btn-primary btn-sm" @click="query" :disabled="querying">{{querying ? '正在执行…' : '执行查询'}}</button></div>
          <textarea class="browse-sql-editor" v-model="sql" spellcheck="false" aria-label="只读 SQL" placeholder="SELECT ..."></textarea>
          <div class="browse-sql-status" role="status">{{sqlStatus}}</div>
          <div class="browse-sql-results" v-if="res">
            <div class="browse-section-head"><span>查询结果预览</span><small>返回 {{res.row_count}} 行</small></div>
            <DataTable :columns="res.columns" :rows="res.rows" :max="480"/>
          </div>
        </div>
      </section>
    </div>
  </Drawer>`,
  setup(props) {
    const tab = ref('tables'), kw = ref(''), desc = ref(null), cur = ref('');
    const profileLoading = ref(false), profileError = ref('');
    const sql = ref(''), res = ref(null), querying = ref(false), queryError = ref('');
    const path = `/api/datasources/${props.ds.id}`;
    const { list: tables, loading: loadingTables, loadError: tableError, load: loadTables } = useCollection(path + '/tables');
    const shown = computed(() => tables.value.filter(t => matches(kw.value, t.name, t.comment, OBJECT_LABEL[t.kind])));
    const profileRows = computed(() => {
      if (!desc.value) return [];
      const types = Object.fromEntries((desc.value.columns || []).map(c => [c.name, c]));
      return desc.value.profile.map(p => ({ ...p, type: (types[p.column] || {}).type || '', comment: p.comment || (types[p.column] || {}).comment || '' }));
    });
    let profileRequest = 0;
    async function open(name) {
      const request = ++profileRequest;
      cur.value = name; desc.value = null;
      profileError.value = ''; profileLoading.value = true;
      try {
        const data = await api(path + `/describe?table=${encodeURIComponent(name)}&sample_rows=8`);
        // 即使切回同一对象，也只接受最后一次请求返回的画像和错误。
        if (request !== profileRequest) return;
        desc.value = data;
        if (!sql.value) sql.value = `SELECT * FROM ${name}`;
      } catch (e) { if (request === profileRequest) profileError.value = e.message; }
      finally { if (request === profileRequest) profileLoading.value = false; }
    }
    const sqlStatus = computed(() => queryError.value || (res.value
      ? `查询成功 · 返回 ${res.value.row_count} 行${res.value.truncated ? '（已截断）' : ''} · 方言 ${res.value.dialect}`
      : '执行后展示查询状态与结果，仅支持只读查询。'));
    async function query() {
      querying.value = true; queryError.value = ''; res.value = null;
      try { res.value = await api(path + '/query', { method: 'POST', body: { sql: sql.value, limit: 500 } }); }
      catch (e) { queryError.value = e.message; }
      finally { querying.value = false; }
    }
    return { tab, kw, shown, desc, cur, open, loadingTables, tableError, loadTables, profileLoading, profileError,
      sql, res, query, querying, queryError, profileRows, OBJECT_LABEL, DS_LABEL, sqlStatus };
  }
};
const Datasources = {
  components: { Drawer, DsBrowser },
  template: `
    <div class="page-heading"><div class="heading-left"><h1 class="page-title">数据源</h1><p class="page-desc">{{admin ? '管理业务场景使用的数据连接，检查连接是否可用。' : '查看已授权业务场景使用的数据连接。'}}</p></div>
      <div class="heading-actions"><button type="button" v-if="admin" class="btn btn-primary" @click="edit()">新建数据源</button><span v-else class="tag">只读 · 仅显示你有权限的数据源</span></div></div>
    <div v-if="loading" class="card collection-state" role="status">正在加载数据源…</div>
    <div v-else-if="loadError" class="card collection-state" role="alert">数据源加载失败。<button type="button" class="btn btn-sm" @click="load">重试</button></div>
    <section v-else class="card table-card"><div class="table-wrap"><table><thead><tr><th scope="col">名称</th><th scope="col">类型</th><th v-if="admin" scope="col">连接</th><th scope="col">描述</th><th scope="col">状态</th><th v-if="admin" scope="col">操作</th></tr></thead>
      <tbody><tr v-for="d in list" :key="d.id"><td style="font-weight:600;color:#262626">{{d.name}}</td><td><span class="tag tag-blue">{{DS_LABEL[d.type] || d.type}}</span></td>
        <td v-if="admin" style="font-family:ui-monospace,monospace;font-size:12px">{{addr(d)}}</td><td style="white-space:normal;min-width:260px;max-width:430px;color:#262626;line-height:1.5">{{d.description || '—'}}</td>
        <td><span style="display:inline-flex;align-items:center;gap:7px;color:#262626"><i class="status-dot" :style="{background:d.enabled?'var(--color-success)':'#c9d3e0',boxShadow:d.enabled?'0 0 0 3px rgba(18,166,106,.1)':'none'}"></i>{{d.enabled?'启用':'停用'}}</span></td>
        <td v-if="admin"><div class="table-actions"><button type="button" class="btn btn-sm" @click="test(d)" :disabled="testing.has(d.id)">{{testing.has(d.id) ? '测试中…' : '测试'}}</button><button type="button" class="btn btn-sm" @click="browse=d">浏览</button><button type="button" class="btn btn-sm" @click="edit(d)">编辑</button><button type="button" class="btn btn-sm btn-danger" @click="del(d)">删除</button></div></td></tr>
        <tr v-if="!list.length"><td :colspan="admin?6:4" style="text-align:center;padding:30px;color:#98a2b3">{{admin ? '暂无数据源' : '暂无你有权限的数据源，如需开通请联系管理员'}}</td></tr></tbody></table></div>
      <div class="toolbar-card" style="display:flex;align-items:center;justify-content:space-between"><span class="small muted">共 {{list.length}} 条</span></div></section>
    <Drawer v-if="form" :title="form.id ? '编辑数据源' : '新建数据源'" :busy="!!busy" @close="form=null">
      <fieldset class="plain-fs" :disabled="busy">
      <div class="source-form-grid">
        <div class="field"><label for="ds-name">名称</label><input id="ds-name" v-model="form.name"></div>
        <div class="field"><label for="ds-type">类型</label><select id="ds-type" v-model="form.type"><option v-for="(l,k) in DS_LABEL" :value="k">{{l}}</option></select></div>
        <template v-if="form.type!=='api'">
          <div class="field"><label for="ds-host">主机</label><input id="ds-host" v-model="form.host" placeholder="10.0.0.12"></div>
          <div class="field"><label for="ds-port">端口</label><input id="ds-port" v-model="form.port" :placeholder="String(DEFAULT_PORT[form.type])"></div>
          <div class="field" v-if="form.type!=='oracle'"><label for="ds-db">数据库</label><input id="ds-db" v-model="form.database"></div>
          <div class="field" v-else><label for="ds-service">服务名 <em>或 SID</em></label><input id="ds-service" v-model="form.service_name" placeholder="ORCLPDB1"></div>
          <div class="field" v-if="form.type==='oracle'"><label for="ds-sid">SID <em>未填服务名时使用</em></label><input id="ds-sid" v-model="form.sid"></div>
          <div class="field" v-if="form.type==='oracle'"><label for="oracle-schema">Schema <em>选填</em></label>
            <input id="oracle-schema" v-model.trim="form.schema" aria-describedby="oracle-schema-hint">
            <div id="oracle-schema-hint" class="source-field-hint">留空时使用登录用户的默认 Schema。</div></div>
          <div class="field"><label for="ds-user">用户名</label><input id="ds-user" v-model="form.username"></div>
          <div class="field"><label for="ds-password">密码</label><input id="ds-password" type="password" v-model="form.secret" :placeholder="form.has_secret?'已设置，留空则不修改':''" autocomplete="new-password"></div>
          <div class="field source-field-full">
            <div class="source-label-row"><label for="datasource-extra">高级配置</label><span>选填 · JSON</span></div>
            <textarea id="datasource-extra" class="source-code-textarea" v-model="form.extraTxt" rows="3" spellcheck="false"></textarea>
            <div class="source-field-hint">可填写连接参数、超时设置、SSL 等扩展配置。</div></div>
        </template>
        <template v-else>
          <div class="field source-field-full"><label for="ds-base-url">Base URL</label><input id="ds-base-url" v-model="form.base_url" placeholder="https://api.example.com/v1"></div>
          <div class="field"><label for="ds-record-path">记录路径 <em>如 data.items</em></label><input id="ds-record-path" v-model="form.records_path"></div>
          <div class="field"><label for="ds-auth-header">鉴权请求头</label><input id="ds-auth-header" v-model="form.auth_header"></div>
          <div class="field source-field-full"><label for="ds-auth-scheme">前缀</label><input id="ds-auth-scheme" v-model="form.auth_scheme" placeholder="Bearer"></div>
          <div class="field source-field-full"><label for="ds-api-key">令牌 / API Key</label><input id="ds-api-key" type="password" v-model="form.secret" :placeholder="form.has_secret?'已设置，留空则不修改':'可选'" autocomplete="new-password"></div>
          <div class="field source-field-full"><label for="ds-endpoints">接口定义 endpoints <em>逻辑表名 → {path, method, params, body, records_path, description}</em></label>
            <textarea id="ds-endpoints" class="source-code-textarea" v-model="form.endpointsTxt" rows="7"></textarea>
            <div class="source-field-hint">数据集中的“数据表名”填写逻辑表名；查询时接口数据载入 DuckDB，以 DuckDB SQL 方言查询。</div></div>
          <div class="field"><label for="ds-headers">公共请求头 <em>JSON</em></label><textarea id="ds-headers" class="source-code-textarea" v-model="form.headersTxt" rows="3"></textarea></div>
          <div class="field"><label for="ds-other">其他配置 <em>timeout / cache_seconds / method</em></label><textarea id="ds-other" class="source-code-textarea" v-model="form.extraTxt" rows="3"></textarea></div>
        </template>
      </div>
      <section class="source-access-section">
        <button type="button" class="source-access-toggle" :aria-expanded="String(accessOpen)" @click="accessOpen=!accessOpen">
          <span class="source-access-chevron">›</span><span>开放给员工构建业务场景</span>
          <span class="source-access-state">{{accessSet ? '已配置' : '未配置'}}</span></button>
        <div class="source-access-content" v-show="accessOpen">
          <div class="field"><label for="datasource-scene-tables">可引用的表和授权范围</label>
            <div class="source-field-hint" id="datasource-scene-tables-help">为表或视图指定可引用的工号或角色。固定行范围会应用到员工基于此表创建的场景。</div>
            <textarea id="datasource-scene-tables" class="source-code-textarea" v-model="form.scenarioTablesTxt" rows="5" spellcheck="false"
              aria-describedby="datasource-scene-tables-help" placeholder='[{"table_name":"public.sales","roles":["user"],"row_filters":[]}]'></textarea></div>
        </div>
      </section>
      <div class="field source-description-field"><label for="ds-description">描述</label><textarea id="ds-description" v-model="form.description" rows="2" placeholder="描述数据来源、业务用途、数据范围及使用注意事项"></textarea></div>
      <div class="source-enable-row"><label class="source-check-label">
        <input type="checkbox" v-model="form.enabled"><span class="source-check-ui"></span>
        <span class="source-check-copy"><strong>启用</strong><small>关闭后，该数据源将不可用于新建业务场景。</small></span></label></div>
      </fieldset>
      <div class="inline-note" :class="testRes.ok?'ok':'err'" :role="testRes.ok?'status':'alert'" style="margin-top:16px">{{testRes.text}}</div>
      <template #foot><button type="button" class="btn source-test-btn" @click="testForm" :disabled="busy">{{busy==='test' ? '正在测试…' : '测试连接'}}</button>
        <div class="source-footer-actions"><button type="button" class="btn" @click="form=null" :disabled="busy">取消</button><button type="button" class="btn btn-primary" @click="save" :disabled="busy">{{busy==='save' ? '正在保存…' : '保存'}}</button></div></template>
    </Drawer>
    <DsBrowser v-if="browse" :ds="browse" @close="browse=null"/>
  `,
  setup() {
    const sources = useCollection('/api/datasources');
    const { load } = sources;
    // 保存和测试复用表单锁，空闲用 null，确保原生 disabled 布尔属性会被移除。
    const form = ref(null), browse = ref(null), busy = ref(null), testRes = ref(null), testing = reactive(new Set()), accessOpen = ref(false);
    const admin = computed(isAdmin);
    const addr = d => !d.config ? '' : d.type === 'api' ? (d.config.base_url || '') : `${d.config.host || ''}:${d.config.port || DEFAULT_PORT[d.type]}/${d.config.database || d.config.service_name || d.config.sid || ''}`;
    const accessSet = computed(() => { try { return JSON.parse(form.value.scenarioTablesTxt).length > 0; } catch (e) { return false; } });
    function edit(d) { testRes.value = null; form.value = d ? dsToForm(d) : emptyDs(); accessOpen.value = accessSet.value; }
    async function save() {
      busy.value = 'save'; testRes.value = null;
      try {
        const body = formToDs(form.value);
        const id = form.value.id;
        await api(id ? `/api/datasources/${id}` : '/api/datasources', { method: id ? 'PUT' : 'POST', body });
        toast('已保存', 'ok');
        form.value = null; load();
      } catch (e) { testRes.value = { ok: false, text: e.message }; } finally { busy.value = null; }
    }
    async function testForm() {
      busy.value = 'test'; testRes.value = null;
      try {
        const b = formToDs(form.value); b.id = form.value.id;
        const r = await api('/api/datasources/test', { method: 'POST', body: b });
        testRes.value = { ok: true, text: `连接成功 · ${r.version} · ${r.latency_ms} ms` };
      } catch (e) { testRes.value = { ok: false, text: e.message }; } finally { busy.value = null; }
    }
    async function test(d) {
      // 各行独立反馈，测试期间锁住同一个数据源的重复点击。
      testing.add(d.id);
      try {
        const r = await api(`/api/datasources/${d.id}/test`, { method: 'POST' });
        toast(`「${d.name}」连接成功：${r.version}（${r.latency_ms} ms）`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
      finally { testing.delete(d.id); }
    }
    async function del(d) {
      if (!await askConfirm({ title: '删除数据源', message: `确定删除数据源「${d.name}」吗？请确认没有业务场景正在使用该连接。`, confirmText: '确认删除' })) return;
      await run(() => api(`/api/datasources/${d.id}`, { method: 'DELETE' }), '已删除'); load();
    }
    return { ...sources, admin, form, browse, busy, testRes, testing, accessOpen, accessSet, addr, edit, save, testForm, test, del, DS_LABEL, DEFAULT_PORT };
  }
};

// ------------------------------------------------------------ 数据集
let sceneTableKey = 0;
const METRIC_OPS = [
  { value: 'sum', label: '求和（sum）' },
  { value: 'avg', label: '均值（avg）' },
  { value: 'min', label: '最小值（min）' },
  { value: 'max', label: '最大值（max）' },
  { value: 'count_distinct', label: '去重计数（count_distinct）' },
  { value: 'ratio_of_sums', label: '总和比率（ratio_of_sums）' },
  { value: 'difference_of_sums', label: '总和差额（difference_of_sums）' },
  { value: 'growth_of_sums', label: '增长率（growth_of_sums）' },
];
const BINARY_METRIC_OPS = new Set(['ratio_of_sums', 'difference_of_sums', 'growth_of_sums']);
const RATIO_METRIC_OPS = new Set(['ratio_of_sums', 'growth_of_sums']);

function metricDraftFromEntry(name = '', m = {}) {
  const extra = {};
  // 高级条件可以在 JSON 模式维护；切回表单时保留它们。
  for (const key of ['when', 'denominator_when', 'when_parameters', 'denominator_parameters']) {
    if (m[key] && Object.keys(m[key]).length) extra[key] = m[key];
  }
  return {
    id: ++sceneTableKey,
    name,
    table: m.table || '',
    op: m.op || 'sum',
    field: m.field || '',
    denominator: m.denominator || '',
    dimsTxt: (m.dimensions || []).join(', '),
    filterDimsTxt: Array.isArray(m.filter_dimensions) ? m.filter_dimensions.join(', ') : '',
    hasFilterDims: Array.isArray(m.filter_dimensions),
    scale: m.scale || 'number',
    description: m.description || '',
    extra,
  };
}
function metricsToDrafts(raw = {}) {
  return Object.entries(raw || {}).map(([name, m]) => metricDraftFromEntry(name, m || {}));
}
function draftsToMetrics(drafts = []) {
  const out = {};
  for (const row of drafts) {
    const name = (row.name || '').trim();
    if (!name) throw new Error('请填写每项官方指标的英文标识（如 revenue），或移除空白项。');
    if (!/^[a-z][a-z0-9_]{0,47}$/.test(name)) throw new Error(`指标标识「${name}」须以小写字母开头，仅含小写字母、数字和下划线。`);
    if (Object.hasOwn(out, name)) throw new Error(`官方指标标识重复：${name}`);
    const table = (row.table || '').trim();
    const field = (row.field || '').trim();
    if (!table || !field) throw new Error(`官方指标「${name}」须选择数据表并填写分子/主字段。`);
    const entry = {
      table,
      op: row.op || 'sum',
      field,
      dimensions: (row.dimsTxt || '').split(/[,，]/).map(s => s.trim()).filter(Boolean),
      scale: RATIO_METRIC_OPS.has(row.op) ? 'decimal' : (row.scale || 'number'),
      description: row.description || '',
    };
    if (BINARY_METRIC_OPS.has(entry.op)) {
      const den = (row.denominator || '').trim();
      if (!den) throw new Error(`官方指标「${name}」采用 ${entry.op} 公式，须填写分母字段。`);
      entry.denominator = den;
    }
    if (row.hasFilterDims || (row.filterDimsTxt || '').trim()) {
      entry.filter_dimensions = (row.filterDimsTxt || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
    }
    if (row.extra?.when) entry.when = row.extra.when;
    if (row.extra?.when_parameters) entry.when_parameters = row.extra.when_parameters;
    if (BINARY_METRIC_OPS.has(entry.op)) {
      if (row.extra?.denominator_when) entry.denominator_when = row.extra.denominator_when;
      if (row.extra?.denominator_parameters) entry.denominator_parameters = row.extra.denominator_parameters;
    }
    out[name] = entry;
  }
  return out;
}
function sceneTableDraft(table = {}) {
  return { table_name: '', table_description: '', ...table, key: ++sceneTableKey, expanded: false,
    columns: null, loadingColumns: false, columnError: '', row_filters: (table.row_filters || []).map(rule => ({
      column: rule.column, values: [...rule.values]
    })) };
}
function sceneFormSnapshot(f) {
  if (!f) return '';
  let metrics = f.metricsTxt || '{}';
  if (f.metricsMode === 'visual') {
    metrics = JSON.stringify((f.metricDrafts || []).map(m => ({
      name: m.name, table: m.table, op: m.op, field: m.field, denominator: m.denominator,
      dimsTxt: m.dimsTxt, filterDimsTxt: m.filterDimsTxt, scale: m.scale, description: m.description, extra: m.extra,
    })));
  }
  return JSON.stringify({
    business_scenario: f.business_scenario || '',
    datasource_id: f.datasource_id ?? null,
    business_description: f.business_description || '',
    analysis_approach: f.analysis_approach || '',
    tagsTxt: f.tagsTxt || '',
    metrics,
    enabled: !!f.enabled,
    tables: (f.tables || []).map(t => ({
      table_name: t.table_name || '',
      table_description: t.table_description || '',
      row_filters: (t.row_filters || []).map(r => ({ column: r.column || '', values: [...(r.values || [])] }))
    }))
  });
}
const filterValueLabel = value => value === null ? 'NULL（空值）' : value === '' ? '空字符串' : String(value);

const SceneFilterValues = {
  props: { source: Number, table: String, column: String, modelValue: Array },
  emits: ['update:modelValue'],
  template: `<div class="scene-values">
    <div class="scene-values-label">保留值 <span class="muted small">已选 {{modelValue.length}} 项</span></div>
    <ul v-if="modelValue.length" class="scene-selected-values" aria-label="已选保留值">
      <li v-for="value in modelValue" :key="key(value)">
        <button type="button" class="btn sm scene-value-chip" :aria-label="'取消选择 ' + label(value)" @click="toggle(value)">
          <span>{{label(value)}}</span><span class="ico" v-html="icon('close')"></span>
        </button>
      </li>
    </ul>
    <p v-if="!ready" class="field-help">先选择字段，再勾选要保留的值。</p>
    <template v-else>
      <input type="search" class="in" v-model="search" maxlength="120" :aria-label="'搜索 ' + column + ' 的候选值'" placeholder="搜索候选值">
      <div v-if="options.length" class="scene-value-options" role="group" :aria-label="column + ' 的候选值'" :aria-busy="loading">
        <label v-for="value in options" :key="key(value)" class="check">
          <input type="checkbox" :checked="selected(value)" :disabled="modelValue.length >= 100 && !selected(value)" @change="toggle(value)">
          <span>{{label(value)}}</span>
        </label>
      </div>
      <p v-if="modelValue.length >= 100" class="field-help" role="status">每个字段最多保留 100 个值。</p>
      <p v-if="loading" class="field-help" role="status">正在读取候选值…</p>
      <div v-else-if="error" class="inline-note err" role="alert">{{error}} <button type="button" class="btn link scene-values-action" @click="load(failedOffset)">重试</button></div>
      <button v-else-if="nextOffset !== null" type="button" class="btn link scene-values-action" @click="load(nextOffset)">加载更多候选值</button>
      <p v-else-if="!options.length" class="field-help" role="status">{{search.trim() ? '没有匹配的候选值。' : '当前字段没有可选值。'}}</p>
    </template>
  </div>`,
  setup(props, { emit }) {
    const options = ref([]), search = ref(''), loading = ref(false), nextOffset = ref(null), error = ref(''), failedOffset = ref(0);
    const ready = computed(() => !!(props.source && props.table && props.column));
    let controller, timer;
    const key = value => JSON.stringify(value);
    // 旧表单以文本存数字和布尔值；单列类型固定，相同字面值应显示为已选，且空值仍独立。
    const sameValue = (a, b) => a === b || (a !== null && b !== null && String(a) === String(b));
    const selected = value => props.modelValue.some(v => sameValue(v, value));
    function toggle(value) {
      if (selected(value)) emit('update:modelValue', props.modelValue.filter(v => !sameValue(v, value)));
      else if (props.modelValue.length < 100) emit('update:modelValue', [...props.modelValue, value]);
    }
    function cancel() { clearTimeout(timer); controller?.abort(); }
    async function load(offset = 0) {
      cancel();
      const request = controller = new AbortController();
      loading.value = true; error.value = ''; failedOffset.value = offset;
      const params = new URLSearchParams({ table: props.table, column: props.column, q: search.value.trim(), offset });
      try {
        const result = await api(`/api/datasources/${props.source}/values?${params}`, { signal: request.signal });
        if (request.signal.aborted) return;
        options.value = [...new Set([...(offset ? options.value : []), ...result.values])];
        nextOffset.value = result.next_offset;
      } catch (e) { if (!request.signal.aborted) error.value = e.message; }
      finally { if (!request.signal.aborted) loading.value = false; }
    }
    // 搜索换页只更新候选列表，已选值仍由父表单保存；取消旧请求避免串用字段或搜索结果。
    watch(search, () => {
      cancel();
      options.value = []; nextOffset.value = null; error.value = ''; loading.value = ready.value;
      if (ready.value) timer = setTimeout(() => load(), 350);
    });
    onMounted(() => { if (ready.value) load(); });
    onBeforeUnmount(cancel);
    return { options, search, ready, loading, nextOffset, error, failedOffset, load, toggle, selected, key, label: filterValueLabel, icon };
  }
};

const Datasets = {
  components: { Drawer, SceneFilterValues },
  template: `<div class="page-heading"><div class="heading-left heading-inline"><h1 class="page-title">业务场景</h1>
      <p class="page-desc">按业务主题找数据，查看每个场景可用于分析的数据表。</p></div></div>
    <div class="inline-note err" v-if="linkError" role="alert">无法打开分享的业务场景。{{linkError}} <button type="button" class="btn btn-quiet btn-sm" @click="openLink">重试</button></div>
    <section class="card toolbar-card"><div class="toolbar"><div class="toolbar-left"><div class="search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>
      <input type="search" v-model="kw" placeholder="搜索业务场景名称" aria-label="搜索业务场景"></div>
      <div class="search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>
      <input type="search" v-model="descKw" placeholder="搜索业务描述" aria-label="搜索业务描述"></div>
      <select class="in scene-tag-filter" v-model="tagFilter" aria-label="标签筛选">
        <option value="">标签筛选</option>
        <option v-for="t in tagOptions" :key="t" :value="t">{{t}}</option>
      </select>
      <span class="small muted" v-if="!loading && !loadError" aria-live="polite">{{shown.length}} 个场景</span></div>
      <div class="toolbar-right"><button type="button" v-if="admin" class="btn" @click="reindex">重建检索索引</button>
        <button type="button" class="btn" @click="exportExcel">导出 Excel</button>
        <button type="button" class="btn" @click="openImport">Excel 批量导入</button>
        <button type="button" class="btn btn-primary" @click="edit()">新建业务场景</button></div></div></div></section>
    <div class="empty-state" v-if="loading" role="status">正在加载业务场景…</div>
    <div class="inline-note err" v-else-if="loadError" role="alert">业务场景加载失败。<button type="button" class="btn btn-quiet btn-sm" @click="load">重试</button></div>
    <div class="empty-state" v-else-if="!shown.length">{{filtered ? '未找到匹配的场景。可以改用业务主题或常见指标搜索。' : '暂无可用的业务场景。可新建业务场景，选择授权的数据源并填写分析思路。'}}
      <div class="code-actions" style="justify-content:center"><button type="button" v-if="filtered" class="btn" @click="clearFilters">清除筛选</button>
        <button type="button" v-else class="btn" @click="edit()">新建业务场景</button></div></div>
    <div class="report-grid scene-grid" v-else>
      <article class="card library-card" v-for="d in paged" :key="d.id">
        <div class="library-title" :title="d.business_scenario">{{d.business_scenario}}</div>
        <div class="library-meta">
          <strong>业务描述：</strong><span class="value library-desc" :title="d.business_description">{{d.business_description || '—'}}</span>
          <strong>标签：</strong><span class="value" :title="(d.tags || []).join(' · ')">{{(d.tags || []).join(' · ') || '—'}}</span>
          <strong>数据表：</strong><span class="value">{{d.table_count || 0}}张</span>
          <strong>状态：</strong><span class="value">{{!d.enabled ? '停用' : d.vectorized ? '可用' : '索引待更新'}}</span></div>
        <div class="library-extra" v-if="d.analysis_file_name">
          <div class="small muted mono">{{d.analysis_file_name}}</div></div>
        <div class="library-actions"><button type="button" class="btn btn-quiet btn-sm" @click="view(d)">查看</button>
          <button type="button" v-if="canEdit(d) || d.analysis_file_name" class="btn btn-quiet btn-sm" @click="openAnalysisFile(d)">{{d.analysis_file_name ? '分析思路文件' : '添加分析思路'}}</button>
          <button type="button" v-if="canEdit(d)" class="btn btn-quiet btn-sm" @click="edit(d)">编辑</button>
          <template v-if="d.access_level === 'manage'"><button type="button" class="btn btn-quiet btn-sm" @click="sharing=d">分享</button>
            <button type="button" class="btn btn-quiet btn-sm danger-text" @click="del(d)">删除</button></template></div>
      </article>
    </div>
    <div class="pagination" v-if="pageCount">
      <span>共{{shown.length}}条</span>
      <button type="button" class="page-btn" :disabled="page===1" aria-label="上一页" @click="goPage(page-1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>
      <button type="button" v-for="p in pageItems" :key="p" class="page-btn" :class="{active: p===page}"
        :aria-label="'第 ' + p + ' 页'" :aria-current="p===page ? 'page' : null" @click="goPage(p)">{{p}}</button>
      <button type="button" class="page-btn" :disabled="page===pageCount" aria-label="下一页" @click="goPage(page+1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m10 6 6 6-6 6"/></svg></button>
    </div>
    <details class="card"><summary class="builtin-toggle" style="padding:16px 18px"><span class="caret">▾</span> <span class="builtin-count">按分析需求匹配业务场景</span></summary>
      <div class="builtin-body"><p class="small muted">描述要回答的业务问题，查找可能用到的数据。</p>
        <form style="display:flex;gap:10px;align-items:flex-end;margin:12px 0" @submit.prevent="search">
          <div class="field" style="flex:1;margin:0"><label for="scene-query">分析需求</label>
            <input id="scene-query" v-model="q" placeholder="例如：分析各渠道的销售增长与毛利变化"></div>
          <button class="btn btn-primary" type="submit" :disabled="searching || !q.trim()">{{searching ? '正在匹配…' : '匹配场景'}}</button></form>
        <div class="inline-note err" v-if="searchError" role="alert">{{searchError}}</div>
        <template v-if="sr"><div class="inline-note warn" v-for="(w, wi) in sr.warnings" :key="wi">{{w}}</div>
          <div class="report-grid" style="margin-top:12px"><article class="card library-card" v-for="h in sr.hits" :key="h.dataset.id">
            <div class="library-title" style="min-height:0;font-size:14px">{{h.dataset.business_scenario}}</div>
            <div class="muted small" style="line-height:1.7;min-height:42px">{{h.dataset.business_description || '—'}}</div>
            <div class="library-actions"><button type="button" class="btn btn-quiet btn-sm" @click="view(h.dataset)">查看场景</button></div>
            <details class="scene-hit-reason" v-if="admin"><summary class="builtin-toggle" style="margin-top:8px"><span class="caret">▾</span> <span class="small muted">查看匹配依据</span></summary>
              <div class="small muted" style="margin-top:6px">关键词 {{(h.matched_terms || []).join('、') || '—'}} · 综合分 {{h.rrf}} · 向量 {{h.vector_score ?? '—'}} · 关键词分 {{h.keyword_score ?? '—'}}</div></details>
          </article></div>
          <p class="small muted" v-if="!sr.hits.length">暂无匹配的场景。试试换一个业务主题或缩短描述。</p></template>
      </div>
    </details>
    <p class="small muted" v-if="!admin"><a style="color:#0073E5;text-decoration:none" href="#datasources">查看这些场景使用的数据源</a></p>
    <Drawer v-if="detail" :title="detail.business_scenario" @close="closeDetail">
      <dl class="kv scene-view-kv"><dt>业务场景</dt><dd class="business-copy">{{detail.business_description}}</dd>
        <dt>分析思路</dt><dd class="business-copy">{{detail.analysis_approach || '暂未填写'}}</dd>
        <dt v-if="detail.analysis_file_name">分析思路文件</dt><dd v-if="detail.analysis_file_name"><span class="mono">{{detail.analysis_file_name}}</span> <button type="button" class="btn btn-sm" @click="openAnalysisFile(detail)">预览文件</button></dd>
        <dt>标签</dt><dd>{{(detail.tags||[]).join('、') || '-'}}</dd>
        <dt>数据源</dt><dd>{{detail.datasource_name}}（{{DS_LABEL[detail.datasource_type]}}）</dd></dl>
      <h4 style="margin:16px 0 8px">表和视图 <small class="muted" v-if="!admin">（仅显示你有权限的对象）</small></h4>
      <div class="table-wrap" aria-label="场景表和视图"><table><thead><tr><th scope="col">名称</th><th scope="col">描述</th><th scope="col">取值范围</th></tr></thead>
        <tbody><tr v-for="t in detail.tables" :key="t.id"><td class="mono">{{t.table_name}}</td><td>{{t.table_description}}</td><td>
          <div v-for="r in t.row_filters" :key="r.column" class="scene-filter-summary"><b>{{r.column}}</b>：{{r.values.map(filterValueLabel).join('、')}}</div>
          <div v-for="r in t.source_row_filters" :key="'source-' + r.column" class="scene-filter-summary"><b>数据源 · {{r.column}}</b>：{{r.values.map(filterValueLabel).join('、')}}</div>
          <span v-if="!t.row_filters?.length && !t.source_row_filters?.length" class="muted">不限制</span></td></tr>
        <tr v-if="!detail.tables.length"><td colspan="3" style="text-align:center;padding:30px;color:#98a2b3">无</td></tr></tbody></table></div>
      <template #foot>
        <button type="button" class="btn" @click="closeDetail">关闭</button>
        <button v-if="canEdit(detail)" type="button" class="btn btn-primary" @click="edit(detail)">编辑业务场景</button>
      </template>
    </Drawer>
    <ResourceSharing v-if="sharing" kind="datasets" :resource="sharing" @close="sharing=null"/>
    <Drawer v-if="form" :title="form.id ? '编辑业务场景' : '新建业务场景'" wide :busy="busy" :backdrop-close="false" @close="closeForm">
      <div class="source-form-grid"><div class="field"><label for="scene-name">业务场景</label><input id="scene-name" class="in" v-model="form.business_scenario" placeholder="如：零售销售经营分析"></div>
        <div class="field"><label for="scene-source">数据源</label>
          <input v-if="form.access_level === 'edit'" class="in" id="scene-source" :value="form.datasource_name" readonly>
          <select v-else id="scene-source" class="in" v-model="form.datasource_id" @change="changeSource">
            <option :value="null" disabled>请选择</option>
            <option v-if="form.datasource_id && !sources.some(s => s.id === form.datasource_id)" :value="form.datasource_id" disabled>原数据源当前不可引用</option>
            <option v-for="s in sources" :key="s.id" :value="s.id">{{s.name}}（{{DS_LABEL[s.type]}}）</option>
          </select>
          <p v-if="form.access_level !== 'edit' && !sources.length" class="field-help">暂无可引用的数据源。请联系管理员配置数据源及可引用的表。</p></div></div>
      <div class="field"><label for="scene-description">业务描述 <small>说明数据范围、指标及适用的分析问题</small></label><textarea id="scene-description" class="in" v-model="form.business_description" rows="4" placeholder="请输入"></textarea></div>
      <div class="field"><label for="scene-approach">分析思路 <small>选填</small></label>
        <p class="field-help" id="scene-approach-help">说明先看什么、怎么比较、需要验证哪些假设。也可补充报告应回答的问题、适合的图表和需要切换的筛选条件。</p>
        <textarea id="scene-approach" class="in" v-model="form.analysis_approach" rows="4" aria-describedby="scene-approach-help" placeholder="例如：先比较各渠道的销售增速，再找出毛利下降的主要品类，核对促销前后的变化。"></textarea></div>
      <div class="field"><label for="scene-tags">标签 <small>用逗号分隔，帮助同事查找场景</small></label><input id="scene-tags" class="in" v-model="form.tagsTxt" placeholder="请输入"></div>
      <div class="field">
        <div class="scene-metrics-head">
          <label>官方指标 <small>登记聚合公式和允许分组维度（选填）</small></label>
          <div class="tab-row" role="group" aria-label="官方指标编辑模式">
            <button type="button" class="tab-button" :class="{active:form.metricsMode === 'visual'}" @click="switchMetricsMode('visual')">可视化编辑</button>
            <button type="button" class="tab-button" :class="{active:form.metricsMode === 'json'}" @click="switchMetricsMode('json')">JSON 源码</button>
          </div>
        </div>
        <div v-if="form.metricsError" class="inline-note err" role="alert">{{form.metricsError}}</div>
        <div v-if="form.metricsMode === 'visual'" class="scene-metrics-panel">
          <p class="field-help">供模型在明细表上做受控求和、比率和增长率计算，所有聚合均先应用数据权限与行过滤。</p>
          <div v-for="(m, idx) in form.metricDrafts" :key="m.id" class="scene-metric-row">
            <div class="scene-metric-grid">
              <label>指标标识 <input class="in mono" v-model.trim="m.name" placeholder="如 attainment"></label>
              <label>所属表
                <select class="in mono" v-model="m.table">
                  <option value="" disabled>选择表</option>
                  <option v-if="m.table && !form.tables.some(t => t.table_name === m.table)" :value="m.table">{{m.table}}</option>
                  <option v-for="t in form.tables" :key="t.key" :value="t.table_name">{{t.table_name}}</option>
                </select>
              </label>
              <label>公式类型
                <select class="in" v-model="m.op" @change="onMetricOpChange(m)">
                  <option v-for="op in METRIC_OPS" :key="op.value" :value="op.value">{{op.label}}</option>
                </select>
              </label>
              <label>{{BINARY_METRIC_OPS.has(m.op) ? '分子字段' : '度量字段'}} <input class="in mono" v-model.trim="m.field" placeholder="如 actual"></label>
              <label v-if="BINARY_METRIC_OPS.has(m.op)">分母字段 <input class="in mono" v-model.trim="m.denominator" placeholder="如 target"></label>
              <label>比例尺度
                <select class="in" v-model="m.scale" :disabled="RATIO_METRIC_OPS.has(m.op)">
                  <option value="number">数值（number）</option>
                  <option value="decimal">小数比例（decimal）</option>
                  <option value="percent">百分数（percent）</option>
                </select>
              </label>
              <label>允许分组维度 <input class="in mono" v-model="m.dimsTxt" placeholder="逗号分隔，如 region, month"></label>
              <label>说明 <input class="in" v-model="m.description" placeholder="如 实际/目标完成率"></label>
            </div>
            <div class="scene-metric-foot">
              <span v-if="m.extra?.when || m.extra?.denominator_when" class="tag tag-blue">含条件聚合（when）</span>
              <button class="btn btn-sm btn-danger" type="button" @click="form.metricDrafts.splice(idx, 1)">移除指标</button>
            </div>
          </div>
          <div class="actions"><button class="btn btn-sm" type="button" @click="addMetric" :disabled="form.metricDrafts.length >= 100">添加官方指标</button></div>
        </div>
        <div v-else>
          <textarea id="scene-metrics" class="in mono" aria-label="官方指标 JSON 源码" v-model="form.metricsTxt" rows="6" spellcheck="false"></textarea>
          <div style="margin-top:8px"><a class="btn btn-sm" :href="appPath('/api-guide')" target="_blank" rel="noopener">查看配置字段</a></div>
        </div>
      </div>
      <section v-if="form.access_level !== 'edit'" class="field" aria-labelledby="scene-tables-label"><h3 id="scene-tables-label" class="scene-tables-label">表和视图 <small class="muted">{{form.tables.length}} 项</small></h3>
        <p class="field-help">按需设置各表的取值范围。场景取数时自动应用这些条件。</p>
        <div v-for="(t,i) in form.tables" :key="t.key" class="scene-table-entry">
          <div class="scene-table-fields">
            <label>名称 <input class="in mono" v-model.trim="t.table_name" :readonly="!admin" placeholder="schema.table" @change="changeTable(t)"></label>
            <label>描述 <input class="in" v-model="t.table_description"></label>
            <button class="btn btn-sm btn-danger-text" type="button" @click="form.tables.splice(i,1)" :aria-label="'删除 ' + (t.table_name || '第 ' + (i+1) + ' 项')">删除</button>
          </div>
          <p v-if="t.source_row_filters?.length" class="field-help">
            数据源固定范围 · {{t.source_row_filters.map(r => r.column + '：' + r.values.map(filterValueLabel).join('、')).join('；')}}
          </p>
          <button class="btn link scene-filter-toggle" type="button" :aria-expanded="t.expanded" :aria-controls="'scene-filters-' + t.key"
            :disabled="!form.datasource_id || !t.table_name" @click="toggleFilters(t)">数据过滤：{{t.row_filters.length ? t.row_filters.length + ' 个字段' : '不限制'}}</button>
          <div v-show="t.expanded" :id="'scene-filters-' + t.key" class="scene-filter-editor">
            <p class="field-help">选择字段后，从表中的实际取值里勾选。不同字段的条件须同时满足。</p>
            <p v-if="t.loadingColumns" class="small muted" role="status">正在读取字段…</p>
            <div v-if="t.columnError" class="inline-note err" role="alert">{{t.columnError}} <button class="btn btn-sm" type="button" @click="loadColumns(t)">重试</button></div>
            <div v-for="(rule,j) in t.row_filters" :key="rule" class="scene-filter-rule">
              <div><label :for="'scene-column-' + t.key + '-' + j">字段</label>
                <select :id="'scene-column-' + t.key + '-' + j" class="in" :value="rule.column" @change="changeRuleColumn(rule, $event.target.value)" :disabled="!t.columns?.length">
                  <option value="" disabled>选择字段</option>
                  <option v-if="rule.column && !t.columns?.some(c => (c.source_name || c.name) === rule.column)" :value="rule.column">{{rule.column}}</option>
                  <option v-for="c in t.columns" :key="c.source_name || c.name" :value="c.source_name || c.name">{{c.source_name || c.name}}{{c.comment ? ' · ' + c.comment : ''}}</option>
                </select>
              </div>
              <SceneFilterValues v-if="t.expanded" :key="JSON.stringify([form.datasource_id, t.table_name, rule.column])"
                :source="form.datasource_id" :table="t.table_name" :column="rule.column" v-model="rule.values" />
              <button class="btn btn-sm btn-danger-text" type="button" @click="t.row_filters.splice(j,1)" :aria-label="'删除筛选条件 ' + (rule.column || (j+1))">删除</button>
            </div>
            <button class="btn btn-sm" type="button" @click="addRule(t)" :disabled="!t.columns?.some(c => !t.row_filters.some(r => r.column === (c.source_name || c.name))) || t.row_filters.length >= 20">添加字段条件</button>
          </div>
        </div>
        <div class="actions scene-table-actions"><button v-if="admin" class="btn btn-sm" type="button" @click="addTable()">手动添加</button>
          <button class="btn btn-sm" type="button" @click="pick" :disabled="!sources.some(s => s.id === form.datasource_id)">从数据源选择…</button></div>
        <div v-if="picker" class="scene-source-picker" :aria-busy="pickLoading">
          <input class="in" v-model="pickKw" type="search" aria-label="搜索数据源中的表或视图" placeholder="搜索表名、视图名或描述">
          <label v-for="t in pickShown" :key="t.name" class="check scene-pick-item"><input type="checkbox" :checked="has(t.name)" @change="togglePick(t)">
            <span class="mono">{{t.name}}</span><span class="tag">{{OBJECT_LABEL[t.kind] || '表'}}</span><span class="muted small">{{t.comment}}</span></label>
          <div v-if="pickError" class="inline-note err" role="alert">{{pickError}} <button class="btn btn-sm" type="button" @click="pick">重试</button></div>
          <div v-else-if="!pickShown.length" class="small muted" role="status">{{pickLoading ? '正在加载…' : pickKw ? '没有匹配的表或视图' : '数据源没有可选的表或视图'}}</div>
        </div>
      </section>
      <div v-if="form.access_level !== 'edit'" class="source-enable-row"><label class="source-check-label"><input type="checkbox" v-model="form.enabled"><span class="source-check-ui"></span><span class="source-check-copy"><strong>启用</strong><small>（停用后不参与检索）</small></span></label></div>
      <p v-else class="field-help">数据源、表和取值范围由场景创建人或管理员维护。</p>
      <div v-if="saveError" class="inline-note err" role="alert">{{saveError}}</div>
      <template #foot><button class="btn" type="button" @click="closeForm" :disabled="busy">取消</button><button class="btn btn-primary" type="button" @click="save" :disabled="busy">{{busy ? '正在保存…' : '保存业务场景'}}</button></template>
    </Drawer>
    <Drawer v-if="imp.open" title="Excel 批量导入业务场景" wide :busy="imp.busy" :backdrop-close="false" @close="closeImport">
      <div class="scene-import-bar">
        <p class="field-help">请使用标准导入模板（或导出已有场景修改），上传 <span class="mono">.xlsx</span> 后将先执行全量预检。</p>
        <div class="actions">
          <button type="button" class="btn btn-sm" :disabled="imp.busy" @click="downloadTemplate"><span class="ico" v-html="icon('download')"></span>下载导入模板</button>
          <button type="button" class="btn btn-sm" :disabled="imp.busy" @click="exportExcel"><span class="ico" v-html="icon('download')"></span>导出已有场景</button>
        </div>
      </div>
      <div class="scene-import-controls">
        <div class="tab-row" role="group" aria-label="导入模式">
          <button type="button" class="tab-button" :disabled="imp.busy" :class="{active:imp.mode === 'upsert'}" @click="switchImportMode('upsert')">同名更新（Upsert）</button>
          <button type="button" class="tab-button" :disabled="imp.busy" :class="{active:imp.mode === 'create_only'}" @click="switchImportMode('create_only')">仅新增（同名报错）</button>
        </div>
        <div class="scene-import-file">
          <input ref="importFileInput" type="file" accept=".xlsx" class="sr-only-file" @change="onImportFileChange">
          <button type="button" class="btn" :disabled="imp.busy" @click="pickImportFile"><span class="ico" v-html="icon('upload')"></span>{{imp.file ? '重新选择文件' : '选择 .xlsx 文件'}}</button>
          <span class="mono small muted" v-if="imp.file">{{imp.file.name}}</span>
          <span class="small muted" v-else>未选择文件（最大 5 MB，单批最多 200 个场景）</span>
        </div>
      </div>
      <div v-if="imp.error" class="inline-note err" role="alert">{{imp.error}}</div>
      <div v-if="imp.busy && !imp.preview" class="collection-state" role="status">正在解析并预检 Excel…</div>
      <div v-if="imp.preview" class="scene-import-preview" aria-live="polite">
        <div class="inline-note" :class="imp.preview.ok ? (imp.preview.summary.warning_count ? 'warn' : 'ok') : 'err'">
          <template v-if="imp.preview.ok">预检通过：共 {{imp.preview.summary.total}} 个场景（新增 {{imp.preview.summary.create_count}}，更新 {{imp.preview.summary.update_count}}<template v-if="imp.preview.summary.warning_count">，告警 {{imp.preview.summary.warning_count}}</template>）。</template>
          <template v-else>预检未通过：共 {{imp.preview.summary.total}} 个场景，发现 {{imp.preview.summary.error_count}} 处错误，请修正后重新上传。</template>
        </div>
        <div v-if="workbookErrors.length" class="inline-note err" role="alert">
          <div v-for="(err, idx) in workbookErrors" :key="idx">{{err.message}}</div>
        </div>
        <div v-if="imp.preview.items.length" class="table-wrap" aria-label="导入预检明细">
          <table class="scene-import-table">
            <thead><tr><th scope="col">行号</th><th scope="col">业务场景</th><th scope="col">操作</th><th scope="col">数据源</th><th scope="col">数据表</th><th scope="col">官方指标</th><th v-if="admin" scope="col">授权</th><th scope="col">校验说明</th></tr></thead>
            <tbody>
              <tr v-for="item in imp.preview.items" :key="item.index">
                <td class="mono">{{item.row}}</td>
                <td><b>{{item.business_scenario || '—'}}</b></td>
                <td><span class="tag" :class="item.action === 'create' ? 'tag-green' : item.action === 'update' ? 'tag-blue' : 'tag-red'">{{item.action === 'create' ? '新增' : item.action === 'update' ? '更新' : '错误'}}</span></td>
                <td>{{item.datasource_name || '—'}}</td>
                <td class="mono">{{item.table_count}} 张</td>
                <td class="mono">{{item.metric_count}} 项</td>
                <td v-if="admin" class="small">{{formatImportGrants(item.grants)}}</td>
                <td class="small">
                  <div v-for="(err, ei) in item.errors" :key="'e' + ei" class="scene-import-err">{{err}}</div>
                  <div v-for="(warn, wi) in item.warnings" :key="'w' + wi" class="scene-import-warn">{{warn}}</div>
                  <span v-if="!item.errors.length && !item.warnings.length" class="muted">正常</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <template #foot>
        <button class="btn" type="button" @click="closeImport" :disabled="imp.busy">取消</button>
        <button class="btn btn-primary" type="button" @click="confirmImport" :disabled="imp.busy || !imp.preview?.ok || !imp.preview?.summary?.total">{{imp.busy ? '正在导入…' : '确认导入'}}</button>
      </template>
    </Drawer>
    <Drawer v-if="analysisDoc.open" :title="'分析思路文件 · ' + analysisDoc.scenarioName" wide :busy="analysisDoc.busy" @close="closeAnalysisFile">
      <input ref="analysisFileInput" type="file" accept=".md,text/markdown" class="sr-only-file" @change="onAnalysisFileChange">
      <div v-if="analysisDoc.loading" class="collection-state" role="status">正在读取分析思路文件…</div>
      <div v-else-if="analysisDoc.error && !analysisDoc.fileName" class="inline-note err" role="alert">
        {{analysisDoc.error}}
        <button type="button" class="btn btn-sm" @click="loadAnalysisFile(analysisDoc.datasetId)">重试</button>
      </div>
      <template v-else-if="analysisDoc.fileName">
        <div class="scene-md-bar">
          <div class="scene-md-meta">
            <b class="mono">{{analysisDoc.fileName}}</b>
            <span v-if="analysisDoc.updatedAt" class="small muted">更新于 <time :datetime="analysisDoc.updatedAt">{{fmtTime(analysisDoc.updatedAt)}}</time></span>
          </div>
          <div class="actions">
            <div class="tab-row" role="group" aria-label="查看模式">
              <button type="button" class="tab-button" :class="{active:!analysisDoc.rawMode}" @click="analysisDoc.rawMode = false">预览</button>
              <button type="button" class="tab-button" :class="{active:analysisDoc.rawMode}" @click="analysisDoc.rawMode = true">Markdown 源码</button>
            </div>
            <button type="button" class="btn btn-sm" :disabled="analysisDoc.busy" @click="downloadAnalysisFile"><span class="ico" v-html="icon('download')"></span>下载 .md</button>
            <button v-if="!analysisDoc.readOnly" type="button" class="btn btn-sm" :disabled="analysisDoc.busy" @click="pickAnalysisFile"><span class="ico" v-html="icon('upload')"></span>{{analysisDoc.busy ? '处理中…' : '重新上传'}}</button>
            <button v-if="!analysisDoc.readOnly" type="button" class="btn btn-sm btn-danger" :disabled="analysisDoc.busy" @click="removeAnalysisFile">删除文件</button>
          </div>
        </div>
        <div v-if="analysisDoc.error" class="inline-note err" role="alert">{{analysisDoc.error}}</div>
        <pre v-if="analysisDoc.rawMode" class="scene-md-raw mono">{{analysisDoc.markdown}}</pre>
        <div v-else-if="analysisDoc.renderedHtml" class="template-prose template-reader scene-md-preview" v-html="analysisDoc.renderedHtml"></div>
        <template v-else>
          <p v-if="analysisDoc.renderFailed" class="inline-note warn" role="status">Markdown 排版加载失败，已切换纯文本展示。</p>
          <pre class="template-fallback scene-md-raw mono">{{analysisDoc.markdown}}</pre>
        </template>
      </template>
      <div v-else class="collection-state">
        <span class="empty-icon" v-html="icon('tpl')"></span>
        <h2>尚未添加分析思路文件</h2>
        <p>仅支持上传 UTF-8 编码的 <span class="mono">.md</span> 文件（最大 1 MB）。每个业务场景绑定一份文件，重新上传将直接替换。</p>
        <div v-if="analysisDoc.error" class="inline-note err" role="alert">{{analysisDoc.error}}</div>
        <button v-if="!analysisDoc.readOnly" type="button" class="btn btn-primary" :disabled="analysisDoc.busy" @click="pickAnalysisFile">
          <span class="ico" v-html="icon('upload')"></span>{{analysisDoc.busy ? '正在上传…' : '选择 .md 文件上传'}}
        </button>
      </div>
      <template #foot>
        <button class="btn" type="button" @click="closeAnalysisFile" :disabled="analysisDoc.busy">关闭</button>
      </template>
    </Drawer>
  `,
  setup() {
    const scenes = useCollection('/api/datasets');
    const { load } = scenes;
    const sources = ref([]), form = ref(null), busy = ref(false), q = ref(''), sr = ref(null), picker = ref(null), pickKw = ref(''), detail = ref(null);
    const kw = ref(''), descKw = ref(''), tagFilter = ref(''), page = ref(1);
    const searching = ref(false), searchError = ref(''), saveError = ref('');
    const sharing = ref(null);
    const pickLoading = ref(false), pickError = ref('');
    const initialSnapshot = ref('');
    const formDirty = computed(() => !!form.value && sceneFormSnapshot(form.value) !== initialSnapshot.value);
    const shown = computed(() => scenes.list.value.filter(d => matches(kw.value, d.business_scenario, d.business_description, d.analysis_file_name, ...(d.tags || []))
      && matches(descKw.value, d.business_description) && (!tagFilter.value || (d.tags || []).includes(tagFilter.value))));
    const tagOptions = computed(() => [...new Set(scenes.list.value.flatMap(d => d.tags || []))].sort((a, b) => a.localeCompare(b, 'zh')));
    const filtered = computed(() => !!(kw.value.trim() || descKw.value.trim() || tagFilter.value));
    function clearFilters() { kw.value = ''; descKw.value = ''; tagFilter.value = ''; }
    const pageCount = computed(() => Math.ceil(shown.value.length / PAGE_SIZE));
    // 页码窗口与报告库一致：最多 5 个页码，当前页靠近两端时平移。
    const pageItems = computed(() => {
      const total = pageCount.value;
      const start = Math.min(Math.max(1, page.value - 2), Math.max(1, total - 4));
      return Array.from({ length: Math.min(5, total) }, (_, i) => start + i);
    });
    const paged = computed(() => shown.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
    function goPage(p) { page.value = Math.min(Math.max(1, p), pageCount.value); }
    watch([kw, descKw, tagFilter], () => { page.value = 1; });
    const admin = computed(isAdmin);
    const canEdit = d => ['manage', 'edit'].includes(d.access_level);
    const resourceLink = useResourceLink('datasets', d => { detail.value = d; });
    function closeDetail() { detail.value = null; resourceLink.closeLink(); }
    async function view(d) {
      try { detail.value = await run(() => api('/api/datasets/' + d.id)); }
      catch { /* 失败时保留列表，错误由通知显示。 */ }
    }
    onMounted(async () => {
      const available = await run(() => api('/api/datasources'));
      sources.value = available.filter(source => admin.value || source.can_build_scene);
    });
    async function edit(d) {
      picker.value = null; pickKw.value = ''; saveError.value = '';
      if (d) {
        const full = await run(() => api(`/api/datasets/${d.id}`));
        form.value = { ...full, tagsTxt: (full.tags || []).join(', '), metricsTxt: pretty(full.semantic_metrics),
          metricDrafts: metricsToDrafts(full.semantic_metrics), metricsMode: 'visual', metricsError: '',
          tables: full.tables.map(sceneTableDraft) };
      } else {
        form.value = { id: null, business_scenario: '', business_description: '', analysis_approach: '',
          datasource_id: null, tagsTxt: '', metricsTxt: '{}', metricDrafts: [], metricsMode: 'visual',
          metricsError: '', tables: [], enabled: true };
      }
      initialSnapshot.value = sceneFormSnapshot(form.value);
    }
    function switchMetricsMode(mode) {
      const f = form.value;
      if (!f || f.metricsMode === mode) return;
      f.metricsError = '';
      try {
        if (mode === 'json') {
          f.metricsTxt = pretty(draftsToMetrics(f.metricDrafts));
        } else {
          f.metricDrafts = metricsToDrafts(jsonOrThrow(f.metricsTxt, '官方指标'));
        }
        f.metricsMode = mode;
      } catch (e) { f.metricsError = e.message; }
    }
    function onMetricOpChange(m) {
      if (RATIO_METRIC_OPS.has(m.op)) m.scale = 'decimal';
      if (!BINARY_METRIC_OPS.has(m.op)) m.denominator = '';
    }
    function addMetric() {
      const firstTable = form.value?.tables?.[0]?.table_name || '';
      form.value.metricDrafts.push(metricDraftFromEntry('', { table: firstTable, op: 'sum', scale: 'number' }));
    }
    async function closeForm() {
      if (busy.value) return;
      if (!formDirty.value || await askConfirm({ title: '放弃修改', message: '放弃未保存的业务场景修改？', confirmText: '放弃修改', cancelText: '继续编辑', danger: true })) form.value = null;
    }
    async function save() {
      busy.value = true; saveError.value = '';
      const f = form.value;
      try {
        const semantic_metrics = f.metricsMode === 'visual' ? draftsToMetrics(f.metricDrafts) : jsonOrThrow(f.metricsTxt, '官方指标');
        const body = { business_scenario: f.business_scenario, business_description: f.business_description,
          analysis_approach: f.analysis_approach, tags: f.tagsTxt.split(/[,，]/).map(s => s.trim()).filter(Boolean), semantic_metrics };
        // 协作者只提交可维护的业务字段，避免覆盖管理者同时更新的表范围。
        if (f.access_level !== 'edit') {
          body.datasource_id = f.datasource_id;
          body.enabled = f.enabled;
          body.tables = f.tables.map(t => {
            if (!t.table_name.trim()) throw new Error('请为每个表或视图填写名称，或移除空白项。');
            const row_filters = t.row_filters.map(r => {
              if (!r.column || !r.values.length) throw new Error(`${t.table_name}：请选择字段并勾选保留值，或移除这条条件。`);
              return { column: r.column, values: r.values };
            });
            return { table_name: t.table_name, table_description: t.table_description, row_filters };
          });
        }
        const saved = await api(f.id ? `/api/datasets/${f.id}` : '/api/datasets', { method: f.id ? 'PUT' : 'POST', body });
        if (detail.value?.id === saved.id) detail.value = saved;
        toast('已保存', 'ok'); form.value = null; load();
      } catch (e) { saveError.value = e.message; }
      finally { busy.value = false; }
    }
    async function del(d) {
      if (!await askConfirm({ title: '删除业务场景', message: `确定删除业务场景「${d.business_scenario}」吗？其表配置、授权和分享会一并删除，关联的报告模板将解除绑定。`, confirmText: '确认删除' })) return;
      await run(() => api(`/api/datasets/${d.id}`, { method: 'DELETE' }), '已删除'); load();
    }
    async function search() {
      const query = q.value.trim();
      if (!query || searching.value) return;
      searching.value = true;
      searchError.value = '';
      sr.value = null;
      try { sr.value = await api('/api/datasets/search?q=' + encodeURIComponent(query) + '&top_k=5'); }
      catch (e) { searchError.value = e.message; }
      finally { searching.value = false; }
    }
    async function reindex() { const r = await run(() => api('/api/datasets/reindex', { method: 'POST' })); toast(`已重建：数据集 ${r.datasets}，样式规则 ${r.style_rules}，未向量化 ${r.not_vectorized}`, 'ok'); load(); }
    async function pick() {
      const draft = form.value, source = draft.datasource_id;
      picker.value = []; pickError.value = ''; pickLoading.value = true;
      const current = () => draft === form.value && source === draft.datasource_id;
      try { const data = await api(`/api/datasources/${source}/tables`); if (current()) picker.value = data; }
      catch (e) { if (current()) pickError.value = e.message; }
      finally { if (current()) pickLoading.value = false; }
    }
    const pickShown = computed(() => (picker.value || []).filter(t => matches(pickKw.value, t.name, t.comment, OBJECT_LABEL[t.kind])));
    const has = n => form.value.tables.some(t => t.table_name === n);
    function addTable(table) { form.value.tables.push(sceneTableDraft(table)); }
    function togglePick(t) { const i = form.value.tables.findIndex(x => x.table_name === t.name); if (i >= 0) form.value.tables.splice(i, 1); else addTable({ table_name: t.name, table_description: t.comment || '', source_row_filters: t.source_row_filters || [] }); }
    function changeSource() {
      picker.value = null; pickKw.value = '';
      // 普通员工按选中的数据源重新挑表，避免带入上一个连接的目录或行范围。
      if (admin.value) form.value.tables.forEach(changeTable);
      else form.value.tables = [];
    }
    function changeTable(t) {
      t.columns = null; t.columnError = ''; t.loadingColumns = false;
      // 表或数据源换了，旧值不再代表当前字段的候选；保留条件位置，提示用户重新勾选。
      t.row_filters.forEach(r => { r.values = []; });
      if (t.expanded && t.table_name && form.value.datasource_id) loadColumns(t);
    }
    async function loadColumns(t) {
      const draft = form.value, source = draft.datasource_id, table = t.table_name;
      const current = () => draft === form.value && source === draft.datasource_id && table === t.table_name;
      t.loadingColumns = true; t.columnError = '';
      try {
        const fields = await api(`/api/datasources/${source}/columns?table=${encodeURIComponent(table)}`);
        if (current()) {
          t.columns = fields;
          if (!fields.length) t.columnError = '没有读到字段，请检查源表或视图。';
        }
      } catch (e) { if (current()) t.columnError = e.message; }
      finally { if (current()) t.loadingColumns = false; }
    }
    function toggleFilters(t) {
      t.expanded = !t.expanded;
      if (t.expanded && !t.columns && !t.loadingColumns) loadColumns(t);
    }
    function changeRuleColumn(rule, column) {
      // 显式改选字段时清除旧字段的值；重新打开编辑器仍保留已保存的原值。
      if (rule.column !== column) { rule.column = column; rule.values = []; }
    }
    function addRule(t) { t.row_filters.push({ column: '', values: [] }); }
    const importFileInput = ref(null);
    const imp = reactive({ open: false, busy: false, mode: 'upsert', file: null, preview: null, error: '' });
    const workbookErrors = computed(() => (imp.preview?.errors || []).filter(e => e.row === null));
    function formatImportGrants(grants = []) {
      if (!grants.length) return '—';
      return grants.map(g => `${g.subject_type === 'role' ? '角色' : '工号'}:${g.subject}`).join('、');
    }
    function openImport() {
      Object.assign(imp, { open: true, busy: false, mode: 'upsert', file: null, preview: null, error: '' });
    }
    function closeImport() {
      if (!imp.busy) imp.open = false;
    }
    async function downloadTemplate() {
      const blob = await run(() => api('/api/datasets/template', { download: true }));
      triggerDownload(blob, '业务场景导入模板.xlsx');
    }
    async function exportExcel() {
      const blob = await run(() => api('/api/datasets/export', { download: true }));
      triggerDownload(blob, '业务场景导出.xlsx');
    }
    function pickImportFile() { importFileInput.value?.click(); }
    function onImportFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = '';
      if (!file) return;
      imp.file = file;
      runImport(true);
    }
    function switchImportMode(mode) {
      if (imp.busy || imp.mode === mode) return;
      imp.mode = mode;
      if (imp.file) runImport(true);
    }
    async function runImport(dryRun) {
      if (!imp.file || imp.busy) return;
      imp.busy = true;
      imp.error = '';
      if (dryRun) imp.preview = null;
      try {
        const body = new FormData();
        body.append('file', imp.file);
        const res = await api(`/api/datasets/import?dry_run=${dryRun ? 'true' : 'false'}&mode=${encodeURIComponent(imp.mode)}`, {
          method: 'POST',
          body,
        });
        if (dryRun) {
          imp.preview = res;
        } else {
          const s = res.summary;
          toast(`导入成功：新增 ${s.create_count}，更新 ${s.update_count}${s.grants_added ? '，授权 ' + s.grants_added + ' 条' : ''}`, 'ok');
          imp.open = false;
          load();
        }
      } catch (e) {
        if (e.data && Array.isArray(e.data.items)) imp.preview = e.data;
        imp.error = e.message;
      } finally {
        imp.busy = false;
      }
    }
    function confirmImport() { runImport(false); }
    const analysisFileInput = ref(null);
    const analysisDoc = reactive({
      open: false, loading: false, busy: false, datasetId: null, scenarioName: '',
      readOnly: false, fileName: '', markdown: '', updatedAt: '', rawMode: false,
      renderedHtml: '', renderFailed: false, error: '',
    });
    let renderMd = null;
    async function ensureMdRenderer() {
      if (renderMd) return renderMd;
      renderMd = (await loadTemplateEditor()).renderGuide;
      return renderMd;
    }
    async function renderAnalysisMarkdown(md) {
      analysisDoc.renderedHtml = '';
      analysisDoc.renderFailed = false;
      if (!md) return;
      try {
        const render = await ensureMdRenderer();
        if (analysisDoc.markdown === md) analysisDoc.renderedHtml = render(md);
      } catch {
        analysisDoc.renderFailed = true;
      }
    }
    async function loadAnalysisFile(datasetId) {
      analysisDoc.loading = true;
      analysisDoc.error = '';
      try {
        const res = await api(`/api/datasets/${datasetId}/analysis-file`);
        if (analysisDoc.datasetId !== datasetId) return;
        analysisDoc.fileName = res.analysis_file_name || '';
        analysisDoc.markdown = res.analysis_file_markdown || '';
        analysisDoc.updatedAt = res.analysis_file_updated_at || '';
        analysisDoc.readOnly = !!res.read_only;
        await renderAnalysisMarkdown(analysisDoc.markdown);
      } catch (e) {
        if (analysisDoc.datasetId === datasetId) analysisDoc.error = e.message;
      } finally {
        if (analysisDoc.datasetId === datasetId) analysisDoc.loading = false;
      }
    }
    function openAnalysisFile(d) {
      detail.value = null;
      Object.assign(analysisDoc, {
        open: true, loading: true, busy: false, datasetId: d.id, scenarioName: d.business_scenario || '',
        readOnly: !(admin.value || d.read_only === false), fileName: d.analysis_file_name || '',
        markdown: '', updatedAt: d.analysis_file_updated_at || '', rawMode: false,
        renderedHtml: '', renderFailed: false, error: '',
      });
      loadAnalysisFile(d.id);
    }
    function closeAnalysisFile() {
      if (!analysisDoc.busy) analysisDoc.open = false;
    }
    function pickAnalysisFile() { analysisFileInput.value?.click(); }
    async function onAnalysisFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = '';
      if (!file || analysisDoc.busy || !analysisDoc.datasetId) return;
      const name = (file.name || '').trim();
      if (!name.toLowerCase().endsWith('.md') || name.length <= 3) {
        analysisDoc.error = '仅支持上传 .md 格式的分析思路文件。';
        return;
      }
      if (!file.size) {
        analysisDoc.error = '分析思路文件内容不能为空。';
        return;
      }
      if (file.size > 1024 * 1024) {
        analysisDoc.error = '分析思路文件不能超过 1 MB。';
        return;
      }
      analysisDoc.busy = true;
      analysisDoc.error = '';
      try {
        const body = new FormData();
        body.append('file', file);
        const saved = await api(`/api/datasets/${analysisDoc.datasetId}/analysis-file`, { method: 'PUT', body });
        analysisDoc.fileName = saved.analysis_file_name || name;
        analysisDoc.markdown = saved.analysis_file_markdown || '';
        analysisDoc.updatedAt = saved.analysis_file_updated_at || '';
        analysisDoc.rawMode = false;
        await renderAnalysisMarkdown(analysisDoc.markdown);
        toast('分析思路文件已保存', 'ok');
        load();
      } catch (e) {
        analysisDoc.error = e.message;
      } finally {
        analysisDoc.busy = false;
      }
    }
    async function downloadAnalysisFile() {
      if (!analysisDoc.datasetId || !analysisDoc.fileName) return;
      const blob = await run(() => api(`/api/datasets/${analysisDoc.datasetId}/analysis-file?download=true`, { download: true }));
      triggerDownload(blob, analysisDoc.fileName);
    }
    async function removeAnalysisFile() {
      if (analysisDoc.busy || !analysisDoc.datasetId || !analysisDoc.fileName) return;
      if (!await askConfirm({
        title: '删除分析思路文件',
        message: `确定删除业务场景「${analysisDoc.scenarioName}」的分析思路文件「${analysisDoc.fileName}」吗？删除后该文件内容不再用于报告生成和场景匹配。`,
        confirmText: '确认删除',
      })) return;
      analysisDoc.busy = true;
      analysisDoc.error = '';
      try {
        await api(`/api/datasets/${analysisDoc.datasetId}/analysis-file`, { method: 'DELETE' });
        analysisDoc.fileName = '';
        analysisDoc.markdown = '';
        analysisDoc.updatedAt = '';
        analysisDoc.renderedHtml = '';
        analysisDoc.renderFailed = false;
        toast('已删除分析思路文件', 'ok');
        load();
      } catch (e) {
        analysisDoc.error = e.message;
      } finally {
        analysisDoc.busy = false;
      }
    }
    return { ...scenes, ...resourceLink, admin, detail, view, closeDetail, sharing, canEdit, shown, kw, descKw, tagFilter, tagOptions, filtered, clearFilters,
      page, pageCount, pageItems, paged, goPage, sources, form, busy, q, sr, searching, searchError, saveError,
      picker, pickKw, pickShown, pickLoading, pickError, edit, closeForm, save, del, search, reindex, pick, has, togglePick,
      addTable, changeSource, changeTable, loadColumns, toggleFilters, changeRuleColumn, addRule,
      switchMetricsMode, onMetricOpChange, addMetric, METRIC_OPS, BINARY_METRIC_OPS, RATIO_METRIC_OPS,
      importFileInput, imp, workbookErrors, formatImportGrants, openImport, closeImport, downloadTemplate, exportExcel,
      pickImportFile, onImportFileChange, switchImportMode, confirmImport,
      analysisFileInput, analysisDoc, openAnalysisFile, closeAnalysisFile, loadAnalysisFile, pickAnalysisFile,
      onAnalysisFileChange, downloadAnalysisFile, removeAnalysisFile, fmtTime,
      filterValueLabel, DS_LABEL, OBJECT_LABEL, icon, picon, appPath, hasMine: computed(canVisitMine) };
  }
};

// ------------------------------------------------------------ 报告模板
// 只在查看或编辑模板正文时加载本地 Markdown 编辑器。
const loadTemplateEditor = () => import(window.__SRG_TEMPLATE_EDITOR_URL__);

const TemplateDocument = {
  props: { keepOutline: Boolean, trackReading: Boolean },
  template: `<div ref="documentRoot" class="template-document"
    :class="{'has-outline': keepOutline || anchors.length, 'is-collapsed': !expanded}"
    :style="{'--template-sticky-height': stickyHeight + 'px'}">
    <aside v-if="keepOutline || anchors.length" class="template-outline" aria-label="文档目录">
      <div class="template-outline-panel">
        <button type="button" class="btn template-outline-toggle" :aria-expanded="expanded"
          :aria-controls="expanded ? 'template-outline-links' : null" @click="expanded=!expanded">
          <span class="ico" v-html="icon('indent')"></span>目录<span class="ico outline-chevron" v-html="icon('chevron')"></span>
        </button>
        <nav v-if="expanded" id="template-outline-links" aria-label="章节导航">
          <ol v-if="anchors.length"><li v-for="(anchor, index) in anchors" :key="index">
            <button type="button" class="template-outline-link" :style="{'--outline-level': anchor.level}"
              :aria-current="index === active ? 'location' : null" @click="jump(index)">{{anchor.label}}</button>
          </li></ol>
          <p v-else class="template-outline-empty">添加标题后，章节会显示在这里。</p>
        </nav>
      </div>
    </aside>
    <div class="template-document-main"><div ref="content" class="template-document-content"><slot/></div></div>
  </div>`,
  setup(props) {
    const documentRoot = ref(null), content = ref(null), anchors = ref([]), active = ref(0), stickyHeight = ref(0);
    const narrow = window.matchMedia('(max-width: 960px)');
    const expanded = ref(!narrow.matches);
    let nodes = [], headingsObserver, toolbarObserver, frame = 0, jumpScrollY = null, scrollBox = null;
    // 正文滚动容器：整页时是 .page-shell，抽屉里是抽屉主体；window 已不再滚动。
    function findScrollBox() {
      let node = documentRoot.value?.parentElement;
      while (node && node !== document.body) {
        const oy = getComputedStyle(node).overflowY;
        if (oy === 'auto' || oy === 'scroll') return node;
        node = node.parentElement;
      }
      return document.scrollingElement;
    }
    const boxTop = box => box === document.scrollingElement ? 0 : box.getBoundingClientRect().top;
    function refreshOutline() {
      // 从已排版的正文取标题，编辑与历史版本切换后会自动同步。目录使用位置区分同名章节。
      const headings = content.value.querySelectorAll(
        '.template-reading-title, :is(.template-reader-body, .ProseMirror) > :is(h1, h2, h3, h4, h5, h6)'
      );
      const previous = nodes[active.value];
      nodes = [...headings].filter(node => node.textContent.trim());
      const base = nodes.reduce((level, node) => Math.min(level, Number(node.tagName[1])), 6);
      const next = nodes.map(node => ({ label: node.textContent.trim(), level: Math.min(3, Number(node.tagName[1]) - base) }));
      if (next.length !== anchors.value.length || next.some((item, i) => item.label !== anchors.value[i].label || item.level !== anchors.value[i].level)) {
        anchors.value = next;
      }
      active.value = Math.max(0, nodes.indexOf(previous));
    }
    async function jump(index) {
      const target = nodes[index];
      if (!target) return;
      active.value = index;
      if (narrow.matches) {
        expanded.value = false;
        await nextTick();
        documentRoot.value?.querySelector('.template-outline-toggle')?.focus({ preventScroll: true });
      }
      // 滚动到固定工具栏下缘，保持标题完整露出。
      const box = scrollBox || findScrollBox();
      box.scrollBy({ top: target.getBoundingClientRect().top - boxTop(box) - stickyHeight.value - 20 });
      jumpScrollY = box.scrollTop;
    }
    function trackSection() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const box = scrollBox || findScrollBox();
        // 短文末尾可能滚不到视口顶部，点击过的章节保留高亮，直到用户继续滚动。
        if (jumpScrollY === box.scrollTop) return;
        jumpScrollY = null;
        const marker = boxTop(box) + stickyHeight.value + Math.min(140, box.clientHeight * 0.18);
        let index = 0;
        for (const [i, node] of nodes.entries()) {
          if (node.getBoundingClientRect().top > marker) break;
          index = i;
        }
        active.value = index;
      });
    }
    function onWidthChange(event) { expanded.value = !event.matches; }
    onMounted(() => {
      refreshOutline();
      headingsObserver = new MutationObserver(refreshOutline);
      headingsObserver.observe(content.value, { childList: true, characterData: true, subtree: true });
      const toolbar = documentRoot.value.closest('[data-template-workspace]')?.querySelector('[data-template-toolbar]');
      if (toolbar) {
        toolbarObserver = new ResizeObserver(() => { stickyHeight.value = toolbar.offsetHeight; });
        toolbarObserver.observe(toolbar);
      }
      narrow.addEventListener('change', onWidthChange);
      if (props.trackReading) { scrollBox = findScrollBox(); scrollBox.addEventListener('scroll', trackSection, { passive: true }); }
    });
    onBeforeUnmount(() => {
      headingsObserver?.disconnect();
      toolbarObserver?.disconnect();
      narrow.removeEventListener('change', onWidthChange);
      scrollBox?.removeEventListener('scroll', trackSection);
      cancelAnimationFrame(frame);
    });
    return { documentRoot, content, anchors, active, expanded, stickyHeight, jump, icon };
  }
};

const TemplateGuidePreview = {
  props: { markdown: String, name: String, loadingVersion: Number },
  template: `<article class="template-prose template-reader" aria-label="模板正文" @click="followFootnote">
    <h1 v-if="preview?.title" class="template-reading-title" v-html="preview.title"></h1>
    <h1 v-else class="template-reading-title">{{name}}</h1>
    <slot/>
    <p v-if="loadingVersion" class="template-reading-status muted" role="status">正在读取 v{{loadingVersion}} 正文…</p>
    <div v-else-if="preview" class="template-reader-body" v-html="preview.body"></div>
    <template v-else-if="failed">
      <p class="inline-note warn" role="status">正文排版加载失败，刷新后可重试。</p><pre class="template-fallback">{{markdown}}</pre>
    </template>
    <p v-else class="muted" role="status">正在加载正文…</p>
  </article>`,
  setup(props) {
    const render = ref(null), failed = ref(false);
    const preview = computed(() => {
      if (!render.value || props.loadingVersion) return null;
      // 先整篇渲染，确保链接和脚注仍能互相引用。再从已清理的 HTML 中取出正文首个一级标题。
      const fragment = document.createElement('template');
      fragment.innerHTML = render.value(props.markdown);
      const first = fragment.content.firstElementChild;
      const title = first?.tagName === 'H1' && first.textContent.trim() ? first.innerHTML : '';
      if (title) first.remove();
      return { title, body: fragment.innerHTML };
    });
    onMounted(async () => {
      try { render.value = (await loadTemplateEditor()).renderGuide; }
      catch { failed.value = true; }
    });
    function followFootnote(event) {
      const link = event.target.closest('a[href^="#"]');
      if (!link) return;
      // 正文的锚点只在文章内跳转，避免覆盖管理台路由所用的 URL 哈希。
      event.preventDefault();
      const fragment = link.getAttribute('href').slice(1);
      const target = event.currentTarget.querySelector('#' + CSS.escape('user-content-' + fragment));
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    }
    return { preview, failed, followFootnote };
  }
};

const TemplateGuideEditor = {
  components: { TemplateDocument },
  props: { modelValue: String, disabled: Boolean },
  emits: ['update:modelValue'],
  template: `<div class="template-editor" data-template-workspace @keydown.capture="handleEditorKeys">
    <div class="template-editor-chrome" data-template-toolbar>
      <div class="template-guide-head">
        <h2>模板正文</h2>
        <div class="template-editor-modes" role="group" aria-label="正文编辑模式">
          <button type="button" class="btn" :disabled="disabled" :aria-pressed="!sourceMode" @click="sourceMode=false">可视化编辑</button>
          <button type="button" class="btn" :disabled="disabled" :aria-pressed="sourceMode" @click="sourceMode=true">Markdown</button>
        </div>
      </div>
      <template v-if="!sourceMode">
        <div class="template-toolbar" role="group" aria-label="正文格式">
          <div class="template-history-tools">
            <button type="button" class="btn" title="撤销" aria-label="撤销" :disabled="disabled || !selection.undo" @mousedown.prevent @click="command('undo')"><span class="ico" v-html="icon('undo')"></span></button>
            <button type="button" class="btn" title="重做" aria-label="重做" :disabled="disabled || !selection.redo" @mousedown.prevent @click="command('redo')"><span class="ico" v-html="icon('redo')"></span></button>
          </div>
          <select class="in" aria-label="段落样式" :value="selection.heading || 0" :disabled="disabled || !ready || selection.code || selection.table"
            @change="command('heading', Number($event.target.value))">
            <option :value="0">正文</option>
            <option v-for="level in 6" :key="level" :value="level">标题 {{level}}</option>
          </select>
          <div v-for="(group, index) in formatGroups" :key="index" class="template-format-group">
            <button v-for="item in group" :key="item.key" type="button" class="btn" :title="item.label" :aria-label="item.label"
              :disabled="disabled || !ready || formatDisabled(item)"
              :aria-pressed="item.action ? null : !!selection[item.key]" @mousedown.prevent @click="item.key === 'link' ? openLink() : command(item.key)">
              <span class="ico" v-html="icon(item.icon || item.key)"></span>
            </button>
          </div>
        </div>
        <form v-if="linkOpen" class="template-toolbar template-context-tools" aria-label="编辑链接" @submit.prevent="applyLink"
          @keydown.esc.prevent="closeLink">
          <label for="template-link-url">链接地址</label>
          <input ref="linkInput" id="template-link-url" class="in" v-model="linkUrl" placeholder="https://…" autocomplete="off"
            :aria-invalid="!!linkError" @input="linkError=''">
          <button type="submit" class="btn" :disabled="disabled">应用</button>
          <button v-if="selection.link" type="button" class="btn" :disabled="disabled" @click="removeLink">移除链接</button>
          <button type="button" class="btn btn-sm" @click="closeLink">取消</button>
          <span v-if="linkError" class="template-tool-error" role="alert">{{linkError}}</span>
        </form>
        <div v-if="selection.table" class="template-toolbar template-table-tools" role="group" aria-label="表格操作">
          <div v-for="(group, index) in tableActions" :key="index" class="template-format-group">
            <button v-for="item in group" :key="item.key" type="button" class="btn" :disabled="disabled || selection[item.blocked]"
              :title="item.hint" @mousedown.prevent @click="command(item.key)">{{item.label}}</button>
          </div>
          <label class="template-context-field">列对齐
            <select class="in" :value="selection.tableAlign" :disabled="disabled" @change="command('tableAlign', $event.target.value)">
              <option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option>
            </select>
          </label>
          <button type="button" class="btn btn-sm btn-danger" :disabled="disabled" @mousedown.prevent @click="command('deleteTable')">删除表格</button>
          <button type="button" class="btn btn-sm" :disabled="disabled" @mousedown.prevent @click="command('exitTable')">退出表格</button>
        </div>
        <div v-if="selection.code" class="template-toolbar template-context-tools" role="group" aria-label="代码块操作">
          <label class="template-context-field">代码语言
            <select class="in" :value="selection.codeLanguage" :disabled="disabled" @change="command('codeLanguage', $event.target.value)">
              <option value="">纯文本</option>
              <option v-for="language in codeLanguages" :key="language" :value="language">{{language}}</option>
              <option v-if="selection.codeLanguage && !codeLanguages.includes(selection.codeLanguage)" :value="selection.codeLanguage">{{selection.codeLanguage}}</option>
            </select>
          </label>
          <button type="button" class="btn" @mousedown.prevent @click="copyCode">复制代码</button>
          <button type="button" class="btn btn-sm" :disabled="disabled" @mousedown.prevent @click="command('exitCode')">退出代码块</button>
        </div>
      </template>
    </div>
    <TemplateDocument :keep-outline="!sourceMode">
      <slot name="properties"/>
      <p v-if="notice" class="inline-note warn template-editor-notice" role="status">{{notice}}</p>
      <textarea v-if="sourceMode" class="in mono template-source" :value="modelValue" :disabled="disabled" rows="14" aria-label="Markdown 正文"
        @input="$emit('update:modelValue', $event.target.value)"></textarea>
      <template v-else>
        <p v-if="!ready" class="template-reader muted" role="status">正在打开可视化编辑器…</p>
        <div ref="visualRoot" class="template-prose template-sheet" :class="{'template-sheet-empty': ready && !modelValue.trim()}"
          :aria-busy="!ready" v-show="ready" @focusout="dismissSlash"></div>
      </template>
    </TemplateDocument>
    <Teleport to="body">
      <div v-if="slashItems.length && slashPosition && !disabled" ref="slashMenu" class="template-slash-menu" :style="slashPosition"
        role="group" aria-label="快速插入">
        <button v-for="(item, index) in slashItems" :key="item.key" type="button" class="template-slash-option"
          :class="{active: index === slashIndex}" @pointerenter="slashIndex=index" @mousedown.prevent @click="chooseSlash(item)">
          <span class="ico" v-html="icon(item.icon)"></span>{{item.label}}
        </button>
      </div>
    </Teleport>
  </div>`,
  setup(props, { emit }) {
    const sourceMode = ref(false), visualRoot = ref(null), ready = ref(false), notice = ref(''), selection = ref({});
    const linkOpen = ref(false), linkInput = ref(null), linkUrl = ref(''), linkError = ref('');
    const slashPosition = ref(null), slashIndex = ref(0), slashMenu = ref(null), slashDismissed = ref(false);
    const codeLanguages = ['sql', 'python', 'javascript', 'typescript', 'json', 'html', 'css', 'bash', 'yaml', 'markdown'];
    const formatGroups = [
      [{ key: 'bold', label: '加粗' }, { key: 'italic', label: '斜体' }, { key: 'strike', label: '删除线' },
        { key: 'inlineCode', label: '行内代码' }, { key: 'link', label: '链接' }],
      [{ key: 'bullet', icon: 'bullets', label: '项目列表', block: true }, { key: 'ordered', label: '编号列表', block: true },
        { key: 'task', label: '任务列表', block: true }, { key: 'outdent', label: '减少缩进', action: true },
        { key: 'indent', icon: 'indentMore', label: '增加缩进', action: true }],
      [{ key: 'quote', label: '引用', block: true }, { key: 'code', label: '代码块', block: true },
        { key: 'divider', label: '分隔线', action: true, block: true },
        { key: 'table', label: '插入表格', action: true, block: true }],
    ];
    const tableActions = [
      [{ key: 'addRowBefore', label: '添加上方行', blocked: 'aboveHeader', hint: '在当前行上方插入；表头保持首行' },
        { key: 'addRow', label: '添加下方行' }, { key: 'deleteRow', label: '删除行', blocked: 'cannotDeleteRow', hint: '删除表头后，下一行成为表头' }],
      [{ key: 'addColBefore', label: '添加左侧列' }, { key: 'addCol', label: '添加右侧列' },
        { key: 'deleteCol', label: '删除列', blocked: 'minCols', hint: '保留至少一列' }],
    ];
    const slashCommands = [
      { key: 'h1', command: 'heading', value: 1, icon: 'tpl', label: '标题 1', terms: 'heading h1 biaoti' },
      { key: 'h2', command: 'heading', value: 2, icon: 'tpl', label: '标题 2', terms: 'heading h2 biaoti' },
      { key: 'h3', command: 'heading', value: 3, icon: 'tpl', label: '标题 3', terms: 'heading h3 biaoti' },
      { key: 'bullet', icon: 'bullets', label: '项目列表', terms: '无序列表 bullet list wxlb' },
      { key: 'ordered', icon: 'ordered', label: '编号列表', terms: '有序列表 numbered list yxlb' },
      { key: 'task', icon: 'task', label: '任务列表', terms: 'todo task rw' },
      { key: 'quote', icon: 'quote', label: '引用', terms: 'quote yy' },
      { key: 'code', icon: 'code', label: '代码块', terms: 'code dmk' },
      { key: 'table', icon: 'table', label: '表格', terms: 'table bg' },
      { key: 'divider', icon: 'divider', label: '分隔线', terms: 'divider fgx' },
    ];
    const slashItems = computed(() => {
      if (!selection.value.slash || slashDismissed.value || !ready.value) return [];
      const query = selection.value.slash.query.trim().toLowerCase();
      return slashCommands.filter(item => (item.label + ' ' + item.terms).includes(query));
    });
    let editor, generation = 0, editorMarkdown;
    function formatDisabled(item) {
      if (item.key === 'indent' || item.key === 'outdent') return !selection.value[item.key];
      return (selection.value.code && item.key !== 'code') || (selection.value.table && item.block);
    }
    function command(name, value, fromSlash) {
      linkOpen.value = false;
      const applied = editor?.command(name, value, fromSlash);
      if (applied === false && !['undo', 'redo'].includes(name)) toast('当前选区无法应用此格式。', 'warn');
      return applied;
    }
    async function openLink() {
      linkUrl.value = selection.value.link || '';
      linkError.value = '';
      linkOpen.value = true;
      await nextTick();
      linkInput.value?.select();
    }
    function closeLink() { linkOpen.value = false; editor?.focus(); }
    function removeLink() { command('link', ''); }
    function applyLink() {
      const url = linkUrl.value.trim();
      try {
        if (!url || !['https:', 'http:', 'mailto:', 'tel:'].includes(new URL(url, document.baseURI).protocol)) throw new Error();
      } catch { linkError.value = '请输入有效的链接地址。'; return; }
      command('link', url);
    }
    async function copyCode() {
      try { await navigator.clipboard.writeText(editor.codeText()); toast('已复制代码', 'ok'); }
      catch { toast('无法访问剪贴板，请选中代码后复制。', 'warn'); }
    }
    function placeSlash() {
      if (!slashItems.value.length || !editor) { slashPosition.value = null; return; }
      const rect = editor.slashRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) { slashPosition.value = null; return; }
      const roomBelow = window.innerHeight - rect.bottom - 12;
      const roomAbove = rect.top - 12;
      const below = roomBelow >= 245 || roomBelow >= roomAbove;
      slashPosition.value = {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 228)) + 'px',
        [below ? 'top' : 'bottom']: (below ? rect.bottom + 6 : window.innerHeight - rect.top + 6) + 'px',
        maxHeight: Math.min(292, below ? roomBelow : roomAbove) + 'px',
      };
    }
    function dismissSlash() { slashDismissed.value = true; slashPosition.value = null; }
    function chooseSlash(item) {
      command(item.command || item.key, item.value, true);
      dismissSlash();
    }
    function handleEditorKeys(event) {
      if (props.disabled || event.isComposing || !event.target.closest('.ProseMirror')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !selection.value.code) {
        event.preventDefault();
        event.stopPropagation();
        openLink();
        return;
      }
      if (!slashItems.value.length || !slashPosition.value || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') dismissSlash();
      else if (event.key === 'Enter') chooseSlash(slashItems.value[slashIndex.value]);
      else {
        slashIndex.value = (slashIndex.value + (event.key === 'ArrowDown' ? 1 : -1) + slashItems.value.length) % slashItems.value.length;
        nextTick(() => slashMenu.value?.querySelector('.active')?.scrollIntoView({ block: 'nearest' }));
      }
    }
    function dispose() {
      generation++;
      editor?.destroy();
      editor = null;
      linkOpen.value = false;
      dismissSlash();
    }
    async function mountVisual() {
      dispose();
      const current = generation;
      ready.value = false;
      selection.value = {};
      notice.value = '';
      await nextTick();
      if (!visualRoot.value || current !== generation) return;
      const root = document.createElement('div');
      visualRoot.value.replaceChildren(root);
      editorMarkdown = props.modelValue;
      try {
        const { createGuideEditor } = await loadTemplateEditor();
        if (current !== generation) return;
        const instance = await createGuideEditor(root, editorMarkdown, markdown => {
          if (current !== generation) return;
          editorMarkdown = markdown;
          emit('update:modelValue', markdown);
        }, selected => {
          if (current !== generation) return;
          const previous = selection.value.slash;
          selection.value = selected;
          if (!selected.slash || previous?.to !== selected.slash.to || previous?.query !== selected.slash.query) {
            slashDismissed.value = false;
            slashIndex.value = 0;
          }
          nextTick(placeSlash);
        });
        // 切换模式、加载历史或离开页面后，迟到的编辑器不能覆盖当前正文。
        if (current !== generation) { instance?.destroy(); return; }
        if (!instance) {
          notice.value = '此正文含有引用式链接，请在 Markdown 模式编辑以保留链接定义。';
          sourceMode.value = true;
          return;
        }
        editor = instance;
        editor.setDisabled(props.disabled);
        ready.value = true;
      } catch {
        if (current !== generation) return;
        notice.value = '可视化编辑器无法打开此正文，可以继续使用 Markdown 编辑。';
        sourceMode.value = true;
      }
    }
    watch(sourceMode, source => { if (source) dispose(); else mountVisual(); });
    watch(() => props.modelValue, markdown => {
      // 富文本输入刚同步回来的值无需重载，历史正文和外部替换需要新编辑会话。
      if (!sourceMode.value && markdown !== editorMarkdown) mountVisual();
    });
    watch(() => props.disabled, disabled => editor?.setDisabled(disabled));
    onMounted(() => {
      mountVisual();
      window.addEventListener('resize', placeSlash);
      window.addEventListener('scroll', placeSlash, true);
    });
    onBeforeUnmount(() => {
      dispose();
      window.removeEventListener('resize', placeSlash);
      window.removeEventListener('scroll', placeSlash, true);
    });
    return { sourceMode, visualRoot, ready, notice, selection, formatGroups, tableActions, icon,
      command, codeLanguages, formatDisabled, linkOpen, linkInput, linkUrl, linkError, openLink, closeLink, removeLink, applyLink,
      copyCode, slashItems, slashPosition, slashIndex, slashMenu, chooseSlash, dismissSlash, handleEditorKeys };
  }
};

const MAX_TEMPLATE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEMPLATE_IMPORT_FILES = 50;
const FRONTMATTER_KNOWN_KEYS = new Set([
  'name', 'title', 'business_summary', 'description', 'summary', 'analysis_goal', 'user_requirement',
]);

function stripInlineMarkdown(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim();
}

function inspectTemplateMarkdown(fileName, rawText) {
  let text = String(rawText || '');
  if (text.startsWith('\ufeff')) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const base = fileName.replace(/\\/g, '/').split('/').pop().trim();
  const stem = base.toLowerCase().endsWith('.markdown')
    ? base.slice(0, -9).trim()
    : base.toLowerCase().endsWith('.md')
      ? base.slice(0, -3).trim()
      : base;

  const meta = {};
  let body = text;
  if (text.startsWith('---\n')) {
    const endPos = text.indexOf('\n---\n', 3);
    if (endPos !== -1 && endPos < 4000) {
      const header = text.slice(4, endPos);
      const rest = text.slice(endPos + 5).replace(/^\n+/, '');
      const lines = header.split('\n');
      if (header.trim() && rest.trim() && lines.length <= 30) {
        const parsed = {};
        let valid = true;
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
          if (!m) { valid = false; break; }
          let val = m[2].trim();
          if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === "'" || val[0] === '"')) {
            val = val.slice(1, -1).trim();
          }
          parsed[m[1].toLowerCase()] = val;
        }
        if (valid && Object.keys(parsed).some(k => FRONTMATTER_KNOWN_KEYS.has(k))) {
          meta.name = parsed.name || parsed.title || '';
          meta.businessSummary = parsed.business_summary || parsed.description || parsed.summary || '';
          body = rest;
        }
      }
    }
  }

  let h1 = '';
  let sectionCount = 0;
  let fence = null;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = marker[0];
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const hMatch = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (!hMatch) continue;
    if (hMatch[1] === '#' && !h1) h1 = stripInlineMarkdown(hMatch[2]);
    else if (hMatch[1] === '##') sectionCount += 1;
  }

  return {
    name: (meta.name || h1 || stem || '未命名模板').trim(),
    businessSummary: (meta.businessSummary || '').trim(),
    sectionCount,
    empty: !text.trim(),
  };
}

const Templates = {
  components: { Drawer, TemplateDocument, TemplateGuidePreview, TemplateGuideEditor },
  template: `<template v-if="!form">
      <div class="page-heading"><div class="heading-left heading-inline"><h1 ref="templateHeading" tabindex="-1" class="page-title">模板市场</h1>
        <p class="page-desc">AI 报告定制中心 · 模板资产库 · 权限内可见的全部模板</p></div></div>
      <div class="inline-note err" v-if="linkError" role="alert">无法打开分享的报告模板。{{linkError}} <button type="button" class="btn btn-quiet btn-sm" @click="openLink">重试</button></div>
      <section class="card toolbar-card"><div class="toolbar"><div class="toolbar-left"><div class="search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>
        <input type="search" v-model="kw" placeholder="搜索模版名称" aria-label="搜索模板名称"></div>
        <span v-if="!loading && !loadError" class="small muted" aria-live="polite">{{shown.length}} 个模板</span></div>
        <div class="toolbar-right"><button type="button" class="btn" @click="openImport">一键导入</button>
          <button type="button" class="btn btn-primary" @click="edit()">新建模板</button></div></div></section>
      <div class="empty-state" v-if="loading" role="status">正在加载模板…</div>
      <div class="inline-note err" v-else-if="loadError" role="alert">模板加载失败。<button type="button" class="btn btn-quiet btn-sm" @click="load">重试</button></div>
      <div class="empty-state" v-else-if="!shown.length">{{kw.trim() ? '未找到匹配的模板。试试其他关键词。' : '还没有报告模板。可以一键导入 .md 模板文件并关联业务场景，也可以新建模板。'}}
        <div class="code-actions" style="justify-content:center"><button type="button" v-if="kw.trim()" class="btn" @click="kw=''">清除搜索</button>
          <template v-else><button type="button" class="btn btn-primary" @click="openImport">一键导入</button>
            <button type="button" class="btn" @click="edit()">新建模板</button></template></div></div>
      <div class="report-grid" v-else>
        <article class="card library-card" v-for="t in paged" :key="t.id">
          <div class="library-head"><div class="library-title" :title="t.name">{{t.name}}</div>
            <span class="tag tag-blue library-version">V{{t.version}}</span></div>
          <div class="library-meta">
            <strong>业务场景：</strong><span class="value" :title="t.business_scenario">{{t.business_scenario || '—'}}</span>
            <strong>模板用途：</strong><span class="value template-purpose" :title="templatePurpose(t)">{{templatePurpose(t) || '—'}}</span>
            <strong>更新时间：</strong><span class="value"><time :datetime="t.updated_at">{{fmtTime(t.updated_at)}}</time></span>
            <strong>创建人：</strong><span class="value" :title="creator(t)">{{creator(t)}}</span></div>
          <div class="library-actions"><button type="button" class="btn btn-quiet btn-sm" @click="view(t)">查看</button>
            <button type="button" v-if="canEdit(t)" class="btn btn-quiet btn-sm" @click="view(t, true)">编辑</button>
            <template v-if="t.access_level === 'manage'"><button type="button" class="btn btn-quiet btn-sm" @click="sharing=t">分享</button>
              <button type="button" class="btn btn-quiet btn-sm danger-text" @click="del(t)">删除</button></template></div>
        </article>
      </div>
      <div class="pagination" v-if="pageCount">
        <span>共{{shown.length}}条</span>
        <button type="button" class="page-btn" :disabled="page===1" aria-label="上一页" @click="goPage(page-1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>
        <button type="button" v-for="p in pageItems" :key="p" class="page-btn" :class="{active: p===page}"
          :aria-label="'第 ' + p + ' 页'" :aria-current="p===page ? 'page' : null" @click="goPage(p)">{{p}}</button>
        <button type="button" class="page-btn" :disabled="page===pageCount" aria-label="下一页" @click="goPage(page+1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m10 6 6 6-6 6"/></svg></button>
      </div>
    </template>
    <template v-else-if="!editing">
      <section class="template-reading-page" :class="{'template-reading-wide': wideReading}" aria-label="模板阅读" data-template-workspace>
        <header class="template-reading-bar" data-template-toolbar>
          <div class="template-reading-path">
            <button type="button" class="btn" aria-label="返回模板列表" @click="closeDetail">
              <span class="ico" v-html="icon('back')"></span>报告模板
            </button>
            <span class="muted" aria-hidden="true">/</span>
            <b ref="templateHeading" tabindex="-1" :title="form.name">{{form.name}}</b>
          </div>
          <div class="template-reading-actions">
            <select v-if="form.versions?.length > 1" class="in" aria-label="正文版本" v-model="viewVersion" @change="readVersion">
              <option v-for="v in form.versions" :key="v.version" :value="v.version">v{{v.version}} · {{fmtTime(v.created_at)}}</option>
            </select>
            <span v-else class="template-reading-version">v{{viewVersion}}</span>
            <button type="button" class="btn" @click="downloadTemplateMd(form, viewVersion)">
              <span class="ico" v-html="icon('download')"></span>下载 .md
            </button>
            <button type="button" class="btn template-reading-width" :aria-pressed="wideReading" @click="wideReading=!wideReading">宽页</button>
            <button type="button" v-if="form.access_level === 'manage'" class="btn" @click="sharing=form">分享</button>
            <button type="button" v-if="canEdit(form)" class="btn btn-primary" @click="edit(form)">
              <span class="ico" v-html="icon('pencil')"></span>编辑模板
            </button>
          </div>
        </header>
        <TemplateDocument track-reading :aria-busy="versionLoading">
          <TemplateGuidePreview :name="form.name" :markdown="viewMarkdown" :loading-version="versionLoading ? viewVersion : null">
            <div class="template-reading-meta">
              <span v-if="form.business_scenario">{{form.business_scenario}}</span>
              <time v-if="viewDate" :datetime="viewDate">{{fmtTime(viewDate)}}</time>
            </div>
            <dl v-if="form.business_summary || form.analysis_goal || form.user_requirement" class="template-brief" aria-label="模板信息">
              <div><dt>模板用途</dt><dd class="business-copy">{{form.business_summary || form.analysis_goal || form.user_requirement}}</dd></div>
              <div v-if="form.business_summary && form.analysis_goal && form.analysis_goal !== form.business_summary">
                <dt>分析目标</dt><dd class="business-copy">{{form.analysis_goal}}</dd>
              </div>
            </dl>
          </TemplateGuidePreview>
        </TemplateDocument>
      </section>
    </template>
    <template v-else>
      <div class="page-heading"><div class="heading-left"><h1 ref="templateHeading" tabindex="-1" class="page-title">{{form.id ? '编辑模板' : '新建模板'}}</h1></div>
        <div class="heading-actions"><button type="button" class="btn" :disabled="busy" @click="cancelEdit">取消</button>
          <button type="button" class="btn btn-primary" @click="save" :disabled="busy || versionLoading || !form.markdown.trim()">保存模板</button></div></div>
      <section class="card template-guide" aria-label="编辑模板正文" :aria-busy="busy || versionLoading">
        <TemplateGuideEditor v-model="form.markdown" :disabled="busy || versionLoading">
          <template #properties>
            <fieldset class="template-meta" aria-label="模板信息" :disabled="busy">
              <div class="field"><label for="template-name">模板名称</label><input id="template-name" class="in" v-model="form.name" placeholder="留空时使用正文标题"></div>
              <div class="field"><label for="template-scenario">业务场景</label>
                <input v-if="form.access_level === 'edit'" id="template-scenario" class="in" :value="form.business_scenario || '未关联'" readonly>
                <select v-else id="template-scenario" class="in" v-model="form.dataset_id"><option :value="null">不关联业务场景</option>
                  <option v-if="form.dataset_id && !datasets.some(d => d.id === form.dataset_id)" :value="form.dataset_id">原场景（当前不可选）</option>
                  <option v-for="d in datasets" :key="d.id" :value="d.id">{{d.business_scenario}}</option></select></div>
              <details class="template-extra">
                <summary>业务说明与分析目标 <span class="muted">选填</span></summary>
                <div class="field"><label for="template-requirement">原始分析需求</label><input id="template-requirement" class="in" v-model="form.user_requirement" placeholder="填写需要回答的业务问题"></div>
                <div class="field"><label for="template-goal">分析目标</label><input id="template-goal" class="in" v-model="form.analysis_goal"></div>
                <div class="field"><label for="template-business-summary">业务说明</label>
                  <textarea id="template-business-summary" class="in" v-model="form.business_summary" rows="3"></textarea></div>
              </details>
            </fieldset>
          </template>
        </TemplateGuideEditor>
        <div v-if="form.versions?.length" class="template-guide-foot">
          <div class="template-version-picker">
            <label for="template-load-version">历史正文</label>
            <select id="template-load-version" class="in" v-model="historyVersion" :disabled="busy || versionLoading">
              <option v-for="v in form.versions" :key="v.version" :value="v.version">v{{v.version}} · {{fmtTime(v.created_at)}}</option>
            </select>
          </div>
          <button type="button" class="btn" @click="loadVer" :disabled="busy || versionLoading">{{versionLoading ? '正在载入…' : '载入正文'}}</button>
        </div>
      </section>
    </template>
    <ResourceSharing v-if="sharing" kind="templates" :resource="sharing" @close="sharing=null"/>
    <Drawer v-if="imp.open" title="一键导入报告模板" wide :busy="imp.busy" :backdrop-close="false" @close="closeImport">
      <div class="tpl-import-top">
        <div class="field">
          <label for="tpl-import-scenario">关联业务场景 <small>必选</small></label>
          <select id="tpl-import-scenario" class="in" v-model="imp.datasetId" :disabled="imp.busy">
            <option :value="null" disabled>请选择关联的业务场景（必选）</option>
            <option v-for="d in importScenarios" :key="d.id" :value="d.id" :disabled="d._disabled">
              {{d.business_scenario}}{{d._reason ? '（' + d._reason + '）' : ''}}
            </option>
          </select>
          <p class="field-help">导入的报告模板将直接绑定到所选业务场景；后续基于该模板生成报告时会自动校验场景一致性。</p>
        </div>
        <div class="field">
          <label>重名处理</label>
          <div class="tab-row" role="group" aria-label="重名处理">
            <button type="button" class="tab-button" :disabled="imp.busy" :class="{active:imp.mode === 'upsert'}" @click="imp.mode = 'upsert'">同名更新版本</button>
            <button type="button" class="tab-button" :disabled="imp.busy" :class="{active:imp.mode === 'create'}" @click="imp.mode = 'create'">始终新建模板</button>
          </div>
          <p class="field-help">“同名更新版本”仅对当前场景下本人创建的同名模板追加版本，不会覆盖他人模板。</p>
        </div>
      </div>
      <div v-if="!selectableScenarios.length" class="inline-note warn" role="status">
        当前没有可用的业务场景。请先在「<a href="#datasets" @click="closeImport">业务场景</a>」中新建场景，或联系管理员为您授权数据表权限。
      </div>
      <div class="tpl-import-dropzone" :class="{'is-dragging': imp.dragging}"
        @dragover.prevent="imp.dragging = true"
        @dragleave.prevent="onImportDragLeave"
        @drop.prevent="onImportDrop">
        <input ref="importFileInput" type="file" accept=".md,.markdown,text/markdown" multiple class="sr-only-file" @change="onImportFileChange">
        <p class="tpl-import-drop-title">选择或拖拽 <span class="mono">.md</span> / <span class="mono">.markdown</span> 报告模板文件到此区域</p>
        <p class="field-help">支持一次导入 1–50 个文件（单文件上限 2 MB，UTF-8 编码）；自动识别正文一级标题或 Frontmatter 作为模板名称，无标题时使用文件名。</p>
        <div class="actions">
          <button type="button" class="btn" :disabled="imp.busy" @click="pickImportFiles">
            <span class="ico" v-html="icon('upload')"></span>选择 .md 文件（可多选）
          </button>
          <button v-if="imp.items.length" type="button" class="btn btn-sm btn-danger" :disabled="imp.busy" @click="clearImportFiles">清空列表</button>
        </div>
      </div>
      <div v-if="imp.error" class="inline-note err" role="alert" style="margin-top:12px">{{imp.error}}</div>
      <div v-if="imp.items.length" class="scene-import-preview" aria-live="polite">
        <div v-if="!imp.datasetId" class="inline-note warn" role="status">请先在上方选择关联的业务场景后再确认导入。</div>
        <div class="table-wrap" aria-label="待导入模板清单">
          <table class="tpl-import-table">
            <thead><tr><th scope="col">源文件</th><th scope="col">模板名称</th><th scope="col">业务说明（选填）</th><th scope="col">预计操作</th><th scope="col">操作</th></tr></thead>
            <tbody>
              <tr v-for="item in imp.items" :key="item.id">
                <td class="small">
                  <b class="mono">{{item.fileName}}</b>
                  <div class="muted">{{fmtSize(item.fileSize)}}<span v-if="item.sectionCount"> · {{item.sectionCount}} 个章节</span></div>
                  <div v-if="item.error" class="scene-import-err">{{item.error}}</div>
                </td>
                <td><input class="in" v-model="item.name" :disabled="imp.busy" aria-label="模板名称" placeholder="请输入模板名称"></td>
                <td><input class="in" v-model="item.businessSummary" :disabled="imp.busy" aria-label="业务说明" placeholder="选填，留空沿用或自动提取"></td>
                <td><span class="tag" :class="importActionInfo(item).cls">{{importActionInfo(item).label}}</span></td>
                <td><button type="button" class="btn btn-sm btn-danger" :disabled="imp.busy" @click="removeImportItem(item.id)">移除</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <template #foot>
        <button type="button" class="btn" :disabled="imp.busy" @click="closeImport">取消</button>
        <button type="button" class="btn btn-primary" :disabled="imp.busy || !canConfirmImport" @click="confirmImport">
          {{imp.busy ? '正在导入…' : imp.items.length > 1 ? '一键导入（' + imp.items.length + ' 个）' : '确认导入'}}
        </button>
      </template>
    </Drawer>
  `,
  setup() {
    const templates = useCollection('/api/templates');
    const { load } = templates;
    const form = ref(null), datasets = ref([]), busy = ref(false), kw = ref('');
    const sharing = ref(null);
    const resourceLink = useResourceLink('templates', showDetail);
    const editing = ref(false), templateHeading = ref(null), viewVersion = ref(null), viewMarkdown = ref('');
    const versionLoading = ref(false), historyVersion = ref(null), wideReading = ref(false);
    const viewDate = computed(() => form.value?.versions?.find(v => v.version === viewVersion.value)?.created_at
      || form.value?.updated_at);
    let savedTemplate = null, loadedMarkdown = '', versionRequest = null;
    const shown = computed(() => templates.list.value.filter(t => matches(kw.value, t.name, t.business_scenario, t.business_summary, t.analysis_goal, t.user_requirement)));
    const templatePurpose = t => t.business_summary || t.analysis_goal || t.user_requirement || '';
    const page = ref(1);
    const pageCount = computed(() => Math.ceil(shown.value.length / PAGE_SIZE));
    // 页码窗口与报告库一致：最多 5 个页码，当前页靠近两端时平移。
    const pageItems = computed(() => {
      const total = pageCount.value;
      const start = Math.min(Math.max(1, page.value - 2), Math.max(1, total - 4));
      return Array.from({ length: Math.min(5, total) }, (_, i) => start + i);
    });
    const paged = computed(() => shown.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
    function goPage(p) { page.value = Math.min(Math.max(1, p), pageCount.value); }
    watch(kw, () => { page.value = 1; });
    onMounted(async () => { datasets.value = await run(() => api('/api/datasets')); });
    async function view(t, openEditor = false) {
      try {
        const full = await run(() => api(`/api/templates/${t.id}`));
        if (openEditor && canEdit(full)) await edit(full);
        else await showDetail(full);
      }
      catch { /* 请求错误由通知显示，列表可继续使用。 */ }
    }
    async function showDetail(t) {
      form.value = t;
      viewVersion.value = t.version;
      viewMarkdown.value = t.markdown;
      editing.value = false;
      await nextTick();
      scrollShellTop();
      templateHeading.value?.focus({ preventScroll: true });
    }
    function stopVersionRequest() {
      versionRequest?.abort();
      versionRequest = null;
      versionLoading.value = false;
    }
    async function closeDetail() {
      stopVersionRequest();
      form.value = null;
      resourceLink.closeLink();
      await nextTick();
      scrollShellTop();
      templateHeading.value?.focus({ preventScroll: true });
    }
    async function readVersion() {
      stopVersionRequest();
      const t = form.value, version = viewVersion.value;
      if (version === t.version) { viewMarkdown.value = t.markdown; return; }
      const request = versionRequest = new AbortController();
      versionLoading.value = true;
      try {
        const result = await api(`/api/templates/${t.id}/versions/${version}`, { signal: request.signal });
        if (versionRequest === request) viewMarkdown.value = result.markdown;
      } catch (e) {
        if (versionRequest !== request) return;
        // 失败时恢复最新正文与对应版本，避免把旧内容显示为所选版本。
        viewVersion.value = t.version;
        viewMarkdown.value = t.markdown;
        toast(e.message, 'err');
      } finally {
        if (versionRequest === request) stopVersionRequest();
      }
    }
    const canEdit = t => ['manage', 'edit'].includes(t.access_level);
    async function edit(t) {
      // 从最新版建立编辑副本。需要恢复历史内容时，可在编辑器内载入所选正文。
      stopVersionRequest();
      savedTemplate = t ? { ...t } : null;
      editing.value = true;
      form.value = t ? { ...t } : { id: null, name: '', dataset_id: null, user_requirement: '', analysis_goal: '', business_summary: '', markdown: '', version: 1 };
      historyVersion.value = form.value.version;
      loadedMarkdown = form.value.markdown;
      await nextTick();
      templateHeading.value?.focus();
    }
    async function cancelEdit() {
      stopVersionRequest();
      if (savedTemplate) await showDetail(savedTemplate);
      else { form.value = null; editing.value = false; }
    }
    async function save() {
      busy.value = true;
      const f = form.value, body = { name: f.name, markdown: f.markdown,
        user_requirement: f.user_requirement, analysis_goal: f.analysis_goal, business_summary: f.business_summary };
      if (f.access_level !== 'edit') body.dataset_id = f.dataset_id;
      // 带上开始编辑时的版本，避免覆盖别人刚保存的正文。
      if (f.id) body.expected_version = f.version;
      try {
        const t = await run(() => f.id
          ? api('/api/templates/' + f.id, { method: 'PUT', body })
          : api('/api/templates', { method: 'POST', body }), '模板已保存');
        // 保存响应已含刚提交的正文。沿用已知历史，避免后续读取失败时留在过期的编辑版本。
        const versions = f.versions || [];
        t.versions = versions.some(v => v.version === t.version)
          ? versions
          : [{ version: t.version, created_at: t.updated_at }, ...versions];
        await showDetail(t);
        load();
      } catch { /* 保留用户输入，提交错误由通知显示。 */ }
      finally { busy.value = false; }
    }
    async function del(t) {
      if (!await askConfirm({ title: '删除报告模板', message: `确定删除模板「${t.name}」吗？仍有关联报告的模板无法删除。`, confirmText: '确认删除' })) return;
      await run(() => api(`/api/templates/${t.id}`, { method: 'DELETE' }), '已删除'); load();
    }
    async function loadVer() {
      const f = form.value, version = historyVersion.value;
      if (f.markdown !== loadedMarkdown && !await askConfirm({
        title: '载入历史正文', message: '载入后会替换当前未保存的正文。', confirmText: '载入正文',
      })) return;
      const request = versionRequest = new AbortController();
      versionLoading.value = true;
      try {
        const result = await api(`/api/templates/${f.id}/versions/${version}`, { signal: request.signal });
        if (versionRequest !== request) return;
        loadedMarkdown = f.markdown = result.markdown;
        toast(`已载入 v${version} 正文`, 'ok');
      } catch (e) {
        if (versionRequest === request) toast(e.message, 'err');
      } finally {
        if (versionRequest === request) stopVersionRequest();
      }
    }
    onBeforeUnmount(stopVersionRequest);
    const admin = computed(isAdmin);

    const importFileInput = ref(null);
    let importItemSeq = 0;
    const imp = reactive({ open: false, busy: false, datasetId: null, mode: 'upsert', items: [], dragging: false, error: '' });
    const importScenarios = computed(() => datasets.value.map(d => {
      if (admin.value) return { ...d, _disabled: false, _reason: d.enabled ? '' : '已停用' };
      if (!d.enabled) return { ...d, _disabled: true, _reason: '已停用' };
      if (!d.table_count) return { ...d, _disabled: true, _reason: '无授权表' };
      return { ...d, _disabled: false, _reason: '' };
    }));
    const selectableScenarios = computed(() => importScenarios.value.filter(d => !d._disabled));
    const duplicateImportNames = computed(() => {
      if (imp.mode !== 'upsert') return new Set();
      const counts = new Map();
      for (const item of imp.items) {
        const key = (item.name || '').trim();
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
      return new Set([...counts.entries()].filter(([, c]) => c > 1).map(([k]) => k));
    });
    const canConfirmImport = computed(() => (
      !!imp.datasetId
      && imp.items.length > 0
      && imp.items.every(it => !it.error && !!(it.name || '').trim())
      && duplicateImportNames.value.size === 0
    ));
    function importActionInfo(item) {
      if (item.error) return { label: '错误', cls: 'tag-red' };
      const name = (item.name || '').trim();
      if (!name) return { label: '待填名称', cls: 'tag-orange' };
      if (imp.mode === 'upsert' && duplicateImportNames.value.has(name)) return { label: '重名冲突', cls: 'tag-red' };
      if (!imp.datasetId) return { label: '待选场景', cls: '' };
      if (imp.mode === 'upsert') {
        const meNo = state.me?.emp_no;
        const existing = templates.list.value.find(
          t => t.dataset_id === imp.datasetId && t.name === name && meNo && t.created_by === meNo
        );
        if (existing) return { label: `更新 v${existing.version + 1}`, cls: 'tag-blue' };
      }
      return { label: '新增 v1', cls: 'tag-green' };
    }
    async function openImport() {
      Object.assign(imp, { open: true, busy: false, datasetId: null, mode: 'upsert', items: [], dragging: false, error: '' });
      try { datasets.value = await api('/api/datasets'); } catch { /* 沿用已加载的场景列表 */ }
    }
    function closeImport() {
      if (!imp.busy) imp.open = false;
    }
    function pickImportFiles() { importFileInput.value?.click(); }
    function clearImportFiles() { imp.items = []; imp.error = ''; }
    function removeImportItem(id) { imp.items = imp.items.filter(x => x.id !== id); imp.error = ''; }
    function onImportDragLeave(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) imp.dragging = false;
    }
    function onImportDrop(event) {
      imp.dragging = false;
      const files = [...(event.dataTransfer?.files || [])];
      if (files.length) addImportFiles(files);
    }
    function onImportFileChange(event) {
      const files = [...(event.target?.files || [])];
      if (event.target) event.target.value = '';
      if (files.length) addImportFiles(files);
    }
    async function addImportFiles(files) {
      if (imp.busy) return;
      imp.error = '';
      const remaining = MAX_TEMPLATE_IMPORT_FILES - imp.items.length;
      if (remaining <= 0) {
        imp.error = `单次最多导入 ${MAX_TEMPLATE_IMPORT_FILES} 个报告模板文件。`;
        return;
      }
      const batch = files.slice(0, remaining);
      if (files.length > remaining) imp.error = `超出单次 ${MAX_TEMPLATE_IMPORT_FILES} 个文件上限，已截取前 ${remaining} 个文件。`;
      for (const file of batch) {
        const rawName = (file.name || '').trim();
        const low = rawName.toLowerCase();
        let error = '';
        let parsed = { name: rawName.replace(/\.(md|markdown)$/i, '') || '未命名模板', businessSummary: '', sectionCount: 0 };
        if ((!low.endsWith('.md') && !low.endsWith('.markdown')) || parsed.name.length === 0) {
          error = '仅支持 .md 或 .markdown 文件';
        } else if (!file.size) {
          error = '文件内容不能为空';
        } else if (file.size > MAX_TEMPLATE_FILE_BYTES) {
          error = '文件不能超过 2 MB';
        } else {
          try {
            const text = await file.text();
            parsed = inspectTemplateMarkdown(rawName, text);
            if (parsed.empty) error = '文件内容不能为空';
          } catch {
            error = '无法读取文件文本';
          }
        }
        imp.items.push({
          id: ++importItemSeq,
          file: markRaw(file),
          fileName: rawName || file.name,
          fileSize: file.size,
          name: parsed.name,
          businessSummary: parsed.businessSummary,
          sectionCount: parsed.sectionCount,
          error,
        });
      }
    }
    async function confirmImport() {
      if (!canConfirmImport.value || imp.busy) return;
      imp.busy = true;
      imp.error = '';
      try {
        const body = new FormData();
        body.append('dataset_id', String(imp.datasetId));
        body.append('mode', imp.mode);
        const meta = imp.items.map(it => ({
          name: it.name.trim(),
          business_summary: (it.businessSummary || '').trim(),
        }));
        body.append('items_meta', JSON.stringify(meta));
        for (const it of imp.items) body.append('files', it.file);
        const res = await api('/api/templates/import', { method: 'POST', body });
        const s = res.summary;
        toast(`已导入 ${s.total} 个模板到「${res.business_scenario}」（新增 ${s.create_count}，更新 ${s.update_count}）`, 'ok');
        imp.open = false;
        load();
      } catch (e) {
        imp.error = e.message;
      } finally {
        imp.busy = false;
      }
    }
    async function downloadTemplateMd(t, version) {
      const hasVer = version && version !== t.version;
      const query = hasVer ? `?download=true&version=${version}` : '?download=true';
      const blob = await run(() => api(`/api/templates/${t.id}${query}`, { download: true }));
      const safe = (t.name || `template-${t.id}`).replace(/[\\/:*?"<>|]+/g, '_').trim() || `template-${t.id}`;
      triggerDownload(blob, `${safe}${hasVer ? `-v${version}` : ''}.md`);
    }

    return { ...templates, ...resourceLink, admin, creator, shown, templatePurpose, page, pageCount, pageItems, paged, goPage, form, datasets, busy, kw, editing, templateHeading, sharing,
      viewVersion, viewDate, viewMarkdown, versionLoading, historyVersion, wideReading, readVersion, canEdit, view, closeDetail,
      edit, cancelEdit, save, del, loadVer, fmtTime, fmtSize, icon,
      importFileInput, imp, importScenarios, selectableScenarios, canConfirmImport, importActionInfo,
      openImport, closeImport, pickImportFiles, clearImportFiles, removeImportItem, onImportDragLeave, onImportDrop,
      onImportFileChange, confirmImport, downloadTemplateMd };
  }
};

// ------------------------------------------------------------ 报告
const ResourceSharing = {
  components: { Drawer }, props: ['resource', 'kind'], emits: ['close'],
  template: `<Drawer :title="'分享' + label" compact :busy="busy" @close="$emit('close')">
    <p class="report-modal-name">{{resource.name || resource.business_scenario}}</p>
    <div class="tab-row share-methods" role="group" aria-label="分享方式">
      <button type="button" class="tab-button" :class="{active:mode === 'people'}" :disabled="busy" @click="mode='people'">指定用户</button>
      <button type="button" class="tab-button" :class="{active:mode === 'links'}" :disabled="busy" @click="showClaimLinks">24 小时领取链接</button>
    </div>
    <template v-if="mode === 'people'">
    <div v-if="!manual && !selectedRecipient" class="report-recipient-picker">
      <div class="field share-recipient-search">
        <label for="share-recipient-search">选择接收人</label>
        <input id="share-recipient-search" class="in" ref="searchInput" type="search" v-model="query"
          maxlength="100" placeholder="搜索姓名或工号" :disabled="busy" aria-controls="share-recipient-results">
        <svg class="recipient-caret" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 9 6 6 6-6"/></svg>
      </div>
      <div id="share-recipient-results" :aria-busy="searching">
        <p v-if="searching" class="field-help" role="status">正在查找用户…</p>
        <p v-else-if="searchError" class="field-help" role="alert">用户列表加载失败。<button type="button" class="btn btn-sm" @click="search(query)">重试</button></p>
        <p v-else-if="!candidates.length" class="field-help" role="status">未找到可选用户。</p>
        <ul v-else class="report-recipient-results" aria-label="可选用户">
          <li v-for="person in candidates" :key="person.emp_no">
            <button type="button" class="btn recipient-option" :disabled="busy" @click="choose(person)">
              <b>{{person.name || person.emp_no}}</b><span v-if="person.name" class="small muted">{{person.emp_no}}</span>
            </button>
          </li>
        </ul>
      </div>
      <button type="button" class="btn btn-quiet link report-recipient-switch" @click="useManual">手动输入工号</button>
    </div>
    <form class="report-share-form" @submit.prevent="save">
      <div v-if="manual || selectedRecipient" class="field report-recipient-field">
        <label for="share-emp-no">接收人工号</label>
        <div class="report-recipient-input">
          <input id="share-emp-no" class="in" ref="recipient" v-model.trim="empNo" maxlength="256" :disabled="busy" :readonly="!manual" required>
          <button type="button" class="btn btn-quiet link report-recipient-switch" :disabled="busy" @click="useDirectory">{{manual ? '选择已有用户' : '更换'}}</button>
        </div>
        <p v-if="manual" class="field-help">请输入已登记并启用的工号。</p>
        <p v-else-if="selectedRecipient.name" class="field-help">{{selectedRecipient.name}}</p>
      </div>
      <template v-if="manual || selectedRecipient">
        <div class="field"><label for="share-access">权限</label><select id="share-access" class="in" v-model="level" :disabled="busy">
          <option value="view">可查看</option><option value="edit">可编辑</option></select></div>
        <button class="btn btn-primary" :disabled="busy || loading || loadFailed || !empNo">{{busy ? '处理中…' : '保存权限'}}</button>
      </template>
    </form>
    <p class="report-modal-hint">{{hint}}接收人使用获授权的工号登录海尔 IAM 后可打开链接。</p>
    <p v-if="error" class="inline-note err" role="alert">{{error}}</p>
    <section class="report-share-people" aria-labelledby="share-people-title" :aria-busy="loading || busy">
      <div class="section-label" id="share-people-title">已分享的用户</div>
      <p v-if="loading" class="muted" role="status">正在加载…</p>
      <button v-else-if="loadFailed" type="button" class="btn btn-sm" @click="load">重试加载</button>
      <p v-else-if="!shares.length" class="muted">尚未分享给其他用户。</p>
      <ul v-else>
        <li v-for="s in shares" :key="s.emp_no">
          <div><b>{{s.name ? s.name + '（' + s.emp_no + '）' : s.emp_no}}</b>
            <div class="small muted">{{s.access_level === 'edit' ? '可编辑' : '可查看'}}{{!s.registered ? ' · 待登记' : s.enabled ? '' : ' · 已停用'}}</div></div>
          <div class="table-actions"><button type="button" class="btn btn-sm" :aria-label="'修改 ' + s.emp_no + ' 的权限'" :disabled="busy || (s.registered && !s.enabled)" @click="choose(s)">修改</button>
            <button type="button" class="btn btn-sm btn-danger" :aria-label="'撤销 ' + s.emp_no + ' 的权限'" :disabled="busy" @click="revoke(s)">撤销</button></div>
        </li>
      </ul>
    </section>
    <div v-if="url" class="field"><label for="share-url">{{label}}链接</label>
      <input id="share-url" class="in" ref="link" :value="url" readonly @focus="$event.target.select()"></div>
    </template>
    <template v-else>
      <p class="field-help">持有链接的员工可在 24 小时内登录海尔 IAM 并领取。领取后的权限可在「指定用户」中管理。</p>
      <p class="field-help">{{hint}}</p>
      <form class="report-share-form" @submit.prevent="createClaimLink">
        <div class="field"><label for="claim-access">领取权限</label>
          <select id="claim-access" class="in" v-model="claimLevel" :disabled="busy">
            <option value="view">可查看</option><option value="edit">可编辑</option>
          </select>
        </div>
        <button class="btn btn-primary" :disabled="busy || linksLoading">{{busy ? '处理中…' : '生成领取链接'}}</button>
      </form>
      <p v-if="claimError" class="inline-note err" role="alert">{{claimError}}</p>
      <section class="report-share-people" aria-labelledby="claim-links-title" :aria-busy="linksLoading || busy">
        <h3 id="claim-links-title">有效链接</h3>
        <p v-if="linksLoading" class="muted" role="status">正在加载…</p>
        <button v-else-if="linksFailed" class="btn btn-sm" type="button" @click="loadClaimLinks">重试加载</button>
        <p v-else-if="!claimLinks.length" class="muted">尚无有效链接。</p>
        <ul v-else>
          <li v-for="entry in claimLinks" :key="entry.id">
            <div><b>{{entry.access_level === 'edit' ? '可编辑' : '可查看'}}<template v-if="entry.version"> · 版本 {{entry.version}}</template></b>
              <div class="small muted">{{expiryText(entry.expires_at)}} 到期</div></div>
            <div class="table-actions">
              <button class="btn btn-sm" type="button" :disabled="busy" @click="copyClaimLink(entry)">复制领取链接</button>
              <button class="btn btn-sm btn-danger" type="button" :disabled="busy" @click="revokeClaimLink(entry)">停用链接</button>
            </div>
          </li>
        </ul>
      </section>
      <div v-if="chosenLink" class="field"><label for="claim-url">领取链接</label>
        <input id="claim-url" class="in" ref="claimInput" :value="chosenLink.url" readonly @focus="$event.target.select()"></div>
    </template>
    <template #foot>
      <button type="button" class="btn" :disabled="busy" @click="$emit('close')">关闭</button>
      <button v-if="mode === 'people'" type="button" class="btn btn-primary" :disabled="!url || busy" @click="copyLink">复制链接</button>
      <button v-else-if="chosenLink" type="button" class="btn" :disabled="busy" @click="sendClaimLink">{{nativeShare ? '发送链接' : '复制当前链接'}}</button>
    </template>
  </Drawer>`,
  setup(props) {
    // 三种资源共用分享操作。报告继续分享所选版本，场景和模板链接打开当前内容。
    const { kind, resource } = props;
    const label = { reports: '报告', datasets: '业务场景', templates: '报告模板' }[kind];
    const hint = { reports: '接收人需具备报告数据权限。', datasets: '分享同时授予场景内的数据权限，取数应用配置的行范围。',
      templates: '模板关联业务场景时，接收人需有该场景权限。' }[kind];
    const path = '/api/' + kind + '/' + resource.id;
    const linksPath = '/api/share-links/' + kind + '/' + resource.id;
    const shares = ref([]), empNo = ref(''), level = ref('view'), url = ref('');
    const busy = ref(false), loading = ref(true), loadFailed = ref(false), error = ref('');
    const recipient = ref(null), link = ref(null), searchInput = ref(null);
    const manual = ref(false), selectedRecipient = ref(null), query = ref('');
    const candidates = ref([]), searching = ref(true), searchError = ref(false);
    const mode = ref('people'), claimLevel = ref('view'), claimLinks = ref([]), chosenLink = ref(null);
    const claimInput = ref(null), claimError = ref(''), linksLoading = ref(false), linksFailed = ref(false);
    const nativeShare = typeof navigator.share === 'function';
    const expiryText = value => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
    let searchTimer, searchRevision = 0;
    // 较慢的旧请求不能覆盖新关键词的结果，手动输入也不依赖目录请求成功。
    async function search(term, revision = ++searchRevision) {
      searching.value = true;
      searchError.value = false;
      try {
        const people = await api(path + '/share-recipients?' + new URLSearchParams({ q: term.trim() }));
        if (revision === searchRevision) candidates.value = people;
      } catch {
        if (revision === searchRevision) searchError.value = true;
      } finally {
        if (revision === searchRevision) searching.value = false;
      }
    }
    watch(query, term => {
      clearTimeout(searchTimer);
      const revision = ++searchRevision;
      searching.value = true;
      searchTimer = setTimeout(() => search(term, revision), 250);
    });
    onBeforeUnmount(() => { clearTimeout(searchTimer); searchRevision++; });
    async function load() {
      loading.value = true;
      error.value = '';
      loadFailed.value = false;
      try {
        const [people, report] = await Promise.all([
          api(path + '/shares'),
          kind === 'reports' ? api(path + '?version=' + resource.revision) : null,
        ]);
        url.value = report?.url || new URL(appPath('/#' + kind + '/' + resource.id), location.origin).href;
        shares.value = people;
      } catch (e) { loadFailed.value = true; error.value = e.message; }
      finally { loading.value = false; }
    }
    onMounted(() => { load(); search(''); });
    function useManual() {
      manual.value = true;
      selectedRecipient.value = null;
      empNo.value = query.value.trim();
      level.value = 'view';
      nextTick(() => recipient.value?.focus());
    }
    function useDirectory() {
      manual.value = false;
      selectedRecipient.value = null;
      empNo.value = '';
      level.value = 'view';
      nextTick(() => searchInput.value?.focus());
    }
    function choose(person) {
      manual.value = false;
      selectedRecipient.value = person;
      empNo.value = person.emp_no;
      level.value = shares.value.find(s => s.emp_no === person.emp_no)?.access_level || 'view';
      nextTick(() => recipient.value?.focus());
    }
    async function save() {
      if (busy.value || loading.value || loadFailed.value || !empNo.value) return;
      busy.value = true;
      error.value = '';
      try {
        const saved = await api(path + '/shares', { method: 'POST', body: { emp_no: empNo.value, access_level: level.value } });
        shares.value = [...shares.value.filter(s => s.emp_no !== saved.emp_no), saved].sort((a, b) => a.emp_no.localeCompare(b.emp_no));
        query.value = '';
        useDirectory();
        toast(saved.registered ? '权限已保存' : '已按工号预授权，账号启用后生效', 'ok');
      } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    async function revoke(share) {
      if (busy.value || !await askConfirm({ title: '撤销' + label + '分享', message: '确认撤销 ' + share.emp_no + ' 的' + label + '分享吗？', confirmText: '撤销' })) return;
      busy.value = true;
      error.value = '';
      try {
        await api(path + '/shares/' + encodeURIComponent(share.emp_no), { method: 'DELETE' });
        shares.value = shares.value.filter(s => s.emp_no !== share.emp_no);
        if (empNo.value === share.emp_no) useDirectory();
        toast('权限已撤销', 'ok');
      } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    async function copyLink() {
      try { await navigator.clipboard.writeText(url.value); toast('链接已复制', 'ok'); }
      catch { link.value?.focus(); link.value?.select(); toast('链接已选中，可以手动复制'); }
    }
    async function loadClaimLinks() {
      linksLoading.value = true;
      linksFailed.value = false;
      claimError.value = '';
      try {
        claimLinks.value = await api(linksPath);
        chosenLink.value = claimLinks.value.find(entry => entry.id === chosenLink.value?.id) || claimLinks.value[0] || null;
      } catch (e) { linksFailed.value = true; claimError.value = e.message; }
      finally { linksLoading.value = false; }
    }
    function showClaimLinks() {
      if (mode.value === 'links') return;
      mode.value = 'links';
      loadClaimLinks();
    }
    async function createClaimLink() {
      if (busy.value || linksLoading.value) return;
      busy.value = true;
      claimError.value = '';
      try {
        const body = { access_level: claimLevel.value };
        // 报告领取后打开生成链接时选中的版本。
        if (kind === 'reports') body.version = resource.revision;
        const created = await api(linksPath, { method: 'POST', body });
        claimLinks.value = [created, ...claimLinks.value];
        chosenLink.value = created;
        toast('领取链接已生成', 'ok');
      } catch (e) { claimError.value = e.message; }
      finally { busy.value = false; }
    }
    async function copyClaimLink(entry) {
      chosenLink.value = entry;
      try { await navigator.clipboard.writeText(entry.url); toast('领取链接已复制', 'ok'); }
      catch {
        await nextTick();
        claimInput.value?.focus();
        claimInput.value?.select();
        toast('链接已选中，可以手动复制');
      }
    }
    async function sendClaimLink() {
      const entry = chosenLink.value;
      if (nativeShare) {
        try {
          await navigator.share({ title: '分享' + label, url: entry.url });
          return;
        } catch (e) {
          if (e.name === 'AbortError') return;
        }
      }
      await copyClaimLink(entry);
    }
    async function revokeClaimLink(entry) {
      if (busy.value || !await askConfirm({ title: '停用领取链接',
        message: '停用后此链接无法再次领取，已领取用户的权限可在「指定用户」中管理。', confirmText: '停用' })) return;
      busy.value = true;
      claimError.value = '';
      try {
        await api(linksPath + '/' + entry.id, { method: 'DELETE' });
        claimLinks.value = claimLinks.value.filter(item => item.id !== entry.id);
        if (chosenLink.value?.id === entry.id) chosenLink.value = claimLinks.value[0] || null;
        toast('领取链接已停用', 'ok');
      } catch (e) { claimError.value = e.message; }
      finally { busy.value = false; }
    }
    return { label, hint, shares, empNo, level, url, busy, loading, loadFailed, error, recipient, link, load, choose, save, revoke, copyLink,
      searchInput, manual, selectedRecipient, query, candidates, searching, searchError, search, useManual, useDirectory,
      mode, claimLevel, claimLinks, chosenLink, claimInput, claimError, linksLoading, linksFailed, expiryText,
      loadClaimLinks, showClaimLinks, createClaimLink, copyClaimLink, revokeClaimLink, nativeShare, sendClaimLink };
  }
};

const ReportEditor = {
  components: { Drawer }, props: ['report'], emits: ['close', 'saved'],
  template: `<Drawer title="编辑报告" wide :busy="busy" @close="close">
    <p v-if="error" class="inline-note err" role="alert">{{error}}</p>
    <p v-if="loading" class="muted" role="status">正在加载报告…</p>
    <button type="button" v-else-if="!form" class="btn btn-sm" @click="load">重试加载</button>
    <form v-else id="report-edit-form" @submit.prevent="save">
      <div class="inline-note" style="margin-bottom:14px">基于版本 {{form.base_version}} 编辑。保存后生成新版本。</div>
      <div class="field"><label for="report-edit-name">报告名称</label>
        <input id="report-edit-name" class="in" v-model.trim="form.name" required :disabled="busy"></div>
      <div class="field"><label for="report-edit-note">修改说明 <small>选填</small></label>
        <input id="report-edit-note" class="in" v-model.trim="form.change_note" maxlength="500" :disabled="busy"></div>
      <div class="inline-note" style="margin-bottom:14px">正文修订可通过已接入的 AI 助手完成，修订正文时会同步更新关联的报告模板。</div>
      <a class="btn btn-sm" :href="preview" target="_blank" rel="noopener">打开基准版本</a>
    </form>
    <template #foot>
      <button type="button" class="btn" :disabled="busy" @click="close">取消</button>
      <button type="submit" class="btn btn-primary" form="report-edit-form" :disabled="busy || !form || !dirty">{{busy ? '保存中…' : '保存为新版本'}}</button>
    </template>
  </Drawer>`,
  setup(props, { emit }) {
    const path = '/api/reports/' + props.report.id;
    const form = ref(null), original = ref(null), preview = ref('');
    const loading = ref(true), busy = ref(false), error = ref('');
    const dirty = computed(() => !!form.value && (form.value.name !== original.value.name || !!form.value.change_note));
    async function load() {
      loading.value = true;
      error.value = '';
      try {
        // 抽屉打开后锁定基准，即使另一个页面切换了版本也不会误编辑。
        const { name, revision, access_level, url } = await api(path + '?version=' + props.report.revision);
        if (access_level === 'view') throw new Error('当前账号无权编辑该报告');
        original.value = { name, base_version: revision, change_note: '' };
        form.value = { ...original.value };
        preview.value = url;
      } catch (e) { error.value = e.message; }
      finally { loading.value = false; }
    }
    onMounted(load);
    async function close() {
      if (busy.value) return;
      if (!dirty.value || await askConfirm({ title: '放弃修改', message: '放弃未保存的报告修改？', confirmText: '放弃修改', cancelText: '继续编辑', danger: true })) emit('close');
    }
    async function save() {
      if (!dirty.value || busy.value) return;
      busy.value = true;
      error.value = '';
      try {
        const saved = await api(path, { method: 'PUT', body: form.value });
        toast('已保存版本 ' + saved.revision, 'ok');
        emit('saved', saved);
      } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    return { form, preview, loading, busy, error, dirty, load, close, save };
  }
};

const ReportVersions = {
  components: { Drawer }, props: ['report'], emits: ['close', 'selected'],
  template: `<Drawer title="报告版本" compact :busy="busy" @close="$emit('close')">
    <p class="report-modal-name">{{report.name}}</p>
    <p v-if="error" class="inline-note err" role="alert">{{error}}</p>
    <p v-if="loading" class="muted" role="status">正在加载版本…</p>
    <button v-else-if="!history" type="button" class="btn btn-sm" @click="load">重试加载</button>
    <template v-else>
      <p class="report-modal-hint">切换后，查看和编辑默认使用所选版本。</p>
      <ul class="report-versions-list" aria-label="版本历史">
        <li v-for="v in history.versions" :key="v.version">
          <div>
            <div class="report-version-label"><b>版本 {{v.version}}</b>
              <span v-if="v.version === report.revision" class="small muted">正在查看</span>
              <span v-if="v.version === history.current_version && v.version !== report.revision" class="small muted">当前选择</span>
              <span v-if="v.version === history.latest_version" class="small muted">最新</span></div>
            <div class="small muted"><time :datetime="v.created_at">{{fmtTime(v.created_at)}}</time> · {{creator(v)}}<span v-if="v.base_version"> · 基于版本 {{v.base_version}}</span><span v-if="v.template_id"> · 模板 {{v.template_name || ('#' + v.template_id)}}<template v-if="v.template_version"> v{{v.template_version}}</template></span></div>
            <div v-if="v.name !== report.name || v.change_note" class="report-version-note">
              <span v-if="v.name !== report.name">{{v.name}}</span><span v-if="v.name !== report.name && v.change_note"> · </span>{{v.change_note}}</div>
          </div>
          <button v-if="v.version !== history.current_version || v.version !== report.revision" type="button" class="btn btn-quiet link"
            :aria-label="'切换到版本 ' + v.version" :disabled="busy" @click="select(v.version)">切换</button>
        </li>
      </ul>
    </template>
    <template #foot>
      <button type="button" class="btn" :disabled="busy" @click="$emit('close')">关闭</button>
      <button v-if="history && (history.version_selected || report.revision !== history.latest_version)" type="button" class="btn btn-primary" :disabled="busy" @click="select(null)">跟随最新版本</button>
    </template>
  </Drawer>`,
  setup(props, { emit }) {
    const path = '/api/reports/' + props.report.id;
    const { list: history, loading, loadError, load } = useCollection(path + '/versions', null);
    const busy = ref(false), selectionError = ref('');
    const error = computed(() => selectionError.value || loadError.value);
    async function select(version) {
      if (busy.value) return;
      busy.value = true;
      selectionError.value = '';
      try {
        const selected = await api(path + '/selection', { method: 'PUT', body: { version } });
        toast(version === null ? '已切回最新版' : '已切换到版本 ' + selected.revision, 'ok');
        emit('selected', selected);
      } catch (e) { selectionError.value = e.message; }
      finally { busy.value = false; }
    }
    return { history, loading, busy, error, load, select, fmtTime, creator };
  }
};

const ReportMerge = {
  components: { Drawer }, props: ['reports'], emits: ['close', 'downloaded', 'update:reports'],
  template: `<Drawer title="调整合并顺序" compact :busy="busy" @close="$emit('close')">
    <form id="report-merge-form" @submit.prevent="download">
      <div class="field">
        <label for="report-merge-name"><span class="req" aria-hidden="true">*</span>合并后的文件名称</label>
        <input id="report-merge-name" class="in" v-model.trim="name" :disabled="busy" required>
      </div>
      <h4 class="merge-order-title">报告顺序调整</h4>
      <p class="report-modal-hint">各份报告的标题和正文将按以下顺序从上到下拼接。</p>
      <ol class="report-merge-order" aria-label="合并顺序">
        <li v-for="(r, i) in reports" :key="r.id">
          <div class="report-merge-row">
            <span class="merge-index" aria-hidden="true">{{i + 1}}</span>
            <div class="merge-row-main"><b>{{r.name}}</b>
              <div class="small muted merge-row-meta"><span>版本时间：<time :datetime="r.version_created_at">{{fmtTime(r.version_created_at)}}</time></span><span>创建人：{{creator(r)}}</span></div>
            </div>
            <div class="actions">
              <button type="button" class="btn btn-icon" :id="'merge-up-' + r.id" :disabled="busy || i === 0"
                :aria-label="'上移 ' + r.name" @click="move(i, -1)">↑</button>
              <button type="button" class="btn btn-icon" :id="'merge-down-' + r.id" :disabled="busy || i === reports.length - 1"
                :aria-label="'下移 ' + r.name" @click="move(i, 1)">↓</button>
            </div>
          </div>
        </li>
      </ol>
      <span class="report-merge-position" role="status">{{position}}</span>
      <p v-if="error" class="inline-note err" role="alert">{{error}}</p>
    </form>
    <template #foot>
      <span class="report-merge-chain">当前顺序：{{orderChain}}</span>
      <button type="button" class="btn" :disabled="busy" @click="$emit('close')">返回选择</button>
      <button type="submit" class="btn btn-primary" form="report-merge-form" :disabled="busy || !name">{{busy ? '正在合并…' : '合并并下载HTML'}}</button>
    </template>
  </Drawer>`,
  setup(props, { emit }) {
    const name = ref('合并报告');
    const busy = ref(false), error = ref(''), position = ref('');
    const orderChain = computed(() => props.reports.map((_, i) => i + 1).join(' → '));
    function move(index, direction) {
      const target = index + direction;
      const ordered = [...props.reports];
      const [moved] = ordered.splice(index, 1);
      ordered.splice(target, 0, moved);
      // 用户返回列表增减勾选项时，保留已经调整的相对顺序。
      emit('update:reports', ordered);
      position.value = moved.name + ' 已移至第 ' + (target + 1) + ' 位';
      // 重排后保持焦点在同一份报告，到达边界时聚焦另一个可用方向。
      const focusUp = direction < 0 ? target > 0 : target === ordered.length - 1;
      nextTick(() => document.getElementById((focusUp ? 'merge-up-' : 'merge-down-') + moved.id)?.focus());
    }
    async function download() {
      if (busy.value || !name.value) return;
      busy.value = true;
      error.value = '';
      try {
        const reports = props.reports.map(r => ({ id: r.id, version: r.revision }));
        const file = await api('/api/reports/merge', { method: 'POST', body: { name: name.value, reports }, download: true });
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = name.value + '.html';
        link.click();
        // 下载由浏览器异步接管，延迟释放临时 URL。
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        emit('downloaded');
      } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    return { name, busy, error, position, move, download, orderChain, fmtTime, creator };
  }
};

// 列表每页固定 15 条卡片，配合每行 5 张正好 3 行。
const PAGE_SIZE = 15;
const Reports = {
  components: { ReportEditor, ReportVersions, ReportMerge },
  template: `<div class="page-heading">
    <div class="heading-left heading-inline"><h1 class="page-title">报告市场</h1><p class="page-desc">AI 报告定制中心 · 报告资产库 ·
      <button type="button" v-for="t in tabs" :key="t.key" class="desc-tab" :class="{active:tab===t.key}" :aria-pressed="tab===t.key"
        @click="pickTab(t.key)">{{t.desc}}</button></p></div>
  </div>
  <section class="card toolbar-card" :aria-busy="loading">
    <div class="toolbar">
        <div class="toolbar-left">
          <div class="search-box"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg>
            <input type="search" v-model="kw" placeholder="搜索报告名称" aria-label="搜索报告名称"></div>
        </div>
        <div class="toolbar-right">
          <template v-if="selecting">
            <span class="small muted" role="status" aria-live="polite">已选 {{picked.length}} 份<span v-if="picked.length < 2">，请至少选择 2 份</span></span>
            <button type="button" class="btn" ref="mergeButton" @click="toggleMerge">取消选择</button>
            <button type="button" class="btn btn-primary" :disabled="picked.length < 2 || loading || !!loadError" @click="merging=true">调整合并顺序</button>
          </template>
          <button type="button" v-else class="btn btn-primary" ref="mergeButton" :disabled="loading || !!loadError || list.length < 2"
            @click="toggleMerge">合并报告</button>
        </div>
      </div>
  </section>
    <div class="report-grid">
        <template v-if="paged.length">
          <article class="card library-card report-card" :class="{picked: pickedIds.has(r.id)}" v-for="r in paged" :key="r.id">
            <div class="library-head"><label class="library-pick" v-if="selecting"><input type="checkbox" :checked="pickedIds.has(r.id)"
              :aria-label="'选择 ' + r.name" @change="pick(r, $event.target.checked)"></label>
            <div class="library-title" :title="r.name">{{r.name}}</div>
            <span class="report-size">{{fmtSize(r.size) || '—'}}</span></div>
            <div class="library-meta">
              <strong>版本：</strong><span class="value"><a role="button" tabindex="0" :aria-label="r.name + '，当前版本 ' + r.revision + '，切换版本'"
                @click="versions=r" @keydown.enter.prevent="versions=r">版本 {{r.revision}}</a></span>
              <strong>来源模版：</strong><span class="value" :title="r.template_name + (r.template_version ? ' · V' + r.template_version : '')">{{r.template_name || '—'}}<template v-if="r.template_id && r.template_version"> · V{{r.template_version}}</template></span>
              <strong>版本时间：</strong><span class="value"><time :datetime="r.version_created_at">{{fmtTime(r.version_created_at)}}</time></span>
              <strong>创建人：</strong><span class="value" :title="creator(r)">{{creator(r)}}</span>
            </div>
            <div class="library-extra" v-if="r.access_level !== 'manage' || r.meta?.queries || r.meta?.warnings?.length">
              <div v-if="r.access_level !== 'manage'" class="small muted">{{creator(r)}}分享 · {{r.access_level === 'edit' ? '可编辑' : '可查看'}}</div>
              <div class="small muted" v-if="r.meta?.queries">查询结果 {{queryRows(r)}} 行</div>
              <details v-if="r.meta?.warnings?.length" class="small report-warnings"><summary class="btn disclosure">{{r.meta.warnings.length}} 条生成提示</summary>
                <ul><li v-for="(w, wi) in r.meta.warnings" :key="wi">{{w}}</li></ul></details>
            </div>
            <div class="library-actions">
              <a class="btn btn-quiet btn-sm" :href="reportVersionPath(r)" target="_blank" rel="noopener">查看</a>
              <a class="btn btn-quiet btn-sm" :href="reportVersionPath(r, '/download')">下载</a>
              <button type="button" v-if="r.access_level !== 'view'" class="btn btn-quiet btn-sm" @click="editing=r">编辑</button>
              <button type="button" v-if="r.access_level === 'manage'" class="btn btn-quiet btn-sm" @click="sharing=r">分享</button>
              <button type="button" v-if="r.access_level === 'manage'" class="btn btn-quiet btn-sm danger-text" @click="del(r)">删除</button>
            </div>
          </article>
        </template>
        <div v-else-if="loading" class="empty-state" role="status">正在加载报告…</div>
        <div v-else-if="loadError" class="empty-state" role="alert">报告加载失败。<button type="button" class="btn btn-sm" @click="load">重试</button></div>
        <div v-else class="empty-state" role="status">{{kw.trim() ? '没有找到匹配的报告' : tab === 'all' ? '还没有报告，在已接入的 AI 助手中提交分析需求即可生成。' : '该范围内暂无报告。'}}
          <div class="code-actions" style="justify-content:center"><button type="button" v-if="kw.trim()" class="btn" @click="kw=''">清除搜索</button>
            <a v-else class="btn" href="#templates">查看报告模板</a></div></div>
      </div>
      <div class="pagination" v-if="pageCount">
        <span>共{{shown.length}}条</span>
        <button type="button" class="page-btn" :disabled="page===1" aria-label="上一页" @click="goPage(page-1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>
        <button type="button" v-for="p in pageItems" :key="p" class="page-btn" :class="{active: p===page}"
          :aria-label="'第 ' + p + ' 页'" :aria-current="p===page ? 'page' : null" @click="goPage(p)">{{p}}</button>
        <button type="button" class="page-btn" :disabled="page===pageCount" aria-label="下一页" @click="goPage(page+1)"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m10 6 6 6-6 6"/></svg></button>
      </div>
  </section>
  <ResourceSharing v-if="sharing" kind="reports" :resource="sharing" @close="sharing=null"/>
  <ReportEditor v-if="editing" :report="editing" @close="editing=null" @saved="saved"/>
  <ReportVersions v-if="versions" :report="versions" @close="versions=null" @selected="selected"/>
  <ReportMerge v-if="merging" v-model:reports="picked" @close="merging=false" @downloaded="merged"/>`,
  setup() {
    const reports = useCollection('/api/reports');
    const kw = ref(''), tab = ref('all'), page = ref(1), sharing = ref(null), editing = ref(null), versions = ref(null);
    const selecting = ref(false), picked = ref([]), merging = ref(false), mergeButton = ref(null);
    const pickedIds = computed(() => new Set(picked.value.map(r => r.id)));
    const matched = computed(() => reports.list.value.filter(r => matches(kw.value, r.name, r.template_name, r.creator_name, r.created_by)));
    const queryRows = r => Object.values(r.meta.queries).reduce((total, q) => total + (q.rows || 0), 0);
    const isMine = r => r.created_by === state.me?.emp_no;
    // 分享给我的只统计他人创建并明确共享到当前账号的报告；管理员按权限可见的全部报告不计入。
    const isShared = r => !isMine(r) && r.access_level !== 'manage';
    const shown = computed(() => tab.value === 'mine' ? matched.value.filter(isMine)
      : tab.value === 'shared' ? matched.value.filter(isShared) : matched.value);
    const tabs = computed(() => [
      { key: 'all', desc: '权限内可见的全部报告' },
      { key: 'mine', desc: '我的报告' },
      { key: 'shared', desc: '分享给我的报告' }
    ]);
    const pageCount = computed(() => Math.ceil(shown.value.length / PAGE_SIZE));
    // 原型分页最多 5 个页码，当前页靠近两端时平移窗口。
    const pageItems = computed(() => {
      const total = pageCount.value;
      const start = Math.min(Math.max(1, page.value - 2), Math.max(1, total - 4));
      return Array.from({ length: Math.min(5, total) }, (_, i) => start + i);
    });
    const paged = computed(() => shown.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
    function pickTab(key) { tab.value = key; page.value = 1; }
    function goPage(p) { page.value = Math.min(Math.max(1, p), pageCount.value); }
    watch(kw, () => { page.value = 1; });
    watch(reportRevision, reports.load);
    async function del(r) {
      if (!await askConfirm({ title: '删除报告', message: '确定删除报告「' + r.name + '」吗？其所有版本会一并删除，删除后无法从报告库中查看。', confirmText: '确认删除' })) return;
      await run(() => api('/api/reports/' + r.id, { method: 'DELETE' }), '已删除');
      reports.load();
    }
    function saved() { editing.value = null; reportRevision.value++; }
    function selected() { versions.value = null; reportRevision.value++; }
    function toggleMerge() {
      selecting.value = !selecting.value;
      if (!selecting.value) picked.value = [];
    }
    function pick(report, checked) {
      // 固定勾选时的版本，搜索和列表刷新不会静默换成另一个版本。
      if (checked) picked.value.push(report);
      else picked.value = picked.value.filter(r => r.id !== report.id);
    }
    function merged() {
      merging.value = false;
      toggleMerge();
      nextTick(() => mergeButton.value?.focus());
      toast('合并报告已生成', 'ok');
    }
    // 从独立的报告页返回时刷新该账号刚切换或保存的版本。
    onMounted(() => window.addEventListener('focus', reports.load));
    onBeforeUnmount(() => window.removeEventListener('focus', reports.load));
    return { ...reports, admin: computed(isAdmin), creator, shown, tabs, tab, pickTab, kw, sharing, editing, versions, saved, selected, del,
      selecting, picked, pickedIds, merging, mergeButton, toggleMerge, pick, merged, page, pageCount, pageItems, paged, goPage,
      fmtTime, fmtSize, queryRows, picon, reportVersionPath };
  }
};

const ReportViewer = {
  components: { ReportVersions, ConfirmDialog }, props: ['reportId', 'initialVersion'],
  template: `<main class="report-viewer" :aria-busy="loading">
    <header class="report-viewer-bar">
      <div class="report-viewer-heading"><a class="btn btn-sm" :href="appPath('/#reports')">报告库</a><h1>{{report?.name || '报告'}}</h1></div>
      <div v-if="report" class="links">
        <button type="button" class="btn report-version-button" :aria-label="'当前版本 ' + report.revision + '，切换版本'" @click="versions=true">版本 {{report.revision}}</button>
        <a class="btn" :href="reportVersionPath(report, '/download')">下载 HTML</a>
      </div>
    </header>
    <p v-if="loading" class="collection-state" role="status">正在加载报告…</p>
    <div v-else-if="error" class="collection-state" role="alert">{{error}} <button type="button" class="btn btn-sm" @click="load">重试</button></div>
    <iframe v-else-if="report" :key="report.revision" class="report-viewer-frame" :title="report.name + ' · 版本 ' + report.revision"
      :src="reportVersionPath(report, '/content')" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
    <ReportVersions v-if="versions" :report="report" @close="versions=false" @selected="selected"/>
  </main>
  <div class="toast-stack" aria-live="polite"><div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind">{{t.msg}}</div></div>
  <ConfirmDialog/>`,
  setup(props) {
    const path = '/api/reports/' + props.reportId;
    const report = ref(null), loading = ref(true), error = ref(''), versions = ref(false);
    const displayedVersion = ref(props.initialVersion);
    function apply(next) {
      report.value = next;
      document.title = next.name + ' · 版本 ' + next.revision;
    }
    async function load() {
      loading.value = true;
      error.value = '';
      try { apply(await api(path + (displayedVersion.value ? '?version=' + displayedVersion.value : ''))); }
      catch (e) {
        if (e.status === 401) {
          location.replace(appPath('/auth/iam/login?next=' + encodeURIComponent(location.pathname + location.search)));
          return;
        }
        error.value = e.message;
      } finally { loading.value = false; }
    }
    onMounted(load);
    function selected(next) {
      versions.value = false;
      apply(next);
      displayedVersion.value = next.version_selected ? next.revision : null;
      // 跟随最新版时保留动态链接，固定选择具体版本。
      history.replaceState(null, '', next.version_selected ? reportVersionPath(next) : reportPath(next));
    }
    return { report, loading, error, versions, load, selected, reportVersionPath, appPath, toasts };
  }
};

// ------------------------------------------------------------ 样式规则（面向业务人员的可视化编辑）
const LEVEL_LABEL = { builtin: '内置样式', default: '内置样式', general: '通用规则', scenario: '业务场景规则', unset: '未设置' };
const isColor = v => typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v);
function showVal(t, v) {
  if (v == null) return '—';
  if (t.type === 'font') return `${v.size}px · ${({400: '常规', 500: '中等', 600: '半粗', 700: '粗'})[v.weight] || v.weight}`;
  if (t.type === 'px') return `${v}px`;
  if (t.type === 'bool') return v ? '是' : '否';
  if (t.type === 'choice') return ((t.options || []).find(o => o.value === v) || {}).label || v;
  if (t.type === 'palette') return `${v.length} 种颜色`;
  if (t.type === 'percent') return `${v}%`;
  if (t.type === 'color_auto') return v || '自动';
  return String(v);
}
const TokenControl = {
  props: ['t', 'value', 'readonly'], emits: ['set'],
  template: `<div class="tok-ctl">
    <template v-if="t.type==='color'"><input type="color" :aria-label="t.label" :value="hex(value)" :disabled="readonly" @input="$emit('set', $event.target.value.toUpperCase())">
      <input class="in mono sm" :aria-label="t.label + '（十六进制）'" :value="value" :disabled="readonly" @change="onText($event.target.value)"></template>
    <template v-else-if="t.type==='color_auto'">
      <label class="check small"><input type="checkbox" :checked="!value" :disabled="readonly" @change="$emit('set', $event.target.checked ? '' : '#2168F3')"> 自动</label>
      <template v-if="value"><input type="color" :aria-label="t.label" :value="hex(value)" :disabled="readonly" @input="$emit('set', $event.target.value.toUpperCase())">
        <input class="in mono sm" :aria-label="t.label + '（十六进制）'" :value="value" :disabled="readonly" @change="onText($event.target.value)"></template>
      <span v-else class="muted small">{{t.desc}}</span></template>
    <template v-else-if="t.type==='number'"><input class="in sm" :aria-label="t.label" type="number" :step="t.step || 0.1" :min="t.min" :max="t.max" :value="value" :disabled="readonly" @change="$emit('set', +$event.target.value)"><span class="muted small">{{t.min}} ~ {{t.max}}</span></template>
    <template v-else-if="t.type==='percent'"><input type="range" :aria-label="t.label" min="0" max="40" :value="value" :disabled="readonly" @input="$emit('set', +$event.target.value)"><span class="small mono">{{value}}%</span></template>
    <template v-else-if="t.type==='palette'">
      <div class="palette-editor">
        <div class="pal">
          <span v-for="(c,i) in value" class="pal-chip"><input type="color" :aria-label="t.label + ' · 颜色 ' + (i + 1)" :value="hex(c)" :disabled="readonly" @input="setPal(i,$event.target.value.toUpperCase())">
            <button type="button" v-if="!readonly && value.length>2" class="btn-icon btn-danger" :aria-label="'移除颜色 ' + (i + 1)" @click="delPal(i)" v-html="icon('close')"></button></span>
        </div>
        <button type="button" v-if="!readonly && value.length<12" class="btn btn-sm" @click="addPal"><span class="ico" v-html="icon('plus')"></span>添加颜色</button>
      </div>
    </template>
    <template v-else-if="t.type==='font'">
      <select class="in sm" :aria-label="t.label + ' · 字号'" :value="value.size" :disabled="readonly" @change="$emit('set', {size:+$event.target.value, weight:value.weight})"><option v-for="n in sizes" :value="n">{{n}}px</option></select>
      <select class="in sm" :aria-label="t.label + ' · 字重'" :value="value.weight" :disabled="readonly" @change="$emit('set', {size:value.size, weight:+$event.target.value})"><option v-for="w in weights" :value="w[0]">{{w[1]}}</option></select>
      <span class="font-sample" :style="{fontSize:value.size+'px', fontWeight:value.weight}">{{t.sample}}</span></template>
    <template v-else-if="t.type==='px'"><input class="in sm" :aria-label="t.label" type="number" min="0" :value="value" :disabled="readonly" @change="$emit('set', +$event.target.value)"><span class="muted small">px</span>
      <i class="px-bar" :style="{width: Math.min(160, value) + 'px'}" v-if="value < 999"></i><span class="muted small" v-else>全圆</span></template>
    <template v-else-if="t.type==='choice'"><div class="tab-row" role="group" :aria-label="t.label"><button v-for="o in t.options" type="button" class="tab-button" :class="{active:value===o.value}" :disabled="readonly" @click="$emit('set', o.value)">{{o.label}}</button></div></template>
    <template v-else-if="t.type==='bool'"><label class="check"><input type="checkbox" :checked="value" :disabled="readonly" @change="$emit('set', $event.target.checked)"> 显示</label></template>
    <template v-else-if="t.type==='code'"><textarea class="in code" :aria-label="t.label" rows="3" :value="value" :disabled="readonly" @change="$emit('set', $event.target.value)"></textarea></template>
    <template v-else><input class="in sm" :aria-label="t.label" :value="value" :disabled="readonly" @change="$emit('set', $event.target.value)" style="flex:1"></template>
  </div>`,
  setup(props, { emit }) {
    const sizes = [12, 13, 14, 15, 16, 18, 20, 22, 24, 26, 28, 32, 36, 40, 44, 48, 56, 64, 72];
    const weights = [[300, '细'], [400, '常规'], [500, '中等'], [600, '半粗'], [700, '粗'], [800, '特粗']];
    const hex = v => { v = String(v || '#000000'); return /^#[0-9a-f]{6}$/i.test(v) ? v : /^#[0-9a-f]{3}$/i.test(v) ? '#' + v.slice(1).split('').map(x => x + x).join('') : '#000000'; };
    function onText(v) { v = v.trim(); if (isColor(v)) emit('set', v.toUpperCase()); else toast('请输入 #RRGGBB 格式的颜色', 'err'); }
    function setPal(i, c) { const a = props.value.slice(); a[i] = c; emit('set', a); }
    function delPal(i) { const a = props.value.slice(); a.splice(i, 1); emit('set', a); }
    function addPal() { emit('set', props.value.concat([props.value[props.value.length - 1] || '#2168F3'])); }
    return { sizes, weights, hex, onText, setPal, delPal, addPal, icon };
  }
};
const TokenGroups = {
  components: { TokenControl },
  props: ['meta', 'effective', 'sources', 'own', 'readonly', 'showAdvanced'], emits: ['set', 'reset'],
  template: `<div>
    <div class="type-nav" role="group" aria-label="样式类型">
      <button v-for="g in groups" :key="g.key" type="button" class="tab-button" :class="{active:cur===g.key}"
        :aria-label="ownCount(g) ? g.label + '，已调整 ' + ownCount(g) + ' 项' : g.label" @click="cur=g.key">{{g.label}}<b v-if="ownCount(g)" aria-hidden="true">{{ownCount(g)}}</b></button>
    </div>
    <div v-for="g in groups" :key="g.key" v-show="cur===g.key" class="tok-group">
      <div class="tok-group-head"><b>{{g.label}}</b><span class="muted small">{{g.desc}}</span>
        <span class="spacer"></span><span class="tag tag-blue" v-if="ownCount(g)">本规则调整 {{ownCount(g)}} 项</span></div>
      <div v-for="t in g.tokens" class="tok-row" :class="{own: own && t.key in own}">
        <div class="tok-label"><b>{{t.label}} <span v-if="t.builtin" class="badge tiny">内置</span></b><span v-if="t.desc && t.type!=='color_auto'">{{t.desc}}</span></div>
        <TokenControl v-if="effective[t.key] !== undefined && effective[t.key] !== null" :t="t" :value="effective[t.key]" :readonly="readonly" @set="v => $emit('set', t.key, v)"/>
        <div v-else class="tok-ctl"><span class="muted small">未设置 · 由智能体在生成报告时决定</span></div>
        <!-- 设置与恢复使用同一列，状态文字和可点击操作保持清楚的间隔。 -->
        <div v-if="own && t.key in own" class="tok-src">
          <span class="tok-own-label">本规则设置</span>
          <button type="button" v-if="!readonly" class="btn btn-sm" @click="$emit('reset', t.key)">{{t.builtin || inheritedSet(t.key) ? '恢复继承' : '取消设置'}}</button>
        </div>
        <div v-else-if="effective[t.key] !== undefined && effective[t.key] !== null" class="tok-src">
          <span class="src" :class="sources[t.key] && sources[t.key].level">{{srcText(t.key)}}</span>
        </div>
        <div v-else-if="!readonly" class="tok-src">
          <button type="button" class="btn btn-sm" @click="$emit('set', t.key, initial(t))">设置此项</button>
        </div>
      </div>
    </div>
  </div>`,
  setup(props) {
    // 按报告页面的组成部分分类；“高级”只在勾选显示高级选项时出现
    const groups = computed(() => props.meta.groups.filter(g => props.showAdvanced || g.key !== 'advanced'));
    const cur = ref(groups.value[0]?.key);
    // 关闭高级选项时回到首个可见类别，避免编辑区留在已隐藏的选项卡。
    watch(groups, visible => { if (!visible.some(g => g.key === cur.value)) cur.value = visible[0]?.key; });
    const ownCount = g => props.own ? g.tokens.filter(t => t.key in props.own).length : 0;
    const srcText = k => {
      const s = props.sources && props.sources[k];
      if (!s || s.level === 'unset') return '未设置';
      if (s.level === 'builtin' || s.level === 'default') return '内置样式';
      return (props.own ? '继承：' : '') + `${LEVEL_LABEL[s.level]}「${s.rule}」`;
    };
    // 继承链上（内置样式或其他规则）是否已有设置：决定“恢复继承”还是“取消设置”
    const inheritedSet = k => { const s = props.sources && props.sources[k]; return !!s && s.level !== 'unset'; };
    // “设置此项”的初始值：编辑器建议值（不是内置样式）
    const initial = t => {
      const v = props.meta.suggested ? props.meta.suggested[t.key] : undefined;
      if (v !== undefined && v !== '') return JSON.parse(JSON.stringify(v));
      return t.type === 'color_auto' ? '#2168F3' : t.type === 'bool' ? true : t.options ? t.options[0].value : '';
    };
    return { groups, cur, ownCount, srcText, inheritedSet, initial };
  }
};
const Styles = {
  components: { TokenGroups },
  template: `<template v-if="!form && viewSc === null">
    <div class="page-heading"><div class="heading-left"><h1 class="page-title">报告样式</h1><p class="page-desc">设置业务分类、文档标识和图文样式，并预览效果。</p></div></div>
    <div class="style-page">
      <section class="card style-hero-card"><div class="card-body"><div class="style-toolbar-row">
        <div><div class="style-card-title">预览当前样式</div><div class="style-card-desc">同一项设置优先采用个人场景样式，其次是通用样式和系统默认。</div></div>
        <div class="style-preview-controls"><div class="field"><label for="style-preview-scope">预览范围</label>
          <select id="style-preview-scope" v-model="viewChoice"><option value="">通用样式</option><option v-for="sc in scenarios" :key="sc" :value="sc">{{sc}}</option></select></div>
          <button type="button" class="btn" :disabled="!meta" @click="openView(viewChoice)">查看全局效果图</button>
          <button type="button" class="btn btn-primary" :disabled="!meta || (!admin && !scenarios.length)" @click="edit()">{{admin ? '新建样式' : '新建我的场景样式'}}</button></div>
      </div></div></section>
      <div class="inline-note err" v-if="styleError" role="alert">{{styleError}} <button type="button" class="btn btn-quiet btn-sm" @click="loadStyles">重试</button></div>
      <div class="empty-state" v-else-if="styleLoading" role="status">正在加载报告样式…</div>
      <section class="style-section" v-for="grp in grouped" :key="grp.title" v-else>
        <div class="style-section-head"><div class="style-section-title">{{grp.title}}</div><div class="style-section-meta">{{grp.sub}}</div></div>
        <div class="report-grid">
          <article class="card library-card" v-for="r in grp.rules" :key="r.id">
            <div class="library-title" :title="r.name">{{r.name}}</div>
            <div class="library-meta">
              <strong>状态：</strong><span class="value"><span class="tag" :class="r.enabled ? 'tag-green' : 'tag-orange'">{{r.enabled ? '启用' : '停用'}}</span></span>
              <strong>归属：</strong><span class="value">{{r.scope === 'general' ? '管理员配置' : ownerText(r)}}</span>
              <strong>样式：</strong><span class="value" :title="typeSummary(r.theme)"><i v-for="(c, i) in colors(r.theme)" :key="c + i" :title="c" style="display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:3px;border:1px solid rgba(17,37,70,.14);vertical-align:-1px" :style="{background:c}"></i>{{typeSummary(r.theme)}}</span>
            </div>
            <div class="rule-list">
              <div class="rule-row" v-for="(it, i) in r.items.slice(0, 4)" :key="i"><div><span class="rule-pill">{{catLabel(it.category)}}</span></div><div class="rule-text">{{it.text}}</div></div>
              <div class="rule-row" v-if="!r.items.length"><div><span class="rule-pill">说明</span></div><div class="rule-text muted">没有展示要求</div></div>
              <div class="rule-row" v-if="r.items.length > 4"><div><span class="rule-pill">更多</span></div><div class="rule-text muted">另有 {{r.items.length - 4}} 条展示要求</div></div>
              <div class="rule-row" v-if="r.retiredItems.length"><div><span class="rule-pill">已停用</span></div><div class="rule-text muted">{{r.retiredItems.length}} 条旧分析要求已停用</div></div>
            </div>
            <div class="library-actions"><template v-if="canEdit(r)"><button type="button" class="btn btn-quiet btn-sm" @click="edit(r)">编辑</button>
              <button type="button" class="btn btn-quiet btn-sm danger-text" @click="del(r)">删除</button></template>
              <button type="button" v-else class="btn btn-quiet btn-sm" @click="edit(r, true)">查看</button></div>
          </article>
          <div class="style-empty-card clickable" v-if="!grp.rules.length" role="button" tabindex="0" :aria-label="'配置' + grp.title" @click="edit()" @keydown.enter.prevent="edit()" @keydown.space.prevent="edit()">
            <div><div class="style-empty-main">{{grp.empty}}</div><div class="style-empty-sub">点击配置展示要求与视觉样式</div></div></div>
        </div>
      </section>
      <section class="card builtin-card" v-if="meta && meta.reporting_rules">
        <div class="builtin-head"><button type="button" class="builtin-toggle" :class="{collapsed: !rulesOpen}" @click="rulesOpen = !rulesOpen" :aria-expanded="String(rulesOpen)">
          <span class="caret">▾</span> <span class="builtin-count">内置报告规则（{{meta.reporting_rules.length}} 条）</span></button>
          <div class="small muted">系统根据报告最佳实践自动注入，提升输出质量和风格一致性</div></div>
        <div class="builtin-body" v-show="rulesOpen"><div class="builtin-desc">事实与交付要求适用于所有报告。展示默认值按用户要求、业务场景规则和通用规则的优先级应用。</div>
          <div class="rule-list"><div class="rule-row" v-for="rule in meta.reporting_rules" :key="rule.id"><div><span class="rule-pill">{{rule.label}}</span></div><div class="rule-text">{{rule.text}}</div></div></div>
        </div>
      </section>
    </div>
    </template>

    <template v-else-if="viewSc !== null && !form">
      <div class="eyebrow"><button type="button" style="padding:0;border:0;background:none;font:inherit;color:#0073E5;text-decoration:none;cursor:pointer" @click="closeView">报告样式</button><span class="slash">/</span><span>最终效果</span></div>
      <section class="card"><div class="detail-banner"><div><h1 class="detail-title">最终效果 · {{viewSc || '通用'}}</h1>
        <div class="detail-meta"><span>{{viewSc ? '业务场景：' + viewSc : '不区分业务场景'}}</span><span>查看此范围内实际采用的设置及其来源</span></div></div>
        <div class="heading-actions"><button type="button" class="btn" @click="closeView">返回样式列表</button></div></div></section>
      <div class="inline-note err" v-if="viewError" role="alert">{{viewError}} <button type="button" class="btn btn-quiet btn-sm" @click="openView(viewSc)">重试</button></div>
      <div class="empty-state" v-else-if="viewLoading" role="status">正在加载生效样式…</div>
      <div class="detail-body" v-else>
        <section class="card report-preview"><h2>示例报告预览</h2><div class="report-sub">{{viewSc || '通用'}} · 按当前生效样式渲染</div>
          <iframe title="示例报告预览" :srcdoc="previewHtml" style="width:100%;height:520px;border:1px solid #edf1f6;border-radius:8px;margin-top:16px;background:#fff"></iframe></section>
        <aside class="card detail-side"><h3>展示要求（合并后）</h3>
          <div class="inline-note">当前用户明确要求优先于业务场景、通用及内置默认值；同类要求中排在前面的优先。低层条目不能豁免高层要求；智能体仅可决定章节、选图、筛选维度及未指定的装饰样式。</div>
          <div class="rule-list" style="margin-top:12px"><div class="rule-row" v-for="(it, i) in viewRules" :key="i" style="grid-template-columns:1fr"><div><span class="rule-pill">{{it.category_label}}</span> <span class="small muted">{{it.source}}</span></div><div class="rule-text">{{it.text}}</div></div>
            <div class="rule-row" v-if="!viewRules.length"><div><span class="rule-pill">说明</span></div><div class="rule-text muted">没有指定的展示要求。</div></div></div>
          <div class="section-label">视觉样式</div>
          <TokenGroups v-if="eff" :meta="meta" :effective="eff.theme" :sources="eff.sources" :readonly="true"/></aside>
      </div>
    </template>

    <template v-else>
      <div class="eyebrow"><button type="button" style="padding:0;border:0;background:none;font:inherit;color:#0073E5;text-decoration:none;cursor:pointer" @click="close">报告样式</button><span class="slash">/</span><span>{{form.readonly ? '查看样式规则' : form.id ? '编辑样式规则' : '新建样式规则'}}</span></div>
      <section class="card"><div class="detail-banner"><div><h1 class="detail-title">{{form.readonly ? '查看样式规则' : form.id ? '编辑样式规则' : '新建样式规则'}}</h1>
        <div class="detail-meta"><span>{{form.readonly ? '通用规则由管理员配置，你可以查看；如需个人调整，请新建“我的场景样式”' : '先确定适用范围，再填写展示要求或调整视觉样式。'}}</span></div></div>
        <div class="heading-actions"><button type="button" class="btn" :disabled="saving" @click="close">返回样式列表</button>
          <button type="button" class="btn" @click="jumpToPreview">查看示例预览</button>
          <button type="button" v-if="!form.readonly" class="btn btn-primary" :disabled="saving" @click="save">{{saving ? '正在保存…' : '保存样式'}}</button></div></div></section>
      <div class="inline-note err" v-if="saveError" role="alert">{{saveError}}</div>
      <div class="detail-body">
        <div>
          <section class="card"><div class="card-body"><fieldset class="plain-fs" :disabled="form.readonly"><div class="form-grid">
            <div class="field"><label for="style-name">样式名称</label><input id="style-name" v-model="form.name" placeholder="如：零售销售报告风格"></div>
            <div class="field" v-if="admin"><label>适用范围</label><div class="tab-row" style="margin:0"><button type="button" class="tab-button" :class="{active: form.scope === 'general'}" @click="form.scope = 'general'">通用规则（所有报告）</button>
              <button type="button" class="tab-button" :class="{active: form.scope === 'scenario'}" :disabled="!personalStyle" @click="form.scope = 'scenario'">个人场景样式</button></div></div>
            <div class="field" v-else><label>适用范围</label><div class="rule-text">{{form.scope === 'general' ? '通用规则（管理员配置）' : '我的业务场景样式（只对我的报告生效）'}}</div></div>
            <div class="field" v-if="form.scope === 'scenario'"><label for="style-scenario">业务场景</label><select id="style-scenario" v-model="form.business_scenario"><option value="" disabled>选择场景</option><option v-if="form.business_scenario && !scenarios.includes(form.business_scenario)" :value="form.business_scenario">{{form.business_scenario}}</option><option v-for="s in scenarios" :value="s">{{s}}</option></select></div>
            <div class="field" v-else><label for="preview-scenario">预览场景</label><select id="preview-scenario" v-model="previewSc"><option value="">不区分场景</option><option v-for="s in scenarios" :value="s">{{s}}</option></select></div>
            <div class="field"><label for="style-enabled">状态</label><input id="style-enabled" type="checkbox" v-model="form.enabled" style="width:16px;height:16px;border:0;padding:0;accent-color:#0073E5;align-self:flex-start"><span class="small muted">启用后该样式参与报告生成</span></div>
          </div></fieldset></div></section>
          <section class="card"><div class="card-body">
            <div class="tab-row" role="group" aria-label="样式编辑类别"><button type="button" class="tab-button" :class="{active: tab === 'items'}" @click="tab = 'items'">展示要求（{{form.items.length}}）</button>
              <button type="button" class="tab-button" :class="{active: tab === 'theme'}" @click="tab = 'theme'">视觉样式（调整 {{Object.keys(form.theme).length}} 项）</button></div>
            <fieldset class="plain-fs" :disabled="form.readonly" v-show="tab === 'items'">
              <div class="inline-note" style="margin-bottom:14px">章节安排、选图建议和筛选条件可写在「业务场景」的分析思路中。</div>
              <div v-for="c in meta.categories" :key="c.key" style="margin-bottom:16px">
                <div class="section-label" style="margin-top:0">{{c.label}}</div>
                <div class="small muted" style="margin:-8px 0 10px">{{c.hint}}</div>
                <div class="field" style="margin-bottom:8px" v-for="(it, i) in form.items" :key="i" v-show="it.category === c.key">
                  <textarea rows="1" v-model="it.text" @input="grow($event)" :aria-label="c.label + '要求'" :placeholder="'写一条' + c.label + '要求'"></textarea>
                  <div style="display:flex;gap:8px;align-items:center"><select v-model="it.category" :aria-label="'要求类别'" style="width:130px"><option v-for="cc in meta.categories" :value="cc.key">{{cc.label}}</option></select>
                    <button type="button" class="btn btn-quiet btn-sm danger-text" @click="form.items.splice(i, 1)">删除</button></div></div>
                <div class="code-actions" v-if="!form.readonly"><button type="button" class="btn btn-quiet btn-sm" @click="add(c.key)">+ 添加</button>
                  <button type="button" v-for="ex in c.examples" :key="ex" class="btn btn-quiet btn-sm" :title="ex" @click="add(c.key, ex)">示例：{{ex}}</button></div>
              </div>
              <details class="style-empty-card" v-if="form.retiredItems.length" v-show="tab === 'items'" style="display:block;text-align:left;cursor:pointer">
                <summary class="builtin-toggle"><span class="caret">▾</span> <span class="builtin-count">已停用的分析要求（{{form.retiredItems.length}}）</span></summary>
                <div class="rule-list" style="margin-top:10px"><div class="rule-row" v-for="(it, i) in form.retiredItems" :key="i"><div><span class="rule-pill">{{meta.retired_analysis_categories[it.category]}}</span></div><div class="rule-text">{{it.text}}</div></div></div></details>
            </fieldset>
            <div v-show="tab === 'theme'">
              <div class="inline-note" style="margin-bottom:12px">调整需要覆盖的样式项。其余设置沿用{{form.scope === 'scenario' ? '通用规则或内置经营报告样式' : '内置经营报告样式'}}。</div>
              <div class="field" style="flex-direction:row;align-items:center;gap:8px;margin-bottom:14px"><input type="checkbox" v-model="advanced" style="width:auto;height:auto;border:0;padding:0;accent-color:#0073E5"><span class="small muted">显示高级选项</span></div>
              <TokenGroups v-if="inherited" :meta="meta" :effective="effective" :sources="inherited.sources" :own="form.theme" :readonly="form.readonly" :show-advanced="advanced" @set="setTok" @reset="resetTok"/>
            </div>
          </div></section>
        </div>
        <aside class="card report-preview" ref="previewPane" tabindex="-1" style="padding:18px"><h2 style="font-size:16px">示例报告预览</h2>
          <div class="report-sub">{{previewing ? '更新中…' : '改动后自动更新'}}</div>
          <iframe title="示例报告预览" :srcdoc="previewHtml" style="width:100%;height:560px;border:1px solid #edf1f6;border-radius:8px;margin-top:14px;background:#fff"></iframe></aside>
      </div>
    </template>`,
  setup() {
    const list = ref([]), scenarios = ref([]), meta = ref(null), form = ref(null), tab = ref('items'), advanced = ref(false);
    const inherited = ref(null), previewHtml = ref(''), previewing = ref(false), previewSc = ref(''), previewPane = ref(null);
    const viewSc = ref(null), viewChoice = ref(''), eff = ref(null), viewRules = ref([]);
    const styleLoading = ref(true), styleError = ref(''), viewLoading = ref(false), viewError = ref('');
    const saving = ref(false), saveError = ref(''), rulesOpen = ref(true);
    async function loadStyles() {
      styleLoading.value = true;
      styleError.value = '';
      try {
        const [tokens, names, rules] = await Promise.all([api('/api/style-tokens'), api('/api/scenarios'), api('/api/style-rules')]);
        meta.value = tokens;
        scenarios.value = [...new Set(names)];
        // 旧分析条目只供查阅，编辑和保存请求仅使用生效的展示要求。
        const retired = item => Object.hasOwn(tokens.retired_analysis_categories || {}, item.category);
        list.value = rules.map(rule => ({
          ...rule, items: rule.items.filter(item => !retired(item)), retiredItems: rule.items.filter(retired)
        }));
      } catch (e) { styleError.value = e.message; }
      finally { styleLoading.value = false; }
    }
    onMounted(loadStyles);
    const catLabel = k => ((meta.value && meta.value.categories.find(c => c.key === k)) || {}).label || '其他';
    const colors = t => { t = t || {}; return Object.entries(t).flatMap(([k, v]) => Array.isArray(v) ? v : isColor(v) ? [v] : []).slice(0, 8); };
    // 卡片上按类型概括本规则调整了哪些部分，例如“调整：卡片 2 项 · 数据配色 1 项”
    const typeSummary = t => {
      const keys = Object.keys(t || {});
      if (!keys.length || !meta.value) return '沿用上一级视觉样式';
      const parts = meta.value.groups.map(g => [g.label, g.tokens.filter(x => keys.includes(x.key)).length]).filter(x => x[1]);
      return parts.length ? '调整：' + parts.map(x => `${x[0]} ${x[1]} 项`).join(' · ') : '沿用上一级视觉样式';
    };
    const admin = computed(isAdmin);
    const meNo = () => (state.me && state.me.emp_no) || null;
    const personalStyle = computed(() => !!meNo() && scenarios.value.length > 0);
    const canEdit = r => (admin.value && (r.scope === 'general' || !!meNo())) || (r.scope === 'scenario' && !!meNo() && r.created_by === meNo());
    const ownerText = r => r.created_by ? `${r.creator_name || r.created_by}的样式` : '无归属';
    const grouped = computed(() => {
      const g = [{ title: '通用规则', sub: admin.value ? '对所有报告生效' : '管理员配置，对所有报告生效（只读）', empty: '暂无通用规则，当前使用内置经营报告样式',
        rules: list.value.filter(r => r.scope === 'general') }];
      const scs = Array.from(new Set(scenarios.value.concat(list.value.filter(r => r.scope === 'scenario').map(r => r.business_scenario))));
      scs.forEach(sc => g.push({ title: '业务场景：' + sc, sub: admin.value ? '各人的个人样式，只对其本人的报告生效' : '我的样式，只对我生成的报告生效，优先于通用规则',
        empty: admin.value ? '暂无人配置' : '尚未配置，点击右上角“新建我的场景样式”', rules: list.value.filter(r => r.scope === 'scenario' && r.business_scenario === sc) }));
      return g;
    });
    const scopeScenario = () => form.value.scope === 'scenario' ? form.value.business_scenario : previewSc.value;
    const effective = computed(() => {
      if (!inherited.value) return {};
      const out = { ...inherited.value.theme };
      Object.assign(out, form.value.theme);
      return out;
    });
    let timer = null, inheritedRequest = 0, previewRequest = 0;
    // 更换场景或继续调整时，仅采用最后一次请求的预览和继承值。
    async function loadInherited() {
      const request = ++inheritedRequest;
      inherited.value = null;
      if (!form.value) return;
      try {
        const value = await api('/api/style-rules/effective', { method: 'POST', body: { scenario: scopeScenario() || null, exclude_id: form.value.id || null } });
        if (request === inheritedRequest) inherited.value = value;
      } catch (e) { if (request === inheritedRequest) toast(e.message, 'err'); }
    }
    function schedulePreview() {
      clearTimeout(timer);
      const request = ++previewRequest;
      previewing.value = !!form.value;
      if (!form.value) return;
      timer = setTimeout(async () => {
        try {
          const html = await api('/api/style-rules/preview', { method: 'POST', body: {
            scenario: scopeScenario() || null, exclude_id: form.value.id || null,
            draft: { scope: form.value.scope, name: form.value.name, theme: form.value.theme } } });
          if (request === previewRequest) previewHtml.value = html;
        } catch (e) { if (request === previewRequest) toast(e.message, 'err'); }
        finally { if (request === previewRequest) previewing.value = false; }
      }, 450);
    }
    watch(() => form.value && JSON.stringify(form.value.theme), schedulePreview);
    watch(() => form.value && [form.value.id, form.value.scope, form.value.business_scenario, previewSc.value].join('|'), () => { loadInherited(); schedulePreview(); });
    onBeforeUnmount(() => { clearTimeout(timer); inheritedRequest += 1; previewRequest += 1; });
    function legacy(content) {
      return (content || '').split('\n').map(l => /^\s*(?:[-*]|\d+[.、])\s+(.+)$/.exec(l)).filter(Boolean).map(m => ({ category: 'other', text: m[1].replace(/\*\*|`/g, '').trim() }));
    }
    function edit(r, readonly) {
      if (!meta.value) return;
      tab.value = 'items';
      advanced.value = false;
      previewSc.value = '';
      inherited.value = null;
      previewHtml.value = '';
      saveError.value = '';
      if (r) {
        const legacyItems = r.items.length || r.retiredItems.length ? [] : legacy(r.content);
        if (legacyItems.length) toast('已将原有说明拆成展示要求，请核对内容后保存');
        form.value = { id: r.id, name: r.name, scope: r.scope, business_scenario: r.business_scenario || scenarios.value[0] || '',
          enabled: r.enabled, priority: r.priority, items: r.items.map(x => ({ ...x })).concat(legacyItems),
          retiredItems: r.retiredItems, theme: { ...(r.theme || {}) }, readonly: !!readonly };
      } else {
        form.value = { id: null, name: '', scope: personalStyle.value ? 'scenario' : 'general', business_scenario: '', enabled: true, priority: 100, items: [], retiredItems: [], theme: {} };
      }
    }
    function close() { form.value = null; inherited.value = null; loadStyles(); }
    function add(cat, text) { form.value.items.push({ category: cat, text: text || '' }); }
    function grow(e) { e.target.style.height = 'auto'; e.target.style.height = e.target.scrollHeight + 'px'; }
    function setTok(k, v) { form.value.theme = { ...form.value.theme, [k]: v }; }
    function resetTok(k) { const t = { ...form.value.theme }; delete t[k]; form.value.theme = t; }
    async function save() {
      if (saving.value) return;
      const f = form.value;
      saveError.value = '';
      if (!f.name.trim()) { saveError.value = '请填写样式名称。'; return; }
      if (f.scope === 'scenario' && !f.business_scenario) { saveError.value = '请选择要应用此样式的业务场景。'; return; }
      const body = { name: f.name.trim(), scope: f.scope, business_scenario: f.business_scenario, enabled: f.enabled, priority: f.priority,
        items: f.items.filter(i => i.text.trim()), theme: f.theme };
      saving.value = true;
      try {
        await api(f.id ? '/api/style-rules/' + f.id : '/api/style-rules', { method: f.id ? 'PUT' : 'POST', body });
        toast('样式已保存，将应用于新生成的报告', 'ok');
        close();
      } catch (e) { saveError.value = e.message; }
      finally { saving.value = false; }
    }
    async function del(r) {
      if (!await askConfirm({ title: '删除样式规则', message: '确定删除样式「' + r.name + '」吗？删除后新生成的报告不再应用该规则。', confirmText: '确认删除' })) return;
      await run(() => api('/api/style-rules/' + r.id, { method: 'DELETE' }), '已删除');
      loadStyles();
    }
    // 窄屏将预览排在设置之后，入口可直接把滚动位置和键盘焦点移到预览。
    function jumpToPreview() {
      previewPane.value?.scrollIntoView({ block: 'start' });
      previewPane.value?.focus({ preventScroll: true });
    }
    let viewRequest = 0;
    function closeView() { viewRequest += 1; viewSc.value = null; }
    async function openView(sc) {
      const request = ++viewRequest;
      viewSc.value = sc;
      viewLoading.value = true;
      viewError.value = '';
      try {
        const [e, rs, html] = await Promise.all([
          api('/api/style-rules/effective', { method: 'POST', body: { scenario: sc || null } }),
          api('/api/style-rules/resolve' + (sc ? '?scenario=' + encodeURIComponent(sc) : '')),
          api('/api/style-rules/preview', { method: 'POST', body: { scenario: sc || null } })]);
        if (request !== viewRequest) return;
        eff.value = e;
        viewRules.value = rs.specified.items;
        previewHtml.value = html;
      } catch (e) { if (request === viewRequest) viewError.value = e.message; }
      finally { if (request === viewRequest) viewLoading.value = false; }
    }
    return { typeSummary, rulesOpen, admin, canEdit, personalStyle, ownerText, scenarios, meta, form, tab, advanced, inherited, effective, previewHtml, previewing, previewSc, viewSc, viewChoice, eff, viewRules,
      catLabel, colors, grouped, edit, close, add, grow, setTok, resetTok, save, del, openView, closeView, styleLoading, styleError, loadStyles, viewLoading, viewError, saving, saveError, previewPane, jumpToPreview };

  }
};

// ------------------------------------------------------------ 员工与授权
const Perms = {
  components: { Drawer },
  template: `
    <div class="page-heading heading-stacked"><div class="heading-row"><div class="heading-left"><h1 class="page-title">员工与授权</h1><p class="page-desc">管理普通用户和管理员，为员工或数据角色授权，并查询有效权限。</p></div>
      <div class="heading-actions" v-if="tab==='emp'"><button type="button" class="btn btn-primary" @click="editEmp()">新增员工</button></div></div>
      <div class="tab-row" role="group" aria-label="员工与授权功能"><button v-for="t in tabs" :key="t[0]" type="button" class="tab-button" :class="{active:tab===t[0]}" @click="tab=t[0]">{{t[1]}}</button></div></div>
    <div v-if="loading" class="card collection-state" role="status">正在加载员工和授权…</div>
    <div v-else-if="loadError" class="card collection-state" role="alert">员工和授权加载失败。<button type="button" class="btn btn-sm" @click="load">重试</button></div>
    <template v-else>
    <section v-if="tab==='emp'" class="card table-card">
      <div class="table-wrap"><table><thead><tr><th scope="col">工号</th><th scope="col">姓名</th><th scope="col">部门</th><th scope="col">数据授权角色</th><th scope="col">系统身份</th><th scope="col">注册来源</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
        <tbody><tr v-for="e in emps" :key="e.emp_no"><td>{{e.emp_no}}</td><td style="font-weight:600;color:#262626">{{e.name}}</td><td>{{e.department || '—'}}</td>
          <td style="white-space:normal;max-width:280px">{{(e.roles || []).join('、') || '—'}}<span v-if="e.direct_grants" class="small muted"> +{{e.direct_grants}} 项直授</span></td>
          <td><span class="role-pill" :class="{admin:e.is_admin}">{{e.is_admin?'管理员（全部数据）':'普通用户'}}</span></td>
          <td>{{({manual:'管理员登记', iam_login:'IAM 登录', mcp:'IAM 接入'})[e.registered_via] || e.registered_via || '—'}}</td>
          <td><span style="display:inline-flex;align-items:center;gap:7px"><i class="status-dot" :style="{background:e.enabled?'var(--color-success)':'#c9d3e0',boxShadow:e.enabled?'0 0 0 3px rgba(18,166,106,.1)':'none'}"></i>{{e.enabled?'启用':'停用'}}</span></td>
          <td><div class="table-actions"><button type="button" class="btn btn-sm" @click="checkEmp(e.emp_no)">查看权限</button>
            <button type="button" class="btn btn-sm" @click="editEmp(e)">编辑</button><button type="button" class="btn btn-sm btn-danger" @click="delEmp(e)">删除</button></div></td></tr>
          <tr v-if="!emps.length"><td colspan="8" style="text-align:center;padding:30px;color:#98a2b3">暂无员工</td></tr></tbody></table></div>
      <div class="pagination" style="padding:14px 20px"><span>共 {{emps.length}} 条</span></div>
    </section>
    <template v-if="tab==='grant'">
      <section class="card grant-card">
        <div class="grant-head">新增授权</div>
        <div class="grant-form">
          <div class="grant-field"><label>授权对象</label><div class="grant-seg" role="group" aria-label="授权对象">
            <button type="button" class="grant-seg-btn" :class="{active:g.subject_type==='role'}" @click="g.subject_type='role'">角色</button>
            <button type="button" class="grant-seg-btn" :class="{active:g.subject_type==='employee'}" @click="g.subject_type='employee'">员工</button></div></div>
          <div class="grant-field"><label for="grant-subject">{{g.subject_type==='role'?'角色编码':'员工工号'}}</label>
            <input id="grant-subject" class="grant-input" v-if="g.subject_type==='role'" v-model="g.subject" list="role-list" placeholder="如 user（默认数据角色）" autocomplete="off">
            <select v-else id="grant-subject" class="grant-input" v-model="g.subject"><option value="" disabled>选择员工</option><option v-for="e in emps" :value="e.emp_no">{{e.emp_no}} {{e.name}}</option></select>
            <datalist id="role-list"><option v-for="r in roles" :value="r"></option></datalist></div>
          <div class="grant-field"><label for="grant-dataset">业务场景（数据集）</label>
            <select id="grant-dataset" class="grant-input" v-model="g.dataset_id" @change="g.tables=['*']"><option :value="null" disabled>选择</option><option v-for="d in datasets" :value="d.id">{{d.business_scenario}}</option></select></div>
        </div>
        <div class="grant-field" v-if="dsTables.length"><label>数据表</label><div class="grant-table-list">
          <button type="button" class="grant-table-opt" :class="{on:g.tables.includes('*')}" @click="g.tables = g.tables.includes('*') ? [] : ['*']">全部（含今后新增）</button>
          <button v-for="t in dsTables" :key="t.table_name" type="button" class="grant-table-opt" :class="{on:g.tables.includes('*')||g.tables.includes(t.table_name)}" :disabled="g.tables.includes('*')" @click="toggleT(t.table_name)">{{t.table_name}}</button>
        </div></div>
        <button type="button" class="btn btn-primary grant-submit" @click="addGrant" :disabled="!g.subject || !g.dataset_id || !g.tables.length">授权</button>
      </section>
      <section class="card table-card grant-table-card"><div class="table-wrap"><table><thead><tr><th scope="col">授权对象</th><th scope="col">业务场景</th><th scope="col">数据表</th><th scope="col">授权时间</th><th scope="col">操作</th></tr></thead>
        <tbody><tr v-for="x in grants" :key="x.id"><td><span class="role-pill" :class="{admin:x.subject_type==='role'}">{{x.subject_type==='role'?'角色':'员工'}}</span> {{x.subject}} {{x.employee_name || ''}}</td>
          <td>{{x.business_scenario}}</td><td style="font-family:ui-monospace,monospace;font-size:12px">{{x.table_name==='*' ? '全部表' : x.table_name}}</td><td>{{fmtTime(x.created_at)}}</td>
          <td><div class="table-actions"><button type="button" class="btn btn-sm btn-danger" @click="delGrant(x)">撤销</button></div></td></tr>
          <tr v-if="!grants.length"><td colspan="5" class="grant-empty">暂无授权</td></tr></tbody></table></div></section>
    </template>
    <section v-if="tab==='check'" class="card perm-card">
      <div class="perm-query">
        <select class="grant-input perm-select" aria-label="选择要查询的员工" v-model="chk" @change="chkRes=null; checkError=''" :disabled="checking">
          <option value="" disabled>选择员工</option><option v-for="e in emps" :value="e.emp_no">{{e.emp_no}} {{e.name}}</option></select>
        <button type="button" class="btn perm-btn" @click="checkEmp(chk)" :disabled="!chk || checking">{{checking ? '正在查询…' : '查询有效权限'}}</button>
      </div>
      <div v-if="checkError" class="inline-note err" role="alert">{{checkError}}</div>
      <div v-else-if="chkRes" class="perm-result" aria-live="polite">
        <div class="perm-result-head"><span class="perm-result-name">{{permEmp ? permEmp.name : chk}}</span>
          <span class="role-pill" :class="{admin:chkRes.all}">{{chkRes.all?'管理员（全部数据）':'普通用户'}}</span>
          <span class="tag" :class="!chkRes.registered?'tag-red':'tag-green'">{{!chkRes.registered?'未登记':(permEmp && permEmp.enabled===false ? '停用' : '启用')}}</span></div>
        <div class="info-grid perm-info">
          <div class="info-label">工号</div><div class="info-value">{{chk}}</div>
          <div class="info-label">数据授权角色</div><div class="info-value">{{chkRes.all?'admin':((permEmp && permEmp.roles || []).join('、') || 'user')}}</div>
          <div class="info-label">有效业务场景</div><div class="info-value">{{chkRes.all?'全部业务场景':(chkRes.registered ? (chkRes.datasets.length + ' 个已授权场景') : '无')}}</div>
          <div class="info-label">有效数据表</div><div class="info-value">{{chkRes.all?'全部数据表':(tableTotal() + ' 张已授权数据表')}}</div>
        </div>
        <template v-if="!chkRes.all">
          <div v-for="d in chkRes.datasets" :key="d.dataset_id"><div class="section-label">{{d.business_scenario}}</div>
            <div class="grant-table-list"><span v-for="t in d.tables" :key="t" class="grant-table-opt on">{{t}}</span></div></div>
          <div v-if="!chkRes.datasets.length" class="inline-note warn">没有任何数据表权限。</div>
        </template>
        <div v-if="!chkRes.registered" class="inline-note err" style="margin-top:12px">该工号未登记或已停用：HTTP 和 MCP 无法访问业务数据。</div>
      </div>
    </section>
    </template>

    <Drawer v-if="emp" variant="employee" :title="emp._new ? '新增员工' : '编辑员工 ' + emp.emp_no" :busy="empSaving" @close="emp=null">
      <fieldset class="plain-fs" :disabled="empSaving">
        <div class="source-form-grid employee-form-grid">
          <div class="field"><label for="emp-no">工号</label><input id="emp-no" v-model.trim="emp.emp_no" :disabled="!emp._new" autocomplete="off" placeholder="如：22014711"></div>
          <div class="field"><label for="emp-name">姓名</label><input id="emp-name" v-model="emp.name" placeholder="请输入"></div>
          <div class="field employee-field-full"><label for="emp-identity">系统身份</label>
            <select id="emp-identity" v-model="emp.is_admin" aria-describedby="emp-identity-hint">
              <option :value="false">普通用户</option><option :value="true">管理员</option></select>
            <div id="emp-identity-hint" class="source-field-hint">启用的管理员可访问全部数据，并管理系统设置和员工授权。</div></div>
          <div class="field"><label for="emp-dept">部门</label><input id="emp-dept" v-model="emp.department" autocomplete="organization" placeholder="请输入"></div>
          <div class="field"><label for="emp-roles">数据授权角色</label><input id="emp-roles" v-model="emp.rolesTxt" aria-describedby="emp-roles-hint" autocomplete="off" placeholder="如：user, admin">
            <div id="emp-roles-hint" class="source-field-hint">用于分配数据表权限，多个角色用逗号分隔。</div></div>
          <div class="field employee-field-full employee-account-field"><label class="source-check-label employee-enable-check">
            <input type="checkbox" v-model="emp.enabled"><span class="source-check-ui"></span>
            <span class="source-check-copy"><strong>启用账号</strong><small>关闭后，该员工将无法登录报告管理平台。</small></span></label></div>
        </div>
      </fieldset>
      <div v-if="empSaveError" class="inline-note err" role="alert" style="margin-top:16px">保存失败：{{empSaveError}}</div>
      <template #foot><div class="source-footer-actions"><button type="button" class="btn" :disabled="empSaving" @click="emp=null">取消</button>
        <button type="button" class="btn btn-primary" :disabled="empSaving" @click="saveEmp">{{empSaving ? '保存中…' : '保存'}}</button></div></template>
    </Drawer>
  `,
  setup() {
    const tabs = [['emp', '员工'], ['grant', '表授权'], ['check', '权限查询']];
    const tab = ref('emp'), emps = ref([]), grants = ref([]), datasets = ref([]), emp = ref(null);
    const loading = ref(true), loadError = ref(''), checking = ref(false), checkError = ref('');
    const empSaving = ref(false), empSaveError = ref('');
    const g = reactive({ subject_type: 'role', subject: '', dataset_id: null, tables: ['*'] });
    const chk = ref(''), chkRes = ref(null), dsDetail = ref(null);
    const roles = computed(() => Array.from(new Set(emps.value.flatMap(e => e.roles || []))));
    const dsTables = computed(() => dsDetail.value ? dsDetail.value.tables : []);
    const permEmp = computed(() => emps.value.find(e => e.emp_no === chk.value));
    const tableTotal = () => (chkRes.value && chkRes.value.datasets ? chkRes.value.datasets.reduce((n, d) => n + d.tables.length, 0) : 0);
    watch(() => g.dataset_id, async id => { dsDetail.value = id ? await api('/api/datasets/' + id) : null; });
    async function load() {
      loading.value = true; loadError.value = '';
      try {
        [emps.value, grants.value, datasets.value] = await Promise.all([api('/api/employees'), api('/api/grants'), api('/api/datasets')]);
      } catch (e) { loadError.value = e.message; }
      finally { loading.value = false; }
    }
    onMounted(load);
    function editEmp(e) {
      empSaveError.value = '';
      emp.value = e ? { ...e, rolesTxt: (e.roles || []).join(', ') } : { _new: true, emp_no: '', name: '', department: '', rolesTxt: '', is_admin: false, enabled: true };
    }
    async function saveEmp() {
      if (empSaving.value) return;
      const e = emp.value, previous = emps.value.find(row => row.emp_no === e.emp_no);
      const rolesTxt = (previous?.roles || []).join(', ');
      const body = { emp_no: e.emp_no };
      // 系统身份独立提交；未编辑的数据角色和员工资料由服务端保留。
      for (const key of ['name', 'department', 'is_admin', 'enabled']) {
        if (e._new || e[key] !== previous?.[key]) body[key] = e[key];
      }
      if (e._new || e.rolesTxt !== rolesTxt) body.roles = e.rolesTxt.split(/[,，\s]+/).filter(Boolean);
      empSaving.value = true; empSaveError.value = '';
      try {
        const path = e._new ? '/api/employees' : '/api/employees/' + encodeURIComponent(e.emp_no);
        const saved = await api(path, { method: e._new ? 'POST' : 'PUT', body });
        // 用保存结果更新列表，保留更新接口不返回的直授计数。
        if (previous) Object.assign(previous, saved);
        const identityChanged = !e._new && 'is_admin' in body;
        toast(identityChanged ? (saved.is_admin ? '已设为管理员' : '已设为普通用户') : '已保存', 'ok');
        emp.value = null;
        if (saved.emp_no === state.me.emp_no) {
          Object.assign(state.me, { is_admin: saved.enabled && saved.is_admin, registered: saved.enabled, roles: saved.roles });
        }
        if (e._new) load().catch(err => toast(err.message, 'err'));
      } catch (err) { empSaveError.value = err.message; }
      finally { empSaving.value = false; }
    }
    async function delEmp(e) {
      if (!await askConfirm({ title: '删除员工', message: `确定删除员工 ${e.name ? e.name + '（' + e.emp_no + '）' : e.emp_no}吗？其直接授权、报告授权和管理台会话会删除。`, confirmText: '确认删除' })) return;
      await run(() => api('/api/employees/' + encodeURIComponent(e.emp_no), { method: 'DELETE' }), '已删除'); load();
    }
    function toggleT(t) { const i = g.tables.indexOf(t); if (i >= 0) g.tables.splice(i, 1); else g.tables.push(t); }
    async function addGrant() { const r = await run(() => api('/api/grants', { method: 'POST', body: { ...g } })); toast(`新增 ${r.added} 条授权`, 'ok'); load(); }
    async function delGrant(x) {
      if (!await askConfirm({ title: '撤销授权', message: '确认撤销该数据表授权？', confirmText: '撤销' })) return;
      await run(() => api('/api/grants/' + x.id, { method: 'DELETE' }), '已撤销'); load();
    }
    async function checkEmp(no) {
      if (checking.value) return;
      // 查询切换员工时清除旧结果，避免把上一位员工的权限显示在新工号下。
      tab.value = 'check'; chk.value = no; chkRes.value = null; checkError.value = ''; checking.value = true;
      try { chkRes.value = await api('/api/permissions/check?emp_no=' + encodeURIComponent(no)); toast('已查询有效权限', 'ok'); }
      catch (e) { checkError.value = e.message; }
      finally { checking.value = false; }
    }
    return { tabs, tab, permEmp, tableTotal, emps, grants, datasets, emp, empSaving, empSaveError, g, chk, chkRes, roles, dsTables, loading, loadError, load, checking, checkError,
      editEmp, saveEmp, delEmp, toggleT, addGrant, delGrant, checkEmp, fmtTime };
  }
};

// ------------------------------------------------------------ 根组件
const Login = {
  template: `<main class="login-shell">
    <div class="card login">
      <a class="brand" :href="appPath('/')"><span class="brand-mark">Haier</span><span class="brand-divider"></span><span class="brand-name">集团IT分析报告智能体平台</span></a>
      <h1>{{claimToken ? '登录后领取分享' : '登录报告管理台'}}</h1>
      <p class="login-intro">{{claimToken ? '请用海尔账号登录，在链接到期前领取。' : '登录后可查看报告、模板及已授权的业务数据。'}}</p>
      <template v-if="cfg">
        <form v-if="cfg.iam_configured && claimToken" :action="cfg.share_login_url || appPath('/auth/iam/share-login')" method="post">
          <input type="hidden" name="token" :value="claimToken">
          <button class="btn btn-primary" type="submit">使用海尔账号登录 <span class="ico" v-html="icon('arrow')"></span></button>
        </form>
        <a v-else-if="cfg.iam_configured" class="btn btn-primary" :href="loginUrl">使用海尔账号登录 <span class="ico" v-html="icon('arrow')"></span></a>
        <div v-else class="inline-note warn" role="status">海尔单点登录暂不可用，请联系系统管理员。</div>
      </template>
    </div>
  </main>`,
  setup() {
    // IAM 回跳保留分享链接的页面与资源 ID，登录后直接预览。
    const loginUrl = computed(() => {
      const hash = '#' + state.page + (state.resourceId ? '/' + state.resourceId : '');
      return appPath('/auth/iam/login?next=' + encodeURIComponent(location.pathname + location.search + hash));
    });
    return { cfg: computed(() => state.authCfg), claimToken: computed(() => state.claimToken), icon, appPath, loginUrl };
  }
};

const ShareClaim = {
  props: { token: String },
  template: `<main class="login-shell">
    <div class="card login">
      <a class="brand" :href="appPath('/')"><span class="brand-mark">Haier</span><span class="brand-divider"></span><span class="brand-name">集团IT分析报告智能体平台</span></a>
      <h1>领取分享</h1>
      <p class="login-intro">当前账号 {{account}}。领取成功后将打开对应的业务场景、报告模板或报告。</p>
      <p v-if="error" class="inline-note err" role="alert">{{error}}</p>
      <div class="actions">
        <button type="button" class="btn btn-primary" :disabled="busy || expired" @click="claim">{{busy ? '正在领取…' : '领取并打开'}}</button>
        <a class="btn" :href="appPath('/')">返回管理台</a>
      </div>
    </div>
  </main>`,
  setup(props) {
    const busy = ref(false), error = ref(''), expired = ref(false);
    const account = computed(() => state.me?.name ? `${state.me.name}（${state.me.emp_no}）` : state.me?.emp_no);
    async function claim() {
      busy.value = true;
      error.value = '';
      try {
        // 只有用户确认后才提交授权，预览链接的客户端和扫描器不会产生领取记录。
        const result = await api('/api/share-links/claim', { method: 'POST', body: { token: props.token } });
        location.replace(result.url);
      } catch (e) {
        expired.value = e.status === 410;
        error.value = e.message;
      } finally { busy.value = false; }
    }
    return { account, appPath, busy, error, expired, claim };
  }
};

// ------------------------------------------------------------ 我的权限与接入（所有登录员工）
const Mine = {
  template: `<div class="page-heading"><div class="heading-left"><h1 class="page-title">我的权限与接入</h1><p class="page-desc">查看数据权限及 HTTP、MCP 接入方式。</p></div></div>
    <div class="two-col">
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">账号信息</h2></div></div>
        <div class="card-body">
          <div class="info-grid" v-if="state.me">
            <div class="info-label">工号</div><div class="info-value mono">{{state.me.emp_no || '-'}}</div>
            <div class="info-label">姓名</div><div class="info-value">{{state.me.name || '-'}}</div>
            <div class="info-label">身份</div><div class="info-value"><span class="tag" :class="state.me.is_admin ? 'tag-red' : ''">{{state.me.is_admin ? '管理员' : '员工'}}</span><span class="tag tag-orange" v-if="!state.me.registered" style="margin-left:6px">未登记 / 已停用</span></div>
            <div class="info-label">登录方式</div><div class="info-value">{{({session:'海尔 IAM 单点登录', iam:'海尔 IAM'})[state.me.via] || state.me.via}}</div>
          </div>
          <div class="section-label">我的数据权限</div>
          <div class="inline-note" v-if="loading" role="status">正在加载数据权限…</div>
          <div class="inline-note err" v-else-if="loadError" role="alert">数据权限加载失败。<button type="button" class="btn btn-quiet btn-sm" @click="load">重试</button></div>
          <template v-else-if="perm">
            <div class="access-callout" v-if="perm.all">管理员：可访问全部业务场景与数据表。</div>
            <div class="inline-note warn" v-else-if="!perm.registered">工号未登记或已停用，暂无数据权限，请联系管理员开通。</div>
            <div class="inline-note warn" v-else-if="!perm.datasets.length">暂无任何数据表权限，请联系管理员授权。</div>
            <div class="info-grid" v-else><template v-for="d in perm.datasets" :key="d.business_scenario">
              <div class="info-label">{{d.business_scenario}}</div>
              <div class="info-value"><span class="tag mono" v-for="t in d.tables" :key="t" style="margin:0 6px 4px 0">{{t}}</span></div>
            </template></div>
          </template>
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">接入 AI 助手</h2></div></div>
        <div class="card-body">
          <p class="muted" style="font-size:13px;line-height:1.8;margin:0 0 12px">MCP 请求须通过 Authorization: Bearer 携带海尔 IAM access token。</p>
          <template v-if="mcpUrl">
            <p class="muted" style="font-size:13px;line-height:1.8;margin:0 0 14px">将令牌设为启动 Codex 的终端环境变量 <b style="color:#34445d">SMARTREPORT_TOKEN</b>，再运行以下命令。</p>
            <div class="code-panel">codex mcp add smartreportgen --url {{mcpUrl}} --bearer-token-env-var SMARTREPORT_TOKEN</div>
          </template>
          <div class="code-actions"><a class="btn" :href="appPath('/api-guide')" target="_blank" rel="noopener">HTTP 接入说明</a>
            <a class="btn" :href="appPath('/docs')" target="_blank" rel="noopener">接口调试</a></div>
        </div>
      </section>
    </div>`,
  setup() {
    const { list: perm, loading, loadError, load } = useCollection('/api/me/permissions', null);
    const mcpUrl = computed(() => state.meta?.mcp_url);
    return { state, perm, mcpUrl, appPath, loading, loadError, load };
  }
};

const PAGES = { home: Home, datasources: Datasources, datasets: Datasets, templates: Templates, reports: Reports, styles: Styles, perms: Perms, mine: Mine };
// 页面地址继续使用原来的 hash，现有收藏和深链接可以直接打开。
const NAV_GROUPS = [
  { title: '报告', items: [['home', '管理总览', 'navHome'], ['reports', '报告库', 'navLibrary'], ['templates', '报告模板', 'navFile']] },
  { title: '资源', items: [['datasets', '业务场景', 'navGrid'], ['styles', '报告样式', 'navStyles']] },
  { title: '账号', items: [['mine', '我的权限与接入', 'navKey']] },
  { title: '系统管理', admin: true, items: [['datasources', '数据源', 'navDatabase'], ['perms', '员工与授权', 'navEmployees']] }
];
function canVisitMine() { return !!state.me?.emp_no; }

const appRoot = document.getElementById('app');
if (appRoot.dataset.reportId) {
  createApp(ReportViewer, { reportId: appRoot.dataset.reportId, initialVersion: appRoot.dataset.reportVersion }).mount(appRoot);
} else createApp({
  components: { Login, ShareClaim, ConfirmDialog },
  template: `<Login v-if="state.needLogin"/>
  <ShareClaim v-else-if="state.me && state.claimToken" :key="state.claimToken" :token="state.claimToken"/>
  <div class="app" v-else-if="state.me">
    <a class="skip-link" href="#main-content" @click.prevent="main?.focus()">跳到主内容</a>
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">Haier</div>
        <div class="brand-divider"></div>
        <div class="brand-name">集团IT分析报告智能体平台</div>
      </div>
      <div class="topbar-right">
        <div class="topbar-meta">智能报告 · 数据驱动决策</div>
        <div ref="userMenu" class="user-menu" role="button" tabindex="0" aria-label="用户菜单" :aria-expanded="String(userPop)"
          @click="userPop=!userPop" @keydown.enter.prevent="userPop=!userPop" @keydown.space.prevent="userPop=!userPop">
          <div class="avatar">{{person.slice(0,1)}}</div>
          <div><div class="user-name">{{person}} <span class="user-role">{{state.me.is_admin ? '管理员' : '员工'}}</span></div></div>
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m7 10 5 5 5-5"/></svg>
        </div>
      </div>
    </header>
    <div class="layout">
      <aside class="sidebar" aria-label="主导航">
        <div class="nav-group" v-for="g in groups" :key="g.title">
          <div class="nav-group-title">{{g.title}}</div>
          <a v-for="n in g.items" :key="n[0]" :href="'#'+n[0]" class="nav-item" :class="{active: current[0]===n[0]}"
            :aria-current="current[0]===n[0] ? 'page' : null" v-html="picon(n[2]) + '<span>' + n[1] + '</span>'"></a>
        </div>
      </aside>
      <main id="main-content" ref="main" class="main" tabindex="-1">
        <div class="page-shell"><component :is="page" :key="pageKey"/></div>
      </main>
    </div>
    <div class="user-pop" :class="{show: userPop}">
      <button type="button" @click="go('mine')">个人账号与接入</button>
      <button type="button" @click="showAccount">{{accountLine}}</button>
      <button type="button" @click="logout">退出登录</button>
    </div>
  </div>
  <div v-else class="app-pending" role="status">
    <template v-if="bootError"><p>无法打开管理台。{{bootError}}</p><button type="button" class="btn" @click="init">重试</button></template>
    <template v-else>正在打开报告管理台…</template>
  </div>
  <div class="toast-stack" aria-live="polite"><div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind">{{t.msg}}</div></div>
  <ConfirmDialog/>`,
  setup() {
    const userPop = ref(false), main = ref(null), userMenu = ref(null), bootError = ref('');
    const groups = computed(() => NAV_GROUPS
      .filter(g => !g.admin || isAdmin())
      .map(g => ({ ...g, items: g.items.filter(n => n[0] !== 'mine' || canVisitMine()) }))
      .filter(g => g.items.length));
    // 普通员工从业务场景查看获授权的数据；旧版数据源链接仍可打开只读列表。
    const legacySource = ['datasources', '数据源', 'navDatabase'];
    const currentGroup = computed(() => groups.value.find(g => g.items.some(n => n[0] === state.page))
      || (state.page === 'datasources' ? { title: '资源', items: [legacySource] } : groups.value[0]));
    const current = computed(() => currentGroup.value.items.find(n => n[0] === state.page) || groups.value[0].items[0]);
    const page = computed(() => PAGES[current.value[0]]);
    // 身份变化后重新查询当前用户的权限详情，其他页面保留原有编辑状态。
    const pageKey = computed(() => current.value[0] === 'mine' ? `mine:${isAdmin()}:${state.me?.registered}`
      : (state.resourceId ? `${current.value[0]}:${state.resourceId}` : current.value[0]));
    const person = computed(() => state.me?.name || state.me?.emp_no || '管理员');
    const accountLine = computed(() => `当前账号：${person.value} · ${state.me?.is_admin ? '管理员' : '员工'}`);
    function go(key) { userPop.value = false; location.hash = '#' + key; }
    function showAccount() { userPop.value = false; toast(accountLine.value); }
    function closeUserPop(e) {
      if (!userPop.value) return;
      if (e && (e.target.closest?.('.user-menu') || e.target.closest?.('.user-pop'))) return;
      userPop.value = false;
    }
    watch(() => current.value[0], async () => {
      userPop.value = false;
      await nextTick();
      scrollShellTop();
      main.value?.focus({ preventScroll: true });
    });
    async function logout() {
      await run(() => api('/auth/logout', { method: 'POST' }));
      location.replace(location.pathname);
    }
    async function init() {
      bootError.value = '';
      try {
        const cfg = await api('/api/auth/config');
        state.authCfg = cfg;
        if (!cfg.me.logged_in) { state.needLogin = true; return; }
        state.me = cfg.me;
        loadMeta().catch(e => toast(e.message, 'err'));
      } catch (e) { bootError.value = e.message; }
    }
    let refreshingIdentity = false;
    async function refreshIdentity() {
      if (!state.me || state.needLogin || refreshingIdentity) return;
      refreshingIdentity = true;
      try {
        // 管理员可能在另一个会话改过此账号的身份；回到窗口时用现有会话刷新导航。
        const me = await api('/api/me');
        const changed = me.is_admin !== state.me.is_admin || me.registered !== state.me.registered;
        state.me = me;
        if (changed && me.registered) loadMeta().catch(e => toast(e.message, 'err'));
      } catch { /* 暂时无法核验时保留界面；会话过期由 api() 统一处理。 */ }
      finally { refreshingIdentity = false; }
    }
    onMounted(() => {
      init();
      window.addEventListener('focus', refreshIdentity);
      document.addEventListener('click', closeUserPop);
      document.addEventListener('keydown', e => { if (e.key === 'Escape') userPop.value = false; });
    });
    onBeforeUnmount(() => {
      window.removeEventListener('focus', refreshIdentity);
      document.removeEventListener('click', closeUserPop);
    });
    return { state, page, pageKey, groups, current, person, accountLine, userPop, userMenu, main, bootError, init, picon, go, showAccount, toasts, logout };
  }
}).component('ResourceSharing', ResourceSharing).mount('#app');
