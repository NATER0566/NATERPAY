/* ==========================================================================
   NATERPAY Data Page Logic
   Handles MTN, Airtel, Glo (with Best Value / SME), and 9mobile
   ========================================================================== */

(function () {
    'use strict';

    const DEFAULT_PHONE_NOTE = 'Typing a phone number automatically detects and switches to its network.';

    const NETWORKS = {
        mtn: {
            key: 'mtn',
            name: 'MTN',
            title: 'MTN Data Plans',
            badgeText: 'MTN',
            badgeClass: 'np-net-badge--mtn',
            description: 'Fast data bundles synced live from the provider.',
            sources: [{ serviceID: 'mtn-data', isBestValue: false, label: 'MTN Data' }],
            prefixes: ['0803', '0806', '0703', '0706', '0813', '0816', '0810', '0814', '0903', '0906', '0913', '0916']
        },
        airtel: {
            key: 'airtel',
            name: 'Airtel',
            title: 'Airtel Data Plans',
            badgeText: 'AIR',
            badgeClass: 'np-net-badge--airtel',
            description: 'Everyday, weekly, monthly, and social data bundles.',
            sources: [{ serviceID: 'airtel-data', isBestValue: false, label: 'Airtel Data' }],
            prefixes: ['0802', '0808', '0708', '0812', '0701', '0902', '0901', '0907', '0912']
        },
        glo: {
            key: 'glo',
            name: 'Glo',
            title: 'Glo Data Plans',
            badgeText: 'glo',
            badgeClass: 'np-net-badge--glo',
            description: 'Includes Glo Best Value (SME) and standard Glo plans.',
            sources: [
                { serviceID: 'glo-sme-data', isBestValue: true, label: 'Glo Best Value' },
                { serviceID: 'glo-data', isBestValue: false, label: 'Standard Glo' }
            ],
            prefixes: ['0805', '0807', '0705', '0815', '0811', '0905', '0915']
        },
        '9mobile': {
            key: '9mobile',
            name: '9mobile',
            title: '9mobile Data Plans',
            badgeText: '9m',
            badgeClass: 'np-net-badge--9mobile',
            description: 'Flexible data bundles synced live from the provider.',
            sources: [{ serviceID: 'etisalat-data', isBestValue: false, label: '9mobile Data' }],
            prefixes: ['0809', '0818', '0817', '0909', '0908']
        }
    };

    const CATEGORIES = [
        { key: 'daily', label: 'Daily' },
        { key: 'weekly', label: 'Weekly' },
        { key: 'monthly', label: 'Monthly' },
        { key: 'night', label: 'Night' },
        { key: 'weekend', label: 'Weekend' },
        { key: 'social', label: 'Social' },
        { key: 'special', label: 'Special Offers' }
    ];

    const PRICE_RANGES = [
        { value: 'range:0-499.99', label: 'Under ₦500', min: 0, max: 499.99 },
        { value: 'range:500-1500', label: '₦500 – ₦1,500', min: 500, max: 1500 },
        { value: 'range:1500.01-5000', label: '₦1,501 – ₦5,000', min: 1500.01, max: 5000 },
        { value: 'range:5000.01-99999999', label: 'Above ₦5,000', min: 5000.01, max: 99999999 }
    ];

    let activeNetworkKey = 'mtn';
    let activeGloSource = 'all';
    let activeCategory = 'all';
    let priceFilterMode = 'all'; // 'all' | 'sort:asc' | 'sort:desc' | 'range:min-max'
    let loadedPlans = [];
    let partialWarnings = [];
    let plansCache = {};
    let fetchCounter = 0;

    let selectedPlan = null;
    let isSubmitting = false;
    let walletBalance = null;
    let isBalanceHidden = localStorage.getItem('hide_balance') === 'true';
    let unreadNotifications = [];
    let toastTimer = null;

    /* ------------------------------------------------------------------
       Helpers
       ------------------------------------------------------------------ */
    function getAuthToken() {
        return localStorage.getItem('naterpay_token');
    }

    function toNumber(val) {
        if (val && typeof val === 'object' && '$numberDecimal' in val) {
            const n = Number(val.$numberDecimal);
            return Number.isFinite(n) ? n : 0;
        }
        const n = Number(String(val ?? '').replace(/,/g, '').trim());
        return Number.isFinite(n) ? n : 0;
    }

    function formatNaira(amount) {
        const n = toNumber(amount);
        return '₦' + n.toLocaleString('en-NG', {
            minimumFractionDigits: n % 1 === 0 ? 0 : 2,
            maximumFractionDigits: 2
        });
    }

    function formatNairaExact(amount) {
        return '₦' + toNumber(amount).toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        });
    }

    function isSafeUrl(raw) {
        if (!raw || typeof raw !== 'string') return false;
        const trimmed = raw.trim();
        if (!trimmed) return false;
        if (trimmed.startsWith('#') || trimmed.startsWith('/')) return !trimmed.startsWith('//');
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

    function showToast(msg) {
        const el = document.getElementById('npToast');
        const txt = document.getElementById('npToastText');
        if (!el || !txt) return;
        txt.textContent = msg;
        el.hidden = false;
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
    }

    function sanitizeError(msg) {
        if (!msg || typeof msg !== 'string') {
            return 'Unable to complete your purchase right now. Please try again.';
        }
        const lower = msg.toLowerCase();
        if (lower.includes('vtpass') || lower.includes('system error') || lower.includes('db error')) {
            return 'Temporary issue processing your purchase. Please try again shortly.';
        }
        return msg;
    }

    function detectNetwork(phone) {
        if (!phone || phone.length < 4) return null;
        const prefix = phone.substring(0, 4);
        for (const key of Object.keys(NETWORKS)) {
            if (NETWORKS[key].prefixes.includes(prefix)) return key;
        }
        return null;
    }

    function getFirstName(fullName) {
        if (!fullName || typeof fullName !== 'string') return 'Customer';
        return fullName.trim().split(/\s+/)[0] || 'Customer';
    }

    function getDismissedKey(token) {
        return `dismissed_notifs_${token.substring(0, 20)}`;
    }

    function updateBodyLock() {
        const locked =
            document.getElementById('appSidebar').classList.contains('is-open') ||
            document.getElementById('confirmModalOverlay').classList.contains('is-open') ||
            document.getElementById('resultModalOverlay').classList.contains('is-open') ||
            document.getElementById('notifModalOverlay').classList.contains('is-open');
        document.documentElement.classList.toggle('np-locked', locked);
        document.body.classList.toggle('np-locked', locked);
    }

    /* ------------------------------------------------------------------
       Parse Real Provider Plan Data
       ------------------------------------------------------------------ */
    function parsePlan(raw, srcMeta, networkKey, index) {
        const name = String(raw.name || '').trim();
        const lower = name.toLowerCase();
        const amount = toNumber(raw.variation_amount);
        const code = String(raw.variation_code || '').trim();

        const volMatch = name.match(/\b(\d+(?:\.\d+)?\s*(?:TB|GB|MB))(?:\s*\+\s*\d+(?:\.\d+)?\s*(?:TB|GB|MB|mins?|min))?/i);
        const volume = volMatch ? volMatch[0].replace(/\s+/g, ' ').trim() : name;

        let validity = raw.validity ? String(raw.validity).trim() : '';
        if (!validity) {
            const valMatch = name.match(/\b(\d+\s*(?:days?|hrs?|hours?|weeks?|months?|years?)|24\s*hrs?|48\s*hrs?|daily|weekly|monthly|yearly|weekend|night)\b/i);
            if (valMatch) {
                let v = valMatch[1].replace(/\s+/g, ' ').trim();
                if (/^24\s*h/i.test(v)) v = '1 Day';
                else if (/^48\s*h/i.test(v)) v = '2 Days';
                else v = v.replace(/\b\w/g, (c) => c.toUpperCase());
                validity = v;
            }
        }

        let planType = 'Data Plan';
        if (srcMeta.isBestValue) planType = 'Glo Best Value (SME)';
        else if (/\bsme\b/i.test(name)) planType = 'SME';
        else if (/\bcorporate\b|\bcg\b/i.test(name)) planType = 'Corporate Gifting';
        else if (/\bawoof\b/i.test(name)) planType = 'Awoof';
        else if (/\bgifting\b/i.test(name)) planType = 'Gifting';
        else if (/\bsocial\b/i.test(name)) planType = 'Social Bundle';

        const restrictions = [];
        if (/\bnight\b|11\s*pm|12\s*am|midnight/i.test(lower)) restrictions.push('Night only');
        if (/\bweekend\b|sat\s*[-&]\s*sun/i.test(lower)) restrictions.push('Weekend only');
        if (/\bwhatsapp\b/i.test(lower)) restrictions.push('WhatsApp');
        if (/\bfacebook\b/i.test(lower)) restrictions.push('Facebook');
        if (/\binstagram\b/i.test(lower)) restrictions.push('Instagram');
        if (/\btiktok\b/i.test(lower)) restrictions.push('TikTok');
        if (/\byoutube\b/i.test(lower)) restrictions.push('YouTube');
        if (/\bopera\b/i.test(lower)) restrictions.push('Opera');
        if (/\bmifi\b|\brouter\b/i.test(lower)) restrictions.push('Router/MiFi');
        if (/\bauto[-\s]?renew\b/i.test(lower)) restrictions.push('Auto-renew');
        if (/\bone[-\s]?off\b/i.test(lower)) restrictions.push('One-off');

        const cats = new Set();
        if (/\bnight\b|11\s*pm|12\s*am|midnight|\b1\s*am\b|\b5\s*am\b|\b6\s*am\b/i.test(lower)) cats.add('night');
        if (/\bweekend\b|sat\s*[-&]\s*sun|saturday|sunday/i.test(lower)) cats.add('weekend');
        if (/\bsocial\b|whatsapp|facebook|instagram|tiktok|twitter|snapchat|opera|youtube|spotify|boomplay|telegram|streaming/i.test(lower)) {
            cats.add('social');
        }

        const dayMatch = lower.match(/\b(\d+)\s*days?\b/);
        const hrMatch = lower.match(/\b(\d+)\s*h(?:ou)?rs?\b/);
        const wkMatch = lower.match(/\b(\d+)\s*weeks?\b/);
        const moMatch = lower.match(/\b(\d+)\s*months?\b/);

        if (dayMatch) {
            const d = parseInt(dayMatch[1], 10);
            if (d <= 2) cats.add('daily');
            else if (d <= 14) cats.add('weekly');
            else if (d <= 35) cats.add('monthly');
            else cats.add('special');
        } else if (hrMatch) {
            cats.add(parseInt(hrMatch[1], 10) <= 48 ? 'daily' : 'weekly');
        } else if (wkMatch) {
            cats.add(parseInt(wkMatch[1], 10) <= 2 ? 'weekly' : 'monthly');
        } else if (moMatch) {
            cats.add(parseInt(moMatch[1], 10) === 1 ? 'monthly' : 'special');
        } else {
            if (/\bdaily\b/i.test(lower)) cats.add('daily');
            if (/\bweekly\b/i.test(lower)) cats.add('weekly');
            if (/\bmonthly\b/i.test(lower)) cats.add('monthly');
        }

        if (
            srcMeta.isBestValue ||
            /\bsme\b|awoof|promo|offer|bonus|special|best\s*value|campus|corporate|\bcg\b|mifi|router|broadband|5g/i.test(lower) ||
            cats.size === 0
        ) {
            cats.add('special');
        }

        let displayCat = 'Special';
        if (cats.has('night')) displayCat = 'Night';
        else if (cats.has('weekend')) displayCat = 'Weekend';
        else if (cats.has('social')) displayCat = 'Social';
        else if (cats.has('daily')) displayCat = 'Daily';
        else if (cats.has('weekly')) displayCat = 'Weekly';
        else if (cats.has('monthly')) displayCat = 'Monthly';

        return {
            originalIndex: index,
            networkKey,
            serviceID: srcMeta.serviceID,
            isBestValue: srcMeta.isBestValue,
            variation_code: code,
            amount,
            name,
            volume,
            validity,
            planType,
            restrictions,
            categories: Array.from(cats),
            displayCat
        };
    }

    /* ------------------------------------------------------------------
       Wallet & Account Data
       ------------------------------------------------------------------ */
    function updateBalanceUI() {
        const el = document.getElementById('walletBalance');
        const icon = document.getElementById('balanceEyeIcon');
        const btn = document.getElementById('balanceToggleBtn');
        if (!el) return;

        if (walletBalance === null) {
            el.textContent = '—';
            return;
        }
        if (isBalanceHidden) {
            el.textContent = '••••••';
            if (icon) icon.className = 'fas fa-eye-slash';
            if (btn) btn.setAttribute('aria-label', 'Show wallet balance');
        } else {
            el.textContent = formatNairaExact(walletBalance);
            if (icon) icon.className = 'fas fa-eye';
            if (btn) btn.setAttribute('aria-label', 'Hide wallet balance');
        }
    }

    async function loadAccountData() {
        const token = getAuthToken();
        if (!token) { window.location.href = '/index.html'; return; }

        try {
            const res = await fetch('/api/user/dashboard-data', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            const data = await res.json();
            if (!data || !data.success) return;

            const fullName = data.userFullName || 'Customer';
            const firstName = getFirstName(fullName);
            const initial = firstName.charAt(0).toUpperCase() || 'N';

            document.querySelectorAll('[data-user-first-name]').forEach((el) => { el.textContent = firstName; });
            document.querySelectorAll('[data-user-full-name]').forEach((el) => { el.textContent = fullName; });
            document.querySelectorAll('[data-user-initial]').forEach((el) => { el.textContent = initial; });

            walletBalance = toNumber(data.balance);
            updateBalanceUI();
        } catch (_) {}
    }

    /* ------------------------------------------------------------------
       Notifications
       ------------------------------------------------------------------ */
    async function loadNotifications() {
        const token = getAuthToken();
        if (!token) return;
        try {
            const res = await fetch('/api/notifications', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            const data = await res.json();
            if (!data || !data.success || !Array.isArray(data.notifications)) return;

            let dismissed = [];
            try {
                const parsed = JSON.parse(localStorage.getItem(getDismissedKey(token)) || '[]');
                if (Array.isArray(parsed)) dismissed = parsed;
            } catch (_) {}

            data.notifications
                .filter((n) => !n.isRead && !dismissed.includes(n._id))
                .forEach((n) => {
                    if (!unreadNotifications.some((x) => x._id === n._id)) {
                        unreadNotifications.push({
                            _id: n._id,
                            title: n.title || n.subject || '',
                            message: n.message || n.body || '',
                            image: n.image || n.imageUrl || (n.metadata && n.metadata.image) || null,
                            isGlobal: Boolean(n.isGlobal)
                        });
                    }
                });
            syncNotifBadges();
        } catch (_) {}
    }

    function syncNotifBadges() {
        const count = unreadNotifications.length;
        document.querySelectorAll('[data-notif-badge]').forEach((badge) => {
            badge.hidden = count === 0;
            if (count > 0) badge.textContent = count > 99 ? '99+' : String(count);
        });
    }

    function closeNotifModal() {
        const overlay = document.getElementById('notifModalOverlay');
        overlay.classList.remove('is-open');
        overlay.setAttribute('aria-hidden', 'true');
        updateBodyLock();
    }

    function openNotifModal() {
        const overlay = document.getElementById('notifModalOverlay');
        overlay.textContent = '';

        const modal = document.createElement('div');
        modal.className = 'np-modal';

        const head = document.createElement('div');
        head.className = 'np-modal__head';
        const title = document.createElement('h2');
        title.className = 'np-modal__title';
        title.textContent = 'Notifications';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'np-modal__close';
        closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.innerHTML = '<i class="fas fa-xmark" aria-hidden="true"></i>';
        closeBtn.addEventListener('click', closeNotifModal);
        head.append(title, closeBtn);

        const body = document.createElement('div');
        body.className = 'np-modal__body';

        if (unreadNotifications.length === 0) {
            const empty = document.createElement('p');
            empty.style.cssText = 'text-align:center;color:var(--np-text-muted);padding:1rem 0;';
            empty.textContent = 'No unread notifications.';
            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'np-btn np-btn--primary np-btn--block';
            okBtn.textContent = 'Close';
            okBtn.addEventListener('click', closeNotifModal);
            body.append(empty, okBtn);
        } else {
            const notif = unreadNotifications[0];
            if (notif.title) {
                const h3 = document.createElement('h3');
                h3.style.cssText = 'text-align:center;color:var(--np-navy);font-size:1.05rem;';
                h3.textContent = notif.title;
                body.appendChild(h3);
            }
            if (notif.image && isSafeUrl(notif.image)) {
                const wrap = document.createElement('div');
                wrap.className = 'np-notif-img-wrap';
                const img = document.createElement('img');
                img.src = notif.image.trim();
                img.alt = notif.title || 'Announcement';
                img.className = 'np-notif-img';
                wrap.appendChild(img);
                body.appendChild(wrap);
            } else if (notif.message) {
                const p = document.createElement('p');
                p.style.cssText = 'text-align:center;font-size:0.9rem;color:var(--np-text-secondary);';
                p.textContent = notif.message;
                body.appendChild(p);
            }
            const ackBtn = document.createElement('button');
            ackBtn.type = 'button';
            ackBtn.className = 'np-btn np-btn--primary np-btn--block';
            ackBtn.textContent = 'Acknowledge';
            ackBtn.addEventListener('click', () => {
                const token = getAuthToken();
                if (token) {
                    if (notif.isGlobal) {
                        const key = getDismissedKey(token);
                        let list = [];
                        try {
                            const saved = JSON.parse(localStorage.getItem(key) || '[]');
                            if (Array.isArray(saved)) list = saved;
                        } catch (_) {}
                        if (!list.includes(notif._id)) {
                            list.push(notif._id);
                            localStorage.setItem(key, JSON.stringify(list));
                        }
                    } else if (notif._id && !String(notif._id).startsWith('live_')) {
                        fetch(`/api/notifications/${encodeURIComponent(notif._id)}/read`, {
                            method: 'PUT',
                            headers: { 'Authorization': `Bearer ${token}` }
                        }).catch(() => {});
                    }
                }
                unreadNotifications = unreadNotifications.filter((n) => n._id !== notif._id);
                syncNotifBadges();
                closeNotifModal();
            });
            body.appendChild(ackBtn);
        }

        modal.append(head, body);
        overlay.appendChild(modal);
        overlay.classList.add('is-open');
        overlay.setAttribute('aria-hidden', 'false');
        updateBodyLock();
    }

    /* ------------------------------------------------------------------
       Price Order & Boundary Options (Only shows non-empty ranges)
       ------------------------------------------------------------------ */
    function renderPriceOptions() {
        const select = document.getElementById('planPriceFilter');
        if (!select) return;

        const sourcePlans = getSourceFilteredPlans();
        const availableRanges = PRICE_RANGES.filter((r) =>
            sourcePlans.some((p) => p.amount >= r.min && p.amount <= r.max)
        );

        // Keep existing choice if still valid, else reset to 'all'
        const validValues = new Set(['all', 'sort:asc', 'sort:desc', ...availableRanges.map((r) => r.value)]);
        if (!validValues.has(priceFilterMode)) {
            priceFilterMode = 'all';
        }

        select.textContent = '';

        const defaultOpt = document.createElement('option');
        defaultOpt.value = 'all';
        defaultOpt.textContent = 'Select price order or range';
        select.appendChild(defaultOpt);

        const sortGroup = document.createElement('optgroup');
        sortGroup.label = 'Sort by Price';
        const ascOpt = document.createElement('option');
        ascOpt.value = 'sort:asc';
        ascOpt.textContent = 'Lowest price first';
        const descOpt = document.createElement('option');
        descOpt.value = 'sort:desc';
        descOpt.textContent = 'Highest price first';
        sortGroup.append(ascOpt, descOpt);
        select.appendChild(sortGroup);

        if (availableRanges.length > 0) {
            const rangeGroup = document.createElement('optgroup');
            rangeGroup.label = 'Price Range';
            availableRanges.forEach((r) => {
                const count = sourcePlans.filter((p) => p.amount >= r.min && p.amount <= r.max).length;
                const opt = document.createElement('option');
                opt.value = r.value;
                opt.textContent = `${r.label} (${count})`;
                rangeGroup.appendChild(opt);
            });
            select.appendChild(rangeGroup);
        }

        select.value = priceFilterMode;
    }

    /* ------------------------------------------------------------------
       Plans Rendering (Strict Single-Network Focus)
       ------------------------------------------------------------------ */
    function renderNetworkBanner() {
        const net = NETWORKS[activeNetworkKey];
        const banner = document.getElementById('networkBanner');
        const badge = document.getElementById('bannerNetBadge');
        const title = document.getElementById('bannerNetTitle');
        const desc = document.getElementById('bannerNetDesc');
        const gloPanel = document.getElementById('gloBestValuePanel');

        banner.className = net.key === 'glo' ? 'np-net-banner np-net-banner--glo' : 'np-net-banner';
        badge.className = `np-net-badge ${net.badgeClass}`;
        badge.textContent = net.badgeText;
        title.textContent = net.title;
        desc.textContent = net.description;

        // Strictly show Glo Best Value ONLY when Glo is selected
        const isGlo = net.key === 'glo';
        gloPanel.hidden = !isGlo;
        if (isGlo) {
            document.getElementById('gloBestValueBtn').classList.toggle('is-active', activeGloSource === 'best-value');
            document.querySelectorAll('[data-glo-source]').forEach((tab) => {
                tab.classList.toggle('is-active', tab.dataset.gloSource === activeGloSource);
            });
        }
    }

    function getSourceFilteredPlans() {
        if (activeNetworkKey !== 'glo') return loadedPlans;
        if (activeGloSource === 'best-value') return loadedPlans.filter((p) => p.isBestValue);
        if (activeGloSource === 'standard') return loadedPlans.filter((p) => !p.isBestValue);
        return loadedPlans;
    }

    function renderCategories() {
        const wrap = document.getElementById('categoryWrap');
        const bar = document.getElementById('categoryBar');
        const sourcePlans = getSourceFilteredPlans();
        bar.textContent = '';

        if (sourcePlans.length === 0) {
            wrap.hidden = true;
            return;
        }

        const available = CATEGORIES
            .map((cat) => ({
                key: cat.key,
                label: cat.label,
                count: sourcePlans.filter((p) => p.categories.includes(cat.key)).length
            }))
            .filter((cat) => cat.count > 0);

        if (activeCategory !== 'all' && !available.some((c) => c.key === activeCategory)) {
            activeCategory = 'all';
        }

        if (available.length <= 1) {
            wrap.hidden = true;
            return;
        }

        const items = [{ key: 'all', label: 'All', count: sourcePlans.length }, ...available];
        items.forEach((cat) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.role = 'tab';
            btn.className = 'np-cat-pill' + (activeCategory === cat.key ? ' is-active' : '');
            btn.setAttribute('aria-selected', String(activeCategory === cat.key));

            const label = document.createElement('span');
            label.textContent = cat.label;
            const count = document.createElement('span');
            count.className = 'np-cat-count';
            count.textContent = String(cat.count);

            btn.append(label, count);
            btn.addEventListener('click', () => {
                activeCategory = cat.key;
                renderCategories();
                renderPlansGrid();
            });
            bar.appendChild(btn);
        });

        wrap.hidden = false;
    }

    function renderPlansGrid() {
        const grid = document.getElementById('plansGrid');
        const meta = document.getElementById('plansMeta');
        const countEl = document.getElementById('plansCountText');
        const noteEl = document.getElementById('plansSourceNote');
        const net = NETWORKS[activeNetworkKey];

        let list = getSourceFilteredPlans();
        if (activeCategory !== 'all') {
            list = list.filter((p) => p.categories.includes(activeCategory));
        }

        // Apply price boundary filter if chosen
        if (priceFilterMode.startsWith('range:')) {
            const rangeDef = PRICE_RANGES.find((r) => r.value === priceFilterMode);
            if (rangeDef) {
                list = list.filter((p) => p.amount >= rangeDef.min && p.amount <= rangeDef.max);
            }
        }

        list = list.slice();
        if (priceFilterMode === 'sort:asc') {
            list.sort((a, b) => a.amount - b.amount);
        } else if (priceFilterMode === 'sort:desc') {
            list.sort((a, b) => b.amount - a.amount);
        } else if (priceFilterMode.startsWith('range:')) {
            list.sort((a, b) => a.amount - b.amount);
        } else if (activeNetworkKey === 'glo' && activeGloSource === 'all') {
            list.sort((a, b) => (b.isBestValue ? 1 : 0) - (a.isBestValue ? 1 : 0) || a.originalIndex - b.originalIndex);
        } else {
            list.sort((a, b) => a.originalIndex - b.originalIndex);
        }

        grid.textContent = '';
        meta.hidden = false;
        countEl.textContent = `${list.length} ${net.name} ${list.length === 1 ? 'plan' : 'plans'}`;
        noteEl.textContent = partialWarnings.length > 0 ? partialWarnings.join(' · ') : '';

        if (list.length === 0) {
            const card = document.createElement('div');
            card.className = 'np-state-card';
            card.innerHTML = '<i class="fas fa-box-open" aria-hidden="true"></i>';
            const h3 = document.createElement('h3');
            h3.textContent = 'No matching plans';
            const p = document.createElement('p');
            p.textContent = (priceFilterMode !== 'all' || activeCategory !== 'all')
                ? `No ${net.name} plan matches this category and price filter.`
                : `No ${net.name} plans were returned by the provider right now.`;
            card.append(h3, p);

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'np-btn np-btn--outline np-btn--sm';
            if (priceFilterMode !== 'all' || activeCategory !== 'all') {
                btn.textContent = 'Reset Filters';
                btn.addEventListener('click', () => {
                    priceFilterMode = 'all';
                    activeCategory = 'all';
                    renderPriceOptions();
                    renderCategories();
                    renderPlansGrid();
                });
            } else {
                btn.textContent = 'Retry';
                btn.addEventListener('click', () => {
                    delete plansCache[activeNetworkKey];
                    loadPlans(activeNetworkKey);
                });
            }
            card.appendChild(btn);
            grid.appendChild(card);
            return;
        }

        const frag = document.createDocumentFragment();
        list.forEach((plan) => {
            const card = document.createElement('article');
            card.className = 'np-plan-card' + (plan.isBestValue ? ' np-plan-card--bv' : '');

            const badges = document.createElement('div');
            badges.className = 'np-plan-badges';
            const tag = document.createElement('span');
            if (plan.isBestValue) {
                tag.className = 'np-tag np-tag--bv';
                tag.innerHTML = '<i class="fas fa-star" aria-hidden="true"></i> Best Value';
            } else {
                tag.className = 'np-tag np-tag--cat';
                tag.textContent = plan.displayCat;
            }
            badges.appendChild(tag);

            const vol = document.createElement('h3');
            vol.className = 'np-plan-vol';
            vol.textContent = plan.volume;

            const price = document.createElement('div');
            price.className = 'np-plan-price';
            price.textContent = formatNaira(plan.amount);

            const name = document.createElement('p');
            name.className = 'np-plan-name';
            name.textContent = plan.name;

            const metaBox = document.createElement('div');
            metaBox.className = 'np-plan-meta';
            const typeRow = document.createElement('span');
            typeRow.innerHTML = '<i class="fas fa-layer-group" aria-hidden="true"></i>';
            typeRow.appendChild(document.createTextNode(plan.planType));
            metaBox.appendChild(typeRow);
            if (plan.validity) {
                const valRow = document.createElement('span');
                valRow.innerHTML = '<i class="far fa-clock" aria-hidden="true"></i>';
                valRow.appendChild(document.createTextNode(`Valid: ${plan.validity}`));
                metaBox.appendChild(valRow);
            }

            card.append(badges, vol, price, name, metaBox);

            if (plan.restrictions.length > 0) {
                const tagsWrap = document.createElement('div');
                tagsWrap.className = 'np-plan-tags';
                plan.restrictions.forEach((r) => {
                    const pill = document.createElement('span');
                    pill.className = 'np-restrict';
                    pill.textContent = r;
                    tagsWrap.appendChild(pill);
                });
                card.appendChild(tagsWrap);
            }

            const ctaWrap = document.createElement('div');
            ctaWrap.className = 'np-plan-cta';
            const buyBtn = document.createElement('button');
            buyBtn.type = 'button';
            buyBtn.className = 'np-btn np-btn--green np-btn--block np-btn--sm';
            buyBtn.textContent = 'Buy Now';
            buyBtn.addEventListener('click', () => openConfirmModal(plan));
            ctaWrap.appendChild(buyBtn);
            card.appendChild(ctaWrap);

            frag.appendChild(card);
        });
        grid.appendChild(frag);
    }

    async function fetchVariations(serviceID, token) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 16000);
        try {
            const res = await fetch(`/api/vtu/variations?serviceID=${encodeURIComponent(serviceID)}`, {
                headers: { 'Authorization': `Bearer ${token}` },
                signal: controller.signal
            });
            const data = await res.json();
            if (data && data.success && Array.isArray(data.variations)) return data.variations;
            throw new Error('No plans returned');
        } finally {
            clearTimeout(timer);
        }
    }

    function showLoading(netName) {
        document.getElementById('categoryWrap').hidden = true;
        document.getElementById('plansMeta').hidden = true;
        const grid = document.getElementById('plansGrid');
        grid.textContent = '';
        const card = document.createElement('div');
        card.className = 'np-state-card';
        card.innerHTML = '<i class="fas fa-spinner fa-spin" aria-hidden="true"></i>';
        const h3 = document.createElement('h3');
        h3.textContent = `Loading ${netName} plans...`;
        card.appendChild(h3);
        grid.appendChild(card);
    }

    function showError(netName) {
        document.getElementById('categoryWrap').hidden = true;
        document.getElementById('plansMeta').hidden = true;
        const grid = document.getElementById('plansGrid');
        grid.textContent = '';
        const card = document.createElement('div');
        card.className = 'np-state-card np-state-card--error';
        card.innerHTML = '<i class="fas fa-wifi" aria-hidden="true"></i>';
        const h3 = document.createElement('h3');
        h3.textContent = `Unable to load ${netName} plans`;
        const p = document.createElement('p');
        p.textContent = 'Check your connection and try again.';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'np-btn np-btn--primary np-btn--sm';
        btn.textContent = 'Try Again';
        btn.addEventListener('click', () => {
            delete plansCache[activeNetworkKey];
            loadPlans(activeNetworkKey);
        });
        card.append(h3, p, btn);
        grid.appendChild(card);
    }

    async function loadPlans(networkKey) {
        const net = NETWORKS[networkKey];
        const token = getAuthToken();
        if (!net || !token) return;

        if (plansCache[networkKey]) {
            loadedPlans = plansCache[networkKey].plans;
            partialWarnings = plansCache[networkKey].warnings;
            renderNetworkBanner();
            renderPriceOptions();
            renderCategories();
            renderPlansGrid();
            return;
        }

        const reqId = ++fetchCounter;
        showLoading(net.name);

        try {
            const results = await Promise.allSettled(
                net.sources.map((src) => fetchVariations(src.serviceID, token))
            );
            if (reqId !== fetchCounter) return;

            const parsed = [];
            const warnings = [];
            let idx = 0;

            results.forEach((result, i) => {
                const src = net.sources[i];
                if (result.status === 'fulfilled') {
                    result.value.forEach((raw) => {
                        if (!raw || !raw.variation_code) return;
                        if (toNumber(raw.variation_amount) <= 0) return;
                        parsed.push(parsePlan(raw, src, networkKey, idx++));
                    });
                } else {
                    warnings.push(`${src.label} temporarily unavailable`);
                }
            });

            if (parsed.length === 0 && warnings.length === net.sources.length) {
                showError(net.name);
                return;
            }

            if (networkKey === 'glo' && activeGloSource === 'best-value' && !parsed.some((p) => p.isBestValue)) {
                activeGloSource = 'all';
            }

            plansCache[networkKey] = { plans: parsed, warnings };
            loadedPlans = parsed;
            partialWarnings = warnings;

            renderNetworkBanner();
            renderPriceOptions();
            renderCategories();
            renderPlansGrid();
        } catch (_) {
            if (reqId !== fetchCounter) return;
            showError(net.name);
        }
    }

    function selectNetwork(networkKey, gloOverride) {
        if (!NETWORKS[networkKey]) return;
        activeNetworkKey = networkKey;
        activeCategory = 'all';
        activeGloSource = networkKey === 'glo' ? (gloOverride || 'all') : 'all';

        document.querySelectorAll('.np-net-card').forEach((card) => {
            const active = card.dataset.network === networkKey;
            card.classList.toggle('is-active', active);
            card.setAttribute('aria-selected', String(active));
        });

        document.querySelectorAll('[data-net-tab]').forEach((item) => {
            item.classList.toggle('is-active', item.dataset.netTab === networkKey);
        });

        renderNetworkBanner();
        loadPlans(networkKey);
    }

    /* ------------------------------------------------------------------
       Purchase Confirmation & Execution
       ------------------------------------------------------------------ */
    function checkPrefixMismatch() {
        const phone = document.getElementById('cfPhone').value.replace(/\D/g, '');
        const box = document.getElementById('cfPrefixWarning');
        const txt = document.getElementById('cfPrefixWarningText');
        if (!selectedPlan) { box.hidden = true; return; }

        const detected = detectNetwork(phone);
        if (detected && detected !== selectedPlan.networkKey) {
            txt.textContent = `This number looks like ${NETWORKS[detected].name}. Only continue if it is ported to ${NETWORKS[selectedPlan.networkKey].name}.`;
            box.hidden = false;
        } else {
            box.hidden = true;
        }
    }

    function openConfirmModal(plan) {
        selectedPlan = plan;
        const net = NETWORKS[plan.networkKey];

        document.getElementById('cfNetwork').textContent = plan.isBestValue
            ? `${net.name} · Best Value`
            : net.name;
        document.getElementById('cfPlan').textContent = plan.name;

        const valRow = document.getElementById('cfValidityRow');
        if (plan.validity) {
            valRow.hidden = false;
            document.getElementById('cfValidity').textContent = plan.validity;
        } else {
            valRow.hidden = true;
        }

        document.getElementById('cfBalance').textContent = walletBalance === null ? '—' : formatNairaExact(walletBalance);
        document.getElementById('cfAmount').textContent = formatNairaExact(plan.amount);
        document.getElementById('cfInsufficientAlert').hidden = walletBalance === null || walletBalance >= plan.amount;

        const quickVal = document.getElementById('quickPhone').value.replace(/\D/g, '');
        document.getElementById('cfPhone').value = quickVal;
        document.getElementById('cfPin').value = '';
        document.getElementById('cfPin').type = 'password';
        document.getElementById('cfPinEye').className = 'fas fa-eye';
        document.getElementById('cfFormError').hidden = true;
        checkPrefixMismatch();

        const overlay = document.getElementById('confirmModalOverlay');
        overlay.classList.add('is-open');
        overlay.setAttribute('aria-hidden', 'false');
        updateBodyLock();

        setTimeout(() => {
            document.getElementById(quickVal.length >= 10 ? 'cfPin' : 'cfPhone').focus();
        }, 40);
    }

    function closeConfirmModal() {
        if (isSubmitting) return;
        const overlay = document.getElementById('confirmModalOverlay');
        overlay.classList.remove('is-open');
        overlay.setAttribute('aria-hidden', 'true');
        selectedPlan = null;
        updateBodyLock();
    }

    function openResultModal(state, heading, message, rows) {
        const overlay = document.getElementById('resultModalOverlay');
        const iconWrap = document.getElementById('resultIcon');
        iconWrap.className = `np-result-icon np-result-icon--${state}`;
        iconWrap.innerHTML = state === 'success'
            ? '<i class="fas fa-check"></i>'
            : state === 'pending'
                ? '<i class="fas fa-clock"></i>'
                : '<i class="fas fa-xmark"></i>';

        document.getElementById('resultHeading').textContent = heading;
        document.getElementById('resultMessage').textContent = message;

        const summary = document.getElementById('resultSummary');
        summary.textContent = '';
        rows.forEach(([k, v]) => {
            const row = document.createElement('div');
            row.className = 'np-summary-row';
            const sp = document.createElement('span');
            sp.textContent = k;
            const st = document.createElement('strong');
            st.textContent = v;
            row.append(sp, st);
            summary.appendChild(row);
        });

        document.getElementById('resultPrimaryBtn').textContent = state === 'failed' ? 'Try Again' : 'Buy Again';
        overlay.classList.add('is-open');
        overlay.setAttribute('aria-hidden', 'false');
        updateBodyLock();
    }

    function closeResultModal() {
        const overlay = document.getElementById('resultModalOverlay');
        overlay.classList.remove('is-open');
        overlay.setAttribute('aria-hidden', 'true');
        updateBodyLock();
    }

    async function handlePurchase(e) {
        e.preventDefault();
        if (isSubmitting || !selectedPlan) return;

        const plan = selectedPlan;
        const phone = document.getElementById('cfPhone').value.replace(/\D/g, '');
        const pin = document.getElementById('cfPin').value.replace(/\D/g, '');
        const errBox = document.getElementById('cfFormError');
        const errTxt = document.getElementById('cfFormErrorText');

        if (phone.length < 10 || phone.length > 11) {
            errTxt.textContent = 'Enter a valid 10 or 11-digit phone number.';
            errBox.hidden = false;
            document.getElementById('cfPhone').focus();
            return;
        }
        if (pin.length !== 4) {
            errTxt.textContent = 'Enter your 4-digit security PIN.';
            errBox.hidden = false;
            document.getElementById('cfPin').focus();
            return;
        }

        const token = getAuthToken();
        if (!token) { window.location.href = '/index.html'; return; }

        errBox.hidden = true;
        isSubmitting = true;
        const submitBtn = document.getElementById('cfSubmitBtn');
        const cancelBtn = document.getElementById('cfCancelBtn');
        const closeBtn = document.getElementById('confirmModalClose');
        const origHtml = submitBtn.innerHTML;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        closeBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fas fa-spinner fa-spin" aria-hidden="true"></i> Processing...';

        document.getElementById('quickPhone').value = phone;

        const netName = NETWORKS[plan.networkKey].name;
        const rows = [
            ['Network', plan.isBestValue ? `${netName} · Best Value` : netName],
            ['Plan', plan.name],
            ['Phone', phone],
            ['Amount', formatNairaExact(plan.amount)]
        ];

        try {
            const res = await fetch('/api/vtu/data', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    phone,
                    network: plan.serviceID,
                    plan: plan.variation_code,
                    amount: plan.amount,
                    pin
                })
            });
            const data = await res.json();

            isSubmitting = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
            closeBtn.disabled = false;
            submitBtn.innerHTML = origHtml;
            closeConfirmModal();

            const status = String(data.status || (data.data && data.data.status) || '').toLowerCase();
            const msgLower = String(data.message || '').toLowerCase();
            const isPending = status === 'pending' || status === 'processing' || msgLower.includes('pending') || msgLower.includes('processing');

            if (data.success && !isPending) {
                rows.push(['Status', 'Successful']);
                if (data.reference) rows.push(['Reference', String(data.reference)]);
                openResultModal('success', 'Data Delivered', `${plan.name} was sent to ${phone}.`, rows);
                loadAccountData();
            } else if (isPending) {
                rows.push(['Status', 'Pending']);
                if (data.reference) rows.push(['Reference', String(data.reference)]);
                openResultModal('pending', 'Transaction Pending', 'Your order is processing. Do not retry — check History shortly.', rows);
                loadAccountData();
            } else {
                rows.push(['Status', 'Failed']);
                openResultModal('failed', 'Purchase Failed', sanitizeError(data.message), rows);
            }
        } catch (_) {
            isSubmitting = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
            closeBtn.disabled = false;
            submitBtn.innerHTML = origHtml;
            closeConfirmModal();

            rows.push(['Status', 'Pending Confirmation']);
            openResultModal('pending', 'Connection Interrupted', 'Please check your wallet balance and History before trying again.', rows);
            loadAccountData();
        }
    }

    /* ------------------------------------------------------------------
       Shell Controls & Socket
       ------------------------------------------------------------------ */
    function initShell() {
        const sidebar = document.getElementById('appSidebar');
        const backdrop = document.getElementById('sidebarBackdrop');
        const toggleBtn = document.getElementById('sidebarToggleBtn');
        const closeBtn = document.getElementById('sidebarCloseBtn');
        const profileBtn = document.getElementById('profileMenuBtn');
        const dropdown = document.getElementById('profileDropdown');

        function setSidebar(open) {
            sidebar.classList.toggle('is-open', open);
            backdrop.classList.toggle('is-open', open);
            backdrop.setAttribute('aria-hidden', String(!open));
            toggleBtn.setAttribute('aria-expanded', String(open));
            updateBodyLock();
        }

        function setDropdown(open) {
            profileBtn.setAttribute('aria-expanded', String(open));
            dropdown.classList.toggle('is-open', open);
            dropdown.setAttribute('aria-hidden', String(!open));
        }

        toggleBtn.addEventListener('click', () => {
            setDropdown(false);
            setSidebar(!sidebar.classList.contains('is-open'));
        });
        closeBtn.addEventListener('click', () => setSidebar(false));
        backdrop.addEventListener('click', () => setSidebar(false));

        document.querySelectorAll('[data-net-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                selectNetwork(btn.dataset.netTab, 'all');
                setSidebar(false);
            });
        });

        profileBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            setDropdown(!dropdown.classList.contains('is-open'));
        });
        dropdown.addEventListener('click', (e) => e.stopPropagation());
        document.addEventListener('click', () => setDropdown(false));

        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            setDropdown(false);
            setSidebar(false);
            closeNotifModal();
            closeConfirmModal();
            closeResultModal();
        });

        const mq = window.matchMedia('(min-width: 1100px)');
        const onChange = (e) => { if (e.matches) setSidebar(false); };
        if (mq.addEventListener) mq.addEventListener('change', onChange);
        else if (mq.addListener) mq.addListener(onChange);
    }

    function initSocket() {
        const token = getAuthToken();
        if (typeof window.io !== 'function' || !token) return;
        try {
            const socket = window.io(window.location.origin, { query: { token } });
            socket.on('wallet:update', (payload) => {
                if (payload && payload.balance !== undefined) {
                    walletBalance = toNumber(payload.balance);
                    updateBalanceUI();
                    const el = document.getElementById('walletBalance');
                    el.classList.add('is-updated');
                    setTimeout(() => el.classList.remove('is-updated'), 650);
                }
            });
            socket.on('notification', (payload) => {
                if (!payload) return;
                unreadNotifications.unshift({
                    _id: payload._id || 'live_' + Date.now(),
                    title: payload.title || '',
                    message: payload.message || payload.body || 'New notification.',
                    image: payload.image || payload.imageUrl || null,
                    isGlobal: Boolean(payload.isGlobal)
                });
                syncNotifBadges();
            });
        } catch (_) {}
    }

    /* ------------------------------------------------------------------
       Init
       ------------------------------------------------------------------ */
    document.addEventListener('DOMContentLoaded', () => {
        if (!getAuthToken()) { window.location.href = '/index.html'; return; }

        initShell();
        updateBalanceUI();
        loadAccountData();
        loadNotifications();
        initSocket();

        document.getElementById('balanceToggleBtn').addEventListener('click', () => {
            isBalanceHidden = !isBalanceHidden;
            localStorage.setItem('hide_balance', String(isBalanceHidden));
            updateBalanceUI();
        });

        document.getElementById('notifBellBtn').addEventListener('click', openNotifModal);
        document.getElementById('notifModalOverlay').addEventListener('click', (e) => {
            if (e.target.id === 'notifModalOverlay') closeNotifModal();
        });

        document.querySelectorAll('.np-net-card').forEach((card) => {
            card.addEventListener('click', () => selectNetwork(card.dataset.network, 'all'));
        });

        document.getElementById('gloBestValueBtn').addEventListener('click', () => {
            activeGloSource = activeGloSource === 'best-value' ? 'all' : 'best-value';
            activeCategory = 'all';
            renderNetworkBanner();
            renderPriceOptions();
            renderCategories();
            renderPlansGrid();
        });

        document.querySelectorAll('[data-glo-source]').forEach((tab) => {
            tab.addEventListener('click', () => {
                activeGloSource = tab.dataset.gloSource;
                activeCategory = 'all';
                renderNetworkBanner();
                renderPriceOptions();
                renderCategories();
                renderPlansGrid();
            });
        });

        const quickPhone = document.getElementById('quickPhone');
        const phoneNote = document.getElementById('quickPhoneStatus');
        quickPhone.addEventListener('input', () => {
            quickPhone.value = quickPhone.value.replace(/\D/g, '').slice(0, 11);
            const detected = detectNetwork(quickPhone.value);
            if (detected && detected !== activeNetworkKey) {
                const netName = NETWORKS[detected].name;
                selectNetwork(detected, 'all');
                phoneNote.textContent = `Detected ${netName} number — switched to ${netName} plans.`;
                phoneNote.classList.add('is-detected');
                showToast(`Detected ${netName} — switched plans`);
            } else if (detected) {
                phoneNote.textContent = `Detected ${NETWORKS[detected].name} number.`;
                phoneNote.classList.add('is-detected');
            } else {
                phoneNote.textContent = DEFAULT_PHONE_NOTE;
                phoneNote.classList.remove('is-detected');
            }
        });

        document.getElementById('planPriceFilter').addEventListener('change', (e) => {
            priceFilterMode = e.target.value;
            renderPlansGrid();
        });

        document.getElementById('purchaseForm').addEventListener('submit', handlePurchase);
        document.getElementById('confirmModalClose').addEventListener('click', closeConfirmModal);
        document.getElementById('cfCancelBtn').addEventListener('click', closeConfirmModal);
        document.getElementById('confirmModalOverlay').addEventListener('click', (e) => {
            if (e.target.id === 'confirmModalOverlay') closeConfirmModal();
        });
        document.getElementById('cfPhone').addEventListener('input', (e) => {
            e.target.value = e.target.value.replace(/\D/g, '').slice(0, 11);
            checkPrefixMismatch();
        });
        document.getElementById('cfPin').addEventListener('input', (e) => {
            e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
        });
        document.getElementById('cfPinToggle').addEventListener('click', () => {
            const pin = document.getElementById('cfPin');
            const eye = document.getElementById('cfPinEye');
            const show = pin.type === 'password';
            pin.type = show ? 'text' : 'password';
            eye.className = show ? 'fas fa-eye-slash' : 'fas fa-eye';
        });

        document.getElementById('resultModalClose').addEventListener('click', closeResultModal);
        document.getElementById('resultPrimaryBtn').addEventListener('click', closeResultModal);
        document.getElementById('resultModalOverlay').addEventListener('click', (e) => {
            if (e.target.id === 'resultModalOverlay') closeResultModal();
        });

        const params = new URLSearchParams(window.location.search);
        const rawNet = (params.get('network') || '').toLowerCase();
        const view = (params.get('view') || '').toLowerCase();

        let startNet = 'mtn';
        let startGlo = 'all';
        if (rawNet === 'glo' || rawNet === 'glo-data') {
            startNet = 'glo';
            if (view === 'best-value' || window.location.hash === '#best-value') startGlo = 'best-value';
        } else if (rawNet === 'glo-sme-data' || rawNet === 'best-value') {
            startNet = 'glo';
            startGlo = 'best-value';
        } else if (rawNet === 'airtel' || rawNet === 'airtel-data') {
            startNet = 'airtel';
        } else if (rawNet === '9mobile' || rawNet === 'etisalat-data') {
            startNet = '9mobile';
        }

        selectNetwork(startNet, startGlo);
    });
})();
