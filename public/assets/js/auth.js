/* ==========================================================================
   NATERPAY — Authentication Module JavaScript
   Preserves existing backend endpoints:
     - POST /api/auth/login
     - POST /api/auth/verify-login-input
     - POST /api/auth/register
     - POST /api/auth/verify-otp
     - POST /api/auth/forgot-password
     - POST /api/auth/reset-password
   Preserves localStorage keys: naterpay_token, naterpay_profile
   ========================================================================== */

(function () {
    'use strict';

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    let pendingVerificationEmail = '';
    let loginVerifyTimer = null;

    function isValidPassword(val) {
        return {
            len: val.length >= 8 && val.length <= 16,
            case: /[A-Z]/.test(val) && /[a-z]/.test(val),
            num: /\d/.test(val),
            spec: /[\p{P}\p{S}]/u.test(val) || /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?~`]/.test(val)
        };
    }

    function allPasswordRulesPass(val) {
        const checks = isValidPassword(val);
        return Object.values(checks).every(Boolean);
    }

    function showAlert(type, message) {
        const alertEl = document.getElementById('authAlert');
        if (!alertEl) return;

        const iconMap = {
            error: 'fa-circle-exclamation',
            success: 'fa-circle-check',
            warning: 'fa-triangle-exclamation',
            info: 'fa-circle-info'
        };

        alertEl.className = `np-alert np-alert--${type}`;
        alertEl.textContent = '';

        const icon = document.createElement('i');
        icon.className = `fas ${iconMap[type] || iconMap.info}`;
        icon.setAttribute('aria-hidden', 'true');

        const span = document.createElement('span');
        span.textContent = message;

        alertEl.appendChild(icon);
        alertEl.appendChild(span);
        alertEl.hidden = false;
        alertEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function clearAlert() {
        const alertEl = document.getElementById('authAlert');
        if (alertEl) {
            alertEl.hidden = true;
            alertEl.textContent = '';
        }
    }

    function setButtonLoading(btn, isLoading, loadingLabel, defaultLabel) {
        if (!btn) return;
        btn.disabled = isLoading;
        btn.textContent = '';
        if (isLoading) {
            const spinner = document.createElement('span');
            spinner.className = 'np-spinner';
            spinner.setAttribute('aria-hidden', 'true');
            btn.appendChild(spinner);
            btn.appendChild(document.createTextNode(` ${loadingLabel}`));
        } else {
            btn.textContent = defaultLabel;
        }
    }

    function persistSession(data) {
        if (data.token) {
            localStorage.setItem('naterpay_token', data.token);
        }
        if (data.user) {
            localStorage.setItem('naterpay_profile', JSON.stringify(data.user));
        }

        // Preserve existing OneSignal user-ID linking when SDK is present on auth pages
        if (window.OneSignalDeferred) {
            window.OneSignalDeferred.push(function (OneSignal) {
                const exactUserId = (data.user && data.user._id) || data._id || data.userId;
                if (exactUserId && typeof OneSignal.login === 'function') {
                    OneSignal.login(exactUserId);
                }
            });
        }
    }

    function redirectToDashboard(data) {
        const target = (data && data.redirectUrl) ? data.redirectUrl : '/dashboard.html';
        setTimeout(() => {
            window.location.href = target;
        }, 900);
    }

    function initPasswordToggles() {
        document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
            const targetId = btn.getAttribute('data-toggle-password');
            const input = document.getElementById(targetId);
            if (!input) return;

            btn.addEventListener('click', () => {
                const showing = input.type === 'text';
                input.type = showing ? 'password' : 'text';
                btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
                btn.setAttribute('aria-pressed', String(!showing));
                const icon = btn.querySelector('i');
                if (icon) {
                    icon.classList.toggle('fa-eye', showing);
                    icon.classList.toggle('fa-eye-slash', !showing);
                }
            });
        });
    }

    function updatePasswordHints(val, hintsId) {
        const container = document.getElementById(hintsId);
        if (!container) return false;
        container.hidden = false;

        const checks = isValidPassword(val);
        const mapping = {
            crit_len: checks.len,
            crit_case: checks.case,
            crit_num: checks.num,
            crit_spec: checks.spec
        };

        Object.keys(mapping).forEach((id) => {
            const el = document.getElementById(id);
            if (!el) return;
            const ok = mapping[id];
            el.classList.toggle('is-valid', ok);
            const icon = el.querySelector('i');
            if (icon) {
                icon.className = ok ? 'fas fa-circle-check' : 'fas fa-circle';
            }
        });

        return Object.values(checks).every(Boolean);
    }

    function openOtpPanel(formToHideId, email, noteText) {
        pendingVerificationEmail = email;
        const mainForm = document.getElementById(formToHideId);
        const otpPanel = document.getElementById('otpPanel');
        const noteEl = document.getElementById('otpNoteText');
        const otpInput = document.getElementById('otpCode');

        if (mainForm) mainForm.hidden = true;
        if (otpPanel) otpPanel.hidden = false;
        if (noteEl && noteText) noteEl.textContent = noteText;
        if (otpInput) {
            otpInput.value = '';
            otpInput.focus();
        }
    }

    function closeOtpPanel(formToShowId) {
        const mainForm = document.getElementById(formToShowId);
        const otpPanel = document.getElementById('otpPanel');
        if (otpPanel) otpPanel.hidden = true;
        if (mainForm) mainForm.hidden = false;
    }

    /* ----------------------------------------------------------------------
       Shared OTP Verification Handler (/api/auth/verify-otp)
       ---------------------------------------------------------------------- */
    function initOtpForm(fallbackFormId, cancelMessage) {
        const otpForm = document.getElementById('otpForm');
        const cancelBtn = document.getElementById('btnOtpCancel');
        if (!otpForm) return;

        if (cancelBtn) {
            cancelBtn.addEventListener('click', () => {
                closeOtpPanel(fallbackFormId);
                if (cancelMessage) {
                    showAlert('info', cancelMessage);
                } else {
                    clearAlert();
                }
            });
        }

        otpForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            clearAlert();

            const otpInput = document.getElementById('otpCode');
            const submitBtn = document.getElementById('btnVerifyOtp');
            const otp = otpInput ? otpInput.value.trim() : '';

            if (!/^\d{6}$/.test(otp)) {
                showAlert('warning', 'Please enter the valid 6-digit verification code sent to your email.');
                if (otpInput) otpInput.focus();
                return;
            }

            try {
                setButtonLoading(submitBtn, true, 'Verifying...', 'Verify Account');
                const res = await fetch('/api/auth/verify-otp', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: pendingVerificationEmail, otp })
                });
                const data = await res.json();

                if (data.success) {
                    persistSession(data);
                    showAlert('success', 'Your email is verified. Redirecting to your dashboard...');
                    redirectToDashboard(data);
                } else {
                    showAlert('error', data.message || 'The verification code entered is invalid or expired.');
                }
            } catch (_) {
                showAlert('error', 'Unable to verify your code right now. Please check your connection and try again.');
            } finally {
                setButtonLoading(submitBtn, false, 'Verifying...', 'Verify Account');
            }
        });
    }

    /* ----------------------------------------------------------------------
       LOGIN PAGE (/login.html)
       ---------------------------------------------------------------------- */
    function initLoginPage() {
        const form = document.getElementById('loginForm');
        if (!form) return;

        const emailInput = document.getElementById('loginEmail');
        const passInput = document.getElementById('loginPass');
        const submitBtn = document.getElementById('btnLoginButton');

        initOtpForm('loginForm', 'Email verification is required before accessing your dashboard.');

        // Preserve optional live password match check with debounce to avoid request spam
        if (passInput && emailInput) {
            passInput.addEventListener('input', () => {
                const val = passInput.value;
                passInput.classList.remove('is-valid', 'is-invalid');
                clearTimeout(loginVerifyTimer);

                if (val.length === 0) return;

                const email = emailInput.value.trim();
                if (val.length >= 8 && emailRegex.test(email)) {
                    loginVerifyTimer = setTimeout(async () => {
                        try {
                            const res = await fetch('/api/auth/verify-login-input', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ email, password: val })
                            });
                            if (!res.ok) return;
                            const data = await res.json();
                            if (passInput.value === val) {
                                passInput.classList.toggle('is-valid', data.isValidPasswordMatch === true);
                            }
                        } catch (_) {
                            // Ignore transient errors during optional input hint check
                        }
                    }, 350);
                }
            });
        }

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            clearAlert();

            const email = emailInput.value.trim();
            const password = passInput.value;

            if (!emailRegex.test(email)) {
                showAlert('warning', 'Please enter a valid email address.');
                emailInput.focus();
                return;
            }
            if (!password) {
                showAlert('warning', 'Please enter your password.');
                passInput.focus();
                return;
            }

            try {
                setButtonLoading(submitBtn, true, 'Signing in...', 'Sign In');
                const res = await fetch('/api/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, password })
                });
                const data = await res.json();

                if (data.success) {
                    persistSession(data);
                    showAlert('success', data.message || 'Sign in successful. Redirecting to your dashboard...');
                    redirectToDashboard(data);
                } else if (data.requiresVerification) {
                    const targetEmail = data.email || email;
                    showAlert('warning', 'Please verify your email address before signing in.');
                    openOtpPanel(
                        'loginForm',
                        targetEmail,
                        `We sent a 6-digit verification code to ${targetEmail}. Enter it below to complete sign-in.`
                    );
                } else {
                    showAlert('error', data.message || 'Invalid email or password. Please try again.');
                }
            } catch (_) {
                showAlert('error', 'Unable to connect to the authentication server. Please try again.');
            } finally {
                setButtonLoading(submitBtn, false, 'Signing in...', 'Sign In');
            }
        });
    }

    /* ----------------------------------------------------------------------
       REGISTRATION PAGE (/register.html)
       ---------------------------------------------------------------------- */
    function initRegisterPage() {
        const form = document.getElementById('regForm');
        if (!form) return;

        const nameInput = document.getElementById('regName');
        const emailInput = document.getElementById('regEmail');
        const phoneInput = document.getElementById('regPhone');
        const passInput = document.getElementById('regPass');
        const refInput = document.getElementById('regRef');
        const termsCheck = document.getElementById('termsCheck');
        const submitBtn = document.getElementById('btnRegisterButton');

        // Pre-fill referral code if ?ref= query parameter is present
        const params = new URLSearchParams(window.location.search);
        if (params.has('ref') && refInput) {
            refInput.value = params.get('ref').trim();
        }

        if (passInput) {
            passInput.addEventListener('input', () => {
                updatePasswordHints(passInput.value, 'passHints');
            });
        }

        initOtpForm(
            'regForm',
            'Your account was created. Verify your email using the code sent to your inbox the next time you log in.'
        );

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            clearAlert();

            const name = nameInput.value.trim();
            const email = emailInput.value.trim();
            const phoneNumber = phoneInput.value.trim();
            const password = passInput.value;
            const referralCode = refInput ? refInput.value.trim() : '';

            if (!name) {
                showAlert('warning', 'Please enter your full name.');
                nameInput.focus();
                return;
            }
            if (!emailRegex.test(email)) {
                showAlert('warning', 'Please enter a valid email address.');
                emailInput.focus();
                return;
            }
            if (!phoneNumber) {
                showAlert('warning', 'Please enter your phone number.');
                phoneInput.focus();
                return;
            }
            if (!allPasswordRulesPass(password)) {
                updatePasswordHints(password, 'passHints');
                showAlert(
                    'warning',
                    'Your password must be 8–16 characters and include uppercase letters, lowercase letters, a number, and a symbol.'
                );
                passInput.focus();
                return;
            }
            if (termsCheck && !termsCheck.checked) {
                showAlert('warning', 'Please review and agree to the Terms & Privacy Policy before creating an account.');
                termsCheck.focus();
                return;
            }

            try {
                setButtonLoading(submitBtn, true, 'Creating account...', 'Create Account');
                const res = await fetch('/api/auth/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, email, phoneNumber, password, referralCode })
                });
                const data = await res.json();

                if (data.success) {
                    showAlert('success', 'Account created! Verify your email below to access your dashboard.');
                    openOtpPanel(
                        'regForm',
                        email,
                        `We sent a 6-digit verification code to ${email}. Enter it below to verify and activate your account.`
                    );
                } else {
                    showAlert('error', data.message || 'Unable to create your account. Please check your details and try again.');
                }
            } catch (_) {
                showAlert('error', 'Unable to connect to the registration server. Please try again.');
            } finally {
                setButtonLoading(submitBtn, false, 'Creating account...', 'Create Account');
            }
        });
    }

    /* ----------------------------------------------------------------------
       FORGOT PASSWORD PAGE (/forgot-password.html)
       ---------------------------------------------------------------------- */
    function initForgotPasswordPage() {
        const requestForm = document.getElementById('forgotForm');
        const resetForm = document.getElementById('resetForm');
        if (!requestForm || !resetForm) return;

        const emailInput = document.getElementById('forgotEmail');
        const sendBtn = document.getElementById('btnForgotButton');
        const otpInput = document.getElementById('resetOtp');
        const newPassInput = document.getElementById('resetPass');
        const resetBtn = document.getElementById('btnResetButton');
        const backBtn = document.getElementById('btnResetBack');

        let recoveryEmail = '';

        if (newPassInput) {
            newPassInput.addEventListener('input', () => {
                updatePasswordHints(newPassInput.value, 'resetPassHints');
            });
        }

        if (backBtn) {
            backBtn.addEventListener('click', () => {
                resetForm.hidden = true;
                requestForm.hidden = false;
                clearAlert();
            });
        }

        requestForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            clearAlert();

            const email = emailInput.value.trim();
            if (!emailRegex.test(email)) {
                showAlert('warning', 'Please enter the valid email address linked to your account.');
                emailInput.focus();
                return;
            }

            try {
                setButtonLoading(sendBtn, true, 'Sending code...', 'Send Reset Code');
                const res = await fetch('/api/auth/forgot-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email })
                });
                const data = await res.json();

                if (data.success) {
                    recoveryEmail = email;
                    showAlert('success', data.message || `If ${email} is registered, a 6-digit reset code has been sent.`);
                    requestForm.hidden = true;
                    resetForm.hidden = false;
                    if (otpInput) otpInput.focus();
                } else {
                    showAlert('error', data.message || 'Unable to send reset code. Please check your email and try again.');
                }
            } catch (_) {
                showAlert('error', 'Unable to connect to the server. Please try again.');
            } finally {
                setButtonLoading(sendBtn, false, 'Sending code...', 'Send Reset Code');
            }
        });

        resetForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            clearAlert();

            const email = recoveryEmail || emailInput.value.trim();
            const otp = otpInput.value.trim();
            const newPassword = newPassInput.value;

            if (!/^\d{6}$/.test(otp)) {
                showAlert('warning', 'Please enter the 6-digit reset code sent to your email.');
                otpInput.focus();
                return;
            }
            if (!newPassword) {
                showAlert('warning', 'Please create a new password.');
                newPassInput.focus();
                return;
            }

            try {
                setButtonLoading(resetBtn, true, 'Updating password...', 'Update Password');
                const res = await fetch('/api/auth/reset-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, otp, newPassword })
                });
                const data = await res.json();

                if (data.success) {
                    showAlert('success', data.message || 'Password updated successfully. Redirecting to sign in...');
                    resetForm.hidden = true;
                    setTimeout(() => {
                        window.location.href = '/login.html';
                    }, 1500);
                } else {
                    showAlert('error', data.message || 'Unable to reset your password. Please verify the code and try again.');
                }
            } catch (_) {
                showAlert('error', 'Unable to connect to the server. Please try again.');
            } finally {
                setButtonLoading(resetBtn, false, 'Updating password...', 'Update Password');
            }
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        initPasswordToggles();
        initLoginPage();
        initRegisterPage();
        initForgotPasswordPage();
    });
})();
