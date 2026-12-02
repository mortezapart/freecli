import { useChatStore } from '../state/chat-store'

import type { ChatMessage, ContentBlock } from '../types/chat'

/**
 * The assistant's own words for one message, flattened out of its blocks in
 * render order. Reasoning and tool blocks are skipped: a headless run writes
 * the conversation, not the transcript decorations.
 */
function collectBlockText(blocks: ContentBlock[] | undefined, out: string[]) {
  for (const block of blocks ?? []) {
    if (block.type === 'text') {
      if ((block.textType ?? 'text') === 'text') out.push(block.content)
    } else if (block.type === 'agent') {
      collectBlockText(block.blocks, out)
    }
  }
}

export function messageText(message: ChatMessage): string {
  const parts: string[] = []
  collectBlockText(message.blocks, parts)
  const text = parts.join('')
  if (text.length > 0) return text
  // Messages restored from an older chat carry their text in `content`.
  return message.blocks?.length ? '' : (message.content ?? '')
}

/**
 * Streams the live conversation to stdout as plain text, exactly as the chat
 * surface receives it: each message is diffed against what was already
 * printed, so the assistant's reply appears progressively while it runs.
 */
export function createHeadlessPrinter({
  stdout = process.stdout,
  stderr = process.stderr,
}: {
  stdout?: NodeJS.WriteStream
  stderr?: NodeJS.WriteStream
} = {}) {
  const printed = new Map<string, string>()
  let atLineStart = true

  const write = (text: string) => {
    if (!text) return
    stdout.write(text)
    atLineStart = text.endsWith('\n')
  }

  const endLine = () => {
    if (!atLineStart) write('\n')
  }

  const render = () => {
    const { messages } = useChatStore.getState()
    for (const message of messages) {
      const text = messageText(message)
      if (!text) continue
      const seen = printed.get(message.id) ?? ''
      if (text.length === seen.length) continue

      if (message.variant === 'error') {
        if (!seen) {
          endLine()
          stderr.write(text.endsWith('\n') ? text : `${text}\n`)
        }
        printed.set(message.id, text)
        continue
      }

      if (message.variant === 'ai' || message.variant === 'agent') {
        if (text.startsWith(seen)) {
          if (seen.length === 0) endLine()
          write(text.slice(seen.length))
          printed.set(message.id, text)
        } else if (seen.length === 0) {
          endLine()
          write(text)
          printed.set(message.id, text)
        } else {
          // The reply was rewritten rather than appended to (a collapsed
          // thinking block, a replaced tool result). Nothing new to say.
          printed.set(message.id, text)
        }
        continue
      }

      // The user's own prompt is not echoed back into the transcript.
      printed.set(message.id, text)
    }
  }

  const unsubscribe = useChatStore.subscribe(render)
  render()

  return {
    render,
    flush() {
      endLine()
    },
    dispose() {
      unsubscribe()
    },
  }
}
