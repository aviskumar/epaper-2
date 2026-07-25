// --- Globals & Engine States ---
let qpdfEngine = null;

const AppState = { index: {}, selection: { date: '', lang: '', paper: '', city: '' } };
const Config = { themes: ['light', 'dark', 'sepia'], themeIdx: 0, drawerOpen: true, DEBUG: false };

// --- DOM Cache ---
const DOM = {
    readerCanvas: null,
    pageViewArea: null,
    floatingIndicator: null,
    loadingScreen: null,
    zoomText: null,
    emptyState: null,
    readerControls: null,
    floatPages: null,
    floatProgress: null,
    thumbnailList: null,
    sidebar: null,
    thumbnailDrawer: null,
    loadingTitle: null,
    loadingStatus: null,
    progressFill: null,
    datePicker: null,
    btnToday: null,
    btnYesterday: null,
    langSelect: null,
    paperSelect: null,
    editionSelect: null,
    loadBtn: null,
    downloadBtn: null,
    readerPaperTitle: null,
    readerPaperSub: null,
    recentSection: null,
    recentList: null,
    mobilePrev: null,
    mobileNext: null,
    zoomToast: null,
    desktopPrev: null,
    desktopNext: null
};

function initDOMCache() {
    for (const key in DOM) {
        const id = key.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
        DOM[key] = document.getElementById(id);
    }
}

