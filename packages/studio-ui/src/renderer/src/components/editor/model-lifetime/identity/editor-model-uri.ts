// Pure-TS lightweight URI helpers matching `monaco-editor/esm/vs/base/common/uri.js`
// so `monaco-editor` is never pulled into the initial boot bundle.

const FILE_SCHEME = /^file:/i
// Monaco keeps closed-file undo for this scheme, and its default labels show the URI path.
const OWNED_SCHEME = 'vscode-remote'
const OWNED_SCHEME_PREFIX = /^vscode-remote:/i
const UNC_AUTHORITY_SUFFIX = '-unc'

const URI_REGEXP = /^(([^:/?#]+?):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?/
const ENCODED_AS_HEX = /(%[0-9A-Za-z][0-9A-Za-z])+/g

const IS_WINDOWS =
  typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
    ? /\bWindows\b/i.test(navigator.userAgent)
    : false

interface UriComponents {
  scheme: string
  authority: string
  path: string
  query: string
  fragment: string
}

const ENCODE_TABLE: Record<number, string> = {
  58: '%3A', // :
  47: '%2F', // /
  63: '%3F', // ?
  35: '%23', // #
  91: '%5B', // [
  93: '%5D', // ]
  64: '%40', // @
  33: '%21', // !
  36: '%24', // $
  38: '%26', // &
  39: '%27', // '
  40: '%28', // (
  41: '%29', // )
  42: '%2A', // *
  43: '%2B', // +
  44: '%2C', // ,
  59: '%3B', // ;
  61: '%3D', // =
  32: '%20' // space
}

function decodeURIComponentGraceful(str: string): string {
  try {
    return decodeURIComponent(str)
  } catch {
    if (str.length > 3) {
      return str.slice(0, 3) + decodeURIComponentGraceful(str.slice(3))
    }
    return str
  }
}

function percentDecode(str: string): string {
  if (!ENCODED_AS_HEX.test(str)) {
    return str
  }
  ENCODED_AS_HEX.lastIndex = 0
  return str.replace(ENCODED_AS_HEX, (match) => decodeURIComponentGraceful(match))
}

function encodeURIComponentFast(uriComponent: string, isPath: boolean, isAuthority: boolean): string {
  let res: string | undefined
  let nativeEncodePos = -1
  for (let pos = 0; pos < uriComponent.length; pos += 1) {
    const code = uriComponent.charCodeAt(pos)
    if (
      (code >= 97 && code <= 122) ||
      (code >= 65 && code <= 90) ||
      (code >= 48 && code <= 57) ||
      code === 45 ||
      code === 46 ||
      code === 95 ||
      code === 126 ||
      (isPath && code === 47) ||
      (isAuthority && code === 91) ||
      (isAuthority && code === 93) ||
      (isAuthority && code === 58)
    ) {
      if (nativeEncodePos !== -1) {
        res += encodeURIComponent(uriComponent.substring(nativeEncodePos, pos))
        nativeEncodePos = -1
      }
      if (res !== undefined) {
        res += uriComponent.charAt(pos)
      }
    } else {
      if (res === undefined) {
        res = uriComponent.slice(0, pos)
      }
      const escaped = ENCODE_TABLE[code]
      if (escaped !== undefined) {
        if (nativeEncodePos !== -1) {
          res += encodeURIComponent(uriComponent.substring(nativeEncodePos, pos))
          nativeEncodePos = -1
        }
        res += escaped
      } else if (nativeEncodePos === -1) {
        nativeEncodePos = pos
      }
    }
  }
  if (nativeEncodePos !== -1) {
    res += encodeURIComponent(uriComponent.substring(nativeEncodePos))
  }
  return res !== undefined ? res : uriComponent
}

function referenceResolution(scheme: string, path: string): string {
  if (scheme === 'https' || scheme === 'http' || scheme === 'file') {
    if (!path) {
      return '/'
    }
    if (path[0] !== '/') {
      return `/${path}`
    }
  }
  return path
}

function createUri(
  scheme: string,
  authority = '',
  path = '',
  query = '',
  fragment = ''
): UriComponents {
  const fixedScheme = scheme || 'file'
  return {
    scheme: fixedScheme,
    authority,
    path: referenceResolution(fixedScheme, path),
    query,
    fragment
  }
}

function parseUri(value: string): UriComponents {
  const match = URI_REGEXP.exec(value)
  if (!match) {
    return createUri('')
  }
  return createUri(
    match[2] || '',
    percentDecode(match[4] || ''),
    percentDecode(match[5] || ''),
    percentDecode(match[7] || ''),
    percentDecode(match[9] || '')
  )
}

function fileUri(inputPath: string): UriComponents {
  let path = IS_WINDOWS ? inputPath.replace(/\\/g, '/') : inputPath
  let authority = ''
  if (path[0] === '/' && path[1] === '/') {
    const idx = path.indexOf('/', 2)
    if (idx === -1) {
      authority = path.substring(2)
      path = '/'
    } else {
      authority = path.substring(2, idx)
      path = path.substring(idx) || '/'
    }
  }
  return createUri('file', authority, path)
}

function uriToFsPath(uri: UriComponents): string {
  let value: string
  if (uri.authority && uri.path.length > 1 && uri.scheme === 'file') {
    value = `//${uri.authority}${uri.path}`
  } else if (
    uri.path.charCodeAt(0) === 47 &&
    ((uri.path.charCodeAt(1) >= 65 && uri.path.charCodeAt(1) <= 90) ||
      (uri.path.charCodeAt(1) >= 97 && uri.path.charCodeAt(1) <= 122)) &&
    uri.path.charCodeAt(2) === 58
  ) {
    value = uri.path[1].toLowerCase() + uri.path.slice(2)
  } else {
    value = uri.path
  }
  return IS_WINDOWS ? value.replace(/\//g, '\\') : value
}

function formatUri(uri: UriComponents): string {
  let res = ''
  let { scheme, authority, path } = uri
  const { query, fragment } = uri
  if (scheme) {
    res += `${scheme}:`
  }
  if (authority || scheme === 'file') {
    res += '//'
  }
  if (authority) {
    let idx = authority.indexOf('@')
    if (idx !== -1) {
      const userinfo = authority.slice(0, idx)
      authority = authority.slice(idx + 1)
      idx = userinfo.lastIndexOf(':')
      if (idx === -1) {
        res += encodeURIComponentFast(userinfo, false, false)
      } else {
        res += encodeURIComponentFast(userinfo.slice(0, idx), false, false)
        res += ':'
        res += encodeURIComponentFast(userinfo.slice(idx + 1), false, true)
      }
      res += '@'
    }
    authority = authority.toLowerCase()
    idx = authority.lastIndexOf(':')
    if (idx === -1) {
      res += encodeURIComponentFast(authority, false, true)
    } else {
      res += encodeURIComponentFast(authority.slice(0, idx), false, true)
      res += authority.slice(idx)
    }
  }
  if (path) {
    if (path.length >= 3 && path.charCodeAt(0) === 47 && path.charCodeAt(2) === 58) {
      const code = path.charCodeAt(1)
      if (code >= 65 && code <= 90) {
        path = `/${String.fromCharCode(code + 32)}:${path.slice(3)}`
      }
    } else if (path.length >= 2 && path.charCodeAt(1) === 58) {
      const code = path.charCodeAt(0)
      if (code >= 65 && code <= 90) {
        path = `${String.fromCharCode(code + 32)}:${path.slice(2)}`
      }
    }
    res += encodeURIComponentFast(path, true, false)
  }
  if (query) {
    res += `?${encodeURIComponentFast(query, false, false)}`
  }
  if (fragment) {
    res += `#${encodeURIComponentFast(fragment, false, false)}`
  }
  return res
}

/** Two FNV-1a lanes produce a compact, stable owner authority. */
function ownerAuthority(ownerKey: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let index = 0; index < ownerKey.length; index += 1) {
    const code = ownerKey.charCodeAt(index)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b ^ code, 0x811c9dc5) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')
}

/** Use one round-trippable key for creation, lookup and ownership. Uri.file preserves Windows file schemes and closed-file undo; Uri.parse would treat drive letters as schemes. */
export function toEditorModelUri(filePath: string, ownerKey = ''): string {
  if (OWNED_SCHEME_PREFIX.test(filePath)) {
    // Preserve the existing owned key’s authority and real host path.
    const owned = parseUri(filePath)
    if (!ownerKey) {
      return formatUri(owned)
    }
    const unc = owned.authority.endsWith(UNC_AUTHORITY_SUFFIX)
    return ownedModelUri(ownerKey, owned.path, unc)
  }
  const parsed = FILE_SCHEME.test(filePath) ? parseUri(filePath) : fileUri(filePath)
  const local = fileUri(uriToFsPath(parsed))
  if (!ownerKey) {
    return formatUri({ ...local, fragment: parsed.fragment })
  }
  // Owner authorities form TypeScript import roots: .. cannot reach other hosts or local models, and real extensions remain last for TSX detection. Reparse to apply drive-letter folding.
  const folded = parseUri(formatUri(local))
  return folded.authority
    ? ownedModelUri(ownerKey, `/${folded.authority}${folded.path}`, true)
    : ownedModelUri(ownerKey, folded.path, false)
}

function ownedModelUri(ownerKey: string, path: string, unc: boolean): string {
  // Tag UNC identity in the authority; worker path normalization collapses //server and would conflate it with a local /server path.
  const authority = ownerAuthority(ownerKey) + (unc ? UNC_AUTHORITY_SUFFIX : '')
  return formatUri(createUri(OWNED_SCHEME, authority, path))
}
