import { h } from '../constants.js'
import { S, V } from '../theme.js'

function buildPromptCards(t, folder) {
  const privateBlocked = folder ? folder.useLibrary === false : false
  const globalBlocked = folder ? folder.useGlobal === false : false
  return [
    {
      id: 'none',
      title: t('memOffTitle'),
      desc: t('memOffDesc'),
      disabled: false,
    },
    {
      id: 'auto',
      title: t('memPrivateTitle'),
      desc: privateBlocked ? t('memBlockedByFolder') : t('memPrivateDesc'),
      disabled: privateBlocked,
    },
    {
      id: 'global',
      title: t('memGlobalTitle'),
      desc: globalBlocked ? t('memBlockedByFolder') : t('memGlobalDesc'),
      disabled: globalBlocked,
    },
    {
      id: 'both',
      title: t('memBothTitle'),
      desc: privateBlocked || globalBlocked ? t('memBlockedByFolder') : t('memBothDesc'),
      disabled: privateBlocked || globalBlocked,
    },
  ]
}

function renderPromptCards(t, folder, choice, busy, onChoose) {
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 } },
    buildPromptCards(t, folder).map((card) => h('button', {
      key: card.id,
      type: 'button',
      role: 'radio',
      className: 'dshm-prompt-card',
      'aria-checked': choice === card.id,
      disabled: busy || card.disabled,
      onClick: () => onChoose(card.id),
      style: {
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 3,
        textAlign: 'left',
        width: '100%',
        padding: '11px 14px 11px 34px',
        borderRadius: 10,
        border: `1px solid ${choice === card.id ? V.accent : V.border}`,
        background: choice === card.id ? V.accentSoft : 'transparent',
        color: 'inherit',
        cursor: card.disabled ? 'default' : 'pointer',
        opacity: card.disabled ? 0.5 : 1,
      },
    },
    h('span', {
      style: {
        position: 'absolute', left: 12, top: 15, width: 14, height: 14,
        borderRadius: '50%', border: `1.5px solid ${choice === card.id ? V.accent : V.border}`,
      },
    }, choice === card.id ? h('span', { style: { position: 'absolute', inset: 3, borderRadius: '50%', background: V.accent } }) : null),
    h('strong', { style: { fontSize: 13 } }, card.title),
    h('span', { style: { ...S.muted, lineHeight: 1.55 } }, card.desc))))
}

export {
  buildPromptCards,
  renderPromptCards,
}
