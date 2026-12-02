#!/usr/bin/env bun

import { isCodebuffShutdown, runCodebuffShutdown } from './codebuff-shutdown'
import {
  isTerminalCommandBrokerInvocation,
  serveTerminalCommandBroker,
} from './utils/terminal-command-broker'

if (isTerminalCommandBrokerInvocation(process.argv)) {
  await serveTerminalCommandBroker()
} else if (isCodebuffShutdown(process.argv)) {
  process.exitCode = await runCodebuffShutdown()
} else if ((await import('./cli-args')).parseArgs().headless) {
  // Headless: the same chat runtime and session protocol, without the TUI.
  const { runHeadless } = await import('./headless/run')
  const args = (await import('./cli-args')).parseArgs()
  process.exitCode = await runHeadless({
    initialPrompt: args.initialPrompt,
    continueChat: args.continue,
    continueChatId: args.continueId,
    cwd: args.cwd,
    yes: args.yes,
    trustAgents: args.trustAgents,
    initialMode: args.initialMode,
  })
} else if (
  process.argv.slice(2).includes('/import') &&
  (await import('./utils/env')).getCliEnv().FREEBUFF_MODE === 'true' &&
  (await import('./cli-args')).parseArgs().command === '/import'
) {
  // The same local setup flow is available to a new installation before the chat login gate.
  try {
    const { runTerminalSetupImport } = await import('./commands/setup-import')
    process.stdout.write((await runTerminalSetupImport()) + '\n')
  } catch {
    process.stderr.write('Import was interrupted. Run freebuff /import again to check remaining items.\n')
    process.exitCode = 1
  }
} else {
  await import('./index')
}