function getLocalDateString(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function safeUnlink(path) {
    if (!qpdfEngine) return;
    try { qpdfEngine.FS.unlink(path); } catch (e) { }
}

function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function logDebug(...args) {
    if (Config.DEBUG) console.log(...args);
}

function handleError(msg, err) {
    console.error(msg, err);
    alert(`${msg} Check console for details.`);
}

// --- Zoom Toast Helper ---
let _zoomToastTimer = null;
function showZoomToast(zoomLevel) {
    const toast = DOM.zoomToast;
    if (!toast) return;
    toast.textContent = `${zoomLevel}%`;
    toast.classList.remove('hidden');
    toast.classList.add('visible');
    clearTimeout(_zoomToastTimer);
    _zoomToastTimer = setTimeout(() => {
        toast.classList.remove('visible');
        setTimeout(() => toast.classList.add('hidden'), 200);
    }, 700);
}

// --- READER ENGINE ---
const Reader = {
    mode: null,
    pdfDoc: null,
    imgUrls: [],
    currentPdfBytes: null,
    pageData: [],
    contentType: null,
    pdfPageCache: new Map(),
    pageNum: 1,
    total: 0,
    zoom: -1,
    fit: 'page',
    rotation: 0,
    isRendering: false,
    scrollMode: false,
    currentRenderTask: null,
    _scrollObserver: null,
    _renderedScrollPages: null,
    _pendingZoom: null,
    _zoomRAFPending: false,

    async destroyCurrent() {
        if (this._scrollObserver) {
            this._scrollObserver.disconnect();
            this._scrollObserver = null;
        }
        document.querySelectorAll('.scroll-page-item canvas').forEach(c => {
            c.width = 0; c.height = 0;
        });

        if (DOM.readerCanvas) {
            DOM.readerCanvas.width = 0;
            DOM.readerCanvas.height = 0;
        }

        if (this.pdfDoc) {
            try { await this.pdfDoc.destroy(); } catch (e) { console.warn('pdfDoc.destroy() failed:', e); }
        }
        for (const doc of this.pdfPageCache.values()) {
            try { await doc.destroy(); } catch (e) { console.warn('cached page doc destroy() failed:', e); }
        }
        this.pdfPageCache.clear();

        this.pdfDoc = null;
        this.currentPdfBytes = null;
        this.pageData = [];
        this.imgUrls = [];
        this._renderedScrollPages = new Set();
        this.currentRenderTask = null;
    },

    async loadPDF(pdfDataArray) {
        if (!window.pdfjsLib) throw new Error("PDF.js Library is missing.");
        await this.destroyCurrent();
        this.currentPdfBytes = pdfDataArray;
        this.pdfDoc = await window.pdfjsLib.getDocument({ data: pdfDataArray }).promise;
        this.total = this.pdfDoc.numPages;
        this.mode = 'pdf';
        this.initViewer();
    },

    async loadImages(urls) {
        await this.destroyCurrent();
        this.imgUrls = urls;
        this.total = urls.length;
        this.mode = 'img';
        this.initViewer();
    },

    async loadPageData(urls, type) {
        await this.destroyCurrent();
        this.pageData = urls;
        this.contentType = type;
        this.total = urls.length;
        this.mode = 'pdfl';
        this.initViewer();
    },

    initViewer() {
        this.pageNum = 1;
        this.rotation = 0;
        try {
            this.fit = localStorage.getItem('readerFit') || 'page';
            const savedZoom = localStorage.getItem('readerZoom');
            if (this.fit === 'custom' && savedZoom) {
                this.zoom = parseInt(savedZoom, 10);
            }
        } catch (e) {
            this.fit = 'page';
        }

        DOM.emptyState.classList.add('hidden');
        DOM.floatingIndicator.classList.remove('hidden');
        DOM.readerControls.style.opacity = '1';
        DOM.readerControls.style.pointerEvents = 'all';
        const chip = document.getElementById('scroll-chip');
        if (chip) chip.classList.remove('hidden');

        if (this.scrollMode) {
            DOM.readerCanvas.classList.add('hidden');
            this.buildThumbnails();
            setTimeout(() => this.renderScrollMode(), 350);
        } else {
            DOM.readerCanvas.classList.remove('hidden');
            this.buildThumbnails();
            setTimeout(() => this.renderPage(), 350);
        }
    },

    async fetchPageDoc(pageNum) {
        if (this.pdfPageCache.has(pageNum)) {
            const doc = this.pdfPageCache.get(pageNum);
            this.pdfPageCache.delete(pageNum);
            this.pdfPageCache.set(pageNum, doc);
            return doc;
        }

        if (this.pdfPageCache.size >= 5) {
            const oldestKey = this.pdfPageCache.keys().next().value;
            const oldDoc = this.pdfPageCache.get(oldestKey);
            try { await oldDoc.destroy(); } catch (e) { }
            this.pdfPageCache.delete(oldestKey);
        }

        const pageObj = this.pageData[pageNum - 1];

        const res = await fetch(pageObj.url);
        if (!res.ok) throw new Error(`Failed to fetch page ${pageNum}: HTTP ${res.status}`);

        const buffer = await res.arrayBuffer();
        const uint8 = new Uint8Array(buffer);

        const loadParams = { data: uint8 };
        if (this.contentType === 'pdfl') {
            loadParams.password = pageObj.password;
        }

        const doc = await pdfjsLib.getDocument(loadParams).promise;
        this.pdfPageCache.set(pageNum, doc);
        return doc;
    },

    async renderPage(withTransition = false) {
        if (!this.total) return;
        if (this.scrollMode) {
            const el = document.getElementById(`scroll-page-${this.pageNum}`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
        }
        if (this.isRendering) return;
        this.isRendering = true;

        const canvas = DOM.readerCanvas;
        const ctx = canvas.getContext('2d');
        const container = DOM.pageViewArea;

        // Fade-out animation
        if (withTransition) {
            canvas.classList.add('page-out');
            await new Promise(r => setTimeout(r, 180));
        }

        let sourceW, sourceH;
        let pdfPage = null, imgElement = null;

        try {
            if (this.mode === 'pdf') {
                pdfPage = await this.pdfDoc.getPage(this.pageNum);
                const vp = pdfPage.getViewport({ scale: 1, rotation: 0 });
                sourceW = vp.width; sourceH = vp.height;

            } else if (this.mode === 'pdfl') {
                const cachedDoc = await this.fetchPageDoc(this.pageNum);
                pdfPage = await cachedDoc.getPage(1);
                const vp = pdfPage.getViewport({ scale: 1, rotation: 0 });
                sourceW = vp.width; sourceH = vp.height;

            } else {
                imgElement = new Image();
                imgElement.src = this.imgUrls[this.pageNum - 1];
                await new Promise(r => { imgElement.onload = r; imgElement.onerror = r; });
                sourceW = imgElement.naturalWidth; sourceH = imgElement.naturalHeight;
            }

            const isLandscape = (this.rotation / 90) % 2 !== 0;
            const unscaledW = isLandscape ? sourceH : sourceW;
            const unscaledH = isLandscape ? sourceW : sourceH;

            const pad = window.innerWidth <= 768 ? 16 : 40;
            const cw = (container.clientWidth || window.innerWidth) - pad;
            const ch = (container.clientHeight || window.innerHeight) - pad;
            // ── Calculate CSS Base Width ──────────────────────────────────
            let baseCssWidth = cw;
            if (this.fit === 'page') {
                const pageRatio = unscaledW / unscaledH;
                const containerRatio = cw / ch;
                if (pageRatio < containerRatio) {
                    baseCssWidth = ch * pageRatio;
                }
            } else if (this.fit === 'custom') {
                baseCssWidth = cw; // custom zoom is based off width fit
            }
            this.baseCssWidth = baseCssWidth;

            if (this.fit !== 'custom') {
                this.zoom = 100;
            }
            DOM.zoomText.innerText = `${this.zoom}%`;

            const MAX_PX = 4096; // Safe limit for all modern devices including iOS Safari
            const dpr = window.devicePixelRatio || 1;
            let targetPxWidth = cw * dpr * 3.5; // ~3.5x supersampling allows crisp zoom up to ~500%
            let renderScale = targetPxWidth / unscaledW;

            // Cap physical size to prevent memory crash
            if (unscaledW * renderScale > MAX_PX) renderScale = MAX_PX / unscaledW;
            if (unscaledH * renderScale > MAX_PX) renderScale = MAX_PX / unscaledH;

            canvas.width = Math.floor(unscaledW * renderScale);
            canvas.height = Math.floor(unscaledH * renderScale);

            // Apply visual layout size based on current zoom
            canvas.style.width = (this.baseCssWidth * (this.zoom / 100)) + 'px';
            canvas.style.height = 'auto'; // let browser maintain aspect ratio

            if (this.mode === 'pdf' || this.mode === 'pdfl') {
                const vp = pdfPage.getViewport({ scale: renderScale, rotation: this.rotation });
                if (this.currentRenderTask) {
                    try { this.currentRenderTask.cancel(); } catch (e) { /* already finished */ }
                }
                const task = pdfPage.render({ canvasContext: ctx, viewport: vp });
                this.currentRenderTask = task;
                await task.promise;
                this.currentRenderTask = null;
                if (pdfPage && pdfPage.cleanup) pdfPage.cleanup();
            } else {
                ctx.save();
                ctx.translate(canvas.width / 2, canvas.height / 2);
                ctx.rotate((this.rotation * Math.PI) / 180);
                ctx.drawImage(imgElement, -(sourceW * renderScale) / 2, -(sourceH * renderScale) / 2, sourceW * renderScale, sourceH * renderScale);
                ctx.restore();
            }

            if (withTransition) canvas.classList.remove('page-out');

        } catch (err) {
            if (err && err.name !== 'RenderingCancelledException') {
                console.error(`Render error on page ${this.pageNum}:`, err);
            }
            if (withTransition) canvas.classList.remove('page-out');
        } finally {
            this.isRendering = false;
        }

        DOM.floatPages.innerText = `Page ${this.pageNum} / ${this.total}`;
        DOM.floatProgress.innerText = `${Math.round((this.pageNum / this.total) * 100)}%`;

        // Sync mobile bottom bar page display
        const mobPageNum = document.getElementById('mob-page-num');
        if (mobPageNum) mobPageNum.textContent = `${this.pageNum}/${this.total}`;
        const mobPrev = document.getElementById('mob-prev-btn');
        const mobNext = document.getElementById('mob-next-btn');
        if (mobPrev) mobPrev.disabled = this.pageNum <= 1;
        if (mobNext) mobNext.disabled = this.pageNum >= this.total;

        document.querySelectorAll('.thumb-item').forEach(t => t.classList.remove('active'));
        const activeThumb = document.getElementById(`thumb-${this.pageNum}`);
        if (activeThumb) {
            activeThumb.classList.add('active');
            activeThumb.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        if (DOM.mobilePrev) DOM.mobilePrev.classList.toggle('hidden', this.pageNum <= 1);
        if (DOM.mobileNext) DOM.mobileNext.classList.toggle('hidden', this.pageNum >= this.total);

        // ── Zoomed-in pan mode ────────────────────────────────────────────
        const isZoomedIn = canvas.offsetWidth > container.clientWidth + 8;
        container.classList.toggle('zoomed-in', isZoomedIn);
        canvas.classList.toggle('zoomed-in', isZoomedIn);
        if (!isZoomedIn) {
            container.scrollLeft = 0;
            container.scrollTop = 0;
        }

        // ── Desktop nav arrows ────────────────────────────────────────────
        const dPrev = DOM.desktopPrev;
        const dNext = DOM.desktopNext;
        if (dPrev && dNext) {
            dPrev.classList.toggle('hidden', !this.total || this.scrollMode);
            dNext.classList.toggle('hidden', !this.total || this.scrollMode);
            dPrev.disabled = this.pageNum <= 1;
            dNext.disabled = this.pageNum >= this.total;
        }

    },

    // ── Scroll Mode: render all pages vertically ──────────────────
    async renderScrollMode() {
        const container = DOM.pageViewArea;
        const existing = container.querySelectorAll('.scroll-page-item');
        existing.forEach(el => {
            const c = el.querySelector('canvas');
            if (c) { c.width = 0; c.height = 0; }
            el.remove();
        });
        DOM.readerCanvas.classList.add('hidden');
        DOM.floatingIndicator.classList.remove('hidden');

        if (this._scrollObserver) this._scrollObserver.disconnect();
        this._renderedScrollPages = new Set();

        for (let i = 1; i <= this.total; i++) {
            const wrapper = document.createElement('div');
            wrapper.className = 'scroll-page-item';
            wrapper.id = `scroll-page-${i}`;
            wrapper.dataset.pageNum = String(i);
            wrapper.style.animationDelay = `${Math.min((i - 1) * 40, 400)}ms`;

            const label = document.createElement('div');
            label.className = 'scroll-page-label';
            label.textContent = `Page ${i}`;
            wrapper.appendChild(label);

            const canvas = document.createElement('canvas');
            wrapper.appendChild(canvas);
            container.appendChild(wrapper);
        }

        this._scrollObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                const pageNum = parseInt(entry.target.dataset.pageNum, 10);
                const canvas = entry.target.querySelector('canvas');
                if (!canvas) return;

                if (entry.isIntersecting) {
                    if (!this._renderedScrollPages.has(pageNum)) {
                        this._renderedScrollPages.add(pageNum);
                        this._renderScrollPage(pageNum, canvas);
                    }
                } else if (this._renderedScrollPages.has(pageNum)) {
                    const rect = entry.boundingClientRect;
                    const rootRect = entry.rootBounds;
                    const farAway = rootRect && (
                        rect.bottom < rootRect.top - rootRect.height * 3 ||
                        rect.top > rootRect.bottom + rootRect.height * 3
                    );
                    if (farAway) {
                        canvas.width = 0;
                        canvas.height = 0;
                        this._renderedScrollPages.delete(pageNum);
                    }
                }
            });
        }, { root: container, rootMargin: '800px 0px 800px 0px' });

        document.querySelectorAll('.scroll-page-item').forEach(el => this._scrollObserver.observe(el));

        // Jump to the current page immediately
        setTimeout(() => {
            const el = document.getElementById(`scroll-page-${this.pageNum}`);
            if (el) el.scrollIntoView({ behavior: 'auto', block: 'start' });
        }, 100);

        // Update indicator as user scrolls
        container.onscroll = () => this._updateScrollIndicator();
    },

    async _renderScrollPage(pageNum, canvas) {
        try {
            let pdfPage = null, imgElement = null, sourceW, sourceH;

            if (this.mode === 'pdf') {
                pdfPage = await this.pdfDoc.getPage(pageNum);
                const vp = pdfPage.getViewport({ scale: 1 });
                sourceW = vp.width; sourceH = vp.height;
            } else if (this.mode === 'pdfl') {
                const doc = await this.fetchPageDoc(pageNum);
                pdfPage = await doc.getPage(1);
                const vp = pdfPage.getViewport({ scale: 1 });
                sourceW = vp.width; sourceH = vp.height;
            } else {
                imgElement = new Image();
                imgElement.src = this.imgUrls[pageNum - 1];
                await new Promise(r => { imgElement.onload = r; imgElement.onerror = r; });
                sourceW = imgElement.naturalWidth; sourceH = imgElement.naturalHeight;
            }

            if (!this._renderedScrollPages || !this._renderedScrollPages.has(pageNum)) return;

            const pad = window.innerWidth <= 768 ? 16 : 48;
            const cw = (DOM.pageViewArea.clientWidth || window.innerWidth) - pad;
            const scale = cw / sourceW;

            // Supersample for zoom clarity
            let outputScale = (window.devicePixelRatio || 1) * 3.0; // 3x supersampling
            const MAX_SCROLL_PX = 4096;

            if (sourceW * scale * outputScale > MAX_SCROLL_PX) outputScale = MAX_SCROLL_PX / (sourceW * scale);
            if (sourceH * scale * outputScale > MAX_SCROLL_PX) outputScale = MAX_SCROLL_PX / (sourceH * scale);

            canvas.width = Math.floor(sourceW * scale * outputScale);
            canvas.height = Math.floor(sourceH * scale * outputScale);

            const baseW = sourceW * scale;
            const baseH = sourceH * scale;
            canvas.setAttribute('data-base-width', baseW);
            canvas.setAttribute('data-base-height', baseH);

            canvas.style.width = (baseW * (this.zoom / 100)) + 'px';
            canvas.style.height = (baseH * (this.zoom / 100)) + 'px';

            const ctx = canvas.getContext('2d');
            if (pdfPage) {
                const vp = pdfPage.getViewport({ scale: scale * outputScale });
                await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
                if (pdfPage.cleanup) pdfPage.cleanup(); // free this page's render cache; the doc itself stays alive
            } else if (imgElement) {
                ctx.drawImage(imgElement, 0, 0, canvas.width, canvas.height);
            }
        } catch (e) {
            console.warn(`Scroll render page ${pageNum} failed:`, e);
        }
    },

    _updateScrollIndicator() {
        if (!this.scrollMode || !this.total) return;
        const container = DOM.pageViewArea;
        const scrolled = container.scrollTop + container.clientHeight / 2;
        const totalH = container.scrollHeight;
        const approxPage = Math.min(this.total, Math.max(1, Math.round((scrolled / totalH) * this.total)));
        this.pageNum = approxPage;
        DOM.floatPages.innerText = `Page ${approxPage} / ${this.total}`;
        DOM.floatProgress.innerText = `${Math.round((approxPage / this.total) * 100)}%`;
        const mobPageNum = document.getElementById('mob-page-num');
        if (mobPageNum) mobPageNum.textContent = `${approxPage}/${this.total}`;
    },

    _thumbObserver: null,

    buildThumbnails() {
        const drawer = DOM.thumbnailList;
        drawer.querySelectorAll('canvas').forEach(c => { c.width = 0; c.height = 0; });
        drawer.innerHTML = '';
        
        if (this._thumbObserver) {
            this._thumbObserver.disconnect();
        }

        this._thumbObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const div = entry.target;
                    const i = parseInt(div.dataset.pageNum, 10);
                    if (!div.dataset.rendered) {
                        div.dataset.rendered = 'true';
                        this.renderThumbnail(i, div);
                    }
                }
            });
        }, { root: DOM.thumbnailDrawer, rootMargin: '200px' });

        for (let i = 1; i <= this.total; i++) {
            const div = document.createElement('div');
            div.className = 'thumb-item';
            div.id = `thumb-${i}`;
            div.dataset.pageNum = i;
            div.onclick = () => { this.pageNum = i; this.renderPage(); };
            div.innerHTML = `<div class="thumb-page-num">${i}</div>`;
            drawer.appendChild(div);

            this._thumbObserver.observe(div);
        }
    },

    async renderThumbnail(i, container) {
        try {
            if (this.mode === 'pdf' || this.mode === 'pdfl') {
                let page;
                if (this.mode === 'pdf') {
                    page = await this.pdfDoc.getPage(i);
                } else {
                    const doc = await this.fetchPageDoc(i);
                    page = await doc.getPage(1);
                }
                const vp = page.getViewport({ scale: 0.2 });
                const c = document.createElement('canvas');
                c.width = vp.width; c.height = vp.height;
                await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
                container.appendChild(c);
            } else {
                const img = new Image();
                img.src = this.imgUrls[i - 1];
                img.loading = 'lazy';
                container.appendChild(img);
            }
        } catch (e) {
            console.warn(`Thumbnail ${i} failed:`, e);
        }
    },

    zoomIn() { this.applyLiveZoom(this.zoom + 25); },
    zoomOut() { this.applyLiveZoom(this.zoom - 25); },
    setFit(mode) {
        this.fit = mode;
        try { localStorage.setItem('readerFit', mode); } catch (e) {}
        if (this.scrollMode) this.applyLiveZoom(100);
        else this.renderPage();
    },
    rotate() { this.rotation = (this.rotation + 90) % 360; if (!this.scrollMode) this.renderPage(); },
    prev() { if (this.pageNum > 1) { this.pageNum--; this.renderPage(true); } },
    next() { if (this.pageNum < this.total) { this.pageNum++; this.renderPage(true); } },
    promptPage() {
        if (!this.total) return;
        const input = prompt(`Enter page number (1 - ${this.total}):`, this.pageNum);
        if (input !== null) {
            const parsed = parseInt(input, 10);
            if (!isNaN(parsed) && parsed >= 1 && parsed <= this.total) {
                this.pageNum = parsed;
                if (this.scrollMode) {
                    const el = document.getElementById(`scroll-page-${parsed}`);
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                } else {
                    this.renderPage(true);
                }
            }
        }
    },

    applyLiveZoom(newZoom, anchorClientX, anchorClientY) {
        this._pendingZoom = { newZoom, anchorClientX, anchorClientY };
        if (this._zoomRAFPending) return;
        this._zoomRAFPending = true;
        requestAnimationFrame(() => {
            this._zoomRAFPending = false;
            const p = this._pendingZoom;
            this._applyLiveZoomImmediate(p.newZoom, p.anchorClientX, p.anchorClientY);
        });
    },

    // Live zoom helper — updates canvas CSS width instantly without re-rendering
    _applyLiveZoomImmediate(newZoom, anchorClientX, anchorClientY) {
        if (!this.total) return;
        const container = DOM.pageViewArea;
        const oldZoom = this.zoom;

        // --- PRE-ZOOM MATH ---
        let targetCanvas = null;
        let offsetX = 0, offsetY = 0;

        if (anchorClientX != null && anchorClientY != null) {
            const canvases = this.scrollMode ? Array.from(container.querySelectorAll('.scroll-page-item canvas')) : [DOM.readerCanvas];
            // Find canvas under cursor
            targetCanvas = canvases.find(c => {
                const rect = c.getBoundingClientRect();
                return anchorClientX >= rect.left && anchorClientX <= rect.right &&
                    anchorClientY >= rect.top && anchorClientY <= rect.bottom;
            });
            // Fallback to most visible canvas if hovering over a gap
            if (!targetCanvas && canvases.length > 0) {
                targetCanvas = canvases.find(c => {
                    const rect = c.getBoundingClientRect();
                    return rect.top <= window.innerHeight / 2 && rect.bottom >= window.innerHeight / 4;
                }) || canvases[0];
            }
            if (targetCanvas) {
                const rectBefore = targetCanvas.getBoundingClientRect();
                offsetX = anchorClientX - rectBefore.left;
                offsetY = anchorClientY - rectBefore.top;
            }
        }

        this.zoom = Math.round(Math.max(25, Math.min(newZoom, 500)));
        this.fit = 'custom';
        try {
            localStorage.setItem('readerZoom', this.zoom);
            localStorage.setItem('readerFit', 'custom');
        } catch (e) {}
        if (DOM.zoomText) DOM.zoomText.innerText = `${this.zoom}%`;

        // --- APPLY ZOOM ---
        if (this.scrollMode) {
            const canvases = container.querySelectorAll('.scroll-page-item canvas');
            canvases.forEach(c => {
                const bw = parseFloat(c.getAttribute('data-base-width'));
                const bh = parseFloat(c.getAttribute('data-base-height'));
                if (bw && bh) {
                    c.style.width = (bw * (this.zoom / 100)) + 'px';
                    c.style.height = (bh * (this.zoom / 100)) + 'px';
                }
            });
        } else {
            if (!this.baseCssWidth) return;
            const newW = this.baseCssWidth * (this.zoom / 100);
            DOM.readerCanvas.style.width = newW + 'px';
        }

        // --- POST-ZOOM ANCHOR ---
        if (targetCanvas && anchorClientX != null && anchorClientY != null) {
            const realScale = this.zoom / oldZoom;
            const rectAfter = targetCanvas.getBoundingClientRect();
            // Expected screen coordinates of the point if it scaled relative to canvas top-left
            const newScreenX = rectAfter.left + offsetX * realScale;
            const newScreenY = rectAfter.top + offsetY * realScale;

            // Adjust scroll to force the point back under the cursor
            container.scrollLeft += newScreenX - anchorClientX;
            container.scrollTop += newScreenY - anchorClientY;
        }

        const isZoomedIn = this.scrollMode ? (this.zoom > 100) : (DOM.readerCanvas.offsetWidth > container.clientWidth + 8);
        container.classList.toggle('zoomed-in', isZoomedIn);
        if (!this.scrollMode) DOM.readerCanvas.classList.toggle('zoomed-in', isZoomedIn);

        if (!isZoomedIn && !this.scrollMode) {
            container.scrollLeft = 0;
            container.scrollTop = 0;
        }

        showZoomToast(this.zoom);
    }
};

