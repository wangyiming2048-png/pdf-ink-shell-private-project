import { applyAnnotationsToPdf } from './pdf-serializer.js';

const CHUNK_RAW_BYTES = 3 * 1024 * 1024;

function uid() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, i + step);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

/**
 * Persistence controller for in-place native PDF overwrite, readonly unlocking,
 * and standalone annotated PDF copy downloads.
 */
export function createPersistenceController({
  els,
  state,
  sendRuntimeMessage,
  setSaveState,
  loadPdfFromBytes,
  clearLassoSelection,
  redrawAllMountedOverlays
}) {
  const showReadOnlyBanner = ({ forSave = false } = {}) => {
    if (!els.readonlyBanner) return;
    state.pendingSaveAfterUnlock = Boolean(forSave);
    if (els.readonlyBannerMsg) {
      els.readonlyBannerMsg.textContent = forSave
        ? '目标 PDF 带有“只读”属性，当前无法覆盖写入。'
        : '当前 PDF 带有“只读”属性，修改后需要解除只读才能原地覆盖保存。';
    }
    if (els.btnUnlockReadonly) {
      els.btnUnlockReadonly.disabled = false;
      els.btnUnlockReadonly.textContent = forSave ? '解除只读并立即保存' : '解除只读状态';
    }
    els.readonlyBanner.classList.remove('hidden');
  };

  const hideReadOnlyBanner = () => {
    els.readonlyBanner?.classList.add('hidden');
  };

  const flushOpenFloatingTextInputs = () => {
    document.querySelectorAll('.floating-text-input').forEach((ta) => ta.blur());
  };

  const buildDeletedObject = (deletedMap = state.deletedExistingByPage) => {
    const deletedObj = {};
    for (const [pIdx, set] of deletedMap.entries()) {
      if (set.size > 0) deletedObj[pIdx] = [...set];
    }
    return deletedObj;
  };

  const hasPendingChanges = () => (
    state.addedStrokes.length > 0 ||
    state.addedTexts.length > 0 ||
    state.addedHighlights.length > 0 ||
    [...state.deletedExistingByPage.values()].some((s) => s.size > 0)
  );

  const captureSnapshot = () => {
    const strokes = state.addedStrokes.slice();
    const texts = state.addedTexts.slice();
    const highlights = state.addedHighlights.slice();
    const deletedMap = new Map();
    for (const [pIdx, set] of state.deletedExistingByPage.entries()) {
      if (set.size > 0) deletedMap.set(pIdx, new Set(set));
    }
    return {
      strokes,
      texts,
      highlights,
      deletedMap,
      strokeIds: new Set(strokes.map((s) => s.id)),
      textIds: new Set(texts.map((t) => t.id)),
      highlightIds: new Set(highlights.map((h) => h.id)),
      undoLen: state.undoStack.length
    };
  };

  const buildSerializedPdfBytes = (snap = null, { allowIgnoreEncryption = false } = {}) => {
    const changes = snap
      ? {
          addedStrokes: snap.strokes,
          addedTexts: snap.texts,
          addedHighlights: snap.highlights,
          deletedAnnotIndicesByPage: buildDeletedObject(snap.deletedMap)
        }
      : {
          addedStrokes: state.addedStrokes,
          addedTexts: state.addedTexts,
          addedHighlights: state.addedHighlights,
          deletedAnnotIndicesByPage: buildDeletedObject()
        };
    return applyAnnotationsToPdf(state.pdfBytes, changes, { allowIgnoreEncryption });
  };

  const downloadAnnotatedCopy = async () => {
    if (!state.pdfBytes) return;
    flushOpenFloatingTextInputs();
    setSaveState('dot-warn', '正在导出 PDF 副本...', 'warn');
    try {
      const outBytes = hasPendingChanges()
        ? await buildSerializedPdfBytes(null, { allowIgnoreEncryption: true })
        : state.pdfBytes;

      const rawName = (els.docName?.textContent || 'document.pdf').trim();
      const dlName = rawName.toLowerCase().endsWith('.pdf')
        ? `${rawName.slice(0, -4)}_annotated.pdf`
        : `${rawName}_annotated.pdf`;

      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = dlName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setSaveState('dot-ok', `已下载副本: ${dlName}`, 'ok');
    } catch (err) {
      setSaveState('dot-err', `导出失败: ${err.message}`, 'err');
    }
  };

  const saveInPlace = async () => {
    if (state.saving || !state.pdfBytes || !state.fileUrl) return;
    flushOpenFloatingTextInputs();
    clearLassoSelection();
    if (!hasPendingChanges()) {
      setSaveState('dot-ok', '已是最新，无需保存', 'ok');
      return;
    }
    if (!state.nativeHostReady) {
      setSaveState('dot-err', '未注册写盘宿主 (install_host.ps1)', 'err');
      return;
    }

    state.saving = true;
    els.btnSave.disabled = true;
    setSaveState('dot-warn', '正在原地写入...', 'warn');

    const snapshot = captureSnapshot();
    const sessionId = uid();
    let sessionStarted = false;
    try {
      const updatedBytes = await buildSerializedPdfBytes(snapshot, { allowIgnoreEncryption: false });

      const startRes = await sendRuntimeMessage({
        type: 'NATIVE_SAVE_START',
        id: sessionId,
        fileUrl: state.fileUrl
      });
      if (!startRes?.ok) {
        if (startRes?.code === 'READONLY_TARGET') {
          state.targetReadOnly = true;
          state.readonlyPromptDismissed = false;
          showReadOnlyBanner({ forSave: true });
          setSaveState('dot-warn', '文件为只读，请确认解除后保存', 'warn');
          return;
        }
        throw new Error(startRes?.error || '无法启动本地写盘会话');
      }
      sessionStarted = true;

      for (let offset = 0; offset < updatedBytes.length; offset += CHUNK_RAW_BYTES) {
        const slice = updatedBytes.subarray(offset, offset + CHUNK_RAW_BYTES);
        const b64 = uint8ToBase64(slice);
        const chunkRes = await sendRuntimeMessage({
          type: 'NATIVE_SAVE_CHUNK',
          id: sessionId,
          data: b64
        });
        if (!chunkRes?.ok) {
          throw new Error(chunkRes?.error || '分片写入失败');
        }
      }

      const commitRes = await sendRuntimeMessage({
        type: 'NATIVE_SAVE_COMMIT',
        id: sessionId
      });
      sessionStarted = false;
      if (!commitRes?.ok) {
        if (commitRes?.code === 'READONLY_TARGET') {
          await sendRuntimeMessage({ type: 'NATIVE_SAVE_ABORT', id: sessionId }).catch(() => {});
          state.targetReadOnly = true;
          state.readonlyPromptDismissed = false;
          showReadOnlyBanner({ forSave: true });
          setSaveState('dot-warn', '文件为只读，请确认解除后保存', 'warn');
          return;
        }
        throw new Error(commitRes?.error || '原子提交失败');
      }

      const scrollLeft = els.viewerContainer.scrollLeft;
      const scrollTop = els.viewerContainer.scrollTop;

      // Remove only the items included in the saved snapshot; preserve any strokes/notes drawn mid-save
      state.addedStrokes = state.addedStrokes.filter((s) => !snapshot.strokeIds.has(s.id));
      state.addedTexts = state.addedTexts.filter((t) => !snapshot.textIds.has(t.id));
      state.addedHighlights = state.addedHighlights.filter((h) => !snapshot.highlightIds.has(h.id));
      for (const [pIdx, savedSet] of snapshot.deletedMap.entries()) {
        const cur = state.deletedExistingByPage.get(pIdx);
        if (!cur) continue;
        for (const idx of savedSet) cur.delete(idx);
        if (cur.size === 0) state.deletedExistingByPage.delete(pIdx);
      }

      const stillDirty = hasPendingChanges();
      state.dirty = stillDirty;
      if (!stillDirty) {
        state.undoStack = [];
        state.redoStack = [];
      } else if (state.undoStack.length >= snapshot.undoLen) {
        state.undoStack = state.undoStack.slice(snapshot.undoLen);
      }

      state.targetReadOnly = false;
      state.pendingSaveAfterUnlock = false;
      hideReadOnlyBanner();

      await loadPdfFromBytes(updatedBytes, {
        scrollLeft,
        scrollTop,
        reRunSearch: true,
        preserveSearchScroll: true
      });
      if (stillDirty && typeof redrawAllMountedOverlays === 'function') {
        redrawAllMountedOverlays();
      }
      els.viewerContainer.scrollLeft = scrollLeft;
      els.viewerContainer.scrollTop = scrollTop;

      const hhmmss = new Date().toTimeString().slice(0, 8);
      if (stillDirty) {
        setSaveState('dot-warn', `已保存 ${hhmmss}（仍有新笔迹未保存）`, 'warn');
      } else {
        setSaveState('dot-ok', `已原地保存 ${hhmmss}`, 'ok');
      }
    } catch (err) {
      if (sessionStarted) {
        try {
          await sendRuntimeMessage({ type: 'NATIVE_SAVE_ABORT', id: sessionId });
        } catch {
          // ignore
        }
      }
      if (err?.code === 'ENCRYPTED_PDF') {
        setSaveState('dot-err', err.message, 'err');
      } else {
        setSaveState('dot-err', `保存失败: ${err.message}`, 'err');
      }
    } finally {
      state.saving = false;
      els.btnSave.disabled = false;
    }
  };

  const checkTargetReadOnly = async () => {
    if (!state.nativeHostReady || !state.fileUrl || !state.fileUrl.toLowerCase().startsWith('file://')) {
      return;
    }
    try {
      const res = await sendRuntimeMessage({
        type: 'CHECK_FILE_WRITABLE',
        fileUrl: state.fileUrl
      });
      state.targetReadOnly = Boolean(res?.ok && res.readOnly);
      if (state.targetReadOnly && state.dirty && !state.readonlyPromptDismissed) {
        showReadOnlyBanner({ forSave: false });
      }
    } catch {
      // ignore
    }
  };

  const checkNativeHost = async () => {
    try {
      const res = await sendRuntimeMessage({ type: 'PING_NATIVE_HOST' });
      if (res?.ok) {
        state.nativeHostReady = true;
        state.ecdictReady = Boolean(res.ecdictReady);
        const label = state.ecdictReady ? '写盘 + ECDICT 就绪' : '写盘就绪 (未装 ECDICT)';
        setSaveState('dot-ok', label, state.ecdictReady ? 'ok' : 'warn');
        checkTargetReadOnly();
      } else {
        state.nativeHostReady = false;
        setSaveState('dot-err', '未注册写盘宿主', 'err');
      }
    } catch {
      state.nativeHostReady = false;
      setSaveState('dot-err', '写盘宿主未连接', 'err');
    }
  };

  const bindReadOnlyBannerButtons = () => {
    els.btnUnlockReadonly?.addEventListener('click', async () => {
      if (!state.fileUrl) return;
      const shouldSaveNow = state.pendingSaveAfterUnlock;
      els.btnUnlockReadonly.disabled = true;
      els.btnUnlockReadonly.textContent = '正在解除只读...';
      try {
        const res = await sendRuntimeMessage({
          type: 'CLEAR_FILE_READONLY',
          fileUrl: state.fileUrl
        });
        if (!res?.ok || res.readOnly) {
          throw new Error(res?.error || '未能解除只读属性');
        }
        state.targetReadOnly = false;
        state.readonlyPromptDismissed = false;
        state.pendingSaveAfterUnlock = false;
        hideReadOnlyBanner();
        if (shouldSaveNow) {
          await saveInPlace();
        } else if (state.dirty) {
          setSaveState('dot-warn', '已解除只读 · 未保存 (Ctrl+S)', 'warn');
        } else {
          setSaveState('dot-ok', state.ecdictReady ? '已解除只读 · 写盘 + ECDICT 就绪' : '已解除只读 · 写盘就绪', 'ok');
        }
      } catch (err) {
        els.btnUnlockReadonly.disabled = false;
        els.btnUnlockReadonly.textContent = shouldSaveNow ? '重试解除并保存' : '重试解除只读';
        if (els.readonlyBannerMsg) {
          els.readonlyBannerMsg.textContent = `解除只读失败：${err.message}`;
        }
      }
    });

    els.btnDismissReadonly?.addEventListener('click', () => {
      state.readonlyPromptDismissed = true;
      state.pendingSaveAfterUnlock = false;
      hideReadOnlyBanner();
    });
  };

  return {
    showReadOnlyBanner,
    hideReadOnlyBanner,
    downloadAnnotatedCopy,
    saveInPlace,
    checkTargetReadOnly,
    checkNativeHost,
    bindReadOnlyBannerButtons
  };
}
