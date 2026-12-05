export const KNOWLEDGE_LIMITS = {
  // Past this many characters of approved knowledge, the whole-knowledge-in-the-prompt approach
  // stops fitting comfortably and we should add embeddings (see CLAUDE.md, knowledge retrieval).
  approvedCharsBeforeEmbeddings: 400_000,

  // Imports cost money (one AI call each), so cap them per workspace.
  importsPerWorkspacePerDay: 20,

  pastedTextMaxChars: 200_000,
  pdfMaxBytes: 10 * 1024 * 1024,

  crawl: {
    maxPages: 25,
    maxBytesPerPage: 2 * 1024 * 1024,
    maxCharsPerPage: 60_000,
    requestTimeoutMs: 10_000,
    maxRedirects: 5,
  },

  // Text sent to the model in one call; larger crawls are split into several calls.
  maxCharsPerStructuringCall: 300_000,

  articleTitleMaxChars: 200,
  articleBodyMaxChars: 20_000,
} as const;

// A conversation receiving messages faster than a person types is an auto-responder or another bot
// (two bots answering each other loop forever and spend money on every turn). Past either limit
// the message is handed to a person with no model call and no reply, and staff are alerted once
// per quietMinutes for that conversation, not once per message.
export const FLOOD_LIMITS = {
  windows: [
    { seconds: 60, maxMessages: 10 },
    { seconds: 600, maxMessages: 30 },
  ],
  quietMinutes: 30,
} as const;

// Settings-page sign-in: past maxPerIp failures from one address, or maxTotal from everyone (a
// guesser spreading over many addresses), sign-in is refused until the window has passed.
export const LOGIN_LIMITS = {
  windowMinutes: 15,
  maxPerIp: 10,
  maxTotal: 100,
} as const;