// --- UI ACTIONS ---
const UI = {
    toggleSidebar() {
        const backdrop = document.getElementById('sidebar-backdrop');
        DOM.sidebar.classList.add('is-animating');
        setTimeout(() => DOM.sidebar.classList.remove('is-animating'), 420);
        if (window.innerWidth <= 768) {
            const isOpen = DOM.sidebar.classList.toggle('open-mobile');
            if (backdrop) backdrop.classList.toggle('active', isOpen);
        } else {
            DOM.sidebar.classList.toggle('collapsed');
            setTimeout(() => { if (Reader.total && !Reader.scrollMode) Reader.renderPage(); }, 380);
        }
    },
    toggleThumbnails() {
        Config.drawerOpen = !Config.drawerOpen;
        if (Config.drawerOpen) DOM.thumbnailDrawer.classList.remove('closed');
        else DOM.thumbnailDrawer.classList.add('closed');
        setTimeout(() => { if (Reader.total && !Reader.scrollMode) Reader.renderPage(); }, 380);
    },
    cycleTheme() {
        Config.themeIdx = (Config.themeIdx + 1) % Config.themes.length;
        this.setTheme(Config.themes[Config.themeIdx]);
    },
    setTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        try { localStorage.setItem('theme', theme); } catch(e) {}
    },
    toggleFullscreen() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(e => console.log(e));
        } else {
            document.exitFullscreen();
        }
    },
    setLoader(show, title = '', status = '', progress = 0) {
        if (show) {
            DOM.loadingScreen.classList.remove('hidden');
            DOM.loadingTitle.innerText = title;
            DOM.loadingStatus.innerText = status;
            DOM.progressFill.style.width = `${progress}%`;
        } else {
            DOM.loadingScreen.classList.add('hidden');
        }
    },
    toggleScrollMode() {
        this.setScrollMode(!Reader.scrollMode);
    },
    setScrollMode(enabled) {
        Reader.scrollMode = enabled;

        // Update desktop chip
        const chipPage = document.getElementById('chip-page');
        const chipScroll = document.getElementById('chip-scroll');
        if (chipPage && chipScroll) {
            chipPage.classList.toggle('active', !enabled);
            chipScroll.classList.toggle('active', enabled);
        }

        // Update mobile scroll button
        const mobScrollBtn = document.getElementById('mob-scroll-btn');
        if (mobScrollBtn) mobScrollBtn.classList.toggle('active-mob', enabled);

        if (!Reader.total) return;

        if (enabled) {
            DOM.readerCanvas.classList.add('hidden');
            // Remove old scroll pages
            DOM.pageViewArea.querySelectorAll('.scroll-page-item').forEach(e => e.remove());
            Reader.renderScrollMode();
        } else {
            if (Reader._scrollObserver) {
                Reader._scrollObserver.disconnect();
                Reader._scrollObserver = null;
            }
            DOM.pageViewArea.querySelectorAll('.scroll-page-item').forEach(e => {
                const c = e.querySelector('canvas');
                if (c) { c.width = 0; c.height = 0; }
                e.remove();
            });
            DOM.pageViewArea.onscroll = null;
            DOM.readerCanvas.classList.remove('hidden');
            Reader.fit = 'page';
            Reader.renderPage();
        }
    }
};

