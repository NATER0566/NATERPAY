/* ==========================================================================
   NATERPAY — Homepage Interactive Logic
   Handles FAQ accordion, subtle scroll reveals, CMS slides & socket refresh.
   Completely separate from authentication logic.
   ========================================================================== */

(function () {
    'use strict';

    const state = {
        slides: [],
        activeIndex: 0
    };

    const isSafeUrl = (url) => (window.NaterPayUI ? window.NaterPayUI.isSafeUrl(url) : false);

    /* ----------------------------------------------------------------------
       FAQ Accordion
       ---------------------------------------------------------------------- */
    function initFaqAccordion() {
        const items = Array.from(document.querySelectorAll('.np-faq-item'));
        if (items.length === 0) return;

        items.forEach((item) => {
            const trigger = item.querySelector('.np-faq-trigger');
            if (!trigger) return;

            trigger.addEventListener('click', () => {
                const willOpen = !item.classList.contains('is-open');

                // Keep one FAQ open at a time for concise scanning on mobile & desktop
                items.forEach((other) => {
                    other.classList.remove('is-open');
                    const otherBtn = other.querySelector('.np-faq-trigger');
                    if (otherBtn) otherBtn.setAttribute('aria-expanded', 'false');
                });

                if (willOpen) {
                    item.classList.add('is-open');
                    trigger.setAttribute('aria-expanded', 'true');
                }
            });
        });
    }

    /* ----------------------------------------------------------------------
       Restrained Scroll Reveal Animations
       ---------------------------------------------------------------------- */
    function initScrollReveal() {
        const elements = document.querySelectorAll('.reveal');
        if (elements.length === 0) return;

        const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced || !('IntersectionObserver' in window)) {
            elements.forEach((el) => el.classList.add('is-visible'));
            return;
        }

        const observer = new IntersectionObserver(
            (entries, obs) => {
                entries.forEach((entry) => {
                    if (entry.isIntersecting) {
                        entry.target.classList.add('is-visible');
                        obs.unobserve(entry.target);
                    }
                });
            },
            { threshold: 0.12, rootMargin: '0px 0px -24px 0px' }
        );

        elements.forEach((el) => observer.observe(el));
    }

    /* ----------------------------------------------------------------------
       CMS Announcements Slideshow (Preserves /api/slides + Video Guard)
       Uses DOM APIs (createElement / textContent) to prevent XSS injection.
       ---------------------------------------------------------------------- */
    function updateSoundButton(slideNode, isUnmuted) {
        const btn = slideNode ? slideNode.querySelector('.np-slide-sound-btn') : null;
        if (!btn) return;
        btn.classList.toggle('is-unmuted', isUnmuted);
        btn.textContent = '';

        const icon = document.createElement('i');
        icon.className = isUnmuted ? 'fas fa-volume-up' : 'fas fa-volume-mute';
        icon.setAttribute('aria-hidden', 'true');

        btn.appendChild(icon);
        btn.appendChild(document.createTextNode(isUnmuted ? ' Mute sound' : ' Tap to unlock sound'));
        btn.setAttribute('aria-label', isUnmuted ? 'Mute slide video sound' : 'Unmute slide video sound');
    }

    function enforceSingleVideo(activeVideo) {
        document.querySelectorAll('video').forEach((video) => {
            if (video !== activeVideo) {
                video.muted = true;
                video.defaultMuted = true;
                video.pause();
                const owner = video.closest('.np-slide-item');
                if (owner) updateSoundButton(owner, false);
            }
        });
    }

    function syncActiveSlidePlayback(index) {
        const nodes = document.querySelectorAll('.np-slide-item');
        nodes.forEach((node, idx) => {
            const video = node.querySelector('video');
            if (!video) return;

            if (idx === index) {
                enforceSingleVideo(video);
                video.muted = true;
                video.defaultMuted = true;
                video.volume = 1;
                updateSoundButton(node, false);
                video.play().catch(() => {});
            } else {
                video.muted = true;
                video.defaultMuted = true;
                video.pause();
                updateSoundButton(node, false);
            }
        });
    }

    function extractSlideMeta(slide) {
        const title = String(slide.title || slide.heading || '').trim();
        const caption = String(slide.caption || slide.description || slide.text || '').trim();
        const rawUrl = String(
            slide.imageUrl || slide.mediaUrl || slide.image || slide.image_url || slide.url || ''
        ).trim();
        const validUrl = isSafeUrl(rawUrl) ? rawUrl : '';
        const isVideo = Boolean(validUrl && (/\.(mp4|webm|ogg)(\?.*)?$/i.test(validUrl) || slide.type === 'video'));
        const isTextOnly = slide.type === 'text' || (!validUrl && !isVideo);
        const ctaText = String(slide.ctaText || '').trim();
        const rawLink = String(slide.link || slide.ctaLink || '').trim();
        const ctaLink = isSafeUrl(rawLink) ? rawLink : '';
        return { title, caption, validUrl, isVideo, isTextOnly, ctaText, ctaLink };
    }

    function updateSlideOuterBlocks(index) {
        const slide = state.slides[index];
        if (!slide) return;

        const meta = extractSlideMeta(slide);
        const headerEl = document.getElementById('slideHeader');
        const titleEl = document.getElementById('slideTitle');
        const captionEl = document.getElementById('slideCaption');
        const footerEl = document.getElementById('slideFooter');
        const actionBtn = document.getElementById('slideActionBtn');
        const dotsContainer = document.getElementById('slideDots');

        if (headerEl && titleEl && captionEl) {
            if (!meta.isTextOnly && (meta.title || meta.caption)) {
                headerEl.hidden = false;
                titleEl.textContent = meta.title;
                captionEl.textContent = meta.caption;
            } else {
                headerEl.hidden = true;
            }
        }

        const hasAction = Boolean(meta.ctaText && meta.ctaLink);
        if (actionBtn) {
            if (hasAction) {
                actionBtn.hidden = false;
                actionBtn.textContent = meta.ctaText;
                actionBtn.setAttribute('href', meta.ctaLink);
            } else {
                actionBtn.hidden = true;
            }
        }

        if (dotsContainer) {
            dotsContainer.textContent = '';
            if (state.slides.length > 1) {
                dotsContainer.hidden = false;
                state.slides.forEach((_, idx) => {
                    const dot = document.createElement('button');
                    dot.type = 'button';
                    dot.className = idx === index ? 'np-slide-dot is-active' : 'np-slide-dot';
                    dot.setAttribute('aria-label', `View update slide ${idx + 1}`);
                    dot.setAttribute('aria-pressed', String(idx === index));
                    dot.addEventListener('click', () => goToSlide(idx));
                    dotsContainer.appendChild(dot);
                });
            } else {
                dotsContainer.hidden = true;
            }
        }

        if (footerEl) {
            footerEl.hidden = !(hasAction || state.slides.length > 1);
        }
    }

    function goToSlide(nextIndex) {
        if (state.slides.length <= 1 || nextIndex === state.activeIndex) return;
        const nodes = document.querySelectorAll('.np-slide-item');
        if (nodes[state.activeIndex]) nodes[state.activeIndex].classList.remove('is-active');
        state.activeIndex = (nextIndex + state.slides.length) % state.slides.length;
        if (nodes[state.activeIndex]) nodes[state.activeIndex].classList.add('is-active');

        updateSlideOuterBlocks(state.activeIndex);
        syncActiveSlidePlayback(state.activeIndex);
    }

    function renderSlides(slidesArray) {
        const section = document.getElementById('updates');
        const viewport = document.getElementById('slidesViewport');
        if (!section || !viewport) return;

        state.slides = slidesArray;
        state.activeIndex = 0;
        viewport.textContent = '';

        if (slidesArray.length === 0) {
            section.hidden = true;
            return;
        }

        if (slidesArray.length > 1) {
            const prevBtn = document.createElement('button');
            prevBtn.type = 'button';
            prevBtn.className = 'np-slide-nav np-slide-nav--prev';
            prevBtn.setAttribute('aria-label', 'Previous slide');
            const prevIcon = document.createElement('i');
            prevIcon.className = 'fas fa-chevron-left';
            prevIcon.setAttribute('aria-hidden', 'true');
            prevBtn.appendChild(prevIcon);
            prevBtn.addEventListener('click', () => goToSlide(state.activeIndex - 1));

            const nextBtn = document.createElement('button');
            nextBtn.type = 'button';
            nextBtn.className = 'np-slide-nav np-slide-nav--next';
            nextBtn.setAttribute('aria-label', 'Next slide');
            const nextIcon = document.createElement('i');
            nextIcon.className = 'fas fa-chevron-right';
            nextIcon.setAttribute('aria-hidden', 'true');
            nextBtn.appendChild(nextIcon);
            nextBtn.addEventListener('click', () => goToSlide(state.activeIndex + 1));

            viewport.appendChild(prevBtn);
            viewport.appendChild(nextBtn);
        }

        slidesArray.forEach((slide, idx) => {
            const meta = extractSlideMeta(slide);
            const item = document.createElement('div');
            item.className = idx === 0 ? 'np-slide-item is-active' : 'np-slide-item';
            item.dataset.slideIndex = String(idx);

            if (meta.isTextOnly) {
                const box = document.createElement('div');
                box.className = 'np-slide-text-only';
                if (meta.title) {
                    const heading = document.createElement('h3');
                    heading.textContent = meta.title;
                    box.appendChild(heading);
                }
                if (meta.caption) {
                    const p = document.createElement('p');
                    p.textContent = meta.caption;
                    box.appendChild(p);
                }
                item.appendChild(box);
            } else if (meta.isVideo) {
                const soundBtn = document.createElement('button');
                soundBtn.type = 'button';
                soundBtn.className = 'np-slide-sound-btn';
                soundBtn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    const v = item.querySelector('video');
                    if (!v || !item.classList.contains('is-active')) return;
                    if (v.muted) {
                        enforceSingleVideo(v);
                        v.muted = false;
                        v.defaultMuted = false;
                        v.volume = 1;
                        v.play()
                            .then(() => updateSoundButton(item, true))
                            .catch(() => {
                                v.muted = true;
                                updateSoundButton(item, false);
                            });
                    } else {
                        v.muted = true;
                        v.defaultMuted = true;
                        updateSoundButton(item, false);
                    }
                });

                const video = document.createElement('video');
                video.src = meta.validUrl;
                video.className = 'np-slide-media';
                video.controls = true;
                video.muted = true;
                video.defaultMuted = true;
                video.playsInline = true;
                video.loop = true;
                video.preload = idx === 0 ? 'auto' : 'none';

                item.appendChild(soundBtn);
                item.appendChild(video);
                updateSoundButton(item, false);
            } else {
                const img = document.createElement('img');
                img.src = meta.validUrl;
                img.className = 'np-slide-media';
                img.alt = meta.title || 'NATERPAY announcement';
                img.loading = idx === 0 ? 'eager' : 'lazy';
                item.appendChild(img);
            }

            viewport.appendChild(item);
        });

        section.hidden = false;
        updateSlideOuterBlocks(0);
        syncActiveSlidePlayback(0);
    }

    async function loadSlides() {
        const section = document.getElementById('updates');
        if (!section) return;

        try {
            const res = await fetch(`/api/slides?_t=${Date.now()}`);
            if (!res.ok) {
                section.hidden = true;
                return;
            }
            const dataResult = await res.json();
            let slidesArray = [];

            if (Array.isArray(dataResult)) {
                slidesArray = dataResult;
            } else if (dataResult) {
                slidesArray =
                    dataResult.slides ||
                    (Array.isArray(dataResult.data)
                        ? dataResult.data
                        : (dataResult.data && Array.isArray(dataResult.data.slides) ? dataResult.data.slides : []));
            }

            renderSlides(Array.isArray(slidesArray) ? slidesArray : []);
        } catch (_) {
            // Keep section hidden when no media backend is reachable
            section.hidden = true;
        }
    }

    function initMediaGuards() {
        document.addEventListener('play', (e) => {
            const target = e.target;
            if (!target || target.tagName !== 'VIDEO') return;
            const slideItem = target.closest('.np-slide-item');
            if (slideItem && !slideItem.classList.contains('is-active')) {
                target.muted = true;
                target.pause();
                return;
            }
            enforceSingleVideo(target);
        }, true);

        document.addEventListener('volumechange', (e) => {
            const target = e.target;
            if (!target || target.tagName !== 'VIDEO') return;
            const slideItem = target.closest('.np-slide-item');
            if (!target.muted) {
                if (slideItem && !slideItem.classList.contains('is-active')) {
                    target.muted = true;
                    target.pause();
                    updateSoundButton(slideItem, false);
                    return;
                }
                enforceSingleVideo(target);
                if (slideItem) updateSoundButton(slideItem, true);
            } else if (slideItem) {
                updateSoundButton(slideItem, false);
            }
        }, true);

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) enforceSingleVideo(null);
        });

        const viewport = document.getElementById('slidesViewport');
        if (viewport && 'IntersectionObserver' in window) {
            const observer = new IntersectionObserver((entries) => {
                entries.forEach((entry) => {
                    if (!entry.isIntersecting) enforceSingleVideo(null);
                });
            }, { threshold: 0.25 });
            observer.observe(viewport);
        }
    }

    function initSocketUpdates() {
        if (typeof window.io !== 'function') return;
        try {
            const socket = window.io();
            socket.on('cms_update', () => {
                if (window.NaterPayUI && typeof window.NaterPayUI.syncDynamicBranding === 'function') {
                    window.NaterPayUI.syncDynamicBranding();
                }
            });
            socket.on('slides_refresh', () => {
                loadSlides();
            });
        } catch (_) {
            // Live socket refresh is optional
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        initFaqAccordion();
        initScrollReveal();
        initMediaGuards();
        loadSlides();
        initSocketUpdates();
    });
})();
