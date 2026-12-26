// One token table for both surfaces. Every colour goes through a DSH alias so
// the panel follows the host theme instead of hard-coding a light palette that
// turns unreadable in dark mode.
const V = {
  border: 'var(--dsw-alias-border-l1, #dfe1e6)',
  borderSoft: 'var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
  surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.04))',
  surfaceRaised: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08))',
  accent: 'var(--dsw-alias-brand-primary, #2563eb)',
  accentSoft: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 10%, transparent)',
  text: 'var(--dsw-alias-label-primary, inherit)',
  textDim: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.72))',
  danger: 'var(--dsw-alias-state-error-primary, #c0392b)',
  warn: 'var(--dsw-alias-state-warn-label, #b7791f)',
  radius: 12,
  radiusSm: 8,
}

const S = {
  page: { padding: '22px 26px', display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 1040, color: V.text, fontFamily: 'inherit' },
  section: { border: `1px solid ${V.borderSoft}`, borderRadius: 16, padding: 18, background: V.surface },
  h2: { fontSize: 13.5, margin: 0, fontWeight: 600, lineHeight: 1.3 },
  h3: { fontSize: 13, margin: '0 0 8px', fontWeight: 650 },
  secHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 11 },
  secDesc: { fontSize: 11.5, color: V.textDim, margin: '3px 0 0', lineHeight: 1.5, maxWidth: '60ch' },
  row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '7px 0' },
  label: { fontSize: 12, color: V.textDim, minWidth: 132 },
  input: { height: 32, padding: '0 10px', borderRadius: 9, border: `1px solid ${V.borderSoft}`, background: V.surfaceRaised, color: V.text, minWidth: 120, fontSize: 12.5, outline: 'none' },
  textarea: { width: '100%', minHeight: 150, padding: 10, borderRadius: V.radiusSm, border: `1px solid ${V.border}`, background: 'var(--dsw-alias-bg-base, transparent)', color: V.text, fontFamily: 'inherit', fontSize: 12.5, lineHeight: 1.6, outline: 'none', boxSizing: 'border-box' },
  btn: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7, height: 32, padding: '0 14px', borderRadius: 10, border: `1px solid ${V.borderSoft}`, background: 'transparent', color: V.text, cursor: 'pointer', fontSize: 12.5, fontWeight: 550, lineHeight: 1.2, whiteSpace: 'nowrap', flexShrink: 0, transition: 'background .18s ease, border-color .18s ease, transform .18s ease, box-shadow .18s ease' },
  // The on-accent text has to come from the theme too: a light brand colour
  // (yellow, mint) makes hardcoded white disappear.
  primary: { background: V.accent, color: 'var(--dsw-alias-label-primary-inverted, #fff)', border: '1px solid transparent', fontWeight: 600 },
  ghost: { border: `1px solid ${V.borderSoft}`, color: V.textDim },
  muted: { fontSize: 12, color: V.textDim },
  list: { display: 'flex', flexDirection: 'column', gap: 8 },
  item: { border: `1px solid ${V.borderSoft}`, borderRadius: 12, padding: 12, background: V.surfaceRaised },
  tag: { fontSize: 11, padding: '3px 9px', borderRadius: 999, background: V.surfaceRaised, color: V.textDim, whiteSpace: 'nowrap' },
  empty: { padding: '26px 12px', lineHeight: '20px', textAlign: 'center', color: V.textDim, fontSize: 12.5, border: `1.5px dashed ${V.borderSoft}`, borderRadius: 14 },
  bar: { height: 5, borderRadius: 999, background: V.surfaceRaised, overflow: 'hidden', minWidth: 64, flex: 1 },
  barFill: { height: '100%', borderRadius: 999, background: V.accent, transition: 'width .2s ease' },
  overlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000, backdropFilter: 'blur(2px)' },
  modal: { width: 480, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflow: 'auto', background: V.surfaceRaised, color: 'var(--dsw-alias-label-primary, #111)', borderRadius: 14, padding: 22, boxShadow: '0 18px 48px rgba(0,0,0,.28)' },
  tab: { height: '100%', display: 'flex', flexDirection: 'column', gap: 0, color: V.text, overflow: 'hidden', containerType: 'inline-size', minWidth: 0 },
  // Top tab bar for the narrow right-hand panel: full-bleed tabs with an
  // underline for the active one, then an independently scrolling body.
  topBar: { flexShrink: 0, padding: '10px 12px 0', borderBottom: `1px solid ${V.border}`, background: V.surface },
  topBarRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 },
  tabBody: { flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 12, padding: 12 },
  // Settings page header: top tabs with the engine verdict pinned at the end,
  // wrapping instead of clipping when the settings pane is narrow.
  tabsHead: { display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', borderBottom: `1px solid ${V.border}`, marginBottom: 4 },
  body: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 16 },
  footer: { marginTop: 'auto', paddingTop: 12, borderTop: `1px solid ${V.border}` },
}

