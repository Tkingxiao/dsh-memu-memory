// Compatibility exports used by the existing RPC boundary. Route domains import
// their own dependency objects under ./dependencies/ instead of aggregating here.
export { rejectLibraryRoute, rpcErrorMessage } from './dependencies/shared.js'
