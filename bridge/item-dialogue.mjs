import { modelContent, truncateUtf8Bytes } from "./item-author.mjs";

export function resumesDraft(message) {
  return /^(?:(?:can|could|would) you )?(?:please )?(?:retry|try again|finish|finalize)(?: (?:it|(?:(?:this|the|my) )?(?:item )?draft|(?:this|the) item))?(?:,? please)?[.!?]*$/i.test(message.trim());
}

// Resolve visual requests against actual part IDs. Preview and installation
// commands still go through classifyTurn and never enter the edit path.
export function artTargets(message, parts) {
  const command = message.toLowerCase().trim().replace(/[_\s-]+/g, " ")
    .replace(/^(?:please )?(?:(?:can|could|would) (?:we|you) |let'?s |i (?:want|would like) to )?(?:please )?/, "");
  const visualVerb = /^(?:polish|redraw|redesign|recolor|repaint|regenerate|reroll|restyle|illustrate|draw)\b/.test(command);
  if (!visualVerb && !/^(?:make|simplify|improve|change|update|refine|fix|add|give|remove|generate)\b/.test(command)) return [];
  if (/\b(?:gives?|grants?|awards?|pays?|drops?)\s+(?:me |the player )?(?:\d+|one|two|three|more|fewer|extra)\b/.test(command)) return [];
  if (/\b(?:install|sync|uninstall|trigger|damage|charges?|duration|cooldown|odds|chance|ticks?|heals?|faster|slower|effects?|mechanics?|gameplay)\b/.test(command)) return [];
  const art = /\b(?:art|artwork|assets?|sprites?|images?|icons?|pictures?|palette|visuals?|graphics|colors?|colours?)\b/.test(command);
  const appearance = /\b(?:detail(?:ed|s)?|simpler?|simplify|round(?:er)?|circular|outline|shading|contrast|brighter|darker|lighter|gold(?:en)?|silver|red|blue|green|yellow|purple|pink|black|white)\b/.test(command);
  if (!visualVerb && !art && !appearance) return [];
  const named = parts.filter(part => new RegExp("\\b" + part.id.replaceAll("_", " ") + "\\b").test(command))
    .map(part => part.id);
  const icon = /\bicons?\b/.test(command);
  if (icon && !/\band\b/.test(command)) return ["icon"];
  if (icon) named.unshift("icon");
  if (named.length && !/\b(?:all|every)\b.*\b(?:art|assets?|sprites?|images?|parts?)\b/.test(command)) return named;
  if (!art && !/^(?:make|recolor|restyle) it\b/.test(command)) return [];
  return ["icon", ...parts.map(part => part.id)];
}

// Only a whole, affirmative command can select the operation that writes the mod.
export function classifyTurn(message, parts) {
  const text = message.trim().toLowerCase().replace(/\s+/g, " ");
  const command = text.replace(/^(?:yes[, ]+)?(?:please )?(?:(?:can|could|would) you (?:please )?)?/, "")
    .replace(/(?:,? please)?[.!?]*$/, "");
  const affirmative = !text.endsWith("?") || /^(can|could|would) you /.test(text);
  if (affirmative && /^install(?: (?:it|this|that|(?:the |this |my )?(?:current )?(?:item|package)))?(?: now)?$/.test(command)) return "install";
  if (/\b(?:install|installation|installed|uninstall|sync)\b/.test(text)) return "chat";

  if (resumesDraft(text)) return "generate";
  if (/\b(?:why|explain|what|how)\b.*\b(?:fail(?:ed|ure)?|error|timeout|timed out|wrong)\b/.test(text)) return "chat";
  const preview = command.replace(/^(?:(?:show(?: me)?|let me see|preview|play|can i see|i want to see) )?(?:(?:my|the|its|generated|current|item) )*/, "");
  if (/^(?:art|artwork|sprites?|icons?|images?|pictures?)$/.test(preview)) return "artwork";
  if (/^(?:animations?|frames?|animation frames?|motion)$/.test(preview)) return "animations";
  if (parts && artTargets(message, parts).length) return "generate";
  if (/^(?:explain|describe|tell me about|walk me through|how (?:does|did)|what (?:does|is|are)|why (?:does|is|did))\b/.test(command)
    || /^(?:design|design notes|details)$/.test(command)) return "design";
  if (/^(?:give me|come up with|suggest|list|brainstorm|share)\b.*\b(?:ideas?|options?|suggestions?|examples?)\b/.test(command)
    || /^(?:let's |lets |i want to )?(?:talk|chat|brainstorm|discuss|think through)\b/.test(command)) return "chat";
  if (/^(?:make|build|generate|create|revise|rename|change|add|replace|remove|give|turn|rebuild|try again|retry|update|draw|regenerate|reduce|increase)\b/.test(command)) return "generate";
  if (text.endsWith("?") || /^(?:hi|hey|hello|thanks|thank you|yes|no|ok|okay|what|why|how|would|could|can|should|let's|lets|brainstorm|suggest|discuss|help|talk|don't|do not)\b/.test(text)) return "chat";
  return "generate";
}

// Send only recent text. Images, package paths and activity metadata stay local.
export function recentMemory(messages) {
  const turns = [];
  let remaining = 6000;
  let omitted = false;
  for (const { role, content } of messages.slice(-8).reverse()) {
    if (!remaining) break;
    const clipped = Buffer.byteLength(content) > remaining;
    const text = clipped ? truncateUtf8Bytes(content, remaining) : content;
    if (text) turns.unshift({ role, content: text });
    if (clipped) {
      omitted = true;
      break;
    }
    remaining -= Buffer.byteLength(text);
  }
  return { turns, omitted: omitted || turns.length < messages.length };
}

export async function answerQuestion({ message, turns, previous, lastError, modelClient, maxOutputTokens = 768 }) {
  if (!modelClient) return "I can help plan an item offline from a short item description. Connect a text model for open-ended discussion.";
  const item = previous && { name: previous.name, behavior: previous.delivered || previous.gameplaySummary, gap: previous.gap };
  const request = {
    kind: "chat", maxOutputTokens: Math.min(maxOutputTokens, 768),
    prompt: JSON.stringify({ item, lastError, turns, message }),
  };
  const response = await (typeof modelClient === "function" ? modelClient(request) : modelClient.complete(request));
  const reply = modelContent(response);
  if (typeof reply !== "string" || !reply.trim()) throw new Error("The chat model returned no answer.");
  return reply.trim();
}
