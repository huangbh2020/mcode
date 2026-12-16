/**
 * DOM element-picker scripts, injected into the browser view's page main world
 * via `webContents.executeJavaScript()` when the user toggles pick mode.
 *
 * These are string builders / constants (NOT modules) because executeJavaScript
 * runs the source in the page's own context - it has no access to our process's
 * module scope.
 *
 * UX design (mirrors Markdown preview annotations):
 * - Hovering highlights candidate elements in blue.
 * - Clicking an element opens an in-page Shadow DOM floating popover right next
 *   to the element so the user can type their modification comment in place.
 * - Confirming ("确定" / Enter) places a persistent amber highlight box +
 *   numbered pin badge (`#1`, `#2`, ...) directly on the element, and forwards
 *   `{ pickId, selector, outerHTML, url, preview, comment, action: "upsert" }`
 *   to main via `window.mcodeBridge.pickElement`.
 * - Clicking any `#N` badge on the page re-opens the popover to edit or delete
 *   that annotation.
 *
 * Security: the injected code is read-only w.r.t. page logic - it isolates its
 * own UI inside a Shadow DOM host (`#__mcode-picker-host`), stops event
 * propagation inside the popover so typing never leaks to the page, and only
 * communicates via `window.mcodeBridge.pickElement` / `exitPickMode`.
 */

/** Cap the outerHTML we forward so a giant subtree can't blow up the prompt. */
const PICKER_HTML_CAP = 2000;

