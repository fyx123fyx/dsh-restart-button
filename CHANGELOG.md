# Changelog

## 1.0.0 — 2026-12-17

- First public release.
- One-click **Restart client** action in the sidebar footer; no confirmation dialog.
- Self-provisioning restart kit (`restart-kit/`) with hidden loopback guard, per-user scheduled tasks and no administrator rights.
- Backs up the current session file before stopping anything; verifies the session tail and repairs a torn tail before relaunching.
- One bounded relaunch retry, then a circuit breaker with plugin quarantine and a safe-mode launch.
- Relaunch detection only trusts main-process candidates started after that relaunch attempt, so another already-running DSH Desktop instance is never mistaken for the new one.
- Same-origin Host route with a per-launch control key and a 64-hex guard token; loopback-only guard that refuses Origin and forwarded headers.
