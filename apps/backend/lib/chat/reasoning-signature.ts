import * as ai from 'ai'

/**
 * Anthropic signs its reasoning in a delta without text. Smoothing the stream
 * merges deltas, and forgets the signature when no text is waiting to be sent.
 * The end of the reasoning always gets through, so it carries the signature.
 */
export const moveSignatureToReasoningEnd = <TOOLS extends ai.ToolSet>() => {
  const signatures = new Map<string, string>()
  return new TransformStream<ai.TextStreamPart<TOOLS>, ai.TextStreamPart<TOOLS>>({
    transform(chunk, controller) {
      if (chunk.type === 'reasoning-delta') {
        const signature = chunk.providerMetadata?.anthropic?.signature
        if (typeof signature === 'string') signatures.set(chunk.id, signature)
      }
      const signature = chunk.type === 'reasoning-end' && signatures.get(chunk.id)
      if (chunk.type !== 'reasoning-end' || !signature) return controller.enqueue(chunk)
      signatures.delete(chunk.id)
      const anthropic = { ...chunk.providerMetadata?.anthropic, signature }
      controller.enqueue({
        ...chunk,
        providerMetadata: { ...chunk.providerMetadata, anthropic },
      })
    },
  })
}