// --- LIBRARY CONTROLLER ---
const Library = {
    _downloadInProgress: false,

    updateDateUI(dateStr) {
        const today = getLocalDateString(new Date());
        const yDate = new Date();
        yDate.setDate(yDate.getDate() - 1);
        const yesterday = getLocalDateString(yDate);

        DOM.btnToday.classList.remove('active');
        DOM.btnYesterday.classList.remove('active');

        if (dateStr === today) DOM.btnToday.classList.add('active');
        else if (dateStr === yesterday) DOM.btnYesterday.classList.add('active');
    },

    setQuickDate(offset) {
        const d = new Date();
        d.setDate(d.getDate() + offset);
        const dateStr = getLocalDateString(d);
        DOM.datePicker.value = dateStr;
        this.updateDateUI(dateStr);
        this.fetchIndex();
    },

    shiftDate(offset) {
        if (!DOM.datePicker.value) return;

        const [y, m, d] = DOM.datePicker.value.split('-');
        const currDate = new Date(y, m - 1, d);
        currDate.setDate(currDate.getDate() + offset);

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (currDate > today) return;

        const dateStr = getLocalDateString(currDate);
        DOM.datePicker.value = dateStr;
        this.updateDateUI(dateStr);
        this.fetchIndex();
    },

    _fetchIndexController: null,
    
    async fetchIndex() {
        DOM.langSelect.innerHTML = '<option>- Loading -</option>';
        DOM.langSelect.disabled = true;
        DOM.paperSelect.disabled = true;
        DOM.editionSelect.disabled = true;
        DOM.loadBtn.disabled = true;

        const dateRaw = DOM.datePicker.value;
        if (!dateRaw) return;
        const dateStr = dateRaw.replace(/-/g, '');

        if (this._fetchIndexController) this._fetchIndexController.abort();
        this._fetchIndexController = new AbortController();

        try {
            const res = await fetch(`/api/index/${dateStr}`, { signal: this._fetchIndexController.signal });
            if (res.ok) {
                AppState.index = await res.json();
            } else {
                AppState.index = {};
            }
        } catch (e) {
            if (e.name === 'AbortError') return;
            console.error(e);
            AppState.index = {};
        }



        const langs = Object.keys(AppState.index).sort((a, b) => a.localeCompare(b));
        DOM.langSelect.innerHTML = `<option value="">- Language -</option>` +
            langs.map(x => `<option value="${x}">${x.charAt(0).toUpperCase() + x.slice(1)}</option>`).join('');
        DOM.langSelect.disabled = false;
    },

    _isLoading: false,

    async startReading() {
        if (this._isLoading) return;
        this._isLoading = true;
        
        if (window.innerWidth <= 768) {
            // Properly close sidebar AND remove backdrop
            DOM.sidebar.classList.remove('open-mobile');
            const backdrop = document.getElementById('sidebar-backdrop');
            if (backdrop) backdrop.classList.remove('active');
        }

        const dateStr = DOM.datePicker.value.replace(/-/g, '');
        const lang = DOM.langSelect.value;
        const paper = DOM.paperSelect.value;
        const city = DOM.editionSelect.value;

        AppState.selection = { dateStr, lang, paper, city };
        this.saveRecent(lang, paper, city);

        DOM.readerPaperTitle.innerText = paper;
        DOM.readerPaperSub.innerText = `${city} • ${DOM.datePicker.value}`;
        DOM.downloadBtn.disabled = false;

        UI.setLoader(true, paper, "Fetching metadata...", 10);

        try {
            if (paper === 'Odisha Post') {
                const res = await fetch(`/api/odishapost/pages?date_str=${dateStr}`);
                const data = await res.json();

                UI.setLoader(true, paper, "Initializing Reader...", 100);
                setTimeout(() => UI.setLoader(false), 500);

                const urls = data.pages.map(p => p.url);
                await Reader.loadImages(urls);
                return;
            }

            const res = await fetch(`/api/master/pages?date_str=${dateStr}&lang=${encodeURIComponent(lang)}&paper=${encodeURIComponent(paper)}&city=${encodeURIComponent(city)}`);
            const data = await res.json();

            if (data.type === 'image') {
                UI.setLoader(true, paper, "Initializing Reader...", 100);
                setTimeout(() => UI.setLoader(false), 500);
                const urls = data.pages.map(p => p.url);
                await Reader.loadImages(urls);
            } else if (data.type === 'pdfc') {
                UI.setLoader(true, paper, "Downloading Edition...", 50);
                const pdfReq = await fetch(data.pages[0].url);
                if (!pdfReq.ok) throw new Error(`Download failed: HTTP ${pdfReq.status}`);
                const pdfBuffer = await pdfReq.arrayBuffer();

                UI.setLoader(true, paper, "Rendering Edition...", 90);
                await Reader.loadPDF(new Uint8Array(pdfBuffer));
                UI.setLoader(false);
            } else if (data.type === 'pdf' || data.type === 'pdfl') {
                UI.setLoader(true, paper, "Initializing Reader...", 90);
                await Reader.loadPageData(data.pages, data.type);
                UI.setLoader(false);
            }
        } catch (err) {
            handleError("Failed to load edition.", err);
            UI.setLoader(false);
        } finally {
            this._isLoading = false;
        }
    },

    async downloadCurrent() {
        if (this._downloadInProgress) return;

        const { dateStr, lang, paper, city } = AppState.selection;
        const rawDate = DOM.datePicker.value;
        const filename = `${paper}_${city}_${rawDate}.pdf`;

        if (Reader.mode === 'img') {
            this._downloadInProgress = true;
            DOM.downloadBtn.disabled = true;
            UI.setLoader(true, "Downloading", "Compiling images on server...", 50);
            if (paper === 'Odisha Post') {
                window.location.href = `/api/odishapost/pdf?date_str=${dateStr}`;
            } else {
                window.location.href = `/api/master/pdf?date_str=${dateStr}&lang=${encodeURIComponent(lang)}&paper=${encodeURIComponent(paper)}&city=${encodeURIComponent(city)}`;
            }
            setTimeout(() => {
                UI.setLoader(false);
                this._downloadInProgress = false;
                DOM.downloadBtn.disabled = false;
            }, 3000);
        } else if (Reader.mode === 'pdfl') {
            await this.downloadMergedPDFL(filename);
        } else {
            if (!Reader.currentPdfBytes) return;
            const blob = new Blob([Reader.currentPdfBytes], { type: "application/pdf" });
            triggerDownload(blob, filename);
        }
    },

    async downloadMergedPDFL(filename) {
        if (!qpdfEngine) {
            alert("PDF processing engine (QPDF) is still loading. Please wait a moment and try again.");
            return;
        }
        if (this._downloadInProgress) return;
        this._downloadInProgress = true;
        DOM.downloadBtn.disabled = true;

        const pages = Reader.pageData;
        const type = Reader.contentType;
        const paper = AppState.selection.paper;
        const filesToCleanup = new Set();

        UI.setLoader(true, paper, "Preparing download...", 5);
        logDebug(`[Download] Starting merge of ${pages.length} pages, type=${type}`);

        try {
            const inputFiles = new Array(pages.length);
            const BATCH_SIZE = 5;
            let processed = 0;

            for (let i = 0; i < pages.length; i += BATCH_SIZE) {
                const batch = pages.slice(i, i + BATCH_SIZE);

                await Promise.all(batch.map(async (pageObj, idx) => {
                    const actualIdx = i + idx;
                    try {
                        const fileRes = await fetch(pageObj.url);
                        if (!fileRes.ok) throw new Error(`HTTP ${fileRes.status}`);
                        const buffer = await fileRes.arrayBuffer();

                        const rawName = `/input/raw_${actualIdx}.pdf`;
                        qpdfEngine.FS.writeFile(rawName, new Uint8Array(buffer));
                        filesToCleanup.add(rawName);
                        logDebug(`[Download] Page ${actualIdx}: wrote ${buffer.byteLength} bytes to ${rawName}`);

                        if (type === 'pdfl') {
                            const password = pageObj.password;
                            const decName = `/input/dec_${actualIdx}.pdf`;

                            try {
                                qpdfEngine.callMain([`--password=${password}`, "--decrypt", rawName, decName]);
                            } catch (qpdfErr) {
                                logDebug(`[Download] QPDF decrypt page ${actualIdx} threw:`, qpdfErr);
                            }

                            try {
                                qpdfEngine.FS.stat(decName);
                                filesToCleanup.add(decName);
                                safeUnlink(rawName);
                                filesToCleanup.delete(rawName);
                                inputFiles[actualIdx] = decName;
                                logDebug(`[Download] Page ${actualIdx}: decrypted OK`);
                            } catch (statErr) {
                                console.error(`[Download] Page ${actualIdx}: decrypt FAILED, file not created`);
                            }
                        } else {
                            inputFiles[actualIdx] = rawName;
                        }
                    } catch (e) {
                        console.error(`[Download] Page ${actualIdx} failed:`, e);
                    }
                    processed++;
                    UI.setLoader(true, paper, `Processing page ${processed} of ${pages.length}...`, (processed / pages.length) * 70);
                }));
                await new Promise(r => setTimeout(r, 50));
            }

            const validInputs = inputFiles.filter(Boolean);
            logDebug(`[Download] ${validInputs.length} of ${pages.length} pages ready for merge`);
            if (validInputs.length === 0) throw new Error("No valid pages processed for download");

            if (validInputs.length < pages.length) {
                alert(`Warning: ${pages.length - validInputs.length} page(s) could not be decrypted and were excluded from the download.`);
            }

            UI.setLoader(true, paper, "Merging pages...", 80);
            filesToCleanup.add("/output/out.pdf");
            safeUnlink("/output/out.pdf");

            const mergeArgs = ["--empty", "--pages"];
            validInputs.forEach(f => {
                mergeArgs.push(f);
                mergeArgs.push("1-z");
            });
            mergeArgs.push("--");
            mergeArgs.push("/output/out.pdf");

            logDebug(`[Download] Merge args:`, mergeArgs.join(' '));

            try {
                qpdfEngine.callMain(mergeArgs);
            } catch (mergeErr) {
                logDebug(`[Download] QPDF merge threw:`, mergeErr);
            }

            let outData;
            try {
                qpdfEngine.FS.stat("/output/out.pdf");
                outData = qpdfEngine.FS.readFile("/output/out.pdf");
            } catch (e) {
                throw new Error("Merge failed — output file was not created. Check console for QPDF errors.");
            }

            UI.setLoader(true, paper, "Preparing file...", 95);
            const pdfBytes = new Uint8Array(outData);
            logDebug(`[Download] Merged PDF: ${pdfBytes.byteLength} bytes`);

            const blob = new Blob([pdfBytes], { type: "application/pdf" });
            triggerDownload(blob, filename);

            logDebug(`[Download] Complete: ${filename}`);
        } catch (err) {
            handleError("Failed to prepare download", err);
        } finally {
            // OPTIMIZATION: guaranteed WASM FS cleanup regardless of which
            // branch above ran — this is what actually prevents MEMFS from
            // growing unbounded across repeated (including failed)
            // downloads.
            filesToCleanup.forEach(f => safeUnlink(f));
            this._downloadInProgress = false;
            DOM.downloadBtn.disabled = false;
            UI.setLoader(false);
        }
    },

    saveRecent(lang, paper, city) {
        let r = [];
        try { r = JSON.parse(localStorage.getItem('recents') || '[]'); } catch (e) { r = []; }
        r = r.filter(x => !(x.paper === paper && x.city === city));
        r.unshift({ lang, paper, city });
        if (r.length > 5) r.pop();
        try { localStorage.setItem('recents', JSON.stringify(r)); } catch(e) {}
        this.renderRecents();
    },

    loadRecent(lang, paper, city) {
        if (!DOM.langSelect.querySelector(`option[value="${lang}"]`)) {
            DOM.langSelect.innerHTML += `<option value="${lang}">${lang.charAt(0).toUpperCase() + lang.slice(1)}</option>`;
        }
        DOM.langSelect.value = lang;
        DOM.langSelect.dispatchEvent(new Event('change'));

        if (!DOM.paperSelect.querySelector(`option[value="${paper}"]`)) {
            DOM.paperSelect.innerHTML += `<option value="${paper}">${paper}</option>`;
        }
        DOM.paperSelect.value = paper;
        DOM.paperSelect.dispatchEvent(new Event('change'));

        if (!DOM.editionSelect.querySelector(`option[value="${city}"]`)) {
            DOM.editionSelect.innerHTML += `<option value="${city}">${city}</option>`;
        }
        DOM.editionSelect.value = city;

        this.startReading();
    },

    renderRecents() {
        let r = [];
        try { r = JSON.parse(localStorage.getItem('recents') || '[]'); } catch (e) { r = []; }
        const section = DOM.recentSection;
        if (r.length === 0) return section.classList.add('hidden');
        section.classList.remove('hidden');

        DOM.recentList.innerHTML = '';
        r.forEach(x => {
            const div = document.createElement('div');
            div.className = 'recent-item';
            div.onclick = () => this.loadRecent(x.lang, x.paper, x.city);
            div.innerHTML = `
                <div class="r-title">${x.paper}</div>
                <div class="r-sub">${x.city} • ${x.lang.charAt(0).toUpperCase() + x.lang.slice(1)}</div>
            `;
            DOM.recentList.appendChild(div);
        });
    }
};

