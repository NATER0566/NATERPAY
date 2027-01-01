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
     * Accessible mobile navigation drawer toggle & focus management.
     */
    function initMobileMenu() {
        const toggleBtn = document.getElementById('mobileMenuToggle');
        const drawer = document.getElementById('mobileDrawer');
        if (!toggleBtn || !drawer) return;

        const icon = toggleBtn.querySelector('i');

        function setMenuOpen(isOpen) {
            toggleBtn.setAttribute('aria-expanded', String(isOpen));
            toggleBtn.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
            drawer.classList.toggle('is-open', isOpen);
            drawer.setAttribute('aria-hidden', String(!isOpen));
            document.body.classList.toggle('nav-locked', isOpen);

            if (icon) {
                icon.classList.toggle('fa-bars', !isOpen);
                icon.classList.toggle('fa-xmark', isOpen);
            }
        }

        toggleBtn.addEventListener('click', () => {
            const expanded = toggleBtn.getAttribute('aria-expanded') === 'true';
            setMenuOpen(!expanded);
        });

        // Close when clicking backdrop outside panel
        drawer.addEventListener('click', (event) => {
            if (event.target === drawer) {
                setMenuOpen(false);
                toggleBtn.focus();
            }
        });

        // Close when navigating via any link inside the drawer
        drawer.querySelectorAll('a').forEach((link) => {
            link.addEventListener('click', () => setMenuOpen(false));
        });

        // Close with Escape key
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && drawer.classList.contains('is-open')) {
                setMenuOpen(false);
                toggleBtn.focus();
            }
        });

        // Close automatically when resizing to desktop width
        const desktopMq = window.matchMedia('(min-width: 981px)');
        const onViewportChange = (e) => {
            if (e.matches && drawer.classList.contains('is-open')) {
                setMenuOpen(false);
            }
        };
        if (desktopMq.addEventListener) {
            desktopMq.addEventListener('change', onViewportChange);
        } else if (desktopMq.addListener) {
            desktopMq.addListener(onViewportChange);
        }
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
