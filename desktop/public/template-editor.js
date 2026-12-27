// Interactive Exam Template Box Editor.
// Supports drawing new question boxes, moving/resizing existing boxes on a reference paper image,
// AI auto-segmentation, and editing each question's number, max score, rubric, and task-pack binding.

import { clampBox } from './paper-image.js';

export class BoxCanvasEditor {
  constructor({ overlayEl, onChange = () => {}, onSelect = () => {}, allowCreate = true }) {
    this.overlayEl = overlayEl;
    this.allowCreate = allowCreate;
    this.onChange = onChange;
    this.onSelect = onSelect;
    this.questions = [];
    this.selectedId = null;
    this.dragState = null;

    this._bindEvents();
  }

  setQuestions(questions, selectedId = null) {
    this.questions = questions.map((q) => ({ ...q, box: clampBox(q.box) }));
    if (selectedId !== undefined) {
      this.selectedId = selectedId;
    } else if (!this.questions.some((q) => q.id === this.selectedId)) {
      this.selectedId = this.questions[0]?.id || null;
    }
    this.render();
    this.onSelect(this.getSelected());
  }

  getSelected() {
    return this.questions.find((q) => q.id === this.selectedId) || null;
  }

  select(id) {
    this.selectedId = id;
    this.render();
    this.onSelect(this.getSelected());
  }

  _relPoint(e) {
    const rect = this.overlayEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  }

  _bindEvents() {
    this.overlayEl.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest?.('.edit-handle');
      const boxEl = e.target.closest?.('.edit-box');
      const pt = this._relPoint(e);

      if (handle && boxEl) {
        e.preventDefault();
        const q = this.questions.find((item) => item.id === boxEl.dataset.qid);
        if (!q) return;
        this.select(q.id);
        this.dragState = {
          kind: 'resize',
          corner: handle.dataset.corner,
          qid: q.id,
          startPt: pt,
          origBox: { ...q.box },
        };
        this.overlayEl.setPointerCapture(e.pointerId);
        return;
      }

      if (boxEl) {
        e.preventDefault();
        const q = this.questions.find((item) => item.id === boxEl.dataset.qid);
        if (!q) return;
        this.select(q.id);
        this.dragState = {
          kind: 'move',
          qid: q.id,
          startPt: pt,
          origBox: { ...q.box },
        };
        this.overlayEl.setPointerCapture(e.pointerId);
        return;
      }

      // Draw a brand-new question box by dragging on empty area
      if (!this.allowCreate) return;
      e.preventDefault();
      const newId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const nextNum = String(this.questions.length + 1);
      const newQ = {
        id: newId,
        question: nextNum,
        title: '',
        maxScore: 3,
        scoreStep: 1,
        taskPackId: '',
        rubric: '',
        scoringPoints: [],
        box: { x: pt.x, y: pt.y, w: 0.02, h: 0.02 },
      };
      this.questions.push(newQ);
      this.selectedId = newId;
      this.dragState = {
        kind: 'draw',
        qid: newId,
        startPt: pt,
      };
      this.overlayEl.setPointerCapture(e.pointerId);
      this.render();
    });

    this.overlayEl.addEventListener('pointermove', (e) => {
      if (!this.dragState) return;
      const pt = this._relPoint(e);
      const q = this.questions.find((item) => item.id === this.dragState.qid);
      if (!q) return;

      if (this.dragState.kind === 'draw') {
        const x1 = Math.min(this.dragState.startPt.x, pt.x);
        const y1 = Math.min(this.dragState.startPt.y, pt.y);
        const x2 = Math.max(this.dragState.startPt.x, pt.x);
        const y2 = Math.max(this.dragState.startPt.y, pt.y);
        q.box = clampBox({ x: x1, y: y1, w: Math.max(0.03, x2 - x1), h: Math.max(0.03, y2 - y1) });
      } else if (this.dragState.kind === 'move') {
        const dx = pt.x - this.dragState.startPt.x;
        const dy = pt.y - this.dragState.startPt.y;
        const nx = Math.max(
          0,
          Math.min(1 - this.dragState.origBox.w, this.dragState.origBox.x + dx),
        );
        const ny = Math.max(
          0,
          Math.min(1 - this.dragState.origBox.h, this.dragState.origBox.y + dy),
        );
        q.box = { ...this.dragState.origBox, x: nx, y: ny };
      } else if (this.dragState.kind === 'resize') {
        const b = this.dragState.origBox;
        let x1 = b.x;
        let y1 = b.y;
        let x2 = b.x + b.w;
        let y2 = b.y + b.h;
        const c = this.dragState.corner;
        if (c.includes('w')) x1 = Math.min(x2 - 0.03, pt.x);
        if (c.includes('e')) x2 = Math.max(x1 + 0.03, pt.x);
        if (c.includes('n')) y1 = Math.min(y2 - 0.03, pt.y);
        if (c.includes('s')) y2 = Math.max(y1 + 0.03, pt.y);
        q.box = clampBox({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
      }
      this.render();
    });

    const finishDrag = () => {
      if (!this.dragState) return;
      const state = this.dragState;
      this.dragState = null;
      if (state.kind === 'draw') {
        const q = this.questions.find((item) => item.id === state.qid);
        // Remove accidental tiny clicks
        if (q && (q.box.w < 0.035 || q.box.h < 0.03)) {
          this.questions = this.questions.filter((item) => item.id !== state.qid);
          this.selectedId = this.questions[0]?.id || null;
          this.render();
        }
      }
      this.onChange(this.questions);
      this.onSelect(this.getSelected());
    };

    this.overlayEl.addEventListener('pointerup', finishDrag);
    this.overlayEl.addEventListener('pointercancel', finishDrag);
  }

  render() {
    this.overlayEl.replaceChildren();
    for (const q of this.questions) {
      const el = document.createElement('div');
      el.className = 'edit-box' + (q.id === this.selectedId ? ' selected' : '');
      el.dataset.qid = q.id;
      el.style.left = `${q.box.x * 100}%`;
      el.style.top = `${q.box.y * 100}%`;
      el.style.width = `${q.box.w * 100}%`;
      el.style.height = `${q.box.h * 100}%`;

      const label = document.createElement('span');
      label.className = 'edit-box-label';
      label.textContent = `${q.question} · ${q.maxScore}分`;
      el.appendChild(label);

      for (const corner of ['nw', 'ne', 'se', 'sw']) {
        const h = document.createElement('span');
        h.className = `edit-handle handle-${corner}`;
        h.dataset.corner = corner;
        el.appendChild(h);
      }
      this.overlayEl.appendChild(el);
    }
  }
}