// One scoped stylesheet for the settings page. Class names carry the `dshm-`
// prefix so they cannot leak into the host, and colours ride the DSH aliases
// with fallbacks so light and dark both work.
const NAV_ITEM_H = 38
const NAV_GAP = 4
const UI_CSS = `
.dshm-root{letter-spacing:0!important}
.dshm-root *{letter-spacing:0!important;min-width:0}
.dshm-root .dshm-page .dshm-card{border-radius:16px}
.dshm-card-head,.dshm-card-actions{flex-wrap:wrap}
.dshm-card-head>div:not([class]){flex:1 1 180px!important;min-width:120px}
.dshm-card-actions{max-width:100%}
.dshm-card-actions>div{flex-wrap:wrap;max-width:100%}
.dshm-card-head{display:flex;flex-wrap:wrap}
.dshm-root .dshm-btn{white-space:normal;overflow-wrap:anywhere;border-radius:4px!important}
.dshm-wall-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));gap:12px;margin-top:18px}
.dshm-wall-item{display:flex;flex-direction:column;gap:10px;min-height:220px;width:100%;padding:16px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;text-align:left;cursor:pointer;font:inherit}
.dshm-wall-item:hover{border-color:var(--dsw-alias-brand-primary,#167b69)}
.dshm-wall-item>strong{font-size:15px;overflow-wrap:anywhere}
.dshm-wall-item>p{margin:0;color:var(--dsw-alias-label-secondary,#777);display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.dshm-wall-meta{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#777)}
.dshm-wall-meta>span{overflow-wrap:anywhere}
.dshm-wall-tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:auto}
.dshm-wall-item>meter{width:100%;height:5px;accent-color:var(--dsw-alias-brand-primary,#167b69)}
.dshm-wall-cover{position:relative;display:block;margin:-16px -16px 0;overflow:hidden;border-radius:5px 5px 0 0;background:var(--dsw-alias-bg-layer-2,#eef);aspect-ratio:16/9}
.dshm-wall-cover img{display:block;width:100%;height:100%;object-fit:cover;transition:transform .4s ease}
.dshm-wall-item:hover .dshm-wall-cover img{transform:scale(1.04)}
.dshm-wall-cover-count{position:absolute;right:8px;bottom:8px;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.6;background:rgba(8,12,20,.6);color:#fff}
.dshm-inbound-tools{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l1,#777);border-radius:4px;padding:7px;min-width:0;max-width:100%;flex:1}
.dshm-setting-input{height:32px;padding:0 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.10));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));color:var(--dsw-alias-label-primary,inherit);min-width:0;max-width:100%;font:inherit;font-size:12.5px;outline:none}
/* In-place detail drawer. The wall opens one card here instead of jumping to the
   browser: the list keeps its filters, scroll position and context. */
.dshm-wall-views{margin:2px 0 4px}
.dshm-wall-graph{margin-top:4px}
.dshm-drawer-backdrop{position:fixed;inset:0;z-index:80;display:flex;justify-content:flex-end;background:rgba(10,14,22,.38);animation:dshm-fade-in .2s ease both}
.dshm-drawer-backdrop.is-closing{pointer-events:none;animation:dshm-fade-out .2s ease both}
.dshm-drawer-backdrop.is-closing>.dshm-drawer{animation:dshm-drawer-out .2s cubic-bezier(.4,0,1,1) both}
.dshm-drawer{width:min(480px,100%);height:100%;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding:22px;background-color:#fff;background:linear-gradient(var(--dsw-alias-bg-layer-1,transparent),var(--dsw-alias-bg-layer-1,transparent)),light-dark(#ffffff,#1b1d23);color:var(--dsw-alias-label-primary,inherit);border-left:1px solid var(--dsw-alias-border-l1,#ddd);box-shadow:-24px 0 60px -34px rgba(0,0,0,.45);animation:dshm-drawer-in .3s cubic-bezier(.22,1,.36,1) backwards}
.dshm-drawer-head{display:flex;align-items:flex-start;gap:10px}
.dshm-drawer-title{margin:4px 0 6px;font-size:17px;font-weight:650;line-height:1.3;overflow-wrap:anywhere}
.dshm-drawer-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dshm-drawer-form{display:flex;flex-direction:column;gap:8px;margin-top:4px}
/* 2026-11-16：纵向表单里的字段不再 flex-grow 拉伸——之前每个 field 被拉满剩余高度，抽屉下半全是空白 */
.dshm-drawer-form .dshm-drawer-field{flex:0 0 auto}
.dshm-drawer-form>.dshm-drawer-inline{flex:0 0 auto}
.dshm-drawer-form>.dshm-drawer-note{flex:0 0 auto}
/* 行内横排（说出口径/置信度/开关一行）保持横向伸展与窄列宽度 */
.dshm-drawer-form .dshm-drawer-inline .dshm-drawer-field{flex:1 1 160px}
.dshm-drawer-form .dshm-drawer-inline .dshm-drawer-field.is-narrow{flex:0 0 130px}
.dshm-drawer-inline{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:flex-end}
.dshm-drawer-switch{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-drawer-copy{margin:4px 0;white-space:pre-wrap;line-height:1.7;font-size:13px}
.dshm-drawer-note{margin-top:4px;font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-drawer-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
.dshm-drawer-field{display:flex;flex-direction:column;gap:5px;min-width:0;flex:1 1 160px}
.dshm-drawer-field.is-narrow{flex:0 0 130px}
.dshm-drawer-label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-drawer-field input,.dshm-drawer-field select{width:100%;box-sizing:border-box}
@keyframes dshm-drawer-in{from{transform:translateX(28px);opacity:0}to{transform:none;opacity:1}}
@keyframes dshm-drawer-out{from{transform:none;opacity:1}to{transform:translateX(28px);opacity:0}}
@keyframes dshm-fade-out{from{opacity:1}to{opacity:0}}
.dshm-root .dshm-brand-tile{background:transparent;box-shadow:none}
.dshm-brand-tile img{display:block;object-fit:contain}
.dshm-graph-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}
.dshm-graph-tools input,.dshm-graph-tools select{min-width:0;max-width:100%;padding:7px;border:1px solid var(--dsw-alias-border-l2,#505158);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#242529);color:inherit;font:inherit}
.dshm-graph-tools input{flex:1 1 160px}
.dshm-root select{height:32px;max-width:100%;padding:0 30px 0 10px!important;border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:9px;background-color:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;line-height:1.2;text-overflow:ellipsis;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23808a99' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")!important;background-repeat:no-repeat!important;background-position:right 9px center!important;background-size:10px 6px!important}
.dshm-root select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
.dshm-graph-list{display:grid;gap:8px;margin:12px 0}
.dshm-graph-edge{display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a);padding:10px 0;min-width:0}
.dshm-graph-edge>div{flex:1;min-width:0;overflow-wrap:anywhere}
.dshm-graph-edge small{display:block;opacity:.7;margin-top:5px}
.dshm-graph-viewport{position:relative;min-width:0;border:1px solid var(--dsw-alias-border-l1,#43444a);border-radius:4px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#fff)}
.dshm-graph-canvas{display:block;box-sizing:border-box;width:100%;height:480px;max-height:65vh;min-height:300px;touch-action:none;cursor:grab;outline-offset:-3px}
.dshm-graph-toolbar{display:flex;align-items:center;gap:4px;min-height:40px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a)}
.dshm-graph-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:30px;height:30px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;font-size:19px;cursor:pointer}
.dshm-graph-icon:hover,.dshm-graph-icon[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2,#eceef5)}
.dshm-graph-scale{min-width:48px;text-align:center;font-size:11px;font-variant-numeric:tabular-nums;opacity:.65}
.dshm-graph-toolbar>.dshm-graph-icon:last-child{margin-left:auto}
.dshm-graph-options{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;padding:12px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a);font-size:12px}
.dshm-graph-options label{display:flex;align-items:center;gap:8px;min-width:0}
.dshm-graph-options input[type=range]{width:110px;max-width:35vw;accent-color:var(--dsw-alias-brand-primary,#3b5bdb)}
.dshm-graph-tooltip{position:absolute;z-index:2;max-width:min(260px,calc(100% - 12px));padding:7px 9px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;box-shadow:0 2px 8px #0002;font-size:12px;overflow-wrap:anywhere;pointer-events:none}
.dshm-graph-error{position:absolute;inset:50% 10px auto;text-align:center}
.dshm-graph-stage{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(300px,.85fr);gap:16px;align-items:start;margin:12px 0}
.dshm-graph-stage .dshm-graph-list{margin:0}
.dshm-graph-node{max-width:100%;padding:3px 9px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;font:inherit;font-size:12.5px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:border-color .18s ease,color .18s ease,background .18s ease}
.dshm-graph-node:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}
.dshm-graph-unlink{flex:none;min-width:24px;height:24px;padding:0 6px;border:0;border-radius:7px;background:none;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font:inherit;font-size:14px;line-height:1;cursor:pointer;transition:background .18s ease,color .18s ease}
.dshm-graph-unlink:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b43e45) 10%,transparent);color:var(--dsw-alias-state-error-primary,#b43e45)}
.dshm-graph-unlink.is-armed{width:auto;padding:0 8px;font-size:11.5px;color:var(--dsw-alias-state-error-primary,#b43e45);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b43e45) 12%,transparent)}
@media (max-width:1100px){.dshm-graph-stage{grid-template-columns:minmax(0,1fr)}}
.dshm-graph-missing{opacity:.5}
/* Graph Studio 工作台：按 graph-studio/index.html 的界面逐块复刻，尺寸按 WebUI 收敛，
   颜色全部走 --dsw-alias-* token，自动跟随宿主明暗。画布本身仍由 graph-view.js 绘制。 */
.dshm-gs{--gs-panel:var(--dsw-alias-bg-layer-1,#fff);--gs-panel-2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));--gs-border:var(--dsw-alias-border-l1,rgba(127,127,127,.20));--gs-border-soft:var(--dsw-alias-border-l2,rgba(127,127,127,.10));--gs-text:var(--dsw-alias-label-primary,#1a1e2b);--gs-dim:var(--dsw-alias-label-secondary,rgba(127,127,127,.9));--gs-faint:var(--dsw-alias-label-secondary,rgba(127,127,127,.65));--gs-accent:var(--dsw-alias-brand-primary,#3b5bdb);--gs-on-accent:var(--dsw-alias-brand-text,#fff);--gs-accent-soft:color-mix(in srgb,var(--gs-accent) 12%,transparent);--gs-radius:12px;--gs-radius-sm:8px;--gs-shadow:0 12px 32px rgba(20,30,60,.16);--gs-shadow-sm:0 3px 12px rgba(20,30,60,.12);
  display:grid;grid-template-columns:46px minmax(0,1fr) 344px;grid-template-rows:auto minmax(0,1fr) 28px;
  height:clamp(520px,calc(100vh - 210px),860px);min-height:420px;position:relative;overflow:hidden;
  border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--dsw-alias-bg-base,transparent);
  color:var(--gs-text);font-size:12px;line-height:1.5}
.dshm-gs *{box-sizing:border-box;min-width:0}
.dshm-gs button,.dshm-gs input,.dshm-gs select{font:inherit;color:inherit}
.dshm-gs button{cursor:pointer}
.dshm-gs.is-collapsed{grid-template-columns:46px minmax(0,1fr) 0}
.dshm-gs.is-collapsed .dshm-gs-inspector{display:none}
.dshm-gs.is-manage{grid-template-columns:0 minmax(0,1fr) 0}
.dshm-gs.is-manage .dshm-gs-rail,.dshm-gs.is-manage .dshm-gs-stage,.dshm-gs.is-manage .dshm-gs-inspector,.dshm-gs.is-manage .dshm-gs-popwrap,.dshm-gs.is-manage .dshm-gs-themechip,.dshm-gs.is-manage .dshm-gs-icon{display:none!important}
.dshm-gs.is-manage .dshm-gs-manager{display:flex}
.dshm-gs.is-review{grid-template-columns:0 minmax(0,1fr) 0}
.dshm-gs.is-review .dshm-gs-rail,.dshm-gs.is-review .dshm-gs-stage,.dshm-gs.is-review .dshm-gs-inspector,.dshm-gs.is-review .dshm-gs-manager,.dshm-gs.is-review .dshm-gs-domain,.dshm-gs.is-review .dshm-gs-search,.dshm-gs.is-review .dshm-gs-popwrap,.dshm-gs.is-review .dshm-gs-icon{display:none!important}
.dshm-gs-review-page{display:none;grid-column:2/-1;grid-row:2;min-height:0;min-width:0;background:var(--gs-panel);overflow:hidden}
.dshm-gs.is-review .dshm-gs-review-page{display:flex}
.dshm-gs-c-memory{background:#618fcd}.dshm-gs-c-must{background:#d97768}.dshm-gs-c-short{background:#8a93a6}
.dshm-gs-c-entity{background:#36a582}.dshm-gs-c-provisional{background:#b9963f}.dshm-gs-c-global{background:#8b7bd8}.dshm-gs-c-missing{background:#92959c}
/* topbar */
.dshm-gs-topbar{grid-column:1/-1;grid-row:1;display:flex;flex-wrap:wrap;align-items:center;gap:9px;padding:8px 12px;min-height:50px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel);z-index:20;min-width:0}
.dshm-gs-brand{display:flex;align-items:center;gap:9px;flex-shrink:0}
.dshm-gs-mark{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:linear-gradient(140deg,var(--gs-accent),color-mix(in srgb,var(--gs-accent) 55%,#8b7bd8));color:var(--gs-on-accent);font-weight:750;font-size:14px;box-shadow:var(--gs-shadow-sm)}
.dshm-gs-brand-txt strong{display:block;font-size:12.5px;font-weight:680;line-height:1.15;white-space:nowrap}
.dshm-gs-brand-txt small{display:block;color:var(--gs-faint);font-size:9.5px;letter-spacing:.1em;text-transform:uppercase}
.dshm-gs-divider{width:1px;height:20px;background:var(--gs-border);flex-shrink:0}
.dshm-gs-seg{display:inline-flex;padding:2px;gap:2px;border:1px solid var(--gs-border);border-radius:999px;background:var(--gs-panel-2);flex-shrink:0}
.dshm-gs-seg button{border:0;background:transparent;color:var(--gs-dim);font-size:11px;padding:3px 10px;border-radius:999px;white-space:nowrap;transition:.18s}
.dshm-gs-seg button[aria-pressed=true]{background:var(--gs-accent);color:var(--gs-on-accent);font-weight:600}
.dshm-gs-field{height:29px;padding:0 9px;border:1px solid var(--gs-border);background:var(--gs-panel-2);border-radius:var(--gs-radius-sm);outline:none;font-size:11.5px;max-width:100%}
.dshm-gs-field:focus{border-color:var(--gs-accent);box-shadow:0 0 0 3px var(--gs-accent-soft)}
.dshm-gs-domain{flex:0 1 160px;min-width:100px}
.dshm-gs-domain .dshm-gs-field{width:100%}
.dshm-gs-search{position:relative;flex:1 1 140px;max-width:220px;min-width:90px}
/* standalone.css 会给外壳输入框统一 padding/height；工作台的紧凑控件必须用更高
   特异性拉回自己的尺寸，否则搜索图标会压住文字、顶栏控件高度也不齐。 */
.dshm-gs-search .dshm-gs-field{width:100%;padding-left:28px!important}
.dshm-gs-search-icon{position:absolute;left:9px;top:0;bottom:0;display:flex;align-items:center;font-size:14px;line-height:1;color:var(--gs-faint);pointer-events:none}
html[data-standalone] .dshm-root .dshm-gs .dshm-gs-topbar input.dshm-gs-field,
html[data-standalone] .dshm-root .dshm-gs .dshm-gs-topbar select.dshm-gs-field,
html[data-standalone] .dshm-root .dshm-gs .dshm-gs-mgr-head select.dshm-gs-field{height:29px!important;padding:0 9px!important;border-radius:var(--gs-radius-sm)!important;font-size:11.5px!important;background:var(--gs-panel-2)!important;border-color:var(--gs-border)!important}
html[data-standalone] .dshm-root .dshm-gs .dshm-gs-search input.dshm-gs-field{padding:0 9px 0 28px!important}
html[data-standalone] .dshm-root .dshm-gs .dshm-gs-forcepop input[type=range]{height:auto!important;padding:0!important;border:0!important;background:transparent!important}
.dshm-gs-spacer{flex:1 1 auto}
.dshm-gs-btn{height:29px;padding:0 11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius-sm);background:var(--gs-panel-2);font-size:11.5px;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;transition:.18s}
.dshm-gs-btn:hover{border-color:var(--gs-accent);color:var(--gs-accent)}
.dshm-gs-btn.primary{background:var(--gs-accent);border-color:transparent;color:var(--gs-on-accent);font-weight:600}
.dshm-gs-btn.icon{width:29px;padding:0;justify-content:center;font-size:14px}
.dshm-gs-btn:disabled{opacity:.45;cursor:not-allowed}
.dshm-gs-count{font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
.dshm-gs-popwrap,.dshm-gs-legendwrap{position:relative;flex-shrink:0}
.dshm-gs-pop,.dshm-gs-legendpop{position:absolute;top:38px;right:0;width:230px;padding:11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--gs-panel);box-shadow:var(--gs-shadow);z-index:60}
.dshm-gs-pop{left:0;right:auto;width:min(230px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto}
.dshm-gs-pop.is-right{left:auto;right:0}
.dshm-gs-pop h4,.dshm-gs-legendpop h4{margin:0 0 8px;font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:var(--gs-faint);font-weight:650}
.dshm-gs-pop label{display:flex;align-items:center;gap:8px;padding:4px 2px;font-size:11.5px;color:var(--gs-dim);cursor:pointer}
.dshm-gs-pop input{accent-color:var(--gs-accent)}
.dshm-gs-themechip{display:inline-flex;align-items:center;gap:6px;height:27px;padding:0 10px;border:1px solid var(--gs-border);border-radius:999px;background:var(--gs-panel-2);font-size:11px;color:var(--gs-dim);white-space:nowrap}
.dshm-gs-dot{width:8px;height:8px;border-radius:50%;background:var(--gs-accent)}
/* rail */
.dshm-gs-rail{grid-column:1;grid-row:2;display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 0;border-right:1px solid var(--gs-border);background:var(--gs-panel-2);z-index:10}
.dshm-gs-rail button{width:30px;height:30px;border:1px solid transparent;border-radius:var(--gs-radius-sm);background:transparent;color:var(--gs-dim);display:grid;place-items:center;font-size:14px;transition:.18s}
.dshm-gs-rail button:hover{background:var(--gs-accent-soft);color:var(--gs-accent);border-color:var(--gs-border)}
.dshm-gs-rail button[aria-pressed=true]{background:var(--gs-accent-soft);color:var(--gs-accent);border-color:var(--gs-accent)}
.dshm-gs-rail-sep{width:20px;height:1px;background:var(--gs-border);margin:2px 0}
.dshm-gs-rail-grow{flex:1}
/* stage */
.dshm-gs-stage{grid-column:2;grid-row:2;position:relative;min-width:0;min-height:0;overflow:hidden;background:var(--gs-panel)}
.dshm-gs-stage .dshm-graph-viewport{position:absolute;inset:0;border:0;border-radius:0;background:transparent}
.dshm-gs-stage .dshm-graph-canvas{width:100%;height:100%;max-height:none;min-height:0}
.dshm-gs-canvas-tools{position:absolute;left:12px;bottom:12px;display:flex;align-items:flex-end;gap:8px;z-index:8}
.dshm-gs-zoombar{display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--gs-border);background:var(--gs-panel);border-radius:10px;box-shadow:var(--gs-shadow-sm);opacity:.72}
.dshm-gs-canvas-tools:hover .dshm-gs-zoombar,.dshm-gs-zoombar:focus-within{opacity:1}
.dshm-gs-zoombar button{width:24px;height:24px;border:0;background:transparent;color:var(--gs-dim);border-radius:7px;font-size:13px;display:grid;place-items:center}
.dshm-gs-zoombar button:hover{background:var(--gs-accent-soft);color:var(--gs-accent)}
.dshm-gs-zoomval{min-width:40px;text-align:center;font-size:10.5px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
.dshm-gs-legendbtn{border:1px solid var(--gs-border);background:var(--gs-panel);color:var(--gs-dim);font-size:11px;padding:5px 9px;border-radius:9px;box-shadow:var(--gs-shadow-sm);opacity:.72}
.dshm-gs-legendbtn:hover,.dshm-gs-canvas-tools:hover .dshm-gs-legendbtn{opacity:1;color:var(--gs-accent)}
.dshm-gs-legendpop{bottom:calc(100% + 8px);left:0;top:auto;right:auto;width:210px;padding:10px 12px}
.dshm-gs-legend-row{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--gs-dim);padding:2px 0}
.dshm-gs-swatch{width:9px;height:9px;border-radius:50%;flex-shrink:0;display:inline-block}
.dshm-gs-line{width:16px;height:0;border-top:2px solid var(--gs-accent);flex-shrink:0}
.dshm-gs-line.dashed{border-top-style:dashed;border-color:var(--gs-faint)}
.dshm-gs-minimap{position:absolute;right:12px;bottom:12px;padding:7px;border:1px solid var(--gs-border);background:var(--gs-panel);border-radius:var(--gs-radius);box-shadow:var(--gs-shadow-sm);z-index:6}
.dshm-gs-minimap h4{margin:0 0 5px;font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--gs-faint)}
.dshm-gs-minimap canvas{display:block;width:158px;height:104px;border-radius:6px}
.dshm-gs-rail-slot{position:relative;display:flex;flex:none}
.dshm-gs-forcepop{position:absolute;left:calc(100% + 8px);top:-6px;width:226px;padding:11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--gs-panel);box-shadow:var(--gs-shadow);z-index:40}
.dshm-gs-forcepop h4{margin:0 0 6px;font-size:11px;font-weight:650}
.dshm-gs-forcepop label{display:grid;grid-template-columns:56px 1fr 36px;align-items:center;gap:7px;padding:5px 0;font-size:11px;color:var(--gs-dim)}
.dshm-gs-forcepop input[type=range]{width:100%;accent-color:var(--gs-accent);margin:0}
.dshm-gs-forcepop output{font-size:10px;text-align:right;color:var(--gs-dim);font-variant-numeric:tabular-nums}
.dshm-gs-forcepop-toggles{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px;padding-top:8px;border-top:1px solid var(--gs-border-soft)}
.dshm-gs-mini{height:26px;padding:0 10px;font-size:11.5px;border-radius:7px;border:1px solid var(--gs-border);background:var(--gs-panel);white-space:nowrap;margin-top:8px}
.dshm-gs-mini:hover{border-color:var(--gs-accent);color:var(--gs-accent)}
.dshm-gs-forcepop .dshm-gs-mini{margin-top:9px}
.dshm-gs-toast{position:absolute;left:50%;bottom:22px;transform:translate(-50%,10px);z-index:40;padding:8px 14px;border-radius:999px;background:var(--gs-text);color:var(--gs-panel);font-size:11.5px;box-shadow:var(--gs-shadow);opacity:0;transition:.25s;pointer-events:none;max-width:80%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshm-gs-toast.show{opacity:1;transform:translate(-50%,0)}
.dshm-gs-empty{position:absolute;inset:0;display:grid;place-items:center;color:var(--gs-dim);font-size:12px;pointer-events:none}
/* inspector */
.dshm-gs-inspector{grid-column:3;grid-row:2;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--gs-border);background:var(--gs-panel);z-index:10}
.dshm-gs-ins-head{flex-shrink:0;padding:12px 14px 9px;border-bottom:1px solid var(--gs-border-soft)}
.dshm-gs-ins-title{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dshm-gs-ins-title h2{margin:0;font-size:12.5px;font-weight:680}
.dshm-gs-ins-head p{margin:3px 0 0;font-size:10.5px;color:var(--gs-dim)}
.dshm-gs-ins-body{flex:1;min-height:0;overflow-y:auto;padding:12px 14px 20px;display:flex;flex-direction:column;gap:12px}
.dshm-gs-actions{min-width:0;font-size:11.5px;line-height:1.55}
.dshm-gs-actions>summary{font-size:12px;font-weight:650;color:var(--gs-text)}
.dshm-gs-actions p{overflow-wrap:anywhere;margin:7px 0;color:var(--gs-dim)}
.dshm-gs-action-fields{display:grid;gap:7px;margin:9px 0}
.dshm-gs-action-fields label{display:grid;gap:3px;min-width:0;color:var(--gs-dim)}
.dshm-gs-action-fields .dshm-gs-field{width:100%;min-width:0;box-sizing:border-box}
.dshm-gs-action-fields textarea{min-height:65px;padding:7px;resize:vertical;font:inherit}
.dshm-gs-action-row{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin:7px 0}
.dshm-gs-action-row>span:first-child{flex:1 1 150px;min-width:0;overflow-wrap:anywhere}
.dshm-gs-merge-pair>span:first-child{flex-basis:100%}
.dshm-gs-action-result{color:var(--gs-accent);overflow-wrap:anywhere}
.dshm-gs-actions{flex-shrink:0}
.dshm-gs-actions>details>summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}
.dshm-gs-actions h3{margin:0;font-size:12.5px}
.dshm-gs-sec{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius);padding:11px;background:var(--gs-panel-2)}
.dshm-gs-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px}
.dshm-gs-sec-head h3{margin:0;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--gs-faint);font-weight:680}
.dshm-gs-hero{display:flex;gap:10px;align-items:flex-start}
.dshm-gs-glyph{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;color:#fff;font-size:15px;flex-shrink:0;font-weight:700}
.dshm-gs-hero-t h3{margin:1px 0 5px;font-size:13px;font-weight:670;line-height:1.35;overflow-wrap:anywhere}
.dshm-gs-tags{display:flex;flex-wrap:wrap;gap:5px}
.dshm-gs-tag{display:inline-flex;align-items:center;font-size:10px;padding:2px 8px;border-radius:999px;background:var(--gs-accent-soft);color:var(--gs-accent);white-space:nowrap;font-weight:600}
.dshm-gs-tag.neutral{background:var(--gs-panel);border:1px solid var(--gs-border);color:var(--gs-dim);font-weight:500}
.dshm-gs-tag.auto{background:var(--gs-accent-soft);color:var(--gs-accent)}
.dshm-gs-tag.manual{background:transparent;border:1px dashed var(--gs-border);color:var(--gs-dim)}
.dshm-gs-tag.warn{background:color-mix(in srgb,#b9963f 16%,transparent);color:#b9963f}
.dshm-gs-kv{display:grid;grid-template-columns:auto 1fr;gap:5px 12px;margin:11px 0 0;font-size:11px}
.dshm-gs-kv dt{color:var(--gs-dim)}
.dshm-gs-kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.dshm-gs-edge-list{display:flex;flex-direction:column;gap:7px}
.dshm-gs-edge{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius-sm);padding:8px 9px;background:var(--gs-panel);cursor:pointer;transition:.18s}
.dshm-gs-edge:hover{border-color:var(--gs-accent);transform:translateY(-1px)}
.dshm-gs-edge-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dshm-gs-edge-arrow{font-size:11.5px;font-weight:600;overflow-wrap:anywhere;line-height:1.45}
.dshm-gs-conf{font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
.dshm-gs-why{margin:5px 0 0;font-size:10.5px;color:var(--gs-dim);line-height:1.5}
.dshm-gs-meta{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px;align-items:center}
.dshm-gs-stats{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
.dshm-gs-stat{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius-sm);padding:9px 10px;background:var(--gs-panel)}
.dshm-gs-stat b{display:block;font-size:17px;font-weight:680;line-height:1.2;font-variant-numeric:tabular-nums}
.dshm-gs-stat span{font-size:10.5px;color:var(--gs-dim)}
.dshm-gs-hintbox{font-size:11px;color:var(--gs-dim);line-height:1.65;padding:10px;border:1px dashed var(--gs-border);border-radius:var(--gs-radius-sm);background:var(--gs-panel-2)}
.dshm-gs-fold>summary{cursor:pointer;font-size:11px;color:var(--gs-dim);list-style:none}
.dshm-gs-fold>summary::-webkit-details-marker{display:none}
.dshm-gs-fold>summary::before{content:'▸';font-size:10px;margin-right:6px}
.dshm-gs-fold[open]>summary::before{content:'▾'}
/* manager */
.dshm-gs-manager{grid-column:2/-1;grid-row:2;display:none;flex-direction:column;min-width:0;min-height:0;background:var(--gs-panel);z-index:12}
.dshm-gs-mgr-head{flex-shrink:0;display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel-2);flex-wrap:wrap}
.dshm-gs-mgr-head>.dshm-gs-field{max-width:100%;min-width:0}
.dshm-gs-mgr-head>label{flex-shrink:0}
.dshm-gs-mgr-sort{display:inline-flex;align-items:center;gap:5px;color:var(--gs-faint);font-size:11px;flex-shrink:0}
.dshm-gs-mgr-sort .dshm-gs-field{max-width:100%;min-width:0}
.dshm-gs-mgr-focus{padding:8px 12px;overflow-wrap:anywhere;color:var(--gs-dim);font-size:11px;line-height:1.5}
.dshm-gs-mgr-add{display:grid;grid-template-columns:170px auto minmax(220px,1fr) 150px max-content;gap:8px;padding:10px 12px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel-2);align-items:center}
.dshm-gs-mgr-add .dshm-gs-field,.dshm-gs-mgr-add .dshm-gs-btn{height:32px;min-width:0}
.dshm-gs-mgr-add .dshm-gs-seg{height:32px;align-items:center}
.dshm-gs-mgr-add .dshm-gs-seg button{height:26px}
.dshm-gs-mgr-add textarea.dshm-gs-field{grid-column:3 / 5;height:66px;padding:7px 9px;line-height:1.45;font-family:inherit;resize:vertical}
.dshm-gs-add-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
.dshm-gs-mgr-add .dshm-gs-seg button:disabled{opacity:1;cursor:default}
.dshm-gs-mgr-add .dshm-gs-field:disabled{opacity:.75;cursor:default}
.dshm-gs-btn:disabled{opacity:.5;cursor:not-allowed}
.dshm-gs-btn.is-danger{color:var(--dsw-alias-state-error-primary,#c0392b);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 55%,transparent)}
.dshm-gs-mgr-scroll{flex:1;min-height:0;overflow:auto}
.dshm-gs-mgr-thead,.dshm-gs-mgr-row{display:grid;grid-template-columns:26px 92px minmax(140px,1fr) 88px 88px 92px 58px 70px 156px;align-items:center;gap:8px;padding:0 14px;min-width:900px}
.dshm-gs-mgr-ops{display:flex;gap:4px;flex-wrap:nowrap}
.dshm-gs-mgr-thead{position:sticky;top:0;z-index:2;height:36px;background:var(--gs-panel-2);border-bottom:1px solid var(--gs-border);font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--gs-faint);font-weight:650}
/* 表头必须与数据行同一种列内对齐，否则看起来整列错位 */
.dshm-gs-mgr-thead>span{text-align:left}
.dshm-gs-mgr-thead>span.num{text-align:right}
.dshm-gs-mgr-row>span{text-align:left}
.dshm-gs-mgr-row{height:42px;border-bottom:1px solid var(--gs-border-soft);font-size:12.5px;cursor:pointer}
.dshm-gs-mgr-row:hover{background:var(--gs-accent-soft)}
.dshm-gs-mgr-row.sel{background:var(--gs-accent-soft);box-shadow:inset 2px 0 0 var(--gs-accent)}
.dshm-gs-mgr-id{font-family:ui-monospace,monospace;font-size:11px;color:var(--gs-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshm-gs-mgr-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshm-gs-mgr-library{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary,#777);margin-top:3px}
.dshm-gs-mgr-row .num{text-align:right;font-variant-numeric:tabular-nums;color:var(--gs-dim)}
.dshm-gs-mgr-row .dshm-gs-mini{margin:0}
.dshm-gs-mgr-empty{padding:28px 16px;text-align:center;color:var(--gs-dim)}
.dshm-gs-mgr-foot{flex-shrink:0;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--gs-border);background:var(--gs-panel-2);font-size:11px;color:var(--gs-dim)}
.dshm-gs-mgr-foot>span:first-child{max-width:100%;overflow-wrap:anywhere}
.dshm-gs-mgr-foot>button{flex-shrink:0}
@media (max-width:620px){
  .dshm-gs-mgr-add{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
  .dshm-gs-mgr-add textarea.dshm-gs-field{grid-column:1/-1}
  .dshm-gs-mgr-head>.dshm-gs-count{flex:1 0 100%;line-height:1.5}
}
/* status */
.dshm-gs-status{grid-column:1/-1;grid-row:3;display:flex;align-items:center;gap:12px;padding:0 12px;border-top:1px solid var(--gs-border);background:var(--gs-panel);font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}
.dshm-gs-status b{color:var(--gs-text);font-weight:650}
.dshm-gs-status-sep{width:1px;height:11px;background:var(--gs-border)}
.dshm-gs-status-right{margin-left:auto;overflow:hidden;text-overflow:ellipsis}
.dshm-gs-live{display:inline-flex;align-items:center;gap:5px}
.dshm-gs-live i{width:6px;height:6px;border-radius:50%;background:#36a582;box-shadow:0 0 0 3px color-mix(in srgb,#36a582 20%,transparent)}
@media (max-width:1100px){
  .dshm-gs{grid-template-columns:46px minmax(0,1fr) 0}
  .dshm-gs-inspector{position:absolute;grid-column:2;grid-row:2;top:0;right:0;bottom:0;width:340px;max-width:100%;box-shadow:var(--gs-shadow);z-index:25}
  .dshm-gs.is-collapsed .dshm-gs-inspector{display:none}
  .dshm-gs-search{max-width:160px}
  .dshm-gs-brand-txt small,.dshm-gs-themechip{display:none}
}
@media (max-width:760px){
  .dshm-gs,.dshm-gs.is-collapsed,.dshm-gs.is-manage{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 38px minmax(0,1fr) 28px}
  .dshm-gs-topbar{grid-column:1;grid-row:1;flex-wrap:wrap;align-content:center;gap:6px}
  .dshm-gs-domain{order:20;flex:1 0 100%;min-width:0}
  .dshm-gs-rail{grid-column:1;grid-row:2;flex-direction:row;justify-content:flex-start;padding:4px 8px;gap:4px;overflow-x:auto;border-right:0;border-bottom:1px solid var(--gs-border)}
  .dshm-gs-rail-sep{width:1px;height:20px;margin:0 2px}
  .dshm-gs-rail-grow{display:none}
  .dshm-gs-stage,.dshm-gs-manager{grid-column:1;grid-row:3}
  .dshm-gs-status{grid-column:1;grid-row:4}
  .dshm-gs-inspector{grid-column:1;grid-row:3;top:0;width:min(300px,92vw)}
  .dshm-gs-status{overflow-x:auto;white-space:nowrap;gap:10px}
  .dshm-gs-status>span,.dshm-gs-status>button{flex-shrink:0}
  .dshm-gs-status-right{display:none}
  .dshm-gs-search{order:21;flex:1 0 100%;min-width:0;max-width:none}
  .dshm-gs-divider,.dshm-gs-popwrap{display:none}
  .dshm-gs-mgr-thead,.dshm-gs-mgr-row{grid-template-columns:20px 58px minmax(90px,1fr) 70px 64px 130px;min-width:500px}
  .dshm-gs-mgr-thead span:nth-child(6),.dshm-gs-mgr-row>span:nth-child(6),.dshm-gs-mgr-thead span:nth-child(7),.dshm-gs-mgr-row>span:nth-child(7),.dshm-gs-mgr-thead span:nth-child(8),.dshm-gs-mgr-row>span:nth-child(8){display:none}
}
/* 管理视图的可调「连接分支」侧栏 */
.dshm-gs-mgr-body{flex:1;min-height:0;display:flex;position:relative}
.dshm-gs-mgr-body .dshm-gs-mgr-scroll{flex:1;min-width:0}
.dshm-gs-br-resizer{width:5px;flex:0 0 5px;cursor:col-resize;background:var(--gs-border);border:0;padding:0}
.dshm-gs-br-resizer:hover{background:var(--gs-accent)}
.dshm-gs-branch{width:var(--gs-br-w,360px);flex:0 0 var(--gs-br-w,360px);background:var(--gs-panel);overflow:hidden;display:flex;flex-direction:column;border-left:1px solid var(--gs-border)}
.dshm-gs-br-head{flex-shrink:0;padding:11px 13px 9px;border-bottom:1px solid var(--gs-border-soft)}
.dshm-gs-br-head h3{margin:0 0 2px;font-size:12px;font-weight:680}
.dshm-gs-br-head p{margin:0;font-size:10.5px;color:var(--gs-faint);line-height:1.5}
.dshm-gs-br-body{flex:1;min-height:0;overflow-y:auto}
.dshm-gs-br-hero{display:flex;gap:9px;align-items:flex-start;padding:11px 13px;border-bottom:1px solid var(--gs-border-soft)}
.dshm-gs-br-hero .dshm-gs-glyph{width:28px;height:28px;font-size:13px;flex-shrink:0}
.dshm-gs-br-hero .dshm-gs-hero-t{min-width:0;flex:1}
.dshm-gs-br-hero .dshm-gs-hero-t b{display:block;font-size:12px;line-height:1.4;overflow-wrap:anywhere}
.dshm-gs-br-hero .dshm-gs-hero-t span{display:block;margin-top:3px;font-size:10px;color:var(--gs-dim)}
.dshm-gs-br-sec{padding:9px 13px}
.dshm-gs-br-sec h4{margin:0 0 7px;font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--gs-faint)}
.dshm-gs-br-item{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid var(--gs-border-soft)}
.dshm-gs-br-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;margin-top:4px}
.dshm-gs-br-col{min-width:0;flex:1}
.dshm-gs-br-nm{font-size:11.5px;line-height:1.45;overflow-wrap:anywhere;cursor:pointer}
.dshm-gs-br-nm:hover{color:var(--gs-accent);text-decoration:underline}
.dshm-gs-br-meta{font-size:10px;color:var(--gs-faint);line-height:1.45;overflow-wrap:anywhere}
.dshm-gs-br-item .dshm-gs-mini{flex-shrink:0;margin-top:0}
.dshm-gs-br-empty{padding:26px 16px;text-align:center;color:var(--gs-dim);font-size:11.5px}
.dshm-gs-review-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0;margin:14px 0;border-top:1px solid var(--gs-border);border-bottom:1px solid var(--gs-border)}
.dshm-gs-review-tabs button{display:flex;justify-content:space-between;align-items:center;gap:5px;min-height:38px;padding:8px;border:0;border-bottom:2px solid transparent;background:none;text-align:left;line-height:1.4;color:var(--gs-dim)}
.dshm-gs-review-tabs button[aria-selected=true]{color:var(--gs-accent);border-bottom-color:var(--gs-accent);background:var(--gs-accent-soft)}
.dshm-gs-review-tabs button span{font-variant-numeric:tabular-nums;font-size:11px}
.dshm-gs-actions.is-workspace{font-size:12px;letter-spacing:0}
.dshm-gs-actions.is-workspace h3{font-size:14px;margin-bottom:10px}
.dshm-gs-actions.is-workspace>details{border-top:1px solid var(--gs-border-soft);padding-top:10px;margin-top:12px}
.dshm-gs-actions.is-workspace .dshm-gs-action-row{padding:10px 0;margin:0;border-bottom:1px solid var(--gs-border-soft);gap:7px}
.dshm-gs-actions.is-workspace .dshm-gs-action-row>span:first-child{flex-basis:calc(100% - 80px);font-weight:600}
.dshm-gs-actions.is-workspace .dshm-gs-action-row>small{flex-basis:100%;color:var(--gs-dim)}
.dshm-gs-actions.is-workspace .dshm-gs-action-row>.dshm-btn{min-height:30px;font-size:11px}
.dshm-gs-review-evidence{flex:1 0 100%;min-width:0;padding:0;border:1px solid var(--gs-border);border-radius:6px;background:var(--gs-panel);overflow:hidden;overflow-wrap:anywhere}
.dshm-review-evidence-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--gs-border-soft);background:var(--gs-panel-2)}
.dshm-review-evidence-head h4{margin:0;font-size:12px}
.dshm-review-evidence-items{max-height:360px;overflow:auto;padding:0 12px;overscroll-behavior:contain}
.dshm-review-evidence-items p{white-space:pre-wrap;line-height:1.65}
.dshm-gs-review-evidence>.dshm-gs-action-row{display:flex;flex-wrap:wrap;padding:10px 12px!important;border-top:1px solid var(--gs-border-soft)!important}
.dshm-review-detail-actions{position:sticky;bottom:-18px;display:flex;flex-wrap:wrap;gap:8px;margin:14px -18px -18px;padding:12px 18px;border-top:1px solid var(--gs-border);background:var(--gs-panel)}
.dshm-review-detail .dshm-gs-action-fields{gap:10px}
.dshm-review-list{overflow-anchor:none}
.dshm-review-more{display:flex;justify-content:center;min-height:42px;padding:6px}
.dshm-entity-review-status{display:flex;align-items:center;gap:12px;min-height:30px;line-height:20px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dshm-entity-review-content{min-height:68px}
.dshm-gs-review-evidence article{padding:7px 0;border-bottom:1px solid var(--gs-border-soft)}
.dshm-gs-review-evidence article strong{display:block;font-size:12px;line-height:1.5}
.dshm-gs-review-evidence article small{color:var(--gs-dim)}
.dshm-gs-review-evidence .dshm-gs-action-row{border:0}
.dshm-gs-actions.is-workspace .dshm-gs-sec{padding:8px 0;border:0;border-bottom:1px solid var(--gs-border);border-radius:0;background:none}
.dshm-gs-review-evidence>summary{cursor:pointer;font-weight:600}
.dshm-review-workspace{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:hidden}
.dshm-review-head{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:14px 18px;border-bottom:1px solid var(--gs-border);flex-shrink:0}
.dshm-review-head h2{margin:0;font-size:16px;font-weight:650}
.dshm-review-head>.dshm-gs-action-fields{display:flex;align-items:center;gap:8px;margin:0}
.dshm-review-head>.dshm-gs-action-fields{white-space:nowrap;flex-shrink:0}
.dshm-review-head>.dshm-gs-action-fields select{max-width:260px}
.dshm-review-head>input{flex:1;min-width:160px;max-width:340px}
.dshm-review-workspace>.dshm-gs-review-tabs{display:flex;flex-wrap:wrap;gap:16px;margin:0;padding:0 18px;border-top:0;flex-shrink:0}
.dshm-review-workspace>.dshm-gs-review-tabs button{min-height:44px;gap:12px;padding:10px 4px}
.dshm-review-batch{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-height:55px;padding:10px 18px;background:var(--gs-panel-2);border-bottom:1px solid var(--gs-border);flex-shrink:0}
.dshm-review-batch label{display:flex;align-items:center;gap:6px;margin-right:6px}
.dshm-review-batch select{max-width:190px}
.dshm-review-batch select[aria-label]{min-width:90px}
.dshm-gs.is-review .dshm-gs-topbar>.is-graph-control{display:none}
.dshm-gs.is-manage .dshm-gs-topbar>.is-graph-control,.dshm-gs.is-manage .dshm-gs-topbar>.dshm-gs-popwrap{display:none}
.dshm-review-notice{white-space:pre-wrap;padding:8px 18px;max-height:100px;overflow:auto;border-bottom:1px solid var(--gs-border)}
.dshm-review-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(280px,36%);flex:1;min-height:0;overflow:hidden}
.dshm-review-list{min-width:0;overflow:auto}
.dshm-review-table-head,.dshm-review-row{display:grid;grid-template-columns:28px minmax(170px,1fr) 80px 120px;gap:12px;align-items:center;padding:10px 18px;min-width:460px;border-bottom:1px solid var(--gs-border-soft)}
.dshm-review-table-head{position:sticky;top:0;z-index:2;background:var(--gs-panel);color:var(--gs-dim);font-size:11px}
.dshm-review-row{min-height:52px}
.dshm-review-row:hover,.dshm-review-row.is-selected{background:var(--gs-accent-soft)}
.dshm-review-row>span{font-size:11px;color:var(--gs-dim);overflow-wrap:anywhere}
.dshm-review-name{border:0;padding:0;background:none;text-align:left;font-weight:600;line-height:1.5;overflow-wrap:anywhere}
.dshm-review-detail{min-width:0;overflow:auto;padding:18px;border-left:1px solid var(--gs-border);background:var(--gs-panel)}
.dshm-review-detail h3{font-size:15px;line-height:1.5;overflow-wrap:anywhere}
.dshm-review-detail>.dshm-btn{margin:8px 6px 8px 0}
.dshm-review-detail .dshm-gs-review-evidence{margin:10px 0}
.dshm-review-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 18px;border-top:1px solid var(--gs-border);color:var(--gs-dim);font-size:11px;flex-shrink:0}
.dshm-review-empty{padding:28px 18px;color:var(--gs-dim)}
@media (max-width:760px){.dshm-gs.is-review{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) 28px}.dshm-gs.is-review .dshm-gs-review-page{grid-column:1;grid-row:2}.dshm-gs.is-review .dshm-gs-status{grid-row:3}.dshm-review-head{padding:12px;gap:8px}.dshm-review-head>.dshm-gs-action-fields{flex-basis:100%}.dshm-review-head>.dshm-gs-action-fields select{max-width:100%}.dshm-review-body{grid-template-columns:minmax(0,1fr);overflow:auto}.dshm-review-detail{border-left:0;border-top:1px solid var(--gs-border);overflow:visible}.dshm-review-list{max-height:40vh;min-height:100px}.dshm-review-batch{padding:8px 12px}.dshm-review-workspace>.dshm-gs-review-tabs{gap:6px;padding:0 10px}.dshm-review-workspace>.dshm-gs-review-tabs button{gap:6px;font-size:11px}}
@media (max-width:760px){.dshm-gs-branch,.dshm-gs-br-resizer{display:none}}
/* 关系图谱是沉浸式页面：解除 980px/1180px 宽度锁，可一键收起 WebUI 左导航腾满宽度 */
.dshm-root.is-graph-wide{padding:0}
.dshm-root.is-graph-wide .dshm-head{display:none}
.dshm-root.is-graph-wide .dshm-page{gap:0;min-height:0}
.dshm-root.is-graph-wide .dshm-gs{border:1px solid var(--gs-border);border-radius:var(--gs-radius);height:calc(100dvh - 96px);min-height:560px;box-shadow:var(--gs-shadow-sm)}
/* 贴在左导航右边缘的收起小块；收起后导航缩成 20px 窄条，把手本身始终可见 */
.dshm-root.is-graph-wide .dshm-nav-handle{position:absolute;right:0;top:50%;transform:translateY(-50%);width:20px;height:56px;display:grid;place-items:center;border:1px solid var(--gs-border);border-right:0;border-radius:8px 0 0 8px;background:var(--gs-panel);color:var(--gs-dim);font-size:15px;z-index:30;box-shadow:var(--gs-shadow-sm)}
.dshm-root.is-graph-wide .dshm-nav-handle:hover{color:var(--gs-accent);border-color:var(--gs-accent)}
/* 收起/展开要有过渡；窄条状态下隐藏外壳的“记忆工作室”竖排小字 */
.dshm-root.is-graph-wide .dshm-nav{transition:width .22s ease,min-width .22s ease,padding .22s ease}
.dshm-root.is-graph-wide .dshm-shell{transition:grid-template-columns .22s ease}
html[data-standalone] .stage{transition:padding-left .22s ease,padding-right .22s ease}
/* 关系图谱独占一屏：内容区只留 8px 呼吸，隐藏外壳 footer，工作台整体上移并加高 */
html[data-standalone]:has(.dshm-root.is-graph-wide) .stage{padding-top:8px;padding-bottom:8px}
html[data-standalone]:has(.dshm-root.is-graph-wide) .foot{display:none}
.dshm-root.is-graph-navless .dshm-nav::before{display:none}
/* 宿主内嵌：左导航是 grid 的一列，收起后只剩窄条 */
.dshm-root.is-graph-wide .dshm-shell{display:grid;max-width:none;gap:0;grid-template-columns:158px minmax(0,1fr);align-items:stretch;width:100%}
.dshm-root.is-graph-navless .dshm-shell{grid-template-columns:20px minmax(0,1fr)}
.dshm-root.is-graph-navless .dshm-nav{display:flex;width:20px;min-width:20px;padding:0;overflow:visible}
.dshm-root.is-graph-navless .dshm-nav>*:not(.dshm-nav-handle){display:none}
.dshm-root.is-graph-navless .dshm-nav-handle{border-right:1px solid var(--gs-border);border-radius:0}
/* 独立 WebUI：外壳本来是 block + 固定左栏，只需解除内容列上限 */
html[data-standalone] .dshm-root.is-graph-wide .dshm-shell{display:block;max-width:none}
html[data-standalone] .dshm-root.is-graph-wide .dshm-page{max-width:none;margin:0}
html[data-standalone] .dshm-root.is-graph-navless .dshm-nav{width:20px;min-width:20px;padding:0;overflow:visible}
html[data-standalone]:has(.dshm-root.is-graph-navless) .stage{padding-left:28px;padding-right:16px}
.dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-shell{display:flex;flex-direction:column;height:100%;min-height:0;max-width:none}
.dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-page{flex:1;min-height:0;overflow:hidden}
.dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-gs{height:100%;min-height:0}
/* The sidebar's context-scope form: a collapsed card instead of four bare
   inputs and a browser-default button. */
.dshm-scope{width:100%;margin:0 0 10px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05));overflow:hidden;flex-shrink:0}
.dshm-scope>summary{display:flex;align-items:center;gap:7px;padding:9px 12px;list-style:none;cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));transition:color .18s ease}
.dshm-scope>summary::-webkit-details-marker{display:none}
.dshm-scope>summary::before{content:"";width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .2s ease;margin-right:1px}
.dshm-scope[open]>summary::before{transform:rotate(45deg)}
.dshm-scope>summary:hover{color:var(--dsw-alias-label-primary,inherit)}
.dshm-scope>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:-2px}
.dshm-scope-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:0 12px 12px}
.dshm-prompt-scope{min-width:0;margin:12px 0 0;padding:12px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
.dshm-prompt-scope>legend{padding:0;font-size:12px;font-weight:600}
.dshm-prompt-scope>.dshm-scope-form{padding:0}
.dshm-sidebar-switches{display:grid;gap:10px;margin:10px 0}
.dshm-scope-field{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-scope-field>span{display:block;min-height:15px}
.dshm-tab-body>*{flex-shrink:0}
.dshm-scope-field input{height:32px;min-width:0;padding:0 10px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:9px;background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;outline:none;transition:border-color .18s ease,box-shadow .18s ease}
.dshm-scope-field input:focus{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 16%,transparent)}
.dshm-scope-actions{grid-column:1/-1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
.dshm-scope-hint{grid-column:1/-1;margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-scope-note{font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}

.dshm-session-form{container-type:inline-size;display:grid;gap:16px;min-width:0}
.dshm-session-row{display:flex;align-items:end;gap:10px;min-width:0}
.dshm-session-row>.dshm-scope-field{flex:1}
.dshm-session-row>.dshm-btn{flex:0 0 auto;align-self:end;white-space:normal;max-width:100%}
.dshm-session-options{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px 20px;align-items:center}
.dshm-session-switch{display:flex;align-items:center;justify-content:flex-start;gap:10px;min-width:0;font-size:12px}
.dshm-session-options>.dshm-scope-field{grid-column:1/-1}
.dshm-session-form>.dshm-scope{margin:0}
.dshm-session-footer{display:flex;justify-content:flex-end}
.dshm-library-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.dshm-library-identity{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.dshm-library-actions{display:flex;flex-wrap:wrap;gap:6px;min-width:0;max-width:100%}
.dshm-library-scope{overflow-wrap:anywhere}
.dshm-entity-review-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px}
.dshm-entity-review-toolbar>select{flex:1;min-width:0;max-width:100%}
.dshm-entity-review-list{display:grid;gap:12px;min-width:0}
.dshm-entity-review-card{display:grid;gap:10px;min-width:0;padding:12px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:8px;overflow-wrap:anywhere}
.dshm-entity-review-head,.dshm-entity-review-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.dshm-entity-review-pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:12px}
.dshm-entity-review-auto{margin-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding-top:12px;min-width:0}
.dshm-entity-review-auto>summary{cursor:pointer;font-size:12px;font-weight:600;line-height:1.5}
.dshm-entity-review-auto .dshm-entity-review-list{margin-top:12px}
@container (max-width:520px){.dshm-session-row{flex-wrap:wrap}.dshm-session-row>.dshm-scope-field{flex-basis:100%}.dshm-session-row>.dshm-btn{margin-left:auto}.dshm-session-options{grid-template-columns:minmax(0,1fr)}}
.dshm-help-guide{display:grid;grid-template-columns:minmax(150px,1fr) minmax(0,2.4fr);gap:18px;align-items:start}
.dshm-help-steps{list-style:none;margin:0;padding:0;display:grid;gap:5px}
.dshm-help-steps button{display:flex;align-items:center;gap:8px;width:100%;min-height:38px;padding:8px;text-align:left;white-space:normal;overflow-wrap:anywhere;line-height:1.5;border:1px solid transparent;border-radius:6px;background:transparent;color:inherit;font-size:12px;cursor:pointer}
.dshm-help-steps button[aria-current="step"]{border-color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 9%,transparent)}
.dshm-help-steps button:focus-visible,.dshm-help-topics button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
.dshm-help-number{display:grid;place-items:center;flex:0 0 22px;height:22px;border:1px solid var(--dsw-alias-border-l2,#888);border-radius:50%;font-size:11px}
.dshm-help-lesson{min-width:0;border-left:1px solid var(--dsw-alias-border-l1,#ddd);padding-left:18px}
.dshm-help-lesson h3{font-size:15px;line-height:1.5;margin:5px 0 10px}
.dshm-help-lesson p,.dshm-help-lesson dd{font-size:12.5px;line-height:1.75;overflow-wrap:anywhere;white-space:pre-wrap}
.dshm-help-lesson p{margin:0 0 12px}
.dshm-help-lesson dl{margin:0}
.dshm-help-lesson dt{font-size:12px;font-weight:650;margin:12px 0 3px}
.dshm-help-lesson dd{margin:0 0 8px;color:var(--dsw-alias-label-secondary,#777)}
.dshm-help-progress{font-size:11px;color:var(--dsw-alias-label-secondary,#777)}
.dshm-help-actions,.dshm-help-topics{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.dshm-help-topics button{min-height:32px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:5px;background:transparent;color:inherit;font:inherit;font-size:12px;padding:5px 9px;cursor:pointer}
.dshm-help-copy-note{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary,#777)}
.dshm-diag-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:12px 18px;margin:0 0 16px}
.dshm-diag-facts>div{min-width:0}
.dshm-diag-facts dt{font-size:11px;color:var(--dsw-alias-label-secondary,#777);margin:0 0 3px}
.dshm-diag-facts dd{font-size:12.5px;line-height:1.6;overflow-wrap:anywhere;white-space:pre-wrap;margin:0}
.dshm-diag-head,.dshm-diag-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.dshm-diag-head{justify-content:space-between}
.dshm-diag-layer{border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding:12px 0;min-width:0}
.dshm-diag-layer h3{font-size:12.5px;margin:0;overflow-wrap:anywhere}
.dshm-diag-layer p,.dshm-diag-note{font-size:12px;line-height:1.65;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#777);margin:6px 0}
.dshm-diag-details{margin-top:8px;min-width:0;font-size:12px}
.dshm-diag-details summary{cursor:pointer;line-height:1.6;overflow-wrap:anywhere}
.dshm-diag-details pre{margin:8px 0 0;font-family:var(--dshm-mono);font-size:11px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;max-height:420px;overflow:auto}
.dshm-diag-code{font-family:var(--dshm-mono);font-size:11px;overflow-wrap:anywhere;min-width:0}
@container (max-width:620px){.dshm-help-guide{grid-template-columns:minmax(0,1fr)}.dshm-help-steps{grid-template-columns:repeat(2,minmax(0,1fr))}.dshm-help-lesson{border-left:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding:14px 0 0}}
.dshm-media{margin:10px 0;min-width:0;flex:0 0 auto;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
.dshm-media-toggle{display:flex;align-items:center;gap:7px;width:100%;min-height:36px;padding:7px 0;border:0;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:600;text-align:left;cursor:pointer}
.dshm-media-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#635bff);outline-offset:2px;border-radius:4px}
.dshm-media-toggle:hover{color:var(--dsw-alias-brand-text,inherit)}
.dshm-media-count{font-size:11px;color:var(--dsw-alias-label-secondary,inherit)}
.dshm-media-chevron{display:flex;margin-left:auto;transition:transform .22s ease}
.dshm-media.is-open .dshm-media-chevron{transform:rotate(180deg)}
.dshm-media-region{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows .24s cubic-bezier(.22,1,.36,1),opacity .18s ease,visibility 0s .24s}
.dshm-media.is-open .dshm-media-region{grid-template-rows:1fr;opacity:1;visibility:visible;transition-delay:0s}
.dshm-media-clip{min-height:0;overflow:hidden}
.dshm-media-grid{display:flex;flex-wrap:wrap;gap:10px;padding:4px 0 10px}
.dshm-media-grid figure{margin:0;width:240px;max-width:100%;min-width:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:6px}
.dshm-media-frame{display:grid;place-items:center;aspect-ratio:4/3;overflow:hidden;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.dshm-media-grid img{display:block;width:100%;height:100%;min-height:0;object-fit:contain}
.dshm-media-grid figcaption{padding:7px 9px;border-top:1px solid var(--dsw-alias-border-l1,#ddd);font-size:12px;line-height:1.55;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,inherit)}
.dshm-media-badge{display:inline-flex;align-items:center;gap:4px;vertical-align:middle}
.dshm-relation-field{display:grid;gap:5px;margin:10px 0}
.dshm-relation-field textarea{font:inherit;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2,#777);border-radius:4px;padding:8px;resize:vertical;max-width:100%}
/* Layout and type scale follow the plugin's reference surface (dsh-any-background):
   a 158px rail with a brand tile and a brand-tinted sliding indicator, a page
   header with an overline, 16px cards, and container queries rather than a
   hardcoded breakpoint. Every colour is a host token so a custom theme carries. */
.dshm-root{position:relative;box-sizing:border-box;color:var(--dsw-alias-label-primary,inherit);padding:22px 26px;width:100%;min-width:0;container-type:inline-size;font-family:inherit;animation:dshm-fade-in .35s ease both;--dshm-mono:ui-monospace,"Cascadia Mono","SF Mono",Consolas,monospace}
.dshm-root *,.dshm-root *::before,.dshm-root *::after{box-sizing:border-box}
.dshm-root button{font-family:inherit}

.dshm-shell{display:grid;grid-template-columns:158px minmax(0,1fr);gap:26px;align-items:start;width:100%;max-width:980px;margin:0 auto}
.dshm-nav{position:sticky;top:0;display:flex;flex-direction:column;gap:18px;min-width:0}
.dshm-brand{display:flex;align-items:center;gap:10px;padding:2px 6px}
/* 图标自己带底色。这里再铺一层 brand-primary，在拿不到宿主的品牌色或图标 404 时
   就会留下一块纯色方块（浅色主题下是黑块），所以底与阴影都交给图片本身。 */
.dshm-brand-tile{width:30px;height:30px;flex:none;border-radius:9px;display:grid;place-items:center;color:var(--dsw-alias-brand-text,var(--dsw-alias-label-primary-inverted,#fff));background:transparent;box-shadow:none}
.dshm-brand-name{font-size:13px;font-weight:650;letter-spacing:.01em;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshm-brand-tag{font-size:9px;letter-spacing:.16em;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));text-transform:uppercase}
.dshm-nav-list{position:relative;display:flex;flex-direction:column;gap:var(--dshm-nav-gap,4px)}
.dshm-nav-ind{position:absolute;left:0;right:0;top:0;height:var(--dshm-nav-h,38px);border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 25%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 13%,transparent);transition:transform .38s cubic-bezier(.22,1,.36,1);pointer-events:none}
.dshm-nav-item{position:relative;z-index:1;display:flex;align-items:center;gap:10px;height:var(--dshm-nav-h,38px);padding:0 12px;border:0;background:none;border-radius:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font-size:13px;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:color .22s ease}
.dshm-nav-item:hover{color:var(--dsw-alias-label-primary,inherit)}
.dshm-nav-item.on{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600}
.dshm-nav-item svg{flex:none;transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
.dshm-nav-item:hover svg{transform:scale(1.14) rotate(-5deg)}
.dshm-nav-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
/* One tab strip for every "pick one of these" control — the sidebar's page row,
   the embedded settings rail, the prompt scope, the browser's active/archived
   split, the memory backend. is-row is the compact form used inside a page; it
   is also what the narrow sidebar surface flips the rail into, so the two
   never drift again. */
.dshm-nav-list.is-row{flex-direction:row;flex-wrap:wrap;gap:2px}
.dshm-nav-list.is-row .dshm-nav-ind{display:none}
.dshm-nav-list.is-row .dshm-nav-item{flex:none;height:30px;padding:0 10px;font-size:12px;gap:7px;border-radius:9px;transition:color .22s ease,background .2s ease,box-shadow .2s ease}
.dshm-nav-list.is-row .dshm-nav-item svg{width:14px;height:14px}
.dshm-nav-list.is-row .dshm-nav-item.on{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshm-nav-item:disabled{opacity:.45;cursor:default}
.dshm-nav-item:disabled:hover{color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-x{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font:inherit;font-size:14px;line-height:1;opacity:.6;cursor:pointer;transition:opacity .18s ease,background .18s ease,color .18s ease}
.dshm-x:hover{opacity:1;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-state-error-primary,#e5484d)}
.dshm-x:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}

/* 入场动画用 backwards 而非 both：both 会在动画结束后仍保留末帧的 transform
   （哪怕是单位矩阵），Chromium 据此给元素建立 containing block，把内部
   position:fixed 的抽屉遮罩困在页面列里——遮罩盖不住顶栏/侧栏、抽屉整体偏移。 */
.dshm-page{min-width:0;display:flex;flex-direction:column;gap:13px;animation:dshm-page-in .26s cubic-bezier(.22,1,.36,1) backwards}
.dshm-head{margin:2px 0 5px}
.dshm-overline{font-size:10.5px;font-weight:700;letter-spacing:.18em;text-transform:uppercase;color:var(--dsw-alias-brand-primary,#2563eb);opacity:.9}
.dshm-h1{margin:4px 0 0;font-size:21px;font-weight:700;letter-spacing:-.01em}
.dshm-desc{margin:6px 0 0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));max-width:56ch}

/* Cards. The inline style object still carries the colours; these add the motion
   and hover that inline styles cannot express. */
.dshm-card{transition:transform .28s ease,box-shadow .28s ease,border-color .28s ease}
.dshm-card:hover{transform:translateY(-2px);box-shadow:0 10px 28px -12px rgba(0,0,0,.28)}
.dshm-rise{animation:dshm-rise-in .34s cubic-bezier(.22,1,.36,1) backwards;animation-delay:calc(var(--d,0) * 38ms)}
.dshm-card-head{display:flex;align-items:flex-start;gap:11px}
.dshm-logrow.is-failed{border-left:2px solid var(--dsw-alias-state-error-primary,#c0392b);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 7%,transparent)}
.dshm-logrow.is-failed .dshm-logmsg{color:var(--dsw-alias-state-error-primary,#c0392b)}
.dshm-logrow.is-degraded{border-left:2px solid var(--dsw-alias-state-warn-label,#b7791f)}
.dshm-card-ico{width:32px;height:32px;flex:none;border-radius:10px;display:grid;place-items:center;color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,transparent)}
.dshm-card-title{font-size:13.5px;font-weight:600;line-height:1.3}
.dshm-card-sub{margin-top:3px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));max-width:60ch}
/* 连接与向量：大选择卡 + 分步卡片 + 一个显眼的主操作。原来把切换按钮塞在标题栏里，
   三个小按钮和状态标签挤在一行，既不好点也看不出主次。 */
.dshm-choice-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin-top:10px}
.dshm-choice{position:relative;display:flex;flex-direction:column;gap:5px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:14px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .18s ease,box-shadow .18s ease,background .18s ease,transform .18s ease}
.dshm-choice:hover:not(:disabled){transform:translateY(-1px);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 42%,transparent)}
.dshm-choice.on{border-color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,transparent);box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary,#2563eb)}
.dshm-choice:disabled{opacity:.6;cursor:not-allowed}
.dshm-choice-top{display:flex;align-items:center;gap:8px}
.dshm-choice-title{font-size:13.5px;font-weight:650;line-height:1.35}
.dshm-choice-hint{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-choice-mark{width:18px;height:18px;flex:none;border-radius:50%;display:grid;place-items:center;font-size:11px;font-weight:700;color:var(--dsw-alias-label-primary-inverted,#fff);background:var(--dsw-alias-brand-primary,#2563eb)}
.dshm-step{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));border-radius:14px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));display:flex;flex-direction:column;gap:8px}
.dshm-step-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshm-step-title{font-size:12.5px;font-weight:650;line-height:1.35}
.dshm-step-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshm-model-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:10px}
.dshm-model{min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));border-radius:8px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
.dshm-model-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:5px}
.dshm-model-footer{display:flex;flex-direction:column;gap:8px;margin-top:auto}
.dshm-model-sources{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-height:34px;font-size:12px}
.dshm-model-source-label{color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font-size:11.5px}
.dshm-model-sources .dshm-nav-list{min-width:0;flex-wrap:wrap}
.dshm-model-sources .dshm-nav-item{white-space:normal;overflow-wrap:anywhere}
.dshm-model-error{font-size:12px;color:var(--dsw-alias-label-error,#c0392b)}
.dshm-model .dshm-step-actions{min-height:34px}
.dshm-model .dshm-btn{max-width:100%;white-space:normal;overflow-wrap:anywhere}
.dshm-primary-lg{min-height:38px;padding:0 20px;font-size:13px;border-radius:11px}
.dshm-cta-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}
.dshm-rebuild{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 28%,transparent)}
.dshm-rebuild-bar{height:10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));overflow:hidden}
.dshm-rebuild-bar>span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,#2563eb);transition:width .32s ease}
.dshm-rebuild-meta{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-rebuild .dshm-vector-progress{display:flex;flex-direction:column;gap:6px}
.dshm-rebuild progress{width:100%;height:12px;border-radius:999px;appearance:none;-webkit-appearance:none;border:0;overflow:hidden;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14))}
.dshm-rebuild progress::-webkit-progress-bar{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));border-radius:999px}
.dshm-rebuild progress::-webkit-progress-value{background:var(--dsw-alias-brand-primary,#2563eb);border-radius:999px;transition:width .3s ease}
.dshm-rebuild progress::-moz-progress-bar{background:var(--dsw-alias-brand-primary,#2563eb);border-radius:999px}
.dshm-card-actions{margin-left:auto;display:flex;gap:8px;flex:none;align-items:center}

.dshm-root input:not([type=checkbox]):not([type=radio]):focus,.dshm-root textarea:focus,.dshm-root select:focus{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,transparent)}
.dshm-consolidation{min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));border-radius:16px;padding:10px 12px;margin-top:12px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04))}
.dshm-consolidation-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;width:100%;padding:0;border:0;background:transparent;cursor:pointer;text-align:left;color:inherit;font:inherit}
.dshm-consolidation-title{min-width:0;font-size:12.5px;font-weight:600;overflow-wrap:anywhere}
.dshm-consolidation-toggle{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
.dshm-consolidation-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:7px}
.dshm-consolidation-column,.dshm-consolidation-row{min-width:0}
.dshm-consolidation-column-head{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
.dshm-consolidation-failed{color:var(--dsw-alias-state-error-primary,#c0392b)}
.dshm-consolidation-rows{display:flex;flex-direction:column;gap:8px}
.dshm-consolidation-identity{display:flex;gap:6px;align-items:center;min-width:0}
.dshm-consolidation-identity>span:first-child{flex-shrink:0}
.dshm-consolidation-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.dshm-consolidation-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-top:3px}
.dshm-consolidation-time{min-width:0;font-size:11px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
.dshm-consolidation-message{font-size:11px;margin-top:3px;overflow-wrap:anywhere;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
.dshm-consolidation-latest{margin-top:7px}
.dshm-btn:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 5px 14px -6px rgba(0,0,0,.32)}
.dshm-btn:active:not(:disabled){transform:translateY(0) scale(.97);box-shadow:none}
.dshm-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
.dshm-toggle{transition:background .28s ease,border-color .28s ease}
.dshm-toggle-knob{transition:transform .28s cubic-bezier(.22,1,.36,1)}
.dshm-error{color:var(--dsw-alias-state-error-primary,#c0392b);font-size:12px;line-height:1.6}
.dshm-muted{font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-subhead{margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));letter-spacing:.02em}
.dshm-chart{display:block;width:100%;height:auto;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-stats-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:8px;margin:2px 0}
.dshm-stat{padding:9px 11px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05))}
.dshm-stat-v{font-size:20px;font-weight:650;line-height:1.15;font-variant-numeric:tabular-nums}
.dshm-stat-k{margin-top:3px;font-size:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-stat-note{margin-top:2px;font-size:10.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
.dshm-status{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));flex-wrap:wrap;margin-bottom:2px}
.dshm-prompt-layout{display:grid;grid-template-columns:minmax(140px,190px) minmax(0,1fr);gap:16px;align-items:start}
.dshm-prompt-pages-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}
.dshm-prompt-pages{min-width:0}
.dshm-prompt-new{display:flex;gap:4px;margin-top:4px}
.dshm-prompt-body{min-width:0}
.dshm-prompt-head{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;flex-wrap:wrap}
.dshm-prompt-meta{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.dshm-prompt-actions{display:flex;gap:6px;flex-shrink:0;margin-left:auto}
/* 单一响应式通道：@container 同时覆盖宿主侧栏与独立页，不再与 @media 双轨重复。
   窄屏规则只作用于容器后代——容器自身不可自查询（原 .dshm-root 规则已删除）。 */
@container (max-width:900px){
  .dshm-prompt-layout{grid-template-columns:minmax(0,1fr)}
  .dshm-prompt-pages{flex-direction:row;flex-wrap:wrap;gap:2px}
  .dshm-prompt-pages>div{flex:none}
  .dshm-prompt-new{max-width:240px}
  .dshm-graph-stage{grid-template-columns:minmax(0,1fr)}
}
@container (max-width:620px){
  .dshm-shell{grid-template-columns:minmax(0,1fr);gap:14px}  .dshm-nav{position:static;gap:10px}
  .dshm-brand{padding:0 2px}
  .dshm-nav-list{flex-direction:row;flex-wrap:wrap;gap:2px}
  .dshm-nav-ind{display:none}
  .dshm-nav-item{flex:none;height:32px;padding:0 10px;font-size:12px}
  .dshm-nav-item.on{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
  .dshm-h1{font-size:18px}
}
@container (max-width:480px){
  .dshm-prompt-meta{flex-basis:100%}
  .dshm-prompt-actions{width:100%;justify-content:flex-end;margin-left:0}
  .dshm-page{gap:10px}
  .dshm-overline{font-size:10px}
  .dshm-h1{font-size:17px}
  .dshm-desc{font-size:12px}
}

/* Sidebar surface: the panel is narrow and scrolls. The rail carries is-row in its
   own markup here, so only the page scroll and the type scale differ. */
[data-dshm-surface="sidebar"].dshm-root{padding:12px 12px 0;height:100%;min-height:0;overflow:hidden}
[data-dshm-surface="sidebar"] .dshm-shell{display:flex;flex-direction:column;align-items:stretch;gap:11px;height:100%;min-height:0;max-width:none}
[data-dshm-surface="sidebar"] .dshm-nav{position:static;gap:8px;flex:none}
[data-dshm-surface="sidebar"] .dshm-brand{padding:0 2px}
[data-dshm-surface="sidebar"] .dshm-brand-tile{width:24px;height:24px;border-radius:7px}
[data-dshm-surface="sidebar"] .dshm-page{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding-bottom:16px;scrollbar-width:thin;gap:10px}
[data-dshm-surface="sidebar"] .dshm-h1{font-size:17px}
[data-dshm-surface="sidebar"] .dshm-desc{font-size:12px}
[data-dshm-surface="sidebar"] .dshm-card{padding:12px}

@keyframes dshm-fade-in{from{opacity:0}to{opacity:1}}
@keyframes dshm-page-in{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@keyframes dshm-rise-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){
  .dshm-root *,.dshm-root *::before,.dshm-root *::after{animation-duration:.01ms!important;animation-delay:0ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;transition-delay:0ms!important}
}

/* ── 窄屏（手机）层 ───────────────────────────────────────────────────────
   目标是「像原生 App」而不是「把桌面版压窄」：
   · 导航变成单行、可横向滑动的胶囊标签，当前页是实心高亮；
   · 所有可点控件抬到 44px 触控高度，开关扩大隐形热区；
   · 「标签 + 控件」在窄屏改为上下两行，控件占满整行；
   · 记忆详情抽屉改成底部弹出面板，操作按钮固定在面板底部。
   用容器查询同时覆盖三种宽度来源：宿主设置页（.dshm-root）、侧栏面板（.dshm-tab）、
   独立 WebUI（.dshm-root）。.dshm-root.dshm-root 是为了压过独立壳的 html[data-standalone] 规则。
   规则写在 UI_CSS 末尾，靠源码顺序压过前面的同名规则。 */
@keyframes dshm-sheet-in{from{transform:translateY(46px);opacity:0}to{transform:none;opacity:1}}
@keyframes dshm-sheet-out{from{transform:none;opacity:1}to{transform:translateY(30px);opacity:0}}
@container (max-width:620px){
  /* 页面底色与内边距：侧栏面板几乎贴边，宿主设置页留出卡片呼吸 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:14px 14px 30px}
  [data-dshm-surface="sidebar"]:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:10px 10px 0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-shell{gap:12px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-page{gap:12px;padding-bottom:8px;animation:dshm-fade-in .2s ease backwards}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-head{margin:2px 0 0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-overline{font-size:10px;letter-spacing:.16em}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-h1{font-size:22px;letter-spacing:-.02em}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-desc{font-size:13px;line-height:1.6;margin-top:5px;max-width:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-status{gap:6px 10px;font-size:12px;margin-top:8px}

  /* 导航：品牌行让位给横向标签条；标签条吸顶，滚动内容从它下面穿过。
 这里刻意不做 backdrop-filter：共享 UI 不许给大面积常驻表面加实时模糊
 （见 tests/webui.test.mjs「no always-on compositor drivers」）。 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav{
position:sticky;top:0;left:auto;right:auto;bottom:auto;width:auto;height:auto;
z-index:26;margin:0;padding:6px 0 8px;gap:0;border:0;border-radius:0;
/* 顶部标签条不铺底色：这里曾经用 --dsw-alias-bg-base 盖一层 96% 的底，浅色
   主题下就是一条明显比页面更白的横带（手机 WebUI 上尤其刺眼）。标签胶囊自身
   有底色，页面底色交给宿主，滚动的仍是下面独立的 .dshm-page。 */
background:transparent;
box-shadow:none;overflow:visible;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav::before{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav .dshm-brand{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row{
flex-direction:row!important;flex-wrap:nowrap!important;align-items:center;
gap:8px!important;padding:2px 0;overflow-x:auto;overflow-y:hidden;
-webkit-overflow-scrolling:touch;scrollbar-width:none;
scroll-snap-type:x proximity;scroll-padding:0 10px;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list::-webkit-scrollbar{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-ind{display:none!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item{
flex:0 0 auto;height:40px;min-height:40px;padding:0 15px;border-radius:999px;
gap:7px;font-size:13px;font-weight:550;scroll-snap-align:center;
background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));
border:1px solid transparent;
color:var(--dsw-alias-label-secondary,#5f6577);
-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item svg{width:15px;height:15px;opacity:.9}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item:hover{transform:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item.on{
background:var(--dsw-alias-brand-primary,#2563eb);
border-color:transparent;
color:var(--dsw-alias-brand-text,#fff);
font-weight:600;
box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item.on svg{opacity:1}
  /* is-row 子标签（私有/全局、状态、层级…）与主标签同一套胶囊规格；
 独立壳有一条更具体的高亮规则，这里用更高的选择器把它拉平。 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row .dshm-nav-item{
height:40px;min-height:40px;padding:0 14px;border-radius:999px;
background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));
border:1px solid transparent;color:var(--dsw-alias-label-secondary,#5f6577);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row .dshm-nav-item.on{
background:var(--dsw-alias-brand-primary,#2563eb);
border-color:transparent;
color:var(--dsw-alias-brand-text,#fff);
font-weight:600;
box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
  }

  /* 触摸反馈：胶囊按下缩放，墙上卡片按下轻压，给手指一个即时回应 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item{
transition:background-color .22s ease,color .22s ease,box-shadow .22s ease,
  transform .16s cubic-bezier(.34,1.56,.64,1);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item:active,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item:active{transform:scale(.95)}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item:active{transform:scale(.985)}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-btn:active:not(:disabled){transform:scale(.96)}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg{scroll-behavior:smooth}

  /* 卡片与分节 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card{padding:16px!important;border-radius:18px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-head{gap:10px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-ico{width:34px;height:34px;border-radius:11px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-title,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card h2{font-size:15.5px!important;letter-spacing:-.01em}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-sub{margin-top:4px!important;font-size:12.5px!important;line-height:1.6!important}
  /* 卡片右侧的批量操作：多个动作才整行下移，单个动作（如「刷新」）留在标题右侧，
 避免一整行只放两个字。 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions{gap:8px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions:has(>:nth-child(2)),
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions:has(>div>:nth-child(2)){
flex-basis:100%;width:100%;margin-left:0!important;justify-content:flex-end;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(2)){width:100%;justify-content:flex-end}
  /* 三个以上的批量操作排成两列等宽按钮，比一排长短不一的按钮更好点 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(3)){
display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(3))>.dshm-btn{width:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions .dshm-btn{flex:0 1 auto;min-width:0}
  /* 字段里的说明文字原本是 nowrap，窄屏会顶出卡片 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field span[style*="nowrap"]{white-space:normal!important;overflow-wrap:anywhere}

  /* 文件夹行与其中的双开关：标题独占一行，开关排成两列卡片式开关 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-row,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-session{
flex-direction:column;align-items:stretch!important;gap:10px!important;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main{width:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main strong,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main>div{
white-space:normal!important;overflow:visible!important;text-overflow:clip!important;overflow-wrap:anywhere;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switches{
display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px!important;width:100%;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switch{
display:flex!important;align-items:center;gap:8px;min-height:44px;padding:4px 10px;
border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:12px;
background:var(--dsw-alias-bg-layer-1,transparent);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switch>span{white-space:normal!important;font-size:12px}

  /* 触控尺寸：按钮 / 输入 / 下拉 / 关闭 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-btn{
height:auto!important;min-height:42px;padding:9px 16px!important;
border-radius:12px!important;font-size:13px!important;
-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input:not([type="checkbox"]):not([type="radio"]),
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) select{
height:44px!important;font-size:15px!important;border-radius:12px!important;
-webkit-tap-highlight-color:transparent;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-setting-input{height:44px!important;font-size:15px!important;border-radius:12px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) textarea{font-size:15px!important;border-radius:14px!important;padding:11px 12px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input[type="checkbox"],:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input[type="radio"]{width:20px;height:20px;flex:0 0 auto}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-x{width:40px;height:40px;font-size:22px;border-radius:12px;opacity:.8}
  /* 开关本体保持 42×24，用隐形伪元素把热区扩到 44px 以上 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-toggle{position:relative;touch-action:manipulation}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-toggle::after{content:"";position:absolute;inset:-11px -8px;border-radius:999px}

  /* 「标签 + 控件」：窄屏一律上下两行；开关行保持左右两端对齐（原生设置项样式） */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field{flex-direction:column;align-items:stretch!important;gap:8px;margin:12px 0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-field-label{min-width:0!important;font-size:12.5px;font-weight:600;line-height:1.4}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>select,
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-setting-input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-nav-list{width:100%;max-width:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle){
flex-direction:row;align-items:center;justify-content:space-between;
gap:14px;min-height:48px;margin:0;padding:4px 0;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle)>.dshm-field-label{font-size:13px;font-weight:550}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle)>.dshm-muted{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid{grid-template-columns:minmax(0,1fr)!important;column-gap:0!important;row-gap:2px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid>label{margin:0;min-height:0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid input:not([type="checkbox"]):not([type="radio"]),
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid select{max-width:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid .dshm-inbound-tools{height:44px!important;border-radius:12px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-note{font-size:12px!important;line-height:1.6!important;margin-top:6px!important}

  /* 「日期 / 层级 / 写入」这类行内表单：竖排、主按钮整行 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form{flex-direction:column;align-items:stretch!important;gap:10px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>select{width:100%!important;flex:1 1 auto!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>.dshm-btn{width:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form.dshm-inline-grid{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form.dshm-inline-grid>select{width:100%!important}

  /* 记忆墙筛选：标签 + 横向胶囊 + 整行下拉，和主标签同一套视觉语言 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group{
flex-direction:column!important;align-items:stretch!important;gap:8px!important;margin-top:12px!important;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group>span{font-size:11.5px;font-weight:600}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group>select{
flex:1 1 100%!important;width:100%!important;max-width:none!important;min-width:0!important;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg{
display:flex!important;flex-wrap:nowrap!important;align-items:center;
gap:8px!important;padding:0!important;width:100%;max-width:none!important;
border:0!important;background:transparent!important;border-radius:0!important;
overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg::-webkit-scrollbar{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item{
flex:0 0 auto;height:40px!important;min-height:40px!important;padding:0 14px!important;
border:1px solid transparent!important;border-radius:999px!important;
background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))!important;
color:var(--dsw-alias-label-secondary,#5f6577)!important;
font-size:13px!important;font-weight:550!important;line-height:1.2;
-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item[aria-selected="true"]{
background:var(--dsw-alias-brand-primary,#2563eb)!important;
color:var(--dsw-alias-brand-text,#fff)!important;font-weight:600!important;
box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
  }

  /* 提示词页签：允许换行，别让单行滚动把后面的页签藏到屏外 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages{
flex-wrap:wrap!important;overflow:visible!important;height:auto!important;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages>div{flex:0 0 auto;max-width:100%;gap:0!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages .dshm-x{width:32px;height:32px;font-size:18px;margin-left:-6px}

  /* 记忆墙：单列大卡 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-grid{grid-template-columns:minmax(0,1fr)!important;gap:12px;margin-top:14px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item{min-height:0!important;padding:16px!important;border-radius:18px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item>strong{font-size:16px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item>p{font-size:13px;line-height:1.6;-webkit-line-clamp:5}

  /* 列表条目：更宽松的留白，操作按钮不挤成一排小字 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-item{padding:14px;border-radius:14px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-list{gap:10px}

  /* 记忆详情：右侧抽屉 → 底部弹出面板 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-backdrop{justify-content:center;align-items:flex-end}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer{
width:100%;height:auto;max-height:90dvh;
padding:8px 18px 0;gap:12px;
border:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd);
border-radius:22px 22px 0 0;
box-shadow:0 -30px 70px -36px rgba(0,0,0,.55);
animation:dshm-sheet-in .42s cubic-bezier(.18,.89,.32,1.06) backwards;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer::before{
content:"";display:block;flex:none;width:42px;height:4px;margin:2px auto 0;
border-radius:999px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.35));
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-backdrop.is-closing>.dshm-drawer{animation:dshm-sheet-out .22s cubic-bezier(.4,0,1,1) both}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-title{font-size:19px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-actions{
position:sticky;bottom:0;z-index:2;margin:6px -18px 0;
padding:12px 18px calc(14px + env(safe-area-inset-bottom,0px));
background:var(--dsw-alias-bg-layer-1,#fff);
border-top:1px solid var(--dsw-alias-border-l1,#ddd);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-actions>.dshm-btn{flex:1 1 40%;min-height:44px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer .dshm-media-grid figure{width:100%}

  /* 侧栏记忆面板：开关变成原生设置项那种整行大热区 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top{padding:10px 12px 0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child{flex-wrap:wrap;gap:8px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child>div:first-child{flex:1 1 100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child>div:last-child{width:100%;justify-content:flex-end}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-body{padding:12px;gap:12px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches{
display:flex;flex-direction:column;gap:0;margin:10px 0;
border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:14px;
overflow:hidden;background:var(--dsw-alias-bg-layer-1,transparent);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches .dshm-session-switch{
display:flex;align-items:center;justify-content:space-between;
gap:12px;min-height:50px;padding:4px 12px;font-size:13px;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches .dshm-session-switch+.dshm-session-switch{
border-top:1px solid var(--dsw-alias-border-l1,#ddd);
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-scope-form{grid-template-columns:minmax(0,1fr)}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-consolidation-columns{grid-template-columns:minmax(0,1fr)}

  /* 统计与媒体 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stats-row{gap:10px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stat{padding:12px 14px;border-radius:14px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stat-v{font-size:24px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-diag-facts{grid-template-columns:minmax(0,1fr);gap:12px}

  /* 关系图谱工作台：顶栏收成三行，控件抬到 38px，画布占满剩余高度 */
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs{height:calc(100dvh - 170px);min-height:460px;border-radius:16px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar{padding:8px 10px;gap:8px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-brand{gap:8px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-brand-txt{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg{
order:1;flex:1 1 auto;min-width:0;height:38px;justify-content:stretch;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg button{flex:1 1 0;height:32px;font-size:12px;padding:0 6px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>select.is-graph-control{
order:2;flex:1 1 100%;max-width:none;height:38px;
font-size:12.5px;border-radius:10px;
  }
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-domain{order:3;flex:1 1 calc(50% - 4px);min-width:0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-search{order:4;flex:1 1 calc(50% - 4px);max-width:none;min-width:0}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar .dshm-gs-field{height:38px!important;font-size:12.5px!important;border-radius:10px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg.is-graph-control{order:5;flex:1 1 100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-popwrap{order:6;margin-left:auto}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-btn{order:7;height:38px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-btn{height:38px;font-size:12px;border-radius:10px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-btn.icon{width:38px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-divider,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-themechip,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-spacer{display:none}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-canvas-tools{left:8px;bottom:8px;gap:6px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-zoombar button{width:34px;height:34px;font-size:15px;border-radius:9px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-legendbtn{min-height:34px;padding:0 12px;font-size:12px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-rail button{width:38px;height:38px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-thead,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-row{min-width:420px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-add{padding:10px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-foot{padding:10px 12px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-inspector{width:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-canvas{height:56vh;min-height:280px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools{gap:8px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>select{flex:1 1 100%!important;width:100%!important;max-width:none!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>input[type="search"]{flex:1 1 100%!important;width:100%!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-nav-list{flex:1 1 100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-graph-tools{width:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-btn{min-height:40px}
}

/* 更窄（小屏手机）：再让出一点空间，操作区只保留最必要的列 */
@container (max-width:430px){
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:12px 12px 26px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-h1{font-size:20px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card{padding:14px!important;border-radius:16px!important}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item{height:38px;min-height:38px;padding:0 13px;font-size:12.5px}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stats-row{grid-template-columns:repeat(2,minmax(0,1fr))}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-action-row>span:first-child,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-actions.is-workspace .dshm-gs-action-row>span:first-child{flex-basis:100%}
  :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages{grid-template-columns:minmax(0,1fr)}
}

/* 容器自身不能参与自己的容器查询：宿主设置页的根内边距只能借视口宽度收紧
   （手机上设置面板与视口同宽）。独立壳的根内边距本来就是 0，不受影响。 */
@media (max-width:620px){
  .dshm-root[data-dshm-surface="dialog"]{padding:14px 14px 26px}
}

/* 新会话记忆询问（及同款 Modal）：手机窄屏改成底部抽屉，控件单列、按钮整行可点。
   它挂在独立 root 上（没有 .dshm-root 容器），所以只能走 @media，不能进 @container。
   手机端 web 面板可能被原生界面盖住，这个弹窗在小屏上仍必须读得清、点得到。 */
@media (max-width:560px){
  .dshm-modal-overlay{align-items:flex-end!important;padding:0!important}
  .dshm-modal{width:100%!important;max-width:none!important;max-height:92vh!important;max-height:92dvh!important;border-radius:18px 18px 0 0!important;padding:16px 14px calc(12px + env(safe-area-inset-bottom,0px))!important}
  .dshm-modal-title{font-size:15px!important;margin:0 0 8px!important;line-height:1.35}
  .dshm-modal .dshm-modal-footer{position:sticky;bottom:0;margin-top:12px!important;padding-top:10px;background:inherit;flex-wrap:wrap}
  .dshm-modal .dshm-modal-footer>.dshm-btn{flex:1 1 0;min-height:42px;justify-content:center;font-size:14px}
  .dshm-modal .dshm-prompt-domain{width:100%!important;flex:1 1 auto!important;min-height:42px}
  .dshm-modal .dshm-prompt-card{padding:11px 12px 11px 32px!important;border-radius:12px!important;gap:2px}
  .dshm-modal .dshm-prompt-card>span:first-child{top:14px!important;left:10px!important}
  .dshm-modal .dshm-prompt-card>strong{font-size:13.5px}
  .dshm-modal .dshm-prompt-card>span:last-child{line-height:1.5}
  .dshm-modal .dshm-prompt-advanced{margin-top:12px}
  .dshm-modal .dshm-prompt-advanced summary{padding:6px 0;font-size:12.5px}
  .dshm-modal .dshm-prompt-remember{min-height:40px;align-items:center}
  .dshm-modal .dshm-prompt-scope{margin-top:10px!important;padding-top:10px!important}
  .dshm-modal .dshm-scope-form{grid-template-columns:minmax(0,1fr)!important;gap:8px!important}
  .dshm-modal .dshm-scope-field input{height:38px!important;font-size:13px!important}
  .dshm-modal select,.dshm-modal input[type=text],.dshm-modal input:not([type]){max-width:100%!important}
}
@media (max-width:560px) and (max-height:680px){
  .dshm-modal{max-height:96vh!important;max-height:96dvh!important}
  .dshm-modal .dshm-prompt-card>span:last-child{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
}
`



export {
  V,
  S,
  NAV_ITEM_H,
  NAV_GAP,
  UI_CSS,
}
