import { enableLargePackageResolver } from '../moduleRunner/largePackageResolver'
import { runBaseTests, setupBaseEnvironment } from './base'
import workerInit from './init-forks'

enableLargePackageResolver()

workerInit({ runTests: runBaseTests, setup: setupBaseEnvironment })
