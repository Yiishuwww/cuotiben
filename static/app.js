'use strict';

const appEl = document.getElementById('app');
const overlayRoot = document.getElementById('overlay-root');
const toastEl = document.getElementById('toast');

const SUBJECT_PRESETS = ['数学', '英语', '政治', '专业课'];
const QTYPES = ['选择题', '填空题', '解答题', '其他'];
const REASONS = ['概念不清', '计算失误', '审题错误', '思路不会', '蒙错', '其他'];
const STATUS_LABEL = { new: '新录入', learning: '学习中', mastered: '已掌握' };

const state = {
  view: 'review',
  meta: null,
  review: {
    loaded: false, queue: [], idx: 0,
    revealed: false, done: false, busy: false, active: false,
  },
  filters: { q: '', subject: '', status: '' },
  form: { id: null, images: [], difficulty: 3, uploading: 0 },
};

let renderToken = 0;

/* ------------------------------------------------------------ 工具 */

function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = await res.json();
      if (body.detail) {
        message = typeof body.detail === 'string'
          ? body.detail : JSON.stringify(body.detail);
      }
    } catch (err) { /* 忽略解析失败 */ }
    throw new Error(message);
  }
  const type = res.headers.get('content-type') || '';
  return type.includes('application/json') ? res.json() : res.text();
}

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('show');
    setTimeout(() => { toastEl.hidden = true; }, 200);
  }, 2200);
}

function route() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [name, param] = raw.split('/');
  return { name: name || 'review', param };
}

