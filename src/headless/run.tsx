import '../pre-init/tree-sitter-wasm'

import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { getDefaultAgentDirs } from '@codebuff/sdk'
import { createTestRenderer } from '@opentui/core/testing'
import { createRoot, flushSync } from '@opentui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'

import { App } from '../app'
import { beginFreebuffChatAdmission } from '../hooks/use-freebuff-chat-admission'
import { takeOverFreebuffSession } from '../hooks/use-freebuff-session'
import { initializeApp } from '../init/init-app'
import { useChatStore } from '../state/chat-store'
import { useFreebuffChatStore } from '../state/freebuff-chat-store'
import { useFreebuffSessionStore } from '../state/freebuff-session-store'
import { stopActiveRun } from '../utils/active-run'
import {
  getTrustStorePath,
  isTruthyOptIn,
  resolveTrustedAgentDirs,
} from '../utils/agent-dir-trust'
import { getAuthToken, loadStoredAuthToken } from '../utils/auth'
import { setApiClientAuthToken } from '../utils/codebuff-api'
import {
  noteTerminalColorReply,
  startClientEnvironmentProbe,
} from '../utils/client-environment'
import { tightenConfigDirMode } from '../utils/config-dir'
import { getCliEnv } from '../utils/env'
import { initializeAgentRegistry } from '../utils/local-agent-registry'
import { initializeSkillRegistry } from '../utils/skill-registry'
import { createHeadlessPrinter } from './output'

import type { AgentMode } from '../utils/constants'

export type HeadlessOptions = {
  /** One-shot prompt. When absent, prompts are read from stdin, one per line. */
  initialPrompt: string | null
  continueChat: boolean
  continueChatId?: string | null
  cwd?: string
  /** Answer the session admission question with yes instead of stopping. */
  yes: boolean
  trustAgents: boolean
  initialMode?: AgentMode
}

const PUMP_INTERVAL_MS = 100
/** How long a submitted prompt may wait for its turn to start. */
const TURN_START_TIMEOUT_MS = 5 * 60 * 1000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000,
        gcTime: 10 * 60 * 1000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        refetchOnMount: false,
      },
      mutations: { retry: 1 },
    },
  })
}

function askUserSummary(): string | null {
  const { askUserState } = useChatStore.getState()
  if (!askUserState) return null
  const questions = askUserState.questions
    .map((question, index) => `  ${index + 1}. ${question.question}`)
    .join('\n')
  return questions
}

/**
 * Runs the real chat surface — the same components, hooks, session poller,
 * admission and run pipeline the TUI mounts — inside an in-memory renderer,
 * so a headless run talks to the server exactly as the TUI does. Prompts come
 * from argv or stdin, and the conversation is written to stdout as plain text.
 */
