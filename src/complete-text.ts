import { complete, type Message } from "@earendil-works/pi-ai/compat"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"

export interface CompleteTextResult {
  /** Null only when the request was aborted. */
  text: string | null
  stopReason: string
}

export async function completeText(
  ctx: Pick<ExtensionContext, "modelRegistry">,
  model: NonNullable<ExtensionContext["model"]>,
  systemPrompt: string,
  message: Message,
  signal?: AbortSignal,
): Promise<CompleteTextResult> {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model)
  if (!auth.ok) throw new Error(auth.error)

  const response = await complete(
    model,
    { systemPrompt, messages: [message] },
    {
      ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
      ...(auth.headers ? { headers: auth.headers } : {}),
      ...(signal ? { signal } : {}),
    },
  )

  if (response.stopReason === "aborted") {
    return { text: null, stopReason: response.stopReason }
  }

  return {
    text: response.content
      .filter((content): content is { type: "text"; text: string } => {
        return content.type === "text"
      })
      .map((content) => content.text)
      .join("\n")
      .trim(),
    stopReason: response.stopReason,
  }
}
