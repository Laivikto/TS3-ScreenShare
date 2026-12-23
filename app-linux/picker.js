'use strict';
(function () {
  const grid = document.getElementById('grid');
  const empty = document.getElementById('empty');
  const hint = document.getElementById('hint');
  const shareBtn = document.getElementById('shareBtn');
  const refreshBtn = document.getElementById('refreshBtn');
  const cancelBtn = document.getElementById('cancelBtn');
  const tabs = Array.from(document.querySelectorAll('.tab'));

  let sources = [];
  let filter = 'all';
  let selectedId = null;
  let errorText = '';

  function filtered() {
    if (filter === 'all') return sources;
    return sources.filter((s) => s.type === filter);
  }

  function typeLabel(type) {
    return type === 'screen' ? '整个屏幕' : '窗口';
  }

  function updateFooter() {
    const has = selectedId !== null;
    shareBtn.disabled = !has;
    if (has) {
      const s = sources.find((x) => x.id === selectedId);
      hint.textContent = s ? '已选择：' + s.name : '未选择来源';
    } else {
      hint.textContent = '未选择来源';
    }
  }

  function render() {
    grid.textContent = '';
    const list = filtered();
    if (errorText) {
      grid.hidden = true;
      empty.hidden = false;
      empty.className = 'empty error';
      empty.textContent = errorText;
      updateFooter();
      return;
    }
    if (list.length === 0) {
      grid.hidden = true;
      empty.hidden = false;
      empty.className = 'empty';
      empty.textContent = sources.length === 0 ? '未发现可共享的屏幕或窗口。' : '该分类下没有来源。';
      updateFooter();
      return;
    }
    empty.hidden = true;
    grid.hidden = false;
    for (const s of list) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'card' + (s.id === selectedId ? ' selected' : '');
      card.dataset.id = s.id;
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', s.id === selectedId ? 'true' : 'false');
      card.title = s.name;

      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = typeLabel(s.type);
      card.appendChild(badge);

      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      if (s.thumbnail) {
        const img = document.createElement('img');
        img.src = s.thumbnail;
        img.alt = '';
        img.draggable = false;
        thumb.appendChild(img);
      } else {
        const ph = document.createElement('span');
        ph.className = 'placeholder';
        ph.textContent = '无预览图';
        thumb.appendChild(ph);
      }
      card.appendChild(thumb);

      const meta = document.createElement('div');
      meta.className = 'meta';
      if (s.icon) {
        const icon = document.createElement('img');
        icon.className = 'appicon';
        icon.src = s.icon;
        icon.alt = '';
        icon.draggable = false;
        meta.appendChild(icon);
      }
      const texts = document.createElement('div');
      texts.className = 'texts';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = s.name;
      const type = document.createElement('div');
      type.className = 'type';
      type.textContent = typeLabel(s.type);
      texts.appendChild(name);
      texts.appendChild(type);
      meta.appendChild(texts);
      card.appendChild(meta);

      card.addEventListener('click', () => {
        selectedId = s.id;
        render();
      });
      card.addEventListener('dblclick', () => {
        selectedId = s.id;
        confirmSelection();
      });
      grid.appendChild(card);
    }
    updateFooter();
  }

  function confirmSelection() {
    if (selectedId === null) return;
    if (!sources.some((s) => s.id === selectedId)) return;
    window.picker.action('select', { id: selectedId });
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      filter = tab.dataset.filter || 'all';
      for (const t of tabs) {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      render();
    });
  }

  refreshBtn.addEventListener('click', () => {
    errorText = '';
    refreshBtn.disabled = true;
    empty.hidden = false;
    empty.className = 'empty';
    empty.textContent = '正在刷新…';
    grid.hidden = true;
    window.picker.action('refresh');
    setTimeout(() => { refreshBtn.disabled = false; }, 800);
  });
  cancelBtn.addEventListener('click', () => window.picker.action('cancel'));
  shareBtn.addEventListener('click', confirmSelection);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      window.picker.action('cancel');
    } else if (event.key === 'Enter') {
      if (document.activeElement !== refreshBtn && document.activeElement !== cancelBtn) {
        event.preventDefault();
        confirmSelection();
      }
    }
  });

  window.picker.onSources((data) => {
    refreshBtn.disabled = false;
    const list = data && Array.isArray(data.sources) ? data.sources : [];
    errorText = data && typeof data.error === 'string' ? data.error : '';
    sources = list.map((s) => ({
      id: String(s.id || ''),
      name: String(s.name || '未命名来源'),
      type: s.type === 'screen' ? 'screen' : 'window',
      thumbnail: typeof s.thumbnail === 'string' ? s.thumbnail : '',
      icon: typeof s.icon === 'string' ? s.icon : ''
    })).filter((s) => s.id);
    if (selectedId !== null && !sources.some((s) => s.id === selectedId)) selectedId = null;
    render();
  });

  window.picker.action('refresh');
})();