export async function runHeadless(options: HeadlessOptions): Promise<number> {
  tightenConfigDirMode()

  // The Freebuff token lives in the OS keychain; nothing reads credentials
  // before this is done.
  await loadStoredAuthToken()

  await initializeApp({ cwd: options.cwd })
  setApiClientAuthToken(getAuthToken())
  // The TUI starts this at launch and every request made a second later
  // carries the resolved descriptor; awaiting it keeps the first request's
  // `x-freebuff-env` identical rather than half-unknown.
  await startClientEnvironmentProbe()
  // Same OSC slot the TUI records: a terminal that cannot answer the query (a
  // pipe, or the Windows console) is reported as such instead of "not asked".
  noteTerminalColorReply(false)

  if (!getAuthToken()) {
    process.stderr.write(
      'Not signed in. Run `freebuff login` first, then try again.\n',
    )
    return 1
  }

  const { agentDirs } = await resolveTrustedAgentDirs({
    candidateDirs: getDefaultAgentDirs(),
    homeAgentsDir: path.join(os.homedir(), '.agents'),
    // A headless run has no one to answer the trust question.
    interactive: false,
    trustAll:
      options.trustAgents ||
      isTruthyOptIn(getCliEnv().CODEBUFF_TRUST_AGENT_DIRS),
    storePath: getTrustStorePath(),
    prompt: async () => false,
    notify: (message) => {
      process.stderr.write(`${message}\n`)
    },
  })
  await initializeAgentRegistry({ agentDirs })
  await initializeSkillRegistry()

  const printer = createHeadlessPrinter()
  const setup = await createTestRenderer({ width: 120, height: 40 })
  const root = createRoot(setup.renderer)
  const queryClient = createQueryClient()

  const pump = async () => {
    try {
      await setup.renderOnce()
    } catch {
      // A paint failure must not end the run; nothing reads the buffer.
    }
  }

  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <App
          initialPrompt={null}
          requireAuth={false}
          hasInvalidCredentials={false}
          fileTree={[]}
          continueChat={options.continueChat}
          continueChatId={options.continueChatId ?? undefined}
          initialMode={options.initialMode ?? 'LITE'}
          showProjectPicker={false}
          onProjectChange={() => {}}
        />
      </QueryClientProvider>,
    ),
  )
  await pump()

  let closing = false
  let exitCode: number | null = null
  let skippingAskUser = false
  let submitted = 0
  let awaitingTurnSince: number | null = null

  const fail = (code: number, message: string) => {
    if (exitCode !== null) return
    process.stderr.write(`${message}\n`)
    exitCode = code
  }

  const failAdmission = () => {
    const { admission } = useFreebuffChatStore.getState()
    if (!admission) return
    if (admission.phase === 'confirm') {
      if (options.yes) {
        // The user pre-approved the spend with --yes, as Enter would.
        void beginFreebuffChatAdmission(admission)
        return
      }
      fail(
        2,
        `${admission.message ?? 'This session needs confirmation.'}\nRe-run with --yes to accept it without a prompt.`,
      )
      return
    }
    if (admission.phase === 'failed') {
      fail(
        admission.chooseModel ? 3 : 1,
        admission.message ?? 'The session could not be admitted.',
      )
    }
  }

  const checkSession = () => {
    const { session } = useFreebuffSessionStore.getState()
    if (session?.status !== 'takeover_prompt') return
    if (options.yes) {
      void takeOverFreebuffSession()
      return
    }
    fail(
      2,
      `${session.message ?? 'Freebuff is already running elsewhere.'}\nRe-run with --yes to take over that session.`,
    )
  }

  const checkAskUser = () => {
    if (skippingAskUser) return
    const summary = askUserSummary()
    if (!summary) return
    skippingAskUser = true
    process.stderr.write(
      `The agent asked a question, which a headless run cannot answer:\n${summary}\nSkipping it.\n`,
    )
    try {
      AskUserBridge.submit({ skipped: true })
    } catch {
      // No pending request: nothing to skip.
    }
  }

  const turnIdle = () => !useChatStore.getState().isChainInProgress

  const userMessageCount = () =>
    useChatStore
      .getState()
      .messages.filter((message) => message.variant === 'user').length

  const monitor = setInterval(() => {
    void pump()
    failAdmission()
    checkSession()
    checkAskUser()
    if (awaitingTurnSince !== null) {
      const running = useChatStore.getState().isChainInProgress
      if (running) {
        awaitingTurnSince = null
      } else if (Date.now() - awaitingTurnSince > TURN_START_TIMEOUT_MS) {
        awaitingTurnSince = null
        fail(1, 'The turn never started. Check your account and connection.')
      }
    }
  }, PUMP_INTERVAL_MS)

  let lastSubmitAt = 0
  const submitPrompt = async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed || exitCode !== null) return
    submitted++
    lastSubmitAt = Date.now()
    awaitingTurnSince = Date.now()
    if (text.includes('\n')) {
      // A multi-line prompt arrives as one draft, not as keystrokes.
      flushSync(() => {
        useChatStore.getState().setInputValue({
          text,
          cursorPosition: text.length,
          lastEditDueToNav: false,
        })
      })
    } else {
      // The text goes in as terminal input, so the composer counts the same
      // insertions a person typing would.
      setup.renderer.stdin.emit('data', Buffer.from(text))
    }
    await pump()
    // Enter, exactly as a terminal sends it to the composer.
    setup.renderer.stdin.emit('data', Buffer.from('\r'))
    await pump()
  }

  /** Wait for this prompt's turn to start, then for it to settle. */
  const waitForTurn = async (userMessagesBefore: number): Promise<boolean> => {
    const startedAt = Date.now()
    let started = false
    while (exitCode === null) {
      if (
        userMessageCount() > userMessagesBefore ||
        useChatStore.getState().isChainInProgress
      ) {
        started = true
        break
      }
      if (Date.now() - startedAt > TURN_START_TIMEOUT_MS) return false
      await sleep(PUMP_INTERVAL_MS)
    }
    if (exitCode !== null) return started

    // The queue can hand the conversation straight on to its next step, so
    // idle counts only once it has stayed idle for a few ticks.
    let quietTicks = 0
    while (exitCode === null) {
      quietTicks = turnIdle() ? quietTicks + 1 : 0
      if (quietTicks >= 3) return started
      await sleep(PUMP_INTERVAL_MS)
    }
    return started
  }

  const shutdown = async (): Promise<number> => {
    if (closing) return exitCode ?? 0
    closing = true
    clearInterval(monitor)

    try {
      stopActiveRun('process-exit')
    } catch {
      // Nothing running.
    }
    // Keep an active hour for the next headless run, the way a closed
    // terminal does: the live record lets it be resumed instead of bought again.
    try {
      useFreebuffSessionStore.getState().keepSlotForResume()
    } catch {
      // Without a live session there is nothing to keep.
    }

    printer.flush()
    printer.dispose()

    try {
      flushSync(() => root.unmount())
    } catch {
      // Already unmounted.
    }
    try {
      queryClient.clear()
    } catch {}
    try {
      setup.renderer.destroy()
    } catch {}
    const code = exitCode ?? 0
    // React's root, the queue and the session poller keep handles open, so a
    // headless run has to end the process itself.
    await sleep(50)
    process.exit(code)
  }

  // The composer owns the prompt exactly as it does for a typed one: waiting
  // for it to take focus keeps the send path, and the input profile it
  // reports, identical to the TUI's.
  const waitForComposer = async (timeoutMs = 30_000) => {
    const startedAt = Date.now()
    while (exitCode === null) {
      // The first session probe settles the landing model, exactly as it does
      // before a person can type in the TUI.
      if (
        useChatStore.getState().inputFocused &&
        useFreebuffSessionStore.getState().session !== null
      )
        return true
      if (Date.now() - startedAt > timeoutMs) return false
      await sleep(PUMP_INTERVAL_MS)
    }
    return false
  }

  // Prompts from argv are one-shot: send it, wait for the turn, exit. Without
  // one, stdin supplies them, one per line, until it closes.
  if (options.initialPrompt && options.initialPrompt.trim().length > 0) {
    const composerReady = await waitForComposer()
    let started = false
    if (composerReady && exitCode === null) {
      for (let attempt = 0; attempt < 3 && !started; attempt++) {
        const before = userMessageCount()
        await submitPrompt(options.initialPrompt)
        started = await waitForTurn(before)
      }
    }
    if (!started && exitCode === null) {
      fail(1, 'The prompt was not sent. Check your account and connection.')
    }
    return await shutdown()
  }

  let stdinClosed = false
  const pending: string[] = []
  const input = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })
  input.on('line', (line) => {
    if (line.trim().length > 0) pending.push(line)
  })
  input.on('close', () => {
    stdinClosed = true
  })
  if (process.stdin.isTTY) {
    // Prompts are typed; nothing may consume them before readline does.
    process.stdin.resume()
  }

  try {
    while (exitCode === null) {
      if (pending.length > 0 && turnIdle()) {
        const next = pending.shift()!
        const before = userMessageCount()
        await submitPrompt(next)
        await waitForTurn(before)
        continue
      }
      if (stdinClosed && pending.length === 0 && turnIdle()) break
      await sleep(PUMP_INTERVAL_MS)
    }
  } finally {
    input.close()
  }

  if (exitCode === null && submitted === 0 && lastSubmitAt === 0) {
    process.stderr.write(
      'No prompt given. Pass -p "your prompt" or pipe prompts on stdin.\n',
    )
    exitCode = 2
  }

  return await shutdown()
}
