(function (window) {
	'use strict';

	const FIREBASE_API_KEY = 'AIzaSyDUuCN2b35yTVPuXHAqCv0Bc2p_KhtfbAI';
	const DB_URL = 'https://cascadia-96a35-default-rtdb.europe-west1.firebasedatabase.app';
	const FIXED_AUTH_EMAIL = 'noi@cascadia.local';
	const SIGN_IN_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + FIREBASE_API_KEY;
	const REFRESH_TOKEN_URL = 'https://securetoken.googleapis.com/v1/token?key=' + FIREBASE_API_KEY;

	let idToken = null;
	let refreshToken = null;
	let tokenExpiresAt = 0;

	let pollIntervalId = null;
	let isPolling = false;
	let isPushing = false;
	let lastRenderedUpdatedAt = null;
	let onSyncStatusCallback = null;

	function emitSyncStatus(status, message) {
		if (typeof onSyncStatusCallback === 'function') {
			onSyncStatusCallback(status, message);
		}
	}

	async function signInWithPassword(password) {
		if (!password || typeof password !== 'string') {
			return { ok: false, error: 'Inserisci la password.' };
		}

		try {
			const response = await fetch(SIGN_IN_URL, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					email: FIXED_AUTH_EMAIL,
					password: password,
					returnSecureToken: true
				})
			});

			const data = await response.json();

			if (!response.ok || !data.idToken) {
				const code = data && data.error && data.error.message ? data.error.message : 'AUTH_ERROR';
				let friendlyMessage = 'Password non corretta. Riprova.';
				if (code === 'TOO_MANY_ATTEMPTS_TRY_LATER') {
					friendlyMessage = 'Troppi tentativi falliti. Riprova tra qualche minuto.';
				} else if (code === 'USER_DISABLED') {
					friendlyMessage = 'Account disabilitato.';
				}
				return { ok: false, error: friendlyMessage, code: code };
			}

			idToken = data.idToken;
			refreshToken = data.refreshToken || null;
			const expiresInSec = parseInt(data.expiresIn, 10) || 3600;
			tokenExpiresAt = Date.now() + expiresInSec * 1000;

			return { ok: true };
		} catch (err) {
			return { ok: false, error: 'Errore di rete durante il login. Controlla la connessione.' };
		}
	}

	async function refreshIdTokenIfNeeded() {
		if (!idToken) {
			throw new Error('Utente non autenticato.');
		}
		if (refreshToken && tokenExpiresAt > 0 && Date.now() > tokenExpiresAt - 120000) {
			try {
				const response = await fetch(REFRESH_TOKEN_URL, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/x-www-form-urlencoded'
					},
					body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(refreshToken)
				});
				const data = await response.json();
				if (response.ok && data.id_token) {
					idToken = data.id_token;
					refreshToken = data.refresh_token || refreshToken;
					const expiresInSec = parseInt(data.expires_in, 10) || 3600;
					tokenExpiresAt = Date.now() + expiresInSec * 1000;
				}
			} catch (err) {
				// Keep existing token until it actually expires
			}
		}
	}

	function getPartitaUrl() {
		return DB_URL + '/partita.json?auth=' + encodeURIComponent(idToken);
	}

	async function pullGameState() {
		await refreshIdTokenIfNeeded();

		const response = await fetch(getPartitaUrl(), {
			method: 'GET',
			cache: 'no-store'
		});

		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				throw new Error('AUTH_EXPIRED');
			}
			throw new Error('Errore nel recupero dello stato (' + response.status + ')');
		}

		const data = await response.json();
		return data; // null if node does not exist yet
	}

	async function pushGameState(state) {
		await refreshIdTokenIfNeeded();

		isPushing = true;
		emitSyncStatus('syncing', 'Salvataggio in corso...');

		try {
			const payload = Object.assign({}, state, {
				updatedAt: Date.now()
			});

			const response = await fetch(getPartitaUrl(), {
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json'
				},
				body: JSON.stringify(payload)
			});

			if (!response.ok) {
				if (response.status === 401 || response.status === 403) {
					throw new Error('AUTH_EXPIRED');
				}
				throw new Error('Errore nel salvataggio dello stato (' + response.status + ')');
			}

			const saved = await response.json();
			lastRenderedUpdatedAt = payload.updatedAt;
			emitSyncStatus('synced', 'Sincronizzato');
			return saved || payload;
		} catch (err) {
			emitSyncStatus('error', 'Errore di sincronizzazione');
			throw err;
		} finally {
			isPushing = false;
		}
	}

	function startPolling(onRemoteUpdate, intervalMs) {
		stopPolling();
		const delay = typeof intervalMs === 'number' && intervalMs >= 1000 ? intervalMs : 2500;

		pollIntervalId = window.setInterval(async function () {
			if (!idToken || isPolling || isPushing) {
				return;
			}
			isPolling = true;
			try {
				const remoteState = await pullGameState();
				emitSyncStatus('synced', 'Sincronizzato');

				if (remoteState && typeof remoteState.updatedAt === 'number') {
					if (remoteState.updatedAt !== lastRenderedUpdatedAt) {
						lastRenderedUpdatedAt = remoteState.updatedAt;
						if (typeof onRemoteUpdate === 'function') {
							onRemoteUpdate(remoteState);
						}
					}
				} else if (remoteState === null && lastRenderedUpdatedAt !== null) {
					lastRenderedUpdatedAt = null;
					if (typeof onRemoteUpdate === 'function') {
						onRemoteUpdate(null);
					}
				}
			} catch (err) {
				if (err && err.message === 'AUTH_EXPIRED') {
					stopPolling();
					emitSyncStatus('auth_expired', 'Sessione scaduta');
				} else {
					emitSyncStatus('offline', 'Riconnessione...');
				}
			} finally {
				isPolling = false;
			}
		}, delay);
	}

	function stopPolling() {
		if (pollIntervalId !== null) {
			window.clearInterval(pollIntervalId);
			pollIntervalId = null;
		}
		isPolling = false;
	}

	function setLastRenderedUpdatedAt(ts) {
		lastRenderedUpdatedAt = ts;
	}

	function getLastRenderedUpdatedAt() {
		return lastRenderedUpdatedAt;
	}

	function setSyncStatusListener(cb) {
		onSyncStatusCallback = cb;
	}

	function isAuthenticated() {
		return Boolean(idToken);
	}

	function clearAuth() {
		stopPolling();
		idToken = null;
		refreshToken = null;
		tokenExpiresAt = 0;
		lastRenderedUpdatedAt = null;
	}

	window.CascadiaSync = {
		signInWithPassword: signInWithPassword,
		pullGameState: pullGameState,
		pushGameState: pushGameState,
		startPolling: startPolling,
		stopPolling: stopPolling,
		setLastRenderedUpdatedAt: setLastRenderedUpdatedAt,
		getLastRenderedUpdatedAt: getLastRenderedUpdatedAt,
		setSyncStatusListener: setSyncStatusListener,
		isAuthenticated: isAuthenticated,
		clearAuth: clearAuth
	};
})(window);
