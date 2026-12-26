import { h } from '../constants.js'
import { libraryOptionLabel } from '../session-scope.js'
import { LAYER_LABELS, STATUS_LABELS, enumText } from '../ui-primitives.js'
import { gsCompactId, gsKind } from './shared.js'

function renderGraphManager({ t, libraries, managementLibrary, setMgrLib, setMgrSelected, setMgrFocus, setMgrArmed, cancelEdit,
  mgrOrphans, setMgrOrphans, mgrKind, setMgrKind, mgrStatus, setMgrStatus, mgrSort, setMgrSort,
  writable, removeArmed, selectedManagerNode, mgrBusy, management, removeSelected, mgrDeleteRefused, mgrSelected,
  editBusy, editNode, addOpen, setAddOpen, addTargetLib, setAddLib, draft, setDraft, canAdd, addNode,
  editOpen, editDraft, editOwnerKey, editLayers, setEditDraft, canSave, saveEdit, branchWidth, startBranchResize,
  branchPanel, managedFocus, mgrFocus, manageRows, locateManaged, setView }) {
  return h('section', { className: 'dshm-gs-manager' },
    h('div', { className: 'dshm-gs-mgr-head' },
      h('select', { className: 'dshm-gs-field', value: managementLibrary, disabled: !libraries.length,
        title: t('gsManagerScope'), 'aria-label': t('gsManagerScope'), onChange: event => {
          setMgrLib(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit()
        } },
      h('option', { value: 'all' }, t('gsAllLibraries')),
      libraries
        .map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))),
      h('label', { className: 'dshm-gs-btn', title: t('gsIncludeOrphans') },
        h('input', { type: 'checkbox', checked: mgrOrphans, 'aria-label': t('gsIncludeOrphans'), onChange: event => {
          setMgrOrphans(event.target.checked); setMgrFocus(null); setMgrSelected(''); setMgrArmed('')
        } }), t('gsIncludeOrphans')),
      h('select', { className: 'dshm-gs-field', value: mgrKind, 'aria-label': t('gsAllKinds'),
        onChange: event => { setMgrKind(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit() } },
      h('option', { value: '' }, t('gsAllKinds')),
      ['memory', 'person', 'place', 'thing', 'org', 'global'].map(kind =>
        h('option', { key: kind, value: kind }, kind))),
      h('select', { className: 'dshm-gs-field', value: mgrStatus, 'aria-label': t('gsAllStatus'),
        onChange: event => { setMgrStatus(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit() } },
      h('option', { value: '' }, t('gsAllStatus')),
      [['confirmed', 'gsConfirmed'], ['provisional', 'gsPending']].map(([value, label]) =>
        h('option', { key: value, value }, t(label)))),
      h('label', { className: 'dshm-gs-mgr-sort' }, h('span', null, t('gsSort')),
        h('select', { className: 'dshm-gs-field', value: mgrSort, 'aria-label': t('gsSort'),
          onChange: event => setMgrSort(event.target.value) },
        [['degree', 'gsDegree'], ['strength', 'gsStrength'], ['title', 'gsTitle'], ['id', 'gsNodes']].map(([value, label]) =>
          h('option', { key: value, value }, t(label))))),
      writable ? h('button', { type: 'button', className: `dshm-gs-btn${removeArmed ? ' is-danger' : ''}`,
        title: t('gsRemoveNodeHint'), 'aria-label': t('gsRemoveNode'), disabled: !selectedManagerNode || mgrBusy || management.loading,
        onClick: () => { void removeSelected() } },
      removeArmed ? (mgrDeleteRefused === mgrSelected ? t('relationConfirm') + '!' : t('confirmDelete')) : t('gsRemoveNode')) : null,
      writable ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsEditNode'),
        'aria-label': t('gsEditNode'), disabled: !selectedManagerNode || mgrBusy || editBusy || management.loading,
        onClick: () => { void editNode() } }, t('gsEditNode')) : null,
      writable ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsAddNode'),
        disabled: !managementLibrary, 'aria-expanded': String(addOpen), onClick: () => { cancelEdit(); setAddOpen(value => !value) } }, t('gsAddNode')) : null),
    addOpen && writable ? h('div', { className: 'dshm-gs-mgr-add' },
      h('select', { className: 'dshm-gs-field', value: addTargetLib, title: t('gsAddLibrary'), 'aria-label': t('gsAddLibrary'),
        onChange: event => setAddLib(event.target.value), disabled: managementLibrary !== 'all' },
      libraries
        .map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))),
      h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('gsAddNode') },
        h('button', { type: 'button', 'aria-pressed': String(draft.type === 'memory'),
          onClick: () => setDraft(value => ({ ...value, type: 'memory' })) }, t('gsNodeMemory')),
        h('button', { type: 'button', 'aria-pressed': String(draft.type === 'entity'),
          onClick: () => setDraft(value => ({ ...value, type: 'entity' })) }, t('gsNodeEntity'))),
      draft.type === 'memory'
        ? h('input', { className: 'dshm-gs-field', value: draft.title, placeholder: t('memoryTitle'), 'aria-label': t('memoryTitle'),
          onChange: event => setDraft(value => ({ ...value, title: event.target.value })) })
        : h('input', { className: 'dshm-gs-field', value: draft.name, placeholder: t('entityName'), 'aria-label': t('entityName'),
          onChange: event => setDraft(value => ({ ...value, name: event.target.value })) }),
      draft.type === 'memory'
        ? h('select', { className: 'dshm-gs-field', value: draft.layer, 'aria-label': t('gsLayer'),
          onChange: event => setDraft(value => ({ ...value, layer: event.target.value })) },
        ['long_term', 'short_term', 'must_remember'].map(layer => h('option', { key: layer, value: layer }, enumText(t, LAYER_LABELS, layer))))
        : h('select', { className: 'dshm-gs-field', value: draft.kind, 'aria-label': t('gsKind'),
          onChange: event => setDraft(value => ({ ...value, kind: event.target.value })) },
        ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
      h('div', { className: 'dshm-gs-add-actions' },
        h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !canAdd, onClick: () => { void addNode() } }, t('add')),
        h('button', { type: 'button', className: 'dshm-gs-btn', onClick: () => setAddOpen(false) }, t('cancelDelete'))),
      draft.type === 'memory'
        ? h('textarea', { className: 'dshm-gs-field', value: draft.content, placeholder: t('memoryContent'), 'aria-label': t('memoryContent'),
          onChange: event => setDraft(value => ({ ...value, content: event.target.value })) })
        : null) : null,
    editOpen && editDraft?.ownerKey === editOwnerKey ? h('div', { className: 'dshm-gs-mgr-add' },
      h('select', { className: 'dshm-gs-field', value: editDraft.libraryId, disabled: true, title: t('gsAddLibrary'), 'aria-label': t('gsAddLibrary') },
        h('option', { value: editDraft.libraryId },
          libraryOptionLabel(libraries.find(lib => lib.id === editDraft.libraryId) || { id: editDraft.libraryId }, libraries))),
      h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('gsEditNode') },
        h('button', { type: 'button', 'aria-pressed': 'true', disabled: true },
          editDraft.kind === 'memory' ? t('gsNodeMemory') : t('gsNodeEntity'))),
      editDraft.kind === 'memory'
        ? h('input', { className: 'dshm-gs-field', value: editDraft.title, placeholder: t('memoryTitle'), 'aria-label': t('memoryTitle'),
          onChange: event => setEditDraft(value => ({ ...value, title: event.target.value })) })
        : h('input', { className: 'dshm-gs-field', value: editDraft.name, placeholder: t('entityName'), 'aria-label': t('entityName'),
          onChange: event => setEditDraft(value => ({ ...value, name: event.target.value })) }),
      editDraft.kind === 'memory'
        ? h('select', { className: 'dshm-gs-field', value: editDraft.layer, 'aria-label': t('gsLayer'),
          onChange: event => setEditDraft(value => ({ ...value, layer: event.target.value })) },
        editLayers.map(layer => h('option', { key: layer, value: layer }, enumText(t, LAYER_LABELS, layer))))
        : h('input', { className: 'dshm-gs-field', value: editDraft.aliases, placeholder: t('entityAliases'), 'aria-label': t('entityAliases'),
          onChange: event => setEditDraft(value => ({ ...value, aliases: event.target.value })) }),
      h('div', { className: 'dshm-gs-add-actions' },
        h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !canSave, onClick: () => { void saveEdit() } }, t('save')),
        h('button', { type: 'button', className: 'dshm-gs-btn', onClick: cancelEdit }, t('cancelDelete'))),
      editDraft.kind === 'memory'
        ? h('textarea', { className: 'dshm-gs-field', value: editDraft.content, placeholder: t('memoryContent'), 'aria-label': t('memoryContent'),
          onChange: event => setEditDraft(value => ({ ...value, content: event.target.value })) })
        : null) : null,
    h('div', { className: 'dshm-gs-mgr-body', style: { '--gs-br-w': `${branchWidth}px` } },
      h('div', { className: 'dshm-gs-mgr-scroll' },
        mgrOrphans ? h('div', { className: 'dshm-gs-mgr-focus', role: 'note' }, t('orphanPruneHint')) : null,
        managedFocus ? h('div', { className: 'dshm-gs-mgr-focus', role: 'status' }, t('gsManagerFocus')
          .replace('{library}', mgrFocus.libraryId || managementLibrary).replace('{id}', managedFocus)) : null,
        h('div', { className: 'dshm-gs-mgr-thead' },
        h('span', null, ''), h('span', null, 'ID'), h('span', null, t('gsTitle')),
        h('span', null, t('gsKind')), h('span', null, t('gsStatus')), h('span', null, t('gsLayer')),
        h('span', { className: 'num' }, t('gsDegree')), h('span', { className: 'num' }, t('gsStrength')),
        h('span', null, t('gsAction'))),
      management.error ? h('div', { className: 'dshm-gs-mgr-empty', role: 'alert' }, management.error) : null,
      manageRows.length ? manageRows.map(node => h('div', {
        key: node.id, className: `dshm-gs-mgr-row${mgrSelected === node.id ? ' sel' : ''}`,
        onClick: () => { cancelEdit(); setMgrSelected(node.id) },
      },
      h('span', { className: 'dshm-gs-mgr-dot' }, h('i', { className: `dshm-gs-swatch dshm-gs-c-${gsKind(node)}` })),
      h('span', { className: 'dshm-gs-mgr-id', title: String(node.rawId || node.id) },
        gsCompactId(node.rawId || node.id)),
      h('span', { className: 'dshm-gs-mgr-title', title: String(node.title || node.rawId || node.id) },
        String(node.title || node.rawId || node.id),
        managementLibrary === 'all' ? h('small', { className: 'dshm-gs-mgr-library' },
          libraryOptionLabel(libraries.find(lib => lib.id === node.libraryId) || { id: node.libraryId }, libraries)) : null),
      h('span', null, String(node.kind || 'memory')),
      h('span', null, node.kind === 'memory' ? enumText(t, STATUS_LABELS, node.status || 'active')
        : node.status === 'provisional' ? t('gsPending')
          : node.status === 'confirmed' ? t('gsConfirmed') : node.status === 'archived' ? t('stArchived') : '—'),
      h('span', null, node.layer ? enumText(t, LAYER_LABELS, node.layer) : '—'),
      h('span', { className: 'num' }, String(node.degree || 0)),
      h('span', { className: 'num' }, Number(node.strength || 0).toFixed(2)),
      h('span', { className: 'dshm-gs-mgr-ops' },
        h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsViewBranch'),
          onClick: event => { event.stopPropagation(); setMgrSelected(node.id); setView('manage') } }, t('gsViewBranch')),
        h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsLocate'),
          onClick: event => { event.stopPropagation(); locateManaged(node) } }, t('gsLocate')))))
        : h('div', { className: 'dshm-gs-mgr-empty' }, t(!managementLibrary ? 'gsManagerChoose' : management.loading ? 'loading' : 'gsNoMatch'))),
      h('button', { type: 'button', className: 'dshm-gs-br-resizer', title: t('gsResize'),
        'aria-label': t('gsResize'), onPointerDown: startBranchResize }),
      branchPanel),
    h('div', { className: 'dshm-gs-mgr-foot' },
      h('span', null, selectedManagerNode?.rawId || mgrSelected || '—'),
      managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerBack'),
        onClick: () => { setMgrFocus(null); setMgrSelected(''); cancelEdit() } }, t('gsManagerBack')) : null,
      h('button', { type: 'button', className: 'dshm-gs-btn', title: t('refresh'), disabled: !managementLibrary || management.loading,
        onClick: () => { cancelEdit(); setMgrArmed(''); management.refresh() } }, t('refresh')),
      !managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerPrevious'),
        disabled: management.loading || !management.offset, onClick: () => { cancelEdit(); setMgrSelected(''); setMgrArmed(''); management.previous() } }, t('gsManagerPrevious')) : null,
      !managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerNext'),
        disabled: management.loading || !Number.isInteger(management.nextOffset),
        onClick: () => { cancelEdit(); setMgrSelected(''); setMgrArmed(''); management.next() } }, t('gsManagerNext')) : null,
      h('div', { className: 'dshm-gs-spacer' }),
      h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !selectedManagerNode,
        onClick: () => locateManaged(selectedManagerNode) }, t('gsLocate')),
      h('button', { type: 'button', className: 'dshm-gs-btn primary', onClick: () => setView('graph') }, t('graphView'))))
}

export {
  renderGraphManager,
}
