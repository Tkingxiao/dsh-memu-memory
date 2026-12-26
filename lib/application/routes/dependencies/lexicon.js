import { getSessionBinding, listLibraries } from '../../../state.js'
import { domainOf } from '../../../memory.js'
import { normalizeMemoryContext } from '../../../context.js'
import { ALL_LEXICON_ID, GLOBAL_LEXICON_ID } from '../../../lexicon.js'
import { lexiconSearch, lexiconSources } from '../../../lexicon-scope.js'
import { requireAuthorizedSessionScope } from '../../../rpc-auth.js'
import { requireSessionId } from './shared.js'
import {
  LEXICON_PUBLIC_STATUSES,
  lexiconApi,
  lexiconFilterPage,
  lexiconLibraryId,
  lexiconTermView,
  lexiconTermVisibleToSession,
} from './lexicon-support.js'

export const LEXICON_ROUTE_DEPENDENCIES = Object.freeze({
  listLibraries,
  getSessionBinding,
  domainOf,
  normalizeMemoryContext,
  ALL_LEXICON_ID,
  GLOBAL_LEXICON_ID,
  lexiconSearch,
  lexiconSources,
  requireAuthorizedSessionScope,
  requireSessionId,
  lexiconApi,
  lexiconTermVisibleToSession,
  lexiconLibraryId,
  lexiconTermView,
  lexiconFilterPage,
  LEXICON_PUBLIC_STATUSES,
})
