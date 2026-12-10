import type { MessageKey } from "./ko.ts";

/**
 * English text. Keys and {name} slots must match ko.ts.
 */
export const en: Record<MessageKey, string> = {
  "app.description": "Send one message to several models and read the answers side by side",

  "settings.error.language": "The language must be ko or en.",
  "settings.language": "Language",
};
