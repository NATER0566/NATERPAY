/* ==========================================================================
   NATERPAY — Customer Dashboard Logic
   Preserves real API integrations, Socket.IO, notifications, KYC, receipts,
   and OneSignal user linking with safe DOM rendering (no unsafe innerHTML).
   ========================================================================== */

(function () {
    'use strict';

    const platformCommissionRates = {
        airtime: 0.03,
        data: 0.03,
        cable: 0.015,
        electricity: 0.015,
        betting: 0.01,
        insurance: 0.015,
        sms: 0.01,
        education: 0
    };

    const SWAL_DEFAULTS = {
        background: '#FFFFFF',
        color: '#0A1628',
        confirmButtonColor: '#082B61',
        cancelButtonColor: '#64748B'
    };

    let socketConnection = null;
    let unreadNotifications = [];
    let isBalanceHidden = localStorage.getItem('hide_balance') === 'true';
    let rawBalanceNumber = 0;

    /**
     * Safely parse numeric values including MongoDB Decimal128 objects.
     */
    function toNumber(val) {
        if (val && typeof val === 'object' && '$numberDecimal' in val) {
            const parsed = Number(val.$numberDecimal);
            return Number.isFinite(parsed) ? parsed : 0;
        }
        const parsed = Number(val);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    /**
     * Format Naira currency reliably.
     */
    function formatCurrency(val) {
        return '₦' + toNumber(val).toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        });
    }

    /**
     * Validate image/navigation URLs so only http:, https:, or safe relative paths pass.
     */
    function isSafeUrl(raw) {
        if (window.NaterPayUI && typeof window.NaterPayUI.isSafeUrl === 'function') {
            return window.NaterPayUI.isSafeUrl(raw);
        }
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

    function getAuthToken() {
        return localStorage.getItem('naterpay_token');
    }

    function getDismissedStorageKey(authToken) {
        return `dismissed_notifs_${authToken.substring(0, 20)}`;
    }

    function getFirstName(fullName) {
        if (!fullName || typeof fullName !== 'string') return 'Customer';
        const first = fullName.trim().split(/\s+/)[0];
        return first || 'Customer';
    }

    function getInitial(fullName) {
        const first = getFirstName(fullName);
        return first.charAt(0).toUpperCase() || 'N';
    }

    function formatTxType(type) {
        if (!type || typeof type !== 'string') return 'Transaction';
        return type.replace(/_/g, ' ').trim();
    }

    function getTxVisual(type, isCredit) {
        const key = String(type || '').toLowerCase();
        if (isCredit || key.includes('fund') || key.includes('deposit')) {
            return { icon: 'fa-wallet', tint: 'np-tint-green' };
        }
        if (key.includes('data')) return { icon: 'fa-wifi', tint: 'np-tint-blue' };
        if (key.includes('airtime')) return { icon: 'fa-mobile-screen-button', tint: 'np-tint-navy' };
        if (key.includes('electric') || key.includes('power')) return { icon: 'fa-bolt', tint: 'np-tint-amber' };
        if (key.includes('cable') || key.includes('tv')) return { icon: 'fa-tv', tint: 'np-tint-green' };
        if (key.includes('exam') || key.includes('edu')) return { icon: 'fa-graduation-cap', tint: 'np-tint-blue' };
        if (key.includes('withdraw')) return { icon: 'fa-building-columns', tint: 'np-tint-slate' };
        return { icon: 'fa-arrow-right-arrow-left', tint: 'np-tint-slate' };
    }

    function getStatusMeta(rawStatus) {
        const status = String(rawStatus || 'pending').toLowerCase();
        if (status === 'success' || status === 'successful' || status === 'completed') {
            return { label: status, modifier: 'np-status-badge--success', icon: 'fa-circle-check', color: '#067647' };
        }
        if (status === 'pending' || status === 'processing') {
            return { label: status, modifier: 'np-status-badge--pending', icon: 'fa-clock', color: '#B54708' };
        }
        return { label: status, modifier: 'np-status-badge--failed', icon: 'fa-circle-xmark', color: '#B42318' };
    }

    function showAlert(options) {
        if (typeof window.Swal === 'undefined') return Promise.resolve({});
        return window.Swal.fire(Object.assign({}, SWAL_DEFAULTS, options));
    }

    /* ======================================================================
       Balance Hide / Show Control
       ====================================================================== */
    function updateBalanceDisplay() {
        const balanceEl = document.getElementById('walletBalance');
        const toggleBtn = document.getElementById('balanceToggleBtn');
        const eyeIcon = document.getElementById('eyeIcon');
        const toggleText = document.getElementById('toggleText');
        if (!balanceEl) return;

        if (isBalanceHidden) {
            balanceEl.textContent = '••••••';
            if (eyeIcon) {
                eyeIcon.classList.remove('fa-eye');
                eyeIcon.classList.add('fa-eye-slash');
            }
            if (toggleText) toggleText.textContent = 'Show';
            if (toggleBtn) toggleBtn.setAttribute('aria-label', 'Show wallet balance');
        } else {
            balanceEl.textContent = formatCurrency(rawBalanceNumber);
            if (eyeIcon) {
                eyeIcon.classList.remove('fa-eye-slash');
                eyeIcon.classList.add('fa-eye');
            }
            if (toggleText) toggleText.textContent = 'Hide';
            if (toggleBtn) toggleBtn.setAttribute('aria-label', 'Hide wallet balance');
        }
    }

    function toggleBalance() {
        isBalanceHidden = !isBalanceHidden;
        localStorage.setItem('hide_balance', String(isBalanceHidden));
        updateBalanceDisplay();
    }

    /* ======================================================================
       Accessible Sidebar Drawer & Profile Dropdown
       ====================================================================== */
    function initNavigationControls() {
        const sidebar = document.getElementById('dashboardSidebar');
        const backdrop = document.getElementById('dashboardBackdrop');
        const toggleBtn = document.getElementById('dashboardSidebarToggle');
        const closeBtn = document.getElementById('dashboardSidebarClose');
        const profileBtn = document.getElementById('profileMenuBtn');
        const profileDropdown = document.getElementById('profileDropdown');

        function setSidebarOpen(isOpen, restoreFocus = false) {
            if (!sidebar || !backdrop || !toggleBtn) return;

            if (!isOpen && document.activeElement && sidebar.contains(document.activeElement) && restoreFocus) {
                toggleBtn.focus({ preventScroll: true });
            }

            sidebar.classList.toggle('is-open', isOpen);
            backdrop.classList.toggle('is-open', isOpen);
            backdrop.setAttribute('aria-hidden', String(!isOpen));
            toggleBtn.setAttribute('aria-expanded', String(isOpen));
            toggleBtn.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
            document.documentElement.classList.toggle('nav-locked', isOpen);
            document.body.classList.toggle('nav-locked', isOpen);

            if (isOpen && closeBtn) {
                setTimeout(() => closeBtn.focus({ preventScroll: true }), 40);
            }
        }

        function setDropdownOpen(isOpen) {
            if (!profileBtn || !profileDropdown) return;
            profileBtn.setAttribute('aria-expanded', String(isOpen));
            profileDropdown.classList.toggle('is-open', isOpen);
            profileDropdown.setAttribute('aria-hidden', String(!isOpen));
        }

        if (toggleBtn) {
            toggleBtn.addEventListener('click', () => {
                setDropdownOpen(false);
                const open = toggleBtn.getAttribute('aria-expanded') === 'true';
                setSidebarOpen(!open, open);
            });
        }

        if (closeBtn) {
            closeBtn.addEventListener('click', () => setSidebarOpen(false, true));
        }

        if (backdrop) {
            backdrop.addEventListener('click', () => setSidebarOpen(false, true));
        }

        if (sidebar) {
            sidebar.querySelectorAll('a, button.np-sidebar__link').forEach((item) => {
                item.addEventListener('click', () => {
                    if (window.innerWidth < 1100) {
                        setSidebarOpen(false);
                    }
                });
            });
        }

        if (profileBtn && profileDropdown) {
            profileBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                const open = profileBtn.getAttribute('aria-expanded') === 'true';
                setDropdownOpen(!open);
            });

            profileDropdown.addEventListener('click', (event) => {
                event.stopPropagation();
            });
        }

        document.addEventListener('click', () => setDropdownOpen(false));

        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            if (profileDropdown && profileDropdown.classList.contains('is-open')) {
                setDropdownOpen(false);
                if (profileBtn) profileBtn.focus();
            }
            if (sidebar && sidebar.classList.contains('is-open')) {
                setSidebarOpen(false, true);
            }
            const notifOverlay = document.getElementById('opayNotifCard');
            if (notifOverlay && notifOverlay.classList.contains('is-open')) {
                closeNotificationCard();
            }
        });

        const desktopMq = window.matchMedia('(min-width: 1100px)');
        const onResize = (e) => {
            if (e.matches && sidebar && sidebar.classList.contains('is-open')) {
                setSidebarOpen(false);
            }
        };
        if (desktopMq.addEventListener) {
            desktopMq.addEventListener('change', onResize);
        } else if (desktopMq.addListener) {
            desktopMq.addListener(onResize);
        }
    }

    /* ======================================================================
       Safe Receipt Builder & Sharing (html2canvas)
       ====================================================================== */
    function buildReceiptRow(label, value, valueStyle) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;align-items:flex-start;gap:14px;padding:10px 0;border-bottom:1px solid #E2E8F0;';

        const keyEl = document.createElement('span');
        keyEl.style.cssText = 'color:#4A5D7A;font-size:13px;font-weight:600;flex-shrink:0;';
        keyEl.textContent = label;

        const valEl = document.createElement('span');
        valEl.style.cssText = 'color:#0A1628;font-size:13px;font-weight:700;text-align:right;word-break:break-word;' + (valueStyle || '');
        valEl.textContent = value;

        row.appendChild(keyEl);
        row.appendChild(valEl);
        return row;
    }

    function buildReceiptElement(tx, displayAmount, rawDate) {
        const statusMeta = getStatusMeta(tx.status);
        const formattedDate = new Date(rawDate).toLocaleString('en-NG');
        const feeAmount = toNumber(tx.fee);

        const outer = document.createElement('div');
        outer.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;background:#F7FAFC;padding:16px;font-family:Inter,system-ui,sans-serif;color:#0A1628;';

        const card = document.createElement('div');
        card.style.cssText = 'background:#FFFFFF;border:1px solid #DCE4EE;border-radius:16px;overflow:hidden;';

        const header = document.createElement('div');
        header.style.cssText = 'background:#082B61;padding:22px 20px;text-align:center;color:#FFFFFF;';

        const brand = document.createElement('div');
        brand.style.cssText = 'font-family:"Plus Jakarta Sans",Inter,sans-serif;font-size:24px;font-weight:800;letter-spacing:-0.02em;';
        const brandPart1 = document.createTextNode('NATER');
        const brandPart2 = document.createElement('span');
        brandPart2.style.color = '#36D87B';
        brandPart2.textContent = 'PAY';
        brand.appendChild(brandPart1);
        brand.appendChild(brandPart2);

        const sub = document.createElement('div');
        sub.style.cssText = 'margin-top:4px;font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:rgba(247,250,252,0.8);';
        sub.textContent = 'Transaction Receipt';

        header.appendChild(brand);
        header.appendChild(sub);

        const amountBox = document.createElement('div');
        amountBox.style.cssText = 'padding:18px 20px;text-align:center;background:#F0F9F4;border-bottom:1px solid #DCE4EE;';

        const amtLabel = document.createElement('div');
        amtLabel.style.cssText = 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#0B7538;';
        amtLabel.textContent = tx.isCredit ? 'Amount Received' : 'Total Amount';

        const amtValue = document.createElement('div');
        amtValue.style.cssText = 'margin-top:4px;font-family:"Plus Jakarta Sans",Inter,sans-serif;font-size:28px;font-weight:800;color:#082B61;';
        amtValue.textContent = formatCurrency(displayAmount);

        amountBox.appendChild(amtLabel);
        amountBox.appendChild(amtValue);

        const body = document.createElement('div');
        body.style.cssText = 'padding:8px 20px 14px;';
        body.appendChild(buildReceiptRow('Service', formatTxType(tx.type).toUpperCase()));
        body.appendChild(buildReceiptRow('Description', tx.description || 'Transaction record'));
        if (!tx.isCredit && feeAmount > 0) {
            body.appendChild(buildReceiptRow('Fee', formatCurrency(feeAmount)));
        }
        body.appendChild(buildReceiptRow('Status', statusMeta.label.toUpperCase(), `color:${statusMeta.color};`));
        body.appendChild(buildReceiptRow('Date & Time', formattedDate));
        if (tx.reference) {
            body.appendChild(buildReceiptRow('Reference', String(tx.reference)));
        }

        const footer = document.createElement('div');
        footer.style.cssText = 'padding:14px 20px;background:#F7FAFC;border-top:1px dashed #C3D0E0;text-align:center;font-size:11px;font-weight:700;color:#4A5D7A;letter-spacing:0.04em;';
        footer.textContent = 'SECURED BY NATERPAY INFRASTRUCTURE';

        card.appendChild(header);
        card.appendChild(amountBox);
        card.appendChild(body);
        card.appendChild(footer);
        outer.appendChild(card);

        return outer;
    }

    function triggerDownload(dataUrl) {
        const link = document.createElement('a');
        link.download = 'naterpay-receipt.png';
        link.href = dataUrl;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    }

    async function shareReceipt(tx, displayAmount, rawDate) {
        if (typeof window.html2canvas === 'undefined') {
            showAlert({
                icon: 'error',
                title: 'Receipt Unavailable',
                text: 'Receipt generator could not load. Please check your connection and retry.'
            });
            return;
        }

        showAlert({
            title: 'Generating Receipt...',
            text: 'Preparing your transaction receipt image.',
            allowOutsideClick: false,
            showConfirmButton: false,
            didOpen: () => window.Swal && window.Swal.showLoading()
        });

        const container = buildReceiptElement(tx, displayAmount, rawDate);
        document.body.appendChild(container);

        try {
            await new Promise((resolve) => setTimeout(resolve, 120));
            const canvas = await window.html2canvas(container.firstChild, {
                backgroundColor: '#FFFFFF',
                scale: 2,
                useCORS: true,
                logging: false
            });
            const dataUrl = canvas.toDataURL('image/png');

            const result = await showAlert({
                title: 'Transaction Receipt',
                imageUrl: dataUrl,
                imageWidth: 310,
                imageAlt: 'NATERPAY Transaction Receipt',
                showCancelButton: true,
                confirmButtonText: 'Share Receipt',
                cancelButtonText: 'Download',
                confirmButtonColor: '#13B85B',
                cancelButtonColor: '#082B61',
                customClass: {
                    confirmButton: 'np-btn np-btn--green',
                    cancelButton: 'np-btn np-btn--primary'
                }
            });

            if (result.isConfirmed) {
                try {
                    const res = await fetch(dataUrl);
                    const blob = await res.blob();
                    const file = new File([blob], 'naterpay-receipt.png', { type: 'image/png' });

                    if (navigator.share && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
                        await navigator.share({ title: 'NATERPAY Receipt', files: [file] });
                    } else {
                        triggerDownload(dataUrl);
                        showAlert({
                            icon: 'success',
                            title: 'Receipt Downloaded',
                            text: 'Saved to your device (direct image sharing is not supported on this browser).'
                        });
                    }
                } catch (shareErr) {
                    if (shareErr && shareErr.name !== 'AbortError') {
                        triggerDownload(dataUrl);
                    }
                }
            } else if (result.dismiss === (window.Swal && window.Swal.DismissReason.cancel)) {
                triggerDownload(dataUrl);
            }
        } catch (_) {
            showAlert({
                icon: 'error',
                title: 'Generation Failed',
                text: 'Could not generate the receipt image right now. Please try again.'
            });
        } finally {
            if (document.body.contains(container)) {
                document.body.removeChild(container);
            }
        }
    }

    /* ======================================================================
       Payment Return & Pending Verification
       ====================================================================== */
    async function verifyReturnedPayment(reference) {
        const authToken = getAuthToken();
        if (!authToken || !reference) return;

        showAlert({
            title: 'Verifying Payment...',
            text: 'Please wait while we confirm your transaction status.',
            allowOutsideClick: false,
            showConfirmButton: false,
            didOpen: () => window.Swal && window.Swal.showLoading()
        });

        try {
            const res = await fetch('/api/wallet/verify', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${authToken}`
                },
                body: JSON.stringify({ reference })
            });
            const data = await res.json();

            window.history.replaceState({}, document.title, window.location.pathname);

            if (data.success) {
                showAlert({
                    icon: 'success',
                    title: 'Payment Successful',
                    text: 'Your wallet balance has been updated.',
                    confirmButtonColor: '#13B85B'
                });
                syncDashboardData();
            } else {
                showAlert({
                    icon: 'error',
                    title: 'Payment Failed',
                    text: data.message || 'Transaction was abandoned or could not be verified.',
                    confirmButtonColor: '#B42318'
                });
            }
        } catch (_) {
            showAlert({
                icon: 'warning',
                title: 'Pending Sync',
                text: 'Could not verify instantly. Your wallet will update once confirmation completes.'
            });
        }
    }

    async function checkPendingFunding() {
        const pendingRef = localStorage.getItem('pending_funding_ref');
        if (!pendingRef) return;

        const authToken = getAuthToken();
        if (!authToken) return;

        showAlert({
            title: 'Verifying Payment...',
            text: 'Checking your pending wallet funding reference.',
            allowOutsideClick: false,
            showConfirmButton: false,
            didOpen: () => window.Swal && window.Swal.showLoading()
        });

        try {
            const res = await fetch('/api/wallet/verify', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${authToken}`
                },
                body: JSON.stringify({ reference: pendingRef })
            });
            const data = await res.json();
            localStorage.removeItem('pending_funding_ref');

            if (data.success) {
                showAlert({
                    icon: 'success',
                    title: 'Wallet Funded',
                    text: 'Your balance has been updated.',
                    confirmButtonColor: '#13B85B'
                }).then(() => syncDashboardData());
            } else if (data.message === 'Wallet already credited') {
                syncDashboardData();
                if (window.Swal) window.Swal.close();
            } else {
                showAlert({
                    icon: 'error',
                    title: 'Verification Failed',
                    text: data.message || 'Unable to verify this funding reference.',
                    confirmButtonColor: '#B42318'
                });
            }
        } catch (_) {
            localStorage.removeItem('pending_funding_ref');
            showAlert({
                icon: 'error',
                title: 'Network Error',
                text: 'Could not connect to verify your funding status right now.',
                confirmButtonColor: '#B42318'
            });
        }
    }

    /* ======================================================================
       Notifications (Safe DOM Rendering + Existing Read/Dismiss Endpoints)
       ====================================================================== */
    async function loadNotifications() {
        const authToken = getAuthToken();
        if (!authToken) return;

        try {
            const res = await fetch('/api/notifications', {
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
            const data = await res.json();

            if (data && data.success && Array.isArray(data.notifications)) {
                const dismissedRaw = localStorage.getItem(getDismissedStorageKey(authToken));
                let dismissedArray = [];
                if (dismissedRaw) {
                    try {
                        const parsed = JSON.parse(dismissedRaw);
                        if (Array.isArray(parsed)) dismissedArray = parsed;
                    } catch (_) {}
                }

                const dbUnread = data.notifications.filter((n) => !n.isRead && !dismissedArray.includes(n._id));

                dbUnread.forEach((dbN) => {
                    if (!unreadNotifications.some((n) => n._id === dbN._id)) {
                        unreadNotifications.push({
                            _id: dbN._id,
                            title: dbN.title || dbN.subject || '',
                            message: dbN.message || dbN.body || '',
                            image: dbN.image || dbN.imageUrl || dbN.icon || (dbN.metadata && dbN.metadata.image) || null,
                            isRead: false,
                            isGlobal: Boolean(dbN.isGlobal)
                        });
                    }
                });

                updateNotificationUI(true);
            }
        } catch (_) {
            // Preserve silent failure when notification history cannot be reached
        }
    }

    function syncNotificationBadges() {
        const count = unreadNotifications.length;
        document.querySelectorAll('[data-notif-badge]').forEach((badge) => {
            if (count > 0) {
                badge.textContent = count > 99 ? '99+' : String(count);
                badge.hidden = false;
            } else {
                badge.hidden = true;
            }
        });
    }

    function updateNotificationUI(autoShow) {
        syncNotificationBadges();
        const notifCard = document.getElementById('opayNotifCard');
        if (!notifCard) return;

        if (unreadNotifications.length > 0) {
            if (autoShow && !notifCard.classList.contains('is-open')) {
                showNextNotification();
            }
        } else {
            closeNotificationCard();
        }
    }

    function openNotificationsModal() {
        if (unreadNotifications.length > 0) {
            showNextNotification();
        } else {
            showAlert({
                icon: 'info',
                title: 'No Unread Notifications',
                text: 'You are all caught up with your NATERPAY alerts.'
            });
        }
    }

    function closeNotificationCard() {
        const cardContainer = document.getElementById('opayNotifCard');
        if (!cardContainer) return;
        cardContainer.classList.remove('is-open');
        cardContainer.setAttribute('aria-hidden', 'true');
    }

    function showNextNotification() {
        if (unreadNotifications.length === 0) {
            closeNotificationCard();
            return;
        }

        const notif = unreadNotifications[0];
        const cardContainer = document.getElementById('opayNotifCard');
        if (!cardContainer) return;

        cardContainer.textContent = '';

        const wrapper = document.createElement('div');
        wrapper.className = 'np-notif-wrapper';

        const modal = document.createElement('div');
        modal.className = 'np-notif-card';

        const head = document.createElement('div');
        head.className = 'np-notif-head';

        const brand = document.createElement('div');
        brand.className = 'np-notif-head__brand';
        const brandIcon = document.createElement('i');
        brandIcon.className = 'fas fa-bullhorn';
        brandIcon.setAttribute('aria-hidden', 'true');
        const brandLabel = document.createElement('span');
        brandLabel.textContent = 'NATERPAY Announcement';
        brand.appendChild(brandIcon);
        brand.appendChild(brandLabel);

        const scope = document.createElement('span');
        scope.className = notif.isGlobal
            ? 'np-notif-scope np-notif-scope--global'
            : 'np-notif-scope np-notif-scope--personal';
        scope.textContent = notif.isGlobal ? 'Global' : 'Personal';

        head.appendChild(brand);
        head.appendChild(scope);

        const body = document.createElement('div');
        const hasSafeImage = notif.image && isSafeUrl(notif.image);

        if (hasSafeImage) {
            body.className = 'np-notif-body np-notif-body--image';
            if (notif.title) {
                const titleEl = document.createElement('h3');
                titleEl.className = 'np-notif-title';
                titleEl.textContent = notif.title;
                body.appendChild(titleEl);
            }
            const imgWrap = document.createElement('div');
            imgWrap.className = 'np-notif-img-wrap';
            const img = document.createElement('img');
            img.src = notif.image.trim();
            img.alt = notif.title || 'Announcement image';
            img.className = 'np-notif-img';
            imgWrap.appendChild(img);
            body.appendChild(imgWrap);
        } else {
            body.className = 'np-notif-body';
            const iconWrap = document.createElement('div');
            iconWrap.className = 'np-notif-icon';
            const icon = document.createElement('i');
            icon.className = 'fas fa-envelope-open-text';
            icon.setAttribute('aria-hidden', 'true');
            iconWrap.appendChild(icon);
            body.appendChild(iconWrap);

            if (notif.title) {
                const titleEl = document.createElement('h3');
                titleEl.className = 'np-notif-title';
                titleEl.textContent = notif.title;
                body.appendChild(titleEl);
            }
            if (notif.message) {
                const msgEl = document.createElement('p');
                msgEl.className = 'np-notif-message';
                msgEl.textContent = notif.message;
                body.appendChild(msgEl);
            }
        }

        const actions = document.createElement('div');
        actions.className = 'np-notif-actions';
        const ackBtn = document.createElement('button');
        ackBtn.type = 'button';
        ackBtn.className = 'np-btn np-btn--primary np-btn--block';
        ackBtn.textContent = 'Acknowledge & Close';
        ackBtn.addEventListener('click', () => markReadAndNext(notif._id));
        actions.appendChild(ackBtn);

        modal.appendChild(head);
        modal.appendChild(body);
        modal.appendChild(actions);

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'np-notif-dismiss';
        dismissBtn.setAttribute('aria-label', 'Dismiss announcement');
        const closeIcon = document.createElement('i');
        closeIcon.className = 'fas fa-xmark';
        closeIcon.setAttribute('aria-hidden', 'true');
        dismissBtn.appendChild(closeIcon);
        dismissBtn.addEventListener('click', closeNotificationCard);

        wrapper.appendChild(modal);
        wrapper.appendChild(dismissBtn);
        cardContainer.appendChild(wrapper);

        cardContainer.classList.add('is-open');
        cardContainer.setAttribute('aria-hidden', 'false');
        setTimeout(() => ackBtn.focus({ preventScroll: true }), 40);
    }

    async function markReadAndNext(id) {
        const authToken = getAuthToken();
        closeNotificationCard();

        const notifToMark = unreadNotifications.find((n) => n._id === id);

        if (notifToMark && authToken) {
            if (notifToMark.isGlobal) {
                const storageKey = getDismissedStorageKey(authToken);
                let dismissedArray = [];
                try {
                    const existing = localStorage.getItem(storageKey);
                    if (existing) {
                        const parsed = JSON.parse(existing);
                        if (Array.isArray(parsed)) dismissedArray = parsed;
                    }
                } catch (_) {}

                if (!dismissedArray.includes(id)) {
                    dismissedArray.push(id);
                    localStorage.setItem(storageKey, JSON.stringify(dismissedArray));
                }
            } else if (id && !String(id).startsWith('live_')) {
                fetch(`/api/notifications/${encodeURIComponent(id)}/read`, {
                    method: 'PUT',
                    headers: { 'Authorization': `Bearer ${authToken}` }
                }).catch(() => {});
            }
        }

        unreadNotifications = unreadNotifications.filter((n) => n._id !== id);
        setTimeout(() => updateNotificationUI(true), 280);
    }

    /* ======================================================================
       UI Update Helpers (Status Pills, Role Promo Card, Recent Transactions)
       ====================================================================== */
    function updateKycBadges(kycData) {
        const badges = document.querySelectorAll('[data-kyc-badge]');
        if (!badges.length) return;

        let text = 'Unverified';
        let modifier = 'np-pill--danger';

        if (kycData && kycData.success && kycData.kyc) {
            const level = Number(kycData.kyc.currentLevel || 0);
            const status = String(kycData.kyc.status || '').toLowerCase();

            if (level === 0 || !status) {
                text = 'Unverified';
                modifier = 'np-pill--danger';
            } else if (status === 'under_review' || status === 'pending') {
                text = 'KYC Pending';
                modifier = 'np-pill--warning';
            } else if (status === 'rejected') {
                text = 'KYC Rejected';
                modifier = 'np-pill--danger';
            } else if (status === 'approved') {
                if (level === 1) {
                    text = 'Tier 1 · Active';
                    modifier = 'np-pill--solid-green';
                } else if (level === 2) {
                    text = 'Tier 2 · Active';
                    modifier = 'np-pill--info';
                } else if (level === 3) {
                    text = 'Max Tier · Pro';
                    modifier = 'np-pill--tier';
                }
            }
        } else {
            return;
        }

        badges.forEach((el) => {
            el.className = `np-pill np-pill--clickable ${modifier}`;
            el.textContent = text;
        });
    }

    function updateTierAndPromo(userRole) {
        const tierBadges = document.querySelectorAll('[data-tier-badge]');
        const promoEyebrow = document.getElementById('promoEyebrow');
        const promoTitle = document.getElementById('promoTitle');
        const promoDesc = document.getElementById('promoDesc');
        const promoBtn = document.getElementById('promoBtn');

        if (userRole === 'admin' || userRole === 'superadmin' || userRole === 'vip') {
            const label = userRole === 'superadmin'
                ? 'Root Admin'
                : userRole === 'admin'
                    ? 'System Admin'
                    : 'VIP Partner';

            tierBadges.forEach((el) => {
                el.hidden = false;
                el.className = 'np-pill np-pill--tier-vip';
                el.textContent = '';
                const icon = document.createElement('i');
                icon.className = 'fas fa-crown';
                icon.setAttribute('aria-hidden', 'true');
                el.appendChild(icon);
                el.appendChild(document.createTextNode(' ' + label));
            });

            if (promoEyebrow) promoEyebrow.textContent = 'Account Discounts';
            if (promoTitle) promoTitle.textContent = 'Enjoy Discounts on Eligible Transactions';
            if (promoDesc) promoDesc.textContent = 'Your tier unlocks eligible redeemable discounts across supported NATERPAY services.';
            if (promoBtn) {
                promoBtn.href = 'cashback.html';
                promoBtn.textContent = '';
                promoBtn.appendChild(document.createTextNode('View Discounts '));
                const arrow = document.createElement('i');
                arrow.className = 'fas fa-arrow-right';
                arrow.setAttribute('aria-hidden', 'true');
                promoBtn.appendChild(arrow);
            }
        } else if (userRole === 'reseller' || userRole === 'agent') {
            tierBadges.forEach((el) => {
                el.hidden = false;
                el.className = 'np-pill np-pill--tier';
                el.textContent = '';
                const icon = document.createElement('i');
                icon.className = 'fas fa-medal';
                icon.setAttribute('aria-hidden', 'true');
                el.appendChild(icon);
                el.appendChild(document.createTextNode(' Verified Reseller'));
            });

            if (promoEyebrow) promoEyebrow.textContent = 'Tier Upgrade';
            if (promoTitle) promoTitle.textContent = 'Upgrade to VIP Partner';
            if (promoDesc) promoDesc.textContent = 'Unlock higher redeemable service discounts and developer API access.';
            if (promoBtn) {
                promoBtn.href = 'reseller.html';
                promoBtn.textContent = '';
                promoBtn.appendChild(document.createTextNode('Become VIP '));
                const arrow = document.createElement('i');
                arrow.className = 'fas fa-arrow-right';
                arrow.setAttribute('aria-hidden', 'true');
                promoBtn.appendChild(arrow);
            }
        } else {
            tierBadges.forEach((el) => {
                el.hidden = true;
            });

            if (promoEyebrow) promoEyebrow.textContent = 'Reseller Opportunity';
            if (promoTitle) promoTitle.textContent = 'Unlock Lower Service Pricing';
            if (promoDesc) promoDesc.textContent = 'Upgrade to Sub-Agent for discounted data and everyday digital service rates.';
            if (promoBtn) {
                promoBtn.href = 'reseller.html';
                promoBtn.textContent = '';
                promoBtn.appendChild(document.createTextNode('Upgrade Now '));
                const arrow = document.createElement('i');
                arrow.className = 'fas fa-arrow-right';
                arrow.setAttribute('aria-hidden', 'true');
                promoBtn.appendChild(arrow);
            }
        }
    }

    function updateSecurityPills(isSecured) {
        document.querySelectorAll('[data-security-pill]').forEach((el) => {
            el.textContent = '';
            const icon = document.createElement('i');
            const label = document.createElement('span');

            if (isSecured !== false) {
                el.className = 'np-pill np-pill--success';
                icon.className = 'fas fa-shield-halved';
                label.textContent = 'Vault Secured';
            } else {
                el.className = 'np-pill np-pill--danger';
                icon.className = 'fas fa-triangle-exclamation';
                label.textContent = 'Security Alert';
            }

            icon.setAttribute('aria-hidden', 'true');
            el.appendChild(icon);
            el.appendChild(label);
        });
    }

    function renderTransactions(transactions) {
        const tbody = document.getElementById('txBody');
        if (!tbody) return;
        tbody.textContent = '';

        if (!Array.isArray(transactions) || transactions.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'np-tx-state';
            const icon = document.createElement('i');
            icon.className = 'fas fa-receipt';
            icon.setAttribute('aria-hidden', 'true');
            const msg = document.createElement('span');
            msg.textContent = 'No recent transactions yet.';
            empty.appendChild(icon);
            empty.appendChild(msg);
            tbody.appendChild(empty);
            return;
        }

        const fragment = document.createDocumentFragment();

        transactions.forEach((tx) => {
            const rawDate = tx.createdAt || tx.date || new Date().toISOString();
            const parsedDate = new Date(rawDate);
            const dateString = Number.isNaN(parsedDate.getTime())
                ? '—'
                : `${parsedDate.toLocaleDateString('en-NG')} ${parsedDate.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })}`;

            const isCredit = Boolean(tx.isCredit);
            const baseAmount = toNumber(tx.amount);
            const feeAmount = toNumber(tx.fee);
            const totalDeducted = tx.totalDeduction !== undefined
                ? toNumber(tx.totalDeduction)
                : baseAmount + feeAmount;
            const displayAmount = isCredit ? baseAmount : totalDeducted;

            const visual = getTxVisual(tx.type, isCredit);
            const statusMeta = getStatusMeta(tx.status);

            const row = document.createElement('div');
            row.className = 'np-tx-row';

            // Column 1: Type
            const typeCell = document.createElement('div');
            typeCell.className = 'np-tx-type';
            const typeIconWrap = document.createElement('span');
            typeIconWrap.className = `np-tx-type__icon ${visual.tint}`;
            typeIconWrap.setAttribute('aria-hidden', 'true');
            const typeIcon = document.createElement('i');
            typeIcon.className = `fas ${visual.icon}`;
            typeIconWrap.appendChild(typeIcon);
            const typeLabel = document.createElement('span');
            typeLabel.className = 'np-tx-type__label';
            typeLabel.textContent = formatTxType(tx.type);
            typeCell.appendChild(typeIconWrap);
            typeCell.appendChild(typeLabel);

            // Column 2: Description (+ Fee pill when applicable)
            const descCell = document.createElement('div');
            descCell.className = 'np-tx-desc';
            const descText = document.createElement('div');
            descText.textContent = tx.description || 'Transaction record';
            descCell.appendChild(descText);
            if (!isCredit && feeAmount > 0) {
                const feeBadge = document.createElement('span');
                feeBadge.className = 'np-tx-fee';
                feeBadge.textContent = `Fee: ${formatCurrency(feeAmount)}`;
                descCell.appendChild(feeBadge);
            }

            // Column 3: Date & Time
            const dateCell = document.createElement('div');
            dateCell.className = 'np-tx-date';
            dateCell.textContent = dateString;

            // Column 4: Amount
            const amtCell = document.createElement('div');
            amtCell.className = `np-tx-amount ${isCredit ? 'np-tx-amount--credit' : 'np-tx-amount--debit'}`;
            amtCell.textContent = `${isCredit ? '+' : '-'}${formatCurrency(displayAmount)}`;

            // Column 5: Status
            const statusWrap = document.createElement('div');
            statusWrap.className = 'np-tx-status-wrap';
            const statusPill = document.createElement('span');
            statusPill.className = `np-status-badge ${statusMeta.modifier}`;
            const statusIcon = document.createElement('i');
            statusIcon.className = `fas ${statusMeta.icon}`;
            statusIcon.setAttribute('aria-hidden', 'true');
            statusPill.appendChild(statusIcon);
            statusPill.appendChild(document.createTextNode(' ' + statusMeta.label));
            statusWrap.appendChild(statusPill);

            // Column 6: View / Receipt Action
            const actionWrap = document.createElement('div');
            actionWrap.className = 'np-tx-action-wrap';
            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'np-tx-view-btn';
            viewBtn.title = 'View or share receipt';
            viewBtn.textContent = 'View';
            viewBtn.addEventListener('click', () => shareReceipt(tx, displayAmount, rawDate));
            actionWrap.appendChild(viewBtn);

            row.appendChild(typeCell);
            row.appendChild(descCell);
            row.appendChild(dateCell);
            row.appendChild(amtCell);
            row.appendChild(statusWrap);
            row.appendChild(actionWrap);
            fragment.appendChild(row);
        });

        tbody.appendChild(fragment);
    }

    /* ======================================================================
       Main Dashboard API Sync
       ====================================================================== */
    async function syncDashboardData() {
        const authToken = getAuthToken();
        if (!authToken) {
            window.location.href = '/index.html';
            return;
        }

        // Trigger pending wallet reconciliation without blocking dashboard load on error
        try {
            await fetch('/api/wallet/check-pending', {
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
        } catch (_) {}

        try {
            const res = await fetch('/api/user/dashboard-data', {
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
            const data = await res.json();

            if (!data || !data.success) {
                throw new Error('Unable to load dashboard data');
            }

            // Preserve OneSignal user linking unchanged
            if (window.OneSignalDeferred) {
                window.OneSignalDeferred.push(function (OneSignal) {
                    const exactUserId = data.userId || (data.user && data.user._id) || data._id;
                    if (exactUserId) {
                        OneSignal.login(String(exactUserId));
                    }
                });
            }

            const fullName = data.userFullName || 'NATERPAY Customer';
            const firstName = getFirstName(fullName);
            const initial = getInitial(fullName);

            document.querySelectorAll('[data-user-first-name]').forEach((el) => {
                el.textContent = firstName;
            });
            document.querySelectorAll('[data-user-full-name]').forEach((el) => {
                el.textContent = fullName;
            });
            document.querySelectorAll('[data-user-initial]').forEach((el) => {
                el.textContent = initial;
            });

            const userRole = String(data.userRole || 'user').toLowerCase();
            const roleMultiplier = (userRole === 'vip' || userRole === 'admin' || userRole === 'superadmin')
                ? 0.35
                : (userRole === 'reseller' || userRole === 'agent')
                    ? 0.20
                    : 0.05;

            updateTierAndPromo(userRole);
            updateSecurityPills(data.isSecured);

            // Admin-only menu visibility
            const isAdmin = userRole === 'admin' || userRole === 'superadmin';
            const adminMenuWrapper = document.getElementById('adminMenuWrapper');
            const adminSidebarLink = document.getElementById('adminSidebarLink');
            if (adminMenuWrapper) adminMenuWrapper.hidden = !isAdmin;
            if (adminSidebarLink) adminSidebarLink.hidden = !isAdmin;

            // Wallet Balance
            rawBalanceNumber = toNumber(data.balance);
            updateBalanceDisplay();

            // Account Statistics
            const statTrans = document.getElementById('statTrans');
            const statSpent = document.getElementById('statSpent');
            const statRefs = document.getElementById('statRefs');
            const statBonus = document.getElementById('statBonus');

            if (statTrans) statTrans.textContent = toNumber(data.totalLogs).toLocaleString('en-NG');
            if (statSpent) statSpent.textContent = formatCurrency(data.totalSpent);
            if (statRefs) statRefs.textContent = toNumber(data.referralCount).toLocaleString('en-NG');

            // Preserve existing Total Earnings calculation (referral bonus + VTU discounts + historical task rewards)
            const vtuTypes = Object.keys(platformCommissionRates);
            let totalDiscountsEarned = 0;
            let totalTaskRewards = 0;

            if (Array.isArray(data.recentTransactions)) {
                data.recentTransactions.forEach((tx) => {
                    const payableAmount = toNumber(tx.amount);
                    if (vtuTypes.includes(tx.type) && tx.status === 'success') {
                        const baseRate = platformCommissionRates[tx.type] || 0;
                        if (baseRate > 0) {
                            const originalAmount = payableAmount / (1 - (baseRate * roleMultiplier));
                            const discountEarned = originalAmount - payableAmount;
                            if (discountEarned > 0.01) {
                                totalDiscountsEarned += discountEarned;
                            }
                        }
                    }
                    if (tx.type === 'task_reward' && tx.status === 'success') {
                        totalTaskRewards += payableAmount;
                    }
                });
            }

            const safeRefBonus = toNumber(data.referralBonus);
            const grandTotalEarnings = safeRefBonus + totalDiscountsEarned + totalTaskRewards;
            if (statBonus) statBonus.textContent = formatCurrency(grandTotalEarnings);

            // Recent Transactions
            renderTransactions(data.recentTransactions || []);

            // KYC status fetch (separate call preserved)
            try {
                const kycRes = await fetch('/api/kyc', {
                    headers: { 'Authorization': `Bearer ${authToken}` }
                });
                const kycData = await kycRes.json();
                updateKycBadges(kycData);
            } catch (_) {
                // Keep previous badge text silently if KYC endpoint is temporarily unreachable
            }
        } catch (_) {
            const tbody = document.getElementById('txBody');
            if (tbody) {
                tbody.textContent = '';
                const errState = document.createElement('div');
                errState.className = 'np-tx-state';
                errState.textContent = 'Could not load recent transactions right now. Please refresh to retry.';
                tbody.appendChild(errState);
            }
        }
    }

    /* ======================================================================
       Socket.IO Real-Time Updates
       ====================================================================== */
    function initRealtimeSocket() {
        if (typeof window.io !== 'function') return;
        const authToken = getAuthToken();
        if (!authToken) return;

        try {
            socketConnection = window.io(window.location.origin, {
                query: { token: authToken }
            });

            socketConnection.on('wallet:update', (payload) => {
                if (payload && payload.balance !== undefined) {
                    const balanceEl = document.getElementById('walletBalance');
                    rawBalanceNumber = toNumber(payload.balance);
                    updateBalanceDisplay();
                    if (balanceEl) {
                        balanceEl.classList.add('is-updated');
                        setTimeout(() => balanceEl.classList.remove('is-updated'), 650);
                    }
                }
            });

            socketConnection.on('dashboard:refresh', () => {
                syncDashboardData();
            });

            socketConnection.on('notification', (payload) => {
                if (!payload) return;
                const liveNotif = {
                    _id: payload._id || 'live_' + Date.now(),
                    title: payload.title || '',
                    message: payload.message || payload.body || 'You have a new message.',
                    image: payload.image || payload.imageUrl || null,
                    isRead: false,
                    isGlobal: Boolean(payload.isGlobal)
                };
                unreadNotifications.unshift(liveNotif);
                updateNotificationUI(true);
            });
        } catch (_) {
            // Silently proceed without live updates if socket transport fails
        }
    }

    /* ======================================================================
       Initialization
       ====================================================================== */
    document.addEventListener('DOMContentLoaded', () => {
        if (!getAuthToken()) {
            window.location.href = '/index.html';
            return;
        }

        updateBalanceDisplay();
        initNavigationControls();

        const balanceToggleBtn = document.getElementById('balanceToggleBtn');
        if (balanceToggleBtn) {
            balanceToggleBtn.addEventListener('click', toggleBalance);
        }

        ['notifBellBtn', 'notifSidebarBtn', 'notifServiceBtn'].forEach((id) => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', openNotificationsModal);
        });

        const notifOverlay = document.getElementById('opayNotifCard');
        if (notifOverlay) {
            notifOverlay.addEventListener('click', (event) => {
                if (event.target === notifOverlay) {
                    closeNotificationCard();
                }
            });
        }

        syncDashboardData();
        checkPendingFunding();
        loadNotifications();
        initRealtimeSocket();

        const urlParams = new URLSearchParams(window.location.search);
        const paymentReference = urlParams.get('reference') || urlParams.get('trxref');
        if (paymentReference) {
            verifyReturnedPayment(paymentReference);
        }
    });
})();