function parseTags(text) {
  return String(text || '')
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function starText(n) {
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function imgGrid(names) {
  if (!names || !names.length) return '';
  return `<div class="img-grid">${names.map((name) => `
    <button type="button" class="img-thumb" data-full="/images/${esc(name)}">
      <img src="/thumbs/${esc(name)}" loading="lazy" alt="题目图片">
    </button>`).join('')}</div>`;
}

/* ------------------------------------------------------------ 元信息 / 导航 */

async function loadMeta() {
  state.meta = await api('/api/meta');
  const badge = $('#nav-due');
  const due = state.meta.stats.due;
  badge.textContent = due > 99 ? '99+' : String(due);
  badge.classList.toggle('show', due > 0);

  const sub = $('#top-sub');
  if (state.view === 'list') {
    sub.textContent = `共 ${state.meta.stats.total} 题`;
  } else if (state.view === 'review') {
    sub.textContent = due ? `${due} 题待复习` : '';
  } else if (state.view === 'stats') {
    sub.textContent = '学习数据';
  } else {
    sub.textContent = '';
  }
}

function updateNav() {
  const map = {
    review: 'review', list: 'list',
    new: 'new', edit: 'new', settings: 'settings', stats: 'stats',
  };
  $$('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === map[state.view]);
  });
}

function clearOverlays() {
  overlayRoot.innerHTML = '';
  document.body.classList.remove('locked');
}

/* ------------------------------------------------------------ 路由 */

async function render() {
  const token = ++renderToken;
  const { name, param } = route();
  const allowed = ['review', 'list', 'new', 'edit', 'settings', 'stats'];
  if (!allowed.includes(name)) {
    location.hash = '#/review';
    return;
  }

  if (state.review.active && name !== 'review') state.review.loaded = false;
  state.review.active = name === 'review';
  state.view = name;
  updateNav();
  clearOverlays();
  window.scrollTo(0, 0);

  try {
    await loadMeta();
    if (token !== renderToken) return;
    if (name === 'review') await renderReview();
    else if (name === 'list') await renderList();
    else if (name === 'new') await renderForm(null);
    else if (name === 'edit') await renderForm(param);
    else if (name === 'stats') await renderStats();
    else await renderSettings();
  } catch (error) {
    console.error(error);
    appEl.innerHTML = `
      <div class="empty">
        <p>加载失败：${esc(error.message)}</p>
        <button type="button" class="btn ghost" onclick="location.reload()">刷新重试</button>
      </div>`;
  }
}

/* ------------------------------------------------------------ 复习 */

async function renderReview() {
  const review = state.review;
  if (!review.loaded) {
    const queue = await api('/api/questions?due=1&limit=500');
    review.queue = queue;
    review.idx = 0;
    review.revealed = false;
    review.done = queue.length === 0;
    review.loaded = true;
  }
  renderReviewCard();
}

function renderReviewCard() {
  const review = state.review;
  if (review.done || review.idx >= review.queue.length) {
    appEl.innerHTML = `
      <div class="empty">
        <div class="empty-mark">✓</div>
        <h2>今天的复习完成啦</h2>
        <p>${review.queue.length ? `本次共复习 ${review.queue.length} 题。` : '没有待复习的题目。'}去录一道新错题吧。</p>
        <div class="empty-actions">
          <a class="btn primary" href="#/new">录入错题</a>
          <a class="btn ghost" href="#/list">看错题本</a>
        </div>
      </div>`;
    return;
  }

  const q = review.queue[review.idx];
  const pct = Math.round((review.idx / review.queue.length) * 100);
  appEl.innerHTML = `
    <div class="review-head">
      <span>第 ${review.idx + 1} / ${review.queue.length} 题</span>
      <span class="progress-track"><i style="width:${pct}%"></i></span>
    </div>
    <article class="card review-card">
      <div class="qmeta">
        <span>${esc(q.subject || '未分类')}${q.chapter ? ' · ' + esc(q.chapter) : ''}</span>
        <span class="st st-${q.status}">${STATUS_LABEL[q.status] || q.status}</span>
      </div>
      ${q.stem ? `<div class="stem">${esc(q.stem)}</div>` : ''}
      ${imgGrid(q.images)}
      ${review.revealed
        ? answerBlock(q)
        : '<button type="button" class="btn primary block" id="reveal-btn">显示答案</button>'}
    </article>
    ${review.revealed ? ratingPanel() : ''}`;

  const revealBtn = $('#reveal-btn');
  if (revealBtn) {
    revealBtn.addEventListener('click', () => {
      review.revealed = true;
      renderReviewCard();
    });
  }
  $$('.rate-btn').forEach((btn) => {
    btn.addEventListener('click', () => submitRating(btn.dataset.result));
  });
}

function answerBlock(q) {
  return `
    <div class="divider"></div>
    <div class="ans-block">
      <div class="ans-label">我的答案</div>
      <div class="ans-text">${q.my_answer ? esc(q.my_answer) : '<span class="muted">（未填写）</span>'}</div>
    </div>
    <div class="ans-block">
      <div class="ans-label">正确答案</div>
      <div class="ans-text">${q.correct_answer ? esc(q.correct_answer) : '<span class="muted">（未填写）</span>'}</div>
    </div>
    ${q.analysis ? `<div class="ans-block">
      <div class="ans-label">解析 / 反思</div>
      <div class="ans-text">${esc(q.analysis)}</div>
    </div>` : ''}
    <div class="ans-meta">
      ${q.error_reason ? `<span class="tag">错因：${esc(q.error_reason)}</span>` : ''}
      ${q.tags.map((t) => `<span class="tag"># ${esc(t)}</span>`).join('')}
      <span class="muted small">难度 ${starText(q.difficulty)}</span>
      <a class="link" href="#/edit/${q.id}">编辑</a>
    </div>`;
}

function ratingPanel() {
  return `
    <div class="rating">
      <div class="rating-title">这次记得怎么样？</div>
      <div class="rating-grid">
        <button type="button" class="rate-btn rate-again" data-result="again"><b>忘了</b><small>重置 1 天</small></button>
        <button type="button" class="rate-btn rate-hard" data-result="hard"><b>模糊</b><small>间隔 ×1.5</small></button>
        <button type="button" class="rate-btn rate-good" data-result="good"><b>记住了</b><small>间隔 ×2</small></button>
        <button type="button" class="rate-btn rate-easy" data-result="easy"><b>太简单</b><small>间隔更长</small></button>
      </div>
    </div>`;
}

async function submitRating(result) {
  const review = state.review;
  if (review.busy) return;
  const q = review.queue[review.idx];
  if (!q) return;
  review.busy = true;
  try {
    const updated = await api(`/api/questions/${q.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ result }),
    });
    review.idx += 1;
    review.revealed = false;
    if (review.idx >= review.queue.length) review.done = true;
    await loadMeta();
    renderReviewCard();
    toast(`下次复习：${updated.next_review_at}`);
  } catch (error) {
    toast('复习记录保存失败：' + error.message);
  } finally {
    review.busy = false;
  }
}

