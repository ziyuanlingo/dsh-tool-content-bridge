window.__ModuleLoader__.load({
    id: 'dsh-tool-content-bridge',
    factory: (require) => {
        const React = require('react');
        const LOCK_STYLE_ATTR = 'data-tool-content-bridge-resize-lock';
        const LOCK_STATE_KEY = '__dshToolContentBridgeResizeLock';
        const PANEL_ID = 'dsh-tool-content-bridge';

        const FRAME_STYLE = {
            width: '100%',
            height: '100%',
            flex: '1 1 auto',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            border: 0,
        };

        const IFRAME_STYLE = {
            width: '100%',
            height: '100%',
            flex: '1 1 auto',
            minHeight: 0,
            border: 0,
            display: 'block',
        };

        function lockState() {
            const host = window;
            const existing = host[LOCK_STATE_KEY];
            if (existing && typeof existing === 'object' && existing.owners instanceof Set)
                return existing;
            const created = { owners: new Set(), style: null };
            host[LOCK_STATE_KEY] = created;
            return created;
        }

        function applyResizeLock() {
            const state = lockState();
            let style = document.querySelector('style[' + LOCK_STYLE_ATTR + ']');
            if (!style) {
                style = document.createElement('style');
                style.setAttribute(LOCK_STYLE_ATTR, '');
                document.head.appendChild(style);
            }
            style.textContent = '[data-conversation-content]:has([data-tool-content-bridge-frame-host]) > [data-width-handle]{display:none!important}';
            state.style = style;
        }

        function releaseResizeLock(token) {
            const state = lockState();
            state.owners.delete(token);
            if (state.owners.size > 0)
                return;
            if (state.style && state.style.isConnected !== false)
                state.style.remove();
            state.style = null;
        }

        function useDshResizeLock() {
            React.useEffect(() => {
                const token = {};
                lockState().owners.add(token);
                applyResizeLock();
                return () => releaseResizeLock(token);
            }, []);
        }

        function buildSrc(sessionId, viewKind) {
            const params = new URLSearchParams();
            if (sessionId)
                params.set('sessionId', sessionId);
            params.set('view', viewKind);
            const qs = params.toString();
            return '/tool-content-bridge' + (qs ? '?' + qs : '');
        }

        function BridgeEmbed({ sessionId = '', viewKind = 'main' }) {
            useDshResizeLock();
            const src = buildSrc(sessionId, viewKind);
            return React.createElement(
                'div',
                { style: FRAME_STYLE, 'data-tool-content-bridge-frame-host': '' },
                React.createElement('iframe', {
                    title: 'PG 专属工具桥接与配额管家工作台',
                    src,
                    style: IFRAME_STYLE,
                })
            );
        }

        const ConversationTabView = (props) => {
            const sessionId = props.sessionId ?? props.injected?.sessionId ?? '';
            return React.createElement(BridgeEmbed, { sessionId, viewKind: 'conversation' });
        };

        const MainSidebarPanel = (props) => {
            const currentSessionId = typeof props.useSessions === 'function'
                ? props.useSessions(state => Object.values(state.byId ?? {}).find(s => (s.retainedBy?.mainView ?? 0) > 0)?.id ?? state.current)
                : undefined;
            const sessionId = props.sessionId ?? props.injected?.sessionId ?? currentSessionId ?? '';
            return React.createElement(BridgeEmbed, { sessionId, viewKind: 'main' });
        };

        const BridgeIcon = ({ size = 18 }) => React.createElement(
            'svg',
            {
                width: size,
                height: size,
                viewBox: '0 0 24 24',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.8,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                'aria-hidden': true,
            },
            React.createElement('path', { d: 'M12 3l7 3.5v5.2c0 4.6-3 8.4-7 9.8-4-1.4-7-5.2-7-9.8V6.5L12 3z' }),
            React.createElement('path', { d: 'M8.5 12.2h7' }),
            React.createElement('path', { d: 'M13 9.7l2.5 2.5-2.5 2.5' }),
            React.createElement('circle', { cx: 8.5, cy: 12.2, r: 1.1 })
        );

        return {
            inject: ['slots', 'conversation'],
            apply(ctx) {
                ctx.slots.inject('conversation.view', () => ctx.slots.register({
                    name: 'conversation.view',
                    id: PANEL_ID,
                    order: 29,
                    label: '🛡️ PG桥接台',
                }, ConversationTabView));

                ctx.slots.inject('main', () => ctx.slots.register({
                    name: 'main',
                    key: PANEL_ID,
                }, MainSidebarPanel));

                ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 33,
                    label: 'PG桥接与配额台',
                }, BridgeIcon));
            },
        };
    },
});