// --- SAFELY BOOT APPLICATION ---
document.addEventListener("DOMContentLoaded", () => {
    initDOMCache();

    if (typeof window.pdfjsLib !== 'undefined') {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.10.377/pdf.worker.min.js';
        console.log("✅ PDF.js Configured");
    }

    if (typeof Module !== 'undefined' && !qpdfEngine) {
        Module({
            locateFile: function (path, prefix) {
                if (path.endsWith('.wasm')) return '/static/' + path;
                return prefix + path;
            },
            noInitialRun: true,
            noExitRuntime: true,
            preRun: [function (e) {
                if (e.FS) {
                    try { e.FS.mkdir("/input"); e.FS.mkdir("/output"); } catch (err) { }
                }
            }]
        }).then(mod => {
            qpdfEngine = mod;
            console.log("✅ QPDF Ready");
        }).catch(err => console.error("WASM Load Error:", err));
    }

    let savedTheme = null;
    try { savedTheme = localStorage.getItem('theme'); } catch(e) {}
    if (savedTheme) {
        Config.themeIdx = Config.themes.indexOf(savedTheme);
        UI.setTheme(savedTheme);
    }

    Library.renderRecents();

    const dp = DOM.datePicker;
    const today = getLocalDateString(new Date());
    dp.max = today;
    dp.value = today;
    Library.updateDateUI(today);
    Library.fetchIndex();

    dp.addEventListener('change', () => { Library.updateDateUI(dp.value); Library.fetchIndex(); });

    DOM.langSelect.addEventListener('change', () => {
        const p = DOM.paperSelect;
        const lang = DOM.langSelect.value;
        if (!lang || !AppState.index[lang]) {
            p.innerHTML = '<option value="">- Newspaper -</option>';
            p.disabled = true;
            DOM.editionSelect.innerHTML = '<option value="">- Edition -</option>';
            DOM.editionSelect.disabled = true;
            return;
        }
        const papers = Object.keys(AppState.index[lang]).sort((a, b) => a.localeCompare(b));
        p.innerHTML = `<option value="">- Newspaper -</option>` + papers.map(x => `<option value="${x}">${x}</option>`).join('');
        p.disabled = false;
        DOM.editionSelect.innerHTML = '<option value="">- Edition -</option>';
        DOM.editionSelect.disabled = true;
    });

    DOM.paperSelect.addEventListener('change', () => {
        const e = DOM.editionSelect;
        const lang = DOM.langSelect.value;
        const paper = DOM.paperSelect.value;
        if (!lang || !paper || !AppState.index[lang] || !AppState.index[lang][paper]) {
            e.innerHTML = '<option value="">- Edition -</option>';
            e.disabled = true;
            return;
        }
        const editions = Object.keys(AppState.index[lang][paper]).sort((a, b) => a.localeCompare(b));
        e.innerHTML = `<option value="">- Edition -</option>` + editions.map(x => `<option value="${x}">${x}</option>`).join('');
        e.disabled = false;
    });

    DOM.editionSelect.addEventListener('change', () => {
        DOM.loadBtn.disabled = !DOM.editionSelect.value;
    });

    // ── Trackpad / Mouse Wheel Zoom (Ctrl+Scroll or pinch on trackpad) ────
    let wheelZoomAccum = 0;
    let wheelZoomTimer = null;

    DOM.pageViewArea.addEventListener('wheel', (e) => {
        if (!e.ctrlKey || !Reader.total) return;
        e.preventDefault();

        // Disable smooth CSS transition during rapid wheel zoom
        DOM.readerCanvas.classList.add('fast-zoom');

        // Accumulate delta for smooth trackpad pinch (tiny deltas)
        wheelZoomAccum -= e.deltaY * 0.5;

        clearTimeout(wheelZoomTimer);
        wheelZoomTimer = setTimeout(() => {
            DOM.readerCanvas.classList.remove('fast-zoom');
            wheelZoomAccum = 0;
        }, 150);

        if (Math.abs(wheelZoomAccum) >= 2) {
            const step = wheelZoomAccum > 0 ? Math.ceil(wheelZoomAccum) : Math.floor(wheelZoomAccum);
            wheelZoomAccum -= step;
            Reader.applyLiveZoom(Reader.zoom + step, e.clientX, e.clientY);
        }
    }, { passive: false });

    // ── Desktop Double-Click Zoom Toggle ───────────────────────────────────
    DOM.pageViewArea.addEventListener('dblclick', (e) => {
        if (!Reader.total) return;
        // Ignore on touch devices (handled by double-tap below)
        if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) return;

        e.preventDefault();

        if (Reader.scrollMode) {
            Reader.applyLiveZoom(Reader.zoom === 100 ? 250 : 100, e.clientX, e.clientY);
        } else {
            if (Reader.fit !== 'page') {
                Reader.fit = 'page';
                Reader.renderPage();
            } else {
                Reader.applyLiveZoom(250, e.clientX, e.clientY);
            }
        }
    });

    // ── COMPLETE Mobile Touch Handling ─────────────────────────────────────
    // With touch-action: pan-x pan-y, the browser natively handles 1-finger
    // scrolling (which provides smooth momentum). We only take over for
    // 2-finger pinch zoom, swipe navigation, and double-tap zoom.
    let pinchStartDist = null;
    let pinchStartZoom = null;
    let touchStartX = null;
    let touchStartY = null;
    let lastTapTime = 0;

    DOM.pageViewArea.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2 && Reader.total) {
            // ── Start Pinch Zoom ──
            pinchStartDist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
            pinchStartZoom = Reader.zoom;
            DOM.readerCanvas.classList.add('fast-zoom');
            e.preventDefault();
        } else if (e.touches.length === 1) {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            // Let the browser handle 1-finger native scrolling!
        }
    }, { passive: false });

    DOM.pageViewArea.addEventListener('touchmove', (e) => {
        if (e.touches.length === 2 && pinchStartDist) {
            // ── Pinch Zoom Move ──
            e.preventDefault();
            const dist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
            const ratio = dist / pinchStartDist;
            const newZoom = Math.round(Math.max(25, Math.min(pinchStartZoom * ratio, 500)));

            if (newZoom !== Reader.zoom) {
                const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
                const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
                Reader.applyLiveZoom(newZoom, cx, cy);
            }
        }
        // If it's 1-finger, we do nothing in JS! The browser handles native panning.
    }, { passive: false });

    DOM.pageViewArea.addEventListener('touchend', (e) => {
        // ── End Pinch ──
        if (e.touches.length < 2 && pinchStartDist !== null) {
            pinchStartDist = null;
            pinchStartZoom = null;
            DOM.readerCanvas.classList.remove('fast-zoom');
            if (e.touches.length === 0) {
                // Update zoomed-in state
                const isZoomedIn = DOM.readerCanvas.offsetWidth > DOM.pageViewArea.clientWidth + 8;
                DOM.pageViewArea.classList.toggle('zoomed-in', isZoomedIn);
                return;
            }
        }

        if (e.changedTouches.length !== 1) return;

        const touch = e.changedTouches[0];
        const movedX = touchStartX !== null ? Math.abs(touch.clientX - touchStartX) : 99;
        const movedY = touchStartY !== null ? Math.abs(touch.clientY - touchStartY) : 99;
        const didNotMove = movedX < 15 && movedY < 15;
        const now = Date.now();

        // ── Swipe Navigation ──
        if (!didNotMove && !DOM.pageViewArea.classList.contains('zoomed-in') && !Reader.scrollMode && touchStartX !== null && Reader.total) {
            const dx = touch.clientX - touchStartX;
            const dy = touch.clientY - touchStartY;
            if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 50) {
                if (dx < 0) Reader.next();
                else Reader.prev();
            }
        }

        // ── Double Tap Zoom ──
        if (didNotMove && (now - lastTapTime) < 300 && (now - lastTapTime) > 40 && Reader.total) {
            e.preventDefault();
            if (Reader.scrollMode) {
                Reader.applyLiveZoom(Reader.zoom === 100 ? 250 : 100, touch.clientX, touch.clientY);
            } else {
                if (Reader.fit !== 'page') {
                    Reader.fit = 'page';
                    Reader.zoom = 100;
                    if (DOM.zoomText) DOM.zoomText.innerText = '100%';
                    Reader.renderPage();
                } else {
                    Reader.applyLiveZoom(250, touch.clientX, touch.clientY);
                }
            }
            lastTapTime = 0;
        } else if (didNotMove) {
            lastTapTime = now;
        }

        // Reset
        touchStartX = null;
        touchStartY = null;
    }, { passive: false });

    // ── Keyboard Shortcuts ─────────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
        // Don't intercept when typing in inputs
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;

        const key = e.key.toLowerCase();

        if (e.key === 'ArrowRight') {
            if (Reader.total) { e.preventDefault(); Reader.next(); }
            return;
        }
        if (e.key === 'ArrowLeft') {
            if (Reader.total) { e.preventDefault(); Reader.prev(); }
            return;
        }

        if (key === 'f') { e.preventDefault(); UI.toggleFullscreen(); return; }
        if (key === 't') { e.preventDefault(); UI.cycleTheme(); return; }
        if (key === 'd' && !DOM.downloadBtn.disabled) { e.preventDefault(); Library.downloadCurrent(); return; }

        // Zoom shortcuts: +/= to zoom in, - to zoom out, 0 to reset
        if ((key === '+' || key === '=') && Reader.total) {
            e.preventDefault();
            Reader.zoomIn();
            showZoomToast(Reader.zoom);
            return;
        }
        if (key === '-' && Reader.total) {
            e.preventDefault();
            Reader.zoomOut();
            showZoomToast(Reader.zoom);
            return;
        }
        if (key === '0' && Reader.total) {
            e.preventDefault();
            Reader.setFit('page');
            showZoomToast(Reader.zoom);
            return;
        }
    });

    let resizeTimer;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (!Reader.total) return;
            if (Reader.scrollMode) {
                Reader.renderScrollMode();
            } else if (Reader.fit === 'width' || Reader.fit === 'page') {
                Reader.renderPage();
            }
        }, 150);
    });

    let interactionTimer;
    const markInteracting = () => {
        document.body.classList.add('is-interacting');
        clearTimeout(interactionTimer);
        interactionTimer = setTimeout(() => document.body.classList.remove('is-interacting'), 200);
    };
    DOM.pageViewArea.addEventListener('wheel', markInteracting, { passive: true });
    DOM.pageViewArea.addEventListener('touchmove', markInteracting, { passive: true });
});