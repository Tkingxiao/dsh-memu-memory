import { React } from './react.js'

const NS = 'dsh-memu-memory'
const SETTINGS_PAGES = ['engine', 'connection', 'settings', 'folders', 'libraries', 'browser', 'global', 'prompts', 'stats', 'memories', 'graph', 'logs', 'lexicon', 'help', 'diagnostics']
const EMPTY_SESSIONS = Object.freeze({ byId: Object.freeze({}), ids: Object.freeze([]) })
const TAB_ID = `${NS}:memory`
const TAB_KIND = 'dsh-memu-memory'
const h = React.createElement


export {
  NS,
  SETTINGS_PAGES,
  EMPTY_SESSIONS,
  TAB_ID,
  TAB_KIND,
  h,
}