/* ------------------------------------------------------------ 错题列表 */

async function renderList() {
  const meta = state.meta;
  appEl.innerHTML = `
    <div class="filters">
      <input class="input" id="f-q" type="search" placeholder="搜索题干、解析、标签…" value="${esc(state.filters.q)}">
      <div class="filter-row">
        <select class="input" id="f-subject">
          <option value="">全部科目</option>
          ${meta.subjects.map((s) => `<option value="${esc(s)}" ${state.filters.subject === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
        <select class="input" id="f-status">
          <option value="">全部状态</option>
          <option value="new" ${state.filters.status === 'new' ? 'selected' : ''}>新录入</option>
          <option value="learning" ${state.filters.status === 'learning' ? 'selected' : ''}>学习中</option>
          <option value="mastered" ${state.filters.status === 'mastered' ? 'selected' : ''}>已掌握</option>
        </select>
      </div>
    </div>
    <div id="list-results"><div class="loading">加载中…</div></div>`;

  let timer = null;
  $('#f-q').addEventListener('input', (event) => {
    state.filters.q = event.target.value;
    clearTimeout(timer);
    timer = setTimeout(loadList, 300);
  });
  $('#f-subject').addEventListener('change', (event) => {
    state.filters.subject = event.target.value;
    loadList();
  });
  $('#f-status').addEventListener('change', (event) => {
    state.filters.status = event.target.value;
    loadList();
  });

  await loadList();
}

async function loadList() {
  const box = $('#list-results');
  const params = new URLSearchParams();
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.subject) params.set('subject', state.filters.subject);
  if (state.filters.status) params.set('status', state.filters.status);
  params.set('limit', '1000');
  try {
    const items = await api('/api/questions?' + params.toString());
    if (!box || state.view !== 'list') return;
    if (!items.length) {
      box.innerHTML = `
        <div class="empty small">
          <p>没有符合条件的错题</p>
          <a class="btn ghost" href="#/new">录入一道</a>
        </div>`;
      return;
    }
    box.innerHTML = items.map(listCard).join('');
    $$('.qcard', box).forEach((card) => {
      card.addEventListener('click', () => openDetail(card.dataset.id));
    });
  } catch (error) {
    if (box) {
      box.innerHTML = `<div class="empty small"><p>加载失败：${esc(error.message)}</p></div>`;
    }
  }
}

function listCard(q) {
  const thumb = q.images.length
    ? `<div class="q-thumb"><img src="/thumbs/${esc(q.images[0])}" loading="lazy" alt=""></div>`
    : `<div class="q-thumb q-thumb-empty">${esc((q.subject || '题').slice(0, 1))}</div>`;
  const text = q.stem ? esc(q.stem.slice(0, 90)) : '（图片题）';
  return `
    <article class="qcard" data-id="${q.id}">
      ${thumb}
      <div class="q-main">
        <div class="qmeta">
          <span>${esc(q.subject || '未分类')}${q.chapter ? ' · ' + esc(q.chapter) : ''}</span>
          <span class="st st-${q.status}">${STATUS_LABEL[q.status] || q.status}</span>
        </div>
        <div class="q-stem">${text}</div>
        <div class="q-tags">${q.tags.slice(0, 3).map((t) => `<span class="tag"># ${esc(t)}</span>`).join('')}</div>
      </div>
    </article>`;
}

/* ------------------------------------------------------------ 详情弹层 */

async function openDetail(id) {
  try {
    const q = await api('/api/questions/' + encodeURIComponent(id));
    overlayRoot.innerHTML = `
      <div class="sheet-backdrop" data-close="sheet"></div>
      <div class="sheet" role="dialog" aria-modal="true">
        <div class="sheet-handle"></div>
        <div class="sheet-head">
          <h2>错题详情</h2>
          <button type="button" class="icon-btn" data-close="sheet" aria-label="关闭">✕</button>
        </div>
        <div class="sheet-body">${detailBlock(q)}</div>
        <div class="sheet-actions">
          <button type="button" class="btn ghost danger" id="delete-question">删除</button>
          <a class="btn primary" id="edit-question" href="#/edit/${q.id}">编辑</a>
        </div>
      </div>`;
    document.body.classList.add('locked');
    $$('[data-close="sheet"]', overlayRoot).forEach((el) => {
      el.addEventListener('click', closeSheet);
    });
    $('#edit-question').addEventListener('click', closeSheet);
    $('#delete-question').addEventListener('click', () => deleteQuestion(q.id));
  } catch (error) {
    toast('打开失败：' + error.message);
  }
}

function detailBlock(q) {
  return `
    <div class="qmeta">
      <span>${esc(q.subject || '未分类')}${q.chapter ? ' · ' + esc(q.chapter) : ''}</span>
      <span class="st st-${q.status}">${STATUS_LABEL[q.status] || q.status}</span>
    </div>
    ${q.source ? `<div class="muted small">来源：${esc(q.source)}</div>` : ''}
    ${q.stem ? `<div class="stem">${esc(q.stem)}</div>` : ''}
    ${imgGrid(q.images)}
    <div class="divider"></div>
    <div class="ans-block">
      <div class="ans-label">我的答案</div>
      <div class="ans-text">${q.my_answer ? esc(q.my_answer) : '<span class="muted">（未填写）</span>'}</div>
    </div>
    <div class="ans-block">
      <div class="ans-label">正确答案</div>
      <div class="ans-text">${q.correct_answer ? esc(q.correct_answer) : '<span class="muted">（未填写）</span>'}</div>
    </div>
    ${q.analysis ? `<div class="ans-block">
      <div class="ans-label">解析 / 反思</div>
      <div class="ans-text">${esc(q.analysis)}</div>
    </div>` : ''}
    <div class="ans-meta">
      ${q.error_reason ? `<span class="tag">错因：${esc(q.error_reason)}</span>` : ''}
      ${q.tags.map((t) => `<span class="tag"># ${esc(t)}</span>`).join('')}
    </div>
    <dl class="meta-list">
      <div><dt>难度</dt><dd>${starText(q.difficulty)}</dd></div>
      <div><dt>复习间隔</dt><dd>${Math.round(q.interval_days)} 天</dd></div>
      <div><dt>下次复习</dt><dd>${esc(q.next_review_at)}</dd></div>
      <div><dt>收录时间</dt><dd>${esc(q.created_at)}</dd></div>
    </dl>`;
}

async function deleteQuestion(id) {
  if (!window.confirm('确定删除这道错题吗？图片也会一起删除。')) return;
  try {
    await api('/api/questions/' + id, { method: 'DELETE' });
    closeSheet();
    toast('已删除');
    await loadMeta();
    if (state.view === 'list') await loadList();
  } catch (error) {
    toast('删除失败：' + error.message);
  }
}

function closeSheet() {
  overlayRoot.innerHTML = '';
  document.body.classList.remove('locked');
}

/* ------------------------------------------------------------ 录入 / 编辑 */

async function renderForm(id) {
  let q = null;
  if (id) {
    try {
      q = await api('/api/questions/' + encodeURIComponent(id));
    } catch (error) {
      toast('题目不存在');
      location.hash = '#/list';
      return;
    }
  }
  state.form = {
    id: q ? q.id : null,
    images: q ? q.images.slice() : [],
    difficulty: q ? q.difficulty : 3,
    uploading: 0,
  };
  appEl.innerHTML = formHtml(q);
  bindForm();
  renderImageEditor();
  renderStars();
}

function formHtml(q) {
  const meta = state.meta;
  return `
    <form id="question-form" class="form" autocomplete="off">
      <section class="card form-card">
        <div class="field">
          <label for="fld-subject">科目</label>
          <div class="chips">
            ${SUBJECT_PRESETS.map((s) => `<button type="button" class="chip ${q && q.subject === s ? 'active' : ''}" data-subject="${esc(s)}">${esc(s)}</button>`).join('')}
          </div>
          <input class="input" id="fld-subject" name="subject" list="subject-list" placeholder="如：数学" value="${esc(q ? q.subject : '')}" required>
          <datalist id="subject-list">${meta.subjects.map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
        </div>

        <div class="row2">
          <div class="field">
            <label for="fld-chapter">章节 / 知识点</label>
            <input class="input" id="fld-chapter" name="chapter" placeholder="如：高数·极限" value="${esc(q ? q.chapter : '')}">
          </div>
          <div class="field">
            <label for="fld-source">来源</label>
            <input class="input" id="fld-source" name="source" placeholder="如：2024真题 P12" value="${esc(q ? q.source : '')}">
          </div>
        </div>

        <div class="field">
          <label for="fld-stem">题干</label>
          <textarea class="input" id="fld-stem" name="stem" rows="4" placeholder="输入题干，或直接拍照上传图片">${esc(q ? q.stem : '')}</textarea>
        </div>

        <div class="field">
          <label>题目图片 <span class="label-hint">可拍照 / 多选，自动压缩</span></label>
          <div class="img-grid edit-grid" id="img-editor"></div>
          <input type="file" id="file-input" accept="image/*" multiple hidden>
        </div>

        <div class="row2">
          <div class="field">
            <label for="fld-qtype">题型</label>
            <select class="input" id="fld-qtype" name="qtype">
              ${QTYPES.map((t) => `<option ${q && q.qtype === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>难度</label>
            <div class="stars" id="stars"></div>
          </div>
        </div>

        <div class="field">
          <label for="fld-my">我的答案</label>
          <textarea class="input" id="fld-my" name="my_answer" rows="2" placeholder="当时写错的答案（可选）">${esc(q ? q.my_answer : '')}</textarea>
        </div>
        <div class="field">
          <label for="fld-correct">正确答案</label>
          <textarea class="input" id="fld-correct" name="correct_answer" rows="2" placeholder="正确答案">${esc(q ? q.correct_answer : '')}</textarea>
        </div>
        <div class="field">
          <label for="fld-analysis">解析 / 反思</label>
          <textarea class="input" id="fld-analysis" name="analysis" rows="3" placeholder="为什么错？正确思路是什么？">${esc(q ? q.analysis : '')}</textarea>
        </div>

        <div class="row2">
          <div class="field">
            <label for="fld-reason">错因</label>
            <select class="input" id="fld-reason" name="error_reason">
              <option value="">未选择</option>
              ${REASONS.map((r) => `<option ${q && q.error_reason === r ? 'selected' : ''}>${r}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="fld-tags">标签</label>
            <input class="input" id="fld-tags" name="tags" placeholder="逗号分隔，如：极限,洛必达" value="${esc(q ? q.tags.join(', ') : '')}">
          </div>
        </div>
      </section>

      <button type="submit" class="btn primary block save-btn" id="save-btn">${q ? '保存修改' : '保存错题'}</button>
    </form>`;
}

function bindForm() {
  const form = $('#question-form');
  if (!form) return;
  form.addEventListener('submit', submitForm);

  $$('.chip[data-subject]').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('#fld-subject').value = chip.dataset.subject;
      $$('.chip[data-subject]').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
    });
  });
  $('#fld-subject').addEventListener('input', (event) => {
    $$('.chip[data-subject]').forEach((c) => {
      c.classList.toggle('active', c.dataset.subject === event.target.value.trim());
    });
  });
  $('#file-input').addEventListener('change', async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    await uploadImages(files);
  });
}

async function uploadImages(files) {
  if (!files.length) return;
  const formState = state.form;
  formState.uploading += files.length;
  renderImageEditor();

  for (const file of files) {
    try {
      const data = new FormData();
      data.append('file', file);
      const res = await fetch('/api/images', { method: 'POST', body: data });
      if (!res.ok) {
        let message = '上传失败';
        try {
          const body = await res.json();
          message = body.detail || message;
        } catch (err) { /* 忽略 */ }
        throw new Error(message);
      }
      const body = await res.json();
      formState.images.push(body.name);
    } catch (error) {
      toast('图片上传失败：' + error.message);
    }
    formState.uploading -= 1;
    if (formState === state.form) renderImageEditor();
  }
}

function renderImageEditor() {
  const editor = $('#img-editor');
  if (!editor) return;
  const formState = state.form;
  const tiles = formState.images.map((name, index) => `
    <div class="edit-thumb">
      <img src="/thumbs/${esc(name)}" data-full="/images/${esc(name)}" alt="已上传图片">
      <button type="button" class="thumb-del" data-index="${index}" aria-label="删除图片">×</button>
    </div>`).join('');
  const uploading = formState.uploading > 0
    ? '<div class="edit-thumb uploading">上传中…</div>' : '';
  editor.innerHTML = `${tiles}${uploading}
    <button type="button" class="edit-thumb add" id="add-image">
      <span>＋</span><small>添加图片</small>
    </button>`;

  $('#add-image').addEventListener('click', () => $('#file-input').click());
  $$('.thumb-del', editor).forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      formState.images.splice(Number(btn.dataset.index), 1);
      renderImageEditor();
    });
  });
}

function renderStars() {
  const box = $('#stars');
  if (!box) return;
  box.innerHTML = [1, 2, 3, 4, 5].map((n) => `
    <button type="button" class="star ${n <= state.form.difficulty ? 'on' : ''}"
      data-star="${n}" aria-label="难度 ${n}">★</button>`).join('');
  $$('.star', box).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.form.difficulty = Number(btn.dataset.star);
      renderStars();
    });
  });
}

async function submitForm(event) {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  const formState = state.form;
  const payload = {
    subject: String(data.get('subject') || '').trim(),
    chapter: String(data.get('chapter') || '').trim(),
    source: String(data.get('source') || '').trim(),
    qtype: String(data.get('qtype') || ''),
    stem: String(data.get('stem') || '').trim(),
    images: formState.images.slice(),
    my_answer: String(data.get('my_answer') || '').trim(),
    correct_answer: String(data.get('correct_answer') || '').trim(),
    analysis: String(data.get('analysis') || '').trim(),
    error_reason: String(data.get('error_reason') || ''),
    difficulty: formState.difficulty,
    tags: parseTags(data.get('tags')),
  };

  if (!payload.subject) { toast('请填写科目'); return; }
  if (!payload.stem && payload.images.length === 0) {
    toast('请填写题干或上传题目图片');
    return;
  }
  if (formState.uploading > 0) { toast('图片还在上传，稍等一下'); return; }

  const saveBtn = $('#save-btn');
  saveBtn.disabled = true;
  saveBtn.textContent = '保存中…';
  try {
    const isEdit = Boolean(formState.id);
    await api(isEdit ? '/api/questions/' + formState.id : '/api/questions', {
      method: isEdit ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    toast(isEdit ? '修改已保存' : '错题已收录');
    state.form = { id: null, images: [], difficulty: 3, uploading: 0 };
    location.hash = '#/list';
  } catch (error) {
    toast('保存失败：' + error.message);
    saveBtn.disabled = false;
    saveBtn.textContent = isEdit ? '保存修改' : '保存错题';
  }
}

/* ------------------------------------------------------------ 统计 */

function statTile(value, label) {
  return `<div class="stat-tile"><b>${value}</b><span>${esc(label)}</span></div>`;
}

function heatLevel(count) {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  if (count <= 6) return 3;
  return 4;
}

function heatmapHtml(days) {
  if (!days.length) return '<p class="muted small">暂无数据</p>';
  const cells = [];
  const first = new Date(days[0].date + 'T00:00:00');
  const pad = (first.getDay() + 6) % 7; // 周一为一周第一天
  for (let i = 0; i < pad; i += 1) cells.push('<i class="heat-cell blank"></i>');
  days.forEach((day) => {
    const level = heatLevel(day.count);
    cells.push(
      `<i class="heat-cell l${level}" title="${esc(day.date)} · 复习 ${day.count} 次"></i>`
    );
  });
  return `
    <div class="heatmap-scroll">
      <div class="heatmap" role="img" aria-label="复习热力图，颜色越深表示当天复习次数越多">${cells.join('')}</div>
    </div>
    <div class="heat-legend muted small">
      <span>少</span>
      <i class="heat-cell l1"></i><i class="heat-cell l2"></i><i class="heat-cell l3"></i><i class="heat-cell l4"></i>
      <span>多</span>
    </div>`;
}

function barList(rows, max) {
  return `<div class="bar-list">${rows
    .map((row) => {
      const pct = max > 0 && row.value > 0
        ? Math.max(3, Math.round((row.value / max) * 100))
        : 0;
      return `
        <div class="bar-row"${row.title ? ` title="${esc(row.title)}"` : ''}>
          <span class="bar-label">${esc(row.label)}</span>
          <span class="bar-area"><i class="bar-fill" style="width:${pct}%"></i></span>
          <span class="bar-value">${row.value}</span>
        </div>`;
    })
    .join('')}</div>`;
}

function forecastLabel(iso, index) {
  if (index === 0) return '今天';
  if (index === 1) return '明天';
  const day = new Date(iso + 'T00:00:00');
  return '周' + '日一二三四五六'[day.getDay()];
}

function tableHtml(head, rows, emptyText = '暂无数据') {
  if (!rows.length) return `<p class="muted small detail-empty">${esc(emptyText)}</p>`;
  return `<table class="detail-table">
    <thead><tr>${head.map((cell) => `<th>${esc(cell)}</th>`).join('')}</tr></thead>
    <tbody>${rows
      .map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`)
      .join('')}</tbody>
  </table>`;
}

async function renderStats() {
  const data = await api('/api/stats');
  const s = data.summary;
  const heatTotal = data.heatmap.reduce((sum, day) => sum + day.count, 0);
  const heatDays = data.heatmap.filter((day) => day.count > 0);
  const reasonTotal = data.reasons.reduce((sum, item) => sum + item.count, 0);
  const maxForecast = Math.max(0, ...data.forecast.map((day) => day.count));
  const maxSubject = Math.max(0, ...data.subjects.map((item) => item.count));
  const maxReason = Math.max(0, ...data.reasons.map((item) => item.count));

  appEl.innerHTML = `
    <section class="stat-grid">
      ${statTile(s.total, '总错题')}
      ${statTile(s.due, '待复习')}
      ${statTile(s.streak, '连续打卡 · 天')}
      ${statTile(s.week_reviews, '近 7 天复习')}
    </section>
    <p class="hint stats-status-line">新录入 ${s.new} · 学习中 ${s.learning} · 已掌握 ${s.mastered} · 今天已复习 ${s.today_reviews} 次</p>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">复习热力图</h2>
        <span class="muted small">近 26 周</span>
      </div>
      ${heatmapHtml(data.heatmap)}
      <p class="hint">近 26 周共复习 ${heatTotal} 次，其中 ${heatDays.length} 天有记录。</p>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">未来 7 天待复习</h2>
        <span class="muted small">含逾期</span>
      </div>
      ${data.summary.total
        ? barList(
          data.forecast.map((day, index) => ({
            label: forecastLabel(day.date, index),
            value: day.count,
            title: day.date,
          })),
          maxForecast
        )
        : '<p class="muted small">还没有错题，去录入一道吧。</p>'}
      <p class="hint">「今天」包含此前逾期未复习的题。</p>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">科目分布</h2>
        <span class="muted small">共 ${s.total} 题</span>
      </div>
      ${data.subjects.length
        ? barList(
          data.subjects.map((item) => ({
            label: item.name,
            value: item.count,
            title: item.name,
          })),
          maxSubject
        )
        : '<p class="muted small">还没有错题，去录入一道吧。</p>'}
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">错因分布</h2>
        <span class="muted small">已标注 ${reasonTotal} 题</span>
      </div>
      ${data.reasons.length
        ? barList(
          data.reasons.map((item) => ({
            label: item.name,
            value: item.count,
            title: item.name,
          })),
          maxReason
        )
        : '<p class="muted small">还没有标注错因的题。</p>'}
      ${data.reasons.length && reasonTotal < s.total
        ? `<p class="hint">另有 ${s.total - reasonTotal} 题未填写错因。</p>`
        : ''}
    </section>

    <details class="card detail-card">
      <summary>数据明细</summary>
      <h3 class="detail-title">复习记录 · 有记录的日期</h3>
      ${tableHtml(
        ['日期', '复习次数'],
        heatDays.map((day) => [day.date, day.count]),
        '还没有复习记录'
      )}
      <h3 class="detail-title">科目分布</h3>
      ${tableHtml(['科目', '错题数'], data.subjects.map((item) => [item.name, item.count]))}
      <h3 class="detail-title">错因分布</h3>
      ${tableHtml(['错因', '题数'], data.reasons.map((item) => [item.name, item.count]))}
      <h3 class="detail-title">未来 7 天安排</h3>
      ${tableHtml(['日期', '待复习'], data.forecast.map((day) => [day.date, day.count]))}
    </details>`;
}

/* ------------------------------------------------------------ 设置 */

async function renderSettings() {
  const info = await api('/api/info');
  const s = state.meta.stats;
  appEl.innerHTML = `
    <section class="card">
      <h2 class="card-title">数据概况</h2>
      <dl class="stat-list">
        <div><dt>总错题</dt><dd>${s.total}</dd></div>
        <div><dt>待复习</dt><dd>${s.due}</dd></div>
        <div><dt>学习中</dt><dd>${s.learning + s.new}</dd></div>
        <div><dt>已掌握</dt><dd>${s.mastered}</dd></div>
      </dl>
      <p class="hint">今天已复习 ${s.today_reviews} 次。</p>
    </section>

    <section class="card">
      <h2 class="card-title">手机访问</h2>
      <p class="muted">手机和电脑连同一个 WiFi，在手机浏览器打开：</p>
      <div class="url-box">
        <code>${esc(info.lan_url)}</code>
        <button type="button" class="btn small ghost" id="copy-url">复制</button>
      </div>
      <p class="hint">首次启动如果 Windows 弹出防火墙提示，请勾选“专用网络”并允许访问。</p>
    </section>

    <section class="card">
      <h2 class="card-title">备份与导出</h2>
      <p class="muted">所有数据都在项目的 <code>data</code> 文件夹里（SQLite 数据库 + 图片），复制整个文件夹即可备份。</p>
      <a class="btn ghost block" href="/api/export" download>导出 JSON（文字数据）</a>
    </section>

    <section class="card">
      <h2 class="card-title">复习规则</h2>
      <p class="muted small">答“忘了”重置为 1 天；“模糊”间隔 ×1.5；“记住了”×2；“太简单”按难度系数放大。间隔达到 21 天后自动标记为“已掌握”。</p>
    </section>

    <p class="footer-note">电子错题本 · 本地运行，数据不出电脑</p>`;

  $('#copy-url').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(info.lan_url);
      toast('地址已复制');
    } catch (error) {
      toast(info.lan_url);
    }
  });
}

/* ------------------------------------------------------------ 图片查看器 */

function openLightbox(src) {
  const box = document.createElement('div');
  box.className = 'lightbox';
  box.innerHTML = `<img src="${esc(src)}" alt="">`;
  box.addEventListener('click', () => {
    box.remove();
    syncLock();
  });
  overlayRoot.appendChild(box);
  document.body.classList.add('locked');
}

function syncLock() {
  document.body.classList.toggle('locked', overlayRoot.children.length > 0);
}

document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-full]');
  if (trigger) {
    event.preventDefault();
    event.stopPropagation();
    openLightbox(trigger.dataset.full);
  }
});

/* ------------------------------------------------------------ 启动 */

window.addEventListener('hashchange', render);
if (!location.hash) history.replaceState(null, '', '#/review');
render();
