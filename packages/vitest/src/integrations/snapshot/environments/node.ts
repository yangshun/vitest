import { NodeSnapshotEnvironment } from '@vitest/snapshot/environment'
import { basename, dirname, join } from 'pathe'
import { getWorkerState } from '../../../runtime/utils'

export class VitestNodeSnapshotEnvironment extends NodeSnapshotEnvironment {
  getHeader(): string {
    return `// Vitest Snapshot v${this.getVersion()}, https://vitest.dev/guide/snapshot.html`
  }

  async resolvePath(filepath: string): Promise<string> {
    const { config, rpc } = getWorkerState()
    const { defaultExtension } = config.snapshotOptions
    if (!defaultExtension) {
      return rpc.resolveSnapshotPath(filepath)
    }
    return join(dirname(filepath), '__snapshots__', basename(filepath) + defaultExtension)
  }
}
