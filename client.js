/**
 * dsh-restart-button — Client half.
 *
 * One footer action in `sidebar.footer.action`. Its form follows the published footer-lane
 * capacity contract (constants copied from ds-harness-remote 0.6.6 `dist/client/footer-lane.js`,
 * MIT): at most two occupants keep a labelled 42px seat, three or more all render the 36x36 icon
 * target with the host's 12px radius and 2px inline margin.
 *
 * A click mints `crypto.randomUUID()`, reads the launch's control key from the Host route, and
 * POSTs the request. No confirmation dialog: the button enters its disabled "restarting" state,
 * which is the UI evidence that this real click happened. A visible inline notice reports failures
 * (the Host rejects without stopping the client when the session backup could not be taken).
 */
window.__ModuleLoader__.load({
  id: 'dsh-restart-button',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'restart-button';
    const SLOT = 'sidebar.footer.action';
    const SLOT_ID = 'restart-client';
    const STATUS_PATH = '/plugins/dsh-restart-button/status';
    const RESTART_PATH = '/plugins/dsh-restart-button/restart';

    /** Footer capacity contract (kept byte-compatible with the published constants). */
    const FOOTER_ICON_WIDTH = 36;
    const FOOTER_MAX_LABEL_BOX = 112;
    const FOOTER_COUNT_LIMIT = 2;
    const FOOTER_ROW_GAP = 4;
    const FOOTER_ROW_PADDING = 16;
    const FOOTER_LABEL_HEIGHT = 42;

    const dictionaries = {
      en: {
        label: 'Restart client',
        busy: 'Restarting client…',
        hint: 'Quit and relaunch the whole client; it opens on the default page.',
        failed: 'Restart did not start: {message}',
        noSession: 'No session is visible; refusing to restart without a backup target.',
        preparing: 'The restart service is still starting; try again in a few seconds.',
        noGuard: 'Restart service is not running.',
      },
      zh: {
        label: '重启客户端',
        busy: '正在重启客户端…',
        hint: '退出并重新启动整个客户端；重启后回到默认首页。',
        failed: '重启未开始：{message}',
        noSession: '当前没有可见会话，无法确定备份目标，已拒绝重启。',
        preparing: '重启服务还在准备中，请几秒后再试。',
        noGuard: '重启服务未运行。',
      },
      ja: { label: 'クライアントを再起動', busy: 'クライアントを再起動中…', hint: 'クライアント全体を再起動します。', failed: '再起動を開始できませんでした: {message}', noSession: 'セッションが見つからないため再起動しません。', preparing: '再起動サービスを準備中です。数秒後にもう一度お試しください。', noGuard: '再起動サービスが実行されていません。' },
      es: { label: 'Reiniciar el cliente', busy: 'Reiniciando el cliente…', hint: 'Reinicia todo el cliente.', failed: 'No se pudo reiniciar: {message}', noSession: 'No hay sesión visible.', preparing: 'El servicio de reinicio aún se está preparando; inténtalo de nuevo en unos segundos.', noGuard: 'El servicio de reinicio no está en ejecución.' },
      fr: { label: 'Redémarrer le client', busy: 'Redémarrage du client…', hint: 'Redémarre tout le client.', failed: 'Redémarrage impossible : {message}', noSession: 'Aucune session visible.', preparing: 'Le service de redémarrage se prépare ; réessayez dans quelques secondes.', noGuard: 'Le service de redémarrage n’est pas en cours d’exécution.' },
      de: { label: 'Client neu starten', busy: 'Client wird neu gestartet…', hint: 'Startet den gesamten Client neu.', failed: 'Neustart nicht gestartet: {message}', noSession: 'Keine Session sichtbar.', preparing: 'Der Neustartdienst wird noch vorbereitet; bitte in einigen Sekunden erneut versuchen.', noGuard: 'Der Neustartdienst läuft nicht.' },
      ru: { label: 'Перезапустить клиент', busy: 'Перезапуск клиента…', hint: 'Перезапускает весь клиент.', failed: 'Не удалось перезапустить: {message}', noSession: 'Нет видимой сессии.', preparing: 'Служба перезапуска ещё готовится; повторите попытку через несколько секунд.', noGuard: 'Служба перезапуска не запущена.' },
    };

    /** The host's own footer geometry, for the fallback when the locale table is unavailable. */
    const FALLBACK = dictionaries.en;

    const ICON_SVG = h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: 18,
        height: 18,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
      h('path', { key: 'arc', d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
      h('path', { key: 'head', d: 'M20 4v5h-5' }),
    );

    /** Resolve the effective form from stable inputs only (occupant count + row width). */
    function resolveForm(count, rowWidth, wide) {
      if (!wide) return 'icon';
      if (!Number.isFinite(rowWidth) || count <= 0) return 'icon';
      if (count > FOOTER_COUNT_LIMIT) return 'icon';
      const required = count * FOOTER_MAX_LABEL_BOX + (count - 1) * FOOTER_ROW_GAP + FOOTER_ROW_PADDING;
      return rowWidth >= required ? 'label' : 'icon';
    }

    /** Measure the host's footer flex row from the button: occupant count and content width. */
    function measureRow(node) {
      try {
        if (node === null || node.parentElement == null) return { count: 1, width: Number.NaN };
        let current = node;
        let row = null;
        while (current !== null && current.parentElement != null) {
          const parent = current.parentElement;
          const style = window.getComputedStyle(parent);
          if (style.display === 'contents') {
            current = parent;
            continue;
          }
          if (style.display !== 'flex' && style.display !== 'inline-flex') {
            if (parent.children.length === 1) {
              current = parent;
              continue;
            }
            return { count: 1, width: Number.NaN };
          }
          row = parent;
          break;
        }
        if (row === null) return { count: 1, width: Number.NaN };
        let count = 0;
        for (const child of Array.from(row.children)) {
          const style = window.getComputedStyle(child);
          if (style.display === 'contents') continue;
          if (style.position === 'fixed' || style.position === 'absolute') continue;
          const rect = child.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) count += 1;
        }
        return { count: Math.max(1, count), width: row.clientWidth };
      } catch {
        return { count: 1, width: Number.NaN };
      }
    }

    function Notice({ text, onDone }) {
      React.useEffect(() => {
        if (text === '') return undefined;
        const timer = setTimeout(onDone, 12000);
        return () => clearTimeout(timer);
      }, [text, onDone]);
      if (text === '') return null;
      return h(
        'div',
        {
          role: 'alert',
          style: {
            position: 'fixed',
            left: '50%',
            bottom: 24,
            transform: 'translateX(-50%)',
            zIndex: 2147483000,
            maxWidth: 'min(560px, calc(100vw - 48px))',
            padding: '10px 14px',
            borderRadius: 10,
            border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
            background: 'Canvas',
            color: 'CanvasText',
            font: 'inherit',
            fontSize: 13,
            lineHeight: 1.5,
            boxShadow: '0 8px 30px rgba(0,0,0,.28)',
            pointerEvents: 'none',
          },
        },
        text,
      );
    }

    function RestartButton(props) {
      const t = typeof props.t === 'function' ? props.t : (key, vars) => String(FALLBACK[key] ?? key).replace(/\{(\w+)\}/gu, (_, name) => String(vars?.[name] ?? ''));
      const wide = props.wide !== false;
      const [anchor, setAnchor] = React.useState(null);
      const [form, setForm] = React.useState('icon');
      const [busy, setBusy] = React.useState(false);
      const [notice, setNotice] = React.useState('');

      // The slot's standard binding provides the sessions hook; guard for older hosts.
      const useSessions = props.useSessions;
      const sessionId = typeof useSessions === 'function'
        ? useSessions((state) => {
            try {
              const entries = Object.values(state?.byId ?? {});
              const current = entries.find((session) => (session?.retainedBy?.mainView ?? 0) > 0);
              return current?.id;
            } catch {
              return undefined;
            }
          })
        : undefined;

      React.useEffect(() => {
        if (anchor === null) return undefined;
        let reported;
        let frame;
        const sync = () => {
          const facts = measureRow(anchor);
          const next = resolveForm(facts.count, facts.width, wide);
          if (next !== reported) {
            reported = next;
            setForm(next);
          }
        };
        const schedule = () => {
          if (frame !== undefined) return;
          frame = requestAnimationFrame(() => {
            frame = undefined;
            sync();
          });
        };
        sync();
        let resize;
        let mutation;
        function observe() {
          const row = anchor.parentElement;
          if (row === null) return;
          if (typeof ResizeObserver === 'function') {
            resize = new ResizeObserver(schedule);
            resize.observe(row);
            resize.observe(anchor);
          }
          if (typeof MutationObserver === 'function') {
            mutation = new MutationObserver(schedule);
            mutation.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
          }
        }
        observe();
        window.addEventListener('resize', schedule);
        return () => {
          window.removeEventListener('resize', schedule);
          if (frame !== undefined) cancelAnimationFrame(frame);
          resize?.disconnect();
          mutation?.disconnect();
        };
      }, [anchor, wide]);

      const fire = React.useCallback(async () => {
        if (busy) return;
        setBusy(true);
        setNotice('');
        try {
          const requestId = typeof crypto?.randomUUID === 'function'
            ? crypto.randomUUID()
            : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/gu, (c) => {
                const r = (Math.random() * 16) | 0;
                return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
              });
          const statusResponse = await fetch(STATUS_PATH, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!statusResponse.ok) throw new Error(`status ${statusResponse.status}`);
          const status = await statusResponse.json();
          if (status?.guardTokenPresent !== true) {
            if (status?.provisioning === true) throw new Error(t('preparing'));
            if (typeof status?.error === 'string' && status.error !== '') throw new Error(status.error);
            throw new Error(t('noGuard'));
          }
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error(t('noSession'));
          const triggerAt = new Date().toISOString();
          const response = await fetch(RESTART_PATH, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-restart-key': String(status.key ?? ''),
            },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify({ requestId, sessionId, triggerAt }),
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
          // Accepted: stay disabled until the guard stops this process. No dialog, no auto-jump.
        } catch (error) {
          setBusy(false);
          setNotice(t('failed', { message: error instanceof Error ? error.message : String(error) }));
        }
      }, [busy, sessionId, t]);

      const disabled = busy;
      const spoken = disabled ? t('busy') : t('label');
      const iconOnly = form === 'icon' || !wide;
      const common = {
        type: 'button',
        disabled,
        onClick: fire,
        title: disabled ? t('busy') : `${t('label')} — ${t('hint')}`,
        'aria-label': spoken,
        'data-restart-client': 'button',
        style: {
          boxSizing: 'border-box',
          flex: 'none',
          alignSelf: 'flex-start',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: iconOnly ? 0 : 8,
          height: iconOnly ? FOOTER_ICON_WIDTH : FOOTER_LABEL_HEIGHT,
          width: iconOnly ? FOOTER_ICON_WIDTH : undefined,
          maxWidth: iconOnly ? FOOTER_ICON_WIDTH : FOOTER_MAX_LABEL_BOX,
          margin: '0 2px',
          padding: 0,
          border: 0,
          borderRadius: 12,
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          fontSize: 13,
          lineHeight: 1.2,
          opacity: disabled ? 0.55 : 0.86,
          cursor: disabled ? 'progress' : 'pointer',
          transition: 'background-color .14s, opacity .14s',
        },
      };
      return h(React.Fragment, null, [
        h('style', { key: 'css' }, '[data-restart-client="button"]:not(:disabled):hover{background:color-mix(in srgb,currentColor 14%,transparent)}[data-restart-client="button"]:focus-visible{outline:2px solid var(--dsw-alias-label-action-primary,#0969da);outline-offset:2px}'),
        h('button', { key: 'button', ref: setAnchor, ...common }, iconOnly
          ? h('span', { key: 'icon', style: { display: 'inline-flex', opacity: busy ? 0.6 : 1 } }, ICON_SVG)
          : [h('span', { key: 'icon', style: { display: 'inline-flex' } }, ICON_SVG), h('span', { key: 'text', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, disabled ? t('busy') : t('label'))]),
        h(Notice, { key: 'notice', text: notice, onDone: () => setNotice('') }),
      ]);
    }

    function apply(ctx) {
      try {
        // A reloaded module generation would throw on a duplicate namespace; the first
        // registration stays effective, so a duplicate is harmless.
        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, dictionaries);
          } catch (error) {
            return () => {};
          }
        }, 'dsh-restart-button: copy');
      } catch {
        /* the fallback dictionary above keeps the control usable */
      }
      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        id: SLOT_ID,
        order: 80,
        locale: NS,
      }, RestartButton));
    }

    return { inject: ['slots', 'locale'], apply, name: 'dsh-restart-button-client' };
  },
});
