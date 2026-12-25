// a pack contains two sections for every module, and each one ends with the path of the module:
// the V8 code cache with the code, and the source map
export interface WrittenScript {
  offset: number
  cacheSize: number
  codeSize: number
  sourceMapSize: number
}

export interface StoredScript extends WrittenScript {
  // every script of one pack has the same object, so its path is sent to the worker only once
  pack: { path: string }
}

export interface WriteScriptsRequest {
  path: string
  tmpFiles: string[]
}