export function buildPickerInjectScript(
  locale: "zh" | "en" = "zh",
  behavior: "annotate" | "instant" = "annotate",
): string {
  const strings =
    locale === "en"
      ? {
          title: "Element Note",
          placeholder: "Add modification notes (optional, Enter to confirm)…",
          hint: "Enter confirm · Shift+Enter newline",
          cancel: "Cancel",
          confirm: "Confirm",
          del: "Delete",
          close: "Close",
        }
      : {
          title: "元素批注",
          placeholder: "输入修改意见或批注（可留空直接确定）…",
          hint: "Enter 确定 · Shift+Enter 换行",
          cancel: "取消",
          confirm: "确定",
          del: "删除",
          close: "关闭",
        };

  return `
(function () {
  if (window.__mcodePickerActive) return 'mcode-picker-already-active';
  window.__mcodePickerActive = true;

  var cap = ${PICKER_HTML_CAP};
  var STR = ${JSON.stringify(strings)};
  var currentBehavior = ${JSON.stringify(behavior)};
  var isDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);

  // Shadow DOM host so page CSS never leaks in or out.
  var host = document.createElement('div');
  host.id = '__mcode-picker-host';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  var root = host.attachShadow({ mode: 'open' });
  (document.documentElement || document.body).appendChild(host);

  // Hover highlight overlay (blue in annotate mode, emerald in instant mode).
  var hoverOverlay = document.createElement('div');
  function applyHoverTheme() {
    var border = currentBehavior === 'instant' ? '#10b981' : '#4f8cff';
    var bg = currentBehavior === 'instant' ? 'rgba(16,185,129,0.14)' : 'rgba(79,140,255,0.12)';
    hoverOverlay.style.borderColor = border;
    hoverOverlay.style.background = bg;
  }
  hoverOverlay.style.cssText =
    'position:fixed;pointer-events:none;display:none;' +
    'border:2px solid #4f8cff;background:rgba(79,140,255,0.12);' +
    'border-radius:3px;transition:all 0.04s ease-out;';
  applyHoverTheme();
  root.appendChild(hoverOverlay);

  // Container for persistent pinned markers (#1, #2, ...).
  var pinsLayer = document.createElement('div');
  pinsLayer.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
  root.appendChild(pinsLayer);

  // Floating annotation popover.
  var popover = document.createElement('div');
  popover.style.cssText =
    'position:fixed;pointer-events:auto;display:none;width:304px;max-width:calc(100vw - 16px);' +
    'border-radius:10px;padding:10px;box-sizing:border-box;' +
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
    (isDark
      ? 'background:#1c1c22;color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);box-shadow:0 12px 32px rgba(0,0,0,0.55);'
      : 'background:#ffffff;color:#18181b;border:1px solid rgba(0,0,0,0.12);box-shadow:0 12px 32px rgba(0,0,0,0.18);');

  var popHeader = document.createElement('div');
  popHeader.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;';
  var popTitleWrap = document.createElement('div');
  popTitleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;flex:1;';
  var popDot = document.createElement('span');
  popDot.style.cssText = 'width:7px;height:7px;border-radius:9999px;background:#f59e0b;flex-shrink:0;';
  var popTitle = document.createElement('span');
  popTitle.style.cssText = 'font-size:11px;font-weight:600;flex-shrink:0;';
  popTitle.textContent = STR.title;
  var popPreview = document.createElement('span');
  popPreview.style.cssText =
    'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;opacity:0.65;' +
    'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;';
  popTitleWrap.appendChild(popDot);
  popTitleWrap.appendChild(popTitle);
  popTitleWrap.appendChild(popPreview);

  var popCloseBtn = document.createElement('button');
  popCloseBtn.type = 'button';
  popCloseBtn.textContent = '×';
  popCloseBtn.title = STR.close;
  popCloseBtn.style.cssText =
    'border:none;background:transparent;color:inherit;opacity:0.6;cursor:pointer;' +
    'font-size:15px;line-height:1;padding:2px 5px;border-radius:4px;flex-shrink:0;';
  popHeader.appendChild(popTitleWrap);
  popHeader.appendChild(popCloseBtn);
  popover.appendChild(popHeader);

  var popTextarea = document.createElement('textarea');
  popTextarea.rows = 3;
  popTextarea.placeholder = STR.placeholder;
  popTextarea.style.cssText =
    'width:100%;box-sizing:border-box;resize:none;border-radius:7px;padding:7px 9px;' +
    'font-size:12px;line-height:1.45;font-family:inherit;outline:none;' +
    (isDark
      ? 'background:#121216;color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);'
      : 'background:#f8fafc;color:#18181b;border:1px solid rgba(0,0,0,0.14);');
  popover.appendChild(popTextarea);

  var popFooter = document.createElement('div');
  popFooter.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:8px;';
  var popLeft = document.createElement('div');
  popLeft.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;';
  var popDelBtn = document.createElement('button');
  popDelBtn.type = 'button';
  popDelBtn.textContent = STR.del;
  popDelBtn.style.cssText =
    'display:none;border:none;background:rgba(239,68,68,0.12);color:#ef4444;cursor:pointer;' +
    'font-size:11px;font-weight:500;padding:4px 8px;border-radius:6px;';
  var popHint = document.createElement('span');
  popHint.textContent = STR.hint;
  popHint.style.cssText = 'font-size:10px;opacity:0.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  popLeft.appendChild(popDelBtn);
  popLeft.appendChild(popHint);

  var popActions = document.createElement('div');
  popActions.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0;';
  var popCancelBtn = document.createElement('button');
  popCancelBtn.type = 'button';
  popCancelBtn.textContent = STR.cancel;
  popCancelBtn.style.cssText =
    'border:none;background:transparent;color:inherit;opacity:0.75;cursor:pointer;' +
    'font-size:11px;padding:4px 8px;border-radius:6px;';
  var popSaveBtn = document.createElement('button');
  popSaveBtn.type = 'button';
  popSaveBtn.textContent = STR.confirm;
  popSaveBtn.style.cssText =
    'border:none;background:#f59e0b;color:#ffffff;cursor:pointer;' +
    'font-size:11px;font-weight:600;padding:4px 12px;border-radius:6px;';
  popActions.appendChild(popCancelBtn);
  popActions.appendChild(popSaveBtn);
  popFooter.appendChild(popLeft);
  popFooter.appendChild(popActions);
  popover.appendChild(popFooter);

  root.appendChild(popover);

  // Prevent host page from reacting to clicks/keys inside our popover.
  ['mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'keypress', 'input'].forEach(function (evName) {
    popover.addEventListener(evName, function (e) { e.stopPropagation(); });
  });

  var pins = [];
  var activeDraft = null; // { el, selector, outerHTML, url, preview, existingPinId }
  var repositionRaf = 0;

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  }
  function showHover(el) {
    if (activeDraft) { hoverOverlay.style.display = 'none'; return; }
    var p = rectOf(el);
    hoverOverlay.style.left = p.left + 'px';
    hoverOverlay.style.top = p.top + 'px';
    hoverOverlay.style.width = p.width + 'px';
    hoverOverlay.style.height = p.height + 'px';
    hoverOverlay.style.display = 'block';
  }
  function hideHover() { hoverOverlay.style.display = 'none'; }

  function buildSelector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      var part = node.tagName.toLowerCase();
      if (node.id) { part += '#' + CSS.escape(node.id); parts.unshift(part); break; }
      var classes = Array.from(node.classList).filter(Boolean);
      if (classes.length) part += '.' + classes.map(function (c) { return CSS.escape(c); }).join('.');
      var parent = node.parentElement;
      if (parent) {
        var sameTag = Array.from(parent.children).filter(function (c) { return c.tagName === node.tagName; });
        if (sameTag.length > 1) {
          var idx = sameTag.indexOf(node) + 1;
          part += ':nth-child(' + idx + ')';
        }
      }
      parts.unshift(part);
      node = node.parentElement;
      if (parts.length >= 5) break;
    }
    return parts.join(' > ');
  }

  function previewFor(el, selector) {
    var tag = el.tagName.toLowerCase();
    var idCls = '';
    if (el.id) idCls = '#' + el.id;
    else if (el.className && typeof el.className === 'string' && el.className.trim()) {
      idCls = '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.');
    }
    return (selector || (tag + idCls)).slice(0, 40);
  }

  function sendToBridge(payload) {
    try {
      if (!window.mcodeBridge || typeof window.mcodeBridge.pickElement !== 'function') {
        console.error('[mcode-picker] bridge unavailable');
        return;
      }
      window.mcodeBridge.pickElement(payload);
    } catch (err) {
      console.error('[mcode-picker] pickElement failed:', err);
    }
  }

  function renderPins() {
    pinsLayer.innerHTML = '';
    pins.forEach(function (pin, idx) {
      var box = document.createElement('div');
      box.style.cssText =
        'position:fixed;pointer-events:none;border:2px solid #f59e0b;' +
        'background:rgba(245,158,11,0.10);border-radius:4px;' +
        'box-shadow:0 0 0 1px rgba(245,158,11,0.22);';

      var badge = document.createElement('button');
      badge.type = 'button';
      badge.style.cssText =
        'position:fixed;pointer-events:auto;cursor:pointer;border:none;' +
        'display:inline-flex;align-items:center;gap:4px;max-width:220px;' +
        'padding:2px 7px;border-radius:9999px;background:#f59e0b;color:#ffffff;' +
        'font:600 11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
        'box-shadow:0 2px 8px rgba(0,0,0,0.3);user-select:none;';
      var numSpan = document.createElement('span');
      numSpan.textContent = '#' + (idx + 1);
      badge.appendChild(numSpan);
      var trimmed = (pin.comment || '').trim();
      if (trimmed) {
        var noteSpan = document.createElement('span');
        noteSpan.textContent = '· ' + trimmed;
        noteSpan.style.cssText =
          'font-weight:400;opacity:0.95;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:145px;';
        badge.appendChild(noteSpan);
      }
      badge.title = trimmed ? ('#' + (idx + 1) + ' ' + trimmed) : (pin.preview || pin.selector);
      badge.addEventListener('mousedown', function (e) { e.stopPropagation(); });
      badge.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openPopoverForPin(pin);
      });

      pin.boxEl = box;
      pin.badgeEl = badge;
      pinsLayer.appendChild(box);
      pinsLayer.appendChild(badge);
    });
    repositionAll();
  }

  function positionPopoverForElement(el) {
    var r = rectOf(el);
    var popW = popover.offsetWidth || 304;
    var popH = popover.offsetHeight || 160;
    var pad = 8;
    var left = Math.max(pad, Math.min(r.left, window.innerWidth - popW - pad));
    var fitsBelow = r.bottom + 8 + popH <= window.innerHeight - pad;
    var top = fitsBelow ? r.bottom + 8 : Math.max(pad, r.top - 8 - popH);
    popover.style.left = left + 'px';
    popover.style.top = top + 'px';
  }

  function repositionAll() {
    pins.forEach(function (pin) {
      if (!pin.el || !pin.el.isConnected) {
        if (pin.boxEl) pin.boxEl.style.display = 'none';
        if (pin.badgeEl) pin.badgeEl.style.display = 'none';
        return;
      }
      var r = rectOf(pin.el);
      if (r.width === 0 && r.height === 0) {
        pin.boxEl.style.display = 'none';
        pin.badgeEl.style.display = 'none';
        return;
      }
      pin.boxEl.style.display = 'block';
      pin.boxEl.style.left = r.left + 'px';
      pin.boxEl.style.top = r.top + 'px';
      pin.boxEl.style.width = r.width + 'px';
      pin.boxEl.style.height = r.height + 'px';

      pin.badgeEl.style.display = 'inline-flex';
      var badgeLeft = Math.max(4, Math.min(r.left, window.innerWidth - 70));
      var badgeTop = r.top >= 24 ? r.top - 22 : Math.min(r.top + 4, window.innerHeight - 24);
      pin.badgeEl.style.left = badgeLeft + 'px';
      pin.badgeEl.style.top = badgeTop + 'px';
    });
    if (activeDraft && activeDraft.el && activeDraft.el.isConnected) {
      positionPopoverForElement(activeDraft.el);
    }
  }

  function scheduleReposition() {
    if (repositionRaf) return;
    repositionRaf = requestAnimationFrame(function () {
      repositionRaf = 0;
      repositionAll();
    });
  }

  function closePopover() {
    activeDraft = null;
    popover.style.display = 'none';
    popTextarea.value = '';
  }

  function openPopover(el, existingPin) {
    var selector = existingPin ? existingPin.selector : buildSelector(el);
    var html = existingPin ? existingPin.outerHTML : (el.outerHTML || '');
    if (html.length > cap) html = html.slice(0, cap) + '\\u2026';
    var preview = existingPin ? existingPin.preview : previewFor(el, selector);

    activeDraft = {
      el: el,
      selector: selector,
      outerHTML: html,
      url: location.href,
      preview: preview,
      existingPinId: existingPin ? existingPin.pickId : null,
    };

    var pinIdx = existingPin ? pins.indexOf(existingPin) : -1;
    popTitle.textContent = pinIdx >= 0 ? ('#' + (pinIdx + 1) + ' ' + STR.title) : STR.title;
    popPreview.textContent = preview;
    popTextarea.value = existingPin ? (existingPin.comment || '') : '';
    popDelBtn.style.display = existingPin ? 'inline-block' : 'none';
    popHint.style.display = existingPin ? 'none' : 'inline';

    hideHover();
    popover.style.display = 'block';
    positionPopoverForElement(el);
    setTimeout(function () {
      popTextarea.focus();
      var len = popTextarea.value.length;
      popTextarea.setSelectionRange(len, len);
    }, 0);
  }

  function openPopoverForPin(pin) {
    openPopover(pin.el, pin);
  }

  function confirmPopover() {
    if (!activeDraft) return;
    var draft = activeDraft;
    var comment = popTextarea.value.trim();
    var pickId = draft.existingPinId;

    if (pickId) {
      for (var i = 0; i < pins.length; i++) {
        if (pins[i].pickId === pickId) {
          pins[i].comment = comment;
          pins[i].url = draft.url;
          break;
        }
      }
    } else {
      pickId = 'pick-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
      pins.push({
        pickId: pickId,
        el: draft.el,
        selector: draft.selector,
        outerHTML: draft.outerHTML,
        url: draft.url,
        preview: draft.preview,
        comment: comment,
        boxEl: null,
        badgeEl: null,
      });
    }

    sendToBridge({
      pickId: pickId,
      selector: draft.selector,
      outerHTML: draft.outerHTML,
      url: draft.url,
      preview: draft.preview,
      comment: comment,
      action: 'upsert',
    });

    closePopover();
    renderPins();

    // Brief green flash on the newly confirmed pin box.
    for (var j = 0; j < pins.length; j++) {
      if (pins[j].pickId === pickId && pins[j].boxEl) {
        (function (box) {
          box.style.borderColor = '#22c55e';
          setTimeout(function () { box.style.borderColor = '#f59e0b'; }, 280);
        })(pins[j].boxEl);
        break;
      }
    }
  }

  function deleteActivePin() {
    if (!activeDraft || !activeDraft.existingPinId) {
      closePopover();
      return;
    }
    var targetId = activeDraft.existingPinId;
    var removed = null;
    pins = pins.filter(function (p) {
      if (p.pickId === targetId) { removed = p; return false; }
      return true;
    });
    if (removed) {
      sendToBridge({
        pickId: removed.pickId,
        selector: removed.selector,
        outerHTML: removed.outerHTML,
        url: removed.url,
        preview: removed.preview,
        comment: removed.comment,
        action: 'remove',
      });
    }
    closePopover();
    renderPins();
  }

  popCloseBtn.addEventListener('click', closePopover);
  popCancelBtn.addEventListener('click', closePopover);
  popSaveBtn.addEventListener('click', confirmPopover);
  popDelBtn.addEventListener('click', deleteActivePin);
  popTextarea.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePopover();
      return;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) {
      e.preventDefault();
      confirmPopover();
    }
  });

  function isFromHost(e) {
    if (e.target === host) return true;
    if (e.composedPath) {
      var path = e.composedPath();
      for (var i = 0; i < path.length; i++) {
        if (path[i] === host) return true;
      }
    }
    return false;
  }

  function onOver(e) {
    if (isFromHost(e)) return;
    var el = e.target;
    if (!el || el === document.documentElement || el === document.body) { hideHover(); return; }
    showHover(el);
  }
  function onMove(e) { onOver(e); }
  function onClick(e) {
    if (isFromHost(e)) return;
    var el = e.target;
    if (!el || el === document.documentElement || el === document.body) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (currentBehavior === 'instant') {
      var selector = buildSelector(el);
      var html = el.outerHTML || '';
      if (html.length > cap) html = html.slice(0, cap) + '\\u2026';
      var preview = previewFor(el, selector);
      var p = rectOf(el);
      var flashBox = document.createElement('div');
      flashBox.style.cssText =
        'position:fixed;pointer-events:none;border:2px solid #10b981;' +
        'background:rgba(16,185,129,0.22);border-radius:4px;' +
        'box-shadow:0 0 0 2px rgba(16,185,129,0.25);transition:opacity 0.35s ease-out;' +
        'left:' + p.left + 'px;top:' + p.top + 'px;width:' + p.width + 'px;height:' + p.height + 'px;';
      root.appendChild(flashBox);
      setTimeout(function () { flashBox.style.opacity = '0'; }, 80);
      setTimeout(function () { if (flashBox.parentNode) flashBox.parentNode.removeChild(flashBox); }, 450);
      sendToBridge({
        selector: selector,
        outerHTML: html,
        url: location.href,
        preview: preview,
      });
      return;
    }

    // If a popover is already open and the user typed a note or was editing,
    // auto-save it before switching to the newly clicked element.
    if (activeDraft) {
      if (popTextarea.value.trim().length > 0 || activeDraft.existingPinId) {
        confirmPopover();
      } else {
        closePopover();
      }
    }

    var existing = null;
    for (var i = 0; i < pins.length; i++) {
      if (pins[i].el === el) { existing = pins[i]; break; }
    }
    openPopover(el, existing);
  }
  function onKey(e) {
    if (isFromHost(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (activeDraft) {
        closePopover();
        return;
      }
      window.__mcodePickerRemove && window.__mcodePickerRemove();
      try {
        window.mcodeBridge && typeof window.mcodeBridge.exitPickMode === 'function' && window.mcodeBridge.exitPickMode();
      } catch (_) {}
    }
  }

  document.addEventListener('mouseover', onOver, true);
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', scheduleReposition, true);
  window.addEventListener('resize', scheduleReposition);

  // Sync pin removals / comment edits triggered from the renderer's PickedElementsBar.
  window.__mcodePickerSyncPins = function (incoming) {
    if (!Array.isArray(incoming)) return;
    var map = {};
    for (var i = 0; i < incoming.length; i++) {
      map[incoming[i].pickId] = incoming[i].comment;
    }
    pins = pins.filter(function (p) {
      if (Object.prototype.hasOwnProperty.call(map, p.pickId)) {
        p.comment = map[p.pickId];
        return true;
      }
      return false;
    });
    if (activeDraft && activeDraft.existingPinId && !Object.prototype.hasOwnProperty.call(map, activeDraft.existingPinId)) {
      closePopover();
    }
    renderPins();
  };

  window.__mcodePickerFocusPin = function (pickId) {
    for (var i = 0; i < pins.length; i++) {
      if (pins[i].pickId === pickId && pins[i].el && pins[i].el.isConnected) {
        var pin = pins[i];
        pin.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(function () {
          repositionAll();
          openPopoverForPin(pin);
        }, 180);
        return true;
      }
    }
    return false;
  };

  window.__mcodePickerSetBehavior = function (nextBehavior) {
    currentBehavior = nextBehavior === 'instant' ? 'instant' : 'annotate';
    applyHoverTheme();
    if (currentBehavior === 'instant' && activeDraft) {
      closePopover();
    }
  };

  window.__mcodePickerRemove = function () {
    document.removeEventListener('mouseover', onOver, true);
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', scheduleReposition, true);
    window.removeEventListener('resize', scheduleReposition);
    if (repositionRaf) cancelAnimationFrame(repositionRaf);
    if (host.parentNode) host.parentNode.removeChild(host);
    window.__mcodePickerActive = false;
    delete window.__mcodePickerRemove;
    delete window.__mcodePickerSyncPins;
    delete window.__mcodePickerFocusPin;
    delete window.__mcodePickerSetBehavior;
  };

  return 'mcode-picker-injected';
})();
`;
}

/**
 * Remove the picker: tears down all listeners, pins, popover, and host.
 */
export const PICKER_REMOVE_SCRIPT = `
(function () {
  if (window.__mcodePickerRemove) { window.__mcodePickerRemove(); }
  'mcode-picker-removed';
})();
`;
