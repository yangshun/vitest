import module from 'node:module'
import { createCLI } from './cli/cac'

// functions from the compile cache make V8 coverage less precise
if (!process.env.NODE_V8_COVERAGE) {
  module.enableCompileCache?.()
}

createCLI().parse()
