import { h } from '../constants.js'
import { libraryOptionLabel } from '../session-scope.js'
import { S } from '../theme.js'
import { Field, domainText } from '../ui-primitives.js'
import { CONTEXT_SCOPE_FIELDS } from './context.js'

function renderDomainSelector(t, domains, domain, busy, onDomainChange) {
  return h('div', { style: { marginTop: 12 } },
    h(Field, { label: t('domain'), hint: t('domainPromptHint'), controlOnly: true },
      h('select', {
        // 只让选择器自己那块可点：早先 flex:1 会把整行都撑成它的点击区，
        // 弹窗里看起来像「领域」占了半屏，点空白也会展开下拉。
        className: 'dshm-prompt-domain',
        style: { ...S.input, flex: '0 0 auto', width: 200 },
        'aria-label': t('domain'),
        value: domain,
        disabled: busy,
        onChange: (event) => onDomainChange(event.target.value),
      }, [...new Set([...(domains || []), domain])].map((value) => h('option', { key: value, value }, domainText(t, value))))))
}

function renderScopeFieldset(t, memoryContext, busy, onFieldChange) {
  return h('fieldset', { className: 'dshm-prompt-scope', disabled: busy },
    h('legend', null, t('contextScope')),
    h('div', { className: 'dshm-scope-form' },
      CONTEXT_SCOPE_FIELDS.map((key) => h('label', { key, className: 'dshm-scope-field' },
        h('span', null, t(key)),
        h('input', {
          name: key,
          'aria-label': t(key),
          maxLength: 128,
          value: memoryContext[key] || '',
          onChange: (event) => onFieldChange(key, event.target.value),
        }))),
      h('p', { className: 'dshm-scope-hint' }, t('contextScopeHint'))))
}

function renderAdvancedLibraryPicker(t, libraries, pick, libraryId, newName, onPickChange, onLibraryChange, onNameChange) {
  return h('details', { className: 'dshm-prompt-advanced', style: { marginTop: 10 } },
    h('summary', { style: { ...S.muted, cursor: 'pointer' } }, t('advanced')),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
      // A separate radio group from the cards above: choosing a library must
      // not overwrite which layers the card above already asked for. That
      // overwrite was the bug — clicking "existing library" sent the whole
      // choice to 'existing', which the confirm branch did not handle, so no
      // scope was written and the folder policy checked both switches.
      h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'folder', onChange: () => onPickChange('folder') }), t('folderLibrary')),
      h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'existing', onChange: () => onPickChange('existing') }), t('chooseLibrary')),
      pick === 'existing' ? h('select', {
        style: { ...S.input, marginLeft: 24 }, value: libraryId,
        title: libraries.find((lib) => lib.id === libraryId)?.scopeKey || t('currentLibrary'),
        onChange: (event) => onLibraryChange(event.target.value),
      }, libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))) : null,
      h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'new', onChange: () => onPickChange('new') }), t('createLibrary')),
      pick === 'new' ? h('input', { style: { ...S.input, marginLeft: 24 }, placeholder: t('name'), value: newName, onChange: (event) => onNameChange(event.target.value) }) : null))
}

export {
  renderAdvancedLibraryPicker,
  renderDomainSelector,
  renderScopeFieldset,
}
