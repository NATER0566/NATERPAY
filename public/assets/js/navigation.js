/* ==========================================================================
   NATERPAY — Shared Navigation, Header & Dynamic CMS Branding Sync
   Independent of authentication logic.
   ========================================================================== */

(function () {
    'use strict';

    /**
     * Validate a URL string so only http:, https:, or safe relative paths pass.
     */
    function isSafeUrl(raw) {
        if (!raw || typeof raw !== 'string') return false;
        const trimmed = raw.trim();
        if (!trimmed) return false;
        if (trimmed.startsWith('#') || trimmed.startsWith('/')) {
            return !trimmed.startsWith('//');
        }
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
            try {
                const parsed = new URL(trimmed, window.location.origin);
                return parsed.protocol === 'https:' || parsed.protocol === 'http:';
            } catch (_) {
                return false;
            }
        }
        return true;
    }

    /**
     * Safely update brand name text without risking innerHTML injection.
     * Splits "NATERPAY" into "NATER" + accent "PAY", or multi-word names cleanly.
     */
    function renderBrandName(container, rawName) {
        if (!container || !rawName || typeof rawName !== 'string') return;
        const cleaned = rawName.trim();
        if (!cleaned) return;

        container.textContent = '';

        const parts = cleaned.split(/\s+/);
        if (parts.length > 1) {
            const first = document.createTextNode(parts[0] + ' ');
            const rest = document.createElement('span');
            rest.className = 'brand-accent';
            rest.textContent = parts.slice(1).join(' ');
            container.appendChild(first);
            container.appendChild(rest);
        } else if (/^nater-?pay$/i.test(cleaned)) {
            const naterText = document.createTextNode(cleaned.slice(0, 5));
            const paySpan = document.createElement('span');
            paySpan.className = 'brand-accent';
            paySpan.textContent = cleaned.slice(5);
            container.appendChild(naterText);
            container.appendChild(paySpan);
        } else {
            container.textContent = cleaned;
        }
    }

    /**
     * Sync dynamic site name & logo from existing CMS endpoint (/api/cms/homepage-data).
     */
    async function syncDynamicBranding() {
        try {
            const res = await fetch('/api/cms/homepage-data');
            if (!res.ok) return;
            const payload = await res.json();
            if (!payload || !payload.success || !payload.data) return;

            const siteName = payload.data.siteName;
            const logoUrl = payload.data.logoUrl;

            if (siteName && typeof siteName === 'string' && siteName.trim()) {
                document.querySelectorAll('[data-brand-text], #siteBranding').forEach((el) => {
                    renderBrandName(el, siteName);
                });
                const titleEl = document.getElementById('dynamicTitle');
                if (titleEl && document.body.dataset.page === 'home') {
                    document.title = `${siteName.trim()} | Payments Made Simple`;
                }
            }

            if (logoUrl && isSafeUrl(logoUrl)) {
                document.querySelectorAll('[data-brand-logo], #adminLogo').forEach((img) => {
                    if (img.tagName === 'IMG') {
                        img.src = logoUrl.trim();
                    }
                });
            }
        } catch (_) {
            // Silently preserve static bundled brand name and logo assets
        }
    }

    /**
     * Preserve legacy referral links sent to homepage (/?ref=CODE -> /register.html?ref=CODE).
     */
    function handleLegacyReferralRedirect() {
        if (document.body.dataset.page !== 'home') return;
        const params = new URLSearchParams(window.location.search);
        const ref = params.get('ref');
        if (ref && ref.trim()) {
            window.location.replace(`/register.html?ref=${encodeURIComponent(ref.trim())}`);
        }
    }

    /**
     * Accessible full-height navigation sidebar toggle, close button & focus management.
     */
    function initMobileMenu() {
        const toggleBtn = document.getElementById('mobileMenuToggle');
        const drawer = document.getElementById('mobileDrawer');
        if (!toggleBtn || !drawer) return;

        const closeBtn = document.getElementById('mobileDrawerClose');
        const icon = toggleBtn.querySelector('i');
        let focusTimer = null;

        function setMenuOpen(isOpen, options = {}) {
            const { restoreFocus = false } = options;

            if (focusTimer) {
                clearTimeout(focusTimer);
                focusTimer = null;
            }

            // Move focus out of the drawer before setting aria-hidden="true"
            if (!isOpen && document.activeElement && drawer.contains(document.activeElement)) {
                if (restoreFocus) {
                    toggleBtn.focus({ preventScroll: true });
                } else if (typeof document.activeElement.blur === 'function') {
                    document.activeElement.blur();
                }
            }

            toggleBtn.setAttribute('aria-expanded', String(isOpen));
            toggleBtn.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
            drawer.classList.toggle('is-open', isOpen);
            drawer.setAttribute('aria-hidden', String(!isOpen));
            document.documentElement.classList.toggle('nav-locked', isOpen);
            document.body.classList.toggle('nav-locked', isOpen);

            if (icon) {
                icon.classList.toggle('fa-bars', !isOpen);
                icon.classList.toggle('fa-xmark', isOpen);
            }

            if (isOpen) {
                const initialTarget = closeBtn || drawer.querySelector('a[href]');
                if (initialTarget) {
                    focusTimer = setTimeout(() => {
                        focusTimer = null;
                        if (drawer.classList.contains('is-open')) {
                            initialTarget.focus({ preventScroll: true });
                        }
                    }, 50);
                }
            }
        }

        toggleBtn.addEventListener('click', () => {
            const expanded = toggleBtn.getAttribute('aria-expanded') === 'true';
            setMenuOpen(!expanded, { restoreFocus: expanded });
        });

        if (closeBtn) {
            closeBtn.addEventListener('click', () => {
                setMenuOpen(false, { restoreFocus: true });
            });
        }

        // Close when clicking backdrop outside panel
        drawer.addEventListener('click', (event) => {
            if (event.target === drawer) {
                setMenuOpen(false, { restoreFocus: true });
            }
        });

        // Close when navigating via any link inside the drawer
        drawer.querySelectorAll('a').forEach((link) => {
            link.addEventListener('click', () => setMenuOpen(false));
        });

        // Keyboard handling: Escape to close, Tab trapped inside open sidebar
        document.addEventListener('keydown', (event) => {
            if (!drawer.classList.contains('is-open')) return;

            if (event.key === 'Escape') {
                setMenuOpen(false, { restoreFocus: true });
                return;
            }

            if (event.key === 'Tab') {
                const focusables = Array.from(
                    drawer.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')
                ).filter((el) => el.getClientRects().length > 0);
                if (focusables.length === 0) return;

                const first = focusables[0];
                const last = focusables[focusables.length - 1];

                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        });
    }

    /**
     * Header elevation shadow when scrolled.
     */
    function initStickyHeader() {
        const header = document.querySelector('.np-header');
        if (!header) return;

        const update = () => {
            header.classList.toggle('is-scrolled', window.scrollY > 12);
        };
        update();
        window.addEventListener('scroll', update, { passive: true });
    }

    /**
     * Highlight active navigation link corresponding to visible homepage section.
     */
    function initScrollSpy() {
        const navLinks = Array.from(document.querySelectorAll('.np-nav__link[href^="#"], .np-mobile-nav__link[href^="#"]'));
        if (navLinks.length === 0 || !('IntersectionObserver' in window)) return;

        const sectionIds = [...new Set(
            navLinks
                .map((link) => link.getAttribute('href'))
                .filter((href) => href && href.length > 1)
                .map((href) => href.slice(1))
        )];

        const sections = sectionIds
            .map((id) => document.getElementById(id))
            .filter(Boolean);

        if (sections.length === 0) return;

        const observer = new IntersectionObserver(
            (entries) => {
                entries.forEach((entry) => {
                    if (!entry.isIntersecting) return;
                    const activeHref = `#${entry.target.id}`;
                    navLinks.forEach((link) => {
                        link.classList.toggle('is-active', link.getAttribute('href') === activeHref);
                    });
                });
            },
            { rootMargin: '-30% 0px -55% 0px', threshold: 0 }
        );

        sections.forEach((section) => observer.observe(section));
    }

    // Export safe helpers for home.js / auth.js without polluting globals unnecessarily
    window.NaterPayUI = {
        isSafeUrl,
        syncDynamicBranding
    };

    document.addEventListener('DOMContentLoaded', () => {
        handleLegacyReferralRedirect();
        initMobileMenu();
        initStickyHeader();
        initScrollSpy();
        syncDynamicBranding();
    });
})();
